/**
 * 词面规范化（L4 批 1 从旧 gate.ts／bm25.ts 抽出迁移保留）。
 *
 * 旧检索栈（gate/bm25）已随批 1 归档，但「NFKC + ASCII 小写 + 空白折叠 + 去首尾」
 * 这一词面规范化口径是**确定性机械闸**，被审计 harness（fixture-guard/decoy）、
 * 漏召数据面与后续批 2 派生层共同消费，故按施工单「机制迁移保留」在此单点定义。
 *
 * 禁止在本文件引入同义词扩展、分词、停用词或任何模型调用——纯函数，无 IO。
 */
import { asciiLower } from '../projection/types.ts';
import { sha256Hex } from '../core/hash.ts';
import type { MemoryCard } from './types.ts';

/** 呈现策略常量（旧 rank.ts 迁移保留，逐字不变）。 */
export const RANK_POLICY = Object.freeze({
  dayMs: 24 * 60 * 60 * 1000,
  zoneOffsetMs: 8 * 60 * 60 * 1000,
  halfLifeMs: 29 * 24 * 60 * 60 * 1000,
  defaultLimit: 10,
  relativeLabelMaxDays: 30,
});

/** 规范化词面：NFKC → ASCII 小写 → 空白折叠 → 去首尾。 */
export function normalizeLexicalText(text: string): string {
  return asciiLower(text.normalize('NFKC')).replace(/\s+/g, ' ').trim();
}

/** 查询词规范化：与 normalizeLexicalText 同口径（旧 bm25.normalizeQuery 同形）。 */
export function normalizeQuery(text: string): string {
  return normalizeLexicalText(text);
}

/**
 * 确定性卡 id（公式沿袭，旧 content-hash.ts 原样迁移，零漂移）：
 * 'mc_'+sha256(JSON.stringify([eventId, sorted(anchorIds)])).slice(0,32)。
 * 锚点排序后规范化 → 序无关。批 2 确定性派生层据此重灌，不得以随机 id 替代。
 */
export function deriveCardId(eventId: string, anchorIds: readonly string[]): string {
  const canonical = JSON.stringify([eventId, [...anchorIds].sort()]);
  return `mc_${sha256Hex(canonical).slice(0, 32)}`;
}

/**
 * v2 卡片内容摘要哈希（同输入面自比，不承担失效判定）。
 *
 * 旧 computeContentHash 的四输入面（anchorJson/displayCuesJson/aliasesJson/discriminator）
 * 全是已移除的旧列，故按 v2 重签：身份 + gist + 召回面五源 + 鉴别面候选 + 消歧句。
 * 公式仍是 sha256(JSON.stringify([...]))，纯函数、零 IO；跨输入面比较一律不做。
 */
export function computeCardContentHash(input: {
  readonly anchorJson: string;
  readonly eventVersion: number;
  readonly gist: string | null;
  readonly keypointWordsJson: string;
  readonly entityWordsJson: string;
  readonly actionPhrasesJson: string;
  readonly timeExpressionsJson: string;
  readonly herWordsJson: string;
  readonly discriminatorCandidatesJson: string;
  readonly disambiguator: string | null;
}): string {
  return sha256Hex(
    JSON.stringify([
      input.anchorJson,
      input.eventVersion,
      input.gist,
      input.keypointWordsJson,
      input.entityWordsJson,
      input.actionPhrasesJson,
      input.timeExpressionsJson,
      input.herWordsJson,
      input.discriminatorCandidatesJson,
      input.disambiguator,
    ]),
  );
}

/**
 * model_words 幂等键（预注册封存稿 §3.1 修订后定值，四元组）。
 * 口径与影子日志 shadowWordIdOf 一致：event_id|event_version|word_norm|origin 管道拼接；
 * 事件新版本产生新键，旧版本行按 event_version 标记作废（封存稿 §3.3）。
 */
export function modelWordId(
  eventId: string,
  eventVersion: number,
  wordNorm: string,
  origin: string,
): string {
  return sha256Hex(`${eventId}|${eventVersion}|${wordNorm}|${origin}`).slice(0, 32);
}

/**
 * 记忆强度（#130 遗忘步进，旧 rank.ts 原样迁移）：
 * k=满几个 29 天遗忘档，strength=floor(hitCount/2^k)。纯整数、跨平台逐字节一致。
 * 只消费 hitCount/lastHitMs —— v2 保留列，与旧 weight 列无关。
 */
export function memoryStrength(
  card: Pick<MemoryCard, 'hitCount' | 'lastHitMs'>,
  nowMs: number,
): number {
  if (card.lastHitMs === null || card.hitCount <= 0) return 0;
  const idleMs = nowMs - card.lastHitMs;
  const k = idleMs <= 0 ? 0 : Math.floor(idleMs / RANK_POLICY.halfLifeMs);
  return Math.floor(card.hitCount / 2 ** k);
}

function localDayIndex(ms: number): number {
  return Math.floor((ms + RANK_POLICY.zoneOffsetMs) / RANK_POLICY.dayMs);
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 人话时间标签：纯函数，锚点注入；只做整日粒度，不碰钟点（旧 rank.ts 原样迁移）。 */
export function humanTimeLabel(occurredMs: number, nowMs: number): string {
  const dayDiff = localDayIndex(nowMs) - localDayIndex(occurredMs);
  if (dayDiff === 0) return '今天';
  if (dayDiff === 1) return '昨天';
  if (dayDiff >= 2 && dayDiff <= RANK_POLICY.relativeLabelMaxDays) return `${dayDiff}天前`;
  const d = new Date(occurredMs + RANK_POLICY.zoneOffsetMs);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}
