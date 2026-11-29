/**
 * L4 批 4 · EmbeddingPort —— 可选向量能力端口（正本 :857 三条铁律）。
 *
 * 铁律：
 *  ① embedding 是独立可选能力端口（与 LLMPort 分立，低层无环——本文件零 import store/builder/schema）；
 *  ② 无该端口时确定性降级为纯词法——端口缺失/模型缺失/依赖缺失一律 unavailable 不故障；
 *  ③ 不由 dsh 宿主内置提供（落 memory 层，L6 零接线——批 7 才同步）。
 *
 * 判据源：施工单批 4 §2.1–§2.4／底稿 v2.0 §4／正本 :857 修正案／拍-Ⅳ／拍板记录 7。
 *
 * 纪律：
 *  - 纯推理无副作用：embed 不写文件不读库，只读构造时创建的内存 session；
 *  - L2 归一在端口内做（余弦距离＝内积，批 5 消费零换算）；
 *  - 不可用是常态不是错误：availability 四因（依赖/目录/权重/哈希）＋dim 自证不符，
 *    全部返回 unavailable reason，绝不抛错；只有对 unavailable 端口调 embed 才抛
 *    EmbeddingUnavailableError（E2 两态定值）。
 *  - onnxruntime-node lazy dynamic import（optionalDependencies）——依赖缺失不阻塞编译/启动。
 */

// ── onnxruntime-node 最小结构类型（不静态 import 类型：optional 缺失也能编译）──

interface OrtTensor {
  readonly dims: readonly number[];
  readonly type: string;
  readonly data: Float32Array | BigInt64Array | Int32Array;
}

interface OrtSession {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Readonly<Record<string, unknown>>): Promise<Record<string, OrtTensor>>;
}

interface OrtModule {
  readonly Tensor: new (
    type: string,
    data: Float32Array | BigInt64Array | Int32Array,
    dims: readonly number[],
  ) => unknown;
  readonly InferenceSession: {
    create(
      path: string,
      options?: { intraOpNumThreads?: number },
    ): Promise<OrtSession>;
  };
}

/** 默认 ORT 模块名；以 string 变量形式 import，optional 包缺失也不阻塞 typecheck。 */
const DEFAULT_ORT_SPECIFIER: string = 'onnxruntime-node';
async function loadOrt(specifier: string): Promise<OrtModule> {
  const mod = (await import(specifier)) as unknown as OrtModule;
  return mod;
}

// ── 契约 ──────────────────────────────────────────────────────────────────

export type EmbeddingAvailability =
  | { readonly state: 'available'; readonly modelId: string; readonly weightsSha256: string }
  | { readonly state: 'unavailable'; readonly reason: string };

export interface EmbeddingPort {
  readonly modelId: string;
  /** 模型维度（base=768；玩具模型=8）。 */
  readonly dim: number;
  availability(): EmbeddingAvailability;
  /** 文档侧编码（无前缀）——与 texts 等长、每条 dim 维、L2 归一化；unavailable 抛错。 */
  embed(texts: readonly string[]): Promise<Float32Array[]>;
  /**
   * 查询侧编码（批 5 §2.2a）：各 Port 实现内部按 model_id 前缀表拼模型族 instruction，
   * 文档侧 embed 不变（非对称检索协议，官方设计）。未知模型族 → 无前缀（≡embed，不猜协议）。
   */
  embedQuery(text: string): Promise<Float32Array>;
}

/**
 * 模型族 instruction 前缀表（§2.2a；Port 内常量，编排层不知道模型细节）。
 * 按 model_id 关键字匹配；先匹配者生效（顺序有义：kalm/bge/qwen3 互不重叠）。
 */
export const QUERY_PREFIX_TABLE: readonly (readonly [string, string])[] = Object.freeze([
  ['kalm', 'Instruct: Given a query, retrieve relevant memories\nQuery: '],
  ['bge', '为这个句子生成表示以用于检索相关文章：'],
  ['qwen3', 'Instruct: 检索与问题相关的中文文档\nQuery: '],
]);

/** 查模型族前缀（未知名返回空串＝不加前缀）。 */
export function queryPrefixOf(modelId: string): string {
  const id = modelId.toLowerCase();
  for (const [key, prefix] of QUERY_PREFIX_TABLE) {
    if (id.includes(key)) return prefix;
  }
  return '';
}

/** 对 unavailable 端口调用 embed 时抛（唯一抛错点；availability 判定全程不抛）。 */
export class EmbeddingUnavailableError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`EmbeddingPort 不可用：${reason}`);
    this.name = 'EmbeddingUnavailableError';
    this.reason = reason;
  }
}

// ── WordPiece tokenizer（纯 JS、确定性、零 transformers 依赖）─────────────

export interface TokenizeResult {
  readonly inputIds: readonly bigint[];
  readonly attentionMask: readonly bigint[];
  /** 含 [CLS]/[SEP] 的实际 token 数（截断后）。 */
  readonly tokenCount: number;
  /** 因超长被截掉的 token 数（防御性，卡面词形实测远小于上限）。 */
  readonly truncated: number;
}

/**
 * BERT WordPiece 分词（贪心最长匹配）。
 *  - 中文按单字切（CJK 逐字）；英文/数字串按 WordPiece `##` 续片贪心最长匹配；
 *  - 未知字 → [UNK]，绝不造词；
 *  - [CLS] 开头 [SEP] 结尾；maxTokens 上限按 token 截断（非字符截断）。
 */
export function tokenizeBert(
  text: string,
  vocab: ReadonlyMap<string, number>,
  maxTokens = 512,
): TokenizeResult {
  const unk = vocab.get('[UNK]') ?? 0;
  const cls = vocab.get('[CLS]') ?? 101;
  const sep = vocab.get('[SEP]') ?? 102;

  // 1) 原文本 → 粗粒度片段：CJK 单字，ASCII 字母数字连续串，其余单字。
  const pieces: string[] = [];
  let asciiBuf = '';
  const flushAscii = (): void => {
    if (asciiBuf.length > 0) {
      pieces.push(asciiBuf);
      asciiBuf = '';
    }
  };
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isAsciiWord = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x30 && code <= 0x39);
    if (isAsciiWord) {
      asciiBuf += ch.toLowerCase();
    } else {
      flushAscii();
      if (!/\s/.test(ch)) pieces.push(ch);
    }
  }
  flushAscii();

  // 2) WordPiece 贪心最长匹配（英文串续片加 ## 前缀；中文单字直接查表）。
  const wordIds: number[] = [];
  for (const piece of pieces) {
    if (vocab.has(piece)) {
      wordIds.push(vocab.get(piece) as number);
      continue;
    }
    if (/^[\x00-\x7f]+$/.test(piece)) {
      let start = 0;
      while (start < piece.length) {
        let match = -1;
        let end = start + 1;
        for (let probe = piece.length; probe > start; probe -= 1) {
          const sub = piece.slice(start, probe);
          const key = start === 0 ? sub : `##${sub}`;
          const id = vocab.get(key);
          if (id !== undefined) {
            match = id;
            end = probe;
            break;
          }
        }
        wordIds.push(match === -1 ? unk : match);
        start = end;
      }
    } else {
      wordIds.push(unk);
    }
  }

  // 3) [CLS] + words + [SEP]，按 token 截断（保 [SEP] 尾）。
  const budget = Math.max(2, maxTokens) - 2;
  const kept = wordIds.slice(0, budget);
  const truncated = wordIds.length - kept.length;
  const ids = [cls, ...kept, sep];
  return {
    inputIds: ids.map((id) => BigInt(id)),
    attentionMask: ids.map(() => 1n),
    tokenCount: ids.length,
    truncated,
  };
}

/** L2 归一：零向量保持全零（不制造 NaN）；其余 x/||x||。 */
export function l2Normalize(vec: Float32Array): Float32Array {
  let sum = 0;
  for (const x of vec) sum += x * x;
  const norm = Math.sqrt(sum);
  if (norm === 0 || !Number.isFinite(norm)) return new Float32Array(vec);
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) out[i] = (vec[i] as number) / norm;
  return out;
}

// ── 本地 ONNX 实现 ────────────────────────────────────────────────────────

export interface OnnxPortOptions {
  /** 配置注入，如 'bge-base-zh-v1.5@onnx-int8'。 */
  readonly modelId: string;
  /** 模型维度；首个推理输出自证维度须等于本值，不符 → unavailable('dim-mismatch')。 */
  readonly dim: number;
  /** <dataRoot>/models/embedding/<model_id>/ 绝对路径。 */
  readonly modelDir: string;
  /** 期望权重 sha256（§0.5 哈希校验）；不符 → unavailable('weights-hash-mismatch')。缺省只入账不校验。 */
  readonly expectedWeightsSha256?: string;
  /** 仅测试注入：替换 ORT 模块名以模拟依赖缺失；生产恒用默认。 */
  readonly ortSpecifier?: string;
}

/** 同步可用性缓存 + 内存 session（embed 只读内存，不触 IO）。 */
class OnnxEmbeddingPort implements EmbeddingPort {
  readonly modelId: string;
  readonly dim: number;
  private readonly availabilityValue: EmbeddingAvailability;
  private readonly ort: OrtModule | null;
  private readonly session: OrtSession | null;
  private readonly vocab: ReadonlyMap<string, number> | null;

  constructor(
    options: OnnxPortOptions,
    availabilityValue: EmbeddingAvailability,
    ort: OrtModule | null,
    session: OrtSession | null,
    vocab: ReadonlyMap<string, number> | null,
  ) {
    this.modelId = options.modelId;
    this.dim = options.dim;
    this.availabilityValue = availabilityValue;
    this.ort = ort;
    this.session = session;
    this.vocab = vocab;
  }

  availability(): EmbeddingAvailability {
    return this.availabilityValue;
  }

  async embedQuery(text: string): Promise<Float32Array> {
    const prefix = queryPrefixOf(this.modelId);
    const [vec] = await this.embed([`${prefix}${text}`]);
    if (vec === undefined) throw new EmbeddingUnavailableError('empty-query-embed');
    return vec;
  }

  async embed(texts: readonly string[]): Promise<Float32Array[]> {
    if (this.availabilityValue.state !== 'available') {
      throw new EmbeddingUnavailableError(this.availabilityValue.reason);
    }
    const ort = this.ort;
    const session = this.session;
    const vocab = this.vocab;
    if (ort === null || session === null || vocab === null) {
      throw new EmbeddingUnavailableError('internal-state-missing');
    }
    if (texts.length === 0) return [];

    const encoded = texts.map((text) => tokenizeBert(text, vocab));
    const seq = Math.max(...encoded.map((e) => e.tokenCount));
    const batch = texts.length;
    const ids = new BigInt64Array(batch * seq);
    const mask = new BigInt64Array(batch * seq);
    for (let i = 0; i < batch; i += 1) {
      const row = encoded[i];
      if (row === undefined) continue;
      for (let j = 0; j < row.inputIds.length; j += 1) {
        ids[i * seq + j] = row.inputIds[j] as bigint;
        mask[i * seq + j] = row.attentionMask[j] as bigint;
      }
    }

    const feeds: Record<string, unknown> = {
      input_ids: new ort.Tensor('int64', ids, [batch, seq]),
      attention_mask: new ort.Tensor('int64', mask, [batch, seq]),
    };
    // token_type_ids 仅当模型导出声明时才补零（bge 系多数不声明）。
    if (session.inputNames.includes('token_type_ids')) {
      feeds['token_type_ids'] = new ort.Tensor('int64', new BigInt64Array(batch * seq), [batch, seq]);
    }
    const outputs = await session.run(feeds);
    const key = session.outputNames[0] ?? 'last_hidden_state';
    const hidden = outputs[key];
    if (hidden === undefined || !(hidden.data instanceof Float32Array)) {
      throw new EmbeddingUnavailableError('bad-model-output');
    }
    // 输出 [batch, seq, dim]；取每条 [CLS] 位（index 0）后 L2 归一。
    const outDim = hidden.dims[hidden.dims.length - 1] ?? this.dim;
    const out: Float32Array[] = [];
    for (let i = 0; i < batch; i += 1) {
      const base = i * seq * outDim;
      const clsVec = hidden.data.slice(base, base + outDim);
      out.push(l2Normalize(clsVec));
    }
    return out;
  }
}

/** 构造端口：全判定在工厂内完成并缓存；四因 + dim 自证全部 unavailable 不抛。 */
export async function createOnnxEmbeddingPort(options: OnnxPortOptions): Promise<EmbeddingPort> {
  const unavailable = (reason: string): EmbeddingPort =>
    new OnnxEmbeddingPort(options, { state: 'unavailable', reason }, null, null, null);

  // ① 依赖缺失（lazy dynamic import，try/catch 不抛）。
  let ort: OrtModule;
  try {
    ort = await loadOrt(options.ortSpecifier ?? DEFAULT_ORT_SPECIFIER);
  } catch (error) {
    return unavailable(`dependency-missing: ${(error as Error).message}`);
  }

  // ②③④ 目录/权重/vocab 缺失 + 哈希不符（同步 fs，只读）。
  let fsMod: typeof import('node:fs');
  let pathMod: typeof import('node:path');
  try {
    fsMod = await import('node:fs');
    pathMod = await import('node:path');
  } catch (error) {
    return unavailable(`fs-unavailable: ${(error as Error).message}`);
  }
  const { sha256Hex } = await import('../core/hash.ts');

  if (!fsMod.existsSync(options.modelDir)) {
    return unavailable(`model-dir-missing: ${options.modelDir}`);
  }
  const weightsPath = pathMod.join(options.modelDir, 'model.onnx');
  const vocabPath = pathMod.join(options.modelDir, 'vocab.txt');
  if (!fsMod.existsSync(weightsPath)) return unavailable(`weights-missing: ${weightsPath}`);
  if (!fsMod.existsSync(vocabPath)) return unavailable(`vocab-missing: ${vocabPath}`);

  let weightsBytes: Uint8Array;
  try {
    weightsBytes = fsMod.readFileSync(weightsPath);
  } catch (error) {
    return unavailable(`weights-read-failed: ${(error as Error).message}`);
  }
  const weightsSha256 = sha256Hex(weightsBytes);
  if (options.expectedWeightsSha256 !== undefined && options.expectedWeightsSha256 !== weightsSha256) {
    return unavailable(`weights-hash-mismatch: expected=${options.expectedWeightsSha256} actual=${weightsSha256}`);
  }

  let vocab: Map<string, number>;
  try {
    vocab = new Map();
    const lines = fsMod.readFileSync(vocabPath, 'utf8').split(/\r?\n/);
    let idx = 0;
    for (const line of lines) {
      const token = line.trim();
      if (token.length === 0) continue;
      if (!vocab.has(token)) vocab.set(token, idx);
      idx += 1;
    }
  } catch (error) {
    return unavailable(`vocab-read-failed: ${(error as Error).message}`);
  }

  // session 单例（构造时创建一次）；失败 → unavailable 不抛。
  let session: OrtSession;
  try {
    session = await ort.InferenceSession.create(weightsPath, { intraOpNumThreads: 1 });
  } catch (error) {
    return unavailable(`session-create-failed: ${(error as Error).message}`);
  }

  // dim 自证：跑一次探针（[CLS]），输出维度须与配置 dim 一致。
  try {
    const probe = tokenizeBert('[CLS]', vocab);
    const seq = probe.tokenCount;
    const ids = new BigInt64Array(seq);
    const mask = new BigInt64Array(seq);
    for (let i = 0; i < seq; i += 1) {
      ids[i] = probe.inputIds[i] as bigint;
      mask[i] = 1n;
    }
    const feeds: Record<string, unknown> = {
      input_ids: new ort.Tensor('int64', ids, [1, seq]),
      attention_mask: new ort.Tensor('int64', mask, [1, seq]),
    };
    if (session.inputNames.includes('token_type_ids')) {
      feeds['token_type_ids'] = new ort.Tensor('int64', new BigInt64Array(seq), [1, seq]);
    }
    const outputs = await session.run(feeds);
    const key = session.outputNames[0] ?? 'last_hidden_state';
    const hidden = outputs[key];
    const dims = hidden?.dims;
    const selfDim = dims === undefined ? undefined : dims[dims.length - 1];
    if (selfDim !== options.dim) {
      return unavailable(`dim-mismatch: configured=${options.dim} self=${String(selfDim)}`);
    }
  } catch (error) {
    return unavailable(`dim-probe-failed: ${(error as Error).message}`);
  }

  return new OnnxEmbeddingPort(
    options,
    { state: 'available', modelId: options.modelId, weightsSha256 },
    ort,
    session,
    vocab,
  );
}

// ── OpenAI 兼容 HTTP 实现（裁-F：KaLM/Ollama/llama.cpp 服务形态）───────────

/** 可注入 fetch（测试 mock / 生产全局 fetch）。 */
type FetchLike = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface OpenAiCompatPortOptions {
  /** 配置注入（含协议戳，裁-G）：如 'kalm-v2.5@ollama-q8-pv1'。 */
  readonly modelId: string;
  readonly dim: number;
  /** 服务根地址（如 'http://127.0.0.1:11434/v1'）。 */
  readonly baseUrl: string;
  /** 可选 API key；提供则带 Authorization: Bearer。 */
  readonly apiKey?: string;
  /** 可选超时毫秒（AbortSignal.timeout）；缺省 30000。 */
  readonly timeoutMs?: number;
  /** 仅测试注入：替换 fetch 以 mock /v1/embeddings 往返。 */
  readonly fetchImpl?: FetchLike;
}

/**
 * OpenAI /v1/embeddings 兼容客户端（无状态、无文件 IO）。
 *
 * - 可用性：构造即 available（服务型端口不预探测；运行期 5xx 视为 unavailable 同款不吞——
 *   #131 吞错点唯一：embed 调用失败 → 上抛 EmbeddingUnavailableError，由编排层关向量路）；
 * - 批量顺序：响应 data[].index 还原（调研 §17.2 四硬性之一，不按下标盲取）；
 * - L2 归一在端口内做（与 ONNX 实现同口径）；
 * - embedQuery 按 model_id 前缀表拼 instruction（非对称协议，文档侧 embed 不变）。
 */
class OpenAiCompatEmbeddingPort implements EmbeddingPort {
  readonly modelId: string;
  readonly dim: number;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(options: OpenAiCompatPortOptions, fetchImpl: FetchLike) {
    this.modelId = options.modelId;
    this.dim = options.dim;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 30000;
    this.fetchImpl = fetchImpl;
  }

  availability(): EmbeddingAvailability {
    return { state: 'available', modelId: this.modelId, weightsSha256: `http:${this.baseUrl}` };
  }

  async embedQuery(text: string): Promise<Float32Array> {
    const prefix = queryPrefixOf(this.modelId);
    const [vec] = await this.embed([`${prefix}${text}`]);
    if (vec === undefined) throw new EmbeddingUnavailableError('empty-query-embed');
    return vec;
  }

  async embed(texts: readonly string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    // 服务端批量上限（KaLM 服务 max_batch=64；调研报告 §18.4）——超限分批串行请求。
    const results: Float32Array[] = [];
    const BATCH = 64;
    for (let start = 0; start < texts.length; start += BATCH) {
      results.push(...(await this.embedOnce(texts.slice(start, start + BATCH))));
    }
    return results;
  }

  private async embedOnce(texts: readonly string[]): Promise<Float32Array[]> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.apiKey !== undefined) headers['authorization'] = `Bearer ${this.apiKey}`;
    let response: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      response = await this.fetchImpl(`${this.baseUrl}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: this.modelId, input: [...texts] }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new EmbeddingUnavailableError(`http-request-failed: ${(error as Error).message}`);
    }
    // 5xx / 非 2xx 一律视为 unavailable（不吞、不返回空向量）。
    if (!response.ok) {
      throw new EmbeddingUnavailableError(`http-status-${response.status}`);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw new EmbeddingUnavailableError(`bad-json: ${(error as Error).message}`);
    }
    const data = (payload as { data?: unknown }).data;
    if (!Array.isArray(data)) {
      throw new EmbeddingUnavailableError('bad-response: data not array');
    }
    // 按 index 还原顺序（调研 §17.2）；校验每条维度 = dim。
    const indexed = data
      .map((item) => {
        const row = item as { index?: unknown; embedding?: unknown };
        const idx = typeof row.index === 'number' ? row.index : -1;
        const emb = Array.isArray(row.embedding) ? row.embedding.map(Number) : [];
        return { idx, emb };
      })
      .sort((a, b) => a.idx - b.idx);
    if (indexed.length !== texts.length) {
      throw new EmbeddingUnavailableError(`bad-response: got ${indexed.length} vectors for ${texts.length} texts`);
    }
    return indexed.map(({ emb }) => {
      if (emb.length !== this.dim) {
        throw new EmbeddingUnavailableError(`dim-mismatch: expected=${this.dim} actual=${emb.length}`);
      }
      return l2Normalize(Float32Array.from(emb));
    });
  }
}

/** 构造 OpenAI 兼容 HTTP 端口（服务型：不需要模型文件，构造即 available）。 */
export function createOpenAiCompatEmbeddingPort(options: OpenAiCompatPortOptions): EmbeddingPort {
  const fetchImpl = options.fetchImpl ?? ((async (url, init) => globalThis.fetch(url, init)) as FetchLike);
  return new OpenAiCompatEmbeddingPort(options, fetchImpl);
}
