/**
 * JSONL 原语 —— 原文层与结构层的落盘格式。
 *
 * 纪律：
 *  - 一行一条 JSON；写入用 append-only；
 *  - 读时逐行严格解析，坏行抛 CorruptedError（绝不用空串覆盖、绝不静默跳过，
 *    对应旧行为契约 1.1「读失败抛出、不用空串覆盖」与边界清单第 12 条）；
 *  - 保留未知字段：解析结果原样返回，不做字段裁剪（定案稿 §10.4 C2）。
 */

import fs from 'node:fs';
import path from 'node:path';

import { CorruptedError } from './errors.ts';
import { ensureDir } from './fsx.ts';

/** 序列化为一行（不含换行符）。 */
export function toJsonLine(value: unknown): string {
  return JSON.stringify(value);
}

/** JSONL 读取选项。 */
export interface JsonlReadOptions {
  /**
   * 尾行容忍模式（R-12 / §3.6 V-08 torn-read；C12-补拍① 谓词细化）：仅**最后一行** parse 失败
   * **且文本不以换行收尾**（tornTail = !text.endsWith('\n')，即物理上没写完的真残行）才视为截断不可见
   * （不消费、不推进，物理残行保留待下一轮重读）；末行带换行收尾＝写全的坏行，照抛；
   * 中间行坏仍抛 `CorruptedError` 硬失败。默认严格模式：任何坏行（含末行）都抛错，绝不静默容忍。
   */
  readonly tolerant?: boolean;
}

/**
 * 解析 JSONL 文本。
 * @param source 用于错误信息的来源描述（如文件路径）
 */
export function parseJsonl<T>(text: string, source: string, options?: JsonlReadOptions): T[] {
  const out: T[] = [];
  const lines = text.split('\n');

  let lastNonEmptyIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if ((lines[i] as string).trim() !== '') {
      lastNonEmptyIndex = i;
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] as string;
    if (raw.trim() === '') {
      // 空行（通常是文件末尾换行）不算坏行
      continue;
    }
    try {
      out.push(JSON.parse(raw) as T);
    } catch (error) {
      // C12-补拍①（tolerant 谓词细化）：真残行＝没写完（文本不以换行收尾）的末行；
      // 写全了（带换行收尾）却 parse 不过的末行是坏行，与中间坏行一样响亮失败。
      const tornTail = !text.endsWith('\n');
      if (options?.tolerant && tornTail && i === lastNonEmptyIndex) {
        // 末行截断残行：不可见、不消费；物理文件原样保留（R-12）。
        continue;
      }
      throw new CorruptedError(`JSONL 第 ${i + 1} 行解析失败（${source}）：${(error as Error).message}`, {
        cause: error,
      });
    }
  }

  return out;
}

/** 读取并解析 JSONL 文件（文件不存在返回空数组）。 */
export function readJsonlFile<T>(filePath: string, options?: JsonlReadOptions): T[] {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const text = fs.readFileSync(filePath, 'utf8');
  return parseJsonl<T>(text, filePath, options);
}

// ── C12-补1 追加前残行处置（拍-ⅩⅠ 残行边界裁定：残行非内容，追加前切除＝未完成写收尾）────

export interface AppendTornTailStats {
  /** 残行处置次数（探测到尾不净并切除）。 */
  readonly tornTailHandled: number;
  /** 隔离保全拷贝失败次数（尽力而为，失败仍切除，不阻主链）。 */
  readonly quarantineCopyFailed: number;
}

let tornTailStatsCounter: AppendTornTailStats = { tornTailHandled: 0, quarantineCopyFailed: 0 };

/** 残行处置遥测计数（读侧快照）。 */
export function appendTornTailStats(): AppendTornTailStats {
  return { ...tornTailStatsCounter };
}

export function resetAppendTornTailStats(): void {
  tornTailStatsCounter = { tornTailHandled: 0, quarantineCopyFailed: 0 };
}

/**
 * 追加前残行处置（C12-补1 §2.1–2.3）：探测（O(1)：stat＋1 字节读）→ 隔离保全 → 截断。
 * 只切未终结残片（末字节 ≠ '\n' 的尾部；换行收尾判别器＝补拍① 同款判别器反向使用，
 * 完整行永不切）；截断边界 keepBytes ＝ 最后一个 '\n'（含）的字节偏移，全文无 '\n' ＝ 0
 * （与 §2.3 定值 `Buffer.byteLength(text.slice(0, text.lastIndexOf('\n') + 1), 'utf8')` 同值：
 * 保留区全为完整行，UTF-8 decode→encode 逐字节往返相等）。
 */
function settleTornTailBeforeAppend(filePath: string): void {
  if (!fs.existsSync(filePath)) {
    return;
  }
  const size = fs.statSync(filePath).size;
  if (size === 0) {
    return;
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const lastByte = Buffer.alloc(1);
    fs.readSync(fd, lastByte, 0, 1, size - 1);
    if (lastByte[0] === 0x0a) {
      // 尾净：干净文件追加零副作用（不产旁路、不改字节）。
      return;
    }
  } finally {
    fs.closeSync(fd);
  }

  // 尾不净：残行字节（自最后一个 '\n' 之后起，全文无 '\n' 则全部）**先行隔离保全**，再截断。
  const content = fs.readFileSync(filePath);
  const keepBytes = content.lastIndexOf(0x0a) + 1;
  const torn = content.subarray(keepBytes);
  try {
    // 旁路证据文件：L3 quarantineCorruptProjection 的 `${file}.${ts}.corrupt` 同款命名模式；
    // 内容＝残行原始字节，不做任何转换（证据零损失）。
    fs.writeFileSync(`${filePath}.${Date.now()}.torn`, torn);
  } catch {
    // 拷贝失败照样截断并遥测计数（证据保全尽力而为，主链不阻——"观测丢失不是事实丢失"）。
    tornTailStatsCounter = {
      tornTailHandled: tornTailStatsCounter.tornTailHandled,
      quarantineCopyFailed: tornTailStatsCounter.quarantineCopyFailed + 1,
    };
  }
  fs.truncateSync(filePath, keepBytes);
  tornTailStatsCounter = {
    tornTailHandled: tornTailStatsCounter.tornTailHandled + 1,
    quarantineCopyFailed: tornTailStatsCounter.quarantineCopyFailed,
  };
}

/** append-only 追加一条记录（C12-补1：追加前残行处置——隔离保全＋切除，追加面落在干净边界）。 */
export function appendJsonl(filePath: string, value: unknown): void {
  ensureDir(path.dirname(filePath));
  settleTornTailBeforeAppend(filePath);
  fs.appendFileSync(filePath, `${toJsonLine(value)}\n`, { encoding: 'utf8' });
}

/** 统计 JSONL 文件的行数（用于 seq 分配与对账）。 */
export function countJsonlLines(filePath: string): number {
  if (!fs.existsSync(filePath)) {
    return 0;
  }
  const text = fs.readFileSync(filePath, 'utf8');
  if (text === '') {
    return 0;
  }
  const lines = text.split('\n');
  let count = 0;
  for (const line of lines) {
    if (line.trim() !== '') {
      count += 1;
    }
  }
  return count;
}
