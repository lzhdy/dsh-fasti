/**
 * 考卷构造缺陷修复红测（工位 4/4：宠物名跨家族重名 ＋ 同模板变体骨架词撞车；含近邻侧返工）。
 *
 * 强制断言（TDD 先红后绿）：
 *  1. 跨家族重名为 0：任一宠物名只出现在一个家族（簇）内；
 *  2. 同模板骨架词交集为 0：同模板任两变体的【金标＋近邻全量】骨架词集合互不相交；
 *  3. 族内判别：每族金标与近邻在骨架槽取值不同（同族近邻可客观计量，防回归）。
 *
 * 纪律：纯构造路径，内存内 buildSealedWorld(固定 seed)，不落任何正式卷产物、不触交接包留档。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  TOTAL_CLUSTERS,
  VARIANTS_PER_TEMPLATE,
  buildSealedWorld,
} from '../../scripts/build-sealed-world.ts';

interface SkeletonSide {
  readonly gold: readonly string[];
  readonly neighbor: readonly string[];
}

function skeletonOf(cluster: ReturnType<typeof buildSealedWorld>['clusters'][number]): SkeletonSide {
  // 守卫：双侧骨架词元数据必须已从构造器导出（缺失即红，防空跑通过）。
  assert.ok(
    cluster.skeleton !== null && Array.isArray(cluster.skeleton.gold) && Array.isArray(cluster.skeleton.neighbor),
    `${cluster.clusterId} 双侧骨架词元数据未从构造器导出`,
  );
  return cluster.skeleton as SkeletonSide;
}

// ── 强制断言 1：宠物名跨家族重名为 0 ─────────────────────────────────────────

test('跨家族重名为 0：每个宠物名只出现在一个家族（簇）内', () => {
  const build = buildSealedWorld();
  const owners = new Map<string, string[]>();
  for (const cluster of build.clusters) {
    const petName = cluster.petName;
    if (petName === null || petName === undefined) {
      continue;
    }
    const list = owners.get(petName) ?? [];
    list.push(cluster.clusterId);
    owners.set(petName, list);
  }
  // 守卫：世界中确有被统计的宠物名实体（否则断言形同空跑）。
  assert.ok(owners.size > 0, '世界中应存在宠物名实体可统计');
  for (const [name, clusters] of owners) {
    assert.equal(clusters.length, 1, `宠物名「${name}」跨家族复用：${clusters.join('、')}`);
  }
});

// ── 强制断言 2：同模板变体【金标＋近邻全量】骨架词交集为 0 ──────────────────

test('同模板骨架词交集为 0：同模板任两变体的金标＋近邻骨架词全集互不相交', () => {
  const build = buildSealedWorld();
  const byTemplate = new Map<string, Map<string, ReadonlySet<string>>>();
  for (const cluster of build.clusters) {
    const skeleton = skeletonOf(cluster);
    const words = new Set<string>([...skeleton.gold, ...skeleton.neighbor]);
    const perCluster = byTemplate.get(cluster.templateId) ?? new Map();
    perCluster.set(cluster.clusterId, words);
    byTemplate.set(cluster.templateId, perCluster);
  }
  for (const [templateId, perCluster] of byTemplate) {
    const clusterIds = [...perCluster.keys()];
    for (let i = 0; i < clusterIds.length; i += 1) {
      for (let j = i + 1; j < clusterIds.length; j += 1) {
        const left = perCluster.get(clusterIds[i]!)!;
        const right = perCluster.get(clusterIds[j]!)!;
        const overlap = [...left].filter((word) => right.has(word));
        assert.deepEqual(
          overlap,
          [],
          `${templateId} 变体 ${clusterIds[i]} ↔ ${clusterIds[j]} 骨架词撞车：${overlap.join('、')}`,
        );
      }
    }
  }
});

// ── 强制断言 3：族内判别——金标/近邻骨架槽取值不同 ──────────────────────────

test('族内判别：每族金标与近邻骨架词集合不相交（同族近邻字面可区分）', () => {
  const build = buildSealedWorld();
  for (const cluster of build.clusters) {
    const skeleton = skeletonOf(cluster);
    const gold = new Set(skeleton.gold);
    const neighbor = new Set(skeleton.neighbor);
    const overlap = [...gold].filter((word) => neighbor.has(word));
    assert.deepEqual(
      overlap,
      [],
      `${cluster.clusterId} 金标/近邻骨架词未区分：${overlap.join('、')}`,
    );
  }
});

// ── 补充断言：宠物名池耗尽守卫（每变体一名、全唯一）──────────────────────────

test('宠物名池守卫：猫家族 10 变体各一名且互不重复', () => {
  const build = buildSealedWorld();
  const petClusters = build.clusters.filter((c) => c.petName !== null && c.petName !== undefined);
  const names = petClusters.map((c) => c.petName!);
  assert.equal(petClusters.length, VARIANTS_PER_TEMPLATE, '猫模板变体数与池长一致');
  assert.equal(new Set(names).size, names.length, '宠物名两两不重复');
  assert.ok(names.length >= VARIANTS_PER_TEMPLATE, '名字池 ≥10 个不同名字');
});

// ── 补充断言：同 seed 可复现（两次构造簇内容逐字一致）──────────────────────

test('同 seed 复现：两次构造的簇骨架词与宠物名集合逐字一致', () => {
  const first = buildSealedWorld();
  const second = buildSealedWorld();
  assert.equal(first.clusters.length, TOTAL_CLUSTERS);
  assert.equal(second.clusters.length, TOTAL_CLUSTERS);
  for (let i = 0; i < first.clusters.length; i += 1) {
    const a = first.clusters[i]!;
    const b = second.clusters[i]!;
    assert.equal(a.clusterId, b.clusterId);
    assert.deepEqual(a.skeleton, b.skeleton);
    assert.equal(a.petName, b.petName);
  }
});
