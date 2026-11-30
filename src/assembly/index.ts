/**
 * 装配层（第二层提案 v0.3 §6）：实时链路与记忆子系统之间唯一允许的窄接线目录。
 *
 * 静态纪律（由 tests/memory/schema.test.ts 的 M6 白名单门强制，投毒自证兜底）：
 *  1. 对 src/memory 的**值依赖**仅可命名引用白名单符号：
 *     runtime.openMemoryRuntime；gate.applyGate/normalizeLexicalText；
 *     serial.buildSerialMap/resolveSerials/isSerialRefusable。import type 编译擦除、不受此限。
 *  2. 不 import node:fs/node:sqlite，也不 new DatabaseSync：本层不持有任何文件句柄/数据库连接；
 *     所有 IO 都经注入的窄柄发生（N1，宿主唯一经 openMemoryRuntime 取得句柄）。
 *  3. 不在门裁决前对候选数组 .slice/.splice（N11 防线③）；top-k 只原样下传给 applyGate，
 *     由门在“过滤完成后”截断，绝不用弱尾凑数。
 *  4. 依赖单向：src/memory 不得反向 import 本目录（memory-to-assembly 探针标红）。
 *
 * L4 批 6：runGatedSearch 从批 1 占位改接批 5 TwoStageOutcome → 信封 v2（正本第 12 章标准输出契约）：
 * verdict 受控词表（裁-Ⅴ）／summary/as_of/next_step/trace_id/evidence/diagnostics／
 * 截断仪表盘（12.6.3）／nominee 零写入／变体情节协议（预注册 §3.2 M-3）。
 *
 * 呈现纪律三条：#153 状态靠信封结构表达（verdict/payload.nominees 是结构字段非话术）；
 * M6 禁列在信封层延续（不回显正文/内部列名/查询原文）；nominee 零写入延续。
 *
 */

import { UnavailableError } from '../core/errors.ts';
import { normalizeLexicalText, humanTimeLabel } from '../memory/lexical.ts';
import type { RuntimeMemoryHandle, RuntimeSearchQuery } from '../memory/runtime.ts';
import type { TwoStageOutcome, AcceptedCard, NomineeCard } from '../memory/search.ts';
import type { MemoryCard } from '../memory/types.ts';
import type { QuoteEvidence } from '../memory/quote-evidence.ts';

// ── 信封 v2 类型（正本 12.4 标准输出契约）─────────────────────────────────

export type EnvelopeVerdict = 'found' | 'found_with_caveat' | 'empty_no_match' | 'empty_query_weak';
export type NextStepAction = 'drill' | 'rephrase' | 'confirm_nominee' | 'stop';
export type Remedy = 'use_alternative' | 'retry_with_params' | 'wait_and_poll' | 'needs_user';

export interface ResultCard {
  readonly cardId: string;
  readonly status: 'active';
  readonly gist: string | null;
  readonly drillRequired: boolean;
  readonly evidenceWords: readonly string[];
  readonly evidenceSources: readonly string[];
  readonly occurredMs: number;
  readonly timeLabel: string;
  readonly herMarked: boolean;
  readonly vectorScore: number | null;
  /**
   * 甲′引用指针链（卡面露出，纯投影、存储零改动）：事件真源回溯键——
   * 卡 → events 事件条目（eventId＋eventVersion）→ 经历锚点（anchorIds）。
   * eventId/eventVersion/anchorIds 均为 mem_card 既有列的白名单投影，不回显别名/敏感词/正文。
   */
  readonly eventId: string;
  readonly eventVersion: number;
  readonly anchorIds: readonly string[];
  /** D-1 逐字引句证据；仅 hit 卡携带、校验通过才出现；端口不可用时整字段缺席。 */
  readonly quoteEvidence?: QuoteEvidence;
}

export interface NomineeView {
  readonly cardId: string;
  readonly status: 'active';
  readonly gist: string | null;
  readonly drillRequired: boolean;
  readonly vectorScore: number;
  readonly nominee: true;
  readonly evidenceHint: readonly string[];
}

export interface EpisodeSummary {
  readonly variantCount: number;
  readonly variantsTruncated: boolean;
  readonly failedVariants: readonly string[];
}

export interface MemorySearchEnvelope {
  readonly verdict: EnvelopeVerdict;
  readonly summary: string;
  readonly as_of: string;
  readonly queryInterpretation: string;
  readonly payload: {
    readonly results: readonly ResultCard[];
    readonly nominees: readonly NomineeView[];
    readonly truncated: boolean;
    readonly hasMore: boolean;
    readonly total: number;
    readonly candidateTotal: number;
    readonly nomineesNotTruncated: true;
  };
  readonly evidence: {
    readonly vectorGeometryConsistent: boolean;
    readonly ftsCandidates: number;
    readonly timeWindowApplied: boolean;
    readonly ledger: 'recorded' | 'skipped-episode';
  };
  readonly next_step: { readonly action: NextStepAction; readonly hint: string };
  readonly diagnostics?: {
    readonly degraded: true;
    readonly vectorPathReason: string;
    readonly remedy: Remedy;
    /** D-1 引句端口不可用（未部署/超时/报错）；证据整体缺席，仅诊断记位。 */
    readonly quoteRerankUnavailable?: boolean;
    /** D-1 校验不通过被丢弃的引句条数（不降级近似匹配）。 */
    readonly quoteRejectedByVerification?: number;
  };
  readonly episode?: EpisodeSummary;
  readonly trace_id: string;
  readonly channel: string;
}

/** 变体情节协议入参（预注册 §3.2 M-3；assembly 层聚合，runtime 逐查询调用）。 */
export interface EpisodeInput {
  readonly text: string;
  readonly variants?: readonly string[];
  readonly limit?: number;
  readonly ablation?: RuntimeSearchQuery['ablation'];
  readonly channel?: string;
}

// ── 常量 ──────────────────────────────────────────────────────────────────

export const MAX_GATED_SEARCH_LIMIT = 20;
/** 变体上限（预注册 §3.2 M-3；裁-A：截断前 5＋显影，不拒绝）。 */
export const MAX_EPISODE_VARIANTS = 5;

export function normalizeGatedSearchLimit(limit?: number): number | undefined {
  if (limit === undefined || !Number.isFinite(limit)) return undefined;
  const truncated = Math.trunc(limit);
  if (truncated < 1) return 1;
  return Math.min(truncated, MAX_GATED_SEARCH_LIMIT);
}

// ── 纯映射函数 ────────────────────────────────────────────────────────────

/** verdict 映射（裁-Ⅴ；受控词表复用不新增）。 */
export function verdictOf(outcome: TwoStageOutcome): EnvelopeVerdict {
  switch (outcome.status) {
    case 'hit': return 'found';
    case 'nominee': return 'found_with_caveat';
    case 'abstain': return 'empty_query_weak';
    case 'no-match': return outcome.reason === 'empty-query' ? 'empty_query_weak' : 'empty_no_match';
  }
}

/** ISO-8601 东八区时间戳（atMs 注入，无系统时钟；+08:00 固定偏移，无夏令时）。 */
export function asOfOf(atMs: number): string {
  return new Date(atMs + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00');
}

/** 一句话事实摘要（只陈述可机判事实，不替她下真伪终判——12.4(2)/T2）。 */
export function summaryOf(outcome: TwoStageOutcome, verdict: EnvelopeVerdict): string {
  const n = outcome.accepted.length;
  const nomineeN = outcome.nominees.length;
  if (verdict === 'found') {
    return `找到 ${n} 条相关记忆（候选 ${outcome.candidateTotal} 条）。`;
  }
  if (verdict === 'found_with_caveat') {
    return `找到 ${n} 条记忆，另有 ${nomineeN} 条语义相近但未确认的候选。`;
  }
  if (verdict === 'empty_no_match') {
    return `未找到相关记忆（候选 ${outcome.candidateTotal} 条均不合格）。`;
  }
  return outcome.reason === 'empty-query'
    ? '查询为空，未执行检索。'
    : `未找到可提交的记忆（${outcome.rejected.length} 条候选被拒，可尝试改写说法）。`;
}

/** 回显理解（12.5.3）：查询词/时间窗/变体的"实际理解成了什么"人话复述。 */
export function queryInterpretationOf(
  text: string,
  outcome: TwoStageOutcome,
  variantCount = 0,
): string {
  const parts: string[] = [];
  const norm = normalizeLexicalText(text);
  if (norm === '') {
    parts.push('查询词为空');
  } else {
    parts.push(`理解为：找与『${norm}』相关的记忆`);
  }
  if (variantCount > 0) parts.push(`并行比对了 ${variantCount} 个改写说法`);
  if (outcome.timeWindow !== null) {
    parts.push(`限定了时间窗 ${new Date(outcome.timeWindow[0]).toISOString()} 至 ${new Date(outcome.timeWindow[1]).toISOString()}`);
  }
  return `${parts.join('；')}。`;
}

/** next_step（机读枚举＋一句人话，12.4(2)）。 */
export function nextStepOf(outcome: TwoStageOutcome): { action: NextStepAction; hint: string } {
  if (outcome.status === 'nominee') {
    return { action: 'confirm_nominee', hint: '有语义相近的未确认候选，请确认是否是要找的内容。' };
  }
  if (outcome.status === 'hit') {
    return { action: 'drill', hint: '可用返回的 cardId 下钻原文。' };
  }
  if (outcome.status === 'abstain') {
    return { action: 'rephrase', hint: '候选沾边但被拒，建议改写说法后再查。' };
  }
  return outcome.reason === 'empty-query'
    ? { action: 'stop', hint: '查询为空，无需重试。' }
    : { action: 'rephrase', hint: '未找到相关记忆，建议换个说法。' };
}

/** 把 JSON 字符串数组安全解析为 string[]；非数组/非字符串元素一律剔除（与 host 投影同口径）。 */
function toStringArray(json: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    return [];
  }
}

/** AcceptedCard → ResultCard（纯白名单投影；herMarked=her 源证据）。 */
export function resultCardOf(
  a: AcceptedCard,
  atMs: number,
  evidence?: QuoteEvidence,
): ResultCard {
  return {
    cardId: a.card.cardId,
    status: 'active',
    gist: a.card.gist,
    drillRequired: a.card.drillRequired === 1,
    evidenceWords: [...a.evidenceWords],
    evidenceSources: [...a.evidenceSources],
    occurredMs: a.card.occurredMs,
    timeLabel: humanTimeLabel(a.card.occurredMs, atMs),
    herMarked: a.evidenceSources.includes('her'),
    vectorScore: a.vectorScore,
    eventId: a.card.eventId,
    eventVersion: a.card.eventVersion,
    anchorIds: toStringArray(a.card.anchorJson),
    ...(evidence === undefined ? {} : { quoteEvidence: evidence }),
  };
}

/** NomineeCard → NomineeView（纯白名单投影；确认前零写入）。 */
export function nomineeViewOf(n: NomineeCard): NomineeView {
  return {
    cardId: n.card.cardId,
    status: 'active',
    gist: n.card.gist,
    drillRequired: n.card.drillRequired === 1,
    vectorScore: n.vectorScore,
    nominee: true,
    evidenceHint: [...n.evidenceHint],
  };
}

/** trace_id 稳定派生（同输入同 trace；纯函数、不随机——回放器逐字节对账）。 */
export function traceIdOf(text: string, atMs: number, channel: string): string {
  // 复用确定性字符串拼接 + 码点哈希（不引 core/hash 的 IO；纯 JS FNV-1a 32 位）。
  const src = `${channel}\u0000${atMs}\u0000${normalizeLexicalText(text)}`;
  let h = 0x811c9dc5;
  for (const ch of src) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `tr_${atMs.toString(36)}_${h.toString(16).padStart(8, '0')}`;
}

export interface EnvelopeBuildInput {
  readonly outcome: TwoStageOutcome;
  readonly text: string;
  readonly atMs: number;
  readonly channel: string;
  readonly vectorPathReason: string | null;
  readonly ftsCandidates: number;
  readonly ledger: 'recorded' | 'skipped-episode';
  readonly limit?: number;
  readonly episode?: EpisodeSummary;
  readonly summaryOverride?: string;
  readonly interpretationOverride?: string;
  /** D-1 引句证据按 cardId 归位；缺省/空 Map → 信封不挂任何 quoteEvidence。 */
  readonly quoteEvidenceByCard?: ReadonlyMap<string, QuoteEvidence>;
  /** D-1 引句端口不可用诊断位（仅已配置端口降级时记位）。 */
  readonly quoteRerankUnavailable?: boolean;
  /** D-1 引句校验拒绝计数（>0 才随诊断携带）。 */
  readonly quoteRejectedByVerification?: number;
}

/** TwoStageOutcome → 信封 v2（纯函数；limit 只投影 results，nominees 不截断）。 */
export function toEnvelope(input: EnvelopeBuildInput): MemorySearchEnvelope {
  const { outcome, atMs, channel } = input;
  const verdict = verdictOf(outcome);
  const normalizedLimit = normalizeGatedSearchLimit(input.limit);
  const evidenceByCard = input.quoteEvidenceByCard ?? new Map<string, QuoteEvidence>();
  const allResults = outcome.accepted.map((a) =>
    resultCardOf(a, atMs, evidenceByCard.get(a.card.cardId)),
  );
  const results = normalizedLimit === undefined ? allResults : allResults.filter((_, i) => i < normalizedLimit);
  const truncated = results.length < allResults.length;
  const total = allResults.length;
  const nominees = outcome.nominees.map(nomineeViewOf);
  const asOf = asOfOf(atMs);

  const envelope: MemorySearchEnvelope = {
    verdict,
    summary: input.summaryOverride ?? summaryOf(outcome, verdict),
    as_of: asOf,
    queryInterpretation: input.interpretationOverride ?? queryInterpretationOf(
      input.text, outcome, input.episode?.variantCount ?? 0,
    ),
    payload: {
      results,
      nominees,
      truncated,
      hasMore: truncated,
      total,
      candidateTotal: outcome.candidateTotal,
      nomineesNotTruncated: true,
    },
    evidence: {
      vectorGeometryConsistent: outcome.vectorPathUsed,
      ftsCandidates: input.ftsCandidates,
      timeWindowApplied: outcome.timeWindow !== null,
      ledger: input.ledger,
    },
    next_step: nextStepOf(outcome),
    ...(input.vectorPathReason === null && input.quoteRerankUnavailable !== true
      && (typeof input.quoteRejectedByVerification !== 'number'
        || input.quoteRejectedByVerification <= 0)
      ? {}
      : {
          diagnostics: {
            degraded: true as const,
            vectorPathReason: input.vectorPathReason ?? '',
            remedy: 'use_alternative' as Remedy,
            ...(input.quoteRerankUnavailable === true ? { quoteRerankUnavailable: true as const } : {}),
            ...(typeof input.quoteRejectedByVerification === 'number' && input.quoteRejectedByVerification > 0
              ? { quoteRejectedByVerification: input.quoteRejectedByVerification }
              : {}),
          },
        }),
    ...(input.episode === undefined ? {} : { episode: input.episode }),
    trace_id: traceIdOf(input.text, atMs, channel),
    channel,
  };
  return envelope;
}

// ── 编排（消费 TwoStageOutcome）──────────────────────────────────────────

export interface RunGatedSearchResult {
  readonly envelope: MemorySearchEnvelope;
  readonly outcome: TwoStageOutcome;
}

/**
 * 门控召回编排（纯函数式，不持有 IO）：窄柄 searchExplained 返回完整排序全集 →
 * 信封 v2 直映（不重排不加工——编排层排序即最终序）＋verdict 映射＋仪表盘。
 *
 * @param handle 调用方（宿主）注入的记忆窄柄；本函数不打开也不关闭它。
 * @param query  窄查询（批 6 增 skipLedger——情节协议支撑）。
 * @param limit  动态 top-k；作用点=信封 results 投影（nominees 不受限）。
 */
export async function runGatedSearch(
  handle: RuntimeMemoryHandle,
  query: RuntimeSearchQuery,
  limit?: number,
): Promise<RunGatedSearchResult> {
  const outcome = await handle.searchExplained(query);
  const envelope = toEnvelope({
    outcome,
    text: query.text,
    atMs: query.atMs,
    channel: query.channel ?? 'memory-search',
    vectorPathReason: outcome.vectorPathUsed ? null : '向量路不可用（端口缺失/指纹过期/依赖不可用），本次按纯字面执行',
    ftsCandidates: outcome.candidates.filter((c) => c.sources.includes('fts')).length,
    ledger: query.skipLedger === true ? 'skipped-episode' : 'recorded',
    ...(limit === undefined ? {} : { limit }),
  });
  return { envelope, outcome };
}

/** 单查询形态（无变体）：返回信封 + Outcome，供 memory-tools 工具层消费。 */
export async function runSingleQuery(
  handle: RuntimeMemoryHandle,
  query: RuntimeSearchQuery,
  limit?: number,
): Promise<RunGatedSearchResult> {
  return runGatedSearch(handle, query, limit);
}

