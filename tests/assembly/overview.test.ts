/**
 * 工位 7 · 甲′「引用指针链露出＋查询一次给齐」红测（五类先红后绿）。
 *
 * 测试口径：以替身 SourceLookupPort 驱动装配层纯编排 composeMemoryOverview——
 * 不重造索引库、不打真实网络、不读真实库；下钻门/检索门均为内存替身。
 *
 * 五类：
 *  O1 一次给齐信封三段齐全（卡链头＋二级真源速览＋原文定位字段都在）；
 *  O2 拼装不穿墙（memory-tools 不依赖 source-lookup；编排路径依赖方向锁死）；
 *  O3 她视角一次调用：内部只走检索门＋第②跳，第③跳 resolveRawText 零调用；
 *  O4 默认响应不含 raw 全文/RawTurnView 正文（显式下钻才给）；
 *  O5 未命中/空轮不伪造：速览/定位段缺席或空，不编造 shard/seq/正文。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { toEnvelope } from '../../src/assembly/index.ts';
import type { MemorySearchEnvelope, ResultCard } from '../../src/assembly/index.ts';
import {
  composeMemoryOverview,
  type MemoryOverviewEnvelope,
} from '../../src/assembly/overview.ts';
import type {
  ExperienceSummaryView,
  SourceLookupPort,
} from '../../src/assembly/source-lookup.ts';
import type { TwoStageOutcome, AcceptedCard, NomineeCard } from '../../src/memory/search.ts';
import type { MemoryCard } from '../../src/memory/types.ts';
import { projectExperienceSummary } from '../../src/projection/types.ts';
import { makeExperience } from '../helpers.ts';

const AT = Date.parse('2026-06-15T08:00:00.000Z');
const CHANNEL = 'dsh-test';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function card(id: string, kp: string[] = ['退押金'], anchorJson = '["exp1"]'): MemoryCard {
  return {
    cardId: id, eventId: `ev-${id}`, eventVersion: 1, anchorJson, channel: CHANNEL,
    gist: `${id} 的摘要`, drillRequired: 0, keypointWordsJson: JSON.stringify(kp),
    entityWordsJson: '[]', actionPhrasesJson: '[]', timeExpressionsJson: '[]',
    herWordsJson: '[]', discriminatorCandidatesJson: '[]', disambiguator: null,
    occurredMs: AT - 86400000, endedMs: AT - 86400000, validMs: AT - 10 * 86400000,
    invalidMs: null, createdMs: AT - 10 * 86400000, expiredMs: null, status: 'active',
    contentHash: `hash-${id}`, hitCount: 0, lastHitMs: null,
  } as MemoryCard;
}

function accepted(id: string, kp: string[], anchorJson?: string): AcceptedCard {
  return { card: card(id, kp, anchorJson), evidenceWords: kp, evidenceSources: ['keypoint'], vectorScore: null };
}

function nominee(id: string, score: number): NomineeCard {
  return { card: card(id, ['归还保证金']), vectorScore: score, evidenceHint: ['押金'], atMs: AT };
}

function outcome(overrides: Partial<TwoStageOutcome> = {}): TwoStageOutcome {
  return {
    status: 'hit', reason: null, candidates: [{ cardId: 'mc_hit_1', sources: ['fts'] }],
    accepted: [accepted('mc_hit_1', ['退押金'])], nominees: [], rejected: [],
    candidateTotal: 1, vectorPathUsed: false, ablationApplied: [], timeWindow: null,
    ...overrides,
  };
}

function envelopeOf(overrides: Partial<TwoStageOutcome> = {}): MemorySearchEnvelope {
  return toEnvelope({
    outcome: outcome(overrides), text: '退押金', atMs: AT, channel: CHANNEL,
    vectorPathReason: null, ftsCandidates: 1, ledger: 'recorded',
  });
}

function summaryFixture(): ExperienceSummaryView {
  return projectExperienceSummary(makeExperience({
    observation: { cue: '排查门控召回漏召' },
  }));
}

/** 替身端口：记录调用；summaryByAnchor 按表返，resolveRawText 调到即红。 */
function fakePort(
  summaryById: Readonly<Record<string, ExperienceSummaryView | null>>,
): { port: SourceLookupPort; summaryCalls: string[]; rawCalls: number } {
  const summaryCalls: string[] = [];
  let rawCalls = 0;
  const port: SourceLookupPort = {
    async summaryByAnchor(anchorId: string): Promise<ExperienceSummaryView | null> {
      summaryCalls.push(anchorId);
      return summaryById[anchorId] ?? null;
    },
    async eventPointers(): Promise<null> {
      return null;
    },
    async resolveRawText(): Promise<never> {
      rawCalls += 1;
      throw new Error('O4 红测：默认一次给齐响应不得触发第③跳 resolveRawText');
    },
  };
  return { port, summaryCalls, get rawCalls() { return rawCalls; } };
}

// ── O1 三段齐全 ──────────────────────────────────────────────────────────────

test('O1 一次给齐：命中卡带回链头（eventId/eventVersion/anchorIds）＋速览段＋定位段', async () => {
  const summary = summaryFixture();
  const { port } = fakePort({ exp1: summary });

  const overview = await composeMemoryOverview(envelopeOf(), port);

  assert.equal(overview.channel, CHANNEL);
  assert.equal(overview.cards.length, 1);
  const [seg] = overview.cards;
  assert.ok(seg !== undefined);

  // (a) 卡段：链头三键在场（卡 → events 二级真源回溯键）。
  assert.equal(seg.cardId, 'mc_hit_1');
  assert.equal(seg.eventId, 'ev-mc_hit_1');
  assert.equal(seg.eventVersion, 1);
  assert.deepEqual(seg.anchorIds, ['exp1']);
  assert.equal(seg.gist, 'mc_hit_1 的摘要');

  // (b) 二级真源速览段：ExperienceSummaryView 白名单投影原样在位。
  assert.equal(seg.anchorSegments.length, 1);
  const [anchor] = seg.anchorSegments;
  assert.ok(anchor !== undefined);
  assert.equal(anchor.anchorId, 'exp1');
  assert.equal(anchor.summary?.id, summary.id);
  assert.deepEqual(
    Object.keys(anchor.summary ?? {}).sort(),
    ['cue', 'id', 'initiation', 'kind', 'occurredAt', 'recordedAt', 'scene', 'tick'].sort(),
  );

  // (c) 原文定位段：Pointer 定位字段在场（id/channel）；不带正文。
  assert.equal(anchor.locator.id, 'exp1');
  assert.equal(anchor.locator.channel, CHANNEL);
});

// ── O2 拼装不穿墙 ────────────────────────────────────────────────────────────

test('O2 依赖方向：memory-tools.ts import 图零 source-lookup；overview 编排不碰第③跳端口', () => {
  const toolsSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'assembly', 'memory-tools.ts'), 'utf8',
  );
  const specifiers = [...toolsSrc.matchAll(/(?:import|export)\s+(?:type\s+)?[^'"]*from\s+['"]([^'"]+)['"]/g)]
    .map((m) => m[1])
    .filter((s): s is string => s !== undefined);
  for (const spec of specifiers) {
    assert.ok(!spec.includes('source-lookup'), `memory-tools 不得依赖 source-lookup：${spec}`);
  }

  // 与 M6 门 stripTsComments 同口径：剥块/行注释，只判可执行代码（注释提及不触发）。
  const stripComments = (text: string): string => text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.split('//')[0] ?? '')
    .join('\n');
  const overviewCode = stripComments(fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'assembly', 'overview.ts'), 'utf8',
  ));
  // 编排模块只做检索门信封投影＋第②跳摘要装配，绝不引用第③跳原文解析。
  assert.ok(!/resolveRawText/.test(overviewCode), 'overview 编排不得调用第③跳 resolveRawText');
  assert.ok(!/RawTurnView|RawTurnLookupView/.test(overviewCode), 'overview 编排不得引用原文行 DTO');
});

// ── O3 她视角一次调用：无需自发第②③跳 ────────────────────────────────────────

test('O3 一次调用封装多跳：内部只按锚点发第②跳；第③跳零调用；调用方无需自行下钻', async () => {
  const summary = summaryFixture();
  const { port, summaryCalls, rawCalls } = fakePort({ exp1: summary });

  const overview = await composeMemoryOverview(envelopeOf(), port);

  assert.deepEqual(summaryCalls, ['exp1'], '每个锚点恰发一次 summaryByAnchor');
  assert.equal(rawCalls, 0, '第③跳 resolveRawText 零调用');
  assert.equal(overview.cards.length, 1);
});

// ── O4 默认响应不含 raw 全文 ──────────────────────────────────────────────────

test('O4 按需下钻：默认信封 JSON 无 rawText/turns/raw_text/observation，定位段不带正文', async () => {
  const summary = summaryFixture();
  const { port } = fakePort({ exp1: summary });

  const overview = await composeMemoryOverview(envelopeOf(), port);
  const json = JSON.stringify(overview);

  for (const leaked of ['rawText', 'raw_text', 'turns', 'observation', 'contentHash', 'aliasesJson']) {
    assert.ok(!json.includes(leaked), `一次给齐信封不得泄漏 ${leaked}`);
  }
  const locator = overview.cards[0]?.anchorSegments[0]?.locator;
  assert.ok(locator !== undefined);
  assert.deepEqual(Object.keys(locator).sort(), ['channel', 'id'].sort(), '定位段只给定位键');
});

// ── O5 未命中/空轮不伪造 ──────────────────────────────────────────────────────

test('O5a 摘要未命中：summary 置 null，定位段仍在，不编造速览内容', async () => {
  const { port } = fakePort({}); // exp1 查无此经历
  const overview = await composeMemoryOverview(envelopeOf(), port);

  const anchor = overview.cards[0]?.anchorSegments[0];
  assert.ok(anchor !== undefined);
  assert.equal(anchor.summary, null);
  assert.equal(anchor.locator.id, 'exp1');
  assert.equal(anchor.locator.channel, CHANNEL);
});

test('O5b 下钻端口缺席：全部速览段 null，定位段按盖章通道给出，不伪造 shard/seq', async () => {
  const overview = await composeMemoryOverview(envelopeOf(), null);

  const anchor = overview.cards[0]?.anchorSegments[0];
  assert.ok(anchor !== undefined);
  assert.equal(anchor.summary, null);
  assert.equal(anchor.locator.id, 'exp1');
  assert.equal(anchor.locator.channel, CHANNEL);
  assert.equal(anchor.locator.shard, undefined);
  assert.equal(anchor.locator.seq, undefined);
});

test('O5c 空轮（无命中卡）：cards 为空数组，不挂任何速览/定位段', async () => {
  const empty = envelopeOf({ status: 'no-match', reason: 'no-candidates', accepted: [], nominees: [], candidateTotal: 0 });
  const { port } = fakePort({});
  const overview = await composeMemoryOverview(empty, port);
  assert.deepEqual(overview.cards, []);
});

test('O5d 脏形状摘要：键集守卫拒收，按 null 处理，不把污染 DTO 带上桥', async () => {
  const dirty = { id: 'exp1', rogue: '走私键' } as unknown as ExperienceSummaryView;
  const { port } = fakePort({ exp1: dirty });
  const overview = await composeMemoryOverview(envelopeOf(), port);
  assert.equal(overview.cards[0]?.anchorSegments[0]?.summary, null);
});

// ── 类型隔离：overview 段 DTO 与 GatedCardView 双向不可赋值（既有墙不拆）────────

import type { GatedCardView } from '../../src/assembly/memory-tools.ts';

type Assert<T extends true> = T;
type NotAssignable<Sub, Super> = Sub extends Super ? false : true;
type _overviewCardNotGate = Assert<NotAssignable<MemoryOverviewEnvelope, GatedCardView>>;
type _gateNotOverview = Assert<NotAssignable<GatedCardView, MemoryOverviewEnvelope>>;
void (null as unknown as ResultCard);
