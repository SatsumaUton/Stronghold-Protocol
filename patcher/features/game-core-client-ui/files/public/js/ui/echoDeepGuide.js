// ui/echoDeepGuide.js — 「深渊回响」深度 16 层的**一次**引导（维护者 2026-11-29）。
//
// 为什么要有：16 层是深潜的一处分水岭，这一层起同时开放四样东西，但它们分散在三处界面，
// 而且其中两样是**自动弹出**的浮层 —— 玩家第一次走到这里只会看到一堆框弹出来又消失，
// 不知道它们是什么、更不知道「祭坛」要自己去放大镜里点。
//
// ★ 2026-11-29 第二版（维护者：「多人模式下所有人都要点击确认完才能继续，否则引导未关闭不会计时；
//   已经见过的人默认算已点知道了；不会出现卡住玩家的情况」）：
//   引导不再是纯本地弹窗，而是服务端开的**确认窗口**（`Match.openConfirmWindow('echo-deep-guide')`）：
//   · 窗口开着 = 备战阶段还没开始 → **计时没走**；
//   · 每个人各自点「知道了」→ 服务端记一格；**所有人都点了**才关窗、才进备战；
//   · 15 秒超时、掉线转 AI 托管、离开房间 —— 服务端都会自动收起窗口，不会卡住任何人；
//   · 「见过的人」由服务端按对局记（`echoDeepGuideShown`），再次进入 16 层不会重开。
//
// 所以这个组件只做两件事：**画**（从 pub.offers 读窗口状态）和**发确认**（g.offer）。
// 它不再自己决定弹不弹 —— 那件事现在只有一个真源：服务器。
import { html, Icon, Button } from './components.js';
import { actions } from './gameActions.js';
import { useStore } from '../store.js';
import { t } from '../../../shared/i18n.js';

/** 引导窗口的 id（与服务端 echoPhase._echoOpenDeepGuide 一致）。 */
export const ECHO_GUIDE_WINDOW = 'echo-deep-guide';

/** 16 层门槛（与服务端 echo.js 的 ECHO_DEEP_FROM 同值；这里只用于文案）。 */
export const ECHO_GUIDE_DEPTH = 16;

/** 从 public 快照里找出引导窗口（没有就是 null）。 */
export function echoGuideWindow(pub) {
  const list = pub && Array.isArray(pub.offers) ? pub.offers : [];
  return list.find((w) => w && w.id === ECHO_GUIDE_WINDOW) || null;
}

/** 引导里的四行：图标 + 标题 + 入口说明 + 名称。 */
function rows() {
  return [
    {
      key: 'altar',
      icon: 'chart',
      title: t('深渊祭坛'),
      how: t('需要自己打开'),
      manual: true,
      where: t('放大镜 → 深渊回响 → 献祭'),
      note: t('把富余的资金存进祭坛，换取本回合的强化；钱存在祭坛里，跨回合不清空。'),
    },
    {
      key: 'supply',
      icon: 'users',
      title: t('深潜补给'),
      how: t('到点自动弹出'),
      where: t('全队同一组候选 · 投票'),
      note: t('票多者得，效果全队共享一次 —— 不是每人各拿一份。'),
    },
    {
      key: 'projection',
      icon: 'book',
      title: t('盟约投影'),
      how: t('到点自动弹出'),
      where: t('各选各的 · 互不影响'),
      note: t('选一条核心盟约投影到自己场上，即使没有走那条盟约，己方干员也算它的成员。'),
    },
    {
      key: 'late',
      icon: 'chevrons',
      title: t('深层强化'),
      how: t('自动生效'),
      where: t('词条 / 祝福数值 ×2.5'),
      note: t('16 层起，前期拿到的数值型祝福按 ×2.5 放大 —— 早期的小祝福在这里才开始有感觉。'),
    },
  ];
}

/**
 * 深度 16 层的一次性引导（服务端确认窗口的界面）。
 *
 * 窗口不在（没到 16 层 / 这一局已经看过 / 已经关闭）时不渲染任何东西。
 *
 * @param {{ pub?: any }} props `pub` = m.public
 */
export function EchoDeepGuide({ pub }) {
  const myId = useStore((s) => s.me.playerId);
  const online = useStore((s) => s.connection.status === 'online');
  const win = echoGuideWindow(pub);
  if (!win) return null;
  const seats = Array.isArray(win.seats) ? win.seats : [];
  const mine = seats.find((s) => s && s.playerId === myId) || null;
  // 自己点过没有：服务端说 picked 就是点过了
  const iConfirmed = !!(mine && mine.picked);
  const total = Number(win.players) || seats.length || 0;
  const done = seats.filter((s) => s && s.picked).length;
  const waiting = Number.isFinite(Number(win.waiting)) ? Number(win.waiting) : Math.max(0, total - done);

  const confirm = () => {
    if (iConfirmed || !online) return;
    // 与服务端 `_offerApply` 的纯确认格一致：idx 0；actions.offer 要整份窗口快照
    actions.offer(win, 0);
  };

  return html`<div class="echo-guide-overlay" role="dialog" aria-modal="true"
    aria-label=${t('16 层起开放的内容')} data-testid="echo-deep-guide">
    <div class="echo-guide">
      <header class="echo-guide__head">
        <b>${t('深度 {n} · 这些内容已开放', { n: ECHO_GUIDE_DEPTH })}</b>
        <span>${t('从这一层起，深潜多出四样东西。其中「深渊祭坛」要你自己去打开，其余会自动出现。')}</span>
        <span class="echo-guide__wait" data-testid="echo-guide-wait">
          ${iConfirmed
            ? t('你已确认，等待其他玩家…（{done}/{total}）', { done, total })
            : t('全员确认后开始计时 · 已确认 {done}/{total}', { done, total })}
        </span>
      </header>
      <ul class="echo-guide__rows">
        ${rows().map((r) => html`<li class="echo-guide__row" key=${r.key} data-testid=${`echo-guide-${r.key}`}>
          <span class="echo-guide__ico"><${Icon} name=${r.icon} /></span>
          <div class="echo-guide__txt">
            <b>${r.title}</b>
            <em class=${`echo-guide__how${r.manual ? ' is-manual' : ''}`}>${r.how}</em>
            <span class="echo-guide__where">${r.where}</span>
            <span class="echo-guide__note">${r.note}</span>
          </div>
        </li>`)}
      </ul>
      <footer class="echo-guide__foot">
        <span class="echo-guide__hint">${waiting > 0
          ? t('还有 {n} 人未确认，{sec} 秒后自动继续', { n: waiting, sec: Math.max(0, Math.round((Number(win.deadline) - Date.now()) / 1000) || 0) })
          : t('所有人已确认，即将开始')}</span>
        <${Button} class="echo-guide__ok" disabled=${iConfirmed || !online}
          onClick=${confirm} data-testid="echo-guide-close">
          ${iConfirmed ? t('已确认') : t('知道了')}
        </${Button}>
      </footer>
    </div>
  </div>`;
}
