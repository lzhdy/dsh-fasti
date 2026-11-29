/**
 * P1–P7 · 变体情节协议红测（施工单批 6 §3.2；预注册封存稿 §3.2 M-3 逐字）。
 *
 * P1 N≤5 / P2 原查询必参 / P3 规范化去重 / P4 候选按卡合并 /
 * P5 稳定序号 / P6 一次情节一条 miss / P7 采用计数情节去重＋失败变体来源标记。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeVariants, createMemoryTools } from '../../src/assembly/memory-tools.ts';
import { MAX_EPISODE_VARIANTS } from '../../src/assembly/index.ts';
import type { TwoStageOutcome } from '../../src/memory/search.ts';
import type { MemoryCard } from '../../src/memory/types.ts';
import type { RuntimeMemoryHandle } from '../../src/memory/runtime.ts';
import type { MissObservationInput } from '../../src/memory/types.ts';

const AT = Date.parse('2026-06-15T08:00:00.000Z');

function card(id: string): MemoryCard {
  return {
    cardId: id, eventId: `ev-${id}`, eventVersion: 1, anchorJson: '["exp1"]', channel: 'dsh',
    gist: `${id} 摘要`, drillRequired: 0, keypointWordsJson: '[]', entityWordsJson: '[]',
    actionPhrasesJson: '[]', timeExpressionsJson: '[]', herWordsJson: '[]',
    discriminatorCandidatesJson: '[]', disambiguator: null, occurredMs: AT, endedMs: AT,
    validMs: AT, invalidMs: null, createdMs: AT, expiredMs: null, status: 'active',
    contentHash: 'h-' + id, hitCount: 0, lastHitMs: null,
  } as MemoryCard;
}

function outcome(overrides: Partial<TwoStageOutcome> = {}): TwoStageOutcome {
  return {
    status: 'hit', reason: null, candidates: [], accepted: [], nominees: [], rejected: [],
    candidateTotal: 0, vectorPathUsed: false, ablationApplied: [], timeWindow: null,
    ...overrides,
  };
}

interface MockState {
  readonly calls: string[];
  readonly misses: MissObservationInput[];
  readonly adoptions: string[];
}

function mockHandle(results: Map<string, TwoStageOutcome>): { handle: RuntimeMemoryHandle; state: MockState } {
  const state: MockState = { calls: [], misses: [], adoptions: [] };
  const handle = {
    async searchExplained(q: { text: string; skipLedger?: boolean; channel?: string; atMs: number }) {
      state.calls.push(q.text + (q.skipLedger === true ? ':skip' : ':ledger'));
      return results.get(q.text) ?? outcome({ status: 'no-match', reason: 'no-candidates' });
    },
    recordMiss(m: MissObservationInput) { state.misses.push(m); },
    getCardsByAnchor() { return [card('c1')]; },
    recordAnchorAdoption(input: { cardId: string }) {
      state.adoptions.push(input.cardId);
      return { ok: true as const, cardId: input.cardId, hitCount: 1, lastHitMs: AT, record: {} };
    },
    addMissAlias() { return { ok: false as const, reason: 'x', cardId: 'c', termNorm: 'x' }; },
    recordShadowObservation() { return { ok: true as const }; },
    getCardsByAnchorAlias() { return []; },
    drainProjection() { return Promise.resolve({ skipped: 'not-wired' }); },
    getCardsByAnchorUnused() {},
    close() { return Promise.resolve(); },
  } as unknown as RuntimeMemoryHandle;
  // 补 getCardsByAnchor 实现（上面对象字面量已含）
  return { handle, state };
}

function tools(handle: RuntimeMemoryHandle) {
  return createMemoryTools({ mode: 'on', now: () => AT, handle, sink: { record: () => {} }, missChannel: 'dsh' });
}

// ── P1 ────────────────────────────────────────────────────────────────────

test('P1 N≤5：6 变体→截断前 5＋variantsTruncated 显影', () => {
  const v = Array.from({ length: 6 }, (_, i) => `变体${i}`);
  const r = normalizeVariants('原查询', v);
  assert.equal(MAX_EPISODE_VARIANTS, 5);
  assert.equal(r.queries.length, 6, '原查询 + 5 变体');
  assert.equal(r.truncated, true);
  assert.equal(r.variantCount, 5);
  assert.ok(!r.queries.includes('变体5'), '第 6 变体被截断');
  // ≤5 不截断。
  const r2 = normalizeVariants('原查询', ['a', 'b']);
  assert.equal(r2.truncated, false);
});

// ── P2 ────────────────────────────────────────────────────────────────────

test('P2 原查询必参：原查询恒第一顺位且其结果在合并集中', async () => {
  const results = new Map<string, TwoStageOutcome>([
    ['原查询', outcome({ accepted: [{ card: card('orig'), evidenceWords: ['原'], evidenceSources: ['keypoint'], vectorScore: null }], candidateTotal: 1 })],
    ['变体A', outcome({ accepted: [{ card: card('v'), evidenceWords: ['变'], evidenceSources: ['keypoint'], vectorScore: null }], candidateTotal: 1 })],
  ]);
  const { handle, state } = mockHandle(results);
  const env = await tools(handle).gatedSearch({ text: '原查询', variants: ['变体A'] });
  assert.equal(state.calls[0], '原查询:skip', '原查询第一顺位（情节协议下逐查询均 skipLedger，情节末统一记）');
  assert.ok(env.payload.results.some((r) => r.cardId === 'orig'), '原查询独有命中保留');
  assert.ok(env.payload.results.some((r) => r.cardId === 'v'), '变体命中并入');
});

// ── P3 ────────────────────────────────────────────────────────────────────

test('P3 规范化去重：全角/大小写同形变体被剔除（NFKC）', () => {
  const r = normalizeVariants('退押金', ['退押金', 'ＤＥＰＯＳＩＴ', 'deposit', '另一个']);
  assert.equal(r.queries.length, 3, '原查询 + deposit + 另一个（重复与同形剔除）');
  assert.equal(r.queries[0], '退押金');
  assert.ok(!r.queries.slice(1).includes('退押金'), '同形原查询变体剔除');
  assert.ok(!(r.queries.includes('ＤＥＰＯＳＩＴ') && r.queries.includes('deposit')), 'NFKC 同形二选一');
});

// ── P4 ────────────────────────────────────────────────────────────────────

test('P4 候选按卡合并：同卡多变体 evidenceWords 合并去重；nominee 同卡取最高分', async () => {
  const results = new Map<string, TwoStageOutcome>([
    ['q1', outcome({
      accepted: [{ card: card('same'), evidenceWords: ['词甲'], evidenceSources: ['keypoint'], vectorScore: null }],
      nominees: [{ card: card('nom'), vectorScore: 0.7, evidenceHint: [], atMs: AT }],
      candidateTotal: 2,
    })],
    ['q2', outcome({
      accepted: [{ card: card('same'), evidenceWords: ['词甲', '词乙'], evidenceSources: ['keypoint', 'entity'], vectorScore: null }],
      nominees: [{ card: card('nom'), vectorScore: 0.9, evidenceHint: [], atMs: AT }],
      candidateTotal: 2,
    })],
  ]);
  const { handle } = mockHandle(results);
  const env = await tools(handle).gatedSearch({ text: 'q1', variants: ['q2'] });
  const same = env.payload.results.find((r) => r.cardId === 'same');
  assert.deepEqual(same?.evidenceWords, ['词甲', '词乙'], '证据合并去重');
  assert.deepEqual(same?.evidenceSources, ['keypoint', 'entity']);
  const nom = env.payload.nominees.find((n) => n.cardId === 'nom');
  assert.equal(nom?.vectorScore, 0.9, 'nominee 取最高分');
});

// ── P5 ────────────────────────────────────────────────────────────────────

test('P5 稳定序号：同输入两次情节编排结果序逐字节一致', async () => {
  const results = new Map<string, TwoStageOutcome>([
    ['q1', outcome({ accepted: [{ card: card('b'), evidenceWords: ['词'], evidenceSources: [], vectorScore: null }], candidateTotal: 1 })],
    ['q2', outcome({ accepted: [{ card: card('a'), evidenceWords: ['词'], evidenceSources: [], vectorScore: null }], candidateTotal: 1 })],
  ]);
  const { handle } = mockHandle(results);
  const e1 = await tools(handle).gatedSearch({ text: 'q1', variants: ['q2'] });
  const e2 = await tools(handle).gatedSearch({ text: 'q1', variants: ['q2'] });
  assert.deepEqual(e1.payload.results, e2.payload.results, '结果集逐字节一致');
  // 序号表已随批 7 移到 adapters V2 层（buildSerialTableV2），信封不再携带。
  assert.deepEqual(e1.trace_id, e2.trace_id, 'trace_id 确定性');
});

// ── P6 ────────────────────────────────────────────────────────────────────

test('P6 一次情节一条 miss：3 变体全落空→mem_miss 恰 1 行（term=原查询）', async () => {
  const results = new Map<string, TwoStageOutcome>([
    ['q1', outcome({ status: 'no-match', reason: 'no-candidates' })],
    ['q2', outcome({ status: 'no-match', reason: 'no-candidates' })],
    ['q3', outcome({ status: 'no-match', reason: 'no-candidates' })],
  ]);
  const { handle, state } = mockHandle(results);
  await tools(handle).gatedSearch({ text: 'q1', variants: ['q2', 'q3'] });
  assert.equal(state.misses.length, 1, '情节级恰一条 miss');
  assert.equal(state.misses[0]?.termNorm, 'q1', 'term=原查询规范化形态');
  assert.equal(state.misses[0]?.gateStatus, 'no-match');
  // 对照：裸调用（无 variants）不带 skipLedger——miss 由 runtime 内部记（mock 不模拟内部行为）。
  const bare = mockHandle(new Map());
  await tools(bare.handle).gatedSearch({ text: 'q1' });
  assert.deepEqual(bare.state.calls, ['q1:ledger'], '单查询未传 skipLedger（行为差异执法）');
  assert.ok(state.calls.some((c) => c.endsWith(':skip')), '变体调用带 skipLedger');
});

// ── P7 ────────────────────────────────────────────────────────────────────

test('P7 采用计数情节去重＋失败变体来源标记', async () => {
  const results = new Map<string, TwoStageOutcome>([
    ['q1', outcome({ status: 'no-match', reason: 'no-candidates' })],
    ['q2', outcome({ status: 'no-match', reason: 'no-candidates' })],
  ]);
  const { handle, state } = mockHandle(results);
  const t = tools(handle);
  const env = await t.gatedSearch({ text: 'q1', variants: ['q2'] });
  // 失败变体来源标记（两个查询都落空）。
  assert.ok(env.episode !== undefined);
  assert.ok(env.episode.failedVariants.length >= 2, '未产出 hit 的变体进 failedVariants');
  assert.equal(env.episode.variantCount, 1);
  // 采用去重：同情节同锚点多次调用→adoptions 恰 1 行。
  t.recordAnchorAdoption({ anchorId: 'exp1' });
  t.recordAnchorAdoption({ anchorId: 'exp1' });
  assert.equal(state.adoptions.length, 1, '同情节同锚点至多 +1');
  // 新情节清空去重集→可再计一次。
  await t.gatedSearch({ text: 'q1', variants: ['q2'] });
  t.recordAnchorAdoption({ anchorId: 'exp1' });
  assert.equal(state.adoptions.length, 2, '新情节可再计一次');
});
