// 「极速模拟 → 开始模拟 → 无效的请求」回归测试（维护者 2026-12-02）。
//
// 根因：lobby.js 把 `create('solo', { modeId })` 的第二参数当成 overrides，
// 而它是 **variant** → 请求体出现 `variant: {modeId}` → 协议要求 `variant === 'deepecho'`
// → 客户端校验判 `bad field variant` → BAD_MSG「无效的请求」，请求根本没发出去。
//
// 这条测试同时锁三件事：
//   ① 带 modeId 的 room.create 必须通过（协议清单要允许这个可选字段）
//   ② variant 传对象必须仍然被拒（否则等于放开了旧 bug 的形态）
//   ③ 不带 modeId 必须仍然通过（向后兼容，老客户端不受影响）
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateC2S } from '../../shared/protocol.js';

const BASE = { t: 'room.create', mode: 'solo', difficulty: 'FUNNY' };
// validateC2S：通过返回 null，失败返回错误串。
const check = (extra) => validateC2S({ ...BASE, ...extra });

describe('room.create 的 modeId（极速模拟 / 规程等级）', () => {
  test('带 modeId 通过 —— 这是「无效的请求」的直接修复', () => {
    assert.equal(check({ modeId: 'mode_single_funny' }), null, 'modeId 必须被允许');
  });

  test('variant 是对象仍被拒 —— 锁住旧 bug 的形态不被放开', () => {
    assert.match(String(check({ variant: { modeId: 'mode_single_funny' } })), /bad field variant/);
  });

  test('不带 modeId 仍通过 —— 向后兼容', () => {
    assert.equal(check({}), null);
  });

  test('lobby.js 调用点用第三个参数传 modeId（第二参数是 variant）', () => {
    const s = readFileSync(new URL('../../public/js/screens/lobby.js', import.meta.url), 'utf8');
    assert.match(s, /onCreate=\$\{\(\) => create\('solo', null, \{ modeId: regMode \}\)\}/,
      '必须是 create(solo, null, { modeId }) —— 第二参数是 variant，传对象会被判 bad field variant');
    assert.doesNotMatch(s, /create\('solo', \{ modeId: regMode \}\)/,
      '旧写法必须消失');
  });

  test('sendCreate 会把 overrides.modeId 放进请求体', () => {
    const s = readFileSync(new URL('../../public/js/screens/lobby.js', import.meta.url), 'utf8');
    assert.match(s, /\.\.\.\(overrides && overrides\.modeId \? \{ modeId: overrides\.modeId \} : \{\}\),/,
      'room.create 的请求体要带 modeId，服务端 create 读它定 room.modeId');
  });
});
