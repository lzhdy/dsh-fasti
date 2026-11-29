/**
 * L4 批 2 · 离线重建主链红测 B1–B9（施工单 §3.2；临时数据根、真实根零写入）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { EventRecord } from '../../src/contract/event.ts';
import { appendJsonl } from '../../src/core/jsonl.ts';
import { ulid } from '../../src/core/ulid.ts';
import { buildMemoryIndex, computeTruthFingerprint, classifyAnchors } from '../../src/memory/builder.ts';
import { openAdoptionStore } from '../../src/memory/adoption-store.ts';
import { appendDecision } from '../../src/memory/ledger.ts';
import { deriveCardId } from '../../src/memory/lexical.ts';
import { MemoryAnchorDanglingError } from '../../src/memory/memory-errors.ts';
import type { DecisionRecord } from '../../src/memory/types.ts';
import { cleanupTempRoot, makeExperience, makeTempRoot } from '../helpers.ts';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();

function eventRecord(id: string, anchors: string[], overrides: Partial<EventRecord> = {}): EventRecord {
  return {
    id,
    schema_version: 1,
    version: 1,
    status: 'closed',
    closed_reason: 'silence',
    channel: 'dsh',
    pointers: anchors.map((a) => ({ id: a })),
    time_range: { started_at: iso(T0), ended_at: iso(T0 + DAY) },
    assembled_at: iso(T0 + DAY),
    summary: '客观摘要（仅供测试阅读，不进卡）',
    key_points: ['关键点一'],
    anchors,
    topic_lines: [],
    summary_quality: 'ready',
    summary_source: 'llm',
    summary_prompt_version: null,
    summary_model: null,
    gist: null,
    effective_chars: null,
    raw_chars: null,
    created_by: 'system',
    created_at: iso(T0 + DAY),
    boundary_candidates: [],
    ...overrides,
  } as EventRecord;
}

interface Truth {
  root: string;
  e1: string;
  e2: string;
  e3: string;
  eventA: EventRecord;
  eventB: EventRecord;
}

function makeTruth(): Truth {
  const root = makeTempRoot('builder-test-');
  const e1 = ulid();
  const e2 = ulid();
  const e3 = ulid();
  for (const [i, id] of [e1, e2, e3].entries()) {
    const at = T0 + i * DAY;
    appendJsonl(
      path.join(root, 'experiences', '2026-11.jsonl'),
      makeExperience({ id, tick: i, occurred_at: iso(at), recorded_at: iso(at) }),
    );
  }
  const eventA = eventRecord(ulid(), [e1, e2]);
  const eventB = eventRecord(ulid(), [e3], {
    time_range: { started_at: iso(T0 + 2 * DAY), ended_at: iso(T0 + 3 * DAY) },
  });
  appendJsonl(path.join(root, 'events', '2026-11.jsonl'), eventA);
  appendJsonl(path.join(root, 'events', '2026-11.jsonl'), eventB);
  return { root, e1, e2, e3, eventA, eventB };
}

function decision(overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    decision_id: ulid(),
    at_ms: T0 + 10 * DAY,
    action: 'invalidate',
    card_id: null,
    event_id: ulid(),
    anchor_json: '[]',
    content_hash: 'h',
    model_tag: 'test',
    reason: 'test',
    created_by: 'her',
    ...overrides,
  } as DecisionRecord;
}

function cardRows(indexDir: string): Array<Record<string, unknown>> {
  const db = new DatabaseSync(path.join(indexDir, 'memory-index.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT * FROM mem_card ORDER BY card_id').all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

test('B1 收集口径：open 不建卡；summary_quality≠ready 不建卡；closed+ready 建卡', async () => {
  const t = makeTruth();
  try {
    // 追加一个 open 事件和一个 closed/pending 事件
    appendJsonl(path.join(t.root, 'events', '2026-11.jsonl'), eventRecord(ulid(), [t.e1], { status: 'open' }));
    appendJsonl(path.join(t.root, 'events', '2026-11.jsonl'), eventRecord(ulid(), [t.e1], { summary_quality: 'pending' }));
    const report = await buildMemoryIndex({ dataRoot: t.root, dryRun: true, nowMs: T0 + 5 * DAY });
    assert.equal(report.cards, 2, '仅 A/B 两个 closed+ready 事件建卡');
    assert.deepEqual(report.danglingAnchors, []);
    cleanupTempRoot(report.outputDir);
  } finally {
    cleanupTempRoot(t.root);
  }
});

test('B2 锚点三分：合法建卡；空锚 abstain；形态缺陷 form-invalid；悬空 not-found', () => {
  assert.equal(classifyAnchors([ulid()], () => true).status, 'ok');
  assert.equal(classifyAnchors([], () => true).status, 'abstain');
  assert.equal(classifyAnchors(['not-a-ulid'], () => true).status, 'form-invalid');
  assert.equal(classifyAnchors(null, () => true).status, 'form-invalid');
  assert.equal(classifyAnchors([ulid()], () => false).status, 'not-found');
});

test('B3+B7 悬空零产物：danglingAnchors 非空 + 真实/影子库零写入；成功则 fsync→rename→账本一行', async () => {
  const t = makeTruth();
  try {
    appendJsonl(path.join(t.root, 'events', '2026-11.jsonl'), eventRecord(ulid(), [ulid()], {
      id: '01J0000000000000000000000Z',
    }));
    await assert.rejects(
      buildMemoryIndex({ dataRoot: t.root, dryRun: false, nowMs: T0 + 5 * DAY }),
      MemoryAnchorDanglingError,
    );
    assert.ok(!fs.existsSync(path.join(t.root, 'projection', 'memory-index', 'memory-index.sqlite')));
  } finally {
    cleanupTempRoot(t.root);
  }

  const t2 = makeTruth();
  try {
    const report = await buildMemoryIndex({ dataRoot: t2.root, dryRun: false, nowMs: T0 + 5 * DAY });
    assert.equal(report.revision, 1);
    assert.equal(report.cards, 2);
    const ledger = fs.readFileSync(path.join(t2.root, 'projection', 'memory-index', 'revisions.jsonl'), 'utf8')
      .trim().split('\n').filter((l) => l !== '');
    assert.equal(ledger.length, 1, 'apply 后 revisions 追加恰一行');
  } finally {
    cleanupTempRoot(t2.root);
  }
});

test('B4 幂等：同真值连跑两次逐行一致；折叠同 id 只取最大 version', async () => {
  const t = makeTruth();
  try {
    // 同 id 追加 version=2 覆盖 version=1（key_points 不同）
    appendJsonl(path.join(t.root, 'events', '2026-11.jsonl'),
      eventRecord(t.eventA.id, [t.e1, t.e2], { version: 2, key_points: ['关键点二'] }));
    const first = await buildMemoryIndex({ dataRoot: t.root, dryRun: true, nowMs: T0 + 5 * DAY });
    const second = await buildMemoryIndex({ dataRoot: t.root, dryRun: true, nowMs: T0 + 5 * DAY });
    assert.deepEqual(first.shadowDiff, second.shadowDiff);
    assert.equal(first.fingerprint.aggregate, second.fingerprint.aggregate);
    const rows = cardRows(first.outputDir);
    assert.equal(rows.length, 2, '同 id 多 version 只取最大 version，不重复建卡');
    const targetId = deriveCardId(t.eventA.id, [t.e1, t.e2]);
    const target = rows.find((r) => r['card_id'] === targetId);
    assert.equal(String(target?.['keypoint_words_json']), '["关键点二"]', '同 id 取最大 version 的要点');
    cleanupTempRoot(first.outputDir);
    cleanupTempRoot(second.outputDir);
  } finally {
    cleanupTempRoot(t.root);
  }
});

test('B5 决策回放：tombstone→superseded；invalidate→invalid；缺省 card_id 按 deriveCardId 解析', async () => {
  const t = makeTruth();
  const indexDir = path.join(t.root, 'projection', 'memory-index');
  const target = deriveCardId(t.eventA.id, [t.e1, t.e2]);
  try {
    fs.mkdirSync(indexDir, { recursive: true });
    appendDecision(indexDir, decision({
      action: 'tombstone-card', card_id: target, event_id: t.eventA.id,
      anchor_json: JSON.stringify([t.e1, t.e2]),
    }));
    appendDecision(indexDir, decision({
      action: 'invalidate', card_id: null, event_id: t.eventB.id,
      anchor_json: JSON.stringify([t.e3]),
    }));
    const report = await buildMemoryIndex({ dataRoot: t.root, dryRun: false, nowMs: T0 + 5 * DAY });
    assert.equal(report.cards, 2);
    const rows = cardRows(indexDir);
    const a = rows.find((r) => r['card_id'] === target);
    const b = rows.find((r) => r['card_id'] === deriveCardId(t.eventB.id, [t.e3]));
    assert.equal(a?.['status'], 'superseded');
    assert.ok(a?.['expired_ms'] !== null);
    assert.equal(b?.['status'], 'invalid');
    assert.ok(b?.['invalid_ms'] !== null);
  } finally {
    cleanupTempRoot(t.root);
  }
});

test('B6 adoption 折叠：hit_count/last_hit_ms 从账本投影；账本缺失归零；旧值不搬运', async () => {
  const t = makeTruth();
  const indexDir = path.join(t.root, 'projection', 'memory-index');
  const target = deriveCardId(t.eventA.id, [t.e1, t.e2]);
  try {
    fs.mkdirSync(indexDir, { recursive: true });
    openAdoptionStore(indexDir).append({
      id: ulid(), card_id: target, at_ms: T0 + 3 * DAY, content_hash: 'x',
    });
    const report = await buildMemoryIndex({ dataRoot: t.root, dryRun: false, nowMs: T0 + 5 * DAY });
    assert.equal(report.cards, 2);
    const rows = cardRows(indexDir);
    const a = rows.find((r) => r['card_id'] === target);
    assert.equal(a?.['hit_count'], 1);
    assert.equal(a?.['last_hit_ms'], T0 + 3 * DAY);
    const b = rows.find((r) => r['card_id'] === deriveCardId(t.eventB.id, [t.e3]));
    assert.equal(b?.['hit_count'], 0, '账本缺失归零');
  } finally {
    cleanupTempRoot(t.root);
  }
});

test('B8 FTS：卡数＝FTS 行数；cue_text＝bigram 单元序列（空格分隔，无原文整句）', async () => {
  const t = makeTruth();
  try {
    const report = await buildMemoryIndex({ dataRoot: t.root, dryRun: true, nowMs: T0 + 5 * DAY });
    const db = new DatabaseSync(path.join(report.outputDir, 'memory-index.sqlite'), { readOnly: true });
    try {
      const cards = (db.prepare('SELECT COUNT(*) AS n FROM mem_card').get() as { n: number }).n;
      const fts = (db.prepare('SELECT COUNT(*) AS n FROM mem_card_fts').get() as { n: number }).n;
      assert.equal(fts, cards, '每卡一行 FTS');
      const rows = db.prepare('SELECT cue_text FROM mem_card_fts').all() as Array<{ cue_text: string }>;
      assert.ok(rows.length > 0);
      for (const row of rows) {
        assert.ok(!row.cue_text.includes('客观摘要'), '摘要原文不进 FTS');
        if (row.cue_text !== '') {
          assert.ok(!row.cue_text.includes('关键点一'), 'FTS 存 bigram 单元序列，非整句原文');
          assert.ok(row.cue_text.includes(' '), 'bigram 单元空格分隔');
        }
      }
    } finally {
      db.close();
    }
    cleanupTempRoot(report.outputDir);
  } finally {
    cleanupTempRoot(t.root);
  }
});

test('B9 真值指纹：改任一分片一字节必变；同真值连跑全等', async () => {
  const t = makeTruth();
  try {
    const a = computeTruthFingerprint(t.root);
    const b = computeTruthFingerprint(t.root);
    assert.equal(a.aggregate, b.aggregate);
    assert.ok(a.files.length >= 2);
    const eventFile = path.join(t.root, 'events', '2026-11.jsonl');
    const before = fs.readFileSync(eventFile, 'utf8');
    fs.writeFileSync(eventFile, `${before}\n `, 'utf8');
    const c = computeTruthFingerprint(t.root);
    assert.notEqual(c.aggregate, a.aggregate, '改一字节聚合必变');
  } finally {
    cleanupTempRoot(t.root);
  }
});
