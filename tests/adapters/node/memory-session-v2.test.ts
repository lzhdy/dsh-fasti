/**
 * 批 7 · node 侧同构红测（L7–L9）。
 *
 * L7 gatedSearch v2＋序号表＋nominee 呈现与 dsh 镜像 / L8 confirmNominee 同构（含 fail-loud）/
 * L9 qq 薄壳（目录在位＋零内核 import＋“待 #252”标注）。
 *
 * 测试口径与 dsh 侧一致：以替身装配面驱动 createNodeToolSession，不重造索引库。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildNodeSerialTableV2,
  createNodeToolSession,
} from '../../../src/adapters/node/memory-session.ts';
import { toEnvelope } from '../../../src/assembly/index.ts';
import type { MemorySearchEnvelope } from '../../../src/assembly/index.ts';
import type { MemoryTools } from '../../../src/assembly/memory-tools.ts';
import type { AssembledMemoryRuntime } from '../../../src/assembly/host-tool-runtime.ts';
import type { SourceLookupPort, ExperienceSummaryView } from '../../../src/assembly/source-lookup.ts';
import type { TwoStageOutcome, AcceptedCard, NomineeCard } from '../../../src/memory/search.ts';
import type { MemoryCard } from '../../../src/memory/types.ts';
import { projectExperienceSummary } from '../../../src/projection/types.ts';
import { makeExperience } from '../../helpers.ts';

const AT = Date.parse('2026-06-15T08:00:00.000Z');
const CHANNEL = 'webdemo';

function card(id: string, kp: string[] = ['退押金']): MemoryCard {
  return {
    cardId: id, eventId: `ev-${id}`, eventVersion: 1, anchorJson: '["exp1"]', channel: 'webdemo',
    gist: `${id.replace(/^mc_/, '')} 的摘要`, drillRequired: 0, keypointWordsJson: JSON.stringify(kp),
    entityWordsJson: '[]', actionPhrasesJson: '[]', timeExpressionsJson: '[]',
    herWordsJson: '[]', discriminatorCandidatesJson: '[]', disambiguator: null,
    occurredMs: AT - 86400000, endedMs: AT - 86400000, validMs: AT - 10 * 86400000,
    invalidMs: null, createdMs: AT - 10 * 86400000, expiredMs: null, status: 'active',
    contentHash: `hash-${id}`, hitCount: 0, lastHitMs: null,
  } as MemoryCard;
}

function accepted(id: string, kp: string[]): AcceptedCard {
  return { card: card(id, kp), evidenceWords: kp, evidenceSources: ['keypoint'], vectorScore: null };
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

function mixedEnvelope(): MemorySearchEnvelope {
  return envelopeOf({
    status: 'hit',
    accepted: [accepted('mc_hit_1', ['退押金'])],
    nominees: [nominee('mc_nom_1', 0.82)],
    candidateTotal: 2,
  });
}

function stubTools(overrides: Partial<MemoryTools>): MemoryTools {
  const forbidden = async (): Promise<never> => {
    throw new Error('测试断言失败：不应调用该工具方法');
  };
  return {
    gatedSearch: forbidden as MemoryTools['gatedSearch'],
    getCardsByAnchor: () => [],
    resolvePointer: () => ({ cardIds: [] }),
    addMissAlias: () => ({ ok: false, reason: 'unused', cardId: '', termNorm: '' }),
    recordAnchorAdoption: () => ({ deferred: true, mode: 'on', reason: 'gate-not-on', anchorId: '' }),
    confirmNominee: async () => ({ adopted: true, cardId: '', contentHash: '' }),
    ...overrides,
  };
}

function fakeRuntime(tools: Partial<MemoryTools>, lookup: SourceLookupPort | null = null): AssembledMemoryRuntime {
  return {
    tools: stubTools(tools),
    indexReady: true,
    observation: null,
    sourceLookup: lookup,
    memoryProjection: null,
    observeShadow: async () => undefined,
    dispose: async () => undefined,
  };
}

function sessionWith(
  tools: Partial<MemoryTools>,
  lookup?: SourceLookupPort,
): {
  call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
} {
  const session = createNodeToolSession(fakeRuntime(tools, lookup ?? null), { channel: CHANNEL, now: () => AT });
  return {
    async call(name, args) {
      const raw = await session.execute({ id: 'call-1', name, argumentsText: JSON.stringify(args) });
      return JSON.parse(raw) as Record<string, unknown>;
    },
  };
}

// ── L7 同构：信封＋序号表＋nominee ─────────────────────────────────────────

test('L7 node gatedSearch v2：variants 透传、序号统一编号、模型文本零 cardId、nominee 隔离呈现', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const session = sessionWith({
    gatedSearch: async (input) => {
      seen.push(input as unknown as Record<string, unknown>);
      return mixedEnvelope();
    },
    // 替身按序号表真实换回，验证会话把 v2 表交到了 resolve 面。
    resolvePointer: (input) => ({
      cardIds: input.serials
        .map((serial) => input.serialMap.get(serial))
        .filter((cardId): cardId is string => cardId !== undefined),
    }),
  });
  const result = await session.call('fasti_memory_search', {
    text: '退押金',
    variants: ['押金什么时候退', '保证金归还'],
  });
  assert.equal(result['ok'], true);
  assert.deepEqual(seen[0]?.['variants'], ['押金什么时候退', '保证金归还']);
  const data = result['data'] as Record<string, unknown>;
  assert.equal(data['verdict'], 'found');
  assert.ok(!JSON.stringify(result).includes('mc_'), '模型侧零 cardId');
  const results = data['results'] as Array<Record<string, unknown>>;
  assert.deepEqual(results.map((r) => r['serial']), [1, 2]);
  assert.deepEqual(results.map((r) => r['nominee']), [false, true]);

  const resolved = await session.call('fasti_memory_resolve_pointer', { serials: [2] });
  assert.deepEqual((resolved['data'] as Record<string, unknown>)['cardIds'], ['mc_nom_1']);

  const table = buildNodeSerialTableV2(mixedEnvelope());
  assert.equal(table.cardIdToSerial.get('mc_nom_1'), 2);
});

// ── L8 同构确认 ───────────────────────────────────────────────────────────

test('L8 node confirmNominee：serial→cardId 一笔写入；伪造序号/无检索上下文 fail-loud', async () => {
  const confirmed: Array<{ cardId: string; atMs: number }> = [];
  const session = sessionWith({
    gatedSearch: async () => mixedEnvelope(),
    confirmNominee: async (input) => {
      confirmed.push(input);
      return { adopted: true, cardId: input.cardId, contentHash: `hash-${input.cardId}` };
    },
  });
  // 未检索即确认：serial-context-missing。
  const cold = await session.call('fasti_memory_confirm_nominee', { serial: 1 });
  assert.equal((cold['error'] as Record<string, unknown>)['code'], 'serial-context-missing');

  await session.call('fasti_memory_search', { text: '退押金' });
  const ok = await session.call('fasti_memory_confirm_nominee', { serial: 2 });
  assert.equal(ok['ok'], true);
  const data = ok['data'] as Record<string, unknown>;
  assert.equal(data['verdict'], 'changed');
  assert.equal((data['evidence'] as Record<string, unknown>)['contentHash'], 'hash-mc_nom_1');
  assert.equal(confirmed.length, 1);
  assert.deepEqual(confirmed[0], { cardId: 'mc_nom_1', atMs: AT });

  const stale = await session.call('fasti_memory_confirm_nominee', { serial: 7 });
  assert.equal((stale['error'] as Record<string, unknown>)['code'], 'serial-stale');
  assert.equal(confirmed.length, 1, '失败不写入');

  // 工具面声明八个（七工具原文案同步为八）。
  const session2 = sessionWith({});
  const unknown = await session2.call('fasti_memory_nope', {});
  assert.match(String((unknown['error'] as Record<string, unknown>)['message']), /八个/);
});

// ── L9 qq 薄壳 ────────────────────────────────────────────────────────────

test('L9 qq 薄壳：目录与两文件在位；零 import；“待 #252”标注在位', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const qqDir = path.join(here, '..', '..', '..', 'src', 'adapters', 'qq');
  assert.ok(fs.existsSync(qqDir), 'qq 适配器目录在位');
  for (const name of ['index.ts', 'memory-tool-bridge.ts']) {
    const file = path.join(qqDir, name);
    assert.ok(fs.existsSync(file), `${name} 在位`);
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /^\s*import\s/m, `${name} 不得 import 任何模块（纯占位）`);
    assert.doesNotMatch(source, /\bimport\s*\(/, `${name} 不得动态 import`);
    assert.match(source, /#252/, `${name} 须带“待 #252 立项”标注`);
  }
});

// ── 甲′ 一次给齐：node 同构镜像 ─────────────────────────────────────────────

function nodeOverviewPort(summaryById: Record<string, ExperienceSummaryView | null>): {
  port: SourceLookupPort;
  rawCalls: { count: number };
} {
  const rawCalls = { count: 0 };
  const port: SourceLookupPort = {
    async summaryByAnchor(anchorId: string): Promise<ExperienceSummaryView | null> {
      return summaryById[anchorId] ?? null;
    },
    async eventPointers(): Promise<null> {
      return null;
    },
    async resolveRawText(): Promise<never> {
      rawCalls.count += 1;
      throw new Error('overview 路径不得触发第③跳 resolveRawText');
    },
  };
  return { port, rawCalls };
}

test('甲′-node-1 overview 一次调用拼齐三段：卡链头＋速览＋定位；第③跳零调用；零正文', async () => {
  const summary = projectExperienceSummary(makeExperience({ observation: { cue: '退押金线索' } }));
  const { port, rawCalls } = nodeOverviewPort({ exp1: summary });
  const gateCalls: unknown[] = [];
  const session = sessionWith({
    gatedSearch: async (input) => {
      gateCalls.push(input);
      return mixedEnvelope();
    },
  }, port);

  const result = await session.call('fasti_memory_overview', { text: '退押金', limit: 3 });
  assert.equal(result['ok'], true);
  assert.equal(gateCalls.length, 1);
  assert.equal(rawCalls.count, 0);

  const data = result['data'] as Record<string, unknown>;
  const cards = data['cards'] as Array<Record<string, unknown>>;
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.['eventId'], 'ev-mc_hit_1');
  assert.equal(cards[0]?.['eventVersion'], 1);
  assert.deepEqual(cards[0]?.['anchorIds'], ['exp1']);
  const anchor = cards[0]?.['anchorSegments'] as Array<Record<string, unknown>>;
  assert.equal((anchor[0]?.['summary'] as Record<string, unknown>)['id'], summary.id);
  assert.equal((anchor[0]?.['locator'] as Record<string, unknown>)['id'], 'exp1');
  assert.equal((anchor[0]?.['locator'] as Record<string, unknown>)['channel'], CHANNEL);

  const json = JSON.stringify(result);
  for (const leaked of ['rawText', 'raw_text', 'turns', 'observation']) {
    assert.ok(!json.includes(leaked), `overview 响应不得泄漏 ${leaked}`);
  }
});

test('甲′-node-2 下钻端口缺席：速览 null，定位段按盖章通道给出，不编造 shard/seq', async () => {
  const session = sessionWith({ gatedSearch: async () => mixedEnvelope() });
  const result = await session.call('fasti_memory_overview', { text: '退押金' });
  const cards = (result['data'] as Record<string, unknown>)['cards'] as Array<Record<string, unknown>>;
  const anchor = cards[0]?.['anchorSegments'] as Array<Record<string, unknown>>;
  assert.equal(anchor[0]?.['summary'], null);
  const locator = anchor[0]?.['locator'] as Record<string, unknown>;
  assert.equal(locator['channel'], CHANNEL);
  assert.equal(locator['shard'], undefined);
  assert.equal(locator['seq'], undefined);
});
