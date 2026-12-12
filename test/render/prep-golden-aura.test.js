// test/render/prep-golden-aura.test.js —— 金色/精英光晕只在战斗中出现（2026-12-12）。
//
// 维护者截图：一个金色干员在准备阶段就带着金色光晕。`UnitView` 的 elite aura 是战斗特效，
// 以前 render 里没有看 `this.prep`，所以准备阶段也一直画。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const src = readFileSync(path.join(ROOT, 'public/js/render/units.js'), 'utf8');

test('UnitView 的 elite aura 在 prep 里隐藏，战斗里照常显示', () => {
  const block = src.slice(src.indexOf('// elite aura'));
  assert.match(block, /this\.aura\.visible = !this\.prep/, '★ 准备阶段必须隐藏金色光晕');
  assert.match(block, /if \(!this\.prep\) \{[\s\S]{0,160}this\.aura\.alpha/, '战斗里保留原来的呼吸/缩放');
});
