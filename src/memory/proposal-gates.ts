/**
 * L4 · D-2 提议区与闸门（契约 FasTI-L4-D2 提议区与闸门规则契约 v1.0 草案，2026-11-30）。
 *
 * 性质：无环 leaf 纯函数层。
 *  - 不 import store.ts 及其闭包内模块；不接生产热路径（src/ 生产文件不得 import 本模块）；
 *  - 闸门是唯一准入判据，模型输出只是输入原料；任一闸不过 → 不进提议区，落遥测计数；
 *  - 写路径默认关闭：本模块只回 admitted 行集合 + stats，不创建/接线任何生产 INSERT；
 *  - G-6 敏感筛分期预留：droppedSensitive 恒 0，本模块不自造敏感词表（shadow-word-log.ts:16 口径）；
 *  - G-8 键形无关：幂等键由调用方铸造为输入，闸门内不构造键（四元组 lexical.modelWordId，
 *    与影子日志 shadowWordIdOf 同口径，见契约 §4 修订案）。
 *
 * 双通道差别化（契约 §2，解冻材料 §3.3 定值，不可合并）：
 *  - model-keyword：过 G-1~G-8 全部（含 G-7 锚定硬闸，防幻觉词）；
 *  - model-synonym：过 G-1~G-6、G-8，免 G-7（同义扩展天然可能不在原文中）。
 */

import { normalizeLexicalText } from './lexical.ts';
import { KEYPOINT_MAX_CODEPOINTS, H7_MIN_CODEPOINTS } from './card-derive.ts';
import { sha256Hex } from '../core/hash.ts';

/** 词的来源通道（与 shadow-word-log.ts:33 同一受控词表）。 */
export type ProposalOrigin = 'model-keyword' | 'model-synonym';

/** 闸门拒收原因码（受控词表；不写原始判定话术、不写查询原文）。 */
export type DroppedReason =
  | 'droppedEmpty'
  | 'droppedTooLong'
  | 'droppedH7'
  | 'droppedDuplicate'
  | 'droppedVetoed'
  | 'droppedSensitive'
  | 'droppedUnanchored'
  | 'droppedIdempotent';

/** 提议候选（id 由调用方铸造；闸门内不构造幂等键）。 */
export interface ProposalCandidateInput {
  /** 幂等键（键形无关：四元组 lexical.modelWordId 给出；本模块只消费字符串）。 */
  readonly id: string;
  readonly cardId: string;
  readonly eventId: string;
  readonly eventVersion: number;
  readonly origin: ProposalOrigin;
  /** 原样词形。 */
  readonly word: string;
  /** 产出模型指纹（不可得留 null，不伪造——红线 5 同影子日志口径）。 */
  readonly fpProduce: string | null;
  readonly atMs: number;
}

/**
 * G-7 锚定面：raw 段 + key_points。
 * summary 永排除（拍-Ⅵ），故本形状刻意不含 summary——结构上无法拿摘要做锚。
 */
export interface AnchorableEventFace {
  readonly rawTexts: readonly string[];
  readonly keyPoints: readonly string[];
}

/** G-4 卡面五源（keypoint/entity/action/her_words/discriminator_candidates）JSON 数组。 */
export interface ProposalCardFace {
  readonly cardId: string;
  readonly keypointWordsJson: string;
  readonly entityWordsJson: string;
  readonly actionPhrasesJson: string;
  readonly herWordsJson: string;
  readonly discriminatorCandidatesJson: string;
}

/** 闸门上下文：卡面五源、H7 参照物 summary、锚定面、否决词表（数据输入）、已存在 id 集。 */
export interface ProposalGateContext {
  readonly cardFace: ProposalCardFace;
  /** H7 反查参照物；null 时不反查（放行）。永不产词。 */
  readonly eventSummary: string | null;
  readonly anchorable: AnchorableEventFace;
  /** 否决词表：调用方注入的数据输入；模块不自造词表。 */
  readonly vetoWords: readonly string[];
  /** 提议区已存在 id 集（G-8）；键形无关。 */
  readonly existingIds: ReadonlySet<string>;
}

/** 提议区一行（admitted 形态；confirmed 恒 0，转正前不得进任何检索面）。 */
export interface ProposalWordRow {
  readonly id: string;
  readonly cardId: string;
  readonly eventId: string;
  readonly eventVersion: number;
  readonly origin: ProposalOrigin;
  readonly word: string;
  readonly wordNorm: string;
  readonly wordHash: string;
  /** 0=未确认（提议区）；本批恒 0。 */
  readonly confirmed: 0;
  /** 0=未否决；否决词永不进召回面，由 G-5 在准入前拦截。 */
  readonly vetoed: 0;
  readonly fpProduce: string | null;
  readonly atMs: number;
}

/** 闸门遥测（契约 §3；droppedSensitive 当前恒 0，不得被当成已实现）。 */
export interface ProposalGateStats {
  readonly proposed: number;
  readonly admitted: number;
  readonly droppedEmpty: number;
  readonly droppedTooLong: number;
  readonly droppedH7: number;
  readonly droppedDuplicate: number;
  readonly droppedVetoed: number;
  readonly droppedSensitive: number;
  readonly droppedUnanchored: number;
  readonly droppedIdempotent: number;
}

/** 内部可变计数（对外快照为只读 ProposalGateStats）。 */
type MutableStats = { -readonly [K in keyof ProposalGateStats]: number };

function emptyStats(): MutableStats {
  return {
    proposed: 0,
    admitted: 0,
    droppedEmpty: 0,
    droppedTooLong: 0,
    droppedH7: 0,
    droppedDuplicate: 0,
    droppedVetoed: 0,
    droppedSensitive: 0,
    droppedUnanchored: 0,
    droppedIdempotent: 0,
  };
}

/** 丢弃计数总和（守恒自检用）。 */
export function droppedTotal(stats: ProposalGateStats): number {
  return (
    stats.droppedEmpty +
    stats.droppedTooLong +
    stats.droppedH7 +
    stats.droppedDuplicate +
    stats.droppedVetoed +
    stats.droppedSensitive +
    stats.droppedUnanchored +
    stats.droppedIdempotent
  );
}

/** 守恒自检：proposed === admitted + Σ dropped*（不得有「消失的词」）。 */
export function assertProposalGateConservation(stats: ProposalGateStats): void {
  const dropped = droppedTotal(stats);
  if (stats.proposed !== stats.admitted + dropped) {
    throw new Error(
      `提议区闸门遥测守恒失败: proposed=${stats.proposed} admitted=${stats.admitted} dropped=${dropped}`,
    );
  }
}

/** 解析卡面 JSON 字符串数组；非法/非数组/含非字符串项 → []（防御，不崩）。 */
function parseWordArray(json: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === 'string');
}

/** G-1：规范化后非空。 */
function passesG1Empty(wordNorm: string): boolean {
  return wordNorm !== '';
}

/** G-2：码点数 ≤ KEYPOINT_MAX_CODEPOINTS（常量复用 card-derive，勿魔数）。 */
function passesG2TooLong(wordNorm: string): boolean {
  return [...wordNorm].length <= KEYPOINT_MAX_CODEPOINTS;
}

/** G-3：H7 照抄防御——码点 ≥20 且被 summary 字面连续包含（原始/NFKC 双形态任一命中）。 */
function hitsG3H7(rawWord: string, wordNorm: string, summary: string | null): boolean {
  if (summary === null) return false;
  for (const form of [rawWord, wordNorm]) {
    if ([...form].length >= H7_MIN_CODEPOINTS && summary.includes(form)) return true;
  }
  return false;
}

/** G-4：word_norm 已在该卡五源任一（精确相等，非包含、非近似）。 */
function hitsG4Duplicate(wordNorm: string, cardFace: ProposalCardFace): boolean {
  const sources = [
    parseWordArray(cardFace.keypointWordsJson),
    parseWordArray(cardFace.entityWordsJson),
    parseWordArray(cardFace.actionPhrasesJson),
    parseWordArray(cardFace.herWordsJson),
    parseWordArray(cardFace.discriminatorCandidatesJson),
  ];
  return sources.some((source) => source.includes(wordNorm));
}

/** G-5：命中否决词表（词表为数据输入；表项同口径规范化后精确相等）。 */
function hitsG5Vetoed(wordNorm: string, vetoWords: readonly string[]): boolean {
  const vetoNorm = new Set(vetoWords.map((v) => normalizeLexicalText(v)));
  return vetoNorm.has(wordNorm);
}

/**
 * G-7：锚定（仅 model-keyword）。词必须能在 raw 或 key_points 中逐字找到；
 * summary 永排除（本上下文形状不含 summary）。model-synonym 免 G-7。
 */
function hitsG7Unanchored(word: string, anchorable: AnchorableEventFace): boolean {
  if (word === '') return false;
  const sources = [...anchorable.rawTexts, ...anchorable.keyPoints];
  return !sources.some((source) => source.includes(word));
}

/** G-8：id 已在提议区（含本批已采纳行）。键形无关，不构造键。 */
function hitsG8Idempotent(id: string, existingIds: ReadonlySet<string>): boolean {
  return existingIds.has(id);
}

/** 单条裁决结果（判别联合：admitted=true 才携带行）。 */
export interface GateOutcome {
  readonly admitted: boolean;
  readonly reason: DroppedReason | null;
  readonly row: ProposalWordRow | null;
}

/** 逐条过闸（G-1→G-2→G-3→G-4→G-5→G-6(恒0)→G-7(仅keyword)→G-8）。 */
function evaluate(
  candidate: ProposalCandidateInput,
  context: ProposalGateContext,
  admittedIds: ReadonlySet<string>,
): GateOutcome {
  const wordNorm = normalizeLexicalText(candidate.word);

  if (!passesG1Empty(wordNorm)) return { admitted: false, reason: 'droppedEmpty', row: null };
  if (!passesG2TooLong(wordNorm)) return { admitted: false, reason: 'droppedTooLong', row: null };
  if (hitsG3H7(candidate.word, wordNorm, context.eventSummary)) {
    return { admitted: false, reason: 'droppedH7', row: null };
  }
  if (hitsG4Duplicate(wordNorm, context.cardFace)) {
    return { admitted: false, reason: 'droppedDuplicate', row: null };
  }
  if (hitsG5Vetoed(wordNorm, context.vetoWords)) {
    return { admitted: false, reason: 'droppedVetoed', row: null };
  }
  // G-6 敏感筛：分期预留，当前未实现，droppedSensitive 恒 0（不越线自造词表）。
  if (candidate.origin === 'model-keyword' && hitsG7Unanchored(candidate.word, context.anchorable)) {
    return { admitted: false, reason: 'droppedUnanchored', row: null };
  }
  if (hitsG8Idempotent(candidate.id, admittedIds)) {
    return { admitted: false, reason: 'droppedIdempotent', row: null };
  }

  const row: ProposalWordRow = {
    id: candidate.id,
    cardId: candidate.cardId,
    eventId: candidate.eventId,
    eventVersion: candidate.eventVersion,
    origin: candidate.origin,
    word: candidate.word,
    wordNorm,
    wordHash: sha256Hex(wordNorm),
    confirmed: 0,
    vetoed: 0,
    fpProduce: candidate.fpProduce,
    atMs: candidate.atMs,
  };
  return { admitted: true, reason: null, row };
}

/** 批量过闸结果：admitted 行集合 + 遥测；纯函数，零 IO。 */
export interface ProposalBatchGateResult {
  readonly admitted: readonly ProposalWordRow[];
  readonly stats: ProposalGateStats;
}

/**
 * 提议批量过闸（纯管线）。
 * 批内幂等：同 id 第二次进入即被 G-8 拦截（同键只留一行）。
 */
export function runProposalGates(
  candidates: readonly ProposalCandidateInput[],
  context: ProposalGateContext,
): ProposalBatchGateResult {
  const stats = emptyStats();
  const admitted: ProposalWordRow[] = [];
  const admittedIds = new Set<string>(context.existingIds);

  for (const candidate of candidates) {
    stats.proposed += 1;
    const outcome = evaluate(candidate, context, admittedIds);
    if (outcome.admitted && outcome.row !== null) {
      admitted.push(outcome.row);
      admittedIds.add(outcome.row.id);
      stats.admitted += 1;
    } else if (outcome.reason !== null) {
      stats[outcome.reason] += 1;
    }
  }

  assertProposalGateConservation(stats);
  return { admitted, stats: { ...stats } };
}

/**
 * 提议区写入端口（默认关闭）。
 * enabled=false 时 write 不得被调用；生产 INSERT 路径本期不创建、不接线。
 */
export interface ProposalSink {
  readonly enabled: boolean;
  write(rows: readonly ProposalWordRow[]): void;
}

/** 默认关闭的空 sink：enabled=false，write 为无操作占位。 */
export const disabledProposalSink: ProposalSink = {
  enabled: false,
  write: () => {},
};

/** 批量结果附写入计数（rowsWritten=0 当且仅当 sink 未启用）。 */
export interface ProposalBatchResult extends ProposalBatchGateResult {
  readonly rowsWritten: number;
}

/**
 * 提议区写入编排（纯函数形态）：返回 admitted 行集合 + stats；
 * sink 缺省或禁用 → 零写入（rowsWritten=0，write 零调用）。
 * 本函数不接触任何 DB/文件句柄；生产接线的硬前置＝解冻程序（影子期未启动、解冻未授权）。
 */
export function runProposalBatch(input: {
  readonly candidates: readonly ProposalCandidateInput[];
  readonly context: ProposalGateContext;
  readonly sink?: ProposalSink;
}): ProposalBatchResult {
  const gateResult = runProposalGates(input.candidates, input.context);
  const sink = input.sink ?? disabledProposalSink;
  let rowsWritten = 0;
  if (sink.enabled) {
    sink.write(gateResult.admitted);
    rowsWritten = gateResult.admitted.length;
  }
  return { ...gateResult, rowsWritten };
}
