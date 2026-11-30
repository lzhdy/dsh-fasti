/**
 * L4 · D-1 引句证据接口（契约 FasTI-L4-D1 引句证据接口契约 v1.0 草案，2026-11-30）。
 *
 * 性质：无环 leaf 纯函数层。
 *  - 不 import store.ts 及其闭包内模块，也不 import types.ts；输入用结构化最小形状；
 *  - 不接生产热路径：src/ 生产文件不得 import 本模块（生产零行为变化）；
 *  - 校验唯一硬门：quote ∈ JSON.parse(keypoint_words_json)，字符串完全相等
 *    （非包含、非规范化相等、无近似兜底）；
 *  - 端口只回下标、不回句子、不回分数——「模型分数进提交」在类型层不可表达。
 */

/** 逐字引句证据（契约 §2.1）。 */
export interface QuoteEvidence {
  /** 逐字引句原文（卡面句原文，未规范化、未截断）。 */
  readonly quote: string;
  /** 引句在卡面字段中的来源列（受控词表，不新增）。 */
  readonly field: 'keypoint';
  /** 引句在该字段数组中的下标（0 基；锁定唯一一条，禁止歧义）。 */
  readonly index: number;
  /** 校验态：'verified' 必须经字符串校验通过才能出现。 */
  readonly verification: 'verified';
}

/** 校验被拒原因码（受控词表；不写原始判定话术、不写查询原文）。 */
export type QuoteRejectionReason =
  /** 引句不在卡面数组：子串/伪造/规范化变形均属此类。 */
  | 'not-on-card-face'
  /** keypoint_words_json 非法或非字符串数组。 */
  | 'malformed-face-json'
  /** 端口返回下标越界（卡面无对应句）。 */
  | 'index-out-of-range';

/** 校验结果（判别联合：accepted=true 才携带 evidence）。 */
export type QuoteValidation =
  | { readonly accepted: true; readonly evidence: QuoteEvidence }
  | { readonly accepted: false; readonly reason: QuoteRejectionReason };

/** 卡面最小形状（不依赖 MemoryCard 全字段；leaf 无环）。 */
export interface QuoteCardFace {
  readonly cardId: string;
  readonly keypointWordsJson: string;
}

/** 解析卡面 JSON 字符串数组；非法/非数组/含非字符串项 → null（防御，不崩）。 */
function parseKeypointSentences(keypointWordsJson: string): readonly string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(keypointWordsJson);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const sentences: string[] = [];
  for (const item of parsed) {
    if (typeof item !== 'string') return null;
    sentences.push(item);
  }
  return sentences;
}

/**
 * 逐字硬门校验（契约 §3.1）：
 * quote 必须是 JSON.parse(keypointWordsJson) 数组中的逐项字符串完全相等成员。
 * 不做包含判断、不做规范化比较、不提供任何近似兜底。
 */
export function validateQuoteEvidence(input: {
  readonly quote: string;
  readonly keypointWordsJson: string;
}): QuoteValidation {
  const sentences = parseKeypointSentences(input.keypointWordsJson);
  if (sentences === null) {
    return { accepted: false, reason: 'malformed-face-json' };
  }
  const index = sentences.indexOf(input.quote);
  if (index < 0) {
    return { accepted: false, reason: 'not-on-card-face' };
  }
  return {
    accepted: true,
    evidence: {
      quote: input.quote,
      field: 'keypoint',
      index,
      verification: 'verified',
    },
  };
}

/** 批量校验入参（cardId 归位用；quote 由调用方按端口下标从卡面取）。 */
export interface QuoteBatchSelection {
  readonly cardId: string;
  readonly quote: string;
  readonly keypointWordsJson: string;
}

/** 批量校验结果：证据按 cardId 归位；被拒条数进遥测计数。 */
export interface QuoteBatchResult {
  readonly evidenceByCard: ReadonlyMap<string, QuoteEvidence>;
  readonly quoteRejectedByVerification: number;
}

/**
 * 批量逐字校验（纯函数）。任一引句校验不通过即丢弃并计数，绝不降级为近似匹配。
 */
export function verifyQuoteBatch(selections: readonly QuoteBatchSelection[]): QuoteBatchResult {
  const evidenceByCard = new Map<string, QuoteEvidence>();
  let quoteRejectedByVerification = 0;
  for (const selection of selections) {
    const validation = validateQuoteEvidence({
      quote: selection.quote,
      keypointWordsJson: selection.keypointWordsJson,
    });
    if (validation.accepted) {
      evidenceByCard.set(selection.cardId, validation.evidence);
    } else {
      quoteRejectedByVerification += 1;
    }
  }
  return { evidenceByCard, quoteRejectedByVerification };
}

/**
 * 引句选择端口（契约 §5）。
 * 只读卡面句、只返回下标；绝不返回分数给上层做判定。
 * unavailable 时 selectQuotes 抛错；调用方降级为省略 quoteEvidence，不伪造。
 */
export interface QuoteSelectorPort {
  readonly modelId: string;
  availability(): { readonly state: 'available' | 'unavailable'; readonly reason?: string };
  selectQuotes(
    query: string,
    cards: ReadonlyArray<{ readonly cardId: string; readonly sentences: readonly string[] }>,
  ): Promise<ReadonlyMap<string, number>>;
}

/** 引句证据遥测（只观测，不参与任何判定）。 */
export interface QuoteEvidenceTelemetry {
  /** 校验不通过被丢弃的引句条数（不降级近似匹配）。 */
  readonly quoteRejectedByVerification: number;
  /** 重排/引句端口不可用（未部署/超时/报错）；证据整体缺席，仅诊断记位。 */
  readonly quoteRerankUnavailable: boolean;
}

/** 附加结果：证据按 cardId 归位 + 遥测；不含任何判定态字段。 */
export interface QuoteAttachResult {
  readonly evidenceByCard: ReadonlyMap<string, QuoteEvidence>;
  readonly telemetry: QuoteEvidenceTelemetry;
}

/**
 * 在已判定 hit 的卡面上附加引句证据（纯编排；不改变判定态、不抬升召回）。
 *
 * - 端口为 null 或 unavailable：省略全部 quoteEvidence，telemetry 记 quoteRerankUnavailable；
 * - 端口抛错：按不可用降级，不伪造引句；
 * - 端口选中句校验不通过：丢弃并计入 quoteRejectedByVerification，不降级近似匹配；
 * - 入参只含卡面最小形状，不含判定态/模型分数；本函数绝不把 nominee/rejected 抬为 hit。
 */
export async function attachQuotes(
  query: string,
  cards: ReadonlyArray<QuoteCardFace>,
  port: QuoteSelectorPort | null,
): Promise<QuoteAttachResult> {
  const unavailableTelemetry: QuoteEvidenceTelemetry = {
    quoteRejectedByVerification: 0,
    quoteRerankUnavailable: true,
  };

  if (port === null || port.availability().state === 'unavailable') {
    return { evidenceByCard: new Map(), telemetry: unavailableTelemetry };
  }

  const faceById = new Map(cards.map((c) => [c.cardId, c] as const));
  const portInputs = cards.map((c) => ({
    cardId: c.cardId,
    sentences: parseKeypointSentences(c.keypointWordsJson) ?? [],
  }));

  let selections: ReadonlyMap<string, number>;
  try {
    selections = await port.selectQuotes(query, portInputs);
  } catch {
    return { evidenceByCard: new Map(), telemetry: unavailableTelemetry };
  }

  const batch: QuoteBatchSelection[] = [];
  let rejectedUnresolved = 0;
  for (const [cardId, index] of selections) {
    const card = faceById.get(cardId);
    if (card === undefined) {
      rejectedUnresolved += 1;
      continue;
    }
    const sentences = parseKeypointSentences(card.keypointWordsJson);
    if (sentences === null) {
      rejectedUnresolved += 1;
      continue;
    }
    if (!Number.isInteger(index) || index < 0 || index >= sentences.length) {
      rejectedUnresolved += 1;
      continue;
    }
    const quote = sentences[index];
    if (quote === undefined) {
      rejectedUnresolved += 1;
      continue;
    }
    batch.push({ cardId, quote, keypointWordsJson: card.keypointWordsJson });
  }

  const batchResult = verifyQuoteBatch(batch);
  return {
    evidenceByCard: batchResult.evidenceByCard,
    telemetry: {
      quoteRejectedByVerification: batchResult.quoteRejectedByVerification + rejectedUnresolved,
      quoteRerankUnavailable: false,
    },
  };
}

// ── HTTP/Cross-Encoder 适配（契约 §5 端口形状；报文映射为临时口径，进度件 §2.4 挂起待批）──

/** 适配层不可用原因码（受控词表；不写原始端口报文/查询原文）。 */
export type QuoteSelectorUnavailableReason =
  /** 端口未配置/未挂载（baseUrl 为空）。 */
  | 'not-configured'
  /** AbortSignal 超时中断。 */
  | 'timeout'
  /** 非 2xx 响应。 */
  | 'http-status'
  /** 响应体非合法 JSON / selections 形状畸形。 */
  | 'bad-response'
  /** 网络异常或运行时无可用 fetch。 */
  | 'network';

/**
 * 引句端口不可用错误；装配主链捕获后降级为省略 quoteEvidence，不向上抛出、不伪造引句。
 */
export class QuoteSelectorUnavailableError extends Error {
  readonly reason: QuoteSelectorUnavailableReason;

  constructor(
    reason: QuoteSelectorUnavailableReason,
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
    this.name = 'QuoteSelectorUnavailableError';
    this.reason = reason;
  }
}

/** 最小响应面（与全局 fetch 结构兼容；测试桩只需 ok/status/json）。 */
export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

/** 最小 fetch 面：测试可注入纯函数桩，绝不起真实 socket；缺省取全局 fetch。 */
export type FetchImpl = (
  input: string,
  init: {
    readonly method: string;
    readonly signal?: AbortSignal;
    readonly headers: Record<string, string>;
    readonly body: string;
  },
) => Promise<FetchResponseLike>;

const DEFAULT_QUOTE_SELECTOR_TIMEOUT_MS = 10_000;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function resolveGlobalFetch(): FetchImpl {
  const global = globalThis as { fetch?: typeof fetch };
  if (typeof global.fetch !== 'function') {
    throw new QuoteSelectorUnavailableError('network', '当前运行时没有可用的全局 fetch，请经 fetchImpl 注入');
  }
  return global.fetch as unknown as FetchImpl;
}

/** HTTP 适配构造入参；fetchImpl 注入后测试零真实网络。 */
export interface HttpQuoteSelectorOptions {
  readonly modelId: string;
  /** 端点基址；空串/未配 → availability 为 unavailable(not-configured)。 */
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: FetchImpl;
}

/**
 * Cross-Encoder/HTTP 引句选择端口适配（契约 §5）。
 * 只读卡面句、只回下标；端口自身不产出任何分数。
 * 三态降级：not-configured（未配置）/ timeout（超时）/ http-status·bad-response·network（报错），
 * 均以 QuoteSelectorUnavailableError 抛出，由 attachQuotes 兜底捕获降级。
 */
export class HttpQuoteSelectorPort implements QuoteSelectorPort {
  readonly modelId: string;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchImpl;

  constructor(options: HttpQuoteSelectorOptions) {
    this.modelId = options.modelId;
    this.baseUrl = options.baseUrl.trim();
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_QUOTE_SELECTOR_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? resolveGlobalFetch();
  }

  availability(): { readonly state: 'available' | 'unavailable'; readonly reason?: string; readonly modelId?: string } {
    if (this.baseUrl === '') {
      return { state: 'unavailable', reason: 'not-configured' };
    }
    return { state: 'available', modelId: this.modelId };
  }

  async selectQuotes(
    query: string,
    cards: ReadonlyArray<{ readonly cardId: string; readonly sentences: readonly string[] }>,
  ): Promise<ReadonlyMap<string, number>> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.apiKey !== undefined) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }
    const body = JSON.stringify({
      model: this.modelId,
      query,
      cards: cards.map((c) => ({ cardId: c.cardId, sentences: c.sentences })),
    });
    const signal = AbortSignal.timeout(this.timeoutMs);

    let response: FetchResponseLike;
    try {
      response = await this.fetchImpl(this.baseUrl, { method: 'POST', signal, headers, body });
    } catch (error) {
      if (isAbortError(error)) {
        throw new QuoteSelectorUnavailableError(
          'timeout',
          `引句选择端口超时（>${this.timeoutMs}ms 未返回，已中断）`,
          { cause: error },
        );
      }
      throw new QuoteSelectorUnavailableError('network', '引句选择端口网络异常', { cause: error });
    }

    if (!response.ok) {
      throw new QuoteSelectorUnavailableError(
        'http-status',
        `引句选择端口返回非 2xx（status=${response.status}）`,
      );
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (error) {
      throw new QuoteSelectorUnavailableError(
        'bad-response',
        '引句选择端口响应体非合法 JSON',
        { cause: error },
      );
    }

    const selections = normalizeSelections(parsed);
    if (selections === null) {
      throw new QuoteSelectorUnavailableError('bad-response', '引句选择端口响应体 selections 形状非法');
    }
    return selections;
  }
}

/** 校验响应体 selections；任何畸形项 → null（由调用方按 bad-response 降级）。 */
function normalizeSelections(parsed: unknown): ReadonlyMap<string, number> | null {
  if (parsed === null || typeof parsed !== 'object') return null;
  const record = parsed as { readonly selections?: unknown };
  if (!Array.isArray(record.selections)) return null;
  const map = new Map<string, number>();
  for (const item of record.selections) {
    if (item === null || typeof item !== 'object') return null;
    const entry = item as { readonly cardId?: unknown; readonly index?: unknown };
    const index: unknown = entry.index;
    if (typeof entry.cardId !== 'string' || typeof index !== 'number' || !Number.isInteger(index)) return null;
    map.set(entry.cardId, index);
  }
  return map;
}
