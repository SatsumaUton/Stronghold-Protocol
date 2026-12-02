// 设置界面的结构守卫（0.4.1）
// 0.4.1 的 SettingsModal 是 205 行的重写版：内容交给 SettingsBrowser（分栏：分类列 + 内容列）。
// 本服曾经用 0.4.0 的 113 行版本 —— 不渲染 .settings-layout，样式全部落空、只剩一列裸文字。
// 这条测试锁住「组合关系 + 子组件结构 + 按钮尺寸」，防止下次合并悄悄退化。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

globalThis.fetch = async (url) => {
  const name = String(url).split('/').pop();
  try { return { ok: true, status: 200, json: async () => JSON.parse(read(`data/${name}`)) }; }
  catch { return { ok: false, status: 404, json: async () => ({}) }; }
};

const { options } = await import('../../public/vendor/preact.module.v2.js');
const { data } = await import('../../public/js/data.js');
const { SettingsModal, SettingsButton, SettingsBrowser } = await import('../../public/js/ui/settingsBrowser.js')
  .catch(() => ({}));
const settingsMod = await import('../../public/js/ui/settings.js');
await data.loadAll('config', 'assets');

// useId 需要 vnode（__v），store 订阅需要 __H；这里给一个最小可用的 currentComponent。
const shim = () => options.__r?.({ __c: { setState() {}, __H: { __: [], __h: [] }, __h: [], __v: {} } });
function* walk(v) {
  if (Array.isArray(v)) { for (const x of v) yield* walk(x); return; }
  if (!v || typeof v !== 'object') return;
  yield v;
  yield* walk(v.props?.children);
}
const classes = (v) => (typeof v?.props?.class === 'string' ? v.props.class.split(/\s+/) : []);
const typeName = (v) => (typeof v?.type === 'function' ? v.type.name : null);

test('SettingsModal 把正文交给 SettingsBrowser（0.4.1 的组合关系）', () => {
  shim();
  const vnode = settingsMod.SettingsModal({ open: true, onClose() {} });
  const nodes = [...walk(vnode)];
  assert.equal(typeName(vnode), 'Modal', '最外层必须是 Modal');
  const browser = nodes.find((n) => typeName(n) === 'SettingsBrowser');
  assert.ok(browser, '正文必须是 <SettingsBrowser … />（0.4.0 的旧版直接铺 set-list，没有它）');
  assert.ok(Array.isArray(browser.props.categories) && browser.props.categories.length > 1,
    '要传 categories（分类列的数据源）');
  assert.ok(browser.props.entries, '要传 entries（各分类的设置项）');
});

test('SettingsBrowser 的标记载体是分栏结构：分类列 + 内容列', () => {
  // 直接渲染它需要完整的 preact 调度器（useId 会走 vnode 树），这里改为锁住它的标记结构：
  // 只要源码里出现这三层，样式表里的 .settings-layout 网格就有东西可挂。
  const src = read('public/js/ui/settingsBrowser.js');
  assert.match(src, /class="settings-layout"/, '需要 .settings-layout 网格');
  assert.match(src, /settings-categor/, '左侧分类列');
  assert.match(src, /class="settings-content"/, '右侧内容列');
  assert.match(src, /class="settings-browser"/, '根节点 .settings-browser');
});

test('settings.js 的源头仍是 0.4.1 的写法（防止退回 0.4.0）', () => {
  const src = read('public/js/ui/settings.js');
  assert.match(src, /<\$\{SettingsBrowser\} categories=\$\{SETTINGS_CATEGORIES\} entries=\$\{entries\} \/>/,
    '正文必须是 <SettingsBrowser categories=… entries=… />');
  assert.match(src, /const SETTINGS_CATEGORIES = \[/, 'SETTINGS_CATEGORIES 必须在同文件里定义');
  assert.doesNotMatch(src, /class="set-list"/, '不能退回 0.4.0 的 set-list 内联布局');
});

test('大厅设置按钮：方形 + gear，且顶栏所有方形按钮共用同一档尺寸', () => {
  shim();
  const vnode = settingsMod.SettingsButton({ square: true, variant: 'secondary', class: 'lobby-settings' });
  const nodes = [...walk(vnode)];
  assert.ok(nodes.some((n) => classes(n).includes('settings-btn')), '要带 settings-btn');
  assert.ok(nodes.some((n) => classes(n).includes('lobby-settings')), '要带传入的 class');
  const btn = nodes.find((n) => typeName(n) === 'Button');
  assert.ok(btn, '要渲染成项目自己的 Button');
  assert.equal(btn.props.square, true, '要传 square 给 Button');

  const css = read('public/css/components.css');
  assert.match(css, /\.sp-coarse \.topbar__tools \.btn--square \{[^}]*max\(\.56rem, 32px, calc\(40px \* var\(--sp-ui, 1\)\)\)/,
    '粗指针设备上顶栏方形按钮要有 40px 下限（不只 .btn--sm）');
  assert.match(css, /\.topbar__tools \.btn--square\.lobby-settings \.btn__icon \{[^}]*width: 70%/,
    '设置按钮的齿轮要占按钮的 70%');
});
