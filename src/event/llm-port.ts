/**
 * LLM 端口 —— 内核只认这个接口（技术基线 §6.1）。
 *
 * 内核（contract / source / event / core / projection）**零生产依赖**：
 * 本文件只有接口、类型与端口级错误类，不 import 任何宿主包或 SDK。
 * 真正调模型的代码只在 src/adapters/dsh/llm.ts。
 *
 * 失败语义：抛错即失败（用 core/errors.ts 已有的 UnavailableError）——
 * 调用方负责退避重试，**不得**用占位文案糊过去（定案稿 §6.3）。
 */

import { SchemaError } from '../core/errors.ts';

/** 摘要请求。 */
export interface LLMSummarizeRequest {
  /** 系统提示（内核生成：口径 + 写法指引 + 自检要求）。 */
  readonly system: string;
  /** 用户提示（内核生成：事件时间范围 + 原文文本）。 */
  readonly user: string;
  /** 模型提示（D8：摘要模型是配置项，可与做梦模型分开、可用更便宜的模型）。 */
  readonly model?: string;
  /** 摘要硬上限（字数）。适配器可据此提示/自检；内核侧还会独立校验。 */
  readonly maxChars: number;
}

/**
 * 话题跳转候选的**线协议**形状（L3 序号协议，定稿 §2）。
 *
 * 线上字段是 `at_pointer_serial`（1..N 序号）；落盘契约 `BoundaryCandidate`
 * 仍是 `at_pointer_id`（id 字符串），两者不混：序号由内核在 appendVersion 前
 * 解析回 id，本类型只存在于端口响应面。
 */
export interface WireBoundaryCandidate {
  readonly kind: string;
  readonly at_pointer_serial: number;
  readonly marked_at: string;
}

/** 摘要结果。 */
export interface LLMSummarizeResponse {
  /** 客观摘要正文。 */
  readonly summary: string;
  /** 关键点 / 关键数据。 */
  readonly keyPoints: readonly string[];
  /**
   * 事件锚点的序号引用（1..N，对齐本 tick 冻结表）；不是 id 字符串。
   *
   * 适配器只做结构性 strict 解析（数组 + 安全整数），1..N 范围 / 重复判定
   * 由 closure 侧序号表完成；落盘 `EventRecord.anchors` 仍是 id 字符串。
   */
  readonly anchor_serials: readonly number[];
  /**
   * **实际使用**的模型标识（溯源用，可空）。
   *
   * 由适配器填 —— 只有它知道本次调用真正落到哪个模型上（宿主可能做了
   * 模型别名解析或降级）。宿主报不出来就是空，不填、不猜。
   */
  readonly model?: string | undefined;
  /**
   * 话题跳转候选（v1.4 · C7 慢路径）—— 摘要调用的**附带输出**。
   *
   * 唯一来源 = 摘要调用本身（不接 embedding 探测器，§5.2 B 类信号）。
   *
   * 硬约束：
   *  - **非权威**：候选只写 `boundary_candidates`，**绝不改** `pointers`/`time_range`/`status`；
   *  - **无分数、无置信度**：`kind` 是开放字符串，取值 '话题跳转'；没有 score 字段；
   *  - **最多 5 条**（超出由调用方截断）；
   *  - 解析失败则**丢弃候选、摘要照常落盘**（失败降级表第 4 行：不写半成品）。
   */
  readonly boundary_candidates?: readonly WireBoundaryCandidate[] | undefined;
  /**
   * 关键词（批 3 影子期前置改造）——事件原文与要点中出现过的词形，原样不改写。
   *
   * 可选附带输出：缺失/畸形由线协议 fail-soft 丢弃（`parseSummaryPayload`），
   * 不拖垮摘要；每条 ≤20 码点、最多 10 个（wire 层执行）。
   */
  readonly keywords?: readonly string[] | undefined;
  /**
   * 同义扩展说法（批 3）——她可能用来问这件事、但原文没出现过的词形。
   *
   * 与 keywords 同为可选附带输出、同限长/限量；**不是当时真正说过的原话**
   * （来源标记强制，解冻材料 §3.3：消费端须可知"模型同义扩展、仅用于召唤"）。
   */
  readonly synonyms?: readonly string[] | undefined;
  /**
   * 一句话概括（≤60 字，展示字段伴生，同调用顺产）——**不是检索词**。
   *
   * 不进影子日志/召回面/FTS，随摘要事件版本落盘（拍板 6 实现方式显式修订）。
   * wire 层只收字符串；长度与 H7 同款防御归 closure 校验链。
   */
  readonly gist?: string | undefined;
}

/**
 * 线协议序号字段形态非法（适配器结构性 strict 拒收）。
 *
 * 继承既有 `SchemaError`（可重试标记，不代表数据永久不可修）；与
 * `UnavailableError`（端口不可用 / 超时）instanceof 可区分。closure 侧再包装成
 * `EventSerialReferenceError` 并补合法范围，只触发一次轮内重取。
 */
export class AnchorSerialWireError extends SchemaError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

/** 单次调用选项（由调用方给，不是模型参数）。 */
export interface LLMSummarizeOptions {
  /**
   * 取消信号 —— 调用方超时后据此中断底层请求。
   *
   * 端口**应当**透传给底层（能取消就取消，别留悬挂连接）；
   * 不透传也不影响正确性：调用方自己有超时闸，超时即按失败处理。
   */
  readonly signal?: AbortSignal | undefined;
}

/** 摘要端口。 */
export interface LLMPort {
  /**
   * 调一次模型产出摘要 + 关键点 + 锚点序号。
   *
   * 失败即抛错：调用方负责退避重试，不得用占位文案糊过去。
   *
   * **不得无限期挂住**：调用方有硬超时（设计稿 v1.1 §6.3.1 纪律①），
   * 超时按一次失败处理。实现方拿到 `signal` 时应当中断底层请求。
   */
  summarize(request: LLMSummarizeRequest, options?: LLMSummarizeOptions): Promise<LLMSummarizeResponse>;
}

/**
 * 别名：任务卡口径的「输入 / 结果 / 记录」三件套，与上面同一组类型。
 *
 * 保留别名是为了让按任务卡命名取用的调用方不必改写；类型本身完全同形。
 */
export type SummarizeInput = LLMSummarizeRequest;
export type SummarizeResult = LLMSummarizeResponse;
/** 一次摘要产出的记录（摘要 + 关键点 + 锚点序号）。 */
export type SummarizeRecord = LLMSummarizeResponse;
