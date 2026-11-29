/**
 * W3-2a 随机查询空模型 k_min 冻结表生成器（纯函数，默认不接生产门）。
 *
 * 设计出处：外审丙 A1 C6（门算法v2_外部盲评回复 §自适应门槛/冻结表）。
 *
 * 合规边界（立项书 200 §9 与 A1 C2/C3/C6）：
 *  - 本模块只在**索引构建期**被离线调用，产物是随索引版本冻结的纯整数表；
 *  - 概率浮点封闭在本文件内，门内未来只经 lookupKMin 读整数，运行时零概率、零随机、无时钟；
 *  - 全程无 Math.random：统计量来自字段文本本身，结果对同一语料逐字节可重放；
 *  - 不读终考卷、不被 gate.ts/locality.ts import（task215 NM-8 静态钉死）。
 *
 * 安全侧近似（必须读懂再改）：A1 的 rarecount 数的是「字段稀有 bigram 被查询命中的不同
 * 种类数」。精确种类占用分布推导繁琐；这里改数命中**次数** X~Binomial(qLen, p_f)，其中
 * p_f 是一次随机查询 token 落在该字段稀有集合内的边缘概率（集合内互斥事件求和）。
 * 种类数恒 ≤ 命中次数，故 P(种类数≥k) ≤ P(X≥k)；用 P(X≥k)≤1/N 定出的 k 只会更难放行，
 * 偏向 wc=0 的安全侧。未来若 wa 损失需要放松到精确占用模型，属判据变更，另走预注册 §9。
 */

import { emitUnits, normalizeBigramText } from './bigram.ts';

export const NULL_MODEL_SCHEMA = 'fasti-null-model-kmin/v1';
/** A1 C6 冻结的稀有度桶数 K=8。 */
export const RARITY_BUCKET_COUNT = 8;

export interface BigramCorpusStats {
  /** 全库 bigram token 出现总次数（含同一字段内重复），多项分布归一化分母 M。 */
  readonly totalBigramTokens: number;
  /** bigram → 总出现次数。 */
  readonly tokenFrequency: ReadonlyMap<string, number>;
  /** bigram → 含该 bigram 的字段文档数 df(g)。 */
  readonly documentFrequency: ReadonlyMap<string, number>;
  /** 每个字段去重后的 bigram 集合（与 df 文档粒度一致）。 */
  readonly fieldBigramSets: readonly ReadonlySet<string>[];
}

/** 扫描全库字段文本，复用 emitUnits 同规约统计词频/文档频率，纯确定性。 */
export function collectBigramStats(fieldDocuments: readonly string[]): BigramCorpusStats {
  const tokenFrequency = new Map<string, number>();
  const documentFrequency = new Map<string, number>();
  const fieldBigramSets: ReadonlySet<string>[] = [];
  let totalBigramTokens = 0;

  for (const doc of fieldDocuments) {
    const units = emitUnits(normalizeBigramText(doc));
    const uniq = new Set(units);
    fieldBigramSets.push(uniq);
    for (const unit of units) {
      totalBigramTokens += 1;
      tokenFrequency.set(unit, (tokenFrequency.get(unit) ?? 0) + 1);
    }
    for (const unit of uniq) {
      documentFrequency.set(unit, (documentFrequency.get(unit) ?? 0) + 1);
    }
  }
  return { totalBigramTokens, tokenFrequency, documentFrequency, fieldBigramSets };
}
