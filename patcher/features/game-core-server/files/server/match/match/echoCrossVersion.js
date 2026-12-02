// server/match/match/echoCrossVersion.js — 跨版本敌人池（维护者 2026-11-04）。
//
// 背景：四个版本各自有独立的敌人表（`data/enemies.json` 是基础版，
// `data/versions/<slug>/enemies.json` 是 act1 / act1-v1_1 / act2-v2_1）。
// 深潜如果只用一个版本，怪种就永远是那个战场那几种；把其余版本里**本版没有的敌人**并进来，
// 种类立刻翻几倍，而且每一条都是官方数据里真实存在、数值完备的敌人 —— 不是自己拼的。
//
// 三条设计决定（第三轮交接里提的三个问题）：
//   1. key 冲突：只有基础版没有的 key 才注入，且**前缀成 `<version>:<key>`**，
//      所以永远不会覆盖本版数据；本版已有的 key 一律保留本版数值。
//   2. 路径：相对本模块解析到仓库根的 `data/versions/`，读不到就静默跳过（返回空），
//      绝不让「数据缺失」变成启动失败。
//   3. 加载时机：进程内**懒加载 + 缓存**（约 1.3 MB 原始 JSON，解析后按版本缓存一份），
//      只有深潜房第一次建局时才会触发。
//
// 这个模块只做「读 + 过滤」，不碰 Match 状态，单测可以直接调。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isEchoAlliedKey } from './echoAllied.js';

/** `data/versions/` 的绝对路径（相对本文件：server/match/match/ → 仓库根）。 */
const VERSIONS_DIR = new URL('../../../data/versions/', import.meta.url);

/**
 * 进程级缓存：**按 base 敌人表分桶** → versionSlug → { key: enemyRecord }（已过滤）。
 *
 * ★ 2026-11-30（维护者：第二期下半深潜里敌人生成后不往前走）：
 *   以前这里是**一个** `CACHE`，在第一次调用时用当时那个 base（= 当时房间版本的敌人表）
 *   「本版已有则跳过」，然后**永久复用**。于是进程里**先开过哪种版本的深潜局，就决定了所有版本的口径**：
 *     · 先开规程（act3autochess@V3_1）房 → base 是规程表 → 之后第二期下半的房拿到的是
 *       「规程表已有的都不注入」的结果，池子从 89 塌到 **8**，而且里面混着本版 `gd.enemy()` 查不到的
 *       `act3autochess-v3_1:` key —— 战斗层拿不到定义，敌人就「生在出兵口不动」。
 *     · 反过来先开第二期下半，规程房又会缺它该有的怪。
 *   一份缓存不可能同时对两个 base 正确，所以按键区分：Map<baseKey, Map<slug, picked>>。
 *   `base` 是 `gd.raw.enemies`，按对象身份（WeakMap 语义）区分 —— 每个版本的数据是**同一个对象**，
 *   所以同一版本重复建局仍然只算一次；不同版本各算各的，互不污染。
 */
let CACHE = null;

/** base 敌人表 → 它的去重键。用 WeakMap 按对象身份区分，不占内存也不怕对象被回收。 */
let BASE_KEYS = null;
let BASE_SEQ = 0;

/** 参与合并的版本目录（顺序固定，便于复现）。 */
// 2026-11-16 维护者要求：把「规程·序列Ⅰ」(act3autochess v3_1) 也并进深潜池。
// 它比基础版多 97 条可用敌人（总表 343 条），怪种一下子翻倍。
// 2026-11-16 维护者要求：把「规程·序列Ⅰ」(act3autochess v3_1) 也并进深潜池。
// 它比基础版多 97 条敌人（总表 343 条），其中 77 条有网页模型、会真正进池子。
const VERSION_SLUGS = ['act1autochess', 'act1autochess-v1_1', 'act2autochess-v2_1', 'act3autochess-v3_1'];

/**
 * 一个敌人能不能直接拿来当深潜的普通怪。
 *
 * 只收「自包含、会走、有血量」的：BOSS 由节点单独发；移速 0 的是装置/陷阱；
 * 缺 stats 的记录在战斗阶段会拿到 undefined 数值，直接排除。
 */
export function isUsableEnemy(e) {
  const hp = Number(e && e.stats && e.stats.maxHp) || 0;
  const spd = Number(e && e.stats && e.stats.moveSpeed) || 0;
  if (!(hp > 0) || !(spd > 0)) return false;
  if (e.rank === 'BOSS') return false;
  return true;
}

/**
 * 这个敌人有没有**网页模型**：`data/assets.json` 的 `enemies[<裸 id>].spine`，或它 `spineAliasOf` 指向的模型。
 *
 * 为什么必须有这道过滤（维护者 2026-11-07）：跨版本池里能凑出来的 12 个敌人
 * （sfzhi / lysdb / lypa / dwlock / ltnhor_2 / ltndru × act1 与 act1-v1_1）**都没有 `spine`**，
 * 只有本地客户端抽出来的 `spineLocal`。浏览器那份战斗要等 `local-assets.json` 加载完才画得出来，
 * 没加载时整只怪是空的 —— 玩家看到的「看不见的敌人」。所以没有网页模型的敌人不进池子。
 *
 * @param {object|null} assetsEnemies `data/assets.json` 的 `enemies`
 * @param {string} key 裸 id（不带版本前缀：素材清单按裸 id 索引）
 * @returns {boolean}
 */
export function hasWebModel(assetsEnemies, key) {
  const t = assetsEnemies && typeof assetsEnemies === 'object' ? assetsEnemies : null;
  if (!t || typeof key !== 'string') return false;
  const rec = t[key];
  if (rec && rec.spine && typeof rec.spine === 'object') return true;
  const alias = rec && typeof rec.spineAliasOf === 'string' ? rec.spineAliasOf : null;
  const al = alias ? t[alias] : null;
  return !!(al && al.spine && typeof al.spine === 'object');
}

function readEnemies(slug) {
  if (TABLES.has(slug)) return TABLES.get(slug);
  let table = null;
  try {
    const url = new URL(`${slug}/enemies.json`, VERSIONS_DIR);
    const raw = JSON.parse(readFileSync(fileURLToPath(url), 'utf8'));
    table = raw && typeof raw === 'object' ? raw : null;
  } catch {
    table = null;   // 文件缺失 / JSON 坏掉：当作这个版本没有数据
  }
  TABLES.set(slug, table);
  return table;
}

/** 进程级缓存：versionSlug → 原始 enemies 表（1.3 MB × 3，读盘一次就够）。 */
const TABLES = new Map();

/** 替身缓存：base 表 → 素材表 → (version:key → 本版 key)。 */
const SUBSTITUTES = new WeakMap();

/**
 * 没有网页模型的跨版本敌人，换成一只**本版里看得见**的同类（维护者 2026-11-07）。
 *
 * 「同类」= 同稀有度（rank）、同移动方式（地面 / 飞行）、数值最接近 —— 用
 * `|ln(血量比)| + 0.5 × |ln(攻击比)|` 打分，同分按 key 排（确定性，同一份数据永远选同一只）。
 * 这样跨版本的**阵容形状**（这一格是精英还是杂兵、地面还是飞行、大概多硬）保留下来，
 * 只是换成一只浏览器画得出来的怪。
 *
 * @param {object} baseEnemies 本版 `gd.raw.enemies`
 * @param {object|null} assetsEnemies `data/assets.json` 的 `enemies`
 * @param {string} slug 版本目录名
 * @param {string} rawKey 裸 id（版本表里的 key）
 * @returns {string|null} 本版 key（有网页模型），找不到同类时 null
 */
export function crossSubstitute(baseEnemies, assetsEnemies, slug, rawKey) {
  const base = baseEnemies && typeof baseEnemies === 'object' ? baseEnemies : null;
  const art = assetsEnemies && typeof assetsEnemies === 'object' ? assetsEnemies : null;
  if (!base || !art || typeof rawKey !== 'string') return null;
  const src = (readEnemies(slug) || {})[rawKey];
  if (!src) return null;
  let byBase = SUBSTITUTES.get(base);
  if (!byBase) { byBase = new WeakMap(); SUBSTITUTES.set(base, byBase); }
  let byArt = byBase.get(art);
  if (!byArt) { byArt = new Map(); byBase.set(art, byArt); }
  const memo = `${slug}:${rawKey}`;
  if (byArt.has(memo)) return byArt.get(memo);
  const rank = src.rank;
  const fly = src.motion === 'FLY';
  const hp0 = Number(src.stats && src.stats.maxHp) || 0;
  const atk0 = Number(src.stats && src.stats.atk) || 0;
  let best = null;
  let bestScore = Infinity;
  for (const [k, rec] of Object.entries(base)) {
    if (!isUsableEnemy(rec)) continue;
    if (!hasWebModel(art, k)) continue;                 // 替身自己也得看得见
    if (rank && rec.rank !== rank) continue;            // 精英换精英、杂兵换杂兵
    if ((rec.motion === 'FLY') !== fly) continue;       // 地面换地面、飞行换飞行
    const hp = Number(rec.stats && rec.stats.maxHp) || 0;
    const atk = Number(rec.stats && rec.stats.atk) || 0;
    const score = Math.abs(Math.log((hp + 1) / (hp0 + 1))) + 0.5 * Math.abs(Math.log((atk + 1) / (atk0 + 1)));
    if (score < bestScore - 1e-12 || (Math.abs(score - bestScore) <= 1e-12 && best !== null && k < best)) {
      best = k;
      bestScore = score;
    }
  }
  byArt.set(memo, best);
  return best;
}

/**
 * 深潜波次里一个跨版本 key 最终出哪只敌人。
 *
 *   1. 已经并进本局数据表（有网页模型）→ 用它（带版本前缀，跨版本阵容原样保留）
 *   2. 本版本来就有这个 key → 用本版的
 *   3. 都没有（没有网页模型）→ 换成一只看得见的本版同类（crossSubstitute）
 *   4. 连同类都找不到 → null（这一格不出怪）
 *
 * @param {string} slug 版本目录名
 * @param {string} rawKey 版本表里的裸 id
 * @param {{ exists?: (key: string) => boolean, base?: object, art?: object }} opts
 * @returns {string|null}
 */
export function crossTargetKey(slug, rawKey, opts = {}) {
  const exists = typeof opts.exists === 'function' ? opts.exists : () => false;
  const prefixed = `${slug}:${rawKey}`;
  if (exists(prefixed)) return prefixed;
  if (exists(rawKey)) return rawKey;
  return crossSubstitute(opts.base, opts.art, slug, rawKey);
}

/**
 * 其余版本里「本版没有」的敌人，key 已加版本前缀。
 *
 * @param {object} baseEnemies 本版 `gd.raw.enemies`（用来判断哪些 key 已经存在）
 * @param {object} [assetsEnemies] `gd.raw.assets.enemies`：给了就只收**有网页模型**的（hasWebModel）。
 *   不传 = 不做这道过滤（单测 / 老调用方）；线上 Match 一定传。
 * @returns {Record<string, any>} 可以直接 merge 进 `gd.raw.enemies` 的对象
 */
export function crossVersionEnemies(baseEnemies, assetsEnemies) {
  const base = baseEnemies && typeof baseEnemies === 'object' ? baseEnemies : {};
  const art = assetsEnemies && typeof assetsEnemies === 'object' ? assetsEnemies : null;
  // ★ 2026-11-30：缓存按 base 分桶（见 CACHE 的注释）。同一个版本的数据是同一个对象，
  //   所以「同一版本重复建局」仍然命中同一桶；不同版本各算各的，不会互相污染。
  if (!BASE_KEYS) BASE_KEYS = new WeakMap();
  let baseKey = BASE_KEYS.get(base);
  if (baseKey === undefined) { baseKey = ++BASE_SEQ; BASE_KEYS.set(base, baseKey); }
  if (!CACHE) CACHE = new Map();
  let bucket = CACHE.get(baseKey);
  if (!bucket) {
    bucket = new Map();
    CACHE.set(baseKey, bucket);
    for (const slug of VERSION_SLUGS) {
      const table = readEnemies(slug);
      if (!table) continue;
      const picked = {};
      for (const [key, rec] of Object.entries(table)) {
        if (base[key]) continue;          // 本版已有 → 保留本版数值
        // ★ 2026-11-22（玩家：莱塔尼亚/谢拉格的召唤物被录进敌对目标）：这几个是**我方**召唤物
        //   （enemies.json 里的普通记录，sim 用 spawnToken 当友军召出来），绝不能进敌人池。
        if (isEchoAlliedKey(key)) continue;
        if (!isUsableEnemy(rec)) continue;
        picked[`${slug}:${key}`] = rec;
      }
      if (Object.keys(picked).length) bucket.set(slug, picked);
    }
  }
  // 素材过滤放在缓存**之后**：缓存只存「读盘 + 本版去重 + 可用性」的结果，不掺调用方给的素材表
  // （否则先调用一次带素材的、再调用一次不带素材的，会拿到被过滤过的缓存 —— 单测里就踩到了）。
  const out = {};
  for (const picked of bucket.values()) {
    for (const [k, rec] of Object.entries(picked)) {
      if (art && !hasWebModel(art, k.slice(k.indexOf(':') + 1))) continue;   // 没有网页模型：进池子就是一只看不见的怪
      out[k] = rec;
    }
  }
  return out;
}

/**
 * 「深渊回响」跨版本战场池（维护者 2026-11-16 第二次定：**每一档都抽全部图**）。
 *
 * 池子与随包记录都来自 `data/echo-stages.json`（`tools/build-echo-stages.mjs` 生成）：
 *   * `pool`  = 四个版本里所有正式战场（`act<N>autochess_m<NN>`，各版本自己关掉的与「联防阵地」都不算）的并集；
 *   * `stages` = 本版 `data/stages.json` **没有**的那几张的记录（规程·序列Ⅰ 的 10 张）。
 *
 * 为什么要单独一份生成物：客户端只按 `data/stages.json` 查场地记录，服务端抽到一张客户端不认识的图
 * 就是「进对局地图一片黑」。记录随 `data/echo-stages.json` 一起发给浏览器后，客户端查得到、画得出来。
 *
 * 本版**已经有记录但被关掉**的老图（战场#05/#06/#07 在本版是 `active:false, weight:0`）不重复发记录，
 * 这里给它们补一份 `active:true`、权重 50 的副本 —— 否则 `setupMatchWaves` 的
 * `active !== false && weight > 0` 会把它们全部滤掉（上一版就是这样，玩家重开几十次也见不到新图）。
 *
 * `modeId` 不再影响池子大小（每一档都是同一批 21 张），只用于把记录声明的可用模式补全。
 *
 * @param {string} modeId 当前对局的模式 id（难度）
 * @param {object} baseStages 本版 `gd.raw.stages`
 * @param {string[]} [basePool] 本版该难度本来就会抽的场地 id（`gd.mode.stages`）。
 *   **必须传**：判断「这张图本版本来就能抽到」要看池子，不能看记录 —— 战场#01 的记录是
 *   `active:true, weight:50`，但它的 `modes` 只写了 险境/标准，绝境池里根本没有它。
 * @returns {{ stages: Record<string, any>, ids: string[] }}
 */
export function crossVersionStages(modeId, baseStages, basePool) {
  const base = baseStages && typeof baseStages === "object" ? baseStages : {};
  const pool0 = Array.isArray(basePool) ? basePool : null;
  const lib = echoStageLib();
  const stages = {};
  const ids = [];
  if (lib) {
    // ★ 维护者 2026-11-16：**按难度分池**。每个难度只抽「各版本该难度清单的并集」，
    //   险境 / 绝境 / 深渊 各是各的图（不再三档共用同一批 21 张）。
    const want = lib.pools && modeId && Array.isArray(lib.pools[modeId]) ? lib.pools[modeId] : null;
    const list = want || Object.values(lib.pools || {}).flat();
    for (const id of list) {
      if (typeof id !== "string" || ids.includes(id)) continue;
      const own = base[id];
      // 本版这个难度本来就能抽到：不动它（保留本版权重）
      if (pool0 ? pool0.includes(id) : !!own && own.active !== false && Number(own.weight) > 0) continue;
      // 记录来源：随包记录（本版没有）优先，其次本版自己的记录（只是被关掉了）
      const rec = (lib.stages && lib.stages[id]) || own;
      if (!rec) continue;      // 客户端和服务端都没有这条记录：跳过，绝不抽一张画不出来的图
      const modes = Array.isArray(rec.modes) ? rec.modes.slice() : [];
      if (modeId && !modes.includes(modeId)) modes.push(modeId);
      stages[id] = { ...rec, active: true, weight: 50, modes };
      ids.push(id);
    }
    return { stages, ids };
  }
  // 生成物缺失（老部署 / 只拷了一部分文件）：退回逐难度的旧逻辑，至少不炸
  for (const slug of VERSION_SLUGS) {
    const cfg = readConfig(slug);
    if (!cfg) continue;
    let table = null;
    try { table = JSON.parse(readFileSync(fileURLToPath(new URL(`${slug}/stages.json`, VERSIONS_DIR)), "utf8")); } catch { table = null; }
    if (!table) continue;
    const mode = modeId && cfg.modes && typeof cfg.modes === "object" ? cfg.modes[modeId] : null;
    const list = mode && Array.isArray(mode.stages) ? mode.stages : [];
    for (const id of list) {
      if (typeof id !== "string" || ids.includes(id)) continue;
      const rec = table[id];
      if (!rec || rec.active === false || !(Number(rec.weight) > 0)) continue;
      if (!base[id]) continue;     // 客户端不认识的图不并（会是黑图）
      if (pool0 && pool0.includes(id)) continue;
      const own = base[id];
      if (!pool0 && own.active !== false && Number(own.weight) > 0) continue;
      stages[id] = { ...own, active: true, weight: 50, modes: [...new Set([...(own.modes || []), modeId].filter(Boolean))] };
      ids.push(id);
    }
  }
  return { stages, ids };
}

/** `data/echo-stages.json` 的绝对路径（相对本文件：server/match/match/ → 仓库根）。 */
const ECHO_STAGES_FILE = new URL('../../../data/echo-stages.json', import.meta.url);

/** 进程级缓存；`undefined` = 还没读过，`null` = 没有这份文件。 */
let ECHO_STAGES;

/**
 * 读 `data/echo-stages.json`（懒加载 + 缓存）。文件缺失 / JSON 坏掉 → null，调用方退回旧逻辑。
 * @returns {{ pool: string[], stages: Record<string, any> } | null}
 */
export function echoStageLib() {
  if (ECHO_STAGES !== undefined) return ECHO_STAGES;
  try {
    const raw = JSON.parse(readFileSync(fileURLToPath(ECHO_STAGES_FILE), 'utf8'));
    ECHO_STAGES = raw && raw.pools && typeof raw.pools === 'object' ? { pools: raw.pools, stages: raw.stages && typeof raw.stages === 'object' ? raw.stages : {} } : null;
  } catch {
    ECHO_STAGES = null;
  }
  return ECHO_STAGES;
}

/** 测试用：丢掉生成物缓存（换数据后重读）。 */
export function resetEchoStageLib() { ECHO_STAGES = undefined; }


/**
 * 其余版本里「本版没有的 BOSS / 隐藏 BOSS」，连同**同一难度**的权重。
 *
 * 返回 { bosses, bossWeights, hiddenBossWeights }：调用方 merge 进 gd.raw.bosses，
 * 并把两个权重表里缺的 key 追加到 gd.mode.bossWeights / gd.mode.hiddenBossWeights；
 * 本版已有的 key 一律保留本版权重。
 *
 * @param {string} modeId 当前对局的模式 id（难度）
 * @param {object} baseBosses 本版 `gd.raw.bosses`
 * @returns {{ bosses: Record<string, any>, bossWeights: Record<string, number>, hiddenBossWeights: Record<string, number> }}
 */
export function crossVersionBosses(modeId, baseBosses) {
  const base = baseBosses && typeof baseBosses === "object" ? baseBosses : {};
  const bosses = {};
  const bossWeights = {};
  const hiddenBossWeights = {};
  for (const slug of VERSION_SLUGS) {
    const cfg = readConfig(slug);
    if (!cfg) continue;
    let table = null;
    try { table = JSON.parse(readFileSync(fileURLToPath(new URL(`${slug}/bosses.json`, VERSIONS_DIR)), "utf8")); } catch { table = null; }
    const modes = cfg.modes && typeof cfg.modes === "object" ? cfg.modes : {};
    const mode = modeId ? modes[modeId] : null;
    for (const table2 of [mode && mode.bossWeights, mode && mode.hiddenBossWeights]) {
      if (!table2 || typeof table2 !== "object") continue;
      const into = table2 === (mode && mode.bossWeights) ? bossWeights : hiddenBossWeights;
      for (const [key, w] of Object.entries(table2)) {
        if (base[key] || into[key] != null) continue;   // 本版已有 / 已并过
        if (!(Number(w) > 0)) continue;
        const rec = table && table[key];
        if (rec) bosses[key] = rec;
        into[key] = Number(w);
      }
    }
  }
  return { bosses, bossWeights, hiddenBossWeights };
}

export function _resetCrossVersionCache() {
  CACHE = null;
  // ★ 2026-11-30：按 base 分桶之后，base 的去重表也要一起清 —— 否则重置后同一个 base 会拿到
  //   旧 key，但 CACHE 已经是空的，桶会重建（行为正确但序号不复位，测试里更难读）。
  BASE_KEYS = null;
  BASE_SEQ = 0;
  CONFIG_CACHE = null;
  TABLES.clear();
}

/** 版本配置缓存：versionSlug → config.json */
let CONFIG_CACHE = null;

function readConfig(slug) {
  try {
    const url = new URL(`${slug}/config.json`, VERSIONS_DIR);
    return JSON.parse(readFileSync(fileURLToPath(url), 'utf8'));
  } catch {
    return null;
  }
}

function readWaves(slug) {
  try {
    const url = new URL(`${slug}/waves.json`, VERSIONS_DIR);
    return JSON.parse(readFileSync(fileURLToPath(url), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * **同回合横向模板**：其余版本里「第 r 回合」的阵容，用来给深潜同一深度做横向随机。
 *
 * 每个版本 `config.json` 的 `modes[modeId].rounds[r].template` 指向它自己的波次模板，
 * 里面的敌人 key 若本版没有，就用 `<version>:<key>`（与 `crossVersionEnemies` 的注入规则一致）；
 * 没有网页模型的那种换成一只看得见的本版同类（`resolve` 回调，见 `crossTargetKey`）。
 *
 * @param {string} modeId 当前对局的模式 id（找不到就退到该版本任意一个带 rounds 的模式）
 * @param {(key: string) => boolean} hasBase 判断这个 key 在战斗数据里是否存在
 * @param {((slug: string, rawKey: string) => string|null)|null} [resolve]
 *   版本裸 key → 最终要出的 key（null = 这一格不出怪）。省略时退回「本版有就用本版，否则加前缀」。
 * @returns {Map<number, Array<{version:string, keys:string[], weights:Object<string,number>}>>}
 */
export function crossRoundTemplates(modeId, hasBase, resolve = null) {
  if (!CONFIG_CACHE) {
    CONFIG_CACHE = new Map();
    for (const slug of VERSION_SLUGS) {
      const cfg = readConfig(slug);
      const waves = readWaves(slug);
      if (cfg && waves) CONFIG_CACHE.set(slug, { cfg, waves });
    }
  }
  const exists = typeof hasBase === 'function' ? hasBase : () => true;
  const out = new Map();
  for (const [slug, { cfg, waves }] of CONFIG_CACHE) {
    const modes = cfg.modes && typeof cfg.modes === 'object' ? cfg.modes : {};
    const mode = (modeId && modes[modeId]) || Object.values(modes).find((m) => m && m.rounds) || null;
    const rounds = mode && mode.rounds ? mode.rounds : null;
    if (!rounds) continue;
    for (const [rStr, rc] of Object.entries(rounds)) {
      const r = Number(rStr);
      if (!Number.isInteger(r) || r < 1) continue;
      const tpl = rc && typeof rc.template === 'string' ? waves[rc.template] : null;
      if (!tpl || !Array.isArray(tpl.spawns)) continue;
      const weights = {};
      for (const s of tpl.spawns) {
        const raw = s && (s.key ?? s.enemyKey);
        if (typeof raw !== 'string') continue;
        // 本版没有 → 前缀 key；没有网页模型 → 换成一只看得见的本版同类（维护者 2026-11-07）
        const key = typeof resolve === 'function' ? resolve(slug, raw) : (exists(raw) ? raw : `${slug}:${raw}`);
        // 换了替身也还是不在战斗数据里（连同类都没有）：这一格不出怪，别放一只看不见的进去
        if (!key || !exists(key)) continue;
        weights[key] = (weights[key] || 0) + Math.max(1, Math.trunc(Number(s.count) || 1));
      }
      const keys = Object.keys(weights);
      if (keys.length < 2) continue;
      if (!out.has(r)) out.set(r, []);
      out.get(r).push({ version: slug, keys, weights });
    }
  }
  return out;
}

