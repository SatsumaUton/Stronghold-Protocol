// 玩家 12「保存的干员调配设置被还原」回归（2026-12-03）。
//
// welcome 带的是**这一局 / 这一内容版本的视图**（session.loadout，按棋盘 id），不是账号按干员
// 保存的 `byChar`。旧实现无条件 `byChar = null`，下一次持久化就把缩减后的视图当整份设置写回，
// 经 migrateSettings 用「第二期下半」的映射重建时跨版本串号 / 条目变少；服务端
// mass_removal_guard 于是 409，客户端 409 处理再把云端旧值写回 localStorage —— 玩家看到「被还原」。
//
// 这里锁住：本地/云端已有按干员的设置时，welcome 的会话视图不能动它。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createStore } from '../../public/js/store.js';
import { installLoadoutSync } from '../../public/js/ui/loadoutSync.js';
import { cultivationCharIds } from '../../shared/protocol.js';

const CHESS = JSON.parse(readFileSync(new URL('../../data/chess.json', import.meta.url)));
const BACKUPS = JSON.parse(readFileSync(new URL('../../data/backups.json', import.meta.url)));
const IDS = cultivationCharIds(CHESS, BACKUPS);

const C1 = 'chess_char_1_01_a';
const C2 = 'chess_char_1_02_a';
const CHAR1 = CHESS[C1].charId;
const CHAR2 = CHESS[C2].charId;

const noTimers = { setTimeout: () => 0, clearTimeout: () => {} };

function harness(target) {
  const listeners = new Map();
  const net = {
    status: 'online',
    sent: [],
    on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name); },
    emit(name, msg = {}) { listeners.get(name)?.(msg); },
    async request(t, fields) { net.sent.push({ t, ...fields }); return { t: 'ok' }; },
  };
  const sync = installLoadoutSync({
    net, timers: noTimers, target,
    getChessReady: async () => CHESS,
    getBackupsReady: async () => BACKUPS,
    lookupChess: (id) => CHESS[id],
    operatorIds: () => IDS,
  });
  return { net, sync };
}

const fresh = (extra = {}) => createStore({
  entries: {}, byChar: {}, ops: {}, notOwnedChars: [], open: true, sync: 'idle', ...extra,
});

test('welcome 的会话视图不覆盖已有的按干员设置（玩家 12 的「被还原」）', async (t) => {
  const target = fresh({
    entries: { [C1]: { skill: 0 } },
    byChar: { [CHAR1]: { skill: 0 } },
  });
  const h = harness(target);
  t.after(h.sync.dispose);

  // 服务端回送的是另一份（例如另一个内容版本 / 另一局）的视图
  h.net.emit('welcome', { loadout: { [C2]: { skill: 0 } } });

  assert.deepEqual(target.get().byChar, { [CHAR1]: { skill: 0 } }, '权威的 byChar 不能被清空');
  assert.deepEqual(target.get().entries, { [C1]: { skill: 0 } }, '屏幕视图不能被会话视图顶掉');

  // 推送（room.loadout → 节点）仍按权威设置走，不会把缩减后的会话视图当成整份设置
  await h.sync.flush();
  assert.deepEqual(h.net.sent, [{ t: 'room.loadout', entries: { [C1]: { skill: 0 } }, ops: {} }]);
});

test('全新设备（本地还没有 byChar）仍然采用 welcome 的设置，跨设备同步不退化', async (t) => {
  const target = fresh();
  const h = harness(target);
  t.after(h.sync.dispose);

  h.net.emit('welcome', { loadout: { [C1]: { skill: 1 } } });

  assert.deepEqual(target.get().entries, { [C1]: { skill: 1 } }, '没有权威设置时要采用服务端的值');
  assert.equal(target.get().byChar, null, '标记为待迁移（v1 视图）');
});
