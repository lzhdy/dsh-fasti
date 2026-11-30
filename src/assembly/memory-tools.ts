/**
 * 宿主无关记忆工具集内核（第二层 v0.3 §7/§8，WP4a；#114 拆除绕门支路后的唯一检索入口）。
 *
 * 这是四工具的**可离线测试纯内核**：不 import node:fs/node:sqlite、不持任何文件句柄，
 * 窄柄、影子落点、时钟全部经构造参数注入；真机 cordis/dsh-llm 注册（WP4b）只包薄壳。
 *
 * 三态灰度（v0.3 §8.1，#114 E.4.1 拆除后口径）：
 *  - off：接线层（wireMemoryTools）根本不注册工具，生产环境无任何 gatedSearch 调用路径；
 *    内核仍保留 fail-closed 兜底——若被离线直接构造并调用，抛 UnavailableError 而非返回候选；
 *  - shadow：注册工具以获得真实查询流量，但对外恒定返回形状定死的 observing 空信封
 *    （status='observing'、cards=[]、serialMap=空 Map，见设计正本 7.2），内部完整空跑一次
 *    门做对照，写一条无原文观测到注入影子落点；门或影子落点的任何异常都被隔离，绝不阻断主链路；
 *    窄柄未就绪（handle=null）时同样回 observing 空信封，只是不写观测、不抛错；
 *  - on：唯一召回路径走窄柄 + 布尔门；生产别名写仅在此态生效，off/shadow 的卡写返回 deferred。
 *
 * N14：对外 DTO 只投影安全字段（cardId/序号/锚点/线索/门原因），绝不回显 sensitive、
 * 内部别名列名、contentHash 或原始查询文本。
 * 时钟：atMs 只取注入的 now()，本文件不出现 Date.now()/Math.random()，线上行为可离线复现。
 */

import { NotFoundError, UnavailableError } from '../core/errors.ts';
import { normalizeLexicalText } from '../memory/lexical.ts';
import { resolveSerials } from '../memory/serial.ts';
import { runGatedSearch, toEnvelope, MAX_EPISODE_VARIANTS } from './index.ts';
import type { MemorySearchEnvelope, EpisodeSummary, EpisodeInput } from './index.ts';
import type { TwoStageOutcome } from '../memory/search.ts';
import type {
  CountScope,
  GatedStatus,
  MemoryCard,
  MissGateStatus,
  SerialMap,
} from '../memory/types.ts';
import type { RuntimeMemoryHandle, RuntimeSearchQuery } from '../memory/runtime.ts';
import { attachQuotes } from '../memory/quote-evidence.ts';
import type { QuoteEvidence, QuoteSelectorPort } from '../memory/quote-evidence.ts';

/** 功能开关三态（默认 off 由宿主配置决定，内核不内置默认值以外的状态分支）。 */
export type MemoryGateMode = 'off' | 'shadow' | 'on';

/**
 * 影子事实（内存态，传给注入落点）：带**已规范化**词面 termNorm 而非原始查询，
 * 以及客观计数/口径/原因码/时刻，无正文。装配层不计算哈希——term_hash 由 memory 侧窄原语内部计算。
 * 落点契约（N16）：实现方**不得持久化 termNorm 或原始查询**，只能用于内部 sha256 后丢弃。
 *
 * 注（#114 E.4.2 更名已落）：candidateCount 恒为门过滤前全集（outcome.candidateCount），
 * countScope 恒为 'gated-full'；被 limit 截断的旧计数来源已随旧路一并拆除，不再存在。
 */
export interface ShadowFact {
  readonly termNorm: string;
  readonly candidateCount: number;
  readonly countScope: CountScope;
  readonly gatedStatus: GatedStatus;
  readonly acceptedCount: number;
  readonly rejectedReasonCodes: readonly string[];
  readonly atMs: number;
}

/** 影子落点端口（WP4b 绑定窄柄 recordShadowObservation；其 JSONL 落 memory-shadow，termNorm 不落盘）。 */
export interface ShadowSink {
  record(fact: ShadowFact): void;
}

/**
 * 对外安全卡视图（N14：白名单挑字段，无 sensitive/内部列/原文查询）。
 *
 * 批 8 保留：供 source-lookup-port.test.ts 的「源查 DTO 与门控卡视图结构隔离」负向守卫使用。
 * slot/slots 内联形状（原 GatedSlotTag/GatedViewSlots 已随批 8 退役），结构同形零语义变化。
 */
export interface GatedCardView {
  readonly cardId: string;
  readonly serial: number;
  readonly anchorIds: readonly string[];
  readonly keypointWords: readonly string[];
  readonly gateReasons: readonly string[];
  readonly occurredMs: number;
  readonly timeLabel: string;
  readonly strength: number;
  readonly hitCount: number;
  readonly slot?: 'marked' | 'ranked' | 'explore';
}

/** 工具统一返回形状（旧 DTO，批 8 保留供结构隔离守卫；生产信封为 MemorySearchEnvelope）。 */
export interface GatedSearchView {
  readonly status: GatedStatus | 'observing';
  readonly cards: readonly GatedCardView[];
  readonly candidateTotal: number;
  readonly reason?: string;
  readonly serialMap: SerialMap;
  readonly slots?: {
    readonly marked: number; readonly ranked: number; readonly explore: number;
    readonly exploreWanted: number; readonly exploreFilled: number;
  };
}

/**
 * #130 第③跳原文下钻采用记账视图（桥接层在 rawText 成功后、情节去重外调用）：
 *  - off/shadow：恒 deferred 零写入（与 addMissAlias 同一套门未开口径）；
 *  - on：锚点经窄柄反查 active 卡，逐张走采用窄写；映不回卡＝matchedCards 0 的 ok 空结果，
 *    不报错、不计数（她读到了原文但那不是库里的记忆，阅读主链路永不被记账打断）；
 *  - 窄写结构化拒绝（card-not-found/card-not-active）逐卡分区透传，不连坐同锚点其它卡。
 */
export type AnchorAdoptionView =
  | { readonly deferred: true; readonly mode: MemoryGateMode; readonly reason: 'gate-not-on'; readonly anchorId: string }
  | {
      readonly ok: true;
      readonly anchorId: string;
      readonly atMs: number;
      readonly matchedCards: number;
      readonly adopted: ReadonlyArray<{ readonly cardId: string; readonly hitCount: number; readonly lastHitMs: number }>;
      readonly rejected: ReadonlyArray<{ readonly cardId: string; readonly reason: string }>;
    };

/** 卡写回包：不回显 sensitive；门未开时为 deferred（生产未写）。 */
export type AddMissAliasView =
  | { readonly ok: true; readonly changed: boolean; readonly cardId: string; readonly termNorm: string }
  | { readonly ok: false; readonly reason: string; readonly cardId: string; readonly termNorm: string }
  | { readonly deferred: true; readonly mode: MemoryGateMode; readonly reason: 'gate-not-on' };

/** 序号解析结果：只返回经严格反查的 cardId，真源内容下钻走只读 sourceLookupPort（E.4.1）。 */
export interface ResolvedPointers {
  readonly cardIds: readonly string[];
}

/** 卡级提名确认结果（批 7 裁-C）：adopted 恒 true，contentHash 为账实锚定的卡内容摘要。 */
export interface ConfirmNomineeResult {
  readonly adopted: true;
  readonly cardId: string;
  readonly contentHash: string;
}

export interface MemoryTools {
  /** 批 6：新信封 v2（含 verdict/payload/evidence/diagnostics）；入参加变体情节协议。 */
  gatedSearch(input: EpisodeInput): Promise<MemorySearchEnvelope>;
  getCardsByAnchor(experienceId: string): MemoryCard[];
  resolvePointer(input: { serials: readonly number[]; serialMap: SerialMap }): ResolvedPointers;
  addMissAlias(input: { term: string; cardId: string }): AddMissAliasView;
  /** #130 第③跳采用记账：入参只有锚点 id（无查询词/指针/原文），模式门在内核收口。 */
  recordAnchorAdoption(input: { anchorId: string }): AnchorAdoptionView;
  /**
   * 卡级提名确认（批 7 裁-C）：serial→cardId 由桥翻译，本方法只认卡。
   * 内部＝窄柄 `recordAnchorAdoption({cardId, atMs})`（#130 采用一笔，append-only 账本），
   * 返回账实锚定的 contentHash。非 on 态抛 UnavailableError（写类动作不静默 deferred）。
   */
  confirmNominee(input: { readonly cardId: string; readonly atMs: number }): Promise<ConfirmNomineeResult>;
}

export interface CreateMemoryToolsDeps {
  readonly mode: MemoryGateMode;
  /** 注入时钟（毫秒）；内核不直接读系统时钟。 */
  readonly now: () => number;
  /** 运行期窄柄；索引库未就绪时为 null（门工具显式不可用，shadow 回空信封、off 兜底抛错）。 */
  readonly handle: RuntimeMemoryHandle | null;
  readonly sink: ShadowSink;
  /**
   * 落空台账通道名（#115 附录 E.5）：L6 复用 plugin 已校验的 config.channel 原样注入，
   * 内核不内置任何通道字面量；recordMiss 落账 channel 逐字透传该值。
   */
  readonly missChannel: string;
  /**
   * D-1 引句选择端口；缺省（undefined）= 特性未接线，信封零增量。
   * 显式 null 或端口降级 → 证据缺席，仅 diagnostics 记位；nominee/rejected 不回挂。
   */
  readonly quoteSelector?: QuoteSelectorPort | null;
}

function parseStringArray(json: string): readonly string[] {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? (parsed as string[]) : [];
}

/** 变体规范化去重（预注册 §3.2 M-3）：NFKC 同规约，原查询恒第一顺位，同形变体剔除。 */
export function normalizeVariants(
  text: string,
  variants: readonly string[] | undefined,
): { readonly queries: readonly string[]; readonly truncated: boolean; readonly variantCount: number } {
  if (variants === undefined || variants.length === 0) {
    return { queries: [text], truncated: false, variantCount: 0 };
  }
  // 裁-A：截断前 5＋显影（不拒绝）。
  const capped = variants.filter((_, i) => i < MAX_EPISODE_VARIANTS);
  const truncated = variants.length > MAX_EPISODE_VARIANTS;
  const seen = new Set<string>([normalizeLexicalText(text)]);
  const queries: string[] = [text]; // 原查询恒第一顺位，不被变体替换。
  for (const v of capped) {
    const norm = normalizeLexicalText(v);
    if (norm === '' || seen.has(norm)) continue;
    seen.add(norm);
    queries.push(v);
  }
  return { queries, truncated, variantCount: capped.length };
}

/** 情节级候选合并（预注册 §3.2 M-3）：hit 并集证据合并、nominee 同卡取最高分、rejected 计数。 */
function mergeOutcomes(
  base: TwoStageOutcome,
  next: TwoStageOutcome,
): TwoStageOutcome {
  const acceptedMap = new Map(base.accepted.map((a) => [a.card.cardId, a]));
  for (const a of next.accepted) {
    const prev = acceptedMap.get(a.card.cardId);
    if (prev === undefined) {
      acceptedMap.set(a.card.cardId, a);
    } else {
      acceptedMap.set(a.card.cardId, {
        ...prev,
        evidenceWords: [...new Set([...prev.evidenceWords, ...a.evidenceWords])],
        evidenceSources: [...new Set([...prev.evidenceSources, ...a.evidenceSources])],
      });
    }
  }
  const nomineeMap = new Map(base.nominees.map((n) => [n.card.cardId, n]));
  for (const n of next.nominees) {
    const prev = nomineeMap.get(n.card.cardId);
    if (prev === undefined || n.vectorScore > prev.vectorScore) nomineeMap.set(n.card.cardId, n);
  }
  const candidatesMap = new Map(base.candidates.map((c) => [c.cardId, c]));
  for (const c of next.candidates) {
    const prev = candidatesMap.get(c.cardId);
    if (prev === undefined) {
      candidatesMap.set(c.cardId, c);
    } else {
      candidatesMap.set(c.cardId, {
        ...prev,
        sources: [...new Set([...prev.sources, ...c.sources])].sort() as ('fts' | 'vector')[],
      });
    }
  }
  const accepted = [...acceptedMap.values()].sort((a, b) =>
    a.card.cardId < b.card.cardId ? -1 : a.card.cardId > b.card.cardId ? 1 : 0,
  );
  const nominees = [...nomineeMap.values()].sort((a, b) =>
    b.vectorScore !== a.vectorScore
      ? b.vectorScore - a.vectorScore
      : a.card.cardId < b.card.cardId ? -1 : a.card.cardId > b.card.cardId ? 1 : 0,
  );
  const rejected = [...base.rejected, ...next.rejected];
  const candidates = [...candidatesMap.values()].sort((a, b) =>
    a.cardId < b.cardId ? -1 : a.cardId > b.cardId ? 1 : 0,
  );
  const status = accepted.length > 0 ? 'hit' : nominees.length > 0 ? 'nominee'
    : rejected.length > 0 ? 'abstain' : 'no-match';
  return {
    status,
    reason: status === 'abstain' ? 'all-rejected' : status === 'no-match' ? 'no-candidates' : null,
    candidates,
    accepted,
    nominees,
    rejected,
    candidateTotal: candidates.length,
    vectorPathUsed: base.vectorPathUsed || next.vectorPathUsed,
    ablationApplied: base.ablationApplied,
    timeWindow: base.timeWindow,
  };
}

/**
 * shadow 态对外空信封（7.2 形状定死）：observing + 空卡 + 空序号表；
 * 不携带 source 键或任何候选，reason 留空。门档位不写进工具 description（#153），模型只凭信封判读。
 */
function observingView(atMs: number, channel: string): MemorySearchEnvelope {
  // shadow 对外空信封：status='observing'（旧纪律，批 7 宿主侧隐形），新信封字段全在场且空。
  return {
    verdict: 'empty_no_match',
    summary: '影子态：不对外返回候选。',
    as_of: new Date(atMs + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00'),
    queryInterpretation: '影子态回显省略。',
    payload: {
      results: [], nominees: [], truncated: false, hasMore: false, total: 0,
      candidateTotal: 0, nomineesNotTruncated: true,
    },
    evidence: { vectorGeometryConsistent: false, ftsCandidates: 0, timeWindowApplied: false, ledger: 'recorded' },
    next_step: { action: 'stop', hint: '影子态无召回结果。' },
    trace_id: `tr_${atMs.toString(36)}_shadow`,
    channel,
  };
}

/**
 * 影子对照：跑一次与 on 态**同参**的门（含 limit），落一条无原文观测。
 * 传 limit 是口径要求：acceptedCount 必须与真实 on 响应一致（limit 只截断 accepted，
 * candidateCount 恒为门过滤前全集）；不传会让影子系统性高报过门数（S4 因果对照）。
 * 任何异常就地吞掉——影子是旁路，失败只意味着少一条观测，绝不影响主链路。
 *
 * #121 影子观测端口（只写口 observeShadowOnce；离线题库回放 / 网页监控的正式入口，非模型可见工具）：
 *  - 与 `deps.mode` 解耦：off/shadow/on 下被显式调用都会旁路写一条观测，但绝不建卡、
 *    不写 mem_miss、不返回召回结果，也不存在任何自动触发，线上对话路径零变化；
 *  - `atMs` 必填且由调用方给定（回放时间线），函数体不读 `deps.now`/系统时钟；
 *  - 窄柄缺失（handle=null）直接返回，不侧建任何文件。
 */
export async function observeShadowOnce(
  deps: CreateMemoryToolsDeps,
  text: string,
  atMs: number,
  limit?: number,
): Promise<void> {
  if (deps.handle === null) {
    return;
  }
  try {
    const query: RuntimeSearchQuery = { text, atMs };
    const { outcome } = await runGatedSearch(deps.handle, query, limit);
    // 只传规范化词面；哈希与落盘归 memory 侧窄原语，装配层不持有哈希口径、也不接触文件系统。
    const fact: ShadowFact = {
      termNorm: normalizeLexicalText(text),
      // 口径：捞路候选全集（candidateTotal；信封 results 截断不影响）。
      candidateCount: outcome.candidateTotal,
      countScope: 'gated-full',
      // 旧 ShadowFact 的 GatedStatus 联合：两段式 status 映射（abstain 保持，nominee→no-match 形态）。
      gatedStatus: outcome.status === 'abstain' ? 'abstain' : outcome.status === 'no-match' ? 'no-match' : 'hit',
      acceptedCount: outcome.accepted.length,
      rejectedReasonCodes: outcome.rejected.flatMap((r) => [...r.reasons]),
      atMs,
    };
    deps.sink.record(fact);
  } catch {
    // 失败隔离：刻意不重抛、不静默伪造数据；宿主若需可观测性由其 sink 实现自行记录。
  }
}

/**
 * #115 附录 E.5 落空台账编排钩子（调用方已判定 outcome 为 abstain／no-match，仅 on 态可达）：
 * 归一化词面非空时，经窄柄 recordMiss 留一笔客观案底。
 *  - 空查询（normalizeLexicalText 归一为空串，reason='empty-query'）不登记，空词永不落库；
 *  - 入参恰白名单六字段：anchors v1 恒 null（#116 窗口接线前的登记缺口）、returnedCount 恒 0；
 *  - append-only 不去重，同词连续两次落空各记一行（编排层不压重，幂等口径由落盘层测试承接）；
 *  - 本函数内的 try/catch 是 miss 台账**唯一**的冒泡抑制点：只读降级等失败只入案底，
 *    绝不阻断 gatedSearch 对话主链路（R7）；除此之外不得再吞错。
 */
function recordMissOrSwallow(
  handle: RuntimeMemoryHandle,
  missChannel: string,
  text: string,
  atMs: number,
  gateStatus: MissGateStatus,
): void {
  const termNorm = normalizeLexicalText(text);
  if (termNorm === '') {
    return;
  }
  try {
    handle.recordMiss({
      termNorm,
      channel: missChannel,
      anchorEventId: null,
      anchorIds: null,
      returnedCount: 0,
      observedMs: atMs,
      gateStatus,
    });
  } catch {
    // 落空台账是旁路案底：刻意不重抛，门控视图照常返回；宿主侧可观测性由窄柄实现自行记录。
  }
}

export function createMemoryTools(deps: CreateMemoryToolsDeps): MemoryTools {
  const requireHandle = (): RuntimeMemoryHandle => {
    if (deps.handle === null) {
      throw new UnavailableError('记忆索引未就绪：门控检索工具暂不可用');
    }
    return deps.handle;
  };

  // #130 情节级采用去重集：同情节同锚点至多 +1（§2.3 P7）；每次 gatedSearch 整体清空。
  // 桥接层 adapters 也有同款去重集（本批不碰 adapters），此处为 assembly 内核自证口径。
  let countedAnchors = new Set<string>();

  return {
    async gatedSearch(input: EpisodeInput): Promise<MemorySearchEnvelope> {
      const atMs = deps.now();
      const channel = input.channel ?? deps.missChannel;

      // off 态工具在接线层即不注册；内核兜底 fail-closed，绝不构造任何候选返回。
      if (deps.mode === 'off') {
        throw new UnavailableError('记忆门处于 off 态：门控检索工具不接线，无召回结果可用');
      }

      // shadow：对外恒定 observing 空信封；内部空跑分流门并旁路写观测（窄柄缺失则只回空信封）。
      if (deps.mode === 'shadow') {
        await observeShadowOnce(deps, input.text, atMs, input.limit);
        return observingView(atMs, channel);
      }

      // on：门控检索是唯一召回路径；开启新情节 → 采用去重集清空。
      const handle = requireHandle();
      countedAnchors = new Set();
      const normalized = normalizeVariants(input.text, input.variants);
      const episodeBase: { variantCount: number; variantsTruncated: boolean } | undefined =
        input.variants === undefined
          ? undefined
          : { variantCount: normalized.variantCount, variantsTruncated: normalized.truncated };

      // 变体逐个检索；除最后一个外均 skipLedger（情节级统一记一条，M-3）。
      let merged: TwoStageOutcome | null = null;
      const failedVariants: string[] = [];
      let ftsCandidates = 0;
      let vectorPathUsed = false;
      for (const [i, q] of normalized.queries.entries()) {
        const skipLedger = normalized.queries.length > 1 && i < normalized.queries.length - 1;
        const { outcome } = await runGatedSearch(handle, {
          text: q, atMs, channel,
          skipLedger,
          ...(input.ablation === undefined ? {} : { ablation: input.ablation }),
        }, input.limit);
        if (outcome.accepted.length === 0) failedVariants.push(q);
        ftsCandidates += outcome.candidates.filter((c) => c.sources.includes('fts')).length;
        vectorPathUsed = vectorPathUsed || outcome.vectorPathUsed;
        merged = merged === null ? outcome : mergeOutcomes(merged, outcome);
      }
      const outcome = merged as TwoStageOutcome;

      // D-1 引句证据：仅对已判定 hit 的卡面附加；端口未注入（undefined）= 特性未接线，
      // 信封零增量；显式注入后无论可用/降级，证据只挂在 accepted 卡上。
      let quoteEvidenceByCard: ReadonlyMap<string, QuoteEvidence> | undefined;
      let quoteRerankUnavailable: boolean | undefined;
      let quoteRejectedByVerification: number | undefined;
      if (deps.quoteSelector !== undefined) {
        const acceptedFaces = outcome.accepted.map((a) => ({
          cardId: a.card.cardId,
          keypointWordsJson: a.card.keypointWordsJson,
        }));
        const quoteResult = await attachQuotes(input.text, acceptedFaces, deps.quoteSelector ?? null);
        quoteEvidenceByCard = quoteResult.evidenceByCard;
        quoteRerankUnavailable = quoteResult.telemetry.quoteRerankUnavailable ? true : undefined;
        quoteRejectedByVerification = quoteResult.telemetry.quoteRejectedByVerification > 0
          ? quoteResult.telemetry.quoteRejectedByVerification
          : undefined;
      }

      // 情节级一次 miss（终态 no-match/abstain；nominee/hit 不记）。
      // 单查询（无变体）时 runtime 已记，此处不重复——只多变体情节统一记一条。
      if (episodeBase !== undefined && (outcome.status === 'no-match' || outcome.status === 'abstain')) {
        recordMissOrSwallow(handle, deps.missChannel, input.text, atMs, outcome.status);
      }
      const episode: EpisodeSummary | undefined = episodeBase === undefined
        ? undefined
        : { ...episodeBase, failedVariants };

      const finalEnvelope = toEnvelope({
        outcome: { ...outcome, vectorPathUsed },
        text: input.text,
        atMs,
        channel,
        vectorPathReason: vectorPathUsed ? null : '向量路不可用（端口缺失/指纹过期/依赖不可用），本次按纯字面执行',
        ftsCandidates,
        ledger: episode === undefined ? 'recorded' : 'skipped-episode',
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(episode === undefined ? {} : { episode }),
        ...(quoteEvidenceByCard === undefined ? {} : { quoteEvidenceByCard }),
        ...(quoteRerankUnavailable === undefined ? {} : { quoteRerankUnavailable }),
        ...(quoteRejectedByVerification === undefined ? {} : { quoteRejectedByVerification }),
      });
      return finalEnvelope;
    },

    getCardsByAnchor(experienceId: string): MemoryCard[] {
      return requireHandle().getCardsByAnchor(experienceId);
    },

    resolvePointer(input: { serials: readonly number[]; serialMap: SerialMap }): ResolvedPointers {
      // 复用 serial.ts 严格解析：坏序号抛 MemorySerialReferenceError，禁止猜测/顶替。
      return { cardIds: resolveSerials(input.serialMap, input.serials) };
    },

    addMissAlias(input: { term: string; cardId: string }): AddMissAliasView {
      if (deps.mode !== 'on') {
        return { deferred: true, mode: deps.mode, reason: 'gate-not-on' };
      }
      const outcome = requireHandle().addMissAlias({
        term: input.term,
        cardId: input.cardId,
        atMs: deps.now(),
      });
      if (outcome.ok) {
        return { ok: true, changed: outcome.changed, cardId: outcome.cardId, termNorm: outcome.termNorm };
      }
      return { ok: false, reason: outcome.reason, cardId: outcome.cardId, termNorm: outcome.termNorm };
    },

    recordAnchorAdoption(input: { anchorId: string }): AnchorAdoptionView {
      // 模式门与 addMissAlias 同构：非 on 零写入 deferred，不触窄柄（shadow/off 不阻阅读由桥接层保证）。
      if (deps.mode !== 'on') {
        return { deferred: true, mode: deps.mode, reason: 'gate-not-on', anchorId: input.anchorId };
      }
      const handle = requireHandle();
      const atMs = deps.now();
      // 情节级去重：同情节同锚点至多 +1（§2.3 P7）；重复调用返回 matchedCards=0 空结果。
      if (countedAnchors.has(input.anchorId)) {
        return { ok: true, anchorId: input.anchorId, atMs, matchedCards: 0, adopted: [], rejected: [] };
      }
      countedAnchors.add(input.anchorId);
      // 读柄只回 active 卡（store 侧 SQL 已定 status='active'）；映不回任何卡即零张可计数。
      const cards = handle.getCardsByAnchor(input.anchorId);
      const adopted: Array<{ cardId: string; hitCount: number; lastHitMs: number }> = [];
      const rejected: Array<{ cardId: string; reason: string }> = [];
      for (const card of cards) {
        const outcome = handle.recordAnchorAdoption({ cardId: card.cardId, atMs });
        if (outcome.ok) {
          adopted.push({ cardId: outcome.cardId, hitCount: outcome.hitCount, lastHitMs: outcome.lastHitMs });
        } else {
          rejected.push({ cardId: outcome.cardId, reason: outcome.reason });
        }
      }
      return { ok: true, anchorId: input.anchorId, atMs, matchedCards: cards.length, adopted, rejected };
    },

    async confirmNominee(input: { readonly cardId: string; readonly atMs: number }): Promise<ConfirmNomineeResult> {
      // 确认是写类动作：非 on 态显式失败（不静默 deferred——桥必须让模型看到"没写成"）。
      if (deps.mode !== 'on') {
        throw new UnavailableError(`记忆门未开启（mode=${deps.mode}）：提名确认只在 on 态可写`);
      }
      const outcome = requireHandle().recordAnchorAdoption({ cardId: input.cardId, atMs: input.atMs });
      if (!outcome.ok) {
        throw new NotFoundError(`卡 ${input.cardId} 不存在或非 active：${outcome.reason}`);
      }
      // 账实锚定：content_hash 取采用瞬间的卡内容摘要（AdoptionRecord.content_hash，四字段封闭契约）。
      const record = outcome.record as { readonly content_hash?: unknown };
      const contentHash = typeof record.content_hash === 'string' ? record.content_hash : '';
      if (contentHash === '') {
        throw new UnavailableError('采用账本行缺 content_hash，账实锚定失败');
      }
      return { adopted: true, cardId: outcome.cardId, contentHash };
    },
  };
}
