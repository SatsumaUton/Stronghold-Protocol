// test/persist/saved-run-create-guard.test.js —— 有存档时建房必须**先问**，不能默默把旧存档删掉
// （维护者 2026-11-30：「检查如果有存档的情况下，增加窗口提示玩家是否要返回房间，告知玩家如果创建房间
//   会把旧的房间删除等提示语和按钮」）。
//
// 现场：WKMN（玩家「12」，深度 44）—— 对局结束后房间被当成空房回收，存档 checkpoint=null。
// 即使房间活下来（本次修复之后），**建房**仍然会把它删掉：新房一建，旧房里就没人了。
// 所以要在建房这一步就问清楚：「返回存档」还是「放弃并新建」。
//
// 服务端那一半：
//   * `Lobby.savedSoloRoomOf(session)` 找出这个账号名下正在保存的单人深潜房；
//   * `create()` 默认**拒绝**（detail = `saved-run:<房号>:<剩余分钟>`），只有 `discardSaved:true` 才放行，
//     并且放行时把那间房一起收掉（否则同一账号会同时挂着两间房）。
//
// ★ 2026-12-10（维护者：「保存并退出」在「确认本局信息」界面就能点，点完大厅没有恢复对局，再建房又
//   报已有保存房间）：只有**真的开过第一回合**的深潜才算保存房（`soloHold.js` 的 `diveStarted`）。
//   备战阶段的房（确认本局信息 / 策略 / 自选编 / 敌情）没有 hold，建房时按空房直接收掉 ——
//   所以那间房既不会假装「有存档」，也不会把玩家永远挡在门外。
// ★ 2026-12-13（维护者：已经结束的对局不需要保存 24 小时，只有对局中的才需要）：
//   正常结算 / 主动放弃的房不再进入 24 小时窗口（savedRunHoldOf 只认活着的对局或续玩检查点）；
//   下面的 savedRoom 代表「崩溃 / 重启打断、留下了检查点」的存档房。
import test from 'node:test';
import assert from 'node:assert/strict';

import { Lobby } from '../../server/lobby.js';
import { savedRunHoldOf } from '../../server/soloHold.js';
import { parseSavedRunDetail } from '../../public/js/ui/diveWords.js';

const HOUR = 3_600_000;

/** 一间对局已结束、正在 24 小时窗口里的单人深潜房（打到过 44 层）。 */
function savedRoom(now, { code = 'WKMN', accountId = 1527, leftHoursAgo = 1, leftReason = null } = {}) {
  const room = {
    code,
    mode: 'coop',
    variant: 'deepecho',
    match: null,
    disposed: false,
    createdAt: now - leftHoursAgo * HOUR,
    lastMatchEndAt: now - leftHoursAgo * HOUR,
    lastHumanLeftAt: now - leftHoursAgo * HOUR,
    // ★ 2026-12-10：只有**真的开过第一回合**的深潜才有 24 小时保存（见 soloHold.js diveStarted）。
    lastSummary: { roundsPassed: 44 },
    // ★ 2026-12-13：已经结束的对局不再自动保存；这里代表「崩溃 / 重启打断、留下了续玩检查点」的存档房。
    savedCheckpoint: { id: 'cp_' + code, round: 44 },
    seats: [{
      seat: 0, playerId: 'p_12', name: '12', isBot: false, accountId,
      left: true, connected: false,
      ...(leftReason ? { leftReason } : {}),
    }, null, null, null],
    spectators: [],
    activeHumans() { return this.seats.filter((s) => s && !s.isBot && !s.left); },
  };
  return room;
}

/**
 * 备战 / 「确认本局信息」阶段的房：`room.match` 已经建好（开局那一刻就存在），玩家在这个界面
 * 误关了窗口 / 点了旧版的「保存并退出」。
 *
 * ★ 2026-12-10：它**不是**保存中的深潜房 —— 一层都没打，没有任何进度可存（见 soloHold.js diveStarted）。
 *   旧版这里会算出 24 小时 hold，于是玩家回大厅没有「恢复对局」、建房又被它挡住（本次问题的根源）。
 */
function savingBriefingRoom(now, opts = {}) {
  const room = savedRoom(now, { ...opts, leftHoursAgo: 0 });
  room.match = { phase: 'PREP' };
  room.savedCheckpoint = null;           // 备战阶段没有续玩检查点
  room.lastSummary = null;              // 一局都没打，没有结算
  room.createdAt = now - 2 * HOUR;
  room.lastMatchEndAt = 0;
  room.lastHumanLeftAt = 0;
  const seat = room.seats[0];
  seat.left = false;
  seat.connected = false;
  seat.disconnectedAt = now - 5 * 60_000;
  return room;
}

function makeLobby(now, rooms = []) {
  const lobby = Object.create(Lobby.prototype);
  lobby.rooms = new Map(rooms.map((r) => [r.code, r]));
  lobby.registry = { byId: () => null };
  lobby.now = () => now;
  lobby.disposeHold = false;
  lobby.restoreHold = null;
  lobby.log = { info() {}, warn() {}, error() {} };
  // create() 内部会用到的一点点运行时（本用例只走到那道闸之前）
  lobby.opts = { maxRooms: 100, maxRoomsPerAddr: 0 };
  lobby.testEnabled = false;
  return lobby;
}

test('parseSavedRunDetail：只认 `saved-run:<房号>:<分钟>`', () => {
  assert.deepEqual(parseSavedRunDetail('saved-run:WKMN:900'), { code: 'WKMN', minutes: 900 });
  assert.equal(parseSavedRunDetail('solo-hold:WKMN:900'), null, '两个前缀不能混');
  assert.equal(parseSavedRunDetail('saved-run:WKMN'), null);
  assert.equal(parseSavedRunDetail(null), null);
});

test('savedSoloRoomOf：按账号找到正在保存的单人深潜房', () => {
  const now = Date.now();
  const lobby = makeLobby(now, [savedRoom(now)]);
  const hit = lobby.savedSoloRoomOf({ accountId: 1527 });
  assert.ok(hit, '应当找到');
  assert.equal(hit.room.code, 'WKMN');
  assert.ok(hit.hold.until > now, '窗口还没到');
  assert.equal(lobby.savedSoloRoomOf({ accountId: 9999 }), null, '别人的账号不算');
  assert.equal(lobby.savedSoloRoomOf({ accountId: null }), null, '游客没有存档');
});

test('★ 2026-12-13：正常结束、没有续玩检查点的房不再保存 24 小时', () => {
  const now = Date.now();
  const room = savedRoom(now);
  room.savedCheckpoint = null;   // 正常结算：onMatchEnd 已经清掉检查点
  assert.equal(savedRunHoldOf(room, undefined, now), null, '没有检查点就不进 24 小时窗口');
  const lobby = makeLobby(now, [room]);
  assert.equal(lobby.savedSoloRoomOf({ accountId: 1527 }), null, '也不会挡住建房');
});

test('savedSoloRoomOf：备战 / 确认本局信息阶段的房**不算**保存房（一层都没打）', () => {
  const now = Date.now();
  const lobby = makeLobby(now, [savingBriefingRoom(now)]);
  assert.equal(lobby.savedSoloRoomOf({ accountId: 1527 }), null,
    '★ 2026-12-10：没开过第一回合就没有 24 小时保存，否则这里会留下一个挡住建房的假存档');
  assert.equal(savedRunHoldOf(savingBriefingRoom(now), undefined, now), null, '窗口判据也不认它');
});

test('建房不再被备战阶段的旧房挡住：直接收掉，不弹「返回存档」', () => {
  const now = Date.now();
  const room = savingBriefingRoom(now);
  const lobby = makeLobby(now, [room]);
  const disposed = [];
  lobby.disposeRoom = (r, why) => { disposed.push({ code: r.code, why }); };
  // 同上：stub lobby 没有完整的建房依赖，后面会失败；本用例钉的是「旧房被当成空房收掉」。
  let res;
  try { res = lobby.create({ accountId: 1527, playerId: 'p_new', adminId: true }, { mode: 'coop' }); } catch { /* 后续依赖缺失，忽略 */ }
  assert.ok(!res || !res.detail || !String(res.detail).startsWith('saved-run:'), '不能再回到「返回存档 / 放弃并新建」');
  assert.deepEqual(disposed, [{ code: 'WKMN', why: 'replaced' }], '备战阶段的单人深潜旧房直接收掉');
});

test('备战房里有人的时候（另一个标签页正在准备）仍按原样拒绝，不拆别人的房', () => {
  const now = Date.now();
  const room = savingBriefingRoom(now);
  room.seats[0].connected = true;
  const lobby = makeLobby(now, [room]);
  const disposed = [];
  lobby.disposeRoom = (r, why) => { disposed.push({ code: r.code, why }); };
  const res = lobby.create({ accountId: 1527, playerId: 'p_new', adminId: true }, { mode: 'coop' });
  assert.ok(res && res.error, '有人在准备时不能建房');
  assert.deepEqual(disposed, [], '不能拆一间还有人在线的房');
});

test('savedSoloRoomOf：窗口过了 / 自己放弃过 / 多人房都不算', () => {
  const now = Date.now();
  assert.equal(makeLobby(now, [savedRoom(now, { leftHoursAgo: 25 })]).savedSoloRoomOf({ accountId: 1527 }), null,
    '过了 24 小时窗口');
  assert.equal(makeLobby(now, [savedRoom(now, { leftReason: 'left' })]).savedSoloRoomOf({ accountId: 1527 }), null,
    '玩家自己点过离开');
  const duo = savedRoom(now);
  duo.seats[1] = { seat: 1, playerId: 'p_x', name: '秦时墨', isBot: false, accountId: 2, left: true, connected: false };
  assert.equal(makeLobby(now, [duo]).savedSoloRoomOf({ accountId: 1527 }), null, '多人房没有存档');
});

test('建房默认被拦：detail 里带房号与剩余分钟（客户端据此弹选择框）', () => {
  const now = Date.now();
  const lobby = makeLobby(now, [savedRoom(now)]);
  // adminId=true 只为了越过「后台维护开关」（生产里开关是开的，服务端第一道门就是它）。
  const res = lobby.create({ accountId: 1527, playerId: 'p_new', adminId: true }, { mode: 'coop' });
  assert.ok(res && res.error, '必须拒绝');
  const held = parseSavedRunDetail(res.detail);
  assert.ok(held, `detail 要是 saved-run 格式，实际是 ${res.detail}`);
  assert.equal(held.code, 'WKMN');
  assert.ok(held.minutes > 0 && held.minutes <= 24 * 60, '剩余分钟在窗口内');
});

test('确认放弃后放行，并且把那间房一起收掉（不留两间房）', () => {
  const now = Date.now();
  const room = savedRoom(now);
  const lobby = makeLobby(now, [room]);
  const disposed = [];
  lobby.disposeRoom = (r, why) => { disposed.push({ code: r.code, why }); };
  // create 后面会失败（这个 stub lobby 没有完整的房间依赖），但**回收旧房**这一步已经发生了 ——
  // 这正是本用例要钉的部分：只要带着 discardSaved 进来，旧存档就不会继续挂在后台。
  try { lobby.create({ accountId: 1527, playerId: 'p_new', adminId: true }, { mode: 'coop', discardSaved: true }); } catch { /* 后续依赖缺失，忽略 */ }
  assert.deepEqual(disposed.map((d) => d.code), ['WKMN'], '旧房必须被收掉');
});

test('窗口判据与 hasLiveHuman 一致：保存中的房不会因为对局结束被判空', () => {
  const now = Date.now();
  const room = savedRoom(now);
  const lobby = makeLobby(now, [room]);
  assert.ok(savedRunHoldOf(room, undefined, now), '窗口成立');
  assert.equal(lobby.hasLiveHuman(room), true, '因此房间不能判空');
});
