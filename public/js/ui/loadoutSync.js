// Operator loadout + ownership + 自选编队 + 干员皮肤 state and server sync (DESIGN §16; 干员持有 — 0.2.0 补位; 自选编队 —
// 0.2.0 DIY; 干员皮肤 — docs/SKINS.md).
//
// `loadoutStore` holds the per-browser loadout (`entries`, persisted in localStorage through store.js savePref), the
// per-browser not-owned list of the 干员持有 tab (`notOwned`, likewise), the 自选编队 picks (`diy`, likewise; with
// `diyKitted` = the operators the server lets a DIY slot field, from every `welcome`) and the overlay's screen state
// (open / origin / tab / selection / filters). `installLoadoutSync()` / `installOwnershipSync()` / `installDiySync()` /
// `installSkinsSync()` / `installCardSync()` (called once by main.js) keep the server's copies current — one sync engine
// (installPrefSync), five settings (the fifth, room.card — the 名片干员 of ui/seatArt.js, any official period's operator
// since #877 —, is described at installCardSync): after every `welcome` (new or resumed
// session — the server keeps them on the session and on the seat, so joining a room needs no resend) and after every
// edit (debounced; a pending edit goes out at once when the overlay closes), they send `room.loadout { entries, ops }`
// (sanitised against the loaded data/chess.json: ui/loadoutModel.js sanitizeEntries — a stale entry is dropped, never
// the whole loadout; `ops` = the per-operator 潜能 / 练度 of 0.2.2, sanitizeOps against chess.json + backups.json), `room.ownership { notOwned }` (sent as stored: the server keeps the droppable chess and drops
// the rest, so no data is needed), `room.diy { picks }` (sent as stored, structurally clean: the server keeps the
// legal picks) and `room.skins { skins }` (ui/skins.js' own store; sent as stored, since an appearance lives in a
// cosmetic plugin's overlay and can only fail to resolve — and unlike the three above it is accepted in ANY phase, so a
// match takes it at once). Replies: RATE → retried later; WRONG_PHASE / ROOM_STARTED → the running match keeps what it
// took (the loadout locks when INFO_CHECK ends; the ownership and the 自选 picks never change during a match) — stored
// for the next match, not an error for the player; anything else is logged. `sync` / `ownSync` / `diySync` /
// `skinsSync` ∈ 'idle' | 'pending' | 'sending' | 'synced' | 'locked' | 'error' are mirrored into the store for the
// screen's status line.
// A room with gameplay plugins (DESIGN §32.6): data.js then shows the room's content set, so what goes out is checked
// against the room's data (its operators too); the stored settings keep every entry — one the room does not know is
// only left out of what is sent, never deleted. Whenever the room's content set arrives or goes (content.js contentSet)
// the three settings are sent again, and the 自选 picker's list (`diyKitted`) is the set's own (else welcome's).
// Official versions (DESIGN §35.23, M1): the loadout and the 干员持有 list are stored by operator (charId: `byChar`,
// `notOwnedChars` — every version reuses chess ids for other operators) and shown as views by the chess ids of the data
// on screen (`entries`, `notOwned`: refreshViews, rebuilt whenever that data changes — installSettingsViews); an edit is
// written back through the map of the view it was made on (setEntries / setNotOwned `base`). A v1 store is migrated
// through 第二期下半's chess.json (migrateSettings; nothing is sent before). The 自选 picks are the version's own
// (diyModel.js diyPrefKey). Every sync waits for the data the server checks against (canSendSettings): never while the
// page's content loads, in a room once the room's content is on the page, outside a room only on the server's default
// version (第二期下半's own files unless welcome.versions names another default);
// a room entered after the lobby could not send them sends them then (not at every room entry: the server keeps the
// session's copy, and the heavy-message budget is an edit's too).

import { createStore, loadPref, savePref, store } from '../store.js';
import { data, buildIndex } from '../data.js';
import { contentSet as appContentSet, pageVersion } from '../content.js';
import { LOADOUT_PREF, parseStored, parseStoredOps, parseStoredByChar, toStored, toStoredV1, sanitizeEntries, sanitizeOps, charKeyMap, entriesToChar,
  entriesView, rebaseByChar } from './loadoutModel.js';
import { cultivationCharIds, charPotentialChanges, loadoutOptions, operatorCharIds } from '../../../shared/protocol.js';
import { PHASE } from '../../../shared/constants.js';
import { POTENTIAL_DEFAULT, CULTIVATE_DEFAULT } from '../../../shared/potential.js';
import { ruleOption } from '../../../shared/plugins/rules.js';
import { OWNERSHIP_PREF, parseStoredOwnership, parseStoredOwnershipChars, toStoredOwnership, toStoredOwnershipV1, cleanIds, sanitizeNotOwned,
  notOwnedView, rebaseChars } from './ownershipModel.js';
import { parseStoredDiy, parseStoredDiyState, toStoredDiy, cleanPicks, sanitizeDiyPicks, diyPrefKey } from './diyModel.js';
import { DIY_CLEARED } from '../../../shared/diy.js';
import { skinsStore, SKINS_KEY, SKINS_SYNC_KEY, parseStoredSkins } from './skins.js';
import { cardStore, CARD_KEY, CARD_SYNC_KEY, cardOperators } from './seatArt.js';
import { CARD_ROSTER, parseCardRoster } from '../../../shared/cardRoster.js';
import { needsContent, serverDefaultVersion } from '../versions.js';
import { DEFAULT_VERSION, versionById } from '../../../shared/versions.js';
import { toast } from './toasts.js';
import { t, N_ } from '../../../shared/i18n.js';

export const SYNC_DEBOUNCE_MS = 500;
export const RETRY_MS = 1500;

const readPref = (key) => { try { return loadPref(key, null); } catch { return null; } };
const storedLoadout = readPref(LOADOUT_PREF);
const storedOwnership = readPref(OWNERSHIP_PREF);
/** A v1 store's choices / list (by 第二期下半's chess ids) — null when the store is v2 or empty (nothing to migrate). */
const legacyEntries = (() => { if (storedLoadout?.v === 2) return null; const e = parseStored(storedLoadout); return Object.keys(e).length ? e : null; })();
const legacyNotOwned = (() => { if (storedOwnership?.v === 2) return null; const l = parseStoredOwnership(storedOwnership); return l.length ? l : null; })();
function readStoredOps() {
  try { return parseStoredOps(storedLoadout); } catch { return {}; }
}
export function readStoredDiy(version = DEFAULT_VERSION) {
  const read = (v) => { try { return loadPref(diyPrefKey(v), null); } catch { return null; } };
  const picksOf = (raw) => { try { return parseStoredDiy(raw); } catch { return {}; } };
  const ownRaw = read(version);
  const own = picksOf(ownRaw);
  // 维护者 2026-11-18：「我清理掉了自选干员，但是为什么我一刷新他又出现了」。
  // 以前这里只看「本版有没有 picks」，空表就等于「没配过」→ 回退默认版本（第二期下半），
  // 于是清空后一刷新又回来了。现在以**本版那份设置是否存在**为准：配过（哪怕配成空）就不再回退。
  // 也只有这样，「在规程里清空」才真的持久（第一次清空时 setDiyPicks 会写下 { v, picks: {} }）。
  const v = versionById(version);
  if (!v || v.id === DEFAULT_VERSION) return own;
  if (ownRaw != null) return own;
  const base = picksOf(read(DEFAULT_VERSION));
  return base;
}

/**
 * Loadout + ownership + screen state (separate from the app store: it must survive room / match resets). By operator
 * (DESIGN §35.23): `byChar` / `notOwnedChars` are the stored settings (null while a v1 store waits for its migration);
 * `entries` / `notOwned` are their views by the chess ids of the data on screen (what the screens and the sync read);
 * `diy` is the picks of the version on screen (`diyVersion`).
 */
export const loadoutStore = createStore({
  entries: legacyEntries || {},
  byChar: legacyEntries ? null : parseStoredByChar(storedLoadout),
  ops: readStoredOps(), // 0.2.2 潜能 / 练度: { [charId]: { potential?, cultivate? } } ({} = every operator 潜能 6, 精英2 Lv.60)
  notOwned: legacyNotOwned || [], // 干员持有: base chess ids marked 未持有 (sorted; [] = every operator owned) — the view
  notOwnedChars: legacyNotOwned ? null : parseStoredOwnershipChars(storedOwnership),
  diy: readStoredDiy(), // 自选编队: { [slotBaseId]: { charId, skillIndex?, uniEquipId? } } ({} = every slot empty)
  diyVersion: DEFAULT_VERSION,
  diyKitted: null,     // the operators a DIY slot may field (welcome.diyKitted; null before the first welcome)
  open: false,
  from: null,          // 'lobby' | 'room' | 'briefing' | 'prep'
  tab: 'loadout',      // 'loadout' (干员调配) | 'ownership' (干员持有) | 'diy' (自选编队)
  sel: null,           // selected base chess id
  filters: { tier: null, prof: null, bond: null, query: '', changedOnly: false },
  sync: 'idle',
  ownSync: 'idle',
  diySync: 'idle',
});

// ---- by operator: views, migration (DESIGN §35.23) --------------------------------------------------------------------

/** The charKeyMap a view was built from (view object → map): an edit is written back through it. */
const viewMaps = new WeakMap();
/**
 * Views adopted from a `welcome` (`session.loadout` / `session.notOwned`): the entries object / not-owned array → the
 * content set (`welcome.loadoutCs` / `notOwnedCs`) whose chess ids it holds. A welcome view is **not** the canonical
 * by-operator setting: it may only be turned into `byChar` / `notOwnedChars` through the map of exactly that content
 * set (`shownContentCs`), never through 第二期下半's map. Re-keying an act3 room view with the act2 map is the
 * 2026-12-02 corruption (operator ids swapped, the cloud then refused the result).
 */
const adoptedViews = new WeakMap();
let shownMap = { raw: null, map: null };
/** charKeyMap of the chess on screen (data.js `chess` as downloaded), or null before it is loaded. */
export function shownCharMap() {
  const raw = data.getRaw('chess');
  if (!raw) return null;
  if (shownMap.raw !== raw) shownMap = { raw, map: charKeyMap([...buildIndex('chess', raw).values()]) };
  return shownMap.map;
}
/**
 * The content set the page's chess data belongs to: the room's / version's loaded set id, or the server's own files
 * (its vanilla cs, `store.content.vanilla`) — the same id `welcome.loadoutCs` / `notOwnedCs` names.
 * @returns {string|null}
 */
function shownContentCs() {
  try { const id = data.contentId(); if (id) return id; } catch { /* ignore */ }
  const s = store.get();
  return s && s.content && typeof s.content.vanilla === 'string' ? s.content.vanilla : null;
}
/** Whether an adopted welcome view names the chess ids of the data on screen (so `shownCharMap` is its map). */
function viewIsShown(cs) {
  return cs != null && shownContentCs() === cs;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Rebuild the views for the data on screen (`entries` / `notOwned` from byChar / notOwnedChars, `diy` from the version's
 * own key) — whenever the shown data changes (installSettingsViews) and before a send (the sync's prepare).
 * @param {{ target?: typeof loadoutStore }} [opts]
 */
export function refreshViews({ target = loadoutStore } = {}) {
  const s = target.get();
  const patch = {};
  const map = shownCharMap();
  /**
   * ★ 2026-12-01（维护者：「干员调配中的甄选干员、皮肤、技能模组变成默认了」）：
   *   `map` 是**当前屏幕上那份 chess.json** 的 charId↔chessId 映射，而它要等数据加载完才有。
   *   以前这里在 map 为 null 时**整段跳过**：`entries` / `notOwned` 保持 store 的初始值 `{}`，
   *   界面读到空表 → 每个干员都回落默认（技能 / 模组 / 潜能全按默认显示），
   *   看起来就是「设置丢了」。而 `installSettingsViews` 的订阅只在 `chess` / `config`
   *   **变化**时才重算 —— 若数据在这次订阅之前就已就绪，或者换了版本后 map 短暂为 null，
   *   视图就再也不会被重算，一直停在空表上。
   *
   *   两处一起修：
   *   ① 拿不到 map 时**保持已有视图不动**（不要用空表覆盖，也不要停在初始空表）；
   *   ② 数据一就绪就必定重算一次 —— 下面 installSettingsViews 里的 ready 轮询负责兜底，
   *      保证「换设备 / 换版本 / 数据晚到」这三种情况下最终都会算出正确视图。
   */
  if (map && s.byChar) {
    const view = entriesView(s.byChar, map);
    if (!same(view, s.entries)) patch.entries = view;
    viewMaps.set(patch.entries || s.entries, map);
  }
  if (map && s.notOwnedChars) {
    const view = notOwnedView(s.notOwnedChars, map);
    if (!same(view, s.notOwned)) patch.notOwned = view;
    viewMaps.set(patch.notOwned || s.notOwned, map);
  }
  const version = pageVersion();
  if (version !== s.diyVersion) { patch.diy = readStoredDiy(version); patch.diyVersion = version; }
  if (Object.keys(patch).length) target.set(patch);
}

/** 第二期下半's chess → charId (the v1 migration and a v1 import), fetched once directly — never through data.js, which may show another version. */
let defaultMapLoad = null;
let defaultMap = null;
/** @param {{ fetch?: typeof fetch }} [opts] @returns {Promise<{ toChar: Map<string, string>, toChess: Map<string, string> } | null>} */
export function loadDefaultCharMap({ fetch: doFetch = (...a) => globalThis.fetch(...a) } = {}) {
  if (defaultMap) return Promise.resolve(defaultMap);
  if (!defaultMapLoad) {
    defaultMapLoad = (async () => {
      try {
        const res = await doFetch('/data/chess.json', { cache: 'default' });
        if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : '???'}`);
        defaultMap = charKeyMap([...buildIndex('chess', await res.json()).values()]);
        return defaultMap;
      } catch (err) {
        console.warn('[loadout] 第二期下半 chess.json unavailable for the settings by operator', err?.message || err); // i18n-ignore (log)
        return null;
      } finally { defaultMapLoad = null; }
    })();
  }
  return defaultMapLoad;
}
/** The map loaded so far (null until loadDefaultCharMap resolved). */
export const defaultCharMap = () => defaultMap;

/**
 * The v1 copy a v2 store also carries for older builds (ui/loadoutModel.js toStored, ownershipModel.js toStoredOwnership):
 * the settings by 第二期下半's chess ids through its map when the page has it (loaded for the migration or a v1 import, or
 * the server's own files on screen), else the copy stored before (undefined when there is none).
 * @param {string} key @param {string} field @param {(map: { toChar: Map<string, string>, toChess: Map<string, string> }) => any} view
 */
function legacyCopy(key, field, view) {
  const map = defaultCharMap() || (appContentSet.get().kind == null ? shownCharMap() : null);
  if (map) return view(map);
  const prev = readPref(key);
  return prev && prev.v === 2 && prev[field] != null ? prev[field] : undefined;
}
const storeLoadout = (byChar, ops) => savePref(LOADOUT_PREF, toStored(byChar, ops, legacyCopy(LOADOUT_PREF, 'entries', (m) => entriesView(byChar, m))));
const storeOwnership = (chars) => savePref(OWNERSHIP_PREF, toStoredOwnership(chars, legacyCopy(OWNERSHIP_PREF, 'notOwned', (m) => notOwnedView(chars, m))));
/**
 * A v1 id that is its operator's own chess in 第二期下半 (toChess(toChar(id)) === id): two operators also have a hidden
 * droppable chess there (chess_char_5_18_a, chess_char_6_10_a — the visible ones of 第二期上半), and a mark on it, which
 * showed nothing before, must not become a mark on the visible chess of that operator.
 * @param {{ toChar: Map<string, string>, toChess: Map<string, string> }} map
 */
const ownChessOf = (map) => (id) => map.toChess.get(map.toChar.get(id)) === id;

let migration = null;
/**
 * Migrate a v1 store (chess ids of 第二期下半) to v2 by operator (see the header of ui/loadoutModel.js): resolves true
 * once both settings are by operator (at once when they are), false when 第二期下半's chess.json is unavailable (the v1
 * store stays; the next call tries again). Nothing is sent before it settles (the sync's prepare waits).
 * @param {{ fetch?: typeof fetch, target?: typeof loadoutStore }} [opts]
 */
export function migrateSettings({ fetch: doFetch, target = loadoutStore } = {}) {
  const s = target.get();
  if (s.byChar && s.notOwnedChars) return Promise.resolve(true);
  if (migration) return migration;
  migration = (async () => {
    try {
      // 第二期下半's map is fetched only for a real v1 store — a welcome view never waits for (nor uses) it.
      let defMap;
      const needDefault = () => {
        if (!defMap) defMap = loadDefaultCharMap(doFetch ? { fetch: doFetch } : {});
        return defMap;
      };
      const cur = target.get();
      const patch = {};
      if (!cur.byChar) {
        const viewCs = adoptedViews.get(cur.entries);
        if (viewCs !== undefined) {
          // ★ welcome 的会话视图：只按**它自己那个内容集**的映射还原（就是屏幕上这份数据时才是它的映射）。
          //   屏幕上不是它时，宁可留着等（换设备后云端/房间数据到了再还原），也绝不用第二期下半的映射去猜。
          const map = viewIsShown(viewCs) ? shownCharMap() : null;
          if (map) {
            patch.byChar = entriesToChar(cur.entries, (id) => map.toChar.get(id), ownChessOf(map));
            adoptedViews.delete(cur.entries);
          }
        } else {
          const map = await needDefault();
          if (!map) return false;
          patch.byChar = entriesToChar(cur.entries, (id) => map.toChar.get(id), ownChessOf(map));
        }
      }
      if (!cur.notOwnedChars) {
        const viewCs = adoptedViews.get(cur.notOwned);
        if (viewCs !== undefined) {
          const map = viewIsShown(viewCs) ? shownCharMap() : null;
          if (map) {
            patch.notOwnedChars = cleanIds(cur.notOwned.filter(ownChessOf(map)).map((id) => map.toChar.get(id)).filter(Boolean));
            adoptedViews.delete(cur.notOwned);
          }
        } else {
          const map = await needDefault();
          if (!map) return false;
          patch.notOwnedChars = cleanIds(cur.notOwned.filter(ownChessOf(map)).map((id) => map.toChar.get(id)).filter(Boolean));
        }
      }
      if (Object.keys(patch).length) {
        if (patch.byChar !== undefined) storeLoadout(patch.byChar, cur.ops);
        if (patch.notOwnedChars !== undefined) storeOwnership(patch.notOwnedChars);
        target.set(patch);
        if (target === loadoutStore) refreshViews({ target });
      }
      return true;
    } finally { migration = null; }
  })();
  return migration;
}

/**
 * Keep the views in step with the data on screen (main.js, once): every change of the chess or the config data (a
 * version set, a gameplay plugin room's set, the server's files again). Returns the uninstall.
 */
export function installSettingsViews() {
  const off = data.subscribe((name) => { if (name === 'chess' || name === 'config') refreshViews(); });
  void migrateSettings();
  refreshViews();
  /**
   * ★ 2026-12-01（维护者：「干员调配中的甄选干员、皮肤、技能模组变成默认了」）：
   *   视图依赖「屏幕上那份 chess 数据」，而它可能**晚于**这里的订阅才就绪（首屏 / 换版本 / 换到别的
   *   内容集）。订阅只对「之后的 `chess` 变化」生效，赶不上「订阅前就已存在、但 `getRaw` 当时还是空」
   *   这种情况 —— 那一次 `refreshViews()` 算不出 `entries`，界面就会一直停在空表（显示默认值）。
   *   这里补一个轻量轮询：直到 chess 数据真的就绪并成功算出一次视图为止。
   *   只跑一次、成功后立刻停，不是常驻定时器；`getRaw` 是内存读，代价可忽略。
   */
  let tries = 0;
  const readyTick = () => {
    tries += 1;
    if (shownCharMap()) { refreshViews(); return; }        // 数据到了：算一次并收工
    if (tries >= 60) return;                               // 约 30 秒还拿不到就不再轮询（避免常驻）
    setTimeout(readyTick, 500);
  };
  if (!shownCharMap()) setTimeout(readyTick, 500);
  return off;
}

/** The charId of a chess id: the view's map, else `lookup` (a caller's chess lookup), else the data on screen. */
function charOfFor(map, lookup) {
  return (id) => map?.toChar?.get(id) ?? (lookup ? lookup(id)?.charId : null) ?? data.lookupRaw('chess', id)?.charId ?? null;
}

function persistLoadout(s) {
  if (s.byChar) { storeLoadout(s.byChar, s.ops); return; }
  // A welcome view is never a v1 store: writing it back (and later re-keying it through 第二期下半's map) is exactly
  // the 2026-12-02 corruption. It is persisted only once it has been converted to by-operator for the data on screen.
  if (adoptedViews.has(s.entries)) return;
  savePref(LOADOUT_PREF, toStoredV1(s.entries, s.ops));
}

/**
 * Replace the stored entries (persisted at once with the settings; the sync picks the change up). `next` is keyed by the
 * chess ids of the view it was edited from (`base`, the current view by default): written back by operator through
 * that view's map — an edit of a view that is no longer on screen (the data changed meanwhile) is re-based, never
 * filed under another version's operator. `lookup`: a chess lookup for ids the map lacks (an import).
 * @param {Record<string, any>} entries @param {{ base?: Record<string, any>, lookup?: (id: string) => any }} [opts]
 */
export function setEntries(entries, { base, lookup } = {}) {
  const next = entries && typeof entries === 'object' ? entries : {};
  const s = loadoutStore.get();
  const from = base || s.entries;
  if (!s.byChar) {
    const viewCs = adoptedViews.get(from);
    if (viewCs !== undefined) {
      // ★ welcome 的会话视图：只能经**显示这份数据时**的映射变成按干员的设置；不是它时绝不落盘（更不写成 v1）。
      const map = viewIsShown(viewCs) ? shownCharMap() : null;
      if (!map) { adoptedViews.set(next, viewCs); loadoutStore.set({ entries: next }); return; }
      const baseByChar = entriesToChar(from, (id) => map.toChar.get(id), ownChessOf(map));
      adoptedViews.delete(from);
      const byChar = rebaseByChar(baseByChar, from, next, charOfFor(map, lookup));
      storeLoadout(byChar, s.ops);
      if (from === s.entries) viewMaps.set(next, map);
      loadoutStore.set({ entries: next, byChar });
      return;
    }
    // a v1 store still waiting for its migration: by chess id, as before
    savePref(LOADOUT_PREF, toStoredV1(next, s.ops));
    loadoutStore.set({ entries: next });
    return;
  }
  const map = viewMaps.get(from) || (from === s.entries ? shownCharMap() : null);
  const byChar = rebaseByChar(s.byChar, from, next, charOfFor(map, lookup));
  storeLoadout(byChar, s.ops);
  if (from === s.entries) {
    if (map) viewMaps.set(next, map);
    loadoutStore.set({ entries: next, byChar });
  } else {
    loadoutStore.set({ byChar });
    refreshViews();
  }
}

/** Replace the stored per-operator 潜能 / 练度 (0.2.2; persisted at once with the entries; the sync picks it up). */
export function setOpsMap(ops) {
  const next = ops && typeof ops === 'object' ? ops : {};
  persistLoadout({ ...loadoutStore.get(), ops: next });
  loadoutStore.set({ ops: next });
}

/**
 * The choices by operator of an import as entries of the view on screen (DESIGN §35.23): a v2 payload's `byChar`
 * through the shown data's map, a v1 payload's `entries` (第二期下半's chess ids) through 第二期下半's map — loaded by
 * openLoadout; until then (and on the server's own files, where the ids are the same) as they are.
 * @param {{ entries?: Record<string, any>, byChar?: Record<string, any> }} parsed ui/loadoutModel.js parseImport's result
 * @param {string} [version] the version on screen (content.js pageVersion; tests give it)
 */
export function importedEntries(parsed, version = pageVersion()) {
  const map = shownCharMap();
  if (parsed?.byChar) return map ? entriesView(parsed.byChar, map) : {};
  const entries = parsed?.entries || {};
  const def = defaultCharMap();
  if (!map || !def || version === DEFAULT_VERSION) return entries;
  return entriesView(entriesToChar(entries, (id) => def.toChar.get(id), ownChessOf(def)), map);
}

/** Like importedEntries for a 干员持有 import: chess ids of the view on screen. @param {{ notOwned?: string[], notOwnedChars?: string[] }} parsed */
export function importedNotOwned(parsed) {
  const map = shownCharMap();
  if (parsed?.notOwnedChars) return map ? notOwnedView(parsed.notOwnedChars, map) : [];
  const def = defaultCharMap();
  // a v1 list's hidden chess (see ownChessOf) is dropped, here too on 第二期下半: setNotOwned would file it under the operator
  const list = (parsed?.notOwned || []).filter((id) => !def || !def.toChar.has(id) || ownChessOf(def)(id));
  if (!map || !def || pageVersion() === DEFAULT_VERSION) return list;
  return notOwnedView(list.map((id) => def.toChar.get(id)).filter(Boolean), map);
}

/**
 * Apply a parsed entry map (an imported preset). Sanitised against the loaded data first, then persisted and synced
 * like any ordinary edit — so a preset from another build never sends the server an entry it would refuse. An import
 * that keeps nothing (every chess unknown, or every choice already the default) changes NOTHING: wiping the current
 * loadout over it would be a loss the player never asked for.
 * With `ops` (an import that carries the per-operator 潜能 / 练度, 0.2.2: `isOperator` from the loaded data) those are
 * sanitised and replace the current ones as well; without, the current ones stay.
 * @param {Record<string, any>} entries `parseImport(...).entries` (chess ids of the data on screen: importedEntries)
 * @param {(id: string) => any} lookup chess lookup
 * @param {{ ops?: Record<string, any>|null, isOperator?: (charId: string) => boolean }} [o]
 * @returns {{ applied: number, dropped: number, ops?: number }} entries kept / entries (and settings) not imported / settings
 *   kept (only with `ops`)
 */
export function applyLoadoutEntries(entries, lookup, { ops = null, isOperator = null } = {}) {
  const asked = Object.keys(entries || {}).length;
  const clean = sanitizeEntries(entries, lookup);
  const applied = Object.keys(clean).length;
  const cleanOps = ops && isOperator ? sanitizeOps(ops, isOperator) : null;
  const nOps = cleanOps ? Object.keys(cleanOps).length : 0;
  const askedOps = ops ? Object.keys(ops).length : 0;
  if (applied || nOps) {
    if (cleanOps) loadoutStore.set({ ops: cleanOps });
    setEntries(applied ? clean : loadoutStore.get().entries, { lookup });
  }
  const dropped = Math.max(0, asked - applied) + Math.max(0, askedOps - nOps);
  return cleanOps ? { applied, dropped, ops: nOps } : { applied, dropped };
}

/**
 * Replace the stored not-owned list (干员持有; persisted at once, the sync picks the change up) — chess ids of the view
 * it was edited from (`base`), written back by operator like setEntries.
 * @param {string[]} list @param {{ base?: string[], lookup?: (id: string) => any }} [opts]
 */
export function setNotOwned(list, { base, lookup } = {}) {
  const next = cleanIds(list);
  const s = loadoutStore.get();
  const from = base || s.notOwned;
  if (!s.notOwnedChars) {
    const viewCs = adoptedViews.get(from);
    if (viewCs !== undefined) {
      const map = viewIsShown(viewCs) ? shownCharMap() : null;
      if (!map) { adoptedViews.set(next, viewCs); loadoutStore.set({ notOwned: next }); return; }
      const baseChars = cleanIds(from.filter(ownChessOf(map)).map((id) => map.toChar.get(id)).filter(Boolean));
      adoptedViews.delete(from);
      const chars = rebaseChars(baseChars, from, next, charOfFor(map, lookup));
      storeOwnership(chars);
      if (from === s.notOwned) viewMaps.set(next, map);
      loadoutStore.set({ notOwned: next, notOwnedChars: chars });
      return;
    }
    savePref(OWNERSHIP_PREF, toStoredOwnershipV1(next));
    loadoutStore.set({ notOwned: next });
    return;
  }
  const map = viewMaps.get(from) || (from === s.notOwned ? shownCharMap() : null);
  const chars = rebaseChars(s.notOwnedChars, from, next, charOfFor(map, lookup));
  storeOwnership(chars);
  if (from === s.notOwned) {
    if (map) viewMaps.set(next, map);
    loadoutStore.set({ notOwned: next, notOwnedChars: chars });
  } else {
    loadoutStore.set({ notOwnedChars: chars });
    refreshViews();
  }
}

/**
 * Apply an imported not-owned list (chess ids of the data on screen: importedNotOwned), sanitised against the loaded
 * data (droppable chess only), persisted and synced like an edit. An empty list is a valid import (= every operator owned).
 * @param {string[]} list @param {(id: string) => any} lookup chess lookup
 * @returns {{ applied: number, dropped: number }}
 */
export function applyOwnershipImport(list, lookup) {
  const asked = cleanIds(list).length;
  const clean = sanitizeNotOwned(list, lookup);
  setNotOwned(clean, { lookup });
  return { applied: clean.length, dropped: Math.max(0, asked - clean.length) };
}

/**
 * Replace the stored 自选编队 picks of the version on screen (its own key: diyModel.js diyPrefKey; the sync picks the change up).
 *
 * ★ 2026-11-18（维护者：「规程里明明没设自选，却还显示自选 1」）：
 *   非默认版本的自选是「本版没配就回退默认版本、两边都有则逐槽合并」的（readStoredDiy 与
 *   shared/diy.js:pickDiyFor 同口径）。于是**在本版清空一个槽位会回退成默认版本的值** ——
 *   玩家在规程里点了清空，徽章还是 1，因为那份来自第二期下半。
 *   shared/diy.js 的注释里已经写明「要彻底清空，把默认版本那一格也清掉」，这里把它**自动做掉**：
 *   清空某个槽位时，如果默认版本那一格与它相同，就把默认版本那格也删掉，再各自保存。
 *   不是「没设过」而是「设成空」的区分需要墓碑字段，那要改协议；先按服务端文档的口径处理。
 */
export function setDiyPicks(picks) {
  const next = cleanPicks(picks);
  const s = loadoutStore.get();
  const version = s.diyVersion;
  const prev = s.diy || {};
  try {
    const ownKey = diyPrefKey(version);
    // ★ 墓碑（维护者 2026-11-18）：把「这次被清空」的槽位累计进本版的 cleared，一起存下来并随 room.diy 上报。
    //   没有它，「清空」与「从没设过」不可区分 —— 服务端/客户端都会回退成第二期下半那一份，
    //   玩家只能把第二期下半也删掉才正常（维护者实测）。
    const prevState = (() => { try { return parseStoredDiyState(loadPref(ownKey, null)); } catch { return { picks: {}, cleared: [] }; } })();
    const cleared = new Set(prevState.cleared);
    for (const slotId of Object.keys(prev)) if (!next[slotId]) cleared.add(slotId);
    for (const slotId of Object.keys(next)) cleared.delete(slotId);   // 重新填上 = 不再是墓碑
    savePref(ownKey, toStoredDiy(next, [...cleared]));
    // 兼容旧客户端：被清掉且与默认版本**同一份**的槽位，也顺手把默认版本那格删掉。
    if (versionById(version) && versionById(version).id !== DEFAULT_VERSION) {
      const baseKey = diyPrefKey(DEFAULT_VERSION);
      if (baseKey !== ownKey) {
        const base = (() => { try { return parseStoredDiy(loadPref(baseKey, null)); } catch { return {}; } })();
        let touched = false;
        for (const slotId of Object.keys(prev)) {
          if (next[slotId]) continue;                       // 这个槽位没被清空
          if (!base[slotId]) continue;                      // 默认版本本来就没有
          if (JSON.stringify(base[slotId]) !== JSON.stringify(prev[slotId])) continue; // 不是同一份
          delete base[slotId];
          touched = true;
        }
        if (touched) savePref(baseKey, toStoredDiy(base));
      }
    }
  } catch { /* private mode: the session keeps it */ }
  loadoutStore.set({ diy: next });
}

/** 本版设置里记下的墓碑（随 room.diy 上报，`picks[DIY_CLEARED]`）。 */
export function readDiyCleared(version = loadoutStore.get().diyVersion) {
  try { return parseStoredDiyState(loadPref(diyPrefKey(version), null)).cleared; } catch { return []; }
}

/**
 * Apply an imported roster (parseDiyImport(...).picks), sanitised against the loaded data and the kit list (the picks
 * the server would keep), persisted and synced like an edit. An empty roster is a valid import (= every slot empty).
 * @param {Record<string, any>} picks @param {any} data `{ chess, backups }` @param {Iterable<string>|null} kitted
 * @returns {{ applied: number, dropped: number }}
 */
export function applyDiyImport(picks, data, kitted) {
  const asked = Object.keys(cleanPicks(picks)).length;
  const clean = sanitizeDiyPicks(picks, data, kitted);
  setDiyPicks(clean);
  const applied = Object.keys(clean).length;
  return { applied, dropped: Math.max(0, asked - applied) };
}

/**
 * Open the 干员调配 overlay. @param {'lobby'|'room'|'briefing'|'prep'} from @param {string|null} [sel]
 * @param {'loadout'|'ownership'|'diy'|null} [tab] the tab to show (default: the last one)
 */
export function openLoadout(from = 'lobby', sel = null, tab = null) {
  data.load('chess');
  data.load('bonds');
  data.load('assets');
  data.load('local');
  data.load('backups');
  data.load('effects'); // 0.2.2: the 练度 multipliers of the 局内数值 (effects.json CHAR_MAP)
  data.load('garrisons'); // the 特质 at the top of the detail (PR #301)
  void loadDefaultCharMap(); // a v1 导入 (第二期下半's chess ids) maps through it (DESIGN §35.23)
  loadoutStore.set({ open: true, from, ...(sel ? { sel } : {}), ...(from === 'prep' ? { tab: 'loadout', sync: 'idle' } : {}), ...(tab === 'loadout' || tab === 'ownership' || tab === 'diy' ? { tab } : {}) });
}
export const closeLoadout = () => loadoutStore.set({ open: false });

/**
 * Whether the page may send its settings now (DESIGN §35.23; the server checks them against the data of the room, or
 * outside a room against the server's default version's — lobby.js dataFor / csOf: 第二期下半's own files unless
 * welcome.versions names another default): never while the page's content is loading; in a room once the room's content
 * is on the page (its version or plugin set checked, or a room of the server's own files showing them); outside a room
 * only while the page shows the server's default version (its own files, or that version's checked set).
 * @param {{ store?: typeof store, content?: typeof appContentSet, contentId?: () => string|null }} [deps]
 */
export function canSendSettings({ store: app = store, content = appContentSet, contentId = () => data.contentId() } = {}) {
  const c = content?.get?.();
  if (c && c.status === 'loading') return false;
  const room = app?.get?.()?.room;
  if (room && needsContent(room)) return !!c && c.status === 'ready' && c.cs === room.content?.cs && contentId() === c.cs;
  if (!room) {
    // A server whose default is another version checks outside-room settings against that version's data.
    const s = app?.get?.();
    const def = serverDefaultVersion(s);
    if (def !== DEFAULT_VERSION) {
      const entry = Array.isArray(s?.versions) ? s.versions.find((e) => e.id === def) : null;
      return !!c && !!entry && c.status === 'ready' && c.kind === 'version' && c.version === def && c.cs === entry.cs && contentId() === c.cs;
    }
  }
  return contentId() == null;
}

/**
 * One setting kept in sync with the server (see the header): `key` = the store field (or a list of them: the loadout's
 * `entries` and `ops`), `stateKey` = its sync state field, `msgType` / `field` = the C2S message (`field` null: the payload
 * is the message body), `prepare()` → the payload to send (may await data; null = the data is missing: nothing is sent,
 * state 'error'), `lockedText` = what a refused edit tells the player. `seatBound` (default true): the server keeps the
 * setting per room data — it checks it against the room's content and drops it on a version switch —, so a content
 * change sends it again; false (skins, the card: their payload follows the data on screen — the skins filtered to its
 * operators, the card '' when it lacks the operator — so it changes whenever what the server keeps would) sends it on a
 * content change only when the payload changed (a version switch or a room's arrival then spends no heavy-message budget
 * on them).
 */
function installPrefSync({ net, timers, target, notify, key, stateKey, msgType, field, prepare, lockedText, tag, content = appContentSet, gate = null, hold = null, extra = null, app = store, seatBound = true }) {
  const T = timers || { setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms), clearTimeout: (id) => globalThis.clearTimeout(id) };
  // (`lockedText` is a msgid: the toast is translated when it shows — docs/I18N.md)
  const tell = notify || ((text) => toast(t(text), 'warn'));
  let timer = null;
  let seq = 0;            // requests sent (the reply of an older one never overrides a newer one's state)
  let revision = 0;       // edits and welcome invalidate a preparation still awaiting game data (GitHub #540)
  let pendingJson = null; // JSON of the newest request still awaiting its reply
  let lastSent = null;    // JSON of the last payload the server accepted (on this session)
  let edited = false;     // an edit is waiting to be sent (a lock refusal is then worth telling the player)
  let disposed = false;
  let gated = false;      // the last send waited for the data the server checks against (canSendSettings)

  const setState = (sync) => { if (target.get()[stateKey] !== sync) target.set({ [stateKey]: sync }); };

  const schedule = (ms = SYNC_DEBOUNCE_MS) => {
    if (disposed) return;
    T.clearTimeout(timer);
    setState('pending');
    timer = T.setTimeout(() => { timer = null; void flush(); }, ms);
  };

  // Review fix: a send is never held back behind one still in flight. The socket is ordered and the server applies
  // the frames in order, so the newest payload always wins; holding the edit until the previous reply arrived let a
  // click right after closing the overlay (准备就绪 → INFO_CHECK ends) overtake it, and the edit silently missed the match.
  async function flush() {
    if (disposed) return;
    if (net.status !== 'online') { setState('idle'); return; } // the next welcome resends
    // the data the server checks against is not on the page (yet): the content's arrival sends it (DESIGN §35.23)
    if (!(gate || canSendSettings)({ store: app, content })) { gated = true; setState('idle'); return; }
    gated = false;
    // a welcome view whose content set is not the data on screen: it cannot be checked against this data, so never
    // send it (that would file another version's chess ids under this one). Held until its own content arrives.
    if (hold && hold()) { gated = true; setState('idle'); return; }
    const preparing = revision;
    // ★ 本服 2026-11-01：这一次推送是不是玩家自己改出来的。`edited` 只在 store **真的变了**时置 true
    // （下面 subscribe 的 `s[k] !== prev[k]`）——welcome 重新握手、内容集变化、RATE 重试这些重发都不是编辑。
    // 用它把「玩家主动取消掉最后一个皮肤」和「本地被清空、一个都没有」区分开：前者要推（否则云端清不掉），
    // 后者不推（否则清一次浏览器数据就把云端覆盖成空，2026-11-01 的 skins 事故）。
    const fromEdit = edited;
    try {
      const payload = await prepare(fromEdit);
      // a newer edit or welcome happened while prepare awaited chess/backups: do not send, and do not touch the
      // sync state that newer flush owns (an older skill must not overwrite a restore-defaults)
      if (disposed || preparing !== revision) return;
      // never sanitise against missing data: every entry would be dropped and the server's copy cleared
      if (payload == null) { setState('error'); return; }
      const json = JSON.stringify(payload);
      if (json === pendingJson) return; // the same content is already on its way
      if (json === lastSent && pendingJson == null) { edited = false; setState('synced'); return; }
      const my = ++seq;
      const wasEdit = edited;
      edited = false;
      pendingJson = json;
      setState('sending');
      try {
        await net.request(msgType, field ? { [field]: payload, ...(extra ? extra() : {}) } : payload);
        if (my !== seq) return;
        pendingJson = null;
        lastSent = json;
        setState('synced');
      } catch (err) {
        if (my !== seq) return;
        pendingJson = null;
        const code = err && err.code;
        if (code === 'WRONG_PHASE' || code === 'ROOM_STARTED') {
          // the server stored it for the next match; the running one keeps what it took
          lastSent = json;
          setState('locked');
          if (wasEdit && lockedText) tell(lockedText);
        } else if (code === 'RATE' || code === 'TIMEOUT' || code === 'OFFLINE') { edited = edited || wasEdit; schedule(RETRY_MS); }
        else { console.warn(`[${tag}] ${msgType} refused`, code, err && err.detail); setState('error'); }
      }
    } catch (e) {
      if (disposed || preparing !== revision) return;
      console.warn(`[${tag}] sync failed`, e);
      setState('error');
    }
  }

  /**
   * ★ 2026-12-02（玩家：换到另一台已登录的设备，打开物资调配处看到的还是本机配置）：
   *   服务端把本账号已保存的设置随 welcome 下发（server/net.js）。
   *   这里把它采用到本地 store —— 这是跨设备同步此前缺的「拉取」那一半
   *   （installPrefSync 过去只做「编辑 → 推送」）。
   *   只采用服务端确实带了值的那几项；采用后**不立刻反推回服务端**，
   *   避免「刚拉下来又推上去」的无谓流量。
   * @param {any} msg @returns {boolean} 是否采用了任何一项
   */
  function __spAdoptFromWelcome(msg) {
    if (!msg || typeof msg !== 'object') return false;
    // msgType → [welcome 上的字段名, store 键, 规整函数]（字段名以 shared/protocol.js 为准）
    const MAP = {
      'room.loadout': [['loadout', 'entries', (v) => (v && typeof v === 'object' ? v : {})], ['ops', 'ops', (v) => (v && typeof v === 'object' ? v : {})]],
      'room.ownership': [['notOwned', 'notOwned', (v) => (Array.isArray(v) ? v : [])]],
      'room.diy': [['picks', 'diy', (v) => (v && typeof v === 'object' ? v : {})]],
      'room.card': [['card', null, (v) => v]],
      'room.skins': [['skins', 'skins', (v) => (v && typeof v === 'object' ? v : {})]],
    };
    const specs = MAP[msgType] || [];
    let adopted = false;
    /**
     * ★ 2026-12-03（玩家 12：保存的干员调配设置被还原）：
     *   welcome 带的是**这一局 / 这一内容版本的视图**（session.loadout 是按棋盘 id 的那份），
     *   不是账号按干员保存的设置（`byChar`）。以前这里无条件 `byChar = null`，于是下一次
     *   持久化就把这份缩减后的视图当成整份设置写回（v1），再经 migrateSettings 用
     *   「第二期下半」的 chess 映射重建 —— 跨版本（规程 / 深渊回响）的棋盘 id 会串到别的
     *   干员上、条目也会变少，服务端 `/api/prefs/loadout` 的 mass_removal_guard 于是 409，
     *   而客户端 409 处理又把云端旧值写回 localStorage —— 玩家看到的就是「被还原」。
     *   已经有一份按干员的设置（来自 localStorage / 账号云端 pullPrefs）时，它是权威：
     *   welcome 的视图不采用，`entries` 由 refreshViews 从 byChar 重算。
     */
    const hasCanonicalByChar = () => {
      const byChar = target.get().byChar;
      return !!byChar && Object.keys(byChar).length > 0;
    };
    for (const [field2, storeKey, clean] of specs) {
      const v = msg[field2];
      if (v === undefined || v === null) continue;
      // card 的 welcome 字段叫 card、store 键是 CARD_KEY（= 'card'）
      const k = storeKey || field2;
      if (k === 'entries' && hasCanonicalByChar()) continue; // 权威设置优先，别用会话视图覆盖
      const patch = {};
      const value = clean(v);
      patch[k] = value;
      if (k === 'entries') {
        patch.byChar = null;                             // 只有没有权威设置时，才用服务端视图重建
        // ★ 记下这份视图是按**哪个内容集**的棋盘 id 存的：只有屏幕上就是那个内容集时，
        //   才能用它的映射还原成 byChar；否则保持视图、推迟，绝不用默认版本的映射去猜。
        adoptedViews.set(value, typeof msg.loadoutCs === 'string' ? msg.loadoutCs : null);
      }
      if (k === 'notOwned') {
        patch.notOwnedChars = null;
        adoptedViews.set(value, typeof msg.notOwnedCs === 'string' ? msg.notOwnedCs : null);
      }
      target.set(patch);
      adopted = true;
    }
    return adopted;
  }

  const offWelcome = net.on('welcome', (msg) => {
    const adopted = __spAdoptFromWelcome(msg);
    revision++; lastSent = null; pendingJson = null; seq++;
    // 刚采用了服务端的值：本地已等于云端，这一轮不推送
    if (adopted) { edited = false; setState('synced'); return; }
    schedule(50);
  });
  const keys = Array.isArray(key) ? key : [key];
  const offStore = target.subscribe((s, prev) => {
    if (keys.some((k) => s[k] !== prev[k])) { revision++; edited = true; schedule(); }
    // closing the overlay sends a pending edit at once (review fix): the player's next click — 准备就绪 in the solo
    // briefing, 开始模拟 in the room — must not overtake the debounced message (the match locks its loadout when
    // INFO_CHECK ends, so a late edit would silently only apply to the next match). Same socket ⇒ ordered.
    if (prev.open && !s.open && timer != null) { T.clearTimeout(timer); timer = null; void flush(); }
  });
  // a match leaving INFO_CHECK locks the loadout; a new match (the room back in LOBBY / a new INFO_CHECK) accepts it again
  const offRoom = net.on('room.state', (msg) => { if (msg && !msg.inMatch && target.get()[stateKey] === 'locked') { lastSent = null; schedule(); } });
  // entering a room (DESIGN §35.23) after the lobby could not send them (another version on screen there): sent now.
  // (A room of another version sends them once its content arrives — below —; otherwise the server keeps the session's
  // copy, and five settings sent at every room entry would spend the server's heavy-message budget an edit needs.)
  let roomCode = app?.get?.()?.room?.code ?? null;
  const offApp = app?.subscribe ? app.subscribe((s) => {
    const code = s?.room?.code ?? null;
    if (code === roomCode) return;
    roomCode = code;
    // at once, not debounced: 开始模拟 right after the room appears must not overtake it (same socket ⇒ ordered)
    if (code && (gated || timer != null || (seatBound && s?.room?.content?.vanilla === false))) { revision++; lastSent = null; T.clearTimeout(timer); timer = null; void flush(); }
  }) : null;
  // the room's content set arrived or went (DESIGN §32.6): sent again, checked against the data the room plays now (a
  // setting that is not seat-bound only when its payload changed: `seatBound`)
  let contentKey = content ? `${content.get().cs}|${content.get().status}` : '';
  const offContent = content ? content.subscribe((c) => {
    const k = `${c.cs}|${c.status}`;
    if (k === contentKey) return;
    contentKey = k;
    if (c.status === 'ready' || c.status === 'idle') { revision++; if (seatBound) lastSent = null; schedule(50); }
  }) : null;

  return {
    flush,
    dispose() {
      disposed = true;
      T.clearTimeout(timer);
      offWelcome?.();
      offStore?.();
      offRoom?.();
      offApp?.();
      offContent?.();
    },
  };
}

/**
 * Wire the loadout sync once. Dependencies are injectable for tests.
 * @param {{ net: any, getChessReady?: () => Promise<any>, lookupChess?: (id: string) => any,
 *   timers?: { setTimeout: Function, clearTimeout: Function }, target?: ReturnType<typeof createStore> }} deps
 * @returns {{ flush: () => Promise<void>, dispose: () => void }}
 */
export function installLoadoutSync({ net, getChessReady, getBackupsReady, lookupChess, operatorIds, timers, target = loadoutStore, notify, matchState = () => store.get(),
  content = appContentSet, app = store, gate = null } = {}) {
  const ready = getChessReady || (() => data.load('chess'));
  const readyBackups = getBackupsReady || (() => data.load('backups'));
  const lookup = lookupChess || ((id) => data.lookup('chess', id));
  // the operators a 潜能 / 练度 may name (shared/protocol.js cultivationCharIds: the roster + the 自选 owned pool)
  const opIds = operatorIds || (() => cultivationCharIds(data.get('chess'), data.get('backups')));
  return installPrefSync({
    net, timers, target, notify, content, app, gate, key: ['entries', 'ops'], stateKey: 'sync', msgType: 'room.loadout', field: null, tag: 'loadout',
    lockedText: N_('本局的干员调配已锁定，修改将在下一局生效'),
    // a welcome view is only sendable once the page shows the content set whose chess ids it holds (the check above)
    hold: () => {
      if (target !== loadoutStore) return false;
      const cs = adoptedViews.get(target.get().entries);
      return cs !== undefined && !viewIsShown(cs);
    },
    async prepare() {
      // by operator (DESIGN §35.23): a v1 store migrates first; the view is rebuilt for the data on screen
      if (target === loadoutStore) { await migrateSettings(); await ready(); refreshViews(); }
      // a v1 store that could not migrate holds 第二期下半's chess ids: never sent against another version's data
      const unmapped = target === loadoutStore && !target.get().byChar && pageVersion() !== DEFAULT_VERSION;
      const current = unmapped ? {} : target.get().entries;
      const ops = target.get().ops;
      const state = matchState();
      const prep = state.match?.public?.phase === PHASE.PREP && ruleOption(state.room?.content?.rules, 'prepLoadout') === 'prep';
      const live = prep ? state.match?.private : null;
      const hasOps = (!!ops && Object.keys(ops).length > 0) || !!Object.keys(live?.ops || {}).length;
      // an empty loadout needs no data (nothing to sanitise): a player who never opened 干员调配 does not download
      // chess.json in the lobby just for this
      if ((!current || Object.keys(current).length === 0) && !Object.keys(live?.loadout || {}).length && !hasOps) return { entries: {}, ops: {} };
      const loaded = await ready();
      if (loaded == null) return null;
      const entries = sanitizeEntries(current, lookup);
      // A prep submission merges by name. Send explicit defaults for removed choices so restoring defaults works.
      if (live) for (const id of Object.keys(live.loadout || {})) {
        if (Object.hasOwn(entries, id)) continue;
        const base = lookup(id);
        if (!base) continue;
        const opt = loadoutOptions(base, base.goldenId ? lookup(base.goldenId) : null);
        entries[id] = { skill: opt.defaultSkill, ...(typeof opt.defaultModule === 'string' ? { module: opt.defaultModule } : {}) };
      }
      if (!hasOps) return { entries, ops: {} };
      if ((await readyBackups()) == null) return null;
      const ids = opIds();
      const cleanOps = sanitizeOps(target.get().ops, (id) => ids.has(id), (id) => charPotentialChanges({ chess: data.get('chess'), backups: data.get('backups') }, id));
      if (live) for (const id of Object.keys(live.ops || {})) if (ids.has(id) && !Object.hasOwn(cleanOps, id)) cleanOps[id] = { potential: POTENTIAL_DEFAULT, cultivate: CULTIVATE_DEFAULT };
      return { entries, ops: cleanOps };
    },
  });
}

/**
 * Wire the 干员持有 sync once (0.2.0 补位): `room.ownership { notOwned }` after every welcome and edit. The list goes as
 * stored (structurally clean); the server keeps its droppable chess. During a match the server stores it for the next
 * one (ROOM_STARTED → 'locked'): the setting is out of match.
 * @param {{ net: any, timers?: { setTimeout: Function, clearTimeout: Function }, target?: ReturnType<typeof createStore>,
 *   notify?: (text: string) => void }} deps
 */
export function installOwnershipSync({ net, timers, target = loadoutStore, notify, content = appContentSet, app = store, gate = null } = {}) {
  return installPrefSync({
    net, timers, target, notify, content, app, gate, key: 'notOwned', stateKey: 'ownSync', msgType: 'room.ownership', field: 'notOwned', tag: 'ownership',
    lockedText: N_('干员持有是局外设置，修改将在下一局生效'),
    // a welcome's not-owned list is only sendable once the page shows the content set whose chess ids it holds
    hold: () => {
      if (target !== loadoutStore) return false;
      const cs = adoptedViews.get(target.get().notOwned);
      return cs !== undefined && !viewIsShown(cs);
    },
    async prepare() {
      if (target === loadoutStore) {
        await migrateSettings();
        // the view by the chess ids of the data on screen (the server checks them against it)
        if (target.get().notOwnedChars?.length) await data.load('chess');
        refreshViews();
        if (!target.get().notOwnedChars && pageVersion() !== DEFAULT_VERSION) return [];
      }
      return cleanIds(target.get().notOwned);
    },
  });
}

/**
 * Wire the 干员皮肤 sync once (docs/SKINS.md): `room.skins { skins }` after every welcome and edit, from `skinsStore`
 * (ui/skins.js — its own store, like the loadout's: a skin choice belongs to no screen).
 *
 * The selection goes as stored, structurally clean (ui/skins.js parseStoredSkins): the appearance it names lives in a
 * cosmetic plugin's overlay, which is no part of the room's content set, so there is nothing to check it against — an
 * unknown id can only fail to resolve in `spineEntry()` and draw the default model. During a match the server takes it
 * at once (`Match.setSkins`, any phase: a skin is cosmetic and public) instead of storing it for the next one, so the
 * one refusal that can still arrive is 'locked' — a build whose server predates the message.
 *
 * The server keeps only the operators of the data the room plays and of the cross-period 名片 roster (server/lobby.js
 * skins: operatorCharIds ∪ the roster, #877 / DESIGN §37.325 — a card of another period wears its outfit for the room;
 * a match still takes only its own operators', server/lobby.js seatSettings), on the session too, so the map goes
 * filtered to the same set on screen (skinOperatorIds): a content change that changes the kept set (a plugin operator's
 * skin on joining or leaving its room) changes the payload and is sent; one that does not spends no heavy-message
 * budget (`seatBound: false`). Without the room's data (it failed to load) the map goes whole and the server filters it;
 * without the roster, filtered to the room's data alone.
 * @param {{ net: any, timers?: { setTimeout: Function, clearTimeout: Function }, target?: ReturnType<typeof createStore>,
 *   notify?: (text: string) => void, operatorsReady?: () => Promise<Set<string>|null> }} deps
 */
export function installSkinsSync({ net, timers, target = skinsStore, notify, content = appContentSet, app = store, gate = null, operatorsReady } = {}) {
  const operators = operatorsReady || (async () => {
    const [chess, backups] = await Promise.all([data.load('chess'), data.load('backups'), data.load(CARD_ROSTER)]);
    return chess == null || backups == null ? null : skinOperatorIds({ chess: data.getRaw('chess'), backups: data.getRaw('backups') }, data.getRaw(CARD_ROSTER));
  });
  return installPrefSync({
    net, timers, target, notify, content, app, gate, seatBound: false, key: SKINS_KEY, stateKey: SKINS_SYNC_KEY, msgType: 'room.skins', field: 'skins', tag: 'skins',
    lockedText: N_('这台服务器不接受皮肤选择，只有本机保存'),
    async prepare(fromEdit) {
      const all = parseStoredSkins(target.get()[SKINS_KEY]);
      // ★ 本服 2026-11-01：一个皮肤选择都没有时，**只有玩家自己刚改出来的**（`fromEdit`，见 installPrefSync
      // flush 里的 `edited`）才推出去；否则这一次不发（`null`，installPrefSync 记成 'error' 并跳过，不写任何东西）。
      //
      // 为什么：以前这里无条件 `return all`（空对象），于是 `welcome` 一来就把 `{}` 推给服务端。玩家清一次
      // 浏览器数据（localStorage 里的 sp.pref.skins 没了）→ 本地空 → 一登录就把云端的皮肤选择覆盖成空，
      // 2026-11-01 就是这样丢了 111 个干员的皮肤选择。
      //
      // 而 `fromEdit` 为真时的空 map 是另一回事：玩家把最后一个皮肤改回默认（clearSkin），那是主动取消，
      // 必须推到服务端，否则云端那份永远删不掉、下次 pullPrefs 又把它拉回本地，玩家会以为"改不回来"。
      if (!Object.keys(all).length) return fromEdit ? all : null;
      const ids = await operators();
      return ids ? Object.fromEntries(Object.entries(all).filter(([id]) => ids.has(id))) : all;
    },
  });
}

/**
 * The operators whose outfits the server keeps for the room (server/lobby.js skins, #877 / DESIGN §37.325): those of the
 * room's data (shared/protocol.js operatorCharIds) and those of the cross-period 名片 roster (data/card-roster.json,
 * shared/cardRoster.js) — the room's alone without a roster. A new set: the cached one of operatorCharIds is never changed.
 * @param {{ chess: any, backups: any }} raw the room's data as downloaded
 * @param {unknown} rosterJson data/card-roster.json as loaded, or null
 * @returns {Set<string>}
 */
export function skinOperatorIds(raw, rosterJson) {
  const ids = new Set(operatorCharIds(raw));
  const roster = parseCardRoster(rosterJson);
  if (roster) for (const id of roster.ids) ids.add(id);
  return ids;
}

/**
 * Wire the 名片干员 sync once (PR #643 split 6, ui/seatArt.js): `room.card { charId }` after every welcome, every pick
 * and whenever the room's content set arrives or goes — the server keeps it on the session, so it follows the player
 * into every room (server/lobby.js card / humanSeat), and the room sees it as room.state seats[].card. The server takes
 * any official period's card candidate (server/lobby.js cardAllowed: the roster data/card-roster.json, then the room's
 * data — #877, DESIGN §37.325). So a pick goes out as itself when the room's picker lists it (ui/seatArt.js
 * cardOperators: the visible chess operators — no backups.json needed for those —, then the room version's 自选编队
 * pool) or, waiting for the roster only then, when the roster does; a pick none of them lists (a plugin operator, the
 * room left) goes out as '' (默认), as one's own card draws it; the pref keeps it. Without the chess list, the pool or
 * the roster that would decide it nothing is sent (null: 'error') — the server keeps the card it has rather than lose
 * it; the next welcome, edit or content change tries again, and so does the roster's arrival (the picker's 重试).
 * The engine retries RATE / TIMEOUT / OFFLINE (review fix of PR #813: the room's own effect gave up after them, so
 * teammates kept the old card); BAD_MSG is final ('error', logged).
 * @param {{ net: any, timers?: { setTimeout: Function, clearTimeout: Function }, target?: ReturnType<typeof createStore>,
 *   getChessReady?: () => Promise<any>, getBackupsReady?: () => Promise<any>, listChess?: () => any[],
 *   listBackups?: () => any, getRosterReady?: () => Promise<any>, listRoster?: () => any,
 *   watchRoster?: (fn: () => void) => (() => void), notify?: (text: string) => void, content?: any }} deps
 *   `getRosterReady` loads the roster (a missing one again: data.js invalidate), `listRoster` reads it, `watchRoster`
 *   calls back once it has arrived
 */
export function installCardSync({ net, timers, target = cardStore, getChessReady, getBackupsReady, listChess, listBackups, getRosterReady, listRoster, watchRoster,
  notify, content = appContentSet, app = store, gate = null } = {}) {
  const ready = getChessReady || (() => data.load('chess'));
  const readyBackups = getBackupsReady || (() => data.load('backups'));
  const list = listChess || (() => data.list('chess'));
  const backupsOf = listBackups || (() => data.get('backups'));
  const readyRoster = getRosterReady || (() => (data.status(CARD_ROSTER) === 'missing' ? data.invalidate(CARD_ROSTER) : data.load(CARD_ROSTER)));
  const rosterOf = listRoster || (() => data.getRaw(CARD_ROSTER));
  const watch = watchRoster || ((fn) => data.subscribe((n) => { if (n === CARD_ROSTER && data.status(CARD_ROSTER) === 'ready') fn(); }));
  // the last preparation found no roster: its arrival sends the pick (the picker's 重试, a later load)
  let rosterBlocked = false;
  const sync = installPrefSync({
    net, timers, target, notify, key: CARD_KEY, stateKey: CARD_SYNC_KEY, msgType: 'room.card', field: null, tag: 'card',
    lockedText: null, // room.card has no phase gate: never WRONG_PHASE / ROOM_STARTED
    content, app, gate, seatBound: false,
    async prepare() {
      rosterBlocked = false;
      const want = target.get()[CARD_KEY];
      if (!want) return { charId: '' };
      if (await ready() == null) return null;
      // a chess operator needs nothing more: the common pick goes out before backups.json is asked for
      if (cardOperators(list()).some((c) => c.charId === want)) return { charId: want };
      // 自选编队 operator (#877): no chess record of its own, listed only through backups.diy.ownedPool — the same list
      // the room's picker draws (cardOperators(chess, backups)), so a pool pick goes out as itself, never as 默认
      if ((await readyBackups()) == null) return null;
      if (cardOperators(list(), backupsOf()).some((c) => c.charId === want)) return { charId: want };
      // another period's operator (#877, DESIGN §37.325): the roster decides — never '' without it (that would clear the
      // card the server has)
      if ((await readyRoster()) == null) { rosterBlocked = true; return null; }
      return { charId: parseCardRoster(rosterOf())?.ids.has(want) ? want : '' };
    },
  });
  const offRoster = watch(() => { if (rosterBlocked) { rosterBlocked = false; void sync.flush(); } });
  return {
    flush: sync.flush,
    dispose() { offRoster?.(); sync.dispose(); },
  };
}

/**
 * Wire the 自选编队 sync once (0.2.0 DIY): `room.diy { picks }` after every welcome and edit. The picks go as stored
 * (structurally clean); the server keeps the legal ones. During a match the server stores them for the next one
 * (ROOM_STARTED → 'locked'): the setting is out of match. Every `welcome` also brings the operators a DIY slot may field
 * (`diyKitted`, the picker's list).
 * @param {{ net: any, timers?: { setTimeout: Function, clearTimeout: Function }, target?: ReturnType<typeof createStore>,
 *   notify?: (text: string) => void }} deps
 */
export function installDiySync({ net, timers, target = loadoutStore, notify, content = appContentSet, app = store, gate = null } = {}) {
  // the picker's list: welcome's, and the operators the room's content set adds while it plays one (DESIGN §32.6)
  let welcomeList = null;
  let joined = { base: null, extra: null, list: null };
  const pickList = () => {
    const extra = content?.get().status === 'ready' ? content.get().kitted : null;
    if (!welcomeList || !Array.isArray(extra) || !extra.length) return welcomeList;
    if (joined.base !== welcomeList || joined.extra !== extra) joined = { base: welcomeList, extra, list: [...new Set([...welcomeList, ...extra])] };
    return joined.list;
  };
  const offKit = net.on('welcome', (msg) => {
    welcomeList = msg && Array.isArray(msg.diyKitted) ? msg.diyKitted.filter((x) => typeof x === 'string') : null;
    target.set({ diyKitted: pickList() });
  });
  const offKitContent = content ? content.subscribe(() => { const l = pickList(); if (l !== target.get().diyKitted) target.set({ diyKitted: l }); }) : null;
  const sync = installPrefSync({
    net, timers, target, notify, content, app, gate, key: 'diy', stateKey: 'diySync', msgType: 'room.diy', field: 'picks', tag: 'diy',
    // 自选编队按版本分键：把「这一页是哪一版」一起报上去，服务端据此决定写进哪一格。
    extra: () => ({ version: pageVersion() }),
    lockedText: N_('自选编队是局外设置，修改将在下一局生效'),
    async prepare() {
      if (target === loadoutStore) refreshViews(); // the picks of the version on screen
      const picks = cleanPicks(target.get().diy);
      // 墓碑随 picks 一起上报（服务端 checkDiyPicks 抽取后记进该版本的 bucket）。
      const cleared = readDiyCleared();
      return cleared.length ? { ...picks, [DIY_CLEARED]: cleared } : picks;
    },
  });
  return { flush: sync.flush, dispose() { offKit?.(); offKitContent?.(); sync.dispose(); } };
}
