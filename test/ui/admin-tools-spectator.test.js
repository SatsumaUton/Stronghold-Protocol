// test/ui/admin-tools-spectator.test.js —— 观战 / 隐身观战的管理员工具界面（2026-12-12）。
//
// 维护者实测：观战状态下「召唤」页签永远显示「场上没有干员」—— 它读的是
// m.private.board，而观战替身根本没有 m.private。隐身观战又不在 room.spectators 里，
// 面板把它当成普通玩家，玩家级指令不带 targetId，服务端回 target_required。
//
// 判据必须与 adminGate.js 一致：room.hiddenWatch 也算观战；目标不是自己时，
// 召唤页签读目标玩家的准备期侦察棋盘（m.field 'n:<pid>'），并主动 g.watch 过去。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const UI = readFileSync(path.join(ROOT, 'public/js/ui/adminTools.js'), 'utf8');

test('观战判定包含隐身观战（room.hiddenWatch）', () => {
  assert.match(UI, /st\.room\?\.hiddenWatch === true/, '要读 room.hiddenWatch');
  const line = UI.split('\n').find((l) => l.includes('const isSpectatorAdmin ='));
  assert.ok(line, '找不到 isSpectatorAdmin');
  assert.match(line, /hiddenWatch/, 'isSpectatorAdmin 必须认 hiddenWatch');
  assert.match(line, /spectatorIds\.includes\(myId\)/, '普通观战席仍按 spectators 判定');
});

test('召唤页签：目标不是自己时读目标的 m.field 棋盘，而不是空的 m.private', () => {
  const block = UI.slice(UI.indexOf('const boardChess = (() => {'));
  const head = block.slice(0, 900);
  assert.match(head, /viewField\.fieldId === `n:\$\{boardTarget\}`/, '只认目标玩家的准备期棋盘');
  assert.match(head, /Array\.isArray\(viewField\.units\)/, '读 m.field.units');
  assert.match(head, /p\.defId \|\| p\.id/, '侦察单位用 defId（spawn 单位的 id 是 uid）');
  assert.match(head, /p\.area === 'board'/, '只列场上干员，不列手牌/暂存');
});

test('目标不是自己时主动 g.watch 到目标的准备期棋盘（观战/队友都允许）', () => {
  const block = UI.slice(UI.indexOf("if (!open || tab !== 'token'"));
  const head = block.slice(0, 900);
  assert.match(head, /net\.send\('g\.watch', \{ fieldId: `n:\$\{boardTarget\}` \}\)/, '要发 g.watch n:<pid>');
  assert.match(head, /viewPhase === 'COMBAT'/, '战斗中没有准备期棋盘，不要发');
});
