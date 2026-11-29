/**
 * 批 7 · L6 桥接新信封红测（dsh 侧 L1–L6＋assembly 卡级确认方法）。
 *
 * 测试口径：桥的职责是**协议翻译**，因此以替身装配面（AssembledMemoryRuntime）驱动
 * `assembleDshMemoryTools`——不重造索引库，也不把检索语义搬进测试。
 *
 * L1 信封透传＋variants / L2 序号表 v2 与 cardId 不出桥 / L3 nominee 呈现 /
 * L4 提名确认（serial→cardId→一笔采用；伪造序号 fail-loud；确认外零写入）/
 * L5 description 同步 / L6 shadow 隐形登记。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assembleDshMemoryTools,
  buildSerialTableV2,
  MEMORY_TOOL_NAMES,
} from '../../../src/adapters/dsh/memory-tool-bridge.ts';
import { toEnvelope } from '../../../src/assembly/index.ts';
import type { MemorySearchEnvelope } from '../../../src/assembly/index.ts';
import { createMemoryTools } from '../../../src/assembly/memory-tools.ts';
import type { MemoryTools } from '../../../src/assembly/memory-tools.ts';
import type { AssembledMemoryRuntime } from '../../../src/assembly/host-tool-runtime.ts';
import type { RuntimeMemoryHandle } from '../../../src/memory/runtime.ts';
import type { TwoStageOutcome, AcceptedCard, NomineeCard } from '../../../src/memory/search.ts';
import type { MemoryCard } from '../../../src/memory/types.ts';
import { UnavailableError } from '../../../src/core/errors.ts';

const AT = Date.parse('2026-06-15T08:00:00.000Z');
const CHANNEL = 'dsh-test';

function card(id: string, kp: string[] = ['退押金']): MemoryCard {
  return {
    cardId: id, eventId: `ev-${id}`, eventVersion: 1, anchorJson: '["exp1"]', channel: 'dsh',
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

/** 命中＋提名并存的信封（L2/L3/L4 主夹具）。 */
function mixedEnvelope(): MemorySearchEnvelope {
  return envelopeOf({
    status: 'hit',
    accepted: [accepted('mc_hit_1', ['退押金'])],
    nominees: [nominee('mc_nom_1', 0.82)],
    candidateTotal: 2,
  });
}

/** 替身工具面：只填测试用得到的方法，其余抛错（被调到即证明越界）。 */
function stubTools(overrides: Partial<MemoryTools>): MemoryTools {
  const forbidden = (name: string) => async (): Promise<never> => {
    throw new Error(`测试断言失败：不应调用 ${name}`);
  };
  return {
    gatedSearch: forbidden('gatedSearch') as MemoryTools['gatedSearch'],
    getCardsByAnchor: () => [],
    resolvePointer: () => ({ cardIds: [] }),
    addMissAlias: () => ({ ok: false, reason: 'unused', cardId: '', termNorm: '' }),
    recordAnchorAdoption: () => ({ deferred: true, mode: 'on', reason: 'gate-not-on', anchorId: '' }),
    confirmNominee: async () => ({ adopted: true, cardId: '', contentHash: '' }),
    ...overrides,
  };
}

function fakeRuntime(tools: Partial<MemoryTools>): AssembledMemoryRuntime {
  return {
    tools: stubTools(tools),
    indexReady: true,
    observation: null,
    sourceLookup: null,
    memoryProjection: null,
    observeShadow: async () => undefined,
    dispose: async () => undefined,
  };
}

interface Call { readonly name: string; readonly args: Record<string, unknown> }

/** 构造桥并按名取工具（直接调 execute，跳过宿主注册表）。 */
function bridgeWith(tools: Partial<MemoryTools>): {
  call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  calls: Call[];
  definitions: ReturnType<typeof assembleDshMemoryTools>['definitions'];
} {
  const calls: Call[] = [];
  const definitions = assembleDshMemoryTools(fakeRuntime(tools), { channel: CHANNEL, now: () => AT }).definitions;
  const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const definition = definitions.find((d) => d.name === name);
    assert.ok(definition !== undefined, `未注册工具 ${name}`);
    calls.push({ name, args });
    const raw = await definition.execute(args, {} as never);
    return JSON.parse(String(raw)) as Record<string, unknown>;
  };
  return { call, calls, definitions };
}

// ── L1 信封透传＋variants ──────────────────────────────────────────────────

test('L1 gatedSearch v2：variants/limit 透传 assembly，verdict/summary/as_of/payload 与信封一致', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const envelope = mixedEnvelope();
  const bridge = bridgeWith({
    gatedSearch: async (input) => {
      seen.push(input as unknown as Record<string, unknown>);
      return envelope;
    },
  });
  const result = await bridge.call(MEMORY_TOOL_NAMES.gatedSearch, {
    text: '退押金',
    variants: ['押金什么时候退', '保证金归还'],
    limit: 3,
  });
  const data = result['data'] as Record<string, unknown>;
  assert.equal(result['ok'], true);
  assert.deepEqual(seen[0]?.['variants'], ['押金什么时候退', '保证金归还'], 'variants 原样透传');
  assert.equal(seen[0]?.['limit'], 3);
  assert.equal(data['verdict'], envelope.verdict);
  assert.equal(data['summary'], envelope.summary);
  assert.equal(data['as_of'], envelope.as_of);
  assert.equal(data['queryInterpretation'], envelope.queryInterpretation);
  assert.deepEqual(data['next_step'], envelope.next_step);
  assert.equal(data['total'], envelope.payload.total);
  assert.equal(data['candidateTotal'], envelope.payload.candidateTotal);
  // variants 形状非法 → 由 defineTool 层当场拒收（宿主 schema 校验先于 execute，与其余工具同口径）。
  const bad = bridgeWith({});
  await assert.rejects(
    () => bad.call(MEMORY_TOOL_NAMES.gatedSearch, { text: 'x', variants: [1, 2] }),
    /variants/,
  );
});

// ── L2 序号表 v2 ──────────────────────────────────────────────────────────

test('L2 序号表 v2：results＋nominees 统一编号；模型文本零 mc_ 前缀；serial 可换回 cardId', async () => {
  const bridge = bridgeWith({
    gatedSearch: async () => mixedEnvelope(),
    // 替身按序号表真实换回，验证桥把 v2 表交到了 resolve 面。
    resolvePointer: (input) => ({
      cardIds: input.serials
        .map((serial) => input.serialMap.get(serial))
        .filter((cardId): cardId is string => cardId !== undefined),
    }),
  });
  const search = await bridge.call(MEMORY_TOOL_NAMES.gatedSearch, { text: '退押金' });
  const raw = JSON.stringify(search);
  assert.ok(!raw.includes('mc_'), `模型侧不得出现 cardId（实得 ${raw.slice(0, 200)}）`);
  const results = (search['data'] as Record<string, unknown>)['results'] as Array<Record<string, unknown>>;
  assert.equal(results.length, 2, '命中 1＋提名 1 同表');
  assert.deepEqual(results.map((r) => r['serial']), [1, 2], '统一连续编号：命中在前、提名在后');
  assert.deepEqual(results.map((r) => r['nominee']), [false, true]);

  // 序号回传可在桥内换回 cardId（resolve 工具是唯一出口）。
  const resolved = await bridge.call(MEMORY_TOOL_NAMES.resolvePointer, { serials: [2] });
  assert.deepEqual((resolved['data'] as Record<string, unknown>)['cardIds'], ['mc_nom_1']);

  // 纯函数层：序号表双向映射自洽。
  const table = buildSerialTableV2(mixedEnvelope());
  assert.equal(table.serialToCardId.get(1), 'mc_hit_1');
  assert.equal(table.cardIdToSerial.get('mc_nom_1'), 2);
  assert.deepEqual([...table.nomineeSerials], [2]);
});

// ── L3 nominee 呈现 ───────────────────────────────────────────────────────

test('L3 nominee 呈现：提名卡 nominee:true 隔离标注；description 含确认引导与下钻语义', () => {
  const bridge = bridgeWith({});
  const searchDef = bridge.definitions.find((d) => d.name === MEMORY_TOOL_NAMES.gatedSearch);
  assert.ok(searchDef !== undefined);
  const desc = searchDef.description;
  assert.match(desc, /nominee: true/, '提名语义在位');
  assert.match(desc, /confirm tool/, '确认引导在位');
  assert.match(desc, /variants/, '变体引导在位');
  assert.match(desc, /drillRequired/, 'gist 下钻提示在位');
  assert.match(desc, /evidenceSources/, '来源标记（origin）语义在位');

  const confirmDef = bridge.definitions.find((d) => d.name === MEMORY_TOOL_NAMES.confirmNominee);
  assert.ok(confirmDef !== undefined, '确认工具已注册');
  assert.match(confirmDef.description, /serial/, '确认工具只收序号');
  assert.match(confirmDef.description, /no deny|not confirmed|never/i, '否认＝不调用（无 deny 工具）语义在位');
});

// ── L4 提名确认 ───────────────────────────────────────────────────────────

test('L4 桥侧确认：serial→cardId→confirmNominee 一笔；返回 changed＋账实哈希；伪造序号 fail-loud', async () => {
  const confirmed: Array<{ cardId: string; atMs: number }> = [];
  const aliasCalls: unknown[] = [];
  const bridge = bridgeWith({
    gatedSearch: async () => mixedEnvelope(),
    confirmNominee: async (input) => {
      confirmed.push(input);
      return { adopted: true, cardId: input.cardId, contentHash: `hash-${input.cardId}` };
    },
    addMissAlias: (input) => {
      aliasCalls.push(input);
      return { ok: true, changed: true, cardId: input.cardId, termNorm: input.term };
    },
  });
  await bridge.call(MEMORY_TOOL_NAMES.gatedSearch, { text: '退押金' });
  const ok = await bridge.call(MEMORY_TOOL_NAMES.confirmNominee, { serial: 2 });
  assert.equal(ok['ok'], true);
  const data = ok['data'] as Record<string, unknown>;
  assert.equal(data['verdict'], 'changed');
  assert.deepEqual(data['changes'], { serial: 2, nominee: true, confirmed: true });
  const evidence = data['evidence'] as Record<string, unknown>;
  assert.equal(evidence['ledger'], 'adoption');
  assert.equal(evidence['contentHash'], 'hash-mc_nom_1');
  assert.equal(evidence['atMs'], AT);
  assert.equal(confirmed.length, 1, '恰一笔采用');
  assert.deepEqual(confirmed[0], { cardId: 'mc_nom_1', atMs: AT }, 'serial 在桥内换回 cardId');
  assert.equal(aliasCalls.length, 0, '确认外零写入：不补别名');

  // 伪造/过期序号：fail-loud，且不产生第二笔写入。
  const stale = await bridge.call(MEMORY_TOOL_NAMES.confirmNominee, { serial: 99 });
  assert.equal(stale['ok'], false);
  assert.equal((stale['error'] as Record<string, unknown>)['code'], 'serial-stale');
  assert.equal(confirmed.length, 1, '失败不写入');

  // 检索上下文缺失：先确认也会 fail-loud。
  const cold = bridgeWith({});
  const coldResult = await cold.call(MEMORY_TOOL_NAMES.confirmNominee, { serial: 1 });
  assert.equal((coldResult['error'] as Record<string, unknown>)['code'], 'serial-context-missing');
});

test('L4 assembly 卡级确认：委托窄柄一次；非 on 态显式失败；contentHash 账实锚定', async () => {
  const adoptionCalls: Array<{ cardId: string; atMs: number }> = [];
  const handle = {
    recordAnchorAdoption: (input: { cardId: string; atMs: number }) => {
      adoptionCalls.push(input);
      return {
        ok: true,
        cardId: input.cardId,
        hitCount: 1,
        lastHitMs: input.atMs,
        record: { id: 'x', card_id: input.cardId, at_ms: input.atMs, content_hash: `h-${input.cardId}` },
      };
    },
    addMissAlias: () => {
      throw new Error('测试断言失败：确认路径不得写别名');
    },
    recordMiss: () => {
      throw new Error('测试断言失败：确认路径不得写漏召');
    },
  } as unknown as RuntimeMemoryHandle;

  const tools = createMemoryTools({
    mode: 'on',
    now: () => AT,
    handle,
    sink: { record: () => undefined },
    missChannel: CHANNEL,
  });
  const result = await tools.confirmNominee({ cardId: 'mc_nom_1', atMs: AT });
  assert.deepEqual(result, { adopted: true, cardId: 'mc_nom_1', contentHash: 'h-mc_nom_1' });
  assert.equal(adoptionCalls.length, 1, '恰一笔采用');
  assert.deepEqual(adoptionCalls[0], { cardId: 'mc_nom_1', atMs: AT });

  // 非 on 态：写类动作显式失败（不静默 deferred）。
  const shadowTools = createMemoryTools({
    mode: 'shadow',
    now: () => AT,
    handle,
    sink: { record: () => undefined },
    missChannel: CHANNEL,
  });
  await assert.rejects(() => shadowTools.confirmNominee({ cardId: 'mc_nom_1', atMs: AT }), UnavailableError);
  assert.equal(adoptionCalls.length, 1, '非 on 态零写入');
});

// ── L6 shadow 隐形登记 ────────────────────────────────────────────────────

test('L6 shadow：observing 空信封透传（行为与批 6 一致）＋12.7.2 宿主配置登记注释在位', async () => {
  const observing: MemorySearchEnvelope = {
    ...envelopeOf(),
    status: 'observing',
    verdict: 'empty_no_match',
    payload: {
      results: [], nominees: [], truncated: false, hasMore: false, total: 0,
      candidateTotal: 0, nomineesNotTruncated: true,
    },
  };
  const bridge = bridgeWith({ gatedSearch: async () => observing });
  const result = await bridge.call(MEMORY_TOOL_NAMES.gatedSearch, { text: '退押金' });
  const data = result['data'] as Record<string, unknown>;
  assert.equal(data['status'], 'observing', 'shadow 态行为与批 6 一致');
  assert.deepEqual(data['results'], []);
  assert.equal(data['verdict'], 'empty_no_match');

  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.join(here, '..', '..', '..', 'src', 'adapters', 'dsh', 'memory-tool-bridge.ts'), 'utf8');
  assert.match(source, /12\.7\.2/, 'shadow 隐形呈现归宿主配置的登记注释在位');
  // #153：召回工具话术不暴露门档位（仅检查 gatedSearch 描述，其余工具的描述不在本批范围）。
  const searchDef = bridge.definitions.find((d) => d.name === MEMORY_TOOL_NAMES.gatedSearch);
  assert.ok(searchDef !== undefined);
  assert.doesNotMatch(searchDef.description, /shadow/i, '话术不暴露 shadow 档位');
  assert.doesNotMatch(searchDef.description, /gate mode/i, '话术不暴露门档位取值');
});
