// 模板结构诊断工具（人工复核用，**不是闸门**）
//
// 用法：node tools/scan-template-structure.mjs [public/js 路径]
//
// 为什么不做成测试：切出 html 模板的边界需要完整的 JS 词法分析。
// 本脚本用递归下降处理了「嵌套 html 模板」与「${…} 里的反引号」，
// 但**普通字符串里的反引号**仍可能让它切错，于是偶尔把模板从树中间切开，
// 报出并不存在的「多余关闭 / 未关闭」。这类结果必须人工复核。
//
// 2026-12-02 实测：801 段模板里「多余关闭」0 条；结束时未关闭的只有 4 段，
// 且全是 JSDoc 泛型 <string, any> 与比较运算符 <= 12 的误报。
// 当时模板结构是干净的 —— 但本工具替代不了「同一 UI 块只出现一次」这类语义检查。
// 模板结构完整性扫描（v3）：整段流式扫标签（支持跨行标签），行号由偏移量换算。
import fs from 'node:fs';
import path from 'node:path';

const ROOT = 'D:/Stronghold-Protocol/repo-sync/public/js';

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}
const endStr = (s, i, q) => { i += 1; while (i < s.length) { if (s[i] === '\\') { i += 2; continue; } if (s[i] === q) return i + 1; i += 1; } return i; };
const endTpl = (s, i) => {
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '`') return i;
    if (c === '$' && s[i + 1] === '{') { i = endExpr(s, i + 2); continue; }
    i += 1;
  }
  return i;
};
const endExpr = (s, i) => {
  let d = 1;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '"' || c === "'") { i = endStr(s, i, c); continue; }
    if (c === '`') { i = endTpl(s, i + 1) + 1; continue; }
    if (c === '{') d += 1;
    else if (c === '}') { d -= 1; if (!d) return i + 1; }
    i += 1;
  }
  return i;
};
function templates(src) {
  const out = [];
  const re = /html`/g;
  let m;
  while ((m = re.exec(src))) {
    const from = m.index + 5;
    const to = endTpl(src, from);
    out.push({ start: from, text: src.slice(from, to) });
    re.lastIndex = to + 1;
  }
  return out;
}
function blank(t) {
  let out = '', d = 0;
  for (let i = 0; i < t.length; i += 1) {
    const c = t[i];
    if (c === '$' && t[i + 1] === '{') { d += 1; out += '  '; i += 1; continue; }
    if (d > 0) { if (c === '{') d += 1; else if (c === '}') d -= 1; out += c === '\n' ? '\n' : ' '; continue; }
    out += c;
  }
  return out;
}
const VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'area', 'base', 'col', 'embed', 'track', 'wbr']);

/** 整段流式扫标签；返回 { unclosed, extra }，行号相对模板起点。 */
function balance(t) {
  const s = blank(t);
  const nl = [];                                    // 每行起始偏移
  for (let i = 0; i < s.length; i += 1) if (s[i] === '\n') nl.push(i + 1);
  const lineOf = (off) => { let lo = 0, hi = nl.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (nl[mid] <= off) lo = mid + 1; else hi = mid; } return lo + 1; };

  const stack = [], extra = [];
  const re = /<[^<>]*>/g;
  let m;
  while ((m = re.exec(s))) {
    const tag = m[0].trim();
    if (tag.startsWith('<//') || tag.startsWith('</')) {
      if (!stack.length) extra.push({ line: lineOf(m.index), tag: tag.slice(0, 20) });
      else stack.pop();
      continue;
    }
    if (tag.endsWith('/>')) continue;
    const nm = /^<([A-Za-z][\w-]*)/.exec(tag);
    if (nm && VOID.has(nm[1].toLowerCase())) continue;
    stack.push({ line: lineOf(m.index), tag: tag.slice(0, 20) });
  }
  return { unclosed: stack, extra };
}

const files = walk(ROOT).filter((f) => fs.readFileSync(f, 'utf8').includes('html`'));
const report = [];
let tplCount = 0;

for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  const rel = path.relative('D:/Stronghold-Protocol/repo-sync', f).split(path.sep).join('/');
  const tpls = templates(src);
  tplCount += tpls.length;
  for (const t of tpls) {
    const line0 = src.slice(0, t.start).split('\n').length;
    const { unclosed, extra } = balance(t.text);
    // 只有「模板结束时仍有未关闭」才算问题：htm 允许模板里只有片段，但多关闭一定是错的
    for (const e of extra) report.push({ rel, line: line0 + e.line - 1, kind: '多余关闭', detail: `</` + e.tag.replace(/^<\/?/, '').slice(0, 14) });
  }
  // 紧邻重复 class（同一文件内 ≤6 行）
  const lines = src.split('\n');
  const seen = new Map();
  lines.forEach((l, i) => {
    const m2 = /class="([a-zA-Z][\w-]{2,40})/.exec(l) || /class=\$\{cx\('([a-zA-Z][\w-]{2,30})'/.exec(l);
    if (!m2) return;
    const key = m2[1].split(' ')[0];
    const prev = seen.get(key);
    if (prev != null && i - prev <= 6) report.push({ rel, line: i + 1, kind: '紧邻重复 class', detail: `${key}（另见 L${prev + 1}）` });
    seen.set(key, i);
  });
}

console.log(`扫描 ${files.length} 个文件、${tplCount} 段模板；问题 ${report.length} 条\n`);
const by = {};
for (const r of report) (by[r.kind] ||= []).push(r);
for (const [k, list] of Object.entries(by)) {
  console.log(`【${k}】${list.length} 条`);
  for (const r of list.slice(0, 25)) console.log(`  ${r.rel}:${r.line}  ${r.detail}`);
  if (list.length > 25) console.log(`  …还有 ${list.length - 25} 条`);
  console.log('');
}
