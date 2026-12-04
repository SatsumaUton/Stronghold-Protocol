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

// 玩家 12「保存的干员调配被还原」（2026-12-03）：v1 载荷只有 entries（按某个版本的棋盘 id），
// 不能拿它把按干员的 byChar 覆盖成空表；否则界面回落默认，且下一次推送经 mass_removal_guard 409。
test('云端下发的 v1 载荷不能把已有的 byChar 清空', () => {
  assert.match(BRIDGE, /if \(loadout && loadout\.v === 2\) patch\.byChar = byChar;/,
    '只有 v2 才直接采用 byChar；v1 交给迁移路径');
});

test('mass_removal_guard 按载荷形态取真正的设置表（v2 数 byChar）', () => {
  assert.match(ACCOUNT, /const countOf = \(p\) =>/, '服务端要统一计数');
  assert.match(ACCOUNT, /p\.v === 2 && p\.byChar/, 'v2 用 byChar（entries 只是旧版本视图）');
  assert.match(ACCOUNT, /const newN = countOf\(body\.payload\)/, '新载荷也按同一规则计数');
});

// 409 只把服务端那份写回 localStorage，游戏页 store 还停在内存里的「新值」→ 界面与云端分叉，
// 下一次改动继续推那份被拒绝的数据。落盘后要像 pullPrefs 一样广播 sp-prefs-pulled。
test('409 采纳服务端那份后要广播，让 store 重读（避免界面与云端分叉）', () => {
  assert.match(
    TITLE,
    /finally \{ applyingRemote = false; \}[\s\S]{0,600}dispatchEvent\(new Event\('sp-prefs-pulled'\)\)/,
    '409 写回 localStorage 之后要广播 sp-prefs-pulled',
  );
});
