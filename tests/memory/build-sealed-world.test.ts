/**
 * 封存卷合成世界构造器红测（轨道 3 施工单 §3.3 明细）。
 *
 * 明细：同 seed 同世界（逐字节）／簇结构达标（≥120 簇、每簇近邻对）／五层配比达标（每层 ≥60）／
 * 校验器拒收子串样本／holdout 与主卷零重叠；另覆盖 CLI 落盘、实体维度、诱饵对客观近邻度。
 *
 * 纪律：全部测试使用临时目录，绝不读写真实数据目录；纯构造路径不触文件系统。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { IntegrityError } from '../../src/core/errors.ts';
import {
  HOLDOUT_CLUSTERS,
  HOLDOUT_PER_LAYER,
  MAIN_CLUSTERS,
  NOISE_PROBES,
  PROBES_PER_LAYER,
  SEALED_WORLD_SEED,
  TOTAL_CLUSTERS,
  UNANSWERABLE_PROBES,
  assertSealedExamSound,
  buildSealedWorld,
  main,
  trigramJaccard,
} from '../../scripts/build-sealed-world.ts';
import type { SealedExam, SealedExamProbe } from '../../scripts/build-sealed-world.ts';
import { cleanupTempRoot, makeTempRoot } from '../helpers.ts';

// ── 1. 同 seed 同世界（逐字节）──────────────────────────────────────────────

test('确定性：同 seed 两次构造逐字节一致（全部产物文件）', () => {
  const first = buildSealedWorld();
  const second = buildSealedWorld();
  assert.equal(first.files.length, second.files.length);
  for (let i = 0; i < first.files.length; i += 1) {
    assert.equal(first.files[i]!.relPath, second.files[i]!.relPath);
    assert.equal(first.files[i]!.content, second.files[i]!.content, `${first.files[i]!.relPath} 逐字节一致`);
  }
  assert.equal(first.seed, SEALED_WORLD_SEED);
});

// ── 2. 簇结构达标（≥120 簇／每簇金标＋同族近邻）────────────────────────────

test('簇结构：140 簇＝主卷 120＋holdout 20；每簇 ≥2 卡且金标/近邻角色齐', () => {
  const build = buildSealedWorld();
  assert.equal(build.clusters.length, TOTAL_CLUSTERS);
  assert.equal(build.clusters.filter((c) => c.partition === 'main').length, MAIN_CLUSTERS);
  assert.equal(build.clusters.filter((c) => c.partition === 'holdout').length, HOLDOUT_CLUSTERS);
  assert.ok(MAIN_CLUSTERS >= 120, '主卷簇数 ≥120（旧裁定口径下限）');
  for (const cluster of build.clusters) {
    assert.ok(cluster.cards.length >= 2, `${cluster.clusterId} 每簇 ≥2 卡`);
    const roles = new Set(cluster.cards.map((c) => c.role));
    assert.ok(roles.has('gold') && roles.has('neighbor'), `${cluster.clusterId} 金标＋近邻结构`);
    assert.equal(cluster.cards[0]!.familyId, cluster.clusterId);
    assert.equal(cluster.cards[1]!.familyId, cluster.clusterId);
    // 实体维度：每簇一个人物实体（平台 id＋别名集）。
    assert.match(cluster.persona.platformId, /^u_\d{4}$/);
    assert.ok(cluster.persona.aliases.length >= 2);
  }
  // 实体全局唯一（人物二期考题的前提）。
  const entityIds = new Set(build.clusters.map((c) => c.persona.entityId));
  const names = new Set(build.clusters.map((c) => c.persona.displayName));
  assert.equal(entityIds.size, TOTAL_CLUSTERS);
  assert.equal(names.size, TOTAL_CLUSTERS, '140 簇人物全唯一命名');
});

// ── 3. 五层配比达标（每层 ≥60；总量 N≥300＋noGold 40＋holdout 40）───────────

test('考卷配比：主卷五层各 60 金标探针；noGold 40；holdout 40（五层各 8）', () => {
  const build = buildSealedWorld();
  const mainGold = build.mainProbes.filter((p) => p.kind === 'gold');
  assert.equal(mainGold.length, PROBES_PER_LAYER * 5);
  for (const layer of ['S0', 'S1', 'S2', 'S3', 'S4'] as const) {
    assert.equal(
      mainGold.filter((p) => p.layer === layer).length,
      PROBES_PER_LAYER,
      `${layer} 层 ${PROBES_PER_LAYER} 条`,
    );
    assert.equal(
      build.holdoutProbes.filter((p) => p.layer === layer).length,
      HOLDOUT_PER_LAYER,
      `holdout ${layer} 层 ${HOLDOUT_PER_LAYER} 条`,
    );
  }
  assert.equal(build.mainProbes.filter((p) => p.kind === 'unanswerable').length, UNANSWERABLE_PROBES);
  assert.equal(build.mainProbes.filter((p) => p.kind === 'noise').length, NOISE_PROBES);
  assert.ok(build.holdoutProbes.length >= 40);
  // S1 层占比 ≤25%（旧裁定 Q6：逐字片段只作 sanity）。
  assert.ok(mainGold.filter((p) => p.layer === 'S1').length / mainGold.length <= 0.25);
  // 每条金标探针 familyCardIds 含金标、且带 clusterId（N_eff 与配对簇 bootstrap 的前提）。
  for (const probe of mainGold) {
    assert.ok(probe.goldCardId !== null && probe.familyCardIds.includes(probe.goldCardId));
    assert.ok(probe.familyCardIds.length >= 2, '同族集合含金标与近邻诱饵');
    assert.ok(probe.clusterId.length > 0);
  }
});

// ── 4. 校验器拒收子串样本与各类违规（机械防自证 fail-loud）──────────────────

test('校验器：S2–S4 查询为金标索引文本连续子串即整卷拒收', () => {
  const build = buildSealedWorld();
  const cluster = build.clusters.find((c) => c.partition === 'main')!;
  const cue = cluster.goldEvent.keyPoints[1] ?? cluster.goldEvent.keyPoints[0]!;
  const badProbe: SealedExamProbe = {
    probeRef: 'p-evil-0',
    layer: 'S2',
    kind: 'gold',
    query: cue, // 整条照抄 key_point → 必为索引文本子串
    goldCardId: cluster.goldCardId,
    goldEventId: cluster.goldEvent.eventId,
    familyCardIds: [cluster.goldCardId, cluster.neighborCardId],
    clusterId: cluster.clusterId,
    highRisk: false,
    highRiskLabels: [],
    source: { kind: 'raw', ref: 'x' },
  };
  const exam: SealedExam = { schema: 'fasti-sealed-exam/1', seed: SEALED_WORLD_SEED, probes: [badProbe] };
  assert.throws(
    () => assertSealedExamSound(exam, build.clusters.flatMap((c) => c.cards)),
    IntegrityError,
  );
});

test('校验器：撰写源越白名单／金标悬空／noGold 带金标／S1 超占比均拒收', () => {
  const build = buildSealedWorld();
  const cards = build.clusters.flatMap((c) => c.cards);
  const cluster = build.clusters.find((c) => c.partition === 'main')!;
  const base: SealedExamProbe = {
    probeRef: 'p-x-0',
    layer: 'S3',
    kind: 'gold',
    query: cluster.s3Query,
    goldCardId: cluster.goldCardId,
    goldEventId: cluster.goldEvent.eventId,
    familyCardIds: [cluster.goldCardId, cluster.neighborCardId],
    clusterId: cluster.clusterId,
    highRisk: false,
    highRiskLabels: [],
    source: { kind: 'summary', ref: cluster.goldEvent.eventId },
  };
  const examOf = (probe: SealedExamProbe): SealedExam => ({
    schema: 'fasti-sealed-exam/1',
    seed: SEALED_WORLD_SEED,
    probes: [probe],
  });
  // 合法基线先放行（S3 同义改写本身应当过校验器）。
  assert.doesNotThrow(() => assertSealedExamSound(examOf(base), cards));
  // 撰写源越界：S3 声称源自 key_points（禁 key_points 出题）。
  assert.throws(
    () => assertSealedExamSound(examOf({ ...base, source: { kind: 'key_points', ref: 'x' } }), cards),
    IntegrityError,
  );
  // 金标悬空。
  assert.throws(
    () => assertSealedExamSound(examOf({ ...base, goldCardId: 'mc_void', familyCardIds: ['mc_void'] }), cards),
    IntegrityError,
  );
  // familyCardIds 不含金标。
  assert.throws(
    () => assertSealedExamSound(examOf({ ...base, familyCardIds: [cluster.neighborCardId] }), cards),
    IntegrityError,
  );
  // noGold 携带金标。
  assert.throws(
    () =>
      assertSealedExamSound(
        examOf({ ...base, kind: 'noise', goldCardId: cluster.goldCardId, source: { kind: 'authored', ref: 'x' } }),
        cards,
      ),
    IntegrityError,
  );
  // S1 超占比。
  const s1: SealedExamProbe = {
    ...base,
    layer: 'S1',
    query: '片',
    source: { kind: 'key_points', ref: 'x' },
    s1CharShare: 0.5,
  };
  assert.throws(() => assertSealedExamSound(examOf(s1), cards), IntegrityError);
});

// ── 5. holdout 与主卷零重叠＋封存标记 ──────────────────────────────────────

test('holdout：与主卷零重叠（probeRef 与 clusterId 双维度），封存标记与哈希入清单', () => {
  const build = buildSealedWorld();
  const mainRefs = new Set(build.mainProbes.map((p) => p.probeRef));
  const mainClusters = new Set(build.clusters.filter((c) => c.partition === 'main').map((c) => c.clusterId));
  for (const probe of build.holdoutProbes) {
    assert.ok(!mainRefs.has(probe.probeRef), `holdout ${probe.probeRef} 与主卷撞名`);
    assert.ok(!mainClusters.has(probe.clusterId), `holdout 簇 ${probe.clusterId} 泄漏进主卷`);
  }
  const holdoutFile = build.files.find((f) => f.relPath.endsWith('holdout-exam.sealed.json'))!;
  const parsed = JSON.parse(holdoutFile.content) as { sealed: boolean; probes: unknown[] };
  assert.equal(parsed.sealed, true, '封存标记');
  assert.equal(parsed.probes.length, build.holdoutProbes.length);
  const manifest = JSON.parse(build.files.find((f) => f.relPath === 'manifest.json')!.content) as {
    sha256: Record<string, string>;
    counts: { clusters: number };
  };
  assert.equal(manifest.counts.clusters, TOTAL_CLUSTERS);
  for (const key of ['world/events.jsonl', 'exam/sealed-exam.json', 'holdout/holdout-exam.sealed.json']) {
    assert.match(manifest.sha256[key]!, /^[0-9a-f]{64}$/, `${key} 哈希入清单`);
  }
});

// ── 6. 诱饵对：≥100 且近邻度客观可计量 ────────────────────────────────────

test('诱饵对 ≥100：按簇金标↔近邻配对，jaccard 落 (0,1] 且同族显著高于无关', () => {
  const build = buildSealedWorld();
  assert.ok(build.decoyPairs.length >= 100);
  for (const pair of build.decoyPairs) {
    assert.ok(pair.jaccard > 0 && pair.jaccard <= 1, `${pair.pairRef} jaccard=${pair.jaccard}`);
    assert.notEqual(pair.goldCardId, pair.decoyCardId);
  }
  // 同族近邻度显著高于跨模板无关对（近邻结构的客观计量；同模板跨变体本就同族，须取异模板对照）。
  const sample = build.decoyPairs[0]!;
  const sampleCluster = build.clusters.find((c) => c.clusterId === sample.clusterId)!;
  const other = build.clusters.find((c) => c.templateId !== sampleCluster.templateId)!;
  const crossJaccard = trigramJaccard(sampleCluster.cards[0]!.indexText, other.cards[0]!.indexText);
  assert.ok(sample.jaccard > crossJaccard, `同族 ${sample.jaccard} > 跨模板 ${crossJaccard}`);
});

// ── 7. CLI 落盘与重建守卫 ──────────────────────────────────────────────────

test('CLI：落盘全套产物＋标记；非空目录拒绝覆盖，--force-rebuild 只清带标记目录', async () => {
  const root = makeTempRoot('sealed-world-');
  try {
    await main(['--out', root]);
    for (const rel of [
      'world/events.jsonl',
      'world/experiences.jsonl',
      'world/cards.jsonl',
      'world/entities.jsonl',
      'exam/sealed-exam.json',
      'exam/decoy-pairs.json',
      'holdout/holdout-exam.sealed.json',
      'manifest.json',
      '.fasti-sealed-world.json',
    ]) {
      assert.ok(fs.existsSync(path.join(root, rel)), `${rel} 已落盘`);
    }
    // 落盘后再读回：事件行数＝280（140 簇 × 2）。
    const events = fs.readFileSync(path.join(root, 'world', 'events.jsonl'), 'utf8').trim().split('\n');
    assert.equal(events.length, TOTAL_CLUSTERS * 2);
    // 非空目录拒绝覆盖。
    await assert.rejects(() => main(['--out', root]), /拒绝覆盖/);
    // 带标记目录可 --force-rebuild，且重建产物与首次逐字节一致。
    const firstBytes = fs.readFileSync(path.join(root, 'exam', 'sealed-exam.json'), 'utf8');
    await main(['--out', root, '--force-rebuild']);
    assert.equal(fs.readFileSync(path.join(root, 'exam', 'sealed-exam.json'), 'utf8'), firstBytes);
    // 冻结 seed：改写种子即拒。
    await assert.rejects(() => main(['--out', root, '--seed', '1', '--force-rebuild']), /已冻结/);
  } finally {
    cleanupTempRoot(root);
  }
});
