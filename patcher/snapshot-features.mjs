import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 路径全部相对本脚本推导，不再硬编码 D:\Stronghold-Protocol。
// 原因：Git 仓库在 D:\Stronghold-Protocol\repo-sync，而线上运行目录是
// D:\Stronghold-Protocol\node-1。以前 OUT 写死在 <root>/patcher/features，
// 于是快照总是落在「不在仓库里」的那份目录，仓库里那份会越来越旧
// （实测出现过 232 vs 207 两份、缺 client-emote-danmaku 整个功能）。
//
//   SP_RUNTIME  线上运行目录（读 node-1 的源码）     默认 <root>
//   SP_REPO     仓库工作区（写 patcher/features）     默认 <root>/repo-sync
//
// 从仓库里的 patcher/snapshot-features.mjs 运行时，__dirname 是 repo-sync/patcher，
// 于是 REPO 自动等于 repo-sync，RUNTIME 自动等于上一层的 D:\Stronghold-Protocol。
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.env.SP_REPO || path.dirname(HERE);
const RUNTIME = process.env.SP_RUNTIME
  || (path.basename(REPO) === 'repo-sync' ? path.dirname(REPO) : REPO);

const ROOT = RUNTIME;
const SRC = `${ROOT}/node-1`;
const BASE = process.env.SP_BASE_REF || `${ROOT}/_ref-ann1/Stronghold-Protocol-master`;
const FEATURES = `${REPO}/patcher/features.json`;
const OUT = `${REPO}/patcher/features`;

const skipDir = new Set(['node_modules', 'logs', 'state', '.cache', 'bundles', '.git']);
const skipRel = /^(public\/assets|data\/runtime)\//;

// 运行目录里存在、但**不属于要保住的功能**的东西：临时脚本、一次性补丁草稿、调试产物、
// 运行状态与令牌。这些如果被 content/** 之类的 glob 扫进补丁，check-coverage.mjs 会报
// 「补丁里有 N 个文件在仓库中已不存在（补丁过期）」—— 因为仓库里根本没有它们。
// 2026-11-02 实测踩到：content/pr878/*、content/q2.cjs、content/qadm.cjs 全被扫进去了。
const skipFile = [
  /^content\/pr\d+\//,                 // PR 补丁草稿
  /^content\/[^/]+\.(cjs|mjs|ps1)$/,   // 临时脚本（q2.cjs / qadm.cjs / probe.ps1）
  /^content\/_testtoken\.txt$/,        // 令牌，绝不入库
  /^content\/(rooms|metrics-history|ops-code-stamp|rolling-code-stamp)\.json$/, // 运行状态
  /\.bak$/, /\.bak-/, /\.orig$/, /~$/,
];

function expand(pattern) {
  const clean = pattern.replace(/\\/g, '/');
  if (!clean.includes('*')) return [clean];
  const parts = clean.split('/');
  const out = [];
  // ★ 2026-12-02：expand 的起点也要考虑 REPO —— `android/**`、`mm/**`、`test/**`、`tools/**`
  //   这些锚点在 node-1 与 ROOT 都不存在，只在仓库里；不认 REPO 就一个文件都扫不出来。
  const start = [SRC, ROOT, REPO].find((base) => fs.existsSync(path.join(base, parts[0]))) || ROOT;
  const relRoot = start;
  const walk = (dir, idx) => {
    if (idx >= parts.length) return;
    const part = parts[idx];
    if (part === '**') {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (skipDir.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full, idx);
        else if (idx === parts.length - 1) out.push(path.relative(relRoot, full).replace(/\\/g, '/'));
        if (e.isDirectory()) walk(full, idx + 1);
      }
      return;
    }
    if (part.includes('*')) {
      const re = new RegExp('^' + part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!re.test(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full, idx + 1);
        else if (idx === parts.length - 1) out.push(path.relative(relRoot, full).replace(/\\/g, '/'));
      }
      return;
    }
    const full = path.join(dir, part);
    if (!fs.existsSync(full)) return;
    const st = fs.statSync(full);
    if (idx === parts.length - 1) {
      if (st.isFile()) out.push(path.relative(relRoot, full).replace(/\\/g, '/'));
      return;
    }
    if (st.isDirectory()) walk(full, idx + 1);
  };
  walk(start, 0);
  return out;
}

const features = JSON.parse(fs.readFileSync(FEATURES, 'utf8')).features;
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const index = [];
for (const feature of features) {
  const files = [];
  for (const pattern of feature.files || []) {
    for (const rel of expand(pattern)) {
      if (skipRel.test(rel) || rel.endsWith('.log')) continue;
      if (skipFile.some((re) => re.test(rel))) continue;
      // ★ 2026-12-02：三处依次找 —— node-1（线上）→ ROOT → REPO（仓库）。
    //   以前只查前两处，导致只存在于仓库的文件（android/**、public/dev/**、mm/README.md、
    //   tools/build-*.mjs、test/match/*.test.js、public/index.html）找不到源而被跳过；
    //   脚本开头已 rmSync 整个目录，这些文件就永久消失了（实测 52 个路径会丢）。
    const src = [path.join(SRC, rel), path.join(ROOT, rel), path.join(REPO, rel)]
      .find((p) => fs.existsSync(p));
    if (!src) {
      console.warn(`snapshot-features: 找不到源，跳过 ${feature.id}: ${rel}`);
      continue;
    }
      const base = path.join(BASE, rel);
        const dst = path.join(OUT, feature.id, 'files', rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      if (fs.existsSync(base)) {
        const bdst = path.join(OUT, feature.id, 'base', rel);
        fs.mkdirSync(path.dirname(bdst), { recursive: true });
        fs.copyFileSync(base, bdst);
      }
      files.push({ path: rel, baseExists: fs.existsSync(base), customBytes: fs.statSync(src).size });
    }
  }
  index.push({ id: feature.id, name: feature.name, status: feature.status, files });
  console.log(feature.id, files.length);
}
fs.writeFileSync(path.join(OUT, 'index.json'), JSON.stringify(index, null, 2), 'utf8');
console.log('features', index.length, 'files', index.reduce((n, f) => n + f.files.length, 0));
