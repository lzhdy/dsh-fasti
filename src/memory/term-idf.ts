/**
 * ORD-α 整数定点 IDF 冻结快照与加权和（215 §3.1；198 §6 实测公式
 * `idf(g)=floor(Q·ln(N/(df(g)+1)))`，Q=1000）。
 *
 * 定位：索引构建期离线把全库 bigram 的逆文档频率冻结成纯整数快照，未来经预注册 §9 授权
 * 后才可替换门内证据 sum 排序位；本模块默认不接线（TI-9 静态守卫），不持库柄、不读时钟、
 * 不引随机。
 *
 * 口径钉版（215 未细钉之处，按数学自洽补完并在 TI-1/TI-2 锁红）：
 *  - df(g) 是**字段文档**粒度（collectBigramStats 同款），故 N 取字段文档总数而非卡数；
 *    否则 df 可能大于 N 产生无界负值，破坏排序语义；
 *  - 忠实裸 floor 公式不夹 0：全覆盖 bigram 的 idf 可为负（经典 BM25 IDF 已知特性），
 *    行为由 TI-2 钉死，未来要夹 0 属调参变更须另走 §9；
 *  - 查询侧 bigram 去重后各计一次（与 rareBigramHitCount 的 querySet 口径一致）；
 *  - 未登录单元不臆造权重：查询级留痕 unknownUnits，字段级天然不可能命中。
 *
 * 浮点纪律：自然对数运算全模块仅 buildTermIdfTable 内代码一处（离线建表），查询热路径
 * （lookup/query/field 权重）只有整数查表与加乘，逐题可手算复现。
 *
 * 无环纪律：仅依赖 bigram.ts 与 bigram-null-model.ts（collectBigramStats，同为 leaf），
 * 不 import gate/rank/bm25/store。
 */

import { emitUnits, normalizeBigramText } from './bigram.ts';
import { collectBigramStats } from './bigram-null-model.ts';

export const TERM_IDF_SCHEMA = 'fasti-term-idf/v1';
/** 定点放大倍数 Q（198 实测口径），建表与热路径共用冻结常量。 */
export const IDF_FIXED_POINT_Q = 1000;

export interface TermIdfWeightEntry {
  readonly gram: string;
  readonly idf: number;
}

/** 随索引版本冻结的整数 IDF 快照（可整体 JSON 封存，weights 按 gram 字典序保确定性）。 */
export interface FrozenTermIdfTable {
  readonly schema: typeof TERM_IDF_SCHEMA;
  /** IDF 分母 N＝参与统计的字段文档总数（与 df 文档粒度自洽）。 */
  readonly fieldDocumentCount: number;
  readonly fixedPointQ: number;
  readonly weights: readonly TermIdfWeightEntry[];
  /**
   * 无区分度 bigram 清单（批 9-R，主控批准 + 业界调研）：df/N ≥ pruneDfRatio 的单元在此列出，
   * 验门证据判定跳过（等价索引期 StopFilter——Lucene/ES 分析器配置纪律的本地落法）。
   * 留痕可审计：清单随表封存，「哪些词被剔除」永久可查（宁空勿错，不静默）。
   */
  readonly prunedGrams?: readonly string[];
}

/** 默认剔除比例（df/N ≥ 此值的 bigram 视为无区分度）。 */
export const DEFAULT_PRUNE_DF_RATIO = 0.10;
/**
 * 剔除的最小语料规模（批 9-R）：df/N 统计在极小语料上失效——N=1 时任何词 df/N=1 会被全量剔除。
 * 业界统计方法均需足够语料（Lucene 停用词用固定表正因此）；N 低于此值时**不剔除**（保守放行，
 * 证据判定退回「≥1 词形」+ 密度门自然表现）。考场 N=280 正常生效。
 */
export const MIN_CORPUS_FOR_PRUNING = 100;

/**
 * 证据特异性下限（批 9-S · D-5 修复；终审判定「IDF 密度 sum/N 量纲缺陷」的对策）。
 *
 * 语义：一个 bigram 只有 idf ≥ 此值才算「有区分度的证据单元」，覆盖率约 ≤ DEFAULT_PRUNE_DF_RATIO。
 * 与索引期 prunedGrams 是**同一原则的两个落点**：大库（N ≥ MIN_CORPUS_FOR_PRUNING）在索引期剔除
 * 无区分度单元，小库（N < 100，statistics 不可靠、不剔除）由本闸在查询期接管。
 *
 * 值域推导（逐位可手算）：idf(g) = floor(Q·ln((n+1)/(df+0.5)))，令 df = r·n 取 n 足够大的极限
 * → Q·ln(1/r)。取 r = DEFAULT_PRUNE_DF_RATIO = 0.10 → 1000·ln(10) = 2302.585 → **2302**。
 * 取字面整数而非在热路径调用 Math.log：查询期只做整数比较，逐题可复现（浮点纪律见文件头）。
 * 与 prune 的关系由 tests/memory/term-idf.test.ts 锁定（改 r 必须同步改此常量，否则表红）。
 *
 * 为什么不做 sum/N：idf 公式恒等于 Q·ln((n+1)/(df+0.5))——它**只是覆盖率 (n+1)/(df+0.5) 的函数**，
 * 对库规模 N 天然尺度不变（固定 df/n 时 idf 有界收敛）。再除 N 等于把判据变成「稀有度 ÷ 库规模」，
 * 库越大越难命中（N=280 需 1 词、N=10000 需 31 词才能过同一门）——即「越用越笨」。故判据必须停在
 * idf 尺度上，不引入任何以 N 为分母的二次缩放。
 */
export const GATE_MIN_TERM_IDF = 2302;

/**
 * 本表可达到的 idf 上限＝df=1（全库仅出现一次）单元的 idf。
 * 极小语料（N 小于约 14）时连 df=1 也达不到 GATE_MIN_TERM_IDF——若硬套固定门，
 * 任何查询都判 rejected＝整条 hit 路静默失效（违反正本第 12 章「不得静默失败」）。
 * 故实际判据取 min(GATE_MIN_TERM_IDF, maxReachableIdf)：小库自动退化为「≥1 词形」旧口径
 * （可解释、有留痕），大库按特异性闸严格执行。构建期与查询期共用此纯函数，口径不会漂移。
 */
export function maxReachableIdf(n: number): number {
  if (n <= 0) return 0;
  return Math.floor(IDF_FIXED_POINT_Q * Math.log(1 + (n - 1 + 0.5) / (1 + 0.5)));
}

/** 生效的特异性闸（整数；构建期与查询期同式，无浮点进热路径以外）。 */
export function effectiveGateMinIdf(n: number): number {
  return Math.min(GATE_MIN_TERM_IDF, maxReachableIdf(n));
}

export interface BuildTermIdfInput {
  readonly fieldDocuments: readonly string[];
  /** 剔除阈值；缺省 DEFAULT_PRUNE_DF_RATIO。 */
  readonly pruneDfRatio?: number;
}

/**
 * 离线构建整数 IDF 冻结表。同一语料逐字节可重放（无随机、无时钟输入）。
 * 自然对数浮点运算仅此函数内代码一处，不出本构建边界。
 */
export function buildTermIdfTable(input: BuildTermIdfInput): FrozenTermIdfTable {
  const { fieldDocuments } = input;
  const n = fieldDocuments.length;
  if (n <= 0) throw new Error('IDF 冻结表要求非空字段文档语料（N 必须为正）');

  const stats = collectBigramStats(fieldDocuments);
  const weights: TermIdfWeightEntry[] = [];
  const pruned: string[] = [];
  const pruneRatio = input.pruneDfRatio ?? DEFAULT_PRUNE_DF_RATIO;
  for (const [gram, df] of stats.documentFrequency) {
    // 批 9-R 公式修订（预注册修订主控批准）：裸 log(n/(df+1)) 在小库/全覆盖词上产生负值
    // （旧栈注释 TI-2 预告「夹 0 属调参变更须另走 §9」）——改 Lucene BM25 口径
    // log(1 + (n - df + 0.5)/(df + 0.5))：恒非负，通用词趋 0 稀有词走高（Lucene 官方文档核实）。
    const idf = Math.floor(IDF_FIXED_POINT_Q * Math.log(1 + (n - df + 0.5) / (df + 0.5)));
    weights.push({ gram, idf });
    if (n >= MIN_CORPUS_FOR_PRUNING && df / n >= pruneRatio) pruned.push(gram);
  }
  weights.sort((a, b) => (a.gram < b.gram ? -1 : a.gram > b.gram ? 1 : 0));

  return {
    schema: TERM_IDF_SCHEMA,
    fieldDocumentCount: n,
    fixedPointQ: IDF_FIXED_POINT_Q,
    weights,
    prunedGrams: pruned.sort(),
  };
}

/** 快照形状校验：任何 schema 不符/形状损坏的表一律 fail-loud。 */
function assertTable(table: FrozenTermIdfTable): void {
  if (table.schema !== TERM_IDF_SCHEMA) {
    throw new Error(`非法 IDF 快照 schema：${String(table.schema)}`);
  }
  if (table.fieldDocumentCount <= 0 || table.fixedPointQ !== IDF_FIXED_POINT_Q) {
    throw new Error('IDF 快照参数损坏：N 非正或定点倍数与冻结常量不符');
  }
}

/**
 * 门内只读查表：返回冻结整数 idf（可为负）；未登录 bigram 返回 null，
 * 由调用方显式登记，绝不返回臆造的最大权重或数字哨兵。
 */
export function lookupTermIdf(table: FrozenTermIdfTable, gram: string): number | null {
  assertTable(table);
  const entry = table.weights.find((candidate) => candidate.gram === gram);
  return entry === undefined ? null : entry.idf;
}

export interface EvidenceSpecificity {
  /** 证据单元中的最强 idf（无已登录证据单元时 null）。 */
  readonly maxIdf: number | null;
  /** 本次实际使用的特异性下限（int；小库已按 maxReachableIdf 钳位）。 */
  readonly gateMinIdf: number;
  /** maxIdf !== null 且 maxIdf >= gateMinIdf。 */
  readonly passes: boolean;
}

/**
 * 证据特异性判定（批 9-S · D-5）：取证元最强的共享单元，比特异性下限即可。
 *
 * 为什么是 max 而非 sum：判据要回答的是「这条证据链里有没有**至少一个**真正稀有的单元」。
 * 用 sum 时，若干个通用词的权重可以拼凑越过任何阈值（正是旧 sum/N 门被「每天×2」穿透的机制）；
 * 取 max 则通用词无论堆多少都只能是 max 不变，堆量不能造出特异性。判据因此对**证据条数免疫**，
 * 也对**库规模免疫**（idf 只依赖覆盖率）。证据力度（多单元累加）仍由排序层与 nominee 承担。
 */
export function judgeEvidenceSpecificity(
  grams: Iterable<string>,
  table: FrozenTermIdfTable,
): EvidenceSpecificity {
  assertTable(table);
  const gateMinIdf = effectiveGateMinIdf(table.fieldDocumentCount);
  let maxIdf: number | null = null;
  for (const gram of grams) {
    const idf = lookupTermIdf(table, gram);
    if (idf === null) continue;
    if (maxIdf === null || idf > maxIdf) maxIdf = idf;
  }
  return { maxIdf, gateMinIdf, passes: maxIdf !== null && maxIdf >= gateMinIdf };
}

export interface TermIdfQueryWeight {
  /** 去重后命中冻结表的查询单元整数 idf 之和。 */
  readonly sum: number;
  readonly matchedUnits: readonly TermIdfWeightEntry[];
  /** 全库未登录的查询单元（不计权、不臆造），保查询去重后出现序。 */
  readonly unknownUnits: readonly string[];
}

/** 查询级整数加权和（热路径：无浮点、无时钟、无随机）。 */
export function termIdfQueryWeight(queryText: string, table: FrozenTermIdfTable): TermIdfQueryWeight {
  assertTable(table);
  const queryUnits = [...new Set(emitUnits(normalizeBigramText(queryText)))];
  const matchedUnits: TermIdfWeightEntry[] = [];
  const unknownUnits: string[] = [];
  let sum = 0;
  for (const gram of queryUnits) {
    const idf = lookupTermIdf(table, gram);
    if (idf === null) {
      unknownUnits.push(gram);
    } else {
      matchedUnits.push({ gram, idf });
      sum += idf;
    }
  }
  return { sum, matchedUnits, unknownUnits };
}

export interface TermIdfFieldWeight {
  readonly fieldIndex: number;
  /** 查询与该字段共有 bigram 的整数 idf 之和（字段内 bigram 去重）。 */
  readonly sum: number;
  readonly matchedUnits: readonly TermIdfWeightEntry[];
}

export interface TermIdfFieldWeights {
  /** 各字段独立计权，保输入字段序。 */
  readonly perField: readonly TermIdfFieldWeight[];
  /** 各字段 sum 之总和（同一 bigram 命中多字段重复累计，与证据 sum 字段独立口径同构）。 */
  readonly totalSum: number;
}

/** 卡级逐字段整数加权和（热路径：无浮点、无时钟、无随机）。 */
export function termIdfFieldWeights(
  queryText: string,
  lexicalFields: readonly string[],
  table: FrozenTermIdfTable,
): TermIdfFieldWeights {
  assertTable(table);
  const queryUnitSet = new Set(emitUnits(normalizeBigramText(queryText)));
  const perField: TermIdfFieldWeight[] = [];
  let totalSum = 0;

  lexicalFields.forEach((fieldText, fieldIndex) => {
    const fieldUnits = [...new Set(emitUnits(normalizeBigramText(fieldText)))];
    const matchedUnits: TermIdfWeightEntry[] = [];
    let sum = 0;
    for (const gram of fieldUnits) {
      if (!queryUnitSet.has(gram)) continue;
      // 字段含有的 bigram 必在全库快照中（表由同一全库语料构建）；缺失即快照与卡面不同源，fail-loud。
      const idf = lookupTermIdf(table, gram);
      if (idf === null) throw new Error(`字段单元 ${gram} 不在 IDF 冻结快照中：表与卡面不同源`);
      matchedUnits.push({ gram, idf });
      sum += idf;
    }
    perField.push({ fieldIndex, sum, matchedUnits });
    totalSum += sum;
  });

  return { perField, totalSum };
}
