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
import { MISS_RETENTION_TMP_POLICY } from './miss-retention.ts';
import { missSentinelMessage } from './miss-sentinel.ts';
import { openMemoryRuntimeBackend } from './store.ts';
import type { StorePaths } from './store.ts';
import type { DecisionVersionContext } from './decision.ts';
import type { ExplainedRankedCard, MemoryCard, MissObservationInput } from './types.ts';

export type { StorePaths } from './store.ts';
export type { MemoryObservationCounts } from './store.ts';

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

/** 观测卡视图（v2：无 aliases 权威表，别名项恒空）。 */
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
  readonly aliases: readonly AliasView[];
  readonly hitCount: number;
  readonly lastHitMs: number | null;
}

/** 观测面别名项（v2 恒空数组，保留形状供观测台零改动）。 */
export interface AliasView {
  readonly term: string;
  readonly source: string;
  readonly sensitive: 0 | 1;
  readonly status: string;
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
    aliases: [],
    hitCount: card.hitCount,
    lastHitMs: card.lastHitMs,
  };
}

/** 运行期窄柄契约：装配层唯一可持有的记忆访问形状。 */
export interface RuntimeMemoryHandle {
  searchExplained(query: RuntimeSearchQuery): Promise<ExplainedRankedCard[]>;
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
export function openMemoryRuntime(
  paths: StorePaths,
  options?: { readonly onMissRetentionWarning?: (message: string) => void },
): RuntimeMemoryHandle {
  const backend = openMemoryRuntimeBackend(paths, {
    missSentinel: {
      hardCapK: MISS_RETENTION_TMP_POLICY.hardCapK,
      ...(options?.onMissRetentionWarning === undefined
        ? {}
        : { onWarn: (warning) => options.onMissRetentionWarning!(missSentinelMessage(warning)) }),
    },
  });
  let closed = false;

  const requireWriter = (): NonNullable<typeof backend.writer> => {
    if (backend.writer === null) {
      throw new UnavailableError('记忆索引正被离线任务占用，运行期窄柄已降级只读，写操作暂不可用');
    }
    return backend.writer;
  };

  // 显式包装对象：后端完整柄不离开本闭包。
  return {
    async searchExplained(_query: RuntimeSearchQuery): Promise<ExplainedRankedCard[]> {
      return notWired('两段式检索');
    },

    getCardsByAnchor(experienceId: string): MemoryCard[] {
      return backend.reader.getCardsByAnchor(experienceId);
    },

    addMissAlias(_input: RuntimeAddMissAliasInput): ApplyMissAliasOutcome {
      return notWired('漏召回填别名（#120 二期，批 6）');
    },

    recordMiss(input: MissObservationInput): void {
      requireWriter().recordMiss(input);
    },

    recordShadowObservation(_input: ShadowObservationInput): RecordShadowOutcome {
      return notWired('旧检索影子观测（批 3 影子词日志取代）');
    },

    recordAnchorAdoption(_input: { readonly cardId: string; readonly atMs: number }): RecordAnchorAdoptionHandleOutcome {
      return notWired('采用计数实时回写（#130，批 6）');
    },

    async drainProjection(_budgetMs: number): Promise<DrainRoundReport> {
      return notWired('drain 建卡编排（批 2/5 重造）');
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
