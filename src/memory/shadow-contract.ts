/**
 * 影子观测写面的**契约校验**（L4 批 1 从旧 shadow-write.ts 抽出迁移保留）。
 *
 * 旧影子 JSONL 落盘实现随旧检索栈归档（新影子词日志随批 3 影子期前置改造落位），
 * 但「入参白名单七字段 + 受控状态/原因码枚举」是跨批次 fail-closed 纪律，
 * 由 tests/assembly/topology-removal.test.ts 等架构守卫红测保护，故在此单点保留。
 *
 * 纯函数，零 IO，不 import 任何库柄；禁止在此扩展写面（新增原因码须先登记）。
 */
import { IntegrityError } from '../core/errors.ts';
import type { CountScope, GatedStatus, GateReasonCode } from './types.ts';

/** 影子观测入参七字段白名单（运行时键集超出即拒，杜绝路径形参/原文走私）。 */
const SHADOW_INPUT_KEYS: readonly string[] = [
  'termNorm',
  'gatedStatus',
  'candidateCount',
  'countScope',
  'acceptedCount',
  'rejectedReasonCodes',
  'observedMs',
];

/** 受控状态枚举（与 types.GatedStatus 联合逐字对应，运行时 fail-closed）。 */
export const GATED_STATUS_VALUES: readonly GatedStatus[] = ['hit', 'abstain', 'no-match'];

/** 写入侧口径白名单：仅 gated-full（门过滤前全集），防截断口径污染新样本。 */
const WRITABLE_COUNT_SCOPE_VALUES: readonly CountScope[] = ['gated-full'];

/** 受控原因码枚举（与 types.GateReasonCode 联合逐字对应）。 */
export const GATE_REASON_VALUES: readonly GateReasonCode[] = [
  'empty-query',
  'zero-lexical-hit',
  'all-rejected',
  'exact-alias-pass',
  'fts-word-boundary-pass',
  'ascii-no-word-boundary',
  'like-only-weak-match',
  'missing-cue-text',
];

/** 影子观测入参形状（白名单七字段，逐字沿用）。 */
export interface ShadowObservationInput {
  readonly termNorm: string;
  readonly gatedStatus: GatedStatus;
  readonly candidateCount: number;
  readonly countScope: CountScope;
  readonly acceptedCount: number;
  readonly rejectedReasonCodes: readonly GateReasonCode[];
  readonly observedMs: number;
}

/** 运行时严格白名单 + 字段校验（纯函数，与 miss.validateMissInput 同构）。 */
export function validateShadowInput(input: ShadowObservationInput): void {
  if (input === null || typeof input !== 'object') {
    throw new IntegrityError('影子观测入参必须是对象');
  }
  for (const key of Object.keys(input)) {
    if (!SHADOW_INPUT_KEYS.includes(key)) {
      throw new IntegrityError(`影子观测入参含白名单外键：${key}（影子写面封闭，禁止路径形参/原始查询）`);
    }
  }
  if (typeof input.termNorm !== 'string' || input.termNorm.trim().length === 0) {
    throw new IntegrityError('影子观测 termNorm 必须是非空字符串');
  }
  if (!GATED_STATUS_VALUES.includes(input.gatedStatus)) {
    throw new IntegrityError(`影子观测 gatedStatus 非受控枚举：${String(input.gatedStatus)}`);
  }
  if (!WRITABLE_COUNT_SCOPE_VALUES.includes(input.countScope)) {
    throw new IntegrityError(
      `影子观测 countScope 只允许写入 ${WRITABLE_COUNT_SCOPE_VALUES.join('/')}：` +
        `收到 ${String(input.countScope)}（截断口径只属读取侧，禁止写成新样本）`,
    );
  }
  for (const field of ['candidateCount', 'acceptedCount'] as const) {
    const value = input[field];
    if (!Number.isInteger(value) || value < 0) {
      throw new IntegrityError(`影子观测 ${field} 必须是非负整数`);
    }
  }
  if (
    !Array.isArray(input.rejectedReasonCodes) ||
    input.rejectedReasonCodes.some((code) => !GATE_REASON_VALUES.includes(code))
  ) {
    throw new IntegrityError('影子观测 rejectedReasonCodes 必须是受控门原因码数组（杜撰码拒绝写入）');
  }
  if (typeof input.observedMs !== 'number' || !Number.isFinite(input.observedMs) || input.observedMs < 0) {
    throw new IntegrityError('影子观测 observedMs 必须是非负有限数（注入时钟）');
  }
}
