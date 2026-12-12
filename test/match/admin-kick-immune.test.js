// test/lobby/admin-kick-immune.test.js —— 管理员不能被移出房间（2026-12-12）。
//
// 维护者：增加管理员不能被踢出房间的功能，以及观战时也是，并增加对应的提示语。
// 服务端三层：
//   * room.kick（房主移出座位）
//   * room.removeSpectator（房主移出观战席，含对局中 HUD 的移除）
//   * g.kickVote（投票移出掉线托管席位；match 侧另有测试）
// 全部回 BAD_TARGET + msg('管理员不能被移出房间')：服务端同时下发 detail / detailMsg，
// 新客户端翻成「管理员不能被移出房间」，旧客户端也不会再只看到通用的「无效的目标」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Lobby } from '../../server/lobby.js';
import { SessionRegistry } from '../../server/net.js';
import { makeMatch } from './harness.js';

process.env.SP_GATE_IGNORE ??= '1';

const silent = { info() {}, warn() {}, error() {}, debug() {} };
/** The server returns a msg() for the player (detailMsg); direct lobby calls expose it as `detail.msgid`. */
const detailId = (r) => (r.detail && typeof r.detail === 'object' ? r.detail.msgid : r.detail);
const WS_OPEN = 1;
function fakeWs() {
  return { readyState: WS_OPEN, bufferedAmount: 0, frames: [], send(data) { this.frames.push(data); }, terminate() {}, close() {} };
}

function setup() {
  const registry = new SessionRegistry();
  const lobby = new Lobby({ registry, log: silent });
  const host = registry.create('Host');
  host.accountId = 'acc_host';
  host.connected = true;
  host.ws = fakeWs();
  assert.deepEqual(lobby.create(host, {
    mode: 'coop', difficulty: 'NORMAL',
    experimental: { revivalEnabled: false, disableSharedPool: false, playerCapacity: 4 },
  }), { ok: true });
  const room = lobby.roomOf(host);
  host.roomCode = room.code;
  return { lobby, registry, room, host };
}

function player(registry, name, { admin = false } = {}) {
  const s = registry.create(name);
  s.accountId = `acc_${name}`;
  s.adminId = admin;
  s.connected = true;
  s.ws = fakeWs();
  return s;
}

test('房主不能移出管理员座位，普通玩家照常可移出', (t) => {
  const { lobby, registry, room, host } = setup();
  t.after(() => lobby.shutdown());
  const admin = player(registry, 'Admin', { admin: true });
  const normal = player(registry, 'Normal');
  assert.deepEqual(lobby.join(admin, { code: room.code }), { ok: true });
  assert.deepEqual(lobby.join(normal, { code: room.code }), { ok: true });

  const adminSeat = room.seatOf(admin.playerId);
  const denied = lobby.kick(host, { seat: adminSeat.seat, playerId: admin.playerId });
  assert.equal(denied.error, 'BAD_TARGET');
  assert.equal(detailId(denied), '管理员不能被移出房间');
  assert.ok(room.seatOf(admin.playerId), '管理员仍在座位上');
  assert.equal(adminSeat.left, false);

  // 房主端的 playerId 过期（管理员重连换了 id）：仍按当前座位判管理员，不能退化成「无效的目标」。
  const stale = lobby.kick(host, { seat: adminSeat.seat, playerId: 'p_stale_from_old_page' });
  assert.equal(stale.error, 'BAD_TARGET');
  assert.equal(detailId(stale), '管理员不能被移出房间');

  const normalSeat = room.seatOf(normal.playerId);
  assert.deepEqual(lobby.kick(host, { seat: normalSeat.seat, playerId: normal.playerId }), { ok: true });
  assert.equal(room.seatOf(normal.playerId), null, '普通玩家照常被移出');
});

test('房主不能移出管理员观战者，普通观战者照常可移出', (t) => {
  const { lobby, registry, room, host } = setup();
  t.after(() => lobby.shutdown());
  const admin = player(registry, 'SpecAdmin', { admin: true });
  const normal = player(registry, 'SpecNormal');
  assert.deepEqual(lobby.spectate(admin, { code: room.code }), { ok: true });
  assert.deepEqual(lobby.spectate(normal, { code: room.code }), { ok: true });
  assert.equal(room.spectatorOf(admin.playerId).admin, true, '观战席要记管理员身份');

  const denied = lobby.removeSpectator(host, { playerId: admin.playerId });
  assert.equal(denied.error, 'BAD_TARGET');
  assert.equal(detailId(denied), '管理员不能被移出房间');
  assert.ok(room.spectatorOf(admin.playerId), '管理员观战席仍在');

  assert.deepEqual(lobby.removeSpectator(host, { playerId: normal.playerId }), { ok: true });
  assert.equal(room.spectatorOf(normal.playerId), null, '普通观战者照常被移出');
});

test('管理员观战席在 room.state 里带 admin 标记（前端据此禁用移除按钮）', (t) => {
  const { lobby, registry, room, host } = setup();
  t.after(() => lobby.shutdown());
  const admin = player(registry, 'SpecAdmin2', { admin: true });
  assert.deepEqual(lobby.spectate(admin, { code: room.code }), { ok: true });
  const st = room.toState(Date.now(), host.playerId);
  const row = st.spectators.find((s) => s.playerId === admin.playerId);
  assert.ok(row);
  assert.equal(row.admin, true);
});

test('管理员可以无视普通观战人数上限（普通玩家仍受上限）', (t) => {
  const { lobby, registry, room } = setup();
  t.after(() => lobby.shutdown());
  const limit = room.spectatorLimit();
  for (let i = 0; i < limit; i++) {
    const s = player(registry, `Spec${i}`);
    assert.deepEqual(lobby.spectate(s, { code: room.code }), { ok: true });
  }
  const admin = player(registry, 'SpecAdmin3', { admin: true });
  assert.deepEqual(lobby.spectate(admin, { code: room.code }), { ok: true }, '管理员越过观战上限');
  assert.ok(room.spectatorOf(admin.playerId));

  const extra = player(registry, 'SpecExtra');
  const denied = lobby.spectate(extra, { code: room.code });
  assert.equal(denied.error, 'ROOM_FULL', '普通玩家仍然受上限限制');
});

test('管理员从座位「转为观战」也能越过普通观战上限', (t) => {
  const { lobby, registry, room } = setup();
  t.after(() => lobby.shutdown());
  const admin = player(registry, 'SeatAdmin', { admin: true });
  assert.deepEqual(lobby.join(admin, { code: room.code }), { ok: true });
  const limit = room.spectatorLimit();
  for (let i = 0; i < limit; i++) assert.deepEqual(lobby.spectate(player(registry, `Filler${i}`), { code: room.code }), { ok: true });
  assert.deepEqual(lobby.becomeSpectator(room, admin), { ok: true }, '管理员转为观战不受上限限制');
  assert.ok(room.spectatorOf(admin.playerId));
  assert.equal(room.spectatorOf(admin.playerId).admin, true);
});

test('投票移出：管理员永远不是候选，_removeIdle 也不会移除管理员', (t) => {
  const h = makeMatch({ mode: 'coop', humans: 2, bots: 0, seed: 21, fake: true });
  t.after(() => h.m.dispose());
  h.start(); h.toPrep(1);
  const [proposer, target] = [...h.m.players.values()];
  target.adminId = true;
  target.connected = false;
  target.offlineAutoplay = true;
  target.autoplay = true;

  assert.equal(h.m.kickTargetEligible(target), false, '管理员不在投票候选里');
  const res = h.m.handle(proposer.playerId, { t: 'g.kickVote', targetId: target.playerId });
  assert.equal(res.error, 'BAD_TARGET');
  assert.equal(detailId(res), '管理员不能被移出房间');
  assert.equal(h.m.kickVote, null);

  h.m._removeIdle(target, 'kicked');
  assert.equal(target.left, false, '投票路径也不能移除管理员');
  assert.notEqual(target._idleKicked, true);
});
