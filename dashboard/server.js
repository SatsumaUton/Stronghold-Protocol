'use strict';
// 卫戍协议 · 节点管理面板（无第三方依赖）
// 端口 DASH_PORT（默认 3080）。数据来源：
//   * `pm2 jlist`  —— 进程状态、CPU、内存、重启次数、启动时间
//   * 各节点 /healthz —— 在线人数、房间数、运行时长
// 操作走 pm2 命令行：start / stop / restart（all 或单个 node-N）。

const http = require('node:http');
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
// ★ 2026-10-27 修复：原来这一行在 path require 之前就用了 path / BASE，启动即抛
//   `ReferenceError: Cannot access 'path' before initialization`，dashboard 无限重启。
//   一直没暴露是因为它从 10-26 起就没重启过（跑内存里的旧版本）。
//   BASE = 部署根（含 node-1 的那一级），优先 SP_ROOT。
const BASE = process.env.SP_ROOT || (() => {
  const up = path.resolve(__dirname, '..');
  return fs.existsSync(path.join(up, 'node-1')) ? up : __dirname;
})();
const updateFile = require(path.join(BASE, 'guard', 'update-file.cjs'));

// 防护 / 补丁相关的本地路径（面板只监听 127.0.0.1，这些操作不会被外网触发）
const GUARD = {
  heartbeat: path.join(BASE, 'guard', 'heartbeat.txt'),
  state: path.join(BASE, 'guard', 'state.json'),
  task: 'SP-Nginx-AutoBan',
};
const SCHTASKS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'schtasks.exe');
const GATE_PATH = path.join(BASE, 'content', 'game-gate.json');
function readGameGate() {
  try {
    const j = JSON.parse(fs.readFileSync(GATE_PATH, 'utf8'));
    return { start: j.start !== false, match: j.match !== false, echo: j.echo !== false, reason: String(j.reason || ''), updatedAt: j.updatedAt || 0 };
  } catch {
    return { start: true, match: true, echo: true, reason: '', updatedAt: 0 };
  }
}

function run(file, args, timeout = 120000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || '').slice(-3000), err: String(stderr || (err && err.message) || '').slice(-2000) }));
  });
}

/** 自动封 IP 守护状态，供面板展示。 */
function protectionSnapshot() {
  const snap = { autoban: { running: false, heartbeat: null, bans: [] } };
  try {
    const t = new Date(fs.readFileSync(GUARD.heartbeat, 'utf8').trim());
    snap.autoban.heartbeat = t.toISOString();
    snap.autoban.running = Date.now() - t.getTime() < 45_000;
  } catch { /* 没心跳文件 */ }
  try {
    const s = JSON.parse(fs.readFileSync(GUARD.state, 'utf8'));
    for (const [ip, v] of Object.entries(s.bans || {})) snap.autoban.bans.push({ ip, until: v.until });
  } catch { /* 没封禁状态 */ }
  return snap;
}

// 部署根目录：优先环境变量 SP_ROOT，否则由本文件位置推导（dashboard/ 的上一级）。
// 不写死盘符与用户名，仓库公开时不会泄露部署机的目录结构。
// ⚠ BASE 已在文件顶部定义（那里要先 require guard 模块），这里不再重复声明。
const NODES = 30;

// ---- 节点一致性检查（只读）：对比 node-2..30 与 node-1 的关键服务端文件 ----
const CONSISTENCY_FILES = [
  'server/lobby.js',
  'server/http/config.js',
  'server/net.js',
  'server/persist/index.js',
  'server/persist/persister.js',
  'shared/constants.js',
];
let consistencyCache = { at: 0, data: null };
function sha256File(p) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch { return null; }
}
function consistencySnapshot(force = false) {
  if (!force && consistencyCache.data && Date.now() - consistencyCache.at < 120_000) return consistencyCache.data;
  const base = {};
  for (const rel of CONSISTENCY_FILES) base[rel] = sha256File(path.join(BASE, 'node-1', rel));
  const bad = [];
  for (let n = 2; n <= NODES; n++) {
    const diffs = [];
    for (const rel of CONSISTENCY_FILES) {
      const h = sha256File(path.join(BASE, `node-${n}`, rel));
      if (!h || h !== base[rel]) diffs.push(rel);
    }
    if (diffs.length) bad.push({ n, diffs });
  }
  const data = { at: Date.now(), files: CONSISTENCY_FILES, total: NODES - 1, differing: bad.length, nodes: bad };
  consistencyCache = { at: data.at, data };
  return data;
}

// ---- 房间号（只读）：matchmaker 把各节点上报的房间目录写到 content/rooms.json ----
const ROOMS_FILE = path.join(BASE, 'content', 'rooms.json');
let roomsCache = { at: 0, data: null };
function roomsSnapshot() {
  if (roomsCache.data && Date.now() - roomsCache.at < 3000) return roomsCache.data;
  let data = { at: 0, total: 0, nodes: [] };
  try {
    const j = JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8'));
    const now = Date.now();
    const nodes = (j.nodes || [])
      .filter((x) => x && now - (Number(x.at) || 0) < 120_000)
      .map((x) => ({ n: x.n, rooms: Array.isArray(x.rooms) ? x.rooms : (x.codes || []).map((code) => ({ code })) }))
      .filter((x) => x.rooms.length);
    data = { at: j.at || 0, total: nodes.reduce((s, x) => s + x.rooms.length, 0), nodes };
  } catch { /* 还没有文件 */ }
  roomsCache = { at: Date.now(), data };
  return data;
}
const PORT = Number(process.env.DASH_PORT || 3080);
const HOST = process.env.DASH_HOST || '127.0.0.1';
const TOKEN = process.env.DASH_TOKEN || '';
const LOG_DIR = path.join(BASE, 'logs');
const PUB = path.join(__dirname, 'public');

// 后台共享样式目录（节点控制台 + matchmaker 后台共用，见 serveStatic 里的 /__admin-ui/）。
// 单独放一层，是因为两个服务各有自己的 public/，互相读不到对方目录。
const SHARED_ADMIN_UI = path.join(BASE, 'shared', 'admin-ui');

// nginx 的路径：跟着部署根走，不要写死旧目录。
// ⚠ 2026-10-28：这里原来写的是 D:\sp-nginx（迁移前的旧路径），
//   于是控制台上的「启动 / 重载配置 / 停止」按钮全都指向一个不存在的 exe，
//   点了没有任何效果 —— 维护者以为能重载，其实什么都没发生。
const NGINX = {
  exe: path.join(BASE, 'nginx', 'nginx.exe'),
  prefix: BASE + path.sep + 'nginx' + path.sep,
  pid: path.join(BASE, 'nginx', 'logs', 'nginx.pid'),
  portal: 'https://stronghold.luobomiao.love/',
};
const nodeName = (n) => `node-${n}`;
const nodePort = (n) => 3000 + n;
const nodeUrl = (n, host) => `http://${host}:${nodePort(n)}/`;

let snapshot = { ts: 0, nodes: [], summary: { online: 0, total: NODES, players: 0, rooms: 0, mem: 0 }, error: null };
// ---- 指标历史（点线图用）：30 秒采样一次，保留 24 小时 ----
const HISTORY_FILE = path.join(BASE, 'content', 'metrics-history.json');
const HISTORY_STEP_MS = 30_000;
const HISTORY_MAX = 2880; // 24h / 30s
let history = [];
try { history = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); if (!Array.isArray(history)) history = []; } catch { history = []; }
let historyWrites = 0;
function pushHistory(s) {
  const now = Date.now();
  const last = history[history.length - 1];
  if (last && now - last.t < HISTORY_STEP_MS - 1000) return;
  history.push({ t: now, players: s.players | 0, ai: s.ai | 0, rooms: s.rooms | 0, online: s.online | 0 });
  if (history.length > HISTORY_MAX) history = history.slice(history.length - HISTORY_MAX);
  if (++historyWrites % 10 === 0) {
    try { fs.writeFileSync(HISTORY_FILE, JSON.stringify(history)); } catch { /* 忽略 */ }
  }
}

let refreshing = false;

/**
 * ★ 2026-12-01（维护者：「无法读取 pm2 进程列表（pm2 未运行？）」—— 但 pm2 明明在跑）：
 *
 *   根因不是 pm2 没跑，而是**找不到 pm2 的 JS 入口**。
 *   `PM2_JS` 以前只用 `process.env.APPDATA` 推导，而 dashboard 是由 pm2 以 **SYSTEM** 身份拉起的
 *   （`ecosystem.config.cjs` 里是系统计划任务启动），SYSTEM 的 APPDATA 指向
 *   `C:\Windows\system32\config\systemprofile\AppData\Roaming` —— 那里**没有 pm2**；
 *   pm2 实际装在 `C:\Users\<用户>\AppData\Roaming\npm\node_modules\pm2\bin\pm2`。
 *   于是 `node <不存在的路径> jlist` 直接报错 → 列表为空 → 控制台显示「pm2 未运行？」。
 *
 *   现在按候选顺序**逐个探测真实存在的那一个**（第一次成功就缓存），顺序：
 *     ① SP_PM2_JS（运维显式指定，优先）
 *     ② 进程自己的 APPDATA（非 SYSTEM 身份启动时正确）
 *     ③ USERPROFILE / 各用户目录下的 npm 全局目录（SYSTEM 身份时正确）
 *     ④ PATH 里的 pm2（npm 全局 bin 若在 PATH 中）
 *   全部找不到时才退回原来的推导值，让日志里能看到具体路径。
 */
function resolvePm2Js() {
  const candidates = [];
  const push = (p) => { if (p && !candidates.includes(p)) candidates.push(p); };
  if (process.env.SP_PM2_JS) push(process.env.SP_PM2_JS);
  if (process.env.APPDATA) push(path.join(process.env.APPDATA, 'npm', 'node_modules', 'pm2', 'bin', 'pm2'));
  if (process.env.USERPROFILE) push(path.join(process.env.USERPROFILE, 'AppData', 'Roaming', 'npm', 'node_modules', 'pm2', 'bin', 'pm2'));
  // 各用户目录（SYSTEM 身份时 USERPROFILE 指向 systemprofile，需要扫真实用户的目录）
  try {
    const usersRoot = path.join(process.env.SystemDrive || 'C:', 'Users');
    for (const name of fs.readdirSync(usersRoot)) {
      push(path.join(usersRoot, name, 'AppData', 'Roaming', 'npm', 'node_modules', 'pm2', 'bin', 'pm2'));
    }
  } catch { /* 读不到用户目录就跳过 */ }
  // PATH 里的 pm2（有的是 pm2.cmd，指针到同目录的 node_modules/pm2/bin/pm2）
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    push(path.join(dir, 'node_modules', 'pm2', 'bin', 'pm2'));
  }
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return candidates[0] || '';
}
const PM2_JS = resolvePm2Js();
/** pm2 的 JS 入口探测结果（启动时算一次；控制台/运维据此在日志里说明为什么读不到）。 */
const PM2_AVAILABLE = (() => { try { return !!PM2_JS && fs.existsSync(PM2_JS); } catch { return false; } })();

/**
 * 上一次成功读到的 pm2 进程表。`jlist` 偶尔会因为守护进程忙 / 拉不起来而失败，
 * 这时**不要**把整块面板清空，继续用这一份（并在页面上标成「上次已知」）。
 * @type {any[] | null}
 */
let lastPm2List = null;
/** 最近一次 jlist 失败的真实原因（给页面/日志看，不再是笼统的「读取失败」）。 */
let lastPm2Error = null;

/**
 * 调一次 `pm2 jlist`。
 *
 * ★ 2026-12-01（维护者：「刚刚提示 pm2 可执行入口找到了，但 jlist 读取失败」）：
 *   实测 `node <pm2> jlist` 只要 **0.8 秒**、输出 300+ KB，所以 8 秒本来够 ——
 *   失败是偶发的：守护进程正忙（并发 reload/restart）、或那一瞬间 fork 出来的 node
 *   被系统拖慢。一次失败就把整个面板判成「pm2 没运行」太脆了。现在：
 *     ① 超时 8 s → **25 s**（30 个应用的 jlist 输出会更大）；
 *     ② 失败**重试一次**（间隔 400 ms）；
 *     ③ 仍失败时**沿用上一次成功的列表**，并把真实 stderr 记进 lastPm2Error。
 * @returns {Promise<{ list: any[] | null, error: string | null, stale: boolean }>}
 */
function pm2JlistOnce() {
  return new Promise((resolve) => {
    execFile(process.execPath, [PM2_JS, 'jlist'], { timeout: 25000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const why = String((stderr || '').trim() || err.message || err).slice(0, 300);
          return resolve({ list: null, error: why });
        }
        try {
          const j = JSON.parse(stdout);
          if (!Array.isArray(j)) return resolve({ list: null, error: 'jlist returned a non-array' });
          return resolve({ list: j, error: null });
        } catch (e) {
          return resolve({ list: null, error: `jlist JSON parse failed: ${e.message}` });
        }
      });
  });
}

async function pm2Jlist() {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await pm2JlistOnce();
    if (r.list) {
      lastPm2List = r.list;
      lastPm2Error = null;
      return { list: r.list, error: null, stale: false };
    }
    lastPm2Error = r.error;
    if (attempt === 1) await new Promise((res) => setTimeout(res, 400));
  }
  // 两次都失败：有上一次成功的结果就继续用它，并在页面上标明是「上次已知」
  if (lastPm2List) return { list: lastPm2List, error: null, stale: true, why: lastPm2Error };
  return { list: null, error: lastPm2Error, stale: false };
}

const probeCache = new Map();
async function probe(n) {
  const hit = probeCache.get(n);
  // Legacy nodes (old code ignoring probe=1) still compute pageBuild on every /healthz; cache them
  // 30-45 s with a per-node offset so all 30 never stall together. Current nodes are probed normally.
  if (hit && hit.legacy && Date.now() - hit.at < 30_000 + (n % 30) * 500) return hit.res;
  const started = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${nodePort(n)}/healthz?probe=1`, { signal: AbortSignal.timeout(2000) });
    const data = await res.json();
    const legacy = !!data && typeof data === 'object' && Object.prototype.hasOwnProperty.call(data, 'pageBuild');
    const out = { httpOk: res.ok, ms: Date.now() - started, health: data };
    probeCache.set(n, { at: Date.now(), res: out, legacy });
    return out;
  } catch (e) {
    const out = { httpOk: false, ms: Date.now() - started, health: null, error: String(e && e.message || e) };
    probeCache.set(n, { at: Date.now(), res: out, legacy: false });
    return out;
  }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function nginxStatus() {
  let pid = null;
  try { pid = Number(String(fs.readFileSync(NGINX.pid, 'utf8')).trim()) || null; } catch { /* 没有 pid 文件 */ }
  const alive = pid ? pidAlive(pid) : false;
  let portalOk = false;
  try {
    const res = await fetch(NGINX.portal, { signal: AbortSignal.timeout(1200) });
    portalOk = res.ok;
  } catch { /* 没在监听 */ }
  return { running: alive || portalOk, pid, alive, portalOk, portal: NGINX.portal };
}

function nginxSignal(signal) {
  return new Promise((resolve) => {
    execFile(NGINX.exe, ['-p', NGINX.prefix, '-s', signal], { timeout: 10000, windowsHide: true },
      (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || (err && err.message) || '') }));
  });
}

function nginxStart() {
  return new Promise((resolve) => {
    try {
      const child = spawn(NGINX.exe, ['-p', NGINX.prefix], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      resolve({ ok: true, out: 'started' });
    } catch (e) {
      resolve({ ok: false, err: String(e && e.message || e) });
    }
  });
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const pm2 = await pm2Jlist();
    const list = pm2.list;
    const byName = new Map((list || []).map((p) => [p.name, p]));
    const nodes = await Promise.all(Array.from({ length: NODES }, async (_, i) => {
      const n = i + 1;
      const name = nodeName(n);
      const app = byName.get(name) || null;
      const probeResult = await probe(n);
      const env = (app && app.pm2_env) || {};
      return {
        n,
        name,
        port: nodePort(n),
        status: env.status || 'missing',
        pid: app ? app.pid : null,
        cpu: app && typeof app.monit === 'object' ? app.monit.cpu : 0,
        mem: app && typeof app.monit === 'object' ? app.monit.memory : 0,
        restarts: env.restart_time != null ? env.restart_time : 0,
        uptimeMs: env.pm_uptime ? Date.now() - env.pm_uptime : 0,
        httpOk: probeResult.httpOk,
        latencyMs: probeResult.ms,
        health: probeResult.health,
        error: probeResult.error || null,
      };
    }));
    const online = nodes.filter((x) => x.status === 'online').length;
    let matchmaking = null;
    try {
      const res = await fetch('http://127.0.0.1:3090/api/stats', { signal: AbortSignal.timeout(1500) });
      const j = await res.json();
      matchmaking = { waiting: j.waiting, tickets: j.tickets, matches: j.matches, parties: j.parties, partyWaiting: j.partyWaiting, byDifficulty: j.byDifficulty || null, ok: true };
    } catch { matchmaking = { ok: false, waiting: 0, tickets: 0, matches: 0, parties: 0, partyWaiting: 0 }; }
    snapshot = {
      ts: Date.now(),
      nodes,
      nginx: await nginxStatus(),
      matchmaking,
      protection: protectionSnapshot(),
      consistency: consistencySnapshot(),
      rooms: roomsSnapshot(),
      summary: {
        online,
        total: NODES,
        players: nodes.reduce((s, x) => s + ((x.health && x.health.humans) || 0), 0),
        connections: nodes.reduce((s, x) => s + ((x.health && x.health.sockets) || 0), 0),
        guests: nodes.reduce((s, x) => s + ((x.health && x.health.guests) || 0), 0),
    ai: nodes.reduce((s, x) => s + ((x.health && x.health.bots) || 0), 0),
        rooms: nodes.reduce((s, x) => s + ((x.health && x.health.rooms) || 0), 0),
        matches: nodes.reduce((s, x) => s + ((x.health && x.health.matches) || 0), 0),
        mem: nodes.reduce((s, x) => s + (x.mem || 0), 0),
      },
      /**
       * ★ 2026-12-01：提示要说明**真实原因**。以前 pm2 明明在跑、只是找不到 JS 入口，
       *   也一律写「pm2 未运行？」，运维只能干瞪眼。现在分三种说清楚；
       *   偶发失败还给出了 pm2 自己的 stderr，并且会沿用上一次读到的列表。
       */
      error: list ? null
        : (PM2_AVAILABLE
          ? `pm2 可执行入口找到了（${PM2_JS}），但 jlist 连续两次失败：${pm2.error || '原因未知'}`
          : `找不到 pm2 的可执行入口（找过 ${PM2_JS || '多个候选路径'}）。可在启动 dashboard 前设置环境变量 SP_PM2_JS 指向 pm2 的 bin/pm2`),
      /** true = 这份数据来自上一次成功的 jlist（本次读取失败），页面据此标注「上次已知」。 */
      pm2Stale: !!pm2.stale,
    };
    try { pushHistory(snapshot.summary); } catch { /* 忽略 */ }
  } finally {
    refreshing = false;
  }
}

function runPm2(args) {
  return new Promise((resolve) => {
    // cwd 必须是部署根：pm2 是相对「当前进程的工作目录」找 ecosystem 文件的，
    // dashboard 由 pm2 从别处拉起时 cwd 不一定是 BASE，会报
    // `[PM2][ERROR] File ecosystem.config.cjs not found`。
    execFile(process.execPath, [PM2_JS, ...args],
      { timeout: 180000, windowsHide: true, cwd: BASE, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({ ok: !err, out: String(stdout || '').slice(-4000), err: String(stderr || '').slice(-2000) });
      });
  });
}

// ===================================================================
// 运维（原 `运维.bat` 菜单的网页版）
//
// 判断「节点跑的是新代码还是旧代码」用的是同一个口径：进程启动时间 vs
// 该节点 server/ 下所有 .js 的最新 mtime。pm2 的 pm_uptime 来自 jlist，
// 比 /healthz 的 uptimeSec 更准（后者会被节点自己算错）。
//
// 安全规则（手册 §9.9 / 重启纪律）：
//   * matches > 0 的节点【永远】不动，前端传什么都不行 —— 这里再复查一次；
//   * matches = 0 的节点即使有房间/连接也安全，浏览器会自动重连；
//   * 重启必须 confirm:true，不做静默执行。
// ===================================================================
const OPS_STALE_MS = 3000;
let opsCache = { at: 0, data: null };

/**
 * 「最新代码」的时刻 —— 某个节点进程的启动时间超过它，才算载入了最新代码。
 *
 * ⚠ 2026-10-28 修正：原来只扫 `server/`，**漏掉了 `shared/`**。
 * 这两个目录都是「每个节点各自一份副本」，改了都要分发 + 重启才生效：
 *   * `server/`  —— 连接、会话、对局、路由
 *   * `shared/`  —— 协议白名单（`protocol.js` 的 `C2S`）、常量、玩法规则
 * 只扫 `server/` 的后果：改完 `shared/` 之后控制台照样显示「已跑最新代码」，
 * 实际节点内存里还是旧的。复活（`g.revive`）就是这么被漏掉的 ——
 * 控制台说 24 台最新，真正能用的只有 7 台。
 *
 * `public/` 不算在内：那些是浏览器加载的，玩家刷新页面即可，不需要重启节点。
 *
 * ---- 为什么不能只看 mtime ----
 * 文件 mtime 会被「重新分发同样的内容」刷新（Copy-Item / 手工再复制一遍都会），
 * 于是刚重启、明明已经加载新代码的节点，会因为文件时间变新而被判成「旧代码」。
 * 2026-10-28 就实测踩到：node-9/14/22/25 启动于 22:44，复活实测可用，
 * 但 22:47 重新分发把 mtime 刷成 22:47，它们立刻被误判成旧代码。
 *
 * 所以这里改成「按内容算」：把参与判定的所有 .js 的哈希合成一个指纹，
 * 只在**指纹真的变了**才更新一个标记文件（content/ops-code-stamp.json）；
 * 判定用标记文件里记下的时刻，而不是文件系统时间。重复分发同样的内容不会动它。
 *
 * @param {boolean} [breakdown] 为 true 时返回 {at, byKind, sig}
 */
const CODE_DIRS = ['server', 'shared'];   // 加目录前先确认它是不是「改完必须重启节点」
const CODE_STAMP = path.join(BASE, 'content', 'ops-code-stamp.json');
let __codeSigCache = { at: 0, sig: null, kindSig: null };

/** 扫 CODE_DIRS，返回 {sig, kindSig:{server, shared}} —— 内容指纹，与文件时间无关。 */
function codeFingerprint() {
  if (__codeSigCache.sig && Date.now() - __codeSigCache.at < 5000) {
    return { sig: __codeSigCache.sig, kindSig: __codeSigCache.kindSig };
  }
  const all = crypto.createHash('sha1');
  const kindSig = {};
  for (const kind of CODE_DIRS) kindSig[kind] = crypto.createHash('sha1');
  // node-1 是母版（sync-nodes.cjs 的参照源），拿它算指纹即可代表「最新代码是什么样」。
  // 用 node-1 而不是扫全部 30 台：扫描量小一个数量级，且语义正确 ——
  // 我们关心的是「最新代码长什么样」，不是「有没有节点漏分发」。
  const n = 1;
  for (const kind of CODE_DIRS) {
    const dir = path.join(BASE, `node-${n}`, kind);
    const stack = [dir];
    const files = [];
    while (stack.length) {
      const cur = stack.pop();
      let ents;
      try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        const full = path.join(cur, e.name);
        if (e.isDirectory()) { stack.push(full); continue; }
        if (!e.name.endsWith('.js')) continue;
        files.push(full);
      }
    }
    files.sort();                              // 顺序稳定，指纹才稳定
    for (const f of files) {
      let buf;
      try { buf = fs.readFileSync(f); } catch { continue; }
      const rel = path.relative(dir, f).replace(/\\/g, '/');
      const h = crypto.createHash('sha1').update(buf).digest('hex');
      all.update(`${kind}/${rel}:${h}\n`);
      kindSig[kind].update(`${rel}:${h}\n`);
    }
  }
  const sig = all.digest('hex');
  const kindOut = {};
  for (const k of CODE_DIRS) kindOut[k] = kindSig[k].digest('hex');
  __codeSigCache = { at: Date.now(), sig, kindSig: kindOut };
  return { sig, kindSig: kindOut };
}

/** 读出（必要时新建）代码标记：{ sig, at, kindAt:{server,shared} }。只在指纹变化时更新 at。 */
function codeStamp() {
  const { sig, kindSig } = codeFingerprint();
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(CODE_STAMP, 'utf8')); } catch { /* 第一次 */ }
  if (prev && prev.sig === sig && prev.at) {
    return { sig, at: Number(prev.at), kindAt: prev.kindAt || {} };
  }
  // 指纹变了（或第一次运行）：把「现在」记为这批内容的生效时刻。
  // 第一次运行时节点可能早就加载了同一批内容，会被判成旧代码 —— 这是保守方向，最多多等一次重启。
  const now = Date.now();
  const kindAt = {};
  const prevKind = (prev && prev.kindSig) || {};
  for (const k of CODE_DIRS) {
    kindAt[k] = (prevKind[k] && prevKind[k] === kindSig[k] && prev && prev.kindAt && prev.kindAt[k])
      ? Number(prev.kindAt[k]) : now;
  }
  try {
    fs.mkdirSync(path.dirname(CODE_STAMP), { recursive: true });
    fs.writeFileSync(CODE_STAMP, JSON.stringify({ sig, kindSig, at: now, kindAt, updatedAt: new Date(now).toISOString() }, null, 2));
  } catch { /* 写不了就只是每次重算 */ }
  return { sig, at: now, kindAt };
}

/**
 * 「最新代码」的时刻。签名保持不变，调用方无需改动。
 * @param {boolean} [breakdown]
 */
function latestCodeMtime(breakdown) {
  const st = codeStamp();
  return breakdown ? { at: st.at, byKind: st.kindAt, sig: st.sig } : st.at;
}

/**
 * nginx 当前对外开放的节点（解析 split_clients 的权重行）。
 *
 * ★ 2026-10-31：节点列表从 nginx.conf 移到了 `nginx/conf/open-nodes.conf`
 *   （由 tools/sync-open-nodes.ps1 按「/healthz 是否存活」自动生成并 reload，
 *    见 MAINTENANCE.md §9.34）。所以先读那份，读不到再退回主配置里的旧位置
 *   —— 兼容还没做这次改动的部署。
 */
function readOpenList() {
  const parse = (text) => {
    const out = [];
    const re = /^\s*[\d.]+%\s+(?:\$sp_route_)?(\d+);/gm;
    let m;
    while ((m = re.exec(text))) out.push(Number(m[1]));
    return Array.from(new Set(out)).sort((a, b) => a - b);
  };
  try {
    const openFile = path.join(BASE, 'nginx', 'conf', 'open-nodes.conf');
    if (fs.existsSync(openFile)) {
      const parsed = parse(fs.readFileSync(openFile, 'utf8'));
      if (parsed.length) return parsed;
    }
  } catch { /* fall through */ }
  try {
    return parse(fs.readFileSync(path.join(BASE, 'nginx', 'conf', 'nginx.conf'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 节点开放列表自动维护（tools/sync-open-nodes.ps1 + 计划任务 SP-Open-Nodes）的运行情况。
 *
 * 为什么放在这里：这份列表决定了「新访客落到哪些节点」，是线上可用性的一部分。
 * 维护者需要在控制台直接看到「谁在维护它、上次什么时候跑的、有没有节点被摘掉」，
 * 而不是去翻日志文件。
 *
 * @returns {{ available: boolean, logAt: number|null, agoSec: number|null,
 *   alive: number[]|null, dead: number[]|null, changed: boolean|null,
 *   lastLine: string|null, fileAt: number|null } }
 */
function readOpenSync() {
  const out = {
    available: false, logAt: null, agoSec: null,
    alive: null, dead: null, deadNodes: [], changed: null, lastLine: null, fileAt: null,
  };
  const openFile = path.join(BASE, 'nginx', 'conf', 'open-nodes.conf');
  try {
    if (fs.existsSync(openFile)) out.fileAt = fs.statSync(openFile).mtimeMs;
  } catch { /* ignore */ }

  try {
    const logFile = path.join(BASE, 'logs', 'open-nodes.log');
    if (!fs.existsSync(logFile)) return out;
    out.available = true;
    // 日志按「===== 时间 =====」分块。只取最后一个块：
    // 末尾经常还夹着别处（nginx-reload 子任务）的输出，所以从尾部往前找最后一条
    // 「节点探测」行是更稳的做法，比整块正则匹配可靠。
    const raw = fs.readFileSync(logFile, 'utf8');
    const lines = raw.split(/\r?\n/);
    let stampIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/^===== \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} =====$/.test(lines[i].trim())) { stampIdx = i; break; }
    }
    if (stampIdx >= 0) {
      const m = /^===== (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) =====$/.exec(lines[stampIdx].trim());
      if (m) {
        const t = Date.parse(`${m[1]}T${m[2]}`);
        if (Number.isFinite(t)) {
          out.logAt = t;
          out.agoSec = Math.max(0, Math.round((Date.now() - t) / 1000));
        }
      }
    }
    // 从最后一条「节点探测」往后扫，直到遇到下一条时间戳
    let start = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/节点探测:/.test(lines[i])) {
        // 确认它属于最新那一块（即 stampIdx 之前没有更新的块）
        if (stampIdx >= 0 && i < stampIdx) break;
        start = i; break;
      }
    }
    if (start >= 0) {
      const tail = [];
      for (let i = start; i < lines.length && i < start + 12; i++) {
        if (i > start && /^===== /.test(lines[i].trim())) break;
        tail.push(lines[i]);
      }
      const block = tail.join('\n');
      const aliveM = /节点探测:\s*存活\s*(\d+)\s*\/\s*挂掉\s*(\d+)/.exec(block);
      if (aliveM) { out.alive = Number(aliveM[1]); out.dead = Number(aliveM[2]); }
      const deadListM = /挂掉:\s*([\d,]+)/.exec(block);
      if (deadListM) out.deadNodes = deadListM[1].split(',').map(Number).filter(Number.isInteger);
      if (/节点列表变化/.test(block)) out.changed = true;
      else if (/配置无变化/.test(block)) out.changed = false;
      const last = tail.filter((l) => l.trim()).pop();
      if (last) out.lastLine = last.trim().slice(0, 120);
    }
  } catch { /* ignore */ }
  return out;
}

async function opsState() {
  if (opsCache.data && Date.now() - opsCache.at < OPS_STALE_MS) return opsCache.data;
  const codeInfo = latestCodeMtime(true);
  const codeAt = codeInfo.at;
  const pm2 = await pm2Jlist();
  const list = pm2.list;
  const byName = new Map((list || []).map((p) => [p.name, p]));
  const nodes = await Promise.all(Array.from({ length: NODES }, async (_, i) => {
    const n = i + 1;
    const app = byName.get(nodeName(n));
    const env = (app && app.pm2_env) || {};
    const pr = await probe(n);
    const h = pr.health || {};
    const startedAt = env.pm_uptime || null;
    // 没跟上时说是哪一块没跟上：server（服务端逻辑）还是 shared（协议/常量/规则）。
    // ⚠ 必须分目录比对，不能拿「两者里最旧的那个时刻」统一比 ——
    // server 是 21:18、shared 是 22:40，取最小值会把「21:30 启动、只加载了旧 shared」的节点
    // 误判成最新（2026-10-28 实测踩到，17 台误报）。
    const behind = [];
    if (startedAt && codeInfo.byKind) {
      for (const kind of CODE_DIRS) {
        const t = Number(codeInfo.byKind[kind]) || 0;
        if (t && startedAt < t) behind.push(kind);
      }
    }
    const fresh = !!(startedAt && codeAt && behind.length === 0);
    return {
      n,
      name: nodeName(n),
      status: env.status || 'missing',
      fresh,
      behind,
      startedAt,
      matches: Number(h.matches) || 0,
      rooms: Number(h.rooms) || 0,
      // 多人匹配正在排队等的人数：他们不在任何房间里，只有这个字段能看见
      queued: Number(h.queued) || 0,
      sockets: Number(h.sockets) || 0,
      // ★ 2026-11-28：humans 现在只数在线真人（server/lobby.js stats），离线单独一项
      // ★ 2026-11-29：已离场（挂机 / 投票移出 / 自己退出 / 窗口到期）再单独一项，
      //   不再混进 offline —— 「不会回来了」和「掉线等重连」不是一回事（维护者口径）。
      players: (Number(h.humans) || 0) + (Number(h.bots) || 0),
      offline: Number(h.offline) || 0,
      departed: Number(h.departed) || 0,
      alive: pr.httpOk,
      // 只有「跑旧代码 + 没对局 + 进程活着」才允许重启
      restartable: !fresh && Number(h.matches) === 0 && pr.httpOk,
    };
  }));
  const queued = nodes.reduce((a, x) => a + (x.queued || 0), 0);
  const restartable = nodes.filter((x) => x.restartable).map((x) => x.n);
  const stale = nodes.filter((x) => !x.fresh && x.alive).map((x) => x.n);
  const data = {
    at: Date.now(),
    codeAt,
    codeKindAt: codeInfo.byKind,
    nodes,
    queued,
    restartable,
    stale,
    fresh: nodes.filter((x) => x.fresh).map((x) => x.n),
    openList: readOpenList(),
    // 2026-10-31：节点开放列表由 tools/sync-open-nodes.ps1 每 5 分钟自动维护
    //（SP-Open-Nodes，SYSTEM，Session 0）。这里把那一侧的运行情况一起报出来，
    // 否则控制台只能看到「开放了哪些」，看不到「谁在维护它、上次跑得怎么样」。
    openSync: readOpenSync(),
    summary: {
      alive: nodes.filter((x) => x.alive).length,
      matches: nodes.reduce((s, x) => s + x.matches, 0),
      rooms: nodes.reduce((s, x) => s + x.rooms, 0),
      players: nodes.reduce((s, x) => s + x.players, 0),
      offline: nodes.reduce((s, x) => s + (x.offline || 0), 0),
      departed: nodes.reduce((s, x) => s + (x.departed || 0), 0),
    },
  };
  opsCache = { at: data.at, data };
  return data;
}

/** 重启空闲节点：重新取一次状态（不信前端传来的列表），逐个复查 matches。 */
async function opsRestartIdle(want) {
  opsCache = { at: 0, data: null };
  const st = await opsState();
  let targets = st.restartable;
  if (Array.isArray(want) && want.length) targets = targets.filter((n) => want.includes(n));
  if (!targets.length) return { ok: true, restarted: [], skipped: [], message: '没有可以重启的空闲节点' };

  // 最后一道闸：重启前立刻再逐个确认 matches=0，有变化就剔除
  const safe = [];
  const skipped = [];
  for (const n of targets) {
    const pr = await probe(n);
    const m = Number((pr.health || {}).matches) || 0;
    if (m === 0) safe.push(n); else skipped.push({ n, matches: m });
  }
  if (!safe.length) return { ok: true, restarted: [], skipped, message: '复查时有节点开始了对局，已全部跳过' };

  // 用绝对路径：不依赖 cwd，也不会被别的 ecosystem 文件抢走
  const eco = path.join(BASE, 'ecosystem.config.cjs');
  if (!fs.existsSync(eco)) {
    return { ok: false, restarted: [], skipped, error: `找不到 ${eco}`, message: '没有重启任何节点（找不到 ecosystem.config.cjs）' };
  }
  const res = await runPm2(['startOrReload', eco, '--only', safe.map(nodeName).join(','), '--update-env']);
  opsCache = { at: 0, data: null };
  if (!res.ok) {
    // pm2 失败时【绝不能】报「已重启」——之前就是这样误报，实际一个都没动
    return {
      ok: false,
      restarted: [],
      skipped,
      out: res.out.slice(-1500),
      err: res.err.slice(-1200),
      message: `重启失败，没有节点被重启：${(res.err || res.out || '').split('\n').filter(Boolean).pop() || '未知原因'}`,
    };
  }
  // 成功了才 save（失败时 save 会固化一个可能不对的进程表）
  await runPm2(['save']);
  // 复查：起来了吗？新旧对不对？
  await new Promise((r) => setTimeout(r, 6000));
  opsCache = { at: 0, data: null };
  const after = await opsState();
  const stillOld = safe.filter((n) => {
    const x = after.nodes.find((y) => y.n === n);
    return x && !x.fresh;
  });
  const dead = safe.filter((n) => {
    const x = after.nodes.find((y) => y.n === n);
    return x && !x.alive;
  });
  let message = `已重启 ${safe.length} 个：${safe.join(', ')}`;
  if (dead.length) message += `；⚠ 未响应：${dead.join(', ')}`;
  if (stillOld.length) message += `；⚠ 仍是旧代码：${stillOld.join(', ')}`;
  return {
    ok: !dead.length && !stillOld.length,
    restarted: safe,
    skipped,
    dead,
    stillOld,
    out: res.out.slice(-1500),
    err: res.err.slice(-800),
    message,
  };
}

// ===================================================================
// 一键重启全部节点
//
// 和「重启空闲节点」的区别：这个**不看新旧代码**，30 台全重启。
// 但正在对局的节点会打断玩家，所以分成两种模式：
//   默认          只重启空闲的（matches = 0），有对局的跳过并在结果里列出来
//   includeBusy   连正在对局的也重启 —— 必须显式传，而且界面要二次确认
//
// 无论哪种模式，真正动手之前都会**逐个再探一次** matches：前端那份状态可能是几秒前的，
// 中途有人开局就不能算空闲了（和 opsRestartIdle 的「最后一道闸」同一个理由）。
// ===================================================================
/**
 * @param {{ includeBusy?: boolean, dryRun?: boolean }} [opts]
 */
async function opsRestartAll(opts = {}) {
  const includeBusy = opts.includeBusy === true;
  const dryRun = opts.dryRun === true;
  opsCache = { at: 0, data: null };
  const st = await opsState();

  // 最后一次逐个复查：活着的才算候选，有对局的按 includeBusy 决定留不留
  const safe = [];
  const skippedBusy = [];
  const dead = [];
  for (const node of st.nodes) {
    const pr = await probe(node.n);
    if (!pr.httpOk) { dead.push(node.n); continue; }
    const m = Number((pr.health || {}).matches) || 0;
    if (m === 0) safe.push(node.n);
    else if (includeBusy) safe.push(node.n);
    else skippedBusy.push({ n: node.n, matches: m });
  }

  // 预览：只说会动谁，绝不重启。界面用它先给维护者看一眼。
  if (dryRun) {
    return {
      ok: true, dryRun: true, restarted: [], wouldRestart: safe, skipped: skippedBusy, dead,
      message: safe.length
        ? `预览：会重启 ${safe.length} 台（${safe.join(', ')}）`
          + (skippedBusy.length ? `；跳过 ${skippedBusy.length} 台对局中` : '')
          + (dead.length ? `；${dead.length} 台无响应` : '')
        : '预览：没有可重启的节点',
    };
  }

  if (!safe.length) {
    return {
      ok: true, restarted: [], skipped: skippedBusy, dead,
      message: dead.length
        ? `没有可重启的节点（${dead.length} 台无响应：${dead.join(', ')}）`
        : '没有可重启的节点：全部都有对局在进行',
    };
  }

  const eco = path.join(BASE, 'ecosystem.config.cjs');
  if (!fs.existsSync(eco)) {
    return { ok: false, restarted: [], skipped: skippedBusy, dead, error: `找不到 ${eco}`, message: '没有重启任何节点（找不到 ecosystem.config.cjs）' };
  }

  // ★ 30 台依次 startOrReload 实测约 40–50 秒；以前 runPm2 超时 30 秒，
  //   勾选「也重启正在对局的节点」后 CLI 会在重启到 node-18 左右被掐断，
  //   后面 12 台根本没动，但复查只看「活没活着」于是误报「已重启 30 台」。
  const startedBefore = new Map(st.nodes.map((x) => [x.n, Number(x.startedAt) || 0]));
  const res = await runPm2(['startOrReload', eco, '--only', safe.map(nodeName).join(','), '--update-env']);
  opsCache = { at: 0, data: null };
  // pm2 的退出码不可靠：实测 30 台全部 `✓`、节点也确实重启了，CLI 仍可能返回非 0
  // （维护者 2026-11-05：面板报「重启失败，没有节点被重启」，但日志里每台都是 ✓）。
  // 所以这里不再凭退出码下结论 —— 真正确认靠下面的「逐个复查」。
  await runPm2(['save']);

  // 复查：轮询最多约 60 秒；既要「活着」，也要进程启动时间确实更新过
  // （只看 alive 会把「没轮到重启的老进程」也算成成功）。
  let after = null;
  let down = safe;
  let notRestarted = [];
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    opsCache = { at: 0, data: null };
    after = await opsState();
    down = safe.filter((n) => {
      const x = after.nodes.find((y) => y.n === n);
      return !x || !x.alive;
    });
    notRestarted = safe.filter((n) => {
      const x = after.nodes.find((y) => y.n === n);
      return !x || !x.startedAt || Number(x.startedAt) <= (startedBefore.get(n) || 0);
    });
    if (!down.length && !notRestarted.length) break;
  }

  const restarted = safe.filter((n) => !notRestarted.includes(n));
  let message = restarted.length
    ? `已重启 ${restarted.length} 台：${restarted.join(', ')}`
    : `重启失败，没有节点真正重启：${(res.err || res.out || '').split('\n').filter(Boolean).pop() || '未知原因'}`;
  if (notRestarted.length) message += `；⚠ 没有真正重启：${notRestarted.join(', ')}`;
  if (skippedBusy.length) message += `；跳过 ${skippedBusy.length} 台（对局进行中）：${skippedBusy.map((x) => x.n).join(', ')}`;
  if (dead.length) message += `；⚠ 重启前就没响应：${dead.join(', ')}`;
  if (down.length) message += `；⚠ 60 秒内还没起来：${down.join(', ')}`;
  return {
    ok: !down.length && !notRestarted.length,
    restarted, notRestarted, skipped: skippedBusy, dead, down,
    out: res.out.slice(-1500), err: res.err.slice(-800),
    message,
  };
}

// ===================================================================
// 关闭单个房间
//
// 房间归某个节点所有，别的节点不认识这个房间号，必须打「房间所在的那台」。
// 节点侧的 POST /admin/room/close 用 .secrets/watch-secret 的 HMAC 认人
// （server/http/routes.js），所以这里签一个 60 秒有效的凭证即可。
// ===================================================================
/**
 * 某台节点是否已经加载了 `/admin/room/close`（server/http/routes.js 里的路由）。
 *
 * 判据：进程启动时间 ≥ 该节点 routes.js 的 mtime。运维区判断「新/旧代码」用的是同一套口径。
 * 读不到任何一项时返回 ok:true（宁可发出去让它自然报 405，也不要凭空拦住维护者），
 * 但能判断出来的时候要说清楚 —— 否则维护者只会看到一个 405 和一句「关闭失败」。
 * @param {number} n
 * @param {string} [what] 能力名（提示语用；默认「关闭房间接口」）
 * @returns {{ ok: boolean, why?: string }}
 */
function roomCloseCapable(n, what = '关闭房间接口') {
  let mtime = 0;
  try { mtime = fs.statSync(path.join(BASE, `node-${n}`, 'server', 'http', 'routes.js')).mtimeMs; } catch { return { ok: true }; }
  const proc = processStarts().get(n);
  if (!proc) return { ok: true };                 // 查不到启动时间就不拦
  if (proc >= mtime) return { ok: true };
  return { ok: false, why: `node-${n} 的进程启动于 ${new Date(proc).toLocaleString('zh-CN', { hour12: false })}，`
    + `早于${what}的上线时间（${new Date(mtime).toLocaleString('zh-CN', { hour12: false })}）。`
    + '这台节点需要重启一次才能用这个功能。' };
}

/** node-N → 进程启动时间（毫秒）。来自 pm2 jlist，一次刷新内复用。 */
let procCache = { at: 0, map: new Map() };
function processStarts() {
  if (Date.now() - procCache.at < 5000) return procCache.map;
  const map = new Map();
  try {
    const out = require('node:child_process').execFileSync(process.execPath, [PM2_JS, 'jlist'],
      { timeout: 8000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' });
    for (const p of JSON.parse(out)) {
      const m = /^node-(\d+)$/.exec(p.name || '');
      if (m && p.pm2_env && p.pm2_env.pm_uptime) map.set(Number(m[1]), Number(p.pm2_env.pm_uptime));
    }
  } catch { /* 读不到就返回空表，调用方按 ok:true 处理 */ }
  procCache = { at: Date.now(), map };
  return map;
}

/** 把 405 之类的节点响应翻译成人能看懂的原因。 */
function explainCloseError(status, body, nodeN) {
  if (status === 405) return `node-${nodeN} 还没重启到最新代码，不支持关闭房间（该节点需要重启一次）`;
  if (status === 404) return '房间不存在（可能已经结束或解散）';
  if (status === 403) return '被节点拒绝（签名校验失败，请检查 .secrets/watch-secret）';
  if (status === 400) return '请求参数不对';
  if (status === 0) return `node-${nodeN} 无响应`;
  return (body && body.error) || `关闭失败（HTTP ${status}）`;
}

/** 同上，但针对「结束对局」这个动作 —— 措辞要区分开，否则维护者会以为房间也没了。 */
function explainAbortError(status, body, nodeN) {
  if (status === 405) return `node-${nodeN} 还没重启到最新代码，不支持结束对局（该节点需要重启一次）`;
  if (status === 404) return '房间不存在（可能已经结束或解散）';
  if (status === 409) return '这个房间当前没有进行中的对局（可能刚打完）';
  if (status === 403) return '被节点拒绝（签名校验失败，请检查 .secrets/watch-secret）';
  if (status === 400) return '请求参数不对';
  if (status === 0) return `node-${nodeN} 无响应`;
  return (body && body.error) || `结束对局失败（HTTP ${status}）`;
}

/**
 * 向房间所在节点发一条管理指令。
 *
 * close 与 abort 只差三样：路径、失败时的话术、成功时回报的字段。
 * 其余（找节点、签名、能力预检、超时处理）完全一样，所以合成一个函数，
 * 免得以后改一处忘了另一处。
 *
 * @param {'close'|'abort'} action
 * @param {string} codeIn @param {number} nodeIn
 */
function adminRoomAction(action, codeIn, nodeIn) {
  const isAbort = action === 'abort';
  const explain = isAbort ? explainAbortError : explainCloseError;
  const failWord = isAbort ? '结束对局失败' : '关闭失败';
  return new Promise((resolve) => {
    const code = String(codeIn || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,6}$/.test(code)) return resolve({ ok: false, status: 400, error: 'bad_code' });
    let nodeN = Number(nodeIn);
    if (!(nodeN >= 1 && nodeN <= 30)) {
      // 没给节点号就从房间目录里找
      const snap = roomsSnapshot();
      for (const n of snap.nodes || []) {
        if ((n.rooms || []).some((r) => String(r && r.code).toUpperCase() === code)) { nodeN = Number(n.n); break; }
      }
    }
    if (!(nodeN >= 1 && nodeN <= 30)) return resolve({ ok: false, status: 404, error: 'room_not_found' });
    let secret = '';
    try { secret = fs.readFileSync(path.join(BASE, '.secrets', 'watch-secret'), 'utf8').trim(); } catch { /* 下面返回 */ }
    if (!secret) return resolve({ ok: false, status: 503, error: 'no_secret' });
    const exp = Date.now() + 60_000;
    const sig = crypto.createHmac('sha256', secret).update(`${code}.${exp}`).digest('base64url');
    const payload = JSON.stringify({ code, exp });
    // 这一台节点跑的是不是带 /admin/room/<action> 的代码？
    // 没重启的节点上这个路由不存在，请求会掉到静态文件兜底，返回 405 + 一张 HTML 错误页，
    // 页面上只显示一句失败话，完全猜不到原因。所以先确认能力，再决定要不要发。
    const cap = roomCloseCapable(nodeN);
    if (!cap.ok) return resolve({ ok: false, status: 409, error: 'node_not_ready', node: nodeN, hint: cap.why });
    const req = http.request({
      host: '127.0.0.1', port: 3000 + nodeN, path: `/admin/room/${action}`, method: 'POST', timeout: 8000,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-sp-admin-sig': sig },
    }, (r) => {
      let b = '';
      r.on('data', (c) => { b += c; });
      r.on('end', () => {
        let j = null;
        try { j = JSON.parse(b); } catch { /* 非 JSON */ }
        if (j && j.ok) {
          return resolve(isAbort
            ? { ok: true, code, node: nodeN, humans: j.humans, roomKept: true }
            : { ok: true, code, node: nodeN, humans: j.humans, running: j.running });
        }
        // 405 = 这台节点没有该路由（旧代码）；翻译成人能看懂的话
        resolve({
          ok: false,
          status: r.statusCode || 502,
          error: (j && j.error) || (r.statusCode === 405 ? 'node_not_ready' : (isAbort ? 'abort_failed' : 'close_failed')),
          hint: explain(r.statusCode, j, nodeN) || failWord,
          node: nodeN,
        });
      });
    });
    req.on('error', (e) => resolve({ ok: false, status: 0, error: String((e && e.code) || e), node: nodeN }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0, error: 'timeout', node: nodeN }); });
    req.write(payload);
    req.end();
  });
}

/** 关掉整个房间：玩家被送回大厅。 */
function closeRoom(codeIn, nodeIn) { return adminRoomAction('close', codeIn, nodeIn); }

/** 只结束当前这一局，房间和座位都留下，玩家可以缓一下再重新开局。 */
function abortMatch(codeIn, nodeIn) { return adminRoomAction('abort', codeIn, nodeIn); }

// ===================================================================
// 「被异常销毁的深渊回响单人保存房」恢复（独立模块，和上面的房间列表无关）
//
// 数据只存在节点的墓碑里（`sp:nN:tomb:<房号>`，TTL 24 小时），房间号早已不在 rooms.json 里，
// 所以这里**不能**像 close/abort 那样按房间目录找节点 —— 列表要逐台节点问，写回时前端带上列表里的节点号。
// 节点侧接口是 /admin/room/rescue（server/http/routes.js），鉴权与 close 完全一致。
//
// ⚠ 写回只把存档放回 Redis；房间真正回来要等该节点重启（恢复只在启动时做，见 tools/restore-room.mjs）。
//   界面必须把这句话说出来，不能让人以为点完按钮玩家就已经回去了。
// ===================================================================
const RESCUE_LIST_CODE = 'LIST';           // list 模式没有房号：用合法哨兵参与签名

function adminSecretOfNode() {
  try { return fs.readFileSync(path.join(BASE, '.secrets', 'watch-secret'), 'utf8').trim(); } catch { return ''; }
}

/**
 * 向一台节点发 /admin/room/rescue（list 或 apply）。
 * @param {'list'|'apply'} mode @param {string} [code] @param {number} nodeN
 * @returns {Promise<{ ok: boolean, status: number, body: any, node: number }>}
 */
function nodeRescueRequest(mode, code, nodeN) {  return new Promise((resolve) => {
    const subject = mode === 'list' ? RESCUE_LIST_CODE : code;
    const secret = adminSecretOfNode();
    if (!secret) return resolve({ ok: false, status: 503, body: { ok: false, error: 'no_secret' }, node: nodeN });
    // 列表是只读的：老节点回 405 也无所谓（如实记一笔即可），不必为 30 台节点去读 pm2 进程启动时间。
    if (mode !== 'list') {
      const cap = roomCloseCapable(nodeN, '保存房恢复接口');
      if (!cap.ok) return resolve({ ok: false, status: 409, body: { ok: false, error: 'node_not_ready', hint: cap.why }, node: nodeN });
    }
    const exp = Date.now() + 60_000;
    const sig = crypto.createHmac('sha256', secret).update(`${subject}.${exp}`).digest('base64url');
    const payload = JSON.stringify(mode === 'list' ? { mode, exp } : { mode, code, exp });
    const req = http.request({
      host: '127.0.0.1', port: 3000 + nodeN, path: '/admin/room/rescue', method: 'POST', timeout: 8000,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-sp-admin-sig': sig },
    }, (r) => {
      let b = '';
      r.on('data', (c) => { b += c; });
      r.on('end', () => {
        let j = null;
        try { j = JSON.parse(b); } catch { /* 非 JSON（老代码的 405 HTML 页） */ }
        if (!j && r.statusCode === 405) j = { ok: false, error: 'node_not_ready' };
        resolve({ ok: !!(j && j.ok), status: r.statusCode || 502, body: j || { ok: false, error: 'bad_response' }, node: nodeN });
      });
    });
    req.on('error', (e) => resolve({ ok: false, status: 0, body: { ok: false, error: String((e && e.code) || e) }, node: nodeN }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0, body: { ok: false, error: 'timeout' }, node: nodeN }); });
    req.write(payload);
    req.end();
  });
}

/**
 * 列出墓碑里的保存房。`nodeIn` 给了就只问那台，否则逐台问 1–30 并合并。
 * 只读操作，不会改动任何东西 —— 刷新列表时可以随便点。
 *
 * 节点侧已经只返回「保存中的单人深渊回响房」（`LobbyPersister.rescueCandidates`），
 * 这里只做合并；`hidden` 汇总各节点被隐藏的其它墓碑条数，界面上如实说明。
 * @param {number|string|null} [nodeIn]
 * @returns {Promise<{ ok: true, at: number, tombstones: any[], hidden: number, nodes: { n: number, ok: boolean, error?: string, hint?: string }[] }>}
 */
async function rescueRoomsList(nodeIn = null) {
  const only = Number(nodeIn);
  const nodes = only >= 1 && only <= 30
    ? [only]
    : Array.from({ length: NODES }, (_, i) => i + 1);
  const results = await Promise.all(nodes.map((n) => nodeRescueRequest('list', null, n)));
  const tombstones = [];
  const perNode = [];
  let hidden = 0;
  for (const r of results) {
    if (r.ok && Array.isArray(r.body.tombstones)) {
      perNode.push({ n: r.node, ok: true });
      hidden += Number(r.body.hidden) || 0;
      for (const t of r.body.tombstones) tombstones.push({ ...t, node: r.node });
    } else {
      // 老节点没有这个接口（回 405 HTML）、节点没开持久化（回 no_persistence）：如实记下，但不挡其它节点
      const error = (r.body && r.body.error) || (r.status === 405 ? 'node_not_ready' : `HTTP ${r.status}`);
      perNode.push({ n: r.node, ok: false, error, ...(r.body && r.body.hint ? { hint: r.body.hint } : {}) });
    }
  }
  tombstones.sort((a, b) => (a.node - b.node) || String(a.code).localeCompare(String(b.code)));
  return { ok: true, at: Date.now(), tombstones, hidden, nodes: perNode };
}

/**
 * 把一间墓碑保存房写回该节点的存档（房间文档 + 检查点）。
 * @param {string} codeIn @param {number} nodeIn
 * @returns {Promise<{ ok: boolean, code?: string, node?: number, needsRestart?: boolean, checkpoint?: boolean, room?: any,
 *   status?: number, error?: string, hint?: string }>}
 */
async function rescueRoom(codeIn, nodeIn) {
  const code = String(codeIn || '').trim().toUpperCase();
  if (!/^[A-Z]{4}$/.test(code)) return { ok: false, status: 400, error: 'bad_code' };
  const nodeN = Number(nodeIn);
  if (!(nodeN >= 1 && nodeN <= 30)) return { ok: false, status: 400, error: 'bad_node' };
  const r = await nodeRescueRequest('apply', code, nodeN);
  if (r.ok) {
    return { ok: true, code, node: nodeN, needsRestart: r.body.needsRestart !== false,
      checkpoint: !!r.body.checkpoint, room: r.body.room || null };
  }
  const why = (r.body && r.body.error) || 'rescue_failed';
  return { ok: false, status: r.status || 502, error: why, node: nodeN,
    hint: (r.body && r.body.hint) || explainRescueError(r.status, r.body, nodeN, why) };
}

/** 把节点的拒绝原因翻译成人能看懂的话（`why` 来自 lobbyState.tombstoneRescueVerdict）。 */
function explainRescueError(status, body, nodeN, whyIn) {
  const why = whyIn || (body && body.error) || '';
  if (status === 405) return `node-${nodeN} 还没重启到最新代码，不支持保存房恢复（该节点需要重启一次）`;
  if (status === 0) return `node-${nodeN} 无响应`;
  if (why === 'no_persistence') return '这台节点没有开启存档（SP_REDIS_URL），没有墓碑可恢复';
  if (why === 'no_tombstone' || why === 'unreadable') return '找不到这条墓碑（可能已经过期，或本来就没写成功）';
  if (why === 'live') return '这间房现在还在（或存档里已经有它），以现存的为准，不覆盖';
  if (why === 'window_passed') return '24 小时保存窗口已经过了，不再恢复';
  if (why === 'account_has_room') return '这个账号已经有另一间活房，恢复会变成两间房';
  if (why === 'abandoned') return '玩家已经主动放弃（离开 / 换房），不再恢复';
  if (why === 'not_deepecho') return '不是「深渊回响」单人房，没有 24 小时保存';
  if (why === 'not_solo') return '不是单人房（这间房当时有多个真人）';
  if (why && why.startsWith('intentional:')) return '这是维护者 / 玩家明确要求删除的房间，自动恢复不会翻掉这个决定';
  if (why === 'kind') return '墓碑与这台节点的存档类型（本地 / 集群）不一致';
  if (why === 'code_mismatch') return '墓碑记录的房号与房间文档不一致，不敢写回';
  if (why === 'no_room_doc' || why === 'bad_tombstone') return '墓碑内容不完整，救不回来';
  if (why === 'bad_code') return '房间号无效';
  if (why === 'bad_node') return '节点号无效';
  if (why === 'no_secret') return '缺少密钥文件（.secrets/watch-secret）';
  if (why === 'rescue_failed' || why === 'room_write_failed' || why === 'checkpoint_write_failed') return '写回存档失败（Redis 写入未确认）';
  return why || `恢复失败（HTTP ${status}）`;
}


/** 立即同步 nginx 的开放列表 = 跑一次 tools/sync-open-nodes.ps1 -Apply。
 *
 * ★ 2026-10-31 改语义（原来是按 fresh 列表写死节点号）。
 *
 * 为什么必须改 —— 那套旧逻辑会**直接造成「刷新掉回大厅」**：
 *   旧逻辑把开放列表写成「只有已跑新代码的节点」。于是只要有一台节点还在跑旧代码，
 *   它就会从 `map $cookie_sp_route` 里被摘掉。而 `map` 决定的是
 *   **浏览器带来的 sp_route cookie 还算不算有效**：
 *
 *       玩家在 node-4 对局中刷新 → 带 sp_route=4 → map 里没有 4 → $sp_cookie_open=0
 *       → 判定 cookie 失效 → 被重新随机分到别的节点 → 新节点没有他的会话 → 掉回大厅
 *
 *   这正是 2026-10-31 上午修掉的那个 bug（当时是 11 个节点的白名单漏了 node-1）。
 *   旧按钮等于「谁没跟上代码就把谁的用户踢出去」，完全反了 —— 跑旧代码的节点
 *   照样能正常游玩，而踢走玩家的代价是毁灭性的。
 *
 * 现在的口径：**谁活着谁就开放**（计划任务 SP-Open-Nodes 每 5 分钟做同一件事，
 * 这个按钮就是不等那 5 分钟、立刻做一次）。
 *   · 节点挂掉 → 摘掉，新访客不会分过去，已经分到过的 cookie 失效后重新分流（对）；
 *   · 节点活着、只是代码旧 → 保持开放，里面的玩家刷新照常回房（对）。
 *
 * 「旧代码节点还在开放」仍是需要盯的红线，但那是**重启节奏**的问题，
 * 靠面板报警解决（见 /api/ops/state 的 stale + 前端 renderRedline），不在这里关节点。 */
function opsSetOpenList() {
  return new Promise((resolve) => {
    const script = path.join(BASE, 'tools', 'sync-open-nodes.ps1');
    if (!fs.existsSync(script)) return resolve({ ok: false, error: '找不到 tools/sync-open-nodes.ps1' });
    opsCache = { at: 0, data: null };
    const before = readOpenList();
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Apply'],
      { cwd: BASE, timeout: 120000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: 'utf-8', SP_CHCP: '65001' } },
      (err, stdout, stderr) => {
        opsCache = { at: 0, data: null };
        const after = readOpenList();
        // powershell.exe 往管道里写的是控制台代码页（中文系统 = GBK/936），
        // 直接当 UTF-8 用会得到一串「ڵ�̽��」这样的乱码，面板上没法看。
        // 这里按 UTF-8 解一次，解出替换字符就退回 GBK 再解。
        const decode = (buf) => {
          if (!buf || !buf.length) return '';
          const utf8 = buf.toString('utf8');
          if (!utf8.includes('\uFFFD')) return utf8;
          try {
            return new TextDecoder('gbk').decode(buf);
          } catch {
            return utf8;
          }
        };
        const out = decode(stdout);
        const changed = JSON.stringify(before) !== JSON.stringify(after);
        let message = err ? `同步失败${/回滚/.test(out) ? '（已自动回滚）' : ''}` : '已同步存活节点';
        if (!err) {
          message += `：开放 ${Array.isArray(after) ? after.length : '?'} 个`;
          if (changed) message += `（由 ${Array.isArray(before) ? before.length : '?'} 个变化而来）`;
          else message += '，无变化';
        }
        resolve({
          ok: !err,
          nodes: after,
          out: out.slice(-2000),
          err: decode(stderr).slice(-1000) || String((err && err.message) || '').slice(-1000),
          message,
        });
      });
  });
}

function logFiles(name) {
  let files = [];
  try { files = fs.readdirSync(LOG_DIR); } catch { return null; }
  const pick = (kind) => {
    const m = files.filter((f) => f === `${name}.${kind}.log` || f.startsWith(`${name}.${kind}`)).sort();
    return m.length ? path.join(LOG_DIR, m[m.length - 1]) : null;
  };
  return { out: pick('out'), err: pick('error') };
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  // 后台共享样式（维护者 2026-10-29）：房间玩家标签在节点控制台和 matchmaker 后台
  // 各有一份副本，改一边忘一边，导致同一批玩家在两处长得不一样。现统一为
  // `<SP_ROOT>/shared/admin-ui/` 下的单一来源，两个服务各自把该目录映射成
  // `/__admin-ui/*` 出去，避免各存一份。
  if (pathname.startsWith('/__admin-ui/')) {
    const rel = pathname.slice('/__admin-ui/'.length);
    if (!rel || rel.includes('..') || path.isAbsolute(rel)) { res.writeHead(403); return res.end('forbidden'); }
    const sharedFile = path.join(SHARED_ADMIN_UI, rel);
    if (!sharedFile.startsWith(SHARED_ADMIN_UI)) { res.writeHead(403); return res.end('forbidden'); }
    return fs.readFile(sharedFile, (err, buf) => {
      if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('not found'); }
      res.writeHead(200, { 'content-type': MIME[path.extname(sharedFile).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(buf);
    });
  }
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.join(PUB, rel);
  if (!file.startsWith(PUB)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(buf);
  });
}

function authorized(req) {
  if (!TOKEN) return true;
  const url = new URL(req.url, 'http://x');
  return url.searchParams.get('token') === TOKEN || req.headers['x-dash-token'] === TOKEN;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const pathname = decodeURIComponent(url.pathname);

  if (pathname === '/api/history') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    const minutes = Math.min(1440, Math.max(10, Number(url.searchParams.get('minutes')) || 180));
    const since = Date.now() - minutes * 60_000;
    return sendJson(res, 200, { ok: true, minutes, points: history.filter((x) => x.t >= since) });
  }

  if (pathname === '/api/status') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    return sendJson(res, 200, snapshot);
  }

  if (pathname === '/api/consistency') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    return sendJson(res, 200, { ok: true, ...consistencySnapshot(true) });
  }

  if (pathname === '/api/action' && req.method === 'POST') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad json' }); }
      const action = payload.action;
      const target = payload.target;
      if (!['start', 'stop', 'restart', 'reload'].includes(action)) return sendJson(res, 400, { error: 'bad action' });
      if (target !== 'all' && !/^node-([1-9]|[12]\d|30)$/.test(target || '')) return sendJson(res, 400, { error: 'bad target' });
      const result = await runPm2([action, target]);
      refresh();
      return sendJson(res, 200, result);
    });
    return;
  }

  if (pathname === '/api/nginx' && req.method === 'POST') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad json' }); }
      const action = payload.action;
      let result;
      if (action === 'start') result = await nginxStart();
      else if (action === 'stop') result = await nginxSignal('stop');
      else if (action === 'reload' || action === 'restart') result = await nginxSignal('reload');
      else return sendJson(res, 400, { error: 'bad action' });
      await new Promise((r) => setTimeout(r, action === 'start' ? 1200 : 800));
      const status = await nginxStatus();
      refresh();
      return sendJson(res, 200, { ...result, status });
    });
    return;
  }

  if (pathname === '/api/game-gate' && req.method === 'GET') {
    return sendJson(res, 200, readGameGate());
  }
  if (pathname === '/api/game-gate' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      let payload = null;
      try { payload = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad json' }); }
      if (typeof payload.start !== 'boolean' || typeof payload.match !== 'boolean') {
        return sendJson(res, 400, { error: 'start and match must be boolean' });
      }
      // 「深渊回响」独立开关（维护者 2026-11-16）：没给就保留原值，老客户端不带这个字段。
      let prevEcho = true;
      try { prevEcho = JSON.parse(fs.readFileSync(GATE_PATH, 'utf8')).echo !== false; } catch { /* ignore */ }
      const doc = {
        start: payload.start,
        match: payload.match,
        echo: typeof payload.echo === 'boolean' ? payload.echo : prevEcho,
        reason: String(payload.reason || '').slice(0, 200),
        updatedAt: Date.now(),
      };
      try { fs.writeFileSync(GATE_PATH, JSON.stringify(doc, null, 2), 'utf8'); } catch {
        return sendJson(res, 500, { error: 'write failed' });
      }
      return sendJson(res, 200, { ok: true, ...doc });
    });
    return;
  }
  if (pathname === '/api/announcements' && req.method === 'GET') {
    try {
      const raw = fs.readFileSync(path.join(BASE, 'content', 'announcements.json'), 'utf8');
      return sendJson(res, 200, JSON.parse(raw));
    } catch { return sendJson(res, 200, []); }
  }

  if (pathname === '/api/announcements' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 500000) req.destroy(); });
    req.on('end', () => {
      try {
        const list = JSON.parse(body || '[]');
        if (!Array.isArray(list)) return sendJson(res, 400, { error: 'must be an array' });
        fs.mkdirSync(path.join(BASE, 'content'), { recursive: true });
        fs.writeFileSync(path.join(BASE, 'content', 'announcements.json'), JSON.stringify(list, null, 2), 'utf8');
        return sendJson(res, 200, { ok: true, count: list.length });
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
    });
    return;
  }

  if (pathname === '/api/update' && req.method === 'GET') {
    try { return sendJson(res, 200, updateFile.readUpdate()); }
    catch { return sendJson(res, 200, { enabled: false, version: '', text: '' }); }
  }

  if (pathname === '/api/update' && req.method === 'POST') {
    let body = "";
    req.on('data', (c) => { body += c; if (body.length > 16384) req.destroy(); });
    req.on('end', () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad json' }); }
      let doc;
      try {
        doc = updateFile.writeUpdate({ enabled: payload.enabled === true, version: payload.version, text: payload.text });
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
      return sendJson(res, 200, { ok: true, update: doc });
    });
    return;
  }

  if (pathname === '/api/create-room' && req.method === 'GET') {
    try { return sendJson(res, 200, JSON.parse(fs.readFileSync(path.join(BASE, 'shared', 'data', 'create-room.json'), 'utf8'))); }
    catch { return sendJson(res, 200, { enabled: true }); }
  }
  if (pathname === '/api/create-room' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let p = {};
      try { p = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad json' }); }
      const enabled = p.enabled === true;
      try {
        fs.mkdirSync(path.join(BASE, 'shared', 'data'), { recursive: true });
        fs.writeFileSync(path.join(BASE, 'shared', 'data', 'create-room.json'), JSON.stringify({ enabled }, null, 2), 'utf8');
        return sendJson(res, 200, { ok: true, enabled });
      } catch (e) { return sendJson(res, 500, { error: String(e && e.message || e) }); }
    });
    return;
  }

  if (pathname === '/api/room-ttl' && req.method === 'GET') {
    try { return sendJson(res, 200, { enabled: true, minutes: 15, ...JSON.parse(fs.readFileSync(path.join(BASE, 'shared', 'data', 'room-ttl.json'), 'utf8')) }); }
    catch { return sendJson(res, 200, { enabled: true, minutes: 15 }); }
  }
  if (pathname === '/api/room-ttl' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let p = {};
      try { p = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad json' }); }
      // 只传一个字段时保留另一个：前端可能只切开关、或只改分钟数。
      let cur = { enabled: true, minutes: 15 };
      try { cur = { ...cur, ...JSON.parse(fs.readFileSync(path.join(BASE, 'shared', 'data', 'room-ttl.json'), 'utf8')) }; } catch { /* 用默认 */ }
      const enabled = p.enabled === undefined ? cur.enabled !== false : p.enabled !== false;
      const raw = p.minutes === undefined ? Number(cur.minutes) : Number(p.minutes);
      if (!Number.isFinite(raw) || raw < 1 || raw > 1440) return sendJson(res, 400, { error: 'minutes 需为 1~1440' });
      const minutes = Math.round(raw);
      try {
        fs.mkdirSync(path.join(BASE, 'shared', 'data'), { recursive: true });
        fs.writeFileSync(path.join(BASE, 'shared', 'data', 'room-ttl.json'), JSON.stringify({ enabled, minutes }, null, 2), 'utf8');
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
      return sendJson(res, 200, { ok: true, enabled, minutes });
    });
    return;
  }

  if (pathname === '/api/announcement' && req.method === 'GET') {
    try {
      const raw = fs.readFileSync(path.join(BASE, 'guard', 'announcement.json'), 'utf8');
      return sendJson(res, 200, JSON.parse(raw));
    } catch { return sendJson(res, 200, { enabled: false, text: '' }); }
  }

  if (pathname === '/api/announcement' && req.method === 'POST') {
    let body = "";
    req.on('data', (c) => { body += c; if (body.length > 8192) req.destroy(); });
    req.on('end', () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad json' }); }
      // 2026-11-02 新增三个字段：
      //   expiresAt   —— 到这个时间以后整条不再显示（空 = 不过期）
      //   important   —— 重要公告：玩家端不自动消失，也不给「今日不再提醒」
      //   autoHideSec —— 普通公告显示多少秒后自己滑走（0 = 不自动消失）
      // 玩家端（matchmaker/public/client.js 的 applyAnnouncement）直接读这几个字段，
      // /api/pulse 是整份 JSON 直传，所以那边不用改接口。
      let expiresAt = null;
      if (payload.expiresAt) {
        const t = Date.parse(String(payload.expiresAt));
        if (Number.isFinite(t)) expiresAt = new Date(t).toISOString();
      }
      let autoHideSec = Number(payload.autoHideSec);
      if (!Number.isFinite(autoHideSec)) autoHideSec = 15;
      autoHideSec = Math.max(0, Math.min(600, Math.round(autoHideSec)));
      const doc = {
        enabled: payload.enabled === true,
        text: String(payload.text || "").slice(0, 2000),
        updatedAt: new Date().toISOString(),
        expiresAt,
        important: payload.important === true,
        autoHideSec,
      };
      try {
        fs.mkdirSync(path.join(BASE, 'guard'), { recursive: true });
        fs.writeFileSync(path.join(BASE, 'guard', 'announcement.json'), JSON.stringify(doc, null, 1));
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
      return sendJson(res, 200, { ok: true, announcement: doc });
    });
    return;
  }

  if (pathname === '/api/protection') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    return sendJson(res, 200, protectionSnapshot());
  }

  if (pathname === '/api/protection/action' && req.method === 'POST') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad json' }); }
      const action = payload.action;
      let result;
      if (action === 'autoban-start') result = await run(SCHTASKS, ['/Run', '/TN', GUARD.task], 20000);
      else if (action === 'autoban-stop') result = await run(SCHTASKS, ['/End', '/TN', GUARD.task], 20000);
      else if (action === 'autoban-unban') {
        const ip = String(payload.ip || '');
        if (!/^[0-9a-fA-F:.]+$/.test(ip)) return sendJson(res, 400, { error: 'bad ip' });
        await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
          `Remove-NetFirewallRule -DisplayName 'SP-AutoBan-${ip}' -ErrorAction SilentlyContinue`], 20000);
        try {
          const st = JSON.parse(fs.readFileSync(GUARD.state, 'utf8'));
          if (st.bans && st.bans[ip]) { delete st.bans[ip]; fs.writeFileSync(GUARD.state, JSON.stringify(st, null, 1)); }
        } catch { /* ignore */ }
        result = { ok: true, out: `已解封 ${ip}` };
      } else return sendJson(res, 400, { error: 'bad action' });
      refresh();
      return sendJson(res, 200, result);
    });
    return;
  }

  if (pathname === '/api/logs') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    const name = url.searchParams.get('name') || '';
    if (!/^node-([1-9]|[12]\d|30)$/.test(name)) return sendJson(res, 400, { error: 'bad name' });
    const files = logFiles(name);
    if (!files) return sendJson(res, 200, { out: '', err: '', files: null });
    const tail = (file) => {
      if (!file) return '';
      try {
        const st = fs.statSync(file);
        const fd = fs.openSync(file, 'r');
        const len = Math.min(st.size, 64 * 1024);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, st.size - len);
        fs.closeSync(fd);
        return buf.toString('utf8');
      } catch { return ''; }
    };
    return sendJson(res, 200, { out: tail(files.out), err: tail(files.err), files });
  }

  if (pathname === '/api/health') return sendJson(res, 200, { ok: true, ts: Date.now() });

  // ---- 运维（对应 运维.bat 菜单）：判断哪些节点可以安全重启 / 一键重启 / 更新 nginx 开放列表 ----
  if (pathname === '/api/ops/state') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    return sendJson(res, 200, await opsState());
  }
  if (pathname === '/api/ops/restart-idle' && req.method === 'POST') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad json' }); }
      // 前端必须显式传 confirm:true —— 这个动作会打断玩家，不做静默执行
      if (payload.confirm !== true) return sendJson(res, 400, { error: '需要 confirm:true' });
      const want = Array.isArray(payload.nodes) ? payload.nodes.map(Number) : null;
      const result = await opsRestartIdle(want);
      refresh();
      return sendJson(res, 200, result);
    });
    return;
  }
  if (pathname === '/api/ops/restart-all' && req.method === 'POST') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad json' }); }
      // 前端必须显式传 confirm:true —— 这个动作会打断玩家，不做静默执行
      if (payload.confirm !== true) return sendJson(res, 400, { error: '需要 confirm:true' });
      // includeBusy:true 才会碰正在对局的节点；不传就是「只重启空闲的」
      // dryRun:true 只回报会动谁，不重启（界面先预览用）
      const result = await opsRestartAll({
        includeBusy: payload.includeBusy === true,
        dryRun: payload.dryRun === true,
      });
      refresh();
      return sendJson(res, 200, result);
    });
    return;
  }
  if (pathname === '/api/ops/open-list' && req.method === 'POST') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad json' }); }
      if (payload.confirm !== true) return sendJson(res, 400, { error: '需要 confirm:true' });
      const result = await opsSetOpenList();
      refresh();
      return sendJson(res, 200, result);
    });
    return;
  }

  // 重启 nginx：POST /api/nginx/restart { confirm:true }
  //
  // 走 tools\restart-nginx.mjs --apply（2026-10-28 修好的那版）：
  //   quit → 确认进程归零（没退的强杀）→ 确认 443 释放 → 计划任务启动 → 校验
  // 这样新进程必然落在 Session 0，也不会像 `-s reload` 那样留下不退出旧 worker。
  //
  // ⚠ 影响：站点中断约 5–20 秒，所有在线玩家的 socket 会断开并自动重连。
  //   对局数据不丢（node 进程没动），但未修复「对局中清座位」的节点上，
  //   玩家重连时仍可能掉座位 —— 所以这个按钮会先把风险等级报出来。
  if (pathname === '/api/nginx/restart' && req.method === 'POST') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad json' }); }
      if (payload.confirm !== true) return sendJson(res, 400, { error: '需要 confirm:true' });
      const script = path.join(BASE, 'tools', 'restart-nginx.mjs');
      if (!fs.existsSync(script)) return sendJson(res, 500, { ok: false, error: 'missing_script' });
      const r = await run(process.execPath, [script, '--apply'], 180000);
      refresh();
      const text = (r.out || '') + (r.err || '');
      // 从脚本输出里抓关键结论，回给前端
      const allZero = /全部在 Session 0: ✓/.test(text);
      const procOk = /进程数: 3\s+✓/.test(text);
      const httpsOk = /HTTPS 首页: 200/.test(text);
      return sendJson(res, r.ok && allZero && procOk && httpsOk ? 200 : 500, {
        ok: r.ok && allZero && procOk && httpsOk,
        allZero, procOk, httpsOk,
        out: text.slice(-3000),
        message: allZero && procOk && httpsOk
          ? 'nginx 已重启：3 个进程，全部 Session 0，站点 200'
          : '重启未完全成功，请查看输出',
      });
    });
    return;
  }

  // 关闭单个房间：POST /api/rooms/close { code, node, confirm:true }
  // 节点侧用 .secrets/watch-secret 的 HMAC 认人（server/http/routes.js /admin/room/close），
  // 与控制台 / 管理后台同一条通道，不必在节点上再放管理员密码。
  if (pathname === '/api/rooms/close' && req.method === 'POST') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad json' }); }
      if (payload.confirm !== true) return sendJson(res, 400, { error: '需要 confirm:true' });
      const result = await closeRoom(payload.code, payload.node);
      refresh();
      return sendJson(res, result.ok ? 200 : (result.status || 500), result);
    });
    return;
  }
  // 结束单个房间里的对局（房间保留）：POST /api/rooms/abort { code, node, confirm:true }
  // 玩家不会被踢出房间，只是这一局没了，可以重新开局。
  if (pathname === '/api/rooms/abort' && req.method === 'POST') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad json' }); }
      if (payload.confirm !== true) return sendJson(res, 400, { error: '需要 confirm:true' });
      const result = await abortMatch(payload.code, payload.node);
      refresh();
      return sendJson(res, result.ok ? 200 : (result.status || 500), result);
    });
    return;
  }

  // 保存房恢复（独立模块）：列表只读，GET /api/rooms/rescue?node=N（不给 node 就逐台合并）
  // 状态里的房间列表按 rooms.json 走，墓碑房早已不在那里 —— 所以必须能在前端直接指定节点。
  if (pathname === '/api/rooms/rescue' && req.method === 'GET') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    const nodeParam = url.searchParams.get('node');
    rescueRoomsList(nodeParam).then((out) => sendJson(res, 200, out))
      .catch((e) => sendJson(res, 500, { ok: false, error: 'rescue_list_failed', hint: String((e && e.message) || e) }));
    return;
  }
  // 写回一间保存房：POST /api/rooms/rescue { code, node, confirm:true }
  // ⚠ 只写回存档，房间要等该节点重启后才真正回来（与 tools/restore-room.mjs 一致）。
  if (pathname === '/api/rooms/rescue' && req.method === 'POST') {
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'bad json' }); }
      if (payload.confirm !== true) return sendJson(res, 400, { error: '需要 confirm:true' });
      const result = await rescueRoom(payload.code, payload.node);
      return sendJson(res, result.ok ? 200 : (result.status || 500), result);
    });
    return;
  }

  return serveStatic(req, res, pathname);
});

server.listen(PORT, HOST, () => {
  console.log(`[dashboard] http://localhost:${PORT}/  (${HOST}:${PORT})`);
  refresh();
  setInterval(refresh, 3000);
});
