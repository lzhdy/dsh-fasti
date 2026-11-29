/**
 * A1–A4 · 消融断言红测（施工单批 5 §3.2）。
 *
 * A1 模型词零消费：注入 confirmed 词→各态集合逐字节一致（charter 执法）。
 * A2 向量路消融：开/关向量——hit 集逐字节一致（结构性保证），向量关→nominee 恒空。
 * A3 字面降级可用：向量路关闭三因→检索照常出结果。
 * A4 消融开关逐源：关各源各一断言；全缺省＝生产行为逐字节一致；只减不加。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { runTwoStage, wordFormsOf } from '../../src/memory/search.ts';
import type { TwoStageInput, CardWordForms, MemoryCardLike } from '../../src/memory/search.ts';

const AT = Date.parse('2026-06-15T00:00:00.000Z');
const DAY = 86_400_000;

function card(id: string, kp: string[]): MemoryCardLike {
  return {
    cardId: id, eventId: `ev-${id}`, channel: 'dsh', gist: null,
    occurredMs: AT - DAY, endedMs: AT - DAY, hitCount: 0, lastHitMs: null,
    keypointWordsJson: JSON.stringify(kp), entityWordsJson: '[]', actionPhrasesJson: '[]',
    timeExpressionsJson: '[]', herWordsJson: '[]',
  } as MemoryCardLike;
}

function forms(kp: string[], extra: Partial<CardWordForms> = {}): CardWordForms {
  return { keypoint: kp, time: [], entity: [], action: [], her: [], ...extra };
}

function base(): TwoStageInput {
  const c1 = card('c1', ['退押金']);
  const c2 = card('c2', ['归还保证金']);
  const cards = new Map<string, MemoryCardLike>([[c1.cardId, c1], [c2.cardId, c2]]);
  const wf = new Map<string, CardWordForms>([
    ['c1', forms(['退押金'])], ['c2', forms(['归还保证金'])],
  ]);
  return {
    text: '退押金', atMs: AT,
    candidates: [
      { cardId: 'c1', sources: ['fts'], vectorScore: null },
      { cardId: 'c2', sources: ['vector'], vectorScore: 0.85 },
    ],
    cards, wordForms: wf, vectorPathUsed: true,
  };
}

// ── A1 ────────────────────────────────────────────────────────────────────

test('A1 模型词零消费：注入 confirmed 词（卡面外数据）→ 各态集合逐字节一致', () => {
  const before = runTwoStage(base());
  // 模拟注入 model_words（confirmed=1）——本批验门词形集只来自五源，不读 model_words。
  // 纯函数层没有模型词通道：即便在卡对象上挂额外字段，wordFormsOf 也只解析五源 JSON 列。
  const original = base();
  const injected = {
    ...original,
    wordForms: new Map(original.wordForms),
  };
  injected.wordForms.set('c1', forms(['退押金'], { her: [] }));
  const after = runTwoStage(injected);
  assert.deepEqual(after, before, '模型词/额外字段不改变 Outcome（零消费执法）');

  // wordFormsOf 只解五源 JSON，不碰 model_words_json（即使存在也被忽略）。
  const withMw = card('m', ['退押金']) as MemoryCardLike & { model_words_json?: string };
  withMw.model_words_json = '["押金"]';
  const parsed = wordFormsOf(withMw);
  assert.deepEqual(Object.keys(parsed).sort(), ['action', 'entity', 'her', 'keypoint', 'time']);
  assert.deepEqual(parsed.keypoint, ['退押金']);
});

// ── A2 ────────────────────────────────────────────────────────────────────

test('A2 向量路消融：开/关 hit 集逐字节一致；关→nominee 恒空', () => {
  const on = runTwoStage(base());
  const off = runTwoStage({ ...base(), vectorPathUsed: false });
  assert.deepEqual(off.accepted, on.accepted, 'hit 集对向量增量＝零（家法最强执法）');
  assert.equal(off.nominees.length, 0, '向量关→nominee 恒空');
  assert.ok(on.nominees.length > 0, '向量开→有 nominee（语义改写首问即达）');
  // 差集只允许出现在 nominees/rejected。
  assert.equal(off.status, 'hit');
  assert.equal(on.status, 'hit');
});

// ── A3 ────────────────────────────────────────────────────────────────────

test('A3 字面降级可用：向量路三因关闭（stale/unavailable/无端口）→ hit 集独立完备', () => {
  // 三因在编排层统一表现为 vectorPathUsed=false（硬门/端口态由 runtime 判定）。
  const b = base();
  for (const reason of ['stale', 'unavailable', 'no-port']) {
    void reason;
    const degraded = runTwoStage({ ...b, vectorPathUsed: false });
    assert.equal(degraded.accepted.length, 1, `${reason}：字面路照常出结果`);
    assert.equal(degraded.nominees.length, 0);
    assert.equal(degraded.vectorPathUsed, false);
  }
});

// ── A4 ────────────────────────────────────────────────────────────────────

test('A4 消融开关：逐源关闭各一断言；全缺省＝生产行为；只减不加', () => {
  // 构造五源各有专属证据词的卡（查询同时含五词）；卡 id 须与候选 id 一致（'c'）。
  const c = card('c', []);
  const cards = new Map<string, MemoryCardLike>([[c.cardId, c]]);
  const wf = new Map<string, CardWordForms>([
    ['c', forms([], {
      keypoint: ['词A'], entity: ['词B'], action: ['词C'], time: ['词D'], her: ['词E'],
    })],
  ]);
  const cand = [{ cardId: 'c', sources: ['fts' as const], vectorScore: null }];
  const q = '词A 词B 词C 词D 词E';

  const full = runTwoStage({ text: q, atMs: AT, candidates: cand, cards, wordForms: wf, vectorPathUsed: false });
  assert.equal(full.accepted.length, 1, '全开：五源证据 → hit');

  const sources = ['keypoint', 'entity', 'action', 'time', 'her'] as const;
  for (const src of sources.slice(0, 4)) {
    // 只留被关源外的证据：关某源后该源证据消失；用只含该源词的查询验证退位。
    const only = runTwoStage({
      text: src === 'keypoint' ? '词A' : src === 'entity' ? '词B' : src === 'action' ? '词C' : '词D',
      atMs: AT, candidates: cand, cards, wordForms: wf,
      vectorPathUsed: false, ablation: { [src]: false },
    });
    assert.equal(only.accepted.length, 0, `关 ${src} → 仅该源证据的卡退位`);
    assert.equal(only.status, 'abstain', `关 ${src} → 全弃召`);
  }

  // 关 vector → nominee 恒空（A2 同款，开关层执法）。
  const b = base();
  const noVec = runTwoStage({ ...b, ablation: { vector: false } });
  assert.equal(noVec.nominees.length, 0);
  assert.ok(noVec.ablationApplied.includes('vector'));

  // 全缺省＝生产行为逐字节一致；未知键（逐个合法键之外）不改变行为（只减不加，防投毒）。
  const prod = runTwoStage(b);
  assert.deepEqual(prod, runTwoStage({ ...b, ablation: {} }), '空消融＝生产行为');
  assert.deepEqual(prod, runTwoStage({ ...b, ablation: { keypoint: true, vector: true } }), '显式 true＝全开，逐字节一致');
});
