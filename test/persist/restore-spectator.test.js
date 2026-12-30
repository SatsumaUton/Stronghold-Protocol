// test/persist/restore-spectator.test.js —— 观战玩家跨重启（2026-12-12）。
//
// 维护者：观战玩家不像对局中的玩家一样重启后还在对局里观战。
//
// 根因：普通房没有实验选项时存档里的 `experimental` 是 **null**，`roomFrom()` 的
// `isExperimental(null)` 不成立，于是普通房走 `fallbackRoom()`；fallback 会恢复玩家座位，
// 但曾经把 `room.spectators` 直接清空 —— 观战席就这样丢了。
// 修法：fallback 也按仍在本房间的会话恢复观战席；观战者身份 / admin / owner 标记与 roomFrom 同口径。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Lobby } from '../../server/lobby.js';
import { SessionRegistry } from '../../server/net.js';
import { snapshotLobby, restoreLobby } from '../../server/persist/lobbyState.js';
import { DATA } from '../match/harness.js';

process.env.SP_GATE_IGNORE = '1';
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

/** A Match stand-in: only what the room / restore path touches. */
class StubMatch {
  constructor(opts) { this.opts = opts; this.round = 1; this.phase = 'PREP'; this.spectators = new Map(); }
  start() {}
  dispose() {}
  addSpectator(id) { this.spectators.set(id, true); }
}

function setup() {
  const registry = new SessionRegistry();
  const lobby = new Lobby({ registry, MatchClass: StubMatch, getData: () => DATA, log: quiet });
  const host = registry.create('Host');
  host.accountId = 'acc_host';
  host.connected = true;
  assert.deepEqual(lobby.create(host, { mode: 'coop', difficulty: 'NORMAL' }), { ok: true });
  const room = lobby.roomOf(host);
  const spec = registry.create('Spec');
  spec.accountId = 'acc_spec';
  spec.adminId = true;
  spec.connected = true;
  assert.deepEqual(lobby.join(spec, { code: room.code }), { ok: true });
  assert.deepEqual(lobby.becomeSpectator(room, spec), { ok: true });
  assert.equal(room.spectators.length, 1);
  room.matchKey = 'k1';
  assert.equal(lobby.startMatch(room, 'k1', null).ok, true);
  return { registry, lobby, room, host, spec };
}

function snapshot(registry, lobby, room) {
  return snapshotLobby({
    registry, lobby, kind: 'local',
    matchRef: () => ({ kind: 'local', id: `L.${room.code}.1.x`, seed: 1, matchNo: 1 }),
  });
}

test('普通房（experimental = null）恢复后观战席和会话都回来', (t) => {
  const a = setup();
  t.after(() => a.lobby.shutdown());
  const doc = snapshot(a.registry, a.lobby, a.room);
  assert.equal(doc.rooms[0].experimental, null, '前置：普通房确实没有实验选项');

  const registry2 = new SessionRegistry();
  const lobby2 = new Lobby({ registry: registry2, MatchClass: StubMatch, getData: () => DATA, log: quiet });
  t.after(() => lobby2.shutdown());
  const res = restoreLobby({ doc, registry: registry2, lobby: lobby2, log: quiet });
  assert.equal(res.ok, true);
  assert.equal(res.rooms, 1);
  const room2 = lobby2.rooms.get(a.room.code);
  assert.ok(room2, '房间恢复');
  assert.deepEqual(room2.spectators.map((s) => s.playerId), [a.spec.playerId], '观战席恢复');
  assert.equal(room2.spectators[0].admin, true, '管理员观战标记也恢复');
  const session2 = registry2.byId(a.spec.playerId);
  assert.equal(session2?.roomCode, a.room.code, '观战会话仍指向这个房间');
  assert.equal(lobby2.roomOf(session2)?.code, a.room.code, '观战者 roomOf 回到原房');
});

test('恢复后的 Match 也带观战席（startMatch 的 spectators 参数）', (t) => {
  const a = setup();
  t.after(() => a.lobby.shutdown());
  const doc = snapshot(a.registry, a.lobby, a.room);
  const registry2 = new SessionRegistry();
  const lobby2 = new Lobby({ registry: registry2, MatchClass: StubMatch, getData: () => DATA, log: quiet });
  t.after(() => lobby2.shutdown());
  restoreLobby({ doc, registry: registry2, lobby: lobby2, log: quiet });
  const room2 = lobby2.rooms.get(a.room.code);
  // 与 persister.restoreLocal 同一条 startMatch(restore) 调用
  assert.equal(lobby2.startMatch(room2, 'k1', null, {
    restore: { seed: 1, matchNo: 1, seats: doc.rooms[0].seats, apply: () => true },
  }).ok, true);
  assert.deepEqual(room2.match.opts.spectators, [a.spec.playerId], '恢复的对局把观战席交给 Match');
});

test('即使走 fallback，观战席也不再被清空', (t) => {
  const a = setup();
  t.after(() => a.lobby.shutdown());
  const doc = snapshot(a.registry, a.lobby, a.room);
  // 故意把 experimental 改成不合法，强制 fallbackRoom
  doc.rooms[0].experimental = 'broken';
  const registry2 = new SessionRegistry();
  const lobby2 = new Lobby({ registry: registry2, MatchClass: StubMatch, getData: () => DATA, log: quiet });
  t.after(() => lobby2.shutdown());
  restoreLobby({ doc, registry: registry2, lobby: lobby2, log: quiet });
  const room2 = lobby2.rooms.get(a.room.code);
  assert.ok(room2, '房间仍然恢复');
  assert.deepEqual(room2.spectators.map((s) => s.playerId), [a.spec.playerId], 'fallback 也保留观战席');
  assert.equal(registry2.byId(a.spec.playerId)?.roomCode, a.room.code);
});
