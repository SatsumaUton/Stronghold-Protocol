// server/http/routes.js — the node:http request listener. Every response gets the security headers (common.js), then:
// (i18n-ignore-file: the error pages are bilingual by design, 中文 · English — docs/I18N.md)
//
//   * a URL longer than 4096 characters → 414; one that does not parse → 400;
//   * /studio and /studio/… → the plugin studio (server/studio/index.js: for this machine and the local network only — any
//     other client gets the 404 page; its API also takes POST / PUT / DELETE), when the server has one;
//   * any method but GET / HEAD → 405 with `Allow: GET, HEAD`;
//   * GET /healthz → JSON status (protocol `version`, release `app`, uptime, the served `build`, the vanilla content
//     hash `content.vanilla`, the modded content sets in use `content.sets` and — only when there are some — how many
//     unofficial plugins the server has, `content.plugins` (the title screen's count before any hello) — DESIGN §32 —,
//     sockets, sessions,
//     rooms, matches; `versions: { enabled, default, hosts }` only when the server enables another official version than
//     第二期下半 — DESIGN §35.23), never cached; `?traffic=1` adds the traffic counters (traffic.js: bytes by category since the
//     start, WebSocket wire and payload bytes) for a loopback or private-network client only — the maintainer's
//     decision of 2026-10-12: the figures are the host's, so any other client, also one a tunnel or proxy on this
//     machine forwards, gets the plain report (net.js clientAddress, honouring TRUST_PROXY like the WebSocket limits);
//   * everything else → the static files (static.js).
// Every response's body bytes count in the traffic counters (traffic.js meter). A route that throws is logged and
// answers 500.

import { DEFAULT_VERSION } from '../../shared/versions.js';
import { PROTOCOL_VERSION, APP_VERSION } from '../../shared/constants.js';
import { buildTag, pageBuildTag } from './buildTag.js';
import { setSecurityHeaders, sendError, sendJson, splitUrl } from './common.js';
import { clientAddress, isLocalIp } from '../net.js';
import { readEchoBoard, resolveEchoBoardNames, ECHO_BOARD_DIFFICULTIES } from '../match/match/echoBoard.js';
import { buildEchoCodex } from '../match/match/echoCodex.js';
import { readFileSync } from 'node:fs';
import { createHmac, timingSafeEqual } from 'node:crypto';

/** 后台维护开关（与 server/lobby.js 的 maintenanceGate 读同一批文件）；任何读取失败都按“开放”处理。 */
let __gateStatus = { at: 0, value: { create: true, start: true, match: true, echo: true } };
function maintenanceStatus() {
  if (Date.now() - __gateStatus.at > 5000) {
    let create = true, start = true, match = true, echo = true;
    try {
      // 本文件在 node-N/server/http/ 下：上两级是节点根，上三级是项目根（content/ 在项目根）。
      const j = JSON.parse(readFileSync(new URL('../../data/create-room.json', import.meta.url), 'utf8'));
      if (j && j.enabled === false) create = false;
    } catch { /* 缺失 = 开放 */ }
    try {
      const j = JSON.parse(readFileSync(new URL('../../../content/game-gate.json', import.meta.url), 'utf8'));
      if (j && j.start === false) start = false;
      if (j && j.match === false) match = false;
      if (j && j.echo === false) echo = false;   // 「深渊回响」专属开关（维护者 2026-11-16）
    } catch { /* 缺失 = 开放 */ }
    __gateStatus = { at: Date.now(), value: { create, start, match, echo } };
  }
  return __gateStatus.value;
}

const MAX_URL_LENGTH = 4096;

/** `{ plugins: n }` when the server has n > 0 unofficial plugins (the lobby's visual sets count them), else nothing. */
function pluginCount(lobby) {
  let n;
  try { n = Number(lobby?.plugins?.unofficial?.()) || 0; } catch { n = 0; }
  let notices = false;
  try { notices = lobby?.plugins?.hasNotices?.() === true; } catch { /* optional catalogue hint */ }
  return { ...(n > 0 ? { plugins: n } : {}), ...(notices ? { notices: true } : {}) };
}

/** The content sets with gameplay plugins rooms hold now (DESIGN §32.6; 0 without any). */
function contentSets(lobby) {
  try { return Number(lobby?.plugins?.contentInUse?.()) || 0; } catch { return 0; }
}

/**
 * The GET /healthz body (`withTraffic`: plus the traffic counters and the asset index's state, `?traffic=1`).
 * @param {{ startedAt: number, network: import('../net.js').Network, registry: import('../net.js').SessionRegistry,
 *           lobby: import('../lobby.js').Lobby, content?: { cs: string } | null,
 *           traffic?: ReturnType<typeof import('./traffic.js').createTrafficCounter>,
 *           assetIndex?: ReturnType<typeof import('./assetIndex.js').createAssetIndex> | null,
 *           views?: ReturnType<typeof import('./assetViews.js').createManifestViews> | null, trusted?: any,
 *           versions?: ReturnType<typeof import('../versions.js').createVersionSets> | null,
 *           versionHosts?: { stats: () => object } | null }} health
 *   content: the server's vanilla content (server/plugins/identity.js); versions / versionHosts: the official versions
 *   and their match hosts (DESIGN §35.23)
 * @param {boolean} [withTraffic]
 */
export function healthReport({ startedAt, network, registry, lobby, content = null, traffic, assetIndex, views, trusted, persistence = null, versions = null, versionHosts = null }, withTraffic = false, withPageBuild = true) {
  const report = {
    ok: true, version: PROTOCOL_VERSION, app: APP_VERSION, uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    // the runtime the server is serving right now (public/js/ui/buildGuard.js): a page whose own build is
    // older than this reloads itself, so a deploy reaches clients that never reload
    build: buildTag(),
    // 2026-12-30：前端页面（HTML / JS / CSS / 界面语言包）的构建标识；刷新提示只看它，纯后端 / 数据更新不催刷新
    // 2027-01-01: local probes (matchmaker/dashboard) pass `?probe=1` and skip this disk scan; it is only for pages.
    ...(withPageBuild ? { pageBuild: pageBuildTag() } : {}),
    // what its rooms play (DESIGN §32): the vanilla content hash, and how many content sets with gameplay plugins rooms
    // hold now (P1c, §32.6 — a room's cosmetic plugins leave its cs the vanilla one, §32.3); how many unofficial plugins
    // it has, when it has some (a page's title screen says so; P1a)
    ...(content ? { content: { vanilla: content.cs, sets: contentSets(lobby), ...pluginCount(lobby) } } : {}),
    sockets: network.connectionCount, sessions: registry.size, ...lobby.stats(),
  };
  if (trusted && Object.keys(trusted).length) report.plugins = trusted;
  // 断点续玩（SP_REDIS_URL，server/persist/）：自启动以来的存档次数、失败数、恢复数 —— 没开就没有这一项。
  // store.snapshot() 只含统计与连接状态，不含地址或凭据，可以放在这个公开端点上。
  if (persistence) { try { report.persistence = persistence(); } catch { report.persistence = null; } }
  // the official versions (DESIGN §35.23): only when another one than 第二期下半 is enabled
  if (versions && versions.nonDefault.length) {
    report.versions = { enabled: [...versions.ids], default: versions.defaultId, loaded: versions.stats().loaded,
      hosts: versionHosts ? versionHosts.stats() : { workers: 0, matches: 0, transport: 'process' } };
  }
  if (withTraffic && traffic) report.traffic = traffic.snapshot();
  // content-hashed asset URLs (assetIndex.js / assetViews.js): off, building, or ready with how many files and URLs
  if (withTraffic) report.assetHashes = assetIndex ? { ...assetIndex.stats(), views: views ? views.stats() : null } : null;
  return report;
}

/** Does the query ask for the traffic counters (`traffic`, `traffic=1`, `traffic=true`)? */
const wantsTraffic = (query) => /(?:^|&)traffic(?:=(?:1|true|yes))?(?:&|$)/i.test(query || '');

// ---- 本服新增：管理员关闭房间的签名校验 ----
// 密钥与隐身观战令牌（server/lobby.js verifyWatchToken）同源：.secrets/watch-secret。
// 节点不读账号库，凭这把共享密钥就能确认「请求来自管理后台」，不必在节点上再存管理员密码。
const __adminSecretFile = new URL('../../../.secrets/watch-secret', import.meta.url);
function adminSecret() {
  try { return readFileSync(__adminSecretFile, 'utf8').trim(); } catch { return ''; }
}
/** 签名 = base64url(HMAC-SHA256(secret, `${code}.${exp}`))；exp 是毫秒时间戳。 */
function verifyAdminSig(code, exp, sig, extra = '') {
  const sec = adminSecret();
  if (!sec || typeof sig !== 'string' || !sig) return false;
  const want = createHmac('sha256', sec).update(`${code}.${exp}${extra ? `.${extra}` : ''}`).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * POST /admin/room/close { code, exp } + 头 x-sp-admin-sig
 * 关掉本节点上的一个房间：通知所有座位与观战者 room.closed，然后清理。
 * 正在进行的对局会一并终止 —— 这是维护者的明确要求（要能随手关任意房间）。
 */
function handleAdminRoomClose(req, res, health, log, trustProxy) {
  return new Promise((resolve) => {
    const ip = clientAddress(req, trustProxy).ip;
    if (!isLocalIp(ip)) { sendJson(req, res, 403, { ok: false, error: 'forbidden' }); resolve(); return; }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 2048) req.destroy(); });
    req.on('end', () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch { sendJson(req, res, 400, { ok: false, error: 'bad_json' }); resolve(); return; }
      const code = String(payload.code || '').toUpperCase();
      const exp = Number(payload.exp);
      const sig = String(req.headers['x-sp-admin-sig'] || '');
      if (!/^[A-Z0-9]{4,6}$/.test(code)) { sendJson(req, res, 400, { ok: false, error: 'bad_code' }); resolve(); return; }
      if (!Number.isFinite(exp) || exp < Date.now() || exp > Date.now() + 300_000) {
        sendJson(req, res, 400, { ok: false, error: 'bad_exp' }); resolve(); return;
      }
      if (!verifyAdminSig(code, exp, sig)) { sendJson(req, res, 403, { ok: false, error: 'bad_sig' }); resolve(); return; }
      const lobby = health && health.lobby;
      const room = lobby && lobby.rooms ? lobby.rooms.get(code) : null;
      if (!room) { sendJson(req, res, 404, { ok: false, error: 'no_room' }); resolve(); return; }
      const humans = room.seats.filter((s) => s && !s.isBot).length;
      const running = room.match ? 1 : 0;
      try {
        lobby.disposeRoom(room, 'admin-closed');
        log.info(`[http] room ${code} closed by admin (${humans} humans, ${running} running match) from ${ip}`);
        sendJson(req, res, 200, { ok: true, code, humans, running });
      } catch (e) {
        log.error('[http] admin close failed', e);
        sendJson(req, res, 500, { ok: false, error: 'close_failed' });
      }
      resolve();
    });
    req.on('error', () => { resolve(); });
  });
}

/**
 * 本服：POST /admin/room/start { code, exp } + 头 x-sp-admin-sig
 * 由管理后台开始一间**赛事房**（管理员不必进房间、不必占观战位）。
 * 鉴权与 /admin/room/close 完全一致；只对 tournament 房生效，且要求「队伍人数」名真人全部就绪。
 */
function handleAdminRoomStart(req, res, health, log, trustProxy, checkOnly = false) {
  return new Promise((resolve) => {
    const ip = clientAddress(req, trustProxy).ip;
    if (!isLocalIp(ip)) { sendJson(req, res, 403, { ok: false, error: 'forbidden' }); resolve(); return; }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 2048) req.destroy(); });
    req.on('end', () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch { sendJson(req, res, 400, { ok: false, error: 'bad_json' }); resolve(); return; }
      const code = String(payload.code || '').toUpperCase();
      const exp = Number(payload.exp);
      const atRaw = payload.startAt;
      const startAt = atRaw == null || atRaw === '' ? 0 : Number(atRaw);
      const sig = String(req.headers['x-sp-admin-sig'] || '');
      if (!/^[A-Z0-9]{4,6}$/.test(code)) { sendJson(req, res, 400, { ok: false, error: 'bad_code' }); resolve(); return; }
      if (!Number.isFinite(exp) || exp < Date.now() || exp > Date.now() + 300_000) {
        sendJson(req, res, 400, { ok: false, error: 'bad_exp' }); resolve(); return;
      }
      if (startAt !== 0 && (!Number.isInteger(startAt) || startAt < Date.now() - 1000 || startAt > Date.now() + 120_000)) {
        sendJson(req, res, 400, { ok: false, error: 'bad_start_at' }); resolve(); return;
      }
      if (!verifyAdminSig(code, exp, sig, startAt ? String(startAt) : '')) {
        sendJson(req, res, 403, { ok: false, error: 'bad_sig' }); resolve(); return;
      }
      const lobby = health && health.lobby;
      const room = lobby && lobby.rooms ? lobby.rooms.get(code) : null;
      if (!room) { sendJson(req, res, 404, { ok: false, error: 'no_room' }); resolve(); return; }
      const humans = room.seats.filter((s) => s && !s.isBot).length;
      // 同时开始全部：**在请求这一刻**就检查满员 / 在线 / 准备，未准备好的房间立即给玩家弹提示，
      // 并且不排定开局。以前这里直接 setTimeout 到 startAt，到点才发现没准备，玩家连提示都没有。
      try { lobby.syncTournamentRooms?.(); } catch { /* ignore */ }
      if (room.match) { sendJson(req, res, 409, { ok: false, error: 'ROOM_STARTED' }); resolve(); return; }
      if (room.versionVote) { sendJson(req, res, 409, { ok: false, error: 'VERSION_VOTE' }); resolve(); return; }
      const blocker = lobby.tournamentStartBlocker?.(room);
      if (blocker) {
        // 节点座位预算不是玩家没准备，不要误弹准备提示。
        if (blocker.reason !== 'node-capacity') {
          try { lobby.promptTournamentReady?.(room, blocker.reason); } catch { /* ignore */ }
        }
        log.info(`[http] tournament room ${code} cannot start yet (${blocker.reason}) — players prompted`);
        sendJson(req, res, 409, { ok: false, error: blocker.error, detail: blocker.detail });
        resolve();
        return;
      }
      // 同时开始全部的第一阶段：只检查 + 提示，不排定任何房间。
      if (checkOnly) {
        sendJson(req, res, 200, { ok: true, code, humans, ready: true });
        resolve();
        return;
      }
      const run = () => {
        try {
          const r = lobby.startByAdmin(code);
          const done = (x) => {
            if (x && x.error) { log.warn(`[http] scheduled start ${code} refused: ${x.error}${x.detail ? ` (${x.detail})` : ''}`); return; }
            log.info(`[http] tournament room ${code} started from admin panel (${humans} humans) at ${Date.now()}`);
          };
          if (r && typeof r.then === 'function') r.then(done).catch((e) => log.error('[http] admin start failed', e));
          else done(r);
        } catch (e) { log.error('[http] admin start failed', e); }
      };
      try {
        if (startAt > Date.now() + 250) {
          // 精确同时开始：所有节点用同一个时间戳 setTimeout，各房间在同一时刻进入 startByAdmin。
          const wait = Math.min(120_000, startAt - Date.now());
          const t = setTimeout(() => { try { run(); } catch { /* ignore */ } }, wait);
          t.unref?.();
          log.info(`[http] tournament room ${code} start scheduled at ${startAt} (${wait} ms) from ${ip}`);
          sendJson(req, res, 200, { ok: true, code, humans, scheduledAt: startAt });
          resolve();
          return;
        }
        const r = lobby.startByAdmin(code);
        if (r && typeof r.then === 'function') {
          r.then((x) => {
            if (x && x.error) { sendJson(req, res, 409, { ok: false, error: x.error, detail: x.detail }); return; }
            log.info(`[http] tournament room ${code} started from admin panel (${humans} humans) from ${ip}`);
            sendJson(req, res, 200, { ok: true, code, humans });
          }).catch((e) => {
            log.error('[http] admin start failed', e);
            sendJson(req, res, 500, { ok: false, error: 'start_failed' });
          }).finally(() => resolve());
          return;
        }
        if (r && r.error) { sendJson(req, res, 409, { ok: false, error: r.error, detail: r.detail }); resolve(); return; }
        log.info(`[http] tournament room ${code} started from admin panel (${humans} humans) from ${ip}`);
        sendJson(req, res, 200, { ok: true, code, humans });
      } catch (e) {
        log.error('[http] admin start failed', e);
        sendJson(req, res, 500, { ok: false, error: 'start_failed' });
      }
      resolve();
    });
    req.on('error', () => { resolve(); });
  });
}

/**
 * 本服：POST /admin/room/abort { code, exp } + 头 x-sp-admin-sig
 *
 * 结束房间里**当前这一局**，但保留房间 —— 玩家留在房间里，可以缓过来重新开局。
 * 和 /admin/room/close 的区别就在这：close 是把整个房间销毁、玩家被送回大厅。
 *
 * 鉴权与 close 完全一致（loopback/内网 + HMAC 签名 + 60 秒时限），
 * 因为这也是「能随手打断玩家对局」的破坏性操作。
 */
function handleAdminRoomAbort(req, res, health, log, trustProxy) {
  return new Promise((resolve) => {
    const ip = clientAddress(req, trustProxy).ip;
    if (!isLocalIp(ip)) { sendJson(req, res, 403, { ok: false, error: 'forbidden' }); resolve(); return; }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 2048) req.destroy(); });
    req.on('end', () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch { sendJson(req, res, 400, { ok: false, error: 'bad_json' }); resolve(); return; }
      const code = String(payload.code || '').toUpperCase();
      const exp = Number(payload.exp);
      const sig = String(req.headers['x-sp-admin-sig'] || '');
      if (!/^[A-Z0-9]{4,6}$/.test(code)) { sendJson(req, res, 400, { ok: false, error: 'bad_code' }); resolve(); return; }
      if (!Number.isFinite(exp) || exp < Date.now() || exp > Date.now() + 300_000) {
        sendJson(req, res, 400, { ok: false, error: 'bad_exp' }); resolve(); return;
      }
      if (!verifyAdminSig(code, exp, sig)) { sendJson(req, res, 403, { ok: false, error: 'bad_sig' }); resolve(); return; }
      const lobby = health && health.lobby;
      const room = lobby && lobby.rooms ? lobby.rooms.get(code) : null;
      if (!room) { sendJson(req, res, 404, { ok: false, error: 'no_room' }); resolve(); return; }
      const humans = room.seats.filter((s) => s && !s.isBot).length;
      try {
        const r = lobby.abortMatch(room, { reason: 'admin-aborted' });
        if (!r || r.ok !== true) {
          // 房间在、但这局已经结束了（或压根还没开局）：如实回报，不算失败
          sendJson(req, res, 409, { ok: false, error: 'no_match', code, humans });
          resolve();
          return;
        }
        log.info(`[http] room ${code} match aborted by admin (${humans} humans) from ${ip}`);
        sendJson(req, res, 200, { ok: true, code, humans, roomKept: true });
      } catch (e) {
        log.error('[http] admin abort failed', e);
        sendJson(req, res, 500, { ok: false, error: 'abort_failed' });
      }
      resolve();
    });
    req.on('error', () => { resolve(); });
  });
}

/**
 * 本服：POST /admin/room/rescue { mode, code, exp } + 头 x-sp-admin-sig
 *
 * 「被异常销毁的深渊回响单人保存房」恢复：墓碑（`tomb:<房号>`）里还留着被回收那一刻的房间文档和
 * 对局检查点。`mode:'list'` 列出本节点墓碑与判定，`mode:'apply'` 把其中一间写回存档。
 * **单独一个接口 / 独立模块**：不进房间列表，也不走 close/abort 的路径（那两间是活房）。
 *
 * 签名与 close / abort 完全一致（loopback + 60 秒 HMAC）。`list` 模式没有房号可签，用一个
 * 合法哨兵 `LIST` 参与签名；它只读，不会碰到任何房。
 *
 * ⚠ 写回后**必须重启该节点**才生效：恢复只在启动时做（`persister.restore` → `restoreLobby`），
 *   和 `tools/restore-room.mjs` 的提示一模一样。接口如实回报 `needsRestart:true`，不假装已经回到游戏。
 */
function handleAdminRoomRescue(req, res, health, log, trustProxy) {
  return new Promise((resolve) => {
    const ip = clientAddress(req, trustProxy).ip;
    if (!isLocalIp(ip)) { sendJson(req, res, 403, { ok: false, error: 'forbidden' }); resolve(); return; }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      let payload;
      try { payload = JSON.parse(body || '{}'); } catch { sendJson(req, res, 400, { ok: false, error: 'bad_json' }); resolve(); return; }
      const mode = payload.mode === 'list' ? 'list' : 'apply';
      const code = mode === 'list' ? 'LIST' : String(payload.code || '').toUpperCase();
      const exp = Number(payload.exp);
      const sig = String(req.headers['x-sp-admin-sig'] || '');
      // 房号与 store / lobbyState 的 ROOM_RE 同一条口径：4 个大写字母（`LIST` 是 list 模式的哨兵）。
      if (!/^[A-Z]{4}$/.test(code)) { sendJson(req, res, 400, { ok: false, error: 'bad_code' }); resolve(); return; }
      if (!Number.isFinite(exp) || exp < Date.now() || exp > Date.now() + 300_000) {
        sendJson(req, res, 400, { ok: false, error: 'bad_exp' }); resolve(); return;
      }
      if (!verifyAdminSig(code, exp, sig)) { sendJson(req, res, 403, { ok: false, error: 'bad_sig' }); resolve(); return; }
      // 能力只从 lobby 暴露的持久化句柄取（server/index.js 的 `lobby.persistence`）—— 路由不直接 import store。
      const lobby = health && health.lobby;
      const persister = lobby && lobby.persistence && lobby.persistence.persister;
      if (!persister || typeof persister.rescueCandidates !== 'function') {
        sendJson(req, res, 503, { ok: false, error: 'no_persistence' }); resolve(); return;
      }
      try {
        if (mode === 'list') {
          const out = await persister.rescueCandidates();
          if (!out.ok) { sendJson(req, res, 500, { ok: false, error: out.error || 'list_failed' }); resolve(); return; }
          log.info(`[http] tombstone list by admin: ${out.tombstones.length} record(s) from ${ip}`);
          // `hidden`：本节点被过滤掉的其它墓碑条数（列表只列保存中的单人深渊回响房）。后台据此如实说明。
          sendJson(req, res, 200, { ok: true, mode: 'list', code, kind: out.kind, now: out.now, tombstones: out.tombstones, hidden: out.hidden || 0 });
          resolve();
          return;
        }
        const out = await persister.rescueTombstone(code);
        if (!out.ok) {
          const status = out.why === 'no_tombstone' || out.why === 'unreadable' ? 404 : 409;
          log.info(`[http] tombstone ${code} rescue refused (${out.why}) from ${ip}`);
          sendJson(req, res, status, { ok: false, code, error: out.why });
          resolve();
          return;
        }
        log.info(`[http] tombstone ${code} written back for restore by admin from ${ip}`);
        sendJson(req, res, 200, { ok: true, mode: 'apply', code, kind: out.kind,
          needsRestart: out.needsRestart, checkpoint: out.checkpoint, room: out.room });
      } catch (e) {
        log.error('[http] admin rescue failed', e);
        sendJson(req, res, 500, { ok: false, error: 'rescue_failed' });
      }
      resolve();
    });
    req.on('error', () => { resolve(); });
  });
}

/**
 * @param {{ serveStatic: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse,
 *             rawPath: string, query: string) => Promise<void>,
 *           health: Parameters<typeof healthReport>[0], log: object, trustProxy?: 'auto' | boolean,
 *           csp?: string | null,
 *           studio?: { handles: (rawPath: string) => boolean, handle: (req: any, res: any, rawPath: string, query: string) => Promise<void> } | null }} deps
 *   trustProxy: whose forwarding headers name the client (net.js clientAddress; the server's TRUST_PROXY); studio: the
 *   plugin studio (server/studio/index.js), or none
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void}
 */
export function createRequestHandler({ serveStatic, health, log, trustProxy = 'auto', studio = null, csp = null, trustedRuntime = null }) {
  async function handleRequest(req, res) {
    const url = req.url || '/';
    if (url.length > MAX_URL_LENGTH) { sendError(req, res, 414, '请求地址过长 · URI too long'); return; }
    const parts = splitUrl(url);
    if (!parts) { sendError(req, res, 400, '请求地址无效 · Bad request'); return; }
    if (trustedRuntime && parts.rawPath.startsWith('/x/') && await trustedRuntime.route(req,res,parts.rawPath)) return;
    if (studio && studio.handles(parts.rawPath)) { await studio.handle(req, res, parts.rawPath, parts.query); return; }
    // 本服新增：管理员关闭单个房间（必须在 405 之前 —— 它要 POST）。
    //   POST /admin/room/close  { code, exp }   头 x-sp-admin-sig
    //   POST /admin/room/abort  { code, exp }   头 x-sp-admin-sig   ← 只结束对局，房间留下
    // 签名 = base64url(HMAC-SHA256(secret, `${code}.${exp}`))，secret 是 .secrets/watch-secret，
    // 与隐身观战令牌同源。节点不读账号库，因此靠这把共享密钥判断「是管理后台发的」。
    // 仅本机 / 内网可调用：后台 (3080) 和管理后台都在这一台机器上。
    if (parts.rawPath === '/admin/room/close' && req.method === 'POST') {
      await handleAdminRoomClose(req, res, health, log, trustProxy);
      return;
    }
    if (parts.rawPath === '/admin/room/abort' && req.method === 'POST') {
      await handleAdminRoomAbort(req, res, health, log, trustProxy);
      return;
    }
    // 本服：管理后台直接开始一间赛事房（管理员不必进房间）。鉴权与 close 完全一致。
    //   POST /admin/room/check —— 只检查满员 / 在线 / 准备并给未准备玩家提示，不排定开局（同时开始全部的第一阶段）。
    if (parts.rawPath === '/admin/room/check' && req.method === 'POST') {
      await handleAdminRoomStart(req, res, health, log, trustProxy, true);
      return;
    }
    if (parts.rawPath === '/admin/room/start' && req.method === 'POST') {
      await handleAdminRoomStart(req, res, health, log, trustProxy);
      return;
    }
    // 本服：被误删的「深渊回响」单人保存房恢复（独立模块，不在房间列表里，见 lobbyState.tombstoneRescueVerdict）。
    //   POST /admin/room/rescue  { mode:'list'|'apply', code, exp }   头 x-sp-admin-sig
    if (parts.rawPath === '/admin/room/rescue' && req.method === 'POST') {
      await handleAdminRoomRescue(req, res, health, log, trustProxy);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      sendError(req, res, 405, '不支持的请求方法 · Method not allowed');
      return;
    }
    if (parts.rawPath === '/healthz') {
      const withTraffic = wantsTraffic(parts.query) && isLocalIp(clientAddress(req, trustProxy).ip);
      const probeOnly = /(?:^|&)probe=(?:1|true|yes)(?:&|$)/i.test(parts.query || '');
      sendJson(req, res, 200, healthReport(health, withTraffic, !probeOnly));
      return;
    }
    // 「深渊图鉴」（只读，2026-11-06）：GET /api/deepecho/codex
    // 内容全部由 echoCodex.js 从现有表生成，所以祝福/诅咒/投影/词条改了图鉴自动跟上（不手写第二份文案）。
    // 与一局无关、不随玩家变化 → 允许缓存 5 分钟。
    if (parts.rawPath === '/api/deepecho/codex') {
      // ★ 2026-11-21（玩家：图鉴里的盟约投影文本没跟上规程的盟约改动）：按请求方选的版本生成。
      //   ?version=<id> 时用该版本的数据；不带（或就是默认版本）仍是原来的写死 8 条，行为不变。
      //
      // ★ 2026-11-23（玩家：深渊回响的图鉴没有更新）：以前这里写的是 `parts.query?.version`，
      //   但 `parts.query` 是**原始查询字符串**（common.js: { rawPath, query }），不是解析好的对象 ——
      //   取 `.version` 永远是 undefined，于是**不管选哪个版本都走默认分支**，图鉴一直显示第二期下半的
      //   8 条投影。按本项目其它路由的写法（见本文件 /api/dive/board）用 URLSearchParams 解析。
      let codexVersion = '';
      try { codexVersion = String(new URLSearchParams(parts.query || '').get('version') || ''); } catch { codexVersion = ''; }
      // 本服的默认版本可能**不是**编译期常量 DEFAULT_VERSION（这里是规程 act3autochess@V3_1），
      // 这种情况下 `versions.data(id)` 对「服务器默认版本」同样要给数据 —— 见下面两个分支的兜底。
      // 注意：`defaultVersion()` 是 **Lobby 的方法**；`versions` 上暴露的是 `defaultId` 属性（server/versions.js:173）。
      const serverDefault = (() => {
        try {
          const byLobby = typeof health?.lobby?.defaultVersion === 'function' ? health.lobby.defaultVersion() : '';
          return String(byLobby || health?.lobby?.versions?.defaultId || '');
        } catch { return ''; }
      })();
      let codexBonds = null;
      try {
        // 取哪个版本的数据：请求里带的 > 服务器默认版本 > 编译期默认。
        // ⚠ 不能按「是不是服务器默认版本」去选 safeData()：本服的服务器默认是规程，
        //   而 safeData() 给的是 vanilla 数据目录（= 第二期下半），会张冠李戴。
        //   versions.data(id) 对 DEFAULT_VERSION 自己也会返回 vanilla 数据，所以优先它就是对的。
        const wanted = codexVersion || serverDefault || DEFAULT_VERSION;
        const raw = health?.lobby?.versions?.data?.(wanted) || health?.lobby?.safeData?.();
        if (raw && raw.bonds) codexBonds = { raw: { bonds: raw.bonds } };
      } catch { /* 取不到数据就退回写死的表 */ }
      sendJson(req, res, 200, buildEchoCodex(codexBonds), { 'Cache-Control': 'public, max-age=300' });
      return;
    }
    // 「深渊回响」深潜排行榜（只读）：GET /api/dive/board?limit=50
    // 数据在共用的 Redis（30 台写同一张榜，所以每台读到的都一样）；没有 Redis 时返回空榜而不是报错。
    if (parts.rawPath === '/api/dive/board') {
      let limit = 50;
      let difficulty = 'HARD';
      let version = DEFAULT_VERSION;
      try {
        const q = new URLSearchParams(parts.query || '');
        const v = Number(q.get('limit'));
        if (Number.isFinite(v) && v > 0) limit = Math.min(100, Math.floor(v));
        // 榜按难度分开（险境 / 绝境 / 终极）；非法值退回默认档，不报错
        const d = String(q.get('difficulty') || '').toUpperCase();
        if (ECHO_BOARD_DIFFICULTIES.includes(d)) difficulty = d;
        // ★ 2026-11-20：榜单按版本分（规程·序列Ⅰ 与 第二期下半 各一张）
        const vq = String(q.get('version') || '');
        if (vq) version = vq;
      } catch { /* 参数坏了就用默认值 */ }
      const store = health && health.lobby ? health.lobby.persistence?.store ?? null : null;
      // 明细里的名字是上榜那一刻的；读的时候按账号 id 换成当前昵称（改名即时生效，名字带 #编号）
      const rows = await resolveEchoBoardNames(await readEchoBoard(store, { limit, difficulty, version }));
      sendJson(req, res, 200, { ok: true, limit, difficulty, version, rows });
      return;
    }
    // 本服：后台维护开关的只读状态，大厅据此把「创建房间」等入口置灰并说明原因。
    // 只暴露开关本身，不含任何内部路径或账号信息；真正的拦截仍在服务端 lobby。
    if (parts.rawPath === '/maintenance.json') {
      res.setHeader('Cache-Control', 'no-store');
      sendJson(req, res, 200, maintenanceStatus());
      return;
    }
    await serveStatic(req, res, parts.rawPath, parts.query);
  }

  return (req, res) => {
    setSecurityHeaders(res);
    if (csp) res.setHeader('Content-Security-Policy', csp);
    if (health.traffic) health.traffic.meter(res, splitUrl(req.url || '/')?.rawPath || '/');
    handleRequest(req, res).catch((e) => {
      log.error('[http] request failed', e);
      sendError(req, res, 500, '服务器内部错误 · Internal error');
    });
  };
}
