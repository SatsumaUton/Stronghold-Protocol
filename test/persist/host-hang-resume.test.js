// 普通对局（非深潜）因版本 / 插件宿主异常（version-hang、plugin-crash、host-stopped 等）被意外结束时，
// 保留最近检查点与房间，原班玩家回到房间点「开始」可继续上一局。
// 2026-12-31：多个节点上的版本宿主同时失联 133 秒，8 局普通 coop / solo 对局直接结束且检查点被删；
// 这里锁住兜底行为：保留引用、保留房间窗口、原班座位校验、恢复后沿用同一 seed / 局号。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Lobby } from '../../server/lobby.js';
import { SessionRegistry } from '../../server/net.js';
import { LobbyPersister } from '../../server/persist/persister.js';
import { CheckpointStore } from '../../server/persist/store.js';
import { savedRunHoldOf } from '../../server/soloHold.js';
import { snapshotLobby, restoreLobby } from '../../server/persist/lobbyState.js';
import { DATA } from '../match/harness.js';
import { DEFAULT_VERSION } from '../../shared/versions.js';
process.env.SP_GATE_IGNORE = '1';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

function fakeStore() {
  const hashes = new Map();
  const values = new Map();
  const client = {
    ready: true, stats: {},
    async command(name, ...args) {
      switch (name) {
        case 'SET': values.set(args[0], args[1]); return 'OK';
        case 'GET': return values.get(args[0]) ?? null;
        case 'DEL': return values.delete(args[0]) ? 1 : 0;
        case 'HSET': {
          const m = hashes.get(args[0]) || new Map();
          for (let i = 1; i + 1 < args.length; i += 2) m.set(args[i], args[i + 1]);
          hashes.set(args[0], m);
          return 1;
        }
        case 'HGETALL': { const m = hashes.get(args[0]); return m ? [...m].flat() : []; }
        case 'HDEL': { const m = hashes.get(args[0]); if (m) for (const f of args.slice(1)) m.delete(f); return 1; }
        case 'PEXPIRE': return 1;
        case 'KEYS': return [...values.keys()];
        default: return null;
      }
    },
    async close() {},
  };
  return { client, hashes, values };
}

/** 普通 coop 房间（默认版本，本地对局）+ persister。 */
function setup() {
  const registry = new SessionRegistry();
  const persisted = fakeStore();
  const store = new CheckpointStore({ url: 'redis://x', client: persisted.client, log: quiet });
  const lobby = new Lobby({ registry, getData: () => DATA, log: quiet });
  const persister = new LobbyPersister({ store, registry, lobby, log: quiet, restoreWaitMs: 0 });
  lobby.persistence = persister;
  lobby.persistFlush = (reason = 'event') => { persister.flush(reason).catch(() => {}); };
  const host = registry.create('P');
  Object.assign(host, { guest: false, accountId: 'acc_P', connected: true });
  assert.deepEqual(lobby.create(host, { mode: 'coop', difficulty: 'NORMAL' }), { ok: true });
  const room = lobby.roomOf(host);
  assert.equal(lobby.startMatch(room, 'k1').ok, true);
  assert.ok(room.match, '房间开始了一局');
  return { lobby, persister, store, persisted, room, host, registry };
}

test('普通 coop 对局 version-hang：保留检查点与房间，点开始从同一局继续', async () => {
  const { lobby, persister, room, host, persisted } = setup();
  const seed = room.match.seed >>> 0;
  const matchNo = room.matchCount;
  persister.capture(room, room.match, 'prep-end');
  await persister.flush('prep-end');
  assert.ok(persister.matches.get(room.match)?.json, '检查点已写');

  lobby.onMatchEnd(room, room.matchCtx, { reason: 'version-hang' });
  await persister.flush('saved-run-test');
  const ref = room.savedCheckpoint;
  assert.ok(ref, '普通对局异常结束也保留续玩引用');
  assert.equal(ref.id, `L.${room.code}.${matchNo}.${seed.toString(36)}`);
  assert.equal(ref.reason, 'version-hang');
  assert.equal(ref.matchNo, matchNo);
  assert.equal(ref.seed >>> 0, seed);
  assert.equal(ref.seats?.length, 1, '普通对局记录原班座位');
  assert.equal(ref.seats[0].playerId, host.playerId);
  assert.equal(room.match, null, '对局已经结束并回到等待');
  const stored = JSON.parse(persisted.hashes.get('sp:lobby:rooms').get(room.code));
  assert.equal(stored.savedCheckpoint?.id, ref.id, '房间文档带着续玩引用');
  assert.ok(persisted.values.has(`sp:cp:${ref.id}`), '检查点本体还在');

  const hold = savedRunHoldOf(room, undefined, Date.now());
  assert.ok(hold && hold.until > Date.now(), '普通续玩房有 24 小时保存窗口');
  assert.equal(lobby.hasLiveHuman(room), true, '房间不会立刻按空房回收');

  const started = lobby.start(host);
  assert.equal(typeof started?.then, 'function');
  assert.deepEqual(await started, { ok: true });
  assert.ok(room.match, '从检查点恢复了上一局');
  assert.equal(room.match.seed >>> 0, seed, '沿用同一 seed');
  assert.equal(room.matchCount, matchNo, '沿用同一局号');
  assert.equal(room.savedCheckpoint, null, '恢复后摘掉引用');
});

test('普通对局异常结束的判定：非异常原因 / 赛事 / 作弊 / 测试房不留', () => {
  const { lobby, room, host } = setup();
  const ref = { kind: 'local', id: 'L.X.1.1', seed: 1, matchNo: 1, round: 5, phase: 'PREP', playerId: host.playerId, accountId: null };
  lobby.persistence = { keepResume: () => ref };
  const base = {
    mode: 'coop', variant: undefined, echoCfg: null, experimental: null, disposed: false, test: false,
    seats: [{ seat: 0, playerId: host.playerId, isBot: false, left: false }], match: null,
  };
  const mk = (extra) => Object.assign(Object.create(Object.getPrototypeOf(room)), base, extra);
  assert.ok(lobby._keepSavedCheckpoint(mk({}), { reason: 'version-hang' }), '普通对局 version-hang 保留');
  assert.ok(lobby._keepSavedCheckpoint(mk({}), { reason: 'plugin-crash' }), '插件宿主崩溃也保留');
  assert.equal(lobby._keepSavedCheckpoint(mk({}), { reason: 'admin-aborted' }), null, '主动结束不留');
  assert.equal(lobby._keepSavedCheckpoint(mk({}), { reason: 'abandoned' }), null, '放弃不留');
  assert.equal(lobby._keepSavedCheckpoint(mk({}), { victory: true }), null, '自然结束不留');
  assert.ok(lobby._keepSavedCheckpoint(mk({ variant: 'tournament' }), { reason: 'version-hang' }), '赛事房也保留');
  assert.equal(lobby._keepSavedCheckpoint(mk({ test: true }), { reason: 'version-hang' }), null, '测试房不留');
  assert.equal(lobby._keepSavedCheckpoint(mk({ experimental: { cheatConsole: true } }), { reason: 'version-hang' }), null, '作弊房不留');
  assert.equal(lobby._keepSavedCheckpoint(mk({ echoCfg: { some: 'tweak' } }), { reason: 'version-hang' }), null, '调参房不留');
  const left = mk({ seats: [{ seat: 0, playerId: host.playerId, isBot: false, left: true }] });
  assert.equal(lobby._keepSavedCheckpoint(left, { reason: 'version-hang' }), null, '有人离开不留');
});

test('普通多人对局：原班人马齐全才续，座位变化则放弃', () => {
  const { lobby, room, host } = setup();
  let called = 0;
  lobby.persistence = { resumeSavedRun: async () => { called++; return true; } };
  const seat = (playerId) => ({ seat: 0, playerId, isBot: false, left: false });
  const p2 = 'p_second';
  room.seats = [seat(host.playerId), seat(p2)];
  room.savedCheckpoint = {
    id: 'L.X.2.1', seed: 1, matchNo: 2, round: 4, phase: 'PREP', reason: 'version-hang', at: Date.now(),
    playerId: host.playerId, accountId: 'acc_P',
    seats: [{ playerId: host.playerId, accountId: 'acc_P' }, { playerId: p2 }],
  };
  const ok = lobby.startSavedRun(room, null);
  assert.equal(typeof ok?.then, 'function', '原班人马齐全时进入恢复');
  assert.equal(called, 1);

  // 换了一个人：不续，引用摘掉
  room.savedCheckpoint = {
    id: 'L.X.2.1', seed: 1, matchNo: 2, round: 4, phase: 'PREP', reason: 'version-hang', at: Date.now(),
    seats: [{ playerId: host.playerId, accountId: 'acc_P' }, { playerId: p2 }],
  };
  room.seats = [seat(host.playerId), seat('p_someone_else')];
  assert.equal(lobby.startSavedRun(room, null), null);
  assert.equal(room.savedCheckpoint, null, '不是原班人马就不续');

  // 有人离开（left）：不续
  room.savedCheckpoint = {
    id: 'L.X.2.1', seed: 1, matchNo: 2, round: 4, phase: 'PREP', reason: 'version-hang', at: Date.now(),
    seats: [{ playerId: host.playerId }, { playerId: p2 }],
  };
  room.seats = [seat(host.playerId), { seat: 1, playerId: p2, isBot: false, left: true }];
  assert.equal(lobby.startSavedRun(room, null), null);
  assert.equal(room.savedCheckpoint, null);
});

test('版本宿主（hosted）对局：captureHosted 的检查点也能被 keepResume 保留', async () => {
  const { lobby, persister, room, host } = setup();
  // 房间与 match 换成版本宿主的形状：MatchProxy 只有 hosted / opts / round / phase 等字段
  room.match = null;
  room.matchCtx = { live: true, ended: false, disposed: false, match: null };
  const proxy = {
    hosted: true, opts: { seed: 4242, matchNo: 1 }, round: 6, phase: 'COMBAT',
    seed: undefined, ended: false, disposed: false, tournamentKnown: false,
  };
  room.match = proxy;
  room.matchCtx.match = proxy;
  room.liveRound = 6;
  room.livePhase = 'COMBAT';
  const doc = { v: 1, phase: 'PREP', round: 6, seed: 4242, battlePrefix: '', seats: [], spectators: [], match: {}, players: [], pools: [], rng: {} };
  assert.ok(persister.captureHosted(room, proxy, doc, 'prep-end'), '宿主检查点被接收');
  await persister.flush('prep-end');
  assert.ok(persister.matches.get(proxy)?.json, '宿主检查点已写');
  const ref = persister.keepResume(room, proxy, 'version-hang');
  assert.ok(ref, '版本宿主对局异常结束时能拿到续玩引用');
  assert.equal(ref.seed >>> 0, 4242);
  assert.equal(ref.round, 6);
  assert.equal(ref.seats?.length, 1);
  assert.equal(ref.seats[0].playerId, host.playerId);
  assert.equal(lobby._keepSavedCheckpoint(room, { reason: 'version-hang' })?.reason, 'version-hang');
});

test('赛事房 version-hang：保留检查点，管理员再开始接着上一局', async () => {
  const registry = new SessionRegistry();
  const persisted = fakeStore();
  const store = new CheckpointStore({ url: 'redis://x', client: persisted.client, log: quiet });
  const lobby = new Lobby({ registry, getData: () => DATA, log: quiet });
  const TEAM = { id: 't1', name: 'A', captainAccountId: '100', members: [100, 101].map((n) => ({ accountId: String(n), label: `P${n}` })) };
  lobby.tournamentTeamsProvider = () => ({ enabled: true, matchName: '测试', version: DEFAULT_VERSION, difficulty: 'NORMAL', teamSize: 2, teams: [TEAM] });
  const persister = new LobbyPersister({ store, registry, lobby, log: quiet, restoreWaitMs: 0 });
  lobby.persistence = persister;
  lobby.persistFlush = (reason = 'event') => { persister.flush(reason).catch(() => {}); };
  const cap = registry.create('cap');
  Object.assign(cap, { name: 'cap', connected: true, guest: false, accountId: '100', adminId: false, admin: false });
  const mate = registry.create('mate');
  Object.assign(mate, { name: 'mate', connected: true, guest: false, accountId: '101', adminId: false, admin: false });
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'NORMAL', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  for (const s of room.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(cap, { ready: true }).ok, true);
  assert.equal(lobby.ready(mate, { ready: true }).ok, true);
  assert.equal(lobby.startByAdmin(room.code).ok, true, '赛事房开局');
  const seed = room.match.seed >>> 0, matchNo = room.matchCount;
  persister.capture(room, room.match, 'prep-end');
  await persister.flush('prep-end');

  lobby.onMatchEnd(room, room.matchCtx, { reason: 'version-hang' });
  await persister.flush('saved-run-test');
  const ref = room.savedCheckpoint;
  assert.ok(ref, '赛事房异常结束也保留续玩引用');
  assert.equal(ref.seats?.length, 2, '赛事房记录原班座位');
  assert.ok(savedRunHoldOf(room, undefined, Date.now()), '赛事房有保存窗口');
  assert.equal(lobby.hasLiveHuman(room), true, '赛事房不会立刻回收');

  // 重开后需要全员重新准备；管理员再点开始应接着上一局
  for (const s of room.seats) if (s && !s.isBot) s.ready = false;
  assert.equal(lobby.ready(cap, { ready: true }).ok, true);
  assert.equal(lobby.ready(mate, { ready: true }).ok, true);
  const started = lobby.startByAdmin(room.code);
  assert.equal(typeof started?.then, 'function', '有续玩检查点时异步恢复');
  assert.deepEqual(await started, { ok: true });
  assert.ok(room.match, '赛事房恢复上一局');
  assert.equal(room.match.seed >>> 0, seed, '沿用同一 seed');
  assert.equal(room.matchCount, matchNo, '沿用同一局号');
  assert.equal(room.savedCheckpoint, null, '恢复后摘掉引用');
  await persister.close();
});

test('普通续玩房：房间文档带 seats 读档后还在，窗口过期后不再保留', async () => {
  const { lobby, registry, room } = setup();
  const now = Date.now();
  room.savedCheckpoint = {
    id: `L.${room.code}.2.abc`, seed: 7, matchNo: 2, round: 9, phase: 'PREP',
    reason: 'version-hang', at: now, playerId: 'p_host', accountId: 'acc_P',
    seats: [{ playerId: 'p_host', accountId: 'acc_P' }, { playerId: 'p_second' }],
  };
  const doc = snapshotLobby({ registry, lobby, matchRef: () => null, kind: 'local' });
  const saved = doc.rooms.find((r) => r.code === room.code);
  assert.equal(saved.savedCheckpoint?.seats?.length, 2, '房间文档保存原班座位');
  const registry2 = new SessionRegistry();
  const lobby2 = new Lobby({ registry: registry2, getData: () => DATA, log: quiet });
  const res = restoreLobby({ doc, registry: registry2, lobby: lobby2, now, log: quiet });
  assert.equal(res.ok, true);
  const back = [...lobby2.rooms.values()].find((r) => r.code === room.code);
  assert.ok(back, '房间恢复');
  assert.equal(back.savedCheckpoint?.seats?.length, 2, '读档后原班座位还在');

  const fresh = savedRunHoldOf(back, undefined, now);
  assert.ok(fresh && fresh.until > now, '窗口内保留');
  assert.equal(savedRunHoldOf(back, undefined, now + 25 * 3600_000), null, '窗口过期不再保留');
});
