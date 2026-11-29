/**
 * 封存卷回放器 CLI —— 把封存卷探针逐条重放进检索、产出事实记录（轨道 3 回放器施工单 §2.4）。
 *
 * 用法：
 *   node scripts/replay-sealed.ts --sealed-dir <目录> --index-dir <检索库目录> \
 *     [--embedding-url <url> --embedding-model <id> | --embedding-dir <玩具目录>] \
 *     [--ablation keypoint=off,vector=off] [--at-ms <ms>] [--output-dir <目录>] [--json]
 *
 * 纪律：
 *  - 封存卷只读：输出目录缺省＝sealed-dir 平级 `replay-out/`；输出落进 sealed-dir/index-dir 一律拒绝（R6）；
 *  - 真实库零写入：--index-dir 先整目录复制到临时副本，回放（含打开检索柄）只发生在副本上，结束即删（裁-R1 定值）；
 *  - 确定性：atMs 由 --at-ms 或封存卷 manifest.referenceNowMs 注入；禁 Date.now/Math.random；
 *  - 探针逐条串行、holdout 独立文件（主卷流程零引用 holdout 内容，R5）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { IntegrityError, NotFoundError, UnavailableError } from '../src/core/errors.ts';
import { ensureDir, writeFileAtomic } from '../src/core/fsx.ts';
import {
  MockSearchAdapter,
  RuntimeSearchAdapter,
  replayProbes,
  rowsToJsonl,
} from '../src/memory/audit/replay.ts';
import type {
  ReplayAblation,
  ReplayFactRow,
  ReplayProbe,
  ReplayProbeKind,
  SearchAdapter,
} from '../src/memory/audit/replay.ts';

/** 回放专用通道名（施工单裁-Ⅱ）。 */
export const REPLAY_CHANNEL = 'sealed-replay';

/** 主卷/封存卷产物相对路径（锚点＝构造器实际产出，补充单 §三）。 */
export const SEALED_MANIFEST_REL = 'manifest.json';
export const SEALED_MAIN_EXAM_REL = path.join('exam', 'sealed-exam.json');
export const SEALED_HOLDOUT_REL = path.join('holdout', 'holdout-exam.sealed.json');
export const REPLAY_MAIN_FILE = 'replay-main.jsonl';
export const REPLAY_HOLDOUT_FILE = 'replay-holdout.jsonl';

export interface ReplayCliArgs {
  readonly sealedDir: string | undefined;
  readonly indexDir: string | undefined;
  readonly embeddingUrl: string | undefined;
  readonly embeddingModel: string | undefined;
  readonly embeddingDir: string | undefined;
  readonly ablation: ReplayAblation | undefined;
  readonly atMs: number | undefined;
  readonly outputDir: string | undefined;
  readonly json: boolean;
}

const USAGE =
  '用法：replay-sealed.ts --sealed-dir <目录> --index-dir <检索库目录> ' +
  '[--embedding-url <url> --embedding-model <id> | --embedding-dir <玩具目录>] ' +
  '[--ablation keypoint=off,vector=off] [--at-ms <ms>] [--output-dir <目录>] [--json]\n';

const BOOLEAN_FLAGS: readonly string[] = ['--json'];

/** 消融开关解析：`key=off,v=on` → Record（off/false/0＝关闭；on/true/1＝开启）。 */
export function parseAblation(raw: string): ReplayAblation {
  const ablation: Record<string, boolean> = {};
  for (const pair of raw.split(',')) {
    const trimmed = pair.trim();
    if (trimmed === '') {
      continue;
    }
    const eq = trimmed.indexOf('=');
    if (eq <= 0 || eq === trimmed.length - 1) {
      throw new IntegrityError(`--ablation 项「${trimmed}」非法（须为 key=on|off）`);
    }
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().toLowerCase();
    if (value === 'off' || value === 'false' || value === '0') {
      ablation[key] = false;
    } else if (value === 'on' || value === 'true' || value === '1') {
      ablation[key] = true;
    } else {
      throw new IntegrityError(`--ablation 项「${trimmed}」取值非法（只认 on/off）`);
    }
  }
  return ablation;
}

export function parseArgs(argv: readonly string[]): ReplayCliArgs {
  const values: Record<string, string> = {};
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!;
    if (BOOLEAN_FLAGS.includes(flag)) {
      if (flag === '--json') json = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) {
      throw new IntegrityError(`参数 ${flag} 缺少取值`);
    }
    i += 1;
    if (!flag.startsWith('--')) {
      throw new IntegrityError(`未知参数 ${flag}`);
    }
    values[flag] = value;
  }
  const known = new Set([
    '--sealed-dir',
    '--index-dir',
    '--embedding-url',
    '--embedding-model',
    '--embedding-dir',
    '--ablation',
    '--at-ms',
    '--output-dir',
  ]);
  for (const flag of Object.keys(values)) {
    if (!known.has(flag)) {
      throw new IntegrityError(`未知参数 ${flag}`);
    }
  }
  const atMsRaw = values['--at-ms'];
  let atMs: number | undefined;
  if (atMsRaw !== undefined) {
    atMs = Number(atMsRaw);
    if (!Number.isInteger(atMs) || atMs <= 0) {
      throw new IntegrityError(`--at-ms 须为正整数毫秒，收到 ${atMsRaw}`);
    }
  }
  return {
    sealedDir: values['--sealed-dir'] === undefined ? undefined : path.resolve(values['--sealed-dir']),
    indexDir: values['--index-dir'] === undefined ? undefined : path.resolve(values['--index-dir']),
    embeddingUrl: values['--embedding-url'],
    embeddingModel: values['--embedding-model'],
    embeddingDir:
      values['--embedding-dir'] === undefined ? undefined : path.resolve(values['--embedding-dir']),
    ablation: values['--ablation'] === undefined ? undefined : parseAblation(values['--ablation']),
    atMs,
    outputDir: values['--output-dir'] === undefined ? undefined : path.resolve(values['--output-dir']),
    json,
  };
}

/** 目标目录是否位于基准目录之内（含相等）；用于拒绝把回放产物写进封存卷/检索库。 */
function isInside(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 封存卷读取结果（主卷与 holdout 物理分离，互不交叉）。 */
export interface SealedExamBundle {
  readonly referenceNowMs: number;
  readonly mainProbes: readonly ReplayProbe[];
  readonly holdoutProbes: readonly ReplayProbe[];
  readonly manifestCounts: Record<string, number>;
}

function readProbes(filePath: string, label: string): readonly ReplayProbe[] {
  if (!fs.existsSync(filePath)) {
    throw new NotFoundError(`封存卷缺 ${label}：${filePath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
    schema?: unknown;
    probes?: unknown;
  };
  if (parsed.schema !== 'fasti-sealed-exam/1' || !Array.isArray(parsed.probes)) {
    throw new IntegrityError(
      `封存卷 ${label} 形状不符（期望 schema=fasti-sealed-exam/1＋probes 数组）——构造器产物已漂移，停单核查`,
    );
  }
  return (parsed.probes as readonly ReplayProbe[]).map((probe) => ({
    probeRef: String(probe.probeRef),
    kind: probe.kind as ReplayProbeKind,
    query: String(probe.query),
    goldCardId: probe.goldCardId ?? null,
  }));
}

/** 读封存卷（只读；不改写任何卷内文件）。 */
export function readSealedExam(sealedDir: string): SealedExamBundle {
  if (!fs.existsSync(sealedDir)) {
    throw new NotFoundError(`封存卷目录不存在：${sealedDir}`);
  }
  const manifestPath = path.join(sealedDir, SEALED_MANIFEST_REL);
  if (!fs.existsSync(manifestPath)) {
    throw new NotFoundError(`封存卷缺 manifest：${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    referenceNowMs?: unknown;
    counts?: unknown;
  };
  if (typeof manifest.referenceNowMs !== 'number') {
    throw new IntegrityError('封存卷 manifest 缺 referenceNowMs（atMs 缺省值来源）');
  }
  return {
    referenceNowMs: manifest.referenceNowMs,
    mainProbes: readProbes(path.join(sealedDir, SEALED_MAIN_EXAM_REL), '主卷考卷'),
    holdoutProbes: readProbes(path.join(sealedDir, SEALED_HOLDOUT_REL), 'holdout 封存卷'),
    manifestCounts:
      typeof manifest.counts === 'object' && manifest.counts !== null
        ? (manifest.counts as Record<string, number>)
        : {},
  };
}

/**
 * 在 `--index-dir` 的临时副本上执行回放（真实库零写入，施工单裁-R1 定值）。
 *
 * 复制整目录（含 SQLite 附属文件）→ 回调拿副本路径 → 结束无条件删除。
 * 库不存在时仍复制（交调用方打开时报 NotFoundError），保证"真实库只读"不依赖回调行为。
 */
export async function withIsolatedIndex<T>(
  indexDir: string,
  fn: (copyDir: string) => Promise<T>,
): Promise<T> {
  if (!fs.existsSync(indexDir)) {
    throw new NotFoundError(`--index-dir 不存在：${indexDir}`);
  }
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fasti-replay-'));
  const copyDir = path.join(tempRoot, 'index');
  try {
    fs.cpSync(indexDir, copyDir, { recursive: true });
    return await fn(copyDir);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

export interface ReplayReport {
  readonly schema: 'fasti-replay-report/1';
  readonly channel: string;
  readonly atMs: number;
  readonly ablation: ReplayAblation | null;
  readonly adapter: 'mock' | 'runtime';
  readonly probes: {
    readonly main: number;
    readonly holdout: number;
    readonly byKind: Readonly<Record<string, number>>;
  };
  readonly files: { readonly main: string; readonly holdout: string };
  readonly elapsedMs: number;
}

export interface ReplayMainOverrides {
  /** 注入检索适配器（红测/缝先行冒烟用）；缺省走 RuntimeSearchAdapter。 */
  readonly adapter?: SearchAdapter;
}

function countKinds(rows: readonly ReplayFactRow[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    counts[row.probeKind] = (counts[row.probeKind] ?? 0) + 1;
  }
  return counts;
}

/** 主流程（可注入适配器；CLI 入口见文件尾）。 */
export async function main(argv: readonly string[], overrides: ReplayMainOverrides = {}): Promise<ReplayReport | null> {
  const args = parseArgs(argv);
  if (args.sealedDir === undefined || args.indexDir === undefined) {
    process.stderr.write(USAGE);
    process.exitCode = 2;
    return null;
  }
  const sealedDir = args.sealedDir;
  const indexDir = args.indexDir;
  const outputDir = args.outputDir ?? path.join(path.dirname(sealedDir), 'replay-out');

  // R6 守卫：产物绝不落进封存卷或检索库（两者都是只读面）。
  if (isInside(sealedDir, outputDir)) {
    throw new IntegrityError(`--output-dir 不得位于封存卷内（封存卷只读）：${outputDir}`);
  }
  if (isInside(indexDir, outputDir)) {
    throw new IntegrityError(`--output-dir 不得位于检索库内（真实库零写入）：${outputDir}`);
  }

  // 端口注入属于批 5 加法面（补充单 §2.6c）：缝先行阶段显式 fail-loud，不静默忽略用户意图。
  if (args.embeddingUrl !== undefined || args.embeddingDir !== undefined) {
    if (args.embeddingUrl !== undefined && args.embeddingModel === undefined) {
      throw new IntegrityError('--embedding-url 必须与 --embedding-model 成对给出');
    }
    throw new UnavailableError(
      '批 5 未接线：EmbeddingPort 注入（openMemoryRuntime options.embedding 与 OpenAI 兼容端口实现）随批 5 交付；' +
        '缝先行阶段请勿传 --embedding-url/--embedding-dir（R8 真冒烟待批 5 推送后启用）',
    );
  }

  const sealed = readSealedExam(sealedDir);
  const atMs = args.atMs ?? sealed.referenceNowMs;
  const startedAt = process.hrtime.bigint();
  ensureDir(outputDir);

  const runWith = async (adapter: SearchAdapter): Promise<{ main: ReplayFactRow[]; holdout: ReplayFactRow[] }> => {
    // 主卷与 holdout 分两次独立回放、分别落盘——主卷流程零引用 holdout 内容（R5）。
    const mainRows = await replayProbes({
      probes: sealed.mainProbes,
      adapter,
      atMs,
      channel: REPLAY_CHANNEL,
      ...(args.ablation === undefined ? {} : { ablation: args.ablation }),
    });
    const holdoutRows = await replayProbes({
      probes: sealed.holdoutProbes,
      adapter,
      atMs,
      channel: REPLAY_CHANNEL,
      ...(args.ablation === undefined ? {} : { ablation: args.ablation }),
    });
    return { main: mainRows, holdout: holdoutRows };
  };

  let rows: { main: ReplayFactRow[]; holdout: ReplayFactRow[] };
  let adapterKind: 'mock' | 'runtime';
  if (overrides.adapter !== undefined) {
    adapterKind = overrides.adapter instanceof MockSearchAdapter ? 'mock' : 'runtime';
    rows = await runWith(overrides.adapter);
  } else {
    rows = await withIsolatedIndex(indexDir, async (copyDir) => {
      const adapter = RuntimeSearchAdapter.open({ indexDir: copyDir });
      try {
        return await runWith(adapter);
      } finally {
        await adapter.close();
      }
    });
    adapterKind = 'runtime';
  }

  const mainPath = path.join(outputDir, REPLAY_MAIN_FILE);
  const holdoutPath = path.join(outputDir, REPLAY_HOLDOUT_FILE);
  writeFileAtomic(mainPath, rowsToJsonl(rows.main));
  writeFileAtomic(holdoutPath, rowsToJsonl(rows.holdout));

  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  const report: ReplayReport = {
    schema: 'fasti-replay-report/1',
    channel: REPLAY_CHANNEL,
    atMs,
    ablation: args.ablation ?? null,
    adapter: adapterKind,
    probes: {
      main: rows.main.length,
      holdout: rows.holdout.length,
      byKind: countKinds(rows.main),
    },
    files: { main: mainPath, holdout: holdoutPath },
    elapsedMs: Math.round(elapsedMs * 1000) / 1000,
  };

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const byKind = Object.entries(report.probes.byKind)
      .map(([kind, count]) => `${kind} ${count}`)
      .join('／');
    process.stdout.write(
      `回放完成：主卷 ${report.probes.main} 探针（${byKind}）、holdout ${report.probes.holdout} 探针\n` +
        `输出：${mainPath}（${rows.main.length} 行）、${holdoutPath}（${rows.holdout.length} 行）\n` +
        `通道 ${REPLAY_CHANNEL}｜atMs ${atMs}｜适配器 ${adapterKind}｜耗时 ${report.elapsedMs} ms\n`,
    );
  }
  return report;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  });
}
