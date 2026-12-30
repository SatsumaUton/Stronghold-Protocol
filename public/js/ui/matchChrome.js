// Chrome shared by every in-match screen: the step header of the pre-game screens (exit + ping +
// difficulty | "1/2 确认本局信息" | countdown) and the exit flow (confirm with 暂离 / 放弃, AI 托管 overlay).
//
// 暂离 (co-op): turns on AI 托管 (g.autoplay on) so the seat keeps playing; the overlay's 返回模拟 turns it
// off. 放弃模拟: g.leave (room.leave when no match remains), back to the lobby.

import { useState } from '../../vendor/hooks.module.v2.js';
import { html, Button, Modal, PingPill, DifficultyTag, Countdown, MicroLabel } from './components.js';
import { actions } from './gameActions.js';
import { toastError } from './toasts.js';
import { identity, net } from '../net.js';
import { store, useStore, shallowEqual, emptyMatch, createStore, isSpectating } from '../store.js';
import { GIcon } from './gameComponents.js';
import { GuideButton } from './guide.js';
import { recordQuit } from './stats.js';
import { t, tParts, N_ } from '../../../shared/i18n.js';
import { TestMark } from './testConsole.js';
import { diveStartedPub, diveSpectatorExit } from './diveWords.js';
import { ladderName } from './hud.js';

/**
 * Exit dialog lines. 放弃模拟 ends the run on the server as 'abandoned' and returns to the
 * lobby straight away — no settlement screen follows, so the solo text must not promise one.
 */
export const EXIT_TEXT = Object.freeze({
  soloRest: N_('独立模拟的休整期没有时间限制，你可以随时继续。'),
  soloQuit: N_('放弃模拟将立即结束本局并返回大厅，本局进度不会保留，也不会进行结算。'),
});

/**
 * Is the match on screen a 「深渊回响」 deep dive? (the room's variant, or the running match's public frame)
 * @param {any} s store state
 */
export const isEchoRun = (s) => s?.room?.variant === 'deepecho' || !!s?.match?.public?.echo?.deepecho;
/** The same, as a hook. */
export const useEchoRun = () => useStore(isEchoRun);

/**
 * The exit flow's wording. 深渊回响 is a deep dive, not a 模拟: the same 暂离 / 放弃 flow keeps its buttons, but they say
 * 深潜 instead (maintainer 2026-11-06: "深渊回响中的退出按钮改一下，不再是模拟了").
 * @param {boolean} echo whether this match is a 深渊回响 deep dive
 */
export const exitWords = (echo) => (echo
  ? {
    title: N_('离开深潜'), micro: 'LEAVE DEEP DIVE', quit: N_('放弃深潜'), back: N_('返回深潜'),
    soloRest: N_('深潜的休整期没有时间限制，你可以随时继续。'),
    // 2026-11-07 晚：放弃深潜不再「直接离开不结算」，而是走「主动放弃」——单/双人立刻结算，
    // 多人全员投票；发起入口就是左上角这个对话框（原来另做的抽屉入口已删）。
    soloQuit: N_('放弃深潜会立刻结算本次深潜并显示结算界面（深度、祝福、盟约都会保留在结算里）。'),
    quitLine: N_('{quit}：需要全队投票 —— 所有存活玩家都同意后才会结算；有人不同意或 30 秒未投完则继续深潜。'),
    quitElsewhere: N_('现在不在休整期：{quit} 会直接退出本次深潜，不会结算（想结算请等休整期）。'),
    voteLine: N_('「放弃深潜」的投票正在进行：已同意 {n}/{m}，所有存活玩家都同意后立刻结算。'),
  }
  : {
    title: N_('离开模拟'), micro: 'LEAVE SIMULATION', quit: N_('放弃模拟'), back: N_('返回模拟'),
    soloRest: EXIT_TEXT.soloRest,
    soloQuit: EXIT_TEXT.soloQuit,
    quitLine: N_('{quit}：离开后无法返回本局，你的干员将回到共享卡池。'),
  });

/** Local "暂离 / AI 托管" flag (the server keeps no per-client autoplay view). */
export const awayStore = createStore({ away: false });

/**
 * Whether a store change ends the match the 暂离 flag belongs to: its state was cleared (result → 返回同盟, 放弃模拟, a
 * new match starting, the room closing, a new server session) or its settlement arrived. The next match must never
 * open under the previous one's "AI 托管中" overlay (the server starts every match with autoplay off).
 * @param {any} s store state
 * @param {any} prev previous store state
 */
export const awayEnds = (s, prev) => (!!prev?.match?.public && !s?.match?.public) || (!!s?.match?.result && !prev?.match?.result);
store.subscribe((s, prev) => { if (awayStore.get().away && awayEnds(s, prev)) awayStore.set({ away: false }); });

/**
 * Leave the match for good (g.leave, room.leave if it has already ended), then drop local room/match state. The server sends a leaver no
 * settlement, so the page records the match itself before it is cleared (本机统计, ui/stats.js recordQuit: a 中途退出
 * entry of the history; it counts only when a round had been cleared) — once the leave went through.
 * @returns {Promise<void>}
 */
export async function quitMatch() {
  const before = store.get();
  const adminWatch = (() => {
    try {
      return /(?:^|[?&])adminWatch=1(?:&|$)/.test(location.search) || !!sessionStorage.getItem('sp_admin_watch_code');
    } catch { return false; }
  })();
  let left = false;
  try {
    try { await net.request('g.leave', {}); left = true; } catch (err) {
      if (err?.code === 'NOT_IN_ROOM') left = true;
      else if (err?.code !== 'WRONG_PHASE') throw err;
    }
    // g.leave already removes the member and clears session.roomCode. Only a room without a running match
    // (WRONG_PHASE) needs the room.leave fallback; a redundant request cannot revoke an acknowledged departure.
    if (!left) {
      try { await net.request('room.leave', {}); } catch (err) { if (err?.code !== 'NOT_IN_ROOM') throw err; }
      left = true;
    }
    // 记录「刚刚主动离开对局」：账号观察者据此在一段时间内不把玩家自动送回对局，
    // 否则服务端房间尚未清理时，一退出就会被 /api/account/room 重新导航回去，页面反复刷新。
    try { sessionStorage.setItem('sp.matchExitAt', String(Date.now())); } catch { /* ignore */ }
    // sessionStorage 是每个标签页各自一份：换设备/新标签页打开时看不到上面这条，
    // 于是「退出对局后在新标签页里又被送回对局」。这里再写一份到 localStorage，
    // 账号观察者的自动恢复据此同样在 2 分钟内退让。
    try { localStorage.setItem('sp.matchExitAtShared', String(Date.now())); } catch { /* ignore */ }
    // 主动退出对局 = 不是要回这个房间。必须清掉 sp.lastRoom：
    // matchmaker/public/client.js 的 installAutoRejoin 每 1.5 秒检查一次，
    // 只要 store 里没有 room 就会用它自动 room.join 回旧房间 ——
    // 表现为「退出对局回到大厅后又自己刷新/跳回去一次」。
    // （以前这句只写在下面的 adminWatch 分支里，普通玩家从来不会被清。）
    try { localStorage.removeItem('sp.lastRoom'); } catch { /* ignore */ }
    try { sessionStorage.removeItem('sp.accountResume'); } catch { /* ignore */ }
    try { sessionStorage.removeItem('sp.accountResumeSilent'); } catch { /* ignore */ }
    if (adminWatch) {
      // A hidden watcher is not a room member: after leaving, do not let auto-rejoin/deep-link
      // try to room.join the started match on the way back to the lobby.
      // （sp.lastRoom 已在上面为所有玩家清除，这里不用再清一次。）
      try {
        localStorage.removeItem('sp_watch_token');
        localStorage.removeItem('sp_admin_watch_code');
        localStorage.removeItem('sp_admin_watch_node');
        localStorage.removeItem('sp_admin_watch_name');
        // Shared marker for tabs opened after the watch closes: suppress stale join/account
        // recovery toasts and pending joins for a short cooldown.
        localStorage.setItem('sp_admin_watch_closed_at', String(Date.now()));
      } catch { /* ignore */ }
      try {
        sessionStorage.removeItem('sp_admin_watch_code');
        sessionStorage.removeItem('sp_admin_watch_token');
        sessionStorage.removeItem('sp.accountResume');
        sessionStorage.removeItem('sp.accountResumeSilent');
        sessionStorage.removeItem('sp.accountResumeHopAt');
      } catch { /* ignore */ }
      try {
        for (const name of ['sp_admin_watch_code', 'sp_admin_watch_node', 'sp_admin_watch_name', 'sp_watch_token']) {
          document.cookie = name + '=; Path=/; Max-Age=0; SameSite=Lax';
        }
      } catch { /* ignore */ }
      try {
        const u = new URL(location.href);
        u.searchParams.delete('room');
        u.searchParams.delete('adminWatch');
        u.searchParams.delete('watchToken');
        u.searchParams.delete('accountResume');
        history.replaceState(null, '', u.pathname + (u.search || '') + u.hash);
      } catch { /* ignore */ }
      store.patch('ui', { pendingJoin: null, pendingSpectate: false });
      // The game runs inside /mm/watch.html: closing the hidden-watch action closes that tab
      // instead of leaving its admin-watch title/favicon behind or returning to the admin console.
      try {
        if (window.top && window.top !== window) { window.top.close(); return; }
        window.close();
        return;
      } catch { /* ignore */ }
    }
    try { window.dispatchEvent(new Event('sp-room-left')); } catch { /* ignore */ }
  } catch (err) {
    toastError(err);
  } finally {
    // (a settlement that arrived while the leave was in flight is the match's record already)
    if (left && !store.get().match.result) {
      try { recordQuit(before); } catch (err) { console.warn('[stats] quit record failed', err); }
    }
    if (left) store.set({ room: null, match: emptyMatch() });
        // A failed request does not establish that the server released the seat. Keep the latest view for a
        // retry (or a reconnect), including a waiting-room update received after the match ended.
    // 不清 buildStale：离开对局回到大厅 / 房间后，前端页面已更新的提示必须继续显示。
    store.patch('ui', { restoring: false });
  }
}

/**
 * Exit confirmation modal.
 * @param {{ open: boolean, onClose: Function, solo: boolean, onAway?: Function }} props
 */
export function ExitModal({ open, onClose, solo, onAway }) {
  const [busy, setBusy] = useState(null);
  const echo = useEchoRun();
  const w = exitWords(echo);
  // a spectator seat (community report #26) only leaves its seat: nothing of the match is given up
  // hidden admin watchers are not in room.spectators by design, but must use the same leave copy
  const adminWatch = (() => {
    try {
      return /(?:^|[?&])adminWatch=1(?:&|$)/.test(location.search) || !!sessionStorage.getItem('sp_admin_watch_code');
    } catch { return false; }
  })();
  const spectator = useStore((s) => isSpectating(s.room, s.me.playerId)) || adminWatch;
  // 「放弃深潜」的发起入口就是这里（维护者 2026-11-07 晚：不要再另做一个）。
  // 休整期 + 存活 → 走「主动放弃」：单人立刻结算、多人全员投票；其他阶段 / 已淘汰 → 还是原来的直接离开。
  const pub = useStore((s) => (s.match && s.match.public) || null);
  const myId = useStore((s) => (s.me && s.me.playerId) || null);
  // 赛事房：没有「暂离（AI 托管）」——服务端也拒绝 g.autoplay（维护者 2026-12-22）。
  const tournamentRoom = useStore((s) => s.room?.variant === 'tournament');
  const echoVote = echo && pub && pub.echo && pub.echo.giveUp ? pub.echo.giveUp : null;
  const meRow = pub && Array.isArray(pub.players) ? pub.players.find((p) => p && p.playerId === myId) : null;
  const echoGiveUp = !!(echo && pub && !spectator && pub.phase === 'PREP' && (!meRow || meRow.alive !== false) && !echoVote);
  // 「放弃深潜」的票一旦投出去，这张票**没结束之前不该变成「真的离开」**（维护者 2026-12-01）：
  //   以前投票进行中再点一次，`echoGiveUp` 因为 `!echoVote` 变成 false，直接掉进 `quitMatch()` ——
  //   玩家以为自己只是放弃了，结果人真的走了：不结算、不投票、也没有任何结束提示。
  //   现在投票期间这个按钮只做「撤回同意」（和浮层里的「继续深潜」同一个动作）。
  /**
   * ★ 2026-12-01（维护者：「玩家发起一次放弃深潜以后被队友投票拒绝了以后，第二次点击放弃深潜
   *   就直接离开房间了」）：
   *
   *   投票**被否决**之后，服务端 `_echoCloseGiveUpVote(false)` 把 `echoGiveUpVote` 置回 null，
   *   `m.public.echo.giveUp` 随之变成 null。于是下一帧：
   *     · `echoVote` 是 null          → 上面的「撤回 / 同意」分支进不去；
   *     · `!echoVote` 让 `echoGiveUp` **又变回 true** → 按钮文案也变回「放弃深潜」。
   *   看起来和第一次一模一样，但这时点下去走的是 `actions.echoGiveUp()`。
   *   单人房里服务端 `voters.length <= 1` 会**直接结算**（`_echoFinishGiveUp`）；
   *   多人房里则重新发起一次投票 —— 无论哪种，玩家**都不是在「退出房间」**。
   *
   *   真正的问题是：这个按钮在「放弃深潜」和「离开房间」之间**来回横跳**，玩家无从分辨。
   *   现在把「放弃深潜」和「离开房间」彻底拆成两个动作：
   *     · 深潜房（`echo`）里这个按钮**永远只做放弃深潜**（发起 / 同意 / 撤回），绝不 `quitMatch()`；
   *     · 「离开房间」始终是同一张弹窗里**另一个**按钮，不会因为投票状态改变含义。
   */
  const giveUpClick = async () => {
    if (echoVote) {
      // 已投过同意 → 撤回；没投过 → 同意（都还在投票里，不会离开对局）
      const mine = Array.isArray(echoVote.agreed) && echoVote.agreed.includes(myId);
      await actions.echoGiveUpVote(!mine);
      return;
    }
    await actions.echoGiveUp();
  };
  const quit = async () => {
    // ★ 2026-12-02：以前没有 try/finally —— quitMatch 抛出非 NOT_IN_ROOM / WRONG_PHASE
    //   的错误码（观战者离开时会这样）时，setBusy(null) 不执行，按钮永久停在 loading，
    //   玩家看到的就是「点了没反应、退不出去」。现在无论成败都收尾。
    setBusy('quit');
    try {
      await quitMatch();
    } catch { /* 服务端拒绝也要放人走：本地已写 matchExitAt，页面会回大厅 */ }
    finally {
      setBusy(null);
      onClose();
    }
  };

  // ★ 2026-12-07（维护者：深渊回响“退出到大厅”按钮）：手动回大厅，但不向服务端发 g.leave / room.leave。
  //   原因：leave 会把座位标成 left(reason='left')，soloHold 判成“玩家自己放弃”=> 24 小时保存失效。
  //   这里改成只在本地离开：关 socket + 清本地房间/对局状态 + 回大厅；服务端只会看到断线，
  //   单人深潜因此保留 soloHold 保存效果（等同于直接关页面，但不用关页面）。
  //
  // ★ 2026-12-08（维护者：「点击保存并退出以后，玩家屏幕闪了一下然后又回到房间」）：
  //   以前这里是 `net.close()` 之后马上 `net.connect()`，而重连的 hello 带的是**同一个会话 token**。
  //   服务端 server/net.js 把这条连接当成「断线重连」（resumed=true）→ lobby.onHello 立刻重新推一遍
  //   room.state → main.js 的 onRoomState 看到房间还在，就把 store.room 装回去：界面刚回大厅又被拉回
  //   房间，玩家看到的就是「闪一下」。
  //
  //   现在在重连之前先 `identity.clearToken()`：本标签页下一次 hello 不带 token，是一个**全新的会话**
  //   （没有 roomCode），服务端不会给新会话推 room.state，页面就停在 lobby。
  //   · 存档不受影响：旧会话只是断线（座位 `left:false` 与 soloHold 24 小时窗口都还在）；
  //     大厅「恢复深潜」走 /mm/api/account/room + account.resume（按账号/座位认人，不认本机 token）。
  //   · 本机的 `sp.tokens` 最近令牌与对局元数据一起清掉，刷新/重开页面也不会再带着旧 token 回到房间。
  const exitToLobbyKeepSave = async () => {
    setBusy('exit-lobby');
    try {
      try { sessionStorage.setItem('sp.matchExitAt', String(Date.now())); } catch { /* ignore */ }
      try { localStorage.setItem('sp.matchExitAtShared', String(Date.now())); } catch { /* ignore */ }
      try { localStorage.removeItem('sp.lastRoom'); } catch { /* ignore */ }
      try { sessionStorage.removeItem('sp.accountResume'); } catch { /* ignore */ }
      try { sessionStorage.removeItem('sp.accountResumeSilent'); } catch { /* ignore */ }
      // 丢掉本页的会话 token：下一次 hello 建新会话，服务端不会把它当重连继续推房间。
      try { identity.clearToken(); } catch { /* ignore */ }
      try { net.close(); } catch { /* ignore */ }
      store.set({ room: null, match: emptyMatch() });
      store.patch('session', { roomCode: null });
      // 顺带清掉「待加入」痕迹：地址栏的 ?room= / /r/CODE 与 mm.pendingRoom 都不能把刚退出的人再拉回去。
      // 不清 buildStale：回到大厅后前端页面更新的刷新提示要继续显示。
      store.patch('ui', { restoring: false, pendingJoin: null, pendingSpectate: false });
      try { sessionStorage.removeItem('mm.pendingRoom'); } catch { /* ignore */ }
      try {
        const u = new URL(location.href);
        let changed = false;
        if (u.searchParams.has('room')) { u.searchParams.delete('room'); changed = true; }
        let path = u.pathname;
        if (/^\/r\/[A-Za-z0-9]{4,6}\/?$/i.test(path)) { path = '/'; changed = true; }
        if (changed) history.replaceState(history.state, '', path + (u.search || '') + u.hash);
      } catch { /* ignore */ }
      try { net.connect(); } catch { /* ignore */ }
      try { window.dispatchEvent(new Event('sp-room-left')); } catch { /* ignore */ }
    } finally {
      setBusy(null);
      onClose();
    }
  };
  const giveUp = async () => {
    setBusy('giveup');
    try { await giveUpClick(); } catch { /* 失败交给 toast */ }
    setBusy(null);
    onClose();
  };
  if (spectator) {
    return html`<${Modal} open=${open} onClose=${onClose} tone="red" title=${t('离开观战')} micro="LEAVE SPECTATING" width="6.8rem"
      actions=${html`<${Button} variant="secondary" onClick=${onClose}>${t('取消')}<//>
        <${Button} variant="danger" icon="exit" loading=${busy === 'quit'} onClick=${quit}>${t('离开观战')}<//>`}>
      <div class="exitm"><p>${diveSpectatorExit(echo)}</p></div>
    <//>`;
  }
  const away = async () => {
    setBusy('away');
    const ok = await actions.autoplay(true);
    setBusy(null);
    onClose();
    if (ok) { awayStore.set({ away: true }); onAway?.(); }
  };
  // 24 小时保存**只对深渊回响的单人深潜有效**（维护者 2026-11-10：「24 小时的保存功能只对深渊回响有效」）。
  // 以前这里是 `solo || loneHuman`，`loneHuman` 只要「1 个真人」就成立 —— 于是一个人开**普通同盟模拟**
  // 退出时也会弹「想留着这局？直接关掉页面就行」，可服务端并不会给他 24 小时窗口，等于骗玩家。
  // 现在与服务端 `Lobby.soloLikeRun` 同口径：大厅单人模式（solo）/ 深潜房里只有 1 个真人。
  const loneHuman = (() => {
    if (!echo) return false;                       // 不是深潜 → 没有 24 小时保存
    const ps = pub && Array.isArray(pub.players) ? pub.players.filter(Boolean) : null;
    if (!ps) return true;                          // 拿不到名单时按「单人深潜」保守处理
    return ps.filter((p) => !p.isBot).length <= 1;
  })();
  // ★ 2026-12-08（维护者：「确保对应的提示语和按钮在对应的深渊回响房间中显示」）：
  //   `solo` 来自房间 `mode === 'solo'`，而深潜房在协议里**永远是 `mode:'coop'` + `variant:'deepecho'`**
  //   （单人深潜也是 coop，见 server/lobby.js 的注释与 soloHold.js），所以深潜房里 `solo` 一直是 false。
  //   结果单人深潜的弹窗里：正文写着「暂离（AI 托管）」、放弃说明写成多人投票口径，还同时冒出
  //   「多人深渊回响只能放弃深潜」——和屏幕上单独显示的「保存并退出」自相矛盾。
  //   这里把「单人深潜」按真人数量（与服务端 soloLikeRun / soloHold 同口径）判一次，供正文与说明块共用。
  const soloRun = solo || (echo && loneHuman);
  /**
   * ★ 2026-12-10（维护者：「保存并退出」在「确认本局信息」/ 准备界面就能点，点完大厅没有恢复对局，
   *   再建房又报已有保存房间）：备战阶段（确认本局信息 / 策略 / 自选编 / 敌情）`pub.round` 还是 0，
   *   服务端也还没有回合可存 —— 此时不该给「保存并退出」，只该给「离开房间」（走 quitMatch / g.leave）。
   *   只有第一回合真正开始后（`diveStartedPub`）才显示保存退出与 24 小时存档说明；
   *   已经开局的单人深潜保持原样（含 24 小时提示语）。
   */
  const runStarted = diveStartedPub(pub);
  const pregame = echo && !runStarted;
  const quitLine = pregame
    ? t('本次深潜还没有开始：离开房间不会结算，也不会留下存档。')
    : echo && !echoGiveUp
      ? tParts(w.quitElsewhere, { quit: html`<b class="t-red">${t(w.quit)}</b>` })
      : soloRun ? t(w.soloQuit) : tParts(w.quitLine, { quit: html`<b class="t-red">${t(w.quit)}</b>` });
  return html`<${Modal} open=${open} onClose=${onClose} tone="red" title=${t(w.title)} micro=${w.micro} width="6.8rem"
    actions=${html`
      <${Button} variant="secondary" onClick=${onClose}>${t('取消')}<//>
      ${!soloRun && !pregame && !tournamentRoom ? html`<${Button} variant="ice" icon="robot" loading=${busy === 'away'} onClick=${away}>${t('暂离（AI 托管）')}<//>` : null}
      ${/* ★ 2026-12-02 更正（维护者：「深渊回响里弹窗有离开房间按钮，检查并修复」）：
         2026-12-01 曾把「放弃深潜」与「离开房间」拆成两个按钮，想解决「同一按钮按投票状态改含义」
         的困惑。但多出来的「离开房间」会**绕过放弃投票直接退房**（自己和队友都拿不到结算），
         而深潜本来只有一条结束路径：放弃深潜（单人立刻结算 / 多人投票）。
         现在深潜房**只有「放弃深潜」这一个红色按钮**：文案随投票在 发起 / 同意 / 撤回 之间切换，
         但**含义恒定 —— 都留在对局里，绝不退房**。
         非深潜对局保持上游 0.4.1 原样（一个「离开/放弃」按钮，见下面的 quit）。 */ null}
      ${echo && !pregame ? html`<${Button} variant=${echoVote ? 'secondary' : 'danger'} icon=${echoVote ? 'back' : 'exit'} loading=${busy === 'giveup'}
        onClick=${giveUp}>${echoVote
        ? ((echoVote.agreed || []).includes(myId) ? t('撤回放弃 · 继续深潜') : t('同意放弃'))
        : (String(w.quit || '').includes('放弃') ? t(w.quit) : t('放弃深潜'))}<//>` : null}
      ${/* ★ 2026-12-02（维护者：「深渊回响里左上角离开，弹窗里有离开房间按钮，检查并修复」）：
           「离开房间」是**我们 2026-12-01 自己加的**（上游 0.4.1 没有 echo 这个概念，
           它只有「放弃深潜」那一个红色按钮）。加了之后在深潜房里出现两个红色按钮，
           而「离开房间」会**绕过放弃投票直接退房** —— 自己和队友都拿不到结算。
           深潜是跑团式玩法：**「放弃深潜」是结束这一局的唯一入口**，
           「直接关掉页面」走 24 小时存档，才是正常的退出方式。
           所以深潜房不再给「离开房间」；非深潜对局保持上游原样（一个「离开/放弃」按钮）。 */ null}
      ${/* ★ 2026-12-08（维护者：「退出到大厅（保留存档）按钮太长挤压其他按钮，颜色也不对」）：
           文案缩到「保存并退出」（11 字 → 5 字，四语同步跟着改短），并改用 amber：
           深潜主题把 danger 换成了紫色实心按钮，原来的 secondary 是绿灰底，在紫色弹窗里
           和「取消」几乎同色、看不出是个动作。amber 只给这个按钮，不抢放弃按钮的层级。
           窄屏换行由 .modal__actions 的 flex-wrap 兜住，长语言（英/日/韩）也不会再互相压住。 */ null}
      ${/* ★ 2026-12-10（维护者：备战界面不该有「保存并退出」）：
            只有第一回合开始后（`runStarted`）才给保存退出；它必须有 24 小时存档兜底（单人深潜）。 */ null}
      ${echo && !pregame && loneHuman ? html`<${Button} variant="amber" icon="exit" loading=${busy === 'exit-lobby'}
            onClick=${exitToLobbyKeepSave}>${t('保存并退出')}<//>` : null}
      ${/* 备战阶段（确认本局信息 / 策略 / 自选编 / 敌情）：还没开过局，没有存档可存，也没有东西可结算 ——
            只给「离开房间」（`quitMatch` → g.leave），服务端会把座位标成主动离开并收掉这间空房。 */ null}
      ${pregame ? html`<${Button} variant="danger" icon="exit" loading=${busy === 'quit'}
            onClick=${quit}>${t('离开房间')}<//>` : null}
      ${!echo ? html`<${Button} variant="danger" icon="exit" loading=${busy === 'quit'}
            onClick=${quit}>${t(w.quit)}<//>` : null}`}>
    <div class="exitm">
      ${pregame
        ? html`<p>${quitLine}</p>`
        : soloRun
          ? html`<p>${t(w.soloRest)}</p><p class="t-lo">${quitLine}</p>`
          : html`<p>${tParts('{away}：由 AI 托管你的席位（自动部署、准备与选择），随时可以返回。', { away: html`<b class="t-ice">${t('暂离')}</b>` })}</p>
               <p>${quitLine}</p>`}
      ${echo && loneHuman && !pregame ? html`<div class="exitm__save" role="note">
      <b class="exitm__save-t">${t('退出到大厅不会丢掉这次深潜')}</b>
      <span class="exitm__save-d">${t('单人深渊回响有 24 小时存档：点「保存并退出」即可手动回大厅，下次进「深渊回响」可以接着打（直接关页面也一样会保留）。')}</span>
      <span class="exitm__save-hard">${t('只有点「放弃深潜」才会结算并结束这次深潜。')}</span>
    </div>` : null}
    ${echo && !loneHuman && !pregame ? html`<div class="exitm__save" role="note">
      <b class="exitm__save-t">${t('多人深渊回响只能放弃深潜')}</b>
      <span class="exitm__save-d">${t('和队友一起的深潜没有单人存档，要结束只能发起「放弃深潜」并由所有存活玩家同意。')}</span>
    </div>` : null}
    ${(solo || loneHuman) && !echo ? html`<div class="exitm__save" role="note">
        <b class="exitm__save-t">${t('想留着这局？直接关掉页面就行')}</b>
        <span class="exitm__save-d">${t('24 小时内用同一浏览器打开本站会自动回到这一局；换设备就在大厅右上角点「恢复对局」。')}</span>
        <span class="exitm__save-hard">${t('这 24 小时从你关掉页面那一刻开始算，中途去玩别的对局也照样走，到点就会自动放弃 —— 大厅里会一直显示还剩多久。')}</span>
      </div>` : null}
      ${echoVote ? html`<p class="t-dim">${t(w.voteLine, { n: (echoVote.agreed || []).length, m: (echoVote.voters || []).length })}</p>` : null}
    </div>
  <//>`;
}

/** Full-screen "AI 托管中" overlay with 返回模拟. */
export function AwayOverlay({ onBack = () => {} }) {
  const [busy, setBusy] = useState(false);
  const w = exitWords(useEchoRun());
  return html`<div class="awayov" role="dialog" aria-label=${t('AI 托管中')}>
    <div class="awayov__box brackets">
      <${GIcon} name="robot" class="awayov__icon" />
      <${MicroLabel} tone="mint">${t('AUTOPILOT // AI 托管')}</${MicroLabel}>
      <h2>${t('AI 托管中')}</h2>
      <p class="t-lo">${t('AI 正在代为操作你的席位')}</p>
      <${Button} variant="primary" size="lg" icon="play" loading=${busy} onClick=${async () => { setBusy(true); const ok = await actions.autoplay(false); setBusy(false); if (ok) { awayStore.set({ away: false }); onBack(); } }}>${t(w.back)}<//>
    </div>
  </div>`;
}

/**
 * Pre-game step header.
 * @param {{ step: number, of: number, title: string, micro: string, pub: any, total?: number|null, onExit: Function, extra?: any, status?: any }} props
 */
export function StepHeader({ step, of, title, micro, pub, total, onExit, extra = null, status = null }) {
  const conn = useStore((s) => s.connection, shallowEqual);
  return html`<header class="stephead">
    <div class="stephead__left">
      <${Button} variant="danger" size="lg" square=${true} icon="exit" onClick=${onExit} aria-label=${t('离开')} title=${t('离开')} />
      <div class="stephead__meta">
        <${PingPill} ms=${conn.ping} online=${conn.status === 'online'} />
      </div>
      <div class=${`stephead__mode${extra ? ' has-extra' : ''}`}>
        ${pub?.difficulty ? html`<${DifficultyTag} difficulty=${pub.difficulty} name=${ladderName(pub)} />` : null}
        ${pub?.test ? html`<${TestMark} />` : null}
        ${extra}
      </div>
      <i class="stephead__sep" aria-hidden="true"></i>
      <h1 class="stephead__title"><b class="num">${step}</b><span class="num stephead__of">/${of}</span><span class="stephead__name">${title}</span></h1>
      <${MicroLabel} tone="mint" class="stephead__micro">${micro}</${MicroLabel}>
    </div>
    <div class="stephead__right">
      ${status ? html`<div class="stephead__status">${status}</div><i class="stephead__sep" aria-hidden="true"></i>` : null}
      <${GuideButton} class="stephead__guide" variant="secondary" />
      <${Countdown} deadline=${pub?.deadline} total=${total ?? undefined} size="md" />
    </div>
  </header>`;
}