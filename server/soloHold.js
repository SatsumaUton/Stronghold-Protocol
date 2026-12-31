// server/soloHold.js — 「深渊回响」单人房正在被保存（24 小时窗口）的**唯一**判定。
//
// 为什么单独一个文件：这条判定的答案有三个使用方，而且它们的 import 方向互相打架 ——
//   * `server/persist/lobbyState.js`（房间文档 → Redis → 控制台「保存中」角标）
//   * `server/lobby.js`（`room.state` 要把它发给页面，玩家才知道还剩多久）
//   * 而 lobbyState 已经 import lobby（Room），lobby 再反过来 import lobbyState 就是循环依赖。
// 所以判定本身抽到这里，谁都可以 import，谁都不用 import 谁。
//
// 判据（维护者 2026-11-08 定的，`Lobby.soloLikeRun` + `Lobby.soloResumeWindowMs` 同一条链路）：
//   * `variant === 'deepecho'`，而且这一局真的开着（`room.match`）；
//   * 房间里**只有 1 个真人**（AI 座位不算人）；
//   * 这个人**不在线** —— 关掉页面 / 掉线 / 换设备，总之没有人在玩；
//   * 他的会话还挂着 `resumeWindowMs`（单人房 = 官方 `singleReconnectTime` 24 小时）。
//
// 返回 `{ since, until, windowMs, name, playerId }`：`since` = 他断线的时刻，`until` = 窗口到期时刻
// （到点 onExpire 释放座位、对局以 abandoned 结束）。**只是展示**：没有任何玩法判定读它。

/** 会话上没有 `resumeWindowMs` 时（重启后会话还没回来）退回官方 `singleReconnectTime` = 24 小时。 */
export const SOLO_HOLD_FALLBACK_SEC = 86_400;

/**
 * 这间深潜房**真的开过局**吗（第一回合开始过）。
 *
 * ★ 2026-12-10（维护者：在「确认本局信息」/ 准备界面点「保存并退出」，大厅没有恢复对局，再建房又
 *   报「已有保存房间」）：以前 24 小时保存的判据只要求「深潜房 + 1 个真人 + 他离线」——
 *   而**备战阶段**（INFO_CHECK / 策略 / 自选编 / 敌情，`m.public.round` 仍是 0）就已经满足这些条件。
 *   于是在「确认本局信息」界面点保存退出，服务端会把这间**一层都没打**的房当成「保存中的深潜」：
 *     · 大厅 / `/api/account/room` 要么看不见它（文档还没落盘），要么拿它当恢复目标；
 *     · 建房又被同一账号的这间「存档房」挡住 —— 玩家既回不去也建不了新房。
 *   现在「保存」只认真正开始过的局：
 *     · `runStarted` —— 第一回合的 `m.public` 到达时置位（随房间文档持久化，重启后仍记得）；
 *     · 内存里的 `liveRound > 0`（活着的对局）；
 *     · 已结束的对局看 `lastSummary.roundsPassed`（深潜里就是到达的深度）；
 *     · 崩溃续玩的检查点看它自己的 `round`。
 *   备战阶段的房一律不算保存房 —— 它本来也没有任何进度可存。
 *
 * @param {any} room
 * @returns {boolean}
 */
export function diveStarted(room) {
  if (!room || room.disposed) return false;
  if (room.runStarted === true) return true;
  if (Number(room.liveRound) > 0) return true;
  // ★ 2026-12-12：重启（fallback）后 `lastSummary` 不在了，回合只留在房间文档的 `soloHold.round`，
  //   恢复时放进 `room.savedRound`；这里也要认它，否则保存房会被当成「没开过局」而失去 24 小时窗口。
  if (Number(room.savedRound) > 0) return true;
  if (Number(room.lastSummary && (room.lastSummary.echoRound ?? room.lastSummary.roundsPassed)) > 0) return true;
  if (Number(room.savedCheckpoint && room.savedCheckpoint.round) > 0) return true;
  return false;
}

/**
 * 座位是**玩家自己放弃的**（不是被系统移出的）—— 取 `seat.leftReason`（见 lobby.removeMember 的 opts.reason）。
 *
 * ★ 2026-11-29（维护者：「还是需要享受单人可以保存24小时的功能的」）：
 *   24 小时保存的前提是「人还在某处、只是连不上」—— 关掉页面、掉线、换设备。
 *   这两种离场原因**不是**那一回事：
 *     · `left`   —— 他点了「离开房间」/ 对局里点了离开，明确放弃；
 *     · `switch` —— 他换到别的房间去了，这一间他自己不要了。
 *   其余（`afk` / `kicked` / `expired` / `timeout`）是系统把他移出去的，人可能还想回来 —— 仍然算保存。
 *   不区分的话，「打完一局 → 离开 → 换房」会在控制台上留一间只有 AI 座位、没有回合数的空壳房
 *   （就是维护者看到的那两间），而真正掉线的保存房会跟着一起遭殃（24 小时保存失效）。
 */
export function seatAbandoned(seat) {
  const why = seat && seat.leftReason;
  return why === 'left' || why === 'switch';
}

/**
 * @param {any} room
 * @param {((playerId: string) => any) | null | undefined} sessionOf
 * @param {number} [fallbackSec] 没有会话时用的窗口（秒），默认官方 24 小时
 * @param {number} [now] 当前时刻（只用于把「窗口是否已经过期」算进返回值）
 * @returns {{ since: number, until: number, windowMs: number, name: string, playerId: string, leftMs: number } | null}
 */
export function soloHoldOf(room, sessionOf, fallbackSec = SOLO_HOLD_FALLBACK_SEC, now = Date.now()) {
  // 深潜房在协议里是 `mode:'coop'` + `variant:'deepecho'`（见 lobbyState.roomDoc 的 variant 注释）——
  // 两个条件都要，别让一个只带 variant 的怪文档在控制台上标出「保存中」。
  if (!room || room.disposed || room.mode !== 'coop' || room.variant !== 'deepecho' || !room.match) return null;
  // ★ 2026-12-12：玩家主动放弃的局不算保存（放弃 = 这一局不要了，不是「关页面」）。
  if (room.runAbandoned === true) return null;
  // ★ 2026-12-10：备战阶段（还没开第一回合）不是「保存中的深潜」，见 diveStarted。
  if (!diveStarted(room)) return null;
  const active = typeof room.activeHumans === 'function' ? room.activeHumans() : [];
  // ★ 2026-11-29（维护者：保存中的深潜房重启后就消失）：
  //   以前这里 `activeHumans().length !== 1` 直接 return null —— 而**重启后座位会被标成 left**
  //   （会话没回来），activeHumans 变成 0，于是「这局还在 24 小时窗口里」这件事瞬间看不见了：
  //   控制台不再显示「保存中」、扫描/回收也不再认窗口，房就按空房被收掉（墓碑 reason=empty）。
  //   判据改成「这局里的真人（未离场）≤ 1」：0 个（全离场）时用离场前的那个座位，0 到 1 个都算单人局。
  const seats = (Array.isArray(room.seats) ? room.seats : []).filter((s) => s && !s.isBot);
  const humans = active.length ? active : seats;
  if (humans.length === 0) return null;               // 连座位都没有：不是「保存中的单人局」
  // ★ 2026-11-30：`humans.length > 1` 必须自己挡一道 —— 上面「用 seats 兜底」只在 active 为空时生效，
  //   而 active 有 2 个人时 humans 就是那 2 个人，`stillThere` 反而可能是 0（测试里的房间没有 seats）。
  //   多人局永远没有「保存单人房」这种说法。
  if (humans.length > 1) return null;
  const stillThere = seats.filter((s) => !s.left);
  if (stillThere.length > 1) return null;             // 多人局没有「保存单人房」这回事
  if (humans.every(seatAbandoned)) return null;       // 自己放弃的座位不算「保存」，见 seatAbandoned
  const seat = humans[0];
  if (!seat) return null;
  if (seat.connected && !seat.left) return null;      // 有人在玩 → 不是在「保存」
  const session = sessionOf ? sessionOf(seat.playerId) : null;
  const own = session && Number.isFinite(Number(session.resumeWindowMs)) && Number(session.resumeWindowMs) > 0
    ? Number(session.resumeWindowMs) : 0;
  const windowMs = own || Math.max(1, Number(fallbackSec) || SOLO_HOLD_FALLBACK_SEC) * 1000;
  const since = Number(session && session.disconnectedAt) || Number(room.lastHumanLeftAt) || 0;
  if (!(since > 0)) return null;                     // 连断线时刻都不知道：宁可不标，也不给假倒计时
  const until = Math.round(since + windowMs);
  return {
    since: Math.round(since),
    until,
    windowMs: Math.round(windowMs),
    name: String(seat.name || ''),
    playerId: String(seat.playerId || ''),
    leftMs: Math.max(0, until - Number(now)),
  };
}

/**
 * 「这间单人深潜房还在 24 小时保存窗口里吗」—— **不要求 `room.match` 存在**。
 *
 * ★ 2026-11-30（维护者：「修正会因为更新重启导致玩家保存的单人房间被销毁的问题」）：
 *   `soloHoldOf` 的判据里有 `!room.match` 就返回 null，那是给「对局进行中」写的。
 *   可是**一局打完**（放弃 / 团灭 / 结算）之后 `onMatchEnd` 会把 `room.match` 置空，
 *   于是同一个房间瞬间从「保存中」变成「没人」：
 *     · `hasLiveHuman` 只剩「有没有真人座位」一条（而离场座位会被清成 null）；
 *     · `sweepOldRooms` 落到**普通房间分支**，只认 `lastMatchEndAt + 15 分钟`。
 *   现场就是 WKMN（玩家「12」，深度 44）：对局结束 78 秒后房间被判空删除，存档一起没了。
 *   Node 重启时同理 —— 重启后会话全丢，读回来的房间 match 已空，15 分钟内就会被扫掉。
 *
 * 判据（与存档 / 控制台 / `hasLiveHuman` 共用，不另写一套）：
 *   * `variant === 'deepecho'`（**只有深渊回响**享受这套窗口，维护者 2026-11-10 重申）；
 *   * 房间里**最多 1 个真人座位**（多人局没有「保存单人房」这回事）；
 *   * 这个座位不是玩家自己放弃的（`seatAbandoned`：left / switch 不算保存）；
 *   * 时间还没过窗口（起点优先用座位自己的断线时刻，退回 `lastHumanLeftAt` / `lastMatchEndAt` / `restoredAt` / `createdAt`）。
 *
 * @param {any} room
 * @param {number} [fallbackSec] 没有会话窗口时用多久（默认官方 `singleReconnectTime` = 24 小时）
 * @param {number} [now]
 * @returns {{ since: number, until: number, windowMs: number, name: string, playerId: string, leftMs: number } | null}
 */
export function savedRunHoldOf(room, fallbackSec = SOLO_HOLD_FALLBACK_SEC, now = Date.now()) {
  if (!room || room.disposed) return null;
  // ★ 2026-12-31（维护者：宿主异常结束的对局也要能续玩）：普通对局（非深潜 / 非赛事）因
  //   version-hang / version-crash / plugin-* / host-stopped 等异常结束时，房间已经留下
  //   `savedCheckpoint`。这里给它和单人深潜一样的保存窗口，别让房间在 15 分钟（或直接
  //   `empty`）就被回收，否则检查点刚留下就没人持有。仅限「没有对局 + 有检查点 + 原班座位
  //   都在」的房；有人主动离开 / 换房就当场放弃。
  if (!room.match && room.savedCheckpoint && typeof room.savedCheckpoint.id === 'string'
    && (room.variant !== 'deepecho' || ((Array.isArray(room.seats) ? room.seats : []).filter((s) => s && !s.isBot).length > 1))) {
    if (room.runAbandoned === true) return null;
    const saved = room.savedCheckpoint;
    const seats = (Array.isArray(room.seats) ? room.seats : []).filter((s) => s && !s.isBot);
    if (!seats.length) return null;
    if (seats.some((s) => s.left || seatAbandoned(s))) return null;
    const since = Number(saved.at) || 0;
    if (!(since > 0)) return null;
    const windowMs = Math.max(1, Number(fallbackSec) || SOLO_HOLD_FALLBACK_SEC) * 1000;
    const until = Math.round(since + windowMs);
    if (!(until > Number(now))) return null;
    const seat = seats.find((s) => s.playerId === saved.playerId) || seats[0];
    return {
      since: Math.round(since), until, windowMs,
      name: String(seat.name || ''), playerId: String(seat.playerId || ''),
      leftMs: Math.max(0, until - Number(now)),
    };
  }
  if (room.mode !== 'coop' || room.variant !== 'deepecho') return null;
  // ★ 2026-12-12：玩家主动放弃的局不是存档 —— 即使之后关页面/掉线，也不再进 24 小时保存。
  if (room.runAbandoned === true) return null;
  // ★ 2026-12-10：没开过局的深潜房（确认本局信息 / 策略 / 自选编 / 敌情）不产生 24 小时保存，
  //   否则在备战界面点「保存并退出」就会留下一个挡住建房的假存档。见 diveStarted。
  if (!diveStarted(room)) return null;
  // ★ 2026-12-13（维护者：已经结束的对局不需要再保存 24 小时）：只有「对局还活着」或
  //   「确实留下了续玩检查点（崩溃 / 重启打断）」的房保留窗口；正常结算 / 主动放弃的房退回普通 TTL。
  if (!room.match && !(room.savedCheckpoint && typeof room.savedCheckpoint.id === 'string')) return null;
  const seats = (Array.isArray(room.seats) ? room.seats : []).filter((s) => s && !s.isBot);
  if (seats.length === 0) return null;
  if (seats.length > 1) return null;                  // 多人局没有「保存单人房」
  const seat = seats[0];
  if (!seat) return null;
  if (seat.connected && !seat.left) return null;      // 有人在玩 → 不是在「保存」
  if (seatAbandoned(seat)) return null;               // 自己放弃 / 换房：当场就该收
  // 起点：优先用「这个座位自己的断线时刻」，其次才是房间级的几个时间戳。
  // ⚠ 顺序不能写成一个 Math.max —— `createdAt` / `restoredAt` 往往比断线时刻**晚**
  //   （房间恢复、对局结束时都会刷新它们），一律取最大值会把窗口无限往后推
  //   （窗口过了 24 小时也收不回房，既有用例当场抓到）。所以按优先级**取第一个有值的**。
  const since = [
    Number(seat.disconnectedAt) || 0,
    Number(room.lastHumanLeftAt) || 0,
    Number(room.lastMatchEndAt) || 0,
    Number(room.restoredAt) || 0,
    Number(room.createdAt) || 0,
  ].find((t) => t > 0) || 0;
  if (!(since > 0)) return null;                      // 连起点都不知道：宁可不标，也不给假倒计时
  const windowMs = Math.max(1, Number(fallbackSec) || SOLO_HOLD_FALLBACK_SEC) * 1000;
  const until = Math.round(since + windowMs);
  // 窗口已经过了：直接说「没有保存」——调用方（hasLiveHuman / sweepOldRooms）只想问 yes/no，
  // 让它们再自己比一次 until 容易漏（这一版的第一稿就在这里漏了，测试当场抓到）。
  if (!(until > Number(now))) return null;
  return {
    since: Math.round(since),
    until,
    windowMs,
    name: String(seat.name || ''),
    playerId: String(seat.playerId || ''),
    leftMs: Math.max(0, until - Number(now)),
  };
}

/**
 * 一串给人看的「还剩多久」（服务端只发毫秒，客户端自己翻成小时/分钟）。
 * 不足 1 小时写分钟；已过期写「已过期」。
 * @param {number} leftMs
 * @returns {string}
 */
export function holdLeftText(leftMs) {
  const ms = Number(leftMs);
  if (!(ms > 0)) return '已过期';
  if (ms >= 3_600_000) return `剩 ${Math.ceil(ms / 3_600_000)} 小时`;
  return `剩 ${Math.max(1, Math.ceil(ms / 60_000))} 分钟`;
}

/**
 * SESSION_IN_USE 的 detail：这个账号挡在哪个**正在保存的**单人深潜门口。
 *
 * 为什么必须带上这件事（维护者 2026-11-08）：`SESSION_IN_USE` 的通用文案是
 * 「此对局仍在其他窗口中……请关闭原窗口后重试」—— 在保存中的单人深潜上，这句话**给错了办法**：
 * 玩家照做（离开那间房）恰恰会把这局按 `abandoned` 结算掉。所以要告诉他是哪一间、还剩多久、
 * 以及「离开 = 放弃」。
 *
 * 传输格式 `solo-hold:<房间码>:<剩余分钟>`（detail 在线上限 120 字符，且只走字符串）；
 * 用**剩余分钟**而不是到期时间戳，客户端不必相信自己的时钟。客户端见
 * public/js/ui/diveWords.js 的 parseSoloHoldDetail。
 * @param {{ hold: { name: string, leftMs: number } | null, room?: { code?: string } } | null} conflict
 * @returns {string | null}
 */
export function soloHoldConflictDetail(conflict) {
  const hold = conflict && conflict.hold;
  const code = conflict && conflict.room && conflict.room.code;
  if (!hold || typeof code !== 'string' || !code) return null;
  const minutes = Math.max(0, Math.ceil(Number(hold.leftMs) / 60_000) || 0);
  return `solo-hold:${code}:${minutes}`;
}
