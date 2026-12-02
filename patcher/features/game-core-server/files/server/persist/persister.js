// server/persist/persister.js — keeps the lobby document and the local matches' checkpoints in the store, and takes them
// back at startup (docs/DEPLOY.md「断点续玩」). Used by server/index.js startServer for both a single-process server and
// the cluster coordinator (whose matches run on game nodes: their checkpoints are server/persist/node.js's, the lobby
// asks ClusterLobby.restoreRemoteMatch to place them again).
//
//   * every `saveMs` (default 10 s): each local match that may be checkpointed now (snapshot.js canSnapshot) and changed
//     since its last write is written, then the lobby document — only its records that changed (a session's settings
//     are compared by reference: the lobby replaces those frozen values, never mutates them), then its head; checkpoints
//     of matches that are gone are deleted after the document stopped naming them;
//   * at a safe point the match announces (Match._checkpoint: a draft starts, a prep ends) its checkpoint is taken at
//     once — the prep's end is the one a match interrupted during its battle comes back to;
//   * on a graceful shutdown: one last round of everything, then the lobby closes its rooms quietly (no room.closed: the
//     players are coming back);
//   * at startup (restore): sessions and rooms first (synchronously, before the server listens), then each local match
//     from its checkpoint; a match that cannot come back closes its room ('node-restarted', told on resume). A store
//     that is not answering yet (a host boot or a bare start runs its container and this process at once: refused,
//     no reply, still loading its data set) is asked again with a growing pause for up to RESTORE_WAIT_MS — the server
//     does not listen meanwhile; anything else (a refused password, a document that does not decode) is final at once.
//
// Nothing here may disturb a match: a capture that fails keeps the previous checkpoint, a store that is down is skipped
// (and counted), every timer is unref'd.

import { snapshotMatch, restoreMatch, CHECKPOINT_PREP_END } from '../match/snapshot.js';
import { createRngFromState } from '../sim/rng.js';
import { restoreLobby, roomDoc, sessionDoc, soloHoldDoc, LOBBY_DOC_VERSION, SESSION_FIELDS } from './lobbyState.js';
import { TRANSIENT_FAILURES } from './store.js';

/** Default interval between rounds of writes (ms). */
export const SAVE_MS = 10_000;
/** How long the startup read waits for a store that is not answering yet (ms; restore). */
export const RESTORE_WAIT_MS = 60_000;
/** The pause before the startup read's second attempt (ms), doubled after each one up to RESTORE_PAUSE_MAX_MS. */
const RESTORE_PAUSE_MS = 500, RESTORE_PAUSE_MAX_MS = 5000;

/** A startup pause: the timer holds the process, nothing else may yet (unlike every other timer here). */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = (ms) => (ms / 1000).toFixed(1);

const noopLog = { info() {}, warn() {}, error() {}, debug() {} };

/** A local match's checkpoint id: room, match number and seed (a new match of the room never reuses it). */
export const localCheckpointId = (code, matchNo, seed) => `L.${code}.${matchNo}.${(seed >>> 0).toString(36)}`;

export class LobbyPersister {
  /**
   * @param {{ store: import('./store.js').CheckpointStore, registry: import('../net.js').SessionRegistry,
   *   lobby: import('../lobby.js').Lobby, log?: object, saveMs?: number, now?: () => number, restoreWaitMs?: number,
   *   sleep?: (ms: number) => Promise<void> }} opts  `restoreWaitMs` / `sleep` (tests): the startup read's budget and pause
   */
  constructor({ store, registry, lobby, log = noopLog, saveMs = SAVE_MS, now = Date.now, restoreWaitMs = RESTORE_WAIT_MS, sleep = pause }) {
    this.store = store;
    this.registry = registry;
    this.lobby = lobby;
    this.log = log;
    this.now = now;
    this.sleep = sleep;
    this.saveMs = Math.max(1000, Number(saveMs) || SAVE_MS);
    this.restoreWaitMs = Math.max(0, Number(restoreWaitMs ?? RESTORE_WAIT_MS) || 0);
    this.cluster = typeof lobby.remoteMatchRef === 'function';
    /**
     * local matches (`pending`: the write of their last checkpoint)
     * @type {WeakMap<object, { id: string, seed: number, matchNo: number, room: string, json: string | null, pending: Promise<boolean> | null }>}
     */
    this.matches = new WeakMap();
    /** checkpoint ids written by this process and still named by the last lobby document */
    this.written = new Set();
    /** @type {Map<string, any[]>} player id → what its stored session record was made of (sessionKey) */
    this.sessionsStored = new Map();
    /** @type {Map<string, any[]>} room code → what its stored record was made of (roomKey) */
    this.roomsStored = new Map();
    this.timer = null;
    this.busy = null;
    this.closed = false;
    // 「关闭已经开始」：flush 的定时 tick 不再起飞，writeLobby 也不再删记录（见 flush / writeLobby 的说明）
    this.stopping = false;
    /** @type {Set<Promise<boolean>>} 正在写的墓碑（关闭时要等它们落完，见 tombstone / close） */
    this.pendingTombstones = new Set();
    this.counts = { captures: 0, captureSkips: 0, docWrites: 0, docFailures: 0, restoredSessions: 0, restoredRooms: 0,
      restoredMatches: 0, droppedMatches: 0, deleted: 0, tombstones: 0 };
    // every local match the lobby starts offers its safe points here (Lobby.startMatch: opts.onCheckpoint); a cluster
    // lobby rebuilds a lost node's matches from their checkpoints (ClusterLobby.recoverRemote)
    lobby.onCheckpoint = (room, ctx, match, reason) => this.capture(room, match, reason);
    // 版本宿主（规程 / 一期 / 二期 / 插件内容集）里的对局：检查点由 worker 快照、主进程在这里收
    lobby.onHostedCheckpoint = (room, ctx, match, doc, reason) => this.captureHosted(room, match, doc, reason);
    lobby.checkpointsOn = true;
    // ★ 2026-11-09（墓碑）：房间被回收的**那一刻**先留一份副本 —— 必须在 disposeRoom 动手之前，
    //   那时 room.match / seats / 检查点都还完整。等到下一轮 flush 从 goneRooms 里发现它时已经晚了。
    lobby.onRoomDisposing = (room, reason) => { void this.tombstone(room, reason); };
  }

  /** The checkpoint record of a local match (created on first use). */
  record(room, match) {
    let rec = this.matches.get(match);
    if (!rec) {
      // 版本宿主的 Match 只是个 proxy，没有 seed 字段：退回它带过去的 opts.seed
      const rawSeed = Number.isFinite(match?.seed) ? match.seed : Number(match?.opts?.seed);
      const seed = (Number.isFinite(rawSeed) ? rawSeed : 0) >>> 0, matchNo = room.matchCount;
      rec = { id: localCheckpointId(room.code, matchNo, seed), seed, matchNo, room: room.code, json: null, pending: null };
      this.matches.set(match, rec);
    }
    return rec;
  }

  /** A local, vanilla, running match of a room (not a match host's, not a cluster proxy). */
  localMatch(room) {
    const m = room.match;
    if (!m || room.disposed || !room.matchCtx?.live || m.hosted || this.cluster || !(m.players instanceof Map)) return null;
    return m;
  }

  /** A room's match in a match host (another official version / a content plugin set), still live here. */
  hostedMatch(room) {
    const m = room.match;
    if (!m || room.disposed || !room.matchCtx?.live || this.cluster || m.hosted !== true) return null;
    return m;
  }

  /** Take a hosted match's checkpoint (the worker's snapshotMatch result) and queue its write. */
  captureHosted(room, match, doc, reason = 'tick') {
    if (this.closed || this.hostedMatch(room) !== match || !doc) return null;
    return this.capture(room, match, reason, doc);
  }

  /** Take a checkpoint now (a safe point, or the periodic round) and queue its write. `hostedDoc`: from the host. */
  capture(room, match, reason = 'tick', hostedDoc = null) {
    if (this.closed) return null;
    const hosted = hostedDoc != null && this.hostedMatch(room) === match;
    if (!hosted && this.localMatch(room) !== match) return null;
    const doc = hosted ? hostedDoc : snapshotMatch(match);
    if (!doc) { this.counts.captureSkips++; return null; }
    const rec = this.record(room, match);
    const json = JSON.stringify({ v: 1, kind: 'local', room: room.code, matchNo: rec.matchNo, seed: rec.seed, reason, match: doc });
    if (json === rec.json) return rec;
    rec.json = json;
    this.counts.captures++;
    rec.pending = this.store.saveCheckpoint(rec.id, json).then((ok) => { if (ok) this.written.add(rec.id); return ok; });
    return rec;
  }

  /** The lobby document's reference of a room's running match (a local one, or one in a match host). */
  matchRef(room) {
    if (this.cluster) return this.lobby.remoteMatchRef(room);
    const m = this.localMatch(room) || this.hostedMatch(room);
    if (!m) return null;
    const rec = this.matches.get(m);
    // ★ 2026-11-22（玩家：规程房的深渊回响存档重启后没有回合数）：宿主里的对局是 MatchProxy，
    //   它的 `round`/`phase` 由最后一帧 m.public 记下来（match/host/proxy.js）；仍取不到时退回
    //   房间自己的 `liveRound`（lobby.matchBroadcast 维护，且随存档持久化）——
    //   否则这里的 null 会让后台在「重启后 matchLive=false」时显示「—」。
    const mRound = Number(m.round);
    const mPhase = typeof m.phase === 'string' ? m.phase : null;
    const liveRound = Number(room && room.liveRound);
    const round = Number.isFinite(mRound) ? mRound : (Number.isFinite(liveRound) && liveRound > 0 ? liveRound : null);
    return rec && rec.json ? {
      kind: 'local', id: rec.id, seed: rec.seed, matchNo: rec.matchNo,
      round,
      phase: mPhase || (typeof (room && room.livePhase) === 'string' ? room.livePhase : null),
    } : null;
  }

  /** One round of writes (never throws): local checkpoints, the lobby document, then stale checkpoints. */
  async flush(reason = 'tick') {
    // 关闭开始之后，**定时 tick 一律不再跑**（维护者 2026-11-10）。
    // 为什么：定时器每 10 秒触发一次，若它正好在 `lobby.shutdown()` 之前起飞，等它跑到 `writeLobby()` 时
    // 房间已经全部被 dispose、`lobby.rooms` 是空的 —— `goneRooms` 就是「全部房间」，它会把 Redis 里的
    // 存档**整批删掉**。实测（store 延迟 80ms 模拟网络）：`lobby:rooms 1 → 0`。
    // 重启 30 个节点 = 30 次抽奖，而且是最难复现的那种「房间莫名其妙没了」。
    if (reason === 'tick' && this.stopping) return false;
    if (this.busy) { if (reason === 'tick') return false; await this.busy; }
    const run = (async () => {
      const pending = [];
      if (!this.cluster) for (const room of this.lobby.rooms.values()) {
        const m = this.localMatch(room) || this.hostedMatch(room);
        if (!m) continue;
        // a match past its last safe point (a battle) is not captured again, but the write that safe point started (its
        // prep's end) still lands before the document names it and before a shutdown closes the store
        const rec = this.capture(room, m, reason) ?? this.matches.get(m);
        if (rec?.pending) pending.push(rec.pending);
      }
      await Promise.all(pending);
      let named;
      try { named = await this.writeLobby(); }
      catch (e) { named = null; this.log.warn?.(`[persist] lobby document failed (${e.message})`); }
      if (!named) { this.counts.docFailures++; return false; }
      this.counts.docWrites++;
      // checkpoints the document no longer names: their matches ended or their rooms are gone
      for (const id of [...this.written]) {
        if (named.has(id)) continue;
        this.written.delete(id);
        if (reason !== 'shutdown' && await this.store.deleteCheckpoint(id)) this.counts.deleted++;
      }
      return true;
    })();
    this.busy = run;
    try { return await run; } finally { if (this.busy === run) this.busy = null; }
  }

  /** What a session's stored record is made of: a change in any of these (by reference) rewrites it. */
  sessionKey(s) {
    return [s.token, s.name, s.roomCode, s.notice, !!s.connected, s.disconnectedAt, s.resumeWindowMs, !!s.matchHeld, s.skins,
      s.accountId, s.accountTag,
      ...SESSION_FIELDS.map((k) => s[k])];
  }

  /** What a room's stored record is made of (scalars and references; the match's by identity): a change rewrites it. */
  roomKey(room) {
    const key = [room.hostId, room.mode, room.difficulty, room.aiPicksLast, room.experimental, room.source, room.ownerKey, room.ownerKeys,
      room.matchKey, room.matchKeys, room.matchCount, room.createdAt, room.disposed, room.match, room.liveRound, room.livePhase, room.spectators.length,
      // ★ 2026-11-02：这两个必须进 key。lobbyState.roomDoc 靠它们决定写不写 listed / matchmaking，
      //   而写不写由「key 变了才重写」控制 —— 不放进来，房主点「公开同盟」之后 Redis 里的文档
      //   永远不会更新，匹配器就永远看不到这间房（跨节点公开同盟列表一直是空的，实测复现）。
      room.listed, room.matchmaking];
    // ★ 2026-11-08：「深渊回响」单人房的 24 小时保存标记（lobbyState.soloHoldDoc）也要进 key。
    //   `roomDoc` 里的座位字段不含「谁在线」（`connected` 在 SEAT_FIELDS 里，但 roomKey 不比较它），
    //   所以玩家关掉页面时房间文档本来**不会重写** —— 不把标记算进 key，控制台就永远看不到
    //   「已保存 · 剩 N 小时」，直到别的原因让这间房重写一次为止。
    {
      const hold = soloHoldDoc(room, (id) => this.registry.byId(id));
      key.push(hold ? hold.since : null, hold ? hold.until : null);
    }
    for (const s of room.spectators) key.push(s.playerId, s.name, s.owner);
    for (const s of room.seats) {
      if (!s) { key.push(null); continue; }
      key.push(s.playerId, s.name, s.isBot, s.ready, s.left, s.band, s.revivalVote, s.owner, s.skins, s.card, s.loadout, s.ops, s.notOwned,
        s.diy, s.loadoutCs, s.notOwnedCs, s.diyCs);
    }
    if (room.match) key.push(this.cluster ? this.lobby.remoteMatchKey(room) : this.matches.get(room.match)?.json != null, room.match.round, room.match.phase);
    return key;
  }

  /**
   * The lobby document's changed records, its removed ones, then its head. @returns {Promise<Set<string> | null>} the local
   * checkpoint ids it names, null when the store refused a write (everything not confirmed is written again next time)
   */
  async writeLobby() {
    const sessionOf = (id) => this.registry.byId(id);
    const rooms = [], roomCodes = new Set(), named = new Set(), roomKeys = new Map();
    const same = (a, b) => !!a && a.length === b.length && a.every((v, i) => v === b[i]);
    for (const room of this.lobby.rooms.values()) {
      const key = this.roomKey(room), prev = this.roomsStored.get(room.code);
      const local = !this.cluster && room.match ? this.matchRef(room) : null;
      if (same(prev, key)) {
        roomCodes.add(room.code);
        if (local) named.add(local.id);
        continue;
      }
      const doc = roomDoc(room, (r) => this.matchRef(r), sessionOf);
      if (!doc) continue;
      roomCodes.add(room.code);
      roomKeys.set(room.code, key);
      if (doc.match?.kind === 'local') named.add(doc.match.id);
      rooms.push([room.code, JSON.stringify(doc)]);
    }
    const sessions = [], keys = new Map();
    for (const s of this.registry.all()) {
      if (!s.roomCode || !roomCodes.has(s.roomCode)) continue;
      const key = this.sessionKey(s), prev = this.sessionsStored.get(s.playerId);
      keys.set(s.playerId, key);
      if (!prev || prev.length !== key.length || prev.some((v, i) => v !== key[i])) sessions.push([s.playerId, JSON.stringify(sessionDoc(s))]);
    }
    // 关闭开始后**不删任何记录**（维护者 2026-11-10）：这一刻 `lobby.rooms` 可能已经被 `lobby.shutdown()`
    // 清空，于是「文档不再提到的房间」就是「全部房间」—— 那是在删活人的存档，不是在清陈旧数据。
    // 宁可留一条陈旧记录让 `sweepOldRooms` 按 TTL 清掉（它本来就管这个），也不能在关闭窗口里删。
    const goneRooms = this.stopping ? [] : [...this.roomsStored.keys()].filter((code) => !roomCodes.has(code));
    const goneSessions = this.stopping ? [] : [...this.sessionsStored.keys()].filter((id) => !keys.has(id));
    // 墓碑在 disposeRoom 的那一刻就写好了（lobby.onRoomDisposing）—— 这里只剩删文档 / 检查点。
    // 之所以不在这里补写：房间这会儿已经被清空并从 lobby.rooms 删掉，写出来是空壳（第一次实现踩到过）。
    // the records first, the head last: a head always comes after the records it describes
    // a refused write: nothing of this round is known to be stored — every record is written (or deleted) again next time
    const unsure = (stored, attempted) => { for (const k of [...stored.keys(), ...attempted.map(([k]) => k)]) stored.set(k, []); };
    if (!await this.store.hashUpdate('lobby:sessions', sessions, goneSessions)) { unsure(this.sessionsStored, sessions); return null; }
    for (const id of goneSessions) this.sessionsStored.delete(id);
    for (const [id] of sessions) this.sessionsStored.set(id, keys.get(id));
    if (!await this.store.hashUpdate('lobby:rooms', rooms, goneRooms)) { unsure(this.roomsStored, rooms); return null; }
    for (const code of goneRooms) this.roomsStored.delete(code);
    for (const [code] of rooms) this.roomsStored.set(code, roomKeys.get(code));
    if (!await this.store.saveLobby({ v: LOBBY_DOC_VERSION, kind: this.cluster ? 'cluster' : 'local', savedAt: this.now(),
      sessions: this.sessionsStored.size, rooms: this.roomsStored.size })) return null;
    return named;
  }

  /**
   * 给一个即将被删掉的房间写墓碑：那一刻的房间文档 + 对局检查点（有就带）。
   *
   * ⚠ 必须在 `disposeRoom` **动手之前**调用（`lobby.onRoomDisposing` 钩子）：那一刻 `room.match`、
   * `room.seats`、检查点都还完整。等到下一轮 flush 从 `goneRooms` 里发现它时，房间已经被清空、
   * 也从 `lobby.rooms` 里删掉了，写出来的墓碑只剩时间与原因 —— 救不回来（这个坑第一次实现时踩到了）。
   *
   * 读回来用 `store.loadTombstone(code)`；运维脚本 `tools/restore-room.mjs` 会把它写回
   * `lobby:rooms` / `cp:<id>`，节点下次重启就能照常恢复（`restoreLobby` 现成的路径）。
   * @param {any} room 即将被回收的房间（还没被 disposeRoom 清空）
   * @param {string} [reason] 回收原因
   */
  async tombstone(room, reason) {
    const code = room && typeof room.code === 'string' ? room.code : null;
    if (!code) return false;
    // 记下这笔写入：关闭时 `lobby.shutdown()` 会同步地一口气回收所有房间（fire-and-forget 的墓碑），
    // `close()` 要等它们落完再关 store，否则最后一批墓碑会被掐断（维护者 2026-11-10）。
    const pending = this._tombstone(room, reason).catch(() => false);
    this.pendingTombstones.add(pending);
    try { return await pending; } finally { this.pendingTombstones.delete(pending); }
  }

  /** `tombstone` 的本体（外面只负责跟踪在飞的写入）。 */
  async _tombstone(room, reason) {
    const code = room.code;
    const why = typeof reason === 'string' ? reason : (typeof room.disposeReason === 'string' ? room.disposeReason : null);
    /** 房间文档：拿不到就写一张只有时间与原因的（至少能看出「这里曾经有间房」） */
    let doc;
    try { doc = roomDoc(room, (r) => this.matchRef(r), (id) => this.registry.byId(id)); } catch { doc = null; }
    let checkpoint = null;
    const m = room.match;
    if (m && !room.disposed) {
      try {
        const rec = this.matches.get(m) || null;
        if (rec && rec.json) checkpoint = { id: rec.id, json: rec.json };
        else {
          // 没有现成的就现抓一份（房间正在被回收，这是最后一次机会）
          const snap = snapshotMatch(m);
          if (snap) {
            const seed = m.seed >>> 0, matchNo = room.matchCount;
            const id = localCheckpointId(code, matchNo, seed);
            checkpoint = { id, json: JSON.stringify({ v: 1, kind: 'local', room: code, matchNo, seed, reason: 'tombstone', match: snap }) };
          }
        }
      } catch { checkpoint = null; }
    }
    const ok = await this.store.saveTombstone(code, {
      v: 1, code, at: this.now(), kind: this.cluster ? 'cluster' : 'local',
      reason: why, room: doc, checkpoint,
    });
    if (ok) this.counts.tombstones = (this.counts.tombstones || 0) + 1;
    this.log.info?.(`[persist] ${code} tombstone ${ok ? 'written' : 'FAILED'}${checkpoint ? ' (with checkpoint)' : ''}`);
    return ok;
  }

  /** The stored lobby document (head + records), or { ok: false, error } when the store did not answer (store.js get). */
  async readLobby() {
    const head = await this.store.loadLobby();
    if (!head.ok || !head.value) return head;
    const [sessions, rooms] = await Promise.all([this.store.hashRead('lobby:sessions'), this.store.hashRead('lobby:rooms')]);
    if (!sessions.ok || !rooms.ok) return { ok: false, value: null, error: (sessions.ok ? rooms : sessions).error };
    return { ok: true, value: { ...head.value, sessions: [...sessions.value.values()], rooms: [...rooms.value.values()] } };
  }

  /**
   * The startup read (restore; see the header): readLobby again after a pause (0.5 s, doubling to 5 s) while the store
   * fails TRANSIENT_FAILURES, until `restoreWaitMs` would be over. Each retry and the outcome are logged.
   */
  async readLobbyAtStartup() {
    const t0 = this.now();
    let wait = RESTORE_PAUSE_MS;
    for (let attempt = 1; ; attempt++) { // loop-cap: every pass waits `wait` (>= 0.5 s) of the bounded restoreWaitMs, or returns
      const loaded = await this.readLobby();
      const spent = this.now() - t0;
      if (loaded.ok) {
        if (attempt > 1) this.log.info?.(`[persist] the store answered at startup (attempt ${attempt}, ${seconds(spent)} s)`);
        if (loaded.value) this.log.info?.(`[persist] saved lobby read: ${loaded.value.rooms.length} room(s), ${loaded.value.sessions.length} session(s) in ${seconds(this.now() - t0)} s`);
        return loaded;
      }
      if (!TRANSIENT_FAILURES.has(loaded.error)) {
        this.log.warn?.(`[persist] the saved lobby could not be read at startup (${loaded.error || 'error'}): nothing restored`);
        return loaded;
      }
      if (this.closed || spent + wait > this.restoreWaitMs) {
        this.log.warn?.(`[persist] the store did not answer at startup (${loaded.error}, ${attempt} attempt(s) in ${seconds(spent)} s): nothing restored`);
        return loaded;
      }
      this.log.warn?.(`[persist] the store is not answering at startup (${loaded.error}): attempt ${attempt + 1} in ${seconds(wait)} s`);
      await this.sleep(wait);
      wait = Math.min(RESTORE_PAUSE_MAX_MS, wait * 2);
    }
  }

  start() {
    if (this.timer || this.closed) return this;
    this.timer = setInterval(() => { this.flush('tick').catch(() => {}); }, this.saveMs);
    this.timer.unref?.();
    return this;
  }

  /**
   * Take the lobby and the local matches back (startServer, before listening). Sessions and rooms synchronously, then
   * every local match from its checkpoint; in the cluster the lobby places each remote match again in the background.
   * The lobby's read waits for a store that is not answering yet (readLobbyAtStartup), at most restoreWaitMs.
   */
  async restore() {
    const loaded = await this.readLobbyAtStartup();
    if (!loaded.ok) return { ok: false, reason: TRANSIENT_FAILURES.has(loaded.error) ? 'unavailable' : 'unreadable' };
    if (!loaded.value) { this.log.info?.('[persist] no saved lobby: a fresh start'); return { ok: true, sessions: 0, rooms: 0, matches: 0 }; }
    const doc = loaded.value;
    if (doc.kind !== (this.cluster ? 'cluster' : 'local')) {
      this.log.warn?.(`[persist] the saved lobby belongs to a ${doc.kind} server: nothing restored`);
      return { ok: false, reason: 'kind' };
    }
    // every stored record is rewritten (restored) or deleted (not restored) by the first round
    for (const r of doc.sessions) if (typeof r?.playerId === 'string') this.sessionsStored.set(r.playerId, []);
    for (const r of doc.rooms) if (typeof r?.code === 'string') this.roomsStored.set(r.code, []);
    // ★ 2026-11-29：读档全程冻结「空房就解散」（见 lobby.disposeRoom / releaseRestoredRooms）。
    //   restoreLobby 会在恢复前先把房间放进 restoreHold；这里再兜一层 —— 读档途中新增的房间
    //   （例如恢复某个对局时顺手建出来的）同样受保护，直到下面 release 为止。
    try { this.lobby.markRestoreStart?.(); } catch { /* 老版本 Lobby 没有这两个方法 */ }
    const result = restoreLobby({ doc, registry: this.registry, lobby: this.lobby, now: this.now(), log: this.log });
    if (!result.ok) {
      try { this.lobby.releaseRestoredRooms?.({ log: this.log }); } catch { /* ignore */ }
      this.log.warn?.(`[persist] saved lobby not restored (${result.reason})`);
      return result;
    }
    this.counts.restoredSessions += result.sessions;
    this.counts.restoredRooms += result.rooms;
    let matches = 0;
    for (const { room, ref, departed } of result.matches) {
      // ★ 2026-11-02：本地模式也要**真的恢复**对局（断点续玩）。
      //
      //   以前这里是无条件 abortRestoredMatch(room)，注释理由是「A process restart must not
      //   silently resume a match」—— 于是每个节点一重启，正在打的对局就被丢掉，玩家只看到
      //   「服务器重启导致对局中断，同盟已返回等待室」，点按钮回同盟，没法继续。
      //   而 restoreLocal() 早就写好了（下面这个方法），却**从来没有被调用过**：
      //   它按 startMatch(room, key, keys, { restore }) 调用，而 lobby.startMatch 当时只收
      //   2 个参数 —— 是死代码。两边一起修好之后才真正能续玩。
      //
      //   恢复失败（检查点缺失/版本不符/跨房间）仍然退回 abortRestoredMatch，
      //   所以行为是「能恢复就恢复，不能恢复就照旧回同盟」，不会卡住。
      let ok = false;
      try {
        ok = this.cluster ? this.lobby.restoreRemoteMatch(room, ref, departed)
          : await this.restoreLocal(room, ref, departed);
      } catch (e) {
        this.log.warn?.(`[persist] ${room.code}: match not restored (${e.message})`);
        ok = false;
      }
      if (ok) { matches++; continue; }
      // 恢复不了：保留同盟房间、退回等待状态（客户端显示 返回同盟），和以前一样
      this.counts.droppedMatches++;
      if (this.cluster) {
        if (!room.disposed) this.lobby.disposeRoom(room, 'node-restarted');
      } else {
        this.abortRestoredMatch(room);
      }
    }
    if (!this.cluster) this.counts.restoredMatches += matches;
    // ★ 2026-11-29：读档结束才解除冻结 —— 这时候重连窗口、宽限期、对局都挂好了，
    //   「空房 / 过了 24 小时」的判据才是准的（见 lobby.releaseRestoredRooms）。
    try {
      const released = this.lobby.releaseRestoredRooms?.({ log: this.log }) || [];
      if (released.length) this.log.info?.(`[persist] ${released.length} restored room(s) were empty at the end of the restore: ${released.join(',')}`);
    } catch (e) { this.log.warn?.(`[persist] releaseRestoredRooms failed: ${e.message}`); }
    this.log.info?.(`[persist] restored ${result.sessions} session(s) (${result.expired} expired), ${result.rooms} room(s), ${matches} match(es)${this.cluster ? ' being placed' : ''}`);
    return { ...result, matches };
  }

  /** Keep a restored alliance room but drop its interrupted match (restart → 返回同盟). */
  abortRestoredMatch(room) {
    // ★ 2026-11-25（玩家：深潜卡死/重启后排行榜没有记录）：恢复失败的深潜局也要把「打到第几层」留下来。
    //   必须在 liveRound 被清零**之前**调用 —— 那是这条 fallback 成绩的唯一来源。
    try { this.lobby.recordAbortedEchoRun?.(room, 'restart-abort'); } catch { /* 记不上不影响恢复流程 */ }
    room.match = null;
    room.matchKey = null;
    room.matchKeys = null;
    room.liveRound = 0;
    room.livePhase = null;
    for (const seat of room.seats || []) {
      if (seat && !seat.isBot) seat.ready = false;
    }
    try { this.lobby.persistFlush?.('restart-abort'); } catch { /* ignore */ }
    this.log.info?.(`[persist] ${room.code}: match aborted on restart; room kept for 返回同盟`);
  }

  /** A local match back from its checkpoint into its restored room. @returns {Promise<boolean>} */
  async restoreLocal(room, ref, departed) {
    if (ref?.kind !== 'local' || typeof ref.id !== 'string') return false;
    const loaded = await this.store.loadCheckpoint(ref.id);
    const cp = loaded.value;
    if (!cp || cp.kind !== 'local' || cp.room !== room.code || !cp.match || (cp.seed >>> 0) !== (ref.seed >>> 0) || cp.matchNo !== ref.matchNo) {
      this.log.warn?.(`[persist] ${room.code}: checkpoint ${loaded.ok ? 'missing or foreign' : 'unreadable'}`);
      return false;
    }
    const doc = cp.match;
    // ★ 2026-12-01（维护者：「确保之后不会发生这样的错误」）：
    //   回填必须放在**恢复尝试之前**，而不是恢复成功之后。
    //   理由：`abortRestoredMatch` 会先调 `recordAbortedEchoRun`（排行榜那条「到此为止」的记录），
    //   而 `_recordEchoBoard` 在「对局已经没了」的时候正是退回用 `room.liveRound` 当深度。
    //   以前回填写在成功分支里，恢复一失败 liveRound 还是 0 → 玩家打到的层数**一条记录都留不下**。
    //   现在先按检查点填上：恢复成功它是正确回合，恢复失败它就是「最后一层」的凭证。
    {
      const cpRound = Number(doc.round);
      if (Number.isSafeInteger(cpRound) && cpRound >= 0) room.liveRound = cpRound;
      if (typeof doc.phase === 'string' && doc.phase) room.livePhase = doc.phase;
    }
    let refused = false;
    // 版本宿主（规程 / 一期 / 二期 / 内容集）：Match 在 worker 里，主进程拿不到本体 ——
    // 存档随 create 一起送过去，由宿主 restoreMatch；这里等它回 'restored'。
    const hosted = this.lobby.matchIsHosted?.(room) === true;
    const result = this.lobby.startMatch(room, room.matchKey, room.matchKeys, { restore: {
      seed: cp.seed, matchNo: cp.matchNo, seats: doc.seats, spectators: room.spectators.map((s) => s.playerId),
      ...(hosted ? { hostedDoc: doc, replay: cp.reason === CHECKPOINT_PREP_END } : {}),
      apply: (match) => {
        if (hosted) return;
        if (!restoreMatch(match, doc, { createRngFromState, log: this.log, replay: cp.reason === CHECKPOINT_PREP_END })) {
          refused = true; throw new Error('checkpoint refused');
        }
      },
    } });
    if (result?.error || refused || !room.match) return false;
    if (hosted) {
      const ok = await (room.match.restoreDone ?? Promise.resolve(false));
      if (!ok) { this.log.warn?.(`[persist] ${room.code}: the match host refused the checkpoint`); return false; }
    }
    const rec = this.record(room, room.match);
    /**
     * ★ 2026-12-01（接着上面的「回合数」问题查出来的**更严重**的一处）：
     *   这里以前是 `rec.json = null`。`matchRef()` 的判据正是 `rec && rec.json`，而
     *   `writeLobby()` 靠 `matchRef()` 决定「这份文档还认不认这个检查点」（`named`）：
     *
     *     · `rec.json` 为 null → `matchRef` 返回 null → 文档里没有 `match`；
     *     · 文档不再提到这个检查点 → `flush()` 末尾把它**删掉**（`store.deleteCheckpoint`）。
     *
     *   于是「恢复成功」的下一步就是「把刚用来恢复的那个检查点删了」。只要本进程还没抓到
     *   新检查点（版本宿主对局由 worker 回传，`captures` 可能长时间为 0），这份存档就只剩
     *   worker 内存里那一份 —— **再重启一次就真的没了**。
     *   （MMKN 实测：`sp:n11:cp:*` 已经是空的，而 `matches` 还是 1。）
     *
     *   现在保留刚读到的检查点内容：文档继续认它（不会被删），tombstone 也还能拿到最后一次
     *   真实状态。下一次真的 capture 会用新快照覆盖 `rec.json`，不会一直用旧的。
     */
    rec.json = typeof cp === 'object' && cp ? JSON.stringify(cp) : null;
    this.written.add(rec.id);
    // ★ 2026-12-01（维护者：房间 MMKN 所在节点重启后「控制台显示准备中状态，回合数没有了」，
    //   紧接着问「不能直接重启后显示对应的回合数吗」）：
    //   **能，而且应该。** 检查点文档顶层就带着 `round` / `phase`（snapshot.js
    //   `{ phase: m.phase, round: m.round, match, pools, rng, players }`），恢复完成这一刻
    //   它就是权威的「打到第几回合」。
    //
    //   `room.liveRound` / `livePhase` 的回填在**上面、恢复尝试之前**就已经做了（见那段注释），
    //   这里不再重复 —— 成功与失败两条路都用同一个来源，不会出现两套数字。
    //
    //   为什么不能只在成功分支填：`liveRound` 只由 `lobby.matchBroadcast` 收到 `m.public` 时才更新，
    //   而恢复后到第一帧广播之间可能很久（玩家离线、对局静默）。这段时间文档是
    //   `matchLive: true / liveRound: 0` —— 控制台显示「准备中」却没有回合数，正是玩家看到的。
    //   对局真的不能恢复时走 `abortRestoredMatch`，那里记完成绩后会把两者清回 0。
    // departed seats (also those whose players did not come back) leave the restored match now — once
    for (const id of departed) if (!room.match.players.get(id)?.left) this.lobby.callMatch(room, 'onLeave', id);
    return true;
  }

  /**
   * Stop the timer and write everything one last time; the lobby then closes its rooms without telling anybody.
   *
   * ⚠ 调用顺序（维护者 2026-11-10）：**必须先于 `lobby.shutdown()`**。这一刻房间还在 `lobby.rooms` 里，
   * 最后一轮落盘能把它们完整写下；等房间被 dispose 之后再 flush，`goneRooms` 就是「全部房间」。
   * `stopping` 在第一时间置位，所以在飞的那轮 tick 也不会删东西。
   */
  async shutdown() {
    if (this.closed) return false;
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = null;
    let ok;
    try { await this.busy; } catch { /* 在飞的那轮无论成败都不影响下面这轮 */ }
    try { ok = await this.flush('shutdown'); } catch { ok = false; }
    this.closed = true;
    if (ok) this.lobby.closingQuietly = true;
    return ok;
  }

  snapshot() {
    return { enabled: true, saveMs: this.saveMs, ...this.counts, ...(this.cluster ? { remote: { ...this.lobby.restoreStats } } : {}),
      store: this.store.snapshot() };
  }

  async close() {
    // 关闭从这里开始：定时 tick 不再起飞（`shutdown()` 已经置过位时保持原样）
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = null;
    // 先把在飞的墓碑等完（`lobby.shutdown()` 是 fire-and-forget 地一次回收所有房间，
    // 不等的话 store 一关，最后一批墓碑就被掐断了 —— 那正是「删除前的最后一份副本」）
    if (this.pendingTombstones.size) {
      try { await Promise.allSettled([...this.pendingTombstones]); } catch { /* 尽力而为 */ }
    }
    this.closed = true;
    if (this.lobby.onCheckpoint) this.lobby.onCheckpoint = null;
    this.lobby.checkpointsOn = false;
  }
}
