/**
 * L4 批 2 · 确定性派生层红测 D1–D8（拆批方案批 2 验收＋施工单 §3.1）。
 *
 * 纪律：纯函数零 IO；样本含 astral／全角／重复／超长／summary 子串条目。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { EventRecord } from '../../src/contract/event.ts';
import {
  buildCardFace,
  deriveKeypointWords,
  deriveTimeExpressions,
  H7_MIN_CODEPOINTS,
  KEYPOINT_MAX_CODEPOINTS,
} from '../../src/memory/card-derive.ts';
import { computeCardContentHash } from '../../src/memory/lexical.ts';

function event(overrides: Partial<EventRecord> = {}): EventRecord {
  return {
    schema_version: 1,
    version: 1,
    id: '01J0000000000000000000000A',
    status: 'closed',
    closed_reason: 'tick',
    channel: 'dsh',
    pointers: [],
    time_range: { started_at: '2026-01-01T00:00:00.000Z', ended_at: '2026-01-01T00:01:00.000Z' },
    assembled_at: '2026-01-01T00:02:00.000Z',
    summary: null,
    key_points: [],
    anchors: [],
    topic_lines: [],
    summary_quality: 'ready',
    summary_source: null,
    summary_prompt_version: null,
    summary_model: null,
    gist: null,
    ...overrides,
  } as EventRecord;
}

test('D1 确定性：同输入两次派生逐字节全等（astral／全角／重复／超长／H7 条目）', () => {
  const input = {
    keyPoints: [
      '𠀋 类 astral 词',
      '全角　荷花',
      '重复词',
      '重复词',
      '字'.repeat(KEYPOINT_MAX_CODEPOINTS + 1),
      '这是一条足够长的要点且被摘要原文逐字包含所以应当被 H7 丢弃',
    ],
    summary: '这是一条足够长的要点且被摘要原文逐字包含所以应当被 H7 丢弃。',
  };
  const a = deriveKeypointWords(input);
  const b = deriveKeypointWords(input);
  assert.deepEqual(a, b);
  assert.equal(a.droppedTooLong, 1);
  assert.equal(a.droppedH7, 1);
});

test('D2 要点全量：6 条合法要点全进 words（「前 3」废弃）', () => {
  const points = ['第一条', '第二条', '第三条', '第四条', '第五条', '第六条'];
  const result = deriveKeypointWords({ keyPoints: points, summary: null });
  assert.deepEqual(result.words, points);
  assert.equal(result.words.length, 6);
});

test('D3 清洗链：NFKC／去重保序／>40 码点整条丢／H7 双形态各一例', () => {
  const long = '字'.repeat(41);
  const rawH7 = '原始形态命中摘要的一句非常非常足够长的要点词';
  const nfkcH7 = 'ＮＦＫＣ形态命中摘要的一句非常非常足够长的要点词';
  const result = deriveKeypointWords({
    keyPoints: [
      'ＡＢＣ', 'ABC', // NFKC 后同形 → 去重只留首次
      'ＡＢＣ', // 重复
      long,
      rawH7,
      nfkcH7,
      '正常词',
    ],
    summary: `${rawH7} 和 ${nfkcH7}`,
  });
  assert.equal(result.words[0], 'abc', 'NFKC 全角归一 + ASCII 小写并保序');
  assert.ok(!result.words.includes(long), '超长整条丢弃不截断');
  assert.ok(!result.words.some((w) => w.includes('原始形态命中摘要')), '原始形态 H7 命中丢弃');
  assert.ok(!result.words.some((w) => w.includes('ｎｆｋｃ形态命中摘要')), 'NFKC 形态 H7 命中丢弃');
  assert.deepEqual(result.words, ['abc', '正常词']);
  assert.equal(result.droppedTooLong, 1);
  assert.equal(result.droppedH7, 2);
});

test('D4 遥测：两计数正确且只观测不进卡列', () => {
  const result = deriveKeypointWords({ keyPoints: ['字'.repeat(41)], summary: null });
  assert.equal(result.droppedTooLong, 1);
  assert.equal(result.droppedH7, 0);
  // BuildReport 里计数存在，但卡面 JSON 列不含它们。
  const face = buildCardFace(event({ key_points: ['字'.repeat(41)] }));
  assert.equal(face.droppedTooLong, 1);
  assert.ok(!('droppedTooLong' in JSON.parse(face.keypointWordsJson)));
});

test('D5 空 key_points → []（旧 [""] 占位退役）', () => {
  assert.deepEqual(deriveKeypointWords({ keyPoints: [], summary: null }).words, []);
  assert.deepEqual(deriveKeypointWords({ keyPoints: ['  '], summary: null }).words, []);
  const face = buildCardFace(event({ key_points: [] }));
  assert.equal(face.keypointWordsJson, '[]');
});

test('D6 时间说法：识别进列＋去重保序＋零命中 []；summary 含时间说法也不产词', () => {
  const r = deriveTimeExpressions(['上周三去开会', '上周三再开一次', '3 加 5 等于 8']);
  assert.deepEqual(r.expressions, ['上周三'], '按 span 回切说法原文、规范化去重保序');
  assert.deepEqual(deriveTimeExpressions(['荷花每天面积翻倍']).expressions, ['每天']);
  assert.deepEqual(deriveTimeExpressions(['3 加 5 等于 8']).expressions, []);
  // summary 含时间说法也不产词（裁-4 执法：函数签名根本不接受 summary）。
  const face = buildCardFace(event({
    key_points: ['3 加 5 等于 8'],
    summary: '上周三我们讨论了荷花每天面积翻倍',
  }));
  assert.equal(face.timeExpressionsJson, '[]');
});

test('D7 三空源恒 []；content_hash 含五源与 gist，summary 不在输入面', () => {
  const face = buildCardFace(event({ key_points: ['荷花'], gist: '一句话' }));
  assert.equal(face.entityWordsJson, '[]');
  assert.equal(face.actionPhrasesJson, '[]');
  assert.equal(face.herWordsJson, '[]');

  const base = {
    anchorJson: '["exp1"]', eventVersion: 1, gist: null,
    keypointWordsJson: '[]', entityWordsJson: '[]', actionPhrasesJson: '[]',
    timeExpressionsJson: '[]', herWordsJson: '[]',
    discriminatorCandidatesJson: '[]', disambiguator: null,
  };
  const gistOnly = computeCardContentHash({ ...base, gist: '一句话' });
  const noGist = computeCardContentHash({ ...base, gist: null });
  const otherGist = computeCardContentHash({ ...base, gist: '另一句' });
  assert.notEqual(gistOnly, noGist, 'gist 不同 → 哈希必异');
  assert.notEqual(gistOnly, otherGist, 'gist 文本变 → 哈希必异');
  assert.notEqual(
    computeCardContentHash({ ...base, keypointWordsJson: '["荷花"]' }),
    noGist,
    '召回面五源任一变 → 哈希必异',
  );
  // summary 根本不在十面签名参数里：同参数必然同哈希（编译期执法）。
  assert.equal(computeCardContentHash(base), computeCardContentHash({ ...base }));
});

test('D8 gist 透传／drill_required 恒 1／disambiguator 与候选恒空', () => {
  const face = buildCardFace(event({ gist: '事件一句话', key_points: [] }));
  assert.equal(face.gist, '事件一句话');
  assert.equal(face.drillRequired, 1);
  assert.equal(face.disambiguator, null);
  assert.equal(face.discriminatorCandidatesJson, '[]');
  const noGist = buildCardFace(event({ gist: null }));
  assert.equal(noGist.gist, null);
  assert.equal(noGist.drillRequired, 1);
  assert.ok(H7_MIN_CODEPOINTS === 20);
});
