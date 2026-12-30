// test/persist/saved-run-rescue.test.js —— 「保存中的单人深潜房」三条致命路径的回归锁
// （维护者 2026-12-03：「修复单人保存房在节点重启或更新后被误清理、存档丢失」+「让墓碑机制真的能救回房间」）。
//
// 三条路径互相独立，缺一条玩家就丢一局：
//   A. `startGrace` 的 60 秒宽限期：重启读档后给「会话没回来」的座位挂定时器 → 到点
//      `removeMember(timeout)` → 无对局分支把座位清成 null → `hasLiveHuman` 判空 → `disposeRoom('empty')`。
//      重启场景里 `restoreLobby` 正是对每个读回来的座位挨个 `startGrace`，于是 24 小时保存被 60 秒接管。
//   B. `create()` 的「一个账号一间房」：`oneRoomPerAccount` / `accountRoomConflict` 会先把存档房
//      `disposeRoom` / 清座位，等走到原来那道 `savedSoloRoomOf` 守卫时存档已经没了 ——
//      玩家建房（哪怕只是刷新后手滑点一下）就把 24 小时存档静默删掉。
//   C. 墓碑只给人工脚本读：误删之后没人跑 `tools/restore-room.mjs`，房间就永远不见了。
//      启动读档必须自己扫本节点墓碑，把还在窗口里的保存房并回文档。
//
// 判据一律复用 `server/soloHold.js` + `lobbyState.js` 的纯函数，不在这里另写一套。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { Lobby } from '../../server/lobby.js';
import { SessionRegistry } from '../../server/net.js';
import { savedRunHoldOf } from '../../server/soloHold.js';
import { CheckpointStore } from '../../server/persist/store.js';
import { LobbyPersister } from '../../server/persist/persister.js';
import { rescueRoomFromTombstone, restoreLobby } from '../../server/persist/lobbyState.js';
import { parseSavedRunDetail } from '../../public/js/ui/diveWords.js';
import { DATA } from '../match/harness.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const HOUR = 3600_000;
const T0 = 1_796_000_000_000;         // 「玩家最后一次在线」的固定时刻

/** 只实现 store.js 用到的那几个命令的假 Redis（与 tombstone-rescue.test.js 同一套）。 */
function fakeStore() {
  const values = new Map();   // key → { bytes, ttl }
  const hashes = new Map();   // key → Map(field → text)
  const client = {
    ready: true, stats: {},
    async command(name, ...args) {
      switch (name) {
        case 'SET': values.set(args[0], { bytes: args[1], ttl: Number(args[3]) }); return 'OK';
        case 'GET': return values.get(args[0])?.bytes ?? null;
        case 'DEL': return values.delete(args[0]) ? 1 : 0;
        case 'HSET': {
          const m = hashes.get(args[0]) || new Map();
          for (let i = 1; i + 1 < args.length; i += 2) m.set(args[i], args[i + 1]);
          hashes.set(args[0], m);
          return 1;
        }
        case 'HGETALL': { const m = hashes.get(args[0]); return m ? [...m].flat() : []; }
        case 'HDEL': { const m = hashes.get(args[0]); if (m) for (const f of args.slice(1)) m.delete(f); return 1; }
        case 'PEXPIRE': { const v = values.get(args[0]); if (v) v.ttl = Number(args[1]); return 1; }
        case 'KEYS': {
          const re = new RegExp('^' + String(args[0]).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
          return [...values.keys()].filter((k) => re.test(k));
        }
        default: return null;
      }
    },
    async close() {},
  };
  return { client, values, hashes };
}

/** 一间「对局已结束、玩家离线、24 小时窗口还在」的单人深潜房（文档形态，可直接喂给 restoreLobby）。 */
function savedRoomDoc({ code = 'WKMN', accountId = 'acc_12', since = T0, leftReason = null } = {}) {
  return {
    code, mode: 'coop', variant: 'deepecho', difficulty: 'NORMAL', createdAt: since, lastMatchEndAt: since, lastHumanLeftAt: since,
    version: undefined, capacity: 4, experimental: null, source: 'private',
    hostId: 'p_12', matchCount: 1, liveRound: 3, livePhase: 'PREP', matchLive: false,
    soloHold: { since, until: since + 24 * HOUR, windowMs: 24 * HOUR, name: '12', playerId: 'p_12' },
    // 2026-12-13：正常结束的局不再自动保存；这个 fixture 是崩溃/重启打断、留下续玩检查点的存档房。
    savedCheckpoint: { id: 'L.WKMN.1.abc', seed: 1, matchNo: 1, round: 3, phase: 'PREP', reason: 'host-stopped', at: since, playerId: 'p_12', accountId },
    seats: [
      { seat: 0, playerId: 'p_12', name: '12', isBot: false, accountId, connected: false, left: false, ready: false,
        ...(leftReason ? { left: true, leftReason } : {}) },
      null, null, null,
    ],
    spectators: [],
  };
}

/** 与 create-guard 用例一致的「活房」对象：只满足 savedSoloRoomOf / hasLiveHuman 需要的形态。 */
function savedRoomLive(now, { code = 'WKMN', accountId = 'acc_12', leftHoursAgo = 1, leftReason = null } = {}) {
  const room = {
    code, mode: 'coop', variant: 'deepecho', match: null, disposed: false,
    createdAt: now - leftHoursAgo * HOUR, lastMatchEndAt: now - leftHoursAgo * HOUR, lastHumanLeftAt: now - leftHoursAgo * HOUR,
    // ★ 2026-12-10：保存只认开过第一回合的深潜（见 soloHold.js diveStarted）。
    lastSummary: { roundsPassed: 44 },
    // 2026-12-13：保存只认活局或续玩检查点；这个 fixture 是崩溃 / 重启打断的存档房。
    savedCheckpoint: { id: 'cp_' + code, round: 44 },
    seats: [{ seat: 0, playerId: 'p_12', name: '12', isBot: false, accountId,
      left: !!leftReason, connected: false, ...(leftReason ? { leftReason } : {}) }, null, null, null],
    spectators: [],
    activeHumans() { return this.seats.filter((s) => s && !s.isBot && !s.left); },
  };
  return room;
}

function makeLobby(now, rooms = []) {
  const lobby = Object.create(Lobby.prototype);
  lobby.rooms = new Map(rooms.map((r) => [r.code, r]));
  lobby.registry = { byId: () => null };
  lobby.now = () => now;
  lobby.disposeHold = false;
  lobby.restoreHold = null;
  lobby.log = quiet;
  lobby.opts = { maxRooms: 100, maxRoomsPerAddr: 0, lobbyGraceMs: 60_000 };
  lobby.testEnabled = false;
  lobby.graceTimers = new Map();
  return lobby;
}

// ---------------------------------------------------------------------------------------------------
// C 的纯函数：什么该救、什么不该救（判定层，先钉死边界）
// ---------------------------------------------------------------------------------------------------
test('rescueRoomFromTombstone：窗口内的单人深潜能救，其余一律不救', () => {
  const now = T0 + HOUR;
  const tomb = (room, extra = {}) => ({ v: 1, code: room.code, kind: 'local', reason: 'empty', room, checkpoint: null, ...extra });

  const ok = rescueRoomFromTombstone({ tomb: tomb(savedRoomDoc({ since: now - HOUR })), kind: 'local', now, liveCodes: [] });
  assert.ok(ok, '还在 24 小时窗口里的单人深潜房必须能救');
  assert.equal(ok.room.code, 'WKMN');
  assert.equal(rescueRoomFromTombstone({ tomb: {}, kind: 'local', now }), null, '坏墓碑不救');
  assert.equal(rescueRoomFromTombstone({ tomb: tomb(savedRoomDoc({ since: now - 25 * HOUR })), kind: 'local', now, liveCodes: [] }), null,
    '窗口已经过了：不该救');
  assert.equal(rescueRoomFromTombstone({ tomb: tomb(savedRoomDoc()), kind: 'cluster', now, liveCodes: [] }), null,
    '本地墓碑不能在集群服务里救（kind 必须一致）');
  assert.equal(rescueRoomFromTombstone({ tomb: tomb(savedRoomDoc()), kind: 'local', now, liveCodes: ['WKMN'] }), null,
    '活房 / 文档里已经有这间：以现存的为准，不覆盖');
  assert.equal(rescueRoomFromTombstone({ tomb: tomb(savedRoomDoc({ leftReason: 'left' })), kind: 'local', now, liveCodes: [] }), null,
    '玩家明确放弃（leftReason=left）的房不该救回来');
  assert.equal(rescueRoomFromTombstone({ tomb: tomb(savedRoomDoc({ leftReason: 'switch' })), kind: 'local', now, liveCodes: [] }), null,
    '换房离开的房同样不该救');

  const normal = savedRoomDoc();
  normal.variant = null;
  assert.equal(rescueRoomFromTombstone({ tomb: tomb(normal), kind: 'local', now, liveCodes: [] }), null,
    '普通同盟房不享受 24 小时保存，不该救');

  const duo = savedRoomDoc();
  duo.seats[1] = { seat: 1, playerId: 'p_x', name: '秦时墨', isBot: false, accountId: 'acc_x', connected: false, left: true };
  assert.equal(rescueRoomFromTombstone({ tomb: tomb(duo), kind: 'local', now, liveCodes: [] }), null,
    '多人局没有「保存单人房」这回事');
});

test('rescueRoomFromTombstone：墓碑里带检查点就一起交出来（房间文档的 match 引用要能找到它）', () => {
  const now = T0 + HOUR;
  const cp = { id: 'L.WKMN.1.xyz', json: '{"v":1}' };
  const hit = rescueRoomFromTombstone({
    tomb: { v: 1, code: 'WKMN', kind: 'local', room: savedRoomDoc(), checkpoint: cp }, kind: 'local', now, liveCodes: [],
  });
  assert.deepEqual(hit.checkpoint, cp);
});

// ---------------------------------------------------------------------------------------------------
// A：startGrace 不许给「保存中的单人深潜」的座位挂定时器
// ---------------------------------------------------------------------------------------------------
test('A①：保存中的单人深潜房，startGrace 不挂宽限期定时器', () => {
  const { client } = fakeStore();
  const now = T0 + HOUR;
  const registry = new SessionRegistry({ now: () => now });
  const lobby = new Lobby({
    registry, getData: () => DATA, log: quiet, now: () => now,
    MatchClass: class { constructor(o) { this.opts = o; } start() {} dispose() {} onLeave() {} },
  });
  const host = registry.create('12');
  Object.assign(host, { guest: false, accountId: 'acc_12', adminId: true, connected: true });
  assert.equal(lobby.create(host, { mode: 'coop', difficulty: 'NORMAL', variant: 'deepecho' }).ok, true);
  const room = lobby.roomOf(host);
  const seat = room.seatOf(host.playerId);
  seat.connected = false;
  seat.disconnectedAt = T0;
  room.lastHumanLeftAt = T0;
  room.match = null;                        // 崩溃 / 重启打断后的形态
  room.runStarted = true;                   // ★ 2026-12-10：真的开过第一回合（stub 没有 m.public）
  room.savedCheckpoint = { id: 'cp_' + room.code, round: 1 };

  assert.ok(savedRunHoldOf(room, undefined, now), '前提：此刻在 24 小时窗口里');
  lobby.startGrace(room, seat);
  assert.equal(lobby.graceTimers.has(seat.playerId), false,
    '保存中的单人深潜不能挂宽限期——那个定时器到点会把座位清成 null、房间被判空删除');
});

test('A②：同一个 startGrace 对普通房的离线座位仍然照挂（保护不能一路放宽到所有房间）', () => {
  const now = T0 + HOUR;
  const registry = new SessionRegistry({ now: () => now });
  const lobby = new Lobby({
    registry, getData: () => DATA, log: quiet, now: () => now,
    MatchClass: class { constructor(o) { this.opts = o; } start() {} dispose() {} onLeave() {} },
  });
  const host = registry.create('A');
  Object.assign(host, { guest: false, accountId: 'acc_A', adminId: true, connected: true });
  assert.equal(lobby.create(host, { mode: 'coop', difficulty: 'NORMAL' }).ok, true);   // 普通同盟房
  const room = lobby.roomOf(host);
  const seat = room.seatOf(host.playerId);
  seat.connected = false;
  seat.disconnectedAt = now;
  room.lastHumanLeftAt = now;
  lobby.startGrace(room, seat);
  assert.equal(lobby.graceTimers.has(seat.playerId), true, '普通房的离线座位照旧走 60 秒宽限期');
  lobby.clearGrace(seat.playerId);
});

test('A③：removeMember(timeout) 不许清掉保存中的单人深潜座位（绕开定时器也挡得住）', () => {
  const now = T0 + HOUR;
  const registry = new SessionRegistry({ now: () => now });
  const lobby = new Lobby({
    registry, getData: () => DATA, log: quiet, now: () => now,
    MatchClass: class { constructor(o) { this.opts = o; } start() {} dispose() {} onLeave() {} },
  });
  const host = registry.create('12');
  Object.assign(host, { guest: false, accountId: 'acc_12', adminId: true, connected: true });
  assert.equal(lobby.create(host, { mode: 'coop', difficulty: 'NORMAL', variant: 'deepecho' }).ok, true);
  const room = lobby.roomOf(host);
  const seat = room.seatOf(host.playerId);
  seat.connected = false;
  seat.disconnectedAt = T0;
  room.lastHumanLeftAt = T0;
  room.runStarted = true;             // ★ 2026-12-10：保存中的深潜（stub 没有 m.public）
  room.match = null;
  room.savedCheckpoint = { id: 'cp_' + room.code, round: 3 };
  const code = room.code;

  lobby.removeMember(room, seat.playerId, { reason: 'timeout' });
  assert.equal(room.disposed, false, '房间不能因为 timeout 被收掉');
  assert.equal(lobby.rooms.has(code), true, '房间仍在列表里');
  const still = room.seats.find((s) => s && !s.isBot);
  assert.ok(still, '座位必须还在（它是存档唯一的线索）');
  assert.equal(still.left, false, '座位没有被标 left');

  // 玩家自己点离开（reason='left'）必须照常松开座位 —— 不能把「放弃」也一起保护起来
  lobby.removeMember(room, still.playerId, { reason: 'left' });
  assert.equal(room.seats.find((s) => s && !s.isBot), undefined, '主动离开会松开座位');
});

test('A④：端到端——重启读档 → 跑过 lobbyGraceMs → 房间仍在（宽限期不能接管 24 小时窗口）', async () => {
  const { client } = fakeStore();
  const store = new CheckpointStore({ url: 'redis://x', client, log: quiet });
  let t = T0 + HOUR;
  const roomDoc = savedRoomDoc({ since: T0 });

  // 读档前落一次：文档里只有这间房（没有会话——重启时客户端还没回来）
  assert.equal(await store.saveLobby({ v: 1, kind: 'local', savedAt: t, sessions: 0, rooms: 1 }), true);
  client.command('HSET', 'sp:lobby:rooms', roomDoc.code, JSON.stringify(roomDoc));

  const registry = new SessionRegistry({ now: () => t });
  const lobby = new Lobby({
    registry, getData: () => DATA, log: quiet, now: () => t,
    MatchClass: class { constructor(o) { this.opts = o; } start() {} dispose() {} onLeave() {} },
  });
  const persister = new LobbyPersister({ store, registry, lobby, now: () => t, restoreWaitMs: 0 });

  const res = await persister.restore();
  assert.equal(res.ok, true);
  const room = lobby.rooms.get(roomDoc.code);
  assert.ok(room, '重启后房间必须被恢复出来');

  // 过掉 60 秒宽限期（定时器在 restoreLobby 里已经挂上；这里让时钟过去并让真正的定时器跑完不现实，
  // 所以直接断言**没有挂**：这才是根因层）
  assert.equal(lobby.graceTimers.size, 0,
    '读档时保存房里的座位不能挂宽限期——否则 60 秒后房间连同存档一起没');

  // 即便时间过掉一小时，sweepOldRooms 也不能收它
  t = T0 + 2 * HOUR;
  lobby.sweepOldRooms();
  assert.equal(lobby.rooms.has(roomDoc.code), true, '保存窗口内的房间不能被扫描收掉');
});

// ---------------------------------------------------------------------------------------------------
// B：建房守卫必须早于「一个账号一间房」的两处清理
// ---------------------------------------------------------------------------------------------------
test('B①：重启后（座位 left:false、connected:false）建房，回 saved-run 而不是静默删房', () => {
  const now = T0 + HOUR;
  const room = savedRoomLive(now);            // 关键形态：座位 left:false, connected:false
  const lobby = makeLobby(now, [room]);
  const res = lobby.create({ accountId: 'acc_12', playerId: 'p_new', adminId: true }, { mode: 'coop' });
  assert.ok(res && res.error, '必须拒绝');
  const held = parseSavedRunDetail(res.detail);
  assert.ok(held, `detail 要是 saved-run 格式，实际是 ${res.detail}`);
  assert.equal(held.code, 'WKMN');
  assert.equal(room.disposed, false, '存档房绝不能在拒绝之前就被收掉');
  assert.ok(room.seats.find((s) => s && !s.isBot), '座位必须还在');
});

test('B②：守卫位置在 oneRoomPerAccount 之前（源码锁，防止以后被挪回去）', () => {
  const src = readFileSync(new URL('../../server/lobby.js', import.meta.url), 'utf8');
  const iCreate = src.indexOf('create(session, {');
  const iGuard = src.indexOf('const saved = this.savedSoloRoomOf(session);', iCreate);
  const iPrior = src.indexOf('const prior = this.oneRoomPerAccount(session);', iCreate);
  const iConflict = src.indexOf('let conflict = this.accountRoomConflict(session);', iCreate);
  assert.ok(iGuard > iCreate, '要能找到存档守卫');
  assert.ok(iPrior > iCreate && iConflict > iCreate, '要能找到 both 清理点');
  assert.ok(iGuard < iPrior, '存档守卫必须早于 oneRoomPerAccount（它会 disposeRoom(prior,\'replaced\')）');
  assert.ok(iGuard < iConflict, '存档守卫必须早于 accountRoomConflict（它会 dropStaleAccountSeats 清座位）');
});

test('B③：确认放弃后先标 leftReason 再收房（否则墓碑回填会把它又救回来）', () => {
  const now = T0 + HOUR;
  const room = savedRoomLive(now);
  const lobby = makeLobby(now, [room]);
  const disposed = [];
  lobby.disposeRoom = (r, why) => { disposed.push({ code: r.code, why, leftReasons: (r.seats || []).filter((s) => s && !s.isBot).map((s) => s.leftReason) }); };
  try { lobby.create({ accountId: 'acc_12', playerId: 'p_new', adminId: true }, { mode: 'coop', discardSaved: true }); } catch { /* 后续依赖缺失 */ }
  assert.deepEqual(disposed.map((d) => d.code), ['WKMN'], '旧房必须被收掉');
  assert.deepEqual(disposed[0].leftReasons, ['left'], '收房前座位必须已经标成玩家主动放弃');
  assert.equal(rescueRoomFromTombstone({ tomb: { v: 1, code: room.code, kind: 'local', room: savedRoomDoc({ leftReason: 'left' }) }, kind: 'local', now, liveCodes: [] }), null,
    '因此这张墓碑不会被自动救回来');
});

// ---------------------------------------------------------------------------------------------------
// C：启动读档自己从墓碑救回保存房
// ---------------------------------------------------------------------------------------------------
test('C①：墓碑里窗口内的保存房，restore 时自动回填并重建（不用人工跑脚本）', async () => {
  const { client } = fakeStore();
  const store = new CheckpointStore({ url: 'redis://x', client, log: quiet });
  let t = T0 + HOUR;
  const roomDoc = savedRoomDoc({ since: T0 });

  // 模拟「误删」：墓碑已写，活房文档里没有它
  assert.equal(await store.saveTombstone(roomDoc.code, {
    v: 1, code: roomDoc.code, kind: 'local', at: t, reason: 'empty', room: roomDoc, checkpoint: null,
  }), true);
  // 大厅文档里只有别的房间（这里干脆用空文档，最坏情况：误删后连存档都没了）
  assert.equal(await store.saveLobby({ v: 1, kind: 'local', savedAt: t, sessions: 0, rooms: 0 }), true);

  const registry = new SessionRegistry({ now: () => t });
  const lobby = new Lobby({
    registry, getData: () => DATA, log: quiet, now: () => t,
    MatchClass: class { constructor(o) { this.opts = o; } start() {} dispose() {} onLeave() {} },
  });
  const persister = new LobbyPersister({ store, registry, lobby, now: () => t, restoreWaitMs: 0 });
  const res = await persister.restore();
  assert.equal(res.ok, true);
  const back = lobby.rooms.get(roomDoc.code);
  assert.ok(back, '墓碑里的保存房必须被自动救回来');
  assert.equal(back.variant, 'deepecho');
  assert.equal(lobby.graceTimers.size, 0, '救回来的保存房同样不能挂宽限期');

  // 窗口终点不被读取流程改动（不能多重启一次就往后推）
  assert.equal(Number(back.soloHold?.until ?? savedRunHoldOf(back, undefined, t)?.until), roomDoc.soloHold.until,
    '救回来的房间窗口终点 = 墓碑里记的那个');
});

test('C②：真实的「误删」→ 重启救回：disposeRoom 的墓碑被读回来（端到端）', async () => {
  const { client } = fakeStore();
  const store = new CheckpointStore({ url: 'redis://x', client, log: quiet });
  let t = T0 + HOUR;

  // 第一程：真建一间保存中的深潜房
  const registry = new SessionRegistry({ now: () => t });
  const lobby = new Lobby({ registry, getData: () => DATA, log: quiet, now: () => t, MatchClass: class { constructor(o) { this.opts = o; } start() {} dispose() {} onLeave() {} } });
  const host = registry.create('12');
  Object.assign(host, { guest: false, accountId: 'acc_12', adminId: true, connected: true });
  assert.equal(lobby.create(host, { mode: 'coop', difficulty: 'NORMAL', variant: 'deepecho' }).ok, true);
  const room = lobby.roomOf(host);
  const seat = room.seatOf(host.playerId);
  seat.connected = false;
  seat.disconnectedAt = T0;
  room.lastHumanLeftAt = T0;
  room.runStarted = true;             // 真的开过第一回合（真实服务端由 m.public 置位）
  room.match = null;
  room.savedCheckpoint = { id: 'L.' + room.code + '.1.x', seed: 1, matchNo: 1, round: 3, phase: 'PREP', reason: 'host-stopped', at: T0, playerId: host.playerId, accountId: 'acc_12' };
  const persister1 = new LobbyPersister({ store, registry, lobby, now: () => t });
  await persister1.flush('tick');
  const code = room.code;
  const until = savedRunHoldOf(room, undefined, t).until;

  // 误删（以前 startGrace 60 秒后就是这个形态）
  lobby.disposeRoom(room, 'empty');
  await new Promise((res) => setTimeout(res, 20));
  const tomb = await store.loadTombstone(code);
  assert.ok(tomb.value, '墓碑要写出来');
  assert.equal(tomb.value.kind, 'local');

  // 第二程：重启，读档自己把墓碑救回来
  const registry2 = new SessionRegistry({ now: () => t });
  const lobby2 = new Lobby({ registry: registry2, getData: () => DATA, log: quiet, now: () => t, MatchClass: class { constructor(o) { this.opts = o; } start() {} dispose() {} onLeave() {} } });
  const persister2 = new LobbyPersister({ store, registry: registry2, lobby: lobby2, now: () => t, restoreWaitMs: 0 });
  const res = await persister2.restore();
  assert.equal(res.ok, true);
  const back = lobby2.rooms.get(code);
  assert.ok(back, '误删的保存房必须从墓碑救回来');
  const hold = savedRunHoldOf(back, undefined, t);
  assert.ok(hold, '救回来的房间仍在 24 小时窗口里');
  assert.equal(hold.until, until, '窗口终点与误删前一致');
  lobby2.sweepOldRooms();
  assert.equal(lobby2.rooms.has(code), true, '救回后立刻一次扫描也不能删掉它');
});

test('C③：窗口已过 / 已放弃 / 普通房 / 跨 kind 的墓碑都不回填（不会把该收的救回来）', async () => {
  const { client } = fakeStore();
  const store = new CheckpointStore({ url: 'redis://x', client, log: quiet });
  const t = T0 + 25 * HOUR;
  const cases = [
    ['OLD', savedRoomDoc({ code: 'OLD', since: t - 25 * HOUR })],
    ['QUIT', savedRoomDoc({ code: 'QUIT', leftReason: 'left' })],
  ];
  for (const [code, room] of cases) {
    await store.saveTombstone(code, { v: 1, code, kind: 'local', at: t, reason: 'empty', room, checkpoint: null });
  }
  const normal = savedRoomDoc({ code: 'NORM' });
  normal.variant = null;
  await store.saveTombstone('NORM', { v: 1, code: 'NORM', kind: 'local', at: t, reason: 'empty', room: normal, checkpoint: null });
  await store.saveTombstone('CLST', { v: 1, code: 'CLST', kind: 'cluster', at: t, reason: 'empty', room: savedRoomDoc({ code: 'CLST' }), checkpoint: null });
  await store.saveLobby({ v: 1, kind: 'local', savedAt: t, sessions: 0, rooms: 0 });

  const registry = new SessionRegistry({ now: () => t });
  const lobby = new Lobby({ registry, getData: () => DATA, log: quiet, now: () => t, MatchClass: class { constructor(o) { this.opts = o; } start() {} dispose() {} onLeave() {} } });
  const persister = new LobbyPersister({ store, registry, lobby, now: () => t, restoreWaitMs: 0 });
  const res = await persister.restore();
  assert.equal(res.ok, true);
  assert.equal(lobby.rooms.get('OLD'), undefined, '窗口已过的不救');
  assert.equal(lobby.rooms.get('QUIT'), undefined, '玩家放弃的不救');
  assert.equal(lobby.rooms.get('NORM'), undefined, '普通房不救');
  assert.equal(lobby.rooms.get('CLST'), undefined, '别的 kind 的墓碑不救');
});

test('C⑥：同一账号在文档里已经有另一间活房时，墓碑不回填（避免凭空多一间）', async () => {
  const { client } = fakeStore();
  const store = new CheckpointStore({ url: 'redis://x', client, log: quiet });
  const t = T0 + HOUR;
  const other = savedRoomDoc({ code: 'OTHR', accountId: 'acc_12', since: t - 2 * HOUR });
  await store.saveLobby({ v: 1, kind: 'local', savedAt: t, sessions: 0, rooms: 1 });
  client.command('HSET', 'sp:lobby:rooms', other.code, JSON.stringify(other));
  await store.saveTombstone('WKMN', { v: 1, code: 'WKMN', kind: 'local', at: t, reason: 'empty', room: savedRoomDoc({ since: t - HOUR }), checkpoint: null });

  const registry = new SessionRegistry({ now: () => t });
  const lobby = new Lobby({ registry, getData: () => DATA, log: quiet, now: () => t, MatchClass: class { constructor(o) { this.opts = o; } start() {} dispose() {} onLeave() {} } });
  const persister = new LobbyPersister({ store, registry, lobby, now: () => t, restoreWaitMs: 0 });
  const res = await persister.restore();
  assert.equal(res.ok, true);
  assert.equal(lobby.rooms.get('OTHR') !== undefined, true, '文档里的那间照常恢复');
  assert.equal(lobby.rooms.get('WKMN'), undefined, '同账号的另一间活房在时，墓碑不再救第二间');
});

test('C⑤：明确要删的墓碑（管理员关房 / 被新房替换 / 玩家换房）不救回来', () => {
  const now = T0 + HOUR;
  const tomb = (room, reason) => ({ v: 1, code: room.code, kind: 'local', reason, room, checkpoint: null });
  for (const reason of ['admin-closed', 'replaced', 'switched']) {
    assert.equal(rescueRoomFromTombstone({ tomb: tomb(savedRoomDoc(), reason), kind: 'local', now, liveCodes: [] }), null,
      `reason=${reason} 是明确删除，不该被自动救回来`);
  }
  // 系统回收照旧可救：`empty` / `expired` / `node-restarted` / `shutdown`（窗口是否还在由 soloHold.until 说话）
  for (const reason of ['empty', 'expired', 'node-restarted', 'shutdown']) {
    assert.ok(rescueRoomFromTombstone({ tomb: tomb(savedRoomDoc({ since: now - HOUR }), reason), kind: 'local', now, liveCodes: [] }),
      `reason=${reason} 是系统回收，窗口内必须能救`);
  }
});

test('C④：文档里已经有这间活房时，墓碑不许覆盖它（活房优先）', async () => {
  const { client } = fakeStore();
  const store = new CheckpointStore({ url: 'redis://x', client, log: quiet });
  const t = T0 + HOUR;
  const live = savedRoomDoc({ code: 'WKMN', since: t - 4 * HOUR });
  const old = savedRoomDoc({ code: 'WKMN', since: t - 14 * HOUR });   // 一张更旧的墓碑
  assert.equal(await store.saveLobby({ v: 1, kind: 'local', savedAt: t, sessions: 0, rooms: 1 }), true);
  client.command('HSET', 'sp:lobby:rooms', 'WKMN', JSON.stringify(live));
  await store.saveTombstone('WKMN', { v: 1, code: 'WKMN', kind: 'local', at: t, reason: 'empty', room: old, checkpoint: null });

  const registry = new SessionRegistry({ now: () => t });
  const lobby = new Lobby({ registry, getData: () => DATA, log: quiet, now: () => t, MatchClass: class { constructor(o) { this.opts = o; } start() {} dispose() {} onLeave() {} } });
  const persister = new LobbyPersister({ store, registry, lobby, now: () => t, restoreWaitMs: 0 });
  const res = await persister.restore();
  assert.equal(res.ok, true);
  const back = lobby.rooms.get('WKMN');
  assert.ok(back, '房间在');
  assert.equal(Number(back.soloHold?.until ?? savedRunHoldOf(back, undefined, t)?.until), live.soloHold.until,
    '窗口以文档里的活房为准，不能被墓碑里那份旧的顶掉');
});
