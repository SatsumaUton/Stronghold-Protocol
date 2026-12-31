// server/persist/lobbyState.js — the lobby document (docs/DEPLOY.md「断点续玩」): what a single-process server or the
// cluster coordinator needs to take its players back after a restart.
//
// WHAT IS SAVED
//   * sessions that are in a room (in its lobby, its match or watching it): playerId, the secret reconnect token, the
//     name, the room, the checked loadout / 潜能 练度 / not-owned / 自选 / skins / card, the pending notice, the
//     reconnect window. A client that comes back with its token after the restart is the same player in the same seat.
//     A session outside any room is not saved: its client simply gets a fresh identity (nothing is lost).
//   * rooms: code, mode, difficulty, options, host, seats (humans and AI), spectators, the per-network keys, the match
//     counter — and the running match's reference: a local match's checkpoint id (`local`), or a cluster match's
//     assignment (`remote`: node, epochs and its assignment DTO — the game node keeps the checkpoint itself).
//
// WHAT IS NOT
//   * sockets (every client reconnects with its token — that is the point), the matchmaking queue and open offers
//     (players queue again), a lobby countdown, rooms with gameplay plugins (their content sets are not restorable),
//     the replay of a finished match.
//
// ON RESTORE every session is offline; one that was online when the document was written was cut off by the restart, so
// its reconnect window starts now, an offline one keeps its own (expired ones are dropped). A seat whose session did not
// survive is freed (lobby) or departs (a running match: onLeave once the match is back). A room left without a human
// is dropped. Lobby rooms get the usual lobby grace for their absent players.

import { Session } from '../net.js';
// SOLO_RECONNECT_FALLBACK_SEC：单人房「24 小时保存」的兜底时长（官方 singleReconnectTime 缺失时用它）。
// 这里已经 import 了 Room，同一个模块再多取一个常量不会新增依赖边。
import { Room } from '../lobby.js';
import { savedRunHoldOf, soloHoldOf, seatAbandoned } from '../soloHold.js';
import { experimentalOptions, isExperimental } from '../../shared/experimental.js';
import { DIFFICULTIES, ROOM_CODE_LEN } from '../../shared/constants.js';

/** Document layout version; another version is not restored (logged). Raise it when the shape below changes. */
export const LOBBY_DOC_VERSION = 1;

/**
 * 重启后普通房的会话最多还能恢复多久（旧规则：防止陈旧断线长期挂着）。
 * 单人房 / 单人深潜不走这条上限 —— 它们本来就该拿到 24 小时（见 `soloLikeRoomDoc`）。
 */
export const RESTORED_WINDOW_CAP_MS = 30 * 60 * 1000;

/** 单人房 / 单人深潜重启后能恢复的上限：官方 `singleReconnectTime` = 24 小时。 */
export const SOLO_HOLD_CEILING_MS = 24 * 3600 * 1000;

const ROOM_RE = new RegExp(`^[A-Z]{${ROOM_CODE_LEN}}$`);
const ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/;
const TOKEN_RE = /^[0-9a-f]{32}$/;
const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (v == null ? null : structuredClone(v));
/** A session's settings (the lobby replaces these frozen values, never mutates them: a reference compare finds a change). */
export const SESSION_FIELDS = Object.freeze(['loadout', 'ops', 'notOwned', 'diy', 'card', 'loadoutCs', 'notOwnedCs', 'diyCs']);
const SEAT_FIELDS = ['seat', 'playerId', 'name', 'isBot', 'ready', 'left', 'connected', 'loadout', 'revivalVote', 'ops', 'notOwned', 'diy', 'card',
  'owner', 'loadoutCs', 'notOwnedCs', 'diyCs', 'band', 'accountId', 'tag',
  // 管理员/服主标记：控制台房间列表据此把「玩家」显示成「管理员」。
  // 必须一起存进 Redis，否则 matchmaker 从 Redis 读房间时看不到这个字段。
  'admin',
  // 游客标记：游客不能当选房主（lobby.js migrateHost），也要让控制台区分「游客」。
  'guest',
  // 离场原因（2026-11-29，维护者：「被踢」和「离线」不要用同一个状态显示）：
  // `left` 只说明座位永久离场了，看不出为什么。原因写在 seat.leftReason（lobby.removeMember 的 opts.reason），
  // 跟着座位一起进 Redis —— matchmaker roomInfo() / 控制台据此显示「已离场 · 挂机移出」。
  // 取值见下面 LEFT_REASONS（未知时整条不写，存档与以前逐字节一致）。
  'leftReason'];

/** 座位永久离场的原因（room.state / Redis / 控制台同一套词）。 */
export const LEFT_REASONS = Object.freeze(['afk', 'kicked', 'left', 'expired', 'timeout', 'switch']);

/**
 * 这些回收原因是**有人明确要删**，墓碑自动救援不能把它们翻回来（维护者 2026-12-03）：
 *   * `admin-closed` —— 管理后台/接口关房，是维护者的决定；
 *   * `replaced`     —— 同一账号已经建了新房（`oneRoomPerAccount` 收掉旧房），救回来等于凭空多一间；
 *   * `switched`     —— 玩家自己换房/离开，旧房他不要了。
 * 其余（`empty` / `expired` / `node-restarted` / `shutdown` …）都是系统回收，才允许墓碑救援。
 * 注意 `expired` 在这里**不算**明确删除：窗口到期是系统判断，而救援的判据已经要求
 * `room.soloHold.until > now` —— 窗口真的过了就救不回来，窗口还在就说明这是误判。
 */
export const INTENTIONAL_DISPOSALS = Object.freeze(new Set(['admin-closed', 'replaced', 'switched']));

/** A room the document can carry: not disposed, no gameplay plugins. */
export function persistableRoom(room) {
  return !!room && !room.disposed && !room.modded;
}

/**
 * 「深渊回响」单人房正被**24 小时保存**着（维护者 2026-11-08：控制台 / 后台要能一眼看出来）。
 *
 * 判据（与 `Lobby.soloLikeRun` + `Lobby.soloResumeWindowMs` 同一条链路）：
 *   * `variant === 'deepecho'`，而且这一局真的开着（`room.match`）；
 *   * 房间里**只有 1 个真人**（AI 座位不算人）；
 *   * 这个人**不在线** —— 关掉页面 / 掉线 / 换设备，总之没有人在玩；
 *   * 他的会话还挂着 `resumeWindowMs`（单人房 = 官方 `singleReconnectTime` 24 小时）。
 *
 * 于是 `since` = 他断线的时刻，`until` = 窗口到期时刻（到点 onExpire 释放座位、对局以 abandoned 结束）。
 * 这些字段只进房间文档（Redis → matchmaker → `content/rooms.json`），**不参与任何玩法判定**。
 *
 * 为什么放在房间文档里而不是让界面去猜：界面拿到的只有 `rooms.json`，它既没有会话表也没有
 * 「谁在什么时候断的线」；`roomDoc` 这里正好有 `sessionOf`，是唯一算得准的地方。
 *
 * @param {any} room @param {((playerId: string) => any) | null | undefined} sessionOf
 * @returns {{ since: number, until: number, windowMs: number, name: string, playerId: string } | null}
 */
export function soloHoldDoc(room, sessionOf) {
  // ★ 2026-11-30：`soloHoldOf` 要求 `room.match` 活着，而**一局打完**之后 match 就被置空了 ——
  //   于是房间文档里的 soloHold 会凭空消失，控制台和 /api/account/room 都以为「没有存档」。
  //   现在退回 `savedRunHoldOf`（同一条窗口判据，但不要求 match），两种阶段都能算出窗口。
  const hold = soloHoldOf(room, sessionOf) || savedRunHoldOf(room);
  if (!hold) return null;
  // ★ 2026-12-06（维护者：已保存房间重启后「回合数」没了）：对局**已经结束**的保存房没有活着的
  //   `liveRound`，但「上一局打到第几回合」在 `lastSummary.roundsPassed` 里；把它写进 soloHold，
  //   后台/房间列表在 `liveRound` + 检查点都没有时回退显示。活着的对局仍以 `room.liveRound` 为准。
  // ★ 2026-12-12（MACS/CYYU/GJEW/BURZ：重启后回合数被抹掉）：`lastSummary` 不持久化，fallback 恢复后
  //   为 null；旧写法下一次 flush 就用 0 覆盖 `soloHold.round`。现在额外保留 `room.savedRound`
  //   （restoreLobby 从文档的 soloHold.round 回填），并且深潜的 summary 用 `echoRound` 兜底。
  const summaryRound = Number(room.lastSummary && (room.lastSummary.echoRound ?? room.lastSummary.roundsPassed)) || 0;
  const savedRound = Math.max(0, Math.floor(
    Number(room.liveRound) || summaryRound || Number(room.savedRound) || 0));
  if (savedRound > 0) room.savedRound = savedRound;
  // leftMs 是**给页面用的**（room.state.soloHold），文档里只存不随时间变化的那几个字段
  return {
    since: hold.since, until: hold.until, windowMs: hold.windowMs, name: hold.name, playerId: hold.playerId,
    ...(savedRound > 0 ? { round: savedRound } : {}),
  };
}

/**
 * One room's record, or null when it is not saved (persistableRoom; a running match without a reference cannot come
 * back, and neither can its room). A human seat's settings that are its session's very values are not repeated: `$same`
 * names them and the restore takes them from the session.
 * @param {Room} room @param {(room: Room) => object | null | undefined} matchRef
 * @param {(playerId: string) => any} sessionOf
 */
export function roomDoc(room, matchRef, sessionOf) {
  if (!persistableRoom(room)) return null;
  let match = null;
  if (room.match) {
    match = matchRef(room) || null;
    if (!match) { /* 拿不到对局快照也保存房间 */ }
  }
  const seat = (s) => {
    if (!s) return null;
    const session = s.isBot ? null : sessionOf(s.playerId);
    const same = session ? SESSION_FIELDS.filter((k) => k !== 'card' && s[k] != null && s[k] === session[k]) : [];
    const out = {};
    for (const k of SEAT_FIELDS) if (s[k] !== undefined && !same.includes(k)) out[k] = s[k];
    if (!s.isBot) out.skins = s.skins;
    if (same.length) out.$same = same;
    // 赛事房：`connected` 必须**实体写进文档**，不能只放在 $same 里。
    // 跨节点房间列表（matchmaker/openRooms.cjs）读的是房间文档，不展开 $same；
    // 后台「开始游戏」按钮要据此判断「已准备但掉线」的座位，否则会把离线玩家算成已准备。
    if (room.variant === 'tournament' && !s.isBot) out.connected = s.connected !== false;
    return out;
  };
  const soloHold = soloHoldDoc(room, sessionOf);
  return {
    code: room.code, mode: room.mode, difficulty: room.difficulty, aiPicksLast: !!room.aiPicksLast, hostId: room.hostId,
    // 房间容量必须单独存一份：匹配端 roomInfo() 读的是 doc.capacity，
    // 以前这里只有 experimental（里面虽有 playerCapacity，但 matchmaker 不认这个字段），
    // 于是所有房间在匹配池里都被当成默认 4 人 —— 5–20 人房会混进 4 人局一起被配走。
    capacity: room.capacity,
    // 房间的游戏版本（第二期下半 / 第二期上半 / 第一期…）也必须单独存一份：
    // matchmaker 的 roomInfo() 读的是 doc.version，用来按版本隔离匹配池。
    // 以前这里没有 version，matchmaker 读不到就退回客户端上报值 —— 而客户端在
    // 排队时并不总会带上，于是不同版本的房间会被配进同一局。
    version: room.version,
    // 公开同盟（room.setListed）/ 多人匹配（room.matchmaking）：跨节点的房间列表要靠这两个字段判定，
    // 而 matchmaker 是从 Redis 读房间的 —— 不存这里，别的节点就永远看不到「这间房在等人」。
    // 为 false 时整条省掉，默认房间的存档与以前逐字节一致。
    ...(room.listed === true ? { listed: true } : {}),
    ...(room.matchmaking === true ? { matchmaking: true } : {}),
    // 「深渊回响」/ 赛事房: 只为这些模式写键，普通房间的存档与以前逐字节一致
    ...(room.variant ? { variant: room.variant } : {}),
    // 赛事房：队伍名字进房间文档，matchmaker 的跨节点公开列表直接显示（`roomInfo` / `pickOpenRoom`）。
    ...(room.variant === 'tournament' ? {
      teamId: room.tournamentTeamId,
      teamName: (() => {
        try { return room.lobby?.tournamentTeamById?.(room.tournamentTeamId)?.name || room.tournamentTeamName || ''; }
        catch { return room.tournamentTeamName || ''; }
      })(),
      // 本房禁用策略：对局中途后台改配置不追溯，读档后仍用开局那一份。
      bannedBands: Array.isArray(room.tournamentBannedBands) ? room.tournamentBannedBands : [],
      // 统一随机种子也是房间级快照：读档后房间页 / 下一局都用同一份。
      unifiedSeed: room.tournamentUnifiedSeed === true,
      seed: room.tournamentSeed != null ? room.tournamentSeed >>> 0 : null,
      rulesHash: typeof room.tournamentRulesHash === 'string' ? room.tournamentRulesHash : '',
      spectatorDelayPolicy: room.spectatorDelayPolicy === 'round' ? 'round' : 'seconds',
    } : {}),
    // 深潜的房间级调参（`Match` 的 opts.echo → echoCfg，决定深潜曲线）。
    // 不存的话读档后 startMatch 不带 echo，新 Match 用默认曲线 —— 一局的难度节奏就悄悄变了。
    ...(room.variant === 'deepecho' && plain(room.echoCfg) ? { echoCfg: room.echoCfg } : {}),
    experimental: room.experimental, source: room.source, ownerKey: room.ownerKey, ownerKeys: room.ownerKeys ? [...room.ownerKeys] : null,
    matchKey: room.matchKey, matchKeys: room.matchKeys ? [...room.matchKeys] : null, matchCount: room.matchCount | 0, createdAt: room.createdAt,
    // ★ 2026-11-25（规程单人绝境房重启后恢复失败）：`room.modeId` 是「该版本这一难度的官方模式 id」
    //   （规程的叫 mode_single_15/16，不是 mode_single_abyss）。以前它**不进存档**，重启后
    //   startMatch 退回 modeIdFor() 拼出来的 `mode_single_<难度>` —— 规程没有这种 id，宿主拒绝建局，
    //   玩家的深潜局就此丢失（还拿不到成绩）。存下来，恢复时原样用。
    //   只在真的不是默认拼法时才写，普通房间的存档逐字节不变。
    ...(typeof room.modeId === 'string' && room.modeId ? { modeId: room.modeId } : {}),
    ttlMs: room.ttlMs, noExpire: room.noExpire === true, adminCreated: room.adminCreated === true,
    matchLive: !!room.match, liveRound: room.liveRound | 0, livePhase: room.livePhase || null,
    // ★ 2026-12-10：这间深潜**真的开过局**（第一回合开始过）。`liveRound` 在 onMatchEnd 会被清零，
    //   而「保存中」的判定要跨越对局结束 / 重启，所以单独存一个不会被清掉的标记。
    //   备战阶段（确认本局信息 / 策略 / 自选编 / 敌情）不写它，房间存档与以前逐字节一致。
    ...(room.runStarted === true ? { runStarted: true } : {}),
    // ★ 2026-12-12：这一局是玩家主动放弃的（投一票「放弃深潜」/ 全队放弃）—— 重启后仍要知道，
    //   不能因为内存丢了就把放弃的房间当成可保存的存档。普通房 / 其他结局不写这个键。
    ...(room.variant === 'deepecho' && room.runAbandoned === true ? { runAbandoned: true } : {}),
    // 「最后一个真人是什么时候走的」（维护者 2026-11-09）：`sweepOldRooms` 的僵尸房兜底拿它当 `since`，
    // 而它以前**没有进存档** —— 重启后恒为 0，`since` 就退到 `restoredAt`（= 重启那一刻），
    // 于是「保存中」的房间在重启后只剩 15 分钟，日志里是
    // `对局无任何在线 session 且已过 15 分钟，回收僵尸房间`。现在跟着房间一起存。
    ...(room.lastHumanLeftAt ? { lastHumanLeftAt: room.lastHumanLeftAt } : {}),
    // 观战席上限：赛事房不限人数（Lobby.spectatorLimit 返回 Number.MAX_SAFE_INTEGER）。
    // 不要把 MAX_SAFE_INTEGER 写进房间文档 —— 管理后台 / 节点控制台会显示成 0/9007199254740991。
    // 赛事房写 null（roomInfo 另给 unlimitedSpectators），普通房仍是真实上限。
    maxSpectators: (() => {
      if (room.variant === 'tournament') return null;
      const n = typeof room.spectatorLimit === 'function' ? Number(room.spectatorLimit()) : 0;
      return Number.isSafeInteger(n) && n >= 0 && n < 1e6 ? n : null;
    })(),
    // 「深渊回响」单人房正在被 24 小时保存（维护者 2026-11-08）：控制台 / 后台据此打「已保存 · 剩 N 小时」的标记。
    // 只在真的处于「没人玩、等回来」时才有这个键，普通房间的存档与以前逐字节一致。
    ...(soloHold ? { soloHold } : {}),
    // ★ 2026-12-10（断点续玩：崩溃 / 重启打断的单人深潜）：
    //   这一局被异常打断（宿主崩溃 / 版本宿主停止 / 重启），房间留下了最后一个检查点，
    //   等玩家回来点「开始」时**接着打**（persister.keepResume / resumeSavedRun）。
    //   它也是房间文档对那个检查点的**唯一引用** —— 不写进来的话，下一轮 flush 会把它当
    //   「没有房间要它了」删掉（NKSL 实测：深度 56 的一局崩溃后检查点就这样没了，玩家重进只能从第 1 层重来）。
    //   只在真的留下存档时才有这个键，普通房间的存档与以前逐字节一致。
    ...(plain(room.savedCheckpoint) && typeof room.savedCheckpoint.id === 'string'
      ? { savedCheckpoint: savedCheckpointDoc(room.savedCheckpoint) } : {}),
    seats: room.seats.map(seat),
    // ★ 2026-10-31：必须存 `connected`。以前这里只存 playerId/name，于是 dashboard 拿到的
    //   观战者永远没有连接状态 —— matchmaker 用 `s.connected !== false` 判在线，
    //   `undefined !== false` 恒为 true，**所有观战者在控制台里都显示在线**，
    //   哪怕他在游戏界面里已经是灰的（那里读的是 room.state 里的真实值）。
    //   座位那边（`seat()`）本来就存了 connected，观战席漏了。
    spectators: room.spectators.map((s) => ({
      playerId: s.playerId,
      name: s.name,
      connected: s.connected !== false,
      // 管理员观战席：读档后仍然不能被房主移出（2026-12-12）。
      ...(s.admin === true ? { admin: true } : {}),
      ...(s.accountId ? { accountId: String(s.accountId) } : {}),
      ...(s.tag ? { tag: String(s.tag) } : {}),
      ...(s.owner ? { owner: true } : {}),
    })),
    match,
  };
}

/** One session's record (its settings by reference: JSON.stringify serializes them, nothing is copied). */
export function sessionDoc(s) {
  const doc = { playerId: s.playerId, token: s.token, name: s.name, roomCode: s.roomCode, notice: s.notice || null,
    accountId: s.accountId || null, accountTag: s.accountTag || null,
    connected: !!s.connected, disconnectedAt: s.disconnectedAt ?? null,
    resumeWindowMs: typeof s.resumeWindowMs === 'number' && s.resumeWindowMs > 0 ? s.resumeWindowMs : null, matchHeld: !!s.matchHeld,
    skins: s.skins || {} };
  for (const k of SESSION_FIELDS) if (s[k] != null) doc[k] = s[k];
  return doc;
}

/**
 * The whole lobby document (tests and tools; the persister writes the same records one by one, persister.js).
 * @param {{ registry: import('../net.js').SessionRegistry, lobby: import('../lobby.js').Lobby,
 *   matchRef: (room: Room) => object | null | undefined, now?: number, kind?: string }} args
 */
export function snapshotLobby({ registry, lobby, matchRef, now = Date.now(), kind = 'local' }) {
  const rooms = [];
  for (const room of lobby.rooms.values()) {
    const doc = roomDoc(room, matchRef, (id) => registry.byId(id));
    if (doc) rooms.push(doc);
  }
  const codes = new Set(rooms.map((r) => r.code));
  const sessions = [];
  for (const s of registry.all()) if (s.roomCode && codes.has(s.roomCode)) sessions.push(sessionDoc(s));
  return JSON.parse(JSON.stringify({ v: LOBBY_DOC_VERSION, kind, savedAt: now, sessions, rooms }));
}

/**
 * 「崩溃 / 重启打断的单人深潜」留给房间的检查点引用（房间文档里的 `savedCheckpoint`）。
 *
 * 只保留「怎么找回那一局」必需的字段：检查点 id、seed、局号，以及给界面看的回合 / 阶段 / 原因。
 * 检查点本体在 `cp:<id>` 里，房间文档**不复制**它（一局的快照有几十 KB，每 10 秒重写一次会撑爆 Redis）。
 * @param {any} ref room.savedCheckpoint
 * @returns {{ id: string, seed: number, matchNo: number, round: number, phase: string | null, reason: string | null, at: number,
 *   playerId: string | null, accountId: string | null }}
 */
export function savedCheckpointDoc(ref) {
  return {
    id: String(ref.id),
    seed: Number(ref.seed) >>> 0,
    matchNo: Number.isSafeInteger(Number(ref.matchNo)) && Number(ref.matchNo) >= 0 ? Number(ref.matchNo) : 0,
    round: Math.max(0, Math.floor(Number(ref.round) || 0)),
    phase: typeof ref.phase === 'string' && ref.phase ? ref.phase : null,
    reason: typeof ref.reason === 'string' && ref.reason ? ref.reason : null,
    at: Number(ref.at) || 0,
    playerId: typeof ref.playerId === 'string' && ref.playerId ? ref.playerId : null,
    accountId: typeof ref.accountId === 'string' && ref.accountId ? ref.accountId : null,
    // ★ 2026-12-31：普通对局异常续玩的原班座位表（深潜单人没有这个字段，保持原格式）。
    ...(Array.isArray(ref.seats) && ref.seats.length
      ? { seats: ref.seats.filter((s) => plain(s) && typeof s.playerId === 'string' && s.playerId)
        .map((s) => ({ playerId: s.playerId, ...(s.accountId != null ? { accountId: String(s.accountId) } : {}) })) }
      : {}),
  };
}

/**
 * 房间文档描述的是不是「**深渊回响的单人深潜**」（`Lobby.soloLikeRun` 的存档侧同一条判据）：
 * 单人模式，或者 `variant:'deepecho'` 且**只有一个真人**的房间（AI 座位不算人）。
 *
 * **普通同盟模拟不在此列**（维护者 2026-11-10：「24 小时的保存功能只对深渊回响有效」）：
 * 2026-11-08 曾把它放宽成「1 个真人就算」，于是重启后普通同盟房也按 24 小时恢复窗口，
 * 与线上退回的 15 分钟规则不一致。
 *
 * 为什么恢复时要认它：单人房 / 单人深潜的会话拿的是 24 小时窗口（维护者 2026-11-07），
 * 而 `restoreLobby` 以前把**所有**会话的窗口一律砍到 30 分钟（见下面「30 分钟封顶」那段）。
 * 于是玩家关掉页面两小时后重启，他的会话当场被判过期 → 房间没人持有窗口 → 15 分钟后被当僵尸房
 * 回收（2026-11-09 实测 14 台节点全灭，日志 `restored 0 session(s) (1 expired)` 紧接
 * `回收僵尸房间`）。24 小时保存正是为了扛住这件事。
 * @param {any} r 房间文档
 * @returns {boolean}
 */
export function soloLikeRoomDoc(r) {
  if (!plain(r) || !['solo', 'coop'].includes(String(r.mode))) return false;
  // 没开局的房间不在此列：那时没人拿过 24 小时窗口。
  // ★ 2026-11-30（维护者：「修正会因为更新重启导致玩家保存的单人房间被销毁的问题」）：
  //   「开过局」的判据不能只看 `match` / `matchLive` —— **一局打完**之后 `onMatchEnd` 会把
  //   `room.match` 置空、`matchLive` 置 false，可存档明明还在 24 小时窗口里。
  //   以前这里返回 false，于是读档时这个会话的窗口被砍到 30 分钟
  //   （`Math.min(ownRaw, RESTORED_WINDOW_CAP_MS)`）→ 会话当场过期 → 房间没人持有窗口 → 被回收。
  //   这正是「更新重启后保存的单人房间没了」的直接原因。房间文档带 `soloHold` 就是权威证据。
  // ★ 2026-12-10：`savedCheckpoint` 同样是证据 —— 崩溃打断的单人深潜房可能还没到「玩家离线」，
  //   房间文档里就没有 soloHold，但那个检查点就是要留给玩家回来接着打的。别让它只拿到 30 分钟。
  if (!r.match && r.matchLive !== true && !r.soloHold && !r.savedCheckpoint) return false;
  if (r.mode === 'solo') return true;
  // ★ 2026-12-31：普通对局（非深潜 / 非赛事）因宿主异常结束留下了续玩检查点，会话也按
  //   保存窗口保留，否则节点重启后座位因会话 30 分钟过期被丢掉，检查点就成了孤儿。
  if (r.variant !== 'tournament' && plain(r.savedCheckpoint) && typeof r.savedCheckpoint.id === 'string'
    && Array.isArray(r.seats) && r.seats.some((s) => plain(s) && !s.isBot && !s.left)) return true;
  // 只有深潜房才享受 24 小时（普通同盟房无论几个真人都走 15 分钟）
  if (String(r.variant) !== 'deepecho') return false;
  // ★ 2026-12-12：玩家主动放弃的局不是保存，会话也只按普通窗口恢复。
  if (r.runAbandoned === true) return false;
  const humans = (Array.isArray(r.seats) ? r.seats : []).filter((s) => plain(s) && !s.isBot && !s.left);
  return humans.length <= 1;
}

/**
 * 墓碑（`sp:tomb:<房号>`）里能不能救回一间「保存中的单人深潜房」。
 *
 * ★ 2026-12-03（维护者：「让墓碑机制真的能救回被误删的房间」）：
 *   墓碑以前只给人工脚本 `tools/restore-room.mjs` 用 —— 误删之后没人跑脚本，存档就永远不见了。
 *   现在启动读档时自动扫本节点的墓碑，符合条件的一起写回文档。
 *
 * 判据刻意很窄（宁可不救，也不能把玩家已经放弃的房又捡回来）：
 *   * 墓碑与当前服务同一种（`tomb.kind === kind`，本地 / 集群不能串）；
 *   * 房号不在本节点当前活房 / 文档里（活房优先，不覆盖）；
 *   * 房间是「深渊回响」单人深潜（`mode:'coop'` + `variant:'deepecho'`）；
 *   * 恰好 1 个真人座位，且不是玩家自己放弃的（`seatAbandoned`：left / switch）；
 *   * 墓碑里的 `room.soloHold.until > now` —— 这就是权威证据：写墓碑那一刻它确实还在 24 小时窗口里。
 *     不去「模拟重算」窗口：重算要用 `lastHumanLeftAt` 等时间戳，而墓碑里的房间文档可能已被回收流程改过；
 *   * 回收原因不是**有人明确要删**（`INTENTIONAL_DISPOSALS`：管理员关房 / 换房 / 被新房替换）——
 *     自动救援只该撤销「误删」，不能把维护者按按钮做的决定在下次重启时悄悄翻掉。
 *
 * @param {{ tomb?: any, kind?: string, now?: number, liveCodes?: Set<string> | string[] | null,
 *   liveAccounts?: Set<string> | string[] | null }} args
 *   `liveAccounts`: 大厅里已经有房间的账号 —— 同一个账号名下有存活房间时不再救（否则凭空多一间，
 *   `oneRoomPerAccount` 下次建房又会收掉其中一间）。不传就不检查这一条。
 * @returns {{ room: any, checkpoint: { id: string, json: string } | null } | null}
 */
export function rescueRoomFromTombstone({ tomb, kind = 'local', now = Date.now(), liveCodes = null, liveAccounts = null } = {}) {
  const hit = tombstoneRescueVerdict({ tomb, kind, now, liveCodes, liveAccounts });
  return hit.ok ? { room: hit.room, checkpoint: hit.checkpoint } : null;
}

/**
 * 一间墓碑里的房间是不是「保存中的单人深渊回响房」—— 后台「保存房恢复」列表**只列这种**。
 *
 * 维护者 2026-12-04：「只显示符合条件的单人深渊回响房间，不显示其他的房间。」
 * 以前列表不过滤，一个节点几十条普通房 / 多人房 / 已过期墓碑全混在表里，真正能救的那条反而找不着。
 *
 * 判据与 `tombstoneRescueVerdict` 的「房间身份」部分完全相同，只是**不含**活房 / 同账号
 * 这两条状态判断 —— 那些仍然是这张表要显示的原因（`live` / `account_has_room`，例如刚写回
 * 等重启的那间）。这里只管「它是不是一间该出现在这张表里的房」：
 *   * 房间文档完整、房号合法；
 *   * `mode: 'coop'` + `variant: 'deepecho'`（单人深潜）；
 *   * 恰好 1 个非 AI 座位，且不是玩家明确放弃 / 换房；
 *   * `soloHold.until > now` —— 24 小时保存窗口还在（过期的已经不是「保存房」）。
 * @param {any} room 房间文档
 * @param {number} [now]
 * @returns {boolean}
 */
export function isSavedSoloDeepechoRoomDoc(room, now = Date.now()) {
  if (!plain(room) || !ROOM_RE.test(String(room.code || ''))) return false;
  if (room.mode !== 'coop' || room.variant !== 'deepecho') return false;
  // ★ 2026-12-12：玩家主动放弃的局不是可恢复的存档。
  if (room.runAbandoned === true) return false;
  if (!plain(room.soloHold) || !(Number(room.soloHold.until) > Number(now))) return false;
  if (!Array.isArray(room.seats)) return false;
  const humans = room.seats.filter((s) => plain(s) && !s.isBot);
  if (humans.length !== 1) return false;
  return !seatAbandoned(humans[0]);
}

/**
 * 墓碑能不能救，以及**为什么不能**（后台「保存房恢复」界面要说清楚，不能只给一个空列表）。
 *
 * 判据的唯一实现：`rescueRoomFromTombstone` 直接调它，控制台/管理后台的列表也调它 ——
 * 于是「列表上显示可恢复」和「点下去真的能恢复」永远是同一套判据，不会两边各写一份而跑偏。
 * `why` 是机器可读的原因码（界面负责翻译成中文）：
 *   bad_tombstone / kind / code_mismatch / intentional:<reason> / no_room_doc / live / not_deepecho /
 *   window_passed / no_seats / not_solo / abandoned / account_has_room
 * @param {{ tomb?: any, kind?: string, now?: number, liveCodes?: Set<string> | string[] | null,
 *   liveAccounts?: Set<string> | string[] | null }} args
 * @returns {{ ok: boolean, why: string | null, room?: any, checkpoint?: { id: string, json: string } | null }}
 */
export function tombstoneRescueVerdict({ tomb, kind = 'local', now = Date.now(), liveCodes = null, liveAccounts = null } = {}) {
  const no = (why) => ({ ok: false, why });
  if (!plain(tomb) || tomb.v !== 1) return no('bad_tombstone');
  if (tomb.kind !== kind) return no('kind');            // 本地存档不能被集群墓碑顶掉（反之亦然）
  // 明确要删的不救：`admin-closed`（维护者关房）、`replaced`（同一账号已建了新房）、
  // `switched`（玩家自己换房）。这三条与新房间/管理动作直接冲突，救回来反而制造另一间房。
  if (INTENTIONAL_DISPOSALS.has(tomb.reason)) return no(`intentional:${tomb.reason}`);
  const r = tomb.room;
  if (!plain(r) || !ROOM_RE.test(String(r.code || ''))) return no('no_room_doc');
  // 墓碑上记的房号必须就是房间文档里的房号：写回时字段名取自 tomb.code，两者不一致会造出一间
  // 「房号是 A、文档里是 B」的房，重启时谁都认不出来。
  if (typeof tomb.code === 'string' && tomb.code && tomb.code !== r.code) return no('code_mismatch');
  const live = liveCodes instanceof Set ? liveCodes : new Set(Array.isArray(liveCodes) ? liveCodes : []);
  if (live.has(r.code)) return no('live');              // 活房 / 文档里已经有它：以现存的为准
  if (r.mode !== 'coop' || r.variant !== 'deepecho') return no('not_deepecho');
  // ★ 2026-12-12：主动放弃的局不是「保存中的深潜」，不该出现在恢复列表里。
  if (r.runAbandoned === true) return no('abandoned');
  if (!plain(r.soloHold) || !(Number(r.soloHold.until) > Number(now))) return no('window_passed');
  if (!Array.isArray(r.seats)) return no('no_seats');
  const humans = r.seats.filter((s) => plain(s) && !s.isBot);
  if (humans.length !== 1) return no('not_solo');       // 多人局没有「保存单人房」
  if (seatAbandoned(humans[0])) return no('abandoned'); // 玩家明确放弃 / 换房：不该救
  // 同一个账号已经有活房（例如误删之后他又建了一间）：救回来就是两间房，下次建房还会收掉一间。
  // 没有 accountId 的老座位/游客座位没法比对，跳过这一条（其余判据已经足够窄）。
  const acct = humans[0].accountId != null ? String(humans[0].accountId) : '';
  const accts = liveAccounts instanceof Set ? liveAccounts : new Set(Array.isArray(liveAccounts) ? liveAccounts : []);
  if (acct && accts.size && accts.has(acct)) return no('account_has_room');
  const cp = plain(tomb.checkpoint) && typeof tomb.checkpoint.id === 'string'
    && typeof tomb.checkpoint.json === 'string' ? { id: tomb.checkpoint.id, json: tomb.checkpoint.json } : null;
  return { ok: true, why: null, room: r, checkpoint: cp };
}

/**
 * Re-create the sessions and rooms of a document (before the server listens). Never throws for a bad record: it is
 * skipped and counted. Returns the rooms whose match is to be restored, with the seats that departed meanwhile.
 * @param {{ doc: any, registry: import('../net.js').SessionRegistry, lobby: import('../lobby.js').Lobby, now?: number,
 *   log?: object }} args
 * @returns {{ ok: boolean, reason?: string, sessions: number, expired: number, rooms: number, dropped: number,
 *   matches: { room: Room, ref: any, departed: string[] }[] }}
 */
export function restoreLobby({ doc, registry, lobby, now = Date.now(), log = null }) {
  const out = { ok: false, sessions: 0, expired: 0, rooms: 0, dropped: 0, matches: [] };
  if (!plain(doc)) return { ...out, reason: 'empty' };
  if (doc.v !== LOBBY_DOC_VERSION) return { ...out, reason: `version ${doc.v}` };
  // 会话先恢复、房间后建，但「这个会话属于单人房吗」要看房间文档 —— 所以先建一份房间索引
  const roomDocs = new Map();
  for (const r of Array.isArray(doc.rooms) ? doc.rooms : []) {
    if (plain(r) && typeof r.code === 'string') roomDocs.set(r.code, r);
  }
  const restored = new Map();
  for (const s of Array.isArray(doc.sessions) ? doc.sessions : []) {
    try {
      if (!plain(s) || !ID_RE.test(String(s.playerId)) || !TOKEN_RE.test(String(s.token)) || typeof s.name !== 'string'
        || registry.byId(s.playerId) || registry.byTokenMap.has(s.token)) { out.dropped++; continue; }
      // a session that was online when the document was written was cut off by the restart: its window starts now
      const since = s.connected || !Number.isFinite(s.disconnectedAt) ? now : Number(s.disconnectedAt);
      const ownRaw = Number.isFinite(s.resumeWindowMs) && s.resumeWindowMs > 0 ? Number(s.resumeWindowMs) : null;
      /**
       * 「重启后还能恢复多久」。
       *
       * 普通房：最多 30 分钟（旧规则，防陈旧断线挂太久）。
       * **单人房 / 单人深潜：按它自己的 24 小时算**（维护者 2026-11-09 实测：「重启以后原本显示保存的房间没有了」）。
       *   `soloLikeRun` 就是为这一局发的 24 小时窗口，重启不该把它砍成 30 分钟 ——
       *   砍掉之后会话消失、没人持有窗口，房间 15 分钟后会被 sweepOldRooms 当僵尸房回收。
       *   上限仍是官方 `singleReconnectTime`（24 小时），所以不会出现「无限期」的陈旧会话。
       */
      const soloLike = soloLikeRoomDoc(roomDocs.get(String(s.roomCode || '')));
      const own = ownRaw != null
        ? (soloLike ? Math.min(ownRaw, SOLO_HOLD_CEILING_MS) : Math.min(ownRaw, RESTORED_WINDOW_CAP_MS))
        : null;
      const window = own != null && own > registry.reconnectWindowMs ? own : registry.reconnectWindowMs;
      if (now - since > window) { out.expired++; continue; }
      const session = new Session({ playerId: s.playerId, token: s.token, name: s.name, now });
      session.connected = false;
      session.disconnectedAt = since;
      session.resumeWindowMs = own;
      session.accountId = typeof s.accountId === 'string' ? s.accountId : null;
      session.accountTag = typeof s.accountTag === 'string' && /^[0-9]{4}$/.test(s.accountTag) ? s.accountTag : null;
      session.matchHeld = !!s.matchHeld;
      session.roomCode = typeof s.roomCode === 'string' && ROOM_RE.test(s.roomCode) ? s.roomCode : null;
      session.notice = typeof s.notice === 'string' ? s.notice : null;
      session.skins = Object.freeze({ ...(plain(s.skins) ? s.skins : {}) });
      for (const k of SESSION_FIELDS) if (s[k] != null) session[k] = Object.freeze(clone(s[k]));
      registry.byPlayerId.set(session.playerId, session);
      registry.byTokenMap.set(session.token, session);
      restored.set(session.playerId, session);
      out.sessions++;
    } catch (e) { out.dropped++; log?.warn?.(`[persist] a session was not restored (${e.message})`); }
  }
  for (const r of Array.isArray(doc.rooms) ? doc.rooms : []) {
    try {
      const room = roomFrom(r, restored, lobby, now) || fallbackRoom(r, restored, lobby, now);
      if (!room) { out.dropped++; continue; }
      // ★ 2026-11-29（维护者：保存中的深潜房重启后就消失）：**读档回来的房间一律先冻结**。
      //   原因：启动时注册表是空的，roomFrom 会把「会话没回来」的座位全部标成 left —— 于是
      //   activeHumans() 变成 0，恢复流程里任何一次「空房就解散」（removeMember / aborted match 收尾 /
      //   rollReplay 判空）都会把「还在 24 小时窗口里」的保存房当场 dispose 掉。
      //   soloHoldOf 在扫描/回收里是对的，但它根本轮不到：房间在恢复途中就自己注销了。
      //   现在：persister.restore() 全部跑完、重连窗口与宽限期都挂好之后，由
      //   Lobby.releaseRestoredRooms() 统一解除冻结。冻结期间的判空一律视为「还有救」。
      room.restorePending = true;
      room.disposeReason = null;
      // 2026-12-12：从房间文档保留上一局回合，避免 fallback 恢复后下一次 flush 用 0 覆盖 soloHold.round。
      // `liveRound` 是活着的对局最后一次 m.public 的回合（对局本身可能已经从检查点恢复，也可能恢复失败）；
      // 两者都带上，重启只丢内存时回合数仍能从文档里读回来。
      room.savedRound = Math.max(0, Math.floor(
        Number(r && r.soloHold && r.soloHold.round) || Number(r && r.liveRound) || 0));
      lobby.rooms.set(room.code, room);
      room.restoredAt = now;
      out.rooms++;
      // every departed seat (left before the restart, or its player did not come back): the restored match hears onLeave
      if (r.match) out.matches.push({ room, ref: r.match, departed: room.seats.filter((s) => s && !s.isBot && s.left).map((s) => s.playerId) });
      else for (const s of [...room.activeHumans(), ...room.spectators]) lobby.startGrace(room, s);
    } catch (e) { out.dropped++; log?.warn?.(`[persist] room ${r?.code} was not restored (${e.message})`); }
  }
  out.restoredRooms = [...lobby.rooms.values()].filter((x) => x && x.restorePending).map((x) => x.code);
  // a session whose room did not come back is in no room
  for (const s of restored.values()) {
    const room = s.roomCode ? lobby.rooms.get(s.roomCode) : null;
    if (!room || (!room.seatOf(s.playerId) && !room.spectatorOf(s.playerId))) s.roomCode = null;
  }
  out.ok = true;
  return out;
}

/**
 * 赛事房恢复：变体 / 队伍 / 比赛名字 / 座位数（1–20）/ 公开状态都要带回来。
 * 以前 `variant` 只认 deepecho，重启后赛事房会变回普通房（容量 4、任何人都能坐、名字/队名丢了）。
 */
function restoreTournamentRoom(room, r) {
  if (!room || !r || r.variant !== 'tournament' || r.mode !== 'coop') return;
  room.variant = 'tournament';
  const seats = Array.isArray(r.seats) ? r.seats : [];
  const capRaw = Number(r.capacity);
  const cap = Number.isInteger(capRaw) && capRaw >= 1 && capRaw <= 20 ? capRaw : Math.max(1, Math.min(20, seats.length || 4));
  room.capacity = cap;
  if (room.seats.length !== cap) room.seats = new Array(cap).fill(null);
  room.tournamentTeamId = typeof r.teamId === 'string' && r.teamId ? r.teamId : undefined;
  room.tournamentTeamName = typeof r.teamName === 'string' ? r.teamName : '';
  // 禁用策略：房间文档里有就沿用（对局中不追溯后台改动）；旧文档没有时取当前全局配置。
  room.tournamentBannedBands = Array.isArray(r.bannedBands)
    ? r.bannedBands.filter((id) => typeof id === 'string' && id).slice(0, 200)
    : (() => {
        try { return [...(room.lobby?.tournamentConfig?.(true)?.bannedBands || [])]; }
        catch { return []; }
      })();
  // 种子 / 统一种子标记：旧文档没有就回退到当前配置（与禁用策略同一条兼容规则）。
  if (r.unifiedSeed === true || r.seed != null) {
    room.tournamentUnifiedSeed = r.unifiedSeed === true;
    const n = Number(r.seed);
    room.tournamentSeed = room.tournamentUnifiedSeed && Number.isInteger(n) && n >= 0 && n <= 0xFFFFFFFF ? n >>> 0 : null;
  } else {
    try {
      const cfg = room.lobby?.tournamentConfig?.(true) || {};
      room.tournamentUnifiedSeed = cfg.unifiedSeed === true;
      room.tournamentSeed = room.tournamentUnifiedSeed && cfg.seed != null ? cfg.seed >>> 0 : null;
    } catch {
      room.tournamentUnifiedSeed = false;
      room.tournamentSeed = null;
    }
  }
  room.tournamentRulesHash = typeof r.rulesHash === 'string' ? r.rulesHash : '';
  room.spectatorDelayPolicy = r.spectatorDelayPolicy === 'round' ? 'round'
    : (r.spectatorDelayPolicy === 'seconds' ? 'seconds'
      : (() => { try { return room.lobby?.tournamentConfig?.(true)?.spectatorDelayPolicy === 'round' ? 'round' : 'seconds'; } catch { return 'seconds'; } })());
  // 观战延迟也是全局设置；恢复时从当前配置取，避免房间文档里带着旧值。
  try {
    const delay = Number(room.lobby?.tournamentConfig?.(true)?.spectatorDelaySec);
    room.spectatorDelayMs = Number.isInteger(delay) && delay >= 0 && delay <= 120 ? delay * 1000 : 0;
  } catch { room.spectatorDelayMs = 0; }
  // 赛事名字是全局设置（tournament-teams.json 的 matchName），不从房间文档快照。
  // 赛事房创建即公开；重启后不能从公开列表消失。
  room.listed = true;
}

function roomFrom(r, sessions, lobby, now) {
  if (!plain(r) || !ROOM_RE.test(String(r.code)) || lobby.rooms.has(r.code) || !['solo', 'coop'].includes(r.mode)
    || !DIFFICULTIES.includes(r.difficulty) || !isExperimental(r.experimental) || !Array.isArray(r.seats)) return null;
  const room = new Room(r.code, r.mode, r.difficulty, Number.isFinite(r.createdAt) ? r.createdAt : now,
    typeof r.version === 'string' && r.version ? r.version : undefined, experimentalOptions(r.experimental));
    room.lobby = lobby;
    room.ttlMs = Number.isFinite(r.ttlMs) ? r.ttlMs : null;
    room.adminCreated = r.adminCreated === true;
    room.noExpire = room.adminCreated;
    // 「最后一个真人走的那一刻」要一起恢复：sweepOldRooms 的僵尸房兜底拿它当 since（见 roomDoc）
    if (Number.isFinite(r.lastHumanLeftAt) && r.lastHumanLeftAt > 0) room.lastHumanLeftAt = Number(r.lastHumanLeftAt);
  if (r.seats.length !== room.seats.length) return null;
  const inMatch = !!r.match;
  // ★ 2026-11-17：内容集必须按**房间自己的版本**取，不能一律用 lobby.vanilla。
  //   以前这里写死 lobby.vanilla —— 那是默认版本（第二期下半）的 cs，规程/一期/二期房恢复时
  //   拿着它去问自己的版本宿主，宿主回「the content set … is not kept by this server」，
  //   整局被判恢复失败、退回「返回同盟」。版本房现在会真的走恢复流程，这条必须对。
  room.content = lobby.baseContent(room.version) || lobby.vanilla;
  room.aiPicksLast = r.mode === 'coop' && r.aiPicksLast === true;
  // ★ 「深渊回响」断点续玩（维护者 2026-11-06）：variant 必须一起恢复。
  //   丢了它 → persister.restoreLocal 的 startMatch 不带 variant → 新 Match 的构造函数
  //   不装深潜缩放（gd.echoScaleOf）、不强制独立卡池，于是检查点里的卡池组数对不上，
  //   `restoreMatch` 回一句「checkpoint refused (pool groups)」→ 整局被丢弃，
  //   玩家看到的就是「服务器重启导致对局中断，同盟已返回等待室」。深度、祝福、祭坛全白存。
  room.variant = r.variant === 'deepecho' && r.mode === 'coop' ? 'deepecho'
    : r.variant === 'tournament' && r.mode === 'coop' ? 'tournament' : null;
  if (room.variant && plain(r.echoCfg)) room.echoCfg = r.echoCfg;
  if (room.variant === 'tournament') restoreTournamentRoom(room, r);
  room.source = typeof r.source === 'string' ? r.source : 'private';
  room.ownerKey = typeof r.ownerKey === 'string' ? r.ownerKey : null;
  room.ownerKeys = Array.isArray(r.ownerKeys) ? new Set(r.ownerKeys.filter((k) => typeof k === 'string')) : null;
  room.matchCount = Number.isSafeInteger(r.matchCount) && r.matchCount >= 0 ? r.matchCount : 0;
  // ★ 2026-11-25：恢复房间的官方模式 id（规程的 mode_single_15/16 等）。没有就留空，
  //   startMatch 会按房间版本重新解析（ladderMode），不会再拼出规程没有的 mode_single_<难度>。
  room.modeId = typeof r.modeId === 'string' && r.modeId ? r.modeId : undefined;
  // ★ 2026-12-01（维护者：房间 MMKN 所在节点重启后，「控制台显示准备中、回合数没有了」）：
  //   `matchLive` 在房间文档里是 `!!room.match`（**写档那一刻**的真相），可它一旦被读回来就
  //   **再也没人清**：`roomFrom` / `fallbackRoom` 都只重建 Room，不会重建对局本体
  //   （对局由 persister 的 restoreMatch 另起一步接回来，失败就永远接不回来）。
  //   于是崩溃时对局还活着 → 存下 `matchLive: true` → 重启后对局没回来、`match` 是 null，
  //   而控制台的 `started` 仍按 `matchLive` 判成 true → 显示「准备中」，回合数却是 0/空。
  //   这里在读档重建的这一刻就把它归零：对局真的恢复了，`startMatch` 会重新写这些字段。
  //   （`liveRound` / `livePhase` 同理 —— 它们描述的是「活着的对局进度」，重建时还没有。）
  // ★ 2026-12-10：但「这局开没开过」不能被一起抹掉 —— 24 小时保存要在重启后仍然认得出它。
  //   新文档直接带 `runStarted`；旧文档（部署这一版之前写的）从持久化字段推断：
  //     · `liveRound > 0` / `soloHold.round > 0` —— 打到过第一回合；
  //     · `soloHold` 存在且 `matchLive === false` —— 对局已结束的保存房（旧文档没有 round）。
  //   备战阶段的旧文档是 `matchLive: true` 且 0 回合，仍然算「没开过」，不会变成假存档。
  room.runStarted = r.runStarted === true
    || (Number.isSafeInteger(Number(r.liveRound)) && Number(r.liveRound) > 0)
    || (plain(r.soloHold) && (Number(r.soloHold.round) > 0 || r.matchLive === false));
  room.runAbandoned = r.runAbandoned === true;
  room.liveRound = 0;
  room.livePhase = null;
  room.matchKey = null;
  room.matchKeys = null;
  if (inMatch) {
    room.matchKey = typeof r.matchKey === 'string' ? r.matchKey : null;
    room.matchKeys = Array.isArray(r.matchKeys) ? new Set(r.matchKeys.filter((k) => typeof k === 'string')) : null;
  }
  // 「崩溃 / 重启打断、等玩家点开始接着打」的那个检查点（roomDoc 的 savedCheckpoint）。
  // 只在房间此刻**没有**对局时恢复：有对局的重启走 restoreLocal 现成的路径，不需要这份引用。
  if (!inMatch && plain(r.savedCheckpoint) && typeof r.savedCheckpoint.id === 'string') {
    room.savedCheckpoint = savedCheckpointDoc(r.savedCheckpoint);
  }
  r.seats.forEach((s, i) => {
    if (!plain(s)) return;
    if (s.seat !== i || !ID_RE.test(String(s.playerId)) || typeof s.name !== 'string' || typeof s.isBot !== 'boolean') return;
    // ★ 2026-12-22：「离场」只有在**有对局**时才有意义（对局中退场要留座位等结算 / 重连）。
    //   房间文档却是对局进行中写下的；重启后对局没能恢复（abortRestoredMatch）时，这些 `left: true`
    //   的座位会永远留在房间里 —— activeHumans 数不到它们，房间列表的 filled 又把它们算成占位，
    //   玩家看到的就是「满员、进不去」。没有对局就恢复成在座。
    const left = !s.isBot && !!s.left && inMatch;
    const seat = { ...Object.fromEntries(SEAT_FIELDS.filter((k) => s[k] !== undefined).map((k) => [k, clone(s[k])])),
      // 普通房重启后重新准备；赛事房保留已就绪状态（后台正要按「全部就绪」开局）。
      connected: s.isBot, ready: s.isBot || ((inMatch || room.variant === 'tournament') && !!s.ready), left };
    for (const k of SEAT_FIELDS) if (seat[k] && typeof seat[k] === 'object') Object.freeze(seat[k]);
    if (!seat.isBot) {
      seat.skins = Object.freeze({ ...(plain(s.skins) ? s.skins : {}) });
      // the settings the seat shared with its session: the same restored values again
      for (const k of Array.isArray(s.$same) ? s.$same : []) if (SESSION_FIELDS.includes(k)) seat[k] = sessions.get(seat.playerId)?.[k] ?? seat[k] ?? null;
      const session = sessions.get(seat.playerId);
      if (!session || session.roomCode !== r.code) {
        // 赛事房备战阶段：即使会话还没回来也保留座位（队伍名单 / 准备状态 / 比赛名字不能因为重启就丢）；
        // 玩家重连后按 accountId 接管自己的座位，后台开局仍会因为 connected=false 拒绝，直到人回来。
        if (!inMatch && room.variant !== 'tournament') return; // 普通房：人走了座位就空出来
        if (inMatch) {
          // a running match: the seat departs once the match is back（原因：重启后会话没回来）
          seat.left = true;
          seat.leftReason = seat.leftReason || 'expired';
        }
      }
    }
    room.seats[i] = seat;
  });
  room.spectators = (Array.isArray(r.spectators) ? r.spectators : [])
    .filter((s) => plain(s) && sessions.get(s.playerId)?.roomCode === r.code && !room.seatOf(s.playerId))
    .map((s) => ({ playerId: s.playerId, name: String(s.name || ''), connected: false, ...(s.admin === true ? { admin: true } : {}), ...(s.owner ? { owner: true } : {}) }));
  // ★ 2026-11-29：座位可能全被判成 left（会话没回来）。只要房间里还有记事座位，就还得重建 ——
  //   它可能是「还在 24 小时保存窗口里」的深潜房，交给 Lobby.hasLiveHuman / releaseRestoredRooms 判定；
  //   以前这里 `!room.activeHumans().length` 直接 return null，那间房连重建的机会都没有。
  const anySeat = room.seats.some((s) => s && !s.isBot);
  if ((typeof room.validCapacity === 'function' ? room.validCapacity : (() => true))() === false
    || (!room.activeHumans().length && !anySeat)) return null;
  const live = room.activeHumans();
  if (live.length) room.hostId = live.some((s) => s.playerId === r.hostId) ? r.hostId : live[0].playerId;
  else {
    // 只剩离场座位：房主记在文档里（后面 migrateHost / release 时会再算）
    const mine = room.seats.find((s) => s && s.playerId === r.hostId);
    room.hostId = mine ? r.hostId : null;
  }
  return room;
}


/** 参考版的 roomFrom 校验太严：这里用最少字段重建房间，保证重启后能回到原房间。 */
function fallbackRoom(r, sessions, lobby, now) {
  try {
    const exp = r.experimental && isExperimental(r.experimental) ? experimentalOptions(r.experimental) : null;
    const room = new Room(r.code, r.mode, r.difficulty, Number.isFinite(r.createdAt) ? r.createdAt : now,
      typeof r.version === 'string' && r.version ? r.version : undefined, exp);
    room.lobby = lobby;
    // 同 roomFrom：恢复容量 / 座位数，否则 5–20 人房 / 赛事房走 fallback 会退回默认 4 人。
    const capRaw = Number(r.capacity);
    const cap = Number.isInteger(capRaw) && capRaw >= 1 && capRaw <= 20 ? capRaw : room.capacity;
    room.capacity = cap;
    if (room.seats.length !== cap) room.seats = new Array(cap).fill(null);
    const inMatch = !!r.match;
    // 同 roomFrom：内容集按房间版本取（默认版本才是 lobby.vanilla）
    room.content = lobby.baseContent(room.version) || lobby.vanilla;
    room.adminCreated = r.adminCreated === true;
    room.noExpire = room.adminCreated;
    room.matchCount = Number.isSafeInteger(r.matchCount) ? r.matchCount : 0;
    // ★ 2026-12-01（同 roomFrom：控制台「准备中但回合数没了」）：兜底重建也把对局进度归零 ——
    //   文档里的 `matchLive` / `liveRound` 是**写档那一刻**的旧值，重建出来的房间此刻还没有对局。
    //   同 roomFrom：开没开过局另存，不随对局进度清零（旧文档按 soloHold/liveRound/matchLive 推断）。
    room.runStarted = r.runStarted === true
      || (Number.isSafeInteger(Number(r.liveRound)) && Number(r.liveRound) > 0)
      || (plain(r.soloHold) && (Number(r.soloHold.round) > 0 || r.matchLive === false));
    // ★ 2026-12-12：主动放弃的标记跨重启保留（见 roomDoc / soloHold.js）。
    room.runAbandoned = r.runAbandoned === true;
    room.liveRound = 0;
    room.livePhase = null;
    room.matchKey = null;
    room.matchKeys = null;
    room.aiPicksLast = r.mode === 'coop' && r.aiPicksLast === true;
    // 同 roomFrom：恢复「最后一个人离开的时刻」
    if (Number.isFinite(r.lastHumanLeftAt) && r.lastHumanLeftAt > 0) room.lastHumanLeftAt = Number(r.lastHumanLeftAt);
    // 兜底重建同样要带上深潜 / 赛事标记（理由见 roomFrom）：没有它，恢复出来的赛事房会被当普通同盟局。
    room.variant = r.variant === 'deepecho' && r.mode === 'coop' ? 'deepecho'
      : r.variant === 'tournament' && r.mode === 'coop' ? 'tournament' : null;
    if (room.variant && plain(r.echoCfg)) room.echoCfg = r.echoCfg;
    if (room.variant === 'tournament') restoreTournamentRoom(room, r);
    // 同 roomFrom：崩溃打断的那局还要能接着打（savedCheckpoint 是房间文档对检查点的唯一引用）
    if (!r.match && plain(r.savedCheckpoint) && typeof r.savedCheckpoint.id === 'string') {
      room.savedCheckpoint = savedCheckpointDoc(r.savedCheckpoint);
    }
    (Array.isArray(r.seats) ? r.seats : []).forEach((s, i) => {
      if (!s || !s.playerId) return;
      // 与 roomFrom 同一份座位设置：名片干员 / 皮肤 / 练度 / 自选 / 认领标记都必须在 fallback 里带回来。
      // 以前这里只写了 skins:{} 且没有 card，导致重启走 fallback 的房「立绘变成别的 / 皮肤回默认」。
      const seat = {
        ...Object.fromEntries(SEAT_FIELDS.filter((k) => s[k] !== undefined).map((k) => [k, clone(s[k])])),
        seat: i,
        playerId: s.playerId,
        name: typeof s.name === 'string' ? s.name : '',
        isBot: !!s.isBot,
        connected: false,
        ready: !!(s.isBot || ((inMatch || room.variant === 'tournament') && s.ready === true)),
        left: !s.isBot && s.left === true,
        ...(!s.isBot && s.left === true && typeof s.leftReason === 'string' && s.leftReason
          ? { leftReason: s.leftReason } : {}),
        ...(s.admin === true ? { admin: true } : {}),
        ...(typeof s.accountId === 'string' && s.accountId ? { accountId: s.accountId } : {}),
        ...(typeof s.tag === 'string' && s.tag ? { tag: s.tag } : {}),
        ...(s.guest === true ? { guest: true } : {}),
      };
      for (const k of SEAT_FIELDS) if (seat[k] && typeof seat[k] === 'object') Object.freeze(seat[k]);
      if (!seat.isBot) {
        seat.skins = Object.freeze({ ...(plain(s.skins) ? s.skins : {}) });
        // 座位和会话共享的设置（$same）从会话恢复；会话没了至少保留座位自己的副本。
        for (const k of Array.isArray(s.$same) ? s.$same : []) {
          if (SESSION_FIELDS.includes(k)) seat[k] = sessions.get(seat.playerId)?.[k] ?? seat[k] ?? null;
        }
      }
      room.seats[i] = seat;
    });
    const humans = typeof room.activeHumans === 'function' ? room.activeHumans() : [];
    if (humans.length) room.hostId = r.hostId && humans.some((s) => s.playerId === r.hostId) ? r.hostId : humans[0].playerId;
    // 2026-12-12：fallback 也要把观战席带回来（普通房没有实验选项时走这里）。
    // 只恢复「会话还在本房间」的观战者，身份与 admin / owner 标记和 roomFrom 同口径。
    room.spectators = (Array.isArray(r.spectators) ? r.spectators : [])
      .filter((s) => plain(s) && sessions.get(s.playerId)?.roomCode === r.code && !room.seatOf(s.playerId))
      .map((s) => ({ playerId: s.playerId, name: String(s.name || ''), connected: false,
        ...(s.admin === true ? { admin: true } : {}), ...(s.owner ? { owner: true } : {}) }));
    console.log('[persist] room ' + r.code + ' restored by fallback');
    return room;
  } catch (e) {
    console.log('[persist] fallbackRoom failed ' + (e && e.message));
    return null;
  }
}
