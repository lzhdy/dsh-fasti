/**
 * T2 · 写柄窄写面单测补回（施工单 §3.4）：
 * recordMiss 落库与 gate_status 枚举／pruneMisses 按策略删行／
 * missSentinelSnapshot 读数／writeAuditRun 单事务写 run+items／
 * transactionApply 事务边界（DB 提交后追加账本）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openMemoryWrite } from '../../src/memory/store.ts';
import { cleanupTempRoot, makeTempRoot } from '../helpers.ts';

const T0 = Date.parse('2026-11-01T00:00:00.000Z');
const DAY = 86_400_000;

function indexDirOf(root: string): string {
  return path.join(root, 'projection', 'memory-index');
}

test('T2-1 recordMiss 落库 + gate_status 枚举 + 哨兵读数', () => {
  const root = makeTempRoot('storew-t1-');
  try {
    const handle = openMemoryWrite({ indexDir: indexDirOf(root) });
    try {
      handle.recordMiss({
        termNorm: '荷花', channel: 'dsh', observedMs: T0,
        anchorEventId: null, anchorIds: null, returnedCount: 0,
        gateStatus: 'no-match',
      });
      const db = new DatabaseSync(path.join(indexDirOf(root), 'memory-index.sqlite'), { readOnly: true });
      try {
        const rows = db.prepare('SELECT * FROM mem_miss').all() as Array<Record<string, unknown>>;
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.['gate_status'], 'no-match');
      } finally {
        db.close();
      }
      assert.ok(handle.missSentinelSnapshot() !== null);
    } finally {
      void handle.close();
    }
  } finally {
    cleanupTempRoot(root);
  }
});

test('T2-2 pruneMisses 按策略删行（超龄淘汰）', () => {
  const root = makeTempRoot('storew-t2-');
  try {
    const handle = openMemoryWrite({ indexDir: indexDirOf(root) });
    try {
      for (const at of [T0, T0 + 2 * DAY, T0 + 5 * DAY]) {
        handle.recordMiss({
          termNorm: `词${at}`, channel: 'dsh', observedMs: at,
          anchorEventId: null, anchorIds: null, returnedCount: 0,
          gateStatus: 'abstain',
        });
      }
      const outcome = handle.pruneMisses({
        asOfMs: T0 + 6 * DAY, windowDays: 3, hardCapK: 10, policyVersion: 'test',
      });
      assert.equal(outcome.applied, true);
      assert.ok(outcome.kept < 3, '窗口外旧行被裁');
    } finally {
      void handle.close();
    }
  } finally {
    cleanupTempRoot(root);
  }
});

test('T2-3 writeAuditRun 单事务写 run + items', () => {
  const root = makeTempRoot('storew-t3-');
  try {
    const handle = openMemoryWrite({ indexDir: indexDirOf(root) });
    try {
      handle.writeAuditRun(
        {
          runId: 'run1', createdMs: T0, sampleN: 2, probeSetVersion: 'v1',
          modelTag: 'test', metricsJson: '{}', notesJson: '{}',
        },
        [
          { runId: 'run1', itemNo: 1, probeType: 'gold', expectedRef: 'mc_a', returnedRefsJson: '[]', passed: 1, detailJson: '{}' },
          { runId: 'run1', itemNo: 2, probeType: 'decoy', expectedRef: null, returnedRefsJson: '[]', passed: 0, detailJson: '{}' },
        ],
      );
      const db = new DatabaseSync(path.join(indexDirOf(root), 'memory-index.sqlite'), { readOnly: true });
      try {
        assert.equal((db.prepare('SELECT COUNT(*) AS n FROM mem_audit_run').get() as { n: number }).n, 1);
        assert.equal((db.prepare('SELECT COUNT(*) AS n FROM mem_audit_item').get() as { n: number }).n, 2);
      } finally {
        db.close();
      }
    } finally {
      void handle.close();
    }
  } finally {
    cleanupTempRoot(root);
  }
});

test('T2-4 transactionApply：DB 提交后追加 revisions 账本', () => {
  const root = makeTempRoot('storew-t4-');
  try {
    const indexDir = indexDirOf(root);
    const handle = openMemoryWrite({ indexDir });
    try {
      handle.transactionApply(
        { cards: [], aliases: [] },
        {
          revision: 1, slug: 'schema-init', at_ms: T0, schema_version: 4,
          truth_fingerprint: 'h', prior_revision: null, card_count: 0, alias_count: 0,
          row_hash_sum: 'rh', shadow_diff: { added: 0, removed: 0, changed: 0 },
          reason: 'test', operator: 'offline-cli',
        },
        [],
      );
      assert.ok(fs.existsSync(path.join(indexDir, 'revisions.jsonl')), '账本在 DB 提交后落盘');
    } finally {
      void handle.close();
    }
  } finally {
    cleanupTempRoot(root);
  }
});
