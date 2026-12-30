// test/match/spectate-identity.test.js — 观战/进房的「一个人只有一条记录」保证。
//
// 背景（2026-12-05，维护者观战 HTMN）：进房看到两个「自己」，退出后还剩一个。
// 根因有两层：旧版本（0.4.1）spectate 会把同一人 push 两次；新版还有一条路径——
// 玩家在（进行中的）对局里离开后座位仍在，再去观战同一间房会多挂一条观战席。
// 约定：身份 = accountId（登录）> reconnect token（游客的唯一身份）> playerId；绝不按名字。
process.env.SP_GATE_IGNORE = '1';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Lobby } from '../../server/lobby.js';
import { SessionRegistry } from '../../server/net.js';
import { getData, getVersionData } from '../../server/data.js';
import { DIFFICULTIES, modeIdFor } from '../../shared/constants.js';
import { DEFAULT_VERSION, VERSIONS, versionById } from '../../shared/versions.js';

const VANILLA = 'a0'.repeat(32);
const CS = { 'act2autochess@V2_1': 'b1'.repeat(32), act1autochess: 'c1'.repeat(32), 'act1autochess@V1_1': 'd1'.repeat(32), 'act3autochess@V3_1': 'e1'.repeat(32), 'act3autochess@V3_1_1': 'f1'.repeat(32) };
const ALL = VERSIONS.map((v) => v.id);
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

function versionStub() {
  const ids = ALL;
  const csOf = (id) => (id === DEFAULT_VERSION ? VANILLA : CS[id]);
  const data = (id) => (id === DEFAULT_VERSION ? getData() : getVersionData(id));
  return {
    ids, defaultId: DEFAULT_VERSION, nonDefault: ids.filter((id) => id !== DEFAULT_VERSION),
    isEnabled: (id) => ids.includes(id), csOf,
    content: (id) => (id === DEFAULT_VERSION
      ? Object.freeze({ cs: VANILLA, vanilla: true, plugins: Object.freeze([]) })
      : Object.freeze({ cs: CS[id], vanilla: true, version: id, plugins: Object.freeze([]) })),
    data, dataOfCs: (cs) => { const id = ids.find((x) => csOf(x) === cs); return id ? data(id) : null; },
    offered: (id, mode) => (versionById(id).roomModes.includes(mode)
      ? DIFFICULTIES.filter((d) => Object.hasOwn(data(id).config.modes, modeIdFor(mode, d))) : []),
  };
}

function harness() {
  const registry = new SessionRegistry();
  const lobby = new Lobby({
    registry, log: quiet,
    MatchClass: class { constructor(o) { this.opts = o; } start() {} dispose() {} onLeave() {} onReconnect() {} addSpectator() {} },
    content: { cs: VANILLA }, getData, versions: versionStub(),
  });
  return { lobby, registry };
}

function member(lobby, registry, { name = 'P', accountId = null, token = null, guest = false } = {}) {
  const s = registry.create(name);
  s.connected = true;
  s.guest = guest || !accountId;
  s.accountId = accountId;
  if (token) s.token = token;
  s.adminId = false;
  return s;
}

function newRoom(lobby, host) {
  // 建房要求非游客账号（maintenanceGate 已在文件顶部放行）
  assert.equal(host.guest, false);
  assert.deepEqual(lobby.create(host, { mode: 'coop', difficulty: 'NORMAL' }), { ok: true });
  return lobby.roomOf(host);
}

test('同一会话重复观战：只留一条观战记录', () => {
  const { lobby, registry } = harness();
  const host = member(lobby, registry, { name: 'H', accountId: 'acc_h' });
  const room = newRoom(lobby, host);
  const w = member(lobby, registry, { name: 'W', accountId: 'acc_w' });
  assert.deepEqual(lobby.spectate(w, { code: room.code }), { ok: true });
  assert.deepEqual(lobby.spectate(w, { code: room.code }), { ok: true });
  assert.equal(room.spectators.filter((s) => s.playerId === w.playerId).length, 1);
});

test('同账号新会话（刷新/换设备）观战：接管旧观战席，仍只一条', () => {
  const { lobby, registry } = harness();
  const host = member(lobby, registry, { name: 'H', accountId: 'acc_h' });
  const room = newRoom(lobby, host);
  const w1 = member(lobby, registry, { name: 'W', accountId: 'acc_w' });
  assert.deepEqual(lobby.spectate(w1, { code: room.code }), { ok: true });
  const w2 = member(lobby, registry, { name: 'W', accountId: 'acc_w' });
  assert.deepEqual(lobby.spectate(w2, { code: room.code }), { ok: true }, '同账号应能取回观战席');
  assert.equal(room.spectators.length, 1, '只有一条观战记录');
  assert.equal(room.spectators[0].playerId, w2.playerId, '记录属于新会话');
});

test('游客按 reconnect token 认人：刷新（新 playerId、同 token）不会多一条', () => {
  const { lobby, registry } = harness();
  const host = member(lobby, registry, { name: 'H', accountId: 'acc_h' });
  const room = newRoom(lobby, host);
  const g1 = member(lobby, registry, { name: 'G', token: 'tok_guest_1' });
  assert.equal(g1.guest, true);
  assert.deepEqual(lobby.spectate(g1, { code: room.code }), { ok: true });
  const g2 = member(lobby, registry, { name: 'G', token: 'tok_guest_1' });
  assert.deepEqual(lobby.spectate(g2, { code: room.code }), { ok: true });
  assert.equal(room.spectators.length, 1, '同 token 的游客视为同一人');
  assert.equal(room.spectators[0].token, 'tok_guest_1');
});

test('座位还在（对局中离开留下的座位）时，同一身份不能再挂观战席', () => {
  const { lobby, registry } = harness();
  const host = member(lobby, registry, { name: 'H', accountId: 'acc_h' });
  const room = newRoom(lobby, host);
  const p = member(lobby, registry, { name: 'P', accountId: 'acc_p' });
  assert.deepEqual(lobby.join(p, { code: room.code }), { ok: true });
  const seat = room.seatOf(p.playerId);
  seat.left = true; // 模拟他离开了这局（座位留给重连/结算）
  room.match = {};  // 对局在跑

  const same = member(lobby, registry, { name: 'P', accountId: 'acc_p' });
  const r = lobby.spectate(same, { code: room.code });
  assert.equal(r.error, 'ROOM_STARTED');
  assert.equal(room.spectators.length, 0, '不该新增观战记录（以前会多一个“自己”）');
  assert.ok(room.seatOf(p.playerId), '座位还在（给重连/结算）');
});

test('观战者转为玩家：落座后观战记录被撤掉，不会「座位 + 观战」两条', () => {
  const { lobby, registry } = harness();
  const host = member(lobby, registry, { name: 'H', accountId: 'acc_h' });
  const room = newRoom(lobby, host);
  const w = member(lobby, registry, { name: 'W', accountId: 'acc_w' });
  assert.deepEqual(lobby.spectate(w, { code: room.code }), { ok: true });
  assert.deepEqual(lobby.join(w, { code: room.code }), { ok: true });
  assert.ok(room.seatOf(w.playerId), '有玩家座位');
  assert.equal(room.spectators.length, 0, '观战记录已撤');
});

test('同账号先观战、再用新会话加入：一条记录，且能正常准备/开始', () => {
  const { lobby, registry } = harness();
  const host = member(lobby, registry, { name: 'H', accountId: 'acc_h' });
  const room = newRoom(lobby, host);
  const watcher = member(lobby, registry, { name: 'W', accountId: 'acc_w' });
  assert.deepEqual(lobby.spectate(watcher, { code: room.code }), { ok: true });
  const p = member(lobby, registry, { name: 'W', accountId: 'acc_w' });
  assert.deepEqual(lobby.join(p, { code: room.code }), { ok: true });
  assert.ok(room.seatOf(p.playerId));
  assert.equal(room.spectators.length, 0);
  // 两位真人各一个座位，不会出现「同一账号两个座位」堵住开始
  assert.equal(room.activeHumans().length, 2);
  assert.deepEqual(lobby.ready(p, { ready: true }), { ok: true });
  assert.deepEqual(lobby.ready(host, { ready: true }), { ok: true });
  assert.equal(lobby.start(host).ok, true, JSON.stringify(lobby.start(host)));
});

test('游客在 A 房坐着，再去 B 房观战：离开 A 的座位（一人一处）', () => {
  const { lobby, registry } = harness();
  const hostA = member(lobby, registry, { name: 'HA', accountId: 'acc_ha' });
  const roomA = newRoom(lobby, hostA);
  const guest = member(lobby, registry, { name: 'G', token: 'tok_switch' });
  assert.deepEqual(lobby.join(guest, { code: roomA.code }), { ok: true });
  assert.ok(roomA.seatOf(guest.playerId));

  const hostB = member(lobby, registry, { name: 'HB', accountId: 'acc_hb' });
  const roomB = newRoom(lobby, hostB);
  assert.deepEqual(lobby.spectate(guest, { code: roomB.code }), { ok: true });
  assert.equal(roomA.seatOf(guest.playerId), null, 'A 房的座位已让出');
  assert.equal(roomB.spectators.filter((s) => s.playerId === guest.playerId).length, 1);
});

test('离开观战后不残留（同身份旧行一并清掉）', () => {
  const { lobby, registry } = harness();
  const host = member(lobby, registry, { name: 'H', accountId: 'acc_h' });
  const room = newRoom(lobby, host);
  const w1 = member(lobby, registry, { name: 'W', accountId: 'acc_w' });
  assert.deepEqual(lobby.spectate(w1, { code: room.code }), { ok: true });
  // 人为制造一条同账号的历史重复行（模拟旧版本 double-push 的遗留）
  room.spectators.push({ playerId: 'p_ghost_dup', name: 'W', connected: false, accountId: 'acc_w' });
  const w2 = member(lobby, registry, { name: 'W', accountId: 'acc_w' });
  assert.deepEqual(lobby.spectate(w2, { code: room.code }), { ok: true });
  assert.equal(room.spectators.filter((s) => String(s.accountId) === 'acc_w').length, 1);
  assert.deepEqual(lobby.leave(w2), { ok: true });
  assert.equal(room.spectators.length, 0, '退出后没有残留的自己');
});
