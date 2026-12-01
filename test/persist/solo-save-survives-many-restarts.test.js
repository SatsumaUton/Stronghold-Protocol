// test/persist/solo-save-survives-many-restarts.test.js —— 深渊回响单人保存必须扛得住**多次**节点重启
// （维护者 2026-12-01：「确保深渊回响单人保存不会在因为节点多次重启后被销毁了」）。
//
// 单次重启有 `restore-seeds-live-round.test.js` 那条端到端覆盖（恢复 → flush 不删检查点 → 再恢复）。
// 这里压的是**重复**：玩家离线、节点反复重启（例如连续部署）时，每一轮都必须：
//   ① 找到检查点并恢复对局；
//   ② 恢复成功后**保留**检查点（`rec.json` 不能置 null，否则下一轮 flush 会把它删掉）；
//   ③ 房间的 24 小时保存窗口（`soloHold`）不被重启重置或缩短；
//   ④ 回合数每轮都回填正确（控制台不显示「准备中但没有回合数」）。
//
// 以前第 ② 步是断的：`restoreLocal` 里 `rec.json = null` → `matchRef()` 返回 null →
// `writeLobby()` 不再认为文档认领这个检查点 → `flush()` 末尾 `deleteCheckpoint`。
// 结果：重启一次就少一份存档，重启第 N 次时无档可恢复，玩家整局丢失。
import test from 'node:test';
import assert from 'node:assert/strict';

import { LobbyPersister, localCheckpointId } from '../../server/persist/persister.js';
import { SessionRegistry } from '../../server/net.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const SEED = 4191510996;
const MATCH_NO = 1;
const CP_ID = localCheckpointId('SOLO', MATCH_NO, SEED);

/** 一个跨「进程重启」共享的假存储：检查点活在这里。 */
function makeStore(cp) {
  const disk = new Map([[CP_ID, JSON.stringify(cp)]]);
  const deleted = [];
  return {
    disk,
    deleted,
    async loadCheckpoint(id) { const v = disk.get(id); return v ? { ok: true, value: JSON.parse(v) } : { ok: false, value: null }; },
    async saveCheckpoint(id, json) { disk.set(id, json); return true; },
    async deleteCheckpoint(id) { deleted.push(id); disk.delete(id); return true; },
    async hashUpdate() { return true; },
    async saveLobby() { return true; },
    async loadLobby() { return null; },
  };
}

/** 一次「节点重启」：新的 Lobby + 新的 persister，同一个 store。 */
function boot(store, liveRoundAtSave) {
  const lobby = {
    rooms: new Map(),
    matchIsHosted: () => false,
    callMatch: () => {},
    startMatch(room) {
      room.match = { seed: SEED, round: liveRoundAtSave, phase: 'PREP', players: new Map() };
      room.matchCtx = { live: true };
      return { ok: true };
    },
  };
  const registry = new SessionRegistry();
  const persister = new LobbyPersister({ store, registry, lobby, log: quiet });
  const room = {
    code: 'SOLO', matchCount: MATCH_NO, matchKey: 'k', matchKeys: null,
    match: null, matchCtx: null, disposed: false, liveRound: 0, livePhase: null,
    spectators: [], seats: [{ playerId: 'p1', isBot: false, left: false }],
    // 24 小时保存窗口（玩家离线、单人深潜）
    soloHold: { since: 1_796_000_000_000, until: 1_796_086_400_000, windowMs: 86_400_000, name: '12' },
  };
  lobby.rooms.set(room.code, room);
  return { lobby, persister, room };
}

function checkpoint(round = 111) {
  return {
    kind: 'local', room: 'SOLO', seed: SEED, matchNo: MATCH_NO, reason: 'tick',
    match: {
      v: 1, phase: 'PREP', round, seed: SEED, seats: [{ playerId: 'p1' }],
      match: { phase: 'PREP', round }, pools: [], rng: {}, players: [],
    },
  };
}

test('连续 5 次重启：每一轮都能恢复，检查点从不被删', async () => {
  const cp = checkpoint(111);
  const store = makeStore(cp);
  const holdBefore = JSON.stringify({ since: 1_796_000_000_000, until: 1_796_086_400_000 });

  for (let round = 1; round <= 5; round++) {
    const { persister, room } = boot(store, 111);
    const ok = await persister.restoreLocal(room, { kind: 'local', id: CP_ID, seed: SEED, matchNo: MATCH_NO }, []);
    assert.equal(ok, true, `第 ${round} 次重启必须能恢复（说明前一轮没删掉检查点）`);
    assert.equal(room.liveRound, 111, `第 ${round} 次重启后回合数必须回填`);

    // 这一轮的 flush（每个节点都会定时跑）
    const named = await persister.writeLobby();
    assert.ok(named && named.has(CP_ID), `第 ${round} 次重启后 flush 必须仍认领检查点`);
    assert.deepEqual(store.deleted, [], `第 ${round} 次重启后不许删检查点，实际删了 ${JSON.stringify(store.deleted)}`);
    assert.ok(store.disk.has(CP_ID), `第 ${round} 次重启后检查点必须还在`);

    // 24 小时窗口不能被重启动到
    assert.equal(room.soloHold.until, 1_796_086_400_000, '保存窗口的到期时间不能被重启改变');
    assert.equal(JSON.stringify({ since: room.soloHold.since, until: room.soloHold.until }), holdBefore,
      '窗口的起点与终点都必须原样保留');
  }
});

test('检查点内容跨重启保持不变（回合数不会一轮轮漂移）', async () => {
  const cp = checkpoint(87);
  const store = makeStore(cp);
  const original = store.disk.get(CP_ID);
  for (let round = 1; round <= 3; round++) {
    const { persister, room } = boot(store, 87);
    await persister.restoreLocal(room, { kind: 'local', id: CP_ID, seed: SEED, matchNo: MATCH_NO }, []);
    await persister.writeLobby();
    assert.equal(room.liveRound, 87, `第 ${round} 轮回合数`);
  }
  assert.equal(store.disk.get(CP_ID), original, '没有任何新一轮 capture 时，检查点应逐字节保持不变');
});

test('恢复后如果抓到新检查点，会用新内容覆盖（不会永远用旧的）', async () => {
  const cp = checkpoint(50);
  const store = makeStore(cp);
  const { persister, room } = boot(store, 50);
  await persister.restoreLocal(room, { kind: 'local', id: CP_ID, seed: SEED, matchNo: MATCH_NO }, []);
  // 模拟对局继续推进后的一次真实 capture：persister.capture() 会写 store.saveCheckpoint
  const next = checkpoint(51);
  store.disk.set(CP_ID, JSON.stringify(next));
  const fresh = await store.loadCheckpoint(CP_ID);
  assert.equal(fresh.value.match.round, 51, '新检查点要能覆盖旧的');
  // 再重启一次，读到的必须是新的那份
  const second = boot(store, 51);
  const ok = await second.persister.restoreLocal(second.room, { kind: 'local', id: CP_ID, seed: SEED, matchNo: MATCH_NO }, []);
  assert.equal(ok, true);
  assert.equal(second.room.liveRound, 51, '下一轮重启应当用新检查点的回合数');
});

test('检查点真丢了（文件不存在）时，恢复失败但不崩，房间与窗口仍保留', async () => {
  const cp = checkpoint(30);
  const store = makeStore(cp);
  store.disk.clear();                        // 假设存档已经没了
  store.deleted.length = 0;
  const { persister, room } = boot(store, 30);
  const ok = await persister.restoreLocal(room, { kind: 'local', id: CP_ID, seed: SEED, matchNo: MATCH_NO }, []);
  assert.equal(ok, false, '没有检查点就恢复不了');
  assert.equal(room.soloHold.until, 1_796_086_400_000, '即使对局恢复失败，24 小时保存窗口也必须还在');
  assert.equal(room.liveRound, 0, '没恢复成功不能谎报回合数');
});
