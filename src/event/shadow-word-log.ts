/**
 * 影子词日志 —— `state/model-word-shadow.jsonl`（K9 立项件，批 3 影子期前置改造）。
 *
 * 解冻前（影子期）：摘要员顺产 keywords/synonyms 候选词，只落本 append-only 日志——
 * 不进任何检索面/卡面/FTS（影子期三隔离，预注册封存稿 §3.2 第 5 道）。
 *
 * K9 立项件定值：
 *  - **金标**＝重放等价红测：逐行重放后读回行与落盘行逐字节相等（row_hash_sum）；
 *  - **重建协议**＝逐行重放（append 幂等，同键只留单行）；
 *  - **保留期**＝不轮转，永久保留至解冻程序终止；
 *  - 幂等键 `id`＝sha256(`event_id|event_version|word_norm|origin`) 前 32（预注册 §3.1）。
 *
 * 纪律：
 *  - append-only 无更新/删除口（冻结面同款自证）；
 *  - 写失败**吞错＋遥测计数**（观测丢失不是事实丢失，#171 纪律），绝不阻闭合管线；
 *  - `sensitive` 恒 0＋分期预留：完整敏感筛随 L4 记忆层批（底稿 §2.3 sensitive 机制扩展）；
 *    影子期三隔离兜底（不进任何检索面，暴露面为零）——此为**分期落地非豁免**，
 *    问题清单已登记（红线 4）；本批不得自造敏感词表。
 *  - 读口仅供离线回放器（回放器不在本批）；运行回路零读取、零行为影响（红线 7）。
 */

import path from 'node:path';

import { CorruptedError } from '../core/errors.ts';
import { appendJsonl, readJsonlFile } from '../core/jsonl.ts';
import { sha256Hex } from '../core/hash.ts';
import { normalizeLexicalText } from '../core/text.ts';

/** 影子词日志文件名（落在数据根 `state/` 下，与 closure-failures.jsonl 并列）。 */
export const MODEL_WORD_SHADOW_FILE = 'model-word-shadow.jsonl';

/** 词的来源通道（解冻材料 §3.3 来源标记强制：结构化字段，不靠话术）。 */
export type ShadowWordOrigin = 'model-keyword' | 'model-synonym';

/** 影子日志一行。 */
export interface ShadowWordRow {
  /** 幂等键：sha256(`event_id|event_version|word_norm|origin`) 前 32（预注册 §3.1）。 */
  id: string;
  event_id: string;
  event_version: number;
  origin: ShadowWordOrigin;
  /** 原样词形。 */
  word: string;
  /** normalizeLexicalText(word)。 */
  word_norm: string;
  /** sha256(word_norm)。 */
  word_hash: string;
  at_ms: number;
  /** 同 LLMSummarizeResponse.model（溯源链既有值；不可得留空不伪造——红线 5）。 */
  fp_model: string | null;
  /** sha256(KEYWORD_PROMPT_SEGMENT)——封侧门基线逐行落账（Q-N4）。 */
  fp_prompt: string;
  /** 敏感筛分期预留位：恒 0（红线 4）。 */
  sensitive: 0;
}

/** 落行入参（id/word_norm/word_hash/sensitive 由 buildShadowWordRow 统一铸造）。 */
export interface ShadowWordInput {
  event_id: string;
  event_version: number;
  origin: ShadowWordOrigin;
  word: string;
  at_ms: number;
  fp_model: string | null;
  fp_prompt: string;
}

/** 影子词日志文件路径。 */
export function modelWordShadowPathOf(dir: string): string {
  return path.join(dir, MODEL_WORD_SHADOW_FILE);
}

/** 幂等键（预注册 §3.1 定值）。 */
export function shadowWordIdOf(
  eventId: string,
  eventVersion: number,
  wordNorm: string,
  origin: ShadowWordOrigin,
): string {
  return sha256Hex(`${eventId}|${eventVersion}|${wordNorm}|${origin}`).slice(0, 32);
}

/** 铸造一行（规范化/哈希/幂等键/sensitive 位单点生成）。 */
export function buildShadowWordRow(input: ShadowWordInput): ShadowWordRow {
  const wordNorm = normalizeLexicalText(input.word);
  return {
    id: shadowWordIdOf(input.event_id, input.event_version, wordNorm, input.origin),
    event_id: input.event_id,
    event_version: input.event_version,
    origin: input.origin,
    word: input.word,
    word_norm: wordNorm,
    word_hash: sha256Hex(wordNorm),
    at_ms: input.at_ms,
    fp_model: input.fp_model,
    fp_prompt: input.fp_prompt,
    sensitive: 0,
  };
}

// ── 写失败遥测计数（观测面随观测面批接入；丢弃必须可数，不静默）────────────
const stats = { rowsAppended: 0, rowsSkipped: 0, writeFailures: 0 };
export function shadowWordLogStats(): { rowsAppended: number; rowsSkipped: number; writeFailures: number } {
  return { ...stats };
}
export function resetShadowWordLogStats(): void {
  stats.rowsAppended = 0;
  stats.rowsSkipped = 0;
  stats.writeFailures = 0;
}

/**
 * 逐行追加（幂等：同键只留单行）。
 *
 * 写失败（含读口损坏导致无法判定幂等的整批）吞错＋计数，绝不抛——
 * 影子写入不阻闭合管线；观测丢失不是事实丢失（#171）。
 */
export function appendShadowWords(dir: string, rows: readonly ShadowWordRow[]): void {
  let existing: Set<string>;
  try {
    existing = new Set(readShadowWords(dir).map((row) => row.id));
  } catch {
    stats.writeFailures += rows.length;
    return;
  }
  for (const row of rows) {
    if (existing.has(row.id)) {
      stats.rowsSkipped += 1;
      continue;
    }
    try {
      appendJsonl(modelWordShadowPathOf(dir), row);
      existing.add(row.id);
      stats.rowsAppended += 1;
    } catch {
      stats.writeFailures += 1;
    }
  }
}

/** 行形状校验：自产自读，形状不对＝被外力改过——显式报错，不静默跳过。 */
function assertShadowWordRow(row: unknown, source: string): ShadowWordRow {
  if (row === null || typeof row !== 'object') {
    throw new CorruptedError(`影子词日志行必须是对象（${source}）`);
  }
  const r = row as Record<string, unknown>;
  if (typeof r['id'] !== 'string' || r['id'] === '') {
    throw new CorruptedError(`影子词日志行缺 id（${source}）`);
  }
  if (typeof r['event_id'] !== 'string' || r['event_id'] === '') {
    throw new CorruptedError(`影子词日志行缺 event_id（${source}）`);
  }
  if (typeof r['event_version'] !== 'number' || !Number.isInteger(r['event_version'])) {
    throw new CorruptedError(`影子词日志行 event_version 必须是整数（${source}）`);
  }
  if (r['origin'] !== 'model-keyword' && r['origin'] !== 'model-synonym') {
    throw new CorruptedError(`影子词日志行 origin 越界（${source}）`);
  }
  if (typeof r['word'] !== 'string' || typeof r['word_norm'] !== 'string' || typeof r['word_hash'] !== 'string') {
    throw new CorruptedError(`影子词日志行词形字段必须是字符串（${source}）`);
  }
  if (typeof r['at_ms'] !== 'number') {
    throw new CorruptedError(`影子词日志行 at_ms 必须是数字（${source}）`);
  }
  if (r['fp_model'] !== null && typeof r['fp_model'] !== 'string') {
    throw new CorruptedError(`影子词日志行 fp_model 必须是字符串或 null（${source}）`);
  }
  if (typeof r['fp_prompt'] !== 'string') {
    throw new CorruptedError(`影子词日志行缺 fp_prompt（${source}）`);
  }
  if (r['sensitive'] !== 0) {
    throw new CorruptedError(`影子词日志行 sensitive 必须是 0（${source}）`);
  }
  return row as ShadowWordRow;
}

/**
 * 读口（供离线回放器）——末行截断容忍（进程可能在 append 中途被 kill 留半行），
 * 中间行坏仍抛 CorruptedError。
 */
export function readShadowWords(dir: string): ShadowWordRow[] {
  const filePath = modelWordShadowPathOf(dir);
  const rows = readJsonlFile<unknown>(filePath, { tolerant: true });
  return rows.map((row) => assertShadowWordRow(row, filePath));
}
