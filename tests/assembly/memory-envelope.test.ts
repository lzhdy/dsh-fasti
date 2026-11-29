/**
 * E1–E6 · 信封 v2 红测（施工单批 6 §3.1；正本第 12 章标准输出契约）。
 *
 * E1 禁列执法 / E2 verdict 映射＋字段在位 / E2a 失效卡过滤 / E3 nominee 零写入 /
 * E3a 降级透明 / E4 limit 投影 / E5 三态灰度 / E6 channel 透传＋白名单。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  toEnvelope, verdictOf, resultCardOf, nomineeViewOf, asOfOf, traceIdOf,
  nextStepOf, queryInterpretationOf, MAX_GATED_SEARCH_LIMIT,
} from '../../src/assembly/index.ts';
import type { EnvelopeBuildInput } from '../../src/assembly/index.ts';
import { createMemoryTools } from '../../src/assembly/memory-tools.ts';
import type { TwoStageOutcome, AcceptedCard, NomineeCard } from '../../src/memory/search.ts';
import type { MemoryCard } from '../../src/memory/types.ts';
import type { RuntimeMemoryHandle } from '../../src/memory/runtime.ts';
import { UnavailableError } from '../../src/core/errors.ts';

const AT = Date.parse('2026-06-15T08:00:00.000Z');
const BANNED = ['body', 'raw_text', 'emotion', 'mood', 'importance', 'session', 'contentHash', 'display_cues_json', 'aliases_json'];

function card(id: string, kp: string[] = ['退押金'], her: string[] = []): MemoryCard {
  return {
    cardId: id, eventId: `ev-${id}`, eventVersion: 1, anchorJson: '["exp1"]', channel: 'dsh',
    gist: `${id} 摘要`, drillRequired: 0, keypointWordsJson: JSON.stringify(kp),
    entityWordsJson: '[]', actionPhrasesJson: '[]', timeExpressionsJson: '[]',
    herWordsJson: JSON.stringify(her), discriminatorCandidatesJson: '[]', disambiguator: null,
    occurredMs: AT - 86400000, endedMs: AT - 86400000, validMs: AT - 10 * 86400000,
    invalidMs: null, createdMs: AT - 10 * 86400000, expiredMs: null, status: 'active',
    contentHash: 'hash-' + id, hitCount: 0, lastHitMs: null,
  } as MemoryCard;
}

function accepted(id: string, kp: string[], her = false): AcceptedCard {
  return {
    card: card(id, kp, her ? kp : []),
    evidenceWords: kp,
    evidenceSources: her ? ['keypoint', 'her'] : ['keypoint'],
    vectorScore: null,
  };
}

function nominee(id: string, score: number): NomineeCard {
  return { card: card(id, ['归还保证金']), vectorScore: score, evidenceHint: ['押金'], atMs: AT };
}

function outcome(overrides: Partial<TwoStageOutcome> = {}): TwoStageOutcome {
  return {
    status: 'hit', reason: null, candidates: [{ cardId: 'c1', sources: ['fts'] }],
    accepted: [accepted('c1', ['退押金'])], nominees: [], rejected: [],
    candidateTotal: 1, vectorPathUsed: false, ablationApplied: [], timeWindow: null,
    ...overrides,
  };
}

function buildInput(overrides: Partial<EnvelopeBuildInput> = {}): EnvelopeBuildInput {
  return {
    outcome: outcome(), text: '退押金', atMs: AT, channel: 'dsh',
    vectorPathReason: null, ftsCandidates: 1, ledger: 'recorded',
    ...overrides,
  };
}

// ── E1 ────────────────────────────────────────────────────────────────────

test('E1 信封禁列执法：JSON 键集合不含禁列词；summary 字段名合法（12.4(2) 与 M6 同词不同物）', () => {
  const env = toEnvelope(buildInput());
  const keys = new Set<string>();
  const walk = (obj: unknown): void => {
    if (Array.isArray(obj)) { obj.forEach(walk); return; }
    if (typeof obj !== 'object' || obj === null) return;
    for (const [k, v] of Object.entries(obj)) { keys.add(k); walk(v); }
  };
  walk(env);
  for (const banned of BANNED) {
    assert.ok(!keys.has(banned), `信封不得出现禁列词 ${banned}`);
  }
  assert.ok(keys.has('summary'), '信封 summary 字段合法且必填（一句话事实摘要，非库列名）');
  assert.ok(keys.has('as_of') && keys.has('trace_id'), '12.4(2) 字段在位');
});

// ── E2 ────────────────────────────────────────────────────────────────────

test('E2 verdict 映射四值＋字段在位＋ISO 东八区＋status active 恒定', () => {
  assert.equal(verdictOf(outcome({ status: 'hit' })), 'found');
  assert.equal(verdictOf(outcome({ status: 'nominee' })), 'found_with_caveat');
  assert.equal(verdictOf(outcome({ status: 'abstain' })), 'empty_query_weak');
  assert.equal(verdictOf(outcome({ status: 'no-match', reason: 'no-candidates' })), 'empty_no_match');
  assert.equal(verdictOf(outcome({ status: 'no-match', reason: 'empty-query' })), 'empty_query_weak');

  const env = toEnvelope(buildInput());
  assert.ok(env.summary.length > 0);
  assert.match(env.as_of, /\+08:00$/, 'ISO 东八区时间戳');
  assert.match(env.trace_id, /^tr_/);
  assert.ok(env.queryInterpretation.includes('退押金'));
  assert.ok(env.next_step.action === 'drill' || env.next_step.action === 'stop');
  assert.equal(env.payload.results[0]?.status, 'active', 'ResultCard status 恒定 active');
  assert.equal(env.verdict, 'found', 'v2 纯信封：verdict 唯一状态字段');
  // resultCardOf 字段
  const rc = resultCardOf(accepted('c1', ['退押金'], true), AT);
  assert.equal(rc.herMarked, true);
  assert.equal(rc.drillRequired, false);
  assert.ok(rc.timeLabel.length > 0);
  // asOfOf 纯函数确定性
  assert.equal(asOfOf(AT), asOfOf(AT));
  assert.equal(traceIdOf('退押金', AT, 'dsh'), traceIdOf('退押金', AT, 'dsh'));
  assert.equal(nextStepOf(outcome({ status: 'nominee' })).action, 'confirm_nominee');
  assert.ok(queryInterpretationOf('', outcome()).includes('为空'));
});

// ── E2a ───────────────────────────────────────────────────────────────────

test('E2a 失效卡过滤：mock handle 返回混合态→信封只出 active（invalid/superseded 零出现）', async () => {
  const activeCard = card('active', ['退押金']);
  const inv = card('invalid', ['退押金']);
  const sup = card('superseded', ['退押金']);
  inv.status = 'invalid';
  sup.status = 'superseded';
  // runtime 层过滤由 mock 模拟（§2.2a 的一行过滤在 runtime 内；信封层只收 active 输入）。
  const mixedOutcome = outcome({
    accepted: [accepted('active', ['退押金'])],
    candidates: [
      { cardId: 'active', sources: ['fts'] }, { cardId: 'invalid', sources: ['fts'] },
      { cardId: 'superseded', sources: ['fts'] },
    ],
    candidateTotal: 3,
  });
  const env = toEnvelope(buildInput({ outcome: mixedOutcome }));
  assert.equal(env.payload.results.length, 1);
  assert.ok(env.payload.results.every((r) => r.status === 'active'));
  assert.ok(!env.payload.results.some((r) => r.cardId === 'invalid' || r.cardId === 'superseded'));
  void activeCard; void inv; void sup;
});

// ── E3 ────────────────────────────────────────────────────────────────────

test('E3 nominee 零写入：信封层对 nominee 无账本字段；verdict=found_with_caveat 时 nominees 在位', () => {
  const env = toEnvelope(buildInput({
    outcome: outcome({ status: 'nominee', nominees: [nominee('n1', 0.8)], accepted: [], reason: null }),
  }));
  assert.equal(env.verdict, 'found_with_caveat');
  assert.equal(env.payload.nominees.length, 1);
  assert.equal(env.payload.nominees[0]?.nominee, true);
  assert.deepEqual(env.payload.nominees[0]?.evidenceHint, ['押金']);
  // 信封无写入字段（hit_count/last_hit/adoptions 全不在场）。
  const keys = Object.keys(env);
  for (const k of ['hitCount', 'lastHitMs', 'adoptions', 'recorded']) {
    assert.ok(!keys.includes(k), `信封不得含写入字段 ${k}`);
  }
  const nv = nomineeViewOf(nominee('n1', 0.7));
  assert.equal(nv.status, 'active');
  assert.equal(nv.drillRequired, false);
});

// ── E3a ───────────────────────────────────────────────────────────────────

test('E3a 降级透明：向量路关闭→diagnostics 在位；正常→不在场', () => {
  const degraded = toEnvelope(buildInput({
    outcome: outcome({ vectorPathUsed: false }),
    vectorPathReason: '端口不可用',
  }));
  assert.equal(degraded.diagnostics?.degraded, true);
  assert.equal(degraded.diagnostics?.vectorPathReason, '端口不可用');
  assert.ok(['use_alternative', 'retry_with_params', 'wait_and_poll', 'needs_user'].includes(degraded.diagnostics!.remedy));

  const normal = toEnvelope(buildInput({ outcome: outcome({ vectorPathUsed: true }) }));
  assert.equal(normal.diagnostics, undefined, '向量路正常→diagnostics 不在场（类内字段恒定）');
});

// ── E4 ────────────────────────────────────────────────────────────────────

test('E4 limit 投影：results 截断但 candidateTotal 守恒；nominees 不受 limit 影响', () => {
  const many = outcome({
    accepted: [accepted('c1', ['退押金']), accepted('c2', ['退押金']), accepted('c3', ['退押金'])],
    nominees: [nominee('n1', 0.8), nominee('n2', 0.7)],
    candidateTotal: 5,
  });
  const env = toEnvelope(buildInput({ outcome: many, limit: 2 }));
  assert.equal(env.payload.results.length, 2, 'results 投影截断');
  assert.equal(env.payload.truncated, true);
  assert.equal(env.payload.hasMore, true);
  assert.equal(env.payload.total, 3);
  assert.equal(env.payload.candidateTotal, 5, '候选全集守恒');
  assert.equal(env.payload.nominees.length, 2, 'nominees 不受 limit 截断');
  assert.equal(env.payload.nomineesNotTruncated, true);
  // 无 limit 时仪表盘三键仍在场（12.6.3 类内字段恒定）。
  const noLimit = toEnvelope(buildInput({ outcome: many }));
  assert.equal(noLimit.payload.truncated, false);
  assert.equal(typeof noLimit.payload.hasMore, 'boolean');
  assert.equal(typeof noLimit.payload.total, 'number');
  assert.ok(MAX_GATED_SEARCH_LIMIT >= 20);
});

// ── E5 ────────────────────────────────────────────────────────────────────

test('E5 三态灰度：off 不注册＋fail-closed；shadow observing 空信封；on 真信封', async () => {
  const handle = {} as RuntimeMemoryHandle;
  const sink = { record: () => {} };
  const mk = (mode: 'off' | 'shadow' | 'on') => createMemoryTools({
    mode, now: () => AT, handle, sink, missChannel: 'dsh',
  });
  await assert.rejects(() => mk('off').gatedSearch({ text: '退押金' }), UnavailableError);
  const shadow = await mk('shadow').gatedSearch({ text: '退押金' });
  assert.equal(shadow.verdict, 'empty_no_match', 'shadow 空信封 v2 化：verdict 表达空态');
  assert.equal(shadow.payload.results.length, 0);
  assert.equal(shadow.payload.nominees.length, 0);
  // on 态用 mock handle 真跑。
  const onHandle = {
    searchExplained: async () => outcome(),
    recordMiss: () => {},
    getCardsByAnchor: () => [],
    addMissAlias: () => ({ ok: false as const, reason: 'x', cardId: 'c', termNorm: 'x' }),
    recordAnchorAdoption: () => ({ ok: false as const, cardId: 'c', reason: 'x' }),
  } as unknown as RuntimeMemoryHandle;
  const onEnv = await createMemoryTools({ mode: 'on', now: () => AT, handle: onHandle, sink, missChannel: 'dsh' })
    .gatedSearch({ text: '退押金' });
  assert.equal(onEnv.verdict, 'found');
  assert.equal(onEnv.payload.results.length, 1);
});

// ── E6 ────────────────────────────────────────────────────────────────────

test('E6 channel 透传＋内部别名/查询原文不外泄', async () => {
  const onHandle = {
    searchExplained: async (q: { channel?: string }) => {
      assert.equal(q.channel, 'dsh-real');
      return outcome();
    },
    recordMiss: () => {},
    getCardsByAnchor: () => [],
    addMissAlias: () => ({ ok: false as const, reason: 'x', cardId: 'c', termNorm: 'x' }),
    recordAnchorAdoption: () => ({ ok: false as const, cardId: 'c', reason: 'x' }),
  } as unknown as RuntimeMemoryHandle;
  const env = await createMemoryTools({
    mode: 'on', now: () => AT, handle: onHandle, sink: { record: () => {} }, missChannel: 'dsh-default',
  }).gatedSearch({ text: '退押金', channel: 'dsh-real' });
  assert.equal(env.channel, 'dsh-real');
  const json = JSON.stringify(env);
  assert.ok(!json.includes('contentHash'), 'contentHash 不外泄');
  assert.ok(!json.includes('display_cues_json'));
  assert.ok(!json.includes('aliases_json'));
});

// ── 五条行为测试（正本 0.20）──────────────────────────────────────────────

test('B1 错字测试：空结果回显"理解为"让她的错问可见（queryInterpretation 回显规范化词面）', () => {
  const env = toEnvelope(buildInput({
    text: '张三丰的火锅店',
    outcome: outcome({ status: 'no-match', reason: 'no-candidates', accepted: [], candidateTotal: 0 }),
  }));
  assert.equal(env.verdict, 'empty_no_match');
  assert.ok(env.queryInterpretation.includes('理解为'), '回显理解在场');
  assert.ok(env.queryInterpretation.includes('张三丰'), '错问词面可见');
  assert.ok(env.queryInterpretation.includes('火锅店'), '错问词面可见');
});

test('B2 掐通道测试：off 态 fail-closed UnavailableError，不报成功', async () => {
  const t = createMemoryTools({
    mode: 'off', now: () => AT, handle: {} as RuntimeMemoryHandle,
    sink: { record: () => {} }, missChannel: 'dsh',
  });
  await assert.rejects(() => t.gatedSearch({ text: '退押金' }), UnavailableError);
});

test('B3 断连测试：searchExplained reject→工具层失败带诊断不静默', async () => {
  const badHandle = {
    searchExplained: () => Promise.reject(new Error('index unavailable')),
    recordMiss: () => {}, getCardsByAnchor: () => [],
  } as unknown as RuntimeMemoryHandle;
  const t = createMemoryTools({
    mode: 'on', now: () => AT, handle: badHandle,
    sink: { record: () => {} }, missChannel: 'dsh',
  });
  await assert.rejects(() => t.gatedSearch({ text: '退押金' }), /index unavailable/, '拒绝不被吞成成功');
});

test('B4 喂回测试：next_step=rephrase 的枚举自洽（改写后查询可走 found/empty 合法态）', () => {
  const rephrase = nextStepOf(outcome({ status: 'abstain' }));
  assert.equal(rephrase.action, 'rephrase');
  const found = nextStepOf(outcome({ status: 'hit' }));
  assert.equal(found.action, 'drill');
  const stop = nextStepOf(outcome({ status: 'no-match', reason: 'empty-query' }));
  assert.equal(stop.action, 'stop');
  const confirm = nextStepOf(outcome({ status: 'nominee' }));
  assert.equal(confirm.action, 'confirm_nominee');
  // 枚举全集闭合（四桶）
  const all = new Set([rephrase.action, found.action, stop.action, confirm.action]);
  assert.deepEqual([...all].sort(), ['confirm_nominee', 'drill', 'rephrase', 'stop']);
});

test('B5 冷读测试：信封首区（verdict+summary+as_of）无前情可读——只含可机判事实', () => {
  const env = toEnvelope(buildInput({
    outcome: outcome({ accepted: [accepted('c1', ['退押金'])], status: 'hit', candidateTotal: 1 }),
  }));
  // summary 只陈述命中数/候选数——可机判事实，不替她下真伪终判。
  assert.match(env.summary, /找到\s*1\s*条/);
  assert.match(env.summary, /候选\s*1\s*条/);
  assert.doesNotMatch(env.summary, /一定|正确|真实|确实/, '不替她下真伪终判');
  assert.ok(['found', 'found_with_caveat', 'empty_no_match', 'empty_query_weak'].includes(env.verdict));
  assert.match(env.as_of, /\+08:00$/);
});
