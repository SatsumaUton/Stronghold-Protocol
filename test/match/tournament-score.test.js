// test/match/tournament-score.test.js — 赛事积分：盟约层数与积分（2026-12-22）。
//
// 维护者口径：
//   * 只算**已激活**盟约的层数；未激活的盟约层数不计分；
//   * 只算**永久层**，临时层（`tempLayers`，战斗里叠出来、下一回合准备阶段清掉）不计；
//   * 每回合按当前有效层数重算：上一回合激活并计了分，下一回合失效就按新层数算（等于扣分）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeMatch } from './harness.js';
import { snapshotMatch, restoreMatch } from '../../server/match/snapshot.js';
import { createRngFromState } from '../../server/sim/rng.js';
import { activatedLayers } from '../../server/match/bondsMeta.js';

const CLEAN = { leaked: [], perfect: true, coins: 0, layerGains: {}, killed: 1, damageDealt: 10 };

/** 给每个座位造一个「已激活盟约」的证据：bonds / layers 都是永久层（settle 里的 recompute 用 no-op 挡住）。 */
function setLayers(m, layers) {
  m.alivePlayers().forEach((p, i) => {
    const n = Math.max(0, Math.floor(Number(layers[i]) || 0));
    p.layers = n > 0 ? { bond_test: n } : {};
    p.bonds = n > 0 ? { bond_test: { count: 3, active: true, tier: 1, layers: n } } : {};
    p.tempLayers = {};
    p.recompute = () => {};
  });
}

test('赛事盟约分：只累加已激活盟约的永久层数', () => {
  const h = makeMatch({ mode: 'coop', humans: 4, seed: 7, fake: true, variant: 'tournament' }).start();
  h.toPrep(1);
  const m = h.m;
  const ps = m.alivePlayers();
  assert.equal(ps.length, 4);
  setLayers(m, [50, 50, 20, 0]);
  ps.forEach((p) => m.lastResults.set(p.playerId, CLEAN));
  m.settle(null, null);
  assert.equal(m.tournamentBondLayers, 120, '4 名队员的有效层数相加（50+50+20+0）');
  assert.equal(m.tournamentScore, 6, '1 个完美回合 ×4 + floor(120/50)=2');
  assert.equal(m.tournamentRounds.length, 1, '每回合记一条流水');
  const e = m.tournamentRounds[0];
  assert.equal(e.kind, 'round');
  assert.equal(e.no, 1);
  assert.equal(e.scoreBefore, 0);
  assert.equal(e.scoreAfter, 6);
  assert.equal(e.delta, 6);
  assert.equal(e.perfect, 1);
  assert.equal(e.unite, 0);
  assert.equal(e.bondLayers, 120);
  assert.equal(e.bondPoints, 2);
  assert.equal(e.bondDelta, 2);
  assert.equal(e.players.length, 4, '每名队员都有本回合的层数证据');
  assert.equal(e.players[0].activeLayers, 50);
  assert.equal(e.players[0].bonds[0].layers, 50);
  assert.deepEqual(e.players.map((p) => p.bondScore), [1, 1, 0, 0], '个人盟约分是按层数分摊的队伍分（仅展示），合计 = 2');
  m.dispose();
});

test('有效盟约允许队员混合凑 50：50+30+30+10 = 2 分', () => {
  const h = makeMatch({ mode: 'coop', humans: 4, seed: 17, fake: true, variant: 'tournament' }).start();
  h.toPrep(1);
  const m = h.m;
  const ps = m.alivePlayers();
  setLayers(m, [50, 30, 30, 10]);
  ps.forEach((p) => m.lastResults.set(p.playerId, CLEAN));
  m.settle(null, null);
  assert.equal(m.tournamentBondLayers, 120, '队伍层数 = 个人层数之和');
  assert.equal(m.tournamentRounds[0].bondPoints, 2, '全队 120 层 → 2 分（可以混合凑 50）');
  assert.deepEqual(m.tournamentRounds[0].players.map((p) => p.activeLayers), [50, 30, 30, 10]);
  assert.deepEqual(m.tournamentRounds[0].players.map((p) => p.bondScore), [1, 1, 0, 0], '个人分是按层数分摊的队伍分（仅展示）');
  assert.equal(m.tournamentRounds[0].players.reduce((n, p) => n + p.bondScore, 0), 2, '个人分摊合计 = 队伍盟约分');
  assert.equal(m.tournamentScore, 4 + 2, '完美 +4，盟约 2 分');
  m.dispose();
});

test('有效盟约允许队员混合凑 50：两人各 30 层合计 60 = 1 分', () => {
  const h = makeMatch({ mode: 'coop', humans: 2, seed: 19, fake: true, variant: 'tournament' }).start();
  h.toPrep(1);
  const m = h.m;
  setLayers(m, [30, 30]);
  for (const p of m.alivePlayers()) m.lastResults.set(p.playerId, CLEAN);
  m.settle(null, null);
  assert.equal(m.tournamentBondLayers, 60);
  assert.equal(m.tournamentRounds[0].bondPoints, 1, '两人各 30 层，合起来到 50 → 1 分');
  assert.equal(m.tournamentRounds[0].players.reduce((n, p) => n + p.bondScore, 0), 1);
  assert.equal(m.tournamentScore, 4 + 1, '完美 +4，盟约 1 分');
  m.dispose();
});

test('activatedLayers：未激活的盟约层数不算', () => {
  assert.equal(activatedLayers({
    a: { active: true, layers: 50 },
    b: { active: false, layers: 40 },
    c: { active: true, layers: 20 },
  }), 70, '只累加 active 的 50 + 20');
});

test('盟约失效后积分随之扣除', () => {
  const h = makeMatch({ mode: 'coop', humans: 2, seed: 11, fake: true, variant: 'tournament' }).start();
  h.toPrep(1);
  const m = h.m;
  const ps = m.alivePlayers();
  setLayers(m, [100, 0]);
  ps.forEach((p) => m.lastResults.set(p.playerId, CLEAN));
  m.settle(null, null);
  assert.equal(m.tournamentBondLayers, 100);
  assert.equal(Math.floor(m.tournamentBondLayers / 50), 2);
  const afterFirst = m.tournamentScore;

  // 进入下一回合的准备阶段，再让这个盟约失效：只剩 60 层 → 1 分（扣掉 1 分），同时本回合完美 +4。
  assert.ok(h.drive(() => m.phase === 'PREP' && m.round === 2, { ready: true, maxSteps: 300000 }), '要能进入第 2 回合准备阶段');
  setLayers(m, [60, 0]);
  for (const p of m.alivePlayers()) m.lastResults.set(p.playerId, CLEAN);
  m.settle(null, null);
  assert.equal(m.tournamentBondLayers, 60, '失效后的层数覆盖上一回合');
  assert.equal(Math.floor(m.tournamentBondLayers / 50), 1);
  assert.equal(m.tournamentScore, afterFirst + 4 - 1, '完美 +4，盟约分 2 → 1（扣除 1）');
  assert.equal(m.tournamentRounds.length, 2);
  const [r1, r2] = m.tournamentRounds;
  assert.equal(r1.scoreAfter, 6);
  assert.equal(r2.scoreBefore, 6);
  assert.equal(r2.scoreAfter, 9);
  assert.equal(r2.delta, 3, '本回合 +4 完美、盟约 -1');
  assert.equal(r2.bondDelta, -1, '盟约从 2 分降到 1 分');
  assert.ok(r2.changes.lost.some((c) => c.from === 100 && c.to === 60), '流水记下失效的盟约层数');
  m.dispose();
});

test('未激活盟约和临时层会作为证据保留，但不计分', () => {
  const h = makeMatch({ mode: 'coop', humans: 2, seed: 13, fake: true, variant: 'tournament' }).start();
  h.toPrep(1);
  const m = h.m;
  const [a, b] = m.alivePlayers();
  const tempBond = m.gd.bondIds[0];
  a.layers = { bond_on: 50, bond_off: 40 };
  a.bonds = {
    bond_on: { count: 3, active: true, tier: 1, layers: 50 },
    bond_off: { count: 1, active: false, tier: 0, layers: 40 },
  };
  a.tempLayers = { [tempBond]: 999 };
  a.recompute = () => {};
  b.layers = {}; b.bonds = {}; b.tempLayers = {}; b.recompute = () => {};
  m.lastResults.set(a.playerId, { ...CLEAN, tempLayerGains: { [tempBond]: 999 } });
  m.lastResults.set(b.playerId, CLEAN);
  m.settle(null, null);
  const row = m.tournamentPlayers.find((p) => p.playerId === a.playerId);
  assert.equal(m.tournamentBondLayers, 50, '只有已激活的 50 层计分');
  assert.equal(row.activeLayers, 50);
  assert.equal(row.bonds.length, 1, '只把已激活盟约放进计入证据');
  assert.equal(row.off.length, 1, '未激活盟约保留在「未计入」证据里');
  assert.equal(row.off[0].layers, 40);
  assert.equal(row.temp.length, 1, '临时层保留在「临时」证据里');
  assert.equal(row.temp[0].layers, 999);
  assert.equal(Math.floor(m.tournamentBondLayers / 50), 1);
  m.dispose();
});

test('赛事：BOSS / 隐藏关回合的盟约层数进入积分与回合明细', () => {
  const h = makeMatch({ mode: 'coop', humans: 2, seed: 23, fake: true, variant: 'tournament' }).start();
  h.toPrep(1);
  const m = h.m;
  m.tournamentPerfectRounds = 0;
  m.tournamentUniteSuccess = 0;
  m.tournamentScore = 0;
  m.tournamentBondLayers = 40;
  m.tournamentPlayers = [];
  // R14 最终攻势：战斗里叠到 70 + 50 层；以前这里不重新记录，榜单停在最后一个普通回合。
  m.round = 14;
  setLayers(m, [70, 50]);
  m.recordTournamentBossRound();
  let last = m.tournamentRounds.at(-1);
  assert.equal(last.no, 14);
  assert.equal(last.kind, 'round');
  assert.equal(last.bondLayers, 120, 'R14 BOSS 战后的有效盟约层数');
  assert.equal(last.bondPoints, 2);
  // R15 隐藏核心：再叠到 90 + 60 层
  m.round = 15;
  setLayers(m, [90, 60]);
  m.recordTournamentBossRound();
  last = m.tournamentRounds.at(-1);
  assert.equal(last.no, 15, '有 15 回合隐藏 BOSS 的流水');
  assert.equal(last.bondLayers, 150, '隐藏 BOSS 战后的有效盟约层数');
  assert.equal(last.bondPoints, 3);
  assert.equal(last.bondDelta, 1, '相对 R14 只多 1 分（120 → 150）');
  assert.equal(last.players.reduce((n, p) => n + p.bondScore, 0), 3, '个人分摊合计 = 队伍盟约分');
  // 终局奖励使用最后一次（R15）的层数，最终分 = 盟约 3 + BOSS 5 + 隐藏 15
  m.finish({ victory: true, hiddenCleared: true });
  const fin = m.tournamentRounds.at(-1);
  assert.equal(fin.kind, 'final');
  assert.equal(fin.no, 15);
  assert.equal(fin.bondLayers, 150, '终局不再是 R13/R14 的旧层数');
  assert.equal(fin.bondPoints, 3);
  assert.equal(fin.hidden, 1);
  assert.equal(m.tournamentScore, 3 + 5 + 15);
  m.dispose();
});

test('赛事积分计数与队员快照跟着检查点走：节点重启 / 断电续玩后不归零', () => {
  // 维护者 2026-12-22：赛事房的分数是跨回合累计的。它们曾经不在 snapshot 的分类表里，
  // 节点重启后从检查点续玩时 perfect / unite 两个累计值归零，续玩回合的积分从 0 重算 ——
  // 同一局在榜单上的分数无故变低。这里钉住「存得下、读得回」。
  const h = makeMatch({ mode: 'coop', humans: 2, seed: 9, fake: true, variant: 'tournament' }).start();
  const m = h.m;
  m.tournamentPerfectRounds = 3;
  m.tournamentUniteSuccess = 2;
  m.tournamentBondLayers = 120;
  m.tournamentBoss = 0;
  m.tournamentHidden = 0;
  m.tournamentScore = 3 * 4 + 2 * 2 + Math.floor(120 / 50);
  m.tournamentPlayers = m.alivePlayers().map((p, i) => ({
    playerId: p.playerId, name: p.name, seat: p.seat, left: false,
    perfectRounds: 3, leaks: 0, bondLayers: i === 0 ? 70 : 50,
  }));
  m.tournamentRounds = [{
    no: 3, kind: 'round', at: 1, scoreBefore: 14, scoreAfter: 18, delta: 4,
    perfect: 1, unite: 0, bondLayers: 120, bondPoints: 2, bondDelta: 0,
    boss: 0, hidden: 0, changes: { lost: [], gained: [] }, players: m.tournamentPlayers,
  }];
  const doc = snapshotMatch(m);
  assert.ok(doc, 'INFO_CHECK 是安全点，应该能存档');
  assert.equal(doc.match.tournamentPerfectRounds, 3, '检查点必须写下完美回合数');
  assert.equal(doc.match.tournamentUniteSuccess, 2, '检查点必须写下队友兜住次数');
  assert.equal(doc.match.tournamentBondLayers, 120, '检查点必须写下有效盟约层数');
  assert.equal(doc.match.tournamentPlayers.length, 2, '检查点必须写下队员快照');

  const h2 = makeMatch({ mode: 'coop', humans: 2, seed: 9, fake: true, variant: 'tournament' });
  try {
    assert.equal(restoreMatch(h2.m, doc, { createRngFromState }), true, '检查点要能恢复');
    assert.equal(h2.m.tournament, true, '恢复后仍是赛事局（积分 / 禁用项才会生效）');
    assert.equal(h2.m.tournamentPerfectRounds, 3);
    assert.equal(h2.m.tournamentUniteSuccess, 2);
    assert.equal(h2.m.tournamentBondLayers, 120);
    assert.equal(h2.m.tournamentPlayers.length, 2);
    assert.equal(h2.m.tournamentRounds.length, 1, '每回合流水跨重启保留');
    assert.equal(h2.m.tournamentScore, 18);
    // 恢复后的下一回合继续在**已有计数**上累加（而不是从 0 重来）：
    // 一个干净回合 +1 完美作战（+4 分），有效层数仍是 120（2 分），队友兜住仍是 2 次（+4 分）。
    setLayers(h2.m, [70, 50]);
    for (const p of h2.m.alivePlayers()) {
      p.stats.perfectRounds = 3;
      h2.m.lastResults.set(p.playerId, CLEAN);
    }
    h2.m.settle(null, null);
    assert.equal(h2.m.tournamentPerfectRounds, 4, '续玩后的回合接着累计');
    assert.equal(h2.m.tournamentBondLayers, 120, '续玩后重新计算有效层数');
    assert.equal(h2.m.tournamentScore, 4 * 4 + 2 * 2 + 2, '续玩后的分数 = 原有计数 + 本回合');
  } finally {
    h2.m.dispose();
    m.dispose();
  }
});
