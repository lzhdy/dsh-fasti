/**
 * L4 批 2 · 确定性派生层（底稿 v2.0 §2.1–§2.3；#123 路线 A「重造不继承」）。
 *
 * 纪律（G1 无环门执法）：纯函数、零 IO／零时钟／零随机／零 LLM／零 DB；
 * 只 import lexical.ts／time-expr.ts／types 契约／core 低层，
 * **不得 import builder/store/assembly/api/adapters**。
 *
 * 判据源：拆批方案批 2 行（要点全量／时间说法＋H7 双形态迁移保留）＋底稿 v2.0
 * +正本 11.12（#123 P1–P5：清洗链与 H7 定值逐字沿用，仅两处 v2 差异：
 * ①「前 3」废弃→全量；②空集回落 `[""]` 废弃→`[]`）。
 *
 * summary 永不产词（裁-4）：要点派生只把 summary 当 H7 反查参照物；时间说法源＝要点 only。
 */

import type { EventRecord } from '../contract/event.ts';
import { normalizeLexicalText } from './lexical.ts';
import { parseTimeExpressions } from './time-expr.ts';
import type { TimeIR } from './types.ts';

/** 单条词形码点上限（超限整条丢弃，不截断——截断会造出原文不存在的词）。 */
export const KEYPOINT_MAX_CODEPOINTS = 40;
/** H7：候选词码点达到该值时执行 summary 字面子串反查。 */
export const H7_MIN_CODEPOINTS = 20;

/** 派生遥测（随 BuildReport 上报，只观测不参与决策——11.12 逐字）。 */
export interface DeriveTelemetry {
  readonly droppedTooLong: number;
  readonly droppedH7: number;
}

export interface KeypointDeriveInput {
  readonly keyPoints: readonly string[];
  /** H7 反查参照物；null 时不反查（放行）。永不产词。 */
  readonly summary: string | null;
}

export interface KeypointDeriveResult extends DeriveTelemetry {
  readonly words: string[];
}

/** H7 双形态反查（正本 11.12 第 4 条逐字沿用）：原始形态与 NFKC 形态任一命中即丢。 */
function hitsH7(candidate: string, normalized: string, summary: string | null): boolean {
  if (summary === null) {
    return false;
  }
  for (const form of [candidate, normalized]) {
    if ([...form].length >= H7_MIN_CODEPOINTS && summary.includes(form)) {
      return true;
    }
  }
  return false;
}

/**
 * 要点词全量派生（正本 11.12 清洗链逐字沿用）：
 * 规范化 → 去重保序 → >40 码点整条丢 → H7 双形态过滤 → 全量返回。
 * v2 差异：无「前 3」截取；空集落 `[]`（不回落 `[""]` 占位）。
 */
export function deriveKeypointWords(input: KeypointDeriveInput): KeypointDeriveResult {
  const seen = new Set<string>();
  const words: string[] = [];
  let droppedTooLong = 0;
  let droppedH7 = 0;

  for (const raw of input.keyPoints) {
    if (typeof raw !== 'string') {
      continue;
    }
    const normalized = normalizeLexicalText(raw);
    if (normalized === '') {
      continue;
    }
    // 去重保序：规范化形态首次出现者留。
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    // 超长整条丢弃（不截断、不补省略号）。
    if ([...normalized].length > KEYPOINT_MAX_CODEPOINTS) {
      droppedTooLong += 1;
      continue;
    }
    // H7 双形态反查（原始 + NFKC 任一命中即丢）。
    if (hitsH7(raw, normalized, input.summary)) {
      droppedH7 += 1;
      continue;
    }
    words.push(normalized);
  }

  return { words, droppedTooLong, droppedH7 };
}

/**
 * 时间说法派生（裁-4：源＝要点 only，summary 永不产词）：
 * 逐条要点跑 parseTimeExpressions → 按 TimeIR.span 回切说法原文 →
 * 规范化 → 去重保序 → 防御性超 40 码点丢弃。
 */
export function deriveTimeExpressions(keyPoints: readonly string[]): { expressions: string[] } {
  const seen = new Set<string>();
  const expressions: string[] = [];

  for (const source of keyPoints) {
    if (typeof source !== 'string' || source === '') {
      continue;
    }
    const irs: readonly TimeIR[] = parseTimeExpressions(source);
    for (const ir of irs) {
      const [start, end] = ir.span;
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > source.length) {
        // 防御：非法 span 不产词（宁空勿错，绝不猜）。
        continue;
      }
      const surface = source.slice(start, end);
      const normalized = normalizeLexicalText(surface);
      if (normalized === '' || seen.has(normalized)) {
        continue;
      }
      if ([...normalized].length > KEYPOINT_MAX_CODEPOINTS) {
        continue;
      }
      seen.add(normalized);
      expressions.push(normalized);
    }
  }

  return { expressions };
}

/** 卡面五源 + 鉴别面字段 + 遥测（纯函数，builder 落地用）。 */
export interface CardFace {
  readonly keypointWordsJson: string;
  readonly entityWordsJson: string;
  readonly actionPhrasesJson: string;
  readonly timeExpressionsJson: string;
  readonly herWordsJson: string;
  readonly gist: string | null;
  readonly drillRequired: 0 | 1;
  readonly discriminatorCandidatesJson: string;
  readonly disambiguator: string | null;
  readonly droppedTooLong: number;
  readonly droppedH7: number;
}

/**
 * 卡面总装（§2.5 定值表）：
 * - 三空源（entity/action/her）本批恒 `[]`（裁-1：宁可没有函数，不可假装能派生）；
 * - gist 透传（closure 校验链批 3 已担，builder 不校验不改写）；
 * - drill_required 恒 1（「必须下钻」结构标志）；
 * - discriminator_candidates / disambiguator 恒空（批 10 / 派生未定值）。
 */
export function buildCardFace(event: EventRecord): CardFace {
  const kp = deriveKeypointWords({ keyPoints: event.key_points, summary: event.summary });
  const time = deriveTimeExpressions(event.key_points);
  return {
    keypointWordsJson: JSON.stringify(kp.words),
    entityWordsJson: '[]',
    actionPhrasesJson: '[]',
    timeExpressionsJson: JSON.stringify(time.expressions),
    herWordsJson: '[]',
    gist: event.gist ?? null,
    drillRequired: 1,
    discriminatorCandidatesJson: '[]',
    disambiguator: null,
    droppedTooLong: kp.droppedTooLong,
    droppedH7: kp.droppedH7,
  };
}
