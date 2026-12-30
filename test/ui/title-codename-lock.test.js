// test/ui/title-codename-lock.test.js — 维护者 2026-12-21：
// 标题页的「博士代号」在已登录（账号设过代号）时应显示「名字#四位代号」且不可点击/不可改；
// 未登录、或账号还没设过代号时仍可编辑，且不能显示遗留的「名字#四位代号」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ROOT = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]):/, '$1:');
const read = (rel) => readFileSync(`${ROOT}/${rel}`, 'utf8');

test('标题页：登录后代号框显示 名字#四位代号 并锁定（disabled）', () => {
  const title = read('public/js/screens/title.js');
  assert.match(title, /function readAccountState\(\)/, '从账号全局量读身份');
  assert.match(title, /loggedIn: !!name \|\| token/, '区分「已登录」与「设过代号」');
  assert.match(title, /const lockedName = !!account\.name/, '有昵称才锁定');
  assert.match(title, /#\$\{account\.tag\}/, '显示 名字#四位代号');
  assert.match(title, /disabled=\$\{lockedName\}/, '锁定后输入框不可点击');
  assert.match(title, /const submitName = lockedName \? account\.name : draftName/, '提交给服务端的仍是昵称（不带 #代号）');
});

test('标题页：没设名字时保持可编辑，且不显示遗留的 #四位代号', () => {
  const title = read('public/js/screens/title.js');
  assert.match(title, /const draftName = account\.loggedIn && !account\.name \? name\.replace\(/, '已登录但未设代号：去掉遗留的 #代号');
  assert.match(title, /account\.loggedIn && !account\.name/, '只在已登录且无昵称时清理');
});

test('账号面板：登录后显示完整 名字#四位代号（不再剥掉 #代号）', () => {
  const acc = read('matchmaker/public/account-title.js');
  const i = acc.indexOf('const nm = String(state.user');
  assert.ok(i > 0, '找到代号同步行');
  const line = acc.slice(i, acc.indexOf('\n', i));
  assert.match(line, /state\.user\.titleName/, '优先用 titleName（名字#四位代号）');
  assert.ok(!/replace\(\/#/.test(line), '不再剥掉 #四位代号');
  assert.match(acc, /callsign\.readOnly = true/, '登录后只读');
});
