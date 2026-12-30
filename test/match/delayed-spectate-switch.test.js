// test/match/delayed-spectate-switch.test.js — 观战延迟（「回合结束后观看」/「按秒延迟」）里点别人要能**立刻**
// 切过去看那个人的战场，而不是等到下一回合（玩家反馈：点切换只有右上角名字和盟约在变，战场还是 P1）。
//
// 服务端侧的前提：延迟观战的观战者（`addSpectator(id, false, true)` 的 buffered 标记）要收到**每一场**战场的
// meta 与帧，Lobby 的延迟队列才能在他点别人时，把目标战场在**延迟时间轴**里的最新 meta + 快照立刻补发过去。
// 普通观战者 / 玩家不受影响：他们仍然只收自己那一场。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PHASE } from '../../shared/constants.js';
import { makeMatch } from './harness.js';

const S = 's_spec';
const LIVE = 's_live';

test('buffered 观战者收下每一场战场的 meta 和帧（普通观战者 / 玩家只收自己那一场）', () => {
  const h = makeMatch({ mode: 'coop', humans: 3, seed: 1201, fake: true }).start();
  const m = h.m;
  h.toPrep(1);
  m.addSpectator(S, false, true);       // 延迟观战
  m.addSpectator(LIVE, false, false);   // 实时观战（对照）
  h.flushAll();

  // 备战：延迟观战者要拿到**所有**队友的棋盘（点别人时才有东西可切）。
  const prepS = new Set(h.allTo(S, 'm.field').map((f) => f.fieldId));
  for (const pid of ['p_0', 'p_1', 'p_2']) assert.ok(prepS.has(`n:${pid}`), `延迟观战者要有 ${pid} 的备战棋盘`);
  const prepLive = new Set(h.allTo(LIVE, 'm.field').map((f) => f.fieldId));
  assert.equal(prepLive.size, 1, '实时观战者只收自己跟随的那一块');

  // 战斗：延迟观战者要拿到每一场战场的快照和 meta（meta 带 assigned 的才是「你现在看这场」）。
  h.runToPhase(PHASE.COMBAT, 1);
  h.flushAll();
  const snapsS = new Set(h.allTo(S, 'b.snap').map((f) => f.fieldId));
  for (const pid of ['p_0', 'p_1', 'p_2']) assert.ok(snapsS.has(`n:${pid}`), `延迟观战者要有 ${pid} 的战场帧`);
  const metasS = new Set(h.allTo(S, 'm.field').filter((f) => !f.prep).map((f) => f.fieldId));
  for (const pid of ['p_0', 'p_1', 'p_2']) assert.ok(metasS.has(`n:${pid}`), `延迟观战者要有 ${pid} 的战场 meta`);
  const assigned = h.allTo(S, 'm.field').filter((f) => f.assigned === true).map((f) => f.fieldId);
  assert.deepEqual(assigned, ['n:p_0'], '只有跟随的那一场带 assigned（Lobby 据此决定放哪一场）');
  const snapsLive = new Set(h.allTo(LIVE, 'b.snap').map((f) => f.fieldId));
  assert.equal(snapsLive.size, 1, '实时观战者只收自己那一场');
  const snapsPlayer = new Set(h.allTo('p_1', 'b.snap').map((f) => f.fieldId));
  assert.deepEqual([...snapsPlayer], ['n:p_1'], '玩家只收自己那一场');
  m.dispose();
});

test('setBufferedSpectators：后台改观战延迟时切换/恢复 buffered 标记', () => {
  const h = makeMatch({ mode: 'coop', humans: 2, seed: 1202, fake: true }).start();
  const m = h.m;
  h.toPrep(1);
  m.addSpectator(S, false, false);
  assert.equal(m.spectators.get(S).buffered, false);
  m.setBufferedSpectators([S]);
  assert.equal(m.spectators.get(S).buffered, true);
  m.setBufferedSpectators([]);
  assert.equal(m.spectators.get(S).buffered, false);
  assert.deepEqual(m.bufferedSpectatorIds(), []);
  m.setBufferedSpectators([S]);
  assert.deepEqual(m.bufferedSpectatorIds(), [S]);
  m.dispose();
});

test('观战者跟着谁：指定战场的 m.field 带 watchedPlayer（阶段换到联防 / 最终攻势时客户端据此自动跟过去）', () => {
  const h = makeMatch({ mode: 'coop', humans: 3, seed: 1203, fake: true }).start();
  const m = h.m;
  h.toPrep(1);
  m.addSpectator(S, false, true);
  m.setBufferedSpectators([S]);
  // 先让观战者手动跟 p_2
  m.watchPref.set(S, 'p_2');
  h.runToPhase(PHASE.COMBAT, 1);
  h.flushAll();
  const assigned = h.allTo(S, 'm.field').filter((f) => f.assigned === true);
  assert.ok(assigned.length >= 1, '有指定战场的 meta');
  assert.equal(assigned.at(-1).fieldId, 'n:p_2', '跟着 p_2 的战场');
  assert.equal(assigned.at(-1).watchedPlayer, 'p_2', 'meta 里带「跟的是谁」');
  // 联防：战场 id 换成 u，指定 meta 仍然带 watchedPlayer（客户端自动切到那个战场和他的半场）
  const players = ['p_0', 'p_2'];
  m.fields = [{ fieldId: 'u', kind: 'unite', players, live: true, battle: {
    fieldMeta: () => ({ t: 'm.field', units: [] }),
    snapshot: () => ({ t: 0, units: [] }),
  } }];
  m._defaultWatch();
  h.flushAll();
  const unite = h.allTo(S, 'm.field').filter((f) => f.fieldId === 'u' && f.assigned === true);
  assert.ok(unite.length >= 1, '联防换场也发指定 meta');
  assert.equal(unite.at(-1).watchedPlayer, 'p_2', '仍然是跟着 p_2');
  // 自己就是这场的人：不带 watchedPlayer（玩家不需要自动跟随）
  const own = h.allTo('p_2', 'm.field').filter((f) => f.fieldId === 'u' && f.assigned === true);
  assert.equal(own.at(-1)?.watchedPlayer, undefined);
  m.dispose();
});

test('死亡 / 漏怪 / 观战席重连：_resync 的指定 meta 仍带 watchedPlayer（且是这一场里的人）', () => {
  const LIVE2 = 's_live';
  const h = makeMatch({ mode: 'coop', humans: 3, seed: 1204, fake: true }).start();
  const m = h.m;
  h.toPrep(1);
  m.addSpectator(S, false, true);
  m.addSpectator(LIVE2, false, false);
  m.setBufferedSpectators([S]);
  m.watchPref.set(S, 'p_2');
  h.runToPhase(PHASE.COMBAT, 1);
  // 联防：p_0 / p_2 是 helper，p_1 漏怪没进这一场
  m.fields = [{ fieldId: 'u', kind: 'unite', players: ['p_0', 'p_2'], live: true, battle: {
    fieldMeta: () => ({ t: 'm.field', units: [] }),
    snapshot: () => ({ t: 0, units: [] }),
  } }];
  m._defaultWatch();
  h.flushAll();
  // 实时观战（非 buffered）也拿得到 watchedPlayer（以前只有延迟观战者带这个字段）
  const live = h.lastTo(LIVE2, 'm.field');
  assert.equal(live.fieldId, 'u');
  assert.equal(live.watchedPlayer, 'p_0', '实时观战者也带「跟的是谁」');
  // 手动切人（g.watch + playerId）同样带
  assert.deepEqual(m.handle(LIVE2, { t: 'g.watch', fieldId: 'u', playerId: 'p_2' }), { ok: true });
  assert.equal(h.lastTo(LIVE2, 'm.field').watchedPlayer, 'p_2', '手动点的 p_2');
  // 被淘汰的 p_1：重连后仍知道自己跟着这一场里的人（客户端据此把相机放到他的半场）
  h.ps('p_1').alive = false;
  m.onReconnect('p_1');
  const dead = h.lastTo('p_1', 'm.field');
  assert.equal(dead.fieldId, 'u');
  assert.equal(dead.watchedPlayer, 'p_0', '被淘汰的人重连也带「跟的是谁」');
  // 观战席：保留自己的偏好 p_2
  m._resync(m.spectators.get(S));
  const spec = h.lastTo(S, 'm.field');
  assert.equal(spec.fieldId, 'u');
  assert.equal(spec.watchedPlayer, 'p_2', '观战席仍是 p_2');
  // 自己就在这一场的人（p_0）重连 / 回到自己的战场：不带（旧偏好不会把相机拉去队友半场）
  m.onReconnect('p_0');
  const own2 = h.lastTo('p_0', 'm.field');
  assert.equal(own2.fieldId, 'u');
  assert.equal(own2.watchedPlayer, undefined, '本场玩家不需要自动跟随');
  m.watchPref.set('p_0', 'p_2'); // 旧偏好
  assert.deepEqual(m.handle('p_0', { t: 'g.watch', fieldId: 'u' }), { ok: true });
  assert.equal(h.lastTo('p_0', 'm.field').watchedPlayer, undefined, '返回自己的战场不被旧偏好带走');
  m.dispose();
});
