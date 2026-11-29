/**
 * term-idf · 证据特异性判定红测（批 9-S · D-5 修复）。
 *
 * 锁定四件事：
 *  T1 idef 公式恒等变形：idf = floor(Q·ln((n+1)/(df+0.5)))，只依赖覆盖率（尺度不变性的根）。
 *  T2 尺度不变性：同一覆盖率在 N=280 / N=10,000 下判定一致（旧 sum/N 门在此必红）。
 *  T3 通用词不因堆量成为证据：多个高覆盖单元相加不得过门（max 判据）。
 *  T4 小库钳位：N 小到 df=1 也够不到 GATE_MIN_TERM_IDF 时退化为「≥1 词形」，不静默全拒。
 *  T5 prune 与 gate 同源：GATE_MIN_TERM_IDF 必须等于 1000·ln(1/DEFAULT_PRUNE_DF_RATIO) 取整。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildTermIdfTable, judgeEvidenceSpecificity, lookupTermIdf,
  effectiveGateMinIdf, maxReachableIdf,
  GATE_MIN_TERM_IDF, DEFAULT_PRUNE_DF_RATIO, IDF_FIXED_POINT_Q,
} from '../../src/memory/term-idf.ts';

/** 造 N 篇字段文档，其中 probe 单元恰好出现在 df 篇里（其余用互不相同的填充，避免污染 df）。 */
function corpusOf(n: number, probe: string, df: number): string[] {
  const docs: string[] = [];
  for (let i = 0; i < n; i += 1) {
    docs.push(i < df ? `${probe}填充${String.fromCharCode(0x4e00 + (i % 400))}` : `别样${String.fromCharCode(0x4e00 + (i % 400))}${String.fromCharCode(0x4e00 + ((i * 7) % 400))}`);
  }
  return docs;
}

test('T1 idf 恒等变形：idf(g) 只依赖覆盖率 (n+1)/(df+0.5)，不显式依赖 n', () => {
  for (const n of [13, 280, 10_000]) {
    for (const ratio of [0.02, 0.05, 0.10]) {
      const df = Math.max(1, Math.round(ratio * n));
      const table = buildTermIdfTable({ fieldDocuments: corpusOf(n, '退押', df) });
      const got = lookupTermIdf(table, '退押');
      const expected = Math.floor(IDF_FIXED_POINT_Q * Math.log((n + 1) / (df + 0.5)));
      assert.equal(got, expected, `n=${n} df=${df} 恒等式不符`);
    }
  }
});

test('T2 尺度不变性：同一覆盖率在 N=280 与 N=10,000 判定一致（旧 sum/N 门在此必红）', () => {
  // 覆盖率 2%：两库都应是「强证据，过门」；覆盖率 20%：两库都应是「通用词，不过门」。
  const cases: Array<{ ratio: number; expectPass: boolean; label: string }> = [
    { ratio: 0.02, expectPass: true, label: '2% 稀有' },
    { ratio: 0.20, expectPass: false, label: '20% 通用' },
  ];
  for (const c of cases) {
    const verdicts: boolean[] = [];
    for (const n of [280, 10_000]) {
      const df = Math.max(1, Math.round(c.ratio * n));
      const table = buildTermIdfTable({ fieldDocuments: corpusOf(n, '退押', df) });
      verdicts.push(judgeEvidenceSpecificity(['退押'], table).passes);
    }
    assert.deepEqual(
      verdicts, [c.expectPass, c.expectPass],
      `${c.label}：N=280 / N=10,000 判定必须一致（都是 ${c.expectPass}），实际 ${JSON.stringify(verdicts)}`,
    );
  }
});

test('T2b 反向证伪：旧 sum/N 判据在同一组输入上会分叉（记录量纲缺陷的可复现证据）', () => {
  const ratio = 0.02;
  const densities: number[] = [];
  for (const n of [280, 10_000]) {
    const df = Math.max(1, Math.round(ratio * n));
    const table = buildTermIdfTable({ fieldDocuments: corpusOf(n, '退押', df) });
    const idf = lookupTermIdf(table, '退押') as number;
    densities.push(idf / table.fieldDocumentCount);
  }
  // 覆盖率相同，旧判据（密度 ≥ 12）却在小库过、大库不过 —— 这正是被修复的缺陷。
  assert.ok(densities[0]! >= 12, `N=280 旧密度应过门，实际 ${densities[0]}`);
  assert.ok(densities[1]! < 12, `N=10,000 旧密度应不过门，实际 ${densities[1]}`);
  // 新判据在同一组输入上不分叉（T2 已证）。
  const gate = effectiveGateMinIdf(10_000);
  assert.equal(gate, GATE_MIN_TERM_IDF, '大库生效门下探到固定值');
});

test('T3 通用词堆量不构成证据：多个高覆盖单元相加不得过门（max 判据而非 sum）', () => {
  const n = 1000;
  const common = ['每天', '将来', '路上'];
  const docs: string[] = [];
  for (let i = 0; i < n; i += 1) docs.push(`${common[i % 3]}填充${String.fromCharCode(0x4e00 + (i % 400))}`);
  const table = buildTermIdfTable({ fieldDocuments: docs });
  // 三个词各约 1/3 覆盖率，必然是通用词。
  for (const g of common) {
    const idf = lookupTermIdf(table, g);
    assert.ok(idf !== null && idf < GATE_MIN_TERM_IDF, `${g} 应是低于门的通用词，实际 idf=${idf}`);
  }
  const verdict = judgeEvidenceSpecificity(common, table);
  assert.equal(verdict.passes, false, '三个通用词相加不得被判为证据');
  assert.ok(verdict.maxIdf !== null && verdict.maxIdf < GATE_MIN_TERM_IDF);
});

test('T4 小库钳位：N 小到 df=1 也够不到固定门时，退化为「≥1 词形」而非静默全拒', () => {
  // N=1：单卡库，唯一词的 idf 远低于 GATE_MIN_TERM_IDF。
  const tiny = buildTermIdfTable({ fieldDocuments: ['退押'] });
  const gate = effectiveGateMinIdf(tiny.fieldDocumentCount);
  assert.equal(gate, maxReachableIdf(tiny.fieldDocumentCount), 'N=1 生效门必须被钳到可达上限');
  assert.ok(gate < GATE_MIN_TERM_IDF, '钳位应确实低于固定门');
  assert.equal(judgeEvidenceSpecificity(['退押'], tiny).passes, true, '单卡库唯一词应放行（不静默全拒）');

  // N 达到可达阈值后恢复固定门。
  const big = buildTermIdfTable({ fieldDocuments: corpusOf(280, '退押', 6) });
  assert.equal(effectiveGateMinIdf(big.fieldDocumentCount), GATE_MIN_TERM_IDF);
});

test('T5 prune 与 gate 同源：GATE_MIN_TERM_IDF = floor(1000·ln(1/DEFAULT_PRUNE_DF_RATIO))', () => {
  assert.equal(
    GATE_MIN_TERM_IDF,
    Math.floor(IDF_FIXED_POINT_Q * Math.log(1 / DEFAULT_PRUNE_DF_RATIO)),
    '改 prune 比例而未同步 gate 常量会让本断言变红（两处必须同源）',
  );
});
