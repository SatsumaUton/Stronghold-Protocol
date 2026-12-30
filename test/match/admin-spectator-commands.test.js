// test/match/admin-spectator-commands.test.js —— 观战 / 隐身观战的管理员工具指令（2026-12-12）。
//
// 维护者实测：
//   * 观战状态下管理员工具的「召唤」不能用（面板没有自己的棋盘，列表永远空）；
//   * 隐身观战时管理员工具打不开（前端只认 room.spectators）。
//
// 服务端本来就把观战管理员当作「没有自己座位」的 g.test 发起者：玩家级指令必须带
// targetId，且不能把 targetId 指回自己。这里把这条路径钉住，特别是召唤物要挂到
// **目标玩家**的场上干员上，而不是观战替身（它没有 hand/board）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeMatch, give } from './harness.js';

/** 第一个能放召唤物的可见干员（测试数据里一定有召唤师）。 */
function summonerOf(m, ps) {
  for (const id of m.gd.visibleChess) {
    const rec = m.gd.chess(id);
    if (!rec) continue;
    const tokens = m.gd.placeableTokens(id, ps.loadoutFor(rec));
    if (tokens.length) return { chessId: id, tokenId: tokens[0].tokenId };
  }
  return null;
}

test('观战管理员：funds / token 都能落到指定目标玩家上', (t) => {
  const h = makeMatch({ mode: 'coop', humans: 2, bots: 0, seed: 7, fake: true, spectators: ['spec_0'] });
  t.after(() => h.m.dispose());
  h.start(); h.toPrep(1);
  const target = h.ps('p_0');
  const spec = h.m.spectators.get('spec_0');
  spec.admin = true;

  const funds = h.m.handle('spec_0', { t: 'g.test', cmd: 'funds', args: { amount: 321, targetId: target.playerId } });
  assert.equal(funds.error, undefined, `观战管理员 funds 必须成功（${funds.error || ''} ${funds.detail || ''}）`);
  assert.equal(target.funds, 321, '资金要写到目标玩家，不是观战替身');

  const pick = summonerOf(h.m, target);
  assert.ok(pick, '测试数据里至少要有一名能放召唤物的干员');
  const owner = give(h.m, target, pick.chessId, 'hand');
  const res = h.m.handle('spec_0', {
    t: 'g.test', cmd: 'token', args: { id: pick.tokenId, ownerUid: owner.uid, targetId: target.playerId },
  });
  assert.equal(res.error, undefined, `观战管理员 token 必须成功（${res.error || ''} ${res.detail || ''}）`);
  assert.ok([...target.hand, ...target.temp].some((p) => p && p.kind === 'token' && p.id === pick.tokenId && p.ownerUid === owner.uid),
    '召唤物要挂到目标玩家的这块干员上');
});

test('隐身观战管理员：g.test 走平台路由也能用，且必须显式选目标', (t) => {
  const h = makeMatch({ mode: 'coop', humans: 1, bots: 0, seed: 11, fake: true });
  t.after(() => h.m.dispose());
  h.start(); h.toPrep(1);
  h.m.addSpectator('spec_hidden', true);
  h.m.setAdmin('spec_hidden', true, true);
  const target = h.ps('p_0');

  const noTarget = h.m.handle('spec_hidden', { t: 'g.test', cmd: 'funds', args: { amount: 1 } });
  assert.equal(noTarget.error, 'BAD_TARGET');
  assert.equal(noTarget.detail, 'target_required');

  const funds = h.m.handle('spec_hidden', { t: 'g.test', cmd: 'funds', args: { amount: 654, targetId: target.playerId } });
  assert.equal(funds.error, undefined, `隐身观战管理员 funds 必须成功（${funds.error || ''} ${funds.detail || ''}）`);
  assert.equal(target.funds, 654);

  const self = h.m.handle('spec_hidden', { t: 'g.test', cmd: 'funds', args: { amount: 2, targetId: 'spec_hidden' } });
  assert.equal(self.error, 'BAD_TARGET', '观战替身不在 players 里，不能把它当目标');
});

test('观战管理员：g.watch 目标准备期棋盘拿到 uid / defId，召唤页签可直接使用', (t) => {
  const h = makeMatch({ mode: 'coop', humans: 2, bots: 0, seed: 17, fake: true, spectators: ['spec_0'] });
  t.after(() => h.m.dispose());
  h.start(); h.toPrep(1);
  const target = h.ps('p_0');
  const pick = summonerOf(h.m, target);
  assert.ok(pick, '测试数据里至少要有一名能放召唤物的干员');
  const owner = give(h.m, target, pick.chessId, 'board', [9, 5]);

  const watched = h.m.handle('spec_0', { t: 'g.watch', fieldId: `n:${target.playerId}` });
  assert.equal(watched.error, undefined, `观战管理员侦察目标棋盘必须成功（${watched.error || ''}）`);
  const field = h.lastTo('spec_0', 'm.field');
  assert.ok(field, '观战管理员要收到目标的准备期 m.field');
  assert.equal(field.fieldId, `n:${target.playerId}`);
  assert.equal(field.prep, true);
  const unit = (field.units || []).find((u) => u && u.uid === owner.uid);
  assert.ok(unit, '目标棋盘里要能找到刚放下的干员');
  assert.equal(unit.defId, pick.chessId, '前端用 defId 取干员记录');
  assert.equal(unit.ownerId, target.playerId, '只列目标玩家的棋子');
  assert.equal(unit.area, 'board', '召唤页签只列场上干员');
});

test('普通观战者没有管理员标记时仍然只能看', (t) => {
  const h = makeMatch({ mode: 'coop', humans: 1, bots: 0, seed: 13, fake: true, spectators: ['spec_0'] });
  t.after(() => h.m.dispose());
  h.start(); h.toPrep(1);
  const res = h.m.handle('spec_0', { t: 'g.test', cmd: 'funds', args: { amount: 9, targetId: 'p_0' } });
  assert.equal(res.error, 'SPECTATOR');
});
