// test/persist/restore-keeps-saved-room.test.js —— 读档期间不许把「还在 24 小时窗口里的房」判成空房
// （维护者 2026-11-29：「保存中的深渊回响房间重启后就消失了」，逐个核对垃圾箱全是 `disposed (empty)`）。
//
// 现场（node-10 YJTW / node-26 BGJK / node-13 SVTG）：
//   06:xx 进程重启 → `[persist] room X restored by fallback`
//   → 2 分钟内 `[lobby] X disposed (empty)` + `tombstone written`
//
// 根因：启动时注册表是空的，restoreLobby 把「会话没回来」的座位标成 left → activeHumans() = 0
//   → 恢复途中的任何一次「空房就解散」（removeMember / 恢复失败收尾）当场把房收掉。
//   而房间文档里明明还挂着 soloHold（24 小时窗口）。
//
// 现在的口径：
//   1. 读档期间（markRestoreStart → releaseRestoredRooms）disposeRoom(…, 'empty') 一律不执行；
//   2. 判空统一走 Lobby.hasLiveHuman()：「只剩离场/离线座位、但 soloHold 窗口还没到」也算还活着；
//   3. 读档收尾时统一判一次：真的没救的才收（并且那时已经被真正的窗口/宽限期覆盖）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { restoreLobby } from '../../server/persist/lobbyState.js';
import { SessionRegistry } from '../../server/net.js';
import { Lobby } from '../../server/lobby.js';
import { DATA } from '../match/harness.js';

process.env.SP_GATE_IGNORE = '1';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const HOUR = 3600_000;
const MIN = 60_000;

function freshLobby(now) {
  // 调用方传的是「取当前时刻的函数」（测试里要随时改 t），不能再包一层 () => now
  const clock = typeof now === 'function' ? now : () => now;
  const registry = new SessionRegistry({ now: clock });
  const lobby = new Lobby({
    registry, getData: () => DATA, log: quiet, now: clock,
    MatchClass: class { constructor(o) { this.opts = o; } start() {} dispose() {} onLeave() {} onDisconnect() {} onReconnect() {} },
  });
  return { registry, lobby };
}

/** 一间「单人深潜保存中」的房间文档：1 个真人、已掉线、24 小时窗口里。 */
function savedEchoArchive(leftAt, { variant = 'deepecho', humans = 1 } = {}) {
  const seats = [
    {
      seat: 0, playerId: 'p_0', name: 'P0', isBot: false, connected: false, ready: false,
      left: false, accountId: 'acc_0',
    },
  ];
  return {
    v: 1,
    sessions: [{ playerId: 'p_0', token: '1'.repeat(32), name: 'P0', roomCode: 'ABCD', accountId: 'acc_0',
      connected: false, disconnectedAt: leftAt, resumeWindowMs: 24 * HOUR }],
    rooms: [{
      code: 'ABCD', mode: 'coop', difficulty: 'HARD', aiPicksLast: false, hostId: 'p_0', capacity: 4,
      version: 'act2autochess', experimental: null, seats,
      matchLive: true, liveRound: 12, livePhase: 'PREP', matchKey: null, matchCount: 1,
      createdAt: leftAt - HOUR, ttlMs: 15 * MIN, noExpire: false, adminCreated: false,
      variant,
      lastHumanLeftAt: leftAt,
      match: { kind: 'local', id: 'L.ABCD.1.x', round: 12, seed: 1 },
    }],
  };
}

test('读档期间：只剩「已离场」座位也不会被当成空房删掉', () => {
  const leftAt = 1_800_000_000_000;
  let t = leftAt + 30 * MIN;
  const { registry, lobby } = freshLobby(() => t);
  // 现场：重启时进程里没有任何会话，座位在文档里就是「离场」这一版（玩家早先已被移出对局）
  const doc = savedEchoArchive(leftAt);
  doc.sessions = [];
  doc.rooms[0].seats[0].left = true;
  doc.rooms[0].seats[0].leftReason = 'afk';
  const out = restoreLobby({ doc, registry, lobby, now: t, log: quiet });
  assert.equal(out.ok, true);
  const room = lobby.rooms.get('ABCD');
  assert.ok(room, '房间恢复出来了（以前这里会因 activeHumans 为空直接 return null）');
  assert.equal(room.seats[0].left, true, '文档里离场的座位读回来仍然离场');
  assert.equal(room.seats[0].leftReason, 'afk', '离场原因跟着回来');
  assert.equal(room.restorePending, true, '读档还没结束 → 冻结中');
  // 真实恢复出来的房间 room.match 仍是 null（对局由 persister 之后才接回来）；
  // 这里补上，代表「对局已经恢复」，窗口判据才用得上。
  room.match = { stub: true };
  // 恢复途中任何一次「空房就解散」都不许生效
  lobby.removeMember(room, 'p_0', { reason: 'expired' });
  lobby.disposeRoom(room, 'empty');
  assert.notEqual(room.disposed, true, '读档期间不许把窗口里的房按 empty 收掉');
  // 判空统一口径：这间房仍然「还活着」（仍在 24 小时窗口里）
  assert.equal(lobby.hasLiveHuman(room), true, '仍在 24 小时窗口里 → 还算活着');
  // 读档收尾：仍然在窗口里 → 保留
  const released = lobby.releaseRestoredRooms({ log: quiet });
  assert.deepEqual(released, [], '收尾时它还有窗口，不该被收');
  assert.notEqual(room.disposed, true, '读档结束后房还在');
  assert.equal(room.restorePending, false, '冻结解除了');
});

test('读档收尾：窗口过了、座位也都离场的保存房才回收（并且记成 expired，不是 empty）', () => {
  const leftAt = 1_800_000_000_000;
  let t = leftAt + 25 * HOUR;   // 已经超过 24 小时
  const { registry, lobby } = freshLobby(() => t);
  // 会话记录已过期（不会被重建），文档里的座位也是离场状态
  const doc = savedEchoArchive(leftAt);
  doc.sessions = [];
  doc.rooms[0].seats[0].left = true;
  doc.rooms[0].seats[0].leftReason = 'expired';
  restoreLobby({ doc, registry, lobby, now: t, log: quiet });
  const room = lobby.rooms.get('ABCD');
  assert.ok(room, '窗口过了但读档期间仍然先恢复出来（不能半路丢）');
  // 真实恢复出来的房间此时 room.match 还是 null（对局由 persister 之后才接回来），
  // 所以窗口判据要能认「座位全离场 + 有 lastHumanLeftAt」这一版；这里补上 match 代表对局已恢复。
  room.match = { stub: true };
  // 读档期间一律算「还活着」（冻结态）—— 这是有意的：恢复途中不做任何判死。
  assert.equal(lobby.hasLiveHuman(room), true, '读档期间永远是冻结态');
  const released = lobby.releaseRestoredRooms({ log: quiet });
  assert.deepEqual(released, ['ABCD'], '收尾时才回收');
  assert.equal(room.disposed, true);
  assert.equal(room.disposeReason, 'expired', '原因记 expired（不是 empty）');
  // 解除冻结之后再问：真的没人了
  assert.equal(lobby.hasLiveHuman(room), false, '已回收的房不再算活着');
});

test('普通同盟房没有保存窗口：读档收尾仍按空房回收（冻结只保护读档途中）', () => {
  const leftAt = 1_800_000_000_000;
  let t = leftAt + 30 * MIN;
  const { registry, lobby } = freshLobby(() => t);
  // 普通房 + 座位都离场 + 没有会话：窗口机制不适用，收尾时就该收
  const doc = savedEchoArchive(leftAt, { variant: null });
  doc.sessions = [];
  doc.rooms[0].seats[0].left = true;
  restoreLobby({ doc, registry, lobby, now: t, log: quiet });
  const room = lobby.rooms.get('ABCD');
  assert.equal(room.restorePending, true);
  lobby.disposeRoom(room, 'empty');           // 途中：被冻结
  assert.notEqual(room.disposed, true, '途中不删');
  const released = lobby.releaseRestoredRooms({ log: quiet });
  assert.deepEqual(released, ['ABCD'], '收尾时普通房照旧回收');
  assert.equal(room.disposeReason, 'empty');
});

test('读档期间有人连回来：房保留，且不再是冻结态', () => {
  const leftAt = 1_800_000_000_000;
  let t = leftAt + 10 * MIN;
  const { registry, lobby } = freshLobby(() => t);
  restoreLobby({ doc: savedEchoArchive(leftAt), registry, lobby, now: t, log: quiet });
  const room = lobby.rooms.get('ABCD');
  // 玩家重连回来：座位重新连上（这里直接改座位，代表 onHello 的重绑）
  room.seats[0].left = false;
  room.seats[0].connected = true;
  assert.equal(lobby.hasLiveHuman(room), true);
  const released = lobby.releaseRestoredRooms({ log: quiet });
  assert.deepEqual(released, []);
  assert.notEqual(room.disposed, true, '有人在，房当然还在');
});
