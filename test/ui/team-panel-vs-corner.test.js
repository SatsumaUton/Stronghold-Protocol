// test/ui/team-panel-vs-corner.test.js —— 队伍面板（4 名玩家的信息）不许长到左下角那排按钮上
// （维护者 2026-12-01：「安卓手机中，左下角设置那几个按钮会遮挡 4 个人时的玩家信息」）。
//
// 根因（数值都在下面这条测试里复算一遍）：
//   队伍面板按 `--dock-team-rows: 4` 设计，`top 2.36rem` + 4 行 `.8rem` + 3 个 `.14rem` 间距
//   = 下沿 5.98rem。可每行真正的高度由内容决定：带「预约盟约」标签 / 救援按钮 / 前往查看按钮的
//   一行能到 ~1.3rem，4 行就顶到 ~7.98rem。
//   而矮屏上（安卓横屏 + 浏览器工具栏，可视高度常只有 300–460px = 7.5–11.5rem）这个下沿
//   会一路长到左下角那排按钮上（`.gm__corner`：bottom .24rem + 按钮 40px → 上沿距底 1.24rem）。
//   `.gm__corner` 的层级更高（8），于是玩家的名字 / 生命被按钮盖住。
//
// 修法与 `--many`（>4 人）同一套：矮屏上「收行距 → 硬封顶 + 内部滚动」，永远停在按钮上方。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const GAME = read('public/css/screens/game.css');

/** 取一条规则块（`.selector { … }`）的正文（已去注释）。 */
function ruleBody(css, selector) {
  const i = css.indexOf(selector + ' {');
  if (i < 0) return null;
  const start = css.indexOf('{', i) + 1;
  const end = css.indexOf('}', start);
  if (end < 0) return null;
  return css.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, '');
}
function decl(body, prop) {
  if (!body) return null;
  const m = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+);`).exec(body);
  return m ? m[1].trim() : null;
}
const remOf = (v) => { const m = /^(-?[\d.]+)rem$/.exec(String(v || '').trim()); return m ? Number(m[1]) : null; };

/** `.gm` 上的 dock 变量（设计基准）。 */
function dockVar(name) {
  const body = ruleBody(GAME, '.gm, .testconsole');
  const m = new RegExp(`--${name}\\s*:\\s*([\\d.]+)`).exec(String(body || ''));
  assert.ok(m, `.gm 上应当有 --${name} 变量`);
  return Number(m[1]);
}

/** 左下角那排按钮的上沿距屏幕底多少 rem（bottom + 高度）。 */
function cornerTopFromBottom() {
  const corner = ruleBody(GAME, '.gm__corner');
  const bottom = remOf(decl(corner, 'bottom'));
  assert.ok(bottom != null, '.gm__corner 要有 rem 的 bottom');
  // 触屏媒体查询里把按钮放大到 min 40px；1rem 在手机上恒为 40px ⇒ 取 1rem 作为保守上界
  return bottom + 1;
}

test('前提：4 行队伍面板按设计就占掉 5.98rem，且每行可长到 ~1.3rem', () => {
  const top = dockVar('dock-team-top');
  const avatar = dockVar('dock-team-avatar');
  const gap = dockVar('dock-team-gap');
  const rows = dockVar('dock-team-rows');
  assert.equal(rows, 4, '队伍面板按 4 行设计（正好是维护者说的「4 个人」）');
  const nominal = top + rows * avatar + (rows - 1) * gap;
  assert.ok(Math.abs(nominal - 5.98) < 0.01, `4 行的设计下沿应当是 5.98rem，实际 ${nominal.toFixed(2)}`);
  // 带标签 / 救援按钮时一行更高 —— 4 行能顶到 ~7.98rem，这才是盖住按钮的原因
  const fat = top + rows * 1.3 + (rows - 1) * gap;
  assert.ok(fat > 7.5, `带内容的 4 行下沿约 ${fat.toFixed(2)}rem`);
});

test('矮屏上队伍面板封顶，永远停在左下角按钮上方', () => {
  const i = GAME.indexOf('@media (max-height: 520px)');
  assert.ok(i > 0, '要有 ≤520px 的矮屏规则');
  const block = GAME.slice(i, i + 700);
  const team = /\.team \{[^}]*\}/.exec(block);
  assert.ok(team, '矮屏规则里要约束 .team');
  const bottom = remOf((/bottom:\s*([\d.]+rem)/.exec(team[0]) || [])[1]);
  assert.ok(bottom != null, `.team 在矮屏上要有 rem 的 bottom：${team[0]}`);
  const clearance = cornerTopFromBottom();
  assert.ok(bottom > clearance,
    `队伍面板的 bottom(${bottom}rem) 必须大于左下角按钮的上沿(${clearance}rem) —— 否则又会压在一起`);
  assert.match(team[0], /overflow-y:\s*auto/, '封顶之后要能滚动（不能把后面的玩家直接裁掉）');
});

test('矮屏上先把行距与头像收一档（常见尺寸下不用滚动就放得下）', () => {
  const i = GAME.indexOf('@media (max-height: 620px)');
  assert.ok(i > 0, '要有 ≤620px 的矮屏规则');
  const block = GAME.slice(i, i + 500);
  assert.match(block, /\.team \{[^}]*gap:/, '要收紧 .team 的行距');
  assert.match(block, /\.team \.pavatar \{[^}]*--pa:/, '要收紧队伍头像尺寸');
});

test('矮屏上把阵亡行的救援块收小（死亡行变高才是第 3、4 行被盖的直接原因）', () => {
  // 维护者原话：「横屏，第三和第四个玩家，当玩家死亡时显示框更长」
  // ReviveAction 给阵亡行加「按钮 .32rem + margin .04rem」（非精简再加原因小字）→ 行高 .8 → 1.16–1.33rem
  const base = GAME.slice(GAME.indexOf('@media (max-height: 620px)'));
  const block = base.slice(0, 1200);
  assert.match(block, /\.team-rescue-action \{[^}]*margin-top:/, '矮屏要收紧救援块的上边距');
  assert.match(block, /\.team-rescue-action \.btn \{[^}]*min-height:\s*max\(\.26rem,\s*20px\)/,
    '矮屏要把救援按钮压到 .26rem（20px 下限）');
  assert.match(block, /\.team-rescue-action > small \{\s*display:\s*none/, '矮屏要隐掉原因小字（它只在点不了时有意义）');
});

test('兜底：矮屏上用视口高度直接限制队伍面板，不依赖内容假设', () => {
  const i = GAME.indexOf('@media (max-height: 620px)');
  assert.ok(i > 0, '要有 ≤620px 的矮屏规则');
  // 找到那条含 calc(100% ...) 的兜底
  const tail = GAME.slice(i);
  const m = /\.team \{[^}]*bottom:\s*max\(1\.9rem,\s*calc\(100% - 2\.36rem - 11rem\)\)[^}]*\}/.exec(tail);
  assert.ok(m, `要有「按视口高度封顶」的兜底规则：${(tail.match(/\.team \{[^}]*\}/) || [''])[0]}`);
  assert.match(m[0], /overflow-y:\s*auto/, '封顶后要能滚动');
});

test('桌面（高 ≥ 620px）不受影响：默认那条 .team 规则还是原样', () => {
  const body = ruleBody(GAME, '.team');
  assert.equal(remOf(decl(body, 'top')), 2.36, '默认 top 仍是 2.36rem');
  assert.equal(decl(body, 'overflow-y'), null, '默认不能变成滚动容器（会裁掉表情气泡）');
  assert.equal(decl(body, 'pointer-events'), 'none', '默认仍不拦点击');
});

test('层级前提：左下角那排确实高于队伍面板（所以必须靠位置分开，不能靠层级）', () => {
  const cornerZ = Number(decl(ruleBody(GAME, '.gm__corner'), 'z-index'));
  const teamZ = decl(ruleBody(GAME, '.team'), 'z-index');
  assert.ok(Number.isFinite(cornerZ), '.gm__corner 要有 z-index');
  assert.equal(teamZ, null, '队伍面板没有 z-index（auto=0）');
  assert.ok(cornerZ > 0, '所以按钮会盖住队伍面板 —— 只能靠「位置分开」来保证看不到遮挡');
});
