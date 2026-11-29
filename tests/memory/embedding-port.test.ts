/**
 * E1–E4 · EmbeddingPort 红测（施工单批 4 §3.1）。
 *
 * E1 embed 契约：等长 / dim 维 / L2≈1 / 同进程同输入逐字节全等。
 * E2 不可用四因全不抛错：依赖缺失 / 目录缺失 / 权重缺失 / 哈希不符（＋dim 不符）→ unavailable reason。
 * E3 指纹：available 携带 modelId＋weightsSha256（与文件一致）；dim 自证不符 → unavailable('dim-mismatch')。
 * E4 tokenizer：中/英/混合/超 512 截断确定性；未知字 → [UNK] 不造词。
 *
 * 测试基建：微型 ONNX（dim=8，Gather 权重随机定值）＋vocab.txt 放 tests/fixtures/toy-embedding/，
 * 拷入临时 modelDir；不依赖真实 bge 权重下载（CI/沙箱离线可跑）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createOnnxEmbeddingPort,
  tokenizeBert,
  l2Normalize,
  EmbeddingUnavailableError,
} from '../../src/memory/embedding-port.ts';
import type { EmbeddingPort } from '../../src/memory/embedding-port.ts';
import { sha256Hex } from '../../src/core/hash.ts';
import { withTempRoot } from '../helpers.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURE = path.join(REPO_ROOT, 'tests', 'fixtures', 'toy-embedding');
const MODEL_ID = 'toy-fixture@onnx-int8';

function makeModelDir(root: string, opts?: { withWeights?: boolean; withVocab?: boolean }): string {
  const dir = path.join(root, 'models', 'embedding', MODEL_ID);
  fs.mkdirSync(dir, { recursive: true });
  if (opts?.withWeights !== false) fs.copyFileSync(path.join(FIXTURE, 'model.onnx'), path.join(dir, 'model.onnx'));
  if (opts?.withVocab !== false) fs.copyFileSync(path.join(FIXTURE, 'vocab.txt'), path.join(dir, 'vocab.txt'));
  return dir;
}

function availablePort(modelDir: string, dim = 8, expectedSha?: string): Promise<EmbeddingPort> {
  return createOnnxEmbeddingPort({
    modelId: MODEL_ID,
    dim,
    modelDir,
    ...(expectedSha === undefined ? {} : { expectedWeightsSha256: expectedSha }),
  });
}

// ── E1 ────────────────────────────────────────────────────────────────────

test('E1 embed 契约：等长 / dim 维 / L2≈1 / 同输入两次逐字节全等', async () => {
  await withTempRoot(async (root) => {
    const port = await availablePort(makeModelDir(root));
    assert.equal(port.availability().state, 'available', '玩具模型应可用');
    const texts = ['荷花', '上周三去开会', 'embedding 会议'];
    const a = await port.embed(texts);
    const b = await port.embed(texts);
    assert.equal(a.length, texts.length, '与入参等长');
    for (let i = 0; i < a.length; i += 1) {
      const vec = a[i] as Float32Array;
      assert.equal(vec.length, 8, '每条 dim=8 维');
      const norm = Math.sqrt(Array.from(vec).reduce((s, x) => s + x * x, 0));
      assert.ok(Math.abs(norm - 1) < 1e-5, `L2 范数≈1（实得 ${norm}）`);
      assert.ok(
        Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength)
          .equals(Buffer.from((b[i] as Float32Array).buffer, (b[i] as Float32Array).byteOffset, (b[i] as Float32Array).byteLength)),
        '同进程同输入两次逐字节全等',
      );
    }
    assert.deepEqual(await port.embed([]), [], '空输入返回空数组');
  });
});

// ── E2 ────────────────────────────────────────────────────────────────────

test('E2 不可用四因全不抛错：dependency-missing / model-dir / weights / hash', async () => {
  await withTempRoot(async (root) => {
    // ① 依赖缺失（注入不存在的 specifier）。
    const dep = await createOnnxEmbeddingPort({
      modelId: MODEL_ID, dim: 8, modelDir: makeModelDir(root), ortSpecifier: '__no_such_ort_pkg__',
    });
    assert.equal(dep.availability().state, 'unavailable');
    assert.match((dep.availability() as { state: 'unavailable'; reason: string }).reason, /dependency-missing/);
    await assert.rejects(() => dep.embed(['x']), EmbeddingUnavailableError, 'unavailable 端口 embed 抛 EmbeddingUnavailableError');
  });

  await withTempRoot(async (root) => {
    // ② 目录缺失。
    const missing = await createOnnxEmbeddingPort({
      modelId: MODEL_ID, dim: 8, modelDir: path.join(root, 'models', 'embedding', 'never-created'),
    });
    assert.equal(missing.availability().state, 'unavailable');
    assert.match((missing.availability() as { state: 'unavailable'; reason: string }).reason, /model-dir-missing/);
  });

  await withTempRoot(async (root) => {
    // ③ 权重缺失。
    const noWeights = await createOnnxEmbeddingPort({
      modelId: MODEL_ID, dim: 8, modelDir: makeModelDir(root, { withWeights: false }),
    });
    assert.equal(noWeights.availability().state, 'unavailable');
    assert.match((noWeights.availability() as { state: 'unavailable'; reason: string }).reason, /weights-missing/);
  });

  await withTempRoot(async (root) => {
    // ④ 哈希不符（expected 与实际不一致）。
    const hashBad = await availablePort(makeModelDir(root), 8, 'deadbeef');
    assert.equal(hashBad.availability().state, 'unavailable');
    assert.match((hashBad.availability() as { state: 'unavailable'; reason: string }).reason, /weights-hash-mismatch/);
    await assert.rejects(() => hashBad.embed(['x']), EmbeddingUnavailableError);
  });
});

// ── E3 ────────────────────────────────────────────────────────────────────

test('E3 指纹：available 携带 modelId＋weightsSha256（与文件一致）；dim 不符 unavailable', async () => {
  await withTempRoot(async (root) => {
    const dir = makeModelDir(root);
    const actualSha = sha256Hex(fs.readFileSync(path.join(dir, 'model.onnx')));
    const port = await availablePort(dir);
    const av = port.availability();
    assert.equal(av.state, 'available');
    if (av.state === 'available') {
      assert.equal(av.modelId, MODEL_ID);
      assert.equal(av.weightsSha256, actualSha, '指纹哈希与权重文件 sha256 一致');
    }
    // hash 校验通过（传正确 sha）。
    const ok = await availablePort(dir, 8, actualSha);
    assert.equal(ok.availability().state, 'available', '正确哈希应通过校验');
  });

  await withTempRoot(async (root) => {
    // dim 自证不符：配置 16，玩具模型实际 8。
    const dimBad = await availablePort(makeModelDir(root), 16);
    assert.equal(dimBad.availability().state, 'unavailable');
    assert.match((dimBad.availability() as { state: 'unavailable'; reason: string }).reason, /dim-mismatch/);
    await assert.rejects(() => dimBad.embed(['x']), EmbeddingUnavailableError);
  });
});

// ── E4 ────────────────────────────────────────────────────────────────────

test('E4 tokenizer：中/英/混合/超 512 截断确定性；未知字 → [UNK] 不造词', () => {
  const vocab = new Map<string, number>();
  const lines = fs.readFileSync(path.join(FIXTURE, 'vocab.txt'), 'utf8').split(/\r?\n/);
  let idx = 0;
  for (const line of lines) {
    const t = line.trim();
    if (t === '') continue;
    if (!vocab.has(t)) vocab.set(t, idx);
    idx += 1;
  }
  const unk = vocab.get('[UNK]') as number;
  const cls = vocab.get('[CLS]') as number;
  const sep = vocab.get('[SEP]') as number;

  for (const text of ['荷花', 'hello world', '荷花 meeting 会议', '']) {
    const a = tokenizeBert(text, vocab);
    const b = tokenizeBert(text, vocab);
    assert.deepEqual(a.inputIds, b.inputIds, `同文本两次 token 全等：${text}`);
    assert.equal(a.inputIds[0], BigInt(cls), '[CLS] 开头');
    assert.equal(a.inputIds[a.inputIds.length - 1], BigInt(sep), '[SEP] 结尾');
    assert.equal(a.attentionMask.length, a.inputIds.length, 'mask 与 ids 等长');
  }

  // 未知字（vocab 中不存在）→ [UNK]；且不得造出新 token（序列长度受控）。
  const unknown = tokenizeBert('龘', vocab);
  assert.ok(unknown.inputIds.includes(BigInt(unk)), '未知字映射到 [UNK]');

  // 超 512 token 截断：上限 = 512（含 [CLS]/[SEP]），且确定性。
  const longText = '荷花'.repeat(600);
  const truncated = tokenizeBert(longText, vocab, 512);
  assert.equal(truncated.tokenCount, 512, '截断到 512 token 上限');
  assert.ok(truncated.truncated > 0, '记录被截掉的 token 数');
  assert.equal(truncated.inputIds[truncated.inputIds.length - 1], BigInt(sep), '截断后仍以 [SEP] 结尾');
  assert.deepEqual(truncated.inputIds, tokenizeBert(longText, vocab, 512).inputIds, '截断确定性');

  // L2 归一纯函数零向量安全。
  assert.deepEqual(Array.from(l2Normalize(new Float32Array([0, 0]))), [0, 0]);
});
