/**
 * 影子词日志测试（K9 立项件，批 3 影子期前置改造 · 施工单 §2.5）。
 *
 * 覆盖（红测清单 · 影子日志）：
 *  - append 幂等（同键重复单行）；
 *  - 重放等价（读回行与落盘行逐字节一致——K9 金标：重建＝逐行重放）；
 *  - append-only（无更新/删除口，冻结面自证）；
 *  - sensitive 位存在且恒 0（分期预留，红线 4）；
 *  - 读口返回全行（字段齐全）；
 *  - 写失败吞错＋遥测计数（观测丢失不是事实丢失，#171 纪律）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import * as shadow from '../../src/event/shadow-word-log.ts';
import { buildShadowWordRow, readShadowWords, appendShadowWords, modelWordShadowPathOf } from '../../src/event/shadow-word-log.ts';
import type { ShadowWordInput } from '../../src/event/shadow-word-log.ts';
import { sha256Hex } from '../../src/core/hash.ts';
import { normalizeLexicalText } from '../../src/core/text.ts';
import { isMutatingCapability } from '../../src/contract/frozen-surface.ts';
import { toJsonLine } from '../../src/core/jsonl.ts';
import { cleanupTempRoot, makeTempRoot } from '../helpers.ts';

const FP_PROMPT = sha256Hex('KEYWORD_PROMPT_SEGMENT');

function input(overrides: Partial<ShadowWordInput> = {}): ShadowWordInput {
  return {
    event_id: 'evt-1',
    event_version: 2,
    origin: 'model-keyword',
    word: '样例',
    at_ms: 1_700_000_000_000,
    fp_model: 'test-model',
    fp_prompt: FP_PROMPT,
    ...overrides,
  };
}

test('批3-shadow-1 行形状：幂等键/规范化/哈希/来源标记/sensitive 恒 0', () => {
  const row = buildShadowWordRow(input());
  const wordNorm = normalizeLexicalText('样例');
  assert.equal(row.id, sha256Hex(`evt-1|2|${wordNorm}|model-keyword`).slice(0, 32), '幂等键（预注册 §3.1）');
  assert.equal(row.word_norm, wordNorm);
  assert.equal(row.word_hash, sha256Hex(wordNorm));
  assert.equal(row.origin, 'model-keyword');
  assert.equal(row.event_id, 'evt-1');
  assert.equal(row.event_version, 2);
  assert.equal(row.fp_model, 'test-model');
  assert.equal(row.fp_prompt, FP_PROMPT);
  assert.equal(row.sensitive, 0, 'sensitive 位存在且恒 0（分期预留）');
});

test('批3-shadow-2 append 幂等：同键重复单行', () => {
  const root = makeTempRoot();
  try {
    const row = buildShadowWordRow(input());
    appendShadowWords(root, [row]);
    appendShadowWords(root, [row, buildShadowWordRow(input())]); // 同键再来两条
    const rows = readShadowWords(root);
    assert.equal(rows.length, 1, '同键只留一行');
  } finally {
    cleanupTempRoot(root);
  }
});

test('批3-shadow-3 重放等价：读回行与落盘行逐字节一致（row_hash_sum 金标）', () => {
  const root = makeTempRoot();
  try {
    const rows = [
      buildShadowWordRow(input({ word: '关键词甲', origin: 'model-keyword' })),
      buildShadowWordRow(input({ word: '同义词乙', origin: 'model-synonym' })),
    ];
    appendShadowWords(root, rows);
    const lines = fs.readFileSync(modelWordShadowPathOf(root), 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 2);
    const readBack = readShadowWords(root);
    assert.deepEqual(readBack.map((row) => toJsonLine(row)), lines, '逐行重放逐字节相等');
  } finally {
    cleanupTempRoot(root);
  }
});

test('批3-shadow-4 append-only：导出名不触冻结面禁词（无更新/删除口）', () => {
  for (const name of Object.keys(shadow)) {
    assert.equal(isMutatingCapability(name), false, `导出名 ${name} 命中禁词`);
  }
});

test('批3-shadow-5 读口返回全行（字段齐全）', () => {
  const root = makeTempRoot();
  try {
    appendShadowWords(root, [buildShadowWordRow(input())]);
    const rows = readShadowWords(root);
    assert.equal(rows.length, 1);
    assert.deepEqual(Object.keys(rows[0] as object).sort(), [
      'at_ms',
      'event_id',
      'event_version',
      'fp_model',
      'fp_prompt',
      'id',
      'origin',
      'sensitive',
      'word',
      'word_hash',
      'word_norm',
    ]);
  } finally {
    cleanupTempRoot(root);
  }
});

test('批3-shadow-6 写失败吞错＋遥测计数（绝不抛、不阻闭合管线）', () => {
  const root = makeTempRoot();
  try {
    // 把 shadow 文件路径占成目录 → 读/写该路径必失败。
    fs.mkdirSync(modelWordShadowPathOf(root));
    shadow.resetShadowWordLogStats();
    assert.doesNotThrow(() => appendShadowWords(root, [buildShadowWordRow(input())]));
    assert.equal(shadow.shadowWordLogStats().writeFailures, 1, '写失败计数');
  } finally {
    cleanupTempRoot(root);
  }
});
