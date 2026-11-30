/**
 * D-1 接线批 · QuoteSelectorPort HTTP 适配红测（三态降级：未配置 / 超时 / 报错）。
 *
 * 纪律：全部经注入 fetchImpl 桩离线验证，零真实网络；端口不可用时不抛到装配主链，
 * 降级产物除 diagnostics 外与「无该端口基线」逐字节一致（延续工位 1 Q-6 口径）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  HttpQuoteSelectorPort,
  QuoteSelectorUnavailableError,
  attachQuotes,
} from '../../src/memory/quote-evidence.ts';
import type { QuoteCardFace } from '../../src/memory/quote-evidence.ts';

const CARDS: QuoteCardFace[] = [
  { cardId: 'c1', keypointWordsJson: JSON.stringify(['退押金']) },
];

function okResponse(selections: readonly { cardId: string; index: number }[]) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ selections }),
    text: async () => JSON.stringify({ selections }),
  };
}

// ── A-1 未配置：baseUrl 为空 → availability unavailable，不发请求 ─────────────

test('A-1 未配置：baseUrl 缺省/空串 → availability unavailable（not-configured）', () => {
  const port = new HttpQuoteSelectorPort({ modelId: 'mock-xc', baseUrl: '' });
  const av = port.availability();
  assert.equal(av.state, 'unavailable');
  assert.equal(av.reason, 'not-configured');
});

// ── A-2 超时：fetch 抛 AbortError → timeout 不可用；attachQuotes 降级不抛主链 ──

test('A-2 超时：AbortError → QuoteSelectorUnavailableError(timeout)；降级证据缺席', async () => {
  const abortError = new Error('The operation was aborted');
  abortError.name = 'AbortError';
  const port = new HttpQuoteSelectorPort({
    modelId: 'mock-xc',
    baseUrl: 'http://127.0.0.1:9/quotes',
    fetchImpl: async () => { throw abortError; },
  });
  await assert.rejects(
    () => port.selectQuotes('退押金', [{ cardId: 'c1', sentences: ['退押金'] }]),
    (error: unknown) => {
      assert.ok(error instanceof QuoteSelectorUnavailableError);
      assert.equal(error.reason, 'timeout');
      return true;
    },
  );

  const degraded = await attachQuotes('退押金', CARDS, port);
  assert.equal(degraded.evidenceByCard.size, 0);
  assert.equal(degraded.telemetry.quoteRerankUnavailable, true);
  assert.equal(degraded.telemetry.quoteRejectedByVerification, 0);
});

// ── A-3 报错·非 2xx：500 → http-status 不可用；降级证据缺席 ──────────────────

test('A-3 报错：非 2xx（500）→ QuoteSelectorUnavailableError(http-status)；降级证据缺席', async () => {
  const port = new HttpQuoteSelectorPort({
    modelId: 'mock-xc',
    baseUrl: 'http://127.0.0.1:9/quotes',
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => 'x' }),
  });
  await assert.rejects(
    () => port.selectQuotes('退押金', [{ cardId: 'c1', sentences: ['退押金'] }]),
    (error: unknown) => {
      assert.ok(error instanceof QuoteSelectorUnavailableError);
      assert.equal(error.reason, 'http-status');
      return true;
    },
  );
  const degraded = await attachQuotes('退押金', CARDS, port);
  assert.equal(degraded.evidenceByCard.size, 0);
  assert.equal(degraded.telemetry.quoteRerankUnavailable, true);
});

// ── A-4 报错·坏响应体：2xx 但 selections 畸形 → bad-response 不可用 ───────────

test('A-4 报错：2xx 响应体 selections 畸形 → QuoteSelectorUnavailableError(bad-response)', async () => {
  const malformed: ReadonlyArray<[unknown]> = [
    [42], // 非对象
    [{ cardId: 'c1' }], // 缺 index
    [{ cardId: 'c1', index: '0' }], // index 非整数
  ];
  for (const [body] of malformed) {
    const port = new HttpQuoteSelectorPort({
      modelId: 'mock-xc',
      baseUrl: 'http://127.0.0.1:9/quotes',
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => body, text: async () => 'x' }),
    });
    await assert.rejects(
      () => port.selectQuotes('退押金', [{ cardId: 'c1', sentences: ['退押金'] }]),
      (error: unknown) => {
        assert.ok(error instanceof QuoteSelectorUnavailableError);
        assert.equal(error.reason, 'bad-response');
        return true;
      },
    );
  }
});

// ── A-5 网络异常：fetch 抛普通异常 → network 不可用；降级证据缺席 ─────────────

test('A-5 报错：网络异常（普通 Error）→ QuoteSelectorUnavailableError(network)；降级证据缺席', async () => {
  const port = new HttpQuoteSelectorPort({
    modelId: 'mock-xc',
    baseUrl: 'http://127.0.0.1:9/quotes',
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
  });
  await assert.rejects(
    () => port.selectQuotes('退押金', [{ cardId: 'c1', sentences: ['退押金'] }]),
    (error: unknown) => {
      assert.ok(error instanceof QuoteSelectorUnavailableError);
      assert.equal(error.reason, 'network');
      return true;
    },
  );
  const degraded = await attachQuotes('退押金', CARDS, port);
  assert.equal(degraded.evidenceByCard.size, 0);
  assert.equal(degraded.telemetry.quoteRerankUnavailable, true);
});

// ── A-6 正常 2xx：selections 映射 cardId→index；逐字校验通过的证据归位 ────────

test('A-6 可用：2xx selections 映射下标，合法引句证据归位；越界下标计入拒绝计数', async () => {
  const port = new HttpQuoteSelectorPort({
    modelId: 'mock-xc',
    baseUrl: 'http://127.0.0.1:9/quotes',
    fetchImpl: async () => okResponse([{ cardId: 'c1', index: 0 }, { cardId: 'missing', index: 2 }]),
  });
  const result = await attachQuotes('退押金', CARDS, port);
  const evidence = result.evidenceByCard.get('c1');
  assert.ok(evidence !== undefined);
  assert.deepEqual(evidence, { quote: '退押金', field: 'keypoint', index: 0, verification: 'verified' });
  assert.equal(result.telemetry.quoteRejectedByVerification, 1);
  assert.equal(result.telemetry.quoteRerankUnavailable, false);
});
