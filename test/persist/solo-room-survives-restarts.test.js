// test/persist/solo-room-survives-restarts.test.js —— 重启后的「保存中的单人深潜房」不能被误删
// （维护者 2026-12-01：「确保重启后的保存房间不会被误删或者其他方式销毁」）。
//
// 房间被销毁只有一个出口：`disposeRoom`。这里逐条压测**重启之后**最容易被误判的几种情形，
// 每一种都必须让 `hasLiveHuman()` 说「还有人（在保存窗口里）」：
//
//   ① 重启后会话全丢（registry 是内存的），座位被标成 left、activeHumans 为空；
//   ② 对局被打断（onMatchEnd 把 room.match 置空，但留下了续玩检查点）；
//   ③ 反序列化出来的房间（roomFrom / fallbackRoom），字段是读档重建的；
//   ④ 多次重启期间窗口一直有效，不能被每轮重启往后推或提前砍掉。
//
// 判据必须与**存档 / 控制台**用的是同一套（server/soloHold.js），否则界面上写「已保存 · 剩 23 小时」
// 而服务端已经把它当空房扫掉 —— 这正是 MMKN / WKMN 那几次事故的形态。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { Lobby } from '../../server/lobby.js';
import { SessionRegistry } from '../../server/net.js';
import { savedRunHoldOf, soloHoldOf } from '../../server/soloHold.js';
import { snapshotLobby, restoreLobby } from '../../server/persist/lobbyState.js';
import { DATA } from '../match/harness.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const HOUR = 3600_000;
const T0 = 1_796_000_000_000;      // 玩家掉线的那一刻（固定，便于断言窗口不被挪动）

/** 建一间单人深潜房并让它处于「保存中」。 */
function savedSoloRoom(now) {
  const registry = new SessionRegistry();
  const lobby = new Lobby({ registry, MatchClass: class {}, getData: () => DATA, log: quiet, now: () => now });
  const host = { playerId: 'p_solo', name: '12', connected: true, roomCode: null, ws: null, guest: false, accountId: 'acc_s', adminId: true };
  const made = lobby.create(host, { mode: 'coop', difficulty: 'ABYSS', variant: 'deepecho' });
  assert.equal(made.ok, true, `建深潜房要成功：${JSON.stringify(made)}`);
  const room = lobby.roomOf(host);
  assert.equal(room.variant, 'deepecho');
  // 玩家离线 → 保存中
  const seat = room.seats.find((s) => s && !s.isBot);
  seat.connected = false;
  seat.disconnectedAt = T0;
  room.lastHumanLeftAt = T0;
  // ★ 2026-12-10：24 小时保存只认可**真的开过第一回合**的深潜（真实服务端在第一帧 m.public 置
  //   `runStarted`；这里没有对局，直接标上 —— 它本来就是「玩到一半掉线」的房）。
  room.runStarted = true;
  // ★ 2026-12-13：正常结束的局不再保存；这里代表崩溃 / 重启打断、留下续玩检查点的存档房。
  room.savedCheckpoint = { id: 'cp_' + room.code, round: 1 };
  return { lobby, registry, room, seat };
}

test('① 重启后会话全丢、activeHumans 为空：房间仍在保存窗口里', () => {
  const now = T0 + HOUR;
  const { room } = savedSoloRoom(T0);
  // 模拟重启：座位被标 left、没有会话
  room.seats.forEach((s) => { if (s && !s.isBot) s.left = true; });
  room.lastHumanLeftAt = T0;

  const hold = savedRunHoldOf(room, undefined, now);
  assert.ok(hold, '座位离场但窗口没到，必须仍然算出保存窗口');
  assert.equal(hold.until, T0 + 24 * HOUR, '窗口终点 = 断线时刻 + 24 小时');
});

test('② 对局已结束（room.match 为空）：保存窗口依然成立', () => {
  const now = T0 + HOUR;
  const { lobby, room } = savedSoloRoom(T0);
  room.match = null;                       // onMatchEnd 之后
  room.matchCtx = null;
  lobby.now = () => now;
  assert.equal(lobby.hasLiveHuman(room), true,
    '对局结束不代表房间可以删 —— 玩家还有 23 小时可以回来读档');
});

test('③ 读档重建出来的房间（roomFrom）：窗口不丢', () => {
  const now = T0 + HOUR;
  const { registry, lobby, room } = savedSoloRoom(T0);
  room.match = null;
  const doc = snapshotLobby({ registry, lobby, matchRef: () => null, now, kind: 'local' });
  assert.ok(doc.rooms.some((r) => r.code === room.code), '存档里要有这间房');

  // 重启：新的 Lobby + registry
  const registry2 = new SessionRegistry();
  const lobby2 = new Lobby({ registry: registry2, MatchClass: class {}, getData: () => DATA, log: quiet, now: () => now });
  const out = restoreLobby({ doc, registry: registry2, lobby: lobby2, now, log: quiet });
  assert.equal(out.ok, true);
  const back = lobby2.rooms.get(room.code);
  assert.ok(back, '房间必须被重建出来');
  assert.equal(lobby2.hasLiveHuman(back), true, '重建出来的保存房不能被判成空房');
});

test('④ 连续多次重启：窗口终点始终是「断线时刻 + 24 小时」，不会被推后也不会被提前', () => {
  const { registry, lobby, room } = savedSoloRoom(T0);
  room.match = null;
  let doc = snapshotLobby({ registry, lobby, matchRef: () => null, now: T0 + HOUR, kind: 'local' });

  for (let restart = 1; restart <= 5; restart++) {
    const at = T0 + restart * HOUR;          // 每小时重启一次
    const registry2 = new SessionRegistry();
    const lobby2 = new Lobby({ registry: registry2, MatchClass: class {}, getData: () => DATA, log: quiet, now: () => at });
    const out = restoreLobby({ doc, registry: registry2, lobby: lobby2, now: at, log: quiet });
    assert.equal(out.ok, true);
    const back = lobby2.rooms.get(room.code);
    assert.ok(back, `第 ${restart} 次重启后房间必须还在`);

    const hold = savedRunHoldOf(back, undefined, at);
    assert.ok(hold, `第 ${restart} 次重启（+${restart} 小时）仍在窗口里`);
    assert.equal(hold.until, T0 + 24 * HOUR,
      `第 ${restart} 次重启不能改变窗口终点（否则多重启就能无限续命或者提前作废）`);

    // 下一轮存档基于这一轮恢复出来的房间
    doc = snapshotLobby({ registry: registry2, lobby: lobby2, matchRef: () => null, now: at, kind: 'local' });
  }
});

test('窗口到点之后必须能被回收（不能变成永久僵尸房）', () => {
  const { room } = savedSoloRoom(T0);
  room.match = null;
  const after = T0 + 24 * HOUR + 60_000;
  assert.equal(savedRunHoldOf(room, undefined, after), null,
    '超过 24 小时就该判「没有保存」，交给常规 TTL 回收');
});

test('自己放弃的座位不算保存（该收的房照常收）', () => {
  const { room, seat } = savedSoloRoom(T0);
  room.match = null;
  seat.left = true;
  seat.leftReason = 'switch';              // 自己换房 / 放弃
  assert.equal(savedRunHoldOf(room, undefined, T0 + HOUR), null,
    '玩家自己放弃的座不能再挂 24 小时');
});

test('★ 端到端：真正跑 sweepOldRooms，保存中的房间必须还在（这是删除的唯一入口）', () => {
  // ★ 前面几条测的是 savedRunHoldOf 这个函数本身；**这条才测「房间会不会真的被扫掉」**。
  //   第一次写这组用例时只测了函数，把 lobby 里的保护整段摘掉测试居然还是绿的 ——
  //   那是测试写得不够，不是代码没问题。这里直接跑 sweepOldRooms()，看 rooms 里还在不在。
  const now = T0 + HOUR;
  const { lobby, room } = savedSoloRoom(T0);
  room.match = null;                       // 最常见形态：对局结束后进入保存
  lobby.now = () => now;

  assert.ok(lobby.rooms.has(room.code), '前提：房间此刻在列表里');
  lobby.sweepOldRooms();
  assert.equal(lobby.rooms.has(room.code), true,
    '保存窗口内的单人深潜房绝不能被 sweepOldRooms 扫掉（这是 MMKN / WKMN 事故的形态）');
  assert.equal(room.disposed, false, '不能被标记为已销毁');
});

test('★ 端到端：重启读档后跑 sweepOldRooms，房间依然在', () => {
  const { registry, lobby, room } = savedSoloRoom(T0);
  room.match = null;
  const doc = snapshotLobby({ registry, lobby, matchRef: () => null, now: T0 + HOUR, kind: 'local' });

  const at = T0 + 2 * HOUR;
  const registry2 = new SessionRegistry();
  const lobby2 = new Lobby({ registry: registry2, MatchClass: class {}, getData: () => DATA, log: quiet, now: () => at });
  restoreLobby({ doc, registry: registry2, lobby: lobby2, now: at, log: quiet });
  const back = lobby2.rooms.get(room.code);
  assert.ok(back, '重启后房间必须重建出来');

  lobby2.sweepOldRooms();
  assert.equal(lobby2.rooms.has(room.code), true, '重启后紧接一次扫描也不能删掉它');
});

test('★ 端到端：对局还在跑的重启房间，扫描也不删', () => {
  const now = T0 + HOUR;
  const { lobby, room } = savedSoloRoom(T0);
  room.match = { hosted: true };           // 对局恢复回来了
  room.matchCtx = { live: true };
  lobby.now = () => now;
  lobby.sweepOldRooms();
  assert.equal(lobby.rooms.has(room.code), true, '有对局的房间更不该被扫掉');
});

test('★ 窗口过期后**判据**不再保护它（不会变成永久僵尸房）', () => {
  // 反向验证：把保护做成「永不失效」也是 bug。
  // 注意：真实的 sweepOldRooms 还受 `data/room-ttl.json` 的 `enabled` 开关管
  // （本服目前是 `enabled:false` = 不因超时自动解散任何房间，这是维护者的选择），
  // 所以这里验证**判据层**：窗口过了 savedRunHoldOf / hasLiveHuman 都必须说「没有」，
  // 交给上层决定要不要收。否则保存房会永远占着座位、永远显示「保存中」。
  const at = T0 + 24 * HOUR + 3 * HOUR;
  const { lobby, room } = savedSoloRoom(T0);
  room.match = null;
  assert.equal(savedRunHoldOf(room, undefined, at), null, '窗口过了，保存判据必须失效');
  lobby.now = () => at;
  assert.equal(lobby.hasLiveHuman(room), false, 'hasLiveHuman 也必须说「没人了」');
});

test('★ 窗口到期即回收：保存房被收掉，且**不影响其他房间**', () => {
  // 维护者 2026-12-01：「窗口到期就自动收掉保存房」而不影响其他房间。
  // ⚠ `data/room-ttl.json` 是 enabled:false（本服故意不自动解散任何房间），
  //   所以这条规则必须**绕开那个开关**，只对「单人深潜 + 窗口已过」生效。
  const at = T0 + 24 * HOUR + HOUR;
  const { lobby, room } = savedSoloRoom(T0);
  room.match = null;

  // 再造一间普通房和一个正在玩的深潜房当对照
  const other = { ...lobby.rooms.get(room.code), code: 'OTHER', variant: null, disposed: false, seats: [{ playerId: 'p2', isBot: false, connected: false, left: false }] };
  lobby.rooms.set('OTHER', other);
  const playing = { ...lobby.rooms.get(room.code), code: 'PLAY', disposed: false, seats: [{ playerId: 'p3', isBot: false, connected: true, left: false, disconnectedAt: T0 }] };
  lobby.rooms.set('PLAY', playing);

  lobby.now = () => at;
  lobby.sweepOldRooms();

  assert.equal(lobby.rooms.has(room.code), false, '窗口已过的保存房必须被回收');
  assert.equal(other.disposed, false, '普通房间不能被这条规则波及');
  assert.equal(playing.disposed, false, '正在玩的深潜房不能被回收');
});

test('窗口还没到的保存房不会被这条规则提前收', () => {
  const at = T0 + HOUR;                       // 才过 1 小时
  const { lobby, room } = savedSoloRoom(T0);
  room.match = null;
  lobby.now = () => at;
  lobby.sweepOldRooms();
  assert.equal(lobby.rooms.has(room.code), true, '窗口内的保存房必须留着');
});

test('判据与存档 / 控制台是同一个函数（不会一边说保存一边被删）', () => {
  const src = readFileSync(new URL('../../server/lobby.js', import.meta.url), 'utf8');
  // hasLiveHuman 必须用 savedRunHold —— 取到「下一个方法定义」为止，别被函数变长截断
  const i = src.indexOf('hasLiveHuman(room) {');
  assert.ok(i > 0, '要能找到 hasLiveHuman');
  const nextMethod = src.indexOf('\n  savingSoloRoom(room)', i);
  const body = src.slice(i, nextMethod > i ? nextMethod : i + 4000);
  assert.match(body, /this\.savedRunHold\(room, now\)/, 'hasLiveHuman 必须走 savedRunHold');
  // 保存中的单人深潜必须被单独摘出来（否则「离线的那个座位」会让它永远算「有人」）
  assert.match(body, /const saving = this\.savingSoloRoom\(room\);/, '要区分「保存中的单人深潜」');
  assert.match(body, /if \(!saving && room\.activeHumans\(\)/,
    '保存中的单人深潜不能吃 activeHumans 那一行（它的座位本来就是离线的）');
  // 持久化层也必须用同一套（soloHoldDoc）
  const state = readFileSync(new URL('../../server/persist/lobbyState.js', import.meta.url), 'utf8');
  assert.match(state, /soloHoldOf\([\s\S]{0,200}\)\s*\|\|\s*savedRunHoldOf\(/, '存档里的 soloHold 必须复用同一套判据');
});

test('sweepOldRooms 的保存窗口判定在 ttlOff 之前（开关关掉也不影响保存房）', () => {
  const src = readFileSync(new URL('../../server/lobby.js', import.meta.url), 'utf8');
  const iSaved = src.indexOf('const hold = this.savedRunHold(room, now);');
  const iTtl = src.indexOf('if (forever || ttlOff) continue;', iSaved);
  assert.ok(iSaved > 0, '要能找到保存窗口判定');
  assert.ok(iTtl > iSaved, '保存窗口必须在「ttl 开关」之前判定，否则 room-ttl.json 一关这块永远不执行');
});
