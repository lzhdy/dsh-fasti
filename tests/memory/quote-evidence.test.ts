/**
 * D-1 引句证据接口红测 Q-1~Q-8（契约 FasTI-L4-D1 引句证据接口契约 2026-11-30 §3）。
 *
 * 纪律：纯函数层落测，生产未接线；端口用 Mock。判定面不引用任何引句模型分数；
 * 引句只在已由字面证据判定为 hit 的卡上附加，端口只回下标、不回句子、不回分数。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  validateQuoteEvidence,
  verifyQuoteBatch,
  attachQuotes,
} from '../../src/memory/quote-evidence.ts';
import type {
  QuoteSelectorPort,
  QuoteCardFace,
} from '../../src/memory/quote-evidence.ts';
import { runTwoStage } from '../../src/memory/search.ts';
import type {
  TwoStageInput,
  TwoStageCandidateInput,
  CardWordForms,
  MemoryCardLike,
} from '../../src/memory/search.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const AT = Date.parse('2026-06-15T00:00:00.000Z');
const DAY = 86_400_000;

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

/** 取某声明起始到其首个配对右花括号之间的源码文本（静态扫描用）。 */
function bodyOf(src: string, decl: string): string {
  const start = src.indexOf(decl);
  assert.ok(start >= 0, `未找到声明：${decl}`);
  const brace = src.indexOf('{', start);
  assert.ok(brace > start, `${decl} 缺少函数体左括号`);
  let depth = 0;
  for (let i = brace; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`声明 ${decl} 花括号未配对`);
}

function card(id: string, opts: Partial<MemoryCardLike> = {}): MemoryCardLike {
  return {
    cardId: id, eventId: `ev-${id}`, channel: 'dsh', gist: `${id} 摘要`,
    occurredMs: AT - DAY, endedMs: AT - DAY, hitCount: 0, lastHitMs: null,
    keypointWordsJson: '[]', entityWordsJson: '[]', actionPhrasesJson: '[]',
    timeExpressionsJson: '[]', herWordsJson: '[]',
    ...opts,
  } as MemoryCardLike;
}

function forms(partial: Partial<CardWordForms> = {}): CardWordForms {
  return { keypoint: [], time: [], entity: [], action: [], her: [], ...partial };
}

function cand(cardId: string, score: number | null): TwoStageCandidateInput {
  return { cardId, sources: ['vector'], vectorScore: score };
}

// ── Q-1 缺尾引句拒（子串不是逐字相等）──────────────────────────────────────

test('Q-1 缺尾引句拒：引句是卡面子串（缺尾巴）→ rejected，不近似兜底', () => {
  const face = JSON.stringify(['荷花每天面积翻倍,第30天长满池塘']);
  const result = validateQuoteEvidence({
    quote: '荷花每天面积翻倍',
    keypointWordsJson: face,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.accepted ? '' : result.reason, 'not-on-card-face');
});

// ── Q-2 规范化形态拒（NFKC/全半角变形不算逐字相等）─────────────────────────

test('Q-2 规范化形态拒：全角逗号原文 vs 半角逗号引句 → rejected', () => {
  // 卡面原文用全角逗号 U+FF0C；引句给规范化后的半角逗号 U+002C 形态。
  const face = JSON.stringify(['荷花每天面积翻倍，第30天长满池塘']);
  const result = validateQuoteEvidence({
    quote: '荷花每天面积翻倍,第30天长满池塘',
    keypointWordsJson: face,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.accepted ? '' : result.reason, 'not-on-card-face');
});

// ── Q-3 keypoint[0] 原文逐字 → 过，index===0，verification==='verified' ─────

test('Q-3 keypoint[0] 原文逐字通过：index===0 且 verification==="verified"', () => {
  const face = JSON.stringify(['退押金', '另一句无关的话']);
  const result = validateQuoteEvidence({ quote: '退押金', keypointWordsJson: face });
  assert.equal(result.accepted, true);
  if (result.accepted) {
    assert.deepEqual(result.evidence, {
      quote: '退押金',
      field: 'keypoint',
      index: 0,
      verification: 'verified',
    });
  }
});

// ── Q-4 模型分不干涉：端口内部极端分数 → 附加输出逐字节不变；类型层无分数入口 ──

test('Q-4 模型分不干涉：端口内部极大/极小分，附加证据逐字节不变；端口形状无分数字段', async () => {
  const cards: QuoteCardFace[] = [
    { cardId: 'c1', keypointWordsJson: JSON.stringify(['退押金']) },
  ];

  function portWithInternalScore(internalScore: number): QuoteSelectorPort {
    // 端口闭包内部持有极端模型分，但 selectQuotes 只回下标；分数不进入返回值。
    let score = internalScore;
    return {
      modelId: `mock-xc-${score}`,
      availability: () => ({ state: 'available' }),
      selectQuotes: async () => {
        score += 1; // 触碰内部分，证明它不影响返回值
        return new Map<string, number>([['c1', 0]]);
      },
    };
  }

  const high = await attachQuotes('退押金', cards, portWithInternalScore(1e12));
  const low = await attachQuotes('退押金', cards, portWithInternalScore(-1e12));

  assert.deepEqual(
    [...high.evidenceByCard],
    [...low.evidenceByCard],
    '极端模型分下附加证据逐字节不变',
  );
  assert.deepEqual(high.telemetry, low.telemetry);
  assert.equal(high.evidenceByCard.get('c1')?.index, 0);

  // 类型层无分数入口：QuoteSelectorPort 源码形状中不得出现 score 字段/入参。
  const src = readSrc('src/memory/quote-evidence.ts');
  const portBlock = bodyOf(src, 'export interface QuoteSelectorPort');
  assert.ok(!/score/i.test(portBlock), '端口形状不得出现任何模型分数字段');
});

// ── Q-5 静态扫描：judgeCandidate 及其调用链不引用引句模型分数 ────────────────

test('Q-5 静态扫描：judgeCandidate 签名/函数体/调用链不引用引句模型分数', () => {
  const searchSrc = readSrc('src/memory/search.ts');
  const judgeBody = bodyOf(searchSrc, 'function judgeCandidate(');

  // 引句/重排模型分数的任何命名都不得出现在判定面。
  const forbidden = /rerank|crossEncoder|cross-encoder|quoteScore|modelScore|relevanceScore|quoteEvidence|quoteSelector|quotePort/i;
  assert.ok(!forbidden.test(judgeBody), 'judgeCandidate 函数体不得引用引句模型分数');

  // 入参签名：除既有 vectorScore（嵌入向量余弦）外，不得新增任何分数形参。
  const sigStart = judgeBody.indexOf('judgeCandidate(');
  const sigEnd = judgeBody.indexOf(')', sigStart);
  const signature = judgeBody.slice(sigStart, sigEnd);
  const scoreParams = signature.match(/\b\w*[Ss]core\w*\b/g) ?? [];
  assert.deepEqual(scoreParams, ['vectorScore'], '判定入参只允许既有 vectorScore');

  // 调用链：runTwoStage 编排体内同样不得出现引句模型分数引用。
  const runBody = bodyOf(searchSrc, 'export function runTwoStage(');
  assert.ok(!forbidden.test(runBody), 'runTwoStage 调用链不得引用引句模型分数');

  // 检索编排模块整体：无 quoteEvidence / 重排分数接线。
  assert.ok(!forbidden.test(searchSrc), 'search.ts 整体不得出现引句模型分数命名');
});

// ── Q-6 断开 reranker：除 diagnostics 外逐字节等于基线（quoteEvidence 缺席）──

test('Q-6 断开 reranker：端口 null / unavailable → 证据缺席，仅 diagnostics 记不可用', async () => {
  const cards: QuoteCardFace[] = [
    { cardId: 'c1', keypointWordsJson: JSON.stringify(['退押金']) },
  ];

  // 基线（当前生产行为：无引句端口 → 无 quoteEvidence）。
  const baseline = await attachQuotes('退押金', cards, null);
  // 端口显式 unavailable。
  const unavailablePort: QuoteSelectorPort = {
    modelId: 'mock-down',
    availability: () => ({ state: 'unavailable', reason: 'timeout' }),
    selectQuotes: async () => new Map(),
  };
  const degraded = await attachQuotes('退押金', cards, unavailablePort);

  // 证据面逐字节相等：两侧都缺席任何 quoteEvidence。
  assert.deepEqual([...baseline.evidenceByCard], [...degraded.evidenceByCard]);
  assert.equal(baseline.evidenceByCard.size, 0);
  assert.equal(degraded.evidenceByCard.size, 0);
  // 遥测除 quoteRerankUnavailable 诊断位外逐字节相等；拒绝计数两侧均为 0。
  assert.equal(baseline.telemetry.quoteRejectedByVerification, 0);
  assert.equal(degraded.telemetry.quoteRejectedByVerification, 0);
  assert.equal(baseline.telemetry.quoteRerankUnavailable, true);
  assert.equal(degraded.telemetry.quoteRerankUnavailable, true);
});

// ── Q-7 伪造引句拒且 quoteRejectedByVerification 计数 +1，无近似兜底 ─────────

test('Q-7 伪造引句（不在卡面 keypoint）被拒且计数 +1；无近似匹配兜底', () => {
  const face = JSON.stringify(['荷花每天面积翻倍,第30天长满池塘']);
  const batch = verifyQuoteBatch([
    { cardId: 'c1', quote: '这是一句卡面根本不存在的伪造引句', keypointWordsJson: face },
  ]);
  assert.equal(batch.quoteRejectedByVerification, 1);
  assert.equal(batch.evidenceByCard.size, 0);

  // 同行第二条合法引句不受牵连：独立校验、各自计数。
  const second = verifyQuoteBatch([
    { cardId: 'c1', quote: '伪造的另一句', keypointWordsJson: face },
    { cardId: 'c2', quote: '退押金', keypointWordsJson: JSON.stringify(['退押金']) },
  ]);
  assert.equal(second.quoteRejectedByVerification, 1);
  assert.equal(second.evidenceByCard.size, 1);
  assert.equal(second.evidenceByCard.get('c2')?.verification, 'verified');
});

// ── Q-8 高模型分无字面证据：卡仍 nominee/rejected，不升 hit，不带 quoteEvidence ─

test('Q-8 高模型分无字面证据：不升 hit，引句模型选中也不附加 quoteEvidence', () => {
  // 只有向量/引句模型高分、零字面证据的卡。
  const high = card('high', { keypointWordsJson: '["天气"]' });
  const cards = new Map<string, MemoryCardLike>([['high', high]]);
  const wf = new Map<string, CardWordForms>([['high', forms({ keypoint: ['天气'] })]]);
  const input: TwoStageInput = {
    text: '退押金', atMs: AT,
    candidates: [cand('high', 0.99)],
    cards, wordForms: wf, vectorPathUsed: true,
  };
  const outcome = runTwoStage(input);

  // 判定不被模型分抬升：accepted 恒空，状态只能是 nominee/abstain/no-match。
  assert.equal(outcome.accepted.length, 0);
  assert.notEqual(outcome.status, 'hit');
  const highInNominee = outcome.nominees.some((n) => n.card.cardId === 'high');
  const highInRejected = outcome.rejected.some((r) => r.cardId === 'high');
  assert.ok(highInNominee || highInRejected, '高分无证据卡落 nominee 或 rejected');

  // 引句端口即便内部把分推到极大并选中该卡，只对 hit 卡面列表附加；
  // hit 面为空 → 证据缺席，不得回挂到 nominee/rejected 卡上。
  const port: QuoteSelectorPort = {
    modelId: 'mock-xc-high',
    availability: () => ({ state: 'available' }),
    selectQuotes: async () => new Map<string, number>([['high', 0]]),
  };
  // 调用方只传已判定 hit 的卡面（本例为空）。
  const hitFaces: QuoteCardFace[] = outcome.accepted.map((a) => ({
    cardId: a.card.cardId,
    keypointWordsJson: a.card.keypointWordsJson,
  }));
  return attachQuotes('退押金', hitFaces, port).then((result) => {
    assert.equal(result.evidenceByCard.size, 0);
    assert.ok(!result.evidenceByCard.has('high'), 'nominee/rejected 卡不得携带 quoteEvidence');
  });
});
