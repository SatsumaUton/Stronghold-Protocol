// test/lobby/one-room-per-account.test.js —— 同一账号同一时间只能有一间房
// （维护者 2026-12-02：「有出现一个玩家创建两个房间游玩」）
import test from 'node:test';
import assert from 'node:assert/strict';
import { Lobby } from '../../server/lobby.js';
import { SessionRegistry } from '../../server/net.js';
import { DATA } from '../match/harness.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const make = () => {
  const registry = new SessionRegistry();
  const lobby = new Lobby({ registry, MatchClass: class {}, getData: () => DATA, log: quiet, now: () => 1_000_000 });
  return { registry, lobby };
};
const player = (id, accountId, name) => ({
  playerId: id, name, connected: true, roomCode: null, ws: null, guest: false, accountId, adminId: true,
});

test('同账号建第二间房：旧房（没有对局）被收掉，只剩一间', () => {
  const { lobby } = make();
  const s1 = player('p1', 'acc_1', 'A');
  assert.equal(lobby.create(s1, { mode: 'coop', difficulty: 'NORMAL' }).ok, true);
  const first = lobby.roomOf(s1);
  assert.ok(first, '第一间房要建出来');
  s1.roomCode = null;                       // 玩家离开大厅页面再建一间（同一账号）
  const s2 = player('p1', 'acc_1', 'A');
  assert.equal(lobby.create(s2, { mode: 'coop', difficulty: 'NORMAL' }).ok, true);
  const second = lobby.roomOf(s2);
  assert.ok(second && second !== first, '第二间房要建出来');
  assert.equal(first.disposed, true, '同账号的旧房必须被收掉');
  const mine = [...lobby.rooms.values()].filter((r) => !r.disposed && r.activeHumans().some((x) => x && x.accountId === 'acc_1'));
  assert.equal(mine.length, 1, `同账号同时只能有一间房，实际 ${mine.length}`);
});

test('同账号的旧房正在打对局：不拆别人的局，直接拒绝建新房', () => {
  const { lobby } = make();
  const s1 = player('p1', 'acc_1', 'A');
  lobby.create(s1, { mode: 'coop', difficulty: 'NORMAL' });
  const first = lobby.roomOf(s1);
  first.match = { fake: true };              // 假装有对局在跑
  const s2 = player('p1', 'acc_1', 'A');
  const r = lobby.create(s2, { mode: 'coop', difficulty: 'NORMAL' });
  assert.equal(r.ok, undefined, '有对局时应拒绝');
  assert.equal(first.disposed, false, '不能拆掉正在打的对局房');
});

test('不同账号互不影响', () => {
  const { lobby } = make();
  const a = player('pa', 'acc_a', 'A');
  const b = player('pb', 'acc_b', 'B');
  lobby.create(a, { mode: 'coop', difficulty: 'NORMAL' });
  lobby.create(b, { mode: 'coop', difficulty: 'NORMAL' });
  const live = [...lobby.rooms.values()].filter((r) => !r.disposed);
  assert.equal(live.length, 2, '两个账号各一间');
});

test('跨节点已占房（remoteOwners）时禁止再创建', () => {
  const { lobby } = make();
  lobby.remoteOwners = new Map([['acc_1', 'DKPB']]);
  const s = player('p1', 'acc_1', 'A');
  const r = lobby.create(s, { mode: 'solo', difficulty: 'ABYSS' });
  assert.equal(r.ok, undefined, '跨节点已有房应拒绝创建');
  assert.equal(r.detail?.params?.code, 'DKPB');
});

test('跨节点已占房（remoteOwners）时禁止加入别的房', () => {
  const { lobby } = make();
  const host = player('ph', 'acc_h', 'Host');
  lobby.create(host, { mode: 'coop', difficulty: 'NORMAL' });
  const room = lobby.roomOf(host);
  lobby.remoteOwners = new Map([['acc_1', 'FYAV']]);
  const s = player('p1', 'acc_1', 'A');
  const r = lobby.join(s, { code: room.code });
  assert.equal(r.ok, undefined, '跨节点已有房应拒绝加入别的房');
  assert.equal(r.detail?.params?.code, 'FYAV');
});
