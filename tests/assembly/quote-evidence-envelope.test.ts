/**
 * D-1 接线批 · 装配层受控挂载红测 EQ-1~EQ-5。
 *
 * 口径：仅 hit（accepted）卡可携带 quoteEvidence；nominee/rejected/缺席端口卡序列化
 * 与基线逐字节一致；端口不可用/报错 → 证据缺席、diagnostics 记位，主链不抛。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { toEnvelope, resultCardOf } from '../../src/assembly/index.ts';
import type { EnvelopeBuildInput } from '../../src/assembly/index.ts';
import { createMemoryTools } from '../../src/assembly/memory-tools.ts';
import type { TwoStageOutcome, AcceptedCard, NomineeCard } from '../../src/memory/search.ts';
import type { MemoryCard } from '../../src/memory/types.ts';
import type { RuntimeMemoryHandle } from '../../src/memory/runtime.ts';
import type { QuoteEvidence, QuoteSelectorPort } from '../../src/memory/quote-evidence.ts';
import { QuoteSelectorUnavailableError } from '../../src/memory/quote-evidence.ts';

const AT = Date.parse('2026-06-15T08:00:00.000Z');

function card(id: string, kp: string[] = ['退押金']): MemoryCard {
  return {
    cardId: id, eventId: `ev-${id}`, eventVersion: 1, anchorJson: '["exp1"]', channel: 'dsh',
    gist: `${id} 摘要`, drillRequired: 0, keypointWordsJson: JSON.stringify(kp),
    entityWordsJson: '[]', actionPhrasesJson: '[]', timeExpressionsJson: '[]',
    herWordsJson: '[]', discriminatorCandidatesJson: '[]', disambiguator: null,
    occurredMs: AT - 86400000, endedMs: AT - 86400000, validMs: AT - 10 * 86400000,
    invalidMs: null, createdMs: AT - 10 * 86400000, expiredMs: null, status: 'active',
    contentHash: 'hash-' + id, hitCount: 0, lastHitMs: null,
  } as MemoryCard;
}

function accepted(id: string, kp: string[]): AcceptedCard {
  return {
    card: card(id, kp),
    evidenceWords: kp,
    evidenceSources: ['keypoint'],
    vectorScore: null,
  };
}

function nominee(id: string, score: number): NomineeCard {
  return { card: card(id, ['归还保证金']), vectorScore: score, evidenceHint: ['押金'], atMs: AT };
}

function outcome(overrides: Partial<TwoStageOutcome> = {}): TwoStageOutcome {
  return {
    status: 'hit', reason: null, candidates: [{ cardId: 'c1', sources: ['fts'] }],
    accepted: [accepted('c1', ['退押金'])], nominees: [nominee('n1', 0.7)], rejected: [],
    candidateTotal: 2, vectorPathUsed: false, ablationApplied: [], timeWindow: null,
    ...overrides,
  };
}

function evidence(): QuoteEvidence {
  return { quote: '退押金', field: 'keypoint', index: 0, verification: 'verified' };
}

function buildInput(overrides: Partial<EnvelopeBuildInput> = {}): EnvelopeBuildInput {
  return {
    outcome: outcome(), text: '退押金', atMs: AT, channel: 'dsh',
    vectorPathReason: null, ftsCandidates: 1, ledger: 'recorded',
    ...overrides,
  };
}

function fakeHandle(result: TwoStageOutcome): RuntimeMemoryHandle {
  return {
    searchExplained: async () => result,
    recordMiss: () => {},
    getCardsByAnchor: () => [],
  } as unknown as RuntimeMemoryHandle;
}

// ── EQ-1 仅 hit 挂载：evidence map 只命中 accepted；nominee 视图无引句键 ────────

test('EQ-1 仅 hit 挂载：accepted 卡带 quoteEvidence；nominee 卡序列化无该键', () => {
  const byCard = new Map<string, QuoteEvidence>([['c1', evidence()]]);
  const env = toEnvelope(buildInput({ quoteEvidenceByCard: byCard }));

  const hit = env.payload.results[0];
  assert.ok(hit !== undefined);
  assert.deepEqual(hit.quoteEvidence, evidence());

  const nomineeView = env.payload.nominees[0];
  assert.ok(nomineeView !== undefined);
  assert.ok(!Object.prototype.hasOwnProperty.call(nomineeView, 'quoteEvidence'), 'nominee 不携带引句');

  // 逐键检查：hit 之外的卡面序列化不含 quoteEvidence。
  for (const n of env.payload.nominees) {
    assert.ok(!('quoteEvidence' in n));
  }
});

// ── EQ-2 基线一致：不传证据输入 → 卡面无 quoteEvidence 键（旧信封逐字节）───────

test('EQ-2 基线一致：无证据输入时 ResultCard 不含 quoteEvidence 键', () => {
  const env = toEnvelope(buildInput());
  const hit = env.payload.results[0];
  assert.ok(hit !== undefined);
  assert.ok(!Object.prototype.hasOwnProperty.call(hit, 'quoteEvidence'), '缺席端口时字段不得泄漏到 hit 卡');
  const baseline = resultCardOf(outcome().accepted[0] as AcceptedCard, AT);
  assert.deepEqual(hit, baseline);
});

// ── EQ-3 编排·可用端口：accepted 卡带 verified 证据 ──────────────────────────

test('EQ-3 编排：可用端口返回 accepted 下标 → 信封 hit 卡带 verified 引句证据', async () => {
  const port: QuoteSelectorPort = {
    modelId: 'mock-xc',
    availability: () => ({ state: 'available' }),
    selectQuotes: async () => new Map<string, number>([['c1', 0]]),
  };
  const tools = createMemoryTools({
    mode: 'on', now: () => AT, handle: fakeHandle(outcome()),
    sink: { record: () => {} }, missChannel: 'dsh', quoteSelector: port,
  });
  const env = await tools.gatedSearch({ text: '退押金' });
  const hit = env.payload.results[0];
  assert.ok(hit !== undefined);
  assert.deepEqual(hit.quoteEvidence, evidence());
});

// ── EQ-4 编排·端口报错：证据缺席 + diagnostics 记位，主链不抛 ─────────────────

test('EQ-4 编排：端口抛错 → 证据缺席、quoteRerankUnavailable 记位，主链不抛', async () => {
  const failingPort: QuoteSelectorPort = {
    modelId: 'mock-xc-down',
    availability: () => ({ state: 'available' }),
    selectQuotes: async () => { throw new QuoteSelectorUnavailableError('network', 'boom'); },
  };
  const tools = createMemoryTools({
    mode: 'on', now: () => AT, handle: fakeHandle(outcome()),
    sink: { record: () => {} }, missChannel: 'dsh', quoteSelector: failingPort,
  });
  const env = await tools.gatedSearch({ text: '退押金' });
  const hit = env.payload.results[0];
  assert.ok(hit !== undefined);
  assert.ok(!Object.prototype.hasOwnProperty.call(hit, 'quoteEvidence'), '报错降级：证据缺席');
  assert.equal(env.diagnostics?.quoteRerankUnavailable, true);
});

// ── EQ-5 编排·未注入端口：信封与基线逐字节一致，diagnostics 无引句记位 ─────────

test('EQ-5 编排：deps 未注入端口 → 信封无引句字段、diagnostics 无 quote 记位', async () => {
  const tools = createMemoryTools({
    mode: 'on', now: () => AT, handle: fakeHandle(outcome()),
    sink: { record: () => {} }, missChannel: 'dsh',
  });
  const env = await tools.gatedSearch({ text: '退押金' });
  const hit = env.payload.results[0];
  assert.ok(hit !== undefined);
  assert.ok(!Object.prototype.hasOwnProperty.call(hit, 'quoteEvidence'));
  assert.ok(env.diagnostics === undefined || env.diagnostics.quoteRerankUnavailable === undefined);
  assert.equal(env.diagnostics?.quoteRejectedByVerification, undefined);
});
