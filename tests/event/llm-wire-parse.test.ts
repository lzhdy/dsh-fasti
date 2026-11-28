/**
 * 摘要线协议三字段解析测试（批 3 影子期前置改造，施工单 §2.2）。
 *
 * 覆盖（红测清单 · wire）：
 *  - 三字段缺失 → 无字段不抛；
 *  - keywords/synonyms 元素非字符串 → **整字段丢弃**（fail-soft）；
 *  - 单条 >20 码点 → 该条丢弃；
 *  - >10 条 → 截到 10；
 *  - 正常 → 解析 + 规范化去重（NFKC→空白折叠→ASCII 小写，保留首见词形）；
 *  - gist：缺失无字段 / 非字符串丢弃 / 字符串透传（长度与 H7 归 closure 校验链）。
 *
 * 既有四字段解析严格度一字不变（既有用例在 tests/adapters/dsh/task90-l3-strict-parse.test.ts）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseSummaryPayload } from '../../src/event/llm-wire-parse.ts';

const BASE = {
  summary: '她打开了一个网页。',
  key_points: ['打开了网页'],
  anchor_serials: [1],
};

test('批3-wire-1 三字段缺失 → 无字段、不抛（既有四字段照常解析）', () => {
  const response = parseSummaryPayload(JSON.stringify(BASE));
  assert.equal(response.summary, '她打开了一个网页。');
  assert.deepEqual(response.keyPoints, ['打开了网页']);
  assert.deepEqual(response.anchor_serials, [1]);
  assert.equal('keywords' in response, false, '缺失 → 无字段');
  assert.equal('synonyms' in response, false, '缺失 → 无字段');
  assert.equal('gist' in response, false, '缺失 → 无字段');
});

test('批3-wire-2 非数组或元素非字符串 → 整字段丢弃（不抛、不半截）', () => {
  const notArray = parseSummaryPayload(JSON.stringify({ ...BASE, keywords: '词', synonyms: ['x'] }));
  assert.equal('keywords' in notArray, false, '非数组整字段丢弃');
  assert.deepEqual(notArray.synonyms, ['x'], '邻字段不受牵连');

  const badItem = parseSummaryPayload(JSON.stringify({ ...BASE, keywords: ['好词', 5] }));
  assert.equal('keywords' in badItem, false, '元素非字符串整字段丢弃');
});

test('批3-wire-3 单条 >20 码点 → 该条丢弃；空串/纯空白丢弃', () => {
  const long = '词'.repeat(21);
  const response = parseSummaryPayload(
    JSON.stringify({ ...BASE, keywords: [long, '短词', '', '   '] }),
  );
  assert.deepEqual(response.keywords, ['短词'], '超长条与空条丢弃，其余保留');
});

test('批3-wire-4 上限 10 条 → 超出截掉', () => {
  const words = Array.from({ length: 12 }, (_, i) => `词${i}`);
  const response = parseSummaryPayload(JSON.stringify({ ...BASE, keywords: words }));
  assert.equal(response.keywords?.length, 10);
  assert.deepEqual(response.keywords, words.slice(0, 10), '截尾保序');
});

test('批3-wire-5 正常解析＋规范化去重（保留首见词形，trim 后入库）', () => {
  const response = parseSummaryPayload(
    JSON.stringify({ ...BASE, keywords: ['Foo', 'foo', '  bar  ', 'ＢＡＲ'], synonyms: ['同义'] }),
  );
  assert.deepEqual(response.keywords, ['Foo', 'bar'], 'NFKC＋小写归一去重、首见词形保留');
  assert.deepEqual(response.synonyms, ['同义']);
});

test('批3-wire-6 gist：非字符串丢弃；字符串原样透传；缺失无字段', () => {
  const bad = parseSummaryPayload(JSON.stringify({ ...BASE, gist: 42 }));
  assert.equal('gist' in bad, false, '非字符串丢弃');

  const good = parseSummaryPayload(JSON.stringify({ ...BASE, gist: '她打开了一个网页。' }));
  assert.equal(good.gist, '她打开了一个网页。');
});
