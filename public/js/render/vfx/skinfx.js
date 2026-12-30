// render/vfx/skinfx.js — 皮肤专属特效的「基础名 → 皮肤名」替换表（data/skin-fx.json）。
//
// 官方机制（从皮肤预制件里的 `_replaceEffectPairs` 读出来的）：皮肤把特效名加后缀，例如
//   shining_attack_01_hit  →  shining_attack_01_hit_summer#1
// 所以按玩家穿的皮肤查表，命中就把特效名换掉，否则用基础特效（行为与没有皮肤时一致）。
//
// 干员与召唤物各有自己的皮肤预制件：同一个皮肤模型下 `op` 是干员预制件的表，`token` 是召唤物预制件的表
// （例如傀影「焦点」的 `phatom_attack_01_hit` 在干员上换 `phatom_..._sale#4`，在召唤物上换 `token_phatom_..._sale#4`）。
// 召唤物查找先用 token 表，再用 op 表兜底（干员表也带少数召唤物键，如凯尔希的 token_kalts_*）；干员只用 op 表。
//
// 查表口径（与 index/library 一致）：键一律小写比较 —— 客户端 library.js has/url/def 与 skills.js lc()
// 都做 toLowerCase()，所以 `#20` 这类大小写差异不影响命中。
//
// 数据：/data/skin-fx.json（version 2，由官方客户端的皮肤预制件抽取；没有该文件的安装返回空表）。
// 旧 version 1 的扁平 `{ 基础名: 皮肤名 }` 仍按干员表读取。
export const SKIN_FX_URL = '/data/skin-fx.json';

let mapPromise = null;

/**
 * 读替换表并整理成 `{ [skinId]: { op: Map<base, skin>, token: Map<base, skin> } }`（键小写）。
 * @param {typeof fetch} [fetchFn]
 * @returns {Promise<Map<string, {op: Map<string,string>, token: Map<string,string>}>|null>} null = 没有该表
 */
export function loadSkinFxMap(fetchFn = globalThis.fetch) {
  if (!mapPromise) {
    mapPromise = (async () => {
      if (typeof fetchFn !== 'function') return null;
      try {
        const res = await fetchFn(SKIN_FX_URL);
        if (!res || !res.ok) return null;
        const doc = await res.json();
        return normalizeSkinFx(doc);
      } catch { return null; }
    })();
  }
  return mapPromise;
}

function fillMap(out, src) {
  if (!src || typeof src !== 'object') return;
  for (const [base, skin] of Object.entries(src)) {
    if (typeof base === 'string' && typeof skin === 'string') out.set(base.toLowerCase(), skin.toLowerCase());
  }
}

/**
 * 把 skin-fx.json 的 `skins: { charId: { model: { op: {...}, token: {...} } } }` 摊平成按 skinId 索引的表。
 * 兼容 version 1（`model: { base: skin }`，按干员表）。
 * @param {any} doc
 * @returns {Map<string, {op: Map<string,string>, token: Map<string,string>}>}
 */
export function normalizeSkinFx(doc) {
  const out = new Map();
  const skins = (doc && doc.skins) || {};
  for (const [, byModel] of Object.entries(skins)) {
    if (!byModel || typeof byModel !== 'object') continue;
    for (const [model, spec] of Object.entries(byModel)) {
      if (!spec || typeof spec !== 'object') continue;
      const op = new Map();
      const token = new Map();
      const nested = (spec.op && typeof spec.op === 'object') || (spec.token && typeof spec.token === 'object');
      if (nested) { fillMap(op, spec.op); fillMap(token, spec.token); }
      else fillMap(op, spec);
      if (op.size || token.size) out.set(model.toLowerCase(), { op, token });
    }
  }
  return out;
}

/**
 * 某套皮肤把 effectKey 换成哪个特效名。
 * @param {Map<string, {op: Map<string,string>, token: Map<string,string>}>|null} map loadSkinFxMap 的结果
 * @param {string|null|undefined} skinId 单位穿的皮肤（Unit.skin / UnitInfo.skin）
 * @param {string|null|undefined} effectKey 基础特效名
 * @param {'op'|'token'} [kind] 视图类型：token 视图查召唤物表并以干员表兜底，其它查干员表
 * @returns {string|null} 皮肤特效名（小写），或 null = 用基础特效
 */
export function skinEffectFor(map, skinId, effectKey, kind = 'op') {
  if (!map || typeof skinId !== 'string' || !skinId || typeof effectKey !== 'string' || !effectKey) return null;
  const rec = map.get(skinId.toLowerCase());
  if (!rec) return null;
  const key = effectKey.toLowerCase();
  if (kind === 'token') return rec.token?.get(key) || rec.op?.get(key) || null;
  return rec.op?.get(key) || null;
}
