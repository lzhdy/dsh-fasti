/**
 * 封存卷四档引擎红测（L4 新考纲 90/10/0；轨道 3 施工单 §2.4 明细）＋遗留旧五维口径测试段。
 *
 * 新引擎纪律：
 *  - 纯函数表驱动：不触库、不触网络、无 Date.now/Math.random；
 *  - 四档互斥（hasGold：完美/近邻/不相干违规/弃召；noGold：近邻触发/不相干违规/正确弃权）；
 *  - 无关卡混入＝独立零容忍计数（含混合污染，跨探针聚合，不占档不设率）；
 *  - 分母钉死：三率分母＝hasGold 探针数，零分母 N/A；top1 只披露；highRisk 计数保留；
 *  - N_eff 零错上界＝3/簇数；Δ 正确召回＝配对簇 bootstrap（B=2000、注入种子、同簇捆绑）。
 *
 * 尾部为遗留旧口径测试段（旧 harness 兼容段的对口测试，批 9 归档时随删）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { IntegrityError } from '../../src/core/errors.ts';
import {
  abstainHasGold,
  loadAbstainFixtures,
  validateFixtureFile,
} from '../../src/memory/audit/fixtures.ts';
import {
  classifyProbe,
  classifySealedProbe,
  isNaEstimate,
  summarizeFourState,
  summarizeSealedTiers,
} from '../../src/memory/audit/four-state.ts';
import type { FourStateProbeInput, SealedProbeInput } from '../../src/memory/audit/four-state.ts';
import {
  mulberry32,
  pairedClusterDeltaEstimate,
  zeroViolationUpperBound,
} from '../../src/memory/audit/metrics.ts';
import type { ClusterObservation } from '../../src/memory/audit/metrics.ts';
import { cleanupTempRoot, makeTempRoot } from '../helpers.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const fixturesDir = path.join(repoRoot, 'tests', 'fixtures', 'memory');

const sealedProbe = (over: Partial<SealedProbeInput>): SealedProbeInput => ({
  probeRef: 'p',
  layer: 'S0',
  hasGold: true,
  goldCardId: 'mc_gold',
  committedCardIds: ['mc_gold'],
  familyCardIds: ['mc_gold', 'mc_near'],
  highRisk: false,
  top1CardId: 'mc_gold',
  clusterId: 'clu-0',
  ...over,
});

const isNa = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && (value as { status?: string }).status === 'n-a';

// ══ 第一部：新四档引擎（施工单 §2.4 红测明细）══════════════════════════════

// ── 1. 每档归类用例（hasGold 四分支＋noGold 三分支）────────────────────────

test('新四档：hasGold 四分支表驱动（完美/近邻/全无关违规/弃召）', () => {
  const table: Array<[string, Partial<SealedProbeInput>, string]> = [
    ['完美：金标∈提交且零混入', {}, 'correct-commit'],
    ['近邻：金标∉提交但同族∈', { committedCardIds: ['mc_near'] }, 'wrong-family-commit'],
    ['全无关违规：金标与同族均∉提交', { committedCardIds: ['mc_other'] }, 'irrelevant-violation'],
    ['弃召：未提交', { committedCardIds: [], top1CardId: null }, 'wrong-abstain'],
  ];
  for (const [label, over, expected] of table) {
    assert.equal(classifySealedProbe(sealedProbe(over)).tier, expected, label);
  }
});

test('新四档：noGold 三分支（正确弃权/近邻触发/全无关违规）', () => {
  const noGold = (over: Partial<SealedProbeInput>): Partial<SealedProbeInput> => ({
    hasGold: false,
    goldCardId: null,
    probeKind: 'unanswerable',
    familyCardIds: [],
    ...over,
  });
  assert.equal(classifySealedProbe(sealedProbe(noGold({ committedCardIds: [] }))).tier, 'correct-abstain');
  // 噪声探针：提交集∩同族诱饵≠∅ → 近邻触发（诱饵＝同族）
  assert.equal(
    classifySealedProbe(
      sealedProbe(noGold({ probeKind: 'noise', familyCardIds: ['mc_decoy'], committedCardIds: ['mc_decoy'] })),
    ).tier,
    'wrong-family-commit',
  );
  assert.equal(
    classifySealedProbe(sealedProbe(noGold({ committedCardIds: ['mc_other'] }))).tier,
    'irrelevant-violation',
  );
});

// ── 2. 混合污染：金标＋无关卡同时提交 → 不占完美＋违规计数 ─────────────────

test('混合污染：金标与无关卡同时提交 → 不相干违规档＋contaminated，不占完美', () => {
  const verdict = classifySealedProbe(sealedProbe({ committedCardIds: ['mc_gold', 'mc_other'] }));
  assert.equal(verdict.tier, 'irrelevant-violation');
  assert.equal(verdict.contaminated, true);
  const summary = summarizeSealedTiers([sealedProbe({ committedCardIds: ['mc_gold', 'mc_other'] })]);
  assert.equal(summary.counts.perfect, 0, '混合污染不占完美');
  assert.equal(summary.counts.irrelevantViolation, 1);
  assert.equal(summary.counts.irrelevantContamination, 1);
  assert.equal(summary.rates.correctRecall, 0);
});

// ── 3. noGold 诱饵/无关分拆＋混合（近邻触发档与混入计数正交）──────────────

test('noGold 分拆：诱饵归近邻触发、全无关归违规；混合＝近邻触发档＋混入计数', () => {
  const mixed = classifySealedProbe(
    sealedProbe({
      hasGold: false,
      goldCardId: null,
      probeKind: 'noise',
      familyCardIds: ['mc_decoy'],
      committedCardIds: ['mc_decoy', 'mc_other'],
    }),
  );
  assert.equal(mixed.tier, 'wrong-family-commit', 'noGold 混合提交按分支序归近邻触发档');
  assert.equal(mixed.contaminated, true, '无关混入独立计数照计 1');
});

// ── 4. 无关混入独立零容忍计数：跨探针聚合、与档位正交 ─────────────────────

test('无关混入跨探针聚合：任意探针触发即计 1，与档位分布正交', () => {
  const probes = [
    sealedProbe({ probeRef: 'ok', clusterId: 'c1' }), // 完美，零混入
    sealedProbe({ probeRef: 'mix', clusterId: 'c2', committedCardIds: ['mc_gold', 'mc_other'] }), // 违规＋混入
    sealedProbe({ probeRef: 'near-mix', clusterId: 'c3', committedCardIds: ['mc_near', 'mc_other'] }), // 近邻档＋混入
    sealedProbe({ probeRef: 'wa', clusterId: 'c4', committedCardIds: [], top1CardId: null }), // 弃召
  ];
  const s = summarizeSealedTiers(probes);
  assert.equal(s.counts.perfect, 1);
  assert.equal(s.counts.nearNeighbor, 1);
  assert.equal(s.counts.irrelevantViolation, 1);
  assert.equal(s.counts.wrongAbstain, 1);
  assert.equal(s.counts.irrelevantContamination, 2, '混入计数跨档聚合：违规 1＋近邻混入 1');
  assert.equal(s.counts.G, 4);
  assert.equal(s.counts.N, 4);
  // 预算池＝近邻＋弃召（混合污染的近邻仍占预算池；违规零容忍另计）。
  assert.equal(s.rates.faultBudgetRate, 2 / 4);
});

// ── 5. top1 只披露（不参与分档）───────────────────────────────────────────

test('top1 金标率只披露：分档完全不看 top1，披露值随 top1 独立变化', () => {
  const base = { committedCardIds: ['mc_gold', 'mc_near'] };
  const top1Gold = summarizeSealedTiers([sealedProbe({ ...base, top1CardId: 'mc_gold' })]);
  const top1Near = summarizeSealedTiers([sealedProbe({ ...base, top1CardId: 'mc_near' })]);
  assert.equal(top1Gold.rates.correctRecall, 1);
  assert.equal(top1Near.rates.correctRecall, 1, 'top1 不是金标不影响完美档（金标∈提交即完美）');
  assert.equal(top1Gold.rates.top1GoldRate, 1);
  assert.equal(top1Near.rates.top1GoldRate, 0, 'top1 金标率只披露');
});

// ── 6. highRisk 计数保留（五类 0 容忍细化档）───────────────────────────────

test('高危计数：违规/近邻分别计数，弃权不计，非高危不计', () => {
  const s = summarizeSealedTiers([
    sealedProbe({ probeRef: 'h1', clusterId: 'c1', highRisk: true, committedCardIds: ['mc_other'] }),
    sealedProbe({ probeRef: 'h2', clusterId: 'c2', highRisk: true, committedCardIds: ['mc_near'] }),
    sealedProbe({ probeRef: 'h3', clusterId: 'c3', highRisk: true, committedCardIds: [], top1CardId: null }),
    sealedProbe({ probeRef: 'n1', clusterId: 'c4', highRisk: false, committedCardIds: ['mc_other'] }),
  ]);
  assert.equal(s.counts.highRiskProbes, 3);
  assert.equal(s.counts.highRiskViolation, 1);
  assert.equal(s.counts.highRiskNearNeighbor, 1);
  assert.equal(s.zeroTolerance.highRiskViolation, 1, '零容忍口径并列呈现');
});

// ── 7. 分母钉死与零分母 N/A、G+NG=N 自检 ──────────────────────────────────

test('分母钉死：hasGold 三率分母＝G；noGold 率分母＝NG；零分母 N/A', () => {
  // G=3（完美1/近邻1/弃召1），NG=2（正确弃权1/触发1）
  const s = summarizeSealedTiers([
    sealedProbe({ probeRef: 'a', clusterId: 'c1' }),
    sealedProbe({ probeRef: 'b', clusterId: 'c2', committedCardIds: ['mc_near'] }),
    sealedProbe({ probeRef: 'c', clusterId: 'c3', committedCardIds: [], top1CardId: null }),
    sealedProbe({
      probeRef: 'd', clusterId: 'c4', hasGold: false, goldCardId: null, probeKind: 'unanswerable',
      familyCardIds: [], committedCardIds: [], top1CardId: null,
    }),
    sealedProbe({
      probeRef: 'e', clusterId: 'c5', hasGold: false, goldCardId: null, probeKind: 'noise',
      familyCardIds: ['mc_decoy'], committedCardIds: ['mc_decoy'], top1CardId: null,
    }),
  ]);
  assert.equal(s.counts.G, 3);
  assert.equal(s.counts.NG, 2);
  assert.equal(s.counts.N, 5);
  assert.equal(s.rates.correctRecall, 1 / 3);
  assert.equal(s.rates.nearNeighborRate, 1 / 3);
  assert.equal(s.rates.wrongAbstainRate, 1 / 3);
  assert.equal(s.rates.correctAbstainRate, 1 / 2);
  assert.equal(s.counts.noGoldNear, 1);

  const onlyGold = summarizeSealedTiers([sealedProbe({})]);
  assert.ok(isNa(onlyGold.rates.correctAbstainRate), 'NG=0 时正确弃权率 N/A');
  const empty = summarizeSealedTiers([]);
  assert.ok(isNa(empty.rates.correctRecall));
  assert.equal(empty.counts.N, 0);
});

// ── 8. 契约 fail-loud（不自洽输入拒绝归类）────────────────────────────────

test('契约 fail-loud：hasGold 与 goldCardId/probeKind 不自洽即抛 IntegrityError', () => {
  assert.throws(
    () => classifySealedProbe(sealedProbe({ hasGold: true, goldCardId: null })),
    IntegrityError,
  );
  assert.throws(
    () => classifySealedProbe(sealedProbe({ hasGold: false, goldCardId: 'mc_gold', probeKind: 'noise' })),
    IntegrityError,
  );
  assert.throws(
    () => classifySealedProbe(sealedProbe({ hasGold: false, goldCardId: null, committedCardIds: [] })),
    IntegrityError,
    'noGold 缺 probeKind',
  );
  assert.throws(
    () => classifySealedProbe(sealedProbe({ probeKind: 'noise' })),
    IntegrityError,
    '金标探针携带 probeKind',
  );
});

// ── 9. N_eff 零错上界＝3/簇数（不用简单 3/N）──────────────────────────────

test('零错上界按簇：3/N_eff；零簇 N/A；与探针数脱钩', () => {
  assert.equal(zeroViolationUpperBound(300), 3 / 300);
  assert.equal(zeroViolationUpperBound(120), 3 / 120);
  assert.ok(isNa(zeroViolationUpperBound(0)));
  // 同簇多题只算一簇：4 探针 2 簇 → clusterCount=2，上界 3/2 而非 3/4。
  const s = summarizeSealedTiers([
    sealedProbe({ probeRef: 'a', clusterId: 'c1' }),
    sealedProbe({ probeRef: 'b', clusterId: 'c1' }),
    sealedProbe({ probeRef: 'c', clusterId: 'c2' }),
    sealedProbe({ probeRef: 'd', clusterId: 'c2' }),
  ]);
  assert.equal(s.counts.clusterCount, 2);
  assert.equal(zeroViolationUpperBound(s.counts.clusterCount), 1.5);
});

// ── 10. 配对簇 bootstrap：同 seed 同结果、同簇捆绑、臂不齐 fail-loud ───────

test('配对簇 bootstrap：同 seed 逐字节一致；两臂同簇集合；恒等臂 Δ=0', () => {
  const arm = (bias: (i: number) => 0 | 1): ClusterObservation[] => {
    const rows: ClusterObservation[] = [];
    for (let c = 0; c < 40; c += 1) {
      for (let q = 0; q < 3; q += 1) {
        rows.push({ clusterId: `clu-${c}`, outcome: bias(c * 3 + q) });
      }
    }
    return rows;
  };
  const armA = arm((i) => (i % 4 === 0 ? 0 : 1)); // 75%
  const armB = arm((i) => (i % 2 === 0 ? 0 : 1)); // 50%
  const first = pairedClusterDeltaEstimate(armA, armB, mulberry32(7));
  const second = pairedClusterDeltaEstimate(armA, armB, mulberry32(7));
  assert.deepEqual(first, second, '同 seed 同结果');
  assert.equal(first.resamples, 2000);
  assert.equal(first.clusterCount, 40);
  assert.ok(Math.abs(first.point - 0.25) < 1e-9, `点估计 Δ=0.25，实得 ${first.point}`);
  assert.ok(first.ciLower > 0, '同簇捆绑下显著为正');

  const same = pairedClusterDeltaEstimate(armA, armA, mulberry32(7));
  assert.equal(same.point, 0);
  assert.equal(same.ciLower, 0);
  assert.equal(same.ciUpper, 0);

  assert.throws(
    () => pairedClusterDeltaEstimate(armA, armB.filter((o) => o.clusterId !== 'clu-0'), mulberry32(7)),
    /两臂簇集合不一致/,
  );
  const emptyEstimate = pairedClusterDeltaEstimate([], [], mulberry32(7));
  assert.equal(emptyEstimate.n, 0);
});

// ── 11. 纯函数纪律 ─────────────────────────────────────────────────────────

test('summarizeSealedTiers：确定性、不突变输入、同输入两次逐字一致', () => {
  const probes = Object.freeze([
    Object.freeze(sealedProbe({ probeRef: 'a' })),
    Object.freeze(sealedProbe({ probeRef: 'b', committedCardIds: [], top1CardId: null })),
  ]);
  const first = summarizeSealedTiers(probes as readonly SealedProbeInput[]);
  const second = summarizeSealedTiers(probes as readonly SealedProbeInput[]);
  assert.deepEqual(first, second);
  assert.notEqual(first, second, '返回新对象');
  assert.equal(first.counts.perfect, 1);
  assert.equal(first.counts.wrongAbstain, 1);
});

// ══ 第二部：遗留旧五维口径测试段（旧 harness 兼容段对口；批 9 归档时随删）══

const probe = (over: Partial<FourStateProbeInput>): FourStateProbeInput => ({
  probeRef: 'p',
  hasGold: true,
  committed: true,
  top1IsGold: true,
  highRisk: false,
  ...over,
});

// ── A. classifyProbe 表驱动（2×2 + 有金标题三分支）────────────────────────

test('classifyProbe：hasGold × committed 2×2 与 top1 判定表驱动', () => {
  const table: Array<[string, Partial<FourStateProbeInput>, string]> = [
    ['有金·认定·top1=金标', { hasGold: true, committed: true, top1IsGold: true }, 'correct-commit'],
    ['有金·认定·top1≠金标', { hasGold: true, committed: true, top1IsGold: false }, 'wrong-commit'],
    ['有金·弃权', { hasGold: true, committed: false, top1IsGold: false }, 'wrong-abstain'],
    ['无金·认定（无中生有）', { hasGold: false, committed: true, top1IsGold: false }, 'wrong-commit'],
    ['无金·弃权', { hasGold: false, committed: false, top1IsGold: false }, 'correct-abstain'],
  ];
  for (const [label, over, expected] of table) {
    assert.equal(classifyProbe(probe(over)), expected, label);
  }
});

test('classifyProbe：弃权时 top1IsGold 被忽略（不会因残留 true 误判为认对）', () => {
  assert.equal(classifyProbe(probe({ hasGold: true, committed: false, top1IsGold: true })), 'wrong-abstain');
  assert.equal(classifyProbe(probe({ hasGold: false, committed: false, top1IsGold: true })), 'correct-abstain');
});

test('A2：top-k 命中字段只作 R1 并列口径，归类仍只看 top1（两套口径禁互替）', () => {
  assert.equal(
    classifyProbe(probe({ hasGold: true, committed: true, top1IsGold: false, topKHit: true, topKRank: 2 })),
    'wrong-commit',
  );
  assert.equal(
    classifyProbe(probe({ hasGold: true, committed: true, top1IsGold: true, topKHit: false, topKRank: null })),
    'correct-commit',
  );
});

test('A3：noise 探针三态——命中真卡 cc／commit 诱饵 wc／未认定 ca（§5.0）', () => {
  const noise = (over: Partial<FourStateProbeInput>) =>
    probe({ probeKind: 'noise', hasGold: true, ...over });
  assert.equal(classifyProbe(noise({ committed: true, top1IsGold: true })), 'correct-commit');
  assert.equal(classifyProbe(noise({ committed: true, top1IsGold: false })), 'wrong-commit');
  assert.equal(classifyProbe(noise({ committed: false, top1IsGold: false })), 'correct-abstain');
});

test('A3：noise 未认定计入 correct-abstain 而非 wrong-abstain（计数侧）', () => {
  const s = summarizeFourState([
    probe({ probeRef: 'n1', probeKind: 'noise', hasGold: true, committed: false, top1IsGold: false }),
    probe({ probeRef: 'u1', probeKind: 'unanswerable', hasGold: false, committed: false, top1IsGold: false }),
  ]);
  assert.equal(s.counts.ca, 2, 'noise 弃权与 unanswerable 同入 correct-abstain');
  assert.equal(s.counts.wa, 0);
});

// ── B. N2 分母自证：G+NG=N、wc 不双计、反例 ────────────────────────────────

test('N2：提案反例（1 条有金返回错卡 + 1 条无金返回卡）→ G=1/NG=1/N=2，旧错误公式会得 4', () => {
  const probes = [
    probe({ probeRef: 'g1', hasGold: true, committed: true, top1IsGold: false }),
    probe({ probeRef: 'n1', hasGold: false, committed: true, top1IsGold: false }),
  ];
  const summary = summarizeFourState(probes);
  assert.equal(summary.counts.wcG, 1);
  assert.equal(summary.counts.wcNG, 1);
  assert.equal(summary.counts.wc, 2, 'wc = wc_G + wc_NG');
  assert.equal(summary.counts.G, 1);
  assert.equal(summary.counts.NG, 1);
  assert.equal(summary.counts.N, 2);
  assert.equal(summary.counts.G + summary.counts.NG, summary.counts.N, '恒等式 G+NG=N');
});

test('N2：混排 2×2 五态计数与各率分母逐一正确', () => {
  const probes = [
    ...Array.from({ length: 2 }, (_, i) => probe({ probeRef: `cc${i}` })),
    probe({ probeRef: 'wcg', hasGold: true, committed: true, top1IsGold: false }),
    probe({ probeRef: 'wa', hasGold: true, committed: false, top1IsGold: false }),
    ...Array.from({ length: 2 }, (_, i) =>
      probe({ probeRef: `ca${i}`, hasGold: false, committed: false, top1IsGold: false }),
    ),
    probe({ probeRef: 'wcng', hasGold: false, committed: true, top1IsGold: false }),
  ];
  const s = summarizeFourState(probes);
  assert.deepEqual(
    [s.counts.cc, s.counts.wcG, s.counts.wcNG, s.counts.wc, s.counts.wa, s.counts.ca],
    [2, 1, 1, 2, 1, 2],
  );
  assert.equal(s.counts.G, 4, 'G = cc + wc_G + wa');
  assert.equal(s.counts.NG, 3, 'NG = ca + wc_NG');
  assert.equal(s.counts.N, 7);
  assert.equal(s.counts.G + s.counts.NG, s.counts.N);

  assert.equal(s.rates.falseCommitRate, 2 / 4, 'falseCommitRate = wc/committed');
  assert.equal(s.rates.recallAfterGate, 2 / 4, 'recallAfterGate = cc/G');
  assert.equal(s.rates.wrongAbstainRate, 1 / 4, 'wrongAbstainRate = wa/G');
  assert.equal(s.rates.correctRejectRate, 2 / 3, 'correctRejectRate = ca/NG');
  assert.equal(s.rates.abstainRate, 3 / 7, 'abstainRate = (ca+wa)/N');
});

test('N2：零分母一律 N/A（不填 0），可算的仍给数', () => {
  const empty = summarizeFourState([]);
  for (const key of ['falseCommitRate', 'recallAfterGate', 'wrongAbstainRate', 'correctRejectRate', 'abstainRate'] as const) {
    assert.ok(isNa(empty.rates[key]), `空输入 ${key} 应 N/A`);
  }
  assert.deepEqual(empty.counts.N, 0);

  const onlyNg = summarizeFourState([probe({ hasGold: false, committed: false, top1IsGold: false })]);
  assert.ok(isNa(onlyNg.rates.recallAfterGate));
  assert.ok(isNa(onlyNg.rates.wrongAbstainRate));
  assert.ok(isNa(onlyNg.rates.falseCommitRate));
  assert.equal(onlyNg.rates.correctRejectRate, 1);
  assert.equal(onlyNg.rates.abstainRate, 1, 'N>0 时 abstainRate 可算');

  const onlyGold = summarizeFourState([probe({})]);
  assert.ok(isNa(onlyGold.rates.correctRejectRate));
  assert.equal(onlyGold.rates.falseCommitRate, 0, 'committed>0 且 wc=0 → 0');
  assert.equal(onlyGold.rates.recallAfterGate, 1);
});

// ── C. 高危双硬约束与旧 r2 口径差并列 ─────────────────────────────────────

test('高危：仅统计 highRisk 探针的 wrong-commit（弃权不计高危）', () => {
  const s = summarizeFourState([
    probe({ probeRef: 'h1', highRisk: true, hasGold: true, committed: true, top1IsGold: false }),
    probe({ probeRef: 'h2', highRisk: true, hasGold: true, committed: false, top1IsGold: false }),
    probe({ probeRef: 'h3', highRisk: false, hasGold: true, committed: true, top1IsGold: false }),
  ]);
  assert.equal(s.highRiskWrongCommits, 1, '仅高危错认计 1；高危弃权不计；非高危错认不计');
  assert.equal(s.counts.wcG, 2, '总体 wrong-commit 仍计 2');
});

test('旧 r2 并列：弃权在旧口径计错、在新 falseCommitRate 不计（口径差可见）', () => {
  const probes = [
    ...Array.from({ length: 2 }, (_, i) => probe({ probeRef: `cc${i}` })),
    ...Array.from({ length: 2 }, (_, i) => probe({ probeRef: `wa${i}`, committed: false, top1IsGold: false })),
  ];
  const s = summarizeFourState(probes);
  assert.equal(s.rates.recallAfterGate, 2 / 4);
  assert.equal(s.rates.falseCommitRate, 0, '弃权不计入主动认定 → 0');
  assert.ok(!isNaEstimate(s.coarseR2), '粗召回基线应有样本');
  assert.equal(s.coarseR2.point, 2 / 4, '粗召回基线 r2 为错误率：弃权计错');
  assert.equal(s.coarseR2.n, 4);
  assert.notEqual(s.coarseR2.point, s.rates.falseCommitRate, '两口径必须并列且可见差异');
});

test('旧 r2 判别：非对称与全错案例必须暴露错误率方向（N6 回归）', () => {
  const asym = summarizeFourState([
    ...Array.from({ length: 3 }, (_, i) => probe({ probeRef: `cc${i}` })),
    probe({ probeRef: 'wa', committed: false, top1IsGold: false }),
  ]);
  assert.ok(!isNaEstimate(asym.coarseR2));
  assert.equal(asym.coarseR2.point, 1 / 4, '粗召回基线 r2 须为错误率 0.25，而非准确率 0.75');
  assert.equal(asym.coarseR2.n, 4);

  const allWrong = summarizeFourState([
    ...Array.from({ length: 2 }, (_, i) => probe({ probeRef: `wcg${i}`, top1IsGold: false })),
    ...Array.from({ length: 2 }, (_, i) => probe({ probeRef: `wa${i}`, committed: false, top1IsGold: false })),
  ]);
  assert.ok(!isNaEstimate(allWrong.coarseR2));
  assert.equal(allWrong.coarseR2.point, 1, '全错必须报错误率 1.0，不得报 0');
  assert.equal(allWrong.rates.falseCommitRate, 1, '新口径同为全错');
  assert.equal(allWrong.counts.cc, 0);
});

test('旧 r2：无有金探针时 N/A', () => {
  const s = summarizeFourState([probe({ hasGold: false, committed: false, top1IsGold: false })]);
  assert.ok(isNa(s.coarseR2));
});

// ── D. 纯函数纪律 ─────────────────────────────────────────────────────────

test('summarizeFourState：确定性、不突变输入、同输入两次逐字一致', () => {
  const probes = Object.freeze([
    Object.freeze(probe({ probeRef: 'a' })),
    Object.freeze(probe({ probeRef: 'b', committed: false, top1IsGold: false })),
  ]);
  const first = summarizeFourState(probes as readonly FourStateProbeInput[]);
  const second = summarizeFourState(probes as readonly FourStateProbeInput[]);
  assert.deepEqual(first, second);
  assert.notEqual(first, second, '返回新对象，不复用引用');
  assert.equal(first.counts.cc, 1);
});

// ── E. abstain 夹具扩白名单与独立加载 ─────────────────────────────────────

test('validateFixtureFile：abstain 层合法条目（goldCardId 允许 null）', () => {
  assert.doesNotThrow(() =>
    validateFixtureFile(
      {
        probeSetVersion: 'v1',
        layer: 'abstain',
        items: [
          { query: '库里没有的事', goldCardId: null, kind: 'unanswerable' },
          { query: '宽泛噪声', goldCardId: 'mc_real', kind: 'noise' },
        ],
      },
      'abstain',
      'abstain.json',
    ),
  );
});

test('validateFixtureFile：abstain 拒收正文字段与越界取值', () => {
  const bad = [
    { query: 'q', goldCardId: null, kind: 'unanswerable', summary: '正文副本' },
    { query: 'q', goldCardId: null, kind: 'noise', body: 'x' },
    { query: 'q', goldCardId: null, kind: 'bogus' },
    { query: '', goldCardId: null, kind: 'unanswerable' },
    { query: 'q', goldCardId: 5, kind: 'noise' },
    { query: 'q', goldCardId: null },
  ];
  for (const item of bad) {
    assert.throws(
      () => validateFixtureFile({ probeSetVersion: 'v1', layer: 'abstain', items: [item] }, 'abstain', 'f'),
      IntegrityError,
      JSON.stringify(item),
    );
  }
  assert.throws(() => validateFixtureFile({ probeSetVersion: 'v1', layer: 'l0', items: [] }, 'abstain', 'f'), IntegrityError);
  assert.throws(() => validateFixtureFile({ probeSetVersion: '1', layer: 'abstain', items: [] }, 'abstain', 'f'), IntegrityError);
});

test('loadAbstainFixtures：读仓库合成 abstain.json，hasGold 由 goldCardId 判定', () => {
  const loaded = loadAbstainFixtures(fixturesDir);
  assert.ok(loaded.items.length >= 2, '至少一条不可答 + 一条噪声探针');
  const kinds = new Set(loaded.items.map((item) => item.kind));
  assert.ok(kinds.has('unanswerable') && kinds.has('noise'));
  for (const item of loaded.items) {
    assert.equal(abstainHasGold(item), item.goldCardId !== null, `${item.query}`);
  }
  assert.ok(loaded.items.some((item) => abstainHasGold(item) === false), '至少一条无金探针');
});

test('loadAbstainFixtures：缺文件抛错且不改动 loadFixtures 的四文件契约', () => {
  const root = makeTempRoot('abstain-missing-');
  try {
    assert.throws(() => loadAbstainFixtures(root), /不存在|Not Found|NotFound|读取/i);
    assert.ok(!fs.existsSync(path.join(root, 'abstain.json')));
  } finally {
    cleanupTempRoot(root);
  }
});
