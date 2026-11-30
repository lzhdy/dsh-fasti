/**
 * WP4b DSH 真机工具注册薄壳（全仓唯一 import @deepseek-ai/dsh-tools 的运行时模块）。
 *
 * 薄壳不含任何记忆业务逻辑，只做宿主特定的形状映射与状态持有：
 *  1. 用 defineTool 把宿主无关的四方法 MemoryTools 包成 DSH 工具定义，并追加通道二回查两件套
 *     与批 7 提名确认工具（共八个工具；字符串输出 + text 渲染，规避复杂对象 schema，模型侧只看 JSON 文本信封）；
 *  2. 会话级私有 serialMap：模型只传回序号，序号表不落库、不跨会话，每次新检索整体替换，
 *     失效即 fail-closed（serial-stale）要求重新检索，绝不猜测序号；
 *  3. 内核错误经 classifyHostMemoryError 翻译成稳定安全码，不回传堆栈/内部路径；
 *  4. getCardsByAnchor 结果逐张过 N14 白名单投影。
 *
 * 依赖方向：本模块 → assembly（宿主无关）→ memory；绝不反向 import memory/*，
 * 以满足 M6 实时链路墙与 WP4b 宿主包边界门。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';

import {
  classifyHostMemoryError,
  openAssembledMemoryTools,
  projectCardForHost,
} from '../../assembly/host-tool-runtime.ts';
import type { AssembledMemoryRuntime, MemorySearchEnvelope } from '../../assembly/host-tool-runtime.ts';
import type { MemoryGateMode } from '../../assembly/memory-tools.ts';
import { NotFoundError } from '../../core/errors.ts';
import {
  isExperienceSummaryView,
  type SourceLookupPort,
} from '../../assembly/source-lookup.ts';
import { composeMemoryOverview } from '../../assembly/overview.ts';

/** 八个模型可见记忆工具的注册名（snake_case，统一前缀避免与宿主/其它插件撞名）。 */
export const MEMORY_TOOL_NAMES = {
  gatedSearch: 'fasti_memory_search',
  cardsByAnchor: 'fasti_memory_cards_by_anchor',
  resolvePointer: 'fasti_memory_resolve_pointer',
  addMissAlias: 'fasti_memory_add_alias',
  confirmNominee: 'fasti_memory_confirm_nominee',
  experienceSummary: 'fasti_memory_experience_summary',
  rawText: 'fasti_memory_raw_text',
  overview: 'fasti_memory_overview',
} as const;

/** 薄壳所需的最小工具注册面（ctx.tools 的结构化子集，便于离线假实现测试）。 */
export interface DshToolRegistry {
  register(definition: ToolDefinition): () => void;
}

/** 绑到装配运行面的记忆投影第七法端口；窄柄不可用时为 null。 */
export type MemoryProjectionPort = AssembledMemoryRuntime['memoryProjection'];

export interface DshMemoryBridge {
  /** 八个 defineTool 产物（通道一四件套 + 通道二两件套 + 提名确认），供 ctx.tools.register 逐个注册。 */
  readonly definitions: readonly ToolDefinition[];
  /** 记忆投影第七法端口（DI 绑定，供门面装配后置挂接）；窄柄不可用时为 null。 */
  readonly memoryProjection: MemoryProjectionPort;
  /** 关闭底层窄柄（幂等）。 */
  dispose(): Promise<void>;
}

export interface OpenDshMemoryBridgeInput {
  readonly indexDir: string;
  /**
   * 事件真源数据根（#122）：透传给装配面，供第七法 drain 只读折叠真源建卡。
   * 缺省 drain 为真实空轮；离线回放/纯观测只读索引时可不传。
   */
  readonly dataRoot?: string;
  readonly mode: MemoryGateMode;
  /**
   * L6 注入的通道名（#115 E.5）：取自 plugin 已校验的 config.channel，桥接层不内置默认值；
   * 模型侧工具 schema 不含 channel 键，该值只在装配链路内部向落空台账盖章。
   */
  readonly channel: string;
  readonly now?: () => number;
  /**
   * L6 注入的只读下钻端口（#114 E.4.1）。 additive 可选：通道二工具消费接线前缺省为 null；
   * 绑定后随装配运行面一同生命周期管理，不持额外资源。
   */
  readonly sourceLookup?: SourceLookupPort;
  /** #117 哨兵告警出口（宿主日志）；缺省则只在快照里可查、不出日志。 */
  readonly onMissRetentionWarning?: (message: string) => void;
  /** 宿主日志出口（批 7：提名确认的 atMs/trace_id 留痕）；缺省静默。 */
  readonly log?: (message: string) => void;
}

/** 统一成功信封（canonical 为字符串，output.schema=string）。 */
function envelopeOk(data: unknown): string {
  return JSON.stringify({ ok: true, data });
}

/** 统一失败信封：仅稳定码 + 固定安全文案。 */
function envelopeFail(code: string, message: string): string {
  return JSON.stringify({ ok: false, error: { code, message } });
}

/**
 * #130 第③跳采用记账注记（additive 挂在 rawText 成功信封 data 上，不改动原文信封任何既有键）：
 *  - ok：本检索情节首次下钻已记账，带映卡/计成/拒绝张数，不含查询词/原文/内容哈希；
 *  - deferred：shadow/off 门未开，零写入；
 *  - ok:false 隔离失败：记账侧任何异常都不阻断阅读，对外只给稳定码，不泄堆栈/内部路径。
 * 同情节翻页或重复下钻不重复挂注记（去重由 countedAnchors 情节集保证）。
 */
type RawTextAdoptionNote =
  | { readonly ok: true; readonly matchedCards: number; readonly adoptedCount: number; readonly rejectedCount: number }
  | { readonly ok: false; readonly reason: 'adoption-failed-isolated' }
  | { readonly deferred: true; readonly mode: MemoryGateMode; readonly reason: 'gate-not-on' };

// ── 批 7：序号表 v2 与模型侧信封投影（纯函数，桥只做协议翻译）────────────────

/**
 * 会话级序号表 v2：信封 `payload.results`＋`payload.nominees` 的 cardId **统一连续编号**
 * （她一把序号尺管两类卡；nominee 与 hit 同表）。cardId 永不出桥（12.1.3/T1）。
 */
export interface SessionSerialTableV2 {
  readonly serialToCardId: ReadonlyMap<number, string>;
  readonly cardIdToSerial: ReadonlyMap<string, number>;
  /** 提名卡序号集（呈现隔离用，不参与编号规则）。 */
  readonly nomineeSerials: ReadonlySet<number>;
}

export function buildSerialTableV2(envelope: MemorySearchEnvelope): SessionSerialTableV2 {
  const serialToCardId = new Map<number, string>();
  const cardIdToSerial = new Map<string, number>();
  const nomineeSerials = new Set<number>();
  let serial = 0;
  const assign = (cardId: string): number => {
    const existing = cardIdToSerial.get(cardId);
    if (existing !== undefined) return existing;
    serial += 1;
    serialToCardId.set(serial, cardId);
    cardIdToSerial.set(cardId, serial);
    return serial;
  };
  for (const card of envelope.payload.results) assign(card.cardId);
  for (const nominee of envelope.payload.nominees) nomineeSerials.add(assign(nominee.cardId));
  return { serialToCardId, cardIdToSerial, nomineeSerials };
}

/**
 * 信封 v2 → 模型可见白名单投影（§2.1-4）：
 *  - 结果列表统一形状（命中在前、提名在后），提名卡携 `nominee: true` 结构标志隔离；
 *  - 零 cardId、零查询原文、零内部列名；
 *  - `status` 保留批 6 兼容字段（shadow 态 observing 空信封行为与批 6 一致，L6）。
 *
 * 提名卡的 `evidenceWords` 取 `evidenceHint`、`evidenceSources` 取 ['vector']、`timeLabel` 空串、
 * `herMarked=false`——提名卡本无字面证据与时间标签，此处只做形状对齐，不臆造内容。
 */
export function presentEnvelope(
  envelope: MemorySearchEnvelope,
  table: SessionSerialTableV2,
): Record<string, unknown> {
  const results = [
    ...envelope.payload.results.map((card) => ({
      serial: table.cardIdToSerial.get(card.cardId) ?? 0,
      gist: card.gist,
      drillRequired: card.drillRequired,
      evidenceWords: [...card.evidenceWords],
      evidenceSources: [...card.evidenceSources],
      timeLabel: card.timeLabel,
      herMarked: card.herMarked,
      nominee: false,
    })),
    ...envelope.payload.nominees.map((nominee) => ({
      serial: table.cardIdToSerial.get(nominee.cardId) ?? 0,
      gist: nominee.gist,
      drillRequired: nominee.drillRequired,
      evidenceWords: [...nominee.evidenceHint],
      evidenceSources: ['vector'],
      timeLabel: '',
      herMarked: false,
      nominee: true,
    })),
  ];
  return {
    verdict: envelope.verdict,
    summary: envelope.summary,
    as_of: envelope.as_of,
    queryInterpretation: envelope.queryInterpretation,
    next_step: envelope.next_step,
    results,
    truncated: envelope.payload.truncated,
    hasMore: envelope.payload.hasMore,
    total: envelope.payload.total,
    candidateTotal: envelope.payload.candidateTotal,
    ...(envelope.episode === undefined ? {} : { episode: envelope.episode }),
    // 12.4(3)：降级透明——桥层不吞诊断。
    ...(envelope.diagnostics === undefined ? {} : { diagnostics: envelope.diagnostics }),
  };
}

/** 桥接装配上下文（宿主形态无关；node 侧同构镜像同一口径）。 */
export interface MemoryBridgeContext {
  /** L6 通道名（只用于落空台账/原文回查盖章，模型不可见）。 */
  readonly channel: string;
  readonly sourceLookup?: SourceLookupPort;
  readonly now?: () => number;
  /** 宿主日志出口（确认留痕用；缺省静默）。 */
  readonly log?: (message: string) => void;
}

/**
 * 用**已打开的装配运行面**构造八个 DSH 工具定义（纯翻译层）。
 *
 * 拆出本函数的目的：桥的职责是协议翻译与生命周期管理，测试应替身装配面而非重造索引库；
 * 生产路径 openDshMemoryBridge 只负责打开 runtime 再委托本函数（公开签名不变）。
 */
export function assembleDshMemoryTools(
  runtime: AssembledMemoryRuntime,
  context: MemoryBridgeContext,
): DshMemoryBridge {
  const now = context.now ?? (() => Date.now());
  const log = context.log;

  // 会话级私有序号表 v2：仅短期闭包持有，不 JSON 化、不落库、不跨会话；每次 gatedSearch 整体替换。
  let serialTable: SessionSerialTableV2 | null = null;
  /** 最近一次信封 trace_id（确认工具的留痕关联键；M6：不落查询原文）。 */
  let lastTraceId: string | null = null;
  // #130 本检索情节已计数锚点集：与序号表同生命周期，每次 gatedSearch 整体清空。
  // 她对同一锚点翻页/重复下钻只算一次采用；新检索情节开始后同锚点可再计一次（真运气与真重复都靠它收口）。
  let countedAnchors = new Set<string>();

  const gatedSearch = defineTool({
    name: MEMORY_TOOL_NAMES.gatedSearch,
    // 描述只讲模式无关的稳定能力（#153）：门档位（on/shadow/off）是内部机制，不写进给模型的话术；
    // 是否有候选以实际信封为准，描述里自称“不可用”会让模型在 on 态也放弃调用。
    // 12.7.2 shadow 呈现隐形：是否把 shadow 态暴露给她由宿主配置决定，桥不额外加话术。
    description:
      'Search long-term memory with a keyword or phrase under the correctness gate. '
      + 'You may pass several paraphrases of the same question in `variants` (up to 5; extras are dropped). '
      + 'Every candidate carries a private serial number; pass serials to the resolve tool to pin card ids. '
      + 'Cards flagged `nominee: true` are semantically close but unconfirmed: verify them with the confirm tool '
      + 'before treating them as settled results. `evidenceSources` tells where each evidence word came from '
      + '(keypoint/entity/action/time/her). `drillRequired: true` means the card is only an index hint and the '
      + 'original text must be drilled before relying on details.',
    parameters: {
      text: { type: 'string', required: true, description: 'Search keyword or phrase.' },
      variants: {
        type: 'array',
        description: 'Optional: up to 5 alternative phrasings of the same question, searched in one episode.',
        items: { type: 'string' },
      },
      limit: { type: 'number', description: 'Optional maximum number of result cards.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      try {
        const rawVariants = args.variants;
        if (rawVariants !== undefined && (!Array.isArray(rawVariants) || rawVariants.some((v) => typeof v !== 'string'))) {
          return envelopeFail('schema', 'variants must be an array of strings.');
        }
        const envelope = await runtime.tools.gatedSearch({
          text: String(args.text),
          ...(rawVariants === undefined ? {} : { variants: rawVariants as string[] }),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        });
        // 每次检索整体替换私有序号表，旧序号立即失效；#130 同步开启新检索情节，采用去重集清空。
        serialTable = buildSerialTableV2(envelope);
        lastTraceId = envelope.trace_id;
        countedAnchors = new Set();
        return envelopeOk(presentEnvelope(envelope, serialTable));
      } catch (error) {
        const kind = classifyHostMemoryError(error);
        return envelopeFail(kind.code, kind.message);
      }
    },
  });

  const cardsByAnchor = defineTool({
    name: MEMORY_TOOL_NAMES.cardsByAnchor,
    description:
      'Fetch the safe detail view of memory cards anchored to one experience id. Only whitelisted display fields are returned; internal aliases and sensitive terms are never exposed.',
    parameters: {
      experienceId: { type: 'string', required: true, description: 'The experience/anchor id to look up.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      try {
        const cards = runtime.tools.getCardsByAnchor(String(args.experienceId));
        const safe: unknown = cards.map(projectCardForHost);
        return envelopeOk(safe);
      } catch (error) {
        const kind = classifyHostMemoryError(error);
        return envelopeFail(kind.code, kind.message);
      }
    },
  });

  const resolvePointer = defineTool({
    name: MEMORY_TOOL_NAMES.resolvePointer,
    description:
      'Resolve private serial numbers from the latest search result into stable card ids. Serial numbers are per-request and expire after any new search; a stale serial means you must search again.',
    parameters: {
      serials: {
        type: 'array',
        required: true,
        description: 'Private serial numbers returned by the most recent search.',
        items: { type: 'integer' },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      if (serialTable === null) {
        return envelopeFail(
          'serial-context-missing',
          'No candidate list in this session yet. Call the search tool first, then resolve the serials it returns.',
        );
      }
      try {
        const resolved = runtime.tools.resolvePointer({
          serials: args.serials,
          // 序号表 v2 的 serial→cardId 即 SerialMap 形状（ReadonlyMap<number,string>）。
          serialMap: serialTable.serialToCardId,
        });
        return envelopeOk({ cardIds: [...resolved.cardIds] });
      } catch (error) {
        const kind = classifyHostMemoryError(error);
        return envelopeFail(kind.code, kind.message);
      }
    },
  });

  const addMissAlias = defineTool({
    name: MEMORY_TOOL_NAMES.addMissAlias,
    description:
      'Record a missed alias term for an existing card when the search failed to surface it. Only effective when the gate mode is on; otherwise the request is deferred and changes nothing.',
    parameters: {
      term: { type: 'string', required: true, description: 'The alias term that missed.' },
      cardId: { type: 'string', required: true, description: 'The target card id.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      try {
        const view = runtime.tools.addMissAlias({ term: String(args.term), cardId: String(args.cardId) });
        return envelopeOk(view);
      } catch (error) {
        const kind = classifyHostMemoryError(error);
        return envelopeFail(kind.code, kind.message);
      }
    },
  });

  // ── 批 7 裁-C：提名确认（serial→cardId 由桥翻译；assembly 只认卡）──────────

  const confirmNominee = defineTool({
    name: MEMORY_TOOL_NAMES.confirmNominee,
    description:
      'Confirm one card flagged `nominee: true` from the latest search result. Confirmation records exactly one '
      + 'adoption entry for that card (nothing else is written) and returns the ledger-anchored content hash. '
      + 'Pass the private serial of the nominee; card ids are never accepted or returned. If the serial is stale, '
      + 'search again first. Not calling this tool simply means "not confirmed" — no deny action exists.',
    parameters: {
      serial: {
        type: 'integer',
        required: true,
        description: 'Serial of the nominee card from the most recent search result.',
      },
      text: {
        type: 'string',
        description: 'Optional original query, kept only as an audit trace reference (never echoed back).',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      if (serialTable === null) {
        return envelopeFail(
          'serial-context-missing',
          'No candidate list in this session yet. Call the search tool first, then confirm one of its nominee serials.',
        );
      }
      const serial = typeof args.serial === 'number' ? args.serial : Number(args.serial);
      if (!Number.isInteger(serial)) {
        return envelopeFail('schema', 'serial must be an integer.');
      }
      const cardId = serialTable.serialToCardId.get(serial);
      if (cardId === undefined) {
        // 伪造/过期序号：fail-loud（12.5.5），绝不猜测或顶替。
        return envelopeFail(
          'serial-stale',
          'That serial is not in the latest search result. Search again and confirm using the new serial; do not guess.',
        );
      }
      const atMs = now();
      try {
        const confirmed = await runtime.tools.confirmNominee({ cardId, atMs });
        // trace 关联（§2.3）：atMs＋trace_id 进宿主日志；查询原文不进日志（M6 零正文）。
        log?.(`nominee-confirm serial=${serial} atMs=${atMs} trace=${lastTraceId ?? '-'} contentHash=${confirmed.contentHash}`);
        return envelopeOk({
          verdict: 'changed',
          changes: { serial, nominee: true, confirmed: true },
          // append 后账实锚定：contentHash 取采用瞬间的卡内容摘要（不是内部 id、不是原文）。
          evidence: {
            ledger: 'adoption',
            contentHash: confirmed.contentHash,
            atMs,
            ...(lastTraceId === null ? {} : { trace_id: lastTraceId }),
          },
          next_step: { action: 'drill', hint: 'Confirmed. Use the same serial with the resolve tool if you need the original text.' },
        });
      } catch (error) {
        if (error instanceof NotFoundError) {
          return envelopeFail('not-found', 'That card no longer exists or is inactive. Search again before confirming.');
        }
        const kind = classifyHostMemoryError(error);
        return envelopeFail(kind.code, kind.message);
      }
    },
  });

  // ── #115 通道二回查两件套：只读、fail-closed；schema 不暴露 channel，通道一律盖注入值 ──

  const experienceSummary = defineTool({
    name: MEMORY_TOOL_NAMES.experienceSummary,
    description:
      '通道二回查（第②跳）：按经历 id 读取定案经历摘要 DTO（固定白名单键集）。'
      + '仅用于通道二回查时核对锚点元信息，不返回卡片候选、别名或原文正文；端口未注入时返回 unavailable。',
    parameters: {
      experienceId: { type: 'string', required: true, description: 'The experience/anchor id to summarize.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
        if (context.sourceLookup === undefined) {
        return envelopeFail('unavailable', '通道二回查端口未注入，经历摘要当前不可用。');
      }
      try {
        const summary = await context.sourceLookup.summaryByAnchor(String(args.experienceId));
        if (summary === null) {
          // 查无此经历（含异通道按未找到处理的 fail-closed 情形）与成功显式分形，避免模型误读空成功。
          return envelopeFail('not-found', '该经历 id 不存在或在本通道不可见，请核对 id 或重新检索。');
        }
        if (!isExperienceSummaryView(summary)) {
          // 键集守卫：多键/缺键/脏形状一律拒收，污染 DTO 不出桥，失败信封不夹带数据。
          return envelopeFail('internal', '经历摘要返回形状校验失败，请改用普通检索。');
        }
        return envelopeOk(summary);
      } catch (error) {
        const kind = classifyHostMemoryError(error);
        return envelopeFail(kind.code, kind.message);
      }
    },
  });

  const rawText = defineTool({
    name: MEMORY_TOOL_NAMES.rawText,
    description:
      '通道二回查（第③跳）：按 Pointer（id/shard/seq；seq 为整数行号或 [起点, 上界] 闭区间）读取原文行，'
      + '返回带截断光标的信封。charOffset 是行内偏移，恒作用于本次解析结果的首行。'
      + '注意信封里的 nextSeq/nextCharOffset 不是工具参数名，续取时必须做参数映射：'
      + 'truncated=true 且 midRow=false 时，把信封的 nextSeq 作为下一次调用的 seq，并保留原区间上界组成 seq 区间；'
      + 'midRow=true 表示截断落在单行内部，下一次调用把信封的 nextSeq 作为下一次调用的 seq、'
      + '把 nextCharOffset 作为下一次调用的 charOffset 传入，从该行行内继续取。'
      + '模型侧不传 channel，通道由宿主盖章；端口未注入时返回 unavailable。',
    parameters: {
      id: { type: 'string', required: true, description: '权威条目 id。' },
      shard: { type: 'string', description: "冗余加速分片 'YYYY-MM'，可省略。" },
      seq: {
        required: true,
        description: '行号整数（从 0 起）或闭区间 [起点, 上界] 两整数数组。',
        oneOf: [
          { type: 'integer' },
          { type: 'array', items: { type: 'integer' } },
        ],
      },
      charOffset: {
        type: 'integer',
        description: '可选行内偏移（非负整数），仅 midRow 续取时传入，作用于本次解析结果的首行。',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      if (context.sourceLookup === undefined) {
        return envelopeFail('unavailable', '通道二回查端口未注入，原文回查当前不可用。');
      }
      // 显式白名单挑键：模型私传的 channel/未知键在构造 Pointer 时天然剥离，
      // 执行体永远只收到 L6 盖章通道（不依赖宿主框架的额外参数过滤）。
      const record = (args ?? {}) as Record<string, unknown>;

      // fail-closed 形状闸：键存在但形状非法时稳定码拒绝，禁止"悄悄不带这个键"式静默降级
      //（否则 charOffset:-5 会被当成从头读、坏 seq 会被当成无 seq，模型只会原地打转）。
      const isNonNegativeInteger = (value: unknown): boolean =>
        typeof value === 'number' && Number.isInteger(value) && value >= 0;
      if (record.charOffset !== undefined && !isNonNegativeInteger(record.charOffset)) {
        return envelopeFail('schema', 'charOffset 必须是非负整数；非法参数不做静默降级，请修正后重试。');
      }
      const seqIsInteger = typeof record.seq === 'number' && Number.isInteger(record.seq);
      const seqIsInterval = Array.isArray(record.seq)
        && record.seq.length === 2
        && record.seq.every((entry) => typeof entry === 'number' && Number.isInteger(entry));
      if (!seqIsInteger && !seqIsInterval) {
        return envelopeFail('schema', 'seq 必须是整数行号，或恰好两个整数组成的闭区间数组。');
      }

      // 本地用可变形状累积白名单键，收口时结构可直接赋给只读 LookupPointer。
      const pointer: {
        channel: string;
        id?: string;
        shard?: string;
        seq?: number | [number, number];
        charOffset?: number;
      } = { channel: context.channel };
      if (typeof record.id === 'string') pointer.id = record.id;
      if (typeof record.shard === 'string') pointer.shard = record.shard;
      if (seqIsInteger) {
        pointer.seq = record.seq as number;
      } else {
        // 走到这里 seqIsInterval 已为真（形状非法的分支前面已 envelopeFail 退出）。
        const interval = record.seq as [number, number];
        pointer.seq = [interval[0], interval[1]];
      }
      if (record.charOffset !== undefined) {
        pointer.charOffset = record.charOffset as number;
      }
      try {
        const view = await context.sourceLookup.resolveRawText(pointer);
        // #130 第③跳挂钩：原文下钻成功本身即"她真的取回忆了"，不管有没有说出口都加深。
        // 仅在指针带经验锚点且本情节尚未计数时触发；记账是旁路，try/catch 全包永不阻断原文阅读。
        let adoptionNote: RawTextAdoptionNote | undefined;
        if (typeof pointer.id === 'string' && !countedAnchors.has(pointer.id)) {
          // 先占位后记账：同步流程内同锚点的翻页/重入在此短路，保证一个情节一个锚点只 +1。
          countedAnchors.add(pointer.id);
          try {
            const adoption = runtime.tools.recordAnchorAdoption({ anchorId: pointer.id });
            if ('deferred' in adoption) {
              adoptionNote = { deferred: true, mode: adoption.mode, reason: 'gate-not-on' };
            } else {
              adoptionNote = {
                ok: true,
                matchedCards: adoption.matchedCards,
                adoptedCount: adoption.adopted.length,
                rejectedCount: adoption.rejected.length,
              };
            }
          } catch {
            // 窄柄缺失/只读降级/坏锚点等一切记账异常就地隔离：原文信封照常返回，只留稳定注记。
            adoptionNote = { ok: false, reason: 'adoption-failed-isolated' };
          }
        }
        return envelopeOk(adoptionNote === undefined ? view : { ...view, adoption: adoptionNote });
      } catch (error) {
        const kind = classifyHostMemoryError(error);
        return envelopeFail(kind.code, kind.message);
      }
    },
  });

  // ── 甲′ 一次给齐：检索门 → 卡链头 → 第②跳速览 → 定位段，一次响应拼齐；第③跳原文不默认返回 ──

  const overview = defineTool({
    name: MEMORY_TOOL_NAMES.overview,
    description:
      'One-shot memory overview: run the correctness gate once, then return each hit card together with its '
      + 'experience summary (second-hop projection) and a pointer locator for the original text. The original '
      + 'raw text is NOT included; drill explicitly with the raw-text tool when you need verbatim wording. '
      + 'Missing anchors return a null summary, never a fabricated one.',
    parameters: {
      text: { type: 'string', required: true, description: 'Search keyword or phrase.' },
      variants: {
        type: 'array',
        description: 'Optional: up to 5 alternative phrasings of the same question, searched in one episode.',
        items: { type: 'string' },
      },
      limit: { type: 'number', description: 'Optional maximum number of result cards.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      try {
        const rawVariants = args.variants;
        if (rawVariants !== undefined && (!Array.isArray(rawVariants) || rawVariants.some((v) => typeof v !== 'string'))) {
          return envelopeFail('schema', 'variants must be an array of strings.');
        }
        const envelope = await runtime.tools.gatedSearch({
          text: String(args.text),
          ...(rawVariants === undefined ? {} : { variants: rawVariants as string[] }),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        });
        const overview = await composeMemoryOverview(envelope, context.sourceLookup ?? null);
        return envelopeOk(overview);
      } catch (error) {
        const kind = classifyHostMemoryError(error);
        return envelopeFail(kind.code, kind.message);
      }
    },
  });

  return {
    definitions: [
      gatedSearch,
      cardsByAnchor,
      resolvePointer,
      addMissAlias,
      confirmNominee,
      experienceSummary,
      rawText,
      overview,
    ],
    memoryProjection: runtime.memoryProjection,
    dispose: runtime.dispose,
  };
}

/**
 * 打开底层宿主无关运行面并构造八个 DSH 工具定义（通道一四件套＋通道二两件套＋批次 7 确认工具）。
 * 不直接触碰 cordis Context；注册动作见 registerMemoryToolDefinitions，由 plugin 接线。
 */
export function openDshMemoryBridge(input: OpenDshMemoryBridgeInput): DshMemoryBridge {
  const runtime = openAssembledMemoryTools({
    indexDir: input.indexDir,
    ...(input.dataRoot === undefined ? {} : { dataRoot: input.dataRoot }),
    mode: input.mode,
    now: input.now ?? (() => Date.now()),
    missChannel: input.channel,
    ...(input.sourceLookup === undefined ? {} : { sourceLookup: input.sourceLookup }),
    ...(input.onMissRetentionWarning === undefined
      ? {}
      : { onMissRetentionWarning: input.onMissRetentionWarning }),
  });
  return assembleDshMemoryTools(runtime, {
    channel: input.channel,
    ...(input.sourceLookup === undefined ? {} : { sourceLookup: input.sourceLookup }),
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.log === undefined ? {} : { log: input.log }),
  });
}

/**
 * 把八个工具定义注册到 DSH tools 服务，聚合返回的注销函数为单个 disposer。
 * 幂等：重复调用返回的 disposer 不会重复注销。
 */
export function registerMemoryToolDefinitions(
  registry: DshToolRegistry,
  definitions: readonly ToolDefinition[],
): () => void {
  const unregisterFns = definitions.map((definition) => registry.register(definition));
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const unregister of unregisterFns) unregister();
  };
}

/** plugin 接线入参：registry 为 null 表示宿主未装载 tools 服务（运行时可能缺失）。 */
export interface WireMemoryToolsInput {
  readonly registry: DshToolRegistry | null;
  readonly mode: MemoryGateMode;
  readonly indexDir: string;
  /** #122 事件真源数据根：透传至桥接/装配供第七法 drain 折叠真源建卡；缺省为真实空轮。 */
  readonly dataRoot?: string;
  /** L6 通道名（#115 E.5）：plugin 传入 config.channel，逐层原样透传至落空台账。 */
  readonly channel: string;
  /** L6 只读下钻端口（#114 E.4.1）；透传至桥接与装配层，缺省 null。 */
  readonly sourceLookup?: SourceLookupPort;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
  /**
   * #117 哨兵告警出口；缺省回落到 log（宿主日志）。两者都缺省时只在快照里可查、不出日志。
   */
  readonly onMissRetentionWarning?: (message: string) => void;
}

/** 一次接线的生命周期句柄。 */
export interface MemoryWiring {
  /** 是否真正注册了工具（off 或无 tools 服务时为 false）。 */
  readonly registered: boolean;
  /** 记忆投影第七法端口；未接线/窄柄不可用时为 null。 */
  readonly memoryProjection: MemoryProjectionPort;
  /** 先注销工具再关闭底层窄柄；幂等。 */
  dispose(): Promise<void>;
}

const noopWiringDispose: MemoryWiring['dispose'] = async () => undefined;

/**
 * plugin 生命周期内的记忆工具接线编排（宿主无关之外、与 cordis 接触的最后一公里）。
 *
 * 安全阶梯：
 *  - mode='off'（默认）：不打开桥接、不注册任何工具，未显式开启时线上行为零变化；
 *  - registry=null（宿主无 tools 服务）：安全跳过并留日志，门控工具不接线；
 *  - 'shadow'/'on'：打开桥接并注册八工具；shadow 对外恒定 observing 空信封（仅旁路影子观测），
 *    on 态门控召回才真正生效。
 */
export function wireMemoryTools(input: WireMemoryToolsInput): MemoryWiring {
  if (input.mode === 'off') {
    return { registered: false, memoryProjection: null, dispose: noopWiringDispose };
  }
  if (input.registry === null) {
    input.log?.(
      '记忆门已配置开启但宿主未提供 tools 服务，本次跳过记忆工具注册（门控工具不接线）',
    );
    return { registered: false, memoryProjection: null, dispose: noopWiringDispose };
  }

  const bridge = openDshMemoryBridge({
    indexDir: input.indexDir,
    ...(input.dataRoot === undefined ? {} : { dataRoot: input.dataRoot }),
    mode: input.mode,
    channel: input.channel,
    ...(input.sourceLookup === undefined ? {} : { sourceLookup: input.sourceLookup }),
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.log === undefined ? {} : { log: input.log }),
    ...(input.onMissRetentionWarning === undefined && input.log === undefined
      ? {}
      : {
          onMissRetentionWarning: (message: string) => {
            if (input.onMissRetentionWarning !== undefined) {
              input.onMissRetentionWarning(message);
              return;
            }
            input.log?.(`留存哨兵：${message}`);
          },
        }),
  });
  const unregisterAll = registerMemoryToolDefinitions(input.registry, bridge.definitions);

  let disposed = false;
  return {
    registered: true,
    memoryProjection: bridge.memoryProjection,
    async dispose() {
      if (disposed) return;
      disposed = true;
      unregisterAll();
      await bridge.dispose();
    },
  };
}
