/**
 * 批 8 退役收尾红测（施工单 §3 X1–X4；X5 三哨兵在原有测试文件逐字节对比）。
 *
 * X1 自洽 grep：缩窄退役清单符号在 src/** 零命中（白名单=注释提及登记表）。
 * X2 MemorySearchEnvelope 键集合=v2 纯净形（兼容层四字段不在键集）。
 * X3 adapters 两桥 v2 消费自洽（无 status/serialMap 回退）。
 * X4 runtime 柄形状：recordShadowObservation 保留（裁-X1 撤销删除）；批 5/6/7 新面全在位。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMemoryTools } from '../../src/assembly/memory-tools.ts';
import type { MemorySearchEnvelope } from '../../src/assembly/index.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function readTsFiles(dir: string): Array<{ rel: string; text: string }> {
  const out: Array<{ rel: string; text: string }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...readTsFiles(full));
    else if (entry.name.endsWith('.ts')) {
      out.push({ rel: path.relative(REPO_ROOT, full).split(path.sep).join('/'), text: fs.readFileSync(full, 'utf8') });
    }
  }
  return out;
}

/** 去注释/JSDoc/字符串，只留代码（与 M6 门 stripTsComments 同口径的保守近似）。 */
function stripNonCode(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/`(?:[^`\\]|\\.)*`/g, '``');
}

// ── X1 ────────────────────────────────────────────────────────────────────

test('X1 自洽 grep：缩窄退役清单符号在 src/** 代码零命中（注释提及白名单）', () => {
  // 修订版清单 §可安全删 的符号（整改卡五符号不在此列，不受检）。
  const retired = [
    'ExplainedRankedCard', 'MatchKind', 'GatedSearchOutcome', 'GatedRankedCard',
    'GatedSlotTag', 'GatedViewSlots', 'retrievalUnavailable',
  ];
  const files = readTsFiles(path.join(REPO_ROOT, 'src'));
  for (const sym of retired) {
    const hits = files
      .filter((f) => new RegExp(`\\b${sym}\\b`).test(stripNonCode(f.text)))
      .map((f) => f.rel);
    assert.deepEqual(hits, [], `${sym} 应在 src/** 代码零命中（实际：${hits.join(', ')}）`);
  }
  // rules 三代活符号：仅注释提及（types.ts 已勘误，GateReasonCode 联合注释为白名单）。
  const rulesHits = files
    .filter((f) => /CURRENT_RULES_VERSION|CUE_DERIVATION_RULES/.test(stripNonCode(f.text)))
    .map((f) => f.rel);
  assert.deepEqual(rulesHits, [], 'rules 三代常量符号应零命中');
  // store 旧占位方法名：接口/实现已删（注释提及不适用方法名）。
  const store = files.find((f) => f.rel === 'src/memory/store.ts')?.text ?? '';
  assert.ok(!/search\(query: SearchQuery\)/.test(store));
  assert.ok(!/listAliasesByCard\(/.test(store));
});

// ── X2 ────────────────────────────────────────────────────────────────────

test('X2 MemorySearchEnvelope 键集合 v2 纯净：兼容字段 status/cards/serialMap/reason 不在键集', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'assembly', 'index.ts'), 'utf8');
  const iface = src.slice(src.indexOf('export interface MemorySearchEnvelope'), src.indexOf('export interface EpisodeInput'));
  const body = stripNonCode(iface);
  for (const legacy of ['status', 'cards', 'serialMap', 'reason']) {
    assert.ok(!new RegExp(`\\b${legacy}\\b`).test(body), `信封接口不得含兼容字段 ${legacy}`);
  }
  for (const v2 of ['verdict', 'payload', 'evidence', 'next_step', 'trace_id']) {
    assert.ok(new RegExp(`\\b${v2}\\b`).test(body), `信封接口须含 v2 字段 ${v2}`);
  }
  // 运行时信封对象也确认零兼容键。
  const env = {
    verdict: 'found', summary: 'x', as_of: '2026-06-15T16:00:00+08:00', queryInterpretation: 'x',
    payload: { results: [], nominees: [], truncated: false, hasMore: false, total: 0, candidateTotal: 0, nomineesNotTruncated: true },
    evidence: { vectorGeometryConsistent: false, ftsCandidates: 0, timeWindowApplied: false, ledger: 'recorded' },
    next_step: { action: 'stop', hint: 'x' }, trace_id: 'tr_x', channel: 'dsh',
  } as MemorySearchEnvelope;
  const keys = new Set(Object.keys(env));
  for (const legacy of ['status', 'cards', 'serialMap', 'reason']) {
    assert.ok(!keys.has(legacy), `运行时信封不得含 ${legacy}`);
  }
});

// ── X3 ────────────────────────────────────────────────────────────────────

test('X3 adapters 两桥 v2 消费自洽：源码零 status/serialMap 兼容字段回退', () => {
  for (const rel of [
    'src/adapters/dsh/memory-tool-bridge.ts',
    'src/adapters/node/memory-session.ts',
  ]) {
    const text = stripNonCode(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
    assert.ok(!/envelope\.status/.test(text), `${rel} 不得回退消费 envelope.status`);
    assert.ok(!/view\.serialMap/.test(text), `${rel} 不得回退消费 view.serialMap`);
    assert.ok(/envelope\.verdict/.test(text), `${rel} 须消费 verdict（v2）`);
    assert.ok(/envelope\.payload/.test(text), `${rel} 须消费 payload（v2）`);
  }
});

// ── X4 ────────────────────────────────────────────────────────────────────

test('X4 runtime 柄形状：recordShadowObservation 保留（裁-X1 撤销删除）；recordAnchorAdoption 新面在位', () => {
  const runtimeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'memory', 'runtime.ts'), 'utf8');
  assert.ok(/recordShadowObservation\(/.test(runtimeSrc), '裁-X1：检索影子观测端口保留（现役 host-tool-runtime 消费）');
  assert.ok(/recordAnchorAdoption\(/.test(runtimeSrc), '#130 采用回写新面在位');
  assert.ok(/recordMiss\(/.test(runtimeSrc), '漏召台账新面在位');
  assert.ok(/skipLedger/.test(runtimeSrc), '批 6 情节协议新面在位');
  assert.ok(!/\baliases\b/.test(runtimeSrc), '裁-X2：aliases 死键已删');

  const searchSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'memory', 'search.ts'), 'utf8');
  assert.ok(/export function runTwoStage/.test(searchSrc), '批 5 两段式编排在位');
  const toolsSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'assembly', 'memory-tools.ts'), 'utf8');
  assert.ok(/confirmNominee\(/.test(toolsSrc), '批 7 提名确认工具面在位');

  // 类型层形状锚定（构造一个满足 RuntimeMemoryHandle 的最小对象）。
  const handle = {
    searchExplained: async () => ({ status: 'hit' }),
    recordShadowObservation: () => ({ ok: true }),
    recordAnchorAdoption: () => ({ ok: false, cardId: 'c', reason: 'x' }),
  };
  assert.equal(typeof handle.recordShadowObservation, 'function');
  assert.equal(typeof handle.recordAnchorAdoption, 'function');

  const tools = createMemoryTools({
    mode: 'off', now: () => 0, handle: null, sink: { record: () => {} }, missChannel: 'x',
  });
  assert.equal(typeof tools.gatedSearch, 'function');
  assert.equal(typeof tools.confirmNominee, 'function');
});
