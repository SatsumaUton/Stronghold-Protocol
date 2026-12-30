// server/match/host/proxy.js — the lobby's side of a match that runs in a match host (DESIGN §32.6, P1c; the
// design study's §6.4 方案 B): a MatchProxy is what server/lobby.js holds as `room.match` for a room with gameplay plugins.
// It implements the MATCH INTERFACE of server/match/Match.js towards the lobby and forwards everything to the worker
// (server/match/host/entry.js), which runs the real Match on the room's content set:
//
//   start()                                  the worker creates the match and starts it (the worker may still be booting:
//                                            the host queues the messages; the match exists for the lobby at once)
//   handle / setLoadout / requestSetupReroll / cancelSetupReroll / aiHandoverView / acceptAiHandover
//                                            → Promise of the match's answer ({ ok } | { error, detail })
//                                            — the lobby answers the request when it settles (server/net.js).
//                                            aiHandoverView's ok result also carries the eligibility snapshot.
//   onDisconnect / onReconnect / onLeave / addSpectator / removeSpectator → posted, no answer
//   dispose()                                posted; nothing of this match reaches the lobby afterwards
//   diag()                                   → Promise of the match's diagnostics (verifyStats, errors, fields — tests,
//                                            /healthz never)
// The worker's messages drive the lobby's callbacks in the order they arrive: `send` (opts.send), `broadcast`
// (opts.broadcast), `end` (opts.onEnd, once), `reply` (a pending request). One message queue per match: the worker
// handles them in the order they were posted (a MessagePort keeps the order), so a player's g.buy is always handled
// before the g.sell that follows it.
// When the worker stops — it crashed, ran out of memory, or the watchdog terminated it after its heartbeats stopped
// (server/match/host/index.js) — or the match could not be created there, every pending request is answered INTERNAL,
// the room's members are told (an m.toast, a message id) and onEnd({ reason, detail }) returns the room to its lobby
// (`reason`: 'plugin-crash' | 'plugin-hang' | 'plugin-start'; a match of an official version's host — DESIGN §35.23 —
// 'version-crash' | 'version-hang' | 'version-start', told with the version msgids). A request the worker leaves unanswered for
// REQUEST_TIMEOUT_MS is answered INTERNAL too (a living worker never takes that long: the watchdog acts first).

import { ERR } from '../../../shared/constants.js';
import { msg, wireMessage } from '../../../shared/i18n.js';
import { validHostMessage } from './ipc.js';

/** A request the worker has not answered after this long is answered INTERNAL. [ASSUMED] */
export const REQUEST_TIMEOUT_MS = 15_000;

/**
 * What the room is told when its match ends because of its plugins, or of its official version's host (a message id,
 * shared/i18n.js msg).
 * @param {string} reason 'plugin-crash' | 'plugin-hang' | 'plugin-start' | 'version-crash' | 'version-hang' | 'version-start'
 */
export function crashMessage(reason) {
  if (reason === 'version-hang') return msg('本局模拟长时间无响应，已结束');
  if (reason === 'version-start') return msg('该版本的模拟无法启动');
  if (reason === 'version-crash') return msg('本局模拟出错，已结束');
  if (reason === 'plugin-hang') return msg('房间的插件内容长时间无响应，本局模拟已结束');
  if (reason === 'plugin-start') return msg('房间的插件内容无法启动模拟');
  return msg('房间的插件内容出错，本局模拟已结束');
}

const noopLog = { info() {}, warn() {}, error() {}, debug() {} };

/** The lobby options a worker can take (JSON-safe: no callbacks, no data, no class). */
export function wireOptions(opts) {
  const out = {};
  for (const k of ['roomCode', 'mode', 'difficulty', 'modeId', 'aiPicksLast', 'soloUnlimited', 'seats', 'spectators', 'seed', 'shopSalt', 'matchNo', 'cs', 'vs', 'requireCs', 'kitted', 'version']) {
    if (opts[k] !== undefined) out[k] = opts[k];
  }
  // 断点续玩：`checkpoints` 让宿主在安全点把检查点回传（主进程开启持久化时才置位）；
  // `restoreDoc` / `restoreReplay` 是带存档创建 —— 宿主拿到就直接 restoreMatch，不 start()。
  if (opts.checkpoints === true) out.checkpoints = true;
  if (opts.restoreDoc && typeof opts.restoreDoc === 'object') out.restoreDoc = opts.restoreDoc;
  if (opts.restoreReplay === true) out.restoreReplay = true;
  // 「深渊回响」：variant 是房间级模式标记。白名单里漏了它的话，走内容插件 host（跨 worker/子进程）
  // 的 deepecho 房会被静默降级成普通 coop 房 —— 与上面 experimental 漏传是同一类 bug。
  // 只在房间真的带了这个键时转发，别的房间 worker payload 保持不变。
  if (opts.variant === 'deepecho') out.variant = 'deepecho';
  // 赛事房：variant 同样必须转发，否则走版本宿主的赛事局会被降级成普通 coop（没有积分 / 禁用项失效）。
  if (opts.variant === 'tournament') out.variant = 'tournament';
  // 赛事禁用策略：走版本宿主 / 内容宿主时也要一起到 worker 的 Match（空表不改变普通 payload）。
  if (opts.variant === 'tournament' && Array.isArray(opts.bannedBands) && opts.bannedBands.length) {
    out.bannedBands = opts.bannedBands;
  }
  // 赛事房强制服务端结算：opts.clientCombat=false 必须到 worker，否则版本宿主会退回客户端结算。
  if (opts.variant === 'tournament' && opts.clientCombat === false) out.clientCombat = false;
  // 赛事暂停策略（后台统一设置：全员投票暂停 / 掉线自动暂停）也要随创建传给 worker 的 Match。
  if (opts.tournamentPauseVote === true) out.tournamentPauseVote = true;
  if (opts.tournamentAutoPause === true) out.tournamentAutoPause = true;
  // 5–20 人容量实验是本服新增的：Match 从 opts.experimental 推 playerCapacity，
  // 座位数超过容量时抛 RangeError（Match.js「seats exceed room capacity」）。
  // 上面那份白名单里有 seats 却没有 experimental —— 于是走内容插件 host（跨 worker/子进程）
  // 的房间上了第 5 个座位就开不了局，日志里是
  //   [host] match <code> could not be created RangeError: Match: seats exceed room capacity
  // 2026-10-26～30 累计出现过 481 次（node-28 独占 338 次）。
  // 只转发普通对象：它会 JSON 序列化过去，别的房间的 worker payload 保持不变。
  if (opts.experimental && typeof opts.experimental === 'object' && !Array.isArray(opts.experimental)) {
    out.experimental = opts.experimental;
  }
  // 深渊回响的房间级调参（深度曲线等）：与 experimental 同一类坑，漏传会让版本宿主里的深潜局退回默认曲线，
  // 断点续玩恢复后也会与存档/房间显示不一致。普通房没有 echo 键，payload 保持不变。
  if (opts.echo && typeof opts.echo === 'object' && !Array.isArray(opts.echo)) out.echo = opts.echo;
  // A test room must arrive as a test match. Forwarding the flag only when it is set keeps every other
  // worker payload identical. Dropping the flag fails closed: the worker match refuses g.test.
  if (opts.test === true) out.test = true;
  // ★ 2026-11-17（维护者，玩家反馈「房主开了作弊控制台，仍然提示只有房主可以操作」）：
  //   hostId 以前**只在 `opts.test === true` 时**才转发。而「作弊控制台」不是测试房（room.test 是另一个开关），
  //   于是版本宿主 / 内容宿主里的 Match.hostId = null，`applyTestCommand` 的 isHost 判否 → NOT_HOST。
  //   这里把它放宽到「test 房 **或** 开了作弊控制台的房」，但**不**无条件转发：
  //   普通房的 worker payload 仍要与以前逐字相同（test/test-mode.test.js 有这个断言）。
  const cheatRoom = opts.experimental && typeof opts.experimental === 'object' && opts.experimental.cheatConsole === true;
  if ((opts.test === true || cheatRoom) && typeof opts.hostId === 'string') out.hostId = opts.hostId;
  // Rule switches ride with the content set. A room that declares none keeps today's worker payload.
  if (opts.rules && typeof opts.rules === 'object' && !Array.isArray(opts.rules)) out.rules = opts.rules;
  return out;
}

export class MatchProxy {
  /**
   * @param {{ host: { post: (m: object) => void }, matchId: string, opts: any, log?: object, requestTimeoutMs?: number }} o
   *   host: the worker host (index.js) it posts through; opts: the lobby's Match options (send / broadcast / onEnd used here)
   */
  constructor({ host, matchId, opts, log = noopLog, requestTimeoutMs = REQUEST_TIMEOUT_MS }) {
    /** a match in a match host: its answers are Promises, its room's messages go through the room's queue (lobby.js) */
    this.hosted = true;
    this.host = host;
    this.matchId = matchId;
    this.opts = opts;
    this.log = log;
    this.requestTimeoutMs = requestTimeoutMs;
    this.roomCode = opts.roomCode ?? '----';
    /**
     * 最后一帧 m.public 里的进度（维护者 2026-11-22）：宿主里的对局没有真正的 `round`/`phase` 字段，
     * 而 persister.matchRef 与后台「回合」列都要读它们 —— 不记下来，规程房的存档详情里
     * `match.round` 就是 null，重启后控制台只能显示「—」。
     * @type {number|null}
     */
    this.round = null;
    /** @type {string|null} */
    this.phase = null;
    // 赛事积分（worker 每回合发 'tournament'；与 Match 实例同名的字段，供 lobby._recordTournament 读取）
    this.tournamentScore = 0;
    this.tournamentPerfectRounds = 0;
    this.tournamentUniteSuccess = 0;
    this.tournamentBondLayers = 0;
    this.tournamentBoss = 0;
    this.tournamentHidden = 0;
    this.tournamentPlayers = [];
    /** 每回合积分流水（worker 的 tournament 帧带过来；上报给 matchmaker）。 */
    this.tournamentRounds = [];
    /** 有没有从 worker 收到过积分快照（恢复后的第一份也算；见 deliver 的 tournament 分支）。 */
    this.tournamentKnown = false;
    /** @type {Map<number, { resolve: (r: any) => void, timer: any }>} */
    this.pending = new Map();
    this.seq = 0;
    this.started = false;
    this.ended = false;
    this.disposed = false;
    /** the host no longer routes this match's messages (dispose with nothing pending, or the worker stopped) */
    this.forgotten = false;
    /**
     * 断点续玩：带存档创建（opts.restoreDoc）时，等宿主回 'restored' 才表示存档真的灌回去了；
     * 失败（'failed' / worker 崩）解析为 false。没有存档时是 null。
     * @type {Promise<boolean> | null}
     */
    this.restoreDone = opts.restoreDoc ? new Promise((resolve) => { this._resolveRestore = resolve; }) : null;
  }

  /** Post one message of this match to the worker (never throws). */
  _post(m) {
    try { this.host.post({ ...m, matchId: this.matchId }); } catch (e) { this.log.error?.(`[match ${this.roomCode}] host post failed`, e); }
  }

  /**
   * A request: the match's answer, or INTERNAL when the worker is gone or silent. `afterEnd`: also once the match ended
   * (diag — the match stays in the worker until the lobby disposes it).
   * @returns {Promise<any>}
   */
  _request(method, args, afterEnd = false) {
    if (this.disposed || (this.ended && !afterEnd) || this.forgotten) return Promise.resolve({ error: ERR.WRONG_PHASE, detail: 'no running match' });
    const id = ++this.seq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        this.log.warn?.(`[match ${this.roomCode}] the match host did not answer ${method} in ${this.requestTimeoutMs} ms`);
        resolve({ error: ERR.INTERNAL, detail: 'the match host did not answer' });
        this._forgetIfDone();
      }, this.requestTimeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, timer });
      this._post({ type: 'call', id, method, args });
    });
  }

  _notify(method, args) {
    if (this.disposed || this.ended) return;
    this._post({ type: 'call', method, args });
  }

  start() {
    if (this.started) return;
    this.started = true;
    this._post({ type: 'create', opts: wireOptions(this.opts) });
  }

  handle(playerId, msg) { return this._request('handle', [playerId, msg]); }
  /** Eligibility snapshot for a spectator AI handover. @returns {Promise<any>} */
  aiHandoverView() { return this._request('aiHandoverView', []); }
  /**
   * Match half of inheriting a bot seat. @param {string} botId @param {string} name
   * @returns {Promise<{ ok?: boolean, error?: string, detail?: string }>}
   */
  acceptAiHandover(botId, name) { return this._request('acceptAiHandover', [botId, name]); }
  setLoadout(playerId, loadout, ops) { return this._request('setLoadout', [playerId, loadout, ops]); }
  requestSetupReroll(playerId, revision) { return this._request('requestSetupReroll', [playerId, revision]); }
  cancelSetupReroll(playerId, voteId) { return this._request('cancelSetupReroll', [playerId, voteId]); }
  onDisconnect(playerId) { this._notify('onDisconnect', [playerId]); }
  onReconnect(playerId) { this._notify('onReconnect', [playerId]); }
  onLeave(playerId) { this._notify('onLeave', [playerId]); }
  /**
   * Host migration. A normal plugin match never posted setHost (the proxy had no such method, so lobby
   * callMatch no-op'd). Only a test match follows the new host, because g.test checks hostId in the worker.
   */
  setHost(playerId) {
    if (this.opts.test !== true) return;
    this.opts.hostId = typeof playerId === 'string' ? playerId : null;
    this._notify('setHost', [playerId]);
  }
  /**
   * 座位上的管理员标记（server/lobby.js 的 hello 同步）：宿主房间的 match 是代理、没有 `players`，
   * 主进程只能经这条通知把它推进 worker（见 Match.setAdmin）。
   * @param {string} playerId @param {boolean} admin @param {boolean} [adminId]
   */
  setAdmin(playerId, admin, adminId) { this._notify('setAdmin', [playerId, admin === true, adminId === true]); }
  /** 赛事暂停策略（全员投票暂停）：通知 worker 里的 Match 立即开关 pauseVote。 */
  setTournamentPauseVote(on) { return this._request('setTournamentPauseVote', [on === true]); }
  /** 赛事掉线自动暂停：通知 worker 里的 Match 立即开关。 */
  setTournamentAutoPause(on) { return this._request('setTournamentAutoPause', [on === true]); }
  /** 账号改名：worker 里的 Match.renamePlayer 更新 m.public 的名字。 */
  renamePlayer(playerId, name) { this._notify('renamePlayer', [playerId, String(name || '')]); }
  addSpectator(playerId, hidden = false, buffered = false) { this._notify('addSpectator', [playerId, hidden === true, buffered === true]); }
  /**
   * 观战延迟：哪些观战者的画面落后（要收到所有战场的帧）。宿主里的 Match 用同一个方法名
   * （server/match/host/entry.js 按方法名转发）。
   */
  setBufferedSpectators(ids) { this._notify('setBufferedSpectators', [Array.isArray(ids) ? ids.filter((x) => typeof x === 'string') : []]); }
  removeSpectator(playerId) { this._notify('removeSpectator', [playerId]); }
  /** The match's diagnostics in the worker (tests). @returns {Promise<any>} */
  diag() { return this.disposed ? Promise.resolve(null) : this._request('diag', [], true); }

  /**
   * The lobby is done with the match. The worker still answers what was asked before (its port keeps the order: those
   * answers come before it handles the dispose), so the host forgets this match only once nothing is pending.
   */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this._post({ type: 'dispose' });
    this._forgetIfDone();
  }

  /** Disposed and nothing pending: the host stops routing this match's messages (it may stop the idle worker). */
  _forgetIfDone() {
    if (this.disposed && this.pending.size === 0 && !this.forgotten) { this.forgotten = true; this.host.forget?.(this.matchId); }
  }

  /** Answer every pending request with `result`. */
  _settle(result) {
    for (const [id, p] of this.pending) { clearTimeout(p.timer); this.pending.delete(id); p.resolve(result); }
    this._forgetIfDone();
  }

  /**
   * A message of the worker for this match (index.js routes them by matchId).
   * @param {any} m
   */
  deliver(m) {
    if (!validHostMessage(m) || m.matchId !== this.matchId) return;
    if (m.type === 'reply') {
      // answered after the end, even after the dispose: the request was asked while the match ran (see dispose)
      const p = this.pending.get(m.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(m.id);
      p.resolve(m.result ?? { ok: true });
      this._forgetIfDone();
      return;
    }
    if (this.disposed) return;
    // 断点续玩：宿主的检查点文档（主进程 persister 存）与「带存档创建」的结果
    if (m.type === 'checkpoint') { try { this.opts.onCheckpointDoc?.(m.doc, m.reason ?? 'tick'); } catch (e) { this.log.error?.(`[match ${this.roomCode}] checkpoint handler failed`, e); } return; }
    if (m.type === 'tournament') {
      const d = m.data && typeof m.data === 'object' ? m.data : {};
      this.tournamentScore = Math.max(0, Number(d.score) || 0);
      this.tournamentPerfectRounds = Math.max(0, Number(d.perfect) || 0);
      this.tournamentUniteSuccess = Math.max(0, Number(d.unite) || 0);
      this.tournamentBondLayers = Math.max(0, Number(d.bondLayers) || 0);
      this.tournamentBoss = d.boss ? 1 : 0;
      this.tournamentHidden = d.hidden ? 1 : 0;
      this.tournamentPlayers = Array.isArray(d.players) ? d.players : [];
      this.tournamentRounds = Array.isArray(d.roundLog) ? d.roundLog : [];
      // 「这一局的积分我拿到过没有」：恢复后的第一份快照只用来对齐主进程的计数，
      // 不再触发上报（否则刚恢复、还没打新回合就把榜单上的分数改小一次）。
      // 同时也是 lobby._recordTournament 的护栏：从没拿到过快照时不准用 0 覆盖已有记录。
      this.tournamentKnown = true;
      if (m.restored === true) return;
      // 与进程内 Match 一样：每完成一回合就让 lobby 上报一次（榜单实时更新）。
      try { this.opts.onTournamentRound?.(); } catch (e) { this.log.error?.(`[match ${this.roomCode}] tournament report failed`, e); }
      return;
    }
    if (m.type === 'restored') { this.restored = true; this._resolveRestore?.(true); return; }
    if (m.type === 'send') { try { this.opts.send(m.playerId, m.msg); } catch (e) { this.log.error?.(`[match ${this.roomCode}] send failed`, e); } return; }
    if (m.type === 'broadcast') {
      // ★ 2026-11-22（玩家：规程房的深渊回响存档重启后没有回合数）：
      //   主进程这边 `room.match` 就是本对象，而 persister.matchRef 读的是 `m.round` / `m.phase`
      //   来写房间文档里的 match 描述。以前这里没有 `round`/`phase` 属性 → 规程房的
      //   `doc.match.round` 恒为 null → 重启后（matchLive=false）后台只能显示「—」。
      //   m.public 帧本身是扁平的（{ t, phase, round, ... }，match/match/views.js publicView），
      //   顺手记下来即可，和真正 Match 实例上的字段同口径。
      if (m.msg && m.msg.t === 'm.public') {
        if (Number.isFinite(Number(m.msg.round))) this.round = Number(m.msg.round);
        if (typeof m.msg.phase === 'string') this.phase = m.msg.phase;
      }
      try { this.opts.broadcast(m.msg); } catch (e) { this.log.error?.(`[match ${this.roomCode}] broadcast failed`, e); } return;
    }
    if (m.type === 'end') { this._end(m.summary ?? null); return; }
    if (m.type === 'failed') { this.crash(/** @type {any} */ (this.host).kind === 'version' ? 'version-start' : 'plugin-start', m.error); }
  }

  /**
   * The match is over: the lobby's onEnd. A request still pending keeps waiting for its answer — the match may end inside
   * the very call that asked (the last g.infoReady of a stub, a g.leave): the worker posts 'end', then that call's reply.
   */
  _end(summary) {
    if (this.ended) return;
    this.ended = true;
    try { this.opts.onEnd(summary); } catch (e) { this.log.error?.(`[match ${this.roomCode}] onEnd failed`, e); }
  }

  /** The worker was stopped without a fault (the server stops): pending requests answered, the match over, nobody told. */
  halt() {
    this._settle({ error: ERR.INTERNAL, detail: 'the match host stopped' });
    if (!this.ended && !this.disposed) this._end({ reason: 'host-stopped', cs: this.opts.cs ?? null });
    this.forgotten = true;
  }

  /**
   * The worker stopped (or could not create the match): pending requests answered, the room told, the match over.
   * @param {string} reason 'plugin-crash' | 'plugin-hang' | 'plugin-start' | 'version-crash' | 'version-hang' | 'version-start'
   * @param {string} [detail]
   */
  crash(reason, detail = '') {
    this._resolveRestore?.(false);
    this.forgotten = true; // the worker is gone: nothing more to route (the host already dropped its matches)
    if (this.ended || this.disposed) { this._settle({ error: ERR.INTERNAL, detail: 'the match host stopped' }); return; }
    this._settle({ error: ERR.INTERNAL, detail: 'the match host stopped' });
    try { this.opts.broadcast({ t: 'm.toast', kind: 'error', ...wireMessage(crashMessage(reason)) }); } catch { /* the room may be gone */ }
    this._end({ reason, detail: String(detail || '').slice(0, 300), cs: this.opts.cs ?? null });
  }
}
