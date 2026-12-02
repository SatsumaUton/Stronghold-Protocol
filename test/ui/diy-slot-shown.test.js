// 「自选编队确认了但看不到刚选的干员」回归测试（维护者 2026-12-02）。
//
// 现象：在 自选编队 里选干员 → 确认 → 那一格退回空白「+」，玩家以为没选中。
// 根因：DiyOverviewView 里 `const unit = pick ? backups?.units?.[pick.charId] : null`，
//       unit 缺失时整格渲染成空白「+」。保存其实是成功的（localStorage 里有记录）。
// 期望：unit 缺失但有 pick 时，槽位仍显示该干员的名字（+ 警告图标）。
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DiyOverviewView } from '../../public/js/screens/diyDeck.js';

// diyData() 在 diyDeck.js 内部读全局 data，构造一份「backups.units 缺该干员」的数据需要改模块级状态。
// 因此这里按可观察的结构断言（渲染分支、取名字段顺序、样式），而不是渲染整棵树：
// 这三条一旦被改回去，「确认了却看不到」就会复发。
describe('自选编队：已选但本版缺卡的槽位', () => {
  test('DiyOverviewView 导入了 pickName，且槽位里带 diy-ov__pickname（行为可回归）', async () => {
    const src = await import('node:fs').then((m) => m.readFileSync(
      new URL('../../public/js/screens/diyDeck.js', import.meta.url), 'utf8'));
    assert.match(src, /function pickName\(/, '要有 pickName：unit 缺失时用它取名字');
    assert.match(src, /diy-ov__pickname/, '槽位里要渲染名字，不能整格空白');
    // 名字必须挂在 pick 存在时（不是无条件渲染）
    assert.match(src, /\$\{pick \? html`<span class="diy-ov__pickname"/, '名字只在有 pick 时渲染');
  });

  test('pickName 的取名字段顺序：backups.diy → chess → units → charId', async () => {
    const src = await import('node:fs').then((m) => m.readFileSync(
      new URL('../../public/js/screens/diyDeck.js', import.meta.url), 'utf8'));
    const body = src.slice(src.indexOf('function pickName('), src.indexOf('export function DiyOverviewView'));
    const iDiy = body.indexOf('backups?.diy?.operators');
    const iChess = body.indexOf('chess?.[charId]');
    const iUnits = body.indexOf('backups?.units?.[charId]');
    const iFallback = body.indexOf('|| charId');
    assert.ok(iDiy > 0 && iChess > iDiy && iUnits > iChess && iFallback > iUnits, '取名字段要有兜底顺序');
  });

  test('样式表里有 .diy-ov__pickname，且字号跟随文字大小（var(--t)）', async () => {
    const css = await import('node:fs').then((m) => m.readFileSync(
      new URL('../../public/css/screens/loadout.css', import.meta.url), 'utf8'));
    const i = css.indexOf('.diy-ov__pickname');
    assert.ok(i > 0, '要有 .diy-ov__pickname 规则');
    const rule = css.slice(i, css.indexOf('}', i));
    assert.match(rule, /var\(--t\)/, '字号必须跟随文字大小，不能写死 px');
    assert.match(rule, /position:\s*absolute/, '要绝对定位，不能改变原有布局');
  });

  test('DiyOverviewView 仍是可导出函数（没被改动破坏）', () => {
    assert.equal(typeof DiyOverviewView, 'function');
  });
});
