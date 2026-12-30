// 多人匹配：room.quickMatch 的**排队**语义 +「人满即开」。
//
// 本服是 30 个独立节点进程，每个 Lobby 只认识自己那批房间，所以 quickMatch 不做跨节点配对：
//   1. 先找本节点上「正在匹配 + 还缺人 + 在公开列表上」的合作房，人最多的优先（更快凑满）；
//   2. **找不到就排队等**（维护者 2026-11-02：不要替玩家开一间房让他在房间里等）——
//      返回 { queued: true, ticket, state }，前端停在「搜寻中」界面轮询 room.quickState；
//   3. 已经在一个房间里就拒绝（页面只在大厅显示这个按钮）。
// 成形由 sweepQuickQueue 负责：池（难度 + 人数 + 规则 + 模式 + 版本）里等够 capacity 个人，或者最老的一个
// 等满 MATCHMAKING_TIMEOUT_MS。成形后第一个人当房主建房、其余人加入，然后**立刻开局**
// （forceStartMatchmaking），所以玩家不用再在房间里点开始。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Lobby, MULTI_SEAT_DEFAULT } from '../../server/lobby.js';
import { SessionRegistry } from '../../server/net.js';
import { ERR } from '../../shared/constants.js';
import { experimentalRuleChanged } from '../../shared/experimental.js';
import { renderMessage } from '../../shared/i18n.js';
import { VERSIONS, DEFAULT_VERSION } from '../../shared/versions.js';

// 仓库里的 data/create-room.json 存的是「关闭建房」（公开仓库不默认开放），
// 这些用例只关心 quickMatch / 排队的逻辑，与运维开关无关，所以先忽略开关文件。
process.env.SP_GATE_IGNORE = '1';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

let seq = 0;
function player(name) {
  seq += 1;
  return { playerId: `p_${seq}`, accountId: `acc_${seq}`, name, connected: true, ws: null };
}

function makeLobby() {
  return new Lobby({ registry: new SessionRegistry(), log: silent });
}

/** 一间合作房（capacity 默认 4，本服合作房的下限）。 */
function coopRoom(lobby, capacity = 4, extra = {}) {
  const host = player('Host');
  const created = lobby.create(host, {
    mode: 'coop', difficulty: 'NORMAL',
    experimental: { revivalEnabled: false, disableSharedPool: false, playerCapacity: capacity, ...extra },
  });
  assert.deepEqual(created, { ok: true }, '建房成功');
  return { host, room: lobby.roomOf(host) };
}

// -------------------------------------------------- 没人可加入：排队，不开房

test('没人匹配时：进队列等着，不给玩家开房', () => {
  const lobby = makeLobby();
  const solo = player('Solo');
  const res = lobby.quickMatch(solo, {});
  assert.equal(res.ok, true, 'quickMatch 成功');
  assert.equal(res.reply.queued, true, '是排队，不是建房');
  assert.equal(typeof res.reply.ticket, 'string', '给了票据号');
  assert.equal(res.reply.state.state, 'queued');
  assert.equal(lobby.roomOf(solo), null, '★ 没有给玩家开房间');
  assert.equal(lobby.rooms.size, 0, '★ 一间房都没建');
});

test('排队状态里有位置、等待人数、还差几人', () => {
  const lobby = makeLobby();
  const a = player('A');
  lobby.quickMatch(a, { difficulty: 'HARD' });
  const res = lobby.quickMatch(player('B'), { difficulty: 'HARD' });
  assert.equal(res.reply.state.waiting, 2, '两个人都在这个池里');
  assert.equal(res.reply.state.position, 2, 'B 排第二');
  assert.equal(res.reply.state.need, 2, '4 人房还差 2 人');
  assert.equal(res.reply.state.difficulty, 'HARD');
});

test('指定难度时按难度排队', () => {
  const lobby = makeLobby();
  const res = lobby.quickMatch(player('Solo'), { difficulty: 'HARD' });
  assert.equal(res.reply.state.difficulty, 'HARD');
  assert.equal(lobby.rooms.size, 0);
});

test('已经有房间：拒绝（页面只在大厅显示这个按钮）', () => {
  const lobby = makeLobby();
  const { host } = coopRoom(lobby, 4);
  const res = lobby.quickMatch(host, {});
  assert.equal(res.error, ERR.SESSION_IN_USE, '已经在房间里');
});

test('游客：明确拒绝，而且要给得出原因', () => {
  const lobby = makeLobby();
  // 真游客 = session.guest 为真。这种会话重试也没用，直接说清楚要登录。
  const guest = { guest: true, playerId: '', accountId: '', name: 'Guest', connected: true, ws: null };
  const res = lobby.quickMatch(guest, {});
  assert.equal(res.error, ERR.BAD_MSG, '游客不能排队');
  assert.match(renderMessage(res.detail), /游客/, 'BAD_MSG 的通用文案是「无效的请求」，detail 必须说清是游客');
});

test('身份还没送到：回 IDENTITY_PENDING，而不是当成游客', () => {
  const lobby = makeLobby();
  // 刷新后立刻点「多人匹配」：客户端认为已登录，accountToken 却还没送到服务端。
  // 口径与 join() 一致（server/lobby.js 的 join 里也是这么分的）：
  // 不是 guest、只是暂时没有 accountId → 让客户端等身份到了再试一次。
  const pending = { guest: false, playerId: 'p_1', accountId: '', name: 'P', connected: true, ws: null };
  const res = lobby.quickMatch(pending, {});
  assert.equal(res.error, ERR.IDENTITY_PENDING, '身份在途不能报成游客');
});

// -------------------------------------------------- 有可加入的房间：直接进

test('有房间正在等人：直接塞进去，不排队', () => {
  const lobby = makeLobby();
  const { host, room } = coopRoom(lobby, 4);
  assert.deepEqual(lobby.setListed(host, { listed: true }), { ok: true });
  assert.deepEqual(lobby.matchmaking(host, { on: true }), { ok: true }, '房主开始匹配');

  const before = lobby.rooms.size;
  const other = player('Other');
  const res = lobby.quickMatch(other, {});
  assert.equal(res.reply.joined, true, '是加入，不是排队');
  assert.equal(res.reply.code, room.code, '进的就是那间房');
  assert.equal(lobby.rooms.size, before, '没有多开房间');
  assert.equal(lobby.roomOf(other), room, '座位落在了那间房里');
  assert.equal(room.activeHumans().length, 2, '房间现在两个人');
});

test('匹配中的房间人最多者优先（更快凑满开局）', () => {
  const lobby = makeLobby();
  const a = coopRoom(lobby, 4);
  lobby.setListed(a.host, { listed: true });
  lobby.matchmaking(a.host, { on: true });

  const b = coopRoom(lobby, 4);
  lobby.setListed(b.host, { listed: true });
  lobby.matchmaking(b.host, { on: true });
  const bGuest = player('BGuest');
  assert.deepEqual(lobby.join(bGuest, { code: b.room.code }), { ok: true });

  const third = player('Third');
  const res = lobby.quickMatch(third, {});
  assert.equal(res.reply.joined, true);
  assert.equal(res.reply.code, b.room.code, '优先进入人多的那间');
});

test('没有在匹配的房间时不会去挤一个普通房', () => {
  const lobby = makeLobby();
  const { room } = coopRoom(lobby, 4);
  const other = player('Other');
  const res = lobby.quickMatch(other, {});
  assert.equal(res.reply.joined, undefined, '没有进那间普通房');
  assert.equal(res.reply.queued, true, '而是排队');
  assert.equal(lobby.roomOf(other), null);
  assert.equal(room.activeHumans().length, 1, '普通房里还是只有房主');
});

// -------------------------------------------------- 队列成形

test('凑够人数就成形：建房 + 立刻开局，不用房主点开始', () => {
  const lobby = makeLobby();
  const players = [player('A'), player('B'), player('C'), player('D')];
  for (const p of players) lobby.quickMatch(p, { difficulty: 'NORMAL' });
  assert.equal(lobby.rooms.size, 0, '还没凑够之前一间房都没有');
  lobby.sweepQuickQueue();
  assert.equal(lobby.rooms.size, 1, '凑够 4 人后建了一间房');
  for (const p of players) {
    const room = lobby.roomOf(p);
    assert.ok(room, '每个人都在同一间房里');
    assert.equal(room.code, lobby.rooms.keys().next().value);
  }
  const room = lobby.roomOf(players[0]);
  assert.ok(room.match, '★ 直接开局了，不需要房主再点开始');
});

test('票据在成形后能查到房间码（前端靠它跳进对局）', () => {
  const lobby = makeLobby();
  const players = [player('A'), player('B'), player('C'), player('D')];
  const tickets = players.map((p) => lobby.quickMatch(p, { difficulty: 'NORMAL' }).reply.ticket);
  lobby.sweepQuickQueue();
  const room = lobby.roomOf(players[0]);
  const st = lobby.quickState(players[0], { ticket: tickets[0] });
  assert.equal(st.ok, true);
  assert.equal(st.reply.state, 'matched');
  assert.equal(st.reply.code, room.code, '拿到房间码');
});

test('等满超时也成形（只有 1 个人时也不会无限等）', () => {
  const lobby = makeLobby();
  const solo = player('Solo');
  lobby.quickMatch(solo, { difficulty: 'NORMAL' });
  // 把排队时间推到超时之前：还不该成形
  lobby.sweepQuickQueue();
  assert.equal(lobby.rooms.size, 0, '刚排队，不成形');
  // 手动把 createdAt 推到很久以前
  const entry = [...lobby.quickQueue.values()][0];
  entry.createdAt = Date.now() - 3 * 60 * 1000;
  lobby.sweepQuickQueue();
  assert.equal(lobby.rooms.size, 1, '超时后成形');
});

test('取消匹配：票据从队列里拿掉', () => {
  const lobby = makeLobby();
  const solo = player('Solo');
  const res = lobby.quickMatch(solo, {});
  const ticket = res.reply.ticket;
  assert.equal(lobby.quickLeave(solo, { ticket }).reply.state, 'left');
  assert.equal(lobby.quickQueue.size, 0, '队列里没有他了');
  lobby.sweepQuickQueue();
  assert.equal(lobby.rooms.size, 0, '取消后不会给他建房');
});

test('别人的票据查不到（不能拿别人的 ticket 偷状态）', () => {
  const lobby = makeLobby();
  const a = player('A');
  const b = player('B');
  const ticket = lobby.quickMatch(a, {}).reply.ticket;
  assert.ok(lobby.quickState(b, { ticket }).error, '查不到别人的票据');
  assert.ok(lobby.quickLeave(b, { ticket }).error, '撤不掉别人的票据');
});

// -------------------------------------------------- 人数 / 规则范围

test('规则默认只找标准房：4 人房带 playerCapacity 不算「改过规则」', () => {
  const lobby = makeLobby();
  const { host, room } = coopRoom(lobby, 4);
  assert.equal(experimentalRuleChanged(room.experimental), false, '4 人房只带 playerCapacity，规则没动');
  lobby.setListed(host, { listed: true });
  lobby.matchmaking(host, { on: true });
  const res = lobby.quickMatch(player('Other'), { rules: 'standard' });
  assert.equal(res.reply.joined, true, '标准规则能找到这间房');
  assert.equal(res.reply.code, room.code);
});

test('人数要 four 时不进 8 人房', () => {
  const lobby = makeLobby();
  const { host, room } = coopRoom(lobby, 8);
  assert.equal(room.capacity, 8);
  lobby.setListed(host, { listed: true });
  lobby.matchmaking(host, { on: true });
  const res = lobby.quickMatch(player('Other'), { seats: 'four' });
  assert.equal(res.reply.joined, undefined, '8 人房不算 4 人同盟');
  assert.equal(res.reply.queued, true);
  assert.notEqual(res.reply.code, room.code);
});

test('人数要 multi 时进 8 人房', () => {
  const lobby = makeLobby();
  const { host, room } = coopRoom(lobby, 8);
  lobby.setListed(host, { listed: true });
  lobby.matchmaking(host, { on: true });
  const res = lobby.quickMatch(player('Other'), { seats: 'multi' });
  assert.equal(res.reply.joined, true);
  assert.equal(res.reply.code, room.code);
});

test('多人同盟排队时的容量是 MULTI_SEAT_DEFAULT', () => {
  const lobby = makeLobby();
  const res = lobby.quickMatch(player('Solo'), { seats: 'multi' });
  assert.equal(res.reply.state.capacity, MULTI_SEAT_DEFAULT, '多人池按 MULTI_SEAT_DEFAULT 人算');
});

test('seats: both 两种房都能进，但优先人多的那间', () => {
  const lobby = makeLobby();
  const four = coopRoom(lobby, 4);
  lobby.setListed(four.host, { listed: true });
  lobby.matchmaking(four.host, { on: true });
  const multi = coopRoom(lobby, 8);
  lobby.setListed(multi.host, { listed: true });
  lobby.matchmaking(multi.host, { on: true });
  lobby.join(player('MGuest'), { code: multi.room.code });

  const res = lobby.quickMatch(player('Third'), { seats: 'both' });
  assert.equal(res.reply.joined, true);
  assert.equal(res.reply.code, multi.room.code, '人多的 8 人房优先');
});

// -------------------------------------------------- 人满即开（房间侧，与排队无关）

test('人满即开：四个真人坐满 4 人房，扫描时直接开局', () => {
  const lobby = makeLobby();
  const { host, room } = coopRoom(lobby, 4);
  lobby.setListed(host, { listed: true });
  lobby.matchmaking(host, { on: true });
  for (const name of ['B', 'C', 'D']) lobby.join(player(name), { code: room.code });
  assert.equal(room.activeHumans().length, 4, '四个真人');
  lobby.sweepOldRooms();
  assert.ok(room.match, '满员即开局');
});

test('人满但只有一个真人（AI 占座）不算匹配到：不开局', () => {
  const lobby = makeLobby();
  const { host, room } = coopRoom(lobby, 4);
  lobby.setListed(host, { listed: true });
  lobby.matchmaking(host, { on: true });
  for (let i = 0; i < 3; i += 1) lobby.addBot(host, {});
  assert.equal(room.freeSeat(), -1, '座位被 AI 占满');
  lobby.sweepOldRooms();
  assert.equal(room.match, null, '只有一个真人，不算匹配到人');
});

test('匹配中的房间不会被解散计时扫走', () => {
  const lobby = makeLobby();
  const { host, room } = coopRoom(lobby, 4);
  lobby.setListed(host, { listed: true });
  lobby.matchmaking(host, { on: true });
  room.createdAt = 0;
  lobby.sweepOldRooms();
  assert.equal(room.disposed, false, '匹配中的房间保留');
});

// -------------------------------------------------- 版本是匹配池的一维（0.4.2 第三期下半） ----------------------------------

const V31 = 'act3autochess@V3_1';
const V311 = 'act3autochess@V3_1_1';

/** A match class for the version rooms of these tests (the lobby runs it in place; no version host here). */
class FakeMatch {
  constructor(opts) { this.opts = opts; }
  start() {}
  dispose() {}
}

/** A lobby offering 第二期下半 / 第三期上 / 第三期下半, with the data calls a quick match needs. */
function versionLobby() {
  const ids = ['act2autochess', V31, V311];
  const cs = (id) => (id === 'act2autochess' ? 'a0' : id === V31 ? 'e1' : 'f1').repeat(32);
  const versions = {
    ids,
    defaultId: 'act2autochess',
    nonDefault: [V31, V311],
    isEnabled: (id) => ids.includes(id),
    available: () => true,
    content: (id) => (!ids.includes(id) ? null : Object.freeze({
      cs: cs(id), vanilla: true, ...(id === 'act2autochess' ? {} : { version: id }), plugins: Object.freeze([]),
    })),
    data: () => ({}),
    offered: () => ['NORMAL', 'HARD', 'ABYSS'],
    modesOf: () => [],
    laddered: () => false,
  };
  return new Lobby({ registry: new SessionRegistry(), log: silent, versions, MatchClass: FakeMatch });
}

test('版本是匹配池的一维：第三期下与第三期上各自成局，不会凑进同一间房', () => {
  const lobby = versionLobby();
  const q311 = ['A', 'B', 'C', 'D'].map((n) => lobby.quickMatch(player(n), { difficulty: 'NORMAL', version: V311 }));
  const q31 = ['E', 'F', 'G', 'H'].map((n) => lobby.quickMatch(player(n), { difficulty: 'NORMAL', version: V31 }));
  assert.equal(q311[3].reply.state.waiting, 4, '第三期下的池只有 4 人');
  assert.equal(q31[3].reply.state.waiting, 4, '第三期上的池只有 4 人（不是 8）');
  lobby.sweepQuickQueue();
  assert.equal(lobby.rooms.size, 2, '两个版本各自成局');
  assert.deepEqual([...lobby.rooms.values()].map((r) => r.version).sort(), [V31, V311].sort());
});

test('深潜匹配同样按版本分池：第三期下与第三期上不会互相凑局', () => {
  const lobby = versionLobby();
  const a = lobby.quickMatch(player('D1'), { difficulty: 'HARD', seats: 'four', rules: 'standard', variant: 'deepecho', version: V311 });
  const b = lobby.quickMatch(player('D2'), { difficulty: 'HARD', seats: 'four', rules: 'standard', variant: 'deepecho', version: V31 });
  assert.equal(a.reply.state.waiting, 1);
  assert.equal(b.reply.state.waiting, 1);
});

test('匹配房也按版本：第三期下的匹配不会把第三期上的人拉进来，同版本照常加入', () => {
  const lobby = versionLobby();
  const host = player('Host');
  assert.deepEqual(lobby.create(host, { mode: 'coop', difficulty: 'NORMAL', version: V31 }), { ok: true });
  const room = lobby.roomOf(host);
  lobby.setListed(host, { listed: true });
  lobby.matchmaking(host, { on: true });

  const other = player('Other');
  const res = lobby.quickMatch(other, { difficulty: 'NORMAL', version: V311 });
  assert.equal(res.reply.queued, true, '不同版本只排队，不进那间房');
  assert.equal(lobby.roomOf(other), null);

  const same = player('Same');
  const joined = lobby.quickMatch(same, { difficulty: 'NORMAL', version: V31 });
  assert.equal(joined.reply.joined, true);
  assert.equal(joined.reply.code, room.code, '同版本进入正在匹配的房');
});

test('公开同盟 / 公开深潜列表带房间版本：第三期下半显示第三期下半', () => {
  const lobby = versionLobby();
  const host = player('Host');
  assert.deepEqual(lobby.create(host, { mode: 'coop', difficulty: 'HARD', version: V311 }), { ok: true });
  const room = lobby.roomOf(host);
  lobby.setListed(host, { listed: true });
  let rows = lobby.roomList().reply.rooms;
  assert.equal(rows.find((r) => r.code === room.code)?.version, V311, '同盟列表行带版本');

  const echo = player('Dive');
  assert.deepEqual(lobby.create(echo, { mode: 'coop', difficulty: 'HARD', variant: 'deepecho', version: V311 }), { ok: true });
  const dive = lobby.roomOf(echo);
  lobby.setListed(echo, { listed: true });
  rows = lobby.roomList({ variant: 'deepecho' }).reply.rooms;
  const row = rows.find((r) => r.code === dive.code);
  assert.equal(row?.version, V311, '公开深潜行带版本');
  assert.equal(row?.variant, 'deepecho');
});

test('深渊回响全版本匹配池：六个正式版本的深潜队列各自成池、各自成局', () => {
  const ids = VERSIONS.map((v) => v.id);
  const hex = (i) => (10 + i).toString(16).repeat(32);
  const versions = {
    ids,
    defaultId: DEFAULT_VERSION,
    nonDefault: ids.filter((id) => id !== DEFAULT_VERSION),
    isEnabled: (id) => ids.includes(id),
    available: () => true,
    content: (id) => (!ids.includes(id) ? null : Object.freeze({
      cs: hex(ids.indexOf(id)), vanilla: true, ...(id === DEFAULT_VERSION ? {} : { version: id }), plugins: Object.freeze([]),
    })),
    data: () => ({}),
    offered: () => ['NORMAL', 'HARD', 'ABYSS'],
    modesOf: () => [],
    laddered: () => false,
  };
  const lobby = new Lobby({ registry: new SessionRegistry(), log: silent, versions, MatchClass: FakeMatch });
  for (const id of ids) {
    for (let i = 0; i < 4; i += 1) {
      const r = lobby.quickMatch(player(`${id}-${i}`), { difficulty: 'HARD', seats: 'four', rules: 'standard', variant: 'deepecho', version: id });
      assert.equal(r.ok, true, `${id} quickMatch`);
      assert.equal(r.reply.queued, true, `${id} 第 ${i + 1} 人先排队`);
      assert.equal(r.reply.state.waiting, i + 1, `${id} 的池只算同版本的人`);
    }
  }
  lobby.sweepQuickQueue();
  assert.equal(lobby.rooms.size, ids.length, '六个版本各自成局，不会互相凑人');
  const rooms = [...lobby.rooms.values()].map((r) => ({ version: r.version, variant: r.variant, mode: r.mode }));
  for (const id of ids) {
    const hit = rooms.filter((r) => r.version === id && r.variant === 'deepecho' && r.mode === 'coop');
    assert.equal(hit.length, 1, `${id} 应有一间深潜房`);
  }
});

test('深渊回响全版本匹配池：正在匹配的深潜房只接同版本的人，别的版本只排队', () => {
  const ids = VERSIONS.map((v) => v.id);
  const hex = (i) => (20 + i).toString(16).repeat(32);
  const versions = {
    ids,
    defaultId: DEFAULT_VERSION,
    nonDefault: ids.filter((id) => id !== DEFAULT_VERSION),
    isEnabled: (id) => ids.includes(id),
    available: () => true,
    content: (id) => (!ids.includes(id) ? null : Object.freeze({
      cs: hex(ids.indexOf(id)), vanilla: true, ...(id === DEFAULT_VERSION ? {} : { version: id }), plugins: Object.freeze([]),
    })),
    data: () => ({}),
    offered: () => ['NORMAL', 'HARD', 'ABYSS'],
    modesOf: () => [],
    laddered: () => false,
  };
  for (const id of ids) {
    const lobby = new Lobby({ registry: new SessionRegistry(), log: silent, versions, MatchClass: FakeMatch });
    const host = player(`Host-${id}`);
    assert.deepEqual(lobby.create(host, { mode: 'coop', difficulty: 'HARD', variant: 'deepecho', version: id }), { ok: true });
    const room = lobby.roomOf(host);
    lobby.setListed(host, { listed: true });
    lobby.matchmaking(host, { on: true });
    // 别的版本只会排队，绝不会被拉进 id 的房
    for (const otherId of ids.filter((x) => x !== id)) {
      const other = player(`Other-${id}-${otherId}`);
      const miss = lobby.quickMatch(other, { difficulty: 'HARD', seats: 'four', rules: 'standard', variant: 'deepecho', version: otherId });
      assert.equal(miss.reply.queued, true, `${id} 的房不能把 ${otherId} 的人拉进来`);
      assert.equal(lobby.roomOf(other), null);
    }
    const same = player(`Same-${id}`);
    const hit = lobby.quickMatch(same, { difficulty: 'HARD', seats: 'four', rules: 'standard', variant: 'deepecho', version: id });
    assert.equal(hit.reply.joined, true, `同版本 ${id} 可以加入正在匹配的深潜房`);
    assert.equal(hit.reply.code, room.code);
  }
});
