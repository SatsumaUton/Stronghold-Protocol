// test/ui/mobile-hud-tap-targets.test.js —— 手机上左下角那排按钮（设置 / 玩法说明 / 全屏 …）必须点得中
// （维护者 2026-12-01：「手机布局有些位置因为挤压无法[点击]其他的按钮，例如左下角的设置按钮」）。
//
// 为什么会被挤压（这是根因，不是某个元素写错了）：
//   `html { font-size: clamp(40px, min(100vw/19.2, 100vh/10.8), 240px) }` ——
//   整个界面按 **19.2rem 宽**画布设计。而
//       · 桌面 1920px  → 1rem = 100px → 恰好 19.2rem；
//       · iPad 竖屏 768 → 1rem = 40px → 恰好 19.2rem；
//       · **iPhone 竖屏 390 → 1rem = 40px → 只有 9.75rem**；
//       · **安卓竖屏 360 → 1rem = 40px → 只有 9.0rem**。
//   竖屏手机上 HUD 被挤进一半宽度：`.gm__gear` 的 `.56rem` 只剩 22px（触屏建议 ≥44px），
//   按钮间距只有 4px，手指按下去经常落到隔壁或被后画的东西盖住。
//
// 这条测试钉住三件事：
//   ① 左下角这一排的层级要压过 HUD 里的其它常驻层（buff 栏 2 / 盟约栏 5 / 顶栏 6），
//      同时仍低于详情面板（9）—— 面板该盖住它是正常的；
//   ② 按钮一多要能往上换行，不许横向溢出屏幕；
//   ③ 触屏 / 窄屏上按钮至少 40px、间距至少 6px。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const GAME = read('public/css/screens/game.css');
const PANELS = read('public/css/screens/game-panels.css');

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
const num = (v) => {
  const m = /^(-?[\d.]+)(rem|px)$/.exec(String(v || '').trim());
  return m ? Number(m[1]) : null;
};

test('左下角那一排的层级高于 HUD 的常驻层，但低于详情面板', () => {
  const cornerZ = Number(decl(ruleBody(GAME, '.gm__corner'), 'z-index'));
  assert.ok(Number.isFinite(cornerZ), '.gm__corner 必须显式给 z-index（否则 auto=0，会被后画的层盖住）');
  // 比它低的常驻层
  const buffZ = Number(decl(ruleBody(PANELS, '.echo-buffbar'), 'z-index'));
  const topZ = Number(decl(ruleBody(GAME, '.gtop'), 'z-index'));
  assert.ok(cornerZ > buffZ, `左下角(${cornerZ}) 必须高于 buff 栏(${buffZ})`);
  if (Number.isFinite(topZ)) assert.ok(cornerZ > topZ, `左下角(${cornerZ}) 必须高于顶栏(${topZ})`);
  // 详情面板是正常的面板层级，应当能盖住它
  const panelZ = Number(decl(ruleBody(PANELS, '.dpanel'), 'z-index'));
  assert.ok(Number.isFinite(panelZ) && panelZ > cornerZ, `详情面板(${panelZ}) 应当高于左下角(${cornerZ})`);
});

test('按钮一多要往上换行，不许横向溢出屏幕', () => {
  const body = ruleBody(GAME, '.gm__corner');
  assert.match(String(decl(body, 'flex-wrap')), /wrap/, '要给 flex-wrap（wrap-reverse：往上换行，不往战场里长）');
  assert.ok(decl(body, 'max-width'), '要给 max-width，否则按钮一多就横向溢出屏幕');
});

test('触屏 / 窄屏上按钮至少 40px、间距至少 6px', () => {
  // 找到触屏那条媒体查询块
  const i = GAME.indexOf('@media (pointer: coarse), (any-pointer: coarse), (max-width: 820px)');
  assert.ok(i > 0, '要有一条针对触屏 / 窄屏的媒体查询');
  const block = GAME.slice(i, i + 700);
  const gear = /\.gm__gear \{[^}]*\}/.exec(block);
  assert.ok(gear, '该媒体查询里要放大 .gm__gear');
  // width: max(.56rem, 40px) —— 取 px 那一档作为下限
  // ui-size.test.js 的可访问性约定：>32px 的尺寸地板写成
  //   max(.56rem, 32px, calc(40px * var(--sp-ui, 1)))   —— 先取缩放那一档，再退回两参数的老写法
  const w = /width:\s*max\([^,]+,\s*[\d.]+px,\s*calc\(([\d.]+)px \* var\(--sp-ui, 1\)\)\)/.exec(gear[0])
    || /width:\s*max\([^,]+,\s*([\d.]+)px\)/.exec(gear[0]);
  assert.ok(w, `.gm__gear 的宽度应当是 max(rem, Npx) 形式：${gear[0]}`);
  assert.ok(Number(w[1]) >= 40, `触屏按钮至少 40px，实际 ${w[1]}px`);
  const corner = /\.gm__corner \{[^}]*\}/.exec(block);
  assert.ok(corner, '该媒体查询里要给 .gm__corner 加间距');
  const gap = /gap:\s*max\([^,]+,\s*([\d.]+)px\)/.exec(corner[0]);
  assert.ok(gap && Number(gap[1]) >= 6, `触屏按钮间距至少 6px，实际 ${gap && gap[1]}px`);
});

test('顶栏三个栏位能收缩（挤压时不溢出到隔壁栏）', () => {
  const body = ruleBody(GAME, '.gtop__left, .gtop__center, .gtop__right');
  assert.ok(body, '要有 `.gtop__left, .gtop__center, .gtop__right` 的 min-width 规则');
  assert.equal(decl(body, 'min-width'), '0', '三个栏位必须 min-width: 0，否则内容会把栏位撑爆、盖住邻居');
});

test('很窄的屏上顶栏再收一档内边距（把空间还给按钮）', () => {
  const i = GAME.indexOf('@media (max-width: 520px)');
  assert.ok(i > 0, '要有 ≤520px 的顶栏收紧规则');
  const block = GAME.slice(i, i + 600);
  assert.match(block, /\.gtop \{[^}]*padding:/, '窄屏要收紧 .gtop 的 padding');
  assert.match(block, /\.gtop__band \{[^}]*minmax\(\.9rem/, '窄屏要把两个半幅的最小宽度再收一档');
});

test('设计基准与手机实际宽度的落差确实是「挤压」的成因（记录事实）', () => {
  // html 字号：clamp(40px, min(100vw / 19.2, 100svh / 10.8), 240px) * var(--sp-ui, 1)
  const m = /font-size:\s*calc\(clamp\((\d+)px,\s*min\(calc\(100vw \/ ([\d.]+)\),\s*calc\(100(?:s)?vh \/ ([\d.]+)\)\),\s*(\d+)px\)/.exec(
    read('public/css/theme.css'));
  assert.ok(m, 'theme.css 的 html 字号应当还是「按设计宽度算」的那条 clamp');
  const floor = Number(m[1]);
  const designW = Number(m[2]);
  const designH = Number(m[3]);
  const rem = (w, h) => Math.min(240, Math.max(floor, Math.min(w / designW, h / designH)));
  assert.equal(Math.round(rem(1920, 1080)), 100, '桌面 1920×1080 → 1rem = 100px（正好是设计基准）');
  assert.equal(Math.round(rem(768, 1024)), floor, 'iPad 竖屏 768 → 落在 40px 下限，可用宽度 = 19.2rem');
  // 竖屏手机只剩一半设计宽度 —— 这正是挤压的来源
  const phone = rem(390, 844);
  assert.equal(phone, floor, '390px 竖屏手机上 1rem 落到了 40px 下限');
  const widthRem = 390 / phone;
  assert.ok(widthRem < designW * 0.6, `竖屏手机可用设计宽度只有 ${widthRem.toFixed(2)}rem（基准 ${designW}rem）`);
});
