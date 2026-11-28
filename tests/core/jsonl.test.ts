/**
 * C12-补1 红测：appendJsonl 追加前残行处置——隔离保全＋切除（拍-ⅩⅠ 残行边界裁定）。
 *
 * 被测：`src/core/jsonl.ts` appendJsonl 追加前残行处置（探测→隔离保全→截断→追加）；
 * 只切未终结残片（无换行收尾的尾部），换行收尾的完整行永不切（补拍① 同款判别器反向使用）。
 *
 * 纪律：临时数据根，真实根零写入；本文件只写测试，绝不改 src/。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mock, test } from 'node:test';

import { appendJsonl, appendTornTailStats, readJsonlFile, resetAppendTornTailStats } from '../../src/core/jsonl.ts';
import { FileClosureFailureLedger, readClosureFailures } from '../../src/event/closure-failure-ledger.ts';
import { appendShadowWords, buildShadowWordRow, readShadowWords } from '../../src/event/shadow-word-log.ts';
import { ExperienceLog } from '../../src/source/experience-log.ts';
import { cleanupTempRoot, makeExperience, makeTempRoot } from '../helpers.ts';

const ROW_A = '{"id":"a","x":1}';
const ROW_B = '{"id":"b","x":2}';
const ROW_C = '{"id":"c","x":3}';
/** 无换行收尾的真残行（append 中断的字节前缀——物理上不可能带收尾换行）。 */
const TORN = '{"id":"torn","x":';

/** 旁路证据文件（`${file}.${Date.now()}.torn` 同目录命名模式）。 */
function tornSidecarsOf(file: string): string[] {
  const dir = path.dirname(file);
  const base = path.basename(file);
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(`${base}.`) && name.endsWith('.torn'))
    .sort();
}

test('C12-补1-1 残行＋追加 → 无拼行：全部行可解析、新行完整在位', () => {
  const root = makeTempRoot('jsonl-torn-');
  try {
    const file = path.join(root, 'a.jsonl');
    fs.writeFileSync(file, `${ROW_A}\n${TORN}`, 'utf8');

    appendJsonl(file, JSON.parse(ROW_B));

    const rows = readJsonlFile<{ id: string }>(file); // 严格模式直读：残行必须已被切除
    assert.deepEqual(
      rows.map((row) => row.id),
      ['a', 'b'],
      '残行不得与新行焊成一行（拼行）；新行完整在位',
    );
  } finally {
    cleanupTempRoot(root);
  }
});

test('C12-补1-2 隔离保全：旁路文件产生且内容＝残行原始字节', () => {
  const root = makeTempRoot('jsonl-quar-');
  try {
    const file = path.join(root, 'a.jsonl');
    fs.writeFileSync(file, `${ROW_A}\n${TORN}`, 'utf8');

    appendJsonl(file, JSON.parse(ROW_B));

    const sidecars = tornSidecarsOf(file);
    assert.equal(sidecars.length, 1, `必须恰好产生一个 .torn 旁路文件（实际 ${sidecars.join('、') || '无'}）`);
    const preserved = fs.readFileSync(path.join(root, sidecars[0] as string), 'utf8');
    assert.equal(preserved, TORN, '旁路内容＝残行原始字节，不做任何转换');
  } finally {
    cleanupTempRoot(root);
  }
});

test('C12-补1-3 无残行零副作用：干净文件追加不产生旁路文件', () => {
  const root = makeTempRoot('jsonl-clean-');
  try {
    const file = path.join(root, 'a.jsonl');
    fs.writeFileSync(file, `${ROW_A}\n`, 'utf8');

    appendJsonl(file, JSON.parse(ROW_B));

    assert.deepEqual(tornSidecarsOf(file), [], '干净文件追加不得产生任何旁路文件');
    assert.equal(fs.readFileSync(file, 'utf8'), `${ROW_A}\n${ROW_B}\n`, '追加内容不变');
  } finally {
    cleanupTempRoot(root);
  }
});

test('C12-补1-4 全残文件：全文无换行 → 追加后文件恰为新行一行', () => {
  const root = makeTempRoot('jsonl-alltorn-');
  try {
    const file = path.join(root, 'a.jsonl');
    fs.writeFileSync(file, TORN, 'utf8');

    appendJsonl(file, JSON.parse(ROW_B));

    assert.equal(fs.readFileSync(file, 'utf8'), `${ROW_B}\n`, '全文残行被切除，追加后恰为新行一行');
    assert.deepEqual(tornSidecarsOf(file).length, 1, '残行字节仍须隔离保全');
  } finally {
    cleanupTempRoot(root);
  }
});

test('C12-补1-5 连续追加：残行 → 追加 → 再追加 → 三行全在可解析', () => {
  const root = makeTempRoot('jsonl-seq-');
  try {
    const file = path.join(root, 'a.jsonl');
    fs.writeFileSync(file, `${ROW_A}\n${TORN}`, 'utf8');

    appendJsonl(file, JSON.parse(ROW_B));
    appendJsonl(file, JSON.parse(ROW_C));

    const rows = readJsonlFile<{ id: string }>(file);
    assert.deepEqual(
      rows.map((row) => row.id),
      ['a', 'b', 'c'],
      '拼行隐患消除的回归断言：三行全在、可解析',
    );
  } finally {
    cleanupTempRoot(root);
  }
});

test('C12-补1-6 干净文件逐字节不变：既有内容不动、新行落在尾部', () => {
  const root = makeTempRoot('jsonl-bytes-');
  try {
    const file = path.join(root, 'a.jsonl');
    fs.writeFileSync(file, `${ROW_A}\n${ROW_B}\n`, 'utf8');
    const before = fs.readFileSync(file);

    appendJsonl(file, JSON.parse(ROW_C));

    const after = fs.readFileSync(file);
    assert.ok(after.subarray(0, before.length).equals(before), '尾净追加不得改动任何既有字节');
    assert.equal(after.subarray(before.length).toString('utf8'), `${ROW_C}\n`, '新行落在干净边界');
    assert.deepEqual(tornSidecarsOf(file), [], '无旁路文件');
  } finally {
    cleanupTempRoot(root);
  }
});

test('C12-补1-7 既有回归：closure-failure-ledger / shadow-word-log / experience-log 追加行为不变', () => {
  const root = makeTempRoot('jsonl-consumers-');
  try {
    // closure-failure-ledger：FileClosureFailureLedger.append 落行可读回。
    const ledger = new FileClosureFailureLedger(root);
    const row = ledger.append({
      event_id: 'evt-a',
      at: '2026-11-29T00:00:00+08:00',
      attempts: 3,
      state: 'exhausted',
      error: 'boom',
    });
    assert.equal(readClosureFailures(root).length, 1, '台账行落盘');
    assert.equal(row.event_id, 'evt-a');

    // shadow-word-log：buildShadowWordRow → appendShadowWords → readShadowWords 往返不变。
    const word = buildShadowWordRow({
      event_id: 'evt-a',
      event_version: 1,
      origin: 'model-keyword',
      word: '样例',
      at_ms: 1764000000000,
      fp_model: null,
      fp_prompt: 'f'.repeat(64),
    });
    appendShadowWords(root, [word]);
    assert.deepEqual(readShadowWords(root), [word], '影子词行往返不变');

    // experience-log：ExperienceLog.append 落行可读回。
    const log = new ExperienceLog(root);
    const outcome = log.append(makeExperience());
    assert.equal(outcome.created, true);
    assert.equal(log.readAll().length, 1, '经历行落盘');
  } finally {
    cleanupTempRoot(root);
  }
});

test('C12-补1-8 隔离保全拷贝失败不阻主链：照样切除＋遥测计数（§2.2）', () => {
  const root = makeTempRoot('jsonl-copyfail-');
  resetAppendTornTailStats();
  try {
    const file = path.join(root, 'a.jsonl');
    fs.writeFileSync(file, `${ROW_A}\n${TORN}`, 'utf8');
    // 失败注入（路径过滤）：拦截 fs.writeFileSync，仅对 `.torn` 旁路目标抛错——
    // appendFileSync 内部（node:fs lib/fs.js）也路由到 writeFileSync（'a' flag），
    // 不过滤会把主行追加一起拦掉；目录 chmod 只读在 Windows 上不阻止建文件，注入不可靠。
    const realWriteFileSync = fs.writeFileSync;
    // 参数补类型注解（ZCode 补丁原样无注解，tsc noImplicitAny 报 TS7006——本行为推送前 typecheck 修复，语义零改动）。
    const intercept = mock.method(
      fs,
      'writeFileSync',
      ((target: fs.PathOrFileDescriptor, data: string | Uint8Array, ...rest: unknown[]) => {
        if (String(target).endsWith('.torn')) {
          throw Object.assign(new Error('EACCES-sim（测试注入：旁路证据文件写失败）'), { code: 'EACCES' });
        }
        return (realWriteFileSync as (t: fs.PathOrFileDescriptor, d: string | Uint8Array, ...r: unknown[]) => void)(
          target,
          data,
          ...rest,
        );
      }) as typeof fs.writeFileSync,
    );
    try {
      assert.doesNotThrow(() => appendJsonl(file, JSON.parse(ROW_B)), '拷贝失败不得阻断追加主链');

      const rows = readJsonlFile<{ id: string }>(file);
      assert.deepEqual(
        rows.map((row) => row.id),
        ['a', 'b'],
        '拷贝失败仍须切除残行，追加照常落干净边界',
      );
      const stats = appendTornTailStats();
      assert.equal(stats.quarantineCopyFailed, 1, '拷贝失败必须遥测计数');
      assert.equal(stats.tornTailHandled, 1, '残行处置照常计数');
    } finally {
      intercept.mock.restore();
    }
  } finally {
    resetAppendTornTailStats();
    cleanupTempRoot(root);
  }
});
