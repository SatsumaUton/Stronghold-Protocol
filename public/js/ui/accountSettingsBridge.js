// ui/accountSettingsBridge.js — 账号云端设置落盘后，让本页的 store 重读（维护者 2026-12-02）。
//
// 背景：干员调配 / 干员持有 / 自选编队 / 皮肤的「真源头」有两个：
//   · 云端：matchmaker 的 /api/prefs（DOMAINS 白名单里有 loadout / ownership / diy / skins / card）
//   · 本机：localStorage 的 sp.pref.*
// ui/loadoutSync.js 的 loadoutStore 在**模块加载时**就从 localStorage 初始化了，
// 而账号面板（matchmaker/public/account-title.js）的 pullPrefs 是异步的、晚于模块加载；
// 它把云端数据写回 localStorage 却没人通知 store —— 于是界面一直是本机旧值。
// 新设备上最明显：本机是空的、云端有数据，界面却显示默认。
//
// 这里监听 account-title.js 落盘后发出的 `sp-prefs-pulled`，把 store 从 localStorage 重读一遍。
import { loadPref, store } from '../store.js';
import { loadoutStore, refreshViews, readStoredDiy } from './loadoutSync.js';
import { parseStoredByChar, parseStoredOps } from './loadoutModel.js';
import { parseStoredOwnershipChars } from './ownershipModel.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

/**
 * 把「云端已落盘」的事实同步进内存里的 store。
 * 只读 localStorage、不回写，避免和 Storage 钩子形成推送回环。
 * @returns {boolean} 是否成功应用
 */
export function adoptCloudSettings() {
  try {
    const loadout = loadPref('loadout', null);
    if (loadout) {
      const byChar = parseStoredByChar(loadout);
      const ops = parseStoredOps(loadout);
      const patch = {};
      /**
       * ★ 2026-12-03：只有 v2 才直接采用 byChar。v1（只有 entries，按**某个版本**的棋盘 id）
       *   不是按干员的设置 —— 以前 parseStoredByChar(v1) 返回 `{}`，这里照设，等于把已有的
       *   byChar 清空，界面随即回落默认（玩家看到的「被还原」）。v1 交给 migrateSettings
       *   的迁移路径，或等下一次 v2 落盘，绝不在这里用空表覆盖。
       */
      if (loadout && loadout.v === 2) patch.byChar = byChar;
      if (ops) patch.ops = obj(ops);
      if (Object.keys(patch).length) loadoutStore.set(patch);
    }
    const ownership = loadPref('ownership', null);
    if (ownership) {
      const chars = parseStoredOwnershipChars(ownership);
      if (Array.isArray(chars)) loadoutStore.set({ notOwnedChars: chars });
    }
    // 自选编队：每个版本一个键，按当前版本号重读
    try {
      const cur = loadoutStore.get();
      loadoutStore.set({ diy: readStoredDiy(cur.diyVersion) });
    } catch { /* 版本键缺失时保持原值 */ }

    refreshViews();
    // 订阅了 store 的界面（大厅按钮上的数字、干员调配页）立刻重渲染
    try { store.set({ ...store.get() }); } catch { /* ignore */ }
    return true;
  } catch (err) {
    console.warn('[account-settings] adopt failed:', err && err.message ? err.message : err);
    return false;
  }
}

/**
 * 装监听；重复调用无副作用。
 * @param {any} [win]
 * @returns {() => void} 卸载函数
 */
export function installAccountSettingsBridge(win = globalThis) {
  if (!win || win.__spAccountSettingsBridge) return () => {};
  win.__spAccountSettingsBridge = true;
  const onPulled = () => { adoptCloudSettings(); };
  try { win.addEventListener('sp-prefs-pulled', onPulled); } catch { /* ignore */ }
  /**
   * ★ 2026-12-04（维护者：换设备后不能显示成这台设备的本机配置）：
   *   `pullPrefs` 是异步的，可能在游戏页 `installAccountSettingsBridge()` **之前**就落盘并广播完 ——
   *   那一次事件没人听见，store 便一直停在模块加载时那份本机数据（新设备上是空的）。
   *   装上监听后立刻主动重读一次 localStorage：此时云端已落盘，就能把本机旧值换成账号的设置。
   *   没有云端数据时这只是一次无害的重复读取（store 本来就是从这份 localStorage 初始化的）。
   */
  try { adoptCloudSettings(); } catch { /* ignore */ }
  return () => {
    try { win.removeEventListener('sp-prefs-pulled', onPulled); } catch { /* ignore */ }
    win.__spAccountSettingsBridge = false;
  };
}
