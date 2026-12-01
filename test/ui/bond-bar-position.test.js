// test/ui/bond-bar-position.test.js —— 盟约栏的纵向位置对齐官方 0.4.1（维护者 2026-12-01）
//
// 维护者：「根据原版的 0.4.1 修正盟约栏的位置」。
//
// 官方 0.4.1 只动了这一处（`public/css/screens/game.css`）：
//     0.4.0: .gm__bonds { left: 1.56rem; top: 1.36rem; right: 5.2rem; }
//     0.4.1: .gm__bonds { left: 1.56rem; top: 1rem;    right: 5.2rem; }
// 顶栏（`.gtop`）的高度在 0.4.1 里**没有变**，所以这是独立的一次上移，不是布局基准变了。
//
// 本服在基础规则之上还有两条**绝对定位**的覆盖（联防预算条 / 展开态），它们不受这次上移影响：
//   `.gm--unite-budget .gm__bonds { top: 1.8rem }`、`.gm--expanded .gm__bonds { top: 3.2rem }`
// —— 这里一起钉住，避免以后有人「顺手」把它们也按比例改小。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const RAW = readFileSync(new URL('../../public/css/screens/game.css', import.meta.url), 'utf8');
/** 去掉 /* … *\/ 注释：基础规则的注释里就写着 `z-index: 5`（历史说明），不能算进声明体。 */
const CSS = RAW.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取第一条 `.gm__bonds { ... }` 规则的声明体。 */
function baseRule() {
  const m = /^\.gm__bonds \{([\s\S]*?)\}/m.exec(CSS);
  assert.ok(m, '要有 .gm__bonds 的基础规则');
  return m[1];
}

test('盟约栏基础位置与官方 0.4.1 一致：top 1rem / left 1.56rem / right 5.2rem', () => {
  const body = baseRule();
  assert.match(body, /top:\s*1rem\b/, '0.4.1 把 top 从 1.36rem 上移到 1rem');
  assert.doesNotMatch(body, /top:\s*1\.36rem\b/, '旧的 1.36rem 必须已经改掉');
  assert.match(body, /left:\s*1\.56rem\b/, 'left 官方没动');
  assert.match(body, /right:\s*5\.2rem\b/, 'right 官方没动');
  assert.match(body, /position:\s*absolute\b/, '绝对定位');
});

test('本服的联防预算条 / 展开态覆盖仍是绝对定位，不被这次上移牵动', () => {
  assert.match(CSS, /\.gm--unite-budget \.gm__bonds \{ top: 1\.8rem; \}/, '联防预算条：1.8rem');
  assert.match(CSS, /\.gm--expanded \.gm__bonds \{ top: 3\.2rem; right: \.3rem; \}/, '展开态：3.2rem');
  assert.match(CSS, /\.gm--expanded\.gm--unite-budget \.gm__bonds \{ top: 4\.2rem; \}/, '展开态 + 预算条：4.2rem');
});

test('盟约栏不再自带 z-index（主题装饰的层级由 game-reghud.css 决定）', () => {
  const body = baseRule();
  assert.doesNotMatch(body, /z-index/, '基础规则里不能有 z-index：会覆盖 .gtop--pf ~ .gm__bonds 的主题专用层级');
});
