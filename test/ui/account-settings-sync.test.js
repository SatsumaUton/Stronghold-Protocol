// 账号级设置云同步：换设备 + 多设备即时同步的结构守卫（维护者 2026-12-02）。
//
// 玩家反馈：在 A 设备登录并配好干员调配，然后在 B 设备直接打开同一账号（不重新登录），
// 看到的是 B 设备自己的（空/默认）数据。
//
// 根因不是缺框架 —— /api/prefs + PREF_MAP + Storage 钩子一直都在：
//   loadoutStore 等 store 在**模块加载时**就从 localStorage 初始化，
//   而账号面板的 pullPrefs 是异步的、晚于模块加载，落盘后**没有通知 store 重读**。
//
// 这条测试锁住修复链条：服务端版本接口、落盘广播、client 侧重读、20 秒轮询。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

const ACCOUNT = read('matchmaker/account.cjs');
const TITLE = read('matchmaker/public/account-title.js');
const BRIDGE = read('public/js/ui/accountSettingsBridge.js');
const MAIN = read('public/js/main.js');

test('云端设置有账号级的保存面：DOMAINS 白名单覆盖 loadout / ownership / diy / card', () => {
  const start = ACCOUNT.indexOf('const DOMAINS =');
  const block = ACCOUNT.slice(start, ACCOUNT.indexOf(']);', start));
  assert.ok(start >= 0 && block, 'account.cjs 要有 DOMAINS 白名单');
  for (const d of ['loadout', 'ownership', 'diy', 'card']) assert.ok(block.includes(`'${d}'`), `DOMAINS 要含 ${d}`);
});

test('多设备即时同步：服务端提供轻量的版本探测接口', () => {
  assert.match(ACCOUNT, /pathname === '\/api\/prefs\/versions'/,
    '要有 GET /api/prefs/versions（只回版本号，客户端轮询用）');
  assert.match(ACCOUNT, /SELECT domain, version FROM user_prefs WHERE user_id = \?/,
    '版本探测只查 domain + version');
});

test('云端数据落盘后必须广播，否则 store 不会重读', () => {
  assert.match(TITLE, /dispatchEvent\(new Event\('sp-prefs-pulled'\)\)/,
    'pullPrefs 落盘后要发 sp-prefs-pulled');
});

test('前端监听广播并把 store 从 localStorage 重读', () => {
  assert.match(BRIDGE, /addEventListener\('sp-prefs-pulled'/,
    'bridge 要监听 sp-prefs-pulled');
  assert.match(BRIDGE, /loadoutStore\.set\(/, '要更新 loadoutStore');
  assert.match(BRIDGE, /refreshViews\(\)/, '要重算视图（entries / notOwned）');
  assert.match(MAIN, /installAccountSettingsBridge\(\)/, 'main.js 要装上 bridge');
});

test('已登录的设备轮询版本号，另一个设备改动后 ≤20 秒跟上', () => {
  assert.match(TITLE, /async function pollPrefVersions\(\)/, '要有版本轮询函数');
  assert.match(TITLE, /setInterval\(pollPrefVersions, 20_000\)/, '20 秒一次');
  // 不能自己拉自己：只拉「远端版本 > 本地记账」的 domain
  assert.match(TITLE, /Number\(v\) > Number\(prefVersions\[domain\] \|\| 0\)/, '只拉真正变新的 domain');
  // 拉取期间必须挡住推送，否则会把刚拿到的数据又 PUT 回去
  assert.match(TITLE, /applyingRemote = true;[\s\S]{0,600}applyingRemote = false;/, '拉取期间要挡推送');
});

test('两个设备同时改不会静默丢数据：PUT 带 baseVersion，version_conflict 重新合并本机改动再推（不拿旧云端覆盖）', () => {
  assert.match(ACCOUNT, /baseVersion/, '服务端要接受 baseVersion 做乐观锁');
  assert.match(TITLE, /r\.status === 409/, '客户端要处理 409 冲突');
  // 旧行为（所有 409 都采纳服务端那份）会把玩家刚改的技能覆盖回旧值，再被 loadoutSync 发回游戏服。
  assert.match(TITLE, /why === 'version_conflict'/, '要区分 version_conflict 与 mass_removal_guard');
  assert.match(TITLE, /mergeLoadout\(domain, server\.payload, latest, lastSynced\[domain\]\)/, '按干员三方合并，保留两台设备各自的改动');
  assert.match(TITLE, /await pushDomain\(domain, \{ force, attempt: attempt \+ 1 \}\)/, '以服务端新版本号为基准重推本机载荷');
  // 只有确认「大幅减少」才 force，且只有用户取消 / 重试用尽才采纳服务端
  assert.match(TITLE, /why === 'mass_removal_guard'/, 'mass_removal_guard 单独处理');
  assert.match(TITLE, /body\.force = true/, '用户确认后带 force 重推');
});

// 玩家 12「保存的干员调配被还原」（2026-12-03）：v1 载荷只有 entries（按某个版本的棋盘 id），
// 不能拿它把按干员的 byChar 覆盖成空表；否则界面回落默认，且下一次推送经 mass_removal_guard 409。
test('云端下发的 v1 载荷不能把已有的 byChar 清空', () => {
  assert.match(BRIDGE, /if \(loadout && loadout\.v === 2 && !sameValue\(byChar, cur\.byChar\)\) patch\.byChar = byChar;/,
    '只有 v2 才直接采用 byChar；v1 交给迁移路径');
});

test('mass_removal_guard 按载荷形态取真正的设置表（v2 数 byChar）', () => {
  assert.match(ACCOUNT, /const countOf = \(p\) =>/, '服务端要统一计数');
  assert.match(ACCOUNT, /p\.v === 2 && p\.byChar/, 'v2 用 byChar（entries 只是旧版本视图）');
  assert.match(ACCOUNT, /const newN = countOf\(body\.payload\)/, '新载荷也按同一规则计数');
});

test('本机未推送 / 在途编辑不被拉取或轮询覆盖（避免旧云端技能盖掉刚改的技能）', () => {
  assert.match(TITLE, /localDirty\[dom\] = true/, '本地写入要标 dirty');
  assert.match(TITLE, /if \(localDirty\[domain\]\) \{ recover\.push\(domain\); continue; \}/, 'pullPrefs 跳过本机 dirty 的 domain');
  assert.match(TITLE, /if \(localDirty\[domain\] \|\| pushing\[domain\]\) continue;/, 'pollPrefVersions 跳过 dirty / 在途的 domain');
  assert.match(TITLE, /if \(\s*localDirty\[domain\] \|\| pushing\[domain\]\s*\) continue;/, '拉取后、写盘前再检查一次 dirty');
  // 桥接层值没变时不要重写 store（否则 ops 每次新对象会触发 room.loadout 重发）
  assert.match(BRIDGE, /!sameValue\(o, cur\.ops\)/, 'ops 内容没变时不写 store');
  assert.match(BRIDGE, /!sameValue\(byChar, cur\.byChar\)/, 'byChar 内容没变时不写 store');
});

// 行为回归：用真实的 account-title.js prefs 同步代码 + 假 fetch / localStorage，跑 409 / 轮询 / 拉取竞态。
test('account-title 同步行为：version_conflict 保留并合并本机技能改动；mass_removal_guard 确认后才 force；dirty 不被拉取覆盖', async () => {
  const src = TITLE;
  const a = src.indexOf('  const PREF_MAP = {');
  const b = src.indexOf('  async function boot() {');
  assert.ok(a >= 0 && b > a, 'prefs sync block exists');
  const block = src.slice(a, b) + `\n  return { pullPrefs, pollPrefVersions, schedulePush, pushDomain, state, prefVersions, localDirty, writeSeq, lastSynced, get syncReady() { return syncReady; } };`;
  const mk = ({ apiImpl, confirm = () => false }) => {
    const events = [];
    const win = { confirm, addEventListener() {}, removeEventListener() {}, dispatchEvent(ev) { events.push(ev.type); }, __mmPrefHook: false };
    class PStorage {
      constructor() { this.m = new Map(); }
      getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
      setItem(k, v) { this.m.set(k, String(v)); }
      removeItem(k) { this.m.delete(k); }
    }
    const ls = new PStorage();
    const state = { user: { id: 7 } };
    const timers = [];
    const setTimeoutFake = (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; };
    const clearTimeoutFake = (t) => { if (t) t.cleared = true; };
    const Event = class { constructor(type) { this.type = type; } };
    const factory = new Function('state', 'api', 'window', 'localStorage', 'Storage', 'document', 'setTimeout', 'clearTimeout', 'setInterval', 'Event', block);
    const env = factory(state, (...args) => apiFns.impl(...args), win, ls, PStorage, { getElementById: () => null }, setTimeoutFake, clearTimeoutFake, () => 0, Event);
    const apiFns = { impl: apiImpl };
    env.ls = ls; env.events = events; env.timers = timers;
    env.flushTimers = async () => { const list = timers.splice(0); for (const t of list) if (!t.cleared) await t.fn(); await new Promise((r) => setImmediate(r)); };
    return env;
  };

  // 1) 另一台设备先改了 char_b、本机改了 char_a：version_conflict 后本机也必须生效，且不丢 char_b
  const base = { v: 2, byChar: { char_a: { skill: 1 }, char_b: { skill: 1 } }, ops: {} };
  let server = { payload: base, version: 5 };
  const puts = [];
  const env = mk({
    apiImpl: async (path, opts = {}) => {
      if (path === '/api/prefs') return { status: 200, body: { ok: true, domains: { loadout: { payload: base, version: 5 } } } };
      if (path === '/api/prefs/loadout' && opts.method === 'PUT') {
        const body = JSON.parse(opts.body); puts.push(body);
        if ((body.baseVersion || 0) !== server.version) return { status: 409, body: { ok: false, error: 'version_conflict', server: { payload: server.payload, version: server.version } } };
        server = { payload: body.payload, version: server.version + 1 };
        return { status: 200, body: { ok: true, version: server.version } };
      }
      return { status: 404, body: { ok: false } };
    },
  });
  await env.pullPrefs();
  server = { payload: { v: 2, byChar: { char_a: { skill: 1 }, char_b: { skill: 0 } }, ops: {} }, version: 6 };
  env.ls.setItem('sp.pref.loadout', JSON.stringify({ v: 2, byChar: { char_a: { skill: 0 }, char_b: { skill: 1 } }, ops: {} }));
  await env.flushTimers();
  assert.equal(puts.length, 2, 'conflict then retry');
  assert.equal(puts[1].baseVersion, 6);
  assert.deepEqual(server.payload.byChar, { char_a: { skill: 0 }, char_b: { skill: 0 } }, 'both devices edits kept');
  assert.deepEqual(JSON.parse(env.ls.getItem('sp.pref.loadout')).byChar, { char_a: { skill: 0 }, char_b: { skill: 0 } }, 'local adopts merged result');
  assert.equal(env.localDirty.loadout, false);
  assert.ok(env.events.includes('sp-prefs-pulled'), 'merged result broadcast to the game stores (room.loadout picks it up)');

  // 2) mass_removal_guard：确认 -> force: true；取消 -> 采纳服务端并广播
  const big = { v: 2, byChar: { a: { skill: 0 }, b: { skill: 0 }, c: { skill: 0 }, d: { skill: 0 } }, ops: {} };
  let confirmOk = true;
  const puts2 = [];
  const env2 = mk({
    confirm: () => confirmOk,
    apiImpl: async (path, opts = {}) => {
      if (path === '/api/prefs') return { status: 200, body: { ok: true, domains: { loadout: { payload: big, version: 9 } } } };
      if (path === '/api/prefs/loadout' && opts.method === 'PUT') {
        const body = JSON.parse(opts.body); puts2.push(body);
        if (body.force !== true) return { status: 409, body: { ok: false, error: 'mass_removal_guard', server: { payload: big, version: 9 } } };
        return { status: 200, body: { ok: true, version: 10 } };
      }
      return { status: 404, body: { ok: false } };
    },
  });
  await env2.pullPrefs();
  const small = { v: 2, byChar: {}, ops: {} };
  env2.ls.setItem('sp.pref.loadout', JSON.stringify(small));
  await env2.flushTimers();
  assert.ok(puts2.some((b) => b.force === true), 'confirmed reset sends force');
  assert.deepEqual(JSON.parse(env2.ls.getItem('sp.pref.loadout')), small, 'confirmed reset stays local');
  confirmOk = false;
  env2.ls.setItem('sp.pref.loadout', JSON.stringify(small));
  await env2.flushTimers();
  assert.deepEqual(JSON.parse(env2.ls.getItem('sp.pref.loadout')).byChar, big.byChar, 'cancelled reset adopts server');

  // 3) pullPrefs 响应到达前发生的本机编辑不被旧云端覆盖，随后以云端版本为 base 推上去
  let resolveGet;
  let putBody = null;
  const env3 = mk({
    apiImpl: (path, opts = {}) => {
      if (path === '/api/prefs') return new Promise((resolve) => { resolveGet = resolve; });
      if (path === '/api/prefs/loadout' && opts.method === 'PUT') {
        putBody = JSON.parse(opts.body);
        if ((putBody.baseVersion || 0) !== 4) return Promise.resolve({ status: 409, body: { ok: false, error: 'version_conflict', server: { payload: base, version: 4 } } });
        return Promise.resolve({ status: 200, body: { ok: true, version: 5 } });
      }
      return Promise.resolve({ status: 404, body: { ok: false } });
    },
  });
  const pulling = env3.pullPrefs();
  env3.ls.setItem('sp.pref.loadout', JSON.stringify({ v: 2, byChar: { char_a: { skill: 0 } }, ops: {} })); // local edit mid-pull
  resolveGet({ status: 200, body: { ok: true, domains: { loadout: { payload: base, version: 4 } } } });
  await pulling;
  await env3.flushTimers();
  assert.deepEqual(JSON.parse(env3.ls.getItem('sp.pref.loadout')).byChar, { char_a: { skill: 0 } }, 'edit made during pull is kept');
  assert.equal(putBody?.baseVersion, 4, 'pushed against the pulled version');
  assert.deepEqual(putBody?.payload.byChar, { char_a: { skill: 0 } });

  // 4) 轮询看到远端新版本，但本机有未推送编辑时不拉（否则覆盖本机）
  let polls = 0;
  const env4 = mk({
    apiImpl: async (path) => {
      if (path === '/api/prefs') return { status: 200, body: { ok: true, domains: { loadout: { payload: base, version: 1 } } } };
      if (path === '/api/prefs/versions') return { status: 200, body: { ok: true, versions: { loadout: 2 } } };
      if (path === '/api/prefs/loadout') { polls++; return { status: 200, body: { ok: true, payload: { v: 2, byChar: { z: { skill: 0 } }, ops: {} }, version: 2 } }; }
      return { status: 404, body: { ok: false } };
    },
  });
  await env4.pullPrefs();
  env4.ls.setItem('sp.pref.loadout', JSON.stringify({ v: 2, byChar: { char_a: { skill: 0 } }, ops: {} }));
  await env4.pollPrefVersions();
  assert.equal(polls, 0, 'dirty domain not pulled');
  assert.deepEqual(JSON.parse(env4.ls.getItem('sp.pref.loadout')).byChar, { char_a: { skill: 0 } });
});

test('公告已读（annSeen）账号同步：换设备合并并集、已读变化会推回云端', async () => {
  const src = TITLE;
  const a = src.indexOf('  const PREF_MAP = {');
  const b = src.indexOf('  async function boot() {');
  const block = src.slice(a, b) + `\n  return { pullPrefs, pollPrefVersions, schedulePush, pushDomain, state, prefVersions, localDirty, writeSeq, lastSynced, get syncReady() { return syncReady; } };`;
  const mk = (apiImpl) => {
    const events = [];
    const win = { addEventListener() {}, removeEventListener() {}, dispatchEvent(ev) { events.push(ev.type); }, __mmPrefHook: false };
    class PStorage {
      constructor() { this.m = new Map(); }
      getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
      setItem(k, v) { this.m.set(k, String(v)); }
      removeItem(k) { this.m.delete(k); }
    }
    const ls = new PStorage();
    const state = { user: { id: 9 } };
    const timers = [];
    const setTimeoutFake = (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; };
    const clearTimeoutFake = (t) => { if (t) t.cleared = true; };
    const Event = class { constructor(type) { this.type = type; } };
    const factory = new Function('state', 'api', 'window', 'localStorage', 'Storage', 'document', 'setTimeout', 'clearTimeout', 'setInterval', 'Event', block);
    const env = factory(state, (...args) => apiImpl(...args), win, ls, PStorage, { getElementById: () => null }, setTimeoutFake, clearTimeoutFake, () => 0, Event);
    env.ls = ls; env.events = events; env.timers = timers;
    env.flushTimers = async () => { const list = timers.splice(0); for (const t of list) if (!t.cleared) await t.fn(); await new Promise((r) => setImmediate(r)); };
    return env;
  };

  // 设备 A 已读 ['remote']，设备 B 离线读了 ['local']：登录后 pullPrefs 必须取并集，并把多出来的已读推回云端
  const puts = [];
  const env = mk(async (path, opts = {}) => {
    if (path === '/api/prefs') return { status: 200, body: { ok: true, domains: { annSeen: { payload: ['ann1:remote'], version: 3 } } } };
    if (path === '/api/prefs/annSeen' && opts.method === 'PUT') {
      const body = JSON.parse(opts.body); puts.push(body);
      return { status: 200, body: { ok: true, version: (body.baseVersion || 0) + 1 } };
    }
    return { status: 404, body: { ok: false } };
  });
  env.ls.setItem('mm.annReadIds', JSON.stringify(['ann1:local']));
  await env.pullPrefs();
  const merged = JSON.parse(env.ls.getItem('mm.annReadIds'));
  assert.deepEqual(merged, ['ann1:remote', 'ann1:local'], '云端与本机已读取并集');
  assert.ok(env.events.includes('sp-prefs-pulled'), '落盘后广播给公告板重算未读');
  await env.flushTimers();
  assert.equal(puts.length, 1, '合并出的本机已读要回推云端');
  assert.equal(puts[0].baseVersion, 3);
  assert.deepEqual(puts[0].payload, ['ann1:remote', 'ann1:local']);
  assert.equal(env.localDirty.annSeen, false);

  // 已登录状态下打开公告写入 mm.annReadIds（Storage 钩子）要触发 annSeen 推送
  env.ls.setItem('mm.annReadIds', JSON.stringify(['ann1:remote', 'ann1:local', 'ann1:new']));
  assert.equal(env.localDirty.annSeen, true, '写入已读键要标 dirty');
  await env.flushTimers();
  assert.equal(puts.length, 2, '新增已读也推回账号');
  assert.ok(puts[1].payload.includes('ann1:new'));

  // 两台设备同时新增不同已读：409 后用并集重试，不丢任何一条
  let serverIds = ['ann1:local', 'ann1:new'];
  let version = 4;
  const puts2 = [];
  const env2 = mk(async (path, opts = {}) => {
    if (path === '/api/prefs') return { status: 200, body: { ok: true, domains: { annSeen: { payload: ['ann1:remote'], version: 3 } } } };
    if (path === '/api/prefs/annSeen' && opts.method === 'PUT') {
      const body = JSON.parse(opts.body); puts2.push(body);
      if ((body.baseVersion || 0) !== version) return { status: 409, body: { ok: false, error: 'version_conflict', server: { payload: serverIds, version } } };
      serverIds = body.payload; version += 1;
      return { status: 200, body: { ok: true, version } };
    }
    return { status: 404, body: { ok: false } };
  });
  env2.ls.setItem('mm.annReadIds', JSON.stringify(['ann1:remote']));
  await env2.pullPrefs();
  env2.ls.setItem('mm.annReadIds', JSON.stringify(['ann1:remote', 'ann1:fromB']));
  await env2.flushTimers();
  assert.deepEqual(serverIds, ['ann1:local', 'ann1:new', 'ann1:remote', 'ann1:fromB'], '冲突重试后保留两端全部已读');
});

test('名片：账号没有云端名片时不把本机名片并进账号；游戏页从 localStorage 重读名片', () => {
  // pullPrefs 的 else-if 链：domain === 'card' 且云端无记录 → 删掉本机 key，不进 merge
  assert.match(TITLE, /else if \(domain === 'card'\) \{[\s\S]{0,500}localStorage\.removeItem\(key\)/,
    '账号没有名片时清掉本机名片，不能把别处 / 上一账号的立绘并进账号');
  assert.match(BRIDGE, /const card = parseStoredCard\(loadPref\(CARD_PREF, ''\)\);[\s\S]{0,200}cardStore\.set\(\{ \[CARD_KEY\]: card \}\)/,
    '云端落盘后 bridge 要把名片 store 重读一遍');
  assert.match(BRIDGE, /import \{[^}]*cardStore[^}]*CARD_KEY[^}]*CARD_PREF[^}]*parseStoredCard/,
    'bridge 要引入名片 store / pref');
});
