/**
 * 封存卷回放器 —— 探针逐条重放的**执行器＋事实记录器**（轨道 3 回放器施工单＋接口锚点补充）。
 *
 * 定位铁律（施工单 §0/§5）：
 *  - **不产生判据、不计算四态**：只把"检索返回了什么"逐条记成事实行，裁决留给四态引擎（批 9 适配）；
 *  - 因此本模块**不 import four-state.ts／预注册判据常量**，行内**无任何"命中/正确"语义字段**（R3/R4）；
 *  - 探针逐条串行、顺序固定；无 Date.now／Math.random／网络；同封存卷＋同适配器＋同 atMs 逐字节可复现（R1）。
 *
 * 缝先行架构（接口锚点补充 §一，主控授权）：
 *  - 主体只依赖 `SearchAdapter` 与 `ReplayOutcome`；批 5 到位后**只换适配器实现，主体零改动**；
 *  - `ReplayOutcome` ＝批 5 `TwoStageOutcome` 的**结构子集**（补充单 §2.6b 逐字），批 5 真实 Outcome
 *    到位后按字段映射（形状一致则近似恒等）；
 *  - `MockSearchAdapter`＝红测与缝先行开发用（确定性 canned，R1 逐字节）；`RuntimeSearchAdapter`＝
 *    批 5 后启用的真适配器（当前为可编译骨架：调用真 `searchExplained`，未接线时 fail-loud）。
 *
 * 事实行形状＝施工单 §2.3 逐字（13 键；`probeId` 按补充单 §三-3 勘误为构造器原名 `probeRef`）。
 */

import { IntegrityError, UnavailableError } from '../../core/errors.ts';
import type { EmbeddingPort } from '../embedding-port.ts';
import { openMemoryRuntime } from '../runtime.ts';
import type { RuntimeMemoryHandle, StorePaths } from '../runtime.ts';

// ── 适配器缝（补充单 §一 架构定值）───────────────────────────────────────────

/** 消融开关：只减不加，缺省全开＝生产行为（批 5 §2.6a）。`false` 表示关闭该源。 */
export type ReplayAblation = Readonly<Record<string, boolean>>;

/** 适配器检索入参（补充单 §一逐字；对应批 5 §2.6a 的 RuntimeSearchQuery 子集）。 */
export interface SearchAdapterQuery {
  readonly text: string;
  readonly atMs: number;
  readonly channel: string;
  readonly ablation?: ReplayAblation;
}

/**
 * 回放器对检索的唯一依赖面。批 5 到位前由 Mock 实现，到位后由 Runtime 实现替换——
 * 主体（探针遍历/结果行/文件输出/holdout 分区）对此零感知。
 */
export interface SearchAdapter {
  search(query: SearchAdapterQuery): Promise<ReplayOutcome>;
}

// ── 出参事实形状（批 5 TwoStageOutcome 结构子集，§2.6b 逐字）──────────────────

/** 已提交卡（批 5 AcceptedCard 的 cardId 投影；`card` 全量对象不进事实行——零正文纪律）。 */
export interface ReplayAcceptedCard {
  readonly cardId: string;
  readonly evidenceWords: readonly string[];
  readonly vectorScore: number | null;
}

/** 提名卡（未提交、留观测；批 5 NomineeCard 的 cardId 投影）。 */
export interface ReplayNomineeCard {
  readonly cardId: string;
  readonly vectorScore: number;
}

/** 被拒卡（只记卡与理由码，不记卡面）。 */
export interface ReplayRejectedCard {
  readonly cardId: string;
  readonly reasons: readonly string[];
}

/** 批 5 `TwoStageOutcome` 的结构子集（回放器消费面；其余字段不采集）。 */
export interface ReplayOutcome {
  readonly status: 'hit' | 'nominee' | 'abstain' | 'no-match';
  readonly reason: 'empty-query' | 'no-candidates' | 'all-rejected' | null;
  readonly accepted: readonly ReplayAcceptedCard[];
  readonly nominees: readonly ReplayNomineeCard[];
  readonly rejected: readonly ReplayRejectedCard[];
  readonly candidateTotal: number;
  readonly vectorPathUsed: boolean;
  readonly ablationApplied: readonly string[];
  /**
   * 时间窗是否生效（null＝未生效）。
   * 批 5 Outcome 当前未携带该字段（补充单 §2.6b 无此项），v1 恒 null——字段保留以钉死行形状，
   * 批 5 若加法携带则直映，不在此处臆造。
   */
  readonly timeWindowApplied?: number | null;
}

// ── 封存卷探针（构造器实际产出，补充单 §三 裁定：kind 三态、probeRef 原名）────

/** 探针 kind：保留构造器原值三态，回放器不改写上游事实（补充单 §三-1）。 */
export type ReplayProbeKind = 'gold' | 'unanswerable' | 'noise';

/** 回放器消费的探针字段子集（构造器 `SealedExamProbe` 的只读投影）。 */
export interface ReplayProbe {
  readonly probeRef: string;
  readonly kind: ReplayProbeKind;
  readonly query: string;
  readonly goldCardId: string | null;
}

// ── 事实记录行（施工单 §2.3 逐字，13 键）────────────────────────────────────

/**
 * 探针级事实行。字段全部来自探针声明＋`ReplayOutcome` 直映：
 * **没有"命中与否/是否正确"的判定字段**，只有事实（R3 执法）。
 */
export interface ReplayFactRow {
  readonly probeRef: string;
  readonly probeKind: ReplayProbeKind;
  readonly query: string;
  readonly atMs: number;
  readonly goldCards: readonly string[];
  readonly accepted: readonly ReplayAcceptedCard[];
  readonly nominees: readonly ReplayNomineeCard[];
  readonly rejectedCount: number;
  readonly candidateTotal: number;
  readonly vectorPathUsed: boolean;
  readonly timeWindowApplied: number | null;
  readonly ablationApplied: readonly string[];
  readonly status: ReplayOutcome['status'];
}

/** 行键序（钉死序列化顺序；与 §2.3 定义同序）。 */
export const REPLAY_FACT_KEYS = [
  'probeRef',
  'probeKind',
  'query',
  'atMs',
  'goldCards',
  'accepted',
  'nominees',
  'rejectedCount',
  'candidateTotal',
  'vectorPathUsed',
  'timeWindowApplied',
  'ablationApplied',
  'status',
] as const;

/** 探针契约校验：kind 越域或必填缺失即 fail-loud（不改写、不猜测）。 */
export function assertReplayProbe(probe: ReplayProbe): void {
  if (probe.probeRef === '') {
    throw new IntegrityError('封存卷探针缺 probeRef');
  }
  if (probe.kind !== 'gold' && probe.kind !== 'unanswerable' && probe.kind !== 'noise') {
    throw new IntegrityError(`探针 ${probe.probeRef} 的 kind「${String(probe.kind)}」越域（gold/unanswerable/noise）`);
  }
  if (typeof probe.query !== 'string') {
    throw new IntegrityError(`探针 ${probe.probeRef} 的 query 非字符串`);
  }
  if (probe.kind === 'gold' && probe.goldCardId === null) {
    throw new IntegrityError(`金标探针 ${probe.probeRef} 缺 goldCardId`);
  }
}

/** 单条事实行组装：只做形状直映，不做任何判据性加工。 */
export function buildFactRow(probe: ReplayProbe, outcome: ReplayOutcome, atMs: number): ReplayFactRow {
  assertReplayProbe(probe);
  return {
    probeRef: probe.probeRef,
    probeKind: probe.kind,
    query: probe.query,
    atMs,
    goldCards: probe.goldCardId === null ? [] : [probe.goldCardId],
    accepted: outcome.accepted.map((card) => ({
      cardId: card.cardId,
      evidenceWords: [...card.evidenceWords],
      vectorScore: card.vectorScore,
    })),
    nominees: outcome.nominees.map((card) => ({ cardId: card.cardId, vectorScore: card.vectorScore })),
    rejectedCount: outcome.rejected.length,
    candidateTotal: outcome.candidateTotal,
    vectorPathUsed: outcome.vectorPathUsed,
    timeWindowApplied: outcome.timeWindowApplied ?? null,
    ablationApplied: [...outcome.ablationApplied],
    status: outcome.status,
  };
}

// ── 回放编排（纯编排：串行、保序、零副作用）────────────────────────────────

export interface ReplayRunOptions {
  readonly probes: readonly ReplayProbe[];
  readonly adapter: SearchAdapter;
  readonly atMs: number;
  /** 回放专用通道名（施工单裁-Ⅱ：'sealed-replay'）。 */
  readonly channel?: string;
  readonly ablation?: ReplayAblation;
}

/** 逐探针重放：顺序固定、串行 await；每探针恰一行、零遗漏零重复。 */
export async function replayProbes(options: ReplayRunOptions): Promise<ReplayFactRow[]> {
  const channel = options.channel ?? 'sealed-replay';
  const rows: ReplayFactRow[] = [];
  for (const probe of options.probes) {
    assertReplayProbe(probe);
    const outcome = await options.adapter.search({
      text: probe.query,
      atMs: options.atMs,
      channel,
      ...(options.ablation === undefined ? {} : { ablation: options.ablation }),
    });
    rows.push(buildFactRow(probe, outcome, options.atMs));
  }
  return rows;
}

/** 事实行 → JSONL（键序由 buildFactRow 的对象字面量顺序固定）。 */
export function rowsToJsonl(rows: readonly ReplayFactRow[]): string {
  return rows.length === 0 ? '' : `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

// ── MockSearchAdapter（红测与缝先行开发；确定性 canned）────────────────────

/** FNV-1a 32 位（确定性、零依赖；仅用于 mock 结果分流，不参与任何判据）。 */
function stableHash(text: string): number {
  let hash = 0x811c9dc5;
  for (const ch of text) {
    hash ^= ch.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** 被关闭的源清单（`false` 项，字典序——确定性显影）。 */
export function closedSources(ablation: ReplayAblation | undefined): readonly string[] {
  if (ablation === undefined) {
    return [];
  }
  return Object.keys(ablation)
    .filter((key) => ablation[key] === false)
    .sort();
}

/**
 * 确定性 mock 检索器：
 *  - 空查询 → `no-match`/`empty-query`（与生产编排的空查询语义一致，事实照记）；
 *  - 其余 → 恒定 `hit`，accepted 一条、nominees 一条（`vector=off` 时 nominees 清空且 vectorPathUsed=false）；
 *  - 卡 id 由查询文本哈希派生，同输入同输出（R1 逐字节）。
 * 仅用于红测与缝先行冒烟，**不得**用于任何成绩判定（完工报告与 charter 双注明）。
 */
export class MockSearchAdapter implements SearchAdapter {
  /** 调用留痕（红测断言消融透传/通道/atMs 用；只读拷贝）。 */
  readonly calls: SearchAdapterQuery[] = [];

  async search(query: SearchAdapterQuery): Promise<ReplayOutcome> {
    this.calls.push({
      text: query.text,
      atMs: query.atMs,
      channel: query.channel,
      ...(query.ablation === undefined ? {} : { ablation: { ...query.ablation } }),
    });
    const ablationApplied = closedSources(query.ablation);
    if (query.text.trim() === '') {
      return {
        status: 'no-match',
        reason: 'empty-query',
        accepted: [],
        nominees: [],
        rejected: [],
        candidateTotal: 0,
        vectorPathUsed: false,
        ablationApplied,
        timeWindowApplied: null,
      };
    }
    const vectorOn = query.ablation?.vector !== false;
    const suffix = stableHash(query.text).toString(36);
    const head = Array.from(query.text).slice(0, 3).join('');
    return {
      status: 'hit',
      reason: null,
      accepted: [
        {
          cardId: `mock:acc:${suffix}`,
          evidenceWords: [head],
          vectorScore: vectorOn ? 0.5 : null,
        },
      ],
      nominees: vectorOn ? [{ cardId: `mock:nom:${suffix}`, vectorScore: 0.42 }] : [],
      rejected: [{ cardId: `mock:rej:${suffix}`, reasons: ['below-threshold'] }],
      candidateTotal: vectorOn ? 3 : 2,
      vectorPathUsed: vectorOn,
      ablationApplied,
      timeWindowApplied: null,
    };
  }
}

// ── RuntimeSearchAdapter（批 5 到位后启用；当前为可编译骨架）────────────────

/** 批 5 §2.6a 的检索入参（本地镜像；批 5 推送后与 RuntimeSearchQuery 一致）。 */
interface Batch5SearchQuery {
  readonly text: string;
  readonly atMs: number;
  readonly channel?: string;
  readonly ablation?: Record<string, boolean>;
}

/** 批 5 §2.6b 的 AcceptedCard（只取回放器需要的键）。 */
interface Batch5AcceptedLike {
  readonly card: { readonly cardId: string };
  readonly evidenceWords?: readonly string[];
  readonly vectorScore?: number | null;
}

interface Batch5NomineeLike {
  readonly card: { readonly cardId: string };
  readonly vectorScore: number;
}

interface Batch5RejectedLike {
  readonly cardId: string;
  readonly reasons?: readonly string[];
}

/**
 * 批 5 真实 Outcome 的形状守卫＋映射。
 *
 * 形状不符（例如批 5 未接线、或字段改名）→ fail-loud，绝不静默返空：
 * 静默返空会让回放产出"看似成功的全弃召"事实集，比直接失败更危险。
 */
export function mapBatch5Outcome(raw: unknown): ReplayOutcome {
  const record = raw as Partial<{
    status: unknown;
    reason: unknown;
    accepted: unknown;
    nominees: unknown;
    rejected: unknown;
    candidateTotal: unknown;
    vectorPathUsed: unknown;
    ablationApplied: unknown;
    /** 批 5 Outcome 的实际字段名（§2.6b 抽取时漏项，ZCode 终验修正）：[startMs, endMs] | null。 */
    timeWindow: unknown;
    timeWindowApplied: unknown;
  }>;
  const status = record.status;
  const validStatus = status === 'hit' || status === 'nominee' || status === 'abstain' || status === 'no-match';
  if (!validStatus || !Array.isArray(record.accepted) || !Array.isArray(record.nominees)) {
    throw new UnavailableError(
      '批 5 未接线：searchExplained 返回形状不含 TwoStageOutcome 字段（status/accepted/nominees）——' +
        '回放器 RuntimeSearchAdapter 为骨架，R8 真冒烟待批 5 推送后启用（补充单 §四）',
    );
  }
  const accepted = (record.accepted as readonly Batch5AcceptedLike[]).map((item) => ({
    cardId: item.card.cardId,
    evidenceWords: item.evidenceWords ?? [],
    vectorScore: item.vectorScore ?? null,
  }));
  const nominees = (record.nominees as readonly Batch5NomineeLike[]).map((item) => ({
    cardId: item.card.cardId,
    vectorScore: item.vectorScore,
  }));
  const rejectedRaw = Array.isArray(record.rejected) ? (record.rejected as readonly Batch5RejectedLike[]) : [];
  const rejected = rejectedRaw.map((item) => ({ cardId: item.cardId, reasons: item.reasons ?? [] }));
  const reason = record.reason;
  const validReason =
    reason === null || reason === 'empty-query' || reason === 'no-candidates' || reason === 'all-rejected';
  return {
    status,
    reason: validReason ? reason : null,
    accepted,
    nominees,
    rejected,
    candidateTotal: typeof record.candidateTotal === 'number' ? record.candidateTotal : accepted.length + nominees.length,
    vectorPathUsed: record.vectorPathUsed === true,
    ablationApplied: Array.isArray(record.ablationApplied)
      ? (record.ablationApplied as readonly unknown[]).filter((item): item is string => typeof item === 'string')
      : [],
    timeWindowApplied: typeof record.timeWindowApplied === 'number'
      ? record.timeWindowApplied
      : Array.isArray(record.timeWindow) && typeof record.timeWindow[0] === 'number'
        ? (record.timeWindow[0] as number)
        : null,
  };
}

/**
 * 真适配器：包一层 `openMemoryRuntime(...).searchExplained` 生产同构调用。
 *
 * 批 5 前的两处缝（均为施工单预判的批 5 加法面，非额外前置）：
 *  1. `openMemoryRuntime` 的 options 尚无 `embedding` 键 → 以结构化断言透传；
 *  2. `searchExplained` 尚为旧签名（返回 ExplainedRankedCard[] 且 notWired）→ 按批 5 §2.6a 形状调用，
 *     返回经 `mapBatch5Outcome` 守卫映射。
 * 批 5 推送后这两处断言自然收敛为零（类型对齐即编译期取直）。
 */
export class RuntimeSearchAdapter implements SearchAdapter {
  private readonly handle: RuntimeMemoryHandle;

  private constructor(handle: RuntimeMemoryHandle) {
    this.handle = handle;
  }

  /** 打开检索柄（paths.indexDir 应指向回放副本，真实库由调用方负责隔离）。 */
  static open(paths: StorePaths, options?: { readonly embedding?: EmbeddingPort }): RuntimeSearchAdapter {
    const handle = openMemoryRuntime(
      paths,
      // 批 5 加法面：options.embedding（补充单 §2.6c）。批 5 前该键被忽略，行为＝无端口。
      options as unknown as { readonly onMissRetentionWarning?: (message: string) => void },
    );
    return new RuntimeSearchAdapter(handle);
  }

  async search(query: SearchAdapterQuery): Promise<ReplayOutcome> {
    const invoke = this.handle.searchExplained as unknown as (
      q: Batch5SearchQuery,
    ) => Promise<unknown>;
    const raw = await invoke.call(this.handle, {
      text: query.text,
      atMs: query.atMs,
      channel: query.channel,
      ...(query.ablation === undefined ? {} : { ablation: { ...query.ablation } }),
    });
    return mapBatch5Outcome(raw);
  }

  async close(): Promise<void> {
    await this.handle.close();
  }
}
