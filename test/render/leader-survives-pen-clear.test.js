// test/render/leader-survives-pen-clear.test.js —— 预览列表变化**不该**把场上领袖（BOSS 模型）一起销毁
// （维护者 2026-11-30：「隐藏核心第 15 回合准备阶段看不到隐藏 BOSS」，附 leader-diag 现场日志）。
//
// 现场日志的关键时序（简化）：
//   1581851ms  stand           {"found":true,"key":"enemy_9013_acstmk","at":[3,10]}
//   1581851ms  setLeader-done  {"key":"enemy_9013_acstmk@3,10","hidden":false,"vk":"bossPrep"}   ← 建好了
//   1592961ms  pen-list        {"n":15,"sigChanged":false,...}                                   ← 签名没变，没重建
//   1703577ms  pen-list-noboss {"n":0}                                    ← 战斗开始，预览清空
//   1720107ms  pen-list-noboss {"n":13} ... setLeader-skip {"key":null}   ← 回来时没有 boss 条目，建不出来
//
// 根因：`clearPen()` 末尾无条件调 `clearLeader()`。而 `setPenList` 在**任何**签名变化时都会先 `clearPen()`，
//   于是「战斗开始 → 预览清空」这一步顺手把领袖视图 `destroy()` 掉了。等回到 bossPrep，
//   `nextEnemies` 里已经没有 boss 条目，`setLeader(null)` 也救不回来 —— 玩家就再也看不到模型。
//
// 修法：`clearPen()` 不再销毁领袖；领袖的生死只由 `setLeader()` 决定（它在需要时自己 `clearLeader()`）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const APP = read('public/js/render/app.js');

/** 取一个函数的函数体（从 `function name(` 到下一个同级 `function` 或文件尾）。 */
function bodyOf(name) {
  const i = APP.indexOf(`  function ${name}(`);
  assert.ok(i >= 0, `找不到 ${name}`);
  const rest = APP.slice(i + 1);
  const end = rest.indexOf('\n  function ');
  return end >= 0 ? rest.slice(0, end) : rest;
}

/** 去注释。 */
const stripped = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n')
  .map((l) => (l.trim().startsWith('//') ? '' : l)).join('\n');

test('clearPen 不再销毁领袖', () => {
  const body = stripped(bodyOf('clearPen'));
  assert.doesNotMatch(body, /clearLeader\(\)/,
    'clearPen 里不能再有 clearLeader() —— 那会让每次预览刷新都销毁场上的 BOSS 模型');
});

test('clearPen 仍然清掉预览里的棋子（没把原有职责一起删掉）', () => {
  const body = stripped(bodyOf('clearPen'));
  assert.match(body, /penViews\.clear\(\)/, '预览棋子要照旧清空');
  assert.match(body, /penSig = null/, '签名要照旧重置');
});

test('领袖的生死仍由 setLeader 决定（它会自己清理旧的）', () => {
  const body = stripped(bodyOf('setLeader'));
  assert.match(body, /clearLeader\(\)/, 'setLeader 换人 / 变为 null 时必须销毁旧的领袖视图');
  assert.match(body, /if \(!stand\)/, '没有 stand 时要能清掉');
});

test('setPenList 仍然在签名变化时重建预览（不受影响）', () => {
  const body = stripped(bodyOf('setPenList'));
  assert.match(body, /clearPen\(\)/, '签名变化时要清预览');
  assert.match(body, /setLeader\(/, '并且重新设置领袖');
});

test('隐藏分支恢复可见性（配套修复：曾被隐藏的 view 能重新显示）', () => {
  const body = stripped(bodyOf('hidePenView'));
  // hidden=false 分支要把 visible 恢复成 true —— 否则「建 view 时先隐藏、之后只清 culled」的路径永远不可见
  assert.match(body, /visible = true/, '恢复显示时必须把 root/hud 等的 visible 置回 true');
  assert.match(body, /culled = undefined/, '同时要让视口裁剪重新判定');
});
