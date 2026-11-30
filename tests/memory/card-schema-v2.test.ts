/**
 * L4 批 1 · 新卡 schema v2 红测（施工单 §4「schema：新列存在/旧列不存在/旧 CHECK 废弃/
 * 新 CHECK 生效/schema_meta 落章与拒跑；store：卡窄写/读口对 v2 列往返一致；
 * model_words：幂等键/位/双 origin 枚举校验；兼容：无 gist 事件 → gist=null、drill_required=1」）。
 *
 * 全部在临时根跑，绝不触碰真实数据根。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  CARD_SCHEMA_MISMATCH,
  CARD_SCHEMA_TAG,
  MEMORY_SCHEMA_VERSION,
  SQL_MEM_CARD,
  SQL_MODEL_WORDS,
} from '../../src/memory/schema.ts';
import {
  cardFromRow,
  cardValues,
  confirmedDiscriminatorCandidates,
  indexTextOf,
  assertCardSchemaV2,
  openMemoryWrite,
  writeCards,
} from '../../src/memory/store.ts';
import { modelWordId } from '../../src/memory/lexical.ts';
import type { MemoryCard } from '../../src/memory/types.ts';
import { withTempRoot } from '../helpers.ts';

function baseCard(overrides: Partial<MemoryCard> = {}): MemoryCard {
  return {
    cardId: 'mc_v2_test',
    eventId: 'ev1',
    eventVersion: 3,
    anchorJson: '["exp1"]',
    channel: 'dsh',
    gist: null,
    drillRequired: 1,
    keypointWordsJson: '["荷花","翻倍"]',
    entityWordsJson: '[]',
    actionPhrasesJson: '[]',
    timeExpressionsJson: '[]',
    herWordsJson: '[]',
    discriminatorCandidatesJson: '[]',
    disambiguator: null,
    occurredMs: 1000,
    endedMs: 2000,
    validMs: 1000,
    invalidMs: null,
    createdMs: 1000,
    expiredMs: null,
    status: 'active',
    contentHash: 'h1',
    hitCount: 0,
    lastHitMs: null,
    ...overrides,
  };
}

test('schema v2：新列存在、旧列与旧 CHECK 全部废弃', async () => {
  await withTempRoot(async (root) => {
    const indexDir = path.join(root, 'projection', 'memory-index');
    const handle = openMemoryWrite({ indexDir });
    try {
      const db = new DatabaseSync(path.join(indexDir, 'memory-index.sqlite'));
      try {
        const cols = (
          db.prepare('PRAGMA table_info(mem_card)').all() as Array<{ name: string }>
        ).map((r) => r.name);
        for (const c of [
          'event_version', 'gist', 'drill_required', 'keypoint_words_json', 'entity_words_json',
          'action_phrases_json', 'time_expressions_json', 'her_words_json',
          'discriminator_candidates_json', 'disambiguator',
        ]) {
          assert.ok(cols.includes(c), `v2 缺列：${c}`);
        }
        for (const c of [
          'card_type', 'selection', 'weight', 'display_cues_json', 'aliases_json',
          'discriminator', 'entity_hint_json', 'schema_version',
        ]) {
          assert.ok(!cols.includes(c), `旧列残留：${c}`);
        }
        const ddl = db
          .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='mem_card'")
          .get() as { sql: string };
        assert.ok(!/json_array_length\(display_cues_json\)/.test(ddl.sql), '旧 1..3 CHECK 残留');
        assert.ok(!/length\(discriminator\)/.test(ddl.sql), '旧 discriminator ≤40 CHECK 残留');
        assert.ok(!/entity_hint_json IS NULL/.test(ddl.sql), '旧 entity_hint 恒 NULL CHECK 残留');
        assert.ok(/drill_required IN \(0,1\)/.test(ddl.sql), '新 drill_required CHECK 缺失');
        assert.ok(/status IN \('active','invalid','superseded'\)/.test(ddl.sql), '新 status CHECK 缺失');
        assert.ok(!SQL_MEM_CARD.includes('CREATE TABLE IF NOT EXISTS mem_alias'), '旧别名表不应在卡 DDL 内');
      } finally {
        db.close();
      }
    } finally {
      await handle.close();
    }
  });
});

test('schema_meta：card_schema=v2 落章；版本不符 / 缺键 → 开库拒跑', async () => {
  // 断言直接复用 store 的纯校验函数 assertCardSchemaV2，避免在 Windows 上二次开库触发 EBUSY；
  // 真实开库路径已在 schema.test.ts 的「临时根开库」用例覆盖。
  await withTempRoot(async (root) => {
    const indexDir = path.join(root, 'projection', 'memory-index');
    const handle = openMemoryWrite({ indexDir });
    try {
      assert.equal(handle.getMeta('card_schema'), CARD_SCHEMA_TAG);
      assert.equal(handle.getMeta('schema_version'), String(MEMORY_SCHEMA_VERSION));
    } finally {
      await handle.close();
    }
  });

  for (const [label, setup] of [
    ["篡改 v1", "UPDATE schema_meta SET value='v1' WHERE key='card_schema'"],
    ['缺键', "DELETE FROM schema_meta WHERE key='card_schema'"],
  ] as const) {
    await withTempRoot(async (root) => {
      const indexDir = path.join(root, 'projection', 'memory-index');
      const db = new DatabaseSync(':memory:');
      try {
        db.exec('CREATE TABLE schema_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        db.exec("INSERT INTO schema_meta(key,value) VALUES ('card_schema','v2')");
        db.exec(setup);
        assert.throws(
          () => assertCardSchemaV2(db, 'memory-index.sqlite'),
          (error: unknown) => error instanceof Error && error.message.includes(CARD_SCHEMA_MISMATCH),
          `${label} 必须拒跑`,
        );
      } finally {
        db.close();
      }
      void indexDir;
    });
  }
});

test('store v2：卡窄写/读口往返逐字段一致；gist 缺省 → null、drill_required=1', async () => {
  await withTempRoot(async (root) => {
    const indexDir = path.join(root, 'projection', 'memory-index');
    const handle = openMemoryWrite({ indexDir });
    try {
      const card = baseCard();
      const lowDb = handleForDb(indexDir);
      try {
        writeCards(lowDb, [card]);
      } finally {
        lowDb.close();
      }
      const read = handle.getCard('mc_v2_test');
      assert.deepEqual(read, card);
      assert.equal(read?.gist, null);
      assert.equal(read?.drillRequired, 1);
      assert.equal(cardValues(card).length, 24);

      // getCardsByAnchor / listEffective 同口径
      const byAnchor = handle.getCardsByAnchor('01J0000000000000000000000A');
      assert.equal(byAnchor.length, 0, '非 ULID 之外锚点不匹配即空');
      assert.equal(handle.listEffective(5000).length, 1);
      assert.equal(handle.listAllCards().length, 1);

      // 观测计数：mem_alias 已移除，aliases 恒 0
      const counts = handle.observationCounts();
      assert.equal(counts.cards, 1);
      assert.equal(counts.aliases, 0);
      assert.equal(counts.sensitiveAliases, 0);
    } finally {
      await handle.close();
    }
  });
});

/** 仅供红测：绕开写柄封装，取同一 sqlite 文件做低层写入。 */
function handleForDb(indexDir: string): DatabaseSync {
  return new DatabaseSync(path.join(indexDir, 'memory-index.sqlite'));
}

test('model_words：幂等键四元组（含 event_version）、双 origin 枚举、位校验', async () => {
  await withTempRoot(async (root) => {
    const indexDir = path.join(root, 'projection', 'memory-index');
    const handle = openMemoryWrite({ indexDir });
    try {
      const db = handleForDb(indexDir);
      try {
        const id = modelWordId('ev1', 1, '荷花', 'model-keyword');
        assert.equal(id.length, 32);
        // 预注册封存稿 §3.1（修订后）：四元组，同四元组重复导入落同一行；
        // 换 event_version → 新键；换 origin → 新键；换 event_id → 新键
        assert.equal(modelWordId('ev1', 1, '荷花', 'model-keyword'), id);
        assert.notEqual(modelWordId('ev1', 1, '荷花', 'model-synonym'), id);
        assert.notEqual(modelWordId('ev2', 1, '荷花', 'model-keyword'), id);
        assert.notEqual(modelWordId('ev1', 2, '荷花', 'model-keyword'), id);

        const insert = db.prepare(
          `INSERT INTO model_words(id, card_id, event_id, event_version, origin, word, word_norm,
             word_hash, confirmed, vetoed, same_origin, source_event_version, at_ms)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        );
        const run = (idv: string, origin = 'model-keyword', ev = 1, cv = 0): void => {
          insert.run(idv, 'mc_v2_test', 'ev1', ev, origin, '荷花', '荷花', 'h', cv, 0, 0, ev, 1);
        };
        run(id);
        // 同四元组重复导入 → 主键冲突，不产生第二行；不同 event_version 为不同键，不冲突
        assert.throws(() => run(id, 'model-keyword', 1), /UNIQUE|PRIMARY/);
        const rows = db.prepare('SELECT COUNT(*) AS n FROM model_words').get() as { n: number };
        assert.equal(rows.n, 1, '幂等键必须保证单行');
        assert.throws(() => run('mw_bad', 'hallucination'), /CHECK/);
        assert.throws(() => run('mw_bad2', 'model-keyword', 1, 2), /CHECK/);
        assert.ok(SQL_MODEL_WORDS.includes("'model-keyword','model-synonym'"), '双通道枚举缺失');
      } finally {
        db.close();
      }
    } finally {
      await handle.close();
    }
  });
});

test('索引文本纪律：确定性五源＋已转正词，显式排除 gist/summary 与待确认词', () => {
  const card = baseCard({
    keypointWordsJson: '["荷花"]',
    entityWordsJson: '["小张"]',
    actionPhrasesJson: '["改报价单"]',
    timeExpressionsJson: '["上周三"]',
    herWordsJson: '["那道题"]',
    gist: '一句可能很长很长的事件概要但不该进索引',
  });
  const text = indexTextOf(card, []);
  assert.equal(text, '荷花 小张 改报价单 上周三 那道题');
  assert.ok(!text.includes('事件概要'), 'gist 不得进 FTS 索引文本（拍-Ⅵ）');
  assert.equal(indexTextOf(card, ['已转正词']), `${text} 已转正词`);
  assert.deepEqual(confirmedDiscriminatorCandidates(card), []);
  assert.deepEqual(
    confirmedDiscriminatorCandidates(baseCard({ discriminatorCandidatesJson: '["转正词"]' })),
    ['转正词'],
  );
});

test('cardFromRow：可空列归一为 null，drill_required 只取 0/1', () => {
  const row = {
    card_id: 'mc_x', event_id: 'ev', event_version: 1, anchor_json: '[]', channel: 'dsh',
    gist: null, drill_required: 0, keypoint_words_json: '[]', entity_words_json: '[]',
    action_phrases_json: '[]', time_expressions_json: '[]', her_words_json: '[]',
    discriminator_candidates_json: '[]', disambiguator: undefined,
    occurred_ms: 1, ended_ms: 2, valid_ms: 1, invalid_ms: undefined, created_ms: 1,
    expired_ms: undefined, status: 'active', content_hash: 'h', hit_count: 0,
    last_hit_ms: undefined,
  };
  const card = cardFromRow(row);
  assert.equal(card.gist, null);
  assert.equal(card.disambiguator, null);
  assert.equal(card.invalidMs, null);
  assert.equal(card.drillRequired, 0);
});
