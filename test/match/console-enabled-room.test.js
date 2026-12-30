// 节点控制台与「管理后台」房间列表：已开启控制台功能（experimental.cheatConsole）的状态显示。
//
// 背景（维护者 2026-12-21）：运维在这两个房间里只看得到「等待中 / 对局中」，
// 看不出哪几间开了作弊控制台 —— 而这几局的对局记录 / 深潜排行榜口径与常规房不同，排查时必须一眼可见。
//
// 数据链路：节点把 experimental 写进 Redis 房间文档（lobbyState.roomDoc，早已如此），
// matchmaker.roomInfo() 只读派生 cheatConsole → content/rooms.json → 两个房间列表。
// 这里钉住三件事：
//   1. 节点侧无需改动：房间文档本来就有 experimental，上报/路由/匹配口径不变；
//   2. roomInfo 输出 cheatConsole，但不是匹配 / 跳转维度；
//   3. 两个界面用同一句文案、同一种角标，并在统计行报数。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

const lobbyState = read('server/persist/lobbyState.js');
const experimental = read('shared/experimental.js');
const mm = read('matchmaker/server.js');
const dashApp = read('dashboard/public/app.js');
const dashHtml = read('dashboard/public/index.html');
const adminHtml = read('matchmaker/public/admin.html');

test('节点侧不用改：房间文档本来就存 experimental，作弊控制台是合法房间选项', () => {
  assert.match(lobbyState, /experimental: room\.experimental,/, 'lobbyState 要把 experimental 写进房间文档');
  assert.match(experimental, /'cheatConsole'/, 'cheatConsole 要在 shared/experimental.js 登记为合法选项');
});

test('matchmaker.roomInfo 只读派生 cheatConsole，不进匹配/跳转维度', () => {
  assert.match(mm, /cheatConsole: doc\.experimental\?\.cheatConsole === true/, 'roomInfo 要带出房间级控制台开关');
  const at = mm.indexOf('cheatConsole: doc.experimental?');
  assert.ok(at > 0, '派生点要在 roomInfo 里');
  const block = mm.slice(at - 200, at + 220);
  assert.match(block, /只读派生/, '注释要明确它不改变任何行为');
  for (const route of ['/api/resolve-room', '/api/room-redirect', '/api/find-room']) {
    const r = mm.indexOf(`pathname === '${route}'`);
    assert.ok(r > 0, `${route} 还在`);
    const next = mm.indexOf('if (pathname ===', r + 10);
    assert.doesNotMatch(mm.slice(r, next > r ? next : r + 1200), /cheatConsole/, `${route} 不得按控制台开关挑房`);
  }
});

test('两个房间列表：同一句「控制台已开启」角标 + 统计行报数', () => {
  for (const [name, src] of [['节点控制台', dashApp], ['管理后台', adminHtml]]) {
    assert.match(src, /cheatConsole \? '<span class="room-console"/, `${name} 要按 cheatConsole 显示角标`);
    assert.match(src, /控制台已开启/, `${name} 的角标文案`);
    assert.match(src, /experimental\.cheatConsole/, `${name} 的 tooltip 要说清开关来源`);
    assert.match(src, /这一局不记入对局记录、不进深渊回响排行榜/, `${name} 的 tooltip 要说清记分口径`);
    assert.match(src, /控制台 ' \+ /, `${name} 的统计行要给出间数`);
    assert.match(src, /capBadge \+ adminBadge \+ consoleBadge \+ holdBadge/, `${name} 的角标挂在房间号后面`);
  }
});

test('两边的 .room-console 样式都在（橙色，区别于管理员蓝 / 深潜紫）', () => {
  assert.match(dashHtml, /\.room-console\{/, '节点控制台的样式');
  assert.match(adminHtml, /#roomBody \.room-console\{/, '管理后台的样式');
  assert.match(dashHtml, /rgba\(246,163,41,\.5\)/, '橙色边框与管理后台一致');
  assert.match(adminHtml, /rgba\(246,163,41,\.5\)/, '橙色边框与节点控制台一致');
});
