// server/http/buildTag.js — the build tag of the browser runtime this process serves (/healthz `build`).

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ROOT } from './config.js';

// ---------------------------------------------------------------------------------------------------
// build tag — the "your page is stale" signal (public/js/ui/buildGuard.js)
// ---------------------------------------------------------------------------------------------------

/**
 * The files that make up the runtime the BROWSER loads. A change in any of them is a new build: an already-open page
 * keeps the modules it imported at load time (ES modules live in the page's module map for its whole lifetime), so
 * without this signal a deployed fix could never reach a player who does not reload — a client-only battle fix
 * shipped exactly that way and stayed invisible on a page that had been opened before the deploy.
 *
 * The browser also imports `/sim/` from `server/sim/` and `/shared/`, and caches JSON from `/data/`. Include those
 * trees so a simulation-only or data-only deploy reaches old pages after the server restarts. `buildTag()` caches
 * this fingerprint for the process lifetime: files changing on disk do not advertise a new build before restart.
 * The rest of `server/` and downloaded media are not included.
 */
export const BUILD_INPUTS = Object.freeze(['public/index.html', 'public/js', 'public/css', 'server/sim', 'shared', 'data']);

/**
 * 2026-12-30：**浏览器运行时构建标识**（`/healthz.pageBuild`）。
 *
 * 浏览器会直接加载的前端页面（HTML / JS / CSS / 界面语言包）以及战斗模拟（`server/sim`）和
 * `shared` 模块。刷新提示由这些文件的变化触发：它们改了，旧页面必须重新加载才能拿到新模块；
 * `data/` 与纯后端代码（`server/match`、`server/http` 等）不算 —— 数据按请求拉取，纯后端不发到浏览器。
 * 前端页面与 sim 静态文件都直接从磁盘提供，**不需要重启节点**；pageBuildTag 使用短缓存按磁盘计算，
 * 这样未重启节点上的旧页面也能在玩家刷新后拿到新前端 / 新战斗规则。`BUILD_INPUTS` / `build` 保留原样
 * （兼容旧客户端与既有测试）。
 */
export const PAGE_BUILD_INPUTS = Object.freeze(['public/index.html', 'public/js', 'public/css', 'public/i18n', 'server/sim', 'shared']);

/** Names the static server never serves: dot files (`.DS_Store`, `.main.js.swp`) and editor backups (`main.js~`). */
const isIgnoredBuildName = (name) => name.startsWith('.') || name.endsWith('~');

/**
 * Trees under BUILD_INPUTS the browser is served only in part: the official versions' data (DESIGN §35.22, §35.23) — a
 * child of data/versions/ counts only when this process serves it (`servedVersionDirs`: the enabled versions'
 * directories, server/versions.js), so rebuilding a version the server does not offer is no new build.
 */
const VERSIONS_BUILD_DIR = 'data/versions';

/**
 * ★ 2026-10-31（本服）：**每台机器各自不同的运行时配置，不能参与 build 指纹。**
 *
 * 为什么需要：指纹是 `[相对路径, 大小, mtimeMs]`。上游是单机部署，`data/` 下的东西
 * 天然全站一致；但本服是 30 个独立目录，下面这些文件**本来就应该各机不同**：
 *
 *   * `data/create-room.json`  建房开关（维护者可能临时关掉某台机器的建房）
 *   * `data/room-ttl.json`     房间 TTL
 *   * `data/assets.json`       资源清单（各机素材挂载点 / 重建时间不同）
 *
 * 一旦参与指纹，同一份代码在 30 台机器上会算出不同的 build，
 * 玩家跨节点浏览时 `ui/buildGuard.js` 就以为「服务器更新了」并触发一次刷新。
 * 实测：30 个节点分成 4 种指纹，node-1 和多数节点不同，于是反复「刷一下」。
 *
 * 排除它们是安全的：浏览器读的是 `data/` 下的具体数据文件（关卡、干员…），
 * 不读这三个配置；「部署后旧页面能收到新版本」这个目的不受影响。
 */
const LOCAL_RUNTIME_FILES = new Set([
  'data/create-room.json',
  'data/room-ttl.json',
  'data/assets.json',
]);

/** 维护者手工副本（`*.bak-xxx` / `*.old` / `*.orig`）也不算版本。 */
const isBackupName = (rel) => /(?:\.bak|\.old|\.orig)(?:$|[-.])/i.test(path.posix.basename(rel));

/** Whether a BUILD_INPUTS-relative path takes part in the build tag. */
const isBuildInput = (rel) => !LOCAL_RUNTIME_FILES.has(rel) && !isBackupName(rel);

/**
 * 一个文件的内容指纹。**不看 mtime**：多节点部署下同一份代码在不同机器上的
 * mtime 必然不同（复制、同步、重启都会改），用它当版本号会让「服务器已更新，
 * 请刷新页面」在代码完全相同时反复误报 —— 2026-11-02 实测：node-1 与其余 29 台
 * 文件逐字节相同，指纹却不同。
 */
/**
 * Per-file content hash memo, keyed by absolute path: { size, mtimeMs, tag }.
 *
 * 2027-01-01: `/healthz.pageBuild` is computed from disk with only a 2 s cache, and every matchmaker /
 * dashboard probe of all 30 nodes (every 3 s) asks for `/healthz`. Without this memo every node re-read
 * and SHA1-hashed all 846 pageBuild files (~15 MB) every 3 s in lockstep, creating a host-wide CPU/disk
 * stall that made all tournament rooms lag. Reuse each file's hash while its size + mtime are unchanged.
 */
const contentTagMemo = new Map();
function contentTag(abs, stat = null) {
  try {
    const s = stat || fs.statSync(abs);
    const hit = contentTagMemo.get(abs);
    if (hit && hit.size === s.size && hit.mtimeMs === s.mtimeMs) return hit.tag;
    const tag = createHash('sha1').update(fs.readFileSync(abs)).digest('hex').slice(0, 12);
    contentTagMemo.set(abs, { size: s.size, mtimeMs: s.mtimeMs, tag });
    return tag;
  } catch { return 'unreadable'; }
}
/** @type {{ tag: string|null }|null} */
let buildCache = null;
/** @type {{ at: number, tag: string|null, root: string }|null} */
let pageBuildCache = null;
/** pageBuild 是磁盘前端页面的短缓存（前端静态文件直接从磁盘服务，不需要重启节点生效）。 */
export const PAGE_BUILD_CACHE_MS = 2000;

/**
 * Every file under `abs` (or `abs` itself), as `[relative path, size, mtimeMs]`, sorted by path. Missing → [].
 * @param {string} abs @param {string} rel @param {any[]} out @param {Set<string>} served the served data/versions children
 */
function buildEntries(abs, rel, out, served) {
  let stat;
  try { stat = fs.statSync(abs); } catch { return; }
  if (stat.isFile()) { if (isBuildInput(rel)) out.push([rel, stat.size, contentTag(abs, stat)]); return; }
  if (!stat.isDirectory()) return;
  let names;
  try { names = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
  for (const d of names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (isIgnoredBuildName(d.name)) continue;
    const child = path.join(abs, d.name);
    const childRel = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) {
      if (rel === VERSIONS_BUILD_DIR && !served.has(childRel)) continue;
      buildEntries(child, childRel, out, served);
    }
    else if (d.isFile()) {
      if (!isBuildInput(childRel)) continue;
      try { const s = fs.statSync(child); out.push([childRel, s.size, contentTag(child, s)]); } catch { /* ignore */ }
    }
  }
}

/**
 * Short hash of the served browser runtime (size + mtime of every BUILD_INPUTS file); null when nothing is readable.
 * @param {string} [root]
 * @param {{ servedVersionDirs?: string[] }} [opts] the absolute data/versions/<slug>/ directories this process serves
 */
export function computeBuildTag(root = ROOT, { servedVersionDirs = [] } = {}) {
  const out = [];
  const versionsAbs = path.join(root, ...VERSIONS_BUILD_DIR.split('/'));
  const served = new Set(servedVersionDirs.map((d) => path.relative(versionsAbs, path.resolve(d)))
    .filter((r) => r && !r.startsWith('..') && !path.isAbsolute(r) && !r.includes(path.sep)).map((r) => `${VERSIONS_BUILD_DIR}/${r}`));
  for (const rel of BUILD_INPUTS) buildEntries(path.join(root, rel), rel, out, served);
  if (!out.length) return null;
  out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const h = createHash('sha1');
  for (const [rel, size, body] of out) h.update(`${rel}\0${size}\0${body}\n`);
  return h.digest('hex').slice(0, 12);
}

/**
 * 浏览器运行时构建标识（HTML / JS / CSS / 界面语言包 / server/sim / shared），不包含 data 或纯后端代码。
 * @param {string} [root]
 */
export function computePageBuildTag(root = ROOT) {
  const out = [];
  for (const rel of PAGE_BUILD_INPUTS) buildEntries(path.join(root, rel), rel, out, new Set());
  if (!out.length) return null;
  out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const h = createHash('sha1');
  for (const [rel, size, body] of out) h.update(`${rel}\0${size}\0${body}\n`);
  return h.digest('hex').slice(0, 12);
}

/**
 * 浏览器运行时标识：按磁盘文件计算，短缓存（默认 2 秒）。
 *
 * 前端页面和 `/sim/` 战斗模块都是节点直接从磁盘提供的，更新它们不需要重启节点；玩家刷新页面即可拿到新文件。
 * 因此这里不能像 `buildTag()` 那样在进程启动时永久缓存 —— 否则未重启的节点永远报旧 pageBuild，
 * 旧页面收不到「前端页面已更新，请刷新页面」的提示（客户端战斗跑的是浏览器加载的 `/sim/` 模块，
 * 只改 server/sim 也一样需要刷新）。纯后端 / data 更新不影响这个值。
 * @param {string} [root]
 * @param {{ maxAgeMs?: number, now?: () => number }} [opts]
 */
export function pageBuildTag(root = ROOT, opts = {}) {
  const maxAge = Number.isFinite(opts.maxAgeMs) ? Math.max(0, opts.maxAgeMs) : PAGE_BUILD_CACHE_MS;
  const now = typeof opts.now === 'function' ? opts.now() : Date.now();
  if (maxAge > 0 && pageBuildCache && pageBuildCache.root === root && now - pageBuildCache.at < maxAge) {
    return pageBuildCache.tag;
  }
  const tag = computePageBuildTag(root);
  pageBuildCache = { at: now, tag, root };
  return tag;
}

/**
 * The build tag of THIS process. Computed once (`startServer` warms it at startup): the tag describes the files the
 * process is actually serving, every update restarts the server (DEPLOY.md), and re-reading the tree on a timer would
 * let a half-finished deploy — or a file that changed while the process kept running — move the tag under a page.
 * @param {string} [root] used by the first call only (tests)
 * @param {{ servedVersionDirs?: string[] }} [opts] used by the first call only (computeBuildTag)
 */
export function buildTag(root = ROOT, opts = {}) {
  if (buildCache === null) buildCache = { tag: computeBuildTag(root, opts) };
  return buildCache.tag;
}

/** Drop the cache: the next `buildTag()` / `pageBuildTag()` re-reads the tree (tests, and `startServer`). */
export function resetBuildTag() { buildCache = null; pageBuildCache = null; contentTagMemo.clear(); }
