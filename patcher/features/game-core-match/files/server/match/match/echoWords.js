// 深渊回响：侵蚀词条（2026-11-03）。
//
// 设计约束（维护者确认）：
//   1. **不改模拟器**：词条通过 `battle.on('enemySpawn', ...)` 在敌人生成时 `addBuff` 注入，
//      server/sim 一行都不用改 → golden 的 67k 场景不受影响。
//   2. **只做零改造的四条**：分裂需要运行时 death-spawn 字段，推迟到二期。
//   3. 词条**对全体敌人生效**，且同类不叠加（同一 id 只挂一次）。
//
// mods 的键名以 server/sim/units.js 的重算公式为准（defFlat / moveMul / atkMul / hpMul …），
// 写错一个键 buff 就是空转——所以下面每个词条都配了断言键名的测试。
//
// 2026-11-06 晚（第三次调整，维护者：「按每回合数值和玩家初始情况算」）：
// **固定值防御全部改成按敌人自身防御的百分比**（`defFlat` → `defMul`，`resFlat` → `resMul`）。
// 用 data 表和真实回合算出来的两个数：
//   * 干员攻击力中位 **549**（p25 430 / p75 701），而敌人**防御中位就有 250**；引擎是 `atk − def`
//     （下限 5%），面对中位敌人大约只打出 299。
//   * 这时再挂一条「堡垒 +240 防御」，底伤从 299 掉到 59 —— **−80% 输出**。
//     同一条 +240 在后期只是「多打两下」，前期却是直接打不动：难度曲线反了。
// 所以硬化 / 甲壳 / 堡垒 = 防御 ×1.10 / ×1.18 / ×1.30，护符 / 每防 = 抗性 ×1.15 / ×1.30 ——
// 跟着敌人自己的数值走，前期不再是断崖，后期该硬还是硬。

import { echoShieldAmount } from '../../sim/battle/echoRules.js';
//
// 2026-11-08（维护者：「boss 血条只剩 17% 却打了好久，护盾打完血几秒钟就没了」）：
// 「护盾」的绝对量改由 sim 的 `echoShieldAmount`（server/sim/battle/echoRules.js）统一计算 ——
// 共享血池的领袖要按**剩余血量**算，不能按 maxHp（maxHp 是整个池子），否则池子快空时盾会变成剩余血的
// 3 倍以上。两条路径（这里是 Match 老的钩子路径、sim 那边是 spec 路径）都调同一个函数，逐字节一致。
// 其余 15 条保持第二次削弱后的数值；再按深度缩放：1–5 层 35%、6–10 层 50%、11–15 层 65%，
// **16 层起回到满值并逐档强化**（16–20 层 100% / 21–25 层 110% / 26–30 层 120% / 31–35 层 130% / 36 层起 140%）。
// 「迟缓 / 迟滞」是对玩家**有利**的词条，不参与缩放（缩了等于反向加难度）。
// 每个词条的 desc 由 `text()` 按实际数值生成，所以图鉴/战斗内说明永远和生效值一致。

/** 词条的 buff key 前缀，便于在 buff 列表里一眼认出来源。 */
export const ECHO_WORD_PREFIX = 'echo:';

/**
 * 词条数值的**深度系数**（见文件头 2026-11-06 晚的说明）。
 * 1–5 层 0.35 / 6–10 层 0.5 / 11–15 层 0.65；**16 层起回到满值并逐档强化**
 * （16–20 层 1.0 / 21–25 层 1.1 / 26–30 层 1.2 / 31–35 层 1.3 / 36 层起 1.4）。
 */
export const ECHO_WORD_DEPTH_SCALE = Object.freeze([
  Object.freeze({ until: 5, k: 0.35 }),
  Object.freeze({ until: 10, k: 0.5 }),
  Object.freeze({ until: 15, k: 0.65 }),
  Object.freeze({ until: 20, k: 1 }),
  Object.freeze({ until: 25, k: 1.1 }),
  Object.freeze({ until: 30, k: 1.2 }),
  Object.freeze({ until: 35, k: 1.3 }),
  Object.freeze({ until: Infinity, k: 1.4 }),
]);

/** 深度 → 词条系数（0.35 … 1.4）。深度未知按最低档算（宁可前期弱，也不要在前期堆满）。 */
export function echoWordScaleForDepth(depth) {
  const d = Math.floor(Number(depth) || 0);
  if (!(d > 0)) return ECHO_WORD_DEPTH_SCALE[0].k;
  for (const band of ECHO_WORD_DEPTH_SCALE) if (d <= band.until) return band.k;
  return 1;
}

/**
 * 把一组 mods 按系数缩放：`*Mul` 是乘率（朝 1 收 / 展开：1.17 @1.4 → 1.238），其余是绝对值（乘 k）。
 * 绝对值按原值的整数性取整（defFlat / resFlat / aspd / hpRegen 都是整数）。
 * 系数允许 > 1（16 层起的强化档）。
 */
export function scaleEchoMods(mods, k) {
  const kk = Math.max(0, Math.min(2, Number(k) || 0));
  const out = {};
  for (const [key, v] of Object.entries(mods || {})) {
    const n = Number(v);
    if (!Number.isFinite(n)) continue;
    if (key.endsWith('Mul')) { out[key] = 1 + (n - 1) * kk; continue; }
    out[key] = Number.isInteger(n) ? Math.round(n * kk) : n * kk;
  }
  return out;
}

// 百分比要**带符号**：`pct(0.96)` 是「-4%」，不是「+-4%」（坚韧、迟缓这些是负向倍率）。
const pct = (mul) => {
  const v = Math.round((mul - 1) * 100);
  return `${v >= 0 ? '+' : ''}${v}%`;
};
const flat = (v) => `${v >= 0 ? '+' : ''}${Math.round(v)}`;

/**
 * 词条规格。`mods` 是**满值**（36 层起）的数值；`text(m, x)` 按实际数值生成说明，
 * 所以 5 层看到的「防御 +72」和 36 层看到的「防御 +240」都是真的。
 * `favor: true` = 对玩家有利的词条，不参与深度打折。
 */
const WORD_SPECS = [
  {
    id: 'shield', name: '护盾', group: 'def', buffKey: 'shield', shieldPct: 0.12,
    text: (m, x) => `敌人获得最大生命 ${Math.max(1, Math.round(x.shieldPct * 100))}% 的护盾`,
  },
  { id: 'harden', name: '硬化', group: 'def', buffKey: 'def', mods: { defMul: 1.1 }, text: (m) => `敌人防御 ${pct(m.defMul)}` },
  { id: 'swift', name: '迅捷', group: 'mobility', buffKey: 'spd', mods: { moveMul: 1.14 }, text: (m) => `敌人移动速度 ${pct(m.moveMul)}` },
  { id: 'rage', name: '狂怒', group: 'attack', buffKey: 'atk', mods: { atkMul: 1.12 }, text: (m) => `敌人攻击力 ${pct(m.atkMul)}` },

  // —— 扩充到 20 条（2026-11-05）：全部用敌人已有的 mods 字段 ——
  // 2026-11-06 维护者（玩家反馈数值太狠）：整体下调约三成；同时修掉三条写错键名的词条 ——
  // 旧版「坚韧 / 再生 / 凶暴」把整数百分比塞进 hpPct / atkPct，而引擎里那是「1 + 小数」的语义，
  // 实际效果是生命 ×16 / 生命 ×11 / 攻击 ×26。现在改成 dmgTakenMul / hpRegen / dmgDealtMul。
  // 2026-11-06 晚（第二次削弱）：再砍约 35–40%，乘算类压得最狠（狂暴 1.28→1.16、巨人 1.30→1.17、
  // 堡垒 450→240）。下面是**满值**；实际生效值再乘 `echoWordScaleForDepth`（见文件头）。
  { id: 'tough', name: '韧皮', group: 'hp', buffKey: 'hp', mods: { hpMul: 1.06 }, text: (m) => `敌人最大生命 ${pct(m.hpMul)}` },
  { id: 'colossus', name: '巨兽', group: 'hp', buffKey: 'hp2', mods: { hpMul: 1.11 }, text: (m) => `敌人最大生命 ${pct(m.hpMul)}` },
  { id: 'carapace', name: '甲壳', group: 'def', buffKey: 'def2', mods: { defMul: 1.18 }, text: (m) => `敌人防御 ${pct(m.defMul)}` },
  { id: 'ward', name: '护符', group: 'res', buffKey: 'res', mods: { resMul: 1.15 }, text: (m) => `敌人法术抗性 ${pct(m.resMul)}` },
  { id: 'frenzy', name: '狂暴', group: 'atk', buffKey: 'atk2', mods: { atkMul: 1.16 }, text: (m) => `敌人攻击力 ${pct(m.atkMul)}` },
  { id: 'fury', name: '愤怒', group: 'atk', buffKey: 'atk3', mods: { atkMul: 1.07 }, text: (m) => `敌人攻击力 ${pct(m.atkMul)}` },
  { id: 'dash', name: '冲刺', group: 'mobility', buffKey: 'spd2', mods: { moveMul: 1.2 }, text: (m) => `敌人移动速度 ${pct(m.moveMul)}` },
  // 对玩家有利：不参与深度打折
  { id: 'crawl', name: '迟缓', group: 'mobility', buffKey: 'spd3', mods: { moveMul: 0.7 }, favor: true, text: (m) => `敌人移动速度 ${pct(m.moveMul)}` },
  { id: 'quick', name: '快手', group: 'bat', buffKey: 'bat', mods: { aspd: 8 }, text: (m) => `敌人攻击速度 ${flat(m.aspd)}` },
  { id: 'slow', name: '迟滞', group: 'bat', buffKey: 'bat2', mods: { aspd: -20 }, favor: true, text: (m) => `敌人攻击速度 ${flat(m.aspd)}` },
  { id: 'savage', name: '凶暴', group: 'dmg', buffKey: 'dmg', mods: { dmgDealtMul: 1.08 }, text: (m) => `敌人造成伤害 ${pct(m.dmgDealtMul)}` },
  { id: 'sturdy', name: '坚韧', group: 'taken', buffKey: 'taken', mods: { dmgTakenMul: 0.92 }, text: (m) => `敌人受到伤害 ${pct(m.dmgTakenMul)}` },
  { id: 'regen', name: '再生', group: 'regen', buffKey: 'regen', mods: { hpRegen: 18 }, text: (m) => `敌人每秒回复 ${Math.round(m.hpRegen)} 生命` },
  { id: 'bulwark', name: '堡垒', group: 'def', buffKey: 'def3', mods: { defMul: 1.3 }, text: (m) => `敌人防御 ${pct(m.defMul)}` },
  { id: 'giant', name: '巨人', group: 'hp', buffKey: 'hp3', mods: { hpMul: 1.17 }, text: (m) => `敌人最大生命 ${pct(m.hpMul)}` },
  { id: 'aegis', name: '每防', group: 'res', buffKey: 'res2', mods: { resMul: 1.3 }, text: (m) => `敌人法术抗性 ${pct(m.resMul)}` },

  // —— 扩充到 40 条（维护者 2026-11-07 晚）——
  // 起因：45 层起不再按档封顶，但「同一回合不重复」之后，20 条词池到第 60 层就全上了，
  // 再深就没词条可加。这里补 20 条**半强度**变体（大约是原条目的 35–60%），
  // 让 45→150 层还能每 3 层 +1（40 条 = 第 150 层的上限）。
  // 数值纪律（维护者要求「不要让玩家打不动怪」）：新增条目一律只加**小**乘率（满值 ≤1.1）或小绝对值，
  // 并分散到已有的 10 个组里 —— 每回合「同组只出一条」的规则保证同一条属性不会被堆满。
  // 40 条**全部**在场（深度 ≥150）时，36 层满系数下的总倍率：
  //   生命 ×1.75 · 攻击 ×1.95 · 防御 ×2.35 · 法抗 ×2.12 · 造成伤害 ×1.22 · 受到伤害 ×0.80 · 攻速 −13 · 每秒回血 50
  // 对比：20 条全上（深度 60）时约 ×1.3–1.5；而且敌人血量曲线本身在 60 层已经是 ×66（1.15^30），
  // 词条只是加法之外的一层，不是难度的主来源。
  { id: 'harden2', name: '坚固', group: 'def', buffKey: 'def4', mods: { defMul: 1.04 }, text: (m) => `敌人防御 ${pct(m.defMul)}` },
  { id: 'carapace2', name: '硬壳', group: 'def', buffKey: 'def5', mods: { defMul: 1.07 }, text: (m) => `敌人防御 ${pct(m.defMul)}` },
  { id: 'swift2', name: '轻捷', group: 'mobility', buffKey: 'spd4', mods: { moveMul: 1.06 }, text: (m) => `敌人移动速度 ${pct(m.moveMul)}` },
  { id: 'dash2', name: '疾冲', group: 'mobility', buffKey: 'spd5', mods: { moveMul: 1.08 }, text: (m) => `敌人移动速度 ${pct(m.moveMul)}` },
  { id: 'rage2', name: '易怒', group: 'attack', buffKey: 'atk4', mods: { atkMul: 1.05 }, text: (m) => `敌人攻击力 ${pct(m.atkMul)}` },
  { id: 'tough2', name: '厚皮', group: 'hp', buffKey: 'hp4', mods: { hpMul: 1.03 }, text: (m) => `敌人最大生命 ${pct(m.hpMul)}` },
  { id: 'colossus2', name: '巨躯', group: 'hp', buffKey: 'hp5', mods: { hpMul: 1.06 }, text: (m) => `敌人最大生命 ${pct(m.hpMul)}` },
  { id: 'ward2', name: '护法', group: 'res', buffKey: 'res3', mods: { resMul: 1.06 }, text: (m) => `敌人法术抗性 ${pct(m.resMul)}` },
  { id: 'aegis2', name: '法障', group: 'res', buffKey: 'res4', mods: { resMul: 1.1 }, text: (m) => `敌人法术抗性 ${pct(m.resMul)}` },
  { id: 'frenzy2', name: '暴戾', group: 'atk', buffKey: 'atk5', mods: { atkMul: 1.07 }, text: (m) => `敌人攻击力 ${pct(m.atkMul)}` },
  { id: 'fury2', name: '怨怒', group: 'atk', buffKey: 'atk6', mods: { atkMul: 1.04 }, text: (m) => `敌人攻击力 ${pct(m.atkMul)}` },
  { id: 'quick2', name: '敏手', group: 'bat', buffKey: 'bat3', mods: { aspd: 4 }, text: (m) => `敌人攻击速度 ${flat(m.aspd)}` },
  { id: 'slow2', name: '迟钝', group: 'bat', buffKey: 'bat4', mods: { aspd: -10 }, favor: true, text: (m) => `敌人攻击速度 ${flat(m.aspd)}` },
  { id: 'savage2', name: '残暴', group: 'dmg', buffKey: 'dmg2', mods: { dmgDealtMul: 1.03 }, text: (m) => `敌人造成伤害 ${pct(m.dmgDealtMul)}` },
  { id: 'savage3', name: '嗜血', group: 'dmg', buffKey: 'dmg3', mods: { dmgDealtMul: 1.04 }, text: (m) => `敌人造成伤害 ${pct(m.dmgDealtMul)}` },
  { id: 'sturdy2', name: '厚重', group: 'taken', buffKey: 'taken2', mods: { dmgTakenMul: 0.96 }, text: (m) => `敌人受到伤害 ${pct(m.dmgTakenMul)}` },
  { id: 'sturdy3', name: '刚体', group: 'taken', buffKey: 'taken3', mods: { dmgTakenMul: 0.97 }, text: (m) => `敌人受到伤害 ${pct(m.dmgTakenMul)}` },
  { id: 'regen2', name: '自愈', group: 'regen', buffKey: 'regen2', mods: { hpRegen: 10 }, text: (m) => `敌人每秒回复 ${Math.round(m.hpRegen)} 生命` },
  { id: 'regen3', name: '复生', group: 'regen', buffKey: 'regen3', mods: { hpRegen: 8 }, text: (m) => `敌人每秒回复 ${Math.round(m.hpRegen)} 生命` },
  { id: 'crawl2', name: '滞缓', group: 'mobility', buffKey: 'spd6', mods: { moveMul: 0.82 }, favor: true, text: (m) => `敌人移动速度 ${pct(m.moveMul)}` },
];

/**
 * 把一个规格变成词条对象：`desc` 是满值说明，`buffFor(enemy, k)` 按系数生成实际 buff。
 * @param {object} spec WORD_SPECS 的一项
 */
function buildWord(spec) {
  const factor = (k) => (spec.favor ? 1 : Math.max(0, Math.min(2, Number(k) || 0)));
  const descAt = (k) => spec.text(scaleEchoMods(spec.mods, factor(k)), { shieldPct: (spec.shieldPct || 0) * factor(k) });
  const word = {
    id: spec.id,
    name: spec.name,
    group: spec.group,
    desc: descAt(1),
    ...(spec.favor ? { favor: true } : {}),
    /**
     * 要 addBuff 的对象。`shield` 按这只敌人的实际最大生命算，所以 spec 只发比例。
     * @param {any} enemy 生成出来的单位
     * @param {number} [k] 深度系数（`echoWordScaleForDepth`），缺省 1 = 满值
     */
    buffFor: (enemy, k = 1) => {
      const kk = factor(k);
      const mods = scaleEchoMods(spec.mods, kk);
      const buff = { key: `${ECHO_WORD_PREFIX}${spec.buffKey}`, name: spec.name, desc: descAt(kk), persist: true, visible: true };
      if (Object.keys(mods).length) buff.mods = mods;
      if (Number(spec.shieldPct) > 0) buff.shield = echoShieldAmount(enemy, Number(spec.shieldPct) * kk);
      return buff;
    },
  };
  return Object.freeze(word);
}

/** 词条表（40 条；2026-11-07 晚由 20 条扩到 40 条，见 WORD_SPECS 里的说明）。 */
export const ECHO_WORDS = Object.freeze(WORD_SPECS.map(buildWord));

/** 按 id 取词条。 */
export const echoWordById = (id) => ECHO_WORDS.find((w) => w.id === id) || null;

/**
 * 每回合词条数的**深度上限**（维护者 2026-11-06 定，2026-11-07 晚两次调整后定稿）：
 *
 * | 深度   | 每回合最多 |
 * |--------|-----------|
 * | 1–15   | 2 条      |
 * | 16–25  | 3 条      |
 * | 26–44  | 4 条      |
 * | 45–54  | 5 条      |
 * | 55–64  | 6 条      |
 * | 65–74  | 7 条      |
 * | 75–84  | 8 条      |
 * | 85–94  | 9 条      |
 * | 95–104 | 10 条     |
 * | 105–114| 11 条     |
 * | 115+   | 12 条（封顶，侵蚀再 +1 → 13） |
 *
 * 为什么前期就要封顶（1–44 层）：词条是**乘算**叠在敌人身上的（巨人 +17% 生命、狂暴 +16% 攻击、
 * 堡垒 +240 防御…），4 条同时在场时敌军有效强度已接近翻倍；再往上玩家这边只有 16 层起的祝福 ×2.5
 * 能对抗，前中期词条继续加会把「深度墙」变成「数值墙」——玩家会觉得不是自己菜，而是根本打不过。
 * 诅咒「侵蚀」（+1）仍在上限之外生效，所以 16–44 层最多 5 条。
 *
 * 45 层起继续长，但**慢**（维护者 2026-11-07 晚二次调整）：第一版每 3 层 +1，60 层 10 条、90 层 20 条、
 * 150 层 40 条词池全上 —— 玩家反馈「加的数量太夸张」。现在 45 层 = 5 条，之后每 10 层 +1、12 条封顶：
 * 数量是缓慢的长线压力，深度墙交给敌人血量曲线和玩家自己的祝福 / 盟约层数。
 */
export const ECHO_WORDS_DEPTH_CAPS = Object.freeze([
  Object.freeze({ until: 15, max: 2 }),
  Object.freeze({ until: 25, max: 3 }),
  Object.freeze({ until: 44, max: 4 }),
]);

/** 前期（1–15 层）的上限，保留旧名字给引用方（等于 ECHO_WORDS_DEPTH_CAPS 的第一档）。 */
export const ECHO_WORDS_EARLY_UNTIL = 15;
export const ECHO_WORDS_EARLY_MAX = 2;

/** 从第几层起不再按「分档」限制，改成**缓慢增长**（维护者 2026-11-07 晚二次调整）。
 *  节奏：45 层 = 5 条，之后**每 10 层 +1**，封顶 12 条（侵蚀「+1」仍在这之上另算）。 */
export const ECHO_WORDS_GROWTH_FROM = 45;
export const ECHO_WORDS_GROWTH_EVERY = 10;
/** 45 层以后的硬上限（不含侵蚀加成）。12 条 ≈ 生命 ×1.2 / 攻击 ×1.25 / 防御 ×1.3（36 层满系数），
 *  是前期 4 条的 3 倍；再往上只是把画面堆满图标，难度交给敌人自己的血量曲线。 */
export const ECHO_WORDS_GROWTH_CAP = 12;

/**
 * 深度 → 每回合词条数上限（分档 + 45 层起的缓慢增长，见 ECHO_WORDS_DEPTH_CAPS）。
 *  1–15 层是**绝对**上限 2（诅咒也不加成）；16–44 层允许诅咒「侵蚀」再 +1（最多 5 条）；
 *  45 层起从 44 层的 4 条**接着长**：45→5，之后每 10 层 +1（55→6、65→7 … 115→12），封顶 12 条。
 *
 *  为什么不是「每 3 层 +1、一直到词池全上」（维护者 2026-11-07 晚二次调整）：
 *  那样 60 层就 10 条、90 层 20 条、150 层 40 条全上 —— 词条是乘算叠在敌人身上的，数量涨得比
 *  玩家这边的成长快太多，后期会变成「图标刷满屏、数值靠堆」而不是靠打。现在把它压成一条慢坡：
 *  45 层起每 10 层 +1、12 条封顶，深度墙交给敌人血量曲线和玩家自己的祝福 / 盟约层数。
 */
export function echoWordsCapForDepth(depth, curseBonus = 0) {
  const d = Math.floor(Number(depth) || 0);
  const bonus = Math.max(0, Math.min(1, Math.floor(Number(curseBonus) || 0)));
  if (d <= ECHO_WORDS_EARLY_UNTIL) return ECHO_WORDS_EARLY_MAX;
  if (d >= ECHO_WORDS_GROWTH_FROM) {
    const grown = 5 + Math.floor((d - ECHO_WORDS_GROWTH_FROM) / ECHO_WORDS_GROWTH_EVERY);
    return Math.min(ECHO_WORDS.length, Math.min(ECHO_WORDS_GROWTH_CAP, grown) + bonus);
  }
  let base = ECHO_WORDS_DEPTH_CAPS[ECHO_WORDS_DEPTH_CAPS.length - 1].max;
  for (const band of ECHO_WORDS_DEPTH_CAPS) if (d <= band.until) { base = band.max; break; }
  return base + bonus;
}

/**
 * 第 `round` 回合生效的词条列表（确定性：同一回合同样的种子 → 同样的词条）。
 *
 * 规则：深潜第 1 回合起，每 3 回合叠一条；**条数按深度封顶**（见 ECHO_WORDS_DEPTH_CAPS）：
 * 1–15 层最多 2 条、16–25 层 3 条、26–44 层 4 条；**45 层起从 5 条慢长**（每 10 层 +1，12 条封顶）；
 * 16 层起诅咒「侵蚀」可再 +1。数值本身按 `echoWordScaleForDepth` 打折（见文件头）。
 *
 * @param {number} round 显示回合
 * @param {number} diveStart 深潜第一回合
 * @param {() => number} rng [0,1) 随机源
 * @param {{ maxWords?: number, everyN?: number, curseBonus?: number }} [opts]
 * @returns {Array<typeof ECHO_WORDS[number]>} 生效的词条（按 id 去重）
 */
export function echoWordsForRound(round, diveStart, rng, opts = {}) {
  const everyN = Math.max(1, Math.floor(Number(opts.everyN) || 3));
  const first = Math.max(1, Math.floor(Number(diveStart) || 1));
  const idx = Math.floor(Number(round) || 0) - first;      // 第几个深潜回合（0 起）
  if (!Number.isFinite(idx) || idx < 0) return [];
  const depth = idx + 1;                                   // 深度（第 1 回合 = 第 1 层）
  // 分档上限（含诅咒 +1 的规则）；调用方还可以用 maxWords 再往下压
  const bandCap = echoWordsCapForDepth(depth, opts.curseBonus);
  const maxWords = opts.maxWords == null ? bandCap : Math.max(0, Math.floor(Number(opts.maxWords) || 0));
  if (maxWords === 0) return [];
  const want = Math.min(bandCap, maxWords, Math.floor(idx / everyN) + 1);
  const pool = [...ECHO_WORDS];
  const out = [];
  const usedGroups = new Set();
  // 同组不重复（维护者 2026-11-04：又加防御又加护盾 = 同一件事叠两遍，读起来像 bug）；
  // 2026-11-07 晚起**同一回合也不出现重复词条**：上限（bandCap / maxWords）永远 ≤ 词池大小，
  // 所以这个循环不会把池子抽空 —— 下面的「池子已空」分支只是兜底（例如将来词池被改小）。
  // 重复只在外部强制传入时出现（`applyEchoWords` 会给 key 加序号，见那里）。
  for (let i = 0; i < want; i++) {
    let picked = null;
    if (pool.length) {
      const at = Math.min(pool.length - 1, Math.floor((Number(rng()) || 0) * pool.length));
      for (let k = 0; k < pool.length; k++) {
        const cand = pool[(at + k) % pool.length];
        if (!usedGroups.has(cand.group)) { picked = pool.splice((at + k) % pool.length, 1)[0]; break; }
      }
      if (!picked) {
        const alt = Math.min(pool.length - 1, Math.floor((Number(rng()) || 0) * pool.length));
        picked = pool.splice(alt, 1)[0];
      }
    } else {
      // 池子已空：从全表里再抽（重复），词条数不再受池子大小限制
      picked = ECHO_WORDS[Math.min(ECHO_WORDS.length - 1, Math.floor((Number(rng()) || 0) * ECHO_WORDS.length))];
    }
    if (!picked) break;
    usedGroups.add(picked.group);
    out.push(picked);
  }
  return out;
}

/**
 * 给一个刚生成的敌人挂上本期词条（幂等：已经挂过同 key 的不重复加）。
 *
 * @param {{ addBuff: Function, buffs?: any[] }} battle
 * @param {any} enemy
 * @param {Array<typeof ECHO_WORDS[number]>} words
 * @param {number} [k] 深度系数（`echoWordScaleForDepth`），缺省 1 = 满值
 * @returns {number} 实际挂上去的数量
 */
export function applyEchoWords(battle, enemy, words, k = 1) {
  if (!battle || typeof battle.addBuff !== 'function' || !enemy || !Array.isArray(words)) return 0;
  const have = new Set((enemy.buffs || []).map((b) => b?.key).filter(Boolean));
  const seen = new Map();
  let n = 0;
  // 「护盾」只挂一次（维护者 2026-11-10）：它是**绝对盾量**，挂两条就是 33.6%、三条 50.4%，
  // 而 HUD 上只写着「护盾」两个字 —— 数值翻倍却没有提示，实测就变成「小怪盾特别厚、盾破了瞬间死」。
  // 与 spec 路径（sim/battle/echoRules.js 的 enemySpawn 钩子）保持同一口径。
  // ★ 判据看的是**生成出来的 buff 有没有盾**，不是词条对象的 `shieldPct`：`buildWord` 只把比例留在闭包里，
  //   词条对象本身没有这个字段（那是 `_echoBattleRules` 给 spec 用的探针字段）。
  let shieldGiven = false;
  for (const w of words) {
    const buff = w?.buffFor?.(enemy, k);
    if (!buff || !buff.key) continue;
    if (Number(buff.shield) > 0) {
      if (shieldGiven) continue;
      shieldGiven = true;
    }
    // 同一条词条出现多次（外部强制 / 旧存档）→ key 加序号，mods 会叠加
    const c = seen.get(buff.key) || 0;
    const key = c === 0 ? buff.key : `${buff.key}#${c}`;
    if (have.has(key)) continue;
    battle.addBuff(enemy, { ...buff, key });
    have.add(key);
    seen.set(buff.key, c + 1);
    n += 1;
  }
  return n;
}
