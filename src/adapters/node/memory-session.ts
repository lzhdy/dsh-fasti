/**
 * node 身体的记忆工具宿主（对话第二刀：拿掉 dsh 后，FasTI node 身体自己的内存工具注册表）。
 *
 * 地位对应 dsh 的 memory-tool-bridge.ts，但**不 import 任何 @deepseek-ai/* 包**：
 *  - 八工具的门控、DTO 白名单、落空台账、采用计数全部复用宿主中立装配厂
 *    `openAssembledMemoryTools`（与 dsh 同一份内核，规则不复制）；
 *  - 本文件只做 OpenAI function 形状翻译、请求级会话状态（私有序号表/采用去重集）
 *    与稳定字符串信封，输出可直接喂给 headless openai-agent 客户端。
 *
 * 红线口径（主控 2026-11-21 拍板，正本 11.13.9 三）：
 *  - 记忆门在 node 身体**固定 on**：mode 字面量写死在本文件，入参没有 mode、全仓没有
 *    off/shadow 开关可翻；dsh 适配器三态是另一个身体，其代码不在此路径；
 *  - 模型侧 schema 一律不含 channel，通道由本模块盖章，rogue 键在白名单构造时剥离；
 *  - 工具只在进程内被 agent 回路调用，不开放任何 HTTP 工具路由。
 */

import path from 'node:path';

import type { Fasti } from '../../api/index.ts';
import {
  classifyHostMemoryError,
  openAssembledMemoryTools,
  projectCardForHost,
  type AssembledMemoryRuntime,
  type MemorySearchEnvelope,
} from '../../assembly/host-tool-runtime.ts';
import { NotFoundError } from '../../core/errors.ts';
import {
  createSourceLookupPort,
  isExperienceSummaryView,
  type SourceLookupPort,
} from '../../assembly/source-lookup.ts';
import { composeMemoryOverview } from '../../assembly/overview.ts';

/** 八个模型可见工具名：与 dsh 桥逐字一致（snake_case 统一前缀），node 侧本地持有不横向引兄弟。 */
const TOOL_NAMES = {
  gatedSearch: 'fasti_memory_search',
  cardsByAnchor: 'fasti_memory_cards_by_anchor',
  resolvePointer: 'fasti_memory_resolve_pointer',
  addMissAlias: 'fasti_memory_add_alias',
  confirmNominee: 'fasti_memory_confirm_nominee',
  experienceSummary: 'fasti_memory_experience_summary',
  rawText: 'fasti_memory_raw_text',
  overview: 'fasti_memory_overview',
} as const;

/** OpenAI function 工具描述符（headless agent 客户端结构兼容，此处本地定义不跨适配器引用）。 */
export interface NodeMemoryTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

/** agent 执行器入参（与 openai-agent 的 OpenAIAgentToolCall 同构）。 */
export interface NodeToolCall {
  readonly id: string;
  readonly name: string;
  readonly argumentsText: string;
}

/** 一次 /chat 请求一个会话：序号表/采用去重集不跨请求，请求结束即弃。 */
export interface NodeMemoryToolSession {
  execute(call: NodeToolCall): Promise<string>;
}

export interface NodeMemoryRuntime {
  /** 窄柄是否成功打开（false 时门工具经内核 fail-closed 回 unavailable 信封）。 */
  readonly indexReady: boolean;
  /** 八个 OpenAI function 描述符（进程内共享，不含会话状态）。 */
  readonly tools: readonly NodeMemoryTool[];
  /** 第七法投影端口；窄柄不可用时为 null，供组合根 bindMemoryProjection。 */
  readonly memoryProjection: AssembledMemoryRuntime['memoryProjection'];
  /** #157 人类观测面（只读卡片检视）；窄柄未就绪为 null。 */
  readonly observation: AssembledMemoryRuntime['observation'];
  /** 开一个请求级工具会话。 */
  createSession(): NodeMemoryToolSession;
  /** 关闭底层窄柄（幂等）。 */
  dispose(): Promise<void>;
}

export interface OpenNodeMemoryRuntimeInput {
  readonly fasti: Pick<Fasti, 'paths'> & Parameters<typeof createSourceLookupPort>[0];
  readonly channel: string;
  readonly now?: () => number;
  /** 留存哨兵/诊断出口；缺省静默。 */
  readonly onWarning?: (message: string) => void;
}

function envelopeOk(data: unknown): string {
  return JSON.stringify({ ok: true, data });
}

function envelopeFail(kind: { readonly code: string; readonly message: string }): string {
  return JSON.stringify({ ok: false, error: { code: kind.code, message: kind.message } });
}

function schemaFail(message: string): string {
  return envelopeFail({ code: 'schema', message });
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ── 批 7：序号表 v2 与模型侧信封投影（与 dsh 桥同构镜像；node 不横向 import 兄弟适配器）──

/**
 * 会话级序号表 v2：results＋nominees 的 cardId **统一连续编号**（她一把序号尺管两类卡）。
 * cardId 永不出桥（12.1.3/T1）。
 */
export interface NodeSerialTableV2 {
  readonly serialToCardId: ReadonlyMap<number, string>;
  readonly cardIdToSerial: ReadonlyMap<string, number>;
  readonly nomineeSerials: ReadonlySet<number>;
}

export function buildNodeSerialTableV2(envelope: MemorySearchEnvelope): NodeSerialTableV2 {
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
 * 信封 v2 → 模型可见白名单投影（与 dsh 桥同口径：命中在前、提名在后，提名卡 `nominee: true`；
 * 零 cardId、零查询原文）。提名卡 `evidenceWords` 取 `evidenceHint`、`evidenceSources=['vector']`、
 * `timeLabel` 空串——只做形状对齐，不臆造内容。
 */
export function presentNodeEnvelope(
  envelope: MemorySearchEnvelope,
  table: NodeSerialTableV2,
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
    ...(envelope.diagnostics === undefined ? {} : { diagnostics: envelope.diagnostics }),
  };
}

/** 八工具 JSON Schema：根 object、显式 additionalProperties:false、全部无 channel 键。 */
function buildToolDescriptors(): readonly NodeMemoryTool[] {
  const objectRoot = (
    properties: Record<string, unknown>,
    required: readonly string[],
  ): Record<string, unknown> => ({
    type: 'object',
    additionalProperties: false,
    properties,
    required: [...required],
  });

  return [
    {
      name: TOOL_NAMES.gatedSearch,
      description:
        '在正确性门控下按关键词或短语检索长期记忆。同一问题可把几种说法一并放进 variants（最多 5 个，超出按前 5 截断）。'
        + '每张候选携私有序号：把序号交给 resolve 工具才能定位 card id。标 nominee: true 的是语义相近但未确认的候选，'
        + '须经 confirm 工具核实后才当作确定结果。evidenceSources 标明证据词的来源（keypoint/entity/action/time/her）；'
        + 'drillRequired: true 表示卡面只是索引线索，细节须下钻原文核实。无命中或门控弃权时返回对应状态空候选，不要自行编造记忆。',
      parameters: objectRoot(
        {
          text: { type: 'string', description: '检索关键词或短语。' },
          variants: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：同一问题的至多 5 种改写说法，在同一检索情节内并行比对。',
          },
          limit: { type: 'integer', description: '可选：结果卡条数上限。' },
        },
        ['text'],
      ),
    },
    {
      name: TOOL_NAMES.cardsByAnchor,
      description:
        '按经历 id 取锚定在该经历上的记忆卡安全详情视图；只回白名单展示字段，内部别名与敏感词永不出现。',
      parameters: objectRoot(
        { experienceId: { type: 'string', description: '要查询的经历/锚点 id。' } },
        ['experienceId'],
      ),
    },
    {
      name: TOOL_NAMES.resolvePointer,
      description:
        '把最近一次检索返回的私有序号解析为稳定 card id。序号仅本次检索情节有效，新检索后旧序号立即失效；'
        + '收到失效错误必须重新检索。',
      parameters: objectRoot(
        { serials: { type: 'array', items: { type: 'integer' }, description: '最近一次检索给的私有序号。' } },
        ['serials'],
      ),
    },
    {
      name: TOOL_NAMES.addMissAlias,
      description:
        '当检索没能召回某张已有卡时，为它补一个落空别名。仅对真实存在的 card id 有效，失败会返回稳定错误码。',
      parameters: objectRoot(
        {
          term: { type: 'string', description: '落空的别名说法。' },
          cardId: { type: 'string', description: '目标卡 id。' },
        },
        ['term', 'cardId'],
      ),
    },
    {
      name: TOOL_NAMES.confirmNominee,
      description:
        '确认最近一次检索里标 nominee: true 的候选。确认只为该卡记一条采用（adoption 账本），不写其他任何东西，'
        + '并返回账实锚定的内容哈希。只收私有序号，永不收/返回 card id；序号过期必须先重新检索，禁止猜测。'
        + '不调用本工具即视为未确认——没有否认工具。',
      parameters: objectRoot(
        {
          serial: { type: 'integer', description: '最近一次检索返回的提名卡私有序号。' },
          text: { type: 'string', description: '可选：原查询，仅作留痕关联，不回显。' },
        },
        ['serial'],
      ),
    },
    {
      name: TOOL_NAMES.experienceSummary,
      description:
        '通道二回查（第②跳）：按经历 id 读取定案经历摘要 DTO（固定白名单键集），不返回候选/别名/原文正文。',
      parameters: objectRoot(
        { experienceId: { type: 'string', description: '要查询的经历/锚点 id。' } },
        ['experienceId'],
      ),
    },
    {
      name: TOOL_NAMES.rawText,
      description:
        '通道二回查（第③跳）：按 Pointer（id/shard/seq；seq 为整数行号或 [起点,上界] 闭区间两整数数组）读取原文行，'
        + '返回带截断光标的七键信封。charOffset 是非负行内偏移，仅用于 midRow 续取，作用于本次结果首行。'
        + '续取映射：truncated=true 且 midRow=false 时，把信封 nextSeq 作为下一次的 seq 并保留原区间上界；'
        + 'midRow=true 时再把 nextCharOffset 作为下一次的 charOffset。信封里的 nextSeq/nextCharOffset 不是参数名，禁止直传。',
      parameters: objectRoot(
        {
          id: { type: 'string', description: '权威条目 id。' },
          shard: { type: 'string', description: "冗余加速分片 'YYYY-MM'，可省略。" },
          seq: {
            description: '行号整数（从 0 起），或恰好两个整数组成的闭区间数组。',
            oneOf: [{ type: 'integer' }, { type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 2 }],
          },
          charOffset: { type: 'integer', minimum: 0, description: '可选行内偏移，仅 midRow 续取时传入。' },
        },
        ['id', 'seq'],
      ),
    },
    {
      name: TOOL_NAMES.overview,
      description:
        '一次给齐：过一次检索门，把命中卡、经历摘要（第②跳投影）与原文定位指针在同一响应里拼好。'
        + '默认不返回原文正文；需逐字原话时再用 rawText 工具显式下钻。锚点查无时摘要置 null，不编造。',
      parameters: objectRoot(
        {
          text: { type: 'string', description: '检索关键词或短语。' },
          variants: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：同一问题的至多 5 种改写说法。',
          },
          limit: { type: 'integer', description: '可选：结果卡条数上限。' },
        },
        ['text'],
      ),
    },
  ];
}

/**
 * 打开 node 身体的记忆运行面。mode 写死 'on'：本身体不提供模式开关，
 * 索引库不存在时装配厂自行降级为窄柄 null（Q3 只开不建），门工具回 unavailable 而非启动失败。
 */
export function openNodeMemoryRuntime(input: OpenNodeMemoryRuntimeInput): NodeMemoryRuntime {
  const { fasti, channel } = input;
  const now = input.now ?? (() => Date.now());
  const sourceLookup: SourceLookupPort = createSourceLookupPort(fasti, { channel });
  const runtime: AssembledMemoryRuntime = openAssembledMemoryTools({
    indexDir: path.join(fasti.paths.projection, 'memory-index'),
    dataRoot: fasti.paths.root,
    // 固定 on：node 身体唯一姿态，没有第二个取值，也不接受外部注入。
    mode: 'on',
    now,
    missChannel: channel,
    sourceLookup,
    ...(input.onWarning === undefined ? {} : { onMissRetentionWarning: input.onWarning }),
  });
  const tools = buildToolDescriptors();

  return {
    indexReady: runtime.indexReady,
    tools,
    memoryProjection: runtime.memoryProjection,
    observation: runtime.observation,
    createSession: () =>
      createNodeToolSession(runtime, {
        channel,
        now,
        ...(input.onWarning === undefined ? {} : { log: input.onWarning }),
      }),
    dispose: runtime.dispose,
  };
}

/** 会话工具执行体的装配入参（与 dsh 桥同构；channel 由宿主盖章）。 */
export interface NodeToolSessionOptions {
  readonly channel: string;
  readonly now?: () => number;
  /** 宿主日志出口（确认留痕；缺省静默）。 */
  readonly log?: (message: string) => void;
}

/**
 * 用**已打开的装配运行面**构造一个请求级工具会话（纯翻译层，与 dsh 桥同构镜像）。
 *
 * 拆出本函数的目的：node 侧测试应以替身装配面驱动，而不是重造索引库；
 * 生产路径 openNodeMemoryRuntime 只负责打开 runtime 再委托本函数（公开签名不变）。
 */
export function createNodeToolSession(
  runtime: AssembledMemoryRuntime,
  options: NodeToolSessionOptions,
): NodeMemoryToolSession {
  const channel = options.channel;
  const now = options.now ?? (() => Date.now());
  const log = options.log;
  // 请求级私有状态：模型只传回序号，序号表不落库、不跨请求，每次新检索整体替换。
  let serialTable: NodeSerialTableV2 | null = null;
  /** 最近一次信封 trace_id（确认工具的留痕关联键；M6：不落查询原文）。 */
  let lastTraceId: string | null = null;
  let countedAnchors = new Set<string>();

  const parseArgs = (argumentsText: string): Record<string, unknown> => {
    const parsed: unknown = JSON.parse(argumentsText);
    if (!isRecord(parsed)) {
      throw new TypeError('工具参数必须是 JSON 对象');
    }
    return parsed;
  };

  const run = async (call: NodeToolCall): Promise<string> => {
    const record = parseArgs(call.argumentsText);

    switch (call.name) {
      case TOOL_NAMES.gatedSearch: {
        if (typeof record['text'] !== 'string' || record['text'].length === 0) {
          return schemaFail('text 必须是非空字符串。');
        }
        if (record['limit'] !== undefined && typeof record['limit'] !== 'number') {
          return schemaFail('limit 存在时必须是数字。');
        }
        const rawVariants = record['variants'];
        if (rawVariants !== undefined && (!Array.isArray(rawVariants) || rawVariants.some((v) => typeof v !== 'string'))) {
          return schemaFail('variants 存在时必须是字符串数组。');
        }
        const envelope = await runtime.tools.gatedSearch({
          text: record['text'],
          ...(rawVariants === undefined ? {} : { variants: rawVariants as string[] }),
          ...(record['limit'] === undefined ? {} : { limit: record['limit'] as number }),
        });
        // 每次检索整体替换私有序号表，旧序号立即失效；同步清空本检索情节采用去重集。
        serialTable = buildNodeSerialTableV2(envelope);
        lastTraceId = envelope.trace_id;
        countedAnchors = new Set();
        return envelopeOk(presentNodeEnvelope(envelope, serialTable));
      }

      case TOOL_NAMES.cardsByAnchor: {
        if (typeof record['experienceId'] !== 'string' || record['experienceId'].length === 0) {
          return schemaFail('experienceId 必须是非空字符串。');
        }
        const cards = runtime.tools.getCardsByAnchor(record['experienceId']).map(projectCardForHost);
        return envelopeOk(cards);
      }

      case TOOL_NAMES.resolvePointer: {
        if (serialTable === null) {
          return envelopeFail({
            code: 'serial-context-missing',
            message: '本次对话还没有检索结果，请先调用 search 工具，再引用它返回的序号。',
          });
        }
        if (!Array.isArray(record['serials']) || record['serials'].some((value) => typeof value !== 'number')) {
          return schemaFail('serials 必须是整数数组。');
        }
        const resolved = runtime.tools.resolvePointer({
          serials: record['serials'] as number[],
          // 序号表 v2 的 serial→cardId 即 SerialMap 形状（ReadonlyMap<number,string>）。
          serialMap: serialTable.serialToCardId,
        });
        return envelopeOk({ cardIds: [...resolved.cardIds] });
      }

      case TOOL_NAMES.addMissAlias: {
        if (typeof record['term'] !== 'string' || record['term'].length === 0) {
          return schemaFail('term 必须是非空字符串。');
        }
        if (typeof record['cardId'] !== 'string' || record['cardId'].length === 0) {
          return schemaFail('cardId 必须是非空字符串。');
        }
        const view = runtime.tools.addMissAlias({ term: record['term'], cardId: record['cardId'] });
        return envelopeOk(view);
      }

      case TOOL_NAMES.confirmNominee: {
        if (serialTable === null) {
          return envelopeFail({
            code: 'serial-context-missing',
            message: '本次对话还没有检索结果，请先调用 search 工具，再确认它返回的提名序号。',
          });
        }
        const serial = typeof record['serial'] === 'number' ? record['serial'] : Number(record['serial']);
        if (!Number.isInteger(serial)) {
          return schemaFail('serial 必须是整数。');
        }
        const cardId = serialTable.serialToCardId.get(serial);
        if (cardId === undefined) {
          // 伪造/过期序号：fail-loud（12.5.5），绝不猜测或顶替。
          return envelopeFail({
            code: 'serial-stale',
            message: '该序号不在最近一次检索结果里，请重新检索后再确认，不要猜。',
          });
        }
        const atMs = now();
        try {
          const confirmed = await runtime.tools.confirmNominee({ cardId, atMs });
          // trace 关联（§2.3）：atMs＋trace_id 进宿主日志；查询原文不进日志（M6 零正文）。
          log?.(`nominee-confirm serial=${serial} atMs=${atMs} trace=${lastTraceId ?? '-'} contentHash=${confirmed.contentHash}`);
          return envelopeOk({
            verdict: 'changed',
            changes: { serial, nominee: true, confirmed: true },
            evidence: {
              ledger: 'adoption',
              contentHash: confirmed.contentHash,
              atMs,
              ...(lastTraceId === null ? {} : { trace_id: lastTraceId }),
            },
            next_step: { action: 'drill', hint: '已确认。如需原文，用同一序号交给 resolve 工具下钻。' },
          });
        } catch (error) {
          if (error instanceof NotFoundError) {
            return envelopeFail({ code: 'not-found', message: '该卡已失效或不存在，请重新检索后再确认。' });
          }
          return envelopeFail(classifyHostMemoryError(error));
        }
      }

      case TOOL_NAMES.experienceSummary: {
        if (runtime.sourceLookup === null) {
          return envelopeFail({ code: 'unavailable', message: '通道二回查端口未注入，经历摘要当前不可用。' });
        }
        if (typeof record['experienceId'] !== 'string' || record['experienceId'].length === 0) {
          return schemaFail('experienceId 必须是非空字符串。');
        }
        const summary = await runtime.sourceLookup.summaryByAnchor(record['experienceId']);
        if (summary === null) {
          return envelopeFail({
            code: 'not-found',
            message: '该经历 id 不存在或在本通道不可见，请核对 id 或重新检索。',
          });
        }
        if (!isExperienceSummaryView(summary)) {
          return envelopeFail({ code: 'internal', message: '经历摘要返回形状校验失败，请改用普通检索。' });
        }
        return envelopeOk(summary);
      }

      case TOOL_NAMES.rawText: {
        if (runtime.sourceLookup === null) {
          return envelopeFail({ code: 'unavailable', message: '通道二回查端口未注入，原文回查当前不可用。' });
        }
        if (typeof record['id'] !== 'string' || record['id'].length === 0) {
          return schemaFail('id 必须是非空字符串。');
        }
        if (record['charOffset'] !== undefined && !isNonNegativeInteger(record['charOffset'])) {
          return schemaFail('charOffset 必须是非负整数；非法参数不做静默降级。');
        }
        const seqIsInteger = typeof record['seq'] === 'number' && Number.isInteger(record['seq']);
        const seqIsInterval =
          Array.isArray(record['seq'])
          && record['seq'].length === 2
          && record['seq'].every((entry) => typeof entry === 'number' && Number.isInteger(entry));
        if (!seqIsInteger && !seqIsInterval) {
          return schemaFail('seq 必须是整数行号，或恰好两个整数组成的闭区间数组。');
        }

        // 显式白名单挑键：模型私传的 channel/任何 rogue 键在此天然剥离，盖章通道是唯一通道值。
        const pointer: {
          channel: string;
          id: string;
          shard?: string;
          seq: number | [number, number];
          charOffset?: number;
        } = { channel, id: record['id'], seq: seqIsInteger ? (record['seq'] as number) : (record['seq'] as [number, number]) };
        if (typeof record['shard'] === 'string') pointer.shard = record['shard'];
        if (record['charOffset'] !== undefined) pointer.charOffset = record['charOffset'] as number;

        const view = await runtime.sourceLookup.resolveRawText(pointer);

        // 第③跳采用记账：与 dsh 桥同构，一个检索情节一个锚点只记一次，异常隔离不阻断阅读。
        let adoptionNote: unknown;
        if (!countedAnchors.has(pointer.id)) {
          countedAnchors.add(pointer.id);
          try {
            const adoption = runtime.tools.recordAnchorAdoption({ anchorId: pointer.id });
            if ('deferred' in adoption) {
              adoptionNote = { deferred: true, mode: adoption.mode, reason: adoption.reason };
            } else {
              adoptionNote = {
                ok: true,
                matchedCards: adoption.matchedCards,
                adoptedCount: adoption.adopted.length,
                rejectedCount: adoption.rejected.length,
              };
            }
          } catch {
            adoptionNote = { ok: false, reason: 'adoption-failed-isolated' };
          }
        }
        return envelopeOk(adoptionNote === undefined ? view : { ...view, adoption: adoptionNote });
      }

      case TOOL_NAMES.overview: {
        if (typeof record['text'] !== 'string' || record['text'].length === 0) {
          return schemaFail('text 必须是非空字符串。');
        }
        if (record['limit'] !== undefined && typeof record['limit'] !== 'number') {
          return schemaFail('limit 存在时必须是数字。');
        }
        const rawVariants = record['variants'];
        if (rawVariants !== undefined && (!Array.isArray(rawVariants) || rawVariants.some((v) => typeof v !== 'string'))) {
          return schemaFail('variants 存在时必须是字符串数组。');
        }
        const envelope = await runtime.tools.gatedSearch({
          text: record['text'],
          ...(rawVariants === undefined ? {} : { variants: rawVariants as string[] }),
          ...(record['limit'] === undefined ? {} : { limit: record['limit'] as number }),
        });
        const overview = await composeMemoryOverview(envelope, runtime.sourceLookup);
        return envelopeOk(overview);
      }

      default:
        return schemaFail(`未知工具名 ${call.name}，只能调用本次声明的八个记忆工具。`);
    }
  };

  return {
    async execute(call: NodeToolCall): Promise<string> {
      try {
        return await run(call);
      } catch (error) {
        // 参数 JSON 解析失败是模型侧形状问题，归 schema 而非 internal（dsh 宿主原本在
        // defineTool 层拦这一道；node 身体自己收 argumentsText，必须在此补齐）。
        if (error instanceof SyntaxError || error instanceof TypeError) {
          return schemaFail('工具参数不是合法 JSON 对象，请按工具 schema 修正后重试。');
        }
        return envelopeFail(classifyHostMemoryError(error));
      }
    },
  };
}
