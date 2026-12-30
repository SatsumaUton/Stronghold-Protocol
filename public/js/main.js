// Client entry: boot (fonts, identity, socket), net → store wiring, router, global overlays.
//
// Router (derived from the store, no URL routes):
//   not entered            → Title
//   m.public.phase ≠ LOBBY → Game (screens/game.js: briefing / band draft / match / result by phase)
//   room.inMatch           → Game (match starting, m.public on its way)
//   in a room              → Room
//   otherwise              → Lobby
// Deep link `?room=CODE`: remembered at boot, auto-joined once the player has entered and the
// session is online (after a short grace period in case the server restores a room on resume).
// Reloading a tab that already passed the title re-enters automatically (sessionStorage flag) and
// resumes the server session with the saved token; stale room/match state is dropped if the
// server does not re-push it within RESTORE_GRACE_MS after `welcome`. Boot waits for
// `identity.init()` (which token this tab may use without stealing another live tab's session)
// before the first connect; a page restored from the back/forward cache reloads.
// A `welcome` with a NEW playerId (the server restarted / the session expired) while a room or match was on screen:
// toast 「服务器会话已重置，上一局模拟已结束」 (store.js sessionResetNotice) and return to the lobby with nothing stale.
//
// Shared modules are imported relatively ('../../shared/…' resolves to /shared/… in the browser).
// Multi-device support (ui/device.js + css/devices.css): feature classes on <html>, no page zoom, safe areas, rotation
// re-layout; ui/compat.js polyfills are imported before anything else.
// 干员调配 (DESIGN §16): an overlay over any route (<LoadoutHost/>, opened from lobby / room / briefing); its loadout is
// kept in sync with the server by installLoadoutSync (room.loadout after every welcome and edit), its 干员持有 tab's
// not-owned list (0.2.0 补位) by installOwnershipSync (room.ownership, likewise), the 自选编队 picks (0.2.0 DIY) by
// installDiySync (room.diy, likewise; it also keeps welcome.diyKitted for the picker).
// Game data: every text of the game is static data (/data/*.json) downloaded once per page; the in-match files are
// warmed in the background as soon as the player is in a room (warmGameData), before the match needs them.
// Language (ui/lang.js, docs/I18N.md): chosen before the first render (initLang); App re-renders on a switch (useLang).
// Server texts are translated on arrival: m.toast / m.ticker frames (msgid + params, or the text as a msgid; a
// config.broadcasts line from its id + args), error codes (ui/toasts.js describeError) and room.closed reasons.
// Cosmetic plugins (DESIGN §32 P1a): installContent (content.js) lays the room's visual set and the player's personal
// plugins over the art manifest every screen reads. Gameplay plugins (§32.6): installContentSet (content.js) downloads and
// checks a room's content set and makes it the data every screen and the battle runner read.
// Official versions (DESIGN §35.23, versions.js): welcome.versions turns the lobby's version switch on; installContentSet
// also loads and checks the version the page shows (the lobby's choice, a room's version). A room whose version changes
// while a result is on screen drops that result (the server dropped the room's replay: its chess ids are the old
// version's), and a result that arrives after the room is gone keeps the version its frames name (m.result / m.public
// `version`, versions.js matchFrameVersion), also on a freshly loaded page that never saw the room.

// Polyfills first (older Safari / Firefox ESR): every module evaluated after this one sees them.
import './ui/compat.js';
import { ReleaseNotesHost } from './ui/releaseNotes.js';
import { render, options } from '../vendor/preact.module.v2.js';
import { useErrorBoundary, useEffect, useRef, useState } from '../vendor/hooks.module.v2.js';
import { html, UiHosts, Button, MicroLabel, closeAllDialogs } from './ui/components.js';
import { ConnectionBanner } from './ui/connBanner.js';
import { ToastHost, toast, toastError, describeError } from './ui/toasts.js';
import { net, identity, NetError } from './net.js';
import { store, useStore, emptyMatch, selectRoute, sessionResetNotice, isSpectating } from './store.js';
import { data } from './data.js';
import { GAME_FILES } from './ui/gameComponents.js';
import { TitleScreen, sanitizeName } from './screens/title.js';
import { LobbyScreen, rememberRoom, parseRoomParam, joinKnown } from './screens/lobby.js';
import { RoomScreen, TrustedNotice } from './screens/room.js';
import { EnteringRoomScreen } from './screens/entering.js';
import { GameScreen } from './screens/game.js';
import { preloadBootArt } from './ui/protocolBoot.js';
import { audio, installAudio } from './audio.js';
import { installLobbyMedia } from './ui/lobbyMedia.js';
import { settingsStore } from './ui/settings.js';
import { GuideHost } from './ui/guide.js';
import { installDeviceSupport, useFullscreen, useScreenWakeLock } from './ui/device.js';
import { migrateLobbyVersionOnce } from './versions.js';
import { isCombatPhase } from './ui/gameLogic/phases.js';
import { registerImportedAssetWorker } from './assetCache.js';
import { LoadoutHost } from './screens/loadout.js';
import { ThemeScreenHost } from './screens/themeScreen.js';
import { StatsHost, useStatsOpen } from './screens/stats.js';
import { LobbyPluginHost } from './ui/pluginTag.js';
import { CoveredVersionVote } from './ui/versionVote.js';
import { installRehearsal } from './battle/rehearsal.js';
import { recordResult, installStatsRecorder } from './ui/stats.js';
import { installLoadoutSync, installOwnershipSync, installDiySync, installSkinsSync, installCardSync, installSettingsViews, loadoutStore } from './ui/loadoutSync.js';
import { installAccountSettingsBridge } from './ui/accountSettingsBridge.js';
import { startBuildGuard } from './ui/buildGuard.js';
import { startStickyNode } from './ui/stickyNode.js';
import { installAccountObserver } from './ui/accountObserver.js';
import { initLang, useLang, tickerText } from './ui/lang.js';
import { acceptedSpectatorSeats } from '../../shared/constants.js';
import { t, N_, translateWire } from '../../shared/i18n.js';
import { recordError, installTrafficMeter } from './diag.js';
import { installContent, installContentSet, installLobbyPlugins } from './content.js';
import { cosmetics } from './cosmetics.js';
import { sanitizeVersions, roomVersion, isDefaultVersion, matchFrameVersion, musicSeason, seasonOf, startupVersion, REGULATION_SEASON } from './versions.js';
import { diveAlreadyIn, diveSeatGone } from './ui/diveWords.js';
import { takeJoinDive } from './screens/entering.js';

const RESTORE_GRACE_MS = 1500;
const JOIN_DELAY_MS = 350;
const TICKER_KEEP = 20;
const EMOTE_KEEP = 20;

const SCREENS = { title: TitleScreen, lobby: LobbyScreen, room: RoomScreen, game: GameScreen, entering: EnteringRoomScreen };

/** Copy of a server message without transport fields. */
function payload(msg) {
  const { t, rid, ...rest } = msg; // eslint-disable-line no-unused-vars
  return rest;
}

function clearRoomParam() {
  try {
    const url = new URL(location.href);
    let changed = false;
    if (url.searchParams.has('room')) { url.searchParams.delete('room'); changed = true; }
    // An invite short link must not survive a closed/kicked room.
    let path = url.pathname;
    if (/^\/r\/[A-Za-z0-9]{4,6}\/?$/i.test(path)) { path = '/'; changed = true; }
    if (changed) history.replaceState(history.state, '', path + (url.search || '') + url.hash);
  } catch { /* ignore */ }
}

// ---- net → store wiring ---------------------------------------------------------------------------

let seq = 0;
let welcomeAt = 0;
let roomStateAt = 0;
let matchAt = 0;
let restoreTimer = null;
let joinTimer = null;
let joinInFlight = false;
/** schedulePendingJoin 已重试几次（有界重试；清掉待加入时归零）。 */
let pendingJoinTries = 0;
/**
 * 这次待加入是**什么时候**开始的（只在 pendingJoin 首次出现时记一次，清掉时归零）。
 * 用它做整体兜底：账号恢复（requestAccountResume）本身就可能要 20 秒以上，不能拿
 * 「重试次数」当唯一上限 —— 否则等身份恢复的每一次轮询都会消耗次数，十几秒就耗尽。
 */
let pendingJoinSince = 0;
/** The rehearsal installer (battle/rehearsal.js): its tasks follow the match on screen (see wireNet's store hook). */
let rehearsal = null;

function clearPendingJoin() {
  pendingJoinTries = 0;
  pendingJoinSince = 0;
  store.patch('ui', { pendingJoin: null, pendingSpectate: false });
  clearRoomParam();
  try { sessionStorage.removeItem('mm.pendingRoom'); } catch { /* ignore */ }
}

/** The account observer has already read this flag; keep the address bar clean even when it skipped. */
function stripAccountResumeParam() {
  try {
    const url = new URL(location.href);
    if (!url.searchParams.has('accountResume')) return;
    url.searchParams.delete('accountResume');
    history.replaceState(history.state, '', url.pathname + (url.search || '') + url.hash);
  } catch { /* ignore */ }
}

/** A stale /r/CODE or ?room=CODE must not advertise a room that has already closed. */
function validatePendingInvite(code) {
  if (!code) return;
  // 玩家刚在公开同盟里自己点的「加入同盟」（lobby.js 的 enterRoom 留的标记）：房间是他亲眼
  // 看见的，而 /mm/api/find-room 依赖节点十秒一次的房间码上报 —— 那一刻查不到很正常，
  // 不能据此判定「房间已关闭」并清掉待加入（那会让跨节点加入变成「跳过去但没进去」）。
  let fromList = null;
  try { fromList = sessionStorage.getItem('sp_join_from_list'); } catch { /* 隐私模式 */ }
  if (fromList && fromList.toUpperCase() === String(code).toUpperCase()) {
    try { sessionStorage.removeItem('sp_join_from_list'); } catch { /* ignore */ }
    return;
  }
  fetch('/mm/api/find-room?code=' + encodeURIComponent(code), { credentials: 'same-origin', cache: 'no-store' })
    .then((r) => r.ok ? r.json() : null)
    .then((j) => {
      if (!j) return;
      const cur = store.get().ui.pendingJoin;
      if (cur && cur.toUpperCase() === String(code).toUpperCase() && !j.node) clearPendingJoin();
    })
    .catch(() => {});
}

/** Auto-join the deep-linked room once entered + online (idempotent). */
function schedulePendingJoin() {
  // Hidden admin watch is a spectator session, not a player deep-link.
  try {
    const qs = new URLSearchParams(location.search);
    if (qs.get('adminWatch') === '1' || qs.get('watchGuest') === '1' || qs.get('watchToken')
      || sessionStorage.getItem('sp_admin_watch_code') || localStorage.getItem('sp_admin_watch_code')) return;
    const closedAt = Number(localStorage.getItem('sp_admin_watch_closed_at') || 0);
    if (closedAt > 0 && Date.now() - closedAt < 60_000) {
      clearPendingJoin();
      return;
    }
  } catch { /* ignore */ }
  clearTimeout(joinTimer);
  // 条件没满足就再等一会儿，**不能一次不满足就永久放弃**：
  // 换节点进来（公开同盟点「加入同盟」/ 邀请链接）时，账号观察器往往在这一刻正设着
  // __SP_ACCOUNT_RESUME_PENDING，或 socket 还没回到 online、session.entered 还没落定。
  // 旧代码在这几种情况下直接 return，玩家看到的就是「跳过去了，但什么也没发生，
  // 还得自己再点一次公开同盟」。
  const MAX_TRIES = 40;                 // 40 × 350 ms ≈ 14 秒，足够等身份/连接就位
  // ★ 2026-12-10（玩家反馈「在确认本局信息界面误关窗口后重开，一直卡在‘正在进入深潜’、连大厅都回不去」）：
  //   账号恢复（requestAccountResume）的等待是 6 + 8 + 8 秒，慢网/跨设备还可能再重试几轮；
  //   这段时间 __SP_ACCOUNT_RESUME_PENDING 一直为真，旧代码每 350 ms 消耗一次 `pendingJoinTries`，
  //   14 秒就耗尽。耗尽那一支是 `pendingJoinTries = 0; return;` —— **既不重试、也不清 pendingJoin**，
  //   路由就永远停在 `entering`（画面正是「正在进入深潜…」转圈），连大厅都回不去。
  //   现在分两条线：
  //     · 等账号恢复时**不消耗**那 40 次，改由整体时长 `WAIT_RESUME_MS` 兜底；
  //     · 任何一条线走到上限，都清掉待加入并给出明确提示，让页面回到大厅（不是永久卡住）。
  const WAIT_RESUME_MS = 40_000;        // 整体兜底：覆盖一次账号恢复的最坏耗时（6+8+8 秒）
  if (store.get().ui.pendingJoin && !pendingJoinSince) pendingJoinSince = Date.now();
  const giveUp = () => {
    clearPendingJoin();
    toast(t('进入房间超时，已返回大厅。若对局还在，请在大厅右上角点「恢复对局」。'), 'warn', { ttl: 10000 });
  };
  const attempt = async () => {
    if (window.__SP_ACCOUNT_RESUME_PENDING) { retry(false); return; }
    const s = store.get();
    const code = s.ui.pendingJoin;
    if (!code) return;                  // 已清掉（用户自己进了房 / 关掉了）
    if (!s.session.entered || net.status !== 'online') { retry(); return; }
    if (joinInFlight) { retry(false); return; }   // 上一次 room.join 还没回来：绝不并发重复发包
    if (s.room) {
      // 深潜房不是同盟（维护者 2026-11-08）：说的对象跟着当前房间的模式走
      const inDive = s.room.variant === 'deepecho';
      if (s.room.code !== code) toast(diveAlreadyIn(inDive), 'warn');
      clearPendingJoin();
      return;
    }
    joinInFlight = true;
    try {
      // 换页前留下的那句话（跨节点跳转时的「这间深潜已经开始，无法中途加入：已作为观战者进入。」）：
      // hopToRoomNode 写进 sessionStorage，这里念一次就删 —— toast 活不过一次换页。
      try {
        const note = sessionStorage.getItem('sp.joinNote');
        if (note) {
          sessionStorage.removeItem('sp.joinNote');
          toast(t(note), 'warn', { ttl: 7000 });
        }
      } catch { /* 隐私模式 */ }
      await joinKnown(s.ui.pendingSpectate ? 'room.spectate' : 'room.join', code);
    } catch (err) {
      toastError(err);
    } finally {
      joinInFlight = false;
      clearPendingJoin();
    }
  };
  /**
   * @param {boolean} [count] 这次等待要不要计入那 40 次。等账号恢复时传 false：
   *   身份恢复本来就慢，不能因为「还在等」就把上限烧掉。
   */
  const retry = (count = true) => {
    if (!pendingJoinSince) pendingJoinSince = Date.now();   // 兜底：没有起点就现在算起（绝不一上来就 giveUp）
    if (Date.now() - pendingJoinSince >= WAIT_RESUME_MS) { giveUp(); return; }
    if (count) {
      if (pendingJoinTries >= MAX_TRIES) { giveUp(); return; }
      pendingJoinTries += 1;
    }
    clearTimeout(joinTimer);
    joinTimer = setTimeout(() => { attempt().catch(() => {}); }, JOIN_DELAY_MS);
  };
  joinTimer = setTimeout(() => { attempt().catch(() => {}); }, JOIN_DELAY_MS);
}

/** End the post-resume "syncing" state early once the server re-pushed what we were showing. */
function maybeFinishRestore() {
  const s = store.get();
  if (!s.ui.restoring) return;
  const roomOk = !s.room || roomStateAt >= welcomeAt;
  const matchOk = !s.match.public || matchAt >= welcomeAt || !s.room?.inMatch;
  if (roomOk && matchOk) {
    clearTimeout(restoreTimer);
    store.patch('ui', { restoring: false });
  }
}

/**
 * Leave whatever room / match was on screen for the lobby with nothing stale left behind: open imperative dialogs,
 * the post-resume restore timer, ticker lines and emote bubbles of the old match (the battle runner and the 暂离 flag
 * follow the store themselves).
 */
function backToLobby() {
  identity.rememberMatch(null);
  clearTimeout(restoreTimer);
  clearPendingJoin();
  const s = store.get();
  if (s.room || s.match.public) closeAllDialogs();
  store.set({ room: null, match: emptyMatch(), ticker: [], emotes: [] });
  // 不清 buildStale：对局中检测到前端页面更新时，提示本来就被 updateHintAllowed 压住；
  // 回到大厅后应该立刻显示（清掉会让 onStale 不再重发，提示永远消失）。
  store.patch('ui', { restoring: false });
}

/** The unofficial plugins a server counts in welcome / /healthz `content.plugins` (absent: none — DESIGN §32 P1a). */
const pluginCount = (content) => (content && Number.isInteger(content.plugins) && content.plugins > 0 ? content.plugins : 0);

function onWelcome(msg) {
  identity.saveToken(msg.token);
  identity.rememberMatch(null);
  const prev = store.get();
  const prevId = prev.me.playerId;
  const name = typeof msg.name === 'string' && msg.name ? msg.name : prev.me.name;
  identity.saveName(name);
  store.set({
    me: { playerId: msg.playerId ?? null, name, tag: typeof msg.tag === 'string' && /^[0-9]{4}$/.test(msg.tag) ? msg.tag : null, title: typeof msg.title === 'string' && msg.title ? msg.title : null, token: typeof msg.token === 'string' ? msg.token : null, tournamentCaptain: msg.tournamentCaptain === true },
    // the server's content identity (DESIGN §32): the diagnostics name it (diag.js contentLine)
    content: msg.content && typeof msg.content.vanilla === 'string' ? { vanilla: msg.content.vanilla } : null,
    // how many unofficial plugins it has (P1a — absent: none; content.js fetches the catalogue only when there are some)
    installedPlugins: pluginCount(msg.content),
    installedNotices: msg.content?.notices === true,
    testMode: msg.testMode === true,
    // 本服：管理员工具入口开关（服务端 net.js 验签后下发；普通玩家永远拿不到这个键）
    adminTools: msg.adminTools === true,
    adminId: msg.adminId === true,
    gameTool: msg.gameTool === true,   // 权限门：有没有 tools.game 权限
    adminCode: msg.adminCode === true,
    // 账号角色（owner/admin；普通玩家 null）。赛事房 owner-only 工具用它判断。
    accountRole: msg.accountRole === 'owner' || msg.accountRole === 'admin' ? msg.accountRole : null,
    // the official versions the server enables (protocol §2; absent: the switch is off — versions.js)
    versions: sanitizeVersions(msg.versions),
    // Absent or unusable: null, and the lobby hint falls back to MAX_SPECTATORS (an old server).
    maxSpectators: acceptedSpectatorSeats(msg.maxSpectators),
  });
  welcomeAt = Date.now();

  if (msg.takeoverFrom === prevId && prevId != null) {
    toast(t('你已接管AI席位，资金、阵容与席位已保留'), 'info');
  } else if (prevId != null && prevId !== msg.playerId) {
    // A brand-new server session (the server restarted — crashed / killed, so no room.closed arrived — or this session
    // expired on it): whatever we showed before is gone — back to the lobby cleanly and say why.
    // Hidden watch has no player seat; a reconnect with a fresh guest id must keep watching the same room.
    const adminWatch = (() => {
      try {
        const qs = new URLSearchParams(location.search);
        return qs.get('adminWatch') === '1' || qs.get('watchGuest') === '1' || !!qs.get('watchToken')
          || !!sessionStorage.getItem('sp_admin_watch_code') || !!localStorage.getItem('sp_admin_watch_code');
      } catch { return false; }
    })();
    if (!adminWatch) {
      const notice = sessionResetNotice(prev, msg.playerId);
      backToLobby();
      if (notice) toast(t(notice), 'warn', { ttl: 7000 });
    }
  } else if (prev.room || prev.match.public) {
    // Resumed session: the server re-pushes room/match state; drop whatever it doesn't.
    store.patch('ui', { restoring: true });
    clearTimeout(restoreTimer);
    restoreTimer = setTimeout(() => {
      const s = store.get();
      const patch = {};
      if (s.room && roomStateAt < welcomeAt) patch.room = null;
      if (s.match.public && matchAt < welcomeAt) patch.match = emptyMatch();
      store.set(patch);
      store.patch('ui', { restoring: false });
    }, RESTORE_GRACE_MS);
  }
  schedulePendingJoin();
}

function onRoomState(msg) {
  const room = payload(msg);
  roomStateAt = Date.now();
  const myId = store.get().me.playerId;
  const seats = Array.isArray(room.seats) ? room.seats : [];
  const adminWatch = (() => {
    try {
      return /(?:^|[?&])adminWatch=1(?:&|$)/.test(location.search) || !!sessionStorage.getItem('sp_admin_watch_code');
    } catch { return false; }
  })();
  // ★ 服务端可能在 welcome 之前就推 room.state（同账号接管座位时，
  //   lobby.js 的 join 分支先 broadcastState 再回 OK）。那一刻本页的 me.playerId
  //   还是**上一个会话**的 id，而房间里的座位已经换成新会话的 playerId ——
  //   下面「座位里没有我」的判断会误判成「已被踢出」，把刚接管的房间和 match 一起清空，
  //   界面就永远停在「正在进入模拟…」（玩家实测的正是这个画面）。
  //   所以先认出「本页是刚换过身份、新 welcome 还在路上」的情况，此时不清房间。
  const identityPending = net.playerIdPending === true;
  if (!adminWatch && !identityPending && myId != null && seats.length
    && !seats.some((s) => s && s.playerId === myId) && !isSpectating(room, myId)) {
    // We are no longer seated (kicked / left elsewhere) — neither in a player seat nor a spectator seat.
    if (store.get().room) toast(diveSeatGone(room.variant === 'deepecho'), 'warn');
    store.set({ room: null, match: emptyMatch() });
    return;
  }
  const prevRoom = store.get().room;
  // A (new) match starts: forget the previous match's state so stale results never show.
  if (room.inMatch && !(prevRoom && prevRoom.inMatch && prevRoom.code === room.code)) store.set({ match: emptyMatch() });
  // The room switched its version (DESIGN §35.23): a result still on screen (a settlement, a spectator's view) names the old
  // version's chess ids, and the server dropped the room's replay — it closes, back to the room.
  else if (prevRoom && prevRoom.code === room.code && !room.inMatch && roomVersion(prevRoom) !== roomVersion(room) && store.get().match.public) store.set({ match: emptyMatch() });
  store.set({ room });
  identity.rememberMatch(room.inMatch && seats.some((seat) => seat?.playerId === myId)
    ? { name: store.get().me.name, code: room.code || '' } : null);
  if (room.mode === 'coop' && typeof room.code === 'string') rememberRoom(room.code, room.test === true);
  maybeFinishRestore();
}

// 房间关闭的提示文案。每种模式一个说法：solo（独立模拟）、coop（同盟模拟）、echo（深渊回响）——
// 深潜房不是同盟，说「同盟已解散」同样很怪（维护者 2026-11-08）。没写 echo 的条目退回 coop 的说法，
// 避免为了措辞漏一条就退化成没有文案。
// 只写一个字符串的条目（ended / shutdown）三种模式通用。
// 2026-10-28 维护者要求：「独立模拟和同盟模拟的关闭信息」要分开。
const CLOSE_REASON = {
  // 'timeout' = this player was removed after staying disconnected past the lobby grace (server/lobby.js)
  host_left: { solo: N_('创建者已离开，模拟已结束'), coop: N_('创建者已离开，同盟已解散'), echo: N_('发起者已离开，深潜已结束'), tournament: N_('队长已离开，赛事房已解散') },
  timeout: { solo: N_('由于长时间断开连接，你已离开模拟'), coop: N_('由于长时间断开连接，你已离开同盟'), echo: N_('由于长时间断开连接，你已离开这次深潜') },
  empty: { solo: N_('模拟已结束'), coop: N_('同盟已解散'), echo: N_('深潜已结束') },
  kicked: { solo: N_('你已被移出模拟'), coop: N_('你已被移出同盟'), echo: N_('你已被移出这次深潜') },
  ended: N_('模拟已结束'),
  expired: { solo: N_('模拟已过期'), coop: N_('同盟已过期'), echo: N_('深潜已过期') },
  shutdown: N_('服务器维护中，模拟已关闭'),
  'stuck-preparing': { solo: N_('模拟超时未开始，已自动结束'), coop: N_('同盟超时未开始，已自动解散'), echo: N_('深潜超时未开始，已自动结束') },
  // 管理员从控制台 / 管理后台手动关闭（服务器 /admin/room/close）
  'admin-closed': { solo: N_('该模拟已被管理员关闭'), coop: N_('该同盟已被管理员关闭'), echo: N_('这次深潜已被管理员关闭') },
};

/**
 * 一条关闭原因在当前模式下的文案键。
 * @param {string | Record<string, string>} entry CLOSE_REASON 的值
 * @param {string | null} mode 关闭前的房间模式：'solo' | 'coop' | null
 * @param {boolean} [echo] 这一局是不是「深渊回响」（room.variant === 'deepecho'）
 * @param {boolean} [tournament] 这一间是不是赛事房（room.variant === 'tournament'）
 * @returns {string}
 */
function closeText(entry, mode, echo = false, tournament = false) {
  if (typeof entry === 'string') return t(entry);
  if (tournament && entry.tournament) return t(entry.tournament);
  // 单人房就是 solo；深潜房用自己的说法（缺了退回 coop）；其余（含模式未知）按同盟的说法
  if (mode !== 'solo' && echo && entry.echo) return t(entry.echo);
  return t(mode === 'solo' ? entry.solo : entry.coop);
}

function wireNet() {
  net.on('status', (snap) => {
    const cur = store.get().connection;
    store.set({
      connection: {
        status: snap.status, ping: snap.ping, attempt: snap.attempt, retryAt: snap.retryAt,
        lastError: snap.lastError, everOnline: cur.everOnline || snap.status === 'online',
      },
    });
  });
  net.on('clock', (c) => store.set({ clock: { offset: c.offset, rtt: c.rtt, synced: c.synced } }));
  net.on('welcome', onWelcome);
  net.on('helloError', (err) => {
    if (err.code === 'SESSION_IN_USE') identity.rejectToken();
    toastError(err);
  });
  // 同一账号在另一个标签页/浏览器登录时，服务端会关闭本页的 socket（4001），
  // 并让新的那个接管座位。本页从此不会自动重连（net.js _onClose 的注释：不要跟新页面抢）。
  //
  // 以前这里只弹一条 toast，界面什么都不做 —— 于是被接管的那一页会**永远停在原画面**：
  // 实测「两个标签页登同一账号」时，旧页卡在「正在进入模拟…」不动，玩家以为是加载失败。
  // 服务端那局其实还在（由新页接着打），所以刷新本页也没用，看起来像"闪退后恢复不了"。
  //
  // 现在：提示保留，同时把页面清理到可理解的状态 ——
  // 清掉对局/房间的内存状态（让它回到大厅）、收掉残留的过渡遮罩与倒计时浮层。
  net.on('replaced', () => {
    toast(t('该身份已在其他页面登录，本页已断开。要继续在这页玩，请刷新页面。'), 'warn', { ttl: 8000 });
    try {
      // 交还座位：本页不再持有这一局，让 UI 回到大厅而不是钉在旧画面上。
      // 只清 room / match，外加 ui.pendingJoin（那是"/r/CODE 待加入"的占位，
      // 不清的话本页会继续尝试自己加入一个已经由新页面接管的对局）。
      store.set({ room: null, match: null });
      store.patch('ui', { pendingJoin: null, restoring: false });
    } catch { /* ignore */ }
    try {
      for (const id of ['mm-overlay', 'mm-back']) {
        const el = document.getElementById(id);
        if (el) el.remove();
      }
      const timer = document.getElementById('mm-room-timer');
      if (timer) timer.remove();
    } catch { /* ignore */ }
  });
  // 这些错误码由具体流程自己处理并给出更具体的提示（例如 mm/client.js 的 joinFlow 会显示
  // 「加入失败：未找到该同盟密钥对应的房间」）。若这里再弹一次，玩家会同时看到两条几乎相同的红条。
  const QUIET_CODES = new Set(['ROOM_NOT_FOUND', 'ROOM_STARTED', 'ROOM_FULL', 'NOT_IN_ROOM']);
  net.on('unhandledError', (err) => {
    if (err && QUIET_CODES.has(err.code)) return;   // 流程内已提示，避免重复弹窗
    toastError(err);
  });
  net.on('room.state', onRoomState);
  net.on('room.closed', (msg) => {
    // 房间关闭提示要按模式说人话：独立模拟（solo）里没有「同盟」这个概念。
    // backToLobby() 会把 store.room 清空，所以模式必须在它之前抓（2026-10-28）。
    // ★ 2026-11-08：深渊回响房也不是同盟（维护者：「深渊回响房间中的同盟模拟去掉改成深渊回响」）——
    //   coop 的文案在深潜房里换成「深潜」的说法，别让玩家以为自己是跟同盟打的标准模拟。
    const mode = store.get().room?.mode ?? null;
    const echo = store.get().room?.variant === 'deepecho';
    const tournament = store.get().room?.variant === 'tournament';
    clearPendingJoin();
    backToLobby();
    const known = Object.hasOwn(CLOSE_REASON, String(msg.reason)) ? CLOSE_REASON[msg.reason] : null;
    const text = known ? closeText(known, mode, echo, tournament) : typeof msg.reason === 'string' && msg.reason.length < 60
      ? t(echo ? '深潜已关闭：{reason}' : '同盟已关闭：{reason}', { reason: msg.reason }) : t(echo ? '深潜已关闭' : '同盟已关闭');
    toast(text, 'warn');
  });
  net.on('m.public', (msg) => {
    matchAt = Date.now();
    const pub = payload(msg);
    const prev = store.get().match.public;
    // 「同盟盟约速查」（g.peek）只属于当前回合 / 阶段（peek.js 在该边界丢弃订阅）：缓存的名册不能越过它，
    // 否则过期的准备期名单会被当成实时数据显示
    const rollover = !!prev && (prev.phase !== pub.phase || prev.round !== pub.round);
    store.patch('match', { public: pub, ...(rollover ? { peek: null } : {}) });
    maybeFinishRestore();
  });
  net.on('m.private', (msg) => { matchAt = Date.now(); store.patch('match', { private: payload(msg) }); });
  net.on('m.layer', (msg) => {
    const s = store.get();
    if (selectRoute(s) === 'game' && msg.playerId === s.me?.playerId) audio.layerGain(msg.bondId, msg.add);
  });
  net.on('m.field', (msg) => store.patch('match', { field: payload(msg) }));
  // 「同盟盟约速查」（g.peek）：不带 seat 为整表快照；带 seat 为单席替换（`ops: []` 即清空）
  net.on('m.peek', (msg) => {
    const prev = store.get().match.peek || {};
    if (typeof msg.seat !== 'string') {
      store.patch('match', { peek: (msg.ops && typeof msg.ops === 'object') ? msg.ops : {} });
      return;
    }
    store.patch('match', { peek: { ...prev, [msg.seat]: Array.isArray(msg.ops) ? msg.ops : [] } });
  });
  net.on('m.result', (msg) => {
    const res = payload(msg);
    store.patch('match', { result: res });
    // 本机统计 (PR #323): every arrival, including the lobby's result replay after a reconnect / reload —
    // replays dedupe by content id inside recordResult (spectator seats' copies build no record at all)
    // (`vs`: the room's cosmetic plugins, recorded — such a match still counts as the original game: ui/stats.js)
    // (`content`: the room's content set when it played gameplay plugins — such a match is unofficial: ui/stats.js)
    // (`version`: the official version the match played, DESIGN §35.23 — the room's, or the result's own `version` when
    // it arrives after the room is gone, also to a freshly loaded page; only a non-default one is written)
    const s = store.get();
    const version = s.room ? roomVersion(s.room) : matchFrameVersion({ result: res, public: s.match.public });
    if (s.room?.test !== true && s.match.public?.test !== true) recordResult(res, { myId: s.me.playerId, roomMode: s.room?.mode ?? null, vs: s.room?.content?.vs ?? null, content: s.room?.content ?? null, version: isDefaultVersion(version) ? null : version, variant: s.room?.variant ?? null, now: Date.now() });
  });
  net.on('m.toast', (msg) => {
    const kind = ['info', 'success', 'warn', 'error'].includes(msg.kind) ? msg.kind : 'info';
    // msgid + params (server ≥ 0.2.0) or the text itself as a msgid, in the current language
    toast(translateWire(msg), kind);
  });
  // 被永久移出（挂机判定 / 队友投票，server Match _removeIdle）：退出房间、回大厅，并说明原因。
  // 这条只发给被移出的那个人；其他人收到的是 m.notice（afkRemoved / kickPassed）。
  net.on('m.removed', async (msg) => {
    const rounds = Number.isInteger(msg.rounds) && msg.rounds > 0 ? msg.rounds : 2;
    try { await net.request('room.leave', {}); } catch { /* already out of the room */ }
    backToLobby();
    toast(msg.reason === 'afk'
      ? t('连续 {n} 回合没有任何操作，你已被移出对局', { n: rounds })
      : msg.reason === 'kicked'
        ? t('你掉线期间被队友投票移出了对局')
        : t('你已被移出对局'), 'warn', { ttl: 10000 });
  });
  // 其他人看到的回执：谁被移出了、为什么
  net.on('m.notice', (msg) => {
    const name = typeof msg.name === 'string' && msg.name ? msg.name : t('博士');
    if (msg.kind === 'afkRemoved') toast(t('{name} 连续 {n} 回合没有任何操作，已被移出对局', { name, n: Number(msg.rounds) || 2 }), 'info', { ttl: 6000 });
    else if (msg.kind === 'kickPassed') toast(t('{name} 已被投票移出对局', { name }), 'info', { ttl: 6000 });
  });
  net.on('m.ticker', (msg) => {
    if (typeof msg.text !== 'string') return;
    const text = tickerText(msg);
    // type, player + the round it came in: a BOSS_HIT line is dropped once its boss round is over and superseded by the
    // same player's next one (ui/ticker.js tickerLineLive / tickerSupersedes)
    const type = typeof msg.type === 'string' ? msg.type : null;
    const playerId = typeof msg.playerId === 'string' ? msg.playerId : null;
    // its broadcast priority: the strip plays the highest first (ui/ticker.js enqueueTickerLines)
    const priority = Number.isFinite(msg.priority) ? msg.priority : 0;
    store.set((s) => ({ ticker: [...s.ticker.slice(-(TICKER_KEEP - 1)), { id: ++seq, text, at: Date.now(), type, playerId, round: s.match?.public?.round ?? null, priority }] }));
  });
  net.on('m.emote', (msg) => {
    try { globalThis.__SP_LAST_EMOTE = { id: msg.id, at: Date.now() }; } catch { /* ignore */ }
    store.set((s) => ({ emotes: [...s.emotes.slice(-(EMOTE_KEEP - 1)), { seq: ++seq, playerId: msg.playerId, id: msg.id, at: Date.now() }] }));
  });

  // Entering (title → lobby) while already online also needs the deep-link join.
  store.subscribe((s, prev) => {
    if (s.session.entered && !prev.session.entered) schedulePendingJoin();
    // in a room (co-op or solo, also a resumed one) a match is near: its data starts downloading
    if (s.room && !prev.room) warmGameData();
    // the match on screen is over (left, closed, kicked, a new session): a rehearsal task of it is dead, and the frame
    // that cancels it may never arrive (a disposed match sends nothing) — the page stops what it is running itself
    if (selectRoute(prev) === 'game' && selectRoute(s) !== 'game') rehearsal?.clear();
  });
}

/**
 * Download every data file of the match UI (gameComponents GAME_FILES: operators, skills, bonds, items, enemies, 特质 …)
 * and the pre-game sprites in the background once the player is in a room — a match is near (the lobby alone never
 * downloads them). The game's
 * texts are static data loaded once per page — never fetched during a match — and the match screen waits for these
 * files, so with them warmed it opens at once and no text ever appears late (user playtest #3 item 9). Idempotent (the
 * data store shares each file's promise).
 */
function warmGameData() {
  // a room with gameplay plugins: content.js downloads its content set's files instead (DESIGN §32.6). With the art list
  // in, the pre-game sprites (协议启动！ and the 请选择策略 band, ui/protocolBoot.js) start too: a solo player who starts
  // at once and skips through the briefing meets the band draft's first turn with them at hand (§35.18's leftover)
  // Another official version's room (DESIGN §35.23): its version set brings those files (content.js) — the server's
  // default ones would race it; only the art list the sprites need is fetched.
  const go = () => {
    const room = store.get().room;
    if (room?.content?.vanilla === false) return;
    if (typeof room?.version === 'string') { data.load('assets').then(() => preloadBootArt(), () => {}); return; }
    data.loadAll(GAME_FILES).then(() => preloadBootArt(), () => {});
  };
  if (typeof globalThis.requestIdleCallback === 'function') globalThis.requestIdleCallback(go, { timeout: 2500 });
  else setTimeout(go, 600);
}

// ---- UI chrome (the connection banner lives in ui/connBanner.js) -----------------------------------

// ---- 崩溃诊断：最近渲染过的组件链 ------------------------------------------------
// 为什么需要：Preact 的 `insertBefore: parameter 1 is not of type 'Node'` 只在某些瞬态下抛，
// 合成状态复现不出来，而面板原来只印 message —— 玩家截图看不出是哪棵树崩的。
// 用 Preact 的 options.__b 记一个 24 长的环形缓冲；**必须链式调用**：preact/hooks 自己也占用 __b，
// 直接覆盖会让 hooks 全废。诊断代码自己包 try/catch，永不抛。
const __crashChain = [];
const __prevBefore = options.__b;
options.__b = function __recordBefore(vnode, oldVNode) {
  try {
    const t = vnode && vnode.type;
    const name = typeof t === 'function' ? (t.displayName || t.name || 'anon')
      : (typeof t === 'string' ? t : null);
    if (name && __crashChain[__crashChain.length - 1] !== name) {
      __crashChain.push(name);
      if (__crashChain.length > 24) __crashChain.shift();
    }
  } catch { /* 诊断代码永不抛 */ }
  if (__prevBefore) __prevBefore(vnode, oldVNode);
};
/** 最近 12 个组件，用来在面板上指出崩在哪条链上（ASCII 标签：这是给维护者看的诊断信息）。 */
const crashChainText = () => __crashChain.slice(-12).join(' < ');
function ScreenCrashed({ error, reset }) {
  return html`<div class="screen crash">
    <div class="crash__box brackets">
      <${MicroLabel} tone="mint">SYSTEM FAULT<//>
      <h2>${t('界面发生错误')}</h2>
      <p class="t-lo">${String(error?.message || error).slice(0, 200)}</p>
      <p class="t-dim" data-testid="crash-chain" style="font-size:.12rem;word-break:break-all">crash-chain: ${crashChainText() || '—'}</p>
      <${Button} variant="primary" icon="refresh" onClick=${reset}>${t('重新加载界面')}<//>
    </div>
  </div>`;
}

/** 崩溃后自动重挂一次的小组件：挂载 1.2 秒后回调 onFire（达到上限就不再触发）。
 *  @param {{ tries: any, max: number, onFire: Function }} props */
function AutoRemount({ tries, max, onFire }) {
  useEffect(() => {
    if (!tries || tries.current >= max) return undefined;
    tries.current += 1;
    const id = setTimeout(() => { try { onFire(); } catch { /* ignore */ } }, 1200);
    return () => clearTimeout(id);
  }, []);
  return null;
}

function App() {
  // 自动恢复：同一次会话里的**第一次**崩溃，隔 1.2 秒换个 key 重挂整棵树。
  // 崩溃多半来自某个瞬态（某张图失败、某个面板多挂了一下、Preact 的 null 子节点），
  // 重挂一次基本都能过去；第二次还崩就停住，交给玩家点「重新加载界面」，避免无限闪烁。
  const AUTO_REMOUNT_MAX = 1;
  const autoTries = useRef(0);
  const [remount, setRemount] = useState(0);
  const route = useStore(selectRoute);
  const combatActive = useStore((s) => selectRoute(s) === 'game' && s.room?.inMatch === true
    && !s.match?.result && isCombatPhase(s.match?.public?.phase));
  const fullscreenWakeLock = useStore((s) => s.fullscreenWakeLock, Object.is, settingsStore);
  const fullscreenActive = useFullscreen();
  useScreenWakeLock(combatActive || (fullscreenWakeLock && fullscreenActive));
  useLang(); // a language switch re-renders the whole tree in place
  const [error, resetError] = useErrorBoundary((err) => console.error('[ui] screen crashed', err, '\ncrash-chain:', crashChainText()));
  const Screen = SCREENS[route] || LobbyScreen;
  // the backdrop comes after the screen (its z-index keeps it under): theme.css hides it under a screen that paints all of
  // itself with a sibling rule (§37.413)
  return html`<div class="app-root">
    ${error
      ? html`<${ScreenCrashed} error=${error} reset=${resetError} /><${AutoRemount} tries=${autoTries} max=${AUTO_REMOUNT_MAX} onFire=${() => { setRemount((n) => n + 1); resetError(); }} />`
      : html`<${Screen} key=${route + ':' + remount} />`}
    <div class="app-bg" aria-hidden="true"></div>
    <${TrustedNotice} />
    <${ConnectionBanner} />
    <${ToastHost} />
    <${UiHosts} />
    <${GuideHost} />
    <${ReleaseNotesHost} />
    <${LoadoutHost} />
    <${LobbyPluginHost} />
    <${StatsHost} />
    <${ThemeScreenHost} />
    <${VoteOverOverlays} />
  </div>`;
}

/** The room's version vote above 干员调配 / 统计数据 while one covers the room (ui/versionVote.js CoveredVersionVote). */
function VoteOverOverlays() {
  const lo = useStore((s) => !!s.open, Object.is, loadoutStore);
  const st = useStatsOpen();
  return html`<${CoveredVersionVote} covered=${lo || st} />`;
}

// ---- boot -----------------------------------------------------------------------------------------

async function waitForFonts(ms) {
  const fonts = document.fonts;
  if (!fonts || typeof fonts.load !== 'function') return;
  const loads = [
    fonts.load('900 1em "Noto Sans SC"', '卫戍协议盟约'), // i18n-ignore (font sample)
    fonts.load('700 1em "Noto Sans SC"', '开始'), // i18n-ignore (font sample)
    fonts.load('700 1em Bender', '0123456789'),
    fonts.load('700 1em Rajdhani', '0123456789'),
  ].map((p) => p.catch(() => null));
  await Promise.race([Promise.all(loads), new Promise((r) => setTimeout(r, ms))]);
}

function installGlobalErrorHandlers() {
  window.addEventListener('unhandledrejection', (ev) => {
    const err = ev.reason;
    // Media autoplay/abort rejections (audio.play() before a user gesture, interrupted loads) are
    // expected browser behaviour, not app errors: log quietly, never toast.
    if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) { console.warn('[app] ignored rejection', err.name); return; }
    console.error('[app] unhandled rejection', err);
    recordError('rejection', err);
    if (err instanceof NetError) toastError(err);
    else toast(t('发生意外错误：{error}', { error: describeError(err) }).slice(0, 120), 'error');
  });
  window.addEventListener('error', (ev) => {
    if (!(ev instanceof ErrorEvent)) return; // resource load errors are not script errors
    console.error('[app] uncaught error', ev.error || ev.message);
    recordError('error', ev.error || ev.message, ev.error ? null : `${ev.filename || '?'}:${ev.lineno || 0}:${ev.colno || 0}`);
  });
}

async function boot() {
  installGlobalErrorHandlers();
  // what this page downloads, by category, for the 问题反馈 report's traffic line (diag.js; nothing is sent anywhere)
  installTrafficMeter();
  // touch / hover / fullscreen classes, zoom-gesture blocking, rotation re-layout (ui/device.js, css/devices.css)
  installDeviceSupport();
  // 维护者 2026-11-16：把老玩家的大厅版本一次性切到服务器默认（规程·序列Ⅰ）。
  // 只跑一次；之后玩家自己选的版本会被尊重（见 versions.js migrateLobbyVersionOnce）。
  try { migrateLobbyVersionOnce(); } catch { /* 迁移失败不影响启动 */ }
  // Hashed art a player imported. HTTPS or localhost only; a failure here must not stop boot.
  void registerImportedAssetWorker();
  // A page restored from the back/forward cache has a dead socket and a stale token choice: start over.
  window.addEventListener('pageshow', (ev) => { if (ev.persisted) location.reload(); });
  // Pick this tab's reconnect token (asks other live tabs; ≤150 ms) while fonts load.
  const identityReady = identity.init();

  const pendingJoin = parseRoomParam(location.search);
  const pendingSpectate = /(?:^|[?&])spectate=1(?:&|$)/.test(location.search);
  // 这一跳是去深潜房吗（screens/entering.js 的 takeJoinDive：lobby.js 的 enterRoom 换页前留的标记）——
  // 「正在进入深潜…」要说对（维护者 2026-11-08）
  const pendingJoinDive = takeJoinDive();
  // Consume a closed-watch cleanup request exactly once on a normal game page.
  try {
    const qs = new URLSearchParams(location.search);
    const watchUrl = qs.get('adminWatch') === '1' || qs.get('watchGuest') === '1' || !!qs.get('watchToken');
    if (!watchUrl && localStorage.getItem('sp_admin_watch_cleanup') === '1') {
      localStorage.removeItem('sp_admin_watch_cleanup');
      for (const k of ['sp_watch_token', 'sp_admin_watch_code', 'sp_admin_watch_node', 'sp_admin_watch_name']) {
        localStorage.removeItem(k);
      }
      sessionStorage.removeItem('sp_admin_watch_code');
      sessionStorage.removeItem('sp_admin_watch_token');
    }
  } catch { /* ignore */ }
  const savedName = sanitizeName(identity.loadName());
  const entered = identity.wasEntered() && !!savedName;
  store.set((s) => ({
    me: { ...s.me, name: savedName },
    session: { entered },
    ui: { ...s.ui, pendingJoin, pendingSpectate, pendingJoinDive },
  }));
  const bootAdminWatch = (() => {
    try {
      const qs = new URLSearchParams(location.search);
      return qs.get('adminWatch') === '1' || qs.get('watchGuest') === '1' || !!qs.get('watchToken')
        || !!sessionStorage.getItem('sp_admin_watch_code') || !!localStorage.getItem('sp_admin_watch_code');
    } catch { return false; }
  })();
  if (!bootAdminWatch && typeof validatePendingInvite === 'function') validatePendingInvite(pendingJoin);

  wireNet();
  stripAccountResumeParam();
  installAccountObserver();
  installStatsRecorder(store); // follows the match on screen, so a 放弃模拟 can be recorded (ui/stats.js)
  // Register content-set sync before the pref syncs so room.contentReady is always sent before room.loadout / room.diy
  // when entering a room whose modded/version content set is already ready from lobby preview.
  installContent({ toast });
  installContentSet({ toast });
  installLobbyPlugins({ net, toast });
  // the loadout / 干员持有 / 自选 settings by operator, shown for the data on screen (DESIGN §35.23; a v1 store migrates)
  installSettingsViews();
  installLoadoutSync({ net });
  // 账号云端设置落盘后让 store 重读（换设备 / 多设备即时同步的基础）
  installAccountSettingsBridge();
  installOwnershipSync({ net });
  installDiySync({ net });
  // 干员皮肤 (docs/SKINS.md): keeps the server's copy of this browser's chosen appearances current (room.skins), from
  // ui/skins.js' own store — its 皮肤 section is rendered by screens/loadout.js.
  installSkinsSync({ net });
  // 名片干员 (PR #643 split 6): the operator on this browser's seat card (room.card, ui/seatArt.js cardStore) — after every
  // welcome, pick and content change, with the engine's retries (the room screen only reads and sets the pick)
  installCardSync({ net });
  // A bot prep's layout rehearsal the server offers this host's browser (DESIGN §14, SP_BOT_REHEARSAL=host on the
  // server): a same-origin module Worker simulates the candidates off the main thread and answers with its pick; a
  // browser that cannot run one answers `error` and the server rehearses itself. Nothing happens while the server
  // does not delegate. A gameplay-plugin room is never offered (the server keeps that rehearsal).
  rehearsal = installRehearsal({ net });
  net.attachBrowserHooks();
  // Audio: unlock on first gesture, BGM follows the route / match phase (js/audio.js).
  // a cosmetic plugin's sound that will not load falls back like its art (content.js, DESIGN §32 P1a)
  installAudio({ getManifest: () => data.get('assets'), subscribe: store.subscribe, getState: store.get, selectRoute, seasonOf: musicSeason, settings: settingsStore.get(),
    onFailed: (url) => cosmetics.fail(url) });
  // …and the music follows the art: the screen's track again when the cosmetic layers change its URLs.
  // installAudio runs before assets load, so the seasons key is chosen again once the manifest is in: a version id
  // only when that file lists audio.seasons[<id>] (versions.js musicSeason). A missing file leaves the key alone.
  cosmetics.subscribe(() => audio.refreshBgm());
  data.subscribe((name) => {
    if (name !== 'assets') return;
    const manifest = data.get('assets');
    if (!manifest || typeof manifest !== 'object') return;
    audio.setSeason(musicSeason(store.get(), manifest));
  });
  // 自定义大厅背景与音乐 (ui/lobbyMedia.js): the player's own files of this browser, the music from the title on
  installLobbyMedia();
  data.load('assets').catch(() => {});
  // Warm the data cache in the background (missing files are tolerated).
  data.loadAll('config').catch(() => {});
  // Optional local-client art manifest (emotes, tutorial pages, official UI sprites; DESIGN §13).
  data.load('local').catch(() => {});

  const connectWhenReady = identityReady.then(() => {
    if (entered) net.setName(savedName);
    else net.connect();
  });
  // the language (and its UI translations) before the first render: no Chinese flash for an English player
  const langReady = initLang().catch((err) => console.warn('[app] language setup failed', err));
  await Promise.all([waitForFonts(1200), connectWhenReady, langReady]);
  const root = document.getElementById('app');
  render(html`<${App} />`, root);

  const splash = document.getElementById('boot');
  if (splash) {
    splash.classList.add('is-done');
    setTimeout(() => splash.remove(), 300);
  }
  // 启动成功：通知 boot.js 清掉「首屏加载失败重试计数」。
  // 那个计数只该在连续失败时累加，成功一次就该归零，否则玩家网络抖过一次后，
  // 之后每次刷新都会被直接判到错误页（表现为「一直刷新都不能好」）。
  try { document.dispatchEvent(new Event('sp-boot-ok')); } catch { /* ignore */ }
  try { sessionStorage.removeItem('sp_boot_retry'); } catch { /* ignore */ }
  globalThis.__SP__ = { store, net, data, version: 1 };
  // 登录 / 注册前置（维护者 2026-11-16；docs-plan/login-design + 开场动画与登录前置-预案）：
  //   [登录 / 注册] → [点击进入] → [开场动画] → [原标题页：代号 + 开始] → [大厅]
  // 这里必须在片头**之前**：没登录就先挡在第一屏，登录/注册/游客访问之后才轮到 entryFilm 的
  // 「点击进入」卡片。已登录（有 cookie 会话）或本标签页选过游客访问时直接跳过，不多闪一帧。
  const authGate = import('./ui/authGateHost.js')
    .then((m) => {
      // 「登出」之后再登录（matchmaker 注入的 account-title.js 里那个按钮）走这个全局函数
      m.installAuthGateOpener();
      return m.ensureAuthGate();
    })
    .catch((err) => { console.warn('[app] login gate unavailable', err); return 'off'; });
  const entryFilm = authGate
    .then(() => import('./ui/entryFilm.js'))
    .then((m) => m.playEntryFilm({
      skip: () => selectRoute(store.get()) === 'game',
      regulation: () => seasonOf(startupVersion(store.get())) === REGULATION_SEASON,
    }))
    .catch((err) => console.warn('[app] entry film unavailable', err));
  globalThis.__SP__ = { store, net, data, authGate, entryFilm, version: 1 };
  // A page keeps the modules it imported at load time for its whole lifetime, so a deploy cannot reach an open tab
  // (ui/buildGuard.js): watch `/healthz.build`. Never reload on our own: show the banner and let the player press
  // 刷新页面, so leaving a room or visiting the lobby is not turned into an unexplained refresh.
  const adminWatchPage = (() => {
    try {
      const qs = new URLSearchParams(location.search);
      return qs.get('adminWatch') === '1' || qs.get('watchGuest') === '1' || !!qs.get('watchToken')
        || !!sessionStorage.getItem('sp_admin_watch_code') || !!localStorage.getItem('sp_admin_watch_code');
    } catch { return false; }
  })();
  const recentlyLeftWatch = (() => {
    try {
      const at = Number(localStorage.getItem('sp_admin_watch_closed_at') || 0);
      return at > 0 && Date.now() - at < 10 * 60_000;
    } catch { return false; }
  })();
  try {
    let buildGuard = null;
    // 「正开着对局」时把当前节点写进 sp_sticky cookie，离开时删掉。
    // nginx 靠它决定「cookie 指向旧代码节点时还要不要粘住这个人」（见 ui/stickyNode.js）。
    // admin 观战页不写：观战者本来就没在对局里，写了反而会把观战页钉在旧节点上。
    if (!adminWatchPage) startStickyNode(store, { selectRoute });
    if (!adminWatchPage && !recentlyLeftWatch) buildGuard = startBuildGuard({
      inMatch: () => selectRoute(store.get()) === 'game',
      // never reload the page on our own
      reload: () => { store.patch('ui', { buildStale: true }); },
      onStale: () => { store.patch('ui', { buildStale: true }); },
      // the same /healthz names how many plugins the server has: the title screen shows it before any hello
      onHealth: (h) => {
        const n = pluginCount(h.content), notices = h.content?.notices === true;
        if (n !== store.get().installedPlugins || notices !== store.get().installedNotices) store.set({ installedPlugins: n, installedNotices: notices });
      },
    });
    if (buildGuard) {
      // 离开房间 / 对局结束时，只清掉「刚才那局留下的」刷新提示，**不要停掉监控**。
      //
      // ★ 2026-10-31 修正（维护者要求：大厅、房间等待中也要提示更新）：
      //   以前这里是 buildGuard.stop() —— 一离开房间就再也不检查版本了，
      //   于是「在大厅/房间里等更新」的人永远收不到提示，只有正在打对局的人才会被拦。
      //   现在改成：停一次即时检查的标记清空，然后**继续监控**（重新开始比对 build）。
      //   这样人回到大厅后，服务器一换版，横幅照样会出现在大厅里。
      window.addEventListener('sp-room-left', () => {
        try {
          // ★ 2026-10-31 第二次修正（维护者要求：对局中不弹，大厅/房间/结算才弹）。
          //   这里**不要再清 stale**。以前是 reset()（清 stale），但：
          //     · 现在对局中本来就不显示这条提示，所以「上一局留下的提示」不存在了；
          //     · 清了反而会抹掉「离开房间后大厅里该出现的提示」，
          //       而 known 还是旧 build，要再攒 2 次确认（约 2 分钟）才能重新触发，
          //       中间这段时间玩家在大厅/结算页什么也看不到。
          //   所以改成 resume()：只确保监控没停，**保留「服务器已更新」这个结论**。
          buildGuard.resume?.();
        } catch { /* ignore */ }
      });
      // A normal tab already open while the admin watches must also stop its build guard
      // when the watch closes (the marker is written by the watch tab).
      window.addEventListener('storage', (ev) => {
        if (ev.key !== 'sp_admin_watch_closed_at' || !ev.newValue) return;
        try { buildGuard.stop(); } catch { /* ignore */ }
        store.patch('ui', { buildStale: false });
      });
    }
  } catch (err) {
    console.warn('[app] build guard failed to start', err);
  }
}

boot().catch((err) => {
  console.error('[app] boot failed', err);
  const el = document.getElementById('boot-err');
  if (el) el.textContent = t('启动失败，请刷新页面重试');
});