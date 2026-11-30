/**
 * 甲′「查询一次给齐」装配编排（宿主无关，assembly 层）。
 *
 * 职责摆正：卡＝检索投影＋状态账本，内容永远在二级真源（events）与一级真源
 * （experiences/raw-turns）。本模块只做三段信封的**投影拼装**，存储层零改动：
 *  (a) 卡段：门控检索信封里的命中卡＋链头（eventId/eventVersion/anchorIds）；
 *  (b) 二级真源速览段：第②跳 summaryByAnchor 的 ExperienceSummaryView 白名单投影；
 *  (c) 原文定位段：Pointer 定位（id 权威＋盖章 channel；shard/seq 冗余加速，A 路线经二级事件条目读口一跳取得，卡上永不抄，缺席不编造）。
 *
 * 结构墙：
 *  - 不 import memory-tools（门内核）；本模块是其下游装配，依赖方向 assembly 内单向；
 *  - 不调用第③跳 resolveRawText：默认响应零正文，RawTurnView 只经显式下钻工具返回；
 *  - 速览 DTO 与门控卡视图结构隔离（双向不可赋值，既有守卫不动）；
 *  - 未命中/异通道/脏形状一律 summary=null，不编造速览、不补造 shard/seq。
 */

import { isExperienceSummaryView } from './source-lookup.ts';
import type {
  ExperienceSummaryView,
  SourceLookupPort,
} from './source-lookup.ts';
import type { EventPointerMeta } from '../contract/event.ts';
import type { EnvelopeVerdict, MemorySearchEnvelope, ResultCard } from './index.ts';

/** 原文定位段（第③跳入口）：只给定位，不带正文；shard/seq 唯一来源＝二级事件条目指针（A 路线），缺席不编造。 */
export interface OverviewPointerLocator {
  /** 权威定位：经历/条目 id（与卡面 anchorIds 同值）。 */
  readonly id: string;
  /** 盖章通道（装配链路内部值，模型侧工具 schema 不含 channel 键）。 */
  readonly channel: string;
  /** 冗余加速分片 'YYYY-MM'；来自事件条目指针，条目缺失/锚点未匹配时缺席。 */
  readonly shard?: string;
  /** 冗余加速行号；来自事件条目指针，条目缺失/锚点未匹配时缺席。 */
  readonly seq?: number;
}

/** 单锚点三段中的后两段：速览（②跳）＋定位（③跳入口）。 */
export interface OverviewAnchorSegment {
  readonly anchorId: string;
  /** 第②跳速览；未命中/异通道/端口缺席/脏形状时为 null（不编造）。 */
  readonly summary: ExperienceSummaryView | null;
  readonly locator: OverviewPointerLocator;
}

/** 命中卡段：卡面链头＋该卡各锚点的速览/定位段。 */
export interface OverviewCardSegment {
  readonly cardId: string;
  /** 链头：卡 → events 事件条目回溯键。 */
  readonly eventId: string;
  readonly eventVersion: number;
  /** 链中段：卡 → 经历锚点（anchor_json 投影）。 */
  readonly anchorIds: readonly string[];
  readonly gist: string | null;
  readonly drillRequired: boolean;
  readonly evidenceWords: readonly string[];
  readonly evidenceSources: readonly string[];
  readonly timeLabel: string;
  readonly anchorSegments: readonly OverviewAnchorSegment[];
}

/** 一次给齐三段信封（甲′）；不含任何原文行/正文片段。 */
export interface MemoryOverviewEnvelope {
  readonly verdict: EnvelopeVerdict;
  readonly trace_id: string;
  readonly channel: string;
  readonly cards: readonly OverviewCardSegment[];
}

/**
 * 把门控检索信封拼装成一次给齐三段信封。
 *
 * @param envelope 门控检索门返回的既有信封（第①跳结果，零重排）。
 * @param lookup   L6 注入的只读下钻端口；null ＝ 通道二未接线，全部速览段置 null。
 *
 * 编排顺序：检索门拿卡 → 取卡上锚点地址 → 第②跳拿速览 → 拼定位段；
 * 第③跳 resolveRawText 不在本路径上，默认响应不回原文。
 */
export async function composeMemoryOverview(
  envelope: MemorySearchEnvelope,
  lookup: SourceLookupPort | null,
): Promise<MemoryOverviewEnvelope> {
  const cards: OverviewCardSegment[] = [];

  for (const result of envelope.payload.results) {
    // A 路线：事件条目指针元数据按 eventId 一跳取得（每卡一次）；端口缺席/条目缺失
    // → 空映射，定位段 shard/seq 缺席，不 fallback 猜值。物理定位唯一来源＝二级条目，卡上不抄。
    const pointerByAnchor = new Map<string, EventPointerMeta>();
    if (lookup !== null) {
      const record = await lookup.eventPointers(result.eventId);
      if (record !== null) {
        for (const pointer of record.pointers) {
          pointerByAnchor.set(pointer.id, pointer);
        }
      }
    }

    const anchorSegments: OverviewAnchorSegment[] = [];
    for (const anchorId of result.anchorIds) {
      let summary: ExperienceSummaryView | null = null;
      if (lookup !== null) {
        const view = await lookup.summaryByAnchor(anchorId);
        // 键集守卫：脏形状/异通道（端口返 null）一律收 null，污染 DTO 不出装配面。
        summary = view !== null && isExperienceSummaryView(view) ? view : null;
      }
      const meta = pointerByAnchor.get(anchorId);
      anchorSegments.push({
        anchorId,
        summary,
        locator: {
          id: anchorId,
          channel: envelope.channel,
          ...(meta?.shard === undefined ? {} : { shard: meta.shard }),
          ...(meta?.seq === undefined ? {} : { seq: meta.seq }),
        },
      });
    }
    cards.push(projectOverviewCard(result, anchorSegments));
  }

  return {
    verdict: envelope.verdict,
    trace_id: envelope.trace_id,
    channel: envelope.channel,
    cards,
  };
}

/** ResultCard → 概览卡段（白名单投影；quoteEvidence 属 D-1 乙线，不进本编排面）。 */
function projectOverviewCard(
  result: ResultCard,
  anchorSegments: readonly OverviewAnchorSegment[],
): OverviewCardSegment {
  return {
    cardId: result.cardId,
    eventId: result.eventId,
    eventVersion: result.eventVersion,
    anchorIds: result.anchorIds,
    gist: result.gist,
    drillRequired: result.drillRequired,
    evidenceWords: [...result.evidenceWords],
    evidenceSources: [...result.evidenceSources],
    timeLabel: result.timeLabel,
    anchorSegments,
  };
}
