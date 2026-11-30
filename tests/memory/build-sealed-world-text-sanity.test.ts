/**
 * 题干文本自洽性红测（工位 10b：tpl6 时段词拼接重叠 ＋ 12 小时制越界 ＋ 同刻异字）。
 *
 * 背景：v1 构造器 tpl6（面试）把 WEEKDAY 槽与 HOUR 槽直接拼接，两半池都含时段词，
 * 产出「周一上午下午2点」「周三午后午后1点半」「周一晚上早上8点」等重复/矛盾时段；
 * 另有 gold/neighbor 钟点同为 18:00、字面不同但时间语义不可分（同刻异字）。
 * 本套断言锁死文本自洽性，覆盖全部 14 模板，今后任何池润色都跑这套。
 *
 * 强制断言（TDD 先红后绿）：
 *  ① 全卷每张卡的 displayCues / indexText 不得出现两个时段词并列共现；
 *  ② 时段前缀与钟点匹配 12 小时制允许区间，越界即红；
 *  ③ 同簇 gold/neighbor 时间规范化后不得相等（星期＋钟点规范化，同刻异字必红）；
 *  ④ tpl6 完整时间串池 20 条全唯一，金标/近邻两半池不交。
 *
 * 纪律：纯构造路径，内存内 buildSealedWorld(固定 seed)，不落任何正式卷产物、不触交接包留档。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  TOTAL_CLUSTERS,
  buildSealedWorld,
} from '../../scripts/build-sealed-world.ts';

// ── 时段词表与规范化口径 ────────────────────────────────────────────────────

/** 时段前缀（含不带钟点的散文词：深夜/黄昏）。 */
const PREFIX_PATTERN = /上午|早上|清晨|中午|午后|下午|傍晚|晚上|晚间|深夜|黄昏/g;

/**
 * 前缀→12 小时制显示数字允许集合（挂「N点」时校验）；散文词（深夜/黄昏）不挂钟点，不参与②。
 * 上午/早上/清晨：1–11；中午：12；午后/下午：12 或 1–6；傍晚/晚上/晚间：6–11。
 */
const HOUR_ALLOWED: Readonly<Record<string, readonly number[]>> = {
  上午: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  早上: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  清晨: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  中午: [12],
  午后: [1, 2, 3, 4, 5, 6, 12],
  下午: [1, 2, 3, 4, 5, 6, 12],
  傍晚: [6, 7, 8, 9, 10, 11],
  晚上: [6, 7, 8, 9, 10, 11],
  晚间: [6, 7, 8, 9, 10, 11],
};

/** 前缀→24 小时制折算（用于同刻比较）；散文词返回 null。 */
function toHour24(prefix: string, hour: number): number | null {
  switch (prefix) {
    case '上午':
    case '早上':
    case '清晨':
      return hour;
    case '中午':
      return 12;
    case '午后':
    case '下午':
      return hour === 12 ? 12 : hour + 12;
    case '傍晚':
    case '晚上':
    case '晚间':
      return hour + 12;
    default:
      return null;
  }
}

const WEEKDAY_INDEX: Readonly<Record<string, number>> = {
  周一: 1, 周二: 2, 周三: 3, 周四: 4, 周五: 5, 周六: 6, 周日: 7,
};

interface NormalizedTime {
  readonly weekday: number;
  readonly hour24: number;
}

/** 从一条文案解析规范化时间（须同时含星期与时段钟点）；解析不出返回 null。 */
function normalizeTime(text: string): NormalizedTime | null {
  const weekdayMatch = text.match(/周[一二三四五六日]/);
  const hourMatch = text.match(/(上午|早上|清晨|中午|午后|下午|傍晚|晚上|晚间)(\d{1,2})点/);
  if (!weekdayMatch || !hourMatch) {
    return null;
  }
  const weekday = WEEKDAY_INDEX[weekdayMatch[0]!];
  const hour = Number(hourMatch[2]);
  const hour24 = toHour24(hourMatch[1]!, hour);
  if (weekday === undefined || hour24 === null) {
    return null;
  }
  return { weekday, hour24 };
}

/** 抽取一条文案中全部时段词。 */
function prefixesOf(text: string): string[] {
  return text.match(PREFIX_PATTERN) ?? [];
}

// ── 收集全卷卡片 ────────────────────────────────────────────────────────────

function allCards() {
  const build = buildSealedWorld();
  assert.equal(build.clusters.length, TOTAL_CLUSTERS, '簇总数与模板×变体一致');
  return build.clusters.flatMap((cluster) =>
    cluster.cards.map((card) => ({ cluster, card })),
  );
}

// ── 断言①：同一文案内不得两个时段词并列共现 ──────────────────────────────────

test('文本自洽①：全卷 displayCues/indexText 不得出现两个时段词并列共现', () => {
  const offenders: string[] = [];
  for (const { cluster, card } of allCards()) {
    const texts = [...card.displayCues, card.indexText];
    for (const text of texts) {
      const prefixes = prefixesOf(text);
      if (prefixes.length >= 2) {
        offenders.push(`${cluster.clusterId}/${card.role}「${text}」时段词=${prefixes.join('、')}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `存在时段词并列共现：\n${offenders.join('\n')}`);
});

// ── 断言②：时段前缀与钟点匹配 12 小时制允许区间 ──────────────────────────────

test('文本自洽②：时段前缀挂钟点不得越 12 小时制允许区间', () => {
  const offenders: string[] = [];
  for (const { cluster, card } of allCards()) {
    const texts = [...card.displayCues, card.indexText];
    for (const text of texts) {
      const matches = text.matchAll(/(上午|早上|清晨|中午|午后|下午|傍晚|晚上|晚间)(\d{1,2})点/g);
      for (const match of matches) {
        const prefix = match[1]!;
        const hour = Number(match[2]);
        const allowed = HOUR_ALLOWED[prefix];
        if (allowed === undefined) {
          continue;
        }
        if (!allowed.includes(hour)) {
          offenders.push(`${cluster.clusterId}/${card.role}「${text}」${prefix}${hour}点 越界（允许 ${allowed.join('/')} 点）`);
        }
      }
    }
  }
  assert.deepEqual(offenders, [], `存在钟点越界：\n${offenders.join('\n')}`);
});

// ── 断言③：同簇 gold/neighbor 规范化时间不得相等（同刻异字必红）───────────────

test('文本自洽③：同簇 gold/neighbor 时间规范化后不得相等', () => {
  const build = buildSealedWorld();
  const offenders: string[] = [];
  for (const cluster of build.clusters) {
    const goldCard = cluster.cards.find((c) => c.role === 'gold')!;
    const neighborCard = cluster.cards.find((c) => c.role === 'neighbor')!;
    const goldText = [...cluster.skeleton.gold, ...goldCard.displayCues].join(' ');
    const neighborText = [...cluster.skeleton.neighbor, ...neighborCard.displayCues].join(' ');
    const goldTime = normalizeTime(goldText);
    const neighborTime = normalizeTime(neighborText);
    if (goldTime === null || neighborTime === null) {
      continue;
    }
    if (goldTime.weekday === neighborTime.weekday && goldTime.hour24 === neighborTime.hour24) {
      offenders.push(
        `${cluster.clusterId} 同刻异字：gold ${JSON.stringify(goldTime)} ↔ neighbor ${JSON.stringify(neighborTime)}`,
      );
    }
  }
  assert.deepEqual(offenders, [], `存在同刻异字：\n${offenders.join('\n')}`);
});

// ── 断言④：tpl6 完整时间串池 20 条全唯一、两半池不交 ────────────────────────

test('文本自洽④：tpl6 时间串池 20 条全唯一，金标/近邻两半池字面不交', async () => {
  // 守卫：池常量须从构造器导出（缺失即红，防空跑通过）。
  const pool = (await import('../../scripts/build-sealed-world.ts'))
    .TPL6_TIME_SLOTS as readonly string[] | undefined;
  assert.ok(pool !== undefined, 'TPL6_TIME_SLOTS 未从构造器导出');
  assert.equal(pool.length, 20, 'tpl6 时间串池须为 20 条');
  assert.equal(new Set(pool).size, pool.length, '时间串全池零字面复用');
  const gold = new Set(pool.slice(0, 10));
  const neighbor = new Set(pool.slice(10, 20));
  const overlap = [...gold].filter((word) => neighbor.has(word));
  assert.deepEqual(overlap, [], `金标/近邻半池撞车：${overlap.join('、')}`);
});
