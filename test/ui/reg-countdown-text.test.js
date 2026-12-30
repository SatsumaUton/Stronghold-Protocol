// test/ui/reg-countdown-text.test.js —— 主题包（可露希尔 / 乌萨斯齐心团…）的倒计时不许卡在 99
// （维护者 2026-11-30：「使用可露希尔主题的时候右上角的倒计时高于 100 时一直显示 99」）。
//
// 根因：ui/prefab/hud.js 的 RegCountdown 里把剩余秒数写成 `Math.min(99, …)` —— 硬截断在 99。
//   普通倒计时（ui/components.js 的 Countdown）用的是 `Math.min(999, …)`，两处不一致。
//   深潜 / 长准备阶段的剩余时间本来就可能上百秒（准备时间按回合计，boss 关更长），
//   于是倒计时从第 100 秒起就一直停在 99，玩家看不出还剩多少。
//
// 这份测试读源码 + 跑同一段格式化逻辑，钉住「三位数能显示、两位以下仍补零」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const HUD = read('public/js/ui/prefab/hud.js');
const COMPONENTS = read('public/js/ui/components.js');

/** 取 RegCountdown 里给 _textCountDown 的那行。 */
function countdownLine() {
  const i = HUD.indexOf("const text = ref(prefab, '_textCountDown');");
  assert.ok(i > 0, '找不到 _textCountDown 的赋值处');
  const end = HUD.indexOf('\n', HUD.indexOf('texts.set(text', i));
  return HUD.slice(i, end);
}

test('倒计时不再硬截断在 99', () => {
  const line = countdownLine();
  assert.doesNotMatch(line, /Math\.min\(99,/, '不能再有 Math.min(99, …) —— 那就是「高于 100 一直显示 99」的原因');
});

test('上限与普通倒计时一致（999）', () => {
  const line = countdownLine();
  assert.match(line, /Math\.min\(999,/, '主题包倒计时的上限要和 ui/components.js 的 Countdown 一样是 999');
  // 普通倒计时那边的写法作为基准
  assert.match(COMPONENTS, /String\(Math\.min\(999, remain\)\)\.padStart\(2, '0'\)/,
    '普通倒计时用 Math.min(999, remain) —— 两边必须一致');
});

test('仍保留两位补零（个位数显示成 05）', () => {
  assert.match(countdownLine(), /padStart\(2, '0'\)/, '补零逻辑不能丢');
});

test('格式化行为：100 / 120 / 200 都真的显示出来', () => {
  // 与 hud.js 现在那行等价的实现
  const fmt = (remain) => (remain == null ? '' : String(Math.min(999, Math.max(0, remain))).padStart(2, '0'));
  assert.equal(fmt(5), '05');
  assert.equal(fmt(45), '45');
  assert.equal(fmt(99), '99');
  assert.equal(fmt(100), '100', '第 100 秒必须显示 100，不是 99');
  assert.equal(fmt(120), '120');
  assert.equal(fmt(200), '200');
  assert.equal(fmt(999), '999');
  assert.equal(fmt(1000), '999', '极端值仍有上限，不会把格子撑爆');
  assert.equal(fmt(null), '', '无倒计时时不显示数字');
});
