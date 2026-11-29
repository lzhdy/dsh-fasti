/**
 * 封存卷回放器红测（轨道 3 回放器施工单 §3 R1–R7＋接口锚点补充 §四 R8 占位）。
 *
 * 纪律：
 *  - 全部跑在 MockSearchAdapter 上（缝先行交付线）；R8（Runtime＋玩具模型＋小样封存卷真冒烟）
 *    以 skip 占位，批 5 推送后由 ZCode 终验实跑；
 *  - 封存卷由构造器真实产出到临时目录（不改写、不读真实数据根）；
 *  - 断言全部按施工单 §3 字面，锚点漂移处按补充单 §三 裁定执行并注明。
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { IntegrityError } from '../../../src/core/errors.ts';
import { appendJsonl } from '../../../src/core/jsonl.ts';
import { ulid } from '../../../src/core/ulid.ts';
import { buildMemoryIndex } from '../../../src/memory/builder.ts';
import { createOnnxEmbeddingPort } from '../../../src/memory/embedding-port.ts';
import {
  MockSearchAdapter,
  REPLAY_FACT_KEYS,
  RuntimeSearchAdapter,
  replayProbes,
  rowsToJsonl,
} from '../../../src/memory/audit/replay.ts';
import type { ReplayProbe } from '../../../src/memory/audit/replay.ts';
import { main as buildWorldMain } from '../../../scripts/build-sealed-world.ts';
import {
  REPLAY_HOLDOUT_FILE,
  REPLAY_MAIN_FILE,
  main as replayMain,
  parseAblation,
  parseArgs,
  readSealedExam,
  withIsolatedIndex,
} from '../../../scripts/replay-sealed.ts';
import { cleanupTempRoot, makeExperience, makeTempRoot } from '../../helpers.ts';

// ── 夹具：构造器真实产出的小样封存卷（只建一次）────────────────────────────

let root = '';
let sealedDir = '';
let indexDir = '';
let outputA = '';
let outputB = '';

after(() => {
  if (root !== '') {
    cleanupTempRoot(root);
  }
});

function ensureFixture(): void {
  if (sealedDir !== '') {
    return;
  }
  root = makeTempRoot('replay-sealed-');
  sealedDir = path.join(root, 'sealed');
  indexDir = path.join(root, 'index');
  outputA = path.join(root, 'out-a');
  outputB = path.join(root, 'out-b');
}

/** 目录树快照：相对路径 → 内容 sha256（R6 逐字节对照用）。 */
function treeSnapshot(dir: string): Record<string, string> {
  const snapshot: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      const rel = path.relative(dir, abs).split(path.sep).join('/');
      snapshot[rel] = createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    }
  };
  walk(dir);
  return snapshot;
}

function readJsonl(filePath: string): Array<Record<string, unknown>> {
  const text = fs.readFileSync(filePath, 'utf8');
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** 建封存卷＋假检索库（假库只为验证"副本回放、真实库零写入"的复制机制，不参与检索）。 */
let prepared: Promise<void> | undefined;

function prepare(): Promise<void> {
  prepared ??= (async (): Promise<void> => {
    ensureFixture();
    await buildWorldMain(['--out', sealedDir]);
    fs.mkdirSync(indexDir, { recursive: true });
    fs.writeFileSync(path.join(indexDir, 'memory-index.sqlite'), Buffer.from('fake-sqlite-bytes'));
    fs.writeFileSync(path.join(indexDir, 'schema_meta.json'), '{"schema_version":2}\n');
  })();
  return prepared;
}

// ── R1 确定性 ─────────────────────────────────────────────────────────────

test('R1 确定性：同封存卷＋同 mock＋同 atMs 两次回放，两个输出文件逐字节一致', async () => {
  await prepare();
  const atMs = readSealedExam(sealedDir).referenceNowMs;
  await replayMain(
    ['--sealed-dir', sealedDir, '--index-dir', indexDir, '--output-dir', outputA, '--at-ms', String(atMs)],
    { adapter: new MockSearchAdapter() },
  );
  await replayMain(
    ['--sealed-dir', sealedDir, '--index-dir', indexDir, '--output-dir', outputB, '--at-ms', String(atMs)],
    { adapter: new MockSearchAdapter() },
  );
  for (const name of [REPLAY_MAIN_FILE, REPLAY_HOLDOUT_FILE]) {
    const a = fs.readFileSync(path.join(outputA, name));
    const b = fs.readFileSync(path.join(outputB, name));
    assert.ok(a.equals(b), `${name} 两次回放逐字节一致`);
  }
  // 纯函数层同样可复现：同探针序列两次 rowsToJsonl 相等。
  const probes: readonly ReplayProbe[] = [
    { probeRef: 'p-r1-a', kind: 'gold', query: '荷花这道题，长满到底是第几天？', goldCardId: 'mc_gold' },
    { probeRef: 'p-r1-b', kind: 'unanswerable', query: '护照续签要几个工作日？', goldCardId: null },
  ];
  const first = rowsToJsonl(await replayProbes({ probes, adapter: new MockSearchAdapter(), atMs }));
  const second = rowsToJsonl(await replayProbes({ probes, adapter: new MockSearchAdapter(), atMs }));
  assert.equal(first, second);
});

// ── R2 探针全覆盖 ─────────────────────────────────────────────────────────

test('R2 全覆盖：主卷 340 探针（gold 300／unanswerable 20／noise 20）＋holdout 40，每条恰一行', async () => {
  await prepare();
  const report = await replayMain(['--sealed-dir', sealedDir, '--index-dir', indexDir, '--output-dir', outputA], {
    adapter: new MockSearchAdapter(),
  });
  assert.ok(report !== null);
  const mainRows = readJsonl(path.join(outputA, REPLAY_MAIN_FILE));
  const holdoutRows = readJsonl(path.join(outputA, REPLAY_HOLDOUT_FILE));
  assert.equal(mainRows.length, 340);
  assert.equal(holdoutRows.length, 40);
  // 各 kind 计数与封存卷声明一致（补充单 §三-1：kind 保留构造器三态原值）。
  const kindCounts = new Map<string, number>();
  for (const row of mainRows) {
    const kind = String(row.probeKind);
    kindCounts.set(kind, (kindCounts.get(kind) ?? 0) + 1);
  }
  assert.equal(kindCounts.get('gold'), 300);
  assert.equal(kindCounts.get('unanswerable'), 20);
  assert.equal(kindCounts.get('noise'), 20);
  // 零遗漏零重复。
  const refs = mainRows.map((row) => String(row.probeRef));
  assert.equal(new Set(refs).size, refs.length, '主卷 probeRef 无重复');
  const holdoutRefs = holdoutRows.map((row) => String(row.probeRef));
  assert.equal(new Set(holdoutRefs).size, holdoutRefs.length, 'holdout probeRef 无重复');
  // 报告计数与文件行数一致。
  assert.equal(report.probes.main, mainRows.length);
  assert.equal(report.probes.holdout, holdoutRows.length);
});

// ── R3 事实形状（无判据性字段）────────────────────────────────────────────

test('R3 事实形状：行键集合与 §2.3 定义全等（13 键），无任何判据性加工字段', async () => {
  await prepare();
  await replayMain(['--sealed-dir', sealedDir, '--index-dir', indexDir, '--output-dir', outputA], {
    adapter: new MockSearchAdapter(),
  });
  const rows = readJsonl(path.join(outputA, REPLAY_MAIN_FILE));
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row), [...REPLAY_FACT_KEYS], '行键序与 §2.3 定义全等');
    // 无判据语义键（只有事实，无"命中/正确/漏召"判定）。
    for (const key of Object.keys(row)) {
      assert.doesNotMatch(key, /hit|correct|wrong|miss|judg|verdict|命中|正确/i, `禁判据性键 ${key}`);
    }
    const accepted = row.accepted as Array<Record<string, unknown>>;
    const nominees = row.nominees as Array<Record<string, unknown>>;
    for (const card of accepted) {
      assert.deepEqual(Object.keys(card), ['cardId', 'evidenceWords', 'vectorScore']);
    }
    for (const card of nominees) {
      assert.deepEqual(Object.keys(card), ['cardId', 'vectorScore']);
    }
  }
});

// ── R4 判据零触（静态 import 图）──────────────────────────────────────────

test('R4 判据零触：replay.ts 静态 import 图不含四态引擎/判据常量/检索内部实现', () => {
  const source = fs.readFileSync(
    path.join(import.meta.dirname, '..', '..', '..', 'src', 'memory', 'audit', 'replay.ts'),
    'utf8',
  );
  const specifiers = [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]!);
  assert.ok(specifiers.length > 0, '至少应有合法 import');
  for (const specifier of specifiers) {
    assert.doesNotMatch(
      specifier,
      /four-state|judgment|prereg|sealed-exam|metrics\.ts|search\.ts/,
      `replay.ts 不得 import ${specifier}（判据零触/生产同构调用）`,
    );
  }
});

// ── R5 holdout 隔离 ───────────────────────────────────────────────────────

test('R5 holdout 隔离：holdout 探针只出现在 replay-holdout.jsonl，主卷零 holdout 探针', async () => {
  await prepare();
  await replayMain(['--sealed-dir', sealedDir, '--index-dir', indexDir, '--output-dir', outputA], {
    adapter: new MockSearchAdapter(),
  });
  const mainRefs = new Set(readJsonl(path.join(outputA, REPLAY_MAIN_FILE)).map((row) => String(row.probeRef)));
  const holdoutRefs = new Set(
    readJsonl(path.join(outputA, REPLAY_HOLDOUT_FILE)).map((row) => String(row.probeRef)),
  );
  for (const ref of holdoutRefs) {
    assert.ok(!mainRefs.has(ref), `holdout 探针 ${ref} 泄漏进主卷`);
  }
  // 构造器命名纪律：主卷 p- 前缀、holdout h- 前缀——结构性零交叉。
  for (const ref of mainRefs) {
    assert.ok(ref.startsWith('p-'), `主卷探针命名 ${ref} 应为 p- 前缀`);
  }
  for (const ref of holdoutRefs) {
    assert.ok(ref.startsWith('h-'), `holdout 探针命名 ${ref} 应为 h- 前缀`);
  }
  // 锚点漂移如实登记：模板跨簇复用（同模板 S2/S3 查询文本全簇相同），
  // 故施工单 R5 字面"查询文本零交叉"在模板世界不成立；隔离由 probeRef/文件分区承载。
});

// ── R6 封存卷只读＋真实库零写入 ───────────────────────────────────────────

test('R6 零写入：回放前后封存卷与检索库目录树逐字节一致；副本隔离机制单测', async () => {
  await prepare();
  const sealedBefore = treeSnapshot(sealedDir);
  const indexBefore = treeSnapshot(indexDir);
  await replayMain(['--sealed-dir', sealedDir, '--index-dir', indexDir, '--output-dir', outputA], {
    adapter: new MockSearchAdapter(),
  });
  assert.deepEqual(treeSnapshot(sealedDir), sealedBefore, '封存卷只读：回放后逐字节一致');
  assert.deepEqual(treeSnapshot(indexDir), indexBefore, '真实库零写入：回放后逐字节一致');

  // 副本机制：回调拿到的是独立副本，写副本不回流真实库。
  const marker = path.join('probe-write.txt');
  await withIsolatedIndex(indexDir, async (copyDir) => {
    assert.notEqual(copyDir, indexDir);
    assert.ok(fs.existsSync(path.join(copyDir, 'memory-index.sqlite')), '副本含全量文件');
    fs.writeFileSync(path.join(copyDir, marker), 'isolated');
  });
  assert.ok(!fs.existsSync(path.join(indexDir, marker)), '副本写入不回流真实库');
  assert.deepEqual(treeSnapshot(indexDir), indexBefore, '副本生命周期结束后真实库仍零变化');
});

test('R6 守卫：--output-dir 落进封存卷/检索库一律拒绝', async () => {
  await prepare();
  await assert.rejects(
    () =>
      replayMain(
        ['--sealed-dir', sealedDir, '--index-dir', indexDir, '--output-dir', path.join(sealedDir, 'out')],
        { adapter: new MockSearchAdapter() },
      ),
    /不得位于封存卷内/,
  );
  await assert.rejects(
    () =>
      replayMain(
        ['--sealed-dir', sealedDir, '--index-dir', indexDir, '--output-dir', path.join(indexDir, 'out')],
        { adapter: new MockSearchAdapter() },
      ),
    /不得位于检索库内/,
  );
});

// ── R7 消融透传 ───────────────────────────────────────────────────────────

test('R7 消融透传：vector=off → 每行 vectorPathUsed=false＋nominees 空；缺省 → ablationApplied 空', async () => {
  await prepare();
  const adapter = new MockSearchAdapter();
  const report = await replayMain(
    ['--sealed-dir', sealedDir, '--index-dir', indexDir, '--output-dir', outputA, '--ablation', 'vector=off'],
    { adapter },
  );
  assert.ok(report !== null);
  const rows = readJsonl(path.join(outputA, REPLAY_MAIN_FILE));
  for (const row of rows) {
    assert.equal(row.vectorPathUsed, false);
    assert.deepEqual(row.nominees, []);
    assert.deepEqual(row.ablationApplied, ['vector']);
  }
  // 透传落到适配器入参（通道/atMs/消融原样）。
  assert.equal(adapter.calls[0]!.channel, 'sealed-replay');
  assert.deepEqual(adapter.calls[0]!.ablation, { vector: false });

  // 缺省：ablationApplied 空，且 vector 开（nominees 非空）。
  const defaultAdapter = new MockSearchAdapter();
  await replayMain(['--sealed-dir', sealedDir, '--index-dir', indexDir, '--output-dir', outputB], {
    adapter: defaultAdapter,
  });
  const defaultRows = readJsonl(path.join(outputB, REPLAY_MAIN_FILE));
  assert.deepEqual(defaultRows[0]!.ablationApplied, []);
  assert.equal(defaultRows[0]!.vectorPathUsed, true);
  assert.ok((defaultRows[0]!.nominees as unknown[]).length > 0);
  assert.equal(defaultAdapter.calls[0]!.ablation, undefined);
});

// ── 参数与用法纪律 ────────────────────────────────────────────────────────

test('CLI 参数：ablation 解析／未知参数／缺取值／--at-ms 越界均 fail-loud', () => {
  assert.deepEqual(parseAblation('keypoint=off,vector=on'), { keypoint: false, vector: true });
  assert.deepEqual(parseAblation('vector=0,entity=false'), { vector: false, entity: false });
  assert.throws(() => parseAblation('vector'), IntegrityError);
  assert.throws(() => parseAblation('vector=maybe'), IntegrityError);
  assert.throws(() => parseArgs(['--bogus', 'x']), /未知参数/);
  assert.throws(() => parseArgs(['--sealed-dir']), /缺少取值/);
  assert.throws(() => parseArgs(['--at-ms', '-5']), /--at-ms/);
  const parsed = parseArgs(['--sealed-dir', 'a', '--index-dir', 'b', '--json']);
  assert.equal(parsed.json, true);
  assert.equal(parsed.atMs, undefined);
});

// ── R8 真冒烟（批 5 后启用；ZCode 终验实跑 2026-11-29——本地基线已含批 5 69048a7）────

test(
  'R8 真冒烟：RuntimeSearchAdapter＋玩具模型＋合法真源小库端到端（批 5 已在基线）',
  async () => {
    await prepare();
    // ① 合法真源小库（helpers 契约行；合成世界的行不满足真源契约——构造器产考试行不产契约行，
    //    R8 检索库内容与封存卷金标无需对应——回放器只记事实，含"没找到"）。
    const dataRoot = path.join(root, 'data');
    fs.mkdirSync(path.join(dataRoot, 'experiences'), { recursive: true });
    fs.mkdirSync(path.join(dataRoot, 'events'), { recursive: true });
    const T0 = Date.parse('2026-01-01T00:00:00.000Z');
    const DAY = 86_400_000;
    const iso = (ms: number): string => new Date(ms).toISOString();
    const anchors = [ulid(), ulid()];
    anchors.forEach((id, i) => {
      appendJsonl(
        path.join(dataRoot, 'experiences', 'x.jsonl'),
        makeExperience({ id, tick: i, occurred_at: iso(T0 + i * DAY), recorded_at: iso(T0 + i * DAY) }),
      );
    });
    const eventRecord = (id: string, anchorIds: string[], keyPoints: string[]): Record<string, unknown> => ({
      id, schema_version: 1, version: 1, status: 'closed', closed_reason: 'silence', channel: 'dsh',
      pointers: anchorIds.map((a) => ({ id: a })),
      time_range: { started_at: iso(T0), ended_at: iso(T0 + DAY) }, assembled_at: iso(T0 + DAY),
      summary: null, key_points: keyPoints, anchors: anchorIds, topic_lines: [],
      summary_quality: 'ready', summary_source: 'llm', summary_prompt_version: null, summary_model: null,
      gist: null, effective_chars: null, raw_chars: null, created_by: 'system',
      created_at: iso(T0 + DAY), boundary_candidates: [],
    });
    appendJsonl(path.join(dataRoot, 'events', 'x.jsonl'),
      eventRecord(ulid(), [anchors[0] as string], ['荷花每天翻倍', '第40天长满池塘']));
    appendJsonl(path.join(dataRoot, 'events', 'x.jsonl'),
      eventRecord(ulid(), [anchors[1] as string], ['押金已退', '中介超过约定时间']));
    // ② 玩具端口（ONNX dim=8）→ builder 建库（apply，向量落库）。
    const toyPort = await createOnnxEmbeddingPort({
      modelId: 'toy-fixture',
      dim: 8,
      modelDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/toy-embedding'),
    });
    assert.equal(toyPort.availability().state, 'available', '玩具端口可用');
    const buildReport = await buildMemoryIndex({
      dataRoot,
      dryRun: false,
      nowMs: readSealedExam(sealedDir).referenceNowMs,
      embedding: toyPort,
    });
    assert.equal(buildReport.cards, 2, '真源小库建成 2 卡');
    assert.equal(buildReport.vectors, 2, '卡向量账实对齐');
    // ③ RuntimeSearchAdapter（同一玩具端口）→ replayMain 端到端（indexDir 为测试临时目录，自隔离）。
    const builtIndexDir = path.join(dataRoot, 'projection', 'memory-index');
    const runtimeAdapter = RuntimeSearchAdapter.open({ indexDir: builtIndexDir }, { embedding: toyPort });
    try {
      const outputR8 = path.join(root, 'out-r8');
      await replayMain(
        ['--sealed-dir', sealedDir, '--index-dir', builtIndexDir, '--output-dir', outputR8,
         '--at-ms', String(readSealedExam(sealedDir).referenceNowMs)],
        { adapter: runtimeAdapter },
      );
      // ④ 事实行断言：行数/kind/状态合法/probeRef 分区/真检索 hit（探针查询含"荷花"→卡词形正向包含）。
      const mainRows = readJsonl(path.join(outputR8, REPLAY_MAIN_FILE));
      const holdoutRows = readJsonl(path.join(outputR8, REPLAY_HOLDOUT_FILE));
      assert.equal(mainRows.length, 340, '主卷探针恰 340 行');
      assert.equal(holdoutRows.length, 40, 'holdout 探针恰 40 行');
      const validStatus = new Set(['hit', 'nominee', 'abstain', 'no-match']);
      for (const [rows, prefix] of [[mainRows, 'p-'], [holdoutRows, 'h-']] as const) {
        for (const row of rows) {
          assert.ok(validStatus.has(String(row['status'])), 'status 四值合法');
          assert.ok(String(row['probeRef']).startsWith(prefix), 'probeRef 分区前缀');
        }
      }
      const hitRows = mainRows.filter((row) => row['status'] === 'hit');
      assert.ok(hitRows.length > 0, '至少一条探针经真检索链路 hit（荷花词形正向包含）');
      assert.ok(
        (hitRows[0] as Record<string, unknown>)['accepted'] !== undefined,
        'hit 行带 accepted 证据链',
      );
      // ⑤ 向量路账实：玩具模型向量已落库 → 硬门放行（vectorPathUsed=true 的行存在）。
      assert.ok(
        mainRows.some((row) => row['vectorPathUsed'] === true),
        '向量硬门放行（玩具端口＋指纹一致的库）',
      );
    } finally {
      await runtimeAdapter.close();
    }
  },
);
