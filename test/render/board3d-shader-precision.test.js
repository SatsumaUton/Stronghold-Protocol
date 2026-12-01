// test/render/board3d-shader-precision.test.js —— 3D 战场的着色器不许用 `1.0 - smoothstep(...)`
// （维护者 2026-11-30：控制台刷 THREE.WebGLProgram 的 X4122 精度警告）。
//
// 警告原文：
//   warning X4122: sum of 1 and -1.49272e-017 cannot be represented accurately in double precision
//
// 来源：`1.0 - smoothstep(a, b, x)` 在 smoothstep 结果非常接近 1（格子离聚焦框很远时就是这样）时，
//   会算出**极小负数**（−1e-17 量级）。HLSL 的 `mix(a, b, t)` 展开成 `a + (b - a) * t`，
//   于是把一个极小的数与 1.0 相加，DX11 编译器就报这条 X4122。
//
// 它只是精度提示、不影响画面，但会**灌满控制台、盖住真正的错误**（维护者正是在看别的报错时撞见它的）。
// 修法：**反转 smoothstep 的边界**（`1 - smoothstep(a,b,x)` ≡ `smoothstep(b,a,x)`），全程没有减法，
//   数值上等价但不产生负零附近的差值。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const MAT = read('public/js/render/board3d/materials.js');

/** 去掉注释后的源码（注释里会提到旧写法，不能当成真代码）。 */
const code = MAT.replace(/\/\*[\s\S]*?\*\//g, '').split('\n')
  .map((l) => (l.trim().startsWith('//') ? '' : l))
  .join('\n');

test('着色器源码里不再有 `1.0 - smoothstep(...)`', () => {
  const hits = [...code.matchAll(/1\.0\s*-\s*smoothstep\s*\(/g)];
  assert.equal(hits.length, 0, `还有 ${hits.length} 处 1.0 - smoothstep(...)：那会算出 −1e-17 量级的负数，触发 X4122`);
});

test('聚焦遮罩用反转边界的 smoothstep（等价、无减法）', () => {
  assert.match(code, /smoothstep\(uFocusSoft,\s*0\.0,\s*length\(d\)\)/,
    'focusMask 要用 smoothstep(uFocusSoft, 0.0, ...) 得到「远 = 变暗」');
});

test('addFocus 注入的那份同样反转了边界', () => {
  assert.match(code, /float fm = smoothstep\(uFocusSoft,\s*0\.0,\s*length\(fd\)\)/,
    'addFocus 里的 fm 也要用反转边界');
});

test('玻璃面板的遮罩同样反转了边界', () => {
  assert.match(code, /float glassK = smoothstep\(0\.375,\s*0\.355,/, 'glassK 要反转边界');
});

test('水面 / 泥沼的 fade 不再用 1.0 - smoothstep', () => {
  assert.match(code, /float fade = smoothstep\(0\.0,\s*0\.25,\s*vUv\.y\) \* smoothstep\(1\.0,\s*0\.55,\s*vUv\.y\)/,
    'fade 的两个方向都要反转边界');
});

test('数值等价性：反转边界与 1 - smoothstep 结果一致', () => {
  // GLSL smoothstep 的参考实现（float 精度按 double 算，这里只验证数学等价）
  const smoothstep = (e0, e1, x) => {
    const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
  };
  for (const [a, b] of [[0, 2.2], [0.355, 0.375], [0.55, 1.0], [0.8, 1.0]]) {
    for (const x of [a - 0.5, a, (a + b) / 2, b, b + 0.5, 10]) {
      const oldWay = 1.0 - smoothstep(a, b, x);
      const newWay = smoothstep(b, a, x);
      assert.ok(Math.abs(oldWay - newWay) < 1e-12, `a=${a} b=${b} x=${x}: ${oldWay} ≠ ${newWay}`);
    }
  }
});
