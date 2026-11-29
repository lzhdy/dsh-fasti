/**
 * E5–E9 · builder 向量接线红测（施工单批 4 §3.2；临时数据根、真实根零写入）。
 *
 * E5 有端口→卡数＝mem_vectors 行数＋行值正确（含归一化向量/at_ms）。
 * E6 无端口（缺省）→mem_vectors 0 行＋FTS 照常＋报告 vectors=0/vectorModel=null。
 * E7 幂等扩展：同真值同决策同端口两次 apply→mem_vectors 逐行全等。
 * E8 换模型重算：A 建库→B 重跑→全行 model_id=B＋stale=false；A 库以 B 指纹读→stale=true；
 *    row_hash 口径不含向量（vector 列不在 row_hash 面）。
 * E9 触发链三态：consistent / stale（库A配置B）/ absent（不带端口重建）＋向量表清空。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import type { EventRecord } from '../../src/contract/event.ts';
import { appendJsonl } from '../../src/core/jsonl.ts';
import { ulid } from '../../src/core/ulid.ts';
import { buildMemoryIndex } from '../../src/memory/builder.ts';
import { createOnnxEmbeddingPort } from '../../src/memory/embedding-port.ts';
import type { EmbeddingPort } from '../../src/memory/embedding-port.ts';
import { readRevisions } from '../../src/memory/ledger.ts';
import { readVectorGeometry } from '../../src/memory/store.ts';
import { MEMORY_INDEX_FILE } from '../../src/memory/store.ts';
import { withTempRoot, makeExperience } from '../helpers.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURE = path.join(REPO_ROOT, 'tests', 'fixtures', 'toy-embedding');
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const NOW = T0 + 10 * DAY;

function eventRecord(id: string, anchors: string[]): EventRecord {
  return {
    id, schema_version: 1, version: 1, status: 'closed', closed_reason: 'silence',
    channel: 'dsh', pointers: anchors.map((a) => ({ id: a })),
    time_range: { started_at: iso(T0), ended_at: iso(T0 + DAY) }, assembled_at: iso(T0 + DAY),
    summary: '测试摘要', key_points: ['荷花', '会议'], anchors, topic_lines: [],
    summary_quality: 'ready', summary_source: 'llm', summary_prompt_version: null, summary_model: null,
    gist: null, effective_chars: null, raw_chars: null, created_by: 'system', created_at: iso(T0),
    boundary_candidates: [],
  } as EventRecord;
}

function seedTruth(root: string): void {
  const e1 = ulid();
  const e2 = ulid();
  for (const [i, id] of [e1, e2].entries()) {
    appendJsonl(
      path.join(root, 'experiences', '2026-11.jsonl'),
      makeExperience({ id, tick: i, occurred_at: iso(T0 + i * DAY), recorded_at: iso(T0 + i * DAY) }),
    );
  }
  appendJsonl(path.join(root, 'events', '2026-11.jsonl'), eventRecord(ulid(), [e1]));
  appendJsonl(path.join(root, 'events', '2026-11.jsonl'), eventRecord(ulid(), [e2]));
}

function modelDir(root: string, modelId: string): string {
  const dir = path.join(root, 'models', 'embedding', modelId);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(FIXTURE, 'model.onnx'), path.join(dir, 'model.onnx'));
  fs.copyFileSync(path.join(FIXTURE, 'vocab.txt'), path.join(dir, 'vocab.txt'));
  return dir;
}

async function port(root: string, modelId: string): Promise<EmbeddingPort> {
  return createOnnxEmbeddingPort({ modelId, dim: 8, modelDir: modelDir(root, modelId) });
}

function dbAt(root: string): { db: DatabaseSync; file: string } {
  const file = path.join(root, 'projection', 'memory-index', MEMORY_INDEX_FILE);
  return { db: new DatabaseSync(file, { readOnly: true }), file };
}

/** 取向量表全部行（确定性次序）。 */
function vectorRows(root: string): Array<Record<string, unknown>> {
  const { db } = dbAt(root);
  try {
    return db.prepare('SELECT * FROM mem_vectors ORDER BY card_id').all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

// ── E5 ────────────────────────────────────────────────────────────────────

test('E5 有端口：卡数＝mem_vectors 行数，行值正确（dim/model/sha/向量/at_ms）', async () => {
  await withTempRoot(async (root) => {
    seedTruth(root);
    const p = await port(root, 'model-A@toy');
    const report = await buildMemoryIndex({ dataRoot: root, dryRun: false, nowMs: NOW, embedding: p });
    assert.equal(report.vectors, report.cards, '向量行数＝卡数');
    const rows = vectorRows(root);
    assert.equal(rows.length, report.cards);
    const av = p.availability();
    const sha = av.state === 'available' ? av.weightsSha256 : '';
    for (const row of rows) {
      assert.equal(row['dim'], 8);
      assert.equal(row['embedding_model'], 'model-A@toy');
      assert.equal(row['weights_sha256'], sha);
      assert.equal(row['at_ms'], NOW);
      const blob = row['vector_fp32'] as Buffer;
      assert.equal(blob.length, 8 * 4, 'BLOB = dim×4 字节');
      const vec = new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
      const norm = Math.sqrt(Array.from(vec).reduce((s, x) => s + x * x, 0));
      assert.ok(Math.abs(norm - 1) < 1e-4, '落盘向量已 L2 归一');
    }
    const { db } = dbAt(root);
    try {
      const fts = (db.prepare('SELECT COUNT(*) AS n FROM mem_card_fts').get() as { n: number }).n;
      assert.equal(fts, report.cards, 'FTS 照常写入');
    } finally {
      db.close();
    }
  });
});

// ── E6 ────────────────────────────────────────────────────────────────────

test('E6 无端口（缺省）：mem_vectors 0 行＋FTS 照常＋报告 vectors=0/vectorModel=null', async () => {
  await withTempRoot(async (root) => {
    seedTruth(root);
    const report = await buildMemoryIndex({ dataRoot: root, dryRun: false, nowMs: NOW });
    assert.equal(report.vectors, 0);
    assert.equal(report.vectorModel, null);
    assert.equal(report.vectorStatus, 'absent');
    assert.deepEqual(vectorRows(root), [], '向量表存在但零行');
    const { db } = dbAt(root);
    try {
      const fts = (db.prepare('SELECT COUNT(*) AS n FROM mem_card_fts').get() as { n: number }).n;
      assert.equal(fts, report.cards, 'FTS 照常写入（纯词法降级不故障）');
      const cards = (db.prepare('SELECT COUNT(*) AS n FROM mem_card').get() as { n: number }).n;
      assert.equal(cards, report.cards, '建卡照常');
    } finally {
      db.close();
    }
  });
});

// ── E7 ────────────────────────────────────────────────────────────────────

test('E7 幂等扩展：同真值同决策同端口两次 apply→mem_vectors 逐行全等', async () => {
  await withTempRoot(async (root) => {
    seedTruth(root);
    const p = await port(root, 'model-A@toy');
    await buildMemoryIndex({ dataRoot: root, dryRun: false, nowMs: NOW, embedding: p });
    const first = vectorRows(root);
    await buildMemoryIndex({ dataRoot: root, dryRun: false, nowMs: NOW, embedding: p });
    const second = vectorRows(root);
    assert.deepEqual(second, first, '向量表逐行全等（含 vector_fp32 BLOB）');
  });
});

// ── E8 ────────────────────────────────────────────────────────────────────

test('E8 换模型重算：A→B 全行 model_id=B、stale=false；A 库以 B 指纹读 stale=true；row_hash 不含向量', async () => {
  await withTempRoot(async (root) => {
    seedTruth(root);
    const pa = await port(root, 'model-A@toy');
    await buildMemoryIndex({ dataRoot: root, dryRun: false, nowMs: NOW, embedding: pa });
    // A 库上以 B 指纹调只读几何 → stale=true（指纹不符拒用的状态可查询执法）。
    const avB = (await port(root, 'model-B@toy')).availability();
    const shaB = avB.state === 'available' ? avB.weightsSha256 : '';
    {
      const { db } = dbAt(root);
      try {
        const geom = readVectorGeometry(db, { modelId: 'model-B@toy', weightsSha256: shaB });
        assert.equal(geom.stale, true, 'A 库以 B 指纹读 → stale=true');
        assert.deepEqual(geom.models, ['model-A@toy']);
      } finally {
        db.close();
      }
    }
    // 换模型 B 重跑（影子重算 + 原子切换）。
    const pb = await port(root, 'model-B@toy');
    const reportB = await buildMemoryIndex({ dataRoot: root, dryRun: false, nowMs: NOW, embedding: pb });
    assert.equal(reportB.vectors, reportB.cards);
    assert.equal(reportB.vectorStatus, 'consistent', '切换后指纹一致（无旧库冲突）');
    for (const row of vectorRows(root)) {
      assert.equal(row['embedding_model'], 'model-B@toy', '全行 model_id=B');
    }
    {
      const { db } = dbAt(root);
      try {
        const geom = readVectorGeometry(db, { modelId: 'model-B@toy', weightsSha256: shaB });
        assert.equal(geom.stale, false, '切换后 stale=false');
      } finally {
        db.close();
      }
    }
  });

  // row_hash 口径不含向量：换模型只改 mem_vectors，不得改变账本 row_hash_sum（B4 幂等断言不破）。
  await withTempRoot(async (root) => {
    seedTruth(root);
    const indexDir = path.join(root, 'projection', 'memory-index');
    const p = await port(root, 'model-A@toy');
    await buildMemoryIndex({ dataRoot: root, dryRun: false, nowMs: NOW, embedding: p });
    const hashA = readRevisions(indexDir).at(-1)?.row_hash_sum;
    const p2 = await port(root, 'model-B@toy');
    await buildMemoryIndex({ dataRoot: root, dryRun: false, nowMs: NOW, embedding: p2 });
    const hashB = readRevisions(indexDir).at(-1)?.row_hash_sum;
    assert.equal(typeof hashA, 'string');
    assert.equal(hashB, hashA, '换模型后 row_hash_sum 不变（向量列不在 row_hash 面）');
  });
});

// ── E9 ────────────────────────────────────────────────────────────────────

test('E9 触发链三态：consistent / stale（库A配置B dry-run）/ absent（不带端口重建且向量清空）', async () => {
  await withTempRoot(async (root) => {
    seedTruth(root);
    const pa = await port(root, 'model-A@toy');
    await buildMemoryIndex({ dataRoot: root, dryRun: false, nowMs: NOW, embedding: pa });

    // ①带 B 端口 dry-run → 报告 stale（库 A 配置 B）。
    const pb = await port(root, 'model-B@toy');
    const previewStale = await buildMemoryIndex({ dataRoot: root, dryRun: true, nowMs: NOW, embedding: pb });
    assert.equal(previewStale.vectorStatus, 'stale', '库A配置B → 过期');
    assert.deepEqual(previewStale.storedVectorGeometry.models, ['model-A@toy'], '旧指纹显影');

    // ②带 B 端口 apply → consistent（首次无冲突场景另测；此处同库换模型切换后一致）。
    const applyB = await buildMemoryIndex({ dataRoot: root, dryRun: false, nowMs: NOW, embedding: pb });
    assert.equal(applyB.vectorStatus, 'consistent');

    // ③不带端口重建 → absent + mem_vectors 清空。
    const noPort = await buildMemoryIndex({ dataRoot: root, dryRun: false, nowMs: NOW });
    assert.equal(noPort.vectorStatus, 'absent', '本次重建未启用向量');
    assert.equal(noPort.vectors, 0);
    assert.deepEqual(vectorRows(root), [], '向量表清空（显式关闭非静默丢失，报告显眼提示）');
  });

  // consistent 首次建库（空目标库 + 端口）→ consistent。
  await withTempRoot(async (root) => {
    seedTruth(root);
    const p = await port(root, 'model-A@toy');
    const report = await buildMemoryIndex({ dataRoot: root, dryRun: true, nowMs: NOW, embedding: p });
    assert.equal(report.vectorStatus, 'consistent', '首次建库（目标库无旧向量）→ 一致');
  });
});
