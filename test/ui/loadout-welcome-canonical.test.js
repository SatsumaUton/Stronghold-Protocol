// 玩家 12「保存的干员调配设置被还原」回归（2026-12-03 / 2026-12-04 加固）。
//
// welcome 带的是**这一局 / 这一内容版本的视图**（session.loadout，按棋盘 id），不是账号按干员
// 保存的 `byChar`。旧实现无条件 `byChar = null`，下一次持久化就把缩减后的视图当整份设置写回，
// 经 migrateSettings 用「第二期下半」的映射重建时跨版本串号 / 条目变少；服务端
// mass_removal_guard 于是 409，客户端 409 处理再把云端旧值写回 localStorage —— 玩家看到「被还原」。
//
// 这里锁住三件事：
//   ① 本地/云端已有按干员的设置时，welcome 的会话视图不能动它；
//   ② welcome 的会话视图**只能**经它自己那个内容集的映射还原成 byChar，绝不能拿默认版本的映射去猜；
//      内容集与屏幕上这份数据不一致时保持视图、不落盘、不推送（等它自己的数据到了再还原）；
//   ③ 换设备后云端拉取（sp-prefs-pulled / bridge 安装）必须能让 store 重读，不能停在本机旧配置。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// store.js 的 loadPref/savePref 用 localStorage；必须在 import ui/loadoutSync.js 之前装好。
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

const { createStore, store } = await import('../../public/js/store.js');
const { data } = await import('../../public/js/data.js');
const S = await import('../../public/js/ui/loadoutSync.js');
const { installLoadoutSync, loadoutStore, migrateSettings, setEntries, setOpsMap } = S;
const { cultivationCharIds } = await import('../../shared/protocol.js');

const CHESS = JSON.parse(readFileSync(new URL('../../data/chess.json', import.meta.url)));
const BACKUPS = JSON.parse(readFileSync(new URL('../../data/backups.json', import.meta.url)));
const V1 = JSON.parse(readFileSync(new URL('../../data/versions/act1autochess/chess.json', import.meta.url)));
const IDS = cultivationCharIds(CHESS, BACKUPS);

const C1 = 'chess_char_1_01_a';
const C2 = 'chess_char_1_02_a'; // 第二期下半：角峰；第一期下半：讯使
const CHAR1 = CHESS[C1].charId;
const CHAR2 = CHESS[C2].charId;
const V1CHAR = V1[C2].charId;   // 第一期下半里 chess_char_1_02_a 是另一个干员
assert.notEqual(CHAR2, V1CHAR, '（这份数据：同一个棋盘 id 在两个版本里是不同干员）');

const noTimers = { setTimeout: () => 0, clearTimeout: () => {} };

/**
 * A sync wired to `target` (defaults to the app's own loadoutStore). `gate` bypasses canSendSettings so the tests
 * exercise the payload path; the real gate is covered by loadout-charid.test.js.
 */
function harness(target, { gate = () => true } = {}) {
  const listeners = new Map();
  const net = {
    status: 'online',
    sent: [],
    on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name); },
    emit(name, msg = {}) { listeners.get(name)?.(msg); },
    async request(t, fields) { net.sent.push({ t, ...fields }); return { t: 'ok' }; },
  };
  const sync = installLoadoutSync({
    net, timers: noTimers, target, gate,
    getChessReady: async () => CHESS,
    getBackupsReady: async () => BACKUPS,
    lookupChess: (id) => CHESS[id],
    operatorIds: () => IDS,
  });
  return { net, sync };
}

const fresh = (extra = {}) => createStore({
  entries: {}, byChar: {}, ops: {}, notOwnedChars: [], open: true, sync: 'idle', ...extra,
});

/** The app's own store: no by-operator setting yet, and a 干员持有 list that needs no migration. */
function resetApp() {
  loadoutStore.set({ entries: {}, byChar: null, ops: {}, notOwned: [], notOwnedChars: [], open: true, sync: 'idle' });
}

test('welcome 的会话视图不覆盖已有的按干员设置（玩家 12 的「被还原」）', async (t) => {
  data.setContent(null);
  const target = fresh({
    entries: { [C1]: { skill: 0 } },
    byChar: { [CHAR1]: { skill: 0 } },
  });
  const h = harness(target);
  t.after(h.sync.dispose);

  // 服务端回送的是另一份（例如另一个内容版本 / 另一局）的视图
  h.net.emit('welcome', { loadout: { [C2]: { skill: 0 } }, loadoutCs: 'cs-other' });

  assert.deepEqual(target.get().byChar, { [CHAR1]: { skill: 0 } }, '权威的 byChar 不能被清空');
  assert.deepEqual(target.get().entries, { [C1]: { skill: 0 } }, '屏幕视图不能被会话视图顶掉');

  // 推送（room.loadout → 节点）仍按权威设置走，不会把缩减后的会话视图当成整份设置
  await h.sync.flush();
  assert.deepEqual(h.net.sent, [{ t: 'room.loadout', entries: { [C1]: { skill: 0 } }, ops: {} }]);
});

test('换设备：welcome 的视图按它自己那个内容集的映射还原成 byChar（不用默认版本猜）', async (t) => {
  // 屏幕上就是第一期下半的数据；welcome 的视图正是这一版的棋盘 id
  data.setContent({ id: 'cs-act1', values: new Map([['chess', V1]]) });
  store.set({ content: { vanilla: 'cs-default' } });
  resetApp();
  const h = harness(loadoutStore);
  t.after(() => { h.sync.dispose(); data.setContent(null); store.set({ content: null }); });

  h.net.emit('welcome', { loadout: { [C2]: { skill: 0 } }, loadoutCs: 'cs-act1' });

  assert.deepEqual(loadoutStore.get().entries, { [C2]: { skill: 0 } }, '先采用服务端视图');
  assert.equal(loadoutStore.get().byChar, null, '待迁移');

  await h.sync.flush();
  assert.deepEqual(loadoutStore.get().byChar, { [V1CHAR]: { skill: 0 } },
    '经第一期下半的映射还原：chess_char_1_02_a 在这里是另一个干员');
  assert.equal(loadoutStore.get().byChar[CHAR2], undefined, '绝不能串到第二期下半同名棋盘 id 的干员上');
  // 推送的是**正确的**按干员设置在当前数据上的视图
  assert.deepEqual(h.net.sent, [{ t: 'room.loadout', entries: { [C2]: { skill: 0 } }, ops: {} }]);
});

test('另一内容集的 welcome 视图绝不落成权威 byChar，也绝不推送（加固）', async (t) => {
  // 屏幕上是第二期下半（服务器自带文件）；welcome 的视图却是第一期下半的棋盘 id
  data.setContent(null);
  store.set({ content: { vanilla: 'cs-default' } });
  resetApp();
  mem.clear();
  const h = harness(loadoutStore);
  t.after(() => { h.sync.dispose(); store.set({ content: null }); });

  h.net.emit('welcome', { loadout: { [C2]: { skill: 1 } }, loadoutCs: 'cs-act1' });
  assert.deepEqual(loadoutStore.get().entries, { [C2]: { skill: 1 } }, '视图先留着（换到那个内容集时再用）');

  // 直接迁移：内容集对不上 → 绝不用默认映射猜（旧实现会把它变成角峰的 skill 1）
  assert.equal(await migrateSettings(), true, '迁移动不了它，但也不该抛错');
  assert.equal(loadoutStore.get().byChar, null, '不能写成 byChar');
  assert.equal(JSON.parse(mem.get('sp.pref.loadout') || 'null'), null, '更不能持久化成 v1');

  // 推送也被挡住（否则会拿第一期下半的 id 去第二期下半的数据里 sanitise / 落库）
  await h.sync.flush();
  assert.deepEqual(h.net.sent, [], '内容集不一致时不推送');

  // 在这份视图上改设置 / 改潜能：同样不能落成 v1
  setEntries({ [C2]: { skill: 2 } });
  setOpsMap({ [CHAR2]: { potential: 2 } });
  assert.equal(loadoutStore.get().byChar, null);
  assert.equal(JSON.parse(mem.get('sp.pref.loadout') || 'null'), null, '编辑也不能把会话视图写成 v1');
});

test('装 bridge 时先主动重读一次 localStorage（云端拉取早于安装也不丢）', async () => {
  const { installAccountSettingsBridge } = await import('../../public/js/ui/accountSettingsBridge.js');
  // 模拟 pullPrefs 已经落盘：云端那份按干员的设置已在 localStorage 里
  mem.clear();
  mem.set('sp.pref.loadout', JSON.stringify({ v: 2, byChar: { [CHAR1]: { skill: 0 } }, ops: {} }));
  loadoutStore.set({ entries: {}, byChar: null, ops: {}, notOwned: [], notOwnedChars: [] });
  data.setContent(null);

  const win = { addEventListener() {}, removeEventListener() {} };
  const off = installAccountSettingsBridge(win);
  try {
    assert.deepEqual(loadoutStore.get().byChar, { [CHAR1]: { skill: 0 } },
      '安装时立刻重读：不会停在本机旧配置上');
  } finally { off(); }
});
