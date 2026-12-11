// test/match/checkpoint-round-start.test.js —— 断点续玩要带上**刚结算出来的完美连胜**（§9.106）。
//
// 玩家看到的「完美连胜 / 连续完美对战」头像标记来自 `ps.stats.perfectStreak`（settle.js 每回合结算时 +1 / 清零，
// views.js `_avatarView` 从 stats 发布成 m.public.winStreak）。存档本身是整份 `stats`（snapshot.js
// PLAYER_FIELDS.saved），所以字段没漏；真正的问题是**取档点**：
//
//   以前一回合只在「备战结束」（prep-end）存一次，而那时战斗还没打。崩溃/重启如果发生在**本回合已经结算之后、
//   下一个 10 秒定时存档之前**，能用的最新档仍是这回合开战前的那份：玩家已经拿到/加长的连胜读档后要等这回合
//   重打完才回来，看起来就像「标记没有被断点续玩记录」。
//
//   现在每回合开始（ROUND_START，结算完成后、下一回合的备战之前）再存一份 `round-start`。这条用例钉住：
//   结算出的 perfectStreak / perfectRounds 就在这份档里，直接读档后 m.public 的 winStreak 立即出现。
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeMatch } from './harness.js';
import { snapshotMatch, restoreMatch } from '../../server/match/snapshot.js';
import { createRngFromState } from '../../server/sim/rng.js';

const CLEAN = { leaked: [], perfect: true, coins: 0, layerGains: {}, killed: 1, damageDealt: 10 };

test('每回合开始存一份：上一回合结算出的完美连胜已经写进检查点', () => {
  const h = makeMatch({ mode: 'coop', humans: 1, bots: 0, seed: 7, fake: true }).start();
  const m = h.m;
  h.toPrep(1);
  const ps = m.alivePlayers()[0];
  const checkpoints = [];
  m.opts.onCheckpoint = (match, reason) => {
    const doc = snapshotMatch(match);
    if (doc) checkpoints.push({ reason, doc });
  };

  // Three clean settlements: the streak reaches its first badge level (gd.winStreakThresholds [3, 5]).
  for (let round = 2; round <= 4; round++) {
    m.lastResults.set(ps.playerId, CLEAN);
    m.settle(null, null);
    // drive handles a 机变 (SP_DRAFT) round on the way to the next prep
    assert.ok(h.drive(() => m.phase === 'PREP' && m.round === round, { ready: true, maxSteps: 300000 }), `进入第 ${round} 回合的备战`);
  }
  assert.equal(ps.stats.perfectStreak, 3);
  assert.equal(ps.stats.perfectRounds, 3);

  const cp = checkpoints.find((c) => c.reason === 'round-start' && c.doc.round === 4);
  assert.ok(cp, '第三次结算后、第 4 回合开始时应存下一份检查点');
  assert.equal(cp.doc.phase, 'ROUND_START');
  assert.equal(cp.doc.players[0].f.stats.perfectStreak, 3, '检查点里必须是结算后的连胜（以前这里只有开战前的值）');
  assert.equal(cp.doc.players[0].f.stats.perfectRounds, 3, '完美对战次数同样要跟上');

  // 直接读档：不需要先重打上一回合，标记当场就在。
  const h2 = makeMatch({ mode: 'coop', humans: 1, bots: 0, seed: 7, fake: true });
  try {
    assert.equal(restoreMatch(h2.m, cp.doc, { createRngFromState }), true, '检查点要能被接受');
    const p2 = h2.m.publicView().players.find((p) => p.playerId === ps.playerId);
    assert.deepEqual({ winStreak: p2.winStreak, winStreakLevel: p2.winStreakLevel },
      { winStreak: 3, winStreakLevel: 1 }, '恢复后 m.public 立即带出完美连胜标记');
  } finally {
    h2.m.dispose();
    m.dispose();
  }
});
