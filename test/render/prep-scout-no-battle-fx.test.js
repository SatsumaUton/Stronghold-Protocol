// 只读侦察棋盘（battleMeta.prep）是准备阶段，不是战斗：不能同步官方技能 / 天赋循环，
// 否则空弦、隐德来希、卡涅利安这类带被动/开关天赋的棋子会在准备阶段挂上战斗特效。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const src = readFileSync(path.join(ROOT, 'public/js/render/app.js'), 'utf8');

test('只读侦察棋盘不运行技能/天赋特效同步', () => {
  const i = src.indexOf('const prepBoard = battleMeta?.prep === true;');
  assert.ok(i >= 0, 'frame loop must identify a prep scouting board');
  const block = src.slice(i, i + 1400);
  assert.match(block, /if \(!prepBoard\) \{[\s\S]{0,240}pluginFx\.sync\(views\.values\(\)\); wiring\.sync\(views\.values\(\)\);/, 'prep 棋盘不能调用 pluginFx/wiring.sync');
  assert.match(block, /if \(ofx\.active && !prepBoard\)/, 'prep 棋盘不更新官方战斗特效');
});
