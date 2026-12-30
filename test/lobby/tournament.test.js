// test/lobby/tournament.test.js — 赛事房（维护者 2026-12-21）。
//
// 「队长开房」：管理员在后台把账号绑定为某队队长；只有队长能建赛事房，只有该队当前成员能入座；
// 任何玩家都能观战且不限人数；必须 4 名队员全部入场才能开始；普通房完全不受影响。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
process.env.SP_GATE_IGNORE ??= '1';
import { Lobby, TOURNAMENT_VERSION, TOURNAMENT_NODE_SEAT_BUDGET } from '../../server/lobby.js';
import tournamentAdmin from '../../matchmaker/tournament.cjs';
import { wireOptions, MatchProxy } from '../../server/match/host/proxy.js';
import { validHostMessage } from '../../server/match/host/ipc.js';
import { SessionRegistry } from '../../server/net.js';
import { getData, getVersionData } from '../../server/data.js';
import { DIFFICULTIES, modeIdFor } from '../../shared/constants.js';
import { DEFAULT_VERSION, VERSIONS, versionById } from '../../shared/versions.js';
import { msg, renderMessage } from '../../shared/i18n.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const VANILLA = 'a0'.repeat(32);
const CS = { 'act2autochess@V2_1': 'b1'.repeat(32), act1autochess: 'c1'.repeat(32), 'act1autochess@V1_1': 'd1'.repeat(32), 'act3autochess@V3_1': 'e1'.repeat(32), 'act3autochess@V3_1_1': 'f1'.repeat(32) };
const ALL = VERSIONS.map((v) => v.id);

/** 与 test/match/echo-version-lock.test.js 同一套版本 stub，让「第三期下半」在测试里可用。 */
function versionStub() {
  const csOf = (id) => (id === DEFAULT_VERSION ? VANILLA : CS[id]);
  const data = (id) => (id === DEFAULT_VERSION ? getData() : getVersionData(id));
  return {
    ids: ALL, defaultId: DEFAULT_VERSION, nonDefault: ALL.filter((id) => id !== DEFAULT_VERSION),
    isEnabled: (id) => ALL.includes(id), csOf,
    content: (id) => (id === DEFAULT_VERSION
      ? Object.freeze({ cs: VANILLA, vanilla: true, plugins: Object.freeze([]) })
      : Object.freeze({ cs: CS[id], vanilla: true, version: id, plugins: Object.freeze([]) })),
    data,
    dataOfCs: (cs) => { const id = ALL.find((x) => csOf(x) === cs); return id ? data(id) : null; },
    offered: (id, mode) => {
      if (!versionById(id).roomModes.includes(mode)) return [];
      const modes = data(id).config.modes;
      return DIFFICULTIES.filter((d) => Object.hasOwn(modes, modeIdFor(mode, d)));
    },
  };
}

const TEAM = {
  id: 't1', name: 'A队', captainAccountId: '100',
  members: [100, 101, 102, 103].map((n) => ({ accountId: String(n), label: `P${n}` })),
};

function make({ onMatch = null, clock = null } = {}) {
  const registry = new SessionRegistry();
  const lobby = new Lobby({
    registry,
    MatchClass: class { constructor(opts) { try { onMatch?.(opts); } catch { /* ignore */ } } start() {} dispose() {} },
    getData, versions: versionStub(), content: { cs: VANILLA }, log: quiet, now: clock ? () => clock.t : () => 1_000_000,
  });
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teams: [TEAM] });
  const player = (id, accountId, admin = false) => {
    const s = registry.create(id);
    Object.assign(s, {
      name: id, connected: true, roomCode: null, ws: null, guest: false,
      accountId: accountId == null ? null : String(accountId), adminId: admin, admin: false,
    });
    return s;
  };
  return { registry, lobby, player };
}

function created() {
  const { registry, lobby, player } = make();
  const cap = player('cap', '100');
  const r = lobby.create(cap, { mode: 'coop', difficulty: 'FUNNY', variant: 'tournament', version: 'act2autochess' });
  assert.equal(r.ok, true, `队长应能建赛事房：${JSON.stringify(r)}`);
  const room = lobby.roomOf(cap);
  return { registry, lobby, player, cap, room };
}

test('队长建房：强制 4 人 coop / 第三期下半 / 终极模拟', () => {
  const { room, cap } = created();
  assert.equal(room.variant, 'tournament');
  assert.equal(room.mode, 'coop');
  assert.equal(room.version, TOURNAMENT_VERSION);
  assert.equal(room.difficulty, 'ABYSS');
  assert.equal(room.tournamentTeamId, 't1');
  // room.state 必须带 variant：房间页据此隐藏难度 / 版本 / 公开同盟 / 实验性 / 接替 AI 等入口。
  const st = room.toState(Date.now(), cap.playerId);
  assert.equal(st.variant, 'tournament');
});

test('非队长 / 游客不能建赛事房；普通房不受影响', () => {
  const { lobby, player } = make();
  const notCaptain = player('u', '999');
  const r = lobby.create(notCaptain, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' });
  assert.equal(r.error, 'BAD_MSG');
  const guest = player('g', null);
  assert.equal(lobby.create(guest, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).error, 'BAD_MSG');
  // 普通 coop 建房照旧
  const normal = player('n', '200');
  assert.equal(lobby.create(normal, { mode: 'coop', difficulty: 'NORMAL' }).ok, true);
  // 普通房的 room.state 不带 variant（键集与加赛事房之前逐字节一致）。
  assert.equal(Object.hasOwn(lobby.roomOf(normal).toState(Date.now(), normal.playerId), 'variant'), false);
});

test('只有本队成员能入座；非队员 / 游客被拒', () => {
  const { lobby, player, room } = created();
  const mate = player('m1', '101');
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  const outsider = player('out', '999');
  assert.equal(lobby.join(outsider, { code: room.code }).error, 'BAD_MSG');
  const guest = player('g', null);
  assert.equal(lobby.join(guest, { code: room.code }).error, 'BAD_MSG');
  assert.equal(room.seatOf(mate.playerId) != null, true, '队员要落座');
});

test('任何玩家都能观战赛事房，且观战不限人数', () => {
  const { lobby, player, room } = created();
  const w1 = player('w1', '999');
  const w2 = player('w2', null); // 游客也能看
  assert.equal(lobby.spectate(w1, { code: room.code }).ok, true);
  assert.equal(lobby.spectate(w2, { code: room.code }).ok, true);
  assert.equal(room.spectatorLimit(), Number.MAX_SAFE_INTEGER);
  const st = room.toState(Date.now(), w1.playerId);
  assert.equal(st.unlimitedSpectators, true);
  assert.equal(Object.hasOwn(st, 'maxSpectators'), false, '赛事房不再下发固定的 maxSpectators');
});

test('同一队伍只能有一间赛事房：旧房还有队员时拒绝新建，空壳才收掉重建', () => {
  const { lobby, player, cap, room } = created();
  const mate = player('m1', '101');
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  // 队长换节点 / 掉线后，旧房还挂着队员；座位标 left 模拟「人走了但房间还在」。
  const capSeat = room.seatOf(cap.playerId);
  capSeat.left = true;
  capSeat.connected = false;
  room.hostId = null;
  const cap2 = player('cap2', '100');
  const dup = lobby.create(cap2, { mode: 'coop', variant: 'tournament' });
  assert.equal(dup.error, 'BAD_MSG', `同一队伍不能再开第二间：${JSON.stringify(dup)}`);
  assert.match(renderMessage(dup.detail), new RegExp(room.code), '提示里要带已有房间号');
  assert.equal(lobby.rooms.size, 1, '不能多出一间');
  // 队员也离开：旧房只剩空壳，允许收掉再建一间。
  const mateSeat = room.seatOf(mate.playerId);
  mateSeat.left = true;
  mateSeat.connected = false;
  const r2 = lobby.create(cap2, { mode: 'coop', variant: 'tournament' });
  assert.equal(r2.ok, true, `空壳旧房应先收掉：${JSON.stringify(r2)}`);
  assert.equal(lobby.rooms.size, 1, '仍然只有一间');
  assert.notEqual(lobby.roomOf(cap2).code, room.code, '新建的是另一间');
});

test('同一队伍的重复赛事房会被清理，保留对局中 / 真人数多的那间', () => {
  const { lobby, room } = created();
  const fake = (code, humans, match = null) => ({
    code, variant: 'tournament', tournamentTeamId: 't1', disposed: false, match,
    createdAt: 2, activeHumans: () => new Array(humans).fill({}),
  });
  const empty = fake('ZZZZ', 0);
  const filled = fake('YYYY', 2);
  lobby.rooms.set(empty.code, empty);
  lobby.rooms.set(filled.code, filled);
  const removed = [];
  lobby.disposeRoom = (r, reason) => { removed.push([r.code, reason]); r.disposed = true; };
  lobby.dedupeTournamentTeamRooms();
  assert.deepEqual(removed.map((x) => x[0]).sort(), [room.code, empty.code].sort(), '空壳和旧房被收掉');
  assert.equal(removed.every(([, reason]) => reason === 'duplicate-team'), true);
  assert.equal(lobby.rooms.get(filled.code).disposed || false, false, '人多的那间保留');
});

test('必须 4 名队员全部入场才能开始；AI 不能补位', () => {
  const { lobby, player, cap, room } = created();
  const m1 = player('m1', '101');
  const m2 = player('m2', '102');
  const m3 = player('m3', '103');
  for (const s of [m1, m2, m3]) assert.equal(lobby.join(s, { code: room.code }).ok, true);
  // 版本房需要每页先确认内容（room.needsContent）：测试里直接标记座位内容已就绪。
  for (const s of room.seats) if (s) s.content = 'ready';
  for (const s of [m1, m2, m3]) assert.equal(lobby.ready(s, { ready: true }).ok, true);
  // 赛事房由管理员开始；队长本人不能自行开始。
  const admin = player('admin', '900', true);
  assert.equal(lobby.spectate(admin, { code: room.code }).ok, true);
  assert.equal(lobby.start(cap).error, 'NOT_HOST', '队长（非管理员）不能自行开始');
  // 队长（房主）在赛事房里也要点「准备就绪」：没准备时管理员也不能开始。
  assert.equal(lobby.startByAdmin(room.code).error, 'NOT_READY');
  assert.equal(lobby.ready(cap, { ready: true }).ok, true, '房主可以准备');
  assert.equal(lobby.start(admin).ok, true, '管理员观战状态下可以开始');
  assert.ok(room.match, '对局已开始');
});

test('少于 4 人时开始被拒（NOT_READY）', () => {
  const { lobby, player, room } = created();
  const m1 = player('m1', '101');
  assert.equal(lobby.join(m1, { code: room.code }).ok, true);
  for (const s of room.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(m1, { ready: true }).ok, true);
  const admin = player('admin', '900', true);
  assert.equal(lobby.spectate(admin, { code: room.code }).ok, true);
  const r = lobby.start(admin);
  assert.equal(r.error, 'NOT_READY');
  assert.equal(!!room.match, false, '不能开成 2 人局');
});

test('赛事房队长退出即解散，不把房主交给队员', () => {
  const { lobby, player, cap, room } = created();
  const mate = player('m1', '101');
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  assert.equal(room.hostId, cap.playerId);
  assert.equal(lobby.leave(cap).ok, true);
  assert.equal(room.disposed, true, '队长退出 = 房间解散');
  assert.equal(lobby.rooms.has(room.code), false, '房间从目录移除');
});

test('赛事房普通队员退出不改变队长 / 不解散', () => {
  const { lobby, player, cap, room } = created();
  const mate = player('m1', '101');
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  assert.equal(lobby.leave(mate).ok, true);
  assert.equal(room.disposed, false, '普通队员退出，房间保留');
  assert.equal(room.hostId, cap.playerId, '房主仍是队长，不转交');
});

test('赛事房队长在对局中退出：不打断对局，但房主不转交；终局后解散', () => {
  const { lobby, player, room } = created();
  const mate = player('m1', '101');
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  // 模拟对局进行中：座位保留、只标 left；终局时由 onMatchEnd 走 migrateHost 回收。
  room.match = { round: 1 };
  room.seats[0].left = true;
  room.seats[0].connected = false;
  lobby.migrateHost(room);
  assert.equal(room.disposed, false, '对局中先不打断');
  assert.equal(room.hostId, null, '不把房主交给队员');
  room.match = null;
  lobby.migrateHost(room);
  assert.equal(room.disposed, true, '终局后回收房间');
});

test('赛事房禁止 重刷 / 公开同盟 / 实验性 / 改难度 / 改版本', () => {
  const { lobby, cap, room } = created();
  assert.equal(room.listed, true, '创建即公开');
  assert.equal(lobby.setListed(cap, { listed: false }).error, 'BAD_MSG');
  assert.equal(room.listed, true, '不能取消公开');
  assert.equal(lobby.setExperimental(cap, { experimental: { playerCapacity: 4, disableDuckLord: true } }).error, 'BAD_MSG');
  assert.equal(lobby.setDifficulty(cap, { difficulty: 'HARD' }).error, 'BAD_MSG');
  assert.equal(lobby.proposeVersion(cap, { version: 'act2autochess' }).error, 'BAD_MSG');
  assert.equal(lobby.rerollSetup(cap, { setupRevision: 0 }).error, 'BAD_MSG');
  // 赛事房强制原版内容：不能临时加载玩法插件。
  assert.equal(lobby.setPlugins(cap, { plugins: [] }).error, 'BAD_MSG');
  // 没有 AI 队友：AI 选人顺序 / 观战者接替 AI 都关闭。
  assert.equal(lobby.setAiPicksLast(cap, { on: true }).error, 'BAD_MSG');
  // 赛事房没有 AI 队友：不允许「观战者接替 AI」。
  assert.equal(lobby.setAiTakeover(cap, { on: true }).error, 'BAD_MSG');
  assert.equal(room.aiTakeoverEnabled, false);
});

test('赛事房不能「匹配队友」（不能拉路人凑桌）', () => {
  const { lobby, cap, room } = created();
  assert.equal(lobby.matchmaking(cap, { on: true }).error, 'BAD_MSG');
  assert.equal(room.matchmaking, false);
  // 取消匹配仍放行（清理旧状态）
  assert.equal(lobby.matchmaking(cap, { on: false }).ok, true);
});

test('公开列表：赛事房带队名；队友可加入，非队友只能观战', () => {
  const { lobby, player, room } = created();
  const mate = player('m1', '101');
  const asMate = lobby.roomList({}, mate);
  const row = asMate.reply.rooms.find((r) => r.code === room.code);
  assert.ok(row, '赛事房要出现在公开列表');
  assert.equal(row.teamName, 'A队');
  assert.equal(row.joinable, true, '队友可以从列表加入');
  assert.equal(Object.hasOwn(row, 'teamId'), false, '不下发内部 teamId');
  const outsider = player('o', '999');
  const asOut = lobby.roomList({}, outsider);
  const row2 = asOut.reply.rooms.find((r) => r.code === room.code);
  assert.equal(row2.joinable, false, '非队友只能观战');
});

test('后台直接开始赛事房：4 人（含队长）就绪即可；非赛事房 / 已开始被拒', () => {
  const { lobby, player, cap, room } = created();
  const m1 = player('m1', '101');
  const m2 = player('m2', '102');
  const m3 = player('m3', '103');
  for (const s of [m1, m2, m3]) assert.equal(lobby.join(s, { code: room.code }).ok, true);
  for (const s of room.seats) if (s) s.content = 'ready';
  for (const s of [m1, m2, m3]) assert.equal(lobby.ready(s, { ready: true }).ok, true);
  // 非赛事房：后台不能开始
  const normal = player('n', '200');
  assert.equal(lobby.create(normal, { mode: 'coop', difficulty: 'NORMAL' }).ok, true);
  assert.equal(lobby.startByAdmin(lobby.roomOf(normal).code).error, 'BAD_MSG');
  // 队长还没准备：后台不能开始（房主/队长也要点「准备就绪」）。
  assert.equal(lobby.startByAdmin(room.code).error, 'NOT_READY');
  assert.equal(lobby.ready(cap, { ready: true }).ok, true, '队长可以准备');
  // 赛事房 4 人（含队长）就绪：后台直接开始
  const started = lobby.startByAdmin(room.code);
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.ok(room.match);
  assert.equal(lobby.startByAdmin(room.code).error, 'ROOM_STARTED');
});

test('后台开始赛事房也要求 4 人全部就绪', () => {
  const { lobby, player, room } = created();
  const m1 = player('m1', '101');
  assert.equal(lobby.join(m1, { code: room.code }).ok, true);
  for (const s of room.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(m1, { ready: true }).ok, true);
  assert.equal(lobby.startByAdmin(room.code).error, 'NOT_READY');
});

test('最高管理员（owner）无视队长绑定也能建赛事房；普通 admin 仍被拦', () => {
  const { lobby, player } = make();
  // 普通 admin（不是 owner、也不是队长）仍不能建
  const admin = player('adm', '997', true);
  admin.accountRole = 'admin';
  assert.equal(lobby.create(admin, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).error, 'BAD_MSG');
  // owner 可以建（无队伍 → 登录玩家可加入，游客仍拒绝）
  const owner = player('owner', '999', true);
  owner.accountRole = 'owner';
  const r = lobby.create(owner, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const room = lobby.roomOf(owner);
  assert.equal(room.variant, 'tournament');
  assert.equal(room.tournamentTeamId, undefined);
  const mate = player('m1', '101');
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  const guest = player('g', null);
  assert.equal(lobby.join(guest, { code: room.code }).error, 'BAD_MSG');
  const out = player('out', '998');
  const row = lobby.roomList({}, out).reply.rooms.find((x) => x.code === room.code);
  assert.equal(row.joinable, true, '无队伍的赛事房对登录玩家可加入');
});

test('后台配置的版本 / 难度生效（不再写死）', () => {
  const { lobby, player } = make();
  lobby.tournamentTeamsProvider = () => ({ enabled: true, version: 'act2autochess', difficulty: 'HARD', teams: [TEAM] });
  const cap = player('cap', '100');
  const r = lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const room = lobby.roomOf(cap);
  assert.equal(room.version, 'act2autochess');
  assert.equal(room.difficulty, 'HARD');
});

test('配置了该版本不支持的难度：建房被拒（不静默降级）', () => {
  const { lobby, player } = make();
  lobby.tournamentTeamsProvider = () => ({ enabled: true, version: 'act1autochess', difficulty: 'ABYSS', teams: [TEAM] });
  const cap = player('cap', '100');
  const r = lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' });
  assert.equal(r.error, 'VERSION_UNSUPPORTED');
});

test('名片干员写入座位，其他玩家从 room.state 读到同一张卡', () => {
  const { lobby, player } = make();
  const team = { ...TEAM, members: [100, 101].map((n) => ({ accountId: String(n), label: `P${n}` })) };
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, teams: [team] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const mate = player('m1', '101');
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  const charId = getData()['card-roster'].operators[0].charId;
  assert.equal(lobby.card(cap, { charId }).ok, true);
  const state = room.toState(Date.now(), mate.playerId);
  assert.equal(state.seats.find((s) => s && s.playerId === cap.playerId).card, charId);
});

test('赛事名字是全局设置：房间标题直接跟随后台（不需要逐间改）', () => {
  const { lobby, player } = make();
  const cap = player('cap', '100');
  let name = '第一届最强卫戍争霸赛';
  lobby.tournamentTeamsProvider = () => ({ enabled: true, matchName: name, teams: [TEAM] });
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  assert.equal(room.toState(Date.now(), cap.playerId).tournamentMatchName, name);
  name = '第二届 · 小组赛';
  assert.equal(room.toState(Date.now(), cap.playerId).tournamentMatchName, name, '改全局名字后现有房间标题也更新');
  // 普通房不带这个键
  const normal = player('n', '200');
  assert.equal(lobby.create(normal, { mode: 'coop', difficulty: 'NORMAL' }).ok, true);
  assert.equal(Object.hasOwn(lobby.roomOf(normal).toState(), 'tournamentMatchName'), false);
});

test('后台改队伍人数后，现有未开局赛事房跟随（改人数不用重建房）', () => {
  const { lobby, player } = make();
  let size = 4;
  const team = { ...TEAM, members: [100, 101, 102, 103, 104, 105].map((n) => ({ accountId: String(n), label: `P${n}` })) };
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: size, teams: [team] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  assert.equal(room.capacity, 4);
  assert.equal(room.seats.length, 4);
  size = 6;
  lobby.syncTournamentRooms();
  assert.equal(room.capacity, 6, '现有房间容量跟随后台');
  assert.equal(room.seats.length, 6);
  assert.equal(room.experimental.playerCapacity, 6, '多人房要同步 experimental.playerCapacity');
  size = 4;
  lobby.syncTournamentRooms();
  assert.equal(room.capacity, 4);
  assert.equal(room.seats.length, 4);
});

test('后台改版本 / 难度 / 实验性 / owner 工具 / 种子 / 名字：现有未开局房一起同步', () => {
  const { lobby, player } = make();
  const team = { ...TEAM, members: [100, 101].map((n) => ({ accountId: String(n), label: `P${n}` })) };
  let cfg = {
    version: TOURNAMENT_VERSION, difficulty: 'ABYSS', teamSize: 2, experimental: null,
    allowOwnerTools: true, unifiedSeed: false, seed: null, matchName: '',
    spectatorDelaySec: 0, pausePolicy: 'off',
  };
  lobby.tournamentTeamsProvider = () => ({ enabled: true, ...cfg, teams: [team] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const mate = player('m1', '101');
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  for (const s of room.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(cap, { ready: true }).ok, true);
  assert.equal(lobby.ready(mate, { ready: true }).ok, true);

  cfg = {
    version: 'act3autochess@V3_1', difficulty: 'HARD', teamSize: 2,
    experimental: { revivalEnabled: true, disableSharedPool: false },
    allowOwnerTools: false, unifiedSeed: true, seed: 987654321, matchName: '第二届 · 小组赛',
    spectatorDelaySec: 20, pausePolicy: 'vote',
  };
  lobby.syncTournamentRooms();
  assert.equal(room.version, 'act3autochess@V3_1');
  assert.equal(room.difficulty, 'HARD');
  assert.equal(room.experimental.revivalEnabled, true);
  assert.equal(room.spectatorDelayMs, 20_000);
  assert.equal(room.seats.every((s) => !s || s.ready === false), true, '规则变了，所有人要重新准备');
  const state = room.toState(Date.now(), cap.playerId);
  assert.equal(state.ownerTools, false);
  assert.equal(state.tournamentUnifiedSeed, true);
  assert.equal(state.tournamentSeed, 987654321);
  assert.equal(state.tournamentMatchName, '第二届 · 小组赛');
  assert.equal(state.spectatorDelaySec, 20);
  assert.equal(state.pausePolicy, 'vote');

  // 只改显示 / 种子：不应该清掉准备状态
  for (const s of room.seats) if (s) s.ready = true;
  cfg = { ...cfg, allowOwnerTools: true, seed: 123, matchName: '第二届 · 决赛' };
  lobby.syncTournamentRooms();
  assert.equal(room.seats.every((s) => !s || s.ready === true), true);
  assert.equal(room.toState(Date.now(), cap.playerId).ownerTools, true);
  assert.equal(room.toState(Date.now(), cap.playerId).tournamentSeed, 123);
});

test('比赛中的玩家不能观战其他赛事房（未在对局状态 / 本局结束后可以）', () => {
  const { lobby, player } = make();
  const teamB = {
    id: 't2', name: 'B队', captainAccountId: '200',
    members: ['200', '201'].map((n) => ({ accountId: n, label: `P${n}` })),
  };
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teams: [TEAM, teamB] });
  const capA = player('capA', '100');
  assert.equal(lobby.create(capA, { mode: 'coop', variant: 'tournament' }).ok, true);
  const roomA = lobby.roomOf(capA);
  const capB = player('capB', '200');
  assert.equal(lobby.create(capB, { mode: 'coop', variant: 'tournament' }).ok, true);
  const roomB = lobby.roomOf(capB);
  // A 队的 101 在打对局（座位保留；退出对局界面只会把 seat.left 置 true）
  roomA.seats[1] = { playerId: 'ghost101', accountId: '101', name: 'P101', connected: false, seat: 1, isBot: false };
  roomA.match = { addSpectator() {}, removeSpectator() {} };

  const w1 = player('w1', '101');
  const blocked = lobby.spectate(w1, { code: roomB.code });
  assert.equal(blocked.error, 'BAD_MSG', '比赛中的玩家不能观战其他赛事房');
  assert.match(String(blocked.detail?.msgid || ''), /正在赛事对局中/);

  // 退出了对局界面也一样：比赛还在打，不能换去观战对手
  roomA.seats[1].left = true;
  const w2 = player('w2', '101');
  assert.equal(lobby.spectate(w2, { code: roomB.code }).error, 'BAD_MSG', 'seat.left 仍算比赛中的玩家');

  // 本局结束（room.match 置空）→ 参赛者可以观看
  roomA.match = null;
  roomA.seats[1] = null;
  const w3 = player('w3', '101');
  assert.equal(lobby.spectate(w3, { code: roomB.code }).ok, true, '未在对局状态的参赛者可以观看');
});

test('跨节点赛事对局：其他节点上报的比赛账号同样不能观战', () => {
  const { lobby, player } = make();
  const teamB = {
    id: 't2', name: 'B队', captainAccountId: '200',
    members: ['200', '201'].map((n) => ({ accountId: n, label: `P${n}` })),
  };
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teams: [TEAM, teamB] });
  const capB = player('capB', '200');
  assert.equal(lobby.create(capB, { mode: 'coop', variant: 'tournament' }).ok, true);
  const roomB = lobby.roomOf(capB);

  lobby.remoteTournamentLive = new Map([['101', 'ZZZZ']]);
  const w1 = player('w1', '101');
  assert.equal(lobby.spectate(w1, { code: roomB.code }).error, 'BAD_MSG', '别的节点上正在比赛也不能观战');

  lobby.remoteTournamentLive = new Map();
  const w2 = player('w2', '101');
  assert.equal(lobby.spectate(w2, { code: roomB.code }).ok, true);
});

test('赛事房 owner 工具：对局内 / 普通观战 / 隐身观战都能用，普通 admin 不行', () => {
  const { lobby, player, cap, room } = created();
  const mates = [player('m1', '101'), player('m2', '102'), player('m3', '103')];
  for (const s of mates) assert.equal(lobby.join(s, { code: room.code }).ok, true);
  for (const s of room.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(cap, { ready: true }).ok, true);
  for (const s of mates) assert.equal(lobby.ready(s, { ready: true }).ok, true);
  assert.equal(lobby.startByAdmin(room.code).ok, true);

  const calls = [];
  room.match = {
    players: new Map(),
    setAdmin(id, admin, adminId) { calls.push({ id, admin, adminId }); },
    handle(id, msg) { return { ok: true, who: id, cmd: msg.cmd }; },
  };

  const owner = player('owner', '999');
  Object.assign(owner, { admin: true, adminId: true, accountRole: 'owner', gameTool: true });
  const admin = player('adm', '998');
  Object.assign(admin, { admin: true, adminId: true, accountRole: 'admin', gameTool: true });

  // 普通观战席：owner 能用
  assert.equal(lobby.spectate(owner, { code: room.code }).ok, true);
  calls.length = 0;
  assert.equal(lobby.routeGameNow(owner, { t: 'g.test', cmd: 'funds', args: { n: 1 } }).ok, true,
    '普通观战 owner 可以下 g.test');
  assert.equal(calls.at(-1)?.admin, true, 'owner 观战时 ps.admin = true');

  // 普通观战席：普通 admin 在赛事房被拒
  assert.equal(lobby.spectate(admin, { code: room.code }).ok, true);
  calls.length = 0;
  const denied = lobby.routeGameNow(admin, { t: 'g.test', cmd: 'funds', args: { n: 1 } });
  assert.ok(denied.error, '普通 admin 在赛事房不能下 g.test');
  assert.equal(calls.length, 0, '普通 admin 不会拿到 ps.admin');

  // 隐身观战：owner 也能用（room.hiddenSpectators 不在 seats / spectators 里）
  const hidden = player('hidden', '997');
  Object.assign(hidden, { admin: true, adminId: true, accountRole: 'owner', gameTool: true });
  room.hiddenSpectators.push({ playerId: hidden.playerId, name: 'hidden', connected: true, accountId: '997' });
  hidden.roomCode = room.code;
  calls.length = 0;
  assert.equal(lobby.routeGameNow(hidden, { t: 'g.test', cmd: 'funds', args: { n: 1 } }).ok, true,
    '隐身观战 owner 可以下 g.test');
  assert.equal(calls.at(-1)?.admin, true, '隐身观战 owner 的 ps.admin = true');
  // 后台改开关时，隐身观战也要一起收回
  lobby.applyTournamentOwnerTools(room, false);
  assert.equal(calls.at(-1)?.admin, false, '关闭 owner 工具时隐身观战也收回 ps.admin');
});

test('后台关闭 owner 工具后：观战席 owner 也不能用 g.test', () => {
  const { lobby, player, cap, room } = created();
  const mates = [player('m1', '101'), player('m2', '102'), player('m3', '103')];
  for (const s of mates) assert.equal(lobby.join(s, { code: room.code }).ok, true);
  for (const s of room.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(cap, { ready: true }).ok, true);
  for (const s of mates) assert.equal(lobby.ready(s, { ready: true }).ok, true);
  assert.equal(lobby.startByAdmin(room.code).ok, true);
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teams: [TEAM], allowOwnerTools: false });

  const calls = [];
  room.match = {
    players: new Map(),
    setAdmin(id, admin) { calls.push({ id, admin }); },
    handle() { return { ok: true }; },
  };
  const owner = player('owner', '999');
  Object.assign(owner, { admin: true, adminId: true, accountRole: 'owner', gameTool: true });
  assert.equal(lobby.spectate(owner, { code: room.code }).ok, true);
  calls.length = 0;
  assert.ok(lobby.routeGameNow(owner, { t: 'g.test', cmd: 'funds' }).error, '关闭后 owner 被拒');
  assert.equal(calls.length, 0, '关闭后观战席 owner 也不会拿到 ps.admin');
});

test('赛事房观战延迟：普通观战者进延迟队列，管理员观战不延迟', () => {
  const { lobby, player } = make();
  const team = { ...TEAM, members: [100, 101].map((n) => ({ accountId: String(n), label: `P${n}` })) };
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, spectatorDelaySec: 30, teams: [team] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  assert.equal(room.spectatorDelayMs, 30_000);
  const spec = player('spec', '900');
  assert.equal(lobby.spectate(spec, { code: room.code }).ok, true);
  const admin = player('adm', '901', true);
  assert.equal(lobby.spectate(admin, { code: room.code }).ok, true);
  lobby.broadcastRoom(room, { t: 'm.public', phase: 'PREP', round: 1 });
  assert.equal(room._spectatorQueues?.get(spec.playerId)?.length, 1, '普通观战者先进延迟队列');
  assert.equal(room._spectatorQueues?.get(admin.playerId), undefined, '管理员观战实时');
  lobby.clearSpectatorQueues(room);
});

test('后台暂停策略传给赛事对局（off / vote / disconnect；disconnect 不开放手动投票暂停）', () => {
  let opts = null;
  const { lobby, player } = make({ onMatch: (o) => { opts = o; } });
  const team = { ...TEAM, members: [100, 101].map((n) => ({ accountId: String(n), label: `P${n}` })) };
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, pausePolicy: 'disconnect', teams: [team] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const mate = player('m1', '101');
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  for (const s of room.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(cap, { ready: true }).ok, true);
  assert.equal(lobby.ready(mate, { ready: true }).ok, true);
  assert.equal(lobby.startByAdmin(room.code).ok, true);
  assert.equal(opts.tournamentAutoPause, true, 'pausePolicy=disconnect 传到 Match');
  assert.equal(opts.tournamentPauseVote, false, 'disconnect 策略不开放手动投票暂停');
  assert.equal(opts.clientCombat, false, '赛事房强制服务端结算');
});

test('后台暂停策略 vote 传给赛事对局：开放全员投票暂停，不启用掉线自动暂停', () => {
  let opts = null;
  const { lobby, player } = make({ onMatch: (o) => { opts = o; } });
  const team = { ...TEAM, members: [100, 101].map((n) => ({ accountId: String(n), label: `P${n}` })) };
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, pausePolicy: 'vote', teams: [team] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const mate = player('m1', '101');
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  for (const s of room.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(cap, { ready: true }).ok, true);
  assert.equal(lobby.ready(mate, { ready: true }).ok, true);
  assert.equal(lobby.startByAdmin(room.code).ok, true);
  assert.equal(opts.tournamentPauseVote, true, 'pausePolicy=vote 开放手动投票暂停');
  assert.equal(opts.tournamentAutoPause, false, 'vote 策略不自动掉线暂停');
});

test('后台暂停策略 disconnect_vote 传给赛事对局：掉线自动暂停与手动投票暂停同时开放', () => {
  let opts = null;
  const { lobby, player } = make({ onMatch: (o) => { opts = o; } });
  const team = { ...TEAM, members: [100, 101].map((n) => ({ accountId: String(n), label: `P${n}` })) };
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, pausePolicy: 'disconnect_vote', teams: [team] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const mate = player('m1', '101');
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  for (const s of room.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(cap, { ready: true }).ok, true);
  assert.equal(lobby.ready(mate, { ready: true }).ok, true);
  assert.equal(lobby.startByAdmin(room.code).ok, true);
  assert.equal(opts.tournamentPauseVote, true, 'disconnect_vote 开放手动投票暂停');
  assert.equal(opts.tournamentAutoPause, true, 'disconnect_vote 同时开放掉线自动暂停');
});

test('四种暂停策略全部正确传到赛事对局（off / vote / disconnect / disconnect_vote）', () => {
  const team = { ...TEAM, members: [100, 101].map((n) => ({ accountId: String(n), label: `P${n}` })) };
  for (const [policy, wantVote, wantAuto] of [
    ['off', false, false],
    ['vote', true, false],
    ['disconnect', false, true],
    ['disconnect_vote', true, true],
  ]) {
    let opts = null;
    const { lobby, player } = make({ onMatch: (o) => { opts = o; } });
    lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, pausePolicy: policy, teams: [team] });
    const cap = player('cap', '100');
    assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
    const room = lobby.roomOf(cap);
    const mate = player('m1', '101');
    assert.equal(lobby.join(mate, { code: room.code }).ok, true);
    for (const s of room.seats) if (s) s.content = 'ready';
    assert.equal(lobby.ready(cap, { ready: true }).ok, true);
    assert.equal(lobby.ready(mate, { ready: true }).ok, true);
    assert.equal(lobby.startByAdmin(room.code).ok, true, `${policy}: 开局成功`);
    assert.equal(opts.tournamentPauseVote, wantVote, `${policy}: tournamentPauseVote`);
    assert.equal(opts.tournamentAutoPause, wantAuto, `${policy}: tournamentAutoPause`);
  }
});

test('赛事暂停策略归一化：保留 off / vote / disconnect / disconnect_vote，未知值按 off 处理', () => {
  const team = { ...TEAM, members: [100, 101].map((n) => ({ accountId: String(n), label: `P${n}` })) };
  const base = { version: 'act3autochess@V3_1_1', difficulty: 'ABYSS', teamSize: 2, teams: [team] };
  assert.equal(tournamentAdmin.normalize({ ...base, pausePolicy: 'vote' }).doc.pausePolicy, 'vote');
  assert.equal(tournamentAdmin.normalize({ ...base, pausePolicy: 'disconnect' }).doc.pausePolicy, 'disconnect');
  assert.equal(tournamentAdmin.normalize({ ...base, pausePolicy: 'disconnect_vote' }).doc.pausePolicy, 'disconnect_vote');
  assert.equal(tournamentAdmin.normalize({ ...base, pausePolicy: 'off' }).doc.pausePolicy, 'off');
  assert.equal(tournamentAdmin.normalize({ ...base, pausePolicy: 'bogus' }).doc.pausePolicy, 'off');
});

test('赛事暂停策略下拉菜单共有四个选项，前后端取值一致', () => {
  for (const p of ['../../matchmaker/public/admin.html', '../../matchmaker/public/tournament.html']) {
    const html = readFileSync(new URL(p, import.meta.url), 'utf8');
    const options = [...html.matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g)].map((m) => [m[1], m[2]]);
    const labels = Object.fromEntries(options);
    assert.equal(labels.off, '禁止暂停');
    assert.equal(labels.vote, '全员投票暂停');
    assert.equal(labels.disconnect, '掉线自动暂停');
    assert.equal(labels.disconnect_vote, '掉线自动暂停（也可手动投票）');
  }
  const js = readFileSync(new URL('../../matchmaker/public/tournament.js', import.meta.url), 'utf8');
  assert.match(js, /PAUSE_POLICIES = \['off', 'vote', 'disconnect', 'disconnect_vote'\]/);
});

test('统一随机种子：开启后所有赛事房用后台种子开局', () => {
  const seeds = [];
  const { lobby, player } = make({ onMatch: (opts) => seeds.push(opts.seed) });
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 4, unifiedSeed: true, seed: 123456789, teams: [TEAM] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const mates = [player('m1', '101'), player('m2', '102'), player('m3', '103')];
  for (const s of mates) assert.equal(lobby.join(s, { code: room.code }).ok, true);
  for (const s of room.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(cap, { ready: true }).ok, true);
  for (const s of mates) assert.equal(lobby.ready(s, { ready: true }).ok, true);
  assert.equal(lobby.startByAdmin(room.code).ok, true);
  assert.equal(seeds.at(-1), 123456789 >>> 0);
});

test('赛事进行中冻结规则 / 种子：未开局房等本批结束后再跟随', () => {
  const teamA = { ...TEAM, id: 'ta', name: 'A队', members: [100, 101].map((n) => ({ accountId: String(n) })) };
  const teamB = { id: 'tb', name: 'B队', captainAccountId: '200', members: [200, 201].map((n) => ({ accountId: String(n) })) };
  let cfg = {
    enabled: true, version: TOURNAMENT_VERSION, difficulty: 'ABYSS', teamSize: 2,
    unifiedSeed: true, seed: 111, bannedBands: [], teams: [teamA, teamB],
  };
  const { lobby, player } = make();
  lobby.tournamentTeamsProvider = () => cfg;
  const capA = player('capA', '100');
  assert.equal(lobby.create(capA, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const roomA = lobby.roomOf(capA);
  const mateA = player('mateA', '101');
  assert.equal(lobby.join(mateA, { code: roomA.code }).ok, true);
  for (const s of roomA.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(capA, { ready: true }).ok, true);
  assert.equal(lobby.ready(mateA, { ready: true }).ok, true);

  const capB = player('capB', '200');
  assert.equal(lobby.create(capB, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const roomB = lobby.roomOf(capB);
  const mateB = player('mateB', '201');
  assert.equal(lobby.join(mateB, { code: roomB.code }).ok, true);
  assert.equal(roomB.tournamentSeed, 111);
  for (const s of roomB.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(capB, { ready: true }).ok, true);
  assert.equal(lobby.ready(mateB, { ready: true }).ok, true);

  assert.equal(lobby.startByAdmin(roomA.code).ok, true);
  assert.ok(roomA.match, 'A 队对局已开始');
  assert.equal(lobby.hasLiveTournamentRoom(), true, '有对局进行中');

  cfg = { ...cfg, difficulty: 'HARD', seed: 222, bannedBands: ['band_amiya'] };
  lobby.syncTournamentRooms();
  assert.equal(roomB.tournamentSeed, 111, '有对局进行中：未开局房不拿新种子');
  assert.deepEqual(roomB.tournamentBannedBands, [], '规则冻结');
  assert.equal(roomB.difficulty, 'ABYSS', '难度冻结');
  assert.equal(roomB.seats.every((s) => !s || s.ready === true), true, '冻结期间不清准备');

  roomA.match = null; // 本批结束
  lobby.syncTournamentRooms();
  assert.equal(roomB.tournamentSeed, 222, '全部结束后才应用新种子');
  assert.deepEqual(roomB.tournamentBannedBands, ['band_amiya']);
  assert.equal(roomB.difficulty, 'HARD');
  assert.equal(roomB.seats.every((s) => !s || s.ready === false), true, '规则变化清空准备');
});

test('单节点赛事座位预算：20 人房可配 4 人房，但不允许两间 20 人房', () => {
  const { lobby } = make();
  const live = (cap) => ({ variant: 'tournament', match: {}, capacity: cap, seats: new Array(cap).fill(null), disposed: false });
  lobby.rooms.set('AAAA', live(20));
  assert.equal(lobby.tournamentNodeSeatLoad(), 20);
  assert.ok(20 + 4 <= TOURNAMENT_NODE_SEAT_BUDGET, '20 + 4 允许');
  lobby.rooms.set('BBBB', live(20));
  assert.equal(lobby.tournamentNodeSeatLoad(), 40);
  assert.ok(40 > TOURNAMENT_NODE_SEAT_BUDGET, '两间 20 人房超过预算');
});

test('规则指纹：room.state / 房间列表 / 后台算法同源，改种子会变', () => {
  let cfg = { enabled: true, teamSize: 2, unifiedSeed: true, seed: 123, bannedBands: ['band_amiya'], teams: [TEAM] };
  const { lobby, player } = make();
  lobby.tournamentTeamsProvider = () => cfg;
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const hash = lobby.tournamentConfig(true).rulesHash;
  assert.match(hash, /^[0-9a-f]{16}$/);
  assert.equal(tournamentAdmin.rulesHashOf(lobby.tournamentConfig(true)), hash, '后台与节点同一算法');
  assert.equal(room.toState(Date.now(), cap.playerId).tournamentRulesHash, hash);
  const row = lobby.roomList({}, cap).reply.rooms.find((r) => r.code === room.code);
  assert.equal(row.rulesHash, hash, '房间列表带规则指纹');
  cfg = { ...cfg, seed: 456 };
  lobby.syncTournamentRooms();
  assert.notEqual(lobby.tournamentConfig(true).rulesHash, hash, '改种子后指纹变化');
  assert.equal(room.toState(Date.now(), cap.playerId).tournamentRulesHash, lobby.tournamentConfig(true).rulesHash);
});

test('观战延迟「回合结束后观看」：回合结束时按原始节奏回放（落后一回合，不是每回合一张截图）', () => {
  const clock = { t: 1_000_000 };
  const { lobby, player } = make({ clock });
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, spectatorDelayPolicy: 'round', teams: [TEAM] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  assert.equal(room.spectatorDelayPolicy, 'round');
  assert.equal(room.toState(Date.now(), cap.playerId).spectatorDelayPolicy, 'round');
  const spec = player('spec', '900');
  assert.equal(lobby.spectate(spec, { code: room.code }).ok, true);
  const admin = player('adm', '901', true);
  assert.equal(lobby.spectate(admin, { code: room.code }).ok, true);

  const sent = [];
  lobby.deliverSpectatorFrame = (r, f) => { sent.push(f); return true; };

  // 第 1 回合：PREP → COMBAT → SETTLE，帧间隔 9.5s / 10s / 10s。
  clock.t = 1_000_500;
  lobby.broadcastRoom(room, { t: 'm.public', phase: 'PREP', round: 1, deadline: 1_040_000, serverNow: clock.t });
  clock.t = 1_010_000;
  lobby.broadcastRoom(room, { t: 'b.snap', fieldId: 'f1', gt: 1 });
  clock.t = 1_020_000;
  lobby.broadcastRoom(room, { t: 'm.public', phase: 'COMBAT', round: 1, deadline: 1_080_000, serverNow: clock.t });
  clock.t = 1_030_000;
  lobby.broadcastRoom(room, { t: 'b.snap', fieldId: 'f1', gt: 9 });
  assert.equal(sent.length, 0, '回合结束前普通观战者一帧都收不到');
  assert.equal(room._spectatorQueues?.get(spec.playerId)?.length, 4, '普通观战者的帧先压住');
  assert.equal(room._spectatorQueues?.get(admin.playerId), undefined, '管理员实时');

  clock.t = 1_040_000;
  lobby.broadcastRoom(room, { t: 'm.public', phase: 'SETTLE', round: 1, deadline: 0, serverNow: clock.t });
  assert.equal(sent.length, 1, 'SETTLE 时放出回放的第一帧');
  assert.equal(sent[0].msg.phase, 'PREP');
  const queued = room._spectatorQueues.get(spec.playerId);
  assert.equal(queued.length, 4, '其余帧留在队列里等回放档期');
  assert.deepEqual(queued.map((f) => Math.round(f.at - 1_040_000)), [9_500, 19_500, 29_500, 39_500],
    '按捕获时的帧间距排期（不是一次性全塞给观战者）');

  clock.t = 1_050_000;
  lobby.flushSpectatorQueues(room);
  assert.equal(sent.length, 2, '到点放出第二帧');
  assert.equal(sent[1].msg.t, 'b.snap');
  clock.t = 1_080_000;
  lobby.flushSpectatorQueues(room);
  assert.equal(sent.length, 5, '整回合放完（含 SETTLE）');
  assert.equal(sent[4].msg.phase, 'SETTLE');
  assert.equal(room._spectatorQueues?.get(spec.playerId), undefined);

  // 下一回合接在上一次回放的末尾，连续回放不留空档。
  clock.t = 1_050_000;
  lobby.broadcastRoom(room, { t: 'm.public', phase: 'PREP', round: 2, deadline: 1_090_000, serverNow: clock.t });
  clock.t = 1_090_000;
  lobby.broadcastRoom(room, { t: 'm.public', phase: 'SETTLE', round: 2, deadline: 0, serverNow: clock.t });
  const next = room._spectatorQueues.get(spec.playerId);
  assert.equal(next.length, 1, '第二回合第一帧已经到点放出');
  assert.equal(Math.round(next[next.length - 1].at - 1_090_000), 40_000, '第二回合从上次回放的末尾接着排');
  lobby.clearSpectatorQueues(room);
});

test('观战延迟「回合结束后观看」：回放帧的绝对时钟整体后移（右上角倒计时照常走）', () => {
  const { lobby } = make();
  const out = lobby.shiftSpectatorClock({
    t: 'm.public', deadline: 1_080_000, serverNow: 1_020_000, overtimeAt: 0, revival: null,
    draft: { turn: 1, turnDeadline: 1_100_000 }, pauseActive: { by: 'p', endsAt: 1_200_000 },
  }, 30_000);
  assert.equal(out.deadline, 1_110_000);
  assert.equal(out.serverNow, 1_050_000);
  assert.equal(out.overtimeAt, 0, '0 = 没有加时，保持原值');
  assert.equal(out.revival, null);
  assert.equal(out.draft.turnDeadline, 1_130_000);
  assert.equal(out.pauseActive.endsAt, 1_230_000);
  assert.equal(out.draft.turn, 1, '其它字段原样保留');
});

test('观战延迟「回合结束后观看」：对局结束（m.result）立刻把队列放完', () => {
  const clock = { t: 2_000_000 };
  const { lobby, player } = make({ clock });
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, spectatorDelayPolicy: 'round', teams: [TEAM] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const spec = player('spec', '900');
  assert.equal(lobby.spectate(spec, { code: room.code }).ok, true);
  const sent = [];
  lobby.deliverSpectatorFrame = (r, f) => { sent.push(f); return true; };
  clock.t = 2_001_000;
  lobby.broadcastRoom(room, { t: 'm.public', phase: 'PREP', round: 1, deadline: 2_060_000, serverNow: clock.t });
  assert.equal(sent.length, 0);
  clock.t = 2_010_000;
  // 对局结束：不能还压着等下一回合（房间随后就可能被回收，观战者会连结算都看不到）。
  const released = [];
  const realSend = lobby.releaseSpectatorQueuesNow.bind(lobby);
  lobby.releaseSpectatorQueuesNow = (r) => {
    released.push([...(r._spectatorQueues?.values?.() || [])].map((list) => list.map((f) => f.msg.t)));
    return realSend(r);
  };
  lobby.broadcastRoom(room, { t: 'm.result', victory: true });
  assert.deepEqual(released, [[['m.public', 'm.result']]], 'm.public 与 m.result 一起立刻放完');
  assert.equal(room._spectatorQueues?.size, 0, '队列清空（没有残留的回放档期）');
});

test('观战延迟「回合结束后观看」：重连 / 重新观战从新的回合重新开始', () => {
  const clock = { t: 3_000_000 };
  const { lobby, player } = make({ clock });
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, spectatorDelayPolicy: 'round', teams: [TEAM] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const spec = player('spec', '900');
  assert.equal(lobby.spectate(spec, { code: room.code }).ok, true);
  lobby.deliverSpectatorFrame = () => true;
  clock.t = 3_001_000;
  lobby.broadcastRoom(room, { t: 'm.public', phase: 'PREP', round: 1, deadline: 3_060_000, serverNow: clock.t });
  clock.t = 3_060_000;
  lobby.broadcastRoom(room, { t: 'm.public', phase: 'SETTLE', round: 1, deadline: 0, serverNow: clock.t });
  assert.ok(Number.isFinite(room._spectatorCursor?.get(spec.playerId)), '回放档期已经排到未来');
  lobby.clearSpectatorQueue(room, spec.playerId);
  assert.equal(room._spectatorQueues?.get(spec.playerId), undefined);
  assert.equal(room._spectatorCursor?.get(spec.playerId), undefined, '档期也一起忘掉，重连后重新从当前回合开始');
  lobby.clearSpectatorQueues(room);
});

test('观战延迟只拦对局状态帧：通知 / 表情照常实时，不进延迟队列', () => {
  const { lobby, player } = make();
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, spectatorDelayPolicy: 'round', teams: [TEAM] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const spec = player('spec', '900');
  assert.equal(lobby.spectate(spec, { code: room.code }).ok, true);
  lobby.broadcastRoom(room, { t: 'm.toast', kind: 'info', text: '队友已重新连接' });
  lobby.broadcastRoom(room, { t: 'm.emote', playerId: cap.playerId, id: 'hi' });
  lobby.broadcastRoom(room, { t: 'm.ticker', text: '第一回合' });
  assert.equal(room._spectatorQueues?.get(spec.playerId), undefined, '通知类帧不压进延迟队列');
  lobby.broadcastRoom(room, { t: 'm.public', phase: 'PREP', round: 1, deadline: 0, serverNow: 1_000_000 });
  assert.equal(room._spectatorQueues?.get(spec.playerId)?.length, 1, '对局状态帧照旧压住');
  lobby.clearSpectatorQueues(room);
});

test('赛事房观战不限人数：已有 2 名观战者时，在座队员仍能「转为观战」', () => {
  const { lobby, player } = make();
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teams: [TEAM] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'FUNNY', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const mate = player('mate', '101');
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  assert.equal(lobby.spectate(player('w1', '901'), { code: room.code }).ok, true);
  assert.equal(lobby.spectate(player('w2', '902'), { code: room.code }).ok, true);
  assert.equal(room.spectators.length, 2);
  // 客户端（unlimitedSpectators）与 room.spectate 都允许；becomeSpectator 以前读一个不存在的
  // room.maxSpectators → 退回 MAX_SPECTATORS(2)，直接回 ROOM_FULL「观战席已满」（玩家反馈「不能下到观战位」）。
  const r = lobby.spectate(mate, { code: room.code });
  assert.equal(r.ok, true, `赛事房不限观战人数：${JSON.stringify(r)}`);
  assert.equal(room.seatOf(mate.playerId), null);
  assert.equal(room.spectatorOf(mate.playerId) != null, true);
});

test('没有对局时 left 座位只是残影：不算占位、能重新落座', () => {
  const { lobby, player } = make();
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teams: [TEAM] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'FUNNY', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const mate = player('mate', '101');
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  // 对局 / 重启中断恢复留下的「已离场」座位：座位还在，left=true。
  const seat = room.seatOf(mate.playerId);
  seat.left = true;
  seat.connected = false;
  mate.connected = false;
  const row = lobby.roomList({}, cap).reply.rooms.find((r) => r.code === room.code);
  assert.equal(row.filled, 1, '离场座位不算占位（否则房间看着满员）');
  assert.equal(row.humans, 1);
  assert.ok(room.freeSeat() >= 0, '没有对局时 left 的位置重新算空位');
  // 同一个账号回来：按账号接管自己的座位，并恢复在座（以前 left 会一直留着，准备 / 开局都当他不存在）。
  const back = player('back', '101');
  assert.equal(lobby.join(back, { code: room.code }).ok, true);
  const mine = room.seatOf(back.playerId);
  assert.ok(mine, '要回到自己的座位');
  assert.equal(mine.left, false);
  assert.equal(room.activeHumans().length, 2);
});

test('后台名单锁定：保存 / 读取保留，换人指纹可比较', () => {
  const team = { id: 't1', name: 'A队', captainAccountId: '100', members: [{ accountId: '100' }, { accountId: '101' }] };
  const base = { version: 'act3autochess@V3_1_1', difficulty: 'ABYSS', teamSize: 2, teams: [team] };
  const ok = tournamentAdmin.normalize({ ...base, rosterLocked: true });
  assert.equal(ok.error, undefined, JSON.stringify(ok));
  assert.equal(ok.doc.rosterLocked, true);
  const kept = tournamentAdmin.mergeUpdate(ok.doc, { teams: ok.doc.teams });
  assert.equal(kept.rosterLocked, true);
  assert.equal(tournamentAdmin.teamsSignature(ok.doc.teams), tournamentAdmin.teamsSignature(base.teams));
  assert.notEqual(
    tournamentAdmin.teamsSignature(ok.doc.teams),
    tournamentAdmin.teamsSignature([{ ...team, members: [{ accountId: '100' }, { accountId: '102' }] }]),
  );
});

test('赛事公平性转发：clientCombat=false / 掉线自动暂停 / 禁用策略都到 worker', () => {
  const out = wireOptions({
    variant: 'tournament', clientCombat: false, tournamentAutoPause: true,
    bannedBands: ['band_amiya'],
  });
  assert.equal(out.clientCombat, false);
  assert.equal(out.tournamentAutoPause, true);
  assert.deepEqual(out.bannedBands, ['band_amiya']);
});

test('后台禁用策略：现有未开局房跟随并清空准备，开局传给 Match', () => {
  let opts = null;
  const { lobby, player } = make({ onMatch: (o) => { opts = o; } });
  const team = { ...TEAM, members: [100, 101].map((n) => ({ accountId: String(n), label: `P${n}` })) };
  let bannedBands = [];
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, bannedBands, teams: [team] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const mate = player('m1', '101');
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  assert.deepEqual(room.tournamentBannedBands, []);
  assert.deepEqual(room.toState(Date.now(), cap.playerId).tournamentBannedBands, []);
  for (const s of room.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(cap, { ready: true }).ok, true);
  assert.equal(lobby.ready(mate, { ready: true }).ok, true);

  bannedBands = ['band_amiya', 'band_babel'];
  lobby.syncTournamentRooms();
  assert.deepEqual(room.tournamentBannedBands, bannedBands, '后台改动同步到现有未开局房');
  assert.deepEqual(room.toState(Date.now(), cap.playerId).tournamentBannedBands, bannedBands, 'room.state 带本房禁用策略');
  assert.equal(room.seats.every((s) => !s || s.ready === false), true, '规则变了，所有人要重新准备');

  assert.equal(lobby.ready(cap, { ready: true }).ok, true);
  assert.equal(lobby.ready(mate, { ready: true }).ok, true);
  assert.equal(lobby.startByAdmin(room.code).ok, true);
  assert.deepEqual(opts.bannedBands, bannedBands, '开局 opts 带上禁用策略');
});

test('管理后台禁用策略：只保留当前版本存在的 id，不能全部禁用', () => {
  const base = {
    version: 'act3autochess@V3_1_1', difficulty: 'ABYSS', teamSize: 4,
    teams: [{ id: 't1', name: 'A队', captainAccountId: '100', members: [{ accountId: '100' }] }],
  };
  const ok = tournamentAdmin.normalize({ ...base, bannedBands: ['band_amiya', 'band_amiya', 'band_not_a_real_id'] });
  assert.equal(ok.error, undefined, JSON.stringify(ok));
  assert.deepEqual(ok.doc.bannedBands, ['band_amiya'], '去重，并丢掉当前版本没有的 id');
  const every = tournamentAdmin.bandCatalog('act3autochess@V3_1_1').map((b) => b.id);
  assert.ok(tournamentAdmin.normalize({ ...base, bannedBands: every }).error, '不能把所有策略都禁掉');
  // 切到第一期：第三期才有的 id 不应被带过去（后台/节点都按当前版本过滤）。
  const oldIds = new Set(tournamentAdmin.bandCatalog('act1autochess').map((b) => b.id));
  const onlyNew = tournamentAdmin.bandCatalog('act3autochess@V3_1_1').map((b) => b.id).find((id) => !oldIds.has(id));
  assert.ok(onlyNew, '测试数据里应有第三期独有的策略');
  const oldVersion = tournamentAdmin.normalize({ ...base, version: 'act1autochess', bannedBands: [onlyNew] });
  assert.deepEqual(oldVersion.doc.bannedBands, [], '旧版本没有的策略不保存');
  const current = { ...ok.doc, bannedBands: ['band_amiya'] };
  const kept = tournamentAdmin.mergeUpdate(current, { teams: base.teams });
  assert.deepEqual(kept.bannedBands, ['band_amiya'], '旧页面没带字段时沿用当前值');
  const cleared = tournamentAdmin.mergeUpdate(current, { bannedBands: [], teams: base.teams });
  assert.deepEqual(cleared.bannedBands, [], '明确提交空表时清空');
});

test('后台禁用策略列表接口：按版本返回 bandId / 名字，且需要 tournament.manage', async () => {
  const get = (path, session) => new Promise((resolve) => {
    const req = Readable.from([]);
    req.method = 'GET';
    req.url = path;
    const res = {
      status: 0, text: '',
      writeHead(code) { this.status = code; },
      end(s) { this.text = String(s || ''); resolve(this); },
    };
    tournamentAdmin.handle(req, res, path.split('?')[0], { adminSession: async () => session }, {});
  });
  const okRes = await get('/api/tournament/bands?version=' + encodeURIComponent('act3autochess@V3_1_1'), { id: 1, role: 'owner', perms: ['*'] });
  const body = JSON.parse(okRes.text);
  assert.equal(body.ok, true);
  assert.equal(body.version, 'act3autochess@V3_1_1');
  assert.ok(Array.isArray(body.bands) && body.bands.length > 0, '当前版本要读到策略列表');
  assert.ok(body.bands.some((b) => b.id === 'band_amiya' && b.name), '带名字供后台勾选');
  // 不同版本返回的是各自 bands.json 的列表，不是所有版本合并。
  const oldRes = await get('/api/tournament/bands?version=act1autochess', { id: 1, role: 'owner', perms: ['*'] });
  const oldBody = JSON.parse(oldRes.text);
  assert.equal(oldBody.version, 'act1autochess');
  assert.equal(oldBody.bands.length, tournamentAdmin.bandCatalog('act1autochess').length);
  assert.notDeepEqual(
    oldBody.bands.map((b) => b.id).sort(),
    body.bands.map((b) => b.id).sort(),
    '不同版本的策略集合不能相同',
  );
  const denied = await get('/api/tournament/bands?version=act2autochess', { id: 2, role: 'admin', perms: [] });
  assert.equal(denied.status, 404, '没有 tournament.manage 的 admin 看不到列表');
});

test('赛事房可关闭 owner 对局内管理工具', () => {
  let seatAdmin = null;
  const { lobby, player } = make({ onMatch: (opts) => { seatAdmin = opts.seats?.[0]?.admin ?? null; } });
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 4, allowOwnerTools: false, teams: [TEAM] });
  const cap = player('cap', '100');
  cap.admin = true;   // 即使会话是管理员，后台关闭后开场座位也必须没有 ps.admin
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  assert.equal(room.toState(Date.now(), cap.playerId).ownerTools, false);
  const mates = [player('m1', '101'), player('m2', '102'), player('m3', '103')];
  for (const s of mates) assert.equal(lobby.join(s, { code: room.code }).ok, true);
  for (const s of room.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(cap, { ready: true }).ok, true);
  for (const s of mates) assert.equal(lobby.ready(s, { ready: true }).ok, true);
  assert.equal(lobby.startByAdmin(room.code).ok, true);
  assert.equal(seatAdmin, false, '关闭后 seat.admin 必须是 false');
});

test('普通房仍是默认观战上限（不受赛事改动影响）', () => {
  const { lobby, player } = make();
  const host = player('h', '200');
  assert.equal(lobby.create(host, { mode: 'coop', difficulty: 'NORMAL' }).ok, true);
  const room = lobby.roomOf(host);
  assert.equal(room.variant, null);
  assert.equal(room.spectatorLimit(), 2);
  assert.equal(Object.hasOwn(room.toState(), 'unlimitedSpectators'), false);
});

test('队伍人数 1–20：赛事房容量 / 开局人数 / 座位数都跟随后台设置', () => {
  const { lobby, player } = make();
  const team = { ...TEAM, members: [100, 101].map((n) => ({ accountId: String(n), label: `P${n}` })) };
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, teams: [team] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  assert.equal(room.capacity, 2);
  assert.equal(room.seats.length, 2);
  const m1 = player('m1', '101');
  assert.equal(lobby.join(m1, { code: room.code }).ok, true);
  for (const s of room.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(cap, { ready: true }).ok, true);
  assert.equal(lobby.ready(m1, { ready: true }).ok, true);
  assert.equal(lobby.startByAdmin(room.code).ok, true, '2 人队伍也能开始');
});

test('赛事房实验性选项由后台统一配置（房间内不可改）', () => {
  const { lobby, player } = make();
  const team = { ...TEAM, members: [100, 101, 102, 103, 104, 105].map((n) => ({ accountId: String(n), label: `P${n}` })) };
  lobby.tournamentTeamsProvider = () => ({
    enabled: true, teamSize: 6,
    experimental: { revivalEnabled: true, enemyHpMul: 2, allowRepeat: true, disableDuckLord: true, uniteHumansFirst: true },
    teams: [team],
  });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  assert.equal(room.capacity, 6);
  assert.equal(room.seats.length, 6);
  assert.equal(room.experimental.revivalEnabled, true);
  assert.equal(room.experimental.enemyHpMul, 2);
  assert.equal(room.experimental.playerCapacity, 6);
  assert.equal(room.experimental.allowRepeat, true);
  assert.equal(room.experimental.disableDuckLord, true);
  assert.equal(Object.hasOwn(room.experimental, 'uniteHumansFirst'), false, '赛事房没有 AI：AI 联防置后不应用');
  // 房间里仍然不能改实验性选项（管理员在后台统一设置）
  assert.equal(lobby.setExperimental(cap, { experimental: { revivalEnabled: false, disableSharedPool: false } }).error, 'BAD_MSG');
});

test('管理后台队伍配置：队伍人数 1–20、超员被拒、实验性选项白名单', () => {
  const base = {
    version: 'act3autochess@V3_1_1', difficulty: 'ABYSS', teamSize: 8,
    teams: [{ id: 't1', name: 'A队', captainAccountId: '100', members: [{ accountId: '100' }] }],
  };
  const ok = tournamentAdmin.normalize({
    ...base,
    experimental: { revivalEnabled: true, enemyHpMul: 2, allowRepeat: true, traitStackUnlimited: true, uniteHumansFirst: true, cheatConsole: true },
  });
  assert.equal(ok.error, undefined, JSON.stringify(ok));
  assert.equal(ok.doc.teamSize, 8);
  assert.equal(ok.doc.experimental.revivalEnabled, true);
  assert.equal(ok.doc.experimental.enemyHpMul, 2);
  assert.equal(ok.doc.experimental.allowRepeat, true);
  assert.equal(ok.doc.experimental.traitStackUnlimited, true);
  assert.equal(Object.hasOwn(ok.doc.experimental, 'cheatConsole'), false, '作弊控制台不能进赛事配置');
  assert.equal(Object.hasOwn(ok.doc.experimental, 'uniteHumansFirst'), false, '赛事房没有 AI：AI 联防置后不写进配置');
  // 禁用鸭爵与鸭爵叠加冲突：叠加必须被丢弃（允许重复策略可以保留）
  const conflict = tournamentAdmin.normalize({
    ...base,
    experimental: { revivalEnabled: false, disableSharedPool: false, disableDuckLord: true, allowRepeat: true, stackDuckLord: true },
  });
  assert.equal(conflict.doc.experimental.disableDuckLord, true);
  assert.equal(conflict.doc.experimental.allowRepeat, true);
  assert.equal(Object.hasOwn(conflict.doc.experimental, 'stackDuckLord'), false);
  // 4 人及以下没有多人策略：三个键都不该留下
  const four = tournamentAdmin.normalize({
    ...base, teamSize: 4,
    experimental: { revivalEnabled: false, disableSharedPool: false, disableDuckLord: true, allowRepeat: true, stackDuckLord: true },
  });
  assert.equal(four.doc.experimental, undefined);
  // 全局赛事名字
  const named = tournamentAdmin.normalize({ ...base, matchName: '  第二届最强卫戍争霸赛  ' });
  assert.equal(named.doc.matchName, '第二届最强卫戍争霸赛');
  // 统一种子 / owner 管理工具
  assert.equal(ok.doc.unifiedSeed, false);
  assert.equal(ok.doc.allowOwnerTools, true);
  const seeded = tournamentAdmin.normalize({ ...base, unifiedSeed: true, seed: 42, allowOwnerTools: false });
  assert.equal(seeded.doc.unifiedSeed, true);
  assert.equal(seeded.doc.seed, 42);
  assert.equal(seeded.doc.allowOwnerTools, false);
  const auto = tournamentAdmin.normalize({ ...base, unifiedSeed: true });
  assert.ok(Number.isInteger(auto.doc.seed) && auto.doc.seed > 0, '开启统一种子且没填时自动生成');
  // 旧页面整份保存时没带新字段：沿用当前值，不能把 teamSize 重置成 4。
  const current = {
    enabled: true, version: 'act3autochess@V3_1_1', difficulty: 'ABYSS', matchName: '第二届',
    teamSize: 6, unifiedSeed: true, seed: 42, allowOwnerTools: false,
    experimental: { revivalEnabled: true, disableSharedPool: false }, teams: base.teams,
  };
  const merged = tournamentAdmin.mergeUpdate(current, { teams: base.teams });
  assert.equal(merged.matchName, '第二届');
  assert.equal(merged.teamSize, 6);
  assert.equal(merged.unifiedSeed, true);
  assert.equal(merged.seed, 42);
  assert.equal(merged.allowOwnerTools, false);
  assert.deepEqual(merged.experimental, { revivalEnabled: true, disableSharedPool: false });
  const cleared = tournamentAdmin.mergeUpdate(current, { matchName: '', teamSize: 4, unifiedSeed: false, seed: null, allowOwnerTools: true, experimental: null });
  assert.equal(cleared.matchName, '', '明确清空名字时以提交值为准');
  assert.equal(cleared.teamSize, 4, '明确提交 4 时以提交值为准');
  assert.equal(cleared.unifiedSeed, false);
  assert.equal(cleared.seed, null);
  assert.equal(cleared.allowOwnerTools, true);
  assert.equal(cleared.experimental, null);
  // 队伍人数越界
  assert.ok(tournamentAdmin.normalize({ ...base, teamSize: 0 }).error);
  assert.ok(tournamentAdmin.normalize({ ...base, teamSize: 21 }).error);
  // 队员多于队伍人数
  const over = tournamentAdmin.normalize({
    ...base, teamSize: 1,
    teams: [{ id: 't1', name: 'A队', captainAccountId: '100', members: [{ accountId: '100' }, { accountId: '101' }] }],
  });
  assert.ok(over.error);
});

test('owner 工具的身份来源：welcome 下发 accountRole，前端 store / 隐身观战握手都接住', () => {
  const netSrc = readFileSync(new URL('../../server/net.js', import.meta.url), 'utf8');
  const mainSrc = readFileSync(new URL('../../public/js/main.js', import.meta.url), 'utf8');
  const storeSrc = readFileSync(new URL('../../public/js/store.js', import.meta.url), 'utf8');
  const obsSrc = readFileSync(new URL('../../public/js/ui/accountObserver.js', import.meta.url), 'utf8');
  // 服务端只对管理员账号下发角色，普通玩家 welcome 键集不变。
  assert.match(netSrc, /welcome\.accountRole = session\.accountRole === 'owner' \? 'owner' : 'admin'/);
  assert.match(mainSrc, /accountRole: msg\.accountRole === 'owner' \|\| msg\.accountRole === 'admin'/);
  assert.match(storeSrc, /accountRole: null/);
  // 隐身观战页不再整段 return：跳过 auto-resume，但保留令牌/角色到达后的重新握手。
  assert.match(obsSrc, /const watchOnly =/);
  assert.match(obsSrc, /if \(watchOnly\) clearResumeFlags\(\)/);
  assert.match(obsSrc, /const autoResume = !watchOnly && autoResumeFromQuery\(\)/);
  assert.match(obsSrc, /rehandshakeForAccount/);
});

test('房间列表标出赛事房：管理后台与节点控制台都有金色角标和队名', () => {
  const adminHtml = readFileSync(new URL('../../matchmaker/public/admin.html', import.meta.url), 'utf8');
  const dashApp = readFileSync(new URL('../../dashboard/public/app.js', import.meta.url), 'utf8');
  const dashHtml = readFileSync(new URL('../../dashboard/public/index.html', import.meta.url), 'utf8');
  for (const [name, src] of [['后台', adminHtml], ['节点控制台', dashApp]]) {
    assert.match(src, /is-tourney/, `${name}：要有赛事房角标`);
    assert.match(src, /variant === 'tournament'/, `${name}：按 variant 认赛事房`);
    assert.match(src, /room-team/, `${name}：显示队名`);
    assert.match(src, /赛事房/, `${name}：角标文案`);
  }
  // 统计：赛事房独立计数，不再混进「同盟」。
  assert.match(adminHtml, /· 赛事 ' \+ tournamentRooms/, '后台统计要有赛事房数');
  assert.match(dashApp, /· 赛事 ' \+ tournament/, '节点控制台统计要有赛事房数');
  assert.match(dashHtml, /\.room-mode\.is-tourney\{/, '节点控制台样式');
  // rooms.json / roomInfo 要把 variant 和队名带到两个控制台。
  const mmSrc = readFileSync(new URL('../../matchmaker/server.js', import.meta.url), 'utf8');
  const stateSrc = readFileSync(new URL('../../server/persist/lobbyState.js', import.meta.url), 'utf8');
  assert.match(mmSrc, /teamName: String\(doc\.teamName\)/, 'roomInfo 带队名');
  assert.match(stateSrc, /teamName:/, '房间文档写入队名');
});

test('赛事房观战席不限人数：控制台不再显示 0/9007199254740991', () => {
  const mmSrc = readFileSync(new URL('../../matchmaker/server.js', import.meta.url), 'utf8');
  const stateSrc = readFileSync(new URL('../../server/persist/lobbyState.js', import.meta.url), 'utf8');
  const openSrc = readFileSync(new URL('../../matchmaker/openRooms.cjs', import.meta.url), 'utf8');
  const findSrc = readFileSync(new URL('../../matchmaker/public/client.js', import.meta.url), 'utf8');
  const adminHtml = readFileSync(new URL('../../matchmaker/public/admin.html', import.meta.url), 'utf8');
  const dashApp = readFileSync(new URL('../../dashboard/public/app.js', import.meta.url), 'utf8');
  // 房间文档不再写 MAX_SAFE_INTEGER；roomInfo 统一成 null + unlimitedSpectators。
  assert.match(stateSrc, /if \(room\.variant === 'tournament'\) return null;/, '文档不写巨大哨兵');
  assert.match(mmSrc, /const maxSpectators = tournamentRoom \? null/, 'roomInfo 赛事房 maxSpectators = null');
  assert.match(mmSrc, /unlimitedSpectators: true/, 'roomInfo 标记不限人数');
  // 公开列表 / find-room 都不能按默认 2 席把赛事房过滤掉。
  assert.match(openSrc, /const unlimitedSpec = doc\.variant === 'tournament'/, '公开列表按不限处理');
  assert.match(findSrc, /d\.unlimitedSpectators === true \|\| d\.variant === 'tournament'/, '观战入口按不限处理');
  const lobbySrc = readFileSync(new URL('../../server/lobby.js', import.meta.url), 'utf8');
  assert.match(lobbySrc, /maxSpectators: room\.variant === 'tournament' \? null/, 'room.list 不下发巨大哨兵');
  // 两个控制台显示「N/不限」。
  for (const [name, src] of [['后台', adminHtml], ['节点控制台', dashApp]]) {
    assert.match(src, /unlimitedSpec/, `${name}：识别不限人数`);
    assert.match(src, /\/不限/, `${name}：显示 /不限`);
  }
});

test('赛事队伍实验性：命中上限文案清楚 + 下拉选项在深色背景可见', () => {
  const tournamentHtml = readFileSync(new URL('../../matchmaker/public/tournament.html', import.meta.url), 'utf8');
  assert.match(tournamentHtml, /解除 BOSS 单次伤害上限/, '说清只影响 BOSS 单次伤害');
  assert.doesNotMatch(tournamentHtml, /解除命中上限/, '不能再写「命中上限」');
  assert.match(tournamentHtml, /select option\s*\{[^}]*background:#0a1114[^}]*color:/, '下拉选项要有深色背景和可见文字');
  // 玩家房间列表的实验性摘要也用和房间面板一致的措辞。
  const roomList = readFileSync(new URL('../../public/js/ui/roomList.js', import.meta.url), 'utf8');
  assert.match(roomList, /禁用单次伤害上限/);
});

test('开始游戏失败：节点 i18n detail 渲染成中文，不显示 [object Object]', async () => {
  assert.equal(tournamentAdmin.messageText({
    msgid: '赛事房需要 {n} 名队员全部入场后才能开始', params: { n: 4 },
  }), '赛事房需要 4 名队员全部入场后才能开始');
  assert.equal(tournamentAdmin.messageText('NOT_READY'), 'NOT_READY');

  const call = (path, body, stub, session = { id: 1, role: 'owner', perms: ['*'] }) => new Promise((resolve) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.method = 'POST';
    const res = {
      status: 0, text: '',
      writeHead(code) { this.status = code; },
      end(s) { this.text = String(s || ''); resolve(this); },
    };
    tournamentAdmin.handle(req, res, path, { adminSession: async () => session }, stub);
  });
  const nodeFail = {
    startRoom: async () => ({
      ok: false, status: 400,
      body: { error: 'NOT_READY', detail: { msgid: '赛事房需要 {n} 名队员全部入场后才能开始', params: { n: 4 } } },
    }),
  };
  const single = await call('/api/tournament/start', { code: 'ABCD', node: 2 }, nodeFail);
  const one = JSON.parse(single.text);
  assert.equal(one.ok, false);
  assert.equal(one.error, 'NOT_READY');
  assert.equal(one.detail, '赛事房需要 4 名队员全部入场后才能开始');
  assert.doesNotMatch(single.text, /\[object Object\]/);

  const all = await call('/api/tournament/start-all', { delaySec: 5, rooms: [{ code: 'ABCD', node: 2 }] }, nodeFail);
  const many = JSON.parse(all.text);
  assert.equal(many.ok, false);
  assert.equal(many.error, 'NOT_READY');
  assert.equal(many.notReady[0].error, '赛事房需要 4 名队员全部入场后才能开始');
  assert.doesNotMatch(all.text, /\[object Object\]/);

  // 同时开始全部：只要有一间没准备，整批一间都不排定（已准备的房间也不 start）。
  let starts = 0;
  const nodeMixed = {
    startRoom: async (node, action, code) => {
      if (action === 'check') {
        return code === 'READY'
          ? { ok: true }
          : { ok: false, status: 409, body: { error: 'NOT_READY', detail: { msgid: '还有队员没有准备就绪，无法开始赛事' } } };
      }
      starts += 1;
      return { ok: true };
    },
  };
  const mixed = await call('/api/tournament/start-all', { delaySec: 5, rooms: [{ code: 'READY', node: 2 }, { code: 'NOPE', node: 3 }] }, nodeMixed);
  const mj = JSON.parse(mixed.text);
  assert.equal(mj.ok, false);
  assert.deepEqual(mj.notReady.map((x) => x.code), ['NOPE']);
  assert.deepEqual(mj.ready, ['READY']);
  assert.equal(starts, 0, '未准备时不能排定任何房间');

  // 单节点赛事座位预算：两间 20 人房（40 座）不能同时开始；20 + 4 可以。
  const nodeCapacity = await call('/api/tournament/start-all', {
    delaySec: 5,
    rooms: [{ code: 'AAAA', node: 2, capacity: 20 }, { code: 'BBBB', node: 2, capacity: 20 }],
  }, { startRoom: async () => ({ ok: true }) });
  const capJson = JSON.parse(nodeCapacity.text);
  assert.equal(capJson.ok, false);
  assert.equal(capJson.error, 'NODE_CAPACITY');
  assert.match(capJson.notReady[0].error, /40\/24/);
  let capStarts = 0;
  const mixedCapacity = await call('/api/tournament/start-all', {
    delaySec: 5,
    rooms: [{ code: 'AAAA', node: 2, capacity: 20 }, { code: 'BBBB', node: 2, capacity: 4 }],
  }, { startRoom: async (node, action) => { if (action === 'start') capStarts += 1; return { ok: true }; } });
  const mixJson = JSON.parse(mixedCapacity.text);
  assert.equal(mixJson.ok, true);
  assert.equal(capStarts, 2, '20 + 4 可以同时开始');

  // 权限：没有 tournament.manage 的普通 admin 连赛事接口都看不到（404，与后台页签一致）。
  const denied = await call('/api/tournament/start', { code: 'ABCD', node: 2 }, nodeFail, { id: 2, role: 'admin', perms: [] });
  assert.equal(denied.status, 404);
  const permitted = await call('/api/tournament/start', { code: 'ABCD', node: 2 }, nodeFail, { id: 3, role: 'admin', perms: ['tournament.manage'] });
  assert.equal(JSON.parse(permitted.text).error, 'NOT_READY', '有权限的 admin 能正常走到开局校验');

  // 前端也做一层防御：任何 detail 对象先渲染再进 textContent。
  const client = readFileSync(new URL('../../matchmaker/public/tournament.js', import.meta.url), 'utf8');
  assert.match(client, /function messageText/);
  assert.match(client, /errText\(j, '开始失败'\)/);
  assert.match(client, /errText\(j, '排定失败'\)/);
});

test('后台赛事规则表单不会溢出面板（输入框 border-box + 可收缩三列）', () => {
  const css = readFileSync(new URL('../../matchmaker/public/tournament-admin.css', import.meta.url), 'utf8');
  assert.match(css, /#tournamentCard, #tournamentCard \* \{ box-sizing: border-box; \}/, 'input 的 100% 宽度必须含 padding/border');
  assert.match(css, /\.tt-fields \{ display:grid; grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/, '三列都要允许收缩');
  const html = readFileSync(new URL('../../matchmaker/public/admin.html', import.meta.url), 'utf8');
  assert.match(html, /id="tournamentMatchName"/);
  assert.match(html, /id="tournamentTeamSize"/);
  assert.match(html, /tournament-admin\.css\?v=/, '样式版本要带缓存号');
});

test('跨节点赛事加入：入座读最新队伍名单，失败提示真实原因而不是「无效的请求」', () => {
  const lobbySrc = readFileSync(new URL('../../server/lobby.js', import.meta.url), 'utf8');
  assert.match(lobbySrc, /tournamentCanSit\(room, session, true\)/, 'join 必须绕过 5 秒队伍缓存');
  assert.match(lobbySrc, /tournamentTeamById\(room\.tournamentTeamId, true\)/, '拒绝原因也用最新名单');
  assert.match(lobbySrc, /tournamentTeamById\(row\.teamId, true\)/, '节点房间列表的入座判定也要最新');
  const client = readFileSync(new URL('../../matchmaker/public/client.js', import.meta.url), 'utf8');
  assert.match(client, /typeof e\.detail === 'string'/, '客户端读取服务端具体原因');
  assert.match(client, /notMember/, '不是本队队员按终态处理，不再重试到超时');
  assert.match(client, /reason\)/, '提示使用 detail，不用通用的 BAD_MSG 文案');
});

test('赛事榜按比赛名字分场记录，删除记录需要二次确认', () => {
  const board = readFileSync(new URL('../../matchmaker/tournamentBoard.cjs', import.meta.url), 'utf8');
  assert.match(board, /match_name VARCHAR\(60\)/, '结果表带比赛名字');
  assert.match(board, /GROUP BY match_name/, '赛事名字列表');
  assert.match(board, /async function deleteRecords/, '按比赛名字 / 队伍删除');
  assert.match(board, /DELETE FROM tournament_rounds/, '回合流水一起删');
  const admin = readFileSync(new URL('../../matchmaker/public/admin.html', import.meta.url), 'utf8');
  assert.match(admin, /id="tournamentBoardEvent"/);
  assert.match(admin, /id="deleteEventRecords"/);
  const js = readFileSync(new URL('../../matchmaker/public/tournament.js', import.meta.url), 'utf8');
  assert.match(js, /tournamentBoardEvent/);
  assert.match(js, /二次确认/);
  assert.match(js, /api\/tournament\/delete/);
  assert.match(js, /delete-team-records/);
  const server = readFileSync(new URL('../../matchmaker/server.js', import.meta.url), 'utf8');
  assert.match(server, /api\/tournament\/delete/);
  assert.match(server, /deleteRecords/);
});

test('赛事设置的后台开关文案：用「最高管理员」而不是英文 owner', () => {
  const tournamentHtml = readFileSync(new URL('../../matchmaker/public/tournament.html', import.meta.url), 'utf8');
  assert.match(tournamentHtml, /允许最高管理员使用对局内管理工具/);
  assert.match(tournamentHtml, /普通管理员始终不能用/);
  assert.doesNotMatch(tournamentHtml, /允许 owner 管理工具/);
});

test('赛事房公平性：掉线 AI 接管 / 投票踢出 / 手动 AI 托管 / 自动挂机移出都关闭', () => {
  const platform = readFileSync(new URL('../../server/match/match/platform.js', import.meta.url), 'utf8');
  const intents = readFileSync(new URL('../../server/match/match/intents.js', import.meta.url), 'utf8');
  const kick = readFileSync(new URL('../../server/match/match/kickVote.js', import.meta.url), 'utf8');
  const chrome = readFileSync(new URL('../../public/js/ui/matchChrome.js', import.meta.url), 'utf8');
  const lobby = readFileSync(new URL('../../server/lobby.js', import.meta.url), 'utf8');
  assert.match(platform, /_checkOffline\(\) \{\s+\/\/[\s\S]{0,120}if \(this\.tournament\) return;/, '掉线不接管');
  assert.match(platform, /_checkIdle\(\) \{\s+\/\/[\s\S]{0,120}if \(this\.tournament\) return;/, '不自动挂机移出');
  assert.match(intents, /setAutoplay\(ps, on\) \{\s+\/\/[\s\S]{0,120}if \(this\.tournament\) return fail/, '没有手动 AI 托管');
  assert.match(kick, /requestKickVote\(ps, targetId\) \{\s+\/\/[\s\S]{0,120}if \(this\.tournament\) return fail/, '没有投票移出');
  assert.match(kick, /kickTargetEligible\(ps\) \{\s+return !this\.tournament/, '投票候选排除赛事房');
  assert.match(chrome, /!soloRun && !pregame && !tournamentRoom/, '离开弹窗不显示「暂离（AI 托管）」');
  assert.match(lobby, /room\.variant === 'tournament'\) return fail\(ERR\.BAD_MSG, msg\('赛事房没有 AI 队友'\)\)/, 'AI 选人顺序开关也关闭');
  // 赛事房客户端也不渲染这些按钮 / 面板（不只是服务端拒绝）
  const aiPanel = readFileSync(new URL('../../public/js/ui/aiTakeover.js', import.meta.url), 'utf8');
  const kickUi = readFileSync(new URL('../../public/js/ui/kickVote.js', import.meta.url), 'utf8');
  const rerollUi = readFileSync(new URL('../../public/js/ui/setupReroll.js', import.meta.url), 'utf8');
  const roomUi = readFileSync(new URL('../../public/js/screens/room.js', import.meta.url), 'utf8');
  assert.match(aiPanel, /room\.variant === 'tournament'/, '赛事房不渲染「AI 协作」面板');
  assert.match(kickUi, /tournamentRoom \|\| !kickable/, '赛事房不渲染「投票移出」按钮');
  assert.match(kickUi, /tournamentRoom \|\| !vote/, '赛事房不渲染「投票移出」投票条');
  assert.match(rerollUi, /if \(tournamentRoom\) return null/, '赛事房不渲染「重刷本局」');
  assert.match(roomUi, /onBotBand && room\.variant !== 'tournament'/, '赛事房不渲染 AI 指定策略入口');
  assert.match(roomUi, /!tournamentRoom && bandSeat != null/, '赛事房不渲染 AI 指定策略选择框');
  assert.match(roomUi, /!tournamentRoom && \(aiLast \|\| soloOpt\)/, '赛事房不渲染同盟设置齿轮（AI 选项都在里面）');
  assert.match(roomUi, /facts\.isHost && !tournamentRoom/, '赛事房不渲染房主「开始模拟」按钮');
});

test('赛事房拒绝全部 AI 相关操作，状态与开局参数也不下发 AI 选项', () => {
  const { lobby, room, cap, player } = created();
  assert.equal(lobby.addBot(cap).error, 'BAD_MSG', '不能加 AI 队友');
  assert.equal(lobby.setAiPicksLast(cap, { on: true }).error, 'BAD_MSG', '不能改 AI 队友最后选择');
  assert.equal(lobby.setAiTakeover(cap, { on: true }).error, 'BAD_MSG', '不能开放观战接替 AI');
  assert.equal(lobby.setBotBand(cap, { seat: 0, bandId: 'band_bldsk' }).error, 'BAD_MSG', '不能给 AI 指定策略');
  // 即便房间文档被异常状态污染，赛事房的 room.state 也不暴露 AI 选项
  room.aiPicksLast = true;
  room.aiTakeoverEnabled = true;
  const st = room.toState(Date.now(), cap.playerId);
  assert.equal(st.aiPicksLast, false);
  assert.equal(st.aiTakeoverEnabled, undefined);
  assert.equal(st.aiTakeoverVotes, undefined);
  // 观战者发起接替 AI 请求 / 投票也被拒绝
  const spec = player('spec', '901');
  assert.equal(lobby.spectate(spec, { code: room.code }).ok, true);
  const r1 = lobby.handleMessage(spec, { t: 'room.aiRequest', botId: 'ai_x' });
  assert.equal(r1.error, 'BAD_TARGET');
  assert.match(String(r1.detail || ''), /tournament/i);
  const r2 = lobby.handleMessage(spec, { t: 'room.aiVote', voteId: '1', approve: true });
  assert.equal(r2.error, 'BAD_TARGET');
});

test('赛事积分：有效盟约按全队合计，个人明细按层数分摊（允许混合凑 50）', async () => {
  const { lobby, room } = created();
  const pids = ['p1', 'p2', 'p3', 'p4'];
  const layers = [30, 30, 30, 30];
  room.tournamentTeamId = 't1';
  room.tournamentTeamName = 'A队';
  room.seats = pids.map((playerId, i) => ({ playerId, accountId: String(100 + i), name: playerId, seat: i, isBot: false, left: false }));
  const players = new Map(pids.map((playerId, i) => [playerId, {
    playerId, name: playerId, seat: i, isBot: false, left: false,
    activatedLayers: () => layers[i], stats: { perfectRounds: i, leaks: i },
  }]));
  room.match = {
    players,
    tournamentPerfectRounds: 3, tournamentUniteSuccess: 1, tournamentBondLayers: 120,
    tournamentBoss: 1, tournamentHidden: 0, tournamentScore: 3 * 4 + 1 * 2 + 2 + 5,
    round: 10, startedAt: 123,
  };
  let captured = null;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { captured = JSON.parse(opts.body); return { ok: true }; };
  try {
    lobby._recordTournament(room, null);
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    globalThis.fetch = oldFetch;
  }
  assert.ok(captured, '应上报一条赛事成绩');
  assert.equal(captured.players.length, 4, '房间里的 4 名队员都在明细里');
  assert.equal(captured.bondLayers, 120);
  assert.equal(captured.bondPoints, 2, '四人各 30 层，合计 120 层 = 2 分（混合凑 50）');
  assert.equal(captured.players.reduce((n, p) => n + p.bondLayers, 0), 120, '个人层数合计 = 队伍层数');
  assert.equal(captured.players.reduce((n, p) => n + p.bondScore, 0), 2, '个人分摊之和 = 队伍盟约分');
});

test('版本宿主的赛事局也走赛事积分：variant / 暂停策略转发，worker 回传 tournament', () => {
  const wire = wireOptions({ roomCode: 'ABCD', mode: 'coop', variant: 'tournament', tournamentPauseVote: true, tournamentAutoPause: true });
  assert.equal(wire.variant, 'tournament');
  assert.equal(wire.tournamentPauseVote, true);
  assert.equal(wire.tournamentAutoPause, true);
  assert.equal(validHostMessage({ type: 'tournament', matchId: 'm1', data: { score: 1, perfect: 1, unite: 0, bondLayers: 50, boss: 0, hidden: 0, round: 1, players: [] } }), true);
  assert.equal(validHostMessage({ type: 'tournament', matchId: 'm1', restored: true, data: { score: 1, perfect: 1, unite: 0, bondLayers: 50, boss: 0, hidden: 0, round: 1, players: [] } }), true, '恢复后的积分快照也走 tournament 帧');
  const proxy = readFileSync(new URL('../../server/match/host/proxy.js', import.meta.url), 'utf8');
  const entry = readFileSync(new URL('../../server/match/host/entry.js', import.meta.url), 'utf8');
  const settle = readFileSync(new URL('../../server/match/match/settle.js', import.meta.url), 'utf8');
  const boss = readFileSync(new URL('../../server/match/match/bossRounds.js', import.meta.url), 'utf8');
  assert.match(settle, /recordTournamentBossRound/, 'BOSS / 隐藏关回合也有赛事积分流水');
  assert.match(boss, /this\.recordTournamentBossRound\(\)/, '终局前补记 BOSS / 隐藏关的盟约层数');
  assert.match(proxy, /opts\.variant === 'tournament'/, 'variant tournament 必须进 worker');
  assert.match(proxy, /opts\.tournamentPauseVote === true/, '全员投票暂停策略必须进 worker');
  assert.match(proxy, /opts\.tournamentAutoPause === true/, '掉线自动暂停策略必须进 worker');
  assert.match(entry, /type: 'tournament'/, 'worker 每回合回传积分');
  assert.match(entry, /restored: true/, '恢复成功后立刻回传积分快照（避免主进程计数为 0）');
  assert.match(settle, /onTournamentRound\?\.\(\)/, '终局也回传一次（BOSS / 隐藏分）');
  assert.match(settle, /activatedLayers/, '盟约分按「已激活盟约的永久层数」重算');
  assert.doesNotMatch(settle, /bondPeak/, '不再按盟约峰值计分');

  // MatchProxy 收到 worker 的 tournament 帧后要更新同名字段，并通知 lobby 上报。
  let reports = 0;
  const mp = new MatchProxy({
    host: { post() {} }, matchId: 'm1',
    opts: { roomCode: 'ABCD', onTournamentRound: () => { reports += 1; } },
  });
  mp.deliver({ type: 'tournament', matchId: 'm1', data: { score: 21, perfect: 3, unite: 1, bondLayers: 120, boss: 1, hidden: 0, round: 10, players: [{ playerId: 'p1', name: 'A', seat: 0, bondLayers: 30 }] } });
  assert.equal(mp.tournamentScore, 21);
  assert.equal(mp.tournamentBondLayers, 120);
  assert.equal(mp.tournamentPlayers.length, 1);
  assert.equal(mp.tournamentKnown, true);
  assert.equal(reports, 1, '收到积分后触发一次上报');

  // 恢复成功后的第一份快照只对齐计数，不再上报（否则会用略旧的回合覆盖榜单上的分数）。
  const mp2 = new MatchProxy({
    host: { post() {} }, matchId: 'm2',
    opts: { roomCode: 'EFGH', onTournamentRound: () => { reports += 1; } },
  });
  mp2.deliver({ type: 'tournament', matchId: 'm2', restored: true, data: { score: 18, perfect: 3, unite: 2, bondLayers: 120, boss: 0, hidden: 0, round: 8, players: [] } });
  assert.equal(mp2.tournamentScore, 18, '恢复快照也要更新计数');
  assert.equal(mp2.tournamentKnown, true);
  assert.equal(reports, 1, '恢复快照不触发上报');
});

test('榜单显示个人明细与队伍总积分', () => {
  const src = readFileSync(new URL('../../matchmaker/public/tournament.js', import.meta.url), 'utf8');
  const board = readFileSync(new URL('../../matchmaker/tournamentBoard.cjs', import.meta.url), 'utf8');
  assert.match(src, /个人明细/, '榜单有每个人多少分');
  assert.match(src, /bondScore/, '个人盟约积分');
  assert.match(src, /toggle-team-detail/, '可展开');
  assert.match(src, /data-act="toggle-round-evidence"/, '证据按钮单独占一行展开');
  assert.match(src, /data-evidence-row/, '证据内容放进 colspan 行，不再撑宽表格');
  assert.doesNotMatch(src, /<details><summary style="cursor:pointer">证据/, '不再把嵌套表格塞进证据单元格');
  assert.match(board, /body\.players\.slice\(0, 20\)/, '最多 20 名队员都存档');
  assert.match(board, /teamBondPoints/, '有效盟约按全队合计折算');
  assert.match(board, /allocateShares/, '个人明细按层数分摊队伍分');
  assert.match(src, /按全队合计/, '榜单说明写清按全队合计');
  assert.match(board, /bondPoints/, '队伍盟约分');
  assert.match(board, /tournament_rounds/, '每回合流水单独入库');
  assert.match(board, /async function rounds/, '后台可以按队伍 / 比赛读取回合流水');
  assert.match(src, /回合明细/, '榜单提供回合明细入口');
  assert.match(src, /data-act="toggle-team-rounds"/, '可展开每回合加减分');
  assert.match(src, /roomCanStart/, '开始游戏按钮与后端 startByAdmin 用同一条满员/准备判据');
});

test('榜单重算：队员层数混合凑 50（30+30 = 1 分），个人明细按层数分摊', async () => {
  const require = createRequire(import.meta.url);
  const Module = require('node:module');
  const results = [
    { team_id: 'A', team_name: 'A', matches: 1, score: 5, best: 5, last_at: 2, perfect: 1, unite: 0, bond_layers: 60, boss: 0, hidden: 0 },
    { team_id: 'B', team_name: 'B', matches: 1, score: 6, best: 6, last_at: 1, perfect: 1, unite: 0, bond_layers: 120, boss: 0, hidden: 0 },
  ];
  const detail = [
    { team_id: 'A', players: JSON.stringify([{ name: 'a', seat: 0, bondLayers: 30 }, { name: 'b', seat: 1, bondLayers: 30 }]), score: 5, perfect: 1, unite: 0, boss: 0, hidden: 0 },
    { team_id: 'B', players: JSON.stringify([{ name: 'c', seat: 0, bondLayers: 70 }, { name: 'd', seat: 1, bondLayers: 50 }]), score: 6, perfect: 1, unite: 0, boss: 0, hidden: 0 },
  ];
  const fakeAccount = {
    db: () => ({
      query: async (sql) => {
        if (sql.includes('GROUP BY match_name')) return [[]];
        if (sql.includes('GROUP BY team_id')) return [results];
        if (sql.includes('FROM tournament_results WHERE')) return [detail];
        return [[]];
      },
    }),
  };
  const original = Module._load;
  Module._load = function (req, parent, ...rest) {
    if (req === './account.cjs' && parent && parent.filename && parent.filename.endsWith('tournamentBoard.cjs')) return fakeAccount;
    return original.call(this, req, parent, ...rest);
  };
  const resolved = require.resolve('../../matchmaker/tournamentBoard.cjs');
  try {
    delete require.cache[resolved];
    const board = require('../../matchmaker/tournamentBoard.cjs');
    const out = await board.board({ matchName: 'X' });
    const by = Object.fromEntries(out.teams.map((t) => [t.teamId, t]));
    assert.equal(by.A.bondPoints, 1, '两人各 30 层，合计 60 层 = 1 分（允许混合凑 50）');
    assert.equal(by.A.players.reduce((n, p) => n + p.bondScore, 0), 1, '个人分摊合计 = 队伍盟约分');
    assert.deepEqual(by.A.players.map((p) => p.bondScore), [1, 0], '按层数最大余数法分摊（并列时座位靠前者得余数）');
    assert.equal(by.A.score, 5, '队伍总分按新口径重算：完美 4 + 盟约 1');
    assert.equal(by.B.bondPoints, 2, '70 和 50：合计 120 = 2 分');
    assert.deepEqual(by.B.players.map((p) => p.bondScore), [1, 1]);
    assert.equal(by.B.score, 6, '完美 4 + 盟约 2');
    assert.deepEqual(out.teams.map((t) => t.teamId), ['B', 'A'], '重算后按新分数排序');
  } finally {
    Module._load = original;
    delete require.cache[resolved];
  }
});

test('房间目录实时上报：赛事房座位 / 准备 / 阻塞原因（后台 2 秒列表的数据源）', () => {
  const { lobby, room } = created();
  lobby.nodeNo = 7;
  room.capacity = 4;
  room.seats = [
    { seat: 0, playerId: 'p1', name: 'A', ready: true, connected: true },
    { seat: 1, playerId: 'p2', name: 'B', ready: false, connected: true },
    { seat: 2, playerId: 'p3', name: 'C', ready: true, connected: false },
    { seat: 3, playerId: 'p4', name: 'D', ready: false, connected: true, left: true },
  ];
  lobby.tournamentStartBlocker = () => ({ error: 'NOT_READY', reason: 'unready', detail: '还有队员没有准备就绪，无法开始赛事' });
  let captured = null;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opts) => { captured = JSON.parse(opts.body); return { json: async () => ({}) }; };
  try {
    lobby.reportRoomDirectory();
  } finally {
    globalThis.fetch = oldFetch;
  }
  assert.ok(captured && Array.isArray(captured.tournamentRooms), '上报体带赛事房实时状态');
  const row = captured.tournamentRooms.find((x) => x.code === room.code);
  assert.ok(row, '本节点的赛事房在列表里');
  assert.equal(row.capacity, 4);
  assert.equal(row.filled, 3, '已离场的 D 不再算入场');
  assert.equal(row.readyHumans, 1, '只在线的真人且已准备才计数（C 离线、D 离场、B 未准备）');
  assert.deepEqual(row.seats.map((s) => [s.name, s.ready, s.connected, s.left]),
    [['A', true, true, false], ['B', false, true, false], ['C', true, false, false], ['D', false, true, true]]);
  assert.deepEqual(row.blocker, { reason: 'unready', detail: '还有队员没有准备就绪，无法开始赛事' });
  assert.equal(row.started, false);
});

// ★ 2026-12-22（后台赛事房列表显示 [object Object]）：blocker.detail 是 msg('…', {…}) 对象，
// 旧代码 String() 之后上报成 "[object Object]"，后台列表的「为什么不能开始」就显示成那个。
test('房间目录的阻塞原因：msg() 渲染成中文文本，不是 [object Object]', () => {
  const { lobby, room } = created();
  lobby.nodeNo = 7;
  room.capacity = 4;
  room.seats = [
    { seat: 0, playerId: 'p1', name: 'A', ready: true, connected: true },
    null, null, null,
  ];
  lobby.tournamentStartBlocker = () => ({
    error: 'NOT_READY', reason: 'missing',
    detail: msg('赛事房需要 {n} 名队员全部入场后才能开始', { n: room.capacity }),
  });
  let captured = null;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opts) => { captured = JSON.parse(opts.body); return { json: async () => ({}) }; };
  try { lobby.reportRoomDirectory(); } finally { globalThis.fetch = oldFetch; }
  const row = captured.tournamentRooms.find((x) => x.code === room.code);
  assert.equal(row.blocker.reason, 'missing');
  assert.equal(row.blocker.detail, '赛事房需要 4 名队员全部入场后才能开始');
  assert.ok(!String(row.blocker.detail).includes('[object Object]'));
});

test('后台赛事房列表 2 秒实时刷新，逐间显示未准备 / 未满员 / 上次被拦下', () => {
  const js = readFileSync(new URL('../../matchmaker/public/tournament.js', import.meta.url), 'utf8');
  assert.match(js, /\/mm\/api\/tournament\/rooms/, '后台读实时房间接口');
  assert.match(js, /\}, 2000\);/, '房间列表 2 秒轮询');
  assert.match(js, /等待准备/, '显示还没准备的队员');
  assert.match(js, /上次开始被拦下/, '开始全部被拦下的房间有持久标记');
  assert.match(js, /S\.blockedCodes/, '被拦下的房号会保留到可开始');
  // 2026-12-22：节点上报的 blocker.detail 可能是 msg() 对象或旧节点拼成的 "[object Object]"，
  // 后台要按 reason 说清原因，不能直接显示那个字面量。
  assert.match(js, /function roomBlockerText[\s\S]{0,1200}messageText\(blocker\.detail\)/, '阻塞原因按 msg() 渲染成文字');
  assert.match(js, /'\[object Object\]'/, '旧节点的 [object Object] 有兜底');
  assert.match(js, /reason === 'missing'/, '按 reason 给出「还差几人」');
  assert.match(js, /reason === 'unready'/, '按 reason 给出「几人没准备」');
  const html = readFileSync(new URL('../../matchmaker/public/admin.html', import.meta.url), 'utf8');
  assert.match(html, /id="refreshTournamentRooms"/, '后台有手动刷新房间按钮');
  const mm = readFileSync(new URL('../../matchmaker/server.js', import.meta.url), 'utf8');
  assert.match(mm, /function liveTournamentRooms/, '匹配服务缓存节点实时赛事房');
  assert.match(mm, /tournamentRooms: liveTournamentRooms/, '接口使用该缓存');
  const tour = readFileSync(new URL('../../matchmaker/tournament.cjs', import.meta.url), 'utf8');
  assert.match(tour, /\/api\/tournament\/rooms/, '管理后台实时房间接口');
});

test('跨节点比赛观战限制：节点上报 tournamentLive，匹配服务按账号回传', () => {
  const lobbySrc = readFileSync(new URL('../../server/lobby.js', import.meta.url), 'utf8');
  const mmSrc = readFileSync(new URL('../../matchmaker/server.js', import.meta.url), 'utf8');
  // 节点上报：正在打的赛事对局账号（包含 seat.left），供其他节点拦截观战。
  assert.match(lobbySrc, /tournamentLive: Object\.fromEntries/, '上报体要带 tournamentLive');
  assert.match(lobbySrc, /r\.variant === 'tournament' && r\.match/, '只上报正在对局的赛事房');
  assert.match(lobbySrc, /this\.remoteTournamentLive = new Map\(Object\.entries\(d\.tournamentLive\)\)/,
    '节点要用匹配服务回传的跨节点比赛账号');
  // 匹配服务：清洗上报并回传给各节点。
  assert.match(mmSrc, /if \(d\.tournamentLive && typeof d\.tournamentLive === 'object'/, '匹配服务要接收 tournamentLive');
  assert.match(mmSrc, /return json\(res, 200, \{ ok: true, elsewhere, tournamentLive \}\)/, '响应要带 tournamentLive');
  // 观战入口：赛事房先按「是否在比赛中」拦一道。
  assert.match(lobbySrc, /this\.tournamentLiveRoomOf\(session\.accountId\)/, '观战前要查比赛状态');
  assert.match(lobbySrc, /你正在赛事对局中，不能观战其他赛事房/, '拒绝文案要说清楚原因');
});


test('赛事房座位数 / toState / 入座权限前后端同源（容量 1–20，队伍名单与无队伍测试房）', () => {
  for (let n = 1; n <= 20; n++) {
    const { lobby, player } = make();
    const members = Array.from({ length: n }, (_, i) => ({ accountId: String(100 + i), label: `P${100 + i}` }));
    lobby.tournamentTeamsProvider = () => ({
      enabled: true, teamSize: n, teams: [{ id: 't1', name: 'A队', captainAccountId: '100', members }],
    });
    const cap = player('cap', '100');
    assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
    const room = lobby.roomOf(cap);
    const state = room.toState(1_000_000, cap.playerId);
    assert.equal(room.capacity, n, `后端容量 ${n}`);
    assert.equal(room.seats.length, n, `后端座位数组 ${n}`);
    assert.equal(state.capacity, n, `下发容量 ${n}`);
    assert.equal(state.seats.length, n, `下发座位 ${n}`);
    assert.ok(state.seats.every((s, i) => s == null || s.seat === i), `容量 ${n} 的座位下标连续`);
    assert.equal(state.seats.filter((s) => !s).length, Math.max(0, n - 1), `容量 ${n} 除队长外都是空位`);
    assert.equal(room.freeSeat(), n > 1 ? 1 : -1, `后端 freeSeat 与空位数一致`);
    lobby.shutdown();
  }

  // 有队伍：只有本队成员可以入座；广播状态不带观看者字段。
  const { lobby, player, room, cap } = created();
  const mate = player('mate', '101');
  const outsider = player('outsider', '999');
  assert.equal(lobby.tournamentCanSit(room, cap), true, '队长可入座');
  assert.equal(lobby.tournamentCanSit(room, mate), true, '队员可入座');
  assert.equal(lobby.tournamentCanSit(room, outsider), false, '非队员不可入座');
  assert.equal(room.toState(1_000_000, cap.playerId).tournamentCanSit, true);
  assert.equal(room.toState(1_000_000, outsider.playerId).tournamentCanSit, false);
  assert.equal(Object.hasOwn(room.toState(1_000_000), 'tournamentCanSit'), false, '广播状态不带观看者字段');

  // 无队伍（owner 测试房）：登录玩家即可入座，与 join 的规则一致。
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, teams: [] });
  const owner = player('owner', '900');
  owner.accountRole = 'owner';
  owner.adminId = true;
  assert.equal(lobby.create(owner, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const testRoom = lobby.roomOf(owner);
  assert.equal(lobby.tournamentCanSit(testRoom, owner), true);
  assert.equal(lobby.tournamentCanSit(testRoom, outsider), true, '无队伍测试房：登录玩家都可以');
  const guest = player('guest', null);
  guest.guest = true;
  assert.equal(lobby.tournamentCanSit(testRoom, guest), false, '游客不能入座');
});

test('公开列表的 joinable 与 join 同源：队员可加入、非队员只能观战、无队伍测试房登录可加入', () => {
  const { lobby, player, room, cap } = created();
  const mate = player('mate', '101');
  const outsider = player('outsider', '999');
  const view = (session) => lobby.roomList({}, session).reply.rooms.find((r) => r.code === room.code);
  assert.equal(view(cap).joinable, true, '队长在列表上可加入');
  assert.equal(view(mate).joinable, true, '本队队员在列表上可加入');
  assert.equal(view(outsider).joinable, false, '非队员只能观战');
  assert.equal(Object.hasOwn(view(outsider), 'teamId'), false, '列表不向客户端暴露 teamId');

  // 无队伍（owner 测试房）：登录玩家即可加入；游客不行。与 join 的规则一致。
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, teams: [] });
  const owner = player('owner', '900');
  owner.accountRole = 'owner';
  owner.adminId = true;
  assert.equal(lobby.create(owner, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const testRoom = lobby.roomOf(owner);
  lobby.roomListCache = null; // 固定时钟下缓存不会过期：手动失效，让新房间进列表
  const testView = (session) => lobby.roomList({}, session).reply.rooms.find((r) => r.code === testRoom.code);
  assert.equal(testView(outsider).joinable, true, '无队伍测试房：登录玩家可以加入');
  const guest = player('guest2', null);
  guest.guest = true;
  assert.equal(testView(guest).joinable, false, '游客不能加入');
});

test('最高管理员（owner）无视队伍名单，可以坐进任何赛事队伍房间；普通 admin 仍被拒', () => {
  const { lobby, player, room } = created();
  const owner = player('owner', '900');
  owner.adminId = true;
  owner.accountRole = 'owner';
  const admin = player('admin', '901');
  admin.adminId = true;
  admin.accountRole = 'admin';
  const outsider = player('out', '999');
  assert.equal(lobby.tournamentCanSit(room, owner), true, 'owner 不是本队队员也能入座');
  assert.equal(lobby.tournamentCanSit(room, admin), false, '普通 admin 仍按队伍名单');
  assert.equal(lobby.tournamentCanSit(room, outsider), false);
  assert.equal(room.toState(1_000_000, owner.playerId).tournamentCanSit, true, 'room.state 也要给 owner 下发可入座');
  assert.equal(room.toState(1_000_000, admin.playerId).tournamentCanSit, false);
  const rowOf = (s) => lobby.roomList({}, s).reply.rooms.find((r) => r.code === room.code);
  assert.equal(rowOf(owner).joinable, true, '赛事大厅列表对 owner 可加入');
  assert.equal(rowOf(admin).joinable, false, '普通 admin 列表仍不可加入');
  // 从观战席 / 直接 join 都能坐进非本队的赛事房
  assert.equal(lobby.join(owner, { code: room.code }).ok, true, 'owner 可以直接坐进别的队伍');
  assert.ok(room.seatOf(owner.playerId), 'owner 占到了玩家座位');
  assert.equal(lobby.join(admin, { code: room.code }).error, 'BAD_MSG', '普通 admin 仍被拒');
  // 跨节点公开列表（matchmaker /api/rooms/open）同一条规则
  const mm = readFileSync(new URL('../../matchmaker/server.js', import.meta.url), 'utf8');
  assert.match(mm, /viewer\.role === 'owner'/, 'matchmaker 也要认最高管理员');
});

test('后台改队伍名单后现有赛事房立即重发 room.state（观战席入座按钮与 join 同步）', () => {
  const { lobby, player } = make();
  const team = { id: 't1', name: 'A队', captainAccountId: '100', members: [{ accountId: '100' }, { accountId: '101' }] };
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, teams: [team] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const outsider = player('outsider', '999');
  assert.equal(lobby.tournamentCanSit(room, outsider), false);
  lobby.syncTournamentRooms(); // 先记下当前名单签名
  let broadcasts = 0;
  const orig = lobby.broadcastState;
  lobby.broadcastState = (r) => { if (r === room) broadcasts += 1; return orig.call(lobby, r); };
  try {
    team.members.push({ accountId: '999' });
    lobby.syncTournamentRooms();
    assert.equal(lobby.tournamentCanSit(room, outsider), true, '加入名单后 join 立即放行');
    assert.ok(broadcasts >= 1, '名单变化要重发 room.state，前端入座按钮才会出现');
  } finally {
    lobby.broadcastState = orig;
  }
});

test('赛事功能在后台权限设置里，并且是后台页签内嵌（不再跳独立页面）', () => {
  const account = readFileSync(new URL('../../matchmaker/account.cjs', import.meta.url), 'utf8');
  assert.match(account, /key: 'tournament\.manage'/, '权限目录要有 tournament.manage');
  assert.match(account, /id: 'tournament'/, '权限预设要有赛事管理');
  assert.match(account, /adminCan\(me2, 'accounts\.view'\) && !adminCan\(me2, 'tournament\.manage'\)/, '赛事管理可以搜索账号组队');
  const tour = readFileSync(new URL('../../matchmaker/tournament.cjs', import.meta.url), 'utf8');
  assert.match(tour, /tournament\.manage/, '赛事接口要按 tournament.manage 拒绝无权限 admin');
  const mm = readFileSync(new URL('../../matchmaker/server.js', import.meta.url), 'utf8');
  assert.match(mm, /function adminCanTournament/, '榜单 / 回合明细同样按 tournament.manage');
  const admin = readFileSync(new URL('../../matchmaker/public/admin.html', import.meta.url), 'utf8');
  assert.match(admin, /data-tab="tournament" data-perm="tournament\.manage"/, '后台页签带权限');
  assert.match(admin, /id="tournamentCard"/, '赛事界面内嵌在后台卡片里');
  assert.match(admin, /tournament-admin\.css/, '内嵌页面引用了限定在卡片内的样式');
  assert.match(admin, /window\.loadTournament/, '打开页签时加载赛事数据');
  assert.doesNotMatch(admin, /id="openTournament"/, '不再用跳转独立页面的按钮');
});

test('后台开始赛事：有人没准备时拒绝开局，并给未准备玩家下发准备提示；全员准备后提示清除', () => {
  const { lobby, player } = make();
  const team = { id: 't1', name: 'A队', captainAccountId: '100', members: [{ accountId: '100' }, { accountId: '101' }] };
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, teams: [team] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const mate = player('mate', '101');
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);

  const blocked = lobby.startByAdmin(room.code);
  assert.equal(blocked.error, 'NOT_READY');
  assert.ok(room.tournamentReadyPrompt && room.tournamentReadyPrompt.id > 0, '要有准备提示');
  assert.equal(room.tournamentReadyPrompt.reason, 'unready');
  assert.ok(room.toState(1_000_000, mate.playerId).tournamentReadyPrompt, '提示要下发给房间里的玩家');
  assert.equal(room.match, null, '没准备不能开局');

  for (const s of room.seats) if (s) s.content = 'ready';
  const rc = lobby.ready(cap, { ready: true });
  assert.equal(rc.ok, true, `cap ready: ${JSON.stringify(rc)}`);
  const rm = lobby.ready(mate, { ready: true });
  assert.equal(rm.ok, true, `mate ready: ${JSON.stringify(rm)}`);
  const started = lobby.startByAdmin(room.code);
  assert.equal(started.ok, true);
  assert.ok(room.match, '全员准备后可以开局');
  assert.equal(room.tournamentReadyPrompt, null, '开局后清掉准备提示');
});

test('同时开始全部：HTTP 开始接口在排定前检查准备状态，未准备时提示玩家而不是静默到点失败', () => {
  const routes = readFileSync(new URL('../../server/http/routes.js', import.meta.url), 'utf8');
  assert.match(routes, /lobby\.tournamentStartBlocker\?\.\(room\)/, '排定前要用与 startByAdmin 同一条准备判据');
  assert.match(routes, /lobby\.promptTournamentReady\?\.\(room, blocker\.reason\)/, '未准备要先给玩家弹提示');
  assert.match(routes, /if \(blocker\) \{[\s\S]{0,600}sendJson\(req, res, 409/, '未准备不能排定开局');
  const client = readFileSync(new URL('../../public/js/screens/room.js', import.meta.url), 'utf8');
  assert.match(client, /tournamentReadyPrompt/, '前端读取准备提示');
  assert.match(client, /等待所有博士准备就绪/, '提示窗口文案');
});

// 玩家反馈（2026-12-22）：延迟观战时点别人，只有名字 / 盟约在变，战场还是原来那个 —— 要等下一回合。
// 现在延迟队列按「他当前看的那一场」放帧，其它战场的帧进 stash；点别人时把 stash 里目标战场
// 在**延迟时间轴**上的最新 meta + 快照立刻发出去，画面当场切换。
test('延迟观战：点别人时把目标战场在延迟时间轴里的画面立刻补发（不用等下一回合）', () => {
  const clock = { t: 1_000_000 };
  const { lobby, player } = make({ clock });
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, spectatorDelayPolicy: 'round', teams: [TEAM] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'FUNNY', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  assert.equal(room.spectatorDelayPolicy, 'round');
  const spec = player('spec', '900');
  assert.equal(lobby.spectate(spec, { code: room.code }).ok, true);

  const sent = [];
  lobby.deliverSpectatorFrame = (r, f) => { sent.push(`${f.msg.t}:${f.msg.fieldId || '-'}`); return true; };

  // 一回合的帧：p_0 是服务端指定的当前战场（assigned），p_1 是别的战场。
  lobby.queueSpectatorFrame(room, spec, { t: 'm.field', fieldId: 'n:p_0', assigned: true, units: [] }, null);
  clock.t = 1_000_100;
  lobby.queueSpectatorFrame(room, spec, { t: 'b.snap', fieldId: 'n:p_0', gt: 0.1, units: [] }, null);
  lobby.queueSpectatorFrame(room, spec, { t: 'm.field', fieldId: 'n:p_1', units: [] }, null);
  lobby.queueSpectatorFrame(room, spec, { t: 'b.snap', fieldId: 'n:p_1', gt: 0.1, units: [] }, null);

  clock.t = 1_001_000;
  lobby.flushSpectatorQueues(room, true);            // 回合结束：排期回放
  assert.deepEqual(sent, ['m.field:n:p_0'], '回放开始只放当前战场');
  assert.equal(room._spectatorField.get(spec.playerId), 'n:p_0', 'assigned 的那一场成了当前战场');
  clock.t = 1_001_200;
  lobby.flushSpectatorQueues(room);
  assert.deepEqual(sent, ['m.field:n:p_0', 'b.snap:n:p_0'], '别的战场的帧不进画面');
  assert.deepEqual([...(room._spectatorStash?.get(spec.playerId)?.keys() || [])], ['n:p_1'], '目标战场留了 stash');

  // 点 p_1：立刻收到他在延迟时间轴上的 meta + 快照，画面当场切换。
  lobby.switchDelayedSpectator(room, spec, { fieldId: 'n:p_1' });
  assert.deepEqual(sent.slice(2), ['m.field:n:p_1', 'b.snap:n:p_1']);
  assert.equal(room._spectatorField.get(spec.playerId), 'n:p_1');
  // 之后的帧按新战场放（旧的 p_0 不再进画面）。
  clock.t = 1_001_300;
  lobby.queueSpectatorFrame(room, spec, { t: 'b.snap', fieldId: 'n:p_0', gt: 0.2, units: [] }, null);
  lobby.queueSpectatorFrame(room, spec, { t: 'b.snap', fieldId: 'n:p_1', gt: 0.2, units: [] }, null);
  clock.t = 1_001_400;
  lobby.flushSpectatorQueues(room, true);
  clock.t = 1_002_000;
  lobby.flushSpectatorQueues(room);
  assert.deepEqual(sent.slice(4), ['b.snap:n:p_1'], '切换后只放新战场');
  lobby.clearSpectatorQueues(room);
});

test('延迟观战：进入先给入场画面（指定战场），不会停在空白场地', () => {
  const clock = { t: 2_000_000 };
  const { lobby, player } = make({ clock });
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, spectatorDelayPolicy: 'round', teams: [TEAM] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'FUNNY', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const spec = player('spec', '900');
  assert.equal(lobby.spectate(spec, { code: room.code }).ok, true);
  const sent = [];
  lobby.deliverSpectatorFrame = (r, f) => { sent.push(`${f.msg.t}:${f.msg.fieldId || '-'}`); return true; };
  // 进入对局后 Match._resync 的三帧：m.public + 指定战场 m.field + 快照
  lobby.seedDelayedSpectator(room, spec.playerId);
  lobby.queueSpectatorFrame(room, spec, { t: 'm.public', phase: 'COMBAT', round: 1 }, null);
  lobby.queueSpectatorFrame(room, spec, { t: 'm.field', fieldId: 'n:p_0', assigned: true, units: [] }, null);
  lobby.queueSpectatorFrame(room, spec, { t: 'b.snap', fieldId: 'n:p_0', gt: 0.1, units: [] }, null);
  clock.t = 2_000_100;
  lobby.flushSpectatorQueues(room);
  assert.deepEqual(sent, ['m.public:-', 'm.field:n:p_0', 'b.snap:n:p_0'], '入场画面立刻放，不用等回合结束');
  assert.equal(room._spectatorField.get(spec.playerId), 'n:p_0', '默认选中指定战场（房主 / 被跟随者）');
  // 之后的帧仍然压到回合结束
  lobby.queueSpectatorFrame(room, spec, { t: 'b.snap', fieldId: 'n:p_0', gt: 0.2, units: [] }, null);
  assert.equal(room._spectatorQueues.get(spec.playerId).length, 1, '入场帧之后的帧仍走延迟队列');
  assert.equal(sent.length, 3);
  lobby.clearSpectatorQueues(room);
});

test('延迟观战：中途进入与重连都会设入场快照标记，重连先清掉旧的', () => {
  const clock = { t: 3_000_000 };
  const { lobby, player } = make({ clock });
  lobby.tournamentTeamsProvider = () => ({ enabled: true, teamSize: 2, spectatorDelayPolicy: 'round', teams: [TEAM] });
  const cap = player('cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'FUNNY', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  room.match = { addSpectator() {}, removeSpectator() {} }; // mid-match spectator join
  const spec = player('spec', '900');
  assert.equal(lobby.spectate(spec, { code: room.code }).ok, true);
  assert.ok(room._spectatorSeed?.has(spec.playerId), '中途进入就 seed');
  lobby.clearSpectatorQueue(room, spec.playerId);
  assert.ok(!room._spectatorSeed?.has(spec.playerId), '重连先清掉旧 seed');
  lobby.seedDelayedSpectator(room, spec.playerId); // resyncNow 里的调用点
  assert.ok(room._spectatorSeed?.has(spec.playerId), '重连后重新 seed');
  lobby.clearSpectatorQueues(room);
});
