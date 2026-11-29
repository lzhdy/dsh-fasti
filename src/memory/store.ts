/**
 * 记忆层选择索引库柄 —— L4 批 1 新卡 schema v2 适配版。
 *
 * 纪律：
 *  - 库文件以绝对路径打开，写入只允许发生在 indexDir 内；
 *  - 不封装任何指向 experiences/events/raw-turns/state 的写函数；
 *  - 写柄进程内单例：同目录二次 openMemoryWrite 抛 ConflictError（§11.2）；
 *  - 构建器根本不打开 fasti.sqlite —— 本模块只认 projection/memory-index/。
 *
 * 批 1 收敛（施工单 §2.5「store 编译面收敛到：卡 CRUD＋meta＋miss/audit/账本读口」）：
 *  - 卡读写面改 v2 列（gist／召回面五源／鉴别面候选／event_version／drill_required）；
 *  - `mem_alias` 移除 → `writeAliases`／`listAliasesByCard`／`addMissAlias` 随旧栈归档；
 *  - 检索（search/searchExplained）与采用计数实时回写，属批 5/6 重造范围，本批起
 *    **中间态不可用**：接口保留形状但显式抛 UnavailableError，绝不静默返空（拍板 6「未上线可接受」）。
 *  - `schema_meta` 新增独立键 `card_schema='v2'`，开库校验不符拒跑（#123 P4 先例）。
 *  - 沿用件保持行为不变：miss/prune/sentinel/retention、audit 落库、revisions/decisions/adoptions 账本。
 */

import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { ConflictError, IntegrityError, NotFoundError, UnavailableError } from '../core/errors.ts';
import { ensureDir, exists } from '../core/fsx.ts';
import { isUlid } from '../core/ulid.ts';
import { buildAdoptionRecord } from './adoption.ts';
import type { AdoptionRecord } from './adoption.ts';
import { openAdoptionStore } from './adoption-store.ts';
import { insertAuditItem, insertAuditRun } from './audit/metrics.ts';
import { castDecision } from './decision.ts';
import type { DecisionVersionContext } from './decision.ts';
import { appendDecision, appendRevision, readRevisions, validateRevisionChain } from './ledger.ts';
import { MemoryIndexStaleError } from './memory-errors.ts';
import { insertMissRow } from './miss.ts';
import { pruneMissRows } from './miss-prune.ts';
import type { MissPruneOutcome } from './miss-prune.ts';
import { createMissSentinel } from './miss-sentinel.ts';
import type { MissSentinel, MissSentinelOptions, MissSentinelSnapshot } from './miss-sentinel.ts';
import { MISS_RETENTION_TMP_POLICY } from './miss-retention.ts';
import type { MissRetentionPolicy } from './miss-retention.ts';
import {
  CARD_SCHEMA_MISMATCH,
  CARD_SCHEMA_TAG,
  MEMORY_SCHEMA,
  MEMORY_SCHEMA_VERSION,
} from './schema.ts';
import type {
  AliasRow,
  AuditItemRecord,
  AuditRunRecord,
  CardChangeSet,
  DecisionRecord,
  ExplainedRankedCard,
  MemoryCard,
  MissObservationInput,
  RankedCard,
  RevisionRecord,
  SearchQuery,
  TruthFingerprint,
} from './types.ts';

/** 检索中间态不可用的统一错误（批 5 恢复；施工单 §5-5 授权如实报告，绝不静默降级）。 */
function retrievalUnavailable(): never {
  throw new UnavailableError(
    `记忆检索中间态不可用：旧检索栈已于 L4 批 1 归档，两段式检索随批 5 恢复（${CARD_SCHEMA_MISMATCH} 不适用）`,
  );
}

/** 选择索引目录（即 projection/memory-index/）。 */
export interface StorePaths {
  indexDir: string;
  /** 事件真源数据根（第七法只读读取器注入点；缺省 null = 未接真源，空轮处理）。 */
  dataRoot?: string | null;
}

/** 记忆索引观测聚合计数（v2：alias 项恒 0，表已移除）。 */
export interface MemoryObservationCounts {
  readonly cards: number;
  readonly activeCards: number;
  readonly invalidCards: number;
  readonly supersededCards: number;
  readonly aliases: number;
  readonly sensitiveAliases: number;
  readonly misses: number;
}

/** 卡五源词形（批 5 验门用；安全解析坏行→空数组）。 */
export interface CardWordForms {
  readonly keypoint: readonly string[];
  readonly time: readonly string[];
  readonly entity: readonly string[];
  readonly action: readonly string[];
  readonly her: readonly string[];
}

/** 只读柄。 */
export interface MemoryReadHandle {
  getCard(cardId: string): MemoryCard | null;
  getCardByEvent(eventId: string): MemoryCard | null;
  /** 按真源经历 id 反查锚定它的 active 卡（#44 她回查宽通道）。 */
  getCardsByAnchor(experienceId: string): MemoryCard[];
  /** 批 5 捞路一：FTS MATCH（OR 表达式）→ card_id 有序集；空表达式返 []。 */
  searchFtsCandidates(matchExpr: string): string[];
  /** 批 5 捞路二：全量向量行（card_id 升序；BLOB→Float32Array）。 */
  listVectors(): Array<{ readonly cardId: string; readonly vector: Float32Array }>;
  /** 批 5 验门：卡五源词形读取（安全解析）。 */
  getCardWordForms(cardId: string): CardWordForms;
  /** 批 5 向量硬门：库内向量几何读数（带期望指纹比对，零写）。 */
  vectorGeometry(expected?: {
    readonly modelId: string;
    readonly weightsSha256?: string;
  }): VectorGeometryRead;
  /** 中间态不可用（批 5 恢复）。 */
  search(query: SearchQuery): Promise<RankedCard[]>;
  /** 几何版本窗口校验：版本/tokenizer/card_schema 不符抛 MemoryIndexStaleError。 */
  assertGeometryCurrent(): void;
  listEffective(atMs: number): MemoryCard[];
  /** 观测面：列出全部状态卡，确定性次序 occurred_ms, card_id。 */
  listAllCards(): MemoryCard[];
  /** 中间态：mem_alias 已移除，恒返回空数组（不静默假装有数据）。 */
  listAliasesByCard(cardId: string): AliasRow[];
  /** 观测面：卡/漏召台账聚合计数（纯 SELECT，参数化，零写）。 */
  observationCounts(): MemoryObservationCounts;
  /** 真值指纹与 stamp 不符抛 MemoryIndexStaleError（读操作拒绝服务）。 */
  verifyStampedFingerprint(current: TruthFingerprint): void;
  /** 读 schema_meta 单键；缺键返回 null。 */
  getMeta(key: string): string | null;
  close(): Promise<void>;
}

/** 包内只读视图（N17）：不对装配层公开。 */
export interface MemoryInternalReadHandle extends MemoryReadHandle {
  /** 中间态不可用（批 5 恢复）。 */
  searchExplained(query: SearchQuery): Promise<ExplainedRankedCard[]>;
}

/** 写柄打开选项（#117 哨兵注入）。 */
export interface OpenMemoryWriteOptions {
  readonly missSentinel?: MissSentinelOptions;
}

/** 采用计数窄写请求（#130 P2；批 6 重造前保留形状）。 */
export interface RecordAnchorAdoptionRequest {
  readonly cardId: string;
  readonly atMs: number;
}

/** 写柄 —— 仅 builder 脚本可实例化。 */
export interface MemoryWriteHandle extends MemoryInternalReadHandle {
  stampRevision(revision: RevisionRecord): void;
  /** 事务落卡（v2 列）＋meta stamp，DB 提交后追加账本。 */
  transactionApply(changes: CardChangeSet, revision: RevisionRecord, decisions: DecisionRecord[]): void;
  recordMiss(input: MissObservationInput): void;
  /** 审计落库：单事务写 1 条 run 与其 items。 */
  writeAuditRun(run: AuditRunRecord, items: AuditItemRecord[]): void;
  pruneMisses(policy: MissRetentionPolicy): MissPruneOutcome;
  missSentinelSnapshot(): MissSentinelSnapshot;
}

/** 库文件名（与 fasti.sqlite、l2/ 平级隔离）。 */
export const MEMORY_INDEX_FILE = 'memory-index.sqlite';

/** 进程内写柄单例表（键 = 绝对 indexDir）。 */
const writeHandles = new Map<string, MemoryWriteHandle>();

function dbFileOf(paths: StorePaths): string {
  return path.join(path.resolve(paths.indexDir), MEMORY_INDEX_FILE);
}

/** 行 → 轻卡 v2（snake_case → camelCase，可空列归一为 null）。 */
export function cardFromRow(raw: Record<string, unknown>): MemoryCard {
  const nullableNumber = (value: unknown): number | null =>
    value === null || value === undefined ? null : Number(value);
  const nullableString = (value: unknown): string | null =>
    value === null || value === undefined ? null : String(value);
  return {
    cardId: String(raw['card_id']),
    eventId: String(raw['event_id']),
    eventVersion: Number(raw['event_version']),
    anchorJson: String(raw['anchor_json']),
    channel: String(raw['channel']),
    gist: nullableString(raw['gist']),
    drillRequired: Number(raw['drill_required']) === 0 ? 0 : 1,
    keypointWordsJson: String(raw['keypoint_words_json']),
    entityWordsJson: String(raw['entity_words_json']),
    actionPhrasesJson: String(raw['action_phrases_json']),
    timeExpressionsJson: String(raw['time_expressions_json']),
    herWordsJson: String(raw['her_words_json']),
    discriminatorCandidatesJson: String(raw['discriminator_candidates_json']),
    disambiguator: nullableString(raw['disambiguator']),
    occurredMs: Number(raw['occurred_ms']),
    endedMs: Number(raw['ended_ms']),
    validMs: Number(raw['valid_ms']),
    invalidMs: nullableNumber(raw['invalid_ms']),
    createdMs: Number(raw['created_ms']),
    expiredMs: nullableNumber(raw['expired_ms']),
    status: String(raw['status']) as MemoryCard['status'],
    contentHash: String(raw['content_hash']),
    hitCount: Number(raw['hit_count']),
    lastHitMs: nullableNumber(raw['last_hit_ms']),
  };
}

const CARD_COLUMNS = [
  'card_id',
  'event_id',
  'event_version',
  'anchor_json',
  'channel',
  'gist',
  'drill_required',
  'keypoint_words_json',
  'entity_words_json',
  'action_phrases_json',
  'time_expressions_json',
  'her_words_json',
  'discriminator_candidates_json',
  'disambiguator',
  'occurred_ms',
  'ended_ms',
  'valid_ms',
  'invalid_ms',
  'created_ms',
  'expired_ms',
  'status',
  'content_hash',
  'hit_count',
  'last_hit_ms',
] as const;

/** 卡 → 绑定值（顺序与 CARD_COLUMNS 一致；行哈希也按此序规范化）。 */
export function cardValues(card: MemoryCard): Array<string | number | null> {
  return [
    card.cardId,
    card.eventId,
    card.eventVersion,
    card.anchorJson,
    card.channel,
    card.gist,
    card.drillRequired,
    card.keypointWordsJson,
    card.entityWordsJson,
    card.actionPhrasesJson,
    card.timeExpressionsJson,
    card.herWordsJson,
    card.discriminatorCandidatesJson,
    card.disambiguator,
    card.occurredMs,
    card.endedMs,
    card.validMs,
    card.invalidMs,
    card.createdMs,
    card.expiredMs,
    card.status,
    card.contentHash,
    card.hitCount,
    card.lastHitMs,
  ];
}

/** upsert 轻卡 v2（主键 card_id；调用方负责事务边界）。 */
export function writeCards(db: DatabaseSync, cards: readonly MemoryCard[]): void {
  const updates = CARD_COLUMNS.filter((c) => c !== 'card_id')
    .map((c) => `${c} = excluded.${c}`)
    .join(', ');
  const stmt = db.prepare(
    `INSERT INTO mem_card(${CARD_COLUMNS.join(', ')}) VALUES (${CARD_COLUMNS.map(() => '?').join(', ')}) ON CONFLICT(card_id) DO UPDATE SET ${updates}`,
  );
  for (const card of cards) {
    stmt.run(...cardValues(card));
  }
}

/**
 * FTS 索引文本（批 1 锚定注释，施工单 §2.3）：
 *   确定性五源（要点全量／实体词／动作短语／时间说法／她的叫法）＋已转正模型词（confirmed=1）。
 *   待确认词（confirmed=0）不进 FTS；索引文本显式排除 summary（拍-Ⅵ）。
 * 本批只建表、不接线；写入侧拼词函数随批 5 落位。此处仅提供纯函数供红测断言口径。
 */
export function indexTextOf(card: MemoryCard, confirmedModelWords: readonly string[] = []): string {
  const sources = [
    card.keypointWordsJson,
    card.entityWordsJson,
    card.actionPhrasesJson,
    card.timeExpressionsJson,
    card.herWordsJson,
  ];
  const terms: string[] = [];
  for (const json of sources) {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === 'string' && item !== '') {
          terms.push(item);
        }
      }
    }
  }
  for (const word of confirmedModelWords) {
    if (word !== '') {
      terms.push(word);
    }
  }
  return terms.join(' ');
}

/** 已转正的鉴别面候选词（预注册封存稿 §4 契约：转正词带来源标记）。 */
export function confirmedDiscriminatorCandidates(card: MemoryCard): string[] {
  const parsed: unknown = JSON.parse(card.discriminatorCandidatesJson);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((item): item is string => typeof item === 'string');
}

/**
 * meta stamp（调用方负责事务边界）。
 * L4 批 1：新增 `card_schema` 键；旧 `rules_version` 随 rules-v1/v2/v3 退役一并移除。
 */
export function stampMeta(
  db: DatabaseSync,
  values: {
    schema_version: number;
    stamped_revision: number;
    truth_fingerprint: string;
  },
): void {
  const upsert = db.prepare(
    'INSERT INTO schema_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );
  upsert.run('schema_version', String(values.schema_version));
  upsert.run('stamped_revision', String(values.stamped_revision));
  upsert.run('truth_fingerprint', values.truth_fingerprint);
  upsert.run('card_schema', CARD_SCHEMA_TAG);
}

/**
 * 几何版本窗口硬校验（#124 charter §3.6 + L4 批 1 card_schema 戳）。
 * 三项任一不符抛 MemoryIndexStaleError。
 */
export function assertMemoryGeometryCurrent(db: DatabaseSync, file: string): void {
  const meta = db
    .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
    .get() as { value: string } | undefined;
  const stamped = meta === undefined ? null : Number(meta.value);
  if (stamped !== MEMORY_SCHEMA_VERSION) {
    throw new MemoryIndexStaleError(
      `记忆索引 schema 版本为 v${stamped === null ? '缺失' : stamped}，当前代码要求 v${MEMORY_SCHEMA_VERSION}：` +
        `索引几何不兼容，须经离线影子库整库重建并原子切换后才能检索（禁原地迁移）：${file}`,
    );
  }
  const ftsRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mem_card_fts'")
    .get() as { sql: string } | undefined;
  if (ftsRow === undefined || !/tokenize\s*=\s*'unicode61'/i.test(ftsRow.sql)) {
    throw new MemoryIndexStaleError(
      `mem_card_fts 实际 tokenizer 不是 unicode61（#124 bigram 几何）：须经离线影子库整库重建后切换：${file}`,
    );
  }
}

/** 开库校验 `card_schema` 戳：不符即拒跑（施工单 §2.1）。 */
export function assertCardSchemaV2(db: DatabaseSync, file: string): void {
  const row = db
    .prepare("SELECT value FROM schema_meta WHERE key = 'card_schema'")
    .get() as { value: string } | undefined;
  if (row === undefined || row.value !== CARD_SCHEMA_TAG) {
    throw new MemoryIndexStaleError(
      `${CARD_SCHEMA_MISMATCH}：记忆索引 card_schema 为 ${row === undefined ? '缺失' : row.value}，` +
        `当前代码要求 ${CARD_SCHEMA_TAG}（L4 批 1 旧卡全量作废，无迁移无双格式）：${file}`,
    );
  }
}

/**
 * 向量几何只读读数（批 4 §2.6；批 5 查询侧消费）。
 *
 * `stale=true` 的条件（任一命中）：
 *  - 库内存在多于一个 embedding_model（混库）；
 *  - 调用方给了 expected 且库内指纹（modelId / weightsSha256）与之不符；
 *  - 期望指纹缺失但库内有向量且无可比对基线（保守判过期，交批 5 硬门关闭向量路）。
 * 纯 SELECT、零写；`tableMissing` 时返回 present=false（无向量 ≠ 故障，纯词法照常）。
 *
 * 注意：指纹不符**不抛错、不拒库**（:857 降级铁律；裁-D）——拒的只是向量路，字面路完好。
 */
export interface VectorGeometryRead {
  readonly present: boolean;
  readonly rowCount: number;
  readonly models: readonly string[];
  readonly stale: boolean;
}

export function readVectorGeometry(
  db: DatabaseSync,
  expected?: { readonly modelId: string; readonly weightsSha256?: string },
): VectorGeometryRead {
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mem_vectors'")
    .get() as { name: string } | undefined;
  if (table === undefined) {
    return { present: false, rowCount: 0, models: [], stale: expected !== undefined };
  }
  const row = db
    .prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT embedding_model) AS m FROM mem_vectors')
    .get() as { n: number; m: number };
  const modelRows = db
    .prepare('SELECT DISTINCT embedding_model AS model, weights_sha256 AS hash FROM mem_vectors ORDER BY embedding_model')
    .all() as Array<{ model: string; hash: string }>;
  const models = modelRows.map((r) => r.model);
  let stale = row.m > 1;
  if (expected !== undefined && row.n > 0) {
    if (!models.includes(expected.modelId)) {
      stale = true;
    } else if (expected.weightsSha256 !== undefined) {
      const match = modelRows.find((r) => r.model === expected.modelId);
      if (match === undefined || match.hash !== expected.weightsSha256) stale = true;
    }
  }
  return { present: true, rowCount: row.n, models, stale };
}

/** 读柄实现（只读打开，不建表、不创建文件）。 */
class ReadHandle implements MemoryReadHandle, MemoryInternalReadHandle {
  protected db: DatabaseSync | null;
  protected readonly file: string;

  constructor(file: string, db: DatabaseSync) {
    this.file = file;
    this.db = db;
  }

  protected require(): DatabaseSync {
    if (this.db === null) {
      throw new UnavailableError(`记忆索引库已关闭：${this.file}`);
    }
    return this.db;
  }

  getCard(cardId: string): MemoryCard | null {
    const row = this.require().prepare('SELECT * FROM mem_card WHERE card_id = ?').get(cardId) as
      | Record<string, unknown>
      | undefined;
    return row === undefined ? null : cardFromRow(row);
  }

  getCardByEvent(eventId: string): MemoryCard | null {
    const row = this.require()
      .prepare(
        "SELECT * FROM mem_card WHERE event_id = ? AND status = 'active' ORDER BY created_ms ASC, card_id ASC LIMIT 1",
      )
      .get(eventId) as Record<string, unknown> | undefined;
    return row === undefined ? null : cardFromRow(row);
  }

  getCardsByAnchor(experienceId: string): MemoryCard[] {
    if (!isUlid(experienceId)) {
      throw new IntegrityError(`anchor 反查入参必须是合法 ULID：${experienceId}`);
    }
    const rows = this.require()
      .prepare(
        "SELECT * FROM mem_card WHERE status = 'active' ORDER BY created_ms ASC, card_id ASC",
      )
      .all() as Array<Record<string, unknown>>;
    const matched: MemoryCard[] = [];
    for (const raw of rows) {
      const card = cardFromRow(raw);
      let parsedAnchorIds: unknown;
      try {
        parsedAnchorIds = JSON.parse(card.anchorJson);
      } catch {
        throw new IntegrityError(`mem_card.anchor_json 损坏：${card.cardId}`);
      }
      if (!Array.isArray(parsedAnchorIds) || parsedAnchorIds.some((id) => typeof id !== 'string')) {
        throw new IntegrityError(`mem_card.anchor_json 必须是字符串数组：${card.cardId}`);
      }
      if ((parsedAnchorIds as string[]).includes(experienceId)) {
        matched.push(card);
      }
    }
    return matched;
  }

  searchFtsCandidates(matchExpr: string): string[] {
    if (matchExpr.trim() === '') return [];
    const rows = this.require()
      .prepare('SELECT card_id FROM mem_card_fts WHERE mem_card_fts MATCH ? ORDER BY card_id')
      .all(matchExpr) as Array<{ card_id: string }>;
    // 去重（FTS 对同卡多单元命中返回多行）+ 确定性升序。
    return [...new Set(rows.map((r) => String(r.card_id)))].sort();
  }

  listVectors(): Array<{ readonly cardId: string; readonly vector: Float32Array }> {
    const rows = this.require()
      .prepare('SELECT card_id, vector_fp32 FROM mem_vectors ORDER BY card_id')
      .all() as Array<{ card_id: string; vector_fp32: Buffer | Uint8Array }>;
    const out: Array<{ cardId: string; vector: Float32Array }> = [];
    for (const row of rows) {
      const blob = row.vector_fp32;
      if (blob === null || blob === undefined) continue;
      const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
      // little-endian Float32 直接视图（复制字节，避免对齐问题）。
      const bytes = new Uint8Array(buf.length);
      bytes.set(buf);
      out.push({ cardId: String(row.card_id), vector: new Float32Array(bytes.buffer) });
    }
    return out;
  }

  vectorGeometry(
    expected?: { readonly modelId: string; readonly weightsSha256?: string },
  ): VectorGeometryRead {
    return readVectorGeometry(this.require(), expected);
  }

  getCardWordForms(cardId: string): CardWordForms {
    const row = this.require()
      .prepare(
        `SELECT keypoint_words_json, time_expressions_json, entity_words_json,
          action_phrases_json, her_words_json FROM mem_card WHERE card_id = ?`,
      )
      .get(cardId) as Record<string, unknown> | undefined;
    const parse = (value: unknown): string[] => {
      if (typeof value !== 'string') return [];
      try {
        const parsed: unknown = JSON.parse(value);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((item): item is string => typeof item === 'string' && item !== '');
      } catch {
        return [];
      }
    };
    return {
      keypoint: parse(row?.['keypoint_words_json']),
      time: parse(row?.['time_expressions_json']),
      entity: parse(row?.['entity_words_json']),
      action: parse(row?.['action_phrases_json']),
      her: parse(row?.['her_words_json']),
    };
  }

  async search(_query: SearchQuery): Promise<RankedCard[]> {
    return retrievalUnavailable();
  }

  async searchExplained(_query: SearchQuery): Promise<ExplainedRankedCard[]> {
    return retrievalUnavailable();
  }

  assertGeometryCurrent(): void {
    assertMemoryGeometryCurrent(this.require(), this.file);
  }

  listEffective(atMs: number): MemoryCard[] {
    const rows = this.require()
      .prepare(
        'SELECT * FROM mem_card WHERE valid_ms <= ? AND (invalid_ms IS NULL OR invalid_ms > ?) AND created_ms <= ? ORDER BY occurred_ms ASC, card_id ASC',
      )
      .all(atMs, atMs, atMs) as Array<Record<string, unknown>>;
    return rows.map(cardFromRow);
  }

  listAllCards(): MemoryCard[] {
    const rows = this.require()
      .prepare('SELECT * FROM mem_card ORDER BY occurred_ms ASC, card_id ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map(cardFromRow);
  }

  listAliasesByCard(_cardId: string): AliasRow[] {
    // mem_alias 已随批 1 移除；显式返回空数组（观测面口径），不抛错以免观测台整页崩。
    return [];
  }

  observationCounts(): MemoryObservationCounts {
    const db = this.require();
    const countOf = (sql: string): number => {
      const row = db.prepare(sql).get() as { n: number } | undefined;
      return row?.n ?? 0;
    };
    const statusRows = db
      .prepare('SELECT status, COUNT(*) AS n FROM mem_card GROUP BY status')
      .all() as Array<{ status: string; n: number }>;
    const byStatus = new Map(statusRows.map((row) => [row.status, row.n]));
    return {
      cards: countOf('SELECT COUNT(*) AS n FROM mem_card'),
      activeCards: byStatus.get('active') ?? 0,
      invalidCards: byStatus.get('invalid') ?? 0,
      supersededCards: byStatus.get('superseded') ?? 0,
      aliases: 0,
      sensitiveAliases: 0,
      misses: countOf('SELECT COUNT(*) AS n FROM mem_miss'),
    };
  }

  getMeta(key: string): string | null {
    const row = this.require()
      .prepare('SELECT value FROM schema_meta WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row === undefined ? null : String(row.value);
  }

  verifyStampedFingerprint(current: TruthFingerprint): void {
    const row = this.require()
      .prepare("SELECT value FROM schema_meta WHERE key = 'truth_fingerprint'")
      .get() as { value: string } | undefined;
    if (row === undefined || row.value !== current.aggregate) {
      throw new MemoryIndexStaleError(
        `记忆索引真值指纹与 stamp 不符（索引过期，须离线重建）：${this.file}`,
      );
    }
  }

  async close(): Promise<void> {
    if (this.db !== null) {
      this.db.close();
      this.db = null;
    }
  }
}

/** 写柄实现（读写打开 + 建表 + meta stamp）。 */
class WriteHandle extends ReadHandle implements MemoryWriteHandle {
  private readonly indexDir: string;
  private readonly missSentinel: MissSentinel;

  constructor(
    indexDir: string,
    file: string,
    db: DatabaseSync,
    sentinelOptions: MissSentinelOptions = { hardCapK: MISS_RETENTION_TMP_POLICY.hardCapK },
  ) {
    super(file, db);
    this.indexDir = indexDir;
    this.missSentinel = createMissSentinel(sentinelOptions);
    this.missSentinel.reseed(this.countMissRows());
  }

  private countMissRows(): number {
    const row = this.require().prepare('SELECT COUNT(*) AS n FROM mem_miss').get() as
      | { n: number }
      | undefined;
    return Number(row?.n ?? 0);
  }

  stampRevision(revision: RevisionRecord): void {
    const db = this.require();
    db.exec('BEGIN');
    try {
      stampMeta(db, {
        schema_version: revision.schema_version,
        stamped_revision: revision.revision,
        truth_fingerprint: revision.truth_fingerprint,
      });
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // 回滚失败不掩盖原始错误。
      }
      throw error;
    }
  }

  transactionApply(
    changes: CardChangeSet,
    revision: RevisionRecord,
    decisions: DecisionRecord[],
  ): void {
    // 账本连续性在 DB 事务前预校验：链不合法就一行都不写，避免半状态。
    validateRevisionChain(readRevisions(this.indexDir), revision);
    const db = this.require();
    db.exec('BEGIN');
    try {
      writeCards(db, changes.cards);
      stampMeta(db, {
        schema_version: revision.schema_version,
        stamped_revision: revision.revision,
        truth_fingerprint: revision.truth_fingerprint,
      });
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // 回滚失败不掩盖原始错误。
      }
      throw error;
    }
    // DB 提交后才追加账本：账本记的是「已提交」的事实。
    appendRevision(this.indexDir, revision);
    for (const decision of decisions) {
      appendDecision(this.indexDir, decision);
    }
  }

  recordMiss(input: MissObservationInput): void {
    insertMissRow(this.require(), input);
    this.missSentinel.onAppend();
  }

  missSentinelSnapshot(): MissSentinelSnapshot {
    return this.missSentinel.snapshot();
  }

  writeAuditRun(run: AuditRunRecord, items: AuditItemRecord[]): void {
    const db = this.require();
    db.exec('BEGIN');
    try {
      insertAuditRun(db, run);
      for (const item of items) {
        insertAuditItem(db, item);
      }
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // 回滚失败不掩盖原始错误。
      }
      throw error;
    }
  }

  pruneMisses(policy: MissRetentionPolicy): MissPruneOutcome {
    const outcome = pruneMissRows(this.require(), this.indexDir, policy);
    if (outcome.applied) {
      this.missSentinel.reseed(outcome.kept);
    }
    return outcome;
  }

  override async close(): Promise<void> {
    await super.close();
    writeHandles.delete(this.indexDir);
  }
}

/** 打开只读柄（库文件不存在抛 NotFoundError，零写副作用）。 */
export function openMemoryRead(paths: StorePaths): MemoryReadHandle {
  const file = dbFileOf(paths);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch (error) {
    throw new NotFoundError(`记忆索引库不存在或不可读：${file}`, { cause: error });
  }
  assertCardSchemaV2(db, file);
  return new ReadHandle(file, db);
}

/** 包内只读视图工厂（N17）。 */
export function openMemoryInternalRead(paths: StorePaths): MemoryInternalReadHandle {
  const file = dbFileOf(paths);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch (error) {
    throw new NotFoundError(`记忆索引库不存在或不可读：${file}`, { cause: error });
  }
  assertCardSchemaV2(db, file);
  return new ReadHandle(file, db);
}

/** 运行期窄柄后端（包内类型，不对装配层公开）。 */
export interface MemoryRuntimeBackend {
  readonly writable: boolean;
  readonly reader: MemoryInternalReadHandle;
  readonly writer: MemoryWriteHandle | null;
}

/** 打开运行期窄柄后端：Q3「只开不建」闸门 + 写单例冲突降级。 */
export function openMemoryRuntimeBackend(
  paths: StorePaths,
  options?: OpenMemoryWriteOptions,
): MemoryRuntimeBackend {
  const file = dbFileOf(paths);
  if (!exists(file)) {
    throw new NotFoundError(`记忆索引库不存在，运行期窄柄只开不建：${file}`);
  }
  try {
    const writer = openMemoryWrite(paths, options);
    return { writable: true, reader: writer, writer };
  } catch (error) {
    if (!(error instanceof ConflictError)) {
      throw error;
    }
    return { writable: false, reader: openMemoryInternalRead(paths), writer: null };
  }
}

/** 打开写柄（仅 builder 脚本用）：建表 + card_schema 落章 + 进程内单例。 */
export function openMemoryWrite(paths: StorePaths, options?: OpenMemoryWriteOptions): MemoryWriteHandle {
  const indexDir = path.resolve(paths.indexDir);
  if (writeHandles.has(indexDir)) {
    throw new ConflictError(`记忆索引写柄已存在（进程内单例）：${indexDir}`);
  }
  const file = path.join(indexDir, MEMORY_INDEX_FILE);
  ensureDir(indexDir);

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file);
    db.exec('BEGIN');
    for (const statement of MEMORY_SCHEMA) {
      db.exec(statement);
    }
    const upsert = db.prepare(
      'INSERT INTO schema_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    upsert.run('schema_version', String(MEMORY_SCHEMA_VERSION));
    upsert.run('card_schema', CARD_SCHEMA_TAG);
    assertCardSchemaV2(db, file);
    db.exec('COMMIT');
  } catch (error) {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // 关闭失败不掩盖原始错误。
      }
    }
    throw new UnavailableError(`无法打开记忆索引库：${file}`, { cause: error });
  }

  const handle = new WriteHandle(indexDir, file, db, options?.missSentinel);
  writeHandles.set(indexDir, handle);
  return handle;
}
