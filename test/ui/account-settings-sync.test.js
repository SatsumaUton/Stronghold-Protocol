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

test('云端设置有账号级的保存面：DOMAINS 白名单覆盖 loadout / ownership / diy', () => {
  const line = ACCOUNT.split('\n').find((l) => l.includes('const DOMAINS ='));
  assert.ok(line, 'account.cjs 要有 DOMAINS 白名单');
  for (const d of ['loadout', 'ownership', 'diy']) assert.ok(line.includes(`'${d}'`), `DOMAINS 要含 ${d}`);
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

test('两个设备同时改不会静默丢数据：PUT 带 baseVersion，409 时用服务端那份', () => {
  assert.match(ACCOUNT, /baseVersion/, '服务端要接受 baseVersion 做乐观锁');
  assert.match(TITLE, /r\.status === 409/, '客户端要处理 409 冲突');
  assert.match(TITLE, /localStorage\.setItem\(key, JSON\.stringify\(r\.body\.server\.payload\)\)/, '409 时采纳服务端那份并落盘');
});
