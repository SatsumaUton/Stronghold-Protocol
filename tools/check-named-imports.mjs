// tools/check-named-imports.mjs —— 每个具名 import 在目标模块里是否真的存在。
//
// 为什么需要（2026-12-02 0.4.1 升级事故）：
//   合并上游时可能出现「函数体来自上游、import 列表来自本服」，于是 import 了一个
//   目标模块**根本没有导出**的名字。浏览器遇到这种情况会直接抛
//   `SyntaxError: The requested module '…' does not provide an export named 'X'`，
//   **整个模块图加载失败** —— 比 ReferenceError 更致命，而且单元测试抓不到（它们不加载 UI 模块）。
//
// 用法：
//   node tools/check-named-imports.mjs             # 检查 public/js + shared
//   node tools/check-named-imports.mjs --all       # 再加 server（服务端也走 ESM）
//   node tools/check-named-imports.mjs --quiet     # 只报错，不打印统计
//
// 退出码：0 = 没有缺失；1 = 有缺失（CI 可直接用）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALL = process.argv.includes('--all');
const QUIET = process.argv.includes('--quiet');
const DIRS = ALL ? ['public/js', 'shared', 'server'] : ['public/js', 'shared'];

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === 'assets' || e.name === 'vendor') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js') || e.name.endsWith('.mjs')) out.push(p);
  }
  return out;
}

/** 目标文件导出的名字集合。正则近似：够用，且不引入解析依赖。 */
const cache = new Map();
function exportsOf(file) {
  if (cache.has(file)) return cache.get(file);
  let src;
  try { src = fs.readFileSync(file, 'utf8'); } catch { cache.set(file, null); return null; }
  const names = new Set();
  for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(',')) {
      const t = part.trim();
      if (!t) continue;
      const as = /\bas\s+([A-Za-z_$][\w$]*)$/.exec(t);
      names.add(as ? as[1] : t.split(/\s+as\s+/)[0].trim());
    }
  }
  if (/export\s+\*/.test(src)) names.add('*');
  if (/export\s+default/.test(src)) names.add('default');
  cache.set(file, names);
  return names;
}

/** 去掉注释，避免把文档里的示例 import 当成真代码。 */
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const problems = [];
let scanned = 0;
for (const dir of DIRS) {
  for (const file of walk(path.join(ROOT, dir))) {
    const raw = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    for (const m of stripComments(raw).matchAll(/import\s+(?:([A-Za-z_$][\w$]*)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*['"]([^'"]+)['"]/g)) {
      const [, def, named, spec] = m;
      if (!spec.startsWith('.')) continue;
      scanned++;
      const target = path.resolve(path.dirname(file), spec.split('?')[0]);
      if (!fs.existsSync(target)) { problems.push(`${rel}: 目标模块不存在 → ${spec}`); continue; }
      const ex = exportsOf(target);
      if (!ex || ex.has('*')) continue;
      if (def && !ex.has('default') && !ex.has(def)) problems.push(`${rel}: 默认导入「${def}」，但 ${spec} 没有 default 导出`);
      if (named) {
        for (const part of named.split(',')) {
          const t = part.trim();
          if (!t) continue;
          const name = t.split(/\s+as\s+/)[0].trim();
          if (!name) continue;
          if (!ex.has(name)) problems.push(`${rel}: 具名导入「${name}」，但 ${spec} 没有导出它`);
        }
      }
    }
  }
}

if (!QUIET) console.log(`check-named-imports: 扫描 ${DIRS.join(' + ')}，${scanned} 条相对导入`);
if (problems.length) {
  console.error(`✗ ${problems.length} 处导入的名字不存在（浏览器会直接 SyntaxError）：`);
  for (const p of problems) console.error('  ' + p);
  console.error('  修：把 import 里的名字改成目标模块真正导出的名字，或补上缺失的导出。');
  process.exit(1);
}
if (!QUIET) console.log('✓ 没有「导入了不存在的名字」的问题');
