// 逐文件对比「官方 0.4.1 完整包」与本服 public/css 的 z-index 声明。
//
// 用法：node tools/cmp-zindex.mjs [官方包路径]
//   官方包路径默认找 D:/Stronghold-Protocol/_pkg041/Stronghold-Protocol
//
// 为什么要这个工具（MAINTENANCE §9.59-3）：
//   官方有些元素只在**某个主题**下被抬高（例：`game-reghud.css` 的
//   `.gtop--pf ~ .gm__bonds { z-index: 2; }` 只在可露希尔主题生效）。
//   如果本服给同一个元素加了全局 z-index，就会**覆盖掉主题专用规则**，
//   于是「换主题后这个元素被装饰盖住」。观感上很难判断，必须逐条对比。
//
// 输出分三类：
//   ① 官方有、我们数值不同   ← 需要逐个判断（通常是本服改过）
//   ② 我们有、官方没有       ← 多半是本服新增功能，正常
//   ③ 官方有、我们没有       ← 合并遗漏（危险）
import fs from 'node:fs';
import path from 'node:path';

const PKG_ROOT = process.argv[2] || 'D:/Stronghold-Protocol/_pkg041/Stronghold-Protocol';
const PKG = `${PKG_ROOT}/public/css`;
const OUR = new URL('../public/css', import.meta.url).pathname.replace(/^\//, '');

function walk(dir, base = dir, out = new Map()) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out);
    else if (e.name.endsWith('.css')) out.set(path.relative(base, p).split(path.sep).join('/'), p);
  }
  return out;
}

/** 提取 `选择器 { … z-index: N … }`；跳过注释行，避免把注释当成选择器。 */
function zIndexes(file) {
  const out = [];
  let sel = '';
  let depth = 0;
  let inComment = false;
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    let line = raw.trim();
    if (inComment) { if (line.includes('*/')) inComment = false; continue; }
    if (line.startsWith('/*')) { if (!line.includes('*/')) inComment = true; continue; }
    if (!line || line.startsWith('//')) continue;

    const opens = (line.match(/{/g) || []).length;
    const closes = (line.match(/}/g) || []).length;

    if (depth === 0 && opens > 0) {
      // 选择器可能跨多行：取 `{` 之前的部分
      sel = line.split('{')[0].trim();
    }
    if (opens > 0 && depth > 0) {
      // 嵌套（@media 内部）：保留外层选择器
    }
    const m = line.match(/z-index:\s*([^;}]+)/);
    if (m && sel) out.push({ sel, z: m[1].trim() });

    depth += opens - closes;
    if (depth <= 0) { depth = 0; sel = ''; }
  }
  return out;
}

if (!fs.existsSync(PKG)) {
  console.log(`找不到官方包 CSS：${PKG}`);
  console.log('请先从 安装包/Stronghold-Protocol-v0.4.1.zip 解出来，或把路径作为第一个参数传入。');
  process.exit(0);
}

const pkgFiles = walk(PKG);
const ourFiles = walk(OUR);
if (!ourFiles.size) {
  console.log(`找不到本服 CSS：${OUR}`);
  process.exit(1);
}
console.log(`官方包 CSS ${pkgFiles.size} 个 / 本服 ${ourFiles.size} 个\n`);

const changed = [];
const onlyOurs = [];
const onlyPkg = [];

for (const [rel, pkgPath] of pkgFiles) {
  const ourPath = ourFiles.get(rel);
  if (!ourPath) { onlyPkg.push({ rel, sel: '(整个文件缺失)' }); continue; }
  const a = zIndexes(pkgPath);
  const b = zIndexes(ourPath);
  const mapA = new Map(a.map((x) => [x.sel, x.z]));
  const mapB = new Map(b.map((x) => [x.sel, x.z]));
  for (const [sel, z] of mapA) {
    if (!mapB.has(sel)) onlyPkg.push({ rel, sel, z });
    else if (mapB.get(sel).replace(/\s+/g, '') !== z.replace(/\s+/g, '')) {
      changed.push({ rel, sel, pkg: z, ours: mapB.get(sel) });
    }
  }
  for (const [sel, z] of mapB) {
    if (!mapA.has(sel)) onlyOurs.push({ rel, sel, z });
  }
}

function show(title, list, fmt) {
  console.log(`=== ${title}（${list.length} 处）===`);
  if (!list.length) { console.log('  （无）\n'); return; }
  const byFile = {};
  for (const r of list) (byFile[r.rel] ||= []).push(r);
  for (const [rel, items] of Object.entries(byFile).sort((x, y) => y[1].length - x[1].length)) {
    console.log(`  ${rel}  (${items.length})`);
    for (const r of items.slice(0, 12)) console.log('    ' + fmt(r));
    if (items.length > 12) console.log(`    … 还有 ${items.length - 12} 处`);
  }
  console.log('');
}

show('① 两边都有但数值不同（需逐个判断）', changed,
  (r) => `${r.sel.slice(0, 50).padEnd(52)} 官方=${r.pkg}  本服=${r.ours}`);
show('② 只有本服有（多半是新增功能，正常）', onlyOurs,
  (r) => `${r.sel.slice(0, 50).padEnd(52)} 本服=${r.z}`);
show('③ 官方有、本服没有（合并遗漏，危险）', onlyPkg,
  (r) => `${r.sel.slice(0, 50).padEnd(52)} 官方=${r.z || '-'}`);

console.log('提示：③ 类必须逐个补回；① 类通常是本服改的，改之前先确认');
console.log('      官方是否把该元素“只在某个主题下抬高”（见 MAINTENANCE §9.59-3）。');
