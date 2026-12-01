// test/persist/saved-run-restorable.test.js —— 「对局已结束但存档还在」的房间，也要能被 /api/account/room 找到
// （维护者 2026-11-30：修正「更新重启导致玩家保存的单人房间被销毁」，并要求有窗口提示是否返回房间）。
//
// 前端的窗口提示依赖 `/mm/api/account/room` 认得那间房：
//   * 大厅右上角「恢复深潜 · 还剩 N 小时」；
//   * 点「创建房间」时的那次探测（有存档就弹选择框）。
// 而 matchmaker 的 account.cjs 以前写的是 `if (room.started !== true) continue;` ——
// 一局打完（放弃 / 团灭）之后 `started` 就是 false，整间房被跳过：
// 服务端明明还留着存档，玩家界面上却什么都没有。这里钉住那条判据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../../matchmaker/account.cjs', import.meta.url), 'utf8');

/** 取 `/api/account/room` 里那段「遍历节点房间」的循环体（到下一个 return 之前）。 */
function accountRoomBody() {
  const start = src.indexOf("pathname === '/api/account/room'");
  assert.ok(start > 0, '必须能找到 /api/account/room 的处理段');
  const end = src.indexOf('by: \'name-legacy\'', start);
  assert.ok(end > start, '必须能找到该处理段的结尾');
  return src.slice(start, end);
}

test('判据不再只看 started：带 soloHold 的（对局已结束的）保存房也算可恢复', () => {
  const body = accountRoomBody();
  assert.match(body, /room\.started !== true && !room\.soloHold/, '跳过条件必须给 soloHold 留口子');
  assert.doesNotMatch(body, /if \(room\.started !== true\) continue;/, '旧的「只看 started」必须已被替换');
});

test('命中后把 soloHold 一起带回页面（大厅据此写「还剩 N 小时」）', () => {
  const body = accountRoomBody();
  assert.match(body, /room\.soloHold/, '房间的 soloHold 必须参与判定或下发');
  assert.match(body, /named\(room\.code, n\.n, room\.soloHold/, '命中时要把它带给页面');
});

test('账号 ID 仍是唯一可信判据：昵称兜底只用于纯旧数据', () => {
  const body = accountRoomBody();
  const uidIdx = body.indexOf('String(p.accountId) === uid');
  assert.ok(uidIdx > 0, '要有账号 ID 精确匹配');
  assert.match(body, /任何.*accountId|anyHasAccount/, '昵称兜底必须先确认整间房都没有 accountId');
});
