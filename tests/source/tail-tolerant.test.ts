/**
 * 真源三库读取尾行容忍（C12 拍-Ⅹ a）。
 *
 * 覆盖（施工单 §3 红测明细）：
 *  1. 末行容忍（三库各一例）：合法行＋末尾拼接半行（无换行）→ 读取成功、返回合法行集、不抛；
 *  2. 中间行照抛：合法行＋中间坏行＋合法行 → CorruptedError（容忍不得放大）；
 *  3. 残行物理保留：读取后文件字节不变；
 *  4. countJsonlLines 边界：残行如实计 1 行；
 *  5. 既有回归：全量 tests/source 零破坏（跑套件即覆盖）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { CorruptedError } from '../../src/core/errors.ts';
import { countJsonlLines } from '../../src/core/jsonl.ts';
import { ExperienceLog } from '../../src/source/experience-log.ts';
import { EventLog } from '../../src/source/event-log.ts';
import { RawLog } from '../../src/source/raw-log.ts';
import { EVENT_SCHEMA_VERSION } from '../../src/contract/event.ts';
import type { EventRecord } from '../../src/contract/event.ts';
import { cleanupTempRoot, makeExperience, makeTempRoot } from '../helpers.ts';

const TORN = '{"torn'; // 无换行结尾的截断半行

const BASE_TIME = '2026-11-08T10:00:00.000Z';

/** 构造一条事件记录（与 tests/source/event-log.test.ts 同款基座）。 */
function makeEvent(overrides: Partial<EventRecord> = {}): EventRecord {
  const base: EventRecord = {
    id: 'evt-1',
    schema_version: EVENT_SCHEMA_VERSION,
    version: 1,
    status: 'open',
    closed_reason: null,
    pointers: [{ id: 'exp-1', channel: 'dsh', shard: '2026-11', seq: 0 }],
    time_range: { started_at: BASE_TIME, ended_at: BASE_TIME },
    assembled_at: BASE_TIME,
    summary: null,
    key_points: [],
    anchors: [],
    topic_lines: [],
    summary_quality: 'pending',
    summary_source: null,
    summary_prompt_version: null,
    summary_model: null,
    created_by: 'system',
    created_at: BASE_TIME,
    channel: 'dsh',
    boundary_candidates: [],
    effective_chars: null,
    raw_chars: null,
  };
  return { ...base, ...overrides };
}

/** 把坏行插到既有合法行中间（重写测试夹具文件，仅供读取断言）。 */
function insertMiddleBadLine(file: string): void {
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  assert.ok(lines.length >= 2, '夹具需要至少两行合法行');
  fs.writeFileSync(file, `${[lines[0], '{{bad', ...lines.slice(1)].join('\n')}\n`, 'utf8');
}

test('C12-1a raw 末行容忍：合法行＋截断半行 → 读取成功、只返回合法行', () => {
  const root = makeTempRoot();
  try {
    const log = new RawLog('dsh', path.join(root, 'raw-turns'));
    log.append({ event_id: 'e1', speaker: 'user', raw_text: '你好' });
    log.append({ event_id: 'e2', speaker: 'assistant', raw_text: '在的' });
    const file = log.shardFile('2026-11');
    fs.appendFileSync(file, TORN, 'utf8');

    const rows = log.readShard('2026-11');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.event_id), ['e1', 'e2']);
  } finally {
    cleanupTempRoot(root);
  }
});

test('C12-1b experience 末行容忍：合法行＋截断半行 → 读取成功、只返回合法行', () => {
  const root = makeTempRoot();
  try {
    const log = new ExperienceLog(path.join(root, 'experiences'));
    log.append(makeExperience({ id: 'a', recorded_at: '2026-11-15T12:00:00.000Z' }));
    log.append(makeExperience({ id: 'b', recorded_at: '2026-11-15T12:00:01.000Z' }));
    const file = log.shardFile('2026-11');
    fs.appendFileSync(file, TORN, 'utf8');

    const rows = log.readAll();
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.id), ['a', 'b']);
  } finally {
    cleanupTempRoot(root);
  }
});

test('C12-1c event 末行容忍：合法行＋截断半行 → 读取成功、只返回合法行', () => {
  const root = makeTempRoot();
  try {
    const log = new EventLog(path.join(root, 'events'));
    log.appendVersion(makeEvent({ id: 'a' }));
    log.appendVersion(makeEvent({ id: 'b' }));
    const file = log.shardFile('2026-11');
    fs.appendFileSync(file, TORN, 'utf8');

    const rows = log.readAll();
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.id), ['a', 'b']);
  } finally {
    cleanupTempRoot(root);
  }
});

test('C12-2 中间行照抛：容忍不得放大为跳过所有坏行（三库各验）', () => {
  const root = makeTempRoot();
  try {
    const raw = new RawLog('dsh', path.join(root, 'raw-turns'));
    raw.append({ event_id: 'e1', speaker: 'user', raw_text: '一' });
    raw.append({ event_id: 'e2', speaker: 'user', raw_text: '二' });
    insertMiddleBadLine(raw.shardFile('2026-11'));
    assert.throws(() => raw.readShard('2026-11'), CorruptedError);

    const exp = new ExperienceLog(path.join(root, 'experiences'));
    exp.append(makeExperience({ id: 'a', recorded_at: '2026-11-15T12:00:00.000Z' }));
    exp.append(makeExperience({ id: 'b', recorded_at: '2026-11-15T12:00:01.000Z' }));
    insertMiddleBadLine(exp.shardFile('2026-11'));
    assert.throws(() => exp.readAll(), CorruptedError);

    const evt = new EventLog(path.join(root, 'events'));
    evt.appendVersion(makeEvent({ id: 'a' }));
    evt.appendVersion(makeEvent({ id: 'b' }));
    insertMiddleBadLine(evt.shardFile('2026-11'));
    assert.throws(() => evt.readAll(), CorruptedError);
  } finally {
    cleanupTempRoot(root);
  }
});

test('C12-3 残行物理保留：读取后文件字节不变', () => {
  const root = makeTempRoot();
  try {
    const log = new RawLog('dsh', path.join(root, 'raw-turns'));
    log.append({ event_id: 'e1', speaker: 'user', raw_text: '你好' });
    const file = log.shardFile('2026-11');
    fs.appendFileSync(file, TORN, 'utf8');
    const before = fs.readFileSync(file);

    log.readShard('2026-11');
    log.readAll();
    log.count();

    assert.ok(fs.readFileSync(file).equals(before), '残行必须物理保留，读取不得改写字节');
  } finally {
    cleanupTempRoot(root);
  }
});

test('C12-4 countJsonlLines 边界：残行如实计 1 行', () => {
  const root = makeTempRoot();
  try {
    const log = new RawLog('dsh', path.join(root, 'raw-turns'));
    log.append({ event_id: 'e1', speaker: 'user', raw_text: '一' });
    log.append({ event_id: 'e2', speaker: 'user', raw_text: '二' });
    const file = log.shardFile('2026-11');
    fs.appendFileSync(file, TORN, 'utf8');

    assert.equal(countJsonlLines(file), 3); // 两行合法＋一行残行
    assert.equal(log.readShard('2026-11').length, 2); // 残行不可见、不消费
  } finally {
    cleanupTempRoot(root);
  }
});
