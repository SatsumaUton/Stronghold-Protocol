// test/persist/tournament-restore.test.js —— 赛事房跨节点重启（2026-12-22）。
//
// 维护者：「重启后赛事房的状态就变了」。以前 lobbyState 恢复只认 deepecho：
//   · variant 被还原成 null → 赛事房变普通房（容量 4、任何人都能坐、名字/队名丢了）；
//   · listed 没恢复 → 从公开列表消失；
//   · 1–3 人房的座位数从文档里读不回来（roomFrom 直接判长度不一致丢弃）；
//   · 备战阶段的 ready 被清成 false（普通房规则），后台「全部就绪」再也等不到。
// 这里钉住：variant / 队伍 / 比赛名字 / 座位数 / 公开 / 准备状态都能回来。
import test from 'node:test';
import assert from 'node:assert/strict';
process.env.SP_GATE_IGNORE = '1';
import { Lobby } from '../../server/lobby.js';
import { SessionRegistry } from '../../server/net.js';
import { snapshotLobby, restoreLobby } from '../../server/persist/lobbyState.js';
import { getData, getVersionData } from '../../server/data.js';
import { DEFAULT_VERSION, VERSIONS, versionById } from '../../shared/versions.js';
import { DIFFICULTIES, modeIdFor } from '../../shared/constants.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const VANILLA = 'a0'.repeat(32);
const CS = { 'act2autochess@V2_1': 'b1'.repeat(32), act1autochess: 'c1'.repeat(32), 'act1autochess@V1_1': 'd1'.repeat(32), 'act3autochess@V3_1': 'e1'.repeat(32), 'act3autochess@V3_1_1': 'f1'.repeat(32) };
const ALL = VERSIONS.map((v) => v.id);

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
  members: [100, 101].map((n) => ({ accountId: String(n), label: `P${n}` })),
};

function makeLobby(registry, provider) {
  const lobby = new Lobby({
    registry,
    MatchClass: class { constructor(opts) { this.opts = opts; } start() {} dispose() {} },
    getData, versions: versionStub(), content: { cs: VANILLA }, log: quiet,
  });
  lobby.tournamentTeamsProvider = provider;
  return lobby;
}

function player(registry, id, accountId) {
  const s = registry.create(id);
  Object.assign(s, {
    name: id, connected: true, roomCode: null, ws: null, guest: false,
    accountId: accountId == null ? null : String(accountId), adminId: false, admin: false,
  });
  return s;
}

function setup(experimental) {
  const registry = new SessionRegistry();
  const provider = () => ({ enabled: true, matchName: '决赛 · 第一场', teamSize: 2, experimental, teams: [TEAM] });
  const lobby = makeLobby(registry, provider);
  const cap = player(registry, 'cap', '100');
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'ABYSS', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const mate = player(registry, 'm1', '101');
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  for (const s of room.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(cap, { ready: true }).ok, true);
  assert.equal(lobby.ready(mate, { ready: true }).ok, true);
  return { registry, lobby, room, cap, mate, provider };
}

function roundTrip(a, t) {
  const doc = snapshotLobby({ registry: a.registry, lobby: a.lobby, kind: 'local', matchRef: () => null });
  assert.equal(doc.rooms.length, 1, '赛事房要写入存档');
  // 跨节点后台列表读的是这份文档：赛事房座位必须带实体 connected（不能只放 $same），
  // 否则「已准备但掉线」的座位会被算成已准备，后台开始按钮提前亮。
  assert.ok(doc.rooms[0].seats.every((s) => s == null || typeof s.connected === 'boolean'), '赛事房座位文档带 connected');
  const registry2 = new SessionRegistry();
  const lobby2 = makeLobby(registry2, a.provider);
  t.after(() => lobby2.shutdown());
  const res = restoreLobby({ doc, registry: registry2, lobby: lobby2, log: quiet });
  assert.equal(res.ok, true);
  assert.equal(res.rooms, 1, '赛事房要恢复');
  const room2 = lobby2.rooms.get(a.room.code);
  assert.ok(room2, '赛事房恢复');
  return room2;
}

for (const [label, experimental] of [
  ['无实验选项（走 fallback）', null],
  ['有实验选项（走 roomFrom）', { revivalEnabled: true, disableSharedPool: false }],
]) {
  test(`赛事房重启后保留变体 / 队伍 / 名字 / 人数 / 公开 / 准备状态：${label}`, (t) => {
    const a = setup(experimental);
    t.after(() => a.lobby.shutdown());
    const room2 = roundTrip(a, t);
    assert.equal(room2.variant, 'tournament');
    assert.equal(room2.capacity, 2);
    assert.equal(room2.seats.length, 2);
    assert.equal(room2.tournamentTeamId, 't1');
    assert.equal(room2.tournamentTeamName, 'A队');
    assert.equal(room2.listed, true, '赛事房重启后仍在公开列表');
    assert.equal(room2.activeHumans().length, 2);
    assert.ok(room2.seats.every((s) => s && s.ready === true), '准备状态跨重启保留');
    const state = room2.toState(Date.now(), room2.hostId);
    assert.equal(state.capacity, 2);
    assert.equal(state.tournamentMatchName, '决赛 · 第一场');
  });
}
