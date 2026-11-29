/**
 * L4 批 2 · 离线重建主链（重造，不继承旧实现；纪律与定值沿用旧 builder §4.6）。
 *
 * 真值只读 → 折叠 → 确定性建卡 → 影子库 → fsync → rename 原子切换 →
 * 决策回放 → adoption 折叠 → miss 留存对账。幂等全量重建（A3「抄本可整体丢弃重建」）。
 *
 * 红线：
 *  - 真源只读 experiences/events 的 JSONL 分片，**从不打开 fasti.sqlite**；
 *  - 写入只发生在 indexDir（影子 tmp → fsync → rename → 账本追加）；
 *  - 悬空锚点整批隔离：零写入、抛 MemoryAnchorDanglingError；
 *  - model_words 本批零写入；影子词日志零消费；
 *  - 五源词形确定性派生，summary 永不产词（裁-4）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { parseEvent } from '../contract/event.ts';
import type { EventRecord } from '../contract/event.ts';
import { parseExperience } from '../contract/validate-experience.ts';
import { ensureDir, listFiles } from '../core/fsx.ts';
import { readJsonlFile } from '../core/jsonl.ts';
import { sha256Hex } from '../core/hash.ts';
import { isoToMs } from '../core/time.ts';
import { isUlid } from '../core/ulid.ts';
import { layoutOf, resolveDataRoot } from '../source/paths.ts';

import { foldAdoptions } from './adoption.ts';
import { openAdoptionStore } from './adoption-store.ts';
import { indexTextOf as bigramIndexTextOf } from './bigram.ts';
import type { EmbeddingPort } from './embedding-port.ts';
import { buildCardFace } from './card-derive.ts';
import { appendRevision, readDecisions, readRevisions } from './ledger.ts';
import { computeCardContentHash, deriveCardId } from './lexical.ts';
import { buildTermIdfTable } from './term-idf.ts';
import { MemoryAnchorDanglingError } from './memory-errors.ts';
import { computeMissRetention, MISS_RETENTION_TMP_POLICY } from './miss-retention.ts';
import type { MissRetentionPolicy, MissRetentionResult, MissRetentionRow } from './miss-retention.ts';
import { MEMORY_SCHEMA, MEMORY_SCHEMA_VERSION, CARD_SCHEMA_TAG } from './schema.ts';
import { cardValues, indexTextOf, readVectorGeometry, MEMORY_INDEX_FILE } from './store.ts';
import type { VectorGeometryRead } from './store.ts';
import type { TruthFingerprint } from './types.ts';

// ── 冻结接口（§4.6 语义沿用；BuildReport 移除旧 aliases 字段，新增两个遥测计数）──

export interface BuildOptions {
  /** 必填；测试传 tmp 根。 */
  dataRoot: string;
  /** 默认 true；true 时所有产物落 os.tmpdir() 影子目录。 */
  dryRun: boolean;
  /** 缺省全量；增量只影响 diff 报告，结果仍全量比对。 */
  sinceRevision?: number;
  /** 测试注入时钟。 */
  nowMs?: number;
  /** 留存策略覆写（#117）；仅供测试与复核注入，不作 CLI 暴露位。 */
  missRetention?: MissRetentionPolicy;
  /**
   * 可选向量端口（批 4）。缺省或 unavailable → 跳过向量零行（纯词法降级，不故障）。
   * 端口由 CLI 在 --embedding-model 时注入；builder 只认契约不认实现。
   */
  embedding?: EmbeddingPort;
  /**
   * 调用方是否显式请求了向量（CLI 传了 --embedding-model 即 true，与端口可用性无关）。
   * 供 BuildReport.vectorUnavailableReason 区分 absent 两因：未请求 vs 请求了但端口不可用。
   */
  embeddingRequested?: boolean;
}

/** 漏召留存对账报告块（dry-run 与 apply 同口径，只报事实不做判断）。 */
export interface MissRetentionReport {
  readonly totalBefore: number;
  readonly kept: number;
  readonly droppedAgeOut: number;
  readonly droppedOverflow: number;
  readonly rowsDeletedWithinValidationPeriod: number;
  readonly windowCompressed: boolean;
  /** 策略显影（CLI 打印用；与 miss-retention.ts 的 policy 定值同源）。 */
  readonly windowDays: number;
  readonly hardCapK: number;
  readonly policyVersion: string;
}

/**
 * 向量几何判定三态（裁-E 报告口径）：
 *  - absent：本次未启用向量（无端口或端口 unavailable）→ CLI 显眼提示；
 *  - consistent：库内指纹与本次配置一致（含首次建库空向量表）；
 *  - stale：库内指纹与本次配置不符（换模型 A→B）→ 批 5 向量路整路关闭。
 */
export type VectorGeometryStatus = 'absent' | 'consistent' | 'stale';

export interface BuildReport {
  /** dryRun 时为 null。 */
  revision: number | null;
  fingerprint: TruthFingerprint;
  shadowDiff: { added: number; removed: number; changed: number };
  cards: number;
  misses: number;
  /** 要点词派生遥测（只观测不参与决策）。 */
  droppedTooLong: number;
  droppedH7: number;
  /** 非空即失败、零写入。 */
  danglingAnchors: string[];
  outputDir: string;
  missRetention?: MissRetentionReport;
  /** 本次落向量行数（无端口恒 0）。 */
  vectors: number;
  /** 本次启用向量时的 modelId；未启用/unavailable 恒 null。 */
  vectorModel: string | null;
  /** 本次权重哈希（available 时；否则 null）。 */
  vectorWeightsSha256: string | null;
  /** 向量几何三态（裁-E）。 */
  vectorStatus: VectorGeometryStatus;
  /** absent 时不可用原因（传了 --embedding-model 但端口 unavailable＝四因 reason；未传＝null）。 */
  vectorUnavailableReason: string | null;
  /** 输出影子库内的向量读数（E8/E9 断言用）。 */
  vectorGeometry: VectorGeometryRead;
  /** 目标库（realIndexDir）内的向量读数——换模型前的旧指纹（裁-E ②）。 */
  storedVectorGeometry: VectorGeometryRead;
}

// ── 真值读取与折叠 ───────────────────────────────────────────────────────

/** 只读取 experiences/events 的 JSONL 分片；真值只读，绝不打开 fasti.sqlite。 */
function readSource(dataRoot: string): {
  events: EventRecord[];
  experiences: ReadonlyMap<string, string>;
} {
  const layout = layoutOf(resolveDataRoot({ dataRoot }));
  const experiences = new Map<string, string>();
  for (const name of listFiles(layout.experiences, '.jsonl')) {
    for (const raw of readJsonlFile<unknown>(path.join(layout.experiences, name))) {
      const experience = parseExperience(raw, 'read');
      experiences.set(experience.id, experience.id);
    }
  }
  const folded = new Map<string, EventRecord>();
  for (const name of listFiles(layout.events, '.jsonl')) {
    for (const raw of readJsonlFile<unknown>(path.join(layout.events, name))) {
      const event = parseEvent(raw, 'read');
      const previous = folded.get(event.id);
      if (previous === undefined || event.version > previous.version) {
        folded.set(event.id, event);
      }
    }
  }
  return { events: [...folded.values()], experiences };
}

/** 真值指纹：相对路径排序 → 逐文件 sha256(字节) → 按 `路径:哈希` 有序聚合。 */
export function computeTruthFingerprint(dataRoot: string): TruthFingerprint {
  const layout = layoutOf(resolveDataRoot({ dataRoot }));
  const files: Array<{ path: string; sha256: string }> = [];
  for (const [dir, rel] of [
    [layout.experiences, 'experiences'],
    [layout.events, 'events'],
  ] as const) {
    for (const name of listFiles(dir, '.jsonl')) {
      files.push({
        path: `${rel}/${name}`,
        sha256: sha256Hex(fs.readFileSync(path.join(dir, name))),
      });
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const aggregate = sha256Hex(files.map((f) => `${f.path}:${f.sha256}`).join('\n'));
  return { files, aggregate };
}

// ── 锚点三分（旧终裁口径逐字沿用）──────────────────────────────────────────

export type AnchorStatus = 'ok' | 'abstain' | 'form-invalid' | 'not-found';
export interface AnchorClassification {
  readonly status: AnchorStatus;
  readonly reasonCode: string | null;
}

/** 经历存在谓词由调用方注入（本函数不碰 IO）。 */
export function classifyAnchors(
  raw: unknown,
  experienceExists: (id: string) => boolean,
): AnchorClassification {
  if (!Array.isArray(raw)) {
    return { status: 'form-invalid', reasonCode: 'anchor-form-invalid' };
  }
  if (raw.length === 0) {
    return { status: 'abstain', reasonCode: 'empty-anchors' };
  }
  for (const anchor of raw) {
    if (typeof anchor !== 'string' || !isUlid(anchor)) {
      return { status: 'form-invalid', reasonCode: 'anchor-form-invalid' };
    }
  }
  for (const anchor of raw) {
    if (!experienceExists(anchor)) {
      return { status: 'not-found', reasonCode: 'anchor-not-found' };
    }
  }
  return { status: 'ok', reasonCode: null };
}

function readRevisionNumbers(dir: string): number[] {
  return readRevisions(dir).map((r) => r.revision);
}

// ── 影子库写入 ────────────────────────────────────────────────────────────

interface ShadowTarget {
  readonly dir: string;
  readonly cards: ReadonlyArray<ReturnType<typeof materializeCard>>;
}

interface CardRow {
  readonly cardId: string;
  readonly values: ReturnType<typeof cardValues>;
  readonly cueText: string;
  /** 五源词形原文串（embed 输入；与 bigram cueText 分开，各走各路）。 */
  readonly embedText: string;
  readonly droppedTooLong: number;
  readonly droppedH7: number;
}

/** 卡面总装 → 可落库行（content_hash 按 v2 十面签名）。 */
function materializeCard(
  event: EventRecord,
  anchors: readonly string[],
  nowMs: number,
): CardRow {
  const face = buildCardFace(event);
  const anchorJson = JSON.stringify([...new Set(anchors)].sort());
  const card = {
    cardId: deriveCardId(event.id, anchors),
    eventId: event.id,
    eventVersion: event.version,
    anchorJson,
    channel: event.channel,
    gist: face.gist,
    drillRequired: face.drillRequired,
    keypointWordsJson: face.keypointWordsJson,
    entityWordsJson: face.entityWordsJson,
    actionPhrasesJson: face.actionPhrasesJson,
    timeExpressionsJson: face.timeExpressionsJson,
    herWordsJson: face.herWordsJson,
    discriminatorCandidatesJson: face.discriminatorCandidatesJson,
    disambiguator: face.disambiguator,
    occurredMs: isoToMs(event.time_range.started_at),
    endedMs: isoToMs(event.time_range.ended_at),
    validMs: nowMs,
    invalidMs: null,
    createdMs: nowMs,
    expiredMs: null,
    status: 'active' as const,
    contentHash: computeCardContentHash({
      anchorJson,
      eventVersion: event.version,
      gist: face.gist,
      keypointWordsJson: face.keypointWordsJson,
      entityWordsJson: face.entityWordsJson,
      actionPhrasesJson: face.actionPhrasesJson,
      timeExpressionsJson: face.timeExpressionsJson,
      herWordsJson: face.herWordsJson,
      discriminatorCandidatesJson: face.discriminatorCandidatesJson,
      disambiguator: face.disambiguator,
    }),
    hitCount: 0,
    lastHitMs: null,
  };
  const embedText = indexTextOf(card, []);
  return {
    cardId: card.cardId,
    values: cardValues(card),
    // 五源原文串 → bigram 单元序列（confirmedModelWords 本批恒 []）。
    cueText: bigramIndexTextOf(embedText),
    embedText,
    droppedTooLong: face.droppedTooLong,
    droppedH7: face.droppedH7,
  };
}

/** 只读打开影子库取逐行摘要（row_hash 口径：sha256(JSON.stringify(cardValues))）。 */
function readCardHashes(dir: string): Array<{ cardId: string; hash: string }> {
  const file = path.join(dir, MEMORY_INDEX_FILE);
  if (!fs.existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const columns = [
      'card_id', 'event_id', 'event_version', 'anchor_json', 'channel', 'gist', 'drill_required',
      'keypoint_words_json', 'entity_words_json', 'action_phrases_json', 'time_expressions_json',
      'her_words_json', 'discriminator_candidates_json', 'disambiguator', 'occurred_ms', 'ended_ms',
      'valid_ms', 'invalid_ms', 'created_ms', 'expired_ms', 'status', 'content_hash', 'hit_count',
      'last_hit_ms',
    ];
    const rows = db.prepare(`SELECT ${columns.join(',')} FROM mem_card ORDER BY card_id`).all() as Array<
      Record<string, unknown>
    >;
    return rows.map((row) => ({
      cardId: String(row['card_id']),
      hash: sha256Hex(JSON.stringify(columns.map((c) => row[c] ?? null))),
    }));
  } finally {
    db.close();
  }
}

/** 只读打开目录内索引库取向量几何读数（库不存在返回 absent）。 */
function vectorGeometryOf(
  dir: string,
  expected?: { readonly modelId: string; readonly weightsSha256?: string },
): VectorGeometryRead {
  const file = path.join(dir, MEMORY_INDEX_FILE);
  if (!fs.existsSync(file)) {
    return { present: false, rowCount: 0, models: [], stale: false };
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return readVectorGeometry(db, expected);
  } finally {
    db.close();
  }
}

function diffOf(
  before: readonly { cardId: string; hash: string }[],
  after: readonly { cardId: string; hash: string }[],
): { added: number; removed: number; changed: number } {
  const beforeMap = new Map(before.map((r) => [r.cardId, r.hash]));
  const afterMap = new Map(after.map((r) => [r.cardId, r.hash]));
  let added = 0;
  let removed = 0;
  let changed = 0;
  for (const [id, hash] of afterMap) {
    const previous = beforeMap.get(id);
    if (previous === undefined) added += 1;
    else if (previous !== hash) changed += 1;
  }
  for (const id of beforeMap.keys()) {
    if (!afterMap.has(id)) removed += 1;
  }
  return { added, removed, changed };
}

// ── 决策回放与采用折叠 ───────────────────────────────────────────────────

/** 决策回放：tombstone→superseded；invalidate→invalid；同目标后者覆盖。 */
function replayDecisions(
  dir: string,
  cards: Array<{ cardId: string; values: readonly (string | number | null)[] }>,
): void {
  const decisions = readDecisions(dir);
  const byId = new Map(cards.map((card, index) => [card.cardId, index]));
  // anchor_json 是唯一以 JSON 字符串形式入列的字段，位置对应 CARD_COLUMNS 第 4 项。
  const anchorIndex = 3;
  for (const decision of decisions) {
    if (decision.action !== 'tombstone-card' && decision.action !== 'invalidate') {
      continue;
    }
    let target = decision.card_id;
    if (target === null || !byId.has(target)) {
      const anchors = JSON.parse(decision.anchor_json ?? '[]') as string[];
      target = deriveCardId(decision.event_id, anchors);
    }
    const index = byId.get(target);
    if (index === undefined) continue;
    const card = cards[index];
    if (card === undefined) continue;
    const values = [...card.values];
    values[17] = decision.at_ms; // invalid_ms
    if (decision.action === 'tombstone-card') {
      values[19] = decision.at_ms; // expired_ms
      values[20] = 'superseded'; // status
    } else {
      values[20] = 'invalid'; // status
    }
    card.values = values;
  }
}

/** adoption 折叠：hit_count/last_hit_ms 从 append-only 账本投影，旧值不搬运。 */
function replayAdoptions(
  dir: string,
  cards: Array<{ cardId: string; values: readonly (string | number | null)[] }>,
): void {
  const folded = foldAdoptions(openAdoptionStore(dir).read());
  for (const card of cards) {
    const item = folded.get(card.cardId);
    if (item === undefined) continue;
    const values = [...card.values];
    values[22] = item.hitCount; // hit_count
    values[23] = item.lastHitMs; // last_hit_ms
    card.values = values;
  }
}

/** miss 留存对账（dry-run 与 apply 同口径，只报事实不做判断）。 */
function retentionOf(
  dir: string,
  policy: MissRetentionPolicy,
): { report: MissRetentionReport; result: MissRetentionResult } | undefined {
  const file = path.join(dir, 'mem-miss.jsonl');
  if (!fs.existsSync(file)) return undefined;
  const rows = readJsonlFile<MissRetentionRow>(file, { tolerant: true });
  const result = computeMissRetention(rows, policy);
  return {
    result,
    report: {
      totalBefore: result.totalBefore,
      kept: result.kept,
      droppedAgeOut: result.droppedAgeOut,
      droppedOverflow: result.droppedOverflow,
      rowsDeletedWithinValidationPeriod: result.droppedOverflow,
      windowCompressed: result.windowCompressed,
      windowDays: policy.windowDays,
      hardCapK: policy.hardCapK,
      policyVersion: policy.policyVersion,
    },
  };
}

// ── 主链 ──────────────────────────────────────────────────────────────────

/** 影子协议：产物落 tmpdir → fsync → rename 原子切换；失败旧库保持在位。 */
function atomicSwap(shadowDir: string, outputDir: string): void {
  ensureDir(outputDir);
  const shadowFile = path.join(shadowDir, MEMORY_INDEX_FILE);
  const outputFile = path.join(outputDir, MEMORY_INDEX_FILE);
  // Windows 上只读句柄 fsync 会 EPERM；以读写方式打开做 fsync（文件内容不变）。
  const fd = fs.openSync(shadowFile, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(shadowFile, outputFile);
}

/**
 * 离线全量重建（幂等）。返回 BuildReport；悬空锚点非空时整批失败零写入。
 */
export async function buildMemoryIndex(options: BuildOptions): Promise<BuildReport> {
  const nowMs = options.nowMs ?? Date.now();
  const dataRoot = options.dataRoot;
  const layout = layoutOf(resolveDataRoot({ dataRoot }));
  // 真实 indexDir：决策账本/adoptions/miss 台账/diff 基线的唯一读取点。
  // dry-run 与 apply 同输入（只读）——旧 builder §5 流 2 无条件回放口径，预演必须反映 apply 将产出的内容。
  const realIndexDir = path.join(layout.projection, 'memory-index');

  const { events, experiences } = readSource(dataRoot);
  const experienceExists = (id: string): boolean => experiences.has(id);

  // 收集口径：只收 closed + ready 的当前态事件。
  const collectable = events.filter(
    (event) => event.status === 'closed' && event.summary_quality === 'ready',
  );

  // 锚点三分；not-found（悬空）整批隔离，一切写入之前抛错。
  const danglingAnchors: string[] = [];
  const drafted: Array<{ event: EventRecord; anchors: readonly string[] }> = [];
  for (const event of collectable) {
    const classification = classifyAnchors(event.anchors, experienceExists);
    if (classification.status === 'not-found') {
      danglingAnchors.push(event.id);
      continue;
    }
    if (classification.status !== 'ok') continue;
    drafted.push({ event, anchors: event.anchors });
  }
  if (danglingAnchors.length > 0) {
    throw new MemoryAnchorDanglingError(
      `锚点悬空事件 ${danglingAnchors.length} 条，整批隔离零写入：${danglingAnchors.join(', ')}`,
    );
  }

  let droppedTooLong = 0;
  let droppedH7 = 0;
  const rows: CardRow[] = [];
  for (const { event, anchors } of drafted) {
    const row = materializeCard(event, anchors, nowMs);
    droppedTooLong += row.droppedTooLong;
    droppedH7 += row.droppedH7;
    rows.push(row);
  }

  // ── IDF 冻结表（批 9-R）：卡面五源词形串为字段文档语料，随库生成随库 stamp ──
  // 通用词自动降权（词越常见权重越趋零）——验门证据判定按 IDF 加权（search 层消费）。
  // 列序=cardValues：7 keypoint/8 entity/9 action/10 time/11 her（0 基）。
  const fieldDocs = rows.map((row) => {
    return [7, 8, 9, 10, 11]
      .map((idx) => String(row.values[idx]))
      .map((j) => { try { return (JSON.parse(j) as string[]).join(' '); } catch { return ''; } })
      .filter((s) => s !== '')
      .join(' ');
  });
  const termIdfTable = buildTermIdfTable({ fieldDocuments: fieldDocs });

  // 决策回放与 adoption 折叠（内存行上完成；dry-run 与 apply 同口径——无条件回放，
  // 预演必须反映 apply 将产出的内容，否则 CLI「先预演再确认」的 diff 与卡片状态失真）。
  replayDecisions(realIndexDir, rows);
  replayAdoptions(realIndexDir, rows);

  // ── 向量计划（批 4）：端口缺省/unavailable → 零向量（纯词法降级，不故障）──
  // availability 是同步缓存（工厂已判定），embed 为 async；批量一次调用，逐卡取回。
  const embedding = options.embedding;
  const availability = embedding?.availability();
  const vectorEnabled = embedding !== undefined && availability?.state === 'available';
  const vectorModel = vectorEnabled && availability?.state === 'available' ? availability.modelId : null;
  const vectorWeightsSha256 = vectorEnabled && availability?.state === 'available'
    ? availability.weightsSha256
    : null;
  let vectors: Float32Array[] = [];
  if (vectorEnabled && embedding !== undefined) {
    // 空卡集不调端口；非空时按五源词形串批量 embed（等长、dim 维、已 L2 归一）。
    vectors = rows.length === 0 ? [] : await embedding.embed(rows.map((r) => r.embedText));
  }

  // 影子位置（§4.6⑦ + charter §3.6）：dryRun 落 os.tmpdir()（真实根零触碰）；
  // apply 落 realIndexDir 内临时目录——与目标同卷，rename 才是原子（跨卷 EXDEV 会直接失败）。
  let shadowDir: string;
  if (options.dryRun) {
    shadowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fasti-shadow-'));
  } else {
    ensureDir(realIndexDir);
    shadowDir = fs.mkdtempSync(path.join(realIndexDir, '.shadow-'));
  }
  try {
    // 影子库写入（card + FTS + meta stamp）。
    ensureDir(shadowDir);
    const shadowFile = path.join(shadowDir, MEMORY_INDEX_FILE);
    const db = new DatabaseSync(shadowFile);
    try {
      db.exec('BEGIN');
      for (const statement of MEMORY_SCHEMA) db.exec(statement);
      const upsert = db.prepare(
        'INSERT INTO schema_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      );
      upsert.run('schema_version', String(MEMORY_SCHEMA_VERSION));
      upsert.run('card_schema', CARD_SCHEMA_TAG);
      // IDF 冻结表随库 stamp（批 9-R）：换库重建即重算，读侧经 termIdfTable() 取。
      upsert.run('term_idf', JSON.stringify(termIdfTable));
      db.exec('DELETE FROM mem_card_fts');
      const cardStmt = db.prepare(
        `INSERT INTO mem_card(card_id, event_id, event_version, anchor_json, channel, gist,
          drill_required, keypoint_words_json, entity_words_json, action_phrases_json,
          time_expressions_json, her_words_json, discriminator_candidates_json, disambiguator,
          occurred_ms, ended_ms, valid_ms, invalid_ms, created_ms, expired_ms, status,
          content_hash, hit_count, last_hit_ms)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      );
      const ftsStmt = db.prepare('INSERT INTO mem_card_fts(card_id, cue_text) VALUES (?, ?)');
      for (const row of rows) {
        cardStmt.run(...row.values);
        ftsStmt.run(row.cardId, row.cueText);
      }
      // 向量逐行落表（同事务，与卡同生共死）；端口缺席时表存在但零行。
      // BLOB = dim×4 字节 little-endian Float32（端口已 L2 归一，批 5 零换算）。
      if (vectorEnabled && vectorModel !== null && vectorWeightsSha256 !== null) {
        const vecStmt = db.prepare(
          `INSERT INTO mem_vectors(card_id, dim, embedding_model, weights_sha256, vector_fp32, at_ms)
           VALUES (?,?,?,?,?,?)`,
        );
        const dim = embedding?.dim ?? 0;
        const written = Math.min(vectors.length, rows.length);
        for (let i = 0; i < written; i += 1) {
          const vec = vectors[i];
          const row = rows[i];
          if (vec === undefined || row === undefined) continue;
          const blob = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
          vecStmt.run(row.cardId, dim, vectorModel, vectorWeightsSha256, blob, nowMs);
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* 不掩盖原始错误 */ }
      throw error;
    } finally {
      db.close();
    }

    const after = readCardHashes(shadowDir);
    // diff 基线与 miss 台账一律读真实 indexDir（dry-run 的预演基线——与 apply 同输入）。
    const before = fs.existsSync(path.join(realIndexDir, MEMORY_INDEX_FILE))
      ? readCardHashes(realIndexDir)
      : [];
    const shadowDiff = diffOf(before, after);

    const fingerprint = computeTruthFingerprint(dataRoot);
    const policy = options.missRetention ?? { ...MISS_RETENTION_TMP_POLICY, asOfMs: nowMs };
    const retention = retentionOf(realIndexDir, policy);

    // 向量几何读数：影子库（本次产物）＋目标库（切换前的旧指纹，裁-E ②）。
    // 目标库读数带本次期望指纹 → stale 字段直接反映「换模型 A→B」的过期判定。
    const expectedVector = vectorModel === null
      ? undefined
      : { modelId: vectorModel, weightsSha256: vectorWeightsSha256 ?? undefined };
    const vectorGeometry = vectorGeometryOf(shadowDir);
    // 切换前的目标库旧指纹（裁-E ② dry-run 显影「模型 A→B」用）。
    const storedVectorGeometry = vectorGeometryOf(realIndexDir, expectedVector);
    // 三态判定：未启用→absent；否则按「报告所对应的库」指纹比对：
    //  - dry-run：报告面向切换前的目标库 → 用 storedVectorGeometry（旧 A vs 配置 B → stale）；
    //  - apply：报告面向切换后的新库 → 用切换后的读数（新 B vs 配置 B → consistent）。
    const statusFrom = (geom: VectorGeometryRead): VectorGeometryStatus =>
      !vectorEnabled ? 'absent' : geom.stale ? 'stale' : 'consistent';
    // absent 两因区分（裁-E 文案与 --json 同源）：显式请求了向量但端口不可用 → 带四因 reason。
    const vectorUnavailableReason = options.embeddingRequested === true &&
        availability?.state === 'unavailable'
      ? availability.reason
      : null;

    if (options.dryRun) {
      const vectorStatus = statusFrom(storedVectorGeometry);
      return {
        revision: null,
        fingerprint,
        shadowDiff,
        cards: rows.length,
        misses: retention?.report.totalBefore ?? 0,
        droppedTooLong,
        droppedH7,
        danglingAnchors,
        outputDir: shadowDir,
        missRetention: retention?.report,
        vectors: vectorGeometry.rowCount,
        vectorModel,
        vectorWeightsSha256,
        vectorStatus,
        vectorUnavailableReason,
        vectorGeometry,
        storedVectorGeometry,
      };
    }

    // apply：原子切换（同卷：影子在 realIndexDir 内）+ 账本追加一行。
    atomicSwap(shadowDir, realIndexDir);
    // apply 报告面向切换后的新库：重读其指纹判定三态（换模型 B 切换后 → consistent）。
    const appliedGeometry = vectorGeometryOf(realIndexDir, expectedVector);
    const vectorStatus = statusFrom(appliedGeometry);
    // revision 单调递增：读既有账本最大 revision + 1（空账本从 1 起）。
    const prior = readRevisionNumbers(realIndexDir);
    const revision = prior.length === 0 ? 1 : Math.max(...prior) + 1;
    const rowHashSum = sha256Hex(after.map((r) => `${r.cardId}:${r.hash}`).join('\n'));
    appendRevision(realIndexDir, {
      revision,
      slug: 'rebuild',
      at_ms: nowMs,
      schema_version: MEMORY_SCHEMA_VERSION,
      truth_fingerprint: fingerprint.aggregate,
      prior_revision: prior.length === 0 ? null : Math.max(...prior),
      card_count: rows.length,
      alias_count: 0, // mem_alias 已随批 1 移除
      row_hash_sum: rowHashSum,
      shadow_diff: shadowDiff,
      reason: 'build-memory-index',
      operator: 'offline-cli',
    });

    return {
      revision,
      fingerprint,
      shadowDiff,
      cards: rows.length,
      misses: retention?.report.totalBefore ?? 0,
      droppedTooLong,
      droppedH7,
      danglingAnchors,
      outputDir: realIndexDir,
      missRetention: retention?.report,
      vectors: vectorGeometry.rowCount,
      vectorModel,
      vectorWeightsSha256,
      vectorStatus,
      vectorUnavailableReason,
      vectorGeometry,
      storedVectorGeometry,
    };
  } finally {
    // 仅 apply 后清理影子目录（文件已 rename 到 realIndexDir）；
    // dry-run 的影子目录是产物本身，必须留给调用方读取做 diff 断言。
    if (!options.dryRun) {
      try {
        fs.rmSync(shadowDir, { recursive: true, force: true });
      } catch {
        // 清理失败不影响主链结果。
      }
    }
  }
}

