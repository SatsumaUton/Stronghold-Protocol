// test/ui/admin-audit-devices.test.js — 管理后台审计筛选/设备登录记录（维护者 2026-12-11）
// 1) 普通玩家登录也要记录设备 + IP（不只 admin/owner）
// 2) 审计动作筛选从接口动态生成，后台账号详情能看到设备
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ROOT = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]):/, '$1:');
const read = (rel) => readFileSync(`${ROOT}/${rel}`, 'utf8');
const account = read('matchmaker/account.cjs');
const admin = read('matchmaker/public/admin.html');

test('普通玩家登录也写 admin_devices，并在新设备/IP 变动时记审计', () => {
  assert.match(account, /INSERT INTO admin_devices \(account_id, device, ua, ip, last_ip, last_seen\)/, '设备记录');
  // 设备记录不在 `if (u.role === 'owner' || u.role === 'admin')` 里面：邮件/额外提示只给管理员。
  assert.match(account, /const isAdmin = u\.role === 'owner' \|\| u\.role === 'admin'/, '管理员才发邮件');
  assert.match(account, /isNewDevice \? 'game-new-device' : 'game-ip-changed'/, '普通玩家也写游戏设备审计');
  const i = account.indexOf('设备登录信息：所有账号都记录');
  assert.ok(i > 0, '有普通玩家设备记录说明');
  const block = account.slice(i, account.indexOf('const sid = await createSession', i));
  assert.ok(!/^\s*if \(u\.role === 'owner' \|\| u\.role === 'admin'\) \{/m.test(block), '设备记录不再被管理员角色包裹');
});

test('审计筛选动态取自接口，账号详情展示设备', () => {
  assert.match(account, /SELECT action, COUNT\(\*\) AS n FROM admin_audit GROUP BY action/, '返回全部动作');
  assert.match(account, /actions: acts\.map\(\(r\) => \(\{ action: r\.action, count: Number\(r\.n\) \}\)\)/, '动作+次数');
  assert.match(account, /FROM admin_devices WHERE account_id = \? ORDER BY COALESCE\(last_seen, first_seen\) DESC/, '账号详情设备查询');
  assert.match(account, /devices: dev/, '详情返回 devices');
  assert.match(admin, /const auditActionLabel = \(a\) => AUDIT_LABELS\[a\] \|\| a;/, '动作中文名');
  assert.match(admin, /function renderAuditActions\(actions\)/, '动态筛选');
  assert.match(admin, /renderAuditActions\(r\.body\.actions\)/, '加载审计时刷新筛选');
  assert.match(admin, /登录设备：/, '详情显示设备');
});
