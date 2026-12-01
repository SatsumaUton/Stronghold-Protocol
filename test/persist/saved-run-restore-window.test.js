// test/persist/saved-run-restore-window.test.js —— 重启读档时，**已打完但仍在保存窗口**的单人深潜
// 不能被砍到 30 分钟窗口（维护者 2026-11-30：「修正会因为更新重启导致玩家保存的单人房间被销毁的问题」）。
//
// 链路：`restoreLobby` 给每个会话重算 `resumeWindowMs`：
//   `Math.min(ownRaw, soloLike ? SOLO_HOLD_CEILING_MS : RESTORED_WINDOW_CAP_MS)`
// 而 `soloLikeRoomDoc(doc)` 以前要求 `doc.match || doc.matchLive` —— 一局打完，两者都没了，
// 于是保存房被当成普通房，窗口砍到 30 分钟：玩家两小时后回来，会话已过期、房间已被回收。
// 现在只要房间文档带 `soloHold`（服务端算好的保存窗口）就仍然算单人深潜。
import test from 'node:test';
import assert from 'node:assert/strict';

import { soloLikeRoomDoc, SOLO_HOLD_CEILING_MS, RESTORED_WINDOW_CAP_MS } from '../../server/persist/lobbyState.js';

const seat = (over = {}) => ({ seat: 0, playerId: 'p_12', name: '12', isBot: false, connected: false, ...over });

/** 一间「深渊回响单人房」的房间文档。 */
const doc = (over = {}) => ({
  code: 'WKMN', mode: 'coop', variant: 'deepecho',
  match: null, matchLive: false,
  seats: [seat(), null, null, null],
  ...over,
});

test('前提：窗口常量本身不能反了', () => {
  assert.ok(SOLO_HOLD_CEILING_MS > RESTORED_WINDOW_CAP_MS, '24 小时必须大于 30 分钟');
});

test('对局进行中：算单人深潜（老行为不变）', () => {
  assert.equal(soloLikeRoomDoc(doc({ match: {} })), true);
  assert.equal(soloLikeRoomDoc(doc({ matchLive: true })), true);
});

test('对局已结束但带 soloHold：仍算单人深潜（这是本次修复的点）', () => {
  const saved = doc({ soloHold: { since: 1, until: 2, windowMs: SOLO_HOLD_CEILING_MS, name: '12', playerId: 'p_12' } });
  assert.equal(soloLikeRoomDoc(saved), true, '存档还在窗口里 → 读档时不能砍成 30 分钟');
});

test('对局已结束且没有 soloHold：不再算（普通房照旧 30 分钟）', () => {
  assert.equal(soloLikeRoomDoc(doc()), false, '既没 match 也没 soloHold → 不是保存房');
});

test('只对深渊回响生效：普通同盟房的 soloHold 不改变判定', () => {
  const plain = doc({ variant: undefined, soloHold: { until: 2 } });
  assert.equal(soloLikeRoomDoc(plain), false, '普通同盟房仍走 15 分钟 / 30 分钟那套');
});

test('多人房不算：即使带着 soloHold（脏数据）也必须有且只有 1 个真人', () => {
  const duo = doc({
    soloHold: { until: 2 },
    seats: [seat(), seat({ seat: 1, playerId: 'p_x', name: '秦时墨' }), null, null],
  });
  assert.equal(soloLikeRoomDoc(duo), false, '多人局没有「保存单人房」这回事');
});

test('自己放弃过（left）的座位不计入真人：仍算单人深潜（窗口由 seatAbandoned 另外挡）', () => {
  // 这条只钉「数人」的口径：left 的座位不算 stillThere，房间仍是「1 个真人」。
  const gone = doc({ soloHold: { until: 2 }, seats: [seat({ left: true, leftReason: 'expired' }), null, null, null] });
  assert.equal(soloLikeRoomDoc(gone), true);
});
