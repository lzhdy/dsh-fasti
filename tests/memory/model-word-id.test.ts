/**
 * 幂等键四元组对撞红测（D-2 修订案落地留痕）。
 *
 * 断言：同四元组入参下，memory 侧 `modelWordId` 与 event 侧 `shadowWordIdOf`
 * 产出逐字节相同的 id——两侧同口径 `event_id|event_version|word_norm|origin`
 * 管道拼接（封存稿 §3.1 修订后定值），不再一处 JSON.stringify、一处管道符。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { modelWordId } from '../../src/memory/lexical.ts';
import { shadowWordIdOf } from '../../src/event/shadow-word-log.ts';

test('幂等键对撞：同四元组入参 modelWordId 与 shadowWordIdOf 产出逐字节相同 id', () => {
  const eventId = 'ev-1';
  const eventVersion = 2;
  const wordNorm = '荷花';
  const origin = 'model-keyword' as const;

  const memoryId = modelWordId(eventId, eventVersion, wordNorm, origin);
  const shadowId = shadowWordIdOf(eventId, eventVersion, wordNorm, origin);

  assert.equal(memoryId.length, 32);
  assert.equal(memoryId, shadowId, '两侧幂等键必须同口径同输入同输出');
});

test('幂等键对撞：model-synonym 通道两侧亦逐字节相同', () => {
  const memoryId = modelWordId('evt-9', 5, '同义词乙', 'model-synonym');
  const shadowId = shadowWordIdOf('evt-9', 5, '同义词乙', 'model-synonym');
  assert.equal(memoryId, shadowId);
});
