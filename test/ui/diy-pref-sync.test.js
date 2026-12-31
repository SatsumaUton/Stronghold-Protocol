import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TITLE = readFileSync(path.join(ROOT, 'matchmaker/public/account-title.js'), 'utf8');

function makeEnv(apiImpl, initial = {}) {
  const src = TITLE;
  const a = src.indexOf('  const PREF_MAP = {');
  const b = src.indexOf('  async function boot() {');
  assert.ok(a >= 0 && b > a, 'prefs sync block exists');
  const block = src.slice(a, b) + `\n  return { pullPrefs, pollPrefVersions, schedulePush, pushDomain, state, prefVersions, localDirty, writeSeq, lastSynced, get syncReady() { return syncReady; } };`;
  const events = [];
  const win = { confirm: () => false, addEventListener() {}, removeEventListener() {}, dispatchEvent(ev) { events.push(ev.type); }, __mmPrefHook: false };
  class PStorage {
    constructor() { this.m = new Map(); }
    get length() { return this.m.size; }
    key(i) { return [...this.m.keys()][i] ?? null; }
    getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
    setItem(k, v) { this.m.set(k, String(v)); }
    removeItem(k) { this.m.delete(k); }
  }
  const ls = new PStorage();
  for (const [k, v] of Object.entries(initial)) ls.m.set(k, JSON.stringify(v));
  const state = { user: { id: 7 } };
  const timers = [];
  const setTimeoutFake = (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; };
  const clearTimeoutFake = (t) => { if (t) t.cleared = true; };
  const Event = class { constructor(type) { this.type = type; } };
  const factory = new Function('state', 'api', 'window', 'localStorage', 'Storage', 'document', 'setTimeout', 'clearTimeout', 'setInterval', 'Event', block);
  const env = factory(state, (...args) => apiImpl(...args), win, ls, PStorage, { getElementById: () => null }, setTimeoutFake, clearTimeoutFake, () => 0, Event);
  env.ls = ls; env.events = events; env.timers = timers;
  env.flushTimers = async () => { const list = timers.splice(0); for (const t of list) if (!t.cleared) await t.fn(); await new Promise((r) => setImmediate(r)); };
  return env;
}

test('自选编队：非默认版本的 sp.pref.diy.<slug> 会随 diy 域上传到账号云端', async () => {
  const puts = [];
  let merged = null;
  let version = 0;
  const env = makeEnv(async (path, opts = {}) => {
    if (path === '/api/prefs') return { status: 200, body: { ok: true, domains: {} } };
    if (path === '/api/prefs/merge' && opts.method === 'POST') {
      const body = JSON.parse(opts.body); merged = body.domains.diy.payload; version = 1;
      return { status: 200, body: { ok: true, result: { diy: { merged: true, version: 1 } } } };
    }
    if (path === '/api/prefs/diy' && opts.method === 'PUT') {
      const body = JSON.parse(opts.body); puts.push(body);
      if ((body.baseVersion || 0) !== version) return { status: 409, body: { ok: false, error: 'version_conflict', server: { payload: merged, version } } };
      merged = body.payload; version += 1;
      return { status: 200, body: { ok: true, version } };
    }
    return { status: 404, body: { ok: false } };
  }, { 'sp.pref.diy.act3autochess-v3_1_1': { v: 1, picks: { slot_5_a: { charId: 'char_1' } } } });
  await env.pullPrefs();
  await env.flushTimers();
  assert.equal(puts.length, 0, '首次登录走 /api/prefs/merge 建云端记录');
  assert.equal(merged.v, 2);
  assert.deepEqual(merged.byKey['act3autochess-v3_1_1'], { v: 1, picks: { slot_5_a: { charId: 'char_1' } } });
  // 之后在非默认版本里改动，同样触发 diy 推送
  env.ls.setItem('sp.pref.diy.act3autochess-v3_1_1', JSON.stringify({ v: 1, picks: { slot_5_a: { charId: 'char_2', skillIndex: 1 } } }));
  assert.equal(env.localDirty.diy, true, '版本分键写入要标 diy dirty');
  await env.flushTimers();
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0].payload.byKey['act3autochess-v3_1_1'].picks.slot_5_a, { charId: 'char_2', skillIndex: 1 });
});

test('自选编队：换设备拉取云端后写回各版本分键，旧扁平云端与其它版本本机设置都不丢', async () => {
  const puts = [];
  const cloudFlat = { v: 1, picks: { slot_6_a: { charId: 'char_default' } } };
  const env = makeEnv(async (path, opts = {}) => {
    if (path === '/api/prefs') return { status: 200, body: { ok: true, domains: { diy: { payload: cloudFlat, version: 3 } } } };
    if (path === '/api/prefs/diy' && opts.method === 'PUT') {
      const body = JSON.parse(opts.body); puts.push(body);
      return { status: 200, body: { ok: true, version: 4 } };
    }
    return { status: 404, body: { ok: false } };
  }, { 'sp.pref.diy.act3autochess-v3_1_1': { v: 1, picks: { slot_5_a: { charId: 'char_other' } } } });
  await env.pullPrefs();
  assert.deepEqual(JSON.parse(env.ls.getItem('sp.pref.diy')), cloudFlat, '旧云端扁平数据落到默认版本键');
  assert.deepEqual(JSON.parse(env.ls.getItem('sp.pref.diy.act3autochess-v3_1_1')).picks.slot_5_a, { charId: 'char_other' }, '本机其它版本分键保留');
  assert.ok(env.events.includes('sp-prefs-pulled'));
  await env.flushTimers();
  assert.equal(puts.length, 1, '并集推回云端');
  assert.equal(puts[0].baseVersion, 3);
  assert.deepEqual(puts[0].payload.byKey[''], cloudFlat);
  assert.deepEqual(puts[0].payload.byKey['act3autochess-v3_1_1'], { v: 1, picks: { slot_5_a: { charId: 'char_other' } } });

  // 新设备云端已有 v2 分键：拉取直接写进对应版本分键（调配中心读的就是它）
  const cloudV2 = { v: 2, byKey: {
    '': { v: 1, picks: {} },
    'act3autochess-v3_1_1': { v: 1, picks: { slot_6_b: { charId: 'char_cloud', uniEquipId: 'm1' } } },
  } };
  const env2 = makeEnv(async (path) => {
    if (path === '/api/prefs') return { status: 200, body: { ok: true, domains: { diy: { payload: cloudV2, version: 5 } } } };
    return { status: 404, body: { ok: false } };
  });
  await env2.pullPrefs();
  assert.deepEqual(JSON.parse(env2.ls.getItem('sp.pref.diy')), { v: 1, picks: {} });
  assert.deepEqual(JSON.parse(env2.ls.getItem('sp.pref.diy.act3autochess-v3_1_1')), { v: 1, picks: { slot_6_b: { charId: 'char_cloud', uniEquipId: 'm1' } } });
  assert.ok(env2.events.includes('sp-prefs-pulled'));
});

test('自选编队：20 秒轮询拉到另一台设备的改动写回对应版本分键；版本冲突按版本合并两端改动', async () => {
  const cloudOld = { v: 2, byKey: { 'act3autochess-v3_1_1': { v: 1, picks: { slot_5_a: { charId: 'char_old' } } } } };
  const cloudNew = { v: 2, byKey: { 'act3autochess-v3_1_1': { v: 1, picks: { slot_5_a: { charId: 'char_new' } } }, 'act3autochess-v3_1': { v: 1, picks: { slot_5_a: { charId: 'char_v31' } } } } };
  const env = makeEnv(async (path, opts = {}) => {
    if (path === '/api/prefs') return { status: 200, body: { ok: true, domains: { diy: { payload: cloudOld, version: 2 } } } };
    if (path === '/api/prefs/versions') return { status: 200, body: { ok: true, versions: { diy: 3 } } };
    if (path === '/api/prefs/diy' && !opts.method) return { status: 200, body: { ok: true, payload: cloudNew, version: 3 } };
    return { status: 404, body: { ok: false } };
  });
  await env.pullPrefs();
  assert.equal(JSON.parse(env.ls.getItem('sp.pref.diy.act3autochess-v3_1_1')).picks.slot_5_a.charId, 'char_old');
  await env.pollPrefVersions();
  assert.equal(JSON.parse(env.ls.getItem('sp.pref.diy.act3autochess-v3_1_1')).picks.slot_5_a.charId, 'char_new');
  assert.equal(JSON.parse(env.ls.getItem('sp.pref.diy.act3autochess-v3_1')).picks.slot_5_a.charId, 'char_v31');
  assert.equal(env.ls.getItem('sp.pref.diy'), null, '云端没有的版本分键不保留');

  // 冲突合并：本机改了 V3_1_1 的 slot_5_a，另一台设备改了同版本 slot_6_a 和 V3_1
  const base = { v: 2, byKey: { 'act3autochess-v3_1_1': { v: 1, picks: { slot_5_a: { charId: 'a' }, slot_6_a: { charId: 'b' } } } } };
  let server = { payload: base, version: 7 };
  const puts = [];
  const env2 = makeEnv(async (path, opts = {}) => {
    if (path === '/api/prefs') return { status: 200, body: { ok: true, domains: { diy: { payload: base, version: 7 } } } };
    if (path === '/api/prefs/diy' && opts.method === 'PUT') {
      const body = JSON.parse(opts.body); puts.push(body);
      if ((body.baseVersion || 0) !== server.version) return { status: 409, body: { ok: false, error: 'version_conflict', server } };
      server = { payload: body.payload, version: server.version + 1 };
      return { status: 200, body: { ok: true, version: server.version } };
    }
    return { status: 404, body: { ok: false } };
  });
  await env2.pullPrefs();
  server = { payload: { v: 2, byKey: {
    'act3autochess-v3_1_1': { v: 1, picks: { slot_5_a: { charId: 'a' }, slot_6_a: { charId: 'B' } } },
    'act3autochess-v3_1': { v: 1, picks: { slot_5_a: { charId: 'c' } } },
  } }, version: 8 };
  env2.ls.setItem('sp.pref.diy.act3autochess-v3_1_1', JSON.stringify({ v: 1, picks: { slot_5_a: { charId: 'A' }, slot_6_a: { charId: 'b' } } }));
  await env2.flushTimers();
  assert.equal(puts.length, 2, 'conflict then retry');
  assert.equal(puts[1].baseVersion, 8);
  assert.deepEqual(puts[1].payload.byKey['act3autochess-v3_1_1'].picks, { slot_5_a: { charId: 'A' }, slot_6_a: { charId: 'B' } });
  assert.deepEqual(puts[1].payload.byKey['act3autochess-v3_1'].picks, { slot_5_a: { charId: 'c' } });
});

test('账号同步桥：收到 sp-prefs-pulled 后重读本地自选编队，版本分键由 readStoredDiy 读取', async () => {
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  const V = 'act3autochess@V3_1_1';
  const defPicks = { v: 1, picks: { slot_6_a: { charId: 'char_default' } } };
  const verPicks = { v: 1, picks: { slot_5_a: { charId: 'char_cloud', skillIndex: 2 } } };
  mem.set('sp.pref.diy', JSON.stringify(defPicks));
  mem.set('sp.pref.diy.act3autochess-v3_1_1', JSON.stringify(verPicks));
  const { loadoutStore, readStoredDiy } = await import('../../public/js/ui/loadoutSync.js');
  const { installAccountSettingsBridge } = await import('../../public/js/ui/accountSettingsBridge.js');
  loadoutStore.set({ diyVersion: 'act2autochess', diy: {} });
  const win = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
  const off = installAccountSettingsBridge(win);
  try {
    assert.deepEqual(loadoutStore.get().diy, defPicks.picks, '默认版本云端数据重读进 store');
    assert.deepEqual(readStoredDiy(V), verPicks.picks, '当前版本分键能被调配界面读到');
  } finally { off(); }
});
