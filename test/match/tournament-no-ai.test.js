// 赛事房：不能出现任何 AI 相关功能（掉线 AI 接管 / 手动 AI 托管 / 观战接替 AI / 投票移出 / 自动挂机移出 / AI 队友）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeMatch } from './harness.js';
import { ERR } from '../../shared/constants.js';

test('赛事房禁用全部 AI 功能：托管、观战接替、掉线接管、投票移出、挂机移出', (t) => {
  // 故意带一个 bot 座位验证底层 Match 也拒绝任何 AI 接替入口（大厅本身不允许赛事房加 AI）。
  const h = makeMatch({ mode: 'coop', humans: 2, bots: 1, seed: 41, fake: true, variant: 'tournament' });
  const m = h.m;
  t.after(() => m.dispose());
  h.start();
  h.toPrep(1);
  const human = m.players.get('p_0');
  const mate = m.players.get('p_1');

  assert.equal(m.handle('p_0', { t: 'g.autoplay', on: true }).error, ERR.WRONG_PHASE, '拒绝手动 AI 托管');
  assert.equal(human.autoplay, false);

  assert.equal(m.aiHandoverView().ok, false, '赛事房不提供观战接替 AI 视图');
  assert.equal(m.acceptAiHandover('ai_0', 'X').error, ERR.WRONG_PHASE, '拒绝观战接替 AI');

  human.connected = false;
  human.offlineRounds = 99;
  m._checkOffline();
  assert.equal(human.autoplay, false, '掉线不交给 AI 接管');
  assert.equal(human.offlineAutoplay, false);

  human.autoplay = true;
  human.offlineAutoplay = true;
  human.connected = false;
  assert.equal(m.kickTargetEligible(human), false, '掉线接管候选排除赛事房');
  assert.equal(m.handle(mate.playerId, { t: 'g.kickVote', targetId: human.playerId }).error, ERR.WRONG_PHASE, '拒绝投票移出');
  human.autoplay = false;
  human.offlineAutoplay = false;

  human.connected = true;
  human.afkRounds = 99;
  m._checkIdle();
  assert.equal(human.left, false, '挂机不自动移出');
  assert.equal(human._idleKicked, undefined);
});

test('赛事房忽略 AI 队友最后选择选项', (t) => {
  const h = makeMatch({
    mode: 'coop', humans: 2, seed: 42, fake: true,
    variant: 'tournament', aiPicksLast: true,
  });
  t.after(() => h.m.dispose());
  h.start();
  assert.equal(h.m.aiPicksLast, false);
});
