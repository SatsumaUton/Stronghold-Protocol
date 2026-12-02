#!/usr/bin/env node
// 校验「场景素材引用」与「清单登记」是否一致。
//
// 背景（MAINTENANCE §9.64，2026-12-02 玩家报「两张雪地图特别亮」）：
//   render/board3d/load.js 的 loadScenePack 从 scene.json 的 materials 里
//   收集所有 map / emissionMap / normalMap / glossMap 的**纹理名**，再用
//   assets.localUrl(group, name) 换成 URL。localAssetUrl 查不到清单条目就返回
//   null，图片不加载，那一层贴图直接消失。
//
//   我们批量替换 local/scene 时只更新了清单里**已有的**条目，没检查
//   scene.json 引用了哪些 —— 于是 TX_icewild_A_opaque_rgb（官方较新加的、给
//   「零 alpha 反照率」兜底的那张）漏在清单外，雪地地板没有反照率，只剩环境光，
//   整片发白。
//
// 判据：每个 stage 的 scene.json 引用的纹理，必须在 data/local-assets.json 的
//   对应组里登记，且 path 指向的文件在磁盘上真的存在。
//
// 用法：
//   node tools/check-scene-refs.mjs [--root <部署根>] [--json]
//   退出码 0 = 全部一致；1 = 有缺失（CI 可当闸门用）
//
// 默认根目录取 SP_ROOT（部署根，例如 D:\Stronghold-Protocol）或仓库自身。
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const wantJson = args.includes('--json');
const rootArg = args.indexOf('--root');
const REPO = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const ROOT = rootArg >= 0 ? path.resolve(args[rootArg + 1]) : (process.env.SP_ROOT || REPO);

/** 素材目录（部署时是节点目录的 public/assets，源仓库是 shared/assets 或 public/assets）。 */
const ASSET_DIRS = [
  path.join(ROOT, 'shared', 'assets'),
  path.join(ROOT, 'public', 'assets'),
  path.join(REPO, 'shared', 'assets'),
  path.join(REPO, 'public', 'assets'),
].filter((d, i, a) => fs.existsSync(d) && a.indexOf(d) === i);

/** 清单（data 是 junction，两种位置都试）。 */
const MANIFESTS = [
  path.join(ROOT, 'shared', 'data', 'local-assets.json'),
  path.join(ROOT, 'data', 'local-assets.json'),
  path.join(REPO, 'shared', 'data', 'local-assets.json'),
  path.join(REPO, 'data', 'local-assets.json'),
].filter((f, i, a) => fs.existsSync(f) && a.indexOf(f) === i);

function fail(msg) {
  console.error(msg);
  process.exit(2);
}
if (!ASSET_DIRS.length) fail('找不到素材目录（shared/assets 或 public/assets）');
if (!MANIFESTS.length) fail('找不到 data/local-assets.json');

const assets = ASSET_DIRS[0];
const manifest = JSON.parse(fs.readFileSync(MANIFESTS[0], 'utf8'));
const groups = manifest.groups || {};

/** 素材路径 /assets/local/... → 磁盘路径。 */
const diskPath = (p) => {
  if (typeof p !== 'string' || !p) return null;
  const rel = p.replace(/^\/assets\//, '');
  return path.join(assets, rel);
};

const report = { checked: 0, missing: [], noFile: [] };

/** 检查一个组里的名字是否都登记且文件存在。 */
function checkGroup(group, names, where) {
  const g = groups[group];
  for (const n of names) {
    report.checked += 1;
    const e = g && g[n];
    if (!e || typeof e.path !== 'string' || !e.path) {
      report.missing.push({ group, name: n, where });
      continue;
    }
    const f = diskPath(e.path);
    if (!f || !fs.existsSync(f)) report.noFile.push({ group, name: n, where, path: e.path });
  }
}

// ---- 1. 场景：每个 stage 目录下的 scene.json ----
const sceneRoot = path.join(assets, 'local', 'scene');
if (fs.existsSync(sceneRoot)) {
  for (const dir of fs.readdirSync(sceneRoot, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name === 'tex') continue;
    const f = path.join(sceneRoot, dir.name, 'scene.json');
    if (!fs.existsSync(f)) continue;
    let doc;
    try { doc = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }

    // load.js: namesOf('map', 'emissionMap') → scene/tex 组
    const texNames = new Set();
    const dataNames = new Set();
    const mats = doc.materials && typeof doc.materials === 'object' ? doc.materials : {};
    for (const m of Object.values(mats)) {
      if (!m || typeof m !== 'object') continue;
      for (const k of ['map', 'emissionMap']) if (typeof m[k] === 'string' && m[k]) texNames.add(m[k]);
      for (const k of ['normalMap', 'glossMap']) if (typeof m[k] === 'string' && m[k]) dataNames.add(m[k]);
    }
    checkGroup('scene/tex', texNames, `scene/${dir.name}`);
    checkGroup('scene/tex', dataNames, `scene/${dir.name}`);
  }
}

// ---- 2. 场景自身的文件（scene / bin / lmN / env） ----
if (fs.existsSync(sceneRoot)) {
  for (const dir of fs.readdirSync(sceneRoot, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name === 'tex') continue;
    const g = groups[`scene/${dir.name}`];
    if (!g) { report.missing.push({ group: `scene/${dir.name}`, name: '(整组)', where: dir.name }); continue; }
    const f = path.join(sceneRoot, dir.name, 'scene.json');
    if (!fs.existsSync(f)) continue;
    const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
    const need = ['scene', 'bin'];
    for (let i = 0; i < (doc.lightmaps | 0); i++) need.push(`lm${i}`);
    if (doc.env && typeof doc.env === 'object') need.push('env');
    checkGroup(`scene/${dir.name}`, need, dir.name);
  }
}

// ---- 3. 棋盘图集（map/autochess 等，loadBoardPack 的 PACK_IMAGES） ----
const boardGroups = Object.keys(groups).filter((k) => /^map\//.test(k));
for (const g of boardGroups) {
  for (const [n, e] of Object.entries(groups[g] || {})) {
    report.checked += 1;
    const f = diskPath(e && e.path);
    if (!f || !fs.existsSync(f)) report.noFile.push({ group: g, name: n, where: '(棋盘)', path: e && e.path });
  }
}

// ---- 输出 ----
if (wantJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`清单: ${MANIFESTS[0]}`);
  console.log(`素材: ${assets}`);
  console.log(`检查了 ${report.checked} 个引用`);
  if (!report.missing.length && !report.noFile.length) {
    console.log('\n✓ 场景与棋盘的素材引用全部已登记且文件存在');
  }
  if (report.missing.length) {
    console.log(`\n★ 清单未登记 ${report.missing.length} 个：`);
    for (const m of report.missing.slice(0, 40)) console.log(`    ${m.group} / ${m.name}   (${m.where})`);
    if (report.missing.length > 40) console.log(`    … 还有 ${report.missing.length - 40} 个`);
  }
  if (report.noFile.length) {
    console.log(`\n★ 清单登记了但磁盘缺文件 ${report.noFile.length} 个：`);
    for (const m of report.noFile.slice(0, 40)) console.log(`    ${m.group} / ${m.name} → ${m.path}`);
    if (report.noFile.length > 40) console.log(`    … 还有 ${report.noFile.length - 40} 个`);
  }
}

process.exit(report.missing.length || report.noFile.length ? 1 : 0);
