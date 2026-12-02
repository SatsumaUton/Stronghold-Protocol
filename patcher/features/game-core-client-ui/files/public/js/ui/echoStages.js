// public/js/ui/echoStages.js — 「深渊回响」跨版本战场（本服独有，维护者 2026-11-16）。
//
// 背景：深渊回响的战场池是**四个版本全部正式战场的并集**（含「规程·序列Ⅰ」的 10 张）。
// 但客户端只按 `data/stages.json` 查场地记录，那张表里没有规程的地图 —— 服务端抽到它，
// 浏览器查不到记录，表现就是「进对局地图一片黑，只剩 HUD」（2026-11-16 维护者反馈过）。
//
// 所以池子和缺失的记录一起放进 `data/echo-stages.json`（`tools/build-echo-stages.mjs` 生成）：
//   { v, pool: [stageId...], stages: { stageId: 场地记录 } }
// 这里只做「懒加载 + 查表」，不改 `data/stages.json`（那是上游生成物，手改会在升级时丢）。

import { data } from '../data.js';

/** data store 里的文件名（data.js 的 DATA_FILES.echoStages → /data/echo-stages.json）。 */
export const ECHO_STAGES_FILE = 'echoStages';

/** 生成物（null = 还没加载 / 没有这份文件）。 */
export function echoStages() {
  return data.get(ECHO_STAGES_FILE);
}

/**
 * 某难度的战场池（改版 2026-11-16：**按难度分池**，险境 / 绝境 / 深渊 各是各的图）。
 * `pools` 由 tools/build-echo-stages.mjs 生成；不传 modeId 时退回「所有难度并集」（只给统计/兜底用）。
 * @param {string} [modeId] `mode_multi_normal` / `mode_multi_hard` / `mode_multi_abyss` / `mode_multi_funny`
 */
export function echoStagePool(modeId) {
  const lib = echoStages();
  const pools = lib?.pools;
  if (!pools || typeof pools !== 'object') return null;
  if (modeId && Array.isArray(pools[modeId])) return pools[modeId];
  const all = Object.values(pools).filter(Array.isArray).flat();
  return all.length ? [...new Set(all)] : null;
}

/** 某难度的张数；没加载 / 没这个难度时 0（调用方退回 data/config.json 的张数）。 */
export function echoStageCount(modeId) {
  const p = echoStagePool(modeId);
  return p ? p.length : 0;
}

/**
 * 本版 `data/stages.json` 里没有的场地记录（规程的 10 张）。查不到 → null。
 * `makeLookups().stage` 用它兜底，所以凡是走 useGameData 的界面（对局、简报、预览、改名）都能认这些图。
 * @param {string} id
 */
export function echoStageRec(id) {
  if (id == null) return null;
  const t = echoStages()?.stages;
  if (!t || typeof t !== 'object') return null;
  const key = String(id);
  return Object.hasOwn(t, key) ? t[key] : null;
}

/** 预加载（幂等，页面内只下载一次）。 */
export function loadEchoStages() {
  return data.load(ECHO_STAGES_FILE);
}
