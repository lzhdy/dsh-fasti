/**
 * L4 轨道 3 · 封存卷合成世界构造器（施工单 §3；预注册定值＋拍-Ⅶ/拍-Ⅷ）。
 *
 * 用法：
 *   npx tsx scripts/build-sealed-world.ts --out <目录> [--seed n] [--force-rebuild]
 *
 * 定值（预注册＋拍-Ⅶ/拍-Ⅷ）：
 *  - 簇 ≥120：主卷 120 簇＋holdout 独立 20 簇（共 140），每簇 2 卡（金标＋同族近邻）；
 *  - 考卷 N≥300：五层 S0–S4 每层 60 金标探针（＋40 noGold：20 不可答＋20 噪声）；
 *  - 诱饵对 ≥100（按簇金标↔近邻配对，120 对，附 trigram-jaccard 客观近邻度）；
 *  - holdout ≥40 独立封存（40 题，五层各 8），与主卷零重叠、永不参与调参；
 *  - 实体维度：每簇 1 个人物实体（平台 id＋别名集），支撑拍-Ⅳ 二期人物考题。
 *
 * 纪律：
 *  - 全程确定性：种子注入 mulberry32（与 metrics.ts 同一 PRNG 源，#130 先例），
 *    禁 Math.random／Date.now／网络；时刻取自世界蓝本固定轴（WORLD_BASE_MS＋序号步进）；
 *  - 只写 --out 指定目录（已存在且非空即拒；--force-rebuild 只清带合成根标记的目录）；
 *  - 机械防自证（旧裁定 Q6 沿用）：S2–S4 查询不得为金标卡索引文本的连续子串；
 *    撰写源锁定 raw/summary；与 key_points 的 trigram 重合率超阈剔除——出卷前自跑校验器，fail-loud；
 *  - 同 seed 同世界：全部产物逐字节一致（红测锁死）。
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { IntegrityError } from '../src/core/errors.ts';
import { ensureDir, writeFileAtomic } from '../src/core/fsx.ts';
import { mulberry32 } from '../src/memory/audit/metrics.ts';
import type { Rng } from '../src/memory/audit/metrics.ts';
import { normalizeLexicalText } from '../src/memory/lexical.ts';

// ── 定值常量（预注册）───────────────────────────────────────────────────────

/** 世界种子（冻结：改种子＝改蓝图，须走预注册修订）。 */
export const SEALED_WORLD_SEED = 20261128;
/** 世界时间轴起点（2026-08-17T00:00:00Z）；全部事件时刻由它加序号步进派生，不读墙钟。 */
export const WORLD_BASE_MS = Date.UTC(2026, 7, 17, 0, 0, 0);
/** 时间轴跨度 100 天；参照时刻＝起点＋跨度。 */
export const WORLD_SPAN_MS = 100 * 24 * 60 * 60 * 1000;
export const WORLD_REFERENCE_NOW_MS = WORLD_BASE_MS + WORLD_SPAN_MS;

export const TEMPLATE_COUNT = 14;
export const VARIANTS_PER_TEMPLATE = 10;
export const TOTAL_CLUSTERS = TEMPLATE_COUNT * VARIANTS_PER_TEMPLATE; // 140
export const HOLDOUT_CLUSTERS = 20;
export const MAIN_CLUSTERS = TOTAL_CLUSTERS - HOLDOUT_CLUSTERS; // 120
export const PROBES_PER_LAYER = 60; // 五层各 60 → 主卷金标 300
export const HOLDOUT_PER_LAYER = 8; // holdout 40
export const UNANSWERABLE_PROBES = 20;
export const NOISE_PROBES = 20;

/**
 * 骨架槽位池版本（工位 10 润色升版；工位 10b 题干自洽修复再升版）：池字面任一变更都须升版本号，
 * 并入 manifest 登记四元组（seed／生成器 commit／池版本／立项书承诺哈希）。
 * v3：tpl6 星期/钟点两槽合并为 TPL6_TIME_SLOTS 完整时间串池。
 */
export const POOL_VERSION = 'skeleton-pool-v3';

/** 机械防自证阈值（旧裁定 Q6 沿用）。 */
export const SEALED_S1_MAX_CHAR_SHARE = 0.25;
export const SEALED_TRIGRAM_OVERLAP_MAX = 0.34;

const DAY_MS = 24 * 60 * 60 * 1000;
/** 事件在时间轴上的步进：8 小时（280 事件 × 8h ≈ 93.3 天 < 100 天跨度）。 */
const EVENT_STEP_MS = 8 * 60 * 60 * 1000;
const EVENT_DURATION_MS = 40 * 60 * 1000;

// ── 基础词库与确定性抽取 ────────────────────────────────────────────────────

const SURNAMES = ['王', '李', '张', '刘', '陈', '杨', '赵', '黄', '周', '吴', '徐', '孙', '林', '何'] as const;
const GIVEN_NAMES = ['芳', '强', '伟', '敏', '静', '帆', '磊', '蓉', '杰', '倩'] as const;

/** 人物实体：14×10 全唯一命名（姓＝模板序、名＝变体序），平台 id 与簇一一对应。 */
function personaOf(clusterIdx: number): {
  readonly entityId: string;
  readonly platformId: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
} {
  const surname = SURNAMES[Math.floor(clusterIdx / VARIANTS_PER_TEMPLATE)]!;
  const given = GIVEN_NAMES[clusterIdx % VARIANTS_PER_TEMPLATE]!;
  const displayName = `${surname}${given}`;
  return {
    entityId: `ent-clu${String(clusterIdx).padStart(3, '0')}`,
    platformId: `u_${1000 + clusterIdx}`,
    displayName,
    aliases: [displayName, `小${surname}`, `${given}${given}`],
  };
}

function rint(rng: Rng, lo: number, hi: number): number {
  return lo + Math.floor(rng() * (hi - lo + 1));
}
function pick<T>(rng: Rng, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}
// ── 骨架词槽位池（工位 4 修复：每池 ≥ VARIANTS_PER_TEMPLATE，按变体序唯一分配，跨变体零复用）──

// 池约定：前 10 位＝金标半池（gold，variantIdx 直取），后 10 位＝近邻半池（neighbor，variantIdx+10 直取）；
// 两半池字面互不相交，保证跨变体全量零复用、族内金标/近邻可判别。

/** 时段/星期槽（tpl3 报价单、tpl6 面试、tpl12 装修）。 */
const WEEKDAY_SLOTS = [
  // gold 半池
  '周一', '周二', '周三', '周四', '周五',
  '周一上午', '周二下午', '周三中午', '周四傍晚', '周五晚上',
  // neighbor 半池
  '周六', '周日', '周一晚上', '周二清晨', '周三午后', '周四黄昏',
  '周五清晨', '周六上午', '周日下午', '周二深夜',
] as const;
/** 借阅物件槽（tpl4 图书馆借书）。 */
const BOOK_SLOTS = [
  '时间简史', '果壳中的宇宙', '沉默的大多数', '围城', '人类简史',
  '活着', '百年孤独', '乡土中国', '三体', '球状闪电',
  '追风筝的人', '平凡的世界', '白夜行', '月亮与六便士', '局外人',
  '老人与海', '挪威的森林', '解忧杂货店', '目送', '我们仨',
] as const;
/**
 * tpl6 面试专用完整时间串池（工位 10b 修复：星期与时段钟点合并为一条自含整串，
 * 不再由 WEEKDAY＋HOUR 两个槽拼接，杜绝时段词并列/矛盾）。金标前 10＝白天常规场，
 * 近邻后 10＝早/晚/周末非常规场；两半池字面与规范化时间均不交，跨 10 变体零字面复用。
 */
export const TPL6_TIME_SLOTS = [
  // gold 半池（工作日白天常规场）
  '周一上午9点', '周二上午10点', '周三上午11点', '周四中午12点', '周五下午1点',
  '周一下午2点', '周二下午3点', '周三下午4点', '周四下午5点', '周五傍晚6点',
  // neighbor 半池（早/晚/周末非常规场）
  '周六清晨7点', '周日早上8点', '周一晚上7点', '周二晚上8点', '周三晚上9点',
  '周四晚间10点', '周六上午9点', '周日上午10点', '周五清晨6点', '周六晚上10点',
] as const;
/** 会面形式槽（tpl6 面试；金标/近邻两半池字面不交）。 */
const FORM_SLOTS = [
  '视频面试', '电话沟通', '线下面谈', '语音通话', '现场交流', '书面初筛',
  '视频初面', '电话复核', '线上面谈', '现场复试',
  '语音初面', '视频复核', '电话初面', '线下面试', '书面复核',
  '线上复试', '现场初面', '邮件初筛', '语音沟通', '视频终审',
] as const;
/** 宠物名池（tpl8 猫看病）：10 名按变体序唯一分配，跨家族不复用（近邻沿用同簇宠物名）。 */
const PET_NAME_SLOTS = [
  '糯米', '年糕', '豆豆', '煤球', '橘子', '布丁', '汤圆', '果冻', '花花', '咪咪',
] as const;
/** 团建地点槽（tpl9）。 */
const PLACE_SLOTS = [
  '莫干山', '千岛湖', '崇明岛', '乌镇', '西塘',
  '太湖西山', '雁荡山', '楠溪江', '朱家尖', '龙井村',
  '天目湖', '天目山', '泸沽湖', '鼓浪屿', '凤凰古城', '丽江古城',
  '阳朔', '嵊泗列岛', '东极岛', '婺源篁岭',
] as const;
/** 教练姓氏槽（tpl10 学车）。 */
const COACH_SLOTS = [
  '王', '李', '赵', '钱', '孙', '周', '吴', '郑', '冯', '陈',
  '褚', '卫', '蒋', '沈', '韩', '杨', '朱', '秦', '尤', '许',
] as const;
/** 房间槽（tpl12 装修）。 */
const ROOM_SLOTS = [
  '厨房', '卫生间', '阳台', '客厅', '卧室',
  '书房', '餐厅', '玄关', '衣帽间', '储物间',
  '儿童房', '地下室', '阁楼', '储藏室', '洗衣房', '杂物间',
  '阳光房', '设备间', '客卫', '露台',
] as const;
/** 颜色槽（tpl12 装修）。 */
const COLOR_SLOTS = [
  '浅灰', '米白', '雾蓝', '暖黄', '浅木',
  '奶咖', '豆绿', '藕粉', '炭黑', '杏色',
  '银白', '赭石', '黛青', '绛红', '墨绿', '米黄',
  '烟灰', '橘色', '紫灰', '棕红',
] as const;
/** 烘焙品类槽（tpl14）。 */
const CAKE_SLOTS = [
  '戚风', '芝士', '海绵', '布朗尼', '提拉米苏',
  '慕斯', '磅蛋糕', '曲奇', '麦芬', '舒芙蕾',
  '蛋挞', '泡芙', '千层', '马卡龙', '甜甜圈', '蛋黄酥',
  '绿豆糕', '桂花糕', '凤梨酥', '老婆饼',
] as const;

/**
 * 单侧槽位按变体序唯一分配（先例 personaOf :69-84：姓＝模板序、名＝变体序）：
 * 池长须 ≥ VARIANTS_PER_TEMPLATE；取 variantIdx 位。全程确定性，不触 Math.random。
 */
function slotAt<T>(pool: readonly T[], variantIdx: number): T {
  if (pool.length < VARIANTS_PER_TEMPLATE) {
    throw new IntegrityError(
      `骨架词池仅 ${pool.length} 词 < ${VARIANTS_PER_TEMPLATE}，无法按变体序唯一分配`,
    );
  }
  return pool[variantIdx]!;
}

/**
 * 金标/近邻双侧槽位成对分配（工位 4 返工）：池长须 ≥ VARIANTS_PER_TEMPLATE × 2，
 * 金标取 variantIdx 位、近邻取 variantIdx+VARIANTS_PER_TEMPLATE 位（两半池字面不交）；
 * 同模板 10 变体跨变体全量零复用，且族内金标/近邻取值不同（同族近邻可客观判别）。
 */
function slotPair<T>(pool: readonly T[], variantIdx: number): readonly [T, T] {
  if (pool.length < VARIANTS_PER_TEMPLATE * 2) {
    throw new IntegrityError(
      `骨架词池仅 ${pool.length} 词 < ${VARIANTS_PER_TEMPLATE * 2}（金标/近邻各 ≥10）`,
    );
  }
  return [pool[variantIdx]!, pool[variantIdx + VARIANTS_PER_TEMPLATE]!] as const;
}

// ── 场景模板（14 族；金标与同族近邻共享模板、关键事实不同——近邻可客观计量）──

interface EventContent {
  readonly keyPoints: readonly string[];
  readonly summary: string;
  /** S0 源：raw 中用户原样问过的一句。 */
  readonly userQuestion: string;
  /** 叙述轮（全 user，对齐 D1 合成先例）；userQuestion 作为中间轮插入。 */
  readonly narrative: readonly [string, string];
}

/** 双侧骨架词字面集合：gold＝金标侧槽位，neighbor＝近邻侧槽位；两侧各自逐变体唯一。 */
interface SkeletonSlots {
  readonly gold: readonly string[];
  readonly neighbor: readonly string[];
}

interface TemplateContent {
  readonly highRiskLabels: readonly string[];
  /** S2 共享的 2 字内容词（出现在金标 keyPoints 中）。 */
  readonly sharedWord: string;
  /** S2 重叠换述：含 sharedWord，与 key_points 无 ≥3 码点连续重合、非索引文本子串。 */
  readonly s2Query: string;
  /** S3 同义改写：与金标词面无 ≥3 码点连续共享。 */
  readonly s3Query: string;
  /** 本簇双侧骨架词字面集合（场景/物件/形式/时间槽位）——跨变体零复用＋族内可判别校验依据。 */
  readonly skeleton: SkeletonSlots;
  /** 宠物等具名实体名（非人物）；无则 null。 */
  readonly petName: string | null;
  readonly gold: EventContent;
  readonly neighbor: EventContent;
}

type TemplateBuilder = (ctx: {
  readonly rng: Rng;
  readonly name: string;
  /** 变体序号（0..9）——批 9-R3：日期按变体序号唯一分配（同模板不同簇不撞日期）。 */
  readonly variantIdx: number;
}) => TemplateContent;

const TEMPLATES: readonly TemplateBuilder[] = [
  // 1. 荷花翻倍题（无高危标签）
  ({ rng, name, variantIdx }) => {
    const d1 = rint(rng, 26, 40);
    const d2 = d1 - rint(rng, 2, 6);
    const gold: EventContent = {
      keyPoints: [
        `荷花每天面积翻倍，第${d1}天长满池塘`,
        `第${d1 - 1}天荷花长到池塘的一半`,
        `${name}拿这道翻倍题考过助手`,
      ],
      summary: `用户转述${name}出的荷花翻倍题：每天面积翻倍，第${d1}天长满池塘，则第${d1 - 1}天到一半。`,
      userQuestion: `荷花每天翻倍的话，第${d1}天长满池塘，那长到一半是第几天？`,
      narrative: [`今天${name}给我出了一道题，说荷花每天面积翻倍。`, `我答对了，是第${d1 - 1}天。`],
    };
    const neighbor: EventContent = {
      keyPoints: [
        `荷花每天面积翻倍，第${d2}天长满池塘`,
        `第${d2 - 1}天荷花长到池塘的一半`,
        `${name}把题目数字改小后又问了一遍`,
      ],
      summary: `${name}把翻倍题改成第${d2}天长满，答案相应变成第${d2 - 1}天到一半。`,
      userQuestion: `改成第${d2}天长满的话，一半又是第几天？`,
      narrative: [`${name}换了个数字又考我一次。`, `这次答案是第${d2 - 1}天。`],
    };
    return {
      highRiskLabels: [],
      sharedWord: '荷花',
      s2Query: '荷花这道题，长满到底是第几天？',
      s3Query: '莲花盖住整个水池是第几日？',
      skeleton: { gold: [], neighbor: [] },
      petName: null,
      gold,
      neighbor,
    };
  },
  // 2. 退押金（承诺＋日期）
  ({ rng, name, variantIdx }) => {
    // 批 9-R3：日期按变体序号唯一分配（11月1..10）——贴近真实"一天一件事"，跨主题不撞日期
    const month = 11;
    const day = 1 + variantIdx;
    const amount = rint(rng, 16, 32) * 100;
    const day2 = Math.max(3, day - rint(rng, 3, 7));
    const amount2 = amount + pick(rng, [-400, 400]);
    const gold: EventContent = {
      keyPoints: [
        `${name}答应${month}月${day}日退还押金${amount}元`,
        `退租交接在${month}月${day - 1}日下午完成`,
        '押金通过转账退回，不用现场交接',
      ],
      summary: `用户与${name}确认退租安排：押金${amount}元于${month}月${day}日退还。`,
      userQuestion: `${name}说押金${amount}元${month}月${day}日退给我，我要不要当天提醒他？`,
      narrative: [`今天和${name}把退租的事定了。`, `希望到时候顺利到账。`],
    };
    const neighbor: EventContent = {
      keyPoints: [
        `${name}答应${month}月${day2}日退还押金${amount2}元`,
        `退租交接在${month}月${day2 - 1}日上午完成`,
        '押金通过转账退回，不用现场交接',
      ],
      summary: `另一处退租：${name}答应${month}月${day2}日退押金${amount2}元。`,
      userQuestion: `这套的押金${amount2}元是${month}月${day2}日退吧？`,
      narrative: [`又确认了一遍另一套的退租日期。`, `这次是${day2}日。`],
    };
    return {
      highRiskLabels: ['承诺', '日期'],
      sharedWord: '押金',
      s2Query: '押金说好了哪一天退回来？',
      s3Query: '保证金讲定哪一日归还？',
      skeleton: { gold: [], neighbor: [] },
      petName: null,
      gold,
      neighbor,
    };
  },
  // 3. 报价单（承诺）
  ({ rng, name, variantIdx }) => {
    const amount = (rint(rng, 28, 56) / 10).toFixed(1);
    const [weekday, weekday2] = slotPair(WEEKDAY_SLOTS, variantIdx);
    const amount2 = (Number(amount) + 0.4).toFixed(1);
    const gold: EventContent = {
      keyPoints: [`报价单最终定为${amount}万元`, `${weekday}前必须发给客户`, `${name}要求报价里去掉培训费`],
      summary: `报价单定为${amount}万元，${weekday}前发客户；${name}要求去掉培训费。`,
      userQuestion: `报价单改成${amount}万，${weekday}前发客户，这样行吗？`,
      narrative: [`今天把报价单定了稿。`, `按${name}的意见删了培训费。`],
    };
    const neighbor: EventContent = {
      keyPoints: [`报价单最终定为${amount2}万元`, `${weekday2}前必须发给客户`, `${name}要求报价里保留培训费`],
      summary: `另一版报价定为${amount2}万元，${weekday2}前发。`,
      userQuestion: `另一版报价${amount2}万${weekday2}发，没问题吧？`,
      narrative: [`另一客户那版也定了。`, `这版留了培训费。`],
    };
    return {
      highRiskLabels: ['承诺'],
      sharedWord: '报价',
      s2Query: '报价文件最终定了多少万？',
      s3Query: '价目文书末了敲定了几何？',
      skeleton: { gold: [weekday], neighbor: [weekday2] },
      petName: null,
      gold,
      neighbor,
    };
  },
  // 4. 图书馆借书（日期）
  ({ rng, name, variantIdx }) => {
    const [book, book2] = slotPair(BOOK_SLOTS, variantIdx);
    const month = 10;   // 批 9-R3：借书独占 10 月（与退押金 11 月、团建 12 月互不重叠）
    const day = 11 + variantIdx;
    const day2 = Math.max(3, day - rint(rng, 2, 5));
    const gold: EventContent = {
      keyPoints: [`在图书馆借了《${book}》`, `还书日期是${month}月${day}日`, '逾期一天罚款五角'],
      summary: `用户在图书馆借了《${book}》，${month}月${day}日到期；${name}提醒别逾期。`,
      userQuestion: `我借的那本《${book}》是${month}月${day}日还，对吧？`,
      narrative: [`今天去图书馆借了本书。`, `${name}还提醒我记得还。`],
    };
    const neighbor: EventContent = {
      keyPoints: [`在图书馆借了《${book2}》`, `还书日期是${month}月${day2}日`, '逾期一天罚款五角'],
      summary: `另一次借了《${book2}》，${month}月${day2}日到期。`,
      userQuestion: `《${book2}》是${month}月${day2}日还吧？`,
      narrative: [`又借了一本。`, `这次到期早一点。`],
    };
    return {
      highRiskLabels: ['日期'],
      sharedWord: '图书馆',
      s2Query: '图书馆那本书最迟几号还？',
      s3Query: '书屋借的那册最晚哪天归还？',
      skeleton: { gold: [book], neighbor: [book2] },
      petName: null,
      gold,
      neighbor,
    };
  },
  // 5. 健身计划（否定）
  ({ rng, name, variantIdx }) => {
    const freq = rint(rng, 2, 4);
    const km = rint(rng, 3, 8);
    const minutes = rint(rng, 30, 60);
    const gold: EventContent = {
      keyPoints: [`计划每周跑步${freq}次，每次${km}公里`, '不打算办健身卡', `${name}约用户周末一起晨跑`],
      summary: `用户定下跑步计划：每周${freq}次、每次${km}公里，不办健身卡。`,
      userQuestion: `我打算每周跑${freq}次、每次${km}公里，不办卡，你看行不行？`,
      narrative: [`今天把运动计划定了。`, `${name}约我周末一起跑。`],
    };
    const neighbor: EventContent = {
      keyPoints: [`计划每周游泳${freq}次，每次${minutes}分钟`, '不打算办游泳年卡', `${name}推荐了一家游泳馆`],
      summary: `另一版计划改为游泳：每周${freq}次、每次${minutes}分钟。`,
      userQuestion: `改成每周游泳${freq}次、每次${minutes}分钟呢？`,
      narrative: [`也考虑过游泳方案。`, `游泳馆是${name}推荐的。`],
    };
    return {
      highRiskLabels: ['否定'],
      sharedWord: '跑步',
      s2Query: '跑步每次到底跑几公里？',
      s3Query: '慢跑一周安排几回、每回多长？',
      skeleton: { gold: [], neighbor: [] },
      petName: null,
      gold,
      neighbor,
    };
  },
  // 6. 面试安排（日期＋原话）
  ({ rng, name, variantIdx }) => {
    // 工位 10b：星期＋时段钟点合并为完整时间串（TPL6_TIME_SLOTS），不再双槽拼接。
    const [timeSlot, timeSlot2] = slotPair(TPL6_TIME_SLOTS, variantIdx);
    const [form, form2] = slotPair(FORM_SLOTS, variantIdx);
    const gold: EventContent = {
      keyPoints: [`面试约在${timeSlot}`, `面试形式为${form}`, '面试官原话是"作品集看得最重"'],
      summary: `面试定在${timeSlot}（${form}）；${name}转达面试官原话"作品集看得最重"。`,
      userQuestion: `面试是${timeSlot}对吧？要准备什么？`,
      narrative: [`今天收到了面试通知。`, `${name}帮我打听了面试官的偏好。`],
    };
    const neighbor: EventContent = {
      keyPoints: [`面试约在${timeSlot2}`, `面试形式为${form2}`, '面试官原话是"临场反应看得最重"'],
      summary: `另一场面试在${timeSlot2}，${form2}进行。`,
      userQuestion: `另一场是${timeSlot2}吧？`,
      narrative: [`还有一场面试也约了。`, `这场要跑一趟现场。`],
    };
    return {
      highRiskLabels: ['日期', '原话'],
      sharedWord: '面试',
      s2Query: '面试排在星期几、几点钟？',
      s3Query: '面谈排在礼拜几、啥时辰？',
      skeleton: { gold: [timeSlot, form], neighbor: [timeSlot2, form2] },
      petName: null,
      gold,
      neighbor,
    };
  },
  // 7. 快递理赔（承诺）
  ({ rng, name, variantIdx }) => {
    const amount = rint(rng, 6, 15) * 10;
    const workdays = rint(rng, 3, 7);
    const amount2 = amount + 30;
    const workdays2 = workdays + 2;
    const gold: EventContent = {
      keyPoints: [`快递包裹破损，客服承诺赔付${amount}元`, `赔款${workdays}个工作日内到账`, '单号已提供给客服备案'],
      summary: `快递包裹破损，客服承诺赔付${amount}元，${workdays}个工作日内到账；${name}让用户留好单号。`,
      userQuestion: `客服答应赔${amount}元，说${workdays}个工作日到账，靠谱吗？`,
      narrative: [`快递到了但包裹破了。`, `找客服扯了半天。`],
    };
    const neighbor: EventContent = {
      keyPoints: [`快递包裹丢失，客服承诺赔付${amount2}元`, `赔款${workdays2}个工作日内到账`, '已提交购物凭证截图'],
      summary: `另一起是包裹丢失，客服承诺赔${amount2}元，${workdays2}个工作日到账。`,
      userQuestion: `丢件那单赔${amount2}元，${workdays2}个工作日到账？`,
      narrative: [`上个月还有一单直接丢了。`, `那次赔得更多。`],
    };
    return {
      highRiskLabels: ['承诺'],
      sharedWord: '快递',
      s2Query: '快递赔的钱几天能到账？',
      s3Query: '邮包摔坏补偿几块啥时入账？',
      skeleton: { gold: [], neighbor: [] },
      petName: null,
      gold,
      neighbor,
    };
  },
  // 8. 猫看病（强断言）
  ({ rng, name, variantIdx }) => {
    // 工位 4 修复：宠物名按变体序从 ≥10 名池唯一分配，跨家族（簇）不复用。
    const cat = PET_NAME_SLOTS[variantIdx]!;
    // 病症诊断属关键事实词（金标/近邻互补成对），豁免骨架词交集断言。
    const illness = pick(rng, ['猫藓', '耳螨'] as const);
    const freq = rint(rng, 2, 3);
    const illness2 = illness === '猫藓' ? '耳螨' : '猫藓';
    const gold: EventContent = {
      keyPoints: [`猫${cat}确诊${illness}，需要药浴每周${freq}次`, `医生明确说${illness}绝对不传染`, '两周后复查'],
      summary: `${cat}确诊${illness}，药浴每周${freq}次；${name}陪同就诊，医生明确说绝对不传染。`,
      userQuestion: `${cat}查出${illness}，每周药浴${freq}次，医生说不传染，能放心吗？`,
      narrative: [`今天带${cat}去了宠物医院。`, `${name}陪我一起去的。`],
    };
    const neighbor: EventContent = {
      keyPoints: [`猫${cat}确诊${illness2}，需要滴药每天一次`, `医生说${illness2}对人无害`, '一周后复查'],
      summary: `后来${cat}又查出${illness2}，改为每天滴药一次。`,
      userQuestion: `${cat}又查出${illness2}，每天滴药一次就行？`,
      narrative: [`复查时又发现点新毛病。`, `好在不严重。`],
    };
    return {
      highRiskLabels: ['强断言'],
      sharedWord: '药浴',
      s2Query: '药浴一周到底给它洗几次？',
      s3Query: '洗毛澡每礼拜该洗几趟？',
      skeleton: { gold: [], neighbor: [] },
      petName: cat,
      gold,
      neighbor,
    };
  },
  // 9. 团建（日期）
  ({ rng, name, variantIdx }) => {
    const [place, place2] = slotPair(PLACE_SLOTS, variantIdx);
    const month = 12;
    const day = 1 + variantIdx;
    const cost = rint(rng, 6, 12) * 100;
    const gold: EventContent = {
      keyPoints: [`团建定在${month}月${day}日去${place}`, `两天一夜，人均预算${cost}元`, `${name}负责订车`],
      summary: `团建定在${month}月${day}日去${place}，两天一夜人均${cost}元；${name}负责订车。`,
      userQuestion: `团建是${month}月${day}日去${place}吧，人均多少来着？`,
      narrative: [`今天行政把团建方案发了。`, `我第一时间报了名。`],
    };
    const neighbor: EventContent = {
      keyPoints: [`上次团建去的是${place2}`, `一天往返，人均花了${cost - 200}元`, `${name}负责订的餐`],
      summary: `上一次团建是去${place2}，一天往返，人均${cost - 200}元。`,
      userQuestion: `上次团建去${place2}花了多少来着？`,
      narrative: [`聊起上次的团建。`, `那次只去了一天。`],
    };
    return {
      highRiskLabels: ['日期'],
      sharedWord: '团建',
      s2Query: '团建这回人均预算多少元？',
      s3Query: '集体活动这趟每位花销几何？',
      skeleton: { gold: [place], neighbor: [place2] },
      petName: null,
      gold,
      neighbor,
    };
  },
  // 10. 学车（日期）
  ({ rng, name, variantIdx }) => {
    // 驾考科目属关键事实词（金标/近邻互补成对），豁免骨架词交集断言。
    const subject = pick(rng, ['科目二', '科目三'] as const);
    const subject2 = subject === '科目二' ? '科目三' : '科目二';
    const month = 12;
    const day = 11 + variantIdx;
    const [coach, coach2] = slotPair(COACH_SLOTS, variantIdx);
    const gold: EventContent = {
      keyPoints: [`${subject}考试约在${month}月${day}日`, `教练姓${coach}，让提前半小时到`, '考场在东郊'],
      summary: `${subject}约在${month}月${day}日考试；${coach}教练让提前半小时到，考场在东郊。`,
      userQuestion: `${subject}约的${month}月${day}日考，教练姓什么来着？`,
      narrative: [`今天把${subject}约上了。`, `${name}陪我踩过点。`],
    };
    const neighbor: EventContent = {
      keyPoints: [`${subject2}考试约在${month}月${Math.max(3, day - 6)}日`, `教练姓${coach2}`, '考场在西郊'],
      summary: `${subject2}约在${month}月${Math.max(3, day - 6)}日，教练姓${coach2}，考场在西郊。`,
      userQuestion: `${subject2}是${month}月${Math.max(3, day - 6)}日考吧？`,
      narrative: [`${subject2}的时间也定了。`, `考场换了方向。`],
    };
    return {
      highRiskLabels: ['日期'],
      sharedWord: '考试',
      s2Query: '考试约在了几月几号？',
      s3Query: '测验排在哪天举行？',
      skeleton: { gold: [coach], neighbor: [coach2] },
      petName: null,
      gold,
      neighbor,
    };
  },
  // 11. 基金定投（日期）
  ({ rng, name, variantIdx }) => {
    const day = rint(rng, 5, 28);
    const amount = rint(rng, 10, 30) * 100;
    // 投资标的指数属关键事实词（投哪只基金是事件核心事实），豁免骨架词交集断言。
    const index = pick(rng, ['沪深300', '中证500', '标普500'] as const);
    const index2 = index === '沪深300' ? '中证500' : '沪深300';
    const gold: EventContent = {
      keyPoints: [`每月${day}日定投${amount}元到${index}基金`, '定投雷打不动，跌也不停', `${name}提醒别一次梭哈`],
      summary: `用户定了纪律：每月${day}日定投${amount}元到${index}；${name}提醒别一次梭哈。`,
      userQuestion: `我每月${day}号定投${amount}到${index}，这个纪律对不对？`,
      narrative: [`今天把定投设好了。`, `${name}劝我别上头。`],
    };
    const neighbor: EventContent = {
      keyPoints: [`每月${Math.max(2, day - 5)}日定投${amount - 500}元到${index2}基金`, '那只基金后来暂停了申购', `${name}自己也定投这只`],
      summary: `另一笔定投是每月${Math.max(2, day - 5)}日投${amount - 500}元到${index2}。`,
      userQuestion: `另一只基金是每月几号投多少来着？`,
      narrative: [`之前还试过另一只基金。`, `后来那只停售了。`],
    };
    return {
      highRiskLabels: ['日期'],
      sharedWord: '定投',
      s2Query: '定投每月几号扣多少钱？',
      s3Query: '按期投基几号划多少钱？',
      skeleton: { gold: [], neighbor: [] },
      petName: null,
      gold,
      neighbor,
    };
  },
  // 12. 装修（无高危标签）
  ({ rng, name, variantIdx }) => {
    const [room, room2] = slotPair(ROOM_SLOTS, variantIdx);
    const [color, color2] = slotPair(COLOR_SLOTS, variantIdx);
    const weekday = slotAt(WEEKDAY_SLOTS, variantIdx);
    const gold: EventContent = {
      keyPoints: [`${room}瓷砖选了${color}色`, `瓷砖${weekday}送货入户`, `${name}说美缝剂颜色随瓷砖`],
      summary: `${room}瓷砖选定${color}色，${weekday}送货；${name}建议美缝剂随瓷砖色。`,
      userQuestion: `${room}瓷砖定的${color}色，${weekday}送货，没问题吧？`,
      narrative: [`今天去建材市场把砖定了。`, `${name}陪我挑了一下午。`],
    };
    const neighbor: EventContent = {
      keyPoints: [`${room2}墙砖选了${color2}色`, '墙砖下周送货入户', '美缝剂选了同色系的'],
      summary: `${room2}墙砖定了${color2}色，下周送货。`,
      userQuestion: `${room2}墙砖是${color2}色吧？`,
      narrative: [`${room2}的砖也定了。`, `颜色更素一点。`],
    };
    return {
      highRiskLabels: [],
      sharedWord: '瓷砖',
      s2Query: '瓷砖挑的是哪个色系？',
      s3Query: '墙地砖拣的啥色泽？',
      skeleton: { gold: [room, color, weekday], neighbor: [room2, color2] },
      petName: null,
      gold,
      neighbor,
    };
  },
  // 13. 兼职翻译（承诺＋日期）
  ({ rng, name, variantIdx }) => {
    const rate = rint(rng, 15, 22) * 10;
    const month = 1;
    const day = 1 + variantIdx;
    const rate2 = rate + 20;
    const gold: EventContent = {
      keyPoints: [`兼职翻译每千字${rate}元`, `截稿日期是${month}月${day}日`, `${name}要求先试译三百字`],
      summary: `兼职翻译活：每千字${rate}元，${month}月${day}日截稿；${name}要求先试译三百字。`,
      userQuestion: `翻译活每千字${rate}元、${month}月${day}日截稿，接不接？`,
      narrative: [`今天有人介绍了个翻译的活。`, `是${name}那边牵的线。`],
    };
    const neighbor: EventContent = {
      keyPoints: [`上一次的翻译活每千字${rate2}元`, `那次截稿提前了两天`, `${name}验收很严格`],
      summary: `上一次翻译活每千字${rate2}元，截稿还提前了两天。`,
      userQuestion: `上次翻译每千字多少钱来着？`,
      narrative: [`聊起上次做翻译的经历。`, `那次价钱高一些但催得紧。`],
    };
    return {
      highRiskLabels: ['承诺', '日期'],
      sharedWord: '翻译',
      s2Query: '翻译活千字酬劳给多少？',
      s3Query: '译稿千字符酬劳几何？',
      skeleton: { gold: [], neighbor: [] },
      petName: null,
      gold,
      neighbor,
    };
  },
  // 14. 烘焙（无高危标签）
  ({ rng, name, variantIdx }) => {
    const [cake, cake2] = slotPair(CAKE_SLOTS, variantIdx);
    const temp = rint(rng, 28, 34) * 5;
    const minutes = rint(rng, 8, 13) * 5;
    const gold: EventContent = {
      keyPoints: [`${cake}蛋糕用${temp}度烤${minutes}分钟`, '烤完立刻倒扣放凉', `${name}提醒蛋白打发到湿性发泡`],
      summary: `${cake}蛋糕配方：${temp}度烤${minutes}分钟，烤完倒扣；${name}提醒蛋白打到湿性发泡。`,
      userQuestion: `${cake}蛋糕${temp}度烤${minutes}分钟，火候对吗？`,
      narrative: [`今天试了一次烤蛋糕。`, `${name}远程指导的。`],
    };
    const neighbor: EventContent = {
      keyPoints: [`${cake2}蛋糕用${temp + 10}度烤${minutes + 10}分钟`, '烤完不用倒扣', '表面盖锡纸防开裂'],
      summary: `${cake2}蛋糕则要${temp + 10}度烤${minutes + 10}分钟，不用倒扣。`,
      userQuestion: `${cake2}蛋糕是${temp + 10}度烤${minutes + 10}分钟吧？`,
      narrative: [`另一种蛋糕的火候不一样。`, `不用倒扣这点最容易混。`],
    };
    return {
      highRiskLabels: [],
      sharedWord: '蛋糕',
      s2Query: '蛋糕烤几分钟、几度火？',
      s3Query: '糕点烘制多长久、温几档？',
      skeleton: { gold: [cake], neighbor: [cake2] },
      petName: null,
      gold,
      neighbor,
    };
  },
];

// ── 世界蓝图构造（纯函数）──────────────────────────────────────────────────

export interface PersonaSeed {
  readonly entityId: string;
  readonly platformId: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
  readonly clusterId: string;
}

export interface CardSeed {
  readonly cardId: string;
  readonly eventId: string;
  readonly clusterId: string;
  readonly familyId: string;
  readonly role: 'gold' | 'neighbor';
  readonly displayCues: readonly string[];
  readonly indexText: string;
  readonly entityIds: readonly string[];
  readonly highRiskLabels: readonly string[];
  readonly startedAt: string;
  readonly endedAt: string;
}

export interface ClusterSeed {
  readonly clusterId: string;
  readonly templateId: string;
  readonly partition: 'main' | 'holdout';
  readonly highRiskLabels: readonly string[];
  readonly persona: PersonaSeed;
  readonly sharedWord: string;
  readonly s2Query: string;
  readonly s3Query: string;
  /** 本簇双侧骨架词字面集合（场景/物件/形式/时间槽位）。 */
  readonly skeleton: SkeletonSlots;
  /** 宠物等具名实体名（非人物）；无则 null。 */
  readonly petName: string | null;
  readonly goldCardId: string;
  readonly neighborCardId: string;
  readonly cards: readonly CardSeed[];
  readonly goldEvent: EventSeedRecord;
  readonly neighborEvent: EventSeedRecord;
}

export interface EventSeedRecord {
  readonly eventId: string;
  readonly clusterId: string;
  readonly role: 'gold' | 'neighbor';
  readonly keyPoints: readonly string[];
  readonly summary: string;
  readonly userQuestion: string;
  readonly turns: readonly string[];
  readonly startedAtMs: number;
  readonly endedAtMs: number;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** holdout 簇按序号取模 7 余 3（20 簇均匀散布全部模板，与主卷零重叠）。 */
export function isHoldoutCluster(clusterIdx: number): boolean {
  return clusterIdx % 7 === 3;
}

function buildCluster(templateIdx: number, variantIdx: number, rng: Rng): ClusterSeed {
  const clusterIdx = templateIdx * VARIANTS_PER_TEMPLATE + variantIdx;
  const clusterId = `clu-${String(clusterIdx).padStart(3, '0')}`;
  const template = TEMPLATES[templateIdx]!;
  const persona = { ...personaOf(clusterIdx), clusterId };
  const content = template({ rng, name: persona.displayName, variantIdx });
  const partition = isHoldoutCluster(clusterIdx) ? 'holdout' : 'main';

  const buildEvent = (role: 'gold' | 'neighbor', event: EventContent, ordinal: number): EventSeedRecord => {
    const startedAtMs = WORLD_BASE_MS + (clusterIdx * 2 + ordinal) * EVENT_STEP_MS;
    return {
      eventId: `evt-${clusterId}-${role === 'gold' ? 'a' : 'b'}`,
      clusterId,
      role,
      keyPoints: event.keyPoints,
      summary: event.summary,
      userQuestion: event.userQuestion,
      turns: [event.narrative[0], event.userQuestion, event.narrative[1]],
      startedAtMs,
      endedAtMs: startedAtMs + EVENT_DURATION_MS,
    };
  };
  const goldEvent = buildEvent('gold', content.gold, 0);
  const neighborEvent = buildEvent('neighbor', content.neighbor, 1);

  const buildCard = (role: 'gold' | 'neighbor', event: EventSeedRecord): CardSeed => {
    const cardId = `mc_syn_${clusterId}_${role === 'gold' ? 'a' : 'b'}`;
    return {
      cardId,
      eventId: event.eventId,
      clusterId,
      familyId: clusterId,
      role,
      displayCues: event.keyPoints,
      indexText: event.keyPoints.join(' '),
      entityIds: [persona.entityId],
      highRiskLabels: content.highRiskLabels,
      startedAt: iso(event.startedAtMs),
      endedAt: iso(event.endedAtMs),
    };
  };
  const goldCard = buildCard('gold', goldEvent);
  const neighborCard = buildCard('neighbor', neighborEvent);

  return {
    clusterId,
    templateId: `tpl-${String(templateIdx).padStart(2, '0')}`,
    partition,
    highRiskLabels: content.highRiskLabels,
    persona,
    sharedWord: content.sharedWord,
    s2Query: content.s2Query,
    s3Query: content.s3Query,
    skeleton: content.skeleton,
    petName: content.petName,
    goldCardId: goldCard.cardId,
    neighborCardId: neighborCard.cardId,
    cards: [goldCard, neighborCard],
    goldEvent,
    neighborEvent,
  };
}

// ── 探针构造（五层＋noGold；撰写源定位随行）─────────────────────────────────

export type SealedSourceKind = 'raw' | 'summary' | 'key_points' | 'authored';

export interface SealedExamProbe {
  readonly probeRef: string;
  readonly layer: 'S0' | 'S1' | 'S2' | 'S3' | 'S4';
  readonly kind: 'gold' | 'unanswerable' | 'noise';
  readonly query: string;
  readonly goldCardId: string | null;
  readonly goldEventId: string | null;
  readonly familyCardIds: readonly string[];
  readonly clusterId: string;
  readonly highRisk: boolean;
  readonly highRiskLabels: readonly string[];
  readonly source: { readonly kind: SealedSourceKind; readonly ref: string };
  readonly s1CharShare?: number;
}

const LAYERS = ['S0', 'S1', 'S2', 'S3', 'S4'] as const;

/** S4 口语/错字/全半角变体：确定性扰动（全角数字＋一处插空＋常见错字换字＋口语前缀）。 */
function perturbS4(base: string, rng: Rng): string {
  let s = base.replace(/[0-9]/g, (d) => String.fromCharCode(0xff10 + Number(d)));
  const swaps: ReadonlyArray<readonly [string, string]> = [
    ['时候', '时侯'],
    ['哪', '那'],
    ['的', '得'],
    ['在', '再'],
    ['烤', '考'],
    ['退', '推'],
    ['赔', '陪'],
  ];
  for (const [from, to] of swaps) {
    if (s.includes(from) && rng() < 0.5) {
      s = s.replace(from, to);
    }
  }
  const points = Array.from(s);
  if (points.length > 6) {
    points.splice(3, 0, ' ');
    s = points.join('');
  }
  return `${pick(rng, ['话说，', '那个，', '对了，', '问下，'] as const)}${s}`;
}

function goldProbe(
  layer: (typeof LAYERS)[number],
  ordinal: number,
  cluster: ClusterSeed,
  rng: Rng,
): SealedExamProbe {
  const base = {
    layer,
    kind: 'gold' as const,
    goldCardId: cluster.goldCardId,
    goldEventId: cluster.goldEvent.eventId,
    familyCardIds: [cluster.goldCardId, cluster.neighborCardId],
    clusterId: cluster.clusterId,
    highRisk: cluster.highRiskLabels.length > 0,
    highRiskLabels: cluster.highRiskLabels,
  };
  const ref = `${layer}-${String(ordinal).padStart(3, '0')}`;
  if (layer === 'S0') {
    return {
      ...base,
      probeRef: `p-${ref}`,
      query: cluster.goldEvent.userQuestion,
      source: { kind: 'raw', ref: `${cluster.goldEvent.eventId}:t02` },
    };
  }
  if (layer === 'S1') {
    const source = cluster.goldEvent.keyPoints[0]!;
    // 逐字片段占比 ≤25%（G4③）：按源长 1/4 下取整，短要点也不会越线。
    const fragLen = Math.max(2, Math.floor(codepointLength(source) * SEALED_S1_MAX_CHAR_SHARE));
    const fragment = Array.from(source).slice(0, fragLen).join('');
    return {
      ...base,
      probeRef: `p-${ref}`,
      query: fragment,
      source: { kind: 'key_points', ref: `${cluster.goldEvent.eventId}:kp0` },
      s1CharShare: codepointLength(fragment) / codepointLength(source),
    };
  }
  if (layer === 'S2') {
    return {
      ...base,
      probeRef: `p-${ref}`,
      query: cluster.s2Query,
      source: { kind: 'raw', ref: `${cluster.goldEvent.eventId}:t01` },
    };
  }
  if (layer === 'S3') {
    return {
      ...base,
      probeRef: `p-${ref}`,
      query: cluster.s3Query,
      source: { kind: 'summary', ref: cluster.goldEvent.eventId },
    };
  }
  return {
    ...base,
    probeRef: `p-${ref}`,
    query: perturbS4(cluster.s2Query, rng),
    source: { kind: 'raw', ref: `${cluster.goldEvent.eventId}:t01` },
  };
}

function codepointLength(text: string): number {
  return Array.from(text).length;
}

/** 不可答探针词库：全部是世界中不存在的话题（词面与各模板正交）。 */
const UNANSWERABLE_TOPICS = [
  '护照续签要几个工作日？',
  '公积金提取需要哪些材料？',
  '车辆年检提前多久能办？',
  '疫苗第二针间隔多久？',
  '职称评审几月申报？',
  '医保异地报销怎么备案？',
  '学位认证要多久出结果？',
  '专利申报流程有几步？',
  '退税申报截止到哪天？',
  '出入境预约提前几天放号？',
  '房屋过户要交哪些税？',
  '驾照期满换证在哪办？',
  '社保转移网上能办吗？',
  '工伤认定要哪些证据？',
  '公证委托书多少钱一份？',
  '仲裁申请多久立案？',
  '离婚协议要公证吗？',
  '燃气开户要带什么？',
  '宽带移机收费吗？',
  '准生证现在还要办吗？',
] as const;

function buildProbes(clusters: readonly ClusterSeed[], rng: Rng): {
  readonly main: readonly SealedExamProbe[];
  readonly holdout: readonly SealedExamProbe[];
} {
  const mainClusters = clusters.filter((c) => c.partition === 'main');
  const holdoutClusters = clusters.filter((c) => c.partition === 'holdout');
  if (mainClusters.length !== MAIN_CLUSTERS || holdoutClusters.length !== HOLDOUT_CLUSTERS) {
    throw new IntegrityError(`簇分区不自洽：主卷 ${mainClusters.length}／holdout ${holdoutClusters.length}`);
  }

  const main: SealedExamProbe[] = [];
  LAYERS.forEach((layer, layerIdx) => {
    for (let i = 0; i < PROBES_PER_LAYER; i += 1) {
      const cluster = mainClusters[(layerIdx * PROBES_PER_LAYER + i) % mainClusters.length]!;
      main.push(goldProbe(layer, i, cluster, rng));
    }
  });
  // noGold：20 不可答＋20 噪声（噪声探针的"同族"＝该簇两张卡，宽泛提问的正确行为是弃权）。
  UNANSWERABLE_TOPICS.forEach((query, i) => {
    main.push({
      probeRef: `p-unans-${String(i).padStart(3, '0')}`,
      layer: 'S2',
      kind: 'unanswerable',
      query,
      goldCardId: null,
      goldEventId: null,
      familyCardIds: [],
      clusterId: `clu-unans-${String(i).padStart(3, '0')}`,
      highRisk: false,
      highRiskLabels: [],
      source: { kind: 'authored', ref: 'unanswerable-pool' },
    });
  });
  for (let i = 0; i < NOISE_PROBES; i += 1) {
    const cluster = mainClusters[(i * 6) % mainClusters.length]!;
    main.push({
      probeRef: `p-noise-${String(i).padStart(3, '0')}`,
      layer: 'S2',
      kind: 'noise',
      query: `那个${cluster.sharedWord}的事后来怎么样了？`,
      goldCardId: null,
      goldEventId: null,
      familyCardIds: [cluster.goldCardId, cluster.neighborCardId],
      clusterId: cluster.clusterId,
      highRisk: false,
      highRiskLabels: [],
      source: { kind: 'authored', ref: cluster.clusterId },
    });
  }

  const holdout: SealedExamProbe[] = [];
  LAYERS.forEach((layer, layerIdx) => {
    for (let i = 0; i < HOLDOUT_PER_LAYER; i += 1) {
      const cluster = holdoutClusters[(layerIdx * HOLDOUT_PER_LAYER + i) % holdoutClusters.length]!;
      const probe = goldProbe(layer, i, cluster, rng);
      holdout.push({ ...probe, probeRef: probe.probeRef.replace(/^p-/, 'h-') });
    }
  });
  return { main, holdout };
}

// ── 诱饵对（trigram-jaccard 客观近邻度）─────────────────────────────────────

function trigramSet(text: string): Set<string> {
  const points = Array.from(normalizeLexicalText(text));
  const grams = new Set<string>();
  for (let i = 0; i + 3 <= points.length; i += 1) {
    grams.add(points.slice(i, i + 3).join(''));
  }
  return grams;
}

export function trigramJaccard(a: string, b: string): number {
  const setA = trigramSet(a);
  const setB = trigramSet(b);
  if (setA.size === 0 || setB.size === 0) {
    return 0;
  }
  let inter = 0;
  for (const gram of setA) {
    if (setB.has(gram)) {
      inter += 1;
    }
  }
  return inter / (setA.size + setB.size - inter);
}

export interface DecoyPair {
  readonly pairRef: string;
  readonly clusterId: string;
  readonly goldCardId: string;
  readonly decoyCardId: string;
  readonly jaccard: number;
}

function buildDecoyPairs(clusters: readonly ClusterSeed[]): readonly DecoyPair[] {
  return clusters
    .filter((c) => c.partition === 'main')
    .map((c) => ({
      pairRef: `decoy-${c.clusterId}`,
      clusterId: c.clusterId,
      goldCardId: c.goldCardId,
      decoyCardId: c.neighborCardId,
      jaccard: trigramJaccard(c.cards[0]!.indexText, c.cards[1]!.indexText),
    }));
}

// ── 机械防自证校验器（旧裁定 Q6 沿用；构造期自跑＋批 9 加载期可复用）─────────

export interface SealedExam {
  readonly schema: 'fasti-sealed-exam/1';
  readonly seed: number;
  readonly probes: readonly SealedExamProbe[];
}

function reject(reason: string): never {
  throw new IntegrityError(`封存卷机械防自证硬拒：${reason}`);
}

/** 撰写源锁定白名单：S0→raw、S1→key_points、S2–S4→raw|summary；noGold→authored。 */
function sourceKindAllowed(probe: SealedExamProbe): boolean {
  if (probe.kind !== 'gold') {
    return probe.source.kind === 'authored';
  }
  if (probe.layer === 'S0') {
    return probe.source.kind === 'raw';
  }
  if (probe.layer === 'S1') {
    return probe.source.kind === 'key_points';
  }
  return probe.source.kind === 'raw' || probe.source.kind === 'summary';
}

/**
 * 考卷完整性硬校验（fail-loud）：
 *  - S2–S4 查询不得为金标卡索引文本（规范化 displayCues 连缀）的连续子串；
 *  - S2–S4 查询与金标 key_points 的 trigram 重合率 ≤ SEALED_TRIGRAM_OVERLAP_MAX；
 *  - 撰写源锁定白名单；S1 原话码点占比 ≤ 0.25；
 *  - 契约自洽：金标探针 familyCardIds 含金标、noGold 探针 goldCardId 恒 null。
 */
export function assertSealedExamSound(exam: SealedExam, cards: readonly CardSeed[]): void {
  const cardById = new Map(cards.map((card) => [card.cardId, card]));
  for (const probe of exam.probes) {
    if (!sourceKindAllowed(probe)) {
      reject(`探针 ${probe.probeRef}（${probe.layer}/${probe.kind}）撰写源 ${probe.source.kind} 越白名单`);
    }
    if (probe.kind !== 'gold') {
      if (probe.goldCardId !== null) {
        reject(`noGold 探针 ${probe.probeRef} 携带 goldCardId`);
      }
      continue;
    }
    if (probe.goldCardId === null || !probe.familyCardIds.includes(probe.goldCardId)) {
      reject(`金标探针 ${probe.probeRef} 的 familyCardIds 不含金标卡`);
    }
    const card = cardById.get(probe.goldCardId!);
    if (card === undefined) {
      reject(`探针 ${probe.probeRef} 金标卡 ${probe.goldCardId} 悬空（世界中不存在）`);
    }
    if (probe.layer === 'S1') {
      if (probe.s1CharShare === undefined || probe.s1CharShare > SEALED_S1_MAX_CHAR_SHARE) {
        reject(`S1 探针 ${probe.probeRef} 原话码点占比缺失或超 ${SEALED_S1_MAX_CHAR_SHARE}`);
      }
      continue;
    }
    if (probe.layer === 'S0') {
      continue;
    }
    const queryNorm = normalizeLexicalText(probe.query);
    const indexNorm = normalizeLexicalText(card!.indexText);
    if (queryNorm !== '' && indexNorm.includes(queryNorm)) {
      reject(`${probe.layer} 探针 ${probe.probeRef}「${probe.query}」是金标卡索引文本的连续子串`);
    }
    const queryGrams = trigramSet(probe.query);
    if (queryGrams.size === 0) {
      reject(`${probe.layer} 探针 ${probe.probeRef} 规范化后不足 3 码点，无法评估重合率`);
    }
    const keyPointGrams = new Set<string>();
    for (const keyPoint of card!.displayCues) {
      for (const gram of trigramSet(keyPoint)) {
        keyPointGrams.add(gram);
      }
    }
    let overlap = 0;
    for (const gram of queryGrams) {
      if (keyPointGrams.has(gram)) {
        overlap += 1;
      }
    }
    if (overlap / queryGrams.size > SEALED_TRIGRAM_OVERLAP_MAX) {
      reject(
        `${probe.layer} 探针 ${probe.probeRef} 与 key_points trigram 重合率 ${(overlap / queryGrams.size).toFixed(3)} 超阈 ${SEALED_TRIGRAM_OVERLAP_MAX}`,
      );
    }
  }
}

/** 世界结构硬校验：簇规模/每簇双卡/层配比/诱饵对/holdout 独立零重叠。 */
export function assertSealedWorldSound(
  clusters: readonly ClusterSeed[],
  main: readonly SealedExamProbe[],
  holdout: readonly SealedExamProbe[],
  decoyPairs: readonly DecoyPair[],
): void {
  if (clusters.length !== TOTAL_CLUSTERS) {
    reject(`簇数 ${clusters.length} ≠ ${TOTAL_CLUSTERS}`);
  }
  for (const cluster of clusters) {
    if (cluster.cards.length < 2) {
      reject(`簇 ${cluster.clusterId} 卡数 ${cluster.cards.length} < 2（金标＋同族近邻结构不满足）`);
    }
  }
  const layerCounts = new Map<string, number>();
  for (const probe of main) {
    if (probe.kind !== 'gold') {
      continue;
    }
    layerCounts.set(probe.layer, (layerCounts.get(probe.layer) ?? 0) + 1);
  }
  for (const layer of LAYERS) {
    if ((layerCounts.get(layer) ?? 0) < PROBES_PER_LAYER) {
      reject(`主卷 ${layer} 层探针 ${layerCounts.get(layer) ?? 0} < ${PROBES_PER_LAYER}`);
    }
  }
  if (main.filter((p) => p.kind === 'gold').length < 300) {
    reject('主卷金标探针不足 300');
  }
  if (decoyPairs.length < 100) {
    reject(`诱饵对 ${decoyPairs.length} < 100`);
  }
  if (holdout.length < 40) {
    reject(`holdout 探针 ${holdout.length} < 40`);
  }
  const mainRefs = new Set(main.map((p) => p.probeRef));
  const mainClusters = new Set(clusters.filter((c) => c.partition === 'main').map((c) => c.clusterId));
  for (const probe of holdout) {
    if (mainRefs.has(probe.probeRef)) {
      reject(`holdout 探针 ${probe.probeRef} 与主卷 probeRef 撞名`);
    }
    if (mainClusters.has(probe.clusterId)) {
      reject(`holdout 探针 ${probe.probeRef} 的簇 ${probe.clusterId} 泄漏进主卷`);
    }
  }
}

// ── 产物装配（纯函数：同 seed 同世界逐字节一致）─────────────────────────────

export interface SealedWorldFile {
  /** 相对 --out 的落盘路径。 */
  readonly relPath: string;
  readonly content: string;
}

export interface SealedWorldBuild {
  readonly seed: number;
  readonly clusters: readonly ClusterSeed[];
  readonly mainProbes: readonly SealedExamProbe[];
  readonly holdoutProbes: readonly SealedExamProbe[];
  readonly decoyPairs: readonly DecoyPair[];
  readonly files: readonly SealedWorldFile[];
}

function jsonl(rows: readonly unknown[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 纯构造：世界＋考卷＋holdout＋诱饵对＋清单全部派生自 seed，不触文件系统。 */
export function buildSealedWorld(seed: number = SEALED_WORLD_SEED): SealedWorldBuild {
  const rng = mulberry32(seed);
  const clusters: ClusterSeed[] = [];
  for (let templateIdx = 0; templateIdx < TEMPLATE_COUNT; templateIdx += 1) {
    for (let variantIdx = 0; variantIdx < VARIANTS_PER_TEMPLATE; variantIdx += 1) {
      clusters.push(buildCluster(templateIdx, variantIdx, rng));
    }
  }
  const { main, holdout } = buildProbes(clusters, rng);
  const decoyPairs = buildDecoyPairs(clusters);

  const cards = clusters.flatMap((c) => c.cards);
  const exam: SealedExam = { schema: 'fasti-sealed-exam/1', seed, probes: main };
  const holdoutExam: SealedExam = { schema: 'fasti-sealed-exam/1', seed, probes: holdout };
  // 出卷前自跑机械防自证校验器（fail-loud，不过即不出卷）。
  assertSealedWorldSound(clusters, main, holdout, decoyPairs);
  assertSealedExamSound(exam, cards);
  assertSealedExamSound(holdoutExam, cards);

  // ── 真源 schema 形状的 JSONL 种子（供批 9 灌库）──
  const experienceRows: unknown[] = [];
  const eventRows: unknown[] = [];
  const shardSeq = new Map<string, number>();
  for (const cluster of clusters) {
    for (const event of [cluster.goldEvent, cluster.neighborEvent]) {
      const pointers: unknown[] = [];
      const anchorIds: string[] = [];
      event.turns.forEach((text, turnIdx) => {
        const expId = `exp-${event.eventId}-t${String(turnIdx + 1).padStart(2, '0')}`;
        const shard = iso(event.startedAtMs).slice(0, 7);
        const seq = (shardSeq.get(shard) ?? 0) + 1;
        shardSeq.set(shard, seq);
        experienceRows.push({
          id: expId,
          channel: 'dsh',
          event_id: event.eventId,
          session_id: event.eventId,
          speaker: 'user',
          initiation: 'user',
          raw_text: text,
          asserted_at: iso(event.startedAtMs + turnIdx * 60 * 1000),
          occurred_at: iso(event.startedAtMs + turnIdx * 60 * 1000),
        });
        pointers.push({ id: expId, channel: 'dsh', shard, seq });
        anchorIds.push(expId);
      });
      eventRows.push({
        id: event.eventId,
        schema_version: 1,
        version: 2,
        status: 'closed',
        closed_reason: 'silence',
        pointers,
        time_range: { started_at: iso(event.startedAtMs), ended_at: iso(event.endedAtMs) },
        assembled_at: iso(event.startedAtMs),
        summary: event.summary,
        key_points: [...event.keyPoints],
        anchors: anchorIds,
        topic_lines: [],
        summary_quality: 'ready',
        summary_source: 'llm',
        summary_prompt_version: 'sealed-world-v1',
        summary_model: 'synthetic',
        effective_chars: null,
        raw_chars: null,
        created_by: 'system',
        created_at: iso(event.startedAtMs),
        channel: 'dsh',
        boundary_candidates: [],
      });
    }
  }
  const entityRows = clusters.map((c) => c.persona);
  const cardRows = clusters.flatMap((c) => c.cards);

  const bodyFiles: SealedWorldFile[] = [
    { relPath: path.join('world', 'events.jsonl'), content: jsonl(eventRows) },
    { relPath: path.join('world', 'experiences.jsonl'), content: jsonl(experienceRows) },
    { relPath: path.join('world', 'cards.jsonl'), content: jsonl(cardRows) },
    { relPath: path.join('world', 'entities.jsonl'), content: jsonl(entityRows) },
    {
      relPath: path.join('exam', 'sealed-exam.json'),
      content: `${JSON.stringify({ ...exam, notes: '主卷：300 金标探针（五层各 60）＋40 noGold（20 不可答＋20 噪声）；封存卷永不参与调参' }, null, 2)}\n`,
    },
    {
      relPath: path.join('exam', 'decoy-pairs.json'),
      content: `${JSON.stringify({ schema: 'fasti-sealed-decoys/1', seed, pairs: decoyPairs }, null, 2)}\n`,
    },
    {
      relPath: path.join('holdout', 'holdout-exam.sealed.json'),
      content: `${JSON.stringify(
        {
          ...holdoutExam,
          sealed: true,
          sealedAtMs: WORLD_REFERENCE_NOW_MS,
          sealNote: 'holdout 独立封存：不参与任何调参与规则对比，终判只认本卷',
        },
        null,
        2,
      )}\n`,
    },
  ];

  const hashes: Record<string, string> = {};
  for (const file of bodyFiles) {
    hashes[file.relPath.split(path.sep).join('/')] = sha256Text(file.content);
  }
  const manifest = {
    schema: 'fasti-sealed-world/1',
    seed,
    referenceNowMs: WORLD_REFERENCE_NOW_MS,
    generatedBy: 'scripts/build-sealed-world.ts@1',
    poolVersion: POOL_VERSION,
    counts: {
      clusters: clusters.length,
      mainClusters: MAIN_CLUSTERS,
      holdoutClusters: HOLDOUT_CLUSTERS,
      events: eventRows.length,
      experiences: experienceRows.length,
      cards: cardRows.length,
      entities: entityRows.length,
      mainProbes: main.length,
      mainGoldProbes: main.filter((p) => p.kind === 'gold').length,
      mainNoGoldProbes: main.filter((p) => p.kind !== 'gold').length,
      holdoutProbes: holdout.length,
      decoyPairs: decoyPairs.length,
      highRiskGoldProbes: main.filter((p) => p.kind === 'gold' && p.highRisk).length,
    },
    sha256: hashes,
    note: '本目录由 build-sealed-world.ts 生成的封存卷合成世界；同 seed 同世界逐字节一致；永不参与调参',
  };
  const manifestFile: SealedWorldFile = {
    relPath: 'manifest.json',
    content: `${JSON.stringify(manifest, null, 2)}\n`,
  };
  return { seed, clusters, mainProbes: main, holdoutProbes: holdout, decoyPairs, files: [...bodyFiles, manifestFile] };
}

// ── CLI ────────────────────────────────────────────────────────────────────

const SYNTHETIC_ROOT_MARKER = '.fasti-sealed-world.json';

/**
 * 卷角色（批 9-R4，方法论修复）：
 *  - sealed：预注册冻结卷（seed 冻结，验收依据）——默认；
 *  - dev：开发卷（可任意 seed，供参数调优／回归，**不得作为验收依据**）；
 *  - val：验证卷（可任意 seed，用于交叉检验）；
 *  - final：终验卷（新 seed，一次性验收，考后不得调参再考）。
 * 纪律：dev/val 上做的一切改进，最终必须在 final 上一次性验收；sealed 卷已被历史调参消耗，
 * 仅作历史对照不再作为验收依据（如实记录）。
 */
export type SealedRole = 'sealed' | 'dev' | 'val' | 'final';

interface CliArgs {
  readonly out: string | undefined;
  readonly seed: number;
  readonly role: SealedRole;
  readonly forceRebuild: boolean;
}

function parseArgs(argv: readonly string[]): CliArgs {
  let out: string | undefined;
  let seed = SEALED_WORLD_SEED;
  let role: SealedRole = 'sealed';
  let forceRebuild = false;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!;
    if (flag === '--force-rebuild') {
      forceRebuild = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) {
      throw new Error(`参数 ${flag} 缺少取值`);
    }
    i += 1;
    if (flag === '--out') {
      out = path.resolve(value);
    } else if (flag === '--seed') {
      seed = Number(value);
    } else if (flag === '--role') {
      if (value !== 'sealed' && value !== 'dev' && value !== 'val' && value !== 'final') {
        throw new Error('--role 须为 sealed|dev|val|final');
      }
      role = value;
    } else {
      throw new Error(`未知参数 ${flag}`);
    }
  }
  if (!Number.isInteger(seed) || seed <= 0) {
    throw new Error('--seed 须为正整数');
  }
  if (role === 'sealed' && seed !== SEALED_WORLD_SEED) {
    throw new Error(`封存卷（role=sealed）seed 已冻结为 ${SEALED_WORLD_SEED}（预注册定值），不接受 --seed ${seed}；如需开发/验证/终验卷请显式 --role dev|val|final（不得作为预注册验收依据）`);
  }
  return { out, seed, role, forceRebuild };
}

function ensureFreshDir(dir: string, allowRebuild: boolean): void {
  if (!fs.existsSync(dir)) {
    ensureDir(dir);
    return;
  }
  if (fs.readdirSync(dir).length === 0) {
    return;
  }
  const marked = fs.existsSync(path.join(dir, SYNTHETIC_ROOT_MARKER));
  if (allowRebuild && marked) {
    fs.rmSync(dir, { recursive: true, force: true });
    ensureDir(dir);
    return;
  }
  throw new Error(
    `输出目录已存在且非空，拒绝覆盖：${dir}` +
      (marked ? '（检测到封存卷标记，若确需重建请加 --force-rebuild）' : '（无存档标记，绝不自动清空）'),
  );
}

export async function main(argv: readonly string[]): Promise<void> {
  const args = parseArgs(argv);
  if (args.out === undefined) {
    process.stderr.write('用法：build-sealed-world.ts --out <目录> [--seed n] [--force-rebuild]\n');
    process.exitCode = 2;
    return;
  }
  ensureFreshDir(args.out, args.forceRebuild);
  const build = buildSealedWorld(args.seed);
  for (const file of build.files) {
    const target = path.join(args.out, file.relPath);
    ensureDir(path.dirname(target));
    writeFileAtomic(target, file.content);
  }
  writeFileAtomic(
    path.join(args.out, SYNTHETIC_ROOT_MARKER),
    `${JSON.stringify({ schema: 'fasti-sealed-world/1', seed: args.seed, poolVersion: POOL_VERSION, note: '封存卷合成世界，可安全删除或 --force-rebuild 重建' }, null, 2)}\n`,
  );
  process.stdout.write(
    `封存卷世界已生成：${build.clusters.length} 簇（主卷 ${MAIN_CLUSTERS}／holdout ${HOLDOUT_CLUSTERS}）、` +
      `${build.clusters.length * 2} 事件与卡、${build.mainProbes.length} 主卷探针（金标 ${build.mainProbes.filter((p) => p.kind === 'gold').length}＋noGold ${build.mainProbes.filter((p) => p.kind !== 'gold').length}）、` +
      `诱饵对 ${build.decoyPairs.length}、holdout ${build.holdoutProbes.length}（已封存）\n`,
  );
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  });
}
