// test/ui/auth-login-email.test.js — 维护者 2026-12-11：
// 登录不再限制 QQ 邮箱（只有注册限制格式）；账号是否存在由登录请求自己回答，
// 输入过程中不发探测请求（避免每次输入都读服务器造成卡顿）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ROOT = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]):/, '$1:');
const read = (rel) => readFileSync(`${ROOT}/${rel}`, 'utf8');

const gate = read('public/js/screens/authGate.js');
const account = read('matchmaker/account.cjs');
const legacy = read('matchmaker/public/account-title.js');

test('登录不限制 QQ 邮箱；注册仍然只收 QQ 邮箱', () => {
  const i = gate.indexOf('function doLogin()');
  const body = gate.slice(i, gate.indexOf('async function sendCode', i));
  assert.ok(body.includes("t(N_('请输入邮箱'))"), '登录只检查非空');
  assert.ok(!body.includes('QQ_EMAIL'), '登录不能用 QQ 邮箱正则');
  assert.match(gate, /function doRegister\(\)[\s\S]*?QQ_EMAIL\.test\(mail\)/, '注册仍然限制 QQ 邮箱');
  // 服务端：注册 / 注册验证码仍走 QQ；登录本来就不校验格式。
  assert.equal((account.match(/QQ_EMAIL\.test\(email\)/g) || []).length, 2, 'QQ 正则只留给注册与注册验证码');
});

test('登录请求自己回答账号是否存在（区分未注册与密码错误）', () => {
  assert.match(account, /if \(!u\) return sendJson\(res, 404, \{ ok: false, error: 'account_not_found' \}\);/);
  assert.match(gate, /account_not_found: N_\('该邮箱尚未注册，请先注册'\)/);
  // 输入框只写 state，不发任何网络请求。
  const at = gate.indexOf('data-testid="auth-email"');
  const input = gate.slice(at, gate.indexOf('/>', at));
  assert.ok(!/fetch\(|api\(|await /.test(input), '输入邮箱时不能探测服务器');
});

test('找回密码不做格式检测，但必须命中真实账号（找不到就 account_not_found）', () => {
  // 发送验证码：先查账号，不存在直接 404，不写 reset_codes、不发邮件、不进入下一步。
  const send = account.slice(account.indexOf("pathname === '/api/auth/reset/send'"), account.indexOf("pathname === '/api/auth/reset'"));
  assert.ok(!send.includes('QQ_EMAIL') && !send.includes('ANY_EMAIL') && !send.includes('invalid_email'), '发送验证码不校验邮箱格式');
  assert.match(send, /if \(!rows\[0\]\) return sendJson\(res, 404, \{ ok: false, error: 'account_not_found' \}\);/);
  // 提交重置：同样先查账号，不存在返回 account_not_found，而不是 code_wrong。
  const submit = account.slice(account.indexOf("pathname === '/api/auth/reset'"), account.indexOf("pathname === '/api/admin2/whoami'"));
  assert.ok(!submit.includes('QQ_EMAIL') && !submit.includes('ANY_EMAIL') && !submit.includes('invalid_email'), '提交重置不校验邮箱格式');
  assert.match(submit, /if \(!a\) return sendJson\(res, 404, \{ ok: false, error: 'account_not_found' \}\);/);
  // 前端重置：只检查非空；账号不存在由服务端回答。
  const reset = gate.slice(gate.indexOf('async function doReset()'), gate.indexOf('const submitNow', gate.indexOf('async function doReset()')));
  assert.ok(!reset.includes('QQ_EMAIL'), '重置不能用 QQ 邮箱正则');
  assert.ok(reset.includes("t(N_('请输入邮箱'))"), '重置只检查非空');
  // 旧账号页：发送失败与重置失败都能显示「未注册」。
  assert.ok((legacy.match(/account_not_found: '该邮箱尚未注册，请先注册'/g) || []).length >= 2, '旧页两处都提示未注册');
});

test('旧账号页（matchmaker/public/account-title.js）也按同一规则放宽登录与找回密码', () => {
  const login = legacy.slice(legacy.indexOf('async function submitLogin()'), legacy.indexOf('async function submitRegister()'));
  assert.ok(!login.includes('@qq\\.com'), '旧登录页不限制邮箱格式');
  assert.ok(login.includes("msg.textContent = '请输入邮箱'"));
  const reset = legacy.slice(legacy.indexOf('async function startReset()'), legacy.indexOf('async function submitLogin()'));
  assert.ok(!reset.includes('@qq\\.com'), '旧找回密码不限制邮箱格式');
});
