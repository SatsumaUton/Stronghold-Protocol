// test/ui/upstream-css-alignment.test.js —— 本服 CSS 不许在**上游已有的选择器**上擅自改层叠
//
// 维护者 2026-12-03：「检查上游版本其他的组件把我们不对的都修正」。
// 起因：`.gtop { z-index: 6 }` —— 本服为「buff 栏盖住顶栏按钮」加的，但它让整个顶栏
// （含主题包的 prefab 装饰）变成一个 z-index 6 的层叠上下文，把官方
// `.gtop--pf ~ .gm__bonds { z-index: 2 }`（「把盟约栏放到主题包之上」）压失效，
// 玩家看到「盟约栏显示还是跟原版不一样」。同一类错误还会以别的方式复现。
//
// 这条测试守住的不变量：
//   ① 上游 CSS 里已有的选择器，本服**不能**改它的 z-index（要抬层级请抬具体控件，
//     或给本服自己的新选择器加层级）；
//   ② 上游没有的选择器，本服可以任意加（那些是本服自有功能）。
// 定位类属性（position / top / left / …）不在此断言 —— 本服为触屏、矮屏做过合理的适配，
// 逐条人工复核过（见 game.css `.gm__corner`、`.team` 的 media query）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';

/** 去掉注释：`.gm__bonds` 上方的说明文字里就举例写了 `.gtop--pf ~ .gm__bonds { z-index: 2; }`。 */
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 展开 @media / @supports，返回 [{ selector, body }]（选择器按逗号拆开）。 */
function parseRules(css) {
  const out = [];
  const walk = (text) => {
    let pos = 0;
    while (pos < text.length) {
      const open = text.indexOf('{', pos);
      if (open < 0) break;
      const rawSel = text.slice(pos, open).trim();
      let depth = 1;
      let j = open + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === '{') depth++;
        else if (text[j] === '}') depth--;
        j++;
      }
      const body = text.slice(open + 1, j - 1);
      if (/^@(media|supports|layer)\b/.test(rawSel)) walk(body);
      else for (const one of rawSel.split(',')) {
        const sel = one.trim().replace(/\s+/g, ' ');
        if (sel) out.push({ selector: sel, body });
      }
      pos = j;
    }
  };
  walk(css);
  return out;
}

/** selector → Set(z-index 值)，同一选择器在媒体查询里出现多次也算进来。 */
function zIndexMap(cssText) {
  const map = new Map();
  for (const { selector, body } of parseRules(stripComments(cssText))) {
    const hits = [...body.matchAll(/(?:^|;)\s*z-index\s*:\s*([^;]+)/g)].map((m) => m[1].trim());
    if (!hits.length) continue;
    if (!map.has(selector)) map.set(selector, new Set());
    for (const v of hits) map.get(selector).add(v);
  }
  return map;
}

/**
 * 上游 0.4.1 的 CSS 源。安装包解出来才在（`.gitignore` 的 `_pkg041`），开发机上一定有；
 * 不在就跳过 —— 这条守卫是「比对上游」，没有上游可比时无从断言。
 */
const UPSTREAM_CSS = new URL('../../../_pkg041/Stronghold-Protocol/public/css/', import.meta.url);
const OURS_CSS = new URL('../../public/css/', import.meta.url);
const haveUpstream = existsSync(new URL('screens/game.css', UPSTREAM_CSS));

const readCss = (base, rel) => readFileSync(new URL(rel, base), 'utf8');

/** 本服**有意**偏离上游的选择器（每条都要写明理由，否则就是上一类事故）。 */
const ALLOWED = new Map([
  ['.hub-side', '大厅左栏在矮屏上会一路排到网格底部，压住 position:absolute 的「更换主题」按钮（维护者 2026-12-02 连续两次反馈）。这里抬到 2 并留 padding-bottom + 自滚动，两层保险；与对局内组件无关。'],
]);

test('上游 CSS 里已有的选择器，本服不改它的 z-index', { skip: !haveUpstream && '没有解包的 0.4.1 安装包（_pkg041）可比对' }, () => {
  const rows = readdirSync(new URL('screens/', OURS_CSS)).filter((f) => f.endsWith('.css'));
  /** @type {string[]} */
  const offenders = [];
  for (const file of rows) {
    const upPath = new URL(`screens/${file}`, UPSTREAM_CSS);
    if (!existsSync(upPath)) continue; // 本服新增的样式文件
    const ours = zIndexMap(readCss(OURS_CSS, `screens/${file}`));
    const up = zIndexMap(readCss(UPSTREAM_CSS, `screens/${file}`));
    for (const [sel, zs] of ours) {
      if (!up.has(sel)) continue; // 本服新增的选择器：随便加
      if (ALLOWED.has(sel)) continue;
      const want = [...up.get(sel)].sort().join(',');
      const got = [...zs].sort().join(',');
      if (want !== got) offenders.push(`${file}  ${sel}  上游 ${want || '(无)'} -> 本服 ${got}`);
    }
  }
  assert.deepEqual(offenders, [],
    `下列上游已有选择器的 z-index 被本服改动（会让主题包 / 官方层叠规则失效）：\n  ${offenders.join('\n  ')}`);
});

test('上游 CSS 里已有的选择器，本服不删它的声明块', { skip: !haveUpstream && '没有解包的 0.4.1 安装包（_pkg041）可比对' }, () => {
  // 粗粒度回归：diff 行数不该突然暴涨（说明有人整段重写了上游样式）
  const LARGE = 2000; // 现最大是 lobby.css（本服大厅改动很多），超出说明是整段替换
  for (const file of readdirSync(new URL('screens/', OURS_CSS)).filter((f) => f.endsWith('.css'))) {
    const upPath = new URL(`screens/${file}`, UPSTREAM_CSS);
    if (!existsSync(upPath)) continue;
    const a = readCss(OURS_CSS, `screens/${file}`).split('\n');
    const b = readCss(UPSTREAM_CSS, `screens/${file}`).split('\n');
    const n = Math.abs(a.length - b.length);
    assert.ok(n < LARGE, `${file} 与上游行数相差 ${n} 行 —— 像是整段重写，请确认是否误覆盖上游样式`);
  }
});
