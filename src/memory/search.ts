/**
 * L4 批 5 · 两段式检索编排（捞→验→排序）——纯函数层（零 IO、零时钟、零随机）。
 *
 * 判据源：施工单批 5 §2（§2.1 捞路 / §2.2 向量 / §2.3 验门三态 / §2.4 排序 /
 *   §2.6 返回形状 / §2.7a 时间窗 / §2.7 确定性）＋底稿 v2.0 §3/§4＋正本 :857＋
 *   #126 拍板(a)＋#131 门纪律＋裁-Ⅰ/Ⅱ/Ⅲ/F/G/H。
 *
 * 家法三条结构保证（可从代码直接读出）：
 *  ① hit 必带字面证据链（evidenceWords 非空）——向量只进捞、永不进提交，语义贡献走 nominee；
 *  ② hit／nominee／rejected／abstain／no-match 分态（abstain≠no-match≠nominee）；
 *  ③ 装配层零预截断——返回合格全集＋candidateTotal，截断只作用投影（批 6）。
 *
 * 纪律：
 *  - 本模块不 import store/runtime/embedding-port（低层无环；只认传入的纯数据）；
 *  - 时钟（atMs）、端口可用态、库内容全部由调用方注入；同输入逐字节全等；
 *  - 提名零写入——本模块只产出 Outcome，不碰任何账本/计数器。
 */

import { normalizeBigramText, emitUnits } from './bigram.ts';
import { memoryStrength, normalizeLexicalText } from './lexical.ts';

import type { FrozenTermIdfTable } from './term-idf.ts';
import type { MemoryCard } from './types.ts';

// ── 冻结常量（修订走预注册程序，主控三轮质询定值）────────────────────────

/**
 * 提名相似度阈值 T。批 9 封存卷实测校准（预注册修订程序，主控 2026-11-29 批准留痕）：
 * KaLM-Embedding-V2.5 @896 维实测三类分布——金标对 p10=0.4576（n=300）／同簇近邻 p50=0.6070／
 * 异簇无关 p95=0.5073——三类重叠显著＝纯向量分区分金标与近邻的区分度不足（拍板 6 预判验证：
 * 向量是缺口探测器非提交判据；90% 召回线承重＝字面证据链）。T=0.46＝金标 p10 处：
 * 金标 ≥90% 进提名（漏筛优先），异簇无关约 5-8% 穿透由 rejected 上浮＋她确认兜底（方案 §2-3 冲突分支
 * 折中＋补位），同簇近邻大量进提名＝预期行为（四态近邻档考她分辨能力）。
 * 留痕：t-calibration.json（v2 三类分布）＋t-final.json（定值依据）。历史值 0.70→0.65→0.46。
 */
export const NOMINEE_SIMILARITY_T = 0.46;

/**
 * 证据判定 IDF 门密度（批 9-R，预注册修订主控批准）：hit 判据＝「共享 bigram 的 IDF 加权和
 * ÷ 表 N ≥ GATE_DENSITY」——sum/N 定比无量纲，跨库规模适用（考场 280 卡与单卡 E2E 同一把尺）。
 * 定值：考场实测 sum/N 分布——金标 p50 密度≈18.7、异簇无关 p95 密度≈9.3，交汇处取 12
 * （通用词独撞密度趋 0 自动跳过；特征词撑起证据——Lucene/ES BM25 业界标准）。
 * 定值程序：与 NOMINEE_SIMILARITY_T 同（实测分布→主控批准留痕）。
 */
export const GATE_DENSITY = 12;

/** 消融开关：只减不加（值为 false 的源被关闭）；缺省空＝全开＝生产行为。 */
export interface AblationSwitches {
  readonly keypoint?: boolean;
  readonly entity?: boolean;
  readonly action?: boolean;
  readonly time?: boolean;
  readonly her?: boolean;
  readonly vector?: boolean;
  readonly timeWindow?: boolean;
}

// ── 返回形状（v2；runtime re-export；旧 ExplainedRankedCard 批 8 退役）─────

export interface TwoStageCandidate {
  readonly cardId: string;
  /** 双路合并去重后按固定序 'fts' < 'vector'。 */
  readonly sources: readonly ('fts' | 'vector')[];
}

export interface AcceptedCard {
  readonly card: MemoryCard;
  readonly evidenceWords: readonly string[];
  readonly evidenceSources: readonly string[];
  readonly vectorScore: number | null;
}

export interface NomineeCard {
  readonly card: MemoryCard;
  readonly vectorScore: number;
  /** 共享字单元提示（如有；"押金退了吗"vs"退押金"共享"押金"单元）。 */
  readonly evidenceHint: readonly string[];
  readonly atMs: number;
}

export interface RejectedCard {
  readonly cardId: string;
  readonly reasons: readonly string[];
  /** 与查询共享的字单元清单（如有）——门漏筛可见化。 */
  readonly evidenceHint: readonly string[];
}

/** 卡片读取形状（完整 MemoryCard 满足；夹具可用最小形状，产出为 MemoryCard）。 */
export type MemoryCardLike = MemoryCard;

export interface TwoStageOutcome {
  readonly status: 'hit' | 'nominee' | 'abstain' | 'no-match';
  readonly reason: 'empty-query' | 'no-candidates' | 'all-rejected' | null;
  readonly candidates: readonly TwoStageCandidate[];
  readonly accepted: readonly AcceptedCard[];
  readonly nominees: readonly NomineeCard[];
  readonly rejected: readonly RejectedCard[];
  readonly candidateTotal: number;
  readonly vectorPathUsed: boolean;
  /** 被消融关闭的源清单（显影；缺省空数组）。 */
  readonly ablationApplied: readonly string[];
  /** 应用的确定时间窗（半开 [startMs,endMs)）；null=未应用。 */
  readonly timeWindow: readonly [number, number] | null;
}

// ── 输入（全部由调用方注入的纯数据）──────────────────────────────────────

export interface CardWordForms {
  readonly keypoint: readonly string[];
  readonly time: readonly string[];
  readonly entity: readonly string[];
  readonly action: readonly string[];
  readonly her: readonly string[];
}

export interface TwoStageCandidateInput {
  readonly cardId: string;
  readonly sources: readonly ('fts' | 'vector')[];
  /** 向量路相似度（余弦；已 L2 归一）；无向量分时为 null。 */
  readonly vectorScore: number | null;
}

export interface TwoStageInput {
  readonly text: string;
  readonly atMs: number;
  /** 候选池（捞路合并去重后，cardId 升序；不截断）。 */
  readonly candidates: readonly TwoStageCandidateInput[];
  /** 卡表（cardId → 卡）；缺失候选跳过（防御）。 */
  readonly cards: ReadonlyMap<string, MemoryCardLike>;
  /** 五源词形表（cardId → 词形）。 */
  readonly wordForms: ReadonlyMap<string, CardWordForms>;
  /** 向量路是否启用（硬门已在调用方判定：present && !stale && rowCount>0 && 端口 available）。 */
  readonly vectorPathUsed: boolean;
  /** 消融开关（只减不加）。 */
  readonly ablation?: AblationSwitches;
  /** 应用的时间窗（半开 [startMs,endMs)）；null=无窗。 */
  readonly timeWindow?: readonly [number, number] | null;
  /** IDF 冻结表（批 9-R）：随库生成；null=无表（证据判定退回「≥1 词形」旧口径）。 */
  readonly termIdfTable?: FrozenTermIdfTable | null;
}

// ── 纯函数工具 ────────────────────────────────────────────────────────────

function safeStringArray(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item !== '');
  } catch {
    return [];
  }
}

/** 卡的词形集（按 ablation 剔除源，确定性次序：keypoint→entity→action→time→her）。 */
export function collectWordForms(
  forms: CardWordForms | undefined,
  ablation: AblationSwitches | undefined,
): Array<{ readonly word: string; readonly source: string }> {
  if (forms === undefined) return [];
  const out: Array<{ word: string; source: string }> = [];
  const groups: readonly [string, readonly string[], boolean | undefined][] = [
    ['keypoint', forms.keypoint, ablation?.keypoint],
    ['entity', forms.entity, ablation?.entity],
    ['action', forms.action, ablation?.action],
    ['time', forms.time, ablation?.time],
    ['her', forms.her, ablation?.her],
  ];
  for (const [source, words, enabled] of groups) {
    if (enabled === false) continue;
    for (const word of words) out.push({ word, source });
  }
  return out;
}

/** 共享字单元（query 与 word 的 bigram 单元交集，确定性次序按 query 单元序）。 */
export function sharedUnits(queryNorm: string, word: string): string[] {
  const qUnits = emitUnits(queryNorm);
  const wUnits = emitUnits(word);
  const wSet = new Set(wUnits);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const u of qUnits) {
    if (wSet.has(u) && !seen.has(u)) {
      seen.add(u);
      out.push(u);
    }
  }
  return out;
}

/** 词形级字面证据：正向包含（查询含词形）或反向包含（词形含查询，qNorm 非空才做）。 */
function hasEvidence(qNorm: string, wNorm: string): boolean {
  if (qNorm === '' || wNorm === '') return false;
  return qNorm.includes(wNorm) || wNorm.includes(qNorm);
}

// ── 验门三态 ──────────────────────────────────────────────────────────────

interface Verdict {
  readonly state: 'hit' | 'nominee' | 'rejected';
  readonly evidenceWords: readonly string[];
  readonly evidenceSources: readonly string[];
  readonly hint: readonly string[];
  readonly reasons: readonly string[];
}

function judgeCandidate(
  qNorm: string,
  card: MemoryCardLike | undefined,
  forms: CardWordForms | undefined,
  vectorScore: number | null,
  vectorPathUsed: boolean,
  ablation: AblationSwitches | undefined,
  termIdfTable: FrozenTermIdfTable | null | undefined,
): Verdict {
  const evidenceWords: string[] = [];
  const evidenceSources: string[] = [];
  const words = collectWordForms(forms, ablation);
  for (const { word, source } of words) {
    const wNorm = normalizeLexicalText(word);
    if (hasEvidence(qNorm, wNorm)) {
      evidenceWords.push(word);
      evidenceSources.push(source);
    }
  }
  if (evidenceWords.length > 0) {
    // 批 9-R：有词形命中 → 按 IDF 加权和判定「够了没有」（通用词贡献趋零，特征词撑证据）。
    // 无表（旧库/降级）退回「≥1 词形」旧口径——行为兼容。
    // 词形集不在快照时（表与卡面不同源——如探针 query bigram 不在卡面语料）按未知单元=0 权重
    // 处理而非 fail-loud：IDF 表是「证据够不够」的评分器，不是「卡面合法性」的守卫——
    // 评分缺数据按 0 计（宁弃勿错），守卫职责留在卡面构建侧。
    if (termIdfTable !== null && termIdfTable !== undefined) {
      const queryUnitSet = new Set(emitUnits(qNorm));
      // 判定口径（批 9-R 修正，主控「一个字说两遍不等于两份证据」批示）：**卡内跨字段去重**——
      // 同一 bigram 在多个字段重复出现只计一次权重；否则通用词在多字段出现会凑出假证据
      //（实测：'每天' 在要点+时间两字段 → 权重翻倍越过 gate，提交完全不相关的卡）。
      const seenGrams = new Set<string>();
      // 索引期剔除纪律（业界调研 + 主控批准）：无区分度 bigram 不进证据判定——
      // 等价 Lucene/ES 索引期 StopFilter，与本表同源（分析器一致纪律）。
      const prunedSet = new Set(termIdfTable.prunedGrams ?? []);
      let weightSum = 0;
      for (const { word } of words) {
        const units = new Set(emitUnits(normalizeLexicalText(word)));
        for (const gram of units) {
          if (!queryUnitSet.has(gram) || seenGrams.has(gram) || prunedSet.has(gram)) continue;
          seenGrams.add(gram);
          const entry = termIdfTable.weights.find((w) => w.gram === gram);
          if (entry !== undefined) weightSum += entry.idf;
        }
      }
      if (weightSum / termIdfTable.fieldDocumentCount < GATE_DENSITY) {
        // IDF 和不足：有词形但都是通用词——不构成证据（宁弃勿错）。
        const hint = card === undefined ? [] : collectHint(qNorm, forms, ablation);
        return { state: 'rejected', evidenceWords: [], evidenceSources: [], hint, reasons: ['idf-below-gate'] };
      }
    }
    return { state: 'hit', evidenceWords, evidenceSources, hint: [], reasons: [] };
  }

  // 无字面证据 → 看向量提名（门关闭时 nominee 恒空）。
  const hint = card === undefined ? [] : collectHint(qNorm, forms, ablation);
  const score = vectorPathUsed && vectorScore !== null ? vectorScore : -1;
  if (score >= NOMINEE_SIMILARITY_T) {
    return { state: 'nominee', evidenceWords: [], evidenceSources: [], hint, reasons: [] };
  }
  return {
    state: 'rejected',
    evidenceWords: [],
    evidenceSources: [],
    hint,
    reasons: ['no-evidence-low-similarity'],
  };
}

/** evidenceHint：查询与候选词形共享的字单元（去重、按词形序合并、确定性）。 */
function collectHint(
  qNorm: string,
  forms: CardWordForms | undefined,
  ablation: AblationSwitches | undefined,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const { word } of collectWordForms(forms, ablation)) {
    for (const u of sharedUnits(qNorm, normalizeLexicalText(word))) {
      if (!seen.has(u)) {
        seen.add(u);
        out.push(u);
      }
    }
  }
  return out;
}

// ── 排序（确定性全序）────────────────────────────────────────────────────

/** her 源命中查询（词形级证据来自 her_words 源）。 */
function isHerMarked(forms: CardWordForms | undefined, qNorm: string): boolean {
  if (forms === undefined) return false;
  for (const word of forms.her) {
    if (hasEvidence(qNorm, normalizeLexicalText(word))) return true;
  }
  return false;
}

function compareAccepted(a: AcceptedCard, b: AcceptedCard, herA: boolean, herB: boolean, atMs: number): number {
  // ① 她标记（true 优先）
  if (herA !== herB) return herA ? -1 : 1;
  // ② 采用强度降序
  const sA = memoryStrength(a.card, atMs);
  const sB = memoryStrength(b.card, atMs);
  if (sA !== sB) return sB - sA;
  // ③ 事件新旧降序
  if (a.card.occurredMs !== b.card.occurredMs) return b.card.occurredMs - a.card.occurredMs;
  // ④ 卡号升序兜底
  return a.card.cardId < b.card.cardId ? -1 : a.card.cardId > b.card.cardId ? 1 : 0;
}

// ── 编排 ──────────────────────────────────────────────────────────────────

export function runTwoStage(input: TwoStageInput): TwoStageOutcome {
  const qNorm = normalizeBigramText(input.text);
  const ablation = input.ablation;
  const vectorPathUsed = input.vectorPathUsed && ablation?.vector !== false;

  // 消融显影（固定次序，确定性）。
  const ablationApplied: string[] = [];
  for (const key of ['keypoint', 'entity', 'action', 'time', 'her', 'vector', 'timeWindow'] as const) {
    if (ablation?.[key] === false) ablationApplied.push(key);
  }

  // ① 空查询防御（规范化后无发射单元 → 纯词法空集，reason='empty-query'）。
  if (emitUnits(qNorm).length === 0) {
    return {
      status: 'no-match', reason: 'empty-query', candidates: [], accepted: [], nominees: [], rejected: [],
      candidateTotal: 0, vectorPathUsed, ablationApplied, timeWindow: null,
    };
  }

  // ② 时间窗池级过滤（调用方已按 resolveTimeConstraint 解析；此处只应用半开区间）。
  // ablation.timeWindow=false → 不应用窗（开关只减不加）。
  const timeWindow = ablation?.timeWindow === false ? null : input.timeWindow ?? null;
  const inWindow = (card: MemoryCardLike | undefined): boolean => {
    if (timeWindow === null || card === undefined) return card !== undefined;
    const [start, end] = timeWindow;
    // 区间重叠谓词（与 timeConstraintAdmits 同口径）。
    return card.occurredMs < end && card.endedMs > start;
  };

  // ③ 候选池（cardId 升序确定性；缺失卡跳过）。
  const ordered = [...input.candidates].sort((a, b) =>
    a.cardId < b.cardId ? -1 : a.cardId > b.cardId ? 1 : 0,
  );
  const pool = ordered.filter((c) => inWindow(input.cards.get(c.cardId)));
  const candidates: TwoStageCandidate[] = pool.map((c) => ({ cardId: c.cardId, sources: c.sources }));

  // ④ 候选零命中 → no-match（reason='no-candidates'）。
  if (pool.length === 0) {
    return {
      status: 'no-match', reason: 'no-candidates', candidates, accepted: [], nominees: [], rejected: [],
      candidateTotal: 0, vectorPathUsed, ablationApplied, timeWindow,
    };
  }

  // ⑤ 验门三态（逐张，确定性顺序 cardId 升序）。
  const accepted: AcceptedCard[] = [];
  const nominees: NomineeCard[] = [];
  const rejected: RejectedCard[] = [];
  for (const c of pool) {
    const card = input.cards.get(c.cardId);
    if (card === undefined) continue;
    const verdict = judgeCandidate(
      normalizeLexicalText(input.text), card, input.wordForms.get(c.cardId),
      c.vectorScore, vectorPathUsed, ablation,
      input.termIdfTable,
    );
    if (verdict.state === 'hit') {
      accepted.push({
        card,
        evidenceWords: verdict.evidenceWords,
        evidenceSources: verdict.evidenceSources,
        vectorScore: c.vectorScore,
      });
    } else if (verdict.state === 'nominee') {
      nominees.push({
        card,
        vectorScore: c.vectorScore as number,
        evidenceHint: verdict.hint,
        atMs: input.atMs,
      });
    } else {
      rejected.push({ cardId: c.cardId, reasons: verdict.reasons, evidenceHint: verdict.hint });
    }
  }

  // ⑥ 排序：hit 四级全序；nominee 向量分降序＋卡号兜底。
  const herMap = new Map<string, boolean>();
  for (const a of accepted) herMap.set(a.card.cardId, isHerMarked(input.wordForms.get(a.card.cardId), normalizeLexicalText(input.text)));
  accepted.sort((a, b) => compareAccepted(a, b, herMap.get(a.card.cardId) ?? false, herMap.get(b.card.cardId) ?? false, input.atMs));
  nominees.sort((a, b) =>
    b.vectorScore !== a.vectorScore
      ? b.vectorScore - a.vectorScore
      : a.card.cardId < b.card.cardId ? -1 : a.card.cardId > b.card.cardId ? 1 : 0,
  );

  // ⑦ 四态定案。
  let status: TwoStageOutcome['status'];
  let reason: TwoStageOutcome['reason'];
  if (accepted.length > 0) {
    status = 'hit';
    reason = null;
  } else if (nominees.length > 0) {
    status = 'nominee';
    reason = null;
  } else if (rejected.length > 0) {
    status = 'abstain';
    reason = 'all-rejected';
  } else {
    status = 'no-match';
    reason = 'no-candidates';
  }

  return {
    status, reason, candidates, accepted, nominees, rejected,
    candidateTotal: accepted.length + nominees.length + rejected.length,
    vectorPathUsed, ablationApplied, timeWindow,
  };
}

/** 从卡行 JSON 安全解析五源词形（坏行→空数组，不崩）。 */
export function wordFormsOf(card: MemoryCardLike): CardWordForms {
  return {
    keypoint: safeStringArray(card.keypointWordsJson),
    entity: safeStringArray(card.entityWordsJson),
    action: safeStringArray(card.actionPhrasesJson),
    time: safeStringArray(card.timeExpressionsJson),
    her: safeStringArray(card.herWordsJson),
  };
}
