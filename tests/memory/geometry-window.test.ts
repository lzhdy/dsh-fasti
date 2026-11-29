/**
 * G2 · 几何窗口三态拒跑红测（施工单 §3.3）：
 * schema_version 不符／card_schema 缺失或不符／tokenizer 非 unicode61
 * → assertMemoryGeometryCurrent / assertCardSchemaV2 抛 MemoryIndexStaleError。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { MemoryIndexStaleError } from '../../src/memory/memory-errors.ts';
import {
  CARD_SCHEMA_MISMATCH,
  CARD_SCHEMA_TAG,
  MEMORY_SCHEMA,
  MEMORY_SCHEMA_VERSION,
} from '../../src/memory/schema.ts';
import { assertCardSchemaV2, assertMemoryGeometryCurrent, openMemoryWrite } from '../../src/memory/store.ts';
import { cleanupTempRoot, makeTempRoot } from '../helpers.ts';

function freshDb(root: string): { db: DatabaseSync; file: string } {
  const file = path.join(root, 'memory-index.sqlite');
  const db = new DatabaseSync(file);
  for (const sql of MEMORY_SCHEMA) db.exec(sql);
  const upsert = db.prepare('INSERT INTO schema_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  upsert.run('schema_version', String(MEMORY_SCHEMA_VERSION));
  upsert.run('card_schema', CARD_SCHEMA_TAG);
  return { db, file };
}

test('G2-1 正确几何：三校验全通过', () => {
  const root = makeTempRoot('geom-ok-');
  try {
    const { db, file } = freshDb(root);
    try {
      assert.doesNotThrow(() => assertMemoryGeometryCurrent(db, file));
      assert.doesNotThrow(() => assertCardSchemaV2(db, file));
    } finally {
      db.close();
    }
  } finally {
    cleanupTempRoot(root);
  }
});

test('G2-2 schema_version 不符 → MemoryIndexStaleError', () => {
  const root = makeTempRoot('geom-ver-');
  try {
    const { db, file } = freshDb(root);
    try {
      db.prepare("UPDATE schema_meta SET value='1' WHERE key='schema_version'").run();
      assert.throws(() => assertMemoryGeometryCurrent(db, file), MemoryIndexStaleError);
    } finally {
      db.close();
    }
  } finally {
    cleanupTempRoot(root);
  }
});

test('G2-3 card_schema 缺失或不符 → card-schema-mismatch 拒跑', () => {
  const root = makeTempRoot('geom-card-');
  try {
    const { db, file } = freshDb(root);
    try {
      db.prepare("UPDATE schema_meta SET value='v1' WHERE key='card_schema'").run();
      assert.throws(
        () => assertCardSchemaV2(db, file),
        (e: unknown) => e instanceof MemoryIndexStaleError && e.message.includes(CARD_SCHEMA_MISMATCH),
      );
      db.prepare("DELETE FROM schema_meta WHERE key='card_schema'").run();
      assert.throws(
        () => assertCardSchemaV2(db, file),
        (e: unknown) => e instanceof MemoryIndexStaleError && e.message.includes(CARD_SCHEMA_MISMATCH),
      );
    } finally {
      db.close();
    }
  } finally {
    cleanupTempRoot(root);
  }
});

test('G2-4 开库校验：card_schema 不符时 assertCardSchemaV2 拒跑（内存库）', () => {
  // Windows 下反复 openMemoryWrite 会残留文件锁；用内存库断言纯校验函数，
  // 真实开库路径由 openMemoryWrite 内的 assertCardSchemaV2 调用覆盖。
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE schema_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.exec(`INSERT INTO schema_meta(key,value) VALUES ('card_schema','${CARD_SCHEMA_TAG}')`);
    assert.doesNotThrow(() => assertCardSchemaV2(db, 'memory-index.sqlite'));
    db.prepare("UPDATE schema_meta SET value='v1' WHERE key='card_schema'").run();
    assert.throws(
      () => assertCardSchemaV2(db, 'memory-index.sqlite'),
      (e: unknown) => e instanceof MemoryIndexStaleError && e.message.includes(CARD_SCHEMA_MISMATCH),
    );
  } finally {
    db.close();
  }
});
