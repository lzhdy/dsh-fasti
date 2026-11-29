/**
 * L4 批 1 · 新卡 schema v2（拍板 6「旧卡全量作废」，拆批批 8「rules 退役」前移合并）。
 *
 * 风格沿用 src/projection/schema.ts：一表一常量 + 期望列数组供测试核对。
 * 版本纪律：schema_meta 增独立键 `card_schema='v2'`（#123 P4 先例：stamp 后不匹配拒跑），
 * 与库级 `schema_version` 解耦；几何变更不可原地迁移，版本不符的既有库须整库重建。
 *
 * 禁列纪律（M6 守门，底稿 §2.3）：mem_card 不得出现 summary/body/raw_text/emotion/mood/
 * importance/session 等列；gist 是唯一的单句展示字段（≤60 码点硬顶在批 3 校验链），
 * 零正文、锚点锚真源经历 id（anchor_json 权威）。
 *
 * 判据源：底稿 v2.0 §2.1／施工单批 1 §2／预注册封存稿 §3.1 §4。
 */

/** 库内元信息（键值表，stamp 与 revisions 账本对应）。 */
export const SQL_SCHEMA_META = `
CREATE TABLE IF NOT EXISTS schema_meta(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL);
`;

/** 卡片契约标签（独立于库级 schema_version，L4 批 1 新增）。 */
export const CARD_SCHEMA_TAG = 'v2';
/** `card_schema` 缺失或不等于 CARD_SCHEMA_TAG 时开库拒跑的错误码。 */
export const CARD_SCHEMA_MISMATCH = 'card-schema-mismatch';

/**
 * 轻卡主表 v2（四区：身份／gist／召回面／鉴别面／元信息）。
 *
 * 移除旧列与旧 CHECK：weight／display_cues_json／aliases_json／discriminator TEXT＋≤40／
 * entity_hint_json／card_type／selection／schema_version（卡行级戳记随旧卡作废）。
 * 召回面五源以 JSON 数组列存放（上限不设，改观测，底稿 §2.3）；
 * discriminator_candidates_json 是转正词的鉴别面候选标记位（预注册封存稿 §4 契约）。
 */
export const SQL_MEM_CARD = `
CREATE TABLE IF NOT EXISTS mem_card(
  card_id            TEXT PRIMARY KEY,
  event_id           TEXT NOT NULL,
  event_version      INTEGER NOT NULL,
  anchor_json        TEXT NOT NULL,
  channel            TEXT NOT NULL,
  gist               TEXT,
  drill_required     INTEGER NOT NULL DEFAULT 1,
  keypoint_words_json  TEXT NOT NULL DEFAULT '[]',
  entity_words_json    TEXT NOT NULL DEFAULT '[]',
  action_phrases_json  TEXT NOT NULL DEFAULT '[]',
  time_expressions_json TEXT NOT NULL DEFAULT '[]',
  her_words_json       TEXT NOT NULL DEFAULT '[]',
  discriminator_candidates_json TEXT NOT NULL DEFAULT '[]',
  disambiguator      TEXT,
  occurred_ms        INTEGER NOT NULL,
  ended_ms           INTEGER NOT NULL,
  valid_ms           INTEGER NOT NULL,
  invalid_ms         INTEGER,
  created_ms         INTEGER NOT NULL,
  expired_ms         INTEGER,
  status             TEXT NOT NULL DEFAULT 'active',
  content_hash       TEXT NOT NULL,
  hit_count          INTEGER NOT NULL DEFAULT 0,
  last_hit_ms        INTEGER,
  CHECK (status IN ('active','invalid','superseded')),
  CHECK (drill_required IN (0,1)));
CREATE INDEX IF NOT EXISTS idx_memcard_event ON mem_card(event_id);
CREATE INDEX IF NOT EXISTS idx_memcard_time ON mem_card(occurred_ms);
CREATE INDEX IF NOT EXISTS idx_memcard_status ON mem_card(status, invalid_ms);
`;

/**
 * 卡的 FTS（#124 先例：fts5 unicode61 + bigram 化单元序列）。
 *
 * 批 1 只保留表结构；索引文本来源定值（施工单 §2.3）：
 *   确定性五源（要点全量／实体词／动作短语／时间说法／她的叫法）＋已转正模型词（confirmed=1）。
 *   待确认模型词（confirmed=0）不进 FTS；索引文本显式排除 summary（拍-Ⅵ）。
 * 写入侧拼词函数（旧 fts.ts indexTextOf 同款）随批 5 检索重造落位，本批不接线。
 */
export const SQL_MEM_CARD_FTS = `
CREATE VIRTUAL TABLE IF NOT EXISTS mem_card_fts USING fts5(
  card_id UNINDEXED,
  cue_text,
  tokenize='unicode61');
`;

/**
 * 词级模型派生词生命周期表（双通道：keywords／synonyms）。
 *
 * 幂等键按《预注册封存稿》§3.1 定值 = (event_id, word_norm, origin) 三元组，
 * **不含 event_version** —— 封存稿 §3.3「事件产生新版本 → 旧待确认词作废、随新版本重产」
 * 保证该三元组在任一时刻唯一。施工单 §2.3 草稿注释曾含 event_version（四元组），
 * 与封存稿冲突，依底稿 v2.0「与封存稿冲突以封存稿为准」及主控 2026-11-28 裁定，改回三元组；
 * event_version / source_event_version 仍作为行字段保留，供版本绑定作废与来源溯源使用。
 *
 * `origin` 是词级 provenance（拍-Ⅸ），与决策行的 `source`／`initiator` 互不覆盖；
 * `same_origin` 是派生布尔（产出指纹==确认指纹），与 `self_review` 不同物。
 * 转正只改 `confirmed` 位，「非原话」的 provenance 永不消失（拍-Ⅱ 追记）。
 */
export const SQL_MODEL_WORDS = `
CREATE TABLE IF NOT EXISTS model_words(
  id            TEXT PRIMARY KEY,
  card_id       TEXT NOT NULL,
  event_id      TEXT NOT NULL,
  event_version INTEGER NOT NULL,
  origin        TEXT NOT NULL,
  word          TEXT NOT NULL,
  word_norm     TEXT NOT NULL,
  word_hash     TEXT NOT NULL,
  confirmed     INTEGER NOT NULL DEFAULT 0,
  vetoed        INTEGER NOT NULL DEFAULT 0,
  same_origin   INTEGER NOT NULL DEFAULT 0,
  fp_produce    TEXT,
  fp_confirm    TEXT,
  confirmed_by_decision_id TEXT,
  source_event_version INTEGER NOT NULL,
  at_ms         INTEGER NOT NULL,
  CHECK (origin IN ('model-keyword','model-synonym')),
  CHECK (confirmed IN (0,1)),
  CHECK (vetoed IN (0,1)),
  CHECK (same_origin IN (0,1)));
CREATE INDEX IF NOT EXISTS idx_mw_card ON model_words(card_id);
CREATE INDEX IF NOT EXISTS idx_mw_origin ON model_words(origin, confirmed);
`;

/**
 * 向量行（L4 批 4 新增；一卡一向量，PRIMARY KEY card_id）。
 *
 * 指纹三段式入账：embedding_model（model_id）＋weights_sha256（权重哈希）＋dim。
 * vector_fp32 = dim×4 字节 little-endian Float32（端口内已 L2 归一）。
 * 不建外键：mem_card 与 mem_vectors 同事务全量重建，卡删向量删由 builder 保证（E8 账实对账）。
 * 指纹不符不是开库错误（:857 降级铁律）——只读几何读数 stale=true → 批 5 向量路整路关闭。
 */
export const SQL_MEM_VECTORS = `
CREATE TABLE IF NOT EXISTS mem_vectors(
  card_id          TEXT PRIMARY KEY,
  dim              INTEGER NOT NULL,
  embedding_model  TEXT NOT NULL,
  weights_sha256   TEXT NOT NULL,
  vector_fp32      BLOB NOT NULL,
  at_ms            INTEGER NOT NULL);
`;

/** 漏召观测（#120 数据面；与旧列无涉，原样保留）。 */
export const SQL_MEM_MISS = `
CREATE TABLE IF NOT EXISTS mem_miss(
  id                 TEXT PRIMARY KEY,
  term_norm          TEXT NOT NULL,
  term_hash          TEXT NOT NULL,
  channel            TEXT NOT NULL,
  anchor_event_id    TEXT,
  anchor_json        TEXT,
  returned_count     INTEGER NOT NULL,
  observed_ms        INTEGER NOT NULL,
  gate_status        TEXT NOT NULL CHECK (gate_status IN ('no-match', 'abstain')));
CREATE INDEX IF NOT EXISTS idx_miss_time ON mem_miss(observed_ms);
CREATE INDEX IF NOT EXISTS idx_miss_hash ON mem_miss(term_hash);
`;

/** 离线审计运行（harness 产出，观测-only；原样保留）。 */
export const SQL_MEM_AUDIT_RUN = `
CREATE TABLE IF NOT EXISTS mem_audit_run(
  run_id TEXT PRIMARY KEY,
  created_ms INTEGER NOT NULL,
  sample_n INTEGER NOT NULL,
  probe_set_version TEXT NOT NULL,
  model_tag TEXT,
  metrics_json TEXT NOT NULL,
  notes_json TEXT NOT NULL DEFAULT '{}');
`;

/** 离线审计条目（N/A 项不写本行、只在 run.notes 计数；原样保留）。 */
export const SQL_MEM_AUDIT_ITEM = `
CREATE TABLE IF NOT EXISTS mem_audit_item(
  run_id TEXT NOT NULL,
  item_no INTEGER NOT NULL,
  probe_type TEXT NOT NULL,
  expected_ref TEXT,
  returned_refs_json TEXT NOT NULL,
  passed INTEGER NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (run_id, item_no),
  CHECK (probe_type IN ('gold','decoy','consistency','provenance')),
  CHECK (passed IN (0,1)));
`;

/** 全部建表语句（store 打开时事务执行）。mem_alias 随本批移除（被 her_words/model_words 取代）。 */
export const MEMORY_SCHEMA = [
  SQL_SCHEMA_META,
  SQL_MEM_CARD,
  SQL_MEM_CARD_FTS,
  SQL_MODEL_WORDS,
  SQL_MEM_VECTORS,
  SQL_MEM_MISS,
  SQL_MEM_AUDIT_RUN,
  SQL_MEM_AUDIT_ITEM,
] as const;

/**
 * 库级 schema 版本（从 1 起，只增不改）。
 * v1 首版；v2 = #117 mem_miss 增 gate_status；v3 = #124 fts tokenizer trigram→unicode61 bigram；
 * v4 = L4 批 1 新卡 schema v2（mem_card 列全换、mem_alias 移除、model_words 新增）；
 * v5 = L4 批 4 向量工程（mem_vectors 新增；几何变更不可原地迁移，整库重建）。
 * 几何变更不可原地迁移，版本不符的既有库必须经影子库整库重建（charter §3.6）。
 */
export const MEMORY_SCHEMA_VERSION = 5;

/** 期望存在的表名（测试据此核对；FTS5 内部影子表不在其列）。 */
export const MEMORY_EXPECTED_TABLES = [
  'schema_meta',
  'mem_card',
  'mem_card_fts',
  'model_words',
  'mem_vectors',
  'mem_miss',
  'mem_audit_run',
  'mem_audit_item',
] as const;

/** 期望存在的索引名。 */
export const MEMORY_EXPECTED_INDEXES = [
  'idx_memcard_event',
  'idx_memcard_time',
  'idx_memcard_status',
  'idx_mw_card',
  'idx_mw_origin',
  'idx_miss_time',
  'idx_miss_hash',
] as const;

/**
 * 各表期望列（顺序即 DDL 顺序，[列名, 声明类型]）。
 * FTS5 虚拟列的 PRAGMA 类型为空串。
 */
export const MEMORY_EXPECTED_COLUMNS: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>> = {
  schema_meta: [
    ['key', 'TEXT'],
    ['value', 'TEXT'],
  ],
  mem_card: [
    ['card_id', 'TEXT'],
    ['event_id', 'TEXT'],
    ['event_version', 'INTEGER'],
    ['anchor_json', 'TEXT'],
    ['channel', 'TEXT'],
    ['gist', 'TEXT'],
    ['drill_required', 'INTEGER'],
    ['keypoint_words_json', 'TEXT'],
    ['entity_words_json', 'TEXT'],
    ['action_phrases_json', 'TEXT'],
    ['time_expressions_json', 'TEXT'],
    ['her_words_json', 'TEXT'],
    ['discriminator_candidates_json', 'TEXT'],
    ['disambiguator', 'TEXT'],
    ['occurred_ms', 'INTEGER'],
    ['ended_ms', 'INTEGER'],
    ['valid_ms', 'INTEGER'],
    ['invalid_ms', 'INTEGER'],
    ['created_ms', 'INTEGER'],
    ['expired_ms', 'INTEGER'],
    ['status', 'TEXT'],
    ['content_hash', 'TEXT'],
    ['hit_count', 'INTEGER'],
    ['last_hit_ms', 'INTEGER'],
  ],
  mem_card_fts: [
    ['card_id', ''],
    ['cue_text', ''],
  ],
  model_words: [
    ['id', 'TEXT'],
    ['card_id', 'TEXT'],
    ['event_id', 'TEXT'],
    ['event_version', 'INTEGER'],
    ['origin', 'TEXT'],
    ['word', 'TEXT'],
    ['word_norm', 'TEXT'],
    ['word_hash', 'TEXT'],
    ['confirmed', 'INTEGER'],
    ['vetoed', 'INTEGER'],
    ['same_origin', 'INTEGER'],
    ['fp_produce', 'TEXT'],
    ['fp_confirm', 'TEXT'],
    ['confirmed_by_decision_id', 'TEXT'],
    ['source_event_version', 'INTEGER'],
    ['at_ms', 'INTEGER'],
  ],
  mem_vectors: [
    ['card_id', 'TEXT'],
    ['dim', 'INTEGER'],
    ['embedding_model', 'TEXT'],
    ['weights_sha256', 'TEXT'],
    ['vector_fp32', 'BLOB'],
    ['at_ms', 'INTEGER'],
  ],
  mem_miss: [
    ['id', 'TEXT'],
    ['term_norm', 'TEXT'],
    ['term_hash', 'TEXT'],
    ['channel', 'TEXT'],
    ['anchor_event_id', 'TEXT'],
    ['anchor_json', 'TEXT'],
    ['returned_count', 'INTEGER'],
    ['observed_ms', 'INTEGER'],
    ['gate_status', 'TEXT'],
  ],
  mem_audit_run: [
    ['run_id', 'TEXT'],
    ['created_ms', 'INTEGER'],
    ['sample_n', 'INTEGER'],
    ['probe_set_version', 'TEXT'],
    ['model_tag', 'TEXT'],
    ['metrics_json', 'TEXT'],
    ['notes_json', 'TEXT'],
  ],
  mem_audit_item: [
    ['run_id', 'TEXT'],
    ['item_no', 'INTEGER'],
    ['probe_type', 'TEXT'],
    ['expected_ref', 'TEXT'],
    ['returned_refs_json', 'TEXT'],
    ['passed', 'INTEGER'],
    ['detail_json', 'TEXT'],
  ],
};
