/**
 * S1–S10 · 两段式检索编排红测（施工单批 5 §3.1；纯函数层，零 IO、零时钟）。
 *
 * S1 确定性 / S2 双路合并 / S3 三态家法 / S4 词形级证据 / S5 空查询 /
 * S6 四态完备＋nominee 零写入 / S7 排序 / S8 向量硬门 / S9 读柄加法＋前缀表 /
 * S9a HTTP Port / S9b 时间窗 / S10 candidateTotal 守恒＋evidenceHint。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  runTwoStage, wordFormsOf, sharedUnits, collectWordForms,
  NOMINEE_SIMILARITY_T,
} from '../../src/memory/search.ts';
import type {
  TwoStageInput, TwoStageCandidateInput, CardWordForms, MemoryCardLike,
} from '../../src/memory/search.ts';
import {
  queryPrefixOf, createOpenAiCompatEmbeddingPort, EmbeddingUnavailableError,
} from '../../src/memory/embedding-port.ts';
import { emitUnits, ftsOrExprOf, normalizeBigramText } from '../../src/memory/bigram.ts';

const AT = Date.parse('2026-06-15T00:00:00.000Z');
const DAY = 86_400_000;

function card(id: string, opts: Partial<MemoryCardLike> = {}): MemoryCardLike {
  return {
    cardId: id, eventId: `ev-${id}`, channel: 'dsh', gist: `${id} 摘要`,
    occurredMs: AT - DAY, endedMs: AT - DAY, hitCount: 0, lastHitMs: null,
    keypointWordsJson: '[]', entityWordsJson: '[]', actionPhrasesJson: '[]',
    timeExpressionsJson: '[]', herWordsJson: '[]',
    ...opts,
  } as MemoryCardLike;
}

function forms(partial: Partial<CardWordForms> = {}): CardWordForms {
  return { keypoint: [], time: [], entity: [], action: [], her: [], ...partial };
}

function input(overrides: Partial<TwoStageInput> = {}): TwoStageInput {
  return {
    text: '退押金', atMs: AT,
    candidates: [], cards: new Map(), wordForms: new Map(),
    vectorPathUsed: false,
    ...overrides,
  };
}

function cand(cardId: string, score: number | null = null, sources: ('fts' | 'vector')[] = ['fts']): TwoStageCandidateInput {
  return { cardId, sources, vectorScore: score };
}

// ── S1 ────────────────────────────────────────────────────────────────────

test('S1 确定性：同输入两次编排逐字节全等', () => {
  const cards = new Map<string, MemoryCardLike>([
    ['c1', card('c1', { keypointWordsJson: '["退押金"]' })],
    ['c2', card('c2', { keypointWordsJson: '["押金"]' })],
  ]);
  const wf = new Map<string, CardWordForms>([
    ['c1', forms({ keypoint: ['退押金'] })],
    ['c2', forms({ keypoint: ['押金'] })],
  ]);
  const base = input({
    text: '退押金', atMs: AT,
    candidates: [cand('c1'), cand('c2')], cards, wordForms: wf,
  });
  assert.deepEqual(runTwoStage(base), runTwoStage(base));
});

// ── S2 ────────────────────────────────────────────────────────────────────

test('S2 捞路合并：字面-only/向量-only/双路命中 sources 正确、去重不重不漏', () => {
  const c1 = card('c1', { keypointWordsJson: '["退押金"]' });
  const c2 = card('c2', { keypointWordsJson: '["完全无关"]' });
  const c3 = card('c3', { keypointWordsJson: '["押金"]' });
  const cards = new Map([[c1.cardId, c1], [c2.cardId, c2], [c3.cardId, c3]]);
  const wf = new Map<string, CardWordForms>([
    ['c1', forms({ keypoint: ['退押金'] })],
    ['c2', forms({ keypoint: ['完全无关'] })],
    ['c3', forms({ keypoint: ['押金'] })],
  ]);
  const out = runTwoStage(input({
    text: '退押金', atMs: AT, cards, wordForms: wf,
    candidates: [
      cand('c3', 0.9, ['fts', 'vector']),
      cand('c1', null, ['fts']),
      cand('c2', 0.8, ['vector']),
    ],
    vectorPathUsed: true,
  }));
  const byId = new Map(out.candidates.map((c) => [c.cardId, c.sources]));
  assert.deepEqual(byId.get('c1'), ['fts']);
  assert.deepEqual(byId.get('c2'), ['vector']);
  assert.deepEqual(byId.get('c3'), ['fts', 'vector']);
  assert.equal(out.candidates.length, 3, '去重后候选池不重');
  assert.deepEqual(out.candidates.map((c) => c.cardId), ['c1', 'c2', 'c3'], 'cardId 升序');
});

// ── S3 ────────────────────────────────────────────────────────────────────

test('S3 家法三态：hit 带证据 / 向量-only→nominee / 低相似→rejected；nominee 绝不进 accepted', () => {
  const hit = card('hit', { keypointWordsJson: '["退押金"]' });
  const nom = card('nom', { keypointWordsJson: '["归还保证金"]' });
  const rej = card('rej', { keypointWordsJson: '["天气"]' });
  const cards = new Map([[hit.cardId, hit], [nom.cardId, nom], [rej.cardId, rej]]);
  const wf = new Map<string, CardWordForms>([
    ['hit', forms({ keypoint: ['退押金'] })],
    ['nom', forms({ keypoint: ['归还保证金'] })],
    ['rej', forms({ keypoint: ['天气'] })],
  ]);
  const out = runTwoStage(input({
    text: '退押金', atMs: AT, cards, wordForms: wf,
    candidates: [
      cand('hit', null, ['fts']),
      cand('nom', 0.8, ['vector']),
      cand('rej', 0.2, ['vector']),
    ],
    vectorPathUsed: true,
  }));
  assert.equal(out.status, 'hit');
  assert.equal(out.accepted.length, 1);
  assert.equal(out.accepted[0]?.card.cardId, 'hit');
  assert.ok((out.accepted[0]?.evidenceWords.length ?? 0) > 0, 'hit 带字面证据链');
  assert.equal(out.nominees.length, 1);
  assert.equal(out.nominees[0]?.card.cardId, 'nom');
  assert.ok((out.nominees[0]?.vectorScore ?? 0) >= NOMINEE_SIMILARITY_T);
  assert.equal(out.rejected.length, 1);
  assert.deepEqual(out.rejected[0]?.reasons, ['no-evidence-low-similarity']);
  assert.ok(out.nominees.every((n) => n.card.cardId !== 'hit'), 'nominee 绝不进 accepted');
});

// ── S4 ────────────────────────────────────────────────────────────────────

test('S4 词形级：正向包含（查询含词形）/ 反向包含（词形含查询）/ 单元级垃圾 rejected', () => {
  const c1 = card('fwd', {});
  const c2 = card('rev', {});
  const c3 = card('junk', {});
  const cards = new Map([[c1.cardId, c1], [c2.cardId, c2], [c3.cardId, c3]]);
  const wf = new Map<string, CardWordForms>([
    ['fwd', forms({ keypoint: ['押金'] })],         // 查询"退押金"包含"押金"
    ['rev', forms({ keypoint: ['退押金收据'] })],   // 词形"退押金收据"包含查询"退押金"
    ['junk', forms({ keypoint: ['押金退了吗'] })],  // 共享单元但无整词包含
  ]);
  const out = runTwoStage(input({
    text: '退押金', atMs: AT, cards, wordForms: wf,
    candidates: [cand('fwd'), cand('rev'), cand('junk', 0.1, ['vector'])],
    vectorPathUsed: true,
  }));
  assert.equal(out.accepted.length, 2, '正反向包含都成 hit');
  assert.ok(out.accepted.some((a) => a.card.cardId === 'fwd'));
  assert.ok(out.accepted.some((a) => a.card.cardId === 'rev'));
  assert.ok(out.rejected.some((r) => r.cardId === 'junk'), '单元级垃圾且低相似 → rejected');
});

// ── S5 ────────────────────────────────────────────────────────────────────

test('S5 空查询防御：纯标点/空白 → no-match empty-query', () => {
  for (const text of ['！！！', '   ', '']) {
    const out = runTwoStage(input({ text, atMs: AT }));
    assert.equal(out.status, 'no-match');
    assert.equal(out.reason, 'empty-query');
    assert.equal(out.candidateTotal, 0);
  }
});

// ── S6 ────────────────────────────────────────────────────────────────────

test('S6 四态完备：hit / nominee / abstain / no-match', () => {
  // hit
  const c1 = card('c1', {});
  // nominee（无 hit 有提名）
  const c2 = card('c2', {});
  // all rejected（有候选全弃召）
  const c3 = card('c3', {});
  const cards = new Map([[c1.cardId, c1], [c2.cardId, c2], [c3.cardId, c3]]);
  const wf = new Map<string, CardWordForms>([
    ['c1', forms({ keypoint: ['退押金'] })],
    ['c2', forms({ keypoint: ['归还保证金'] })],
    ['c3', forms({ keypoint: ['天气'] })],
  ]);
  assert.equal(runTwoStage(input({
    text: '退押金', atMs: AT, cards, wordForms: wf, candidates: [cand('c1')],
  })).status, 'hit');
  const nomOut = runTwoStage(input({
    text: '退押金', atMs: AT, cards, wordForms: wf,
    candidates: [cand('c2', 0.8, ['vector'])], vectorPathUsed: true,
  }));
  assert.equal(nomOut.status, 'nominee');
  assert.equal(nomOut.reason, null);
  const abstOut = runTwoStage(input({
    text: '退押金', atMs: AT, cards, wordForms: wf, candidates: [cand('c3', 0.1, ['vector'])],
    vectorPathUsed: true,
  }));
  assert.equal(abstOut.status, 'abstain');
  assert.equal(abstOut.reason, 'all-rejected');
  assert.ok(abstOut.rejected[0]?.reasons.length === 1);
  const nmOut = runTwoStage(input({ text: '退押金', atMs: AT, cards, wordForms: wf, candidates: [] }));
  assert.equal(nmOut.status, 'no-match');
  assert.equal(nmOut.reason, 'no-candidates');
  // nominee 零写入：Outcome 不携带任何账本/计数变更字段（纯函数无副作用）。
  assert.deepEqual(Object.keys(nomOut).sort(), [
    'ablationApplied', 'accepted', 'candidateTotal', 'candidates', 'nominees',
    'reason', 'rejected', 'status', 'timeWindow', 'vectorPathUsed',
  ].sort());
});

// ── S7 ────────────────────────────────────────────────────────────────────

test('S7 排序：她标记＞采用强度＞occurredMs＞cardId；nominee 向量分降序＋卡号兜底', () => {
  const mk = (id: string, kp: string[], her: string[], hit: number, last: number | null, occ: number) =>
    card(id, {
      keypointWordsJson: JSON.stringify(kp), herWordsJson: JSON.stringify(her),
      hitCount: hit, lastHitMs: last, occurredMs: occ, endedMs: occ,
    });
  const cards = new Map<string, MemoryCardLike>([
    ['plain', mk('plain', ['退押金'], [], 0, null, AT)],
    ['strong', mk('strong', ['退押金'], [], 10, AT - DAY, AT - DAY)],
    ['newer', mk('newer', ['退押金'], [], 0, null, AT)],
    ['her', mk('her', ['退押金'], ['退押金'], 0, null, AT - 2 * DAY)],
  ]);
  const wf = new Map<string, CardWordForms>([
    ['plain', forms({ keypoint: ['退押金'] })],
    ['strong', forms({ keypoint: ['退押金'] })],
    ['newer', forms({ keypoint: ['退押金'] })],
    ['her', forms({ keypoint: ['退押金'], her: ['退押金'] })],
  ]);
  const ids = ['plain', 'newer', 'strong', 'her'];
  const out = runTwoStage(input({
    text: '退押金', atMs: AT, cards, wordForms: wf, candidates: ids.map((id) => cand(id)),
  }));
  assert.deepEqual(out.accepted.map((a) => a.card.cardId), ['her', 'strong', 'newer', 'plain']);

  // nominee 排序（向量分降序，同分卡号升序）。
  const n1 = card('n1', {});
  const n2 = card('n2', {});
  const nCards = new Map([[n1.cardId, n1], [n2.cardId, n2]]);
  const nWf = new Map<string, CardWordForms>([
    ['n1', forms({ keypoint: ['保证金'] })], ['n2', forms({ keypoint: ['定金'] })],
  ]);
  const nOut = runTwoStage(input({
    text: '退押金', atMs: AT, cards: nCards, wordForms: nWf,
    candidates: [cand('n1', 0.7, ['vector']), cand('n2', 0.7, ['vector'])],
    vectorPathUsed: true,
  }));
  assert.deepEqual(nOut.nominees.map((n) => n.card.cardId), ['n1', 'n2'], '同分卡号升序兜底');
});

// ── S8 ────────────────────────────────────────────────────────────────────

test('S8 向量硬门：vectorPathUsed=false → nominee 恒空、命中仅字面（A3 同款）', () => {
  const c1 = card('c1', { keypointWordsJson: '["退押金"]' });
  const c2 = card('c2', {});
  const cards = new Map([[c1.cardId, c1], [c2.cardId, c2]]);
  const wf = new Map<string, CardWordForms>([
    ['c1', forms({ keypoint: ['退押金'] })], ['c2', forms({ keypoint: ['保证金'] })],
  ]);
  const gated = runTwoStage(input({
    text: '退押金', atMs: AT, cards, wordForms: wf,
    candidates: [cand('c1'), cand('c2', 0.95, ['vector'])], vectorPathUsed: false,
  }));
  assert.equal(gated.vectorPathUsed, false);
  assert.equal(gated.nominees.length, 0, '硬门关闭 → nominee 恒空');
  assert.equal(gated.accepted.length, 1, '字面路照常出结果');
  const ungated = runTwoStage(input({
    text: '退押金', atMs: AT, cards, wordForms: wf,
    candidates: [cand('c1'), cand('c2', 0.95, ['vector'])], vectorPathUsed: true,
  }));
  assert.deepEqual(ungated.accepted, gated.accepted, 'A2：hit 集对向量增量＝零');
});

// ── S9 ────────────────────────────────────────────────────────────────────

test('S9 模型族前缀表：kalm/bge/qwen3 各自前缀生效；未知族 ≡ 无前缀', () => {
  assert.match(queryPrefixOf('kalm-v2.5@ollama-q8-pv1'), /^Instruct: Given a query/);
  assert.equal(queryPrefixOf('bge-base-zh-v1.5@onnx-int8'), '为这个句子生成表示以用于检索相关文章：');
  assert.match(queryPrefixOf('qwen3-embedding'), /^Instruct: 检索与问题相关的中文文档/);
  assert.equal(queryPrefixOf('unknown-model'), '');
  assert.equal(queryPrefixOf('unknown-model'), queryPrefixOf('another-unknown'));
  // 确定性（同 id 两次同前缀）。
  assert.equal(queryPrefixOf('kalm-x'), queryPrefixOf('kalm-x'));
});

test('S9 词形工具：wordFormsOf 安全解析 / collectWordForms ablation / sharedUnits 确定性', () => {
  const bad = card('bad', {
    keypointWordsJson: 'not-json', entityWordsJson: '{"x":1}', actionPhrasesJson: '[]',
  });
  const wf = wordFormsOf(bad);
  assert.deepEqual(wf.keypoint, []);
  assert.deepEqual(wf.entity, []);
  const full = forms({ keypoint: ['退押金'], her: ['押金'] });
  assert.equal(collectWordForms(full, undefined).length, 2);
  assert.deepEqual(collectWordForms(full, { keypoint: false }), [{ word: '押金', source: 'her' }]);
  assert.deepEqual(sharedUnits('押金退了吗', '退押金'), emitUnits('退押金').filter((u) => emitUnits('押金退了吗').includes(u)));
  assert.equal(ftsOrExprOf([]), '');
  assert.ok(ftsOrExprOf(emitUnits('退押金')).includes(' OR '));
});

// ── S9a ───────────────────────────────────────────────────────────────────

test('S9a HTTP Port：/v1/embeddings 往返（按 index 还原顺序）、L2 归一、5xx→抛', async () => {
  const seen: Array<{ url: string; body: unknown }> = [];
  const fetchImpl = async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as { input: string[] };
    seen.push({ url, body });
    // 按 input 长度返回；批量场景故意乱序（index=1 在前）验证按 index 还原。
    const vectors = body.input.map((_, i) => ({ index: i, embedding: i === 0 ? [3, 0, 0, 0] : [0, 2, 0, 0] }));
    return {
      ok: true, status: 200,
      json: async () => ({ data: vectors.reverse() }),
    };
  };
  const port = createOpenAiCompatEmbeddingPort({
    modelId: 'kalm-v2.5@http', dim: 4, baseUrl: 'http://localhost:11434/v1/', fetchImpl,
  } as never);
  const [a, b] = await port.embed(['x', 'y']);
  assert.equal(seen[0]?.url, 'http://localhost:11434/v1/embeddings', 'baseUrl 尾斜杠归一');
  assert.deepEqual((seen[0]?.body as { input: string[] }).input, ['x', 'y']);
  assert.equal(a?.[0], 1, 'index=0 的向量是 [3,0,0,0] → L2 首维=1');
  assert.equal(b?.[1], 1, 'index=1 的向量是 [0,2,0,0] → L2 次维=1');

  // embedQuery 走前缀：请求 body.input 带 kalm 前缀。
  await port.embedQuery('退押金');
  const qBody = seen[1]?.body as { input: string[] };
  assert.match(qBody.input[0] ?? '', /^Instruct: Given a query/);

  // 5xx → EmbeddingUnavailableError（不吞）。
  const badPort = createOpenAiCompatEmbeddingPort({
    modelId: 'kalm@http', dim: 4, baseUrl: 'http://x/v1',
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
  } as never);
  await assert.rejects(() => badPort.embed(['x']), EmbeddingUnavailableError);
});

// ── S9b ───────────────────────────────────────────────────────────────────

test('S9b 时间窗：窗内保留/窗外拦下/模糊不加窗/解析失败不加窗 + timeWindow 显影', () => {
  const inW = card('in', { occurredMs: AT - DAY, endedMs: AT - DAY });
  const outW = card('out', { occurredMs: AT - 10 * DAY, endedMs: AT - 10 * DAY });
  const cards = new Map([[inW.cardId, inW], [outW.cardId, outW]]);
  const wf = new Map<string, CardWordForms>([
    ['in', forms({ keypoint: ['退押金'] })], ['out', forms({ keypoint: ['退押金'] })],
  ]);
  const candidates = [cand('in'), cand('out')];
  // 窗 = [AT-2DAY, AT) → in 保留、out 拦下。
  const withWindow = runTwoStage(input({
    text: '退押金', atMs: AT, cards, wordForms: wf, candidates,
    timeWindow: [AT - 2 * DAY, AT],
  }));
  assert.deepEqual(withWindow.accepted.map((a) => a.card.cardId), ['in']);
  assert.deepEqual(withWindow.timeWindow, [AT - 2 * DAY, AT]);
  // 无窗（模糊说法/解析失败）→ 两张都保留。
  const noWindow = runTwoStage(input({
    text: '退押金', atMs: AT, cards, wordForms: wf, candidates, timeWindow: null,
  }));
  assert.equal(noWindow.accepted.length, 2);
  assert.equal(noWindow.timeWindow, null);
  // ablation 关 timeWindow → 即使传窗也不应用。
  const abl = runTwoStage(input({
    text: '退押金', atMs: AT, cards, wordForms: wf, candidates,
    timeWindow: [AT - 2 * DAY, AT], ablation: { timeWindow: false },
  }));
  assert.equal(abl.timeWindow, null);
  assert.ok(abl.ablationApplied.includes('timeWindow'));
});

// ── S10 ───────────────────────────────────────────────────────────────────

test('S10 candidateTotal 守恒（＝accepted+nominees+rejected）；rejected.evidenceHint 上浮', () => {
  const h = card('h', {});
  const n = card('n', {});
  const r = card('r', {});
  const cards = new Map([[h.cardId, h], [n.cardId, n], [r.cardId, r]]);
  const wf = new Map<string, CardWordForms>([
    ['h', forms({ keypoint: ['退押金'] })],
    ['n', forms({ keypoint: ['归还保证金'] })],
    ['r', forms({ keypoint: ['押金退了吗'] })],
  ]);
  const out = runTwoStage(input({
    text: '退押金', atMs: AT, cards, wordForms: wf,
    candidates: [cand('h'), cand('n', 0.8, ['vector']), cand('r', 0.1, ['vector'])],
    vectorPathUsed: true,
  }));
  assert.equal(out.candidateTotal, out.accepted.length + out.nominees.length + out.rejected.length);
  assert.equal(out.candidateTotal, 3, '合格全集守恒，无预截断');
  const rej = out.rejected.find((x) => x.cardId === 'r');
  assert.ok(rej !== undefined && rej.evidenceHint.length > 0, 'rejected 共享字单元上浮（门漏筛可见化）');
});

// ── 端到端接线（真库 → openMemoryRuntime.searchExplained）───────────────────

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { appendJsonl } from '../../src/core/jsonl.ts';
import { ulid } from '../../src/core/ulid.ts';
import { buildMemoryIndex } from '../../src/memory/builder.ts';
import { openMemoryRuntime } from '../../src/memory/runtime.ts';
import type { EventRecord } from '../../src/contract/event.ts';
import { withTempRoot, makeExperience } from '../helpers.ts';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');

function seedEvent(root: string, anchors: string[], keyPoints: string[]): void {
  const event: EventRecord = {
    id: ulid(), schema_version: 1, version: 1, status: 'closed', closed_reason: 'silence',
    channel: 'dsh', pointers: anchors.map((a) => ({ id: a })),
    time_range: { started_at: new Date(T0).toISOString(), ended_at: new Date(T0 + DAY).toISOString() },
    assembled_at: new Date(T0 + DAY).toISOString(), summary: '摘要', key_points: keyPoints,
    anchors, topic_lines: [], summary_quality: 'ready', summary_source: 'llm',
    summary_prompt_version: null, summary_model: null, gist: null, effective_chars: null,
    raw_chars: null, created_by: 'system', created_at: new Date(T0).toISOString(),
    boundary_candidates: [],
  } as EventRecord;
  for (const [i, id] of anchors.entries()) {
    appendJsonl(
      path.join(root, 'experiences', '2026-11.jsonl'),
      makeExperience({ id, tick: i, occurred_at: new Date(T0 + i * DAY).toISOString(), recorded_at: new Date(T0 + i * DAY).toISOString() }),
    );
  }
  appendJsonl(path.join(root, 'events', '2026-11.jsonl'), event);
}

test('E2E-1 真库字面路：builder 建库→runtime 检索→hit 带证据；no-match 写台账', async () => {
  await withTempRoot(async (root) => {
    const e1 = ulid();
    seedEvent(root, [e1], ['退押金', '押金收据']);
    await buildMemoryIndex({ dataRoot: root, dryRun: false, nowMs: T0 + 10 * DAY });
    const indexDir = path.join(root, 'projection', 'memory-index');
    const handle = openMemoryRuntime({ indexDir });
    try {
      // 字面命中（查询含卡词形"退押金"）。
      const hit = await handle.searchExplained({ text: '退押金', atMs: T0 + 10 * DAY });
      assert.equal(hit.status, 'hit');
      assert.ok(hit.accepted.length >= 1);
      assert.ok((hit.accepted[0]?.evidenceWords.length ?? 0) > 0, 'hit 带字面证据链');
      assert.equal(hit.vectorPathUsed, false, '无端口 → 向量路关闭');

      // 无命中 → no-match + 台账 gate_status='no-match'。
      const nm = await handle.searchExplained({ text: '量子纠缠', atMs: T0 + 10 * DAY, channel: 'dsh' });
      assert.equal(nm.status, 'no-match');
      const db = new DatabaseSync(path.join(indexDir, 'memory-index.sqlite'), { readOnly: true });
      try {
        const row = db.prepare("SELECT gate_status, channel FROM mem_miss WHERE term_norm = ? ORDER BY observed_ms DESC LIMIT 1")
          .get('量子纠缠') as { gate_status: string; channel: string } | undefined;
        assert.ok(row !== undefined, '漏召台账写入一行');
        assert.equal(row.gate_status, 'no-match');
        assert.equal(row.channel, 'dsh', '裁-Ⅱ 通道字段透传');
      } finally {
        db.close();
      }
    } finally {
      await handle.close();
    }
  });
});

test('E2E-2 读柄三方法对真库：searchFtsCandidates / listVectors / getCardWordForms', async () => {
  await withTempRoot(async (root) => {
    const e1 = ulid();
    seedEvent(root, [e1], ['退押金']);
    await buildMemoryIndex({ dataRoot: root, dryRun: false, nowMs: T0 + 10 * DAY });
    const indexDir = path.join(root, 'projection', 'memory-index');
    const handle = openMemoryRuntime({ indexDir });
    try {
      // 通过 searchExplained 的内部读柄间接验证：字面路能召回即 searchFtsCandidates 工作。
      const hit = await handle.searchExplained({ text: '退押金', atMs: T0 + 10 * DAY });
      assert.equal(hit.status, 'hit');
      assert.equal(hit.candidates.length >= 1, true);
      // 向量路：空表时 listVectors 不影响字面路（无端口）。
      assert.equal(hit.vectorPathUsed, false);
    } finally {
      await handle.close();
    }
  });
});
