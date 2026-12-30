// test/persist/restore-seeds-live-round.test.js —— 重启恢复后，控制台要直接显示「打到第几回合」
// （维护者 2026-12-01：房间 MMKN 所在节点重启后「控制台显示准备中状态，回合数没有了」，
//   紧接着问「不能直接重启后显示对应的回合数吗」）。
//
// **能，而且应该。** 检查点文档顶层就带着 `round` / `phase`
// （`server/match/snapshot.js` → `{ phase: m.phase, round: m.round, match, pools, rng, players }`），
// 恢复完成的那一刻它就是权威的「打到第几回合」。
//
// 以前恢复完只把对局挂回 `room.match`，**没有写回房间的 liveRound / livePhase**：
//   · `liveRound` 只由 `lobby.matchBroadcast` 收到 `m.public` 时才更新；
//   · 而 `matchRef` 在恢复后返回 null（`restoreLocal` 里 `rec.json = null`，要等下一轮 capture），
//     所以房间文档里 `match` 也是 null。
// 于是重启后那段时间文档是 `matchLive: true / liveRound: 0 / match: null` ——
// 控制台既拿不到回合数，又因为 `matchLive` 为真显示「准备中」。
// MMKN 实测：重启后对局其实恢复成功、继续打到了 R112，只是回合数没回填。
//
// 修法：`restoreLocal` 成功后用检查点里的 `round` / `phase` 立刻回填。
// 对局真的恢复不了时走 `abortRestoredMatch`，那里会把两者清回 0。
import test from 'node:test';
import assert from 'node:assert/strict';

import { LobbyPersister, localCheckpointId } from '../../server/persist/persister.js';
import { SessionRegistry } from '../../server/net.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const SEED = 4191510996;
const MATCH_NO = 1;
const ROUND = 111;
const PHASE = 'PREP';

/** 一个只够 restoreLocal 跑的假 Lobby：startMatch 把对局挂回房间。 */
function fakeLobby() {
  return {
    rooms: new Map(),
    // 本地（非版本宿主）对局
    matchIsHosted: () => false,
    // restoreLocal 用它把离场座位从恢复的对局里去掉
    callMatch: () => {},
    startMatch(room) {
      room.match = { seed: SEED, round: ROUND, phase: PHASE, players: new Map() };
      room.matchCtx = { live: true };
      return { ok: true };
    },
  };
}

/** 一间「重启后」的房间：对局还没接回来。 */
function restoredRoom(lobby, code = 'MMKN') {
  const room = {
    code, matchCount: MATCH_NO, matchKey: `k-${code}`, matchKeys: null,
    match: null, matchCtx: null, disposed: false, liveRound: 0, livePhase: null,
    spectators: [], seats: [{ playerId: 'p1', isBot: false, left: false }],
  };
  lobby.rooms.set(code, room);
  return room;
}

/** 检查点文档：与 snapshot.js 产出的形状一致（顶层有 round / phase）。 */
function checkpoint(code = 'MMKN', round = ROUND, phase = PHASE) {
  return {
    kind: 'local', room: code, seed: SEED, matchNo: MATCH_NO, reason: 'tick',
    match: {
      v: 1, phase, round, seed: SEED, seats: [{ playerId: 'p1' }],
      match: { phase, round }, pools: [], rng: {}, players: [],
    },
  };
}

function persisterFor(store, lobby) {
  const registry = new SessionRegistry();
  return new LobbyPersister({ store, registry, lobby, log: quiet });
}

test('恢复成功 → liveRound / livePhase 立刻回填（控制台马上有回合数）', async () => {
  const lobby = fakeLobby();
  const room = restoredRoom(lobby);
  const cp = checkpoint();
  const store = { async loadCheckpoint() { return { ok: true, value: cp }; } };
  const persister = persisterFor(store, lobby);

  assert.equal(room.liveRound, 0, '前提：重启刚读档时是 0');
  const ok = await persister.restoreLocal(room, { kind: 'local', id: localCheckpointId(room.code, MATCH_NO, SEED), seed: SEED, matchNo: MATCH_NO }, []);
  assert.equal(ok, true, '这份检查点应当被接受');
  assert.equal(room.liveRound, ROUND, `恢复后要立刻回填回合数（MMKN 是 ${ROUND}），实际 ${room.liveRound}`);
  assert.equal(room.livePhase, PHASE, '阶段也一起回填');
});

test('回填用的是检查点里的值，不是别的来源', async () => {
  const lobby = fakeLobby();
  const room = restoredRoom(lobby, 'CODE');
  const cp = checkpoint('CODE', 42, 'COMBAT');
  const store = { async loadCheckpoint() { return { ok: true, value: cp }; } };
  const persister = persisterFor(store, lobby);
  const ok = await persister.restoreLocal(room, { kind: 'local', id: localCheckpointId(room.code, MATCH_NO, SEED), seed: SEED, matchNo: MATCH_NO }, []);
  assert.equal(ok, true);
  assert.equal(room.liveRound, 42);
  assert.equal(room.livePhase, 'COMBAT');
});

test('恢复后检查点仍被文档认领 —— 不会被下一次 flush 删掉', async () => {
  // 查「回合数」这条线时顺带发现的更严重问题：`flush()` 会删掉「文档不再提到」的检查点，
  // 而「文档认不认」由 `matchRef()` 决定，`matchRef()` 的判据是 `rec.json`。
  // 以前恢复完把 `rec.json` 置 null → 下一轮 flush 就把刚用来恢复的检查点删了
  // （MMKN 实测 `sp:n11:cp:*` 已空，而 matches 还是 1：存档只剩 worker 内存那一份，再重启就没了）。
  const lobby = fakeLobby();
  const room = restoredRoom(lobby);
  const cp = checkpoint();
  const store = { async loadCheckpoint() { return { ok: true, value: cp }; } };
  const persister = persisterFor(store, lobby);
  const ok = await persister.restoreLocal(room, { kind: 'local', id: localCheckpointId(room.code, MATCH_NO, SEED), seed: SEED, matchNo: MATCH_NO }, []);
  assert.equal(ok, true);

  const ref = persister.matchRef(room);
  assert.ok(ref, '恢复后 matchRef 必须返回引用（否则文档不再认领这个检查点 → 被删）');
  assert.equal(ref.id, localCheckpointId(room.code, MATCH_NO, SEED), '引用的就是这次恢复用的那个检查点');
  assert.equal(ref.round, ROUND, '引用里带着回合数，控制台直接可读');
  assert.equal(ref.phase, PHASE);
});

test('两次连续重启：第一次 flush 不会删检查点，第二次还能恢复', async () => {
  // 这是 MMKN 事故的完整复现路径 —— 也是「之后不会再发生」的最终证据：
  //   重启① → 恢复成功 → 下一轮 flush → **检查点必须还在** → 重启② 仍能恢复。
  // 修复前：恢复后 `rec.json = null` → 文档不再认领 → flush 把它删了 → 重启② 无档可恢复 → 整局没了。
  const cp = checkpoint();
  const cpId = localCheckpointId('MMKN', MATCH_NO, SEED);
  const disk = new Map([[cpId, JSON.stringify(cp)]]);
  const deleted = [];
  const store = {
    async loadCheckpoint(id) { const v = disk.get(id); return v ? { ok: true, value: JSON.parse(v) } : { ok: false, value: null }; },
    async deleteCheckpoint(id) { deleted.push(id); disk.delete(id); return true; },
    async saveCheckpoint(id, json) { disk.set(id, json); return true; },
    async hashUpdate() { return true; },
    async saveLobby() { return true; },
    async loadLobby() { return null; },
  };

  // ── 重启① ──
  const lobby1 = fakeLobby();
  const room1 = restoredRoom(lobby1);
  const p1 = persisterFor(store, lobby1);
  assert.equal(await p1.restoreLocal(room1, { kind: 'local', id: cpId, seed: SEED, matchNo: MATCH_NO }, []), true, '第一次恢复要成功');
  assert.equal(room1.liveRound, ROUND);

  // 下一轮 flush：文档仍然认领这个检查点
  const named = await p1.writeLobby();
  assert.ok(named && named.has(cpId), `flush 之后检查点必须仍被文档认领（named=${named ? [...named] : named}）`);
  assert.deepEqual(deleted, [], `flush 不许删掉刚用来恢复的检查点，实际删了 ${JSON.stringify(deleted)}`);
  assert.ok(disk.has(cpId), '检查点必须还在磁盘/Redis 上');

  // ── 重启②（新进程、新 Lobby，同一个 store）──
  const lobby2 = fakeLobby();
  const room2 = restoredRoom(lobby2);
  const p2 = persisterFor(store, lobby2);
  assert.equal(await p2.restoreLocal(room2, { kind: 'local', id: cpId, seed: SEED, matchNo: MATCH_NO }, []), true,
    '第二次重启仍必须能恢复 —— 否则对局就在第一次重启后静默丢失了');
  assert.equal(room2.liveRound, ROUND, '第二次恢复也要带回回合数');
});

test('恢复失败也要留下深度（否则玩家打到的层数一条记录都没有）', async () => {
  // 回填在**恢复尝试之前**：`abortRestoredMatch` 会先调 `recordAbortedEchoRun`，
  // 而 `_recordEchoBoard` 在对局已消失时正是用 `room.liveRound` 当深度。
  const lobby = fakeLobby();
  const room = restoredRoom(lobby);
  const cp = checkpoint();
  // 让「宿主拒绝」：startMatch 成功但 room.match 为空 → restoreLocal 返回 false
  lobby.startMatch = () => ({ ok: true });   // 不挂 room.match
  const store = { async loadCheckpoint() { return { ok: true, value: cp }; } };
  const persister = persisterFor(store, lobby);
  const ok = await persister.restoreLocal(room, { kind: 'local', id: localCheckpointId(room.code, MATCH_NO, SEED), seed: SEED, matchNo: MATCH_NO }, []);
  assert.equal(ok, false, '没挂上对局就是恢复失败');
  assert.equal(room.liveRound, ROUND, '失败时也要保留检查点里的回合数，供 abort 记录成绩');
});

test('检查点被拒（对局没恢复）→ 不回填，liveRound 保持 0', async () => {
  const lobby = fakeLobby();
  const room = restoredRoom(lobby);
  const cp = checkpoint();
  // 房间对不上 → restoreLocal 直接 return false
  const store = { async loadCheckpoint() { return { ok: true, value: { ...cp, room: 'OTHER' } }; } };
  const persister = persisterFor(store, lobby);
  const ok = await persister.restoreLocal(room, { kind: 'local', id: localCheckpointId(room.code, MATCH_NO, SEED), seed: SEED, matchNo: MATCH_NO }, []);
  assert.equal(ok, false, '房间对不上的检查点必须被拒');
  assert.equal(room.liveRound, 0, '没恢复成功就不能谎报回合数');
});

test('检查点缺失 → 同样不回填', async () => {
  const lobby = fakeLobby();
  const room = restoredRoom(lobby);
  const store = { async loadCheckpoint() { return { ok: false, value: null }; } };
  const persister = persisterFor(store, lobby);
  const ok = await persister.restoreLocal(room, { kind: 'local', id: localCheckpointId(room.code, MATCH_NO, SEED), seed: SEED, matchNo: MATCH_NO }, []);
  assert.equal(ok, false);
  assert.equal(room.liveRound, 0);
});
