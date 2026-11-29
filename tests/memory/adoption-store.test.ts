/**
 * T1 · 沿用件单测补回：adoption-store 窄写面
 * （append-only 追加读回／foldAdoptions 投影 Map／重复 card_id 后值覆盖）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { buildAdoptionRecord, foldAdoptions } from '../../src/memory/adoption.ts';
import { ADOPTIONS_FILE, openAdoptionStore } from '../../src/memory/adoption-store.ts';
import { cleanupTempRoot, makeTempRoot } from '../helpers.ts';

const T0 = Date.parse('2026-11-01T00:00:00.000Z');

test('T1-1 append-only 追加读回 + 账本落 indexDir', () => {
  const root = makeTempRoot('adopt-t1-');
  try {
    const store = openAdoptionStore(root);
    const row = buildAdoptionRecord({ cardId: 'mc_a', atMs: T0, contentHash: 'h1' });
    store.append(row);
    const rows = store.read();
    assert.deepEqual(rows, [row]);
    assert.ok(path.isAbsolute(path.join(root, ADOPTIONS_FILE)));
  } finally {
    cleanupTempRoot(root);
  }
});

test('T1-2 foldAdoptions：重复 card_id 后值覆盖（幂等折叠）', () => {
  const root = makeTempRoot('adopt-t2-');
  try {
    const store = openAdoptionStore(root);
    store.append(buildAdoptionRecord({ cardId: 'mc_a', atMs: T0, contentHash: 'h1' }));
    store.append(buildAdoptionRecord({ cardId: 'mc_b', atMs: T0 + 1, contentHash: 'h2' }));
    store.append(buildAdoptionRecord({ cardId: 'mc_a', atMs: T0 + 2, contentHash: 'h3' }));
    const folded = foldAdoptions(store.read());
    assert.equal(folded.get('mc_a')?.hitCount, 2);
    assert.equal(folded.get('mc_a')?.lastHitMs, T0 + 2);
    assert.equal(folded.get('mc_b')?.hitCount, 1);
  } finally {
    cleanupTempRoot(root);
  }
});

test('T1-3 账本缺失 → 折叠为空 Map', () => {
  const root = makeTempRoot('adopt-t3-');
  try {
    const folded = foldAdoptions(openAdoptionStore(root).read());
    assert.equal(folded.size, 0);
  } finally {
    cleanupTempRoot(root);
  }
});
