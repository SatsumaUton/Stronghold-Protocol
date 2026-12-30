// tools/check-vendor-singleton.mjs —— 前端 vendor 只能有一份实例。
//
// 为什么需要（2026-12-02 0.4.1 升级事故）：
//   本仓的 vendor 文件有两套名字：`preact.module.js` / `preact.module.v2.js`
//   （`.v2` 是当年为绕开浏览器缓存而改的名，应用入口用的是它）。
//   合并进来的上游文件按**上游写法**导入 `hooks.module.js`，于是页面里同时存在
//   两份 hooks，各有各的 `currentComponent`：
//       TypeError: Cannot read properties of undefined (reading '__H')
//   任何用 useState/useEffect 的组件一渲染就崩（ReadyCards、Countdown…）。
//
// 这条检查保证：public/js 里对 vendor 的导入**只有一种拼写**，且该文件确实存在。
//
// 用法：
//   node tools/check-vendor-singleton.mjs           # 报告
//   node tools/check-vendor-singleton.mjs --strict  # 有混用就 exit 1（CI 用）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STRICT = process.argv.includes('--strict');
const JS_DIR = path.join(ROOT, 'public/js');

/** 逻辑名：去掉 .v2 / .v3 … 之类的缓存后缀。hooks.module.v2.js → hooks.module。 */
const logicalName = (file) => file.replace(/(\.v\d+)?\.js$/, '');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

const byLogical = new Map();   // logical → Map(vendorFile → [使用者…])
const missingFile = [];

for (const file of walk(JS_DIR)) {
  const src = fs.readFileSync(file, 'utf8');
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  for (const m of src.matchAll(/from\s*['"]([^'"]*vendor\/[^'"]+)['"]/g)) {
    const spec = m[1];
    const vendorFile = path.basename(spec).split('?')[0];
    const target = path.resolve(path.dirname(file), spec.split('?')[0]);
    if (!fs.existsSync(target)) missingFile.push(`${rel} → ${spec}（文件不存在）`);
    const key = logicalName(vendorFile);
    if (!byLogical.has(key)) byLogical.set(key, new Map());
    const uses = byLogical.get(key);
    if (!uses.has(vendorFile)) uses.set(vendorFile, []);
    uses.get(vendorFile).push(rel);
  }
}

const mixed = [...byLogical.entries()].filter(([, uses]) => uses.size > 1);

console.log(`check-vendor-singleton: ${byLogical.size} 个 vendor 模块被引用`);
for (const [key, uses] of byLogical) {
  const names = [...uses.keys()];
  const total = [...uses.values()].reduce((n, l) => n + l.length, 0);
  console.log(`  ${key.padEnd(22)} ${names.length === 1 ? '✓' : '✗'} ${names.join(' / ')}  （${total} 处）`);
}

let bad = false;
if (missingFile.length) {
  bad = true;
  console.error(`\n✗ ${missingFile.length} 处 vendor 文件不存在：`);
  for (const x of missingFile) console.error('  ' + x);
}
if (mixed.length) {
  bad = true;
  console.error(`\n✗ ${mixed.length} 个 vendor 模块有多套实例（会导致 hooks 上下文错乱、_H 为 undefined）：`);
  for (const [key, uses] of mixed) {
    console.error(`  ${key}:`);
    for (const [file, who] of uses) {
      console.error(`    ${file}  ← ${who.length} 处，例如 ${who.slice(0, 3).join(', ')}`);
    }
  }
  console.error('  修：把它们统一成同一个文件名（本仓的应用入口用 `.v2` 系列）。');
}

if (bad) { if (STRICT) process.exit(1); }
else console.log('\n✓ 每个 vendor 模块只有一套实例');
