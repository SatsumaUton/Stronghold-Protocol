// Account takeover: after another device claims this account's seat, this tab becomes a read-only
// spectator of the same room instead of being logged out. The account cookie is untouched.
import { identity, net } from '../net.js';
import { store } from '../store.js';
import { toast } from './toasts.js';
import { findAccountRoom, roomNodeLabel } from './accountRoom.js';
import { t } from '../../../shared/i18n.js';

let installed = false;
let pendingRoom = null;
let resumePromise = null;
let autoRedirected = false;
let silentResume = false;
let resumePendingTimer = null;
const RESUME_HOP_KEY = 'sp.accountResumeHopAt';
/**
 * `__SP_ACCOUNT_RESUME_PENDING` 的**唯一**写入口，带看门狗。
 *
 * ★ 2026-12-10（玩家反馈「在确认本局信息界面误关窗口后重开，一直卡在进入房间的加载界面」）：
 *   这个标记是给 main.js 的 `/r/CODE` 深链看的 —— 它为真时 schedulePendingJoin 不会去 room.join。
 *   以前有两条路会把它设成 true 却**永远不清**：
 *     · installAccountObserver 在 autoResume 时先置 true，可 tryAuto 一旦因为「账号令牌还没到」
 *       直接 return，就再没人清它；
 *     · 页面带着恢复意图换了节点，令牌却没回来（账号会话过期 / 未登录）。
 *   于是深链的「待加入」一直等一个永远不结束的恢复，重试耗尽后页面就停在 `entering`。
 *   现在：每次置 true 都挂一个看门狗（一次恢复请求的最坏耗时 6+8+8 秒之外再留余量），
 *   到点一定清掉，最坏也只是回到大厅，不会永久卡住。
 */
const RESUME_PENDING_MAX_MS = 30_000;
function setResumePending(on) {
  if (resumePendingTimer) { clearTimeout(resumePendingTimer); resumePendingTimer = null; }
  try { window.__SP_ACCOUNT_RESUME_PENDING = !!on; } catch { /* ignore */ }
  if (!on) return;
  resumePendingTimer = setTimeout(() => {
    resumePendingTimer = null;
    try { window.__SP_ACCOUNT_RESUME_PENDING = false; } catch { /* ignore */ }
  }, RESUME_PENDING_MAX_MS);
  // 后台标签页的定时器可能被节流：不主动 unref（浏览器没有这个概念），到点自然会跑。
}

function watchExitRecent(ms = 60_000) {
  try {
    const at = Number(localStorage.getItem('sp_admin_watch_closed_at') || 0);
    return at > 0 && Date.now() - at < ms;
  } catch { return false; }
}

function clearResumeFlags() {
  try {
    sessionStorage.removeItem('sp.accountResume');
    sessionStorage.removeItem('sp.accountResumeSilent');
    sessionStorage.removeItem(RESUME_HOP_KEY);
  } catch { /* ignore */ }
  setResumePending(false);
}

async function accountRoomCode() {
  try {
    const r = await fetch('/mm/api/account/room', { credentials: 'same-origin', cache: 'no-store' });
    if (!r.ok) return null;
    const j = await r.json();
    return typeof j?.room?.code === 'string' ? j.room.code : null;
  } catch { return null; }
}

/**
 * 换设备接管：把服务端刚轮换出来的座位 token 收归本页，然后用它重连把座位接过来。
 *
 * ★ 2026-10-27 修复（玩家反馈「换设备点恢复对局，一直卡在正在进入模拟…」）：
 *   这里原来写的是 `identity.adopt(msg.token)`，但 `identity` **根本没有 adopt 这个成员**
 *   （net.js 的 createIdentity 只暴露 saveToken / rejectToken / getToken / getTokenClaim …），
 *   于是每次接管都抛 TypeError：token 从没被采用 → 不重连 → 服务端不会再推 room.state →
 *   前端永远停在「正在进入模拟」。而且异常是从 net 事件回调里抛出的，
 *   `done()` 不会被调用，只能等 8 秒超时，玩家看到的就是转圈然后卡死。
 *
 *   正确做法：用 saveToken 收下 token（它会写 sessionStorage、更新 owned/current，
 *   让下一次 hello 带上这个 token 走到 registry.byToken 拿回原会话与座位）。
 */
function adoptAccountSeat(msg) {
  if (!msg || typeof msg.token !== 'string' || !msg.token) return false;
  try {
    identity.saveToken(msg.token);
  } catch (e) {
    console.warn('[account] 收下座位 token 失败', e);
    return false;
  }
  /**
   * ★ 2026-12-10（对局进行中 `room.join` 接管）：服务端把座位**原来那个** playerId 交回来，
   *   房间与对局的每一帧都以它为准。本页刚拿到的 welcome 是另一个 id，若直接重连，
   *   `main.js onWelcome` 会把「prevId ≠ 新 playerId」判成服务端会话重置，退回大厅
   *   （`sessionResetNotice` + `backToLobby`），刚接管的房间与对局就全被清掉。
   *   所以先把本页认作原 id：重连后的 welcome 与它一致，走「恢复会话」那条分支。
   */
  if (typeof msg.playerId === 'string' && msg.playerId) {
    try { net.playerId = msg.playerId; } catch { /* ignore */ }
    try { store.patch('me', { playerId: msg.playerId }); } catch { /* ignore */ }
  }
  identity.setEntered(true);
  store.patch('session', { entered: true });
  // 重连：新的 hello 会带上刚保存的 token，服务端 byToken 命中原会话 → 推 room.state / resync。
  try {
    net.close();
    net.setName(msg.name || net.name);
    net.connect();
  } catch (e) {
    console.warn('[account] 接管后重连失败', e);
    return false;
  }
  return true;
}

/** 等 socket 进入 online 的最长时间：页面刚打开时 hello 可能还没走完。 */
const RESUME_WAIT_ONLINE_MS = 6000;
/** 单次 account.resume 的等待上限（服务端处理 + 回包）。 */
const RESUME_TIMEOUT_MS = 8000;

/**
 * Ask the current node for this account's seat; resolves only after the takeover event was adopted.
 *
 * 这里修过三个会让「恢复对局」莫名其妙失败的问题：
 *
 * 1) **socket 还没 online 就发请求**。刚打开页面时 hello/welcome 可能还没完成，
 *    服务端这时收到的 account.resume 里 session.accountId 还是空的（或根本没建会话），
 *    于是回 'account login required' / 'guest cannot resume'。
 *    现在先等 net 进入 online（最多 RESUME_WAIT_ONLINE_MS），等不到才算失败。
 *
 * 2) **accountToken 还没送到服务端**。令牌由账号接口异步取回后随 hello 补发，
 *    比 socket 连上更晚。令牌没到时 resumeAccount 会把我们当游客拒绝。
 *    现在要求 window.__SP_ACCOUNT_TOKEN 已存在再发（同样有上限）。
 *
 * 3) **3.5 秒就放弃**。跨境/弱网下服务端回包经常超过 3.5 秒，
 *    以前会在回来的前一刻主动 reject，前端于是以为"对局没了"。
 *    现在放到 RESUME_TIMEOUT_MS，并且在超时后**重试一次**
 *    （服务端 resumeAccount 是幂等的：拿不到候选会话就拒绝，不会重复占用座位）。
 */
export function requestAccountResume() {
  if (resumePromise) return resumePromise;
  setResumePending(true);

  const waitFor = (pred, ms) => new Promise((resolve) => {
    if (pred()) { resolve(true); return; }
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (pred()) { clearInterval(iv); resolve(true); return; }
      if (Date.now() - t0 >= ms) { clearInterval(iv); resolve(false); }
    }, 100);
    // 同时监听状态变化，比轮询更早反应
    try {
      const off = net.on('status', () => { if (pred()) { clearInterval(iv); off(); resolve(true); } });
    } catch { /* ignore */ }
  });

  const attempt = () => new Promise((resolve, reject) => {
    let off = () => {};
    let timer = null;
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      off();
      fn(value);
    };
    off = net.on('account.resume', (msg) => {
      // adoptAccountSeat 内部已经不再抛异常，但这里再兜一层：
      // 以前它抛 TypeError 时 done() 不会被调用，只能干等 8 秒超时，玩家看到的就是卡住。
      let ok = false;
      try { ok = adoptAccountSeat(msg); } catch (e) { console.warn('[account] 接管失败', e); }
      if (ok) done(resolve, msg);
      else done(reject, new Error('seat token missing'));
    });
    timer = setTimeout(() => done(reject, new Error('account resume timeout')), RESUME_TIMEOUT_MS);
    net.request('account.resume').catch((e) => done(reject, e));
  });

  resumePromise = (async () => {
    try {
      // 1+2：等 online 且令牌已就绪
      const ready = await waitFor(
        () => net.status === 'online' && !!window.__SP_ACCOUNT_TOKEN,
        RESUME_WAIT_ONLINE_MS,
      );
      if (!ready) {
        // 令牌或连线没到位：这不是"对局没了"，属于可重试的暂时状态
        const e = new Error('account resume not ready');
        e.code = 'NOT_READY';
        e.detail = { online: net.status === 'online', token: !!window.__SP_ACCOUNT_TOKEN };
        throw e;
      }
      try {
        return await attempt();
      } catch (e1) {
        // 超时/连接抖动才重试；服务端明确拒绝（无候选会话、游客）重试也没用
        const code = String((e1 && (e1.code || e1.message)) || '');
        const retriable = /timeout|DISCONNECTED|REPLACED/i.test(code);
        if (!retriable) throw e1;
        await new Promise((r) => setTimeout(r, 400));
        return await attempt();
      }
    } finally {
      setResumePending(false);
      resumePromise = null;
    }
  })();

  return resumePromise;
}

function autoResumeFromQuery() {
  // ★ 2026-10-27：**不再有任何"页面自己发起"的恢复 / 跳转**。
  // 玩家要求：「需要自己手动点恢复对局才跳转，包括换设备的情况」。
  //
  // 但有一条例外必须保留：玩家点了「恢复对局」按钮，而座位在**另一个节点**上时，
  // 按钮会把页面送到 /r/CODE?accountResume=1。落地后必须再发一次 account.resume
  // 才能把已开局的对局接回来（room.join 对已开局的房间只回 ROOM_STARTED）。
  //
  // 区分「玩家刚点的」和「以前那套自动跳的」靠**一次性标记**：
  //   * 跳转前 ui/resumeMatch.js 写入 sp.accountResume=1，
  //   * 这里读一次就立刻删掉 —— 所以之后刷新页面、换设备打开，都不会再自动恢复。
  // 不再信任 URL 上的 accountResume 参数（它可以被收藏、被分享、被回退带回来）。
  let wanted = false;
  try {
    wanted = sessionStorage.getItem('sp.accountResume') === '1';
    silentResume = false;
    sessionStorage.removeItem('sp.accountResume');
    sessionStorage.removeItem('sp.accountResumeSilent');
    sessionStorage.removeItem('sp.accountResumeHopAt');
  } catch { /* ignore */ }
  try {
    const params = new URLSearchParams(location.search);
    if (params.has('accountResume')) {
      params.delete('accountResume');
      const q = params.toString();
      history.replaceState(null, '', location.pathname + (q ? '?' + q : '') + location.hash);
    }
  } catch { /* ignore */ }
  return wanted;
}

export function installAccountObserver() {
  if (installed) return;
  // 隐身观战页（?adminWatch=1 / watchGuest / watchToken）**不自动恢复玩家账号**，也不弹
  // 「恢复对局」提示；但账号身份仍然要同步：最高管理员（owner）要能在隐身观战里打开
  // 游戏内管理工具，服务端也得知道这个会话是 owner。
  // ★ 2026-12-22：以前这里整段 return，把下面的「令牌到达后重新握手」也一起跳过了。
  //   首帧 hello 往往早于 account-title.js 的 /api/auth/me（令牌是异步补发的），
  //   于是服务端把 owner 当成游客 —— 隐身观战里所有管理工具都回 TEST_FORBIDDEN。
  //   现在只跳过 auto-resume，保留身份 / 令牌的握手同步。
  const watchOnly = (() => {
    try {
      const qs = new URLSearchParams(location.search);
      return qs.get('adminWatch') === '1' || qs.get('watchGuest') === '1' || !!qs.get('watchToken')
        || !!sessionStorage.getItem('sp_admin_watch_code') || !!localStorage.getItem('sp_admin_watch_code')
        || watchExitRecent();
    } catch { return false; }
  })();
  if (watchOnly) clearResumeFlags();
  installed = true;
  const log = (event, extra = {}) => {
    try { (window.__SP_AUTO_LOG ||= []).push({ event, at: Date.now(), ...extra }); } catch { /* ignore */ }
  };
  const autoResume = !watchOnly && autoResumeFromQuery();
  log('install', { autoResume, token: !!window.__SP_ACCOUNT_TOKEN, status: net.status });
  let autoWanted = autoResume;
  let autoAttempts = 0;
  /** 「恢复对局失败」这条提示在本页面周期内只弹一次（tryAuto 有多处触发点，见下方去重注释）。 */
  let resumeFailShown = false;
  if (autoResume) {
    // A fresh device can be sitting on the title screen: net is only connected, not online, until
    // the player enters. Enter the lobby with the account name so account.resume can be sent.
    try {
      identity.setEntered(true);
      store.patch('session', { entered: true });
      if (!net.name && window.__SP_ACCOUNT_USER) net.setName(window.__SP_ACCOUNT_USER);
    } catch { /* ignore */ }
  }
  // Block the /r/CODE pending-join from creating a second seat before account.resume runs.
  if (autoResume) { setResumePending(true); }
  const tryAuto = () => {
    if (!autoWanted) return;
    if (watchExitRecent()) { autoWanted = false; clearResumeFlags(); log('watch-exit-cooldown'); return; }
    // 令牌迟迟不来时不能把 __SP_ACCOUNT_RESUME_PENDING 一直留着：那会让 /r/CODE 的待加入
    // 永远等着。已经确认「没有账号」（__SP_ACCOUNT_USER 也为空）就直接收尾；只是令牌晚到
    // （账号还在）则继续等 —— setResumePending 的看门狗会兜住最坏情况。
    if (!window.__SP_ACCOUNT_TOKEN) {
      log('no-token');
      if (!window.__SP_ACCOUNT_USER) {
        autoWanted = false;
        setResumePending(false);
      }
      return;
    }
    if (autoAttempts >= 4) { autoWanted = false; setResumePending(false); log('gave-up'); return; }
    if (net.status !== 'online' && window.__SP_ACCOUNT_USER) {
      // The title screen has not entered the lobby yet on a target page restored from the account path.
      try {
        identity.setEntered(true);
        store.patch('session', { entered: true });
        if (!net.name) net.setName(window.__SP_ACCOUNT_USER);
      } catch { /* ignore */ }
    }
    autoAttempts++;
    log('request', { attempt: autoAttempts, status: net.status });
    requestAccountResume().then(() => { autoWanted = false; silentResume = false; log('success'); try { sessionStorage.removeItem(RESUME_HOP_KEY); } catch { /* ignore */ } }).catch(async (e) => {
      log('failed', { attempt: autoAttempts, code: e?.code || String(e?.message || e) });
      // NOT_READY = socket 还没 online 或 accountToken 还没送到。
      // 这不是"对局没了"，**绝不能**拿它去跳转 /r/CODE 或弹"对局已结束"——
      // 以前没有这个分支，页面刚打开时几乎必踩：请求在令牌到达前发出，被服务端当游客拒绝，
      // 前端随即判定恢复失败并给出误导性提示（玩家看到的"刷新后恢复对局失败"多半就是这么来的）。
      // 现在只是等一会儿再试，次数与 tryAuto 共用一个上限。
      if (e && e.code === 'NOT_READY') {
        if (autoWanted && autoAttempts < 4) setTimeout(tryAuto, 800);
        else { autoWanted = false; setResumePending(false); log('not-ready-gave-up'); }
        return;
      }
      // ★ 这里原来是「跳一次 /r/CODE 再去恢复」的自动跳转，已整段删除（2026-10-27）。
      //   玩家要求恢复对局必须自己点按钮，任何自动跳转都不要。
      //   现在失败就如实告诉玩家，由他决定要不要点大厅的「恢复对局」按钮。
      // The first request can race the signed-token reconnect (the session was still a guest).
      // Retry a few times; the target node may also be restoring the room.
      if (autoWanted && autoAttempts < 4) setTimeout(tryAuto, 700);
      else {
        autoWanted = false;
        setResumePending(false);
        // A local refresh is silent: never tell the player something is wrong for their own reload.
        if (!silentResume) {
          // 2026-11-08（玩家反馈「跨设备恢复对局只看到『当前节点没有可恢复的账号对局』」）：
          // 这句话以前是死胡同 —— 座位在**另一台节点**上时，玩家不知道该去哪，只能再点一遍
          // 「恢复对局」碰运气。现在查一下房间目录（/mm/api/account/room），把房间号和节点说出来，
          // 并指明下一步：大厅右上角「恢复对局」→「去该房间所在节点继续」。
          //
          // ★ 2026-11-08 晚（维护者：「第 N 台节点应该改成 XXX 节点，因为玩家又不知道每个节点的编号」）：
          //   节点**编号**只给程序用来拼 `?room=&n=`，说给玩家的必须是**节点名**（顶栏那颗状态胶囊
          //   上的「维多利亚 · 正常」）。matchmaker 现在一起下发 `room.nodeName`；老服务端没有名字时
          //   就说「不在当前节点上」，绝不把「第 26 台节点」这种编号丢给玩家。
          let room = null;
          try { room = await findAccountRoom(); } catch { room = null; }
          if (room && room.code) {
            const where = roomNodeLabel(room);
            toast(where
              ? t('对局还在：房间 {code} 在「{node}」节点上。点大厅右上角的「恢复对局」即可直接过去。', { code: room.code, node: where })
              : t('对局还在：房间 {code}。它不在当前节点上，点大厅右上角的「恢复对局」即可直接过去。', { code: room.code }), 'warn', { ttl: 12000 });
          } else {
            toast(t('当前节点没有可恢复的账号对局'), 'warn');
          }
        }
      }
    });
  };
  net.on('status', (snap) => {
    if (snap && snap.status === 'online') { log('status-online'); setTimeout(tryAuto, 500); }
  });
  // ★ 2026-12-10（对局进行中 room.join 接管）：服务端在同账号接管一个**正在对局**的座位时，
  //   不会改座位的 playerId（那会让对局帧发给一个不存在的座位），而是把原来的身份
  //   （token + 旧 playerId）推到这里，让本页用旧身份重连。请求期的临时监听
  //   （requestAccountResume 的 attempt）优先；它挂着时这里不抢。
  net.on('account.resume', (msg) => {
    if (resumePromise) return;
    try { adoptAccountSeat(msg); } catch (e) { console.warn('[account] 主动接管失败', e); }
  });
  // 账号令牌（含管理员/服主角色）通常晚于 WebSocket 就绪到达。首帧 hello 里
  // 没有令牌时，服务端的 session.admin 会一直是 false：管理员建房就不再有
  // 「不自动销毁」，维护开关也会把管理员一起拦住。所以令牌一到就重新握手，
  // 把身份补给服务端（服务端接受同一连接上的重复 hello 并重新同步）。
  // 重要：只在「身份材料真的变了」时重发 hello。
  // account-title.js 的 render() 会反复派发 sp:account-changed，而每次 hello 都会让服务端回一个
  // welcome，welcome 又会触发所有设置（调配/持有/自选/名片/皮肤）重发一遍 —— 结果是界面没改任何东西
  // 也在持续上传。这里用签名去重：令牌 + 角色都没变化就跳过。
  let lastHandshakeSig = null;
  const rehandshakeForAccount = (force = false) => {
    let tok = '';
    let role = '';
    try {
      tok = typeof window.__SP_ACCOUNT_TOKEN === 'string' ? window.__SP_ACCOUNT_TOKEN : '';
      role = window.__SP_ACCOUNT_ROLE || '';
      const adm = typeof window.__SP_ADMIN_TOKEN === 'string' ? window.__SP_ADMIN_TOKEN : '';
      const sig = `${role}|${tok ? tok.length + ':' + tok.slice(-16) : ''}|${adm ? adm.length : 0}`;
      if (!force && sig === lastHandshakeSig) return;   // 身份没变：不重发
      lastHandshakeSig = sig;
    } catch { /* 隐私模式：照常发一次 */ }
    try {
      // 先确保 net 有名字：rehandshake() 在 net.name 为空时直接返回 false，
      // 而账号名往往比页面启动晚到（client.js 启动时可能还取不到名字）。
      // 这里补一层，避免「有账号令牌却因为没有名字而永远握不上手」。
      if (!net.name) {
        const nm = (window.__SP_ACCOUNT_USER || '').trim();
        if (nm) net.setName(nm);
      }
      const sent = net.rehandshake();
      log('rehandshake', { sent, role: role || null });
    } catch { /* ignore */ }
  };
  window.addEventListener('sp-account-token', () => { log('token-event'); rehandshakeForAccount(); setTimeout(tryAuto, 800); });
  // 角色变量可能比令牌事件更晚写（account-title.js 在 render() 里才赋值）。
  // 监听派发事件 + 首帧后再补两次，覆盖「令牌早到、角色晚到」和「令牌晚到」两种顺序。
  // 这三次都可能因签名相同而被跳过，只有真正拿到新身份才会握手。
  window.addEventListener('sp:account-changed', () => rehandshakeForAccount());
  setTimeout(() => rehandshakeForAccount(), 1000);
  setTimeout(() => rehandshakeForAccount(), 3000);
  // The status/welcome events can fire before this listener when the page is restored from bfcache;
  // a couple of delayed attempts make the target page deterministic.
  if (autoResume) { setTimeout(tryAuto, 1200); setTimeout(tryAuto, 3500); }
  // ★ 这里原来有一整套「刷新 / 打开页面就自动探测账号房间并跳过去」的逻辑
  //   （reloadNav / bootProbe / isHistoryNav / maybeAutoResumeOnReload 里的 location.assign）。
  //   2026-10-27 按玩家要求整段删除：**换设备、刷新、重新打开页面都不再自动跳转**。
  //   恢复对局只有一条路 —— 大厅「恢复对局」按钮（ui/resumeMatch.js），由玩家亲手点。
  //   副作用提醒：以前这套逻辑会在换设备打开页面时把原设备顶下线，删掉后不会再有。 
  net.on('account.detached', (msg) => {
    pendingRoom = typeof msg?.roomCode === 'string' ? msg.roomCode : pendingRoom;
    if (!pendingRoom) return;
    // ★ 这里以前会「重连 → 用 room.spectate 降级成旁观」，结果是必然失败：
    //   接管走的是同一个账号，房间里那个座位（现在是新设备的）accountId 还是自己，
    //   room.spectate 的 accountRoomConflict 会判成「该账号已在其他房间中」→ SESSION_IN_USE，
    //   前端只能报「观战席不可用」。玩家实测看到的就是
    //   「对局已转移到另一设备，当前设备改为只读观战」+「对局已转移，但观战席不可用」两条。
    //
    //   现在按「一台设备占用一个对局」的既定规则处理：这台设备已经让位，就回大厅，
    //   不再尝试旁观自己的座位 —— 想在这台继续玩，刷新页面走正常的恢复流程即可。
    pendingRoom = null;
    // ★ 2026-10-30 按维护者要求改：被接管时**不再只弹一条 8 秒就消失的 toast**。
    //   那句话说「请刷新页面」，可刷新后这台设备还是回不到对局（座位已经被另一台占着），
    //   玩家只能自己在大厅里找「恢复对局」按钮 —— 找到了是运气，找不到就以为对局丢了。
    //
    //   现在留下一个**本标签页周期内常驻**的标记（sessionStorage，与「一次性意图」
    //   sp.accountResume 不同，它表达的是「这台设备现在有一局可以抢回来」）：
    //     * ui/resumeMatch.js 读到它 → 按钮高亮并显示提示条
    //     * 玩家点下「恢复对局」并成功 → 由 resumeMatch.js 清掉
    //   只写 sessionStorage：刷新后仍在（刷新是同一台设备），换标签页不继承。
    try { sessionStorage.setItem('sp.resumeAvailable', '1'); } catch { /* 隐私模式 */ }
    try { window.dispatchEvent(new Event('sp-resume-available')); } catch { /* ignore */ }
    toast(t('对局已在另一设备/标签页继续。要在这台切回来，点大厅右上角的「恢复对局」。'), 'warn', { ttl: 12000 });
    try { store.set({ room: null, match: null }); } catch { /* ignore */ }
    try { store.patch('ui', { pendingJoin: null, restoring: false }); } catch { /* ignore */ }
    for (const id of ['mm-overlay', 'mm-back', 'mm-room-timer']) {
      try { document.getElementById(id)?.remove(); } catch { /* ignore */ }
    }
  });
  net.on('welcome', () => {
    // 旧的「被接管后重连 → room.spectate 降级旁观」分支已经整段删掉：
    // 那个旁观请求必然被 accountRoomConflict 拒成 SESSION_IN_USE（座位还是同一个账号的），
    // 玩家只会看到「对局已转移，但观战席不可用」。现在这台设备直接回大厅，
    // 想继续玩就刷新页面走正常的对局恢复。
    if (autoResume) {
      // The account-title script may still be fetching /auth/me; the status/token retries above
      // wait for the signed token and the next online/welcome cycle.
      tryAuto();
    }
  });
}
