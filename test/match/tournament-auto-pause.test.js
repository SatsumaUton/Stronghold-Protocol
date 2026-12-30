// 赛事「掉线自动暂停」：有人掉线立即暂停（m.public.pauseActive），重连后由在线玩家确认继续。
// 赛事房不能手动投票暂停：m.public 不下发 pauseVote，g.pauseVote 一律被拒绝。
import test from 'node:test';
import assert from 'node:assert/strict';
import { ERR } from '../../shared/constants.js';
import { makeMatch } from './harness.js';

test('赛事掉线自动暂停：掉线立即暂停，重连后全员确认恢复', () => {
  const h = makeMatch({
    mode: 'coop', humans: 2, seed: 1, fake: true,
    variant: 'tournament', tournamentAutoPause: true,
  }).start();
  assert.equal(h.m.tournamentAutoPause, true);
  assert.equal(h.m.pauseVoteAllowed(), false, '赛事房不能手动投票暂停');
  assert.equal(h.m.publicView().pauseVote, undefined, '不下发手动投票入口');
  assert.equal(h.m.publicView().pauseActive, null, '下发 pauseActive（未暂停时为 null）');
  assert.equal(h.m.handle('p_0', { t: 'g.pauseVote', agree: true }).error, ERR.WRONG_PHASE, 'g.pauseVote 被拒绝');
  h.m.onDisconnect('p_0');
  assert.ok(h.m.echoPaused, '掉线即暂停');
  assert.equal(h.m.echoPaused.reason, 'disconnect');
  assert.equal(h.m.paused, true);
  const active = h.m.publicView().pauseActive;
  assert.ok(active, 'm.public 带暂停状态');
  assert.equal(active.reason, 'disconnect', '浮层据此显示掉线自动暂停');
  h.m.onReconnect('p_0');
  assert.equal(h.m.pauseResume(h.m.players.get('p_0')).ok, true);
  assert.equal(h.m.paused, true, '还有在线队友没确认');
  assert.equal(h.m.pauseResume(h.m.players.get('p_1')).ok, true);
  assert.equal(h.m.echoPaused, null, '全员确认后恢复');
  assert.equal(h.m.paused, false);
  assert.equal(h.m.publicView().pauseActive, null);
  h.m.dispose();
});

test('赛事房关闭掉线自动暂停：掉线不自动暂停', () => {
  const h = makeMatch({
    mode: 'coop', humans: 2, seed: 2, fake: true,
    variant: 'tournament', tournamentAutoPause: false,
  }).start();
  assert.equal(h.m.tournamentAutoPause, false);
  h.m.onDisconnect('p_0');
  assert.equal(h.m.echoPaused, null, '没有开启掉线暂停');
  assert.equal(h.m.paused, false);
  h.m.dispose();
});

test('赛事房动态开启 / 关闭掉线自动暂停：关闭时若正在暂停直接恢复', () => {
  const h = makeMatch({
    mode: 'coop', humans: 2, seed: 3, fake: true,
    variant: 'tournament', tournamentAutoPause: true,
  }).start();
  h.m.onDisconnect('p_0');
  assert.equal(h.m.paused, true);
  h.m.setTournamentAutoPause(false);
  assert.equal(h.m.echoPaused, null);
  assert.equal(h.m.paused, false, '关闭策略后恢复计时');
  h.m.dispose();
});

test('赛事房掉线自动暂停 + 手动投票都开放：掉线触发自动暂停，同时保留手动投票', () => {
  const h = makeMatch({
    mode: 'coop', humans: 2, seed: 6, fake: true,
    variant: 'tournament', tournamentPauseVote: true, tournamentAutoPause: true,
  }).start();
  h.toPrep(1);
  assert.equal(h.m.pauseVoteAllowed(), true, '可手动投票暂停');
  assert.ok(h.m.publicView().pauseVote, '下发投票入口');
  h.m.onDisconnect('p_0');
  assert.ok(h.m.echoPaused, '掉线立即自动暂停');
  assert.equal(h.m.echoPaused.reason, 'disconnect');
  assert.equal(h.m.paused, true);
  assert.ok(h.m.publicView().pauseActive);
  assert.equal(h.m.publicView().pauseActive.reason, 'disconnect');
  h.m.onReconnect('p_0');
  h.m.pauseResume(h.m.players.get('p_0'));
  h.m.pauseResume(h.m.players.get('p_1'));
  assert.equal(h.m.echoPaused, null, '全员确认后恢复');
  // 恢复后仍可手动发起投票暂停
  assert.equal(h.m.handle('p_0', { t: 'g.pauseVote', agree: true }).ok, true);
  assert.equal(h.m.handle('p_1', { t: 'g.pauseVote', agree: true }).ok, true);
  assert.equal(h.m.echoPaused?.reason, 'vote');
  h.m.dispose();
});

test('从掉线 + 手动投票切到仅掉线：手动暂停中有人掉线时立刻转为掉线暂停', () => {
  const h = makeMatch({
    mode: 'coop', humans: 2, seed: 7, fake: true,
    variant: 'tournament', tournamentPauseVote: true, tournamentAutoPause: true,
  }).start();
  h.toPrep(1);
  assert.equal(h.m.handle('p_0', { t: 'g.pauseVote', agree: true }).ok, true);
  assert.equal(h.m.handle('p_1', { t: 'g.pauseVote', agree: true }).ok, true);
  assert.equal(h.m.echoPaused.reason, 'vote');
  h.m.onDisconnect('p_1');
  assert.equal(h.m.echoPaused.reason, 'vote', '手动暂停期间掉线不改变暂停来源');
  // 后台切到仅掉线：lobby 先关投票再关自动（顺序同 syncTournamentRooms）
  h.m.setTournamentPauseVote(false);
  assert.equal(h.m.echoPaused?.reason, 'disconnect', '关闭手动投票后立刻按掉线策略重新暂停');
  assert.equal(h.m.paused, true);
  h.m.setTournamentAutoPause(true);
  assert.equal(h.m.echoPaused?.reason, 'disconnect');
  assert.equal(h.m.pauseVoteAllowed(), false);
  h.m.dispose();
});

test('赛事房策略从掉线自动暂停切到全员投票暂停：先结束掉线暂停，再开放手动投票', () => {
  const h = makeMatch({
    mode: 'coop', humans: 2, seed: 5, fake: true,
    variant: 'tournament', tournamentAutoPause: true,
  }).start();
  h.m.onDisconnect('p_0');
  assert.equal(h.m.echoPaused.reason, 'disconnect');
  h.m.setTournamentPauseVote(true);
  assert.ok(h.m.echoPaused && h.m.echoPaused.reason === 'disconnect', '仅打开投票策略不会顶掉正在进行的掉线暂停');
  h.m.setTournamentAutoPause(false);
  assert.equal(h.m.echoPaused, null, '关闭掉线暂停后恢复');
  assert.equal(h.m.paused, false);
  assert.equal(h.m.pauseVoteAllowed(), true, '切到 vote 策略后开放手动投票');
  h.m.setTournamentPauseVote(false);
  assert.equal(h.m.pauseVoteAllowed(), false, '切回 off 后关闭手动投票');
  h.m.dispose();
});

test('赛事房对局中把策略改成掉线自动暂停：已经掉线的队友立刻触发暂停', () => {
  const h = makeMatch({
    mode: 'coop', humans: 2, seed: 4, fake: true,
    variant: 'tournament', tournamentAutoPause: false,
  }).start();
  h.m.onDisconnect('p_0');
  assert.equal(h.m.echoPaused, null, '策略关闭时掉线不暂停');
  h.m.setTournamentAutoPause(true);
  assert.ok(h.m.echoPaused, '开启后立刻暂停');
  assert.equal(h.m.echoPaused.reason, 'disconnect');
  assert.equal(h.m.paused, true);
  h.m.dispose();
});
