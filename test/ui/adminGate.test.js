// test/ui/adminGate.test.js — public/js/ui/adminGate.js：游戏内管理员工具能不能打开。
//
// 维护者的规则（2026-12-12 更新）：
//   **房间里的管理员都能打开；观战/隐身观战也可以（只能改别人）。**
//
// 注意 mm/client.js 里有一份同样规则的副本（注入脚本是 IIFE，import 不了 ES 模块，
// 又要同步判断，没法调这里）。那份副本的正确性靠本文件最后一条测试盯着 ——
// 它会去源码里核对判定条件是否还在，改了这边忘了那边就会被这条测试拦下。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { canOpenAdminTools } from '../../public/js/ui/adminGate.js';

/** A store state shaped like public/js/store.js's initial state. */
function state({ adminId = false, gameTool = false, match = null, room = null, myId = 'p1', accountRole = null } = {}) {
  return {
    adminId,
    gameTool,
    accountRole,
    match: match === null ? { public: null, private: null, field: null, result: null, battle: null } : { public: match },
    room,
    me: { playerId: myId },
  };
}

const MATCH = { phase: 'BATTLE' };
const seat = (playerId, extra = {}) => ({ playerId, name: playerId, ...extra });

test('an admin seated in their own match may open the tools', () => {
  const s = state({ adminId: true, gameTool: true, match: MATCH, room: { seats: [seat('p1'), seat('p2')], spectators: [] } });
  assert.equal(canOpenAdminTools(s), true);
});

test('★ an admin WITHOUT tools.game may not open anything, even seated in their match', () => {
  // 维护者 2026-10-31：管理员如果没被授予 tools.game 权限，
  // 连「输入授权码的界面」和「工具界面」都不能打开。
  const s = state({ adminId: true, gameTool: false, match: MATCH, room: { seats: [seat('p1')], spectators: [] } });
  assert.equal(canOpenAdminTools(s), false);
});

test('a normal player never may, even seated in a match', () => {
  const s = state({ adminId: false, gameTool: false, match: MATCH, room: { seats: [seat('p1')], spectators: [] } });
  assert.equal(canOpenAdminTools(s), false);
});

test('an admin in the lobby (no match) may not open the tools', () => {
  const s = state({ adminId: true, gameTool: true, match: null, room: { seats: [seat('p1')], spectators: [] } });
  assert.equal(canOpenAdminTools(s), false);
});

test('an admin waiting in the room, before the match starts, may not', () => {
  const s = state({ adminId: true, gameTool: true, room: { seats: [seat('p1')], spectators: [] } });
  assert.equal(canOpenAdminTools(s), false);
});

test('★ a spectator watching someone else MAY open the tools (2026-12-12)', () => {
  // 维护者实测观战状态下召唤不能用，明确要求观战管理员也能打开面板；
  // 服务端 applyTestCommand 仍会要求显式 targetId 并禁止改自己。
  const s = state({
    adminId: true,
    gameTool: true,
    match: MATCH,
    room: { seats: [seat('p2'), seat('p3')], spectators: [{ playerId: 'p1' }] },
    myId: 'p1',
  });
  assert.equal(canOpenAdminTools(s), true);
});

test('★ a hidden admin-watch spectator MAY open the tools (2026-12-12)', () => {
  // 隐身观战（?adminWatch=1&adminNode=N）既不在 seats 也不在 spectators：
  // 服务端只给本人下发 room.hiddenWatch，判据必须认这个标记。
  const s = state({
    adminId: true,
    gameTool: true,
    match: MATCH,
    room: { seats: [seat('p2')], spectators: [], hiddenWatch: true },
    myId: 'p1',
  });
  assert.equal(canOpenAdminTools(s), true);
});

test('★ 赛事房：owner 在座位 / 观战 / 隐身观战都能开，普通 admin 不能', () => {
  // 维护者 2026-12-22：普通 admin 的管理员功能在赛事房不可用，但最高管理员（owner）的工具
  // 必须在对局内、观战、隐身观战三种状态下都能用。角色来自服务端 welcome 的 accountRole
  // （store），不依赖 window.__SP_ACCOUNT_ROLE 的异步探测。
  const seatRoom = { variant: 'tournament', ownerTools: true, seats: [seat('p1'), seat('p2')], spectators: [] };
  assert.equal(canOpenAdminTools(state({ adminId: true, gameTool: true, accountRole: 'owner', match: MATCH, room: seatRoom, myId: 'p1' })), true, '对局内');

  const specRoom = { variant: 'tournament', ownerTools: true, seats: [seat('p2'), seat('p3')], spectators: [{ playerId: 'p1' }] };
  assert.equal(canOpenAdminTools(state({ adminId: true, gameTool: true, accountRole: 'owner', match: MATCH, room: specRoom, myId: 'p1' })), true, '普通观战');

  const hiddenRoom = { variant: 'tournament', ownerTools: true, seats: [seat('p2')], spectators: [], hiddenWatch: true };
  assert.equal(canOpenAdminTools(state({ adminId: true, gameTool: true, accountRole: 'owner', match: MATCH, room: hiddenRoom, myId: 'p1' })), true, '隐身观战');

  // 普通 admin：三种状态都不行
  for (const room of [seatRoom, specRoom, hiddenRoom]) {
    assert.equal(canOpenAdminTools(state({ adminId: true, gameTool: true, accountRole: 'admin', match: MATCH, room, myId: 'p1' })), false, '普通 admin');
  }
  // 后台关闭 owner 工具：owner 也不行
  assert.equal(canOpenAdminTools(state({ adminId: true, gameTool: true, accountRole: 'owner', match: MATCH, room: { ...seatRoom, ownerTools: false }, myId: 'p1' })), false, '后台关闭');
});

test('a spectator who is ALSO listed in seats may open (still in the room)', () => {
  // 换座位时可能出现「既在 seats 又在 spectators」的瞬时状态；两种身份都在这局里。
  const s = state({
    adminId: true,
    gameTool: true,
    match: MATCH,
    room: { seats: [seat('p1')], spectators: [{ playerId: 'p1' }] },
    myId: 'p1',
  });
  assert.equal(canOpenAdminTools(s), true);
});

test('in a match but with no seat and no spectator entry → refused', () => {
  // 老版本隐身观战可能既不进 seats 也不进 spectators：没有席位就是在看别人打。
  const s = state({ adminId: true, gameTool: true, match: MATCH, room: { seats: [seat('p2')], spectators: [] }, myId: 'p1' });
  assert.equal(canOpenAdminTools(s), false);
});

test('unknown player id (not logged in yet) → refused', () => {
  const s = state({ adminId: true, gameTool: true, match: MATCH, room: { seats: [seat('p1')], spectators: [] }, myId: null });
  assert.equal(canOpenAdminTools(s), false);
});

test('no room / no store state → refused, never throws', () => {
  assert.equal(canOpenAdminTools(null), false);
  assert.equal(canOpenAdminTools(undefined), false);
  assert.equal(canOpenAdminTools({}), false);
  assert.equal(canOpenAdminTools(state({ adminId: true, gameTool: true, match: MATCH, room: null })), false);
});

test('a malformed seats/spectators list does not throw', () => {
  const s = state({ adminId: true, gameTool: true, match: MATCH, room: { seats: [null, undefined, seat('p1')], spectators: [null] } });
  assert.equal(canOpenAdminTools(s), true);
});

test('★ the injected copies still enforce the same conditions', () => {
  // 注入脚本是 IIFE、且需要同步判断，所以那边必须再写一遍。这份测试盯着它们别走样：
  // 少一条（尤其是权限门 gameTool 或 hiddenWatch 那条）就意味着该进来的人进不来、
  // 或不该进来的人又能进来。生产页面由 /mm/client.js 转发到 matchmaker/public/client.js，
  // 两份副本都要守住。
  for (const file of ['mm/client.js', 'matchmaker/public/client.js']) {
    const src = fs.readFileSync(path.join(process.cwd(), file), 'utf8');
    assert.match(src, /function canOpenAdminTools\(st\)/, `${file}: 副本必须还在`);
    assert.match(src, /st\.adminId !== true/, `${file}: ① 身份门`);
    assert.match(src, /st\.gameTool !== true/, `${file}: ①b 权限门`);
    assert.match(src, /!s\.match \|\| !s\.match\.public/, `${file}: ② 必须在对局里`);
    assert.match(src, /room\.hiddenWatch === true/, `${file}: ③ 隐身观战者要能开`);
    assert.match(src, /\(room\.spectators \|\| \[\]\)\.some/, `${file}: ④ 普通观战席要能开`);
    assert.match(src, /\(room\.seats \|\| \[\]\)\.some/, `${file}: ⑤ 座位管理员要能开`);
    // 赛事房：普通 admin 不能开，只有 owner 能（后台开关关闭时 owner 也不能）。
    assert.match(src, /room\.variant === 'tournament'/, `${file}: ⑥ 赛事房要按角色判断`);
    assert.match(src, /room\.ownerTools === false/, `${file}: ⑥ 后台可关闭 owner 工具`);
    assert.match(src, /role !== 'owner'/, `${file}: ⑥ 只有最高管理员`);
    assert.match(src, /s\.accountRole/, `${file}: ⑥ 角色可来自服务端 welcome 的 store`);
  }
});
