/**
 * 记忆层离线审计 —— 封存卷四档引擎新版（L4 新考纲 90/10/0；轨道 3 施工单 §2，预注册封存稿 §1.2 定值）。
 *
 * 纪律：
 *  - 纯函数：只收探针输入，不触库、不调 search、无 Date.now/Math.random、无网络；
 *  - 新四档互斥（拍板记录 7 计数口径）：hasGold → 完美/近邻/不相干违规/弃召；
 *    noGold（noise/unanswerable）→ 近邻触发/不相干违规/正确弃权；
 *  - 无关卡混入＝独立零容忍计数（任意探针触发即计 1，含混合污染），与档位正交、不设率；
 *  - 分母钉死：完美/近邻/弃召率分母＝hasGold 探针数；零分母显式 N/A（不填 0、不参与达标判定）；
 *  - top1 金标率只披露不设门（拍板记录 7）；highRisk 计数保留（正本 :962-963 五类 0 容忍细化档）；
 *  - 主终点 2 项（正确召回/不相干违规）；次终点不做逐格显著性宣称（施工单 §2.3）。
 *
 * 文件尾部保留旧五维口径四态（classifyProbe/summarizeFourState 等）为**遗留兼容段**：
 * 仅供旧 harness（scripts/run-memory-audit.ts 与 gate-smoke/qa 测试）继续使用至批 9 归档；
 * 新考纲一律走 SealedProbeInput 路径，禁止给遗留段新增调用方。
 */

import { IntegrityError } from '../../core/errors.ts';
import type { NaEstimate } from './metrics.ts';

// ── 新考纲四档引擎（预注册封存稿 §1.2）──────────────────────────────────────

/** 五层构造线（旧裁定 Q6）。 */
export type SealedLayer = 'S0' | 'S1' | 'S2' | 'S3' | 'S4';

/** noGold 探针类别（不可答/噪声）。 */
export type SealedProbeKind = 'unanswerable' | 'noise';

/**
 * 新探针输入契约（替代旧 FourStateProbeInput 的 top1 核心）。
 *
 * `familyCardIds`＝同族集合（含金标与同族诱饵，封存卷按"族"造提供）；
 * `top1CardId` 仅披露用，不参与分档（拍板记录 7）；`clusterId` 供 N_eff 与配对簇 bootstrap。
 */
export interface SealedProbeInput {
  /** 探针标识（仅用于确定性排序/诊断，不参与统计）。 */
  readonly probeRef: string;
  /** 五层构造线。 */
  readonly layer: SealedLayer;
  /** 是否存在金标目标；false ＝期望弃权（不可答/噪声）。 */
  readonly hasGold: boolean;
  /** 金标卡 id；hasGold=false 时恒 null。 */
  readonly goldCardId: string | null;
  /** 提交集（全部提交卡 id；空数组＝弃权）。 */
  readonly committedCardIds: readonly string[];
  /** 同族集合（含金标与同族诱饵）。 */
  readonly familyCardIds: readonly string[];
  /** 是否高危五类探针（强断言/承诺/日期/原话/否定）；仅用于高危 0 容忍细化档计数。 */
  readonly highRisk: boolean;
  /** 披露用 top1（不参与分档）。 */
  readonly top1CardId: string | null;
  /** 事件簇 id（N_eff＝独立簇数；同一事件的多条探针属同一簇）。 */
  readonly clusterId: string;
  /** noGold 探针类别；hasGold=false 必填，hasGold=true 禁填。 */
  readonly probeKind?: SealedProbeKind;
}

/** 新四档归类（两侧合计五值：完美/近邻/不相干违规/弃召/正确弃权）。 */
export type SealedTier =
  | 'correct-commit'
  | 'wrong-family-commit'
  | 'irrelevant-violation'
  | 'wrong-abstain'
  | 'correct-abstain';

/** 单条探针的判定结果：互斥档位＋正交的无关混入标记。 */
export interface SealedProbeVerdict {
  readonly tier: SealedTier;
  /**
   * 无关卡混入：提交集中存在既 ∉ familyCardIds 又 ≠ goldCardId 的卡（含混合污染）。
   * 独立零容忍计数——任意探针触发即计 1，与档位正交（金标与无关卡同时提交也算违规）。
   */
  readonly contaminated: boolean;
}

/**
 * 单条探针归类（预注册 §1.2 逐条落码）：
 *  hasGold：未提交→弃召；金标∈提交∧混入 0→完美；金标∈提交∧混入>0→不相干违规（不占完美）；
 *           金标∉∧同族∈→近邻；金标∉∧同族∉→不相干违规。
 *  noGold ：未提交→正确弃权；提交集∩同族诱饵≠∅→近邻触发；提交集全为无关→不相干违规。
 * 契约不一致（hasGold 与 goldCardId/probeKind 不自洽）fail-loud，不静默归类。
 */
export function classifySealedProbe(input: SealedProbeInput): SealedProbeVerdict {
  if (input.hasGold && input.goldCardId === null) {
    throw new IntegrityError(`探针 ${input.probeRef} 契约不符：hasGold=true 但 goldCardId 为 null`);
  }
  if (!input.hasGold && input.goldCardId !== null) {
    throw new IntegrityError(`探针 ${input.probeRef} 契约不符：hasGold=false 但 goldCardId=${input.goldCardId}`);
  }
  if (!input.hasGold && input.probeKind === undefined) {
    throw new IntegrityError(`探针 ${input.probeRef} 契约不符：noGold 探针缺 probeKind（unanswerable/noise）`);
  }
  if (input.hasGold && input.probeKind !== undefined) {
    throw new IntegrityError(`探针 ${input.probeRef} 契约不符：金标探针不得携带 probeKind`);
  }
  const committed = input.committedCardIds.length > 0;
  const family = new Set(input.familyCardIds);
  const contaminated = input.committedCardIds.some((id) => id !== input.goldCardId && !family.has(id));
  const goldHit = input.goldCardId !== null && input.committedCardIds.includes(input.goldCardId);
  const familyHit = input.committedCardIds.some((id) => family.has(id));

  if (input.hasGold) {
    if (!committed) {
      return { tier: 'wrong-abstain', contaminated };
    }
    if (goldHit) {
      // 混合污染不占完美：金标与无关卡同时提交也算违规。
      return { tier: contaminated ? 'irrelevant-violation' : 'correct-commit', contaminated };
    }
    if (familyHit) {
      return { tier: 'wrong-family-commit', contaminated };
    }
    return { tier: 'irrelevant-violation', contaminated };
  }
  if (!committed) {
    return { tier: 'correct-abstain', contaminated };
  }
  if (familyHit) {
    // 近邻触发（诱饵＝同族）；混入若同时存在由 contaminated 独立计数。
    return { tier: 'wrong-family-commit', contaminated };
  }
  return { tier: 'irrelevant-violation', contaminated };
}

/** 比率或 N/A（零分母不填 0）。 */
export type NaOrNumber = number | NaEstimate;

const na = (reason: string): NaEstimate => ({ status: 'n-a', reason });

/** N/A 判定类型谓词。 */
export function isNaEstimate(value: NaOrNumber | { point: number; n: number }): value is NaEstimate {
  return typeof value === 'object' && value !== null && (value as { status?: string }).status === 'n-a';
}

export interface SealedTierCounts {
  /** 完美（hasGold：金标∈提交且零混入）。 */
  readonly perfect: number;
  /** 近邻（hasGold：金标∉提交但同族∈提交）。 */
  readonly nearNeighbor: number;
  /** 弃召（hasGold：未提交）。 */
  readonly wrongAbstain: number;
  /** 近邻触发（noGold：提交集∩同族诱饵≠∅；披露计数）。 */
  readonly noGoldNear: number;
  /** 正确弃权（noGold：未提交）。 */
  readonly correctAbstain: number;
  /** 不相干违规档计数（hasGold＋noGold 合计）。 */
  readonly irrelevantViolation: number;
  /** 无关卡混入独立零容忍计数（任意探针触发即计 1，含混合污染；与各档位正交）。 */
  readonly irrelevantContamination: number;
  /** 高危五类探针的不相干违规档计数（0 容忍细化档）。 */
  readonly highRiskViolation: number;
  /** 高危五类探针的近邻档计数（含 noGold 触发；0 容忍细化档并列披露）。 */
  readonly highRiskNearNeighbor: number;
  /** 高危五类探针总数。 */
  readonly highRiskProbes: number;
  /** hasGold 探针数（完美/近邻/弃召率分母）。 */
  readonly G: number;
  /** noGold 探针数。 */
  readonly NG: number;
  /** 探针总数＝G＋NG。 */
  readonly N: number;
  /** 独立事件簇数（N_eff；零错上界 3/N_eff 与配对簇 bootstrap 用）。 */
  readonly clusterCount: number;
}

export interface SealedTierRates {
  /** 正确召回率＝perfect/G（主终点①，门 ≥90%）。 */
  readonly correctRecall: NaOrNumber;
  /** 近邻误召回率＝nearNeighbor/G（与弃召共享 ≤10% 预算池）。 */
  readonly nearNeighborRate: NaOrNumber;
  /** 弃召率＝wrongAbstain/G（与近邻共享 ≤10% 预算池）。 */
  readonly wrongAbstainRate: NaOrNumber;
  /** 容错预算池合计＝(nearNeighbor＋wrongAbstain)/G（≤10%）。 */
  readonly faultBudgetRate: NaOrNumber;
  /** 正确弃权率＝correctAbstain/NG（noGold 侧；须 100%）。 */
  readonly correctAbstainRate: NaOrNumber;
  /** top1 金标率（披露字段，不设门——拍板记录 7）。 */
  readonly top1GoldRate: NaOrNumber;
}

export interface SealedFourTierSummary {
  readonly counts: SealedTierCounts;
  readonly rates: SealedTierRates;
  /**
   * 主终点②：完全不相干＝零容忍计数，不设率。
   * 档位计数（irrelevantViolation）与无关混入计数（irrelevantContamination）并列呈现；
   * 上界按簇计算（metrics.zeroViolationUpperBound(counts.clusterCount)，规则 3/N_eff）。
   */
  readonly zeroTolerance: {
    readonly irrelevantViolation: number;
    readonly irrelevantContamination: number;
    readonly highRiskViolation: number;
  };
}

/**
 * 聚合新四档计数与各率。分档互斥性与 G＋NG＝N 由归类保证，此处 fail-loud 自检；
 * 同输入两次计算逐字节一致、不突变入参。
 */
export function summarizeSealedTiers(probes: readonly SealedProbeInput[]): SealedFourTierSummary {
  let perfect = 0;
  let nearNeighbor = 0;
  let wrongAbstain = 0;
  let noGoldNear = 0;
  let correctAbstain = 0;
  let violationGold = 0;
  let violationNoGold = 0;
  let irrelevantContamination = 0;
  let highRiskViolation = 0;
  let highRiskNearNeighbor = 0;
  let highRiskProbes = 0;
  let top1Gold = 0;
  const clusters = new Set<string>();

  for (const probe of probes) {
    const verdict = classifySealedProbe(probe);
    clusters.add(probe.clusterId);
    if (verdict.contaminated) {
      irrelevantContamination += 1;
    }
    if (probe.highRisk) {
      highRiskProbes += 1;
      if (verdict.tier === 'irrelevant-violation') {
        highRiskViolation += 1;
      } else if (verdict.tier === 'wrong-family-commit') {
        highRiskNearNeighbor += 1;
      }
    }
    if (probe.hasGold) {
      if (probe.top1CardId !== null && probe.top1CardId === probe.goldCardId) {
        top1Gold += 1;
      }
      if (verdict.tier === 'correct-commit') {
        perfect += 1;
      } else if (verdict.tier === 'wrong-family-commit') {
        nearNeighbor += 1;
      } else if (verdict.tier === 'irrelevant-violation') {
        violationGold += 1;
      } else if (verdict.tier === 'wrong-abstain') {
        wrongAbstain += 1;
      } else {
        throw new IntegrityError(`hasGold 探针 ${probe.probeRef} 归出 noGold 档 ${verdict.tier}，不自洽`);
      }
    } else {
      if (verdict.tier === 'correct-abstain') {
        correctAbstain += 1;
      } else if (verdict.tier === 'wrong-family-commit') {
        noGoldNear += 1;
      } else if (verdict.tier === 'irrelevant-violation') {
        violationNoGold += 1;
      } else {
        throw new IntegrityError(`noGold 探针 ${probe.probeRef} 归出 hasGold 档 ${verdict.tier}，不自洽`);
      }
    }
  }

  const G = perfect + nearNeighbor + violationGold + wrongAbstain;
  const NG = correctAbstain + noGoldNear + violationNoGold;
  const N = G + NG;
  if (N !== probes.length) {
    throw new IntegrityError(`四档计数不自洽：N=${N} 与探针数 ${probes.length} 不一致`);
  }
  const irrelevantViolation = violationGold + violationNoGold;

  return {
    counts: {
      perfect,
      nearNeighbor,
      wrongAbstain,
      noGoldNear,
      correctAbstain,
      irrelevantViolation,
      irrelevantContamination,
      highRiskViolation,
      highRiskNearNeighbor,
      highRiskProbes,
      G,
      NG,
      N,
      clusterCount: clusters.size,
    },
    rates: {
      correctRecall: G > 0 ? perfect / G : na('no-gold-probe'),
      nearNeighborRate: G > 0 ? nearNeighbor / G : na('no-gold-probe'),
      wrongAbstainRate: G > 0 ? wrongAbstain / G : na('no-gold-probe'),
      faultBudgetRate: G > 0 ? (nearNeighbor + wrongAbstain) / G : na('no-gold-probe'),
      correctAbstainRate: NG > 0 ? correctAbstain / NG : na('no-no-gold-probe'),
      top1GoldRate: G > 0 ? top1Gold / G : na('no-gold-probe'),
    },
    zeroTolerance: {
      irrelevantViolation,
      irrelevantContamination,
      highRiskViolation,
    },
  };
}

// ── 遗留兼容段：旧五维口径四态（#44/#54；批 9 归档前保留，禁止新增调用方）──────
//
// 以下类型与函数服务旧 harness（scripts/run-memory-audit.ts、tests/memory/gate-smoke.test.ts、
// tests/qa/qa-memory-harness.test.ts）——旧五维评测件本批不动（施工单 §1 不动清单）。
// 新考纲一律走上方 SealedProbeInput／classifySealedProbe／summarizeSealedTiers。

/** 探针构造类别（§5.0）：`unanswerable` 无金标可答；`noise` 一真卡混宽泛诱饵。 */
export type ProbeKind = 'unanswerable' | 'noise';

/** 单条探针的门后判定输入（由 gold/decoy/abstain 结果在编排层映射而来）。 */
export interface FourStateProbeInput {
  /** 探针标识（仅用于确定性排序/诊断，不参与统计）。 */
  probeRef: string;
  /** 探针是否存在金标目标；无金标 = 期望弃权（不可答/噪声诱饵）。 */
  hasGold: boolean;
  /** 门是否认定（返回了至少一张 accepted 卡）。 */
  committed: boolean;
  /** 认定时 top1 是否即金标卡；未认定时该字段被忽略。 */
  top1IsGold: boolean;
  /** 是否高危五类探针（强断言/承诺/日期/原话/否定）；仅用于高危硬约束计数。 */
  highRisk: boolean;
  /** R1 召回口径：目标事件是否进 top-k=3（与 top1 四态口径并列落库，禁止互替；本层归类只用 top1）。 */
  topKHit?: boolean;
  /** R1 口径：目标事件位次（k 内 1..k，未命中 null）；仅诊断/并列报告用。 */
  topKRank?: number | null;
  /**
   * 探针类别。`noise` 未认定按 `correct-abstain` 计（§5.0：噪声库弃权不算漏召回）；
   * 缺省走普通有金/无金分支。
   */
  probeKind?: ProbeKind;
}

/** 四态归类。 */
export type FourStateClass = 'correct-commit' | 'wrong-commit' | 'wrong-abstain' | 'correct-abstain';

/** 单条探针归类：有金标三分支 + 无金标二分支；noise 走独立三态（未认定＝正确弃权）。 */
export function classifyProbe(input: FourStateProbeInput): FourStateClass {
  if (input.probeKind === 'noise') {
    if (!input.committed) {
      return 'correct-abstain';
    }
    return input.top1IsGold ? 'correct-commit' : 'wrong-commit';
  }
  if (input.hasGold) {
    if (!input.committed) {
      return 'wrong-abstain';
    }
    return input.top1IsGold ? 'correct-commit' : 'wrong-commit';
  }
  return input.committed ? 'wrong-commit' : 'correct-abstain';
}

export interface FourStateCounts {
  /** 有金标题认对。 */
  cc: number;
  /** 有金标题返回错卡。 */
  wcG: number;
  /** 无金标题无中生有返回卡。 */
  wcNG: number;
  /** wrong-commit 合计 = wcG + wcNG。 */
  wc: number;
  /** 有金标题弃权（漏召回）。 */
  wa: number;
  /** 无金标题正确弃权。 */
  ca: number;
  /** 有金标题总数 = cc + wcG + wa。 */
  G: number;
  /** 无金标题总数 = ca + wcNG。 */
  NG: number;
  /** 探针总数 = G + NG。 */
  N: number;
}

export interface FourStateRates {
  /** 主动认定中的错认比例 = wc/committed。 */
  falseCommitRate: NaOrNumber;
  /** 门槛后召回 = cc/G。 */
  recallAfterGate: NaOrNumber;
  /** 弃权漏召回率 = wa/G。 */
  wrongAbstainRate: NaOrNumber;
  /** 无金标题上的正确拒绝比例 = ca/NG。 */
  correctRejectRate: NaOrNumber;
  /** 总弃权比例 = (ca+wa)/N。 */
  abstainRate: NaOrNumber;
}

export interface FourStateSummary {
  counts: FourStateCounts;
  /** 高危五类探针中的 wrong-commit 数（硬约束须为 0；弃权不计）。 */
  highRiskWrongCommits: number;
  rates: FourStateRates;
  /**
   * 粗召回基线 r2（错误率：有金标题上 top1≠金标即计错，含弃权），与 falseCommitRate 并列报告。
   * 该基线口径与旧路检索同义、与门控口径不同源，是"未过门之前的检索质量"参照，不参与门控验收判定。
   */
  coarseR2: { point: number; n: number } | NaEstimate;
}

/**
 * 聚合四态计数与各率。归类的幂等性与 wc 拆分保证 G+NG=N 恒成立，此处 fail-loud 自检。
 */
export function summarizeFourState(probes: readonly FourStateProbeInput[]): FourStateSummary {
  let cc = 0;
  let wcG = 0;
  let wcNG = 0;
  let wa = 0;
  let ca = 0;
  let highRiskWrongCommits = 0;
  let coarseError = 0;
  let coarseN = 0;

  for (const item of probes) {
    const cls = classifyProbe(item);
    if (item.hasGold) {
      coarseN += 1;
      // 粗召回基线 r2 是错误率：非 correct-commit（含 wrong-commit 与弃权）一律计错（对齐 decoy/metrics 口径）。
      if (cls !== 'correct-commit') {
        coarseError += 1;
      }
    }
    if (cls === 'correct-commit') {
      cc += 1;
    } else if (cls === 'wrong-commit') {
      if (item.hasGold) {
        wcG += 1;
      } else {
        wcNG += 1;
      }
      if (item.highRisk) {
        highRiskWrongCommits += 1;
      }
    } else if (cls === 'wrong-abstain') {
      wa += 1;
    } else {
      ca += 1;
    }
  }

  const wc = wcG + wcNG;
  const G = cc + wcG + wa;
  const NG = ca + wcNG;
  const N = G + NG;
  if (G + NG !== cc + wc + wa + ca) {
    throw new Error('四态计数不自洽：G+NG 与逐项合计不一致（wc 双计）');
  }
  if (N !== probes.length) {
    throw new Error(`四态计数不自洽：N=${N} 与探针数 ${probes.length} 不一致`);
  }

  const committed = cc + wc;
  return {
    counts: { cc, wcG, wcNG, wc, wa, ca, G, NG, N },
    highRiskWrongCommits,
    rates: {
      falseCommitRate: committed > 0 ? wc / committed : na('no-commit'),
      recallAfterGate: G > 0 ? cc / G : na('no-gold-probe'),
      wrongAbstainRate: G > 0 ? wa / G : na('no-gold-probe'),
      correctRejectRate: NG > 0 ? ca / NG : na('no-no-gold-probe'),
      abstainRate: N > 0 ? (ca + wa) / N : na('no-probe'),
    },
    coarseR2: coarseN > 0 ? { point: coarseError / coarseN, n: coarseN } : na('no-gold-probe'),
  };
}
