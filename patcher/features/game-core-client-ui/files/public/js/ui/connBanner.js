// Connection banner (global chrome, mounted once by main.js): reconnecting / closed / rejected-hello states with
// the matching action, "正在同步同盟状态…" while a resumed session waits for its room/match state, and "服务器已更新"
// while a match still runs on a page the server has moved past (ui/buildGuard.js sets ui.buildStale). Outside a
// match the banner sits at the bottom centre; in a match (html.sp-in-match, set by the match screen) it moves under the
// top bar so it never covers the combat view switcher or the shop bar. While it shows, html.sp-conn moves the toasts
// below it (classes instead of CSS :has(), which Firefox ESR / Safari < 15.4 lack).

import { html, Button, Icon, useTicker } from './components.js';
import { net, CLIENT_ERR_TEXT } from '../net.js';
import { useStore, shallowEqual, selectRoute } from '../store.js';
import { useDocClass } from './device.js';
import { updateHintAllowed } from './buildGuard.js';
import { t } from '../../../shared/i18n.js';
import { diveSyncing } from './diveWords.js';

/** Whether the banner shows for this connection state (mirrors the early returns below). */
export function bannerVisible(conn, entered, restoring, buildStale = false) {
  if (!entered || !conn) return false;
  if (conn.status === 'online') return !!restoring || !!buildStale;
  if (!conn.everOnline && (conn.status === 'connecting' || conn.status === 'handshaking' || conn.status === 'idle')) return false;
  return true;
}

export function ConnectionBanner() {
  const conn = useStore((s) => s.connection, shallowEqual);
  const entered = useStore((s) => s.session.entered);
  const restoring = useStore((s) => s.ui.restoring);
  const buildStale = useStore((s) => !!s.ui.buildStale);
  // ★ 2026-10-31（维护者要求）：**对局中不弹「服务器已更新」**，只在大厅 / 房间准备阶段 / 结算界面弹。
  //   这两次订阅要分开写：selectRoute 只返回路由字符串，拿不到 phase，而结算界面（RESULT）
  //   的路由仍然是 'game' —— 只看路由会把结算也当成「对局中」一并挡掉。
  const route = useStore(selectRoute);
  const phase = useStore((s) => s.match?.public?.phase);
  const hintAllowed = updateHintAllowed(route, phase);
  // ★ 2026-11-05（维护者：「在准备室里点刷新页面就被踢出房间了」）：
  //   本组件所有「刷新页面」按钮都改成 reloadKeepingRoom() —— 刷新前把当前房间号写进
  //   sessionStorage，刷新回来由大厅 LobbyScreen 自动回一次房间（读侧在 screens/lobby.js）。
  //   只有这个按钮会留标记：普通刷新 / 新标签页 / 换浏览器都不会自动回房，
  //   2026-10-27「恢复对局必须玩家自己点」的规矩不变。
  const roomCode = useStore((s) => s.room?.code || null);
  const inDive = useStore((s) => s.room?.variant === 'deepecho' || s.match?.public?.echo?.deepecho === true);
  const reloadKeepingRoom = () => {
    try {
      if (roomCode) sessionStorage.setItem('sp.rejoinRoom', String(roomCode));
    } catch { /* 隐私模式 / 禁用存储：退化成普通刷新 */ }
    location.reload();
  };
  // Hidden admin watch is not the player's page: a new build must not offer/force a 刷新状态 there.
  const adminWatch = (() => {
    try {
      const qs = new URLSearchParams(location.search);
      return qs.get('adminWatch') === '1' || qs.get('watchGuest') === '1' || !!qs.get('watchToken')
        || !!sessionStorage.getItem('sp_admin_watch_code') || !!localStorage.getItem('sp_admin_watch_code');
    } catch { return false; }
  })();
  // ★ 2026-12-30（维护者）：**只有前端页面真的更新（pageBuild 变化）才提示刷新**。
  //   前端静态文件由节点直接从磁盘提供，更新前端不需要重启节点，玩家刷新即可拿到新文件；
  //   `/healthz.pageBuild` 是磁盘前端页面的短缓存（buildGuard 优先比较它），未重启节点也能检测到前端更新。
  //   纯后端 / server/sim / shared / data 变化不改变 pageBuild → 不弹刷新提示。
  //   以前用 nginx 的 X-SP-Accepts-New=0 当 oldNode 提示「刷新换新节点」，但 nginx 的 sp_route cookie
  //   仍会把刷新粘回同一台旧节点（除非带 ?room= 等显式目标），玩家点了刷新发现还是旧节点，变成无效重复刷新。
  //   因此不再在旧节点上显示任何刷新提示；只有前端页面确实更新后才提示刷新。
  //   `stale` 只看「该不该提示刷新」这件事本身；**画不画**由 hintAllowed 决定。
  //   注意 `html.sp-conn`（给 toast 让位的那个 class）跟着的是 bannerVisible —— 用 hintAllowed 参与判断，
  //   否则横幅被藏起来、toast 却被无谓地压在下面。
  const stale = !adminWatch && buildStale;
  const staleShown = stale && hintAllowed;
  useTicker(conn.status === 'reconnecting' ? 500 : 0);
  useDocClass('sp-conn', bannerVisible(conn, entered, restoring, staleShown));
  if (!entered) return null;
  if (conn.status === 'online' && !restoring && !staleShown) return null;
  if (conn.status === 'online' && restoring) {
    // 深潜房不是同盟（维护者 2026-11-08）：说的对象跟着当前房间的模式走
    return html`<div class="conn-banner" role="status"><${Icon} name="refresh" /><span>${diveSyncing(inDive)}</span></div>`;
  }
  if (conn.status === 'online' && staleShown) {
    // 只有前端页面确实更新（pageBuild 变化）才会走到这里；刷新加载磁盘上的新前端文件即可生效。
    return html`<div class="conn-banner" role="alert">
      <${Icon} name="refresh" />
      <span>${t('前端页面已更新，请刷新页面')}</span>
      <${Button} size="sm" variant="secondary" icon="refresh" onClick=${reloadKeepingRoom}>${t('刷新页面')}<//>
    </div>`;
  }
  if (!conn.everOnline && (conn.status === 'connecting' || conn.status === 'handshaking' || conn.status === 'idle')) return null;
  const secs = conn.retryAt ? Math.max(0, Math.ceil((conn.retryAt - Date.now()) / 1000)) : 0;
  const replaced = conn.status === 'closed' && conn.lastError?.code === 'REPLACED';
  const rejected = conn.status === 'connected' && !!conn.lastError; // hello refused (version, server full…)
  const versionMismatch = rejected && conn.lastError.text === CLIENT_ERR_TEXT.VERSION;
  // Short transitional states only show if they linger.
  // ★ 2026-11-01（维护者：「为什么我这里还是有网络中断的提示」）：
  //   节点被滚动重启时，玩家那条 WebSocket 会断 1–3 秒，前端自动重连就好。
  //   但 `reconnecting` **原本不在这里**，于是一断就立刻弹横幅 —— 看到的就是「闪一下」。
  //   维护者要的是「节点追新代码时用户无感」，所以把重连也纳入「短状态」：
  //   用 conn-banner--soft（CSS 里 delay .6s 才出现），2 秒内连回来就什么都不显示。
  //   ⚠ 真的连不上（超过 2 秒）时横幅照样出现，而且 `retryNow` 按钮仍在 —— 不掩盖真故障。
  const flapping = conn.status === 'reconnecting';
  const transient = conn.status === 'connecting' || conn.status === 'handshaking'
    || flapping || (conn.status === 'connected' && !rejected);
  const text = conn.status === 'reconnecting'
    ? t('与服务器的连接已中断，正在重连')
    : replaced ? t('该身份已在其他页面登录')
      : conn.status === 'closed' ? t('连接已关闭')
        : rejected
          ? (versionMismatch && !buildStale
            ? t('客户端版本与服务器不一致，请稍后重试')
            : t(conn.lastError.text))
          : t('正在连接服务器');
  const action = conn.status === 'reconnecting' ? { label: t('立即重连'), run: () => net.retryNow() }
    : conn.status === 'closed' ? { label: replaced ? t('在此页面继续') : t('重新连接'), run: () => net.connect() }
      : versionMismatch ? (buildStale ? { label: t('刷新页面'), run: reloadKeepingRoom } : null)
        : rejected ? { label: t('重试'), run: () => net.reconnectNow() } : null;
  // flap（断线重连）用 2 秒宽限；其他短状态沿用 .6 秒
  const bannerCls = `conn-banner${flapping ? ' conn-banner--flap' : transient ? ' conn-banner--soft' : ''}`;
  return html`<div class=${bannerCls} role="alert">
    <${Icon} name="wifiOff" />
    <span>${text}</span>
    ${conn.status === 'reconnecting' ? html`<span class="conn-banner__sub">${t('第 {attempt} 次 · {secs}s', { attempt: conn.attempt, secs })}</span>` : null}
    ${action ? html`<${Button} size="sm" variant="secondary" icon="refresh" onClick=${action.run}>${action.label}<//>` : null}
  </div>`;
}
