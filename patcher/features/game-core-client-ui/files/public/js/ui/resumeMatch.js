// Recover an explicitly selected local seat; nickname and IP never identify a player.
import { useEffect, useState } from '../../vendor/hooks.module.v2.js';
import { html, Button, Icon, Modal } from './components.js';
import { identity, net } from '../net.js';
import { store } from '../store.js';
import { requestAccountResume } from './accountObserver.js';
import { resumeRoomUrl, findAccountRoom, roomNodeLabel, normalizeHold } from './accountRoom.js';
import { t } from '../../../shared/i18n.js';
import { toast } from './toasts.js';
import { holdLeftLabel } from './diveWords.js';

// 兼容旧引用（测试与其它模块一直从 resumeMatch 取这两个函数）：实现搬到了 ./accountRoom.js
export { resumeRoomUrl, findAccountRoom, roomNodeLabel };

/** 当前页面所在节点（nginx 的 `sp_node` cookie；不知道时 null）。 */
function currentNode() {
  try {
    const m = document.cookie.match(/(?:^|;\s*)sp_node=(\d{1,2})/);
    return m ? Number(m[1]) : null;
  } catch { return null; }
}

export function ResumeMatchButton() {
  const [items, setItems] = useState(() => identity.recoverable());
  const [account, setAccount] = useState(() => !!window.__SP_ACCOUNT_USER);
  const [accountRoom, setAccountRoom] = useState(false);
  // 「深渊回响」单人房的 24 小时保存倒计时（/mm/api/account/room 的 room.soloHold）：
  // 维护者 2026-11-08 —— B 保持硬截止，但**剩余时间要显示得更醒目**。所以这里不只是「有没有房间」，
  // 还把倒计时一起取回来，按钮和弹窗都写「还剩 N 小时」。
  const [hold, setHold] = useState(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // 这台设备刚被另一台接管过（accountObserver 的 account.detached 写入 sp.resumeAvailable）。
  // 有它就把按钮高亮 + 显示常驻提示条，否则玩家根本不知道可以在这里抢回对局。
  const [urgent, setUrgent] = useState(() => {
    try { return sessionStorage.getItem('sp.resumeAvailable') === '1'; } catch { return false; }
  });
  // 对局在别的节点上：恢复失败后不再自动跳转，改为在这里提示，由玩家再点一次才跳。
  const [elsewhere, setElsewhere] = useState(null);
  const [restartPending, setRestartPending] = useState(() => {
    try { return !!localStorage.getItem('sp.matchInterrupted') || !!window.__SP_RESTART_PENDING; } catch { return false; }
  });
  useEffect(() => {
    let alive = true;
    const checkAccountRoom = async () => {
      if (!window.__SP_ACCOUNT_USER) { if (alive) { setAccountRoom(false); setHold(null); } return; }
      try {
        const r = await fetch('/mm/api/account/room', { credentials: 'same-origin', cache: 'no-store' });
        const j = r.ok ? await r.json() : null;
        if (alive) {
          setAccountRoom(!!j?.room?.code);
          setHold(normalizeHold(j?.room?.soloHold));
        }
      } catch { if (alive) { setAccountRoom(false); setHold(null); } }
    };
    const refresh = () => {
      setItems(identity.recoverable());
      setAccount(!!window.__SP_ACCOUNT_USER);
      try { setRestartPending(!!localStorage.getItem('sp.matchInterrupted') || !!window.__SP_RESTART_PENDING); } catch { setRestartPending(false); }
      try { setUrgent(sessionStorage.getItem('sp.resumeAvailable') === '1'); } catch { setUrgent(false); }
      checkAccountRoom();
    };
    window.addEventListener('storage', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('sp-account-token', refresh);
    window.addEventListener('sp-room-left', refresh);
    // 被另一台设备接管的那一刻（同一标签页）要立刻高亮，不能等 5 秒轮询
    window.addEventListener('sp-resume-available', refresh);
    const timer = setInterval(refresh, 5000);
    refresh();
    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener('storage', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('sp-account-token', refresh);
      window.removeEventListener('sp-room-left', refresh);
      window.removeEventListener('sp-resume-available', refresh);
    };
  }, []);
  // After a node restart the interrupted-alliance panel owns recovery; do not offer the
  // account-resume button (it could start a fresh match instead).
  if (restartPending) return null;
  // urgent 也要放行：被另一台接管后，/mm/api/account/room 可能还没反应过来（或者房间在别的
  // 节点上查不到），若按「没有可恢复项」直接 return null，玩家就完全看不到入口了 ——
  // 那正是这次要修的问题。让按钮先出现，点开弹窗后 findAccountRoom() 会给出准确去向。
  if (!items.length && !(account && accountRoom) && !urgent) return null;
  const accountResume = account && accountRoom;
  // 保存中的单人深潜：按钮上直接写「还剩 N 小时」（维护者 2026-11-08：B 保持硬截止，但剩余时间要醒目）
  const holdLeft = hold ? holdLeftLabel(hold.leftMs) : null;
  const resumeLabel = accountResume
    ? (holdLeft ? t('恢复深潜 · {left}', { left: holdLeft }) : t('恢复账号对局'))
    : t('恢复本机对局');
  /** 对局已经抢回来（或玩家已经离开），这条「请点恢复」的提示就该收回了。 */
  const clearUrgent = () => {
    try { sessionStorage.removeItem('sp.resumeAvailable'); } catch { /* ignore */ }
    setUrgent(false);
  };
  const resume = async (item) => {
    if (busy) return;
    setBusy(true);
    if (await identity.resume(item.id)) {
      identity.setEntered(true);
      store.patch('session', { entered: true });
      // Keep the tentative token in this document until welcome persists it. Reloading here
      // would either lose the selection or falsely turn it into an established session claim.
      net.close();
      net.setName(item.name);
      net.connect();
      setOpen(false);
      setBusy(false);
      clearUrgent();
    } else {
      setBusy(false);
      // 这句话会误导：identity.resume() 返回 false 的真实原因通常是
      //   * 那个对局早就没了（节点重启 / 正常结束 / 会话过期），本机只剩一条过期记录；
      //   * 或者令牌在别的标签页被轮换走了。
      // 「仍在其他窗口」只在少数情况成立（另一个标签页正连着同一个座位）。
      // 实测玩家看到的场景是「刷新页面 → 对局已不存在 → 点了恢复 → 被说成‘关掉原窗口’」，
      // 按提示关窗口毫无用处。据实说明并给出下一步。
      toast(t('这条记录对应的对局已经不在了（可能已结束或所在节点重启过）。回到大厅重新开始吧。'), 'warn', { ttl: 8000 });
    }
  };
  const resumeAccount = async () => {
    if (busy) return;
    setBusy(true);
    try {
      // 先查房间在哪台节点：在别的节点上就直接过去，不再让玩家点第二次。
      let room = null;
      try { room = await findAccountRoom(); } catch { room = null; }
      if (room && room.code && roomElsewhere(room)) { goToRoom(room); return; }
      try {
        await requestAccountResume();
        setOpen(false);
        clearUrgent();
      } catch {
        if (room && room.code) { setElsewhere(room); return; }
        toast(t('没有找到可恢复的账号对局。'), 'warn');
      }
    } finally {
      setBusy(false);
    }
  };
  /** 房间在别的节点（或不知道当前节点、但房间有节点）→ 这一下点击直接过去。 */
  const roomElsewhere = (room) => {
    if (!room || !room.code || !room.node) return false;
    const cur = currentNode();
    return cur == null || Number(room.node) !== cur;
  };
  /**
   * 大厅右上角「恢复对局」的**单击**处理：账号房间在别的节点上就直接跳过去，
   * 不再先开弹窗再让玩家点「前往该房间继续对局」。同节点才走 account.resume。
   */
  const quickResume = async () => {
    if (busy) return;
    if (!accountResume) { setOpen(true); return; }
    setBusy(true);
    try {
      let room = null;
      try { room = await findAccountRoom(); } catch { room = null; }
      if (room && room.code && roomElsewhere(room)) { goToRoom(room); return; }
      try {
        await requestAccountResume();
        setOpen(false);
        clearUrgent();
      } catch {
        if (room && room.code) { setElsewhere(room); setOpen(true); }
        else toast(t('没有找到可恢复的账号对局。'), 'warn');
      }
    } finally {
      setBusy(false);
    }
  };
  // 玩家点下「前往该房间继续对局」才真正跳到房间所在节点（手动跳转，不再自动）。
  // 落地后需要再发一次 account.resume 才能把已开局的对局接回来（room.join 对已开局
  // 的房间只会回 ROOM_STARTED）。这里写入的 sp.accountResume 是**本次点击**产生的意图，
  // 与以前那种「刷新/换设备自动探测就置位」完全不同 —— 只有玩家点了才会写。
  const goToRoom = (room = elsewhere) => {
    const url = resumeRoomUrl(room);
    if (!url) return;
    try { sessionStorage.setItem('sp.accountResume', '1'); } catch { /* ignore */ }
    // 地址里不再带 accountResume=1：真正起作用的是上面那个一次性 sessionStorage 标记，
    // 而 accountObserver 会（正确地）不信任 URL 参数、并把它从地址栏抹掉。
    location.assign(url);
  };
  // urgent：这台设备刚被另一台接管过。按钮要有明显的视觉区分，否则玩家以为要自己去别处找。
  //
  // 标题页自己已经有一条「你有进行中的对局 · 进入大厅后点右下角…」的引导条
  // （screens/title.js 的 .title-resume），标题页再显示这条会把同一件事说两遍。
  // 所以只在**大厅**里显示 banner —— 那才是玩家真正需要被指引到按钮的地方。
  const chipClass = urgent ? 'verchip verchip--urgent' : 'verchip';
  const chipTitle = urgent ? t('你有进行中的对局，点这里切回来') : resumeLabel;
  // 标题页（/）自己有一条引导条，别重复；大厅和其他房间页才需要这条横幅。
  const showBanner = (() => {
    try { return location.pathname !== '/'; } catch { return true; }
  })();
  return html`${urgent && showBanner ? html`<span class="resume-banner" role="status" data-testid="resume-banner">
      ${t('你有进行中的对局（已在另一台设备或标签页继续）。点下面的「恢复对局」可以切回这台。')}
    </span>` : null}
    ${hold ? html`<span class="resume-hold" role="status" data-testid="resume-hold">
      <${Icon} name="hourglass" /><b>${t('你的深潜正在保存')}</b>
      <span>${holdLeft}</span>
      <em>${t('点「{label}」回去接着打；到时会自动放弃。', { label: resumeLabel })}</em>
    </span>` : null}
    <button type="button" class=${chipClass} data-testid="resume-local-match" disabled=${busy} onClick=${quickResume} title=${chipTitle}>
      <${Icon} name="refresh" /><span class="verchip__label">${resumeLabel}</span>
    </button>
    <${Modal} open=${open} onClose=${() => !busy && setOpen(false)} title=${resumeLabel}>
      <p>${t('选择已关闭窗口的对局。服务器重启或对局过期后无法恢复。')}</p>
      ${accountResume ? html`<${Button} variant="primary" block=${true} disabled=${busy} onClick=${resumeAccount}>${t('通过账号恢复当前对局')}<//>` : null}
      ${elsewhere ? html`<div class="resume-elsewhere">
        <p>${/* 2026-11-08（维护者「玩家又不知道每个节点的编号」）：说**节点名**，不说编号 */ ''}${roomNodeLabel(elsewhere)
          ? t('这个页面对应的节点上没有你的对局，它在「{node}」节点上（房间 {code}）。点下面的按钮过去继续。', { node: roomNodeLabel(elsewhere), code: elsewhere.code })
          : t('这个页面对应的节点上没有你的对局，它在另一个节点（房间 {code}）。点下面的按钮过去继续。', { code: elsewhere.code })}</p>
        <${Button} variant="primary" block=${true} onClick=${goToRoom}>${t('前往该房间继续对局')}<//>
      <//>` : null}
      ${items.length ? items.map((item) => html`<${Button} key=${item.id} variant="secondary" block=${true} disabled=${busy} onClick=${() => resume(item)}>
        ${t('{name} · 同盟 {code}', { name: item.name || t('博士'), code: item.code || '—' })}<//>`) : null}
    <//>`;
}
