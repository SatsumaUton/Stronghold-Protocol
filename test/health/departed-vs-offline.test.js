// test/health/departed-vs-offline.test.js —— 「被移出」和「离线」不是同一个状态（维护者 2026-11-29）。
//
// 背景：LCRN 那种房（一人挂机被移出、一人掉线保存中）在控制台/后台显示成两条一模一样的
// 「离线」。原因有两处：
//   · matchmaker roomInfo() 的 offline 把 left === true 的座位也算进去，players[].connected
//     丢掉了 left 这个维度；
//   · lobby.stats()（/healthz 的 humans/offline）用 `!s.left` 直接 continue，离场的人凭空消失。
// 现在三档互不重叠：在线 / 离线（未离场掉线，等重连）/ 已离场（left，附原因 leftReason）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ROOT = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]):/, '$1:');
const read = (rel) => readFileSync(`${ROOT}/${rel}`, 'utf8');

test('lobby.stats：在线 / 离线 / 已离场三档分开，离场不再被 continue 掉', () => {
  const src = read('server/lobby.js');
  const i = src.indexOf('  stats() {');
  assert.ok(i > 0, '找得到 stats()');
  const body = src.slice(i, src.indexOf('\n  }', i));
  assert.match(body, /if \(s\.left\) \{ departed\+\+; continue; \}/, '离场单独计 departed');
  assert.match(body, /if \(s\.connected\) humans\+\+; else offline\+\+;/, '在线/离线分流');
  assert.match(body, /humans, offline, departed, bots, spectators/, '返回值带 departed');
  // 离场必须在 connected 判定**之前**分流，否则「离场 + connected=false」会被算成离线
  assert.ok(body.indexOf('departed++') < body.indexOf('offline++'), '离场先于离线判定');
});

test('matchmaker roomInfo：offline 不含已离场，players 带 left / leftReason', () => {
  const src = read('matchmaker/server.js');
  assert.match(src, /const humans = seatList\.filter\(\(s\) => !s\.isBot && s\.left !== true && s\.connected !== false\)\.length;/, 'humans 排除离场');
  assert.match(src, /const offline = seatList\.filter\(\(s\) => !s\.isBot && s\.left !== true && s\.connected === false\)\.length;/, 'offline 排除离场');
  assert.match(src, /const departed = seatList\.filter\(\(s\) => !s\.isBot && s\.left === true\)\.length;/, 'departed 单独计');
  assert.match(src, /const bots = seatList\.filter\(\(s\) => s\.isBot\)\.length;/, 'AI 单独计');
  assert.match(src, /left: s\.left === true,/, 'players[] 带 left');
  assert.match(src, /leftReason: s\.leftReason/, 'players[] 带离场原因');
  assert.match(src, /humans, offline, departed, bots, players/, 'roomInfo 返回 departed');
});

test('离场原因：座位字段进存档，room.state 之外的地方也说得清', () => {
  const state = read('server/persist/lobbyState.js');
  assert.match(state, /'leftReason'/, 'leftReason 在 SEAT_FIELDS 里（跟着座位进 Redis）');
  assert.match(state, /export const LEFT_REASONS = Object\.freeze\(\[/, '离场原因词表导出');
  for (const r of ['afk', 'kicked', 'left', 'expired', 'timeout', 'switch']) {
    assert.match(state, new RegExp(`'${r}'`), `词表含 ${r}`);
  }
  const lobby = read('server/lobby.js');
  assert.match(lobby, /removeMember\(room, playerId, \{ reason = null \} = \{\}\)/, 'removeMember 收 reason');
  assert.match(lobby, /if \(reason\) seat\.leftReason = reason;/, '原因落脚在 seat.leftReason');
});

test('两处界面都按 left 分流显示，不再只看 connected', () => {
  const dash = read('dashboard/public/app.js');
  assert.match(dash, /p\.left === true/, '控制台先看 left');
  assert.match(dash, /已离场/, '显示「已离场」');
  assert.match(dash, /挂机移出/, '带上离场原因');
  assert.match(dash, /const departed = h \? \(h\.departed \?\? 0\) : 0;/, '节点卡片读 departed');
  const admin = read('matchmaker/public/admin.html');
  assert.match(admin, /p\.left === true/, '后台先看 left');
  assert.match(admin, /已离场/, '后台也显示「已离场」');
  const css = read('shared/admin-ui/room-tags.css');
  assert.match(css, /\.room-player\.is-left/, '离场胶囊有自己的样式');
  const dsrv = read('dashboard/server.js');
  assert.match(dsrv, /departed: Number\(h\.departed\) \|\| 0,/, '节点行带 departed');
  assert.match(dsrv, /departed: nodes\.reduce\(\(s, x\) => s \+ \(x\.departed \|\| 0\), 0\)/, '汇总带 departed');
});
