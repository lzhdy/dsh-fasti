/**
 * G1 · 无环门守卫 v2 化（施工单 §3.3）：
 * 在 src/memory 真实 import 图上求「能到达 store.ts 的模块闭包」，
 * lexical.ts／card-derive.ts／bigram.ts／time-expr.ts 等低层任一 memory 内依赖
 * 落在闭包内即标红（覆盖直接与传递依赖）。
 *
 * import specifier 提取与 schema.test.ts M6 门同一正则口径（自带副本防跨测试连带注册）；
 * 投毒自证用合成文本，不写真实 src/。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MEMORY_SRC = 'src/memory';

/** 与 schema.test.ts 逐字同口径的 specifier 提取（含 type/namespace/dynamic）。 */
function extractImportSpecifiers(text: string): string[] {
  const specs: string[] = [];
  const patterns = [
    /(?:^|\n)\s*import\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*export\s+(?:type\s+)?[^'";]*?\s+from\s+['"]([^'"]+)['"]/g,
    /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const spec = match[1];
      if (spec !== undefined) specs.push(spec);
    }
  }
  return [...new Set(specs)];
}

function readTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...readTsFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function memoryModuleOf(spec: string): string | null {
  const m = /(?:^|\/)memory\/([^'"]+)\.ts$/.exec(spec) ?? /^\.\/([^'"]+)\.ts$/.exec(spec);
  return m?.[1] ?? null;
}

/** 求「能到达 store.ts」的模块闭包（BFS 跟随 memory 内相对 import）。 */
function storeClosure(files: ReadonlyMap<string, string>): Set<string> {
  const graph = new Map<string, string[]>();
  for (const [mod, text] of files) {
    const deps: string[] = [];
    for (const spec of extractImportSpecifiers(text)) {
      const target = memoryModuleOf(spec);
      if (target !== null && files.has(target)) deps.push(target);
    }
    graph.set(mod, deps);
  }
  const closure = new Set<string>();
  const queue = ['store'];
  while (queue.length > 0) {
    const mod = queue.shift();
    if (mod === undefined || closure.has(mod)) continue;
    closure.add(mod);
    for (const dep of graph.get(mod) ?? []) queue.push(dep);
  }
  return closure;
}

/** 低层纯函数模块：不得直接或传递依赖 store。 */
// 批 4 增 'embedding-port'：可选向量端口是低层纯能力，零 import store/builder（§5-2 红线）。
const LEAF_MODULES = [
  'lexical', 'card-derive', 'bigram', 'time-expr', 'time-lexicon', 'time-resolve', 'serial',
  'embedding-port', 'quote-evidence', 'proposal-gates',
] as const;

function loadMemoryGraph(): Map<string, string> {
  const files = new Map<string, string>();
  for (const full of readTsFiles(path.join(REPO_ROOT, MEMORY_SRC))) {
    const name = path.basename(full, '.ts');
    files.set(name, fs.readFileSync(full, 'utf8'));
  }
  return files;
}

test('G1 前置：store.ts 与低层模块文件存在', () => {
  const files = loadMemoryGraph();
  assert.ok(files.has('store'), 'store.ts 必须存在');
  for (const mod of LEAF_MODULES) {
    assert.ok(files.has(mod), `${mod}.ts 必须存在（低层纯函数模块）`);
  }
});

test('G1 无环：低层 leaf 模块均不在 store 闭包内（含批 4 embedding-port、D-1 quote-evidence、D-2 proposal-gates）', () => {
  const files = loadMemoryGraph();
  const closure = storeClosure(files);
  for (const mod of LEAF_MODULES) {
    assert.ok(!closure.has(mod), `${mod} 直接或传递依赖了 store.ts（破坏无环纪律）`);
  }
});

test('G1 投毒自证：合成 lexical→store 边必须被标红', () => {
  const files = loadMemoryGraph();
  const poisoned = new Map(files);
  poisoned.set('lexical', `${files.get('lexical') ?? ''}\nimport { openMemoryWrite } from './store.ts';\n`);
  // 低层模块「能否到达 store」的正向可达性：从 lexical 出发 BFS。
  const reachable = (from: string, graph: Map<string, string>): boolean => {
    const seen = new Set<string>();
    const queue = [from];
    while (queue.length > 0) {
      const mod = queue.shift();
      if (mod === undefined || seen.has(mod)) continue;
      if (mod === 'store') return true;
      seen.add(mod);
      for (const spec of extractImportSpecifiers(graph.get(mod) ?? '')) {
        const target = memoryModuleOf(spec);
        if (target !== null) queue.push(target);
      }
    }
    return false;
  };
  assert.equal(reachable('lexical', files), false, '基线：lexical 不得到达 store');
  assert.equal(reachable('lexical', poisoned), true, '投毒后 lexical 应能到达 store（门未生效）');
});

test('G1 specifier 提取口径与 M6 门一致（含动态/type import）', () => {
  assert.deepEqual(
    extractImportSpecifiers("import type { X } from './types.ts';\nexport { Y } from './store.ts';\nconst p = import('./store.ts');"),
    ['./types.ts', './store.ts'],
  );
});
