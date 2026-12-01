// test/ui/buffbar-follows-bond-strip.test.js —— buff 栏必须**跟着盟约栏的真实下沿**排，不能写死 top
// （维护者 2026-12-01：「安卓手机中当有很多盟约时依然会挡住 BUFF 栏，修正」）。
//
// 为什么写死 top 一定会失败：
//   buff 栏原来是 `top: 2.3rem`，照的是**默认盟约栏**（`top: 1.36rem` + 下沿 2.16rem + 间距）。
//   但盟约栏的真实高度由内容决定，下面任何一条都会把下沿顶过 2.3rem：
//     · 盟约名换行 → `.bslot` 变高（已在 CSS 里改成 nowrap 截断，但那是另一层保险）；
//     · HUD 变体把整条盟约栏下移（联防守家 1.8rem / 竖屏 5–20 人房 3.2rem / 两者 4.2rem）；
//     · 观战别人时前面还多一个「👁 名字」胶囊。
//   而盟约栏 `z-index: 5` 高于 buff 栏的 `2` —— 一旦重叠就是**盟约压住 buff 圆片**。
//   所以改成运行时量 `.gm__bonds` 的真实下沿，把 buff 栏排在它下面；量不到就退回 CSS 默认值。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const SRC = read('public/js/ui/echoStatus.js');
const GAME = read('public/css/screens/game.css');

function ruleBody(css, selector) {
  const i = css.indexOf(selector + ' {');
  if (i < 0) return null;
  const start = css.indexOf('{', i) + 1;
  const end = css.indexOf('}', start);
  if (end < 0) return null;
  return css.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, '');
}

test('buff 栏在运行时量盟约栏的下沿，并把 top 排在它下面', () => {
  assert.match(SRC, /const BONDS = '\.gm__bonds'/, '要定义盟约栏选择器 .gm__bonds');
  assert.match(SRC, /querySelector\(BONDS\)/, '要用它去找盟约栏');
  assert.match(SRC, /getBoundingClientRect\(\)/, '要用真实几何量下沿（不是猜内容高度）');
  assert.match(SRC, /mine\.style\.top\s*=\s*`\$\{Math\.round\(r\.bottom \+ GAP\)\}px`/,
    '要把本栏的 top 设成「盟约栏下沿 + 间隙」');
  assert.match(SRC, /const GAP = 6/, '要留出一点间隙，别紧贴');
});

test('量不到时退回 CSS 默认值（没有盟约栏 / 栏被收起 / 不在游戏里）', () => {
  // 三个兜底分支都必须把行内样式清掉，否则会一直停在一次错误的测量上
  const clears = SRC.match(/mine\.style\.top = ''/g) || [];
  assert.ok(clears.length >= 3, `至少要三处清空（无盟约栏 / 高度为 0 / 卸载），实际 ${clears.length}`);
  assert.match(SRC, /if \(!\(r\.height > 0\) \|\| !\(r\.bottom > 0\)\)/, '高度为 0 要当成「量不到」');
});

test('几何变化要重新量（换尺寸 / 转屏 / 盟约数量变化）', () => {
  assert.match(SRC, /new ResizeObserver/, '要监听盟约栏尺寸变化');
  assert.match(SRC, /addEventListener\('resize'/, '要监听窗口 resize');
  assert.match(SRC, /addEventListener\('orientationchange'/, '要监听转屏');
  // 卸载时断开，避免每次进出对局都留一个观察者
  assert.match(SRC, /ro\?\.disconnect\(\)/, '卸载要断开 ResizeObserver');
});

test('盟约名不许换行（栏高恒定，下沿不会被名字撑高）', () => {
  const body = ruleBody(GAME, '.bslot .bond__name');
  assert.ok(body, '要有 `.bslot .bond__name` 的规则');
  assert.match(body, /white-space:\s*nowrap/, '盟约名必须 nowrap');
  assert.match(body, /text-overflow:\s*ellipsis/, '过长要截断成省略号（全名交给 title）');
});

test('CSS 里仍保留一个可用的默认 top（JS 没跑起来时的兜底）', () => {
  const body = ruleBody(read('public/css/screens/game-panels.css'), '.echo-buffbar');
  assert.ok(body, '要能找到 .echo-buffbar 规则');
  assert.match(body, /top:\s*2\.3rem/, '默认 top 仍要在（2.3rem = 默认盟约栏下沿 + 间距）');
});
