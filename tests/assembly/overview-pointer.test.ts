/**
 * 工位 8 · ④-B A 路线红测：定位段 shard/seq 经二级事件条目一跳取得（卡上永不抄 L1 物理定位）。
 *
 * 三类断言：
 *  P-a 链式纪律：卡存储 schema／卡视图（MemoryCard／ResultCard／GatedCardView）不得出现 shard/seq；
 *  P-b 复盘自持保护：eventId/eventVersion/anchorJson(anchorIds) 三字段 schema NOT NULL＋卡视图链头不得删；
 *  P-c 定位段两态：事件指针读口命中 → locator 带 shard/seq；读口缺席/锚点未匹配 → 字段缺席，不编造。
 *
 * 测试口径：替身端口/门面，零真实网络、零真实库；P-a schema 列断言走临时根（沿用 card-schema-v2 体例）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { toEnvelope, type MemorySearchEnvelope, type ResultCard } from '../../src/assembly/index.ts';
import {
  composeMemoryOverview,
  type MemoryOverviewEnvelope,
} from '../../src/assembly/overview.ts';
import type {
  EventPointersView,
  ExperienceSummaryView,
  SourceLookupPort,
} from '../../src/assembly/source-lookup.ts';
import type { GatedCardView } from '../../src/assembly/memory-tools.ts';
import type { TwoStageOutcome, AcceptedCard, NomineeCard } from '../../src/memory/search.ts';
import type { MemoryCard } from '../../src/memory/types.ts';
import { SQL_MEM_CARD } from '../../src/memory/schema.ts';
import { openMemoryWrite } from '../../src/memory/store.ts';
import { projectExperienceSummary } from '../../src/projection/types.ts';
import { makeExperience, withTempRoot } from '../helpers.ts';

const AT = Date.parse('2026-06-15T08:00:00.000Z');
const CHANNEL = 'dsh-test';

// ── 编译期断言工具 ─────────────────────────────────────────────────────────────

type Assert<T extends true> = T;
type IsExact<Actual, Expected> =
  (<T>() => T extends Actual ? 1 : 2) extends <T>() => T extends Expected ? 1 : 2 ? true : false;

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

function envelopeOf(overrides: Partial<TwoStageOutcome> = {}): MemorySearchEnvelope {
  return toEnvelope({
    outcome: outcome(overrides), text: '退押金', atMs: AT, channel: CHANNEL,
    vectorPathReason: null, ftsCandidates: 1, ledger: 'recorded',
  });
}

function outcome(overrides: Partial<TwoStageOutcome> = {}): TwoStageOutcome {
  return {
    status: 'hit', reason: null, candidates: [{ cardId: 'mc_hit_1', sources: ['fts'] }],
    accepted: [accepted('mc_hit_1', ['退押金'])], nominees: [], rejected: [],
    candidateTotal: 1, vectorPathUsed: false, ablationApplied: [], timeWindow: null,
    ...overrides,
  };
}

function summaryFixture(): ExperienceSummaryView {
  return projectExperienceSummary(makeExperience({ observation: { cue: '退押金线索' } }));
}

/** 替身端口：summaryByAnchor 按表返；eventPointers 按表返；resolveRawText 调到即红。 */
function fakePort(
  summaryById: Readonly<Record<string, ExperienceSummaryView | null>>,
  pointersByEvent: Readonly<Record<string, EventPointersView | null>>,
): { port: SourceLookupPort; pointerCalls: string[]; rawCalls: number } {
  const pointerCalls: string[] = [];
  let rawCalls = 0;
  const port: SourceLookupPort = {
    async summaryByAnchor(anchorId: string): Promise<ExperienceSummaryView | null> {
      return summaryById[anchorId] ?? null;
    },
    async eventPointers(eventId: string): Promise<EventPointersView | null> {
      pointerCalls.push(eventId);
      return pointersByEvent[eventId] ?? null;
    },
    async resolveRawText(): Promise<never> {
      rawCalls += 1;
      throw new Error('P-c 红测：一次给齐路径不得触发第③跳 resolveRawText');
    },
  };
  return { port, pointerCalls, rawCalls };
}

// ── P-a 卡上永不抄一级物理定位（shard/seq 永不入卡）──────────────────────────

type _cardViewNoShardSeq = Assert<IsExact<Extract<keyof ResultCard, 'shard' | 'seq'>, never>>;
type _gateViewNoShardSeq = Assert<IsExact<Extract<keyof GatedCardView, 'shard' | 'seq'>, never>>;
type _memoryCardNoShardSeq = Assert<IsExact<Extract<keyof MemoryCard, 'shard' | 'seq'>, never>>;

test('P-a-1 schema：mem_card 存储列无 shard/seq 物理定位列（A 路线：定位只走二级条目读口）', async () => {
  await withTempRoot(async (root) => {
    const indexDir = path.join(root, 'projection', 'memory-index');
    const handle = openMemoryWrite({ indexDir });
    try {
      const db = handleForDb(indexDir);
      try {
        const cols = db.prepare('PRAGMA table_info(mem_card)').all() as Array<{ name: string }>;
        const names = cols.map((c) => c.name);
        for (const forbidden of ['shard', 'seq', 'shard_id', 'raw_seq']) {
          assert.ok(!names.includes(forbidden), `卡 schema 不得抄一级物理定位列：${forbidden}`);
        }
      } finally {
        db.close();
      }
    } finally {
      await handle.close();
    }
  });
});

test('P-a-2 DDL 文本：mem_card 建表语句不含 shard/seq 列定义', () => {
  for (const forbidden of ['shard', 'seq']) {
    assert.ok(!new RegExp(`\\b${forbidden}\\b`).test(SQL_MEM_CARD), `DDL 不得含定位列：${forbidden}`);
  }
});

// ── P-b 复盘自持保护：三链头字段不得删 ────────────────────────────────────────

type _resultCardChainHead = Assert<
  IsExact<Extract<keyof ResultCard, 'eventId' | 'eventVersion' | 'anchorIds'>, 'eventId' | 'eventVersion' | 'anchorIds'>
>;
type _memoryCardChainHead = Assert<
  IsExact<Extract<keyof MemoryCard, 'eventId' | 'eventVersion' | 'anchorJson'>, 'eventId' | 'eventVersion' | 'anchorJson'>
>;

test('P-b-1 schema：event_id/event_version/anchor_json 三链头列 NOT NULL（复盘顺链下钻唯一入口）', async () => {
  await withTempRoot(async (root) => {
    const indexDir = path.join(root, 'projection', 'memory-index');
    const handle = openMemoryWrite({ indexDir });
    try {
      const db = handleForDb(indexDir);
      try {
        const cols = db.prepare('PRAGMA table_info(mem_card)').all() as Array<
          { name: string; notnull: number }
        >;
        for (const chain of ['event_id', 'event_version', 'anchor_json']) {
          const col = cols.find((c) => c.name === chain);
          assert.ok(col !== undefined, `链头列缺失：${chain}`);
          assert.equal(col?.notnull, 1, `链头列必须 NOT NULL：${chain}`);
        }
      } finally {
        db.close();
      }
    } finally {
      await handle.close();
    }
  });
});

// ── P-c 定位段两态：读口命中补 shard/seq；缺席不编造 ──────────────────────────

function pointersView(
  entries: ReadonlyArray<{ id: string; channel?: string; shard?: string; seq?: number }>,
  eventId = 'ev-mc_hit_1',
): EventPointersView {
  return {
    eventId,
    version: 1,
    pointers: entries.map((p) => ({ id: p.id, ...(p.channel === undefined ? {} : { channel: p.channel }), ...(p.shard === undefined ? {} : { shard: p.shard }), ...(p.seq === undefined ? {} : { seq: p.seq }) })),
  };
}

test('P-c-1 读口命中：定位段补出二级条目的 shard/seq；第③跳零调用；速览段不受影响', async () => {
  const summary = summaryFixture();
  const { port, pointerCalls, rawCalls } = fakePort(
    { exp1: summary },
    { 'ev-mc_hit_1': pointersView([{ id: 'exp1', channel: CHANNEL, shard: '2026-06', seq: 7 }]) },
  );

  const overview = await composeMemoryOverview(envelopeOf(), port);

  assert.deepEqual(pointerCalls, ['ev-mc_hit_1'], '每卡恰一次事件指针读口（按 eventId）');
  assert.equal(rawCalls, 0, '默认路径不触发第③跳');

  const anchor = overview.cards[0]?.anchorSegments[0];
  assert.ok(anchor !== undefined);
  const locator = anchor.locator;
  assert.equal(locator.id, 'exp1');
  assert.equal(locator.channel, CHANNEL);
  assert.equal(locator.shard, '2026-06');
  assert.equal(locator.seq, 7);
});

test('P-c-2 读口缺席：shard/seq 整段缺席，不 fallback 猜值；id/channel 仍在', async () => {
  const { port } = fakePort({ exp1: summaryFixture() }, {});
  const overview = await composeMemoryOverview(envelopeOf(), port);

  const locator = overview.cards[0]?.anchorSegments[0]?.locator;
  assert.ok(locator !== undefined);
  assert.equal(locator.shard, undefined);
  assert.equal(locator.seq, undefined);
  assert.equal(locator.id, 'exp1');
});

test('P-c-3 锚点未匹配事件指针：该锚点 shard/seq 缺席，其余锚点不受牵连', async () => {
  const { port } = fakePort(
    { exp1: summaryFixture() },
    { 'ev-mc_hit_1': pointersView([{ id: 'exp-other', channel: CHANNEL, shard: '2026-05', seq: 3 }]) },
  );
  const overview = await composeMemoryOverview(envelopeOf(), port);

  const locator = overview.cards[0]?.anchorSegments[0]?.locator;
  assert.ok(locator !== undefined);
  assert.equal(locator.shard, undefined);
  assert.equal(locator.seq, undefined);
});

test('P-c-4 事件指针只读定位元数据：视图键集不含 summary/key_points/gist/raw_text 等正文字段', () => {
  const view = pointersView([{ id: 'exp1', shard: '2026-06', seq: 7 }]);
  assert.deepEqual(Object.keys(view).sort(), ['eventId', 'pointers', 'version'].sort());
  for (const p of view.pointers) {
    assert.deepEqual(Object.keys(p).sort(), ['id', ...(p.channel === undefined ? [] : ['channel']), ...(p.shard === undefined ? [] : ['shard']), ...(p.seq === undefined ? [] : ['seq'])].sort());
    for (const leaked of ['summary', 'key_points', 'gist', 'rawText', 'raw_text', 'observation']) {
      assert.ok(!(leaked in p), `事件指针视图不得携带正文字段：${leaked}`);
    }
  }
});

/** 仅供红测：绕开写柄封装，取同一 sqlite 文件做低层读取。 */
function handleForDb(indexDir: string): DatabaseSync {
  return new DatabaseSync(path.join(indexDir, 'memory-index.sqlite'));
}
