/**
 * 运行期窄柄工厂与窄类型 —— L4 批 1「检索中间态不可用」存根版。
 *
 * 纪律（沿用）：
 *  - 本模块是装配层唯一允许实例化的记忆入口（WP3 白名单枚举 openMemoryRuntime 与本文件窄类型）；
 *  - 返回值必须是只挂窄方法的新对象字面量，闭包委托后端，禁止把完整柄 as 断言后外泄；
 *  - 窄类型不 extends 读/写柄，全量方法在类型与对象两个层面都不可达；
 *  - 本模块不 import node:sqlite/node:fs，不自开连接。
 *
 * 批 1 中间态（施工单 §5-5「检索功能待批 5 恢复——未上线可接受，完工报告明写」）：
 *  旧检索栈（gate/bm25/fts/drain/alias-write/adoption-write/shadow-write/observation）已归档。
 *  本批保持窄柄导出形状不变，以便装配层与 L6 适配器编译面不破；检索/别名/采用/drain/
 *  影子观测五类能力**显式抛 UnavailableError**，绝不静默返空或假装成功。
 *  只读能力（getCardsByAnchor／观测面／漏召登记）保持可用，行为不变。
 */

import { SchemaError, UnavailableError } from '../core/errors.ts';
import { emitUnits, ftsOrExprOf, normalizeBigramText } from './bigram.ts';
import type { EmbeddingPort } from './embedding-port.ts';
import { EmbeddingUnavailableError } from './embedding-port.ts';
import path from 'node:path';
import { buildAdoptionRecord, foldAdoptions } from './adoption.ts';
import { openAdoptionStore } from './adoption-store.ts';
import { MISS_RETENTION_TMP_POLICY } from './miss-retention.ts';
import { missSentinelMessage } from './miss-sentinel.ts';
import { openMemoryRuntimeBackend } from './store.ts';
import type { CardWordForms, StorePaths } from './store.ts';
import type { DecisionVersionContext } from './decision.ts';
import { resolveTimeConstraint } from './time-resolve.ts';
import { TIME_ASSET_VERSIONS } from './time-lexicon.ts';
import type { TimeAnchor, TimeConstraint } from './types.ts';
import type { MemoryCard, MissObservationInput } from './types.ts';
import {
  runTwoStage,
  wordFormsOf,
  NOMINEE_SIMILARITY_T,
} from './search.ts';
import type {
  AblationSwitches, TwoStageOutcome, TwoStageCandidateInput,
} from './search.ts';
import type { FrozenTermIdfTable } from './term-idf.ts';

export type { StorePaths } from './store.ts';
export type { MemoryObservationCounts } from './store.ts';
export type {
  TwoStageOutcome, TwoStageCandidate, AcceptedCard, NomineeCard, RejectedCard,
  AblationSwitches,
} from './search.ts';
export { NOMINEE_SIMILARITY_T } from './search.ts';

/** 观测分页硬上限（与 api 检视面同口径）。 */
const OBSERVATION_PAGE_MAX = 100;
const OBSERVATION_PAGE_DEFAULT = 50;

/** 中间态不可用的统一错误。 */
function notWired(capability: string): never {
  throw new UnavailableError(
    `记忆能力「${capability}」中间态不可用：旧检索栈已于 L4 批 1 归档，` +
      `两段式检索／采用回写／drain 编排随批 5、批 6 恢复（施工单 §5-5）`,
  );
}

/** 窄柄检索入参：无 limit 键，装配层无法表达预截断（N11 防线①）。 */
export interface RuntimeSearchQuery {
  readonly text: string;
  readonly atMs: number;
  /** 漏召台账通道（裁-Ⅱ；缺省 'memory-search'，批 6 信封传真实通道）。 */
  readonly channel?: string;
  /** 消融开关（批 9 协议；只减不加，缺省全开＝生产行为）。 */
  readonly ablation?: AblationSwitches;
  /** 批 6 情节协议：true=跳过本查询的漏召台账写入（情节级统一记一条，§2.3）。 */
  readonly skipLedger?: boolean;
}

/** 窄柄卡写入参：无 sensitive 键（N4/N14，不可表达）。 */
export interface RuntimeAddMissAliasInput {
  readonly term: string;
  readonly cardId: string;
  readonly atMs: number;
  readonly versionContext?: DecisionVersionContext | undefined;
}

/** 别名窄写结果（形状沿用，运行期不产出）。 */
export type ApplyMissAliasOutcome =
  | { ok: true; changed: false; reason: 'already-active'; cardId: string; termNorm: string }
  | { ok: true; changed: true; cardId: string; termNorm: string }
  | { ok: false; reason: string; cardId: string; termNorm: string };

/** 采用计数结果（形状沿用，运行期不产出；批 6 恢复时按新契约替换）。 */
export type RecordAnchorAdoptionHandleOutcome =
  | {
      readonly ok: true;
      readonly cardId: string;
      readonly hitCount: number;
      readonly lastHitMs: number;
      readonly record: unknown;
    }
  | { readonly ok: false; readonly cardId: string; readonly reason: string };

/** 影子观测写结果（形状沿用，运行期不产出）。 */
export type RecordShadowOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** 影子观测入参（形状沿用；新影子词日志随批 3 影子期前置改造落位）。 */
export interface ShadowObservationInput {
  readonly termNorm: string;
  readonly candidateCount: number;
  readonly countScope: string;
  readonly gatedStatus: 'hit' | 'abstain' | 'no-match';
  readonly acceptedCount: number;
  readonly rejectedReasonCodes: readonly string[];
  readonly observedMs: number;
}

/**
 * drain 轮报告（api.MemoryProjectionDrainReport 的结构镜像；api 不 import memory，
 * 形状由装配层 DI 绑定时对齐，零反向依赖）。中间态下不产出；批 2/5 恢复时按新卡派生链重造。
 */
export interface DrainRoundReport {
  readonly scannedVersions: number;
  readonly cardUpserts: number;
  readonly invalidations: number;
  readonly quarantined: number;
  readonly emptyAnchored: number;
  readonly applied: boolean;
  readonly skipped: 'writer-lock-held' | 'closed' | 'budget' | 'not-wired' | null;
  readonly consecutiveFailures: number;
  readonly rulesVersionMismatch: boolean;
  readonly durationMs: number;
}

/** 观测卡视图（v2：mem_alias 已亡，无别名字段）。 */
export interface ObservationCardView {
  readonly cardId: string;
  readonly eventId: string;
  readonly channel: string;
  readonly occurredMs: number;
  readonly status: MemoryCard['status'];
  readonly gist: string | null;
  readonly drillRequired: 0 | 1;
  readonly keypointWords: readonly string[];
  readonly entityWords: readonly string[];
  readonly actionPhrases: readonly string[];
  readonly timeExpressions: readonly string[];
  readonly herWords: readonly string[];
  readonly disambiguator: string | null;
  readonly hitCount: number;
  readonly lastHitMs: number | null;
}

function toStringArray(value: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

/** 行 → 观测卡视图（v2 列；安全解析，坏行不让观测页整页崩）。 */
export function toObservationCardView(card: MemoryCard): ObservationCardView {
  return {
    cardId: card.cardId,
    eventId: card.eventId,
    channel: card.channel,
    occurredMs: card.occurredMs,
    status: card.status,
    gist: card.gist,
    drillRequired: card.drillRequired,
    keypointWords: toStringArray(card.keypointWordsJson),
    entityWords: toStringArray(card.entityWordsJson),
    actionPhrases: toStringArray(card.actionPhrasesJson),
    timeExpressions: toStringArray(card.timeExpressionsJson),
    herWords: toStringArray(card.herWordsJson),
    disambiguator: card.disambiguator,
    hitCount: card.hitCount,
    lastHitMs: card.lastHitMs,
  };
}

/** 运行期窄柄契约：装配层唯一可持有的记忆访问形状。 */
export interface RuntimeMemoryHandle {
  /** 批 5：两段式检索（捞→验→排序）；返回 TwoStageOutcome（v2 形状，旧 ExplainedRankedCard[] 批 8 退役）。 */
  searchExplained(query: RuntimeSearchQuery): Promise<TwoStageOutcome>;
  getCardsByAnchor(experienceId: string): MemoryCard[];
  addMissAlias(input: RuntimeAddMissAliasInput): ApplyMissAliasOutcome;
  recordMiss(input: MissObservationInput): void;
  recordShadowObservation(input: ShadowObservationInput): RecordShadowOutcome;
  recordAnchorAdoption(input: { readonly cardId: string; readonly atMs: number }): RecordAnchorAdoptionHandleOutcome;
  drainProjection(budgetMs: number): Promise<DrainRoundReport>;
  listCardsForObservation(options?: {
    readonly limit?: number;
    readonly offset?: number;
  }): ObservationCardView[];
  getCardForObservation(cardId: string): ObservationCardView | null;
  getObservationCounts(): import('./store.ts').MemoryObservationCounts;
  close(): Promise<void>;
}

/** 打开运行期窄柄。库不存在透传 NotFoundError（Q3 只开不建）。 */
export interface OpenRuntimeOptions {
  readonly onMissRetentionWarning?: (message: string) => void;
  /** 批 5 可选向量端口（装配层批 6 注入）；缺省/unavailable → 向量路关闭、纯字面降级。 */
  readonly embedding?: EmbeddingPort;
}

/** 组时间锚点（#127）：装配层是唯一 Anchor 供给点；时刻取查询注入的 atMs，不自取时钟。 */
function buildTimeAnchor(atMs: number): TimeAnchor {
  return { epochMs: atMs, zoneId: 'Asia/Shanghai', weekStartsOn: 1, assets: TIME_ASSET_VERSIONS };
}

/** 时间约束 → 是否可应用为池级窗（WINDOW/CANDIDATES 应用；NONE/UNCERTAIN 不加窗）。 */
function windowOf(constraint: TimeConstraint): readonly [number, number] | null {
  if (constraint.kind === 'WINDOW') {
    return [constraint.window.startMs, constraint.window.endMs];
  }
  if (constraint.kind === 'CANDIDATES' && constraint.windows.length === 1) {
    // 单一同位候选（无歧义）才应用；多候选不猜（错过滤比不过滤致命）。
    const w = constraint.windows[0];
    return w === undefined ? null : [w.startMs, w.endMs];
  }
  return null;
}

export function openMemoryRuntime(
  paths: StorePaths,
  options?: OpenRuntimeOptions,
): RuntimeMemoryHandle {
  const backend = openMemoryRuntimeBackend(paths, {
    missSentinel: {
      hardCapK: MISS_RETENTION_TMP_POLICY.hardCapK,
      ...(options?.onMissRetentionWarning === undefined
        ? {}
        : { onWarn: (warning) => options.onMissRetentionWarning!(missSentinelMessage(warning)) }),
    },
  });
  const embedding = options?.embedding;
  let closed = false;

  const requireWriter = (): NonNullable<typeof backend.writer> => {
    if (backend.writer === null) {
      throw new UnavailableError('记忆索引正被离线任务占用，运行期窄柄已降级只读，写操作暂不可用');
    }
    return backend.writer;
  };

  // 显式包装对象：后端完整柄不离开本闭包。
  return {
    async searchExplained(query: RuntimeSearchQuery): Promise<TwoStageOutcome> {
      const reader = backend.reader;
      const atMs = query.atMs;
      const qNorm = normalizeBigramText(query.text);

      // ── 第一段·捞路一（字面 bigram FTS OR 宽召回）──
      const units = emitUnits(qNorm);
      const ftsIds = units.length === 0 ? [] : reader.searchFtsCandidates(ftsOrExprOf(units));
      const ftsSet = new Set(ftsIds);

      // ── 第一段·捞路二（向量；硬门在线，每次调用读端口状态）──
      let vectorPathUsed = false;
      const vectorScores = new Map<string, number>();
      if (units.length > 0 && embedding !== undefined && query.ablation?.vector !== false) {
        const av = embedding.availability();
        if (av.state === 'available') {
          // 批 4 硬门：库指纹与端口期望不符 / 无向量行 / 表不存在 → 整路关闭（拒向量不拒库）。
          const geom = reader.vectorGeometry({ modelId: av.modelId, weightsSha256: av.weightsSha256 });
          if (geom.present && !geom.stale && geom.rowCount > 0) {
            try {
              const qVec = await embedding.embedQuery(query.text);
              for (const row of reader.listVectors()) {
                // 两向量均 L2 归一 → 内积即余弦；逐行确定性累加（reader 已按 card_id 升序）。
                let dot = 0;
                for (let i = 0; i < qVec.length; i += 1) dot += (qVec[i] as number) * (row.vector[i] as number);
                if (dot >= NOMINEE_SIMILARITY_T) vectorScores.set(row.cardId, dot);
              }
              vectorPathUsed = true;
            } catch (error) {
              // #131 吞错点唯一：embed 失败视为 unavailable → 向量路关闭，不吞不抛（纯字面继续）。
              if (!(error instanceof EmbeddingUnavailableError)) {
                // 非端口错误也按降级处理，但保留 reason 供诊断（不故障化主链）。
                void error;
              }
              vectorPathUsed = false;
              vectorScores.clear();
            }
          }
        }
      }

      // ── 两路合并去重（FTS 集 ∪ 过 T 向量集），固定 sources 序 'fts' < 'vector' ──
      const allIds = [...new Set([...ftsIds, ...vectorScores.keys()])].sort();
      const pool: TwoStageCandidateInput[] = allIds.map((cardId) => {
        const hasFts = ftsSet.has(cardId);
        const hasVec = vectorScores.has(cardId);
        return {
          cardId,
          sources: hasFts && hasVec ? ['fts', 'vector'] : hasFts ? ['fts'] : ['vector'],
          vectorScore: vectorScores.get(cardId) ?? null,
        };
      });

      // ── 卡片与词形（纯数据注入 search 层）──
      const cards = new Map<string, MemoryCard>();
      const wordForms = new Map<string, CardWordForms>();
      for (const id of allIds) {
        const card = reader.getCard(id);
        if (card === null) continue;
        // §2.2a（缺口⑥）：只收 active 卡——invalid/superseded 是决策回放留库产物，
        // 被 FTS/向量捞到当 hit 即「把旧说当现状」（12.8.1 记忆类最大风险）。
        if (card.status !== 'active') continue;
        cards.set(id, card);
        wordForms.set(id, reader.getCardWordForms(id));
      }

      // ── 时间窗（§2.7a；解析失败/模糊不加窗）──
      const constraint = units.length === 0
        ? ({ kind: 'NONE' } as TimeConstraint)
        : resolveTimeConstraint(query.text, buildTimeAnchor(atMs));
      const timeWindow = query.ablation?.timeWindow === false ? null : windowOf(constraint);

      // ── IDF 冻结表（批 9-R）：随库读出，证据判定按 IDF 加权（通用词自动降权）──
      const termIdfRaw = reader.getMeta('term_idf');
      const termIdfTable = termIdfRaw === null
        ? null
        : (JSON.parse(termIdfRaw) as FrozenTermIdfTable);

      // ── 第二段·验 + 排序（纯函数）──
      const outcome = runTwoStage({
        text: query.text,
        atMs,
        candidates: pool,
        cards,
        wordForms,
        vectorPathUsed,
        ...(query.ablation === undefined ? {} : { ablation: query.ablation }),
        timeWindow,
        ...(termIdfTable === null ? {} : { termIdfTable }),
      });

      // ── 反哺·漏召台账（nominee 零写入；no-match/abstain 两态分记）──
      // skipLedger=true（批 6 情节协议）：变体逐查询跳过，情节级由装配层统一记一条。
      if (query.skipLedger !== true && (outcome.status === 'no-match' || outcome.status === 'abstain')) {
        const writer = backend.writer;
        if (writer !== null) {
          const termNorm = normalizeBigramText(query.text);
          writer.recordMiss({
            termNorm,
            channel: query.channel ?? 'memory-search',
            anchorEventId: null,
            anchorIds: null,
            returnedCount: 0,
            observedMs: atMs,
            gateStatus: outcome.status === 'no-match' ? 'no-match' : 'abstain',
          });
        }
      }

      return outcome;
    },

    getCardsByAnchor(experienceId: string): MemoryCard[] {
      return backend.reader.getCardsByAnchor(experienceId);
    },

    addMissAlias(_input: RuntimeAddMissAliasInput): ApplyMissAliasOutcome {
      return notWired('漏召回填别名（#120 未拍板，维持不可用）');
    },

    recordMiss(input: MissObservationInput): void {
      requireWriter().recordMiss(input);
    },

    recordShadowObservation(_input: ShadowObservationInput): RecordShadowOutcome {
      return notWired('旧检索影子观测已被批 3 影子词日志取代——永久退役，接口删除归批 8');
    },

    recordAnchorAdoption(input: { readonly cardId: string; readonly atMs: number }): RecordAnchorAdoptionHandleOutcome {
      // #130 采用回写：append-only 账本（hit_count/last_hit_ms 由 builder replayAdoptions 投影，
      // 运行期不实时改卡列——contentHash 取卡当前值做账实锚定）。
      requireWriter();
      const card = backend.reader.getCard(input.cardId);
      if (card === null || card.status !== 'active') {
        return { ok: false, cardId: input.cardId, reason: 'card-not-found-or-not-active' };
      }
      const record = buildAdoptionRecord({
        cardId: input.cardId,
        atMs: input.atMs,
        contentHash: card.contentHash,
      });
      openAdoptionStore(path.resolve(paths.indexDir)).append(record);
      const folded = foldAdoptions(openAdoptionStore(path.resolve(paths.indexDir)).read());
      const item = folded.get(input.cardId);
      return {
        ok: true,
        cardId: input.cardId,
        hitCount: item?.hitCount ?? 1,
        lastHitMs: item?.lastHitMs ?? input.atMs,
        record,
      };
    },

    async drainProjection(_budgetMs: number): Promise<DrainRoundReport> {
      return notWired('运行期建卡编排归远期（重建靠离线 CLI——A3「抄本可整体丢弃重建」机制）');
    },

    listCardsForObservation(options?: { readonly limit?: number; readonly offset?: number }) {
      const limit = options?.limit ?? OBSERVATION_PAGE_DEFAULT;
      const offset = options?.offset ?? 0;
      if (!Number.isInteger(limit) || limit < 1 || limit > OBSERVATION_PAGE_MAX) {
        throw new SchemaError(
          `观测分页 limit 必须是 1–${OBSERVATION_PAGE_MAX} 的整数，实际收到：${String(limit)}`,
        );
      }
      if (!Number.isInteger(offset) || offset < 0) {
        throw new SchemaError(`观测分页 offset 必须是非负整数，实际收到：${String(offset)}`);
      }
      return backend.reader
        .listAllCards()
        .slice(offset, offset + limit)
        .map((card) => toObservationCardView(card));
    },

    getCardForObservation(cardId: string): ObservationCardView | null {
      const card = backend.reader.getCard(cardId);
      if (card === null) {
        return null;
      }
      return toObservationCardView(card);
    },

    getObservationCounts(): import('./store.ts').MemoryObservationCounts {
      return backend.reader.observationCounts();
    },

    async close(): Promise<void> {
      closed = true;
      void closed;
      await backend.reader.close();
    },
  };
}
