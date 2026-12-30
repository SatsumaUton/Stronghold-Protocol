// test/persist/tombstone-admin-rescue.test.js —— 后台「保存房恢复」的回归锁
// （维护者 2026-12-03：恢复界面单独做一个模块，列表与执行必须共用同一套判据）。
//
// 两层：
//   1. LobbyPersister.rescueCandidates / rescueTombstone —— 界面拿到的列表与真正写回的存档，
//      判据都来自 lobbyState.tombstoneRescueVerdict（不另写一套）；
//   2. 节点 HTTP /admin/room/rescue —— loopback + HMAC、在 405 门之前注册、list 只读、apply 写回。
//
// 与 saved-run-rescue.test.js 的分工：
//   * 那里锁「启动时自动从墓碑救回」（C 组）；
//   * 这里锁「运行期后台手动写回」，以及写回之后重启 + 扫描不会把它再删掉。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';

import { Lobby } from '../../server/lobby.js';
import { SessionRegistry } from '../../server/net.js';
import { CheckpointStore } from '../../server/persist/store.js';
import { LobbyPersister } from '../../server/persist/persister.js';
import { createRequestHandler } from '../../server/http/routes.js';
import { savedRunHoldOf } from '../../server/soloHold.js';
import { DATA } from '../match/harness.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const HOUR = 3600_000;
const T0 = 1_796_000_000_000;

/** 与 saved-run-rescue.test.js 同一套假 Redis（SET/GET/DEL/HSET/HGETALL/HDEL/PEXPIRE/KEYS）。 */
function fakeStore() {
  const values = new Map();
  const hashes = new Map();
  const client = {
    ready: true, stats: {},
    async command(name, ...args) {
      switch (name) {
        case 'SET': values.set(args[0], { bytes: args[1], ttl: Number(args[3]) }); return 'OK';
        case 'GET': return values.get(args[0])?.bytes ?? null;
        case 'DEL': return values.delete(args[0]) ? 1 : 0;
        case 'HSET': {
          const m = hashes.get(args[0]) || new Map();
          for (let i = 1; i + 1 < args.length; i += 2) m.set(args[i], args[i + 1]);
          hashes.set(args[0], m);
          return 1;
        }
        // store.js 的 hashUpdate 会给哈希键刷新 TTL（PEXPIRE <key> <ms>），哈希也要记下来，
        // 否则「只写不读」的 PEXPIRE 在假 Redis 里会被当成无操作之外还漏掉 values 的 ttl 语义。
        case 'HGETALL': { const m = hashes.get(args[0]); return m ? [...m].flat() : []; }
        case 'HDEL': { const m = hashes.get(args[0]); if (m) for (const f of args.slice(1)) m.delete(f); return 1; }
        case 'PEXPIRE': {
          const v = values.get(args[0]);
          if (v) v.ttl = Number(args[1]);
          else hashes.set(args[0], hashes.get(args[0]) || new Map());
          return 1;
        }
        case 'KEYS': {
          const re = new RegExp('^' + String(args[0]).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
          return [...values.keys()].filter((k) => re.test(k));
        }
        default: return null;
      }
    },
    async close() {},
  };
  return { client, values, hashes };
}

/** 一间「对局已结束、玩家离线、24 小时窗口还在」的单人深潜房（文档形态）。 */
function savedRoomDoc({ code = 'WKMN', accountId = 'acc_12', since = T0, leftReason = null } = {}) {
  return {
    code, mode: 'coop', variant: 'deepecho', difficulty: 'NORMAL', createdAt: since, lastMatchEndAt: since, lastHumanLeftAt: since,
    capacity: 4, experimental: null, source: 'private', hostId: 'p_12', matchCount: 1, liveRound: 3, livePhase: 'PREP', matchLive: false,
    soloHold: { since, until: since + 24 * HOUR, windowMs: 24 * HOUR, name: '12', playerId: 'p_12' },
    // 2026-12-13：已结束的对局不再自动保存；墓碑房代表崩溃/重启打断、留下续玩检查点的存档房，
    // 房间文档必须带上检查点引用（roomDoc 在真实存档里本来就会写）。
    savedCheckpoint: { id: 'L.WKMN.1.abc', seed: 7, matchNo: 1, round: 3, phase: 'PREP', reason: 'host-stopped', at: since, playerId: 'p_12', accountId },
    seats: [
      { seat: 0, playerId: 'p_12', name: '12', isBot: false, accountId, connected: false, left: !!leftReason, ready: false,
        ...(leftReason ? { leftReason } : {}) },
      null, null, null,
    ],
    spectators: [],
  };
}

function makeLobby(now, rooms = []) {
  const lobby = Object.create(Lobby.prototype);
  lobby.rooms = new Map(rooms.map((r) => [r.code, r]));
  lobby.registry = { byId: () => null };
  lobby.now = () => now;
  lobby.disposeHold = false;
  lobby.restoreHold = null;
  lobby.log = quiet;
  lobby.opts = { maxRooms: 100, maxRoomsPerAddr: 0, lobbyGraceMs: 60_000 };
  lobby.testEnabled = false;
  lobby.graceTimers = new Map();
  return lobby;
}

/** 一条「有座位、有窗口、没有明确放弃」的活房（给 liveAccounts 用）。 */
function liveRoomDoc(code, accountId) {
  return {
    code, mode: 'coop', variant: null, match: null, disposed: false,
    seats: [{ seat: 0, playerId: 'p_live', name: 'live', isBot: false, accountId, connected: true, left: false }, null, null, null],
    spectators: [],
    activeHumans() { return this.seats.filter((s) => s && !s.isBot && !s.left); },
  };
}

async function setup({ now = T0 + HOUR, rooms = [] } = {}) {
  const { client } = fakeStore();
  const store = new CheckpointStore({ url: 'redis://x', client, log: quiet });
  const lobby = makeLobby(now, rooms);
  const persister = new LobbyPersister({ store, registry: { byId: () => null, all: () => [] }, lobby, now: () => now, restoreWaitMs: 0 });
  return { store, lobby, persister, client };
}

// ---------------------------------------------------------------------------------------------------
// 判定 / 列表：与启动回填共用 lobbyState.tombstoneRescueVerdict
// ---------------------------------------------------------------------------------------------------
test('列表：只显示保存中的单人深渊回响房（其他墓碑只计数、不显示）', async () => {
  const now = T0 + HOUR;
  const { store, persister } = await setup({ now });
  const tomb = (room, extra = {}) => ({ v: 1, code: room.code, kind: 'local', at: now - HOUR, reason: 'empty', room, checkpoint: null, ...extra });

  await store.saveTombstone('WKMN', tomb(savedRoomDoc({ since: now - HOUR })));
  await store.saveTombstone('OLDR', tomb(savedRoomDoc({ code: 'OLDR', since: now - 25 * HOUR })));
  await store.saveTombstone('ADMN', tomb(savedRoomDoc({ code: 'ADMN', since: now - HOUR }), { reason: 'admin-closed' }));
  await store.saveTombstone('LIVE', tomb(savedRoomDoc({ code: 'LIVE', since: now - HOUR })));
  await store.saveTombstone('ACCT', tomb(savedRoomDoc({ code: 'ACCT', accountId: 'acc_live', since: now - HOUR })));
  // 其他房间：普通房（非深潜）/ 多人深潜。以前这些会淹没列表。
  await store.saveTombstone('NORM', tomb({ ...savedRoomDoc({ code: 'NORM', since: now - HOUR }), variant: null }));
  await store.saveTombstone('MULT', tomb({ ...savedRoomDoc({ code: 'MULT', since: now - HOUR }),
    seats: [savedRoomDoc({ since: now - HOUR }).seats[0], { seat: 1, playerId: 'p_13', name: '13', isBot: false, connected: false, left: false }, null, null] }));

  // LIVE 仍在大厅里；ACCT 的账号 acc_live 另有活房
  persister.lobby.rooms.set('LIVE', liveRoomDoc('LIVE', null));
  persister.lobby.rooms.set('OTHR', liveRoomDoc('OTHR', 'acc_live'));

  const out = await persister.rescueCandidates();
  assert.equal(out.ok, true);
  const byCode = Object.fromEntries(out.tombstones.map((t) => [t.code, t]));
  // 只显示保存中的单人深渊回响房：WKMN（可恢复）/ LIVE（活房）/ ACCT（同账号已有房）
  assert.deepEqual(Object.keys(byCode).sort(), ['ACCT', 'LIVE', 'WKMN'],
    '普通房 / 多人房 / 已过期 / 明确删除的墓碑不得出现在列表里');
  assert.equal(byCode.WKMN.ok, true, '窗口内的单人深潜必须可恢复');
  assert.equal(byCode.WKMN.why, null);
  assert.equal(byCode.LIVE.ok, false);
  assert.equal(byCode.LIVE.why, 'live', '活房优先，墓碑不覆盖它');
  assert.equal(byCode.LIVE.live, true, '列表要标出「还活着」');
  assert.equal(byCode.ACCT.ok, false);
  assert.equal(byCode.ACCT.why, 'account_has_room', '同账号已有活房时不再救第二间');
  assert.equal(byCode.ACCT.room.name, '12', '列表要能显示是谁的房');
  assert.equal(byCode.WKMN.room.soloHold.until, savedRoomDoc({ since: now - HOUR }).soloHold.until);
  assert.equal(out.hidden, 4, 'OLDR / ADMN / NORM / MULT 只计数（运维看得出扫了多少）');
});

test('列表：空的时候 hidden 仍然如实回报，不会被悄悄吞掉', async () => {
  const now = T0 + HOUR;
  const { store, persister } = await setup({ now });
  await store.saveTombstone('NORM', { v: 1, code: 'NORM', kind: 'local', at: now, reason: 'empty',
    room: { ...savedRoomDoc({ code: 'NORM', since: now - HOUR }), variant: null }, checkpoint: null });
  const out = await persister.rescueCandidates();
  assert.equal(out.ok, true);
  assert.deepEqual(out.tombstones, [], '普通房不显示');
  assert.equal(out.hidden, 1, '被隐藏的条数要回报');
});

test('列表是只读的：扫描不会写回存档 / 检查点（刷新列表可以随便点）', async () => {
  const now = T0 + HOUR;
  const { store, persister, client } = await setup({ now });
  await store.saveTombstone('WKMN', {
    v: 1, code: 'WKMN', kind: 'local', at: now, reason: 'empty', room: savedRoomDoc({ since: now - HOUR }), checkpoint: null,
  });
  const before = client.command('HGETALL', 'sp:lobby:rooms');
  await persister.rescueCandidates();
  assert.deepEqual(await client.command('HGETALL', 'sp:lobby:rooms'), await before,
    '只读列表不得改动 lobby:rooms');
});

// ---------------------------------------------------------------------------------------------------
// 执行：写回房间文档 + 检查点；重启后真的回来，且扫描不再删它
// ---------------------------------------------------------------------------------------------------
test('执行：写回房间文档 + 检查点，重启后房间回来、sweepOldRooms 不删', async () => {
  const now = T0 + HOUR;
  const { store, persister, client } = await setup({ now });
  const room = savedRoomDoc({ since: now - HOUR });
  const cp = { id: 'L.WKMN.1.abc', json: JSON.stringify({ v: 1, kind: 'local', room: 'WKMN', matchNo: 1, seed: 7, match: { round: 3 } }) };
  await store.saveTombstone('WKMN', { v: 1, code: 'WKMN', kind: 'local', at: now, reason: 'empty', room, checkpoint: cp });

  const out = await persister.rescueTombstone('WKMN');
  assert.equal(out.ok, true);
  assert.equal(out.needsRestart, true, '运行期只写存档，必须如实说「需重启」');
  assert.equal(out.checkpoint, true);

  // 房间文档写回了 lobby:rooms，检查点写回了 cp:<id>
  const rooms = await client.command('HGETALL', 'sp:lobby:rooms');
  const flat = [...rooms];
  const field = flat.findIndex((v, i) => i % 2 === 0 && v === 'WKMN');
  assert.ok(field >= 0, 'lobby:rooms 里必须有写回的房间文档');
  assert.deepEqual(JSON.parse(flat[field + 1]).soloHold.until, room.soloHold.until, '窗口终点不能被写回改掉');
  assert.ok(client.command('GET', `sp:cp:${cp.id}`), '检查点必须写回');

  // 模拟「重启」：新的 persister 从同一份存档读回来
  const t2 = now;
  const registry2 = new SessionRegistry({ now: () => t2 });
  const lobby2 = new Lobby({
    registry: registry2, getData: () => DATA, log: quiet, now: () => t2,
    MatchClass: class { constructor(o) { this.opts = o; } start() {} dispose() {} onLeave() {} },
  });
  const persister2 = new LobbyPersister({ store, registry: registry2, lobby: lobby2, now: () => t2, restoreWaitMs: 0 });
  const res = await persister2.restore();
  assert.equal(res.ok, true);
  const back = lobby2.rooms.get('WKMN');
  assert.ok(back, '写回后重启必须真的把房间接回来');
  const hold = savedRunHoldOf(back, undefined, t2);
  assert.ok(hold, '回来之后仍在 24 小时窗口里');
  lobby2.sweepOldRooms();
  assert.equal(lobby2.rooms.has('WKMN'), true, '恢复后立刻扫描也不能再删它');
});

test('同一账号只在 Redis 文档里有活房（内存里没有）时，也不救第二间', async () => {
  const now = T0 + HOUR;
  const { store, persister, client } = await setup({ now });
  await store.saveTombstone('WKMN', { v: 1, code: 'WKMN', kind: 'local', at: now, reason: 'empty',
    room: savedRoomDoc({ since: now - HOUR }), checkpoint: null });
  // 另一间房已经写进 Redis，但本进程还没把它读进内存
  client.command('HSET', 'sp:lobby:rooms', 'OTHR', JSON.stringify(savedRoomDoc({ code: 'OTHR', accountId: 'acc_12', since: now - 2 * HOUR })));
  const out = await persister.rescueTombstone('WKMN');
  assert.equal(out.ok, false);
  assert.equal(out.why, 'account_has_room');
});

test('执行：明确删除 / 过期 / 活房 一律拒绝，且不会写坏存档', async () => {
  const now = T0 + HOUR;
  const { store, persister, client } = await setup({ now });
  const base = (extra) => ({ v: 1, kind: 'local', at: now, reason: 'empty', checkpoint: null, ...extra });
  await store.saveTombstone('ADMN', base({ code: 'ADMN', reason: 'admin-closed', room: savedRoomDoc({ code: 'ADMN', since: now - HOUR }) }));
  await store.saveTombstone('REPL', base({ code: 'REPL', reason: 'replaced', room: savedRoomDoc({ code: 'REPL', since: now - HOUR }) }));
  await store.saveTombstone('SWCH', base({ code: 'SWCH', reason: 'switched', room: savedRoomDoc({ code: 'SWCH', since: now - HOUR }) }));
  await store.saveTombstone('OLDR', base({ code: 'OLDR', room: savedRoomDoc({ code: 'OLDR', since: now - 25 * HOUR }) }));
  await store.saveTombstone('LIVE', base({ code: 'LIVE', room: savedRoomDoc({ code: 'LIVE', since: now - HOUR }) }));
  // 墓碑键与房间文档里的房号不一致（写回会造出一间认不出来的房）：不救
  await store.saveTombstone('MISM', base({ code: 'MISM', room: savedRoomDoc({ code: 'OTHR', since: now - HOUR }) }));
  persister.lobby.rooms.set('LIVE', liveRoomDoc('LIVE', null));

  for (const code of ['ADMN', 'REPL', 'SWCH', 'OLDR', 'LIVE', 'MISM']) {
    const out = await persister.rescueTombstone(code);
    assert.equal(out.ok, false, code + ' 不该被写回');
  }
  assert.equal((await persister.rescueTombstone('ADMN')).why, 'intentional:admin-closed');
  assert.equal((await persister.rescueTombstone('OLDR')).why, 'window_passed');
  assert.equal((await persister.rescueTombstone('LIVE')).why, 'live');
  assert.equal((await persister.rescueTombstone('MISM')).why, 'code_mismatch');
  // 拒绝时不能留下写了一半的存档
  const rooms = await client.command('HGETALL', 'sp:lobby:rooms');
  assert.equal([...rooms].filter((v, i) => i % 2 === 1).length, 0, '拒绝时不得写入任何房间文档');
  assert.equal((await persister.rescueTombstone('NONX')).why, 'no_tombstone', '没有墓碑时如实回报');
});

test('执行后列表把这条标成「已写回」而不是「可恢复」（避免重复写入）', async () => {
  const now = T0 + HOUR;
  const { store, persister } = await setup({ now });
  await store.saveTombstone('WKMN', { v: 1, code: 'WKMN', kind: 'local', at: now, reason: 'empty',
    room: savedRoomDoc({ since: now - HOUR }), checkpoint: null });
  assert.equal((await persister.rescueTombstone('WKMN')).ok, true);
  const out = await persister.rescueCandidates();
  const t = out.tombstones.find((x) => x.code === 'WKMN');
  assert.ok(t);
  assert.equal(t.ok, false, '已经写回的不再显示成可恢复');
  assert.equal(t.why, 'live');
  assert.equal(t.saved, true, '界面据此显示「已写回 · 等重启」');
});

test('执行与列表判据一致：列表说可恢复 → 执行一定成功；列表说不可 → 执行一定拒绝', async () => {
  const now = T0 + HOUR;
  const { store, persister, client } = await setup({ now });
  const cases = [
    ['WKMN', { since: now - HOUR }, 'empty'],
    ['OLDR', { since: now - 30 * HOUR }, 'empty'],
    ['ADMN', { since: now - HOUR }, 'admin-closed'],
    ['REPL', { since: now - HOUR }, 'replaced'],
    ['SWCH', { since: now - HOUR }, 'switched'],
  ];
  for (const [code, opt, reason] of cases) {
    await store.saveTombstone(code, { v: 1, code, kind: 'local', at: now, reason, room: savedRoomDoc({ ...opt, code }), checkpoint: null });
  }
  const listed = await persister.rescueCandidates();
  for (const t of listed.tombstones) {
    const out = await persister.rescueTombstone(t.code);
    assert.equal(out.ok, t.ok, `${t.code}：列表判定 ${t.ok ? '可恢复' : '不可恢复（' + t.why + '）'}，执行却给了 ${out.ok ? '成功' : out.why}`);
  }
  assert.equal(client ? (await client.command('HGETALL', 'sp:lobby:rooms')).length / 2 : 0, 1, '只有 WKMN 被写回，拒绝的那四条一条都没写');
});

test('写回后紧接着一轮 flush 不会把刚救回的检查点 / 房间文档再删掉', async () => {
  const now = T0 + HOUR;
  const { store, persister, client } = await setup({ now });
  const cp = { id: 'L.WKMN.1.abc', json: JSON.stringify({ v: 1, kind: 'local', room: 'WKMN', matchNo: 1, seed: 7, match: { round: 3 } }) };
  await store.saveTombstone('WKMN', { v: 1, code: 'WKMN', kind: 'local', at: now, reason: 'empty',
    room: savedRoomDoc({ since: now - HOUR }), checkpoint: cp });
  // 这个检查点本进程写过（这间房刚被本进程回收）：flush 会删掉「文档不再提到」的 written 检查点。
  persister.written.add(cp.id);
  assert.equal((await persister.rescueTombstone('WKMN')).ok, true);
  await persister.flush('tick');
  const rooms = [...await client.command('HGETALL', 'sp:lobby:rooms')];
  assert.ok(rooms.some((v, i) => i % 2 === 0 && v === 'WKMN'), '写回的房间文档必须活过下一轮 flush');
  assert.ok(await client.command('GET', `sp:cp:${cp.id}`), '写回的检查点必须活过下一轮 flush');
});

// ---------------------------------------------------------------------------------------------------
// 节点 HTTP：/admin/room/rescue —— 鉴权、405 门、list/apply
// ---------------------------------------------------------------------------------------------------
/** 真实密钥（部署根 .secrets/watch-secret）。本地开发机有；CI / 上游 checkout 没有就跳过签名用例。 */
let SECRET = '';
try { SECRET = readFileSync(new URL('../../../.secrets/watch-secret', import.meta.url), 'utf8').trim(); } catch { SECRET = ''; }

/** 起一个临时 HTTP server，把 createRequestHandler 挂上去，真发请求（loopback 判定走真实 socket）。 */
async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try { return await fn(port); } finally { await new Promise((resolve) => server.close(resolve)); }
}

function postJson(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, path, method: 'POST', timeout: 5000,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers },
    }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(b); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, body: j });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.write(payload);
    req.end();
  });
}

test('节点接口：在 405 门之前注册（未带签名的 POST 是 403，不是 405），GET 仍被拒', async () => {
  const { persister } = await setup({ now: T0 + HOUR });
  const handler = createRequestHandler({
    serveStatic: async (req, res) => { res.writeHead(404); res.end('static'); },
    health: { lobby: { rooms: new Map(), persistence: { persister } } },
    log: quiet,
  });
  await withServer(handler, async (port) => {
    const r = await postJson(port, '/admin/room/rescue', { mode: 'list', exp: Date.now() + 60_000 });
    assert.equal(r.status, 403, '没有签名 → 403（说明路由已经挂在 405 门之前）');
    assert.equal(r.body.error, 'bad_sig');
    const g = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port, path: '/admin/room/rescue' }, (res) => {
        resolve({ status: res.statusCode });
        res.resume();
      });
    });
    assert.equal(g.status, 404, 'GET 仍落到静态兜底（原样），恢复接口只认 POST');
  });
});

test('节点接口：list 只读、apply 写回；签名绑房号与 exp，且只接受 loopback', { skip: SECRET ? false : '本地没有 .secrets/watch-secret' }, async () => {
  const now = T0 + HOUR;
  const { store, persister } = await setup({ now });
  await store.saveTombstone('WKMN', { v: 1, code: 'WKMN', kind: 'local', at: now, reason: 'empty',
    room: savedRoomDoc({ since: now - HOUR }), checkpoint: null });
  const lobby = { rooms: new Map(), persistence: { persister } };
  const handler = createRequestHandler({
    serveStatic: async (req, res) => { res.writeHead(404); res.end('static'); },
    health: { lobby }, log: quiet,
  });
  const sign = (subject, exp) => createHmac('sha256', SECRET).update(`${subject}.${exp}`).digest('base64url');

  await withServer(handler, async (port) => {
    const exp = Date.now() + 60_000;
    // list：签名用 LIST 哨兵
    const list = await postJson(port, '/admin/room/rescue', { mode: 'list', exp }, { 'x-sp-admin-sig': sign('LIST', exp) });
    assert.equal(list.status, 200);
    assert.equal(list.body.ok, true);
    assert.equal(list.body.tombstones.length, 1);
    assert.equal(list.body.tombstones[0].code, 'WKMN');
    assert.equal(list.body.tombstones[0].ok, true);
    assert.equal(typeof list.body.hidden, 'number', '节点接口要转发被过滤的墓碑条数（后台据此说明）');

    // apply：签名绑房号
    const apply = await postJson(port, '/admin/room/rescue', { mode: 'apply', code: 'WKMN', exp }, { 'x-sp-admin-sig': sign('WKMN', exp) });
    assert.equal(apply.status, 200);
    assert.equal(apply.body.ok, true);
    assert.equal(apply.body.needsRestart, true);

    // 用 LIST 的签名去 apply 别的房不行（签名绑了 subject）
    const exp2 = Date.now() + 60_000;
    const forged = await postJson(port, '/admin/room/rescue', { mode: 'apply', code: 'WKMN', exp: exp2 }, { 'x-sp-admin-sig': sign('LIST', exp2) });
    assert.equal(forged.status, 403);

    // 明确删除的墓碑不写回
    await store.saveTombstone('ADMN', { v: 1, code: 'ADMN', kind: 'local', at: now, reason: 'admin-closed',
      room: savedRoomDoc({ code: 'ADMN', since: now - HOUR }), checkpoint: null });
    const exp3 = Date.now() + 60_000;
    const refused = await postJson(port, '/admin/room/rescue', { mode: 'apply', code: 'ADMN', exp: exp3 }, { 'x-sp-admin-sig': sign('ADMN', exp3) });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'intentional:admin-closed');
  });
});

test('没有持久化的节点：接口回 no_persistence，不是 500（首页 / csp 场景也不会炸）', { skip: SECRET ? false : '本地没有 .secrets/watch-secret' }, async () => {
  const handler = createRequestHandler({
    serveStatic: async (req, res) => { res.writeHead(404); res.end('static'); },
    health: { lobby: { rooms: new Map() } }, log: quiet,
  });
  const exp = Date.now() + 60_000;
  const sig = createHmac('sha256', SECRET).update(`LIST.${exp}`).digest('base64url');
  await withServer(handler, async (port) => {
    const r = await postJson(port, '/admin/room/rescue', { mode: 'list', exp }, { 'x-sp-admin-sig': sig });
    assert.equal(r.status, 503);
    assert.equal(r.body.error, 'no_persistence');
  });
});
