// test/lobby-switch-leaves-no-shell.test.js —— 真人换房后不许留下「只剩 AI 的空壳房」
// （维护者 2026-11-29：「为什么 node-7 有 2 个房间显示空的也没有回合数」）。
//
// 现场（node-11，玩家「12」连开三间深潜房 GXNR → QMKN → VLJH）：
//   每打完一局就换一间新的；换房走 removeMember(cur, …, { reason: 'switch' })，
//   对局进行中它只把座位标成 left（给结算/重连用，这是对的），房间本体留着。
//   问题是**换房这条路径没有记 lastHumanLeftAt** —— 只有掉线（onDisconnect）才记。
//   于是 sweepOldRooms 的 TTL 只能从 createdAt 起算，而 createdAt 可能已是几小时前…
//   更直接的是：房间一个真人都没有、只剩 AI 座位，在控制台上就是一间
//   「没有回合数、没有真人」的空房，而且不会因为「人早就走了」而被及时回收。
//
// 修复：removeMember 在最后一批在线真人离开时记 lastHumanLeftAt（与掉线同一条判据）。
// 这样空壳房从「人走的那一刻」开始计 TTL，sweepOldRooms 能按时收掉它。
import test from 'node:test';
import assert from 'node:assert/strict';

import { Lobby } from '../server/lobby.js';
import { SessionRegistry } from '../server/net.js';
import { DATA } from './match/harness.js';

process.env.SP_GATE_IGNORE = '1';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const MIN = 60_000;

function freshLobby(clock) {
  const registry = new SessionRegistry({ now: clock });
  const lobby = new Lobby({
    registry, getData: () => DATA, log: quiet, now: clock,
    MatchClass: class {
      constructor(o) { this.opts = o; }
      start() {} dispose() {} onLeave() {} onDisconnect() {} onReconnect() {}
    },
  });
  return { registry, lobby };
}

const human = (id, name) => ({ playerId: id, name, connected: true, roomCode: null, ws: null, guest: false, accountId: `acc_${id}` });

test('换房（switch）时，最后一批在线真人离开的房间记下 lastHumanLeftAt', () => {
  let t = 1_800_000_000_000;
  const clock = () => t;
  const { lobby } = freshLobby(clock);
  const a = human('p_a', 'A');
  const b = human('p_b', 'B');

  // A 建房并挂一个「对局中」的占位：对局房换房时座位只标 left，房间留着
  assert.equal(lobby.create(a, { mode: 'coop', difficulty: 'NORMAL' }).ok, true);
  const room = lobby.roomOf(a);
  assert.ok(room, '建出了房间');
  room.match = { stub: true };
  room.matchKey = '1.2.3.4';

  // 过了 30 分钟（远超 15 分钟 TTL）才走人 —— createdAt 已经不能当计时起点了
  t += 30 * MIN;
  lobby.removeMember(room, 'p_a', { reason: 'switch' });

  assert.ok(room.lastHumanLeftAt > 0, '换房后必须记下「最后一个真人离开的时刻」');
  assert.equal(room.lastHumanLeftAt, t, '记的就是此刻');
  // 房间本体还在（对局中要留座位给结算/重连），但已经能被打扫判到期
  const ttl = room.ttlMs || 15 * MIN;
  assert.ok(t - room.lastHumanLeftAt < ttl, '刚走：还没到 TTL');

  // 再过 16 分钟，扫描就该把它收掉（而不是因为 createdAt 太老而被漏掉或提前收掉）
  t += 16 * MIN;
  lobby.sweepOldRooms();
  assert.equal(room.disposed, true, '空壳房在 TTL 后按时回收');
});

test('换房前还有真人在线时，不记 lastHumanLeftAt（房间还活着）', () => {
  let t = 1_800_000_000_000;
  const clock = () => t;
  const { lobby, registry } = freshLobby(clock);
  const a = human('p_a', 'A');
  const b = human('p_b', 'B');
  registry.byPlayerId.set('p_a', a);
  registry.byPlayerId.set('p_b', b);

  assert.equal(lobby.create(a, { mode: 'coop', difficulty: 'NORMAL' }).ok, true);
  const room = lobby.roomOf(a);
  assert.equal(lobby.join(b, { code: room.code }).ok, true);
  room.match = { stub: true };
  room.matchKey = '1.2.3.4';

  t += 5 * MIN;
  lobby.removeMember(room, 'p_a', { reason: 'switch' });
  assert.equal(room.lastHumanLeftAt || 0, 0, 'B 还在线：不该起算');
  assert.equal(room.disposed, false, '房间当然还在');

  // B 也走了才起算
  t += 3 * MIN;
  lobby.removeMember(room, 'p_b', { reason: 'left' });
  assert.ok(room.lastHumanLeftAt > 0, '最后一个真人走了才记');
});

test('B 口径：换房时旧房已没人（只剩 AI、无对局）就当场解散，不留空壳房', () => {
  let t = 1_800_000_000_000;
  const clock = () => t;
  const { lobby } = freshLobby(clock);
  const a = human('p_a', '12');

  // 「12」建第一间房，挂上 AI 队友、打完一局（onMatchEnd 的效果：match=null、ready 清掉）
  assert.equal(lobby.create(a, { mode: 'coop', difficulty: 'ABYSS', variant: 'deepecho' }).ok, true);
  const first = lobby.roomOf(a);
  assert.ok(first, '旧房建出来了');
  assert.equal(lobby.addBot(a).ok, true);
  first.match = null;          // 已经打完，没有对局在跑
  first.matchCount = 1;

  // 紧接着换一间新房（和现场 GXNR → QMKN 一模一样）
  t += 2 * MIN;
  assert.equal(lobby.create(a, { mode: 'coop', difficulty: 'ABYSS', variant: 'deepecho' }).ok, true);
  const second = lobby.roomOf(a);
  assert.notEqual(second, first, '真的换到了新房');

  // 旧房必须被收掉，不能留成「没有回合数、没有真人」的空壳
  assert.equal(first.disposed, true, '旧房当场解散');
  assert.equal(lobby.rooms.has(first.code), false, '旧房已不在大表里');
});

test('B 口径的反面：旧房还有真人在线时，换房不解散它', () => {
  let t = 1_800_000_000_000;
  const clock = () => t;
  const { lobby, registry } = freshLobby(clock);
  const a = human('p_a', '12');
  const b = human('p_b', 'B');
  registry.byPlayerId.set('p_a', a);
  registry.byPlayerId.set('p_b', b);

  assert.equal(lobby.create(a, { mode: 'coop', difficulty: 'ABYSS', variant: 'deepecho' }).ok, true);
  const old = lobby.roomOf(a);
  assert.equal(lobby.join(b, { code: old.code }).ok, true);

  t += MIN;
  assert.equal(lobby.create(a, { mode: 'coop', difficulty: 'ABYSS', variant: 'deepecho' }).ok, true);
  assert.equal(old.disposed, false, 'B 还在旧房：旧房保留');
});
