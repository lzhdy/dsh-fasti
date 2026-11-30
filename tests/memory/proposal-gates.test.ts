/**
 * D-2 提议区与闸门红测（契约 FasTI-L4-D2 提议区与闸门规则契约 v1.0 草案，2026-11-30 §2/§3）。
 *
 * 纪律：纯函数层落测，生产未接线；闸门是唯一准入判据，模型输出只是输入原料。
 *  - G-1~G-8 逐条可判；遥测守恒 proposed === admitted + Σ dropped*；
 *  - model-keyword 过全部闸（含 G-7 锚定），model-synonym 免 G-7；
 *  - 写路径默认关闭：默认/禁用 sink 零调用，生产 INSERT 不创建不接线；
 *  - G-6 敏感筛未实现：droppedSensitive 恒 0，模块不自造敏感词表；
 *  - G-8 键形无关：幂等键由调用方铸造为输入，闸门内不构造键。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  runProposalBatch,
  runProposalGates,
  droppedTotal,
  assertProposalGateConservation,
  disabledProposalSink,
} from '../../src/memory/proposal-gates.ts';
import type {
  ProposalCandidateInput,
  ProposalCardFace,
  ProposalGateContext,
  ProposalOrigin,
  ProposalSink,
} from '../../src/memory/proposal-gates.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const AT = Date.parse('2026-11-30T00:00:00.000Z');

let seq = 0;
function nextId(): string {
  seq += 1;
  return `prop-${seq}`;
}

function cardFace(over: Partial<ProposalCardFace> = {}): ProposalCardFace {
  return {
    cardId: 'c1',
    keypointWordsJson: '[]',
    entityWordsJson: '[]',
    actionPhrasesJson: '[]',
    herWordsJson: '[]',
    discriminatorCandidatesJson: '[]',
    ...over,
  };
}

function context(over: Partial<ProposalGateContext> = {}): ProposalGateContext {
  return {
    cardFace: cardFace(),
    eventSummary: null,
    anchorable: { rawTexts: ['今天下午和她聊了退押金的事'], keyPoints: ['退押金流程'] },
    vetoWords: [],
    existingIds: new Set<string>(),
    ...over,
  };
}

function cand(over: Partial<ProposalCandidateInput> = {}): ProposalCandidateInput {
  return {
    id: nextId(),
    cardId: 'c1',
    eventId: 'ev1',
    eventVersion: 1,
    origin: 'model-keyword',
    word: '退押金',
    fpProduce: null,
    atMs: AT,
    ...over,
  };
}

// ── G-1 单项：规范化后为空 → droppedEmpty ──────────────────────────────────

test('G-1 空白/纯标点规范化后为空 → droppedEmpty，提议区零新增', () => {
  const result = runProposalGates([cand({ word: '  　\t ' })], context());
  assert.equal(result.stats.proposed, 1);
  assert.equal(result.stats.admitted, 0);
  assert.equal(result.stats.droppedEmpty, 1);
  assert.equal(result.admitted.length, 0);
});

// ── G-5 单项：否决词表命中 → droppedVetoed（词表是数据输入，模块不自造）──────

test('G-5 命中调用方注入的否决词表 → droppedVetoed；未命中放行', () => {
  const vetoed = runProposalGates(
    [cand({ word: '讨厌' })],
    context({ vetoWords: ['讨厌'] }),
  );
  assert.equal(vetoed.stats.droppedVetoed, 1);
  assert.equal(vetoed.stats.admitted, 0);

  const clean = runProposalGates(
    [cand({ word: '退押金', origin: 'model-synonym' })],
    context({ vetoWords: ['讨厌'] }),
  );
  assert.equal(clean.stats.droppedVetoed, 0);
  assert.equal(clean.stats.admitted, 1);
});

// ── G-6 单项：敏感筛未实现，droppedSensitive 恒 0 ──────────────────────────

test('G-6 敏感筛分期预留：droppedSensitive 恒 0，模块内无敏感词表', () => {
  const words = ['随便一个词', 'another ordinary word', '退押金'];
  const result = runProposalGates(
    words.map((word) => cand({ word, origin: 'model-synonym' })),
    context(),
  );
  assert.equal(result.stats.droppedSensitive, 0);
  for (const dropped of [
    result.stats.droppedEmpty,
    result.stats.droppedTooLong,
    result.stats.droppedH7,
    result.stats.droppedDuplicate,
    result.stats.droppedVetoed,
    result.stats.droppedUnanchored,
    result.stats.droppedIdempotent,
  ]) {
    assert.ok(dropped >= 0);
  }

  const src = fs.readFileSync(path.join(REPO_ROOT, 'src/memory/proposal-gates.ts'), 'utf8');
  // 不得自造敏感词表：源码内不得出现敏感词表常量/清单。
  assert.ok(!/sensitiveWords|sensitiveLexicon|SENSITIVE_WORDS/i.test(src), 'G-6 不得内置敏感词表');
});

// ── S-1 卡面五源已有词被 G-4 丢，提议区零新增 ─────────────────────────────

test('S-1 模型吐卡面已存在的词 → G-4 丢弃，提议区零新增', () => {
  const face = cardFace({ keypointWordsJson: JSON.stringify(['退押金']) });
  const result = runProposalGates([cand({ word: '退押金' })], context({ cardFace: face }));
  assert.equal(result.stats.proposed, 1);
  assert.equal(result.stats.droppedDuplicate, 1);
  assert.equal(result.stats.admitted, 0);
  assert.equal(result.admitted.length, 0);
});

// ── S-2 45 码点词被 G-2 丢 ───────────────────────────────────────────────

test('S-2 45 码点的词 → G-2 丢弃（长度上界 40，复用 KEYPOINT_MAX_CODEPOINTS）', () => {
  const longWord = 'a'.repeat(45);
  const result = runProposalGates([cand({ word: longWord, origin: 'model-synonym' })], context());
  assert.equal(result.stats.droppedTooLong, 1);
  assert.equal(result.stats.admitted, 0);
});

// ── S-3 ≥20 码点且 summary 子串 → G-3 丢（H7 照抄防御）───────────────────

test('S-3 ≥20 码点且被 summary 字面连续包含 → G-3 丢弃（H7 双形态反查）', () => {
  const phrase = '我们讨论了关于退押金流程的各种细节和问题'; // 20 码点，达 H7 阈值
  const summary = `今天会上${phrase}，随后约定下周再跟进。`;
  const result = runProposalGates(
    [cand({ word: phrase, origin: 'model-synonym' })],
    context({ eventSummary: summary }),
  );
  assert.equal(result.stats.droppedH7, 1);
  assert.equal(result.stats.admitted, 0);
});

// ── S-4 keyword 无锚词被 G-7 丢；同词 synonym 免 G-7 放行 ────────────────

test('S-4 model-keyword 原文找不到的词 → G-7 丢；同词 model-synonym 免 G-7 通过', () => {
  const ghost = '一个原文里根本不存在的幻觉新词';
  const keyword = runProposalGates([cand({ word: ghost, origin: 'model-keyword' })], context());
  assert.equal(keyword.stats.droppedUnanchored, 1);
  assert.equal(keyword.stats.admitted, 0);

  const synonym = runProposalGates(
    [cand({ word: ghost, origin: 'model-synonym' })],
    context(),
  );
  assert.equal(synonym.stats.droppedUnanchored, 0);
  assert.equal(synonym.stats.admitted, 1);
});

// ── S-5 同 (event, word, origin) 两次输入只留一行（G-8 幂等）─────────────

test('S-5 同一 id 两次提议 → 第二行 G-8 丢弃，提议区只一行', () => {
  const sharedId = nextId();
  const result = runProposalGates(
    [
      cand({ id: sharedId, word: '退押金', origin: 'model-synonym' }),
      cand({ id: sharedId, word: '退押金', origin: 'model-synonym' }),
    ],
    context(),
  );
  assert.equal(result.stats.proposed, 2);
  assert.equal(result.stats.admitted, 1);
  assert.equal(result.stats.droppedIdempotent, 1);
  assert.equal(result.admitted.length, 1);
});

// ── S-6 守恒：proposed === admitted + Σ dropped*（混合批量 + 随机抽查）────

test('S-6 遥测守恒：混合批量 proposed === admitted + Σ dropped*', () => {
  const face = cardFace({ entityWordsJson: JSON.stringify(['已在实体源']) });
  const batch = [
    cand({ word: '' }),                                   // G-1 empty
    cand({ word: 'b'.repeat(45), origin: 'model-synonym' }), // G-2 too long
    cand({ word: '已在实体源', origin: 'model-synonym' }), // G-4 duplicate
    cand({ word: '禁忌词', origin: 'model-synonym' }), // G-5 vetoed
    cand({ word: '幻觉幽灵词', origin: 'model-keyword' }), // G-7 unanchored
    cand({ word: '退押金', origin: 'model-synonym' }),      // admitted
  ];
  const result = runProposalGates(batch, context({
    cardFace: face,
    vetoWords: ['禁忌词'],
    anchorable: { rawTexts: ['退押金'], keyPoints: [] },
  }));

  assert.equal(result.stats.proposed, batch.length);
  assert.equal(result.stats.admitted, result.admitted.length);
  assert.equal(
    result.stats.proposed,
    result.stats.admitted + droppedTotal(result.stats),
  );
  assertProposalGateConservation(result.stats);
});

test('S-6b 守恒抽查：随机批量输入逐条守恒，无「消失的词」', () => {
  const words = ['天气', '晚饭', '散步', '书', '咖啡', '周末计划', 'a', ''];
  for (let round = 0; round < 50; round += 1) {
    const candidates: ProposalCandidateInput[] = words.map((word, i) => cand({
      id: `r${round}-${i}`,
      word,
      origin: (i % 2 === 0 ? 'model-keyword' : 'model-synonym') as ProposalOrigin,
    }));
    const result = runProposalGates(candidates, context({
      anchorable: { rawTexts: ['天气 晚饭 散步'], keyPoints: ['咖啡'] },
    }));
    assert.equal(result.stats.proposed, candidates.length);
    assert.equal(
      result.stats.proposed,
      result.stats.admitted + droppedTotal(result.stats),
      `round ${round} 守恒失败`,
    );
    assertProposalGateConservation(result.stats);
  }
});

// ── 写路径默认关闭：默认/禁用 sink 零调用，rowsWritten=0 ──────────────────

test('写路径默认关闭：禁用 sink 不被调用，计数零写入', () => {
  let writeCalls = 0;
  const recording: ProposalSink = {
    enabled: false,
    write: () => { writeCalls += 1; },
  };
  const result = runProposalBatch(
    { candidates: [cand({ word: '退押金', origin: 'model-synonym' })], context: context(), sink: recording },
  );
  assert.equal(writeCalls, 0);
  assert.equal(result.rowsWritten, 0);
  assert.equal(result.admitted.length, 1);

  const defaultResult = runProposalBatch({
    candidates: [cand({ word: '退押金', origin: 'model-synonym' })],
    context: context(),
  });
  assert.equal(defaultResult.rowsWritten, 0);
  assert.equal(disabledProposalSink.enabled, false);
});

// ── S-7 ① 结构锁：生产 src/ 无人 import 本模块；model_words 无 INSERT 路径 ──

test('S-7 结构锁：src/ 生产文件无人 import proposal-gates；model_words 无 INSERT', () => {
  const srcDir = path.join(REPO_ROOT, 'src');
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (entry.name.endsWith('.ts')) out.push(full);
    }
    return out;
  };
  const files = walk(srcDir);
  for (const file of files) {
    if (path.basename(file) === 'proposal-gates.ts') continue;
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(
      !/proposal-gates/.test(text),
      `生产文件 ${path.relative(REPO_ROOT, file)} 不得 import 提议区闸门模块`,
    );
  }
  const allSrc = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  assert.ok(!/INSERT\s+INTO\s+model_words/i.test(allSrc), 'model_words 表不得存在 INSERT 路径');
});
