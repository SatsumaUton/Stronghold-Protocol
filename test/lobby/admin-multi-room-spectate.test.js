// test/lobby/admin-multi-room-spectate.test.js —— 管理员可以同时普通观战多间房（维护者 2026-12-21）。
//
// 普通玩家仍受「一个账号一间房」：create / join 本来就不对普通账号放宽，
// room.spectate 以前也用同一把尺子拦管理员 —— 于是同一管理员账号开两个标签页
// 观战两间房时，第二间必然被同节点 accountRoomConflict 或跨节点 remoteOwners 拦下。
// 现在管理员的普通观战与隐身观战一样豁免这两条账号级判定，
// 但「同一房间已有本人玩家座位」「当前会话在对局中」等逐会话判定依旧生效。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// 仓库里的 data/create-room.json 是「关闭」；这些用例要建普建房，按本服惯例在测试里打开维护门禁。
process.env.SP_GATE_IGNORE ??= '1';
import { Lobby } from '../../server/lobby.js';
import { SessionRegistry } from '../../server/net.js';
import { DATA } from '../match/harness.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const setup = () => {
  const registry = new SessionRegistry();
  const lobby = new Lobby({ registry, MatchClass: class {}, getData: () => DATA, log: quiet, now: () => 1_000_000 });
  // 会话必须进 registry：accountRoomConflict 会把 registry 里查不到的 playerId 判成「遗留席位」而顺手清掉。
  const player = (id, accountId, admin = false) => {
    const s = registry.create(id);
    Object.assign(s, {
      name: id, connected: true, roomCode: null, ws: null, guest: false,
      accountId, adminId: admin, admin: false,
    });
    return s;
  };
  const h1 = player('hostA', 'acc_a');
  const h2 = player('hostB', 'acc_b');
  assert.equal(lobby.create(h1, { mode: 'coop', difficulty: 'NORMAL' }).ok, true);
  assert.equal(lobby.create(h2, { mode: 'coop', difficulty: 'NORMAL' }).ok, true);
  return { lobby, player, a: lobby.roomOf(h1), b: lobby.roomOf(h2) };
};

test('管理员：同一账号两个标签页分别普通观战两间房，两边都成功', () => {
  const { lobby, player, a, b } = setup();
  const tab1 = player('adm1', 'acc_admin', true);
  const tab2 = player('adm2', 'acc_admin', true);
  assert.equal(lobby.spectate(tab1, { code: a.code }).ok, true);
  assert.equal(lobby.spectate(tab2, { code: b.code }).ok, true);
  assert.ok(a.spectatorOf(tab1.playerId), 'A 房要留下管理员标签页1的观战席');
  assert.ok(b.spectatorOf(tab2.playerId), 'B 房要留下管理员标签页2的观战席');
  assert.equal(tab1.roomCode, a.code);
  assert.equal(tab2.roomCode, b.code);
});

test('普通玩家：同一账号第二间房仍被 SESSION_IN_USE 拦下（规则未放宽）', () => {
  const { lobby, player, a, b } = setup();
  const tab1 = player('u1', 'acc_joiner');
  const tab2 = player('u2', 'acc_joiner');
  assert.equal(lobby.spectate(tab1, { code: a.code }).ok, true);
  const r = lobby.spectate(tab2, { code: b.code });
  assert.equal(r.ok, undefined);
  assert.equal(r.error, 'SESSION_IN_USE');
  assert.equal(b.spectators.length, 0, '第二间房不得落下观战席');
});

test('管理员：跨节点 remoteOwners 不再拦普通观战；普通玩家仍拦', () => {
  const { lobby, player, b } = setup();
  lobby.remoteOwners = new Map([['acc_admin', 'DKPB'], ['acc_joiner', 'FYAV']]);
  const admin = player('adm', 'acc_admin', true);
  const user = player('u', 'acc_joiner');
  assert.equal(lobby.spectate(admin, { code: b.code }).ok, true);
  const r = lobby.spectate(user, { code: b.code });
  assert.equal(r.error, 'BAD_MSG');
  assert.equal(r.detail?.params?.code, 'FYAV', '普通玩家仍应被 remoteOwners 拦下并报出对方房号');
});

test('管理员：目标房间已有本人的玩家座位时，不产生第二个自己', () => {
  const { lobby, player, b } = setup();
  const seated = player('adm1', 'acc_admin', true);
  assert.equal(lobby.join(seated, { code: b.code }).ok, true);
  const otherTab = player('adm2', 'acc_admin', true);
  const r = lobby.spectate(otherTab, { code: b.code });
  assert.equal(r.ok, undefined);
  assert.equal(b.spectators.length, 0, '同账号已在 B 房落座，不再挂观战席');
  assert.ok(b.seatOf(seated.playerId), '原玩家座位还在');
});

test('管理员：当前会话所在房有对局时，同一标签页切换普通观战仍要先离局', () => {
  const { lobby, player, a, b } = setup();
  const admin = player('adm', 'acc_admin', true);
  assert.equal(lobby.spectate(admin, { code: a.code }).ok, true);
  a.match = { fake: true };
  const r = lobby.spectate(admin, { code: b.code });
  assert.equal(r.error, 'ROOM_STARTED');
  assert.equal(admin.roomCode, a.code);
});

test('管理员：create / join 的多房限制照旧（豁免只针对观战）', () => {
  const { lobby, player, b } = setup();
  const tab1 = player('adm1', 'acc_admin', true);
  assert.equal(lobby.create(tab1, { mode: 'coop', difficulty: 'NORMAL' }).ok, true);
  const first = lobby.roomOf(tab1);
  // 同账号第二个标签页尝试「游玩」第二间房：仍被 SESSION_IN_USE 拦下（只有观战被放宽）。
  const tab2 = player('adm2', 'acc_admin', true);
  assert.equal(lobby.join(tab2, { code: b.code }).error, 'SESSION_IN_USE');
  assert.equal(lobby.roomOf(tab2), null, '第二标签页没有落进第二间房');
  assert.equal(lobby.roomOf(tab1), first, '第一间房不受影响');
});

test('管理员：深渊回响（coop + variant）房的普通观战同样豁免，可与普通同盟房并存', () => {
  // 深潜房是 mode:'coop' + variant:'deepecho'（不是 solo），所以与普通同盟房走同一条 spectate 路径。
  // 这条钉住「豁免对所有 coop 房间生效」，不是深潜专属。
  const registry = new SessionRegistry();
  const lobby = new Lobby({ registry, MatchClass: class {}, getData: () => DATA, log: quiet, now: () => 1_000_000 });
  const player = (id, accountId, admin = false) => {
    const s = registry.create(id);
    Object.assign(s, {
      name: id, connected: true, roomCode: null, ws: null, guest: false,
      accountId, adminId: admin, admin: false,
    });
    return s;
  };
  const echoHost = player('echoHost', 'acc_echo');
  assert.equal(lobby.create(echoHost, { mode: 'coop', difficulty: 'ABYSS', variant: 'deepecho' }).ok, true);
  const echoRoom = lobby.roomOf(echoHost);
  assert.equal(echoRoom.variant, 'deepecho');
  assert.equal(echoRoom.mode, 'coop', '深潜是 coop，普通观战席有效');
  const coopHost = player('coopHost', 'acc_coop');
  assert.equal(lobby.create(coopHost, { mode: 'coop', difficulty: 'NORMAL' }).ok, true);
  const coopRoom = lobby.roomOf(coopHost);

  const tab1 = player('adm1', 'acc_admin', true);
  const tab2 = player('adm2', 'acc_admin', true);
  assert.equal(lobby.spectate(tab1, { code: echoRoom.code }).ok, true, '管理员普通观战深潜房');
  assert.equal(lobby.spectate(tab2, { code: coopRoom.code }).ok, true, '同时普通观战普通同盟房');
  assert.ok(echoRoom.spectatorOf(tab1.playerId), '深潜房留下观战席');
  assert.ok(coopRoom.spectatorOf(tab2.playerId), '普通房留下观战席');
  assert.equal(tab1.roomCode, echoRoom.code);
  assert.equal(tab2.roomCode, coopRoom.code);
});

test('独立模拟（solo）仍无普通观战席（对管理员也一样，既有规则）', () => {
  const registry = new SessionRegistry();
  const lobby = new Lobby({ registry, MatchClass: class {}, getData: () => DATA, log: quiet, now: () => 1_000_000 });
  const host = registry.create('soloHost');
  Object.assign(host, { name: 'soloHost', connected: true, roomCode: null, ws: null, guest: false, accountId: 'acc_solo', adminId: true, admin: false });
  assert.equal(lobby.create(host, { mode: 'solo', difficulty: 'NORMAL' }).ok, true);
  const room = lobby.roomOf(host);
  const watch = registry.create('admSolo');
  Object.assign(watch, { name: 'admSolo', connected: true, roomCode: null, ws: null, guest: false, accountId: 'acc_admin', adminId: true, admin: false });
  const r = lobby.spectate(watch, { code: room.code });
  assert.equal(r.error, 'ROOM_FULL');
  assert.equal(r.detail, 'solo room', 'solo 房仍按既有规则拒绝普通观战（管理员观深潜单人局走隐身观战）');
  assert.equal(room.spectators.length, 0);
});

test('隐身观战行为不变：管理员 token 有效时长/去重口径未受影响', () => {
  const src = readFileSync(new URL('../../server/lobby.js', import.meta.url), 'utf8');
  assert.match(src, /if \(wantHidden && !verifyWatchToken\(adminToken, room\.code\)\)/, '隐身观战仍要验管理员令牌');
  assert.match(src, /if \(!wantHidden && !adminSpectateBypass\)/, '豁免只落在普通观战分支');
});
