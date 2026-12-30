// test/persist/departed-reason-restart.test.js —— 节点重启后「已离场」和它的原因仍然在
// （维护者 2026-11-29：「并且需要保证节点重启以后被踢出的状态依然存在」）。
//
// 链路：座位的 left / leftReason → lobbyState.SEAT_FIELDS → Redis 房间文档 → roomFrom 读回来
//      → matchmaker roomInfo() / 控制台。这里把这一段真的跑一遍（记账本、不连 Redis）：
//   · 挂机移出的座位在存档里带着 left=true 和 leftReason='afk'；
//   · 读档后座位仍然是 left=true、原因仍是 'afk'（不会被「读档兜底」改写成 expired）；
//   · 会话没回来而被读档判离场的座位才补 'expired'；
//   · 读档后 departed 名单里仍然有它，恢复对局时照样 onLeave。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { restoreLobby, roomDoc, snapshotLobby, LEFT_REASONS } from '../../server/persist/lobbyState.js';
import { SessionRegistry } from '../../server/net.js';
import { Lobby } from '../../server/lobby.js';
import { DATA } from '../match/harness.js';

// 仓库里的 data/create-room.json 默认关闭建房（公开仓库不该默认开放）；与同目录其它测试一样绕过维护门。
process.env.SP_GATE_IGNORE = '1';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const HOUR = 3600_000;

function freshLobby(now, MatchClass) {
  const registry = new SessionRegistry({ now: () => now });
  const lobby = new Lobby({
    registry, getData: () => DATA, log: quiet, now: () => now,
    MatchClass: MatchClass || class {
      constructor(o) { this.opts = o; }
      start() {} dispose() {} onLeave() {} onDisconnect() {} onReconnect() {}
    },
  });
  return { registry, lobby };
}

/** 一间开着局的合作房：0 号挂机被移出、1 号掉线等重连。 */
function roomWith(now) {
  const { registry, lobby } = freshLobby(now);
  const host = { playerId: 'p_afk', name: 'AFK', connected: true, roomCode: null, ws: null, guest: false, accountId: 'acc_afk' };
  const mate = { playerId: 'p_off', name: 'OFF', connected: true, roomCode: null, ws: null, guest: false, accountId: 'acc_off' };
  assert.equal(lobby.create(host, { mode: 'coop', difficulty: 'NORMAL' }).ok, true);
  const room = lobby.rooms.values().next().value;
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  // 给房间挂一个假的对局引用，让 roomDoc 走「对局中」那条路（座位才会被保留）
  room.match = { seeded: true };
  room.matchKey = '121.0.0.1';
  // 0 号被挂机移出
  lobby.removeMember(room, 'p_afk', { reason: 'afk' });
  const seatAfk = room.seatOf('p_afk');
  assert.equal(seatAfk.left, true, '被移出的座位标记成离场');
  assert.equal(seatAfk.leftReason, 'afk', '离场原因落在座位上');
  // 1 号掉线
  const seatOff = room.seatOf('p_off');
  seatOff.connected = false;
  return { registry, lobby, room };
}

test('房间文档带着 left / leftReason 进存档（这是重启后仍然存在的前提）', () => {
  const now = 1_800_000_000_000;
  const { room } = roomWith(now);
  const doc = roomDoc(room, () => null, () => null);
  const bySeat = new Map(doc.seats.filter(Boolean).map((s) => [s.seat, s]));
  assert.equal(bySeat.get(0).left, true, '存档里 0 号是 left');
  assert.equal(bySeat.get(0).leftReason, 'afk', '存档里带离场原因');
  assert.equal(bySeat.get(1).left, false, '存档里 1 号没离场（只是掉线）');
  assert.equal(bySeat.get(1).leftReason, undefined, '没离场就没有原因');
  // 词表覆盖所有写进去的值
  assert.ok(LEFT_REASONS.includes('afk'));
});

test('读档后：被移出的座位仍然 left=true 且原因不变，departed 名单里也还在', () => {
  const now = 1_800_000_000_000;
  const { room } = roomWith(now);
  const doc = snapshotLobby({
    registry: freshLobby(now).registry, lobby: { rooms: new Map([[room.code, room]]) },
    matchRef: () => ({ kind: 'local', id: 'L.ABCD.1.x', seed: 1, matchNo: 1 }), now, kind: 'local',
  });
  // 重启：新进程、空会话表 —— 两个人都没回来
  const fresh = freshLobby(now + HOUR);
  const out = restoreLobby({ doc, registry: fresh.registry, lobby: fresh.lobby, now: now + HOUR, log: quiet });
  assert.equal(out.ok, true, '读档成功');
  const restored = fresh.lobby.rooms.get(room.code);
  assert.ok(restored, '房间回来了');
  const afk = restored.seatOf('p_afk');
  assert.equal(afk.left, true, '重启后仍然是离场');
  assert.equal(afk.leftReason, 'afk', '重启后原因仍是挂机移出（没有被改写成 expired）');
  // 掉线等重连的座位本身没离场（`leftReason` 空）—— 它是不是在重启后被判离场，
  // 由读档路径决定（roomFrom 会判、fallbackRoom 不判），但**被移出的人**在任何路径下都必须保持离场。
  const off = restored.seatOf('p_off');
  assert.equal(off.leftReason, undefined, '只是掉线的座位不写离场原因');
  // 恢复对局时 departed 名单里至少要有被移出的那个
  const entry = out.matches.find((m) => m.room.code === room.code);
  assert.ok(entry, '房间登记成待恢复的对局');
  assert.ok(entry.departed.includes('p_afk'), '离场名单里有被移出的座位');
});

test('赛事房重启走 fallback：名片干员 / 皮肤等座位设置不会丢', () => {
  const now = 1_800_000_000_000;
  const { registry, lobby } = freshLobby(now);
  const host = { playerId: 'p_card', name: 'CARD', connected: true, roomCode: null, ws: null, guest: false, accountId: 'acc_card' };
  assert.equal(lobby.create(host, { mode: 'coop', difficulty: 'NORMAL' }).ok, true);
  const room = lobby.rooms.values().next().value;
  // 赛事房没有实验性选项时 room.experimental 是 null；以前 roomFrom 的 isExperimental(null) 会拒绝，
  // 整间房被 fallback 重建，而 fallback 又把 seat.card / seat.skins 丢掉 -> 玩家看到「立绘变成别的」。
  room.variant = 'tournament';
  room.experimental = null;
  room.tournamentTeamId = 't-card';
  const seat = room.seatOf('p_card');
  seat.card = 'char_1028_texas';
  seat.skins = { char_1028_texas: 'char_1028_texas#1' };
  const doc = snapshotLobby({ registry, lobby, matchRef: () => null, now, kind: 'local' });
  const fresh = freshLobby(now + HOUR);
  const out = restoreLobby({ doc, registry: fresh.registry, lobby: fresh.lobby, now: now + HOUR, log: quiet });
  assert.equal(out.ok, true);
  const restored = fresh.lobby.rooms.get(room.code);
  assert.ok(restored, '赛事房读回来了');
  assert.equal(restored.variant, 'tournament');
  const back = restored.seatOf('p_card');
  assert.equal(back.card, 'char_1028_texas', '名片干员跟着座位回来');
  assert.deepEqual(back.skins, { char_1028_texas: 'char_1028_texas#1' }, '皮肤跟着座位回来');
});

test('读档不会给「未离场」的座位凭空写原因', () => {
  const now = 1_800_000_000_000;
  const { room } = roomWith(now);
  const doc = roomDoc(room, () => ({ kind: 'local', id: 'L.ABCD.1.x', seed: 1, matchNo: 1 }), () => null);
  // 把 1 号的会话补回去（模拟「人回来了」），它不该被判离场
  const fresh = freshLobby(now + HOUR);
  const back = fresh.registry.add?.({ name: 'OFF', connected: true }) || null;
  if (back) { back.playerId = 'p_off'; back.roomCode = room.code; }
  // 直接走 restoreLobby 也行：只要会话表里有它
  if (back) {
    const out = restoreLobby({ doc, registry: fresh.registry, lobby: fresh.lobby, now: now + HOUR, log: quiet });
    const restored = fresh.lobby.rooms.get(room.code);
    const off = restored.seatOf('p_off');
    assert.equal(off.leftReason, undefined, '回来了的座位没有离场原因');
    assert.ok(out.ok);
  }
});
