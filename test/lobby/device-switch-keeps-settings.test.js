// test/lobby/device-switch-keeps-settings.test.js —— 换设备接管座位时，玩家设置必须跟着走
// （维护者 2026-12-01：「玩家反馈依然会出现更换设备后保存的甄选干员还有干员设置的皮肤和技能模组都变成空了」）。
//
// 现场：
//   换设备 = 新会话（空）+ 同账号接管同一个座位。
//   座位一直带着这些设置（`SEAT_FIELDS`：loadout / ops / notOwned / diy / card + 各自的 *Cs，
//   皮肤是座位上的独立字段 `skins`）；而**新会话是空的** —— `session.loadout / diy / skins` 全是 null。
//   老代码在接管分支里只改了 `seat.playerId / name / connected`，一个设置字段都没搬。
//   客户端又只在「用户主动修改」时才会上报这些设置，于是新设备上：
//     甄选干员（diy）= 空、干员皮肤（skins）= 空、技能模组（loadout）= 空。
//
// 修法：接管时把座位上的设置整份灌进新会话（顺序在改 `playerId` 之前 —— 这些设置属于座位）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../../server/lobby.js', import.meta.url), 'utf8');

test('接管座位时把座位上的设置整份搬到会话', () => {
  // 定位接管分支
  const iTakeover = SRC.indexOf('// 把座位交给当前会话');
  assert.ok(iTakeover > 0, '要能找到接管分支');
  const block = SRC.slice(iTakeover, iTakeover + 2600);

  assert.match(block, /for \(const k of SEAT_SETTING_FIELDS\)[\s\S]{0,120}session\[k\] = seat\[k\];/,
    `接管时必须把座位设置搬到会话：\n${block.slice(0, 400)}`);
  assert.match(block, /seat\.skins[\s\S]{0,80}session\.skins = seat\.skins/,
    '皮肤是座位上的独立字段，也要一起搬');
});

test('搬迁发生在改 playerId 之前（设置属于座位，不属于旧会话）', () => {
  const iTakeover = SRC.indexOf('// 把座位交给当前会话');
  const block = SRC.slice(iTakeover, iTakeover + 2600);
  const iSettings = block.indexOf('SEAT_SETTING_FIELDS');
  const iPid = block.indexOf('seat.playerId = session.playerId');
  assert.ok(iSettings > 0 && iPid > 0, '两个动作都要在');
  assert.ok(iSettings < iPid, '先把设置搬进会话，再改座位归属');
});

test('SEAT_SETTING_FIELDS 覆盖了全部玩家设置（含甄选干员 / 技能模组 / 潜能练度 / 名片）', () => {
  const m = /export const SEAT_SETTING_FIELDS = Object\.freeze\(\[([\s\S]*?)\]\)/.exec(SRC);
  assert.ok(m, '要导出 SEAT_SETTING_FIELDS');
  const fields = m[1].split(',').map((s) => s.trim().replace(/['"]/g, '')).filter(Boolean);
  for (const need of ['loadout', 'ops', 'notOwned', 'diy', 'card', 'loadoutCs', 'notOwnedCs', 'diyCs']) {
    assert.ok(fields.includes(need), `SEAT_SETTING_FIELDS 必须包含 ${need}`);
  }
});

test('会话设置确实会被下发给客户端（搬过去才有用）', () => {
  for (const k of ['loadout', 'ops', 'notOwned', 'diy', 'skins']) {
    assert.match(SRC, new RegExp(`${k}: session\\.${k} \\|\\| null`),
      `${k} 必须出现在 per-session 视图里，否则搬过去客户端也看不到`);
  }
});

test('接管时重置断线窗口相关状态（新会话此刻是在线的）', () => {
  const iTakeover = SRC.indexOf('// 把座位交给当前会话');
  const block = SRC.slice(iTakeover, iTakeover + 2600);
  assert.match(block, /session\.disconnectedAt = null/, '新会话不是「断线中」');
  assert.match(block, /session\.matchHeld = false/, '新会话不该继承旧会话的 matchHeld');
});
