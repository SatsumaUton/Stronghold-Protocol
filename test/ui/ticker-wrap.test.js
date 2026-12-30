// 2026-12-12（玩家：本回合诅咒 + 侵蚀词条拼成一行，换行后第二行被 ticker 高度裁掉）：
// 服务端已改成多条分开发（见 test/match/echoDive.integration.test.js），这里钉住 ticker 自身：
// 允许两行、按两行高度留位置，并且文字可以换行而不是撑出后被裁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const css = readFileSync(path.join(ROOT, 'public/css/screens/game.css'), 'utf8');

test('ticker 允许两行：高度按两行留，文字可换行（不再 nowrap）', () => {
  assert.match(css, /\.ticker \{[^}]*height:\s*\.38rem;/, 'ticker 高度要能容纳两行');
  assert.match(css, /\.ticker__line \{[^}]*white-space:\s*normal;/, 'ticker 行要允许换行');
  assert.match(css, /\.ticker__line \{[^}]*line-height:\s*1\.12;/, '两行之间要留出行高，避免第二行被裁');
  assert.match(css, /\.ticker__line \.rt \{[^}]*min-width:\s*0;/, '文字 flex 项要能收缩换行');
});
