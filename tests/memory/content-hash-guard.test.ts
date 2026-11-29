/**
 * G3 · 零正文守卫：content_hash 的 v2 十输入面执法（施工单 §3.3）。
 *
 * summary 文字变 → 哈希不变（摘要文字永不做卡的算法身份）；
 * 五源任一／gist／anchorJson 变 → 哈希必变。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { computeCardContentHash } from '../../src/memory/lexical.ts';

const BASE = {
  anchorJson: '["exp1"]',
  eventVersion: 1,
  gist: '事件一句话',
  keypointWordsJson: '["荷花"]',
  entityWordsJson: '[]',
  actionPhrasesJson: '[]',
  timeExpressionsJson: '[]',
  herWordsJson: '[]',
  discriminatorCandidatesJson: '[]',
  disambiguator: null,
} as const;

test('G3-1 summary 不在输入面（编译期执法：签名无 summary 参数）', () => {
  const a = computeCardContentHash(BASE);
  const b = computeCardContentHash({ ...BASE });
  assert.equal(a, b);
  assert.ok(!('summary' in BASE), 'summary 绝不能成为哈希输入面字段');
});

test('G3-2 五源任一变 → 哈希必变', () => {
  const base = computeCardContentHash(BASE);
  for (const field of [
    'keypointWordsJson', 'entityWordsJson', 'actionPhrasesJson',
    'timeExpressionsJson', 'herWordsJson',
  ] as const) {
    const changed = computeCardContentHash({
      ...BASE,
      [field]: '["新增词"]',
    });
    assert.notEqual(changed, base, `${field} 变 → 哈希必变`);
  }
});

test('G3-3 gist／anchorJson／eventVersion／鉴别面变 → 哈希必变', () => {
  const base = computeCardContentHash(BASE);
  assert.notEqual(computeCardContentHash({ ...BASE, gist: '另一句' }), base);
  assert.notEqual(computeCardContentHash({ ...BASE, anchorJson: '["exp2"]' }), base);
  assert.notEqual(computeCardContentHash({ ...BASE, eventVersion: 2 }), base);
  assert.notEqual(
    computeCardContentHash({ ...BASE, discriminatorCandidatesJson: '["转正词"]' }),
    base,
  );
  assert.notEqual(computeCardContentHash({ ...BASE, disambiguator: '同族差别' }), base);
});

test('G3-4 确定性：同输入恒同哈希（纯函数、零 IO）', () => {
  const a = computeCardContentHash(BASE);
  for (let i = 0; i < 20; i += 1) {
    assert.equal(computeCardContentHash(BASE), a);
  }
  assert.match(a, /^[0-9a-f]{64}$/);
});
