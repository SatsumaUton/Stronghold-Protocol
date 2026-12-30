// test/persist/tournament-match-resume.test.js — 赛事房**对局中**跨节点重启（2026-12-22）。
//
// 维护者：「赛事房是否有重启断电续完」。房间状态的恢复由 tournament-restore.test.js 守住；
// 这里守住**对局本体**：节点重启后，赛事房要从检查点接着打，并且
//   · 仍是一局赛事局（variant 走 startMatch → Match.tournament；否则积分和赛事禁用项全失效）；
//   · 队伍 / 人数 / 公开列表 / 准备状态都还在；
//   · 已经拿到的赛事积分计数（完美作战 / 队友兜住了 / 盟约峰值）不能归零 ——
//     它们不在 snapshot 的分类表里时，续玩后的回合会从 0 重新累计，榜单分数无故变低。
import test from 'node:test';
import assert from 'node:assert/strict';
process.env.SP_GATE_IGNORE = '1';

import { Lobby } from '../../server/lobby.js';
import { SessionRegistry } from '../../server/net.js';
import { snapshotLobby, restoreLobby } from '../../server/persist/lobbyState.js';
import { LobbyPersister } from '../../server/persist/persister.js';
import { snapshotMatch } from '../../server/match/snapshot.js';
import { DATA } from '../match/harness.js';
import { DEFAULT_VERSION } from '../../shared/versions.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const TEAM = {
  id: 't1', name: 'A队', captainAccountId: '100',
  members: [100, 101].map((n) => ({ accountId: String(n), label: `P${n}` })),
};

function makeLobby(registry) {
  const lobby = new Lobby({
    registry, getData: () => DATA, log: quiet, now: () => 1_000_000,
  });
  // 赛事配置：默认版本 / 普通难度 / 2 人，测试里就能在本进程开一局（不需要版本宿主）
  lobby.tournamentTeamsProvider = () => ({
    enabled: true, matchName: '测试赛', version: DEFAULT_VERSION, difficulty: 'NORMAL', teamSize: 2, teams: [TEAM],
  });
  return lobby;
}

function player(registry, id, accountId) {
  const s = registry.create(id);
  Object.assign(s, {
    name: id, connected: true, roomCode: null, ws: null, guest: false,
    accountId: String(accountId), adminId: false, admin: false,
  });
  return s;
}

test('赛事房对局中重启：从检查点续打，队伍与积分计数都不丢', async (t) => {
  const registry = new SessionRegistry();
  const lobby = makeLobby(registry);
  t.after(() => lobby.shutdown());

  const cap = player(registry, 'cap', 100);
  assert.equal(lobby.create(cap, { mode: 'coop', difficulty: 'NORMAL', variant: 'tournament' }).ok, true);
  const room = lobby.roomOf(cap);
  const mate = player(registry, 'mate', 101);
  assert.equal(lobby.join(mate, { code: room.code }).ok, true);
  for (const s of room.seats) if (s) s.content = 'ready';
  assert.equal(lobby.ready(cap, { ready: true }).ok, true);
  assert.equal(lobby.ready(mate, { ready: true }).ok, true);
  assert.equal(lobby.startByAdmin(room.code).ok, true, '赛事房要能开局');
  assert.ok(room.match, '开局后房间持有对局');

  // 模拟这一局已经打了几回合、拿了一些赛事积分。
  room.match.tournamentPerfectRounds = 2;
  room.match.tournamentUniteSuccess = 1;
  room.match.tournamentBondLayers = 60;
  room.match.tournamentPlayers = room.match.alivePlayers().map((p, i) => ({
    playerId: p.playerId, name: p.name, seat: p.seat, left: false,
    perfectRounds: 2, leaks: 0, bondLayers: i === 0 ? 40 : 20,
  }));
  room.match.tournamentScore = 2 * 4 + 1 * 2 + Math.floor(60 / 50); // 11
  const cp = snapshotMatch(room.match);
  assert.ok(cp, 'INFO_CHECK 是安全点，应该能存档');

  const matchNo = room.matchCount;
  const seed = room.match.seed >>> 0;
  const ref = { kind: 'local', id: `L.${room.code}.${matchNo}.${seed.toString(36)}`, seed, matchNo };
  const doc = snapshotLobby({ registry, lobby, matchRef: () => ref });
  const saved = doc.rooms.find((r) => r.code === room.code);
  assert.ok(saved && saved.match, '房间文档要带着对局引用');

  // ── 模拟进程被杀后重新启动：新注册表 / 新大厅，从文档恢复 ──
  const registry2 = new SessionRegistry();
  const lobby2 = makeLobby(registry2);
  t.after(() => lobby2.shutdown());
  const res = restoreLobby({ doc, registry: registry2, lobby: lobby2, log: quiet });
  assert.equal(res.ok, true);
  const room2 = lobby2.rooms.get(room.code);
  assert.ok(room2, '赛事房要恢复');

  const store = {
    async loadCheckpoint() { return { ok: true, value: { kind: 'local', room: room.code, matchNo, seed, reason: 'prep', match: cp } }; },
    async saveCheckpoint() { return true; },
    async deleteCheckpoint() { return true; },
  };
  const persister = new LobbyPersister({ store, registry: registry2, lobby: lobby2, log: quiet });
  t.after(async () => { await persister.close(); });
  assert.equal(await persister.restoreLocal(room2, ref, []), true, '对局要从检查点回来');

  assert.equal(room2.variant, 'tournament', '恢复后仍是赛事房');
  assert.equal(room2.capacity, 2);
  assert.equal(room2.tournamentTeamId, 't1');
  assert.equal(room2.listed, true, '公开列表不消失');
  assert.equal(room2.matchCount, matchNo, '局号沿用存档，不 ++');
  assert.ok(room2.match, '对局本体回来了');
  assert.equal(room2.match.tournament, true, '仍是赛事局（积分 / 赛事禁用项才会生效）');
  assert.equal(room2.match.round, Number(cp.round) | 0, '回合数接着存档');
  assert.equal(room2.match.tournamentPerfectRounds, 2, '完美作战计数跨重启保留');
  assert.equal(room2.match.tournamentUniteSuccess, 1, '队友兜住计数跨重启保留');
  assert.equal(room2.match.tournamentBondLayers, 60, '有效盟约层数跨重启保留');
  assert.equal(room2.match.tournamentPlayers.length, 2, '队员快照跨重启保留');
  assert.equal(room2.match.tournamentScore, 11, '累计积分跨重启保留');
  assert.ok(room2.seats.every((s) => s && !s.isBot), '两个队员仍在座位上');
  assert.ok(room2.seats.every((s) => s.ready === true), '赛事房的准备状态跨重启保留');
});
