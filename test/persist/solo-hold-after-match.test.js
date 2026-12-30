// test/persist/solo-hold-after-match.test.js —— 深渊回响**单人**房打完一局之后，仍要享受 24 小时保存
// （维护者 2026-11-30：「修正会因为更新重启导致玩家保存的单人房间被销毁的问题」+「我是说深渊回响模式的单人房间24小时的保存」）。
//
// 现场（node-26 日志，房间 WKMN，玩家「12」，深度 44）：
//   17:42:01  全队放弃了本次深潜
//   17:42:01  WKMN match #2 ended
//   17:42:19  room WKMN restored by fallback
//   17:43:19  WKMN disposed (empty)      ← 78 秒后当空房删掉
//   17:43:19  WKMN tombstone written     ← 存档 checkpoint = null
//
// 根因链：
//   ① `onMatchEnd` 把 `room.match` 置空 —— 此后 `soloHoldOf()` 直接返回 null
//      （它要求 `room.match` 存在，那条判据是给「对局进行中」写的）；
//   ② `hasLiveHuman()` 退回「有没有真人座位」，而 `onMatchEnd` 会把已离场的座位清成 null；
//   ③ `sweepOldRooms` 的**普通房间分支**（match 为 null 时走这里）只认 `lastMatchEndAt + 15 分钟`，
//      24 小时窗口根本没参与判定。
//   结果：单人深潜房在对局结束后 15 分钟内被回收，重启后自然「保存的单人房间没有了」。
//
// 2026-12-13 维护者：**已经结束的对局不再保存 24 小时**，只有活着的对局 / 留下续玩检查点的房才保存。
// 修法：`server/soloHold.js` 的 `savedRunHoldOf` —— 不要求 match，但要求 `savedCheckpoint`，
//   `Lobby.savedRunHold` 包一层，`hasLiveHuman` 与 `sweepOldRooms` 都问它。
import test from 'node:test';
import assert from 'node:assert/strict';

import { Lobby } from '../../server/lobby.js';
import { savedRunHoldOf, soloHoldOf } from '../../server/soloHold.js';

const HOUR = 3_600_000;

/** 一个刚打完一局的单人深潜房：match 已置空，座位还在、只是没人连着。 */
function finishedSoloRoom(now, { leftHoursAgo = 1, leftReason = null, variant = 'deepecho', seats } = {}) {
  return {
    code: 'WKMN',
    mode: 'coop',
    variant,
    match: null,                       // ★ 关键：对局结束了
    // ★ 2026-12-10：这一间打到过 44 层（hasLiveHuman / 24 小时窗口只认真的开过局的深潜）。
    lastSummary: { roundsPassed: 44 },
    // ★ 2026-12-13：正常结束的局不再保存；这个 fixture 代表崩溃 / 重启打断、留下续玩检查点的存档房。
    savedCheckpoint: { id: 'cp_WKMN', round: 44 },
    createdAt: now - leftHoursAgo * HOUR,
    lastMatchEndAt: now - leftHoursAgo * HOUR,
    lastHumanLeftAt: leftHoursAgo > 0 ? now - leftHoursAgo * HOUR : 0,
    seats: seats || [{
      seat: 0, playerId: 'p_12', name: '12', isBot: false,
      left: true, connected: false,
      ...(leftReason ? { leftReason } : {}),
    }, null, null, null],
    spectators: [],
    activeHumans() { return this.seats.filter((s) => s && !s.isBot && !s.left); },
  };
}

function makeLobby(now) {
  const lobby = Object.create(Lobby.prototype);
  lobby.rooms = new Map();
  lobby.registry = { byId: () => null };
  lobby.now = () => now;
  lobby.disposeHold = false;
  lobby.restoreHold = null;
  lobby.log = { info() {}, warn() {}, error() {} };
  return lobby;
}

function sweep(lobby) {
  const disposed = [];
  lobby.disposeRoom = (r, why) => { disposed.push({ code: r.code, why }); };
  lobby.sweepOldRooms();
  return disposed;
}

test('★ 2026-12-13：正常结束、没有续玩检查点的房不再保存 24 小时', () => {
  const now = Date.now();
  const room = finishedSoloRoom(now);
  room.savedCheckpoint = null;
  assert.equal(savedRunHoldOf(room, undefined, now), null, '正常结算的房不再进 24 小时窗口');
  assert.equal(makeLobby(now).hasLiveHuman(room), false, '也不能再靠窗口判成「有人」');
});

test('前提：soloHoldOf 在对局结束后返回 null（这是问题的起点）', () => {
  const now = Date.now();
  const room = finishedSoloRoom(now);
  assert.equal(soloHoldOf(room, () => null, undefined, now), null, '对局已结束 → 旧判据失效');
});

// ★ 2026-12-10（维护者：「保存并退出」在「确认本局信息」界面就能点，点完大厅没有恢复对局、再建房又被挡）：
//   备战阶段（一层都没打）的房在旧版会被算出 24 小时保存 —— 那是个假存档，房间本身也没有任何进度。
test('没开过第一回合的深潜房不算保存（备战阶段不产生假 hold）', () => {
  const now = Date.now();
  const brief = finishedSoloRoom(now);
  brief.lastSummary = null;
  brief.savedCheckpoint = null;
  assert.equal(savedRunHoldOf(brief, undefined, now), null, '一层都没打 → 没有 24 小时保存');
  assert.equal(makeLobby(now).hasLiveHuman(brief), false, '也不该靠窗口判成「有人」');
});

test('对局结束后 1 小时：单人深潜房仍算「有人」，不能被判空', () => {
  const now = Date.now();
  const lobby = makeLobby(now);
  assert.equal(lobby.hasLiveHuman(finishedSoloRoom(now)), true, '24 小时窗口内必须保留（重启后靠它读档）');
});

test('sweepOldRooms 认这条窗口：窗口内一定跳过，不看 15 分钟 TTL', () => {
  const now = Date.now();
  const lobby = makeLobby(now);
  // ⚠ 生产配置 `data/room-ttl.json` 现在是 `enabled:false`，`sweepOldRooms` 的**普通房间分支**
  //   整段会被 `ttlOff` 跳过 —— 所以「房间没被删」这个结果就算把修复撤掉也一样成立。
  //   这里改为**直接证明调用顺序**：只要 savedRunHold 说有窗口，就必须在走到 TTL 之前 continue。
  let asked = 0;
  lobby.savedRunHold = () => { asked += 1; return { until: now + HOUR, leftMs: HOUR, name: '12', playerId: 'p_12' }; };
  const room = finishedSoloRoom(now, { leftHoursAgo: 30 });   // 即使已经「很老」
  room.ttlMs = 1;
  lobby.rooms.set(room.code, room);
  const disposed = sweep(lobby);
  assert.equal(asked, 1, 'sweepOldRooms 必须问过窗口判据');
  assert.deepEqual(disposed, [], '窗口内必须保留：不能因为 15 分钟 TTL 被删');
});

test('窗口过期后不再保留（savedRunHold 返回 null 就走常规回收）', () => {
  const now = Date.now();
  const lobby = makeLobby(now);
  assert.equal(lobby.savedRunHold(finishedSoloRoom(now, { leftHoursAgo: 25 }), now), null, '25 小时前 → 窗口已过');
  assert.equal(sweep(lobby).length, 0, '自动解散开关关着时不主动删（与本次修复无关）');
});

test('savedRunHoldOf：只有深潜房 + 单个真人 + 非主动放弃 才成立', () => {
  const now = Date.now();
  const ok = finishedSoloRoom(now);
  assert.ok(savedRunHoldOf(ok, undefined, now), '保存中的单人深潜房');
  assert.equal(savedRunHoldOf({ ...ok, variant: null }, undefined, now), null, '普通房不算（维护者：仅限深渊回响）');
  assert.equal(savedRunHoldOf({ ...ok, seats: [] }, undefined, now), null, '没有真人座位不算');
  assert.equal(savedRunHoldOf(finishedSoloRoom(now, { leftReason: 'switch' }), undefined, now), null,
    '换房 = 放弃，不算保存');
  assert.equal(savedRunHoldOf(finishedSoloRoom(now, { leftReason: 'left' }), undefined, now), null,
    '自己点离开 = 放弃，不算保存');
  assert.equal(savedRunHoldOf(finishedSoloRoom(now, { leftHoursAgo: 25 }), undefined, now), null, '超过 24 小时窗口');
  assert.ok(savedRunHoldOf(finishedSoloRoom(now, { leftHoursAgo: 23 }), undefined, now), '窗口内（23 小时）仍然成立');
  // 多人房不算「保存单人房」
  const duo = finishedSoloRoom(now, {
    seats: [
      { seat: 0, playerId: 'p_12', name: '12', isBot: false, left: true, connected: false },
      { seat: 1, playerId: 'p_x', name: '秦时墨', isBot: false, left: true, connected: false },
    ],
  });
  assert.equal(savedRunHoldOf(duo, undefined, now), null, '多人深潜房没有保存窗口');
});

test('离场原因：系统移出（掉线/被踢/挂机）仍算保存，只有自己放弃才不算', () => {
  const now = Date.now();
  for (const why of ['afk', 'kicked', 'expired', 'timeout', null]) {
    assert.ok(savedRunHoldOf(finishedSoloRoom(now, { leftReason: why }), undefined, now), `leftReason=${why} 应算保存`);
  }
  for (const why of ['left', 'switch']) {
    assert.equal(savedRunHoldOf(finishedSoloRoom(now, { leftReason: why }), undefined, now), null, `leftReason=${why} 不算保存`);
  }
});
