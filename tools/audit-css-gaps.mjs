// tools/audit-css-gaps.mjs —— 样式文件的「上游有、我们完全没有」的 class 缺口。
//
// 为什么需要（2026-12-02 0.4.1 升级事故）：
//   合并上游时，样式文件常常「整块新样式没进来」——因为它们被追加在文件末尾，
//   而冲突解决取了本服那一份。结果是**按钮没有样式**（不是报错，是静默退化）：
//     0.4.1 的规程大厅：75 处 `reg-*` 选择器，本服只有 21 处（开关、两块牌子、
//     「请选择模拟难度」整屏全缺）；另有 square-op-thumb*（盟约栏方形头像）、
//     lo-op__pot*（潜能徽章）、achv--reg（规程成就图）、has-readywhy。
//
// 用法：
//   node tools/audit-css-gaps.mjs                       # 对比 upstream/master
//   node tools/audit-css-gaps.mjs --ref upstream/master
//   node tools/audit-css-gaps.mjs --strict              # 有缺口就 exit 1（CI 用）
//
// 注意：只报「上游有、我们一个都没有」的 class。**本服多出来的不算问题**
// （本服有大量自己的样式，比如深渊回响 275 处 echo*）。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argOf = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};
const REF = argOf('--ref', 'upstream/master');
const STRICT = process.argv.includes('--strict');
const GIT = process.env.GIT_EXE || 'git';

const tokens = (text) => new Set([...text.matchAll(/\.([a-zA-Z][\w-]{2,})/g)].map((m) => m[1]));

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.css')) out.push(p);
  }
  return out;
}

const cssDir = path.join(ROOT, 'public/css');
if (!fs.existsSync(cssDir)) { console.error('找不到 public/css'); process.exit(2); }

const rows = [];
for (const file of walk(cssDir)) {
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  let up;
  try { up = execFileSync(GIT, ['show', `${REF}:${rel}`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { continue; }                                   // 上游没有这个文件（本服独占样式），跳过
  const ours = fs.readFileSync(file, 'utf8');
  const U = tokens(up), O = tokens(ours);
  const missing = [...U].filter((t) => !O.has(t));
  if (missing.length) rows.push({ rel, missing, up: U.size });
}

if (!rows.length) { console.log(`✓ 与 ${REF} 相比，没有「上游有而我们完全没有」的 class`); process.exit(0); }

rows.sort((a, b) => b.missing.length - a.missing.length);
console.log(`对比 ${REF}：${rows.length} 个文件缺上游的 class`);
for (const r of rows) {
  console.log(`  ${String(r.missing.length).padStart(4)}/${String(r.up).padEnd(4)}  ${r.rel}`);
  for (let i = 0; i < r.missing.length && i < 8; i++) console.log(`        .${r.missing[i]}`);
  if (r.missing.length > 8) console.log(`        …还有 ${r.missing.length - 8} 个`);
}
console.log('');
console.log('修法：对这些文件做三方合并（别覆盖，否则丢掉本服自有的样式）：');
console.log('  git show <旧版本>:<file> > base.css            # 上次升级时的官方版本');
console.log('  git show <新上游>:<file> > theirs.css');
console.log('  git merge-file -p --diff3 ours.css base.css theirs.css > merged.css');
console.log('冲突里若上游是「整块重写这个组件」→ 取上游；若是「本服新增了东西」→ 两边都留。');
if (STRICT) process.exit(1);
