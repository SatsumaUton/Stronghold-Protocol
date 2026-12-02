// 「深渊回响」跨版本悬赏卡（维护者 2026-11-22 定的「放吧」）。
//
// 背景：规程·序列Ⅰ 的 choices.json 里有 6 张第二期下半没有的悬赏卡，目标怪也只在规程敌人表里：
//   enemyeffect_12_9 / 13_9 / 16_13 / 17_7 / 18_7 / 20_7
// 目标怪经 crossVersionEnemies 注入时是**带版本前缀**的 key（`act3autochess-v3_1:enemy_xxx`），
// 而 cards.bounty 里的 enemyKey 是裸 key —— 直接并进来会在 `gd.enemy(card.enemyKey)` 这一步被滤掉，一张都出不来。
//
// 所以本模块做三件事（只给「本版解析不了、但跨版本池里有」的卡打补丁，其余卡原样不动）：
//   1. 找出本版 cards.bounty 没有的新卡（按 effectId 去重）；
//   2. 给它们的目标 enemyKey 换成**跨版本池里真实存在的 key**（带前缀）；
//   3. 一并补上对应的 effectId 记录（卡面文字用 gd.effect(effectId) 解析）。
//
// 只对「目标怪能在本局 gd 里查到」的卡生效：查不到的（没有网页模型、被 crossSubstitute 换掉的）直接丢弃，
// 避免出现一张「目标永远打不到」的悬赏。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** `data/versions/` 的绝对路径（相对本文件：server/match/match/ → 仓库根）。 */
const VERSIONS_DIR = new URL('../../../data/versions/', import.meta.url);

/** 与 echoCrossVersion 的 VERSION_SLUGS 保持一致（同一个池子）。 */
const VERSION_SLUGS = ['act1autochess', 'act1autochess-v1_1', 'act2autochess-v2_1', 'act3autochess-v3_1'];

/** slug → 该版本的 raw choices / effects 记录（懒加载 + 进程级缓存）。 */
const TABLES = new Map();

function readTable(slug, name) {
  const memo = `${slug}/${name}`;
  if (TABLES.has(memo)) return TABLES.get(memo);
  let table = null;
  try {
    const raw = JSON.parse(readFileSync(fileURLToPath(new URL(`${slug}/${name}.json`, VERSIONS_DIR)), 'utf8'));
    table = raw && typeof raw === 'object' ? raw : null;
  } catch {
    table = null;
  }
  TABLES.set(memo, table);
  return table;
}

/** 把 `{ key: rec }` 或数组都归一成 Map。 */
const rowsOf = (table) => {
  if (!table) return [];
  if (Array.isArray(table)) return table;
  return Object.values(table);
};

/**
 * 其余版本的悬赏卡（第二期下半没有的那些），目标已解析成**本局 gd 里真实存在**的 key。
 *
 * @param {string} baseChoices 本版 `gd.raw.choices`（用来判断「已经有这张卡」）
 * @param {(key: string) => any} enemyOf 本局 gd 的敌人查询（`gd.enemy`，已含跨版本注入）
 * @param {(effectId: string) => any} effectOf 本局 gd 的效果查询（`gd.effect`）
 * @returns {{ cards: object[], effects: object[] }}
 */
export function crossVersionBountyCards(baseChoices, enemyOf, effectOf) {
  const base = baseChoices && typeof baseChoices === 'object' ? baseChoices : {};
  const baseCards = Array.isArray(base.cards && base.cards.bounty) ? base.cards.bounty : [];
  if (typeof enemyOf !== 'function') return { cards: [], effects: [] };
  const have = new Set(baseCards.map((c) => c && c.effectId).filter(Boolean));
  const cards = [];
  const effects = [];
  for (const slug of VERSION_SLUGS) {
    const choices = readTable(slug, 'choices');
    const effTable = readTable(slug, 'effects');
    if (!choices || !effTable) continue;
    const theirs = Array.isArray(choices.cards && choices.cards.bounty) ? choices.cards.bounty : [];
    // effects.json 是「id → 记录」的 map，rowsOf 归一成数组（每条自带 effectId）
    const effById = new Map(rowsOf(effTable).map((e) => [e.effectId, e]));
    for (const c of theirs) {
      if (!c || typeof c.effectId !== 'string' || have.has(c.effectId)) continue;
      const rawKey = typeof c.enemyKey === 'string' ? c.enemyKey : null;
      if (!rawKey) continue;
      // 目标怪必须在本局 gd 里查得到：裸 key（本版原生或已注入的）、或带该版本前缀的
      const key = enemyOf(rawKey) ? rawKey : (enemyOf(`${slug}:${rawKey}`) ? `${slug}:${rawKey}` : null);
      if (!key) continue;
      if (!effectOf(c.effectId)) {
        const e = effById.get(c.effectId);
        if (!e) continue;           // 连效果都没有：这张卡在本局没法显示，丢掉
        effects.push(e);
      }
      // enemyKey 换成能解析的那个；adds 里的同样换（它们指向同一个目标怪）
      const patched = { ...c, enemyKey: key, _fromVersion: slug };
      if (Array.isArray(c.adds)) {
        patched.adds = c.adds.map((a) => (a && typeof a.enemyKey === 'string'
          ? { ...a, enemyKey: enemyOf(a.enemyKey) ? a.enemyKey : (enemyOf(`${slug}:${a.enemyKey}`) ? `${slug}:${a.enemyKey}` : key) }
          : a));
      }
      cards.push(patched);
      have.add(c.effectId);
    }
  }
  return { cards, effects };
}

/**
 * 给一个深潜局构造「本版 + 跨版本」的 choices 与 effects 覆盖对象。
 * 没有可并的卡时返回 null（调用方据此**完全不动** gd，键集与 rng 流保持原样）。
 *
 * @param {object} raw 本局 `gd.raw`
 * @param {(key: string) => any} enemyOf
 * @param {(effectId: string) => any} effectOf
 */
export function crossBountyOverlay(raw, enemyOf, effectOf) {
  const { cards, effects } = crossVersionBountyCards(raw && raw.choices, enemyOf, effectOf);
  if (!cards.length) return null;
  const baseChoices = raw && raw.choices && typeof raw.choices === 'object' ? raw.choices : {};
  const baseEffects = raw && raw.effects && typeof raw.effects === 'object' ? raw.effects : {};
  const mergedEffects = { ...baseEffects };
  for (const e of effects) if (e && e.effectId) mergedEffects[e.effectId] = e;
  return {
    choices: {
      ...baseChoices,
      cards: { ...(baseChoices.cards || {}), bounty: [...(Array.isArray(baseChoices.cards && baseChoices.cards.bounty) ? baseChoices.cards.bounty : []), ...cards] },
    },
    effects: mergedEffects,
    added: cards.length,
  };
}

/** 测试用：清掉进程级缓存。 */
export function _resetCrossBountyCache() {
  TABLES.clear();
}
