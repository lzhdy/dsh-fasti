/**
 * 装配层（第二层提案 v0.3 §6）：实时链路与记忆子系统之间唯一允许的窄接线目录。
 *
 * 静态纪律（由 tests/memory/schema.test.ts 的 M6 白名单门强制，投毒自证兜底）：
 *  1. 对 src/memory 的**值依赖**仅可命名引用白名单符号：
 *     runtime.openMemoryRuntime；gate.applyGate/normalizeLexicalText；
 *     serial.buildSerialMap/resolveSerials/isSerialRefusable。import type 编译擦除、不受此限。
 *  2. 不 import node:fs/node:sqlite，也不 new DatabaseSync：本层不持有任何文件句柄/数据库连接，
 *     所有 IO 都经注入的窄柄发生（N1，宿主唯一经 openMemoryRuntime 取得句柄）。
 *  3. 不在门裁决前对候选数组 .slice/.splice（N11 防线③）；top-k 只原样下传给 applyGate，
 *     由门在“过滤完成后”截断，绝不用弱尾凑数。
 *  4. 依赖单向：src/memory 不得反向 import 本目录（memory-to-assembly 探针标红）。
 *
 * 本模块只放纯编排：拿到调用方注入的窄柄与查询，取未截断全集后交布尔门裁决。
 * 句柄生命周期（打开/关闭/effect 绑定）属 WP4 宿主协议，不在本模块自开。
 */

import { normalizeLexicalText } from '../memory/lexical.ts';
import { TIME_ASSET_VERSIONS } from '../memory/time-lexicon.ts';
import { UnavailableError } from '../core/errors.ts';
import { resolveTimeConstraint } from '../memory/time-resolve.ts';
import type { GatedSearchOutcome, TimeAnchor } from '../memory/types.ts';
import type { RuntimeMemoryHandle, RuntimeSearchQuery } from '../memory/runtime.ts';

/**
 * 组时间锚点（#127）：装配层是全栈唯一供给 Anchor 的地方。
 * 首期字面量唯一值 Asia/Shanghai（UTC+8 无夏令时）、周一开篇；时刻取自窄查询注入的 atMs，
 * 本函数不读系统时钟。资产版本三元组进 replayKey，词表/文法/policy 任一升版都会改变重放键。
 */
function buildTimeAnchor(atMs: number): TimeAnchor {
  return {
    epochMs: atMs,
    zoneId: 'Asia/Shanghai',
    weekStartsOn: 1,
    assets: TIME_ASSET_VERSIONS,
  };
}

/**
 * 单次门控检索 accepted 条数硬顶（#172）。
 *
 * 取 20：召回信封是白名单轻量字段（不含长正文），20 条远低于任何模型的上下文压力，
 * 同时挡住「模型传 1e9 / 负数」这类越界值把排序结果整份搬出。
 */
export const MAX_GATED_SEARCH_LIMIT = 20;

/**
 * 门控检索 limit 归一（纯函数，#172）。
 *
 * 问题事实：`applyGate` 直接 `accepted.slice(0, limit)`，于是
 *  - 负值 → `slice(0, -1)` 反向裁掉末尾（本该「少给」却多给）；
 *  - 0 → 空结果（模型一条都拿不到）；
 *  - 超大值 / Infinity 无护栏。
 *
 * 归一放在**装配边界**（本函数），不改进 gate 纯函数：门内语义与冻结测试零漂移。
 * `undefined` 必须原样返回 —— v1 缺省「保留全部过门卡」是既有契约。
 */
export function normalizeGatedSearchLimit(limit?: number): number | undefined {
  if (limit === undefined || !Number.isFinite(limit)) {
    return undefined;
  }
  const truncated = Math.trunc(limit);
  if (truncated < 1) {
    return 1;
  }
  return Math.min(truncated, MAX_GATED_SEARCH_LIMIT);
}

/**
 * 门控召回编排（纯函数式，不持有 IO）：
 * 窄柄 searchExplained 返回 limit=undefined 的完整排序全集 → 规范化查询词 → applyGate 逐卡裁决，
 * limit 仅在门内排序完成后生效。装配层不重建/截断候选，杜绝门前进片。
 *
 * @param handle 调用方（宿主）注入的记忆窄柄；本函数不打开也不关闭它。
 * @param query  无 limit 键的窄查询（RuntimeSearchQuery），任何额外字段在窄柄边界即被丢弃。
 * @param limit  动态 top-k；v1 缺省保留全部过门卡，#129 起 V2 缺省回落 RANK_POLICY.defaultLimit（10）。
 *               #172 起在装配边界归一：非有限数→缺省、<1→1、>MAX_GATED_SEARCH_LIMIT→硬顶。
 */
export async function runGatedSearch(
  handle: RuntimeMemoryHandle,
  query: RuntimeSearchQuery,
  limit?: number,
): Promise<GatedSearchOutcome> {
  // L4 批 1 中间态：旧门（gate.ts / rules-v1~v3）已随旧检索栈归档，两段式检索与
  // 布尔门随批 5 重造。此处**显式抛 UnavailableError**，绝不静默返空伪装成「没有结果」——
  // 施工单 §5-5 授权检索功能中间态不可用，完工报告须如实写明。
  // 保留 normalizeGatedSearchLimit 纯函数与 MAX_GATED_SEARCH_LIMIT 常量（装配边界纪律，
  // 批 5 恢复时直接复用）；入参形状不变，避免 L6 适配器与工具桥编译面破裂。
  void handle;
  void query;
  void limit;
  await Promise.resolve();
  throw new UnavailableError(
    '记忆门控检索中间态不可用：旧检索栈已随 L4 批 1 归档，两段式布尔门随批 5 恢复（施工单 §5-5）',
  );
}
