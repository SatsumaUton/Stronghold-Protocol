// CSS 结构完整性闸门（维护者 2026-12-02）。
//
// 2026-12-02 一天之内在 public/css/screens/game.css 里查出三处**合并残留造成的结构损坏**：
//   ① `.gm__corner` 后面多出一段游离声明 + 多余的 `}`  → 干扰紧随其后的 `.gm__gear`
//   ② `@media (max-width:520px)` 里多一个 `}` 提前关闭  → `.gtop__decotxt` 在所有宽度被隐藏
//   ③ 重复的 `.gm__bonds {`                             → 该规则永不闭合，**之后所有规则全部错位**
// 这类损坏不会让 CSS 报错，只会让样式静默错位（按钮尺寸不对、元素跑到奇怪的位置），
// 很难从现象反推。所以用花括号配平把它钉成闸门。
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const CSS_ROOT = new URL('../../public/css/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name.endsWith('.css')) out.push(p);
  }
  return out;
}

/** 去掉注释后的花括号统计。 */
function braces(css) {
  const noComment = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let depth = 0;
  let minDepth = 0;
  for (const ch of noComment) {
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth < minDepth) minDepth = depth; }
  }
  return { depth, minDepth };
}

describe('CSS 结构完整性（合并残留的护栏）', () => {
  const files = walk(CSS_ROOT);

  test(`扫描到 CSS 文件（${files.length} 个）`, () => {
    assert.ok(files.length > 20, `只找到 ${files.length} 个 CSS 文件，路径可能不对`);
  });

  test('每个文件的花括号都配平，且从不提前闭合', () => {
    const bad = [];
    for (const f of files) {
      const { depth, minDepth } = braces(readFileSync(f, 'utf8'));
      if (depth !== 0 || minDepth < 0) {
        bad.push(`${relative(CSS_ROOT, f)}: 末态=${depth} 最低=${minDepth}`);
      }
    }
    assert.deepEqual(bad, [], `这些 CSS 结构损坏（多余或缺失的花括号）：\n  ${bad.join('\n  ')}`);
  });
});
