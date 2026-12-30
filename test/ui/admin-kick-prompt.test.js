// test/ui/admin-kick-prompt.test.js —— 管理员不能被移出房间的界面提示（2026-12-12）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

test('服务端 detail admin-immune 翻成「管理员不能被移出房间」', () => {
  const src = read('public/js/ui/toasts.js');
  assert.match(src, /err\.detail === 'admin-immune'[\s\S]{0,80}管理员不能被移出房间/);
});

test('房间页与对局 HUD 对管理员成员禁用移除按钮，并用同一个提示语', () => {
  const room = read('public/js/screens/room.js');
  assert.match(room, /seat\.admin === true[\s\S]{0,240}管理员不能被移出房间/, '座位卡');
  assert.match(room, /s\.admin === true[\s\S]{0,240}管理员不能被移出房间/, '观战席');
  const hud = read('public/js/ui/hud.js');
  assert.match(hud, /s\.admin === true[\s\S]{0,240}管理员不能被移出房间/, '对局内观战席');
});

test('管理员无视普通观战人数上限：房间页与公开列表都不再置灰', () => {
  const room = read('public/js/screens/room.js');
  // 赛事房不限人数（room.unlimitedSpectators）在 2026-12-21 加进了同一个判断；
  // 这里钉住三件事：管理员豁免、赛事房豁免、普通房仍按 spectatorSeatLimit 判。
  assert.match(room, /if \(!admin && room\?\.unlimitedSpectators !== true && \(facts\?\.spectators\?\.length \|\| 0\) >= spectatorSeatLimit/, '转为观战');
  assert.match(room, /spectateSwitchReason\(room, facts, myId, adminId\)/, '房间页传入管理员标记');
  const list = read('public/js/ui/roomList.js');
  assert.match(list, /!isAdmin && started && Number\.isFinite\(row\.maxSpectators\)/, '公开列表观战按钮');
  assert.match(list, /isAdmin=\$\{adminId\}/, '公开列表传入管理员标记');
});
