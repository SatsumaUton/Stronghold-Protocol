// Post-unite rescue controls (ported from the reference team panel): the server owns eligibility,
// the window and the one-use limit; these components only explain and send g.revive.
import { useEffect, useRef, useState } from '../../vendor/hooks.module.v2.js';
import { PHASE } from '../../../shared/constants.js';
import { html, Button, Icon, Tooltip, Countdown, confirmDialog } from './components.js';
import { net } from '../net.js';
import { store, useStore, serverNow } from '../store.js';
import { toast, toastError } from './toasts.js';
import { t } from '../../../shared/i18n.js';
import { diveReviveGone, isDivePub } from './diveWords.js';

/**
 * What the revive slot of a dead teammate's row shows.
 *
 * - `action`: the death is still pending — the row owns the (disabled or usable) revive button;
 * - `closed`: the death is already settled and the settle screen is still up — only a status line, no button;
 * - `hidden`: nothing (the row's own 「已淘汰」 status is enough once the next round starts).
 *
 * ★ 2026-12-13（维护者：「已经过了被复活的时间，就应该显示不能被复活的状态」）：以前只要复活功能开着，
 *   已结算的死者行上就会一直挂着一个禁用的「复活」按钮和最后一次的失败原因（例如「存活队友的生命值都
 *   不足 11」）。窗口早就关了，那个按钮再也不可能点，原因也只是一次历史结算；现在结算完就不再画按钮。
 * @param {any} pub m.public
 * @param {string} myId
 * @param {any} target m.public.players[] entry
 * @returns {'action' | 'closed' | 'hidden'}
 */
export function reviveRowState(pub, myId, target) {
  if (!pub?.revival?.enabled || !target || target.playerId === myId || target.alive !== false) return 'hidden';
  if (target.pendingDeath === true) return 'action';
  // 死亡已经结算：只在结算界面里说明「无法复活」；进入下一回合后不再占一行。
  return pub.phase === PHASE.SETTLE ? 'closed' : 'hidden';
}

/** A UI hint only: the authority rechecks every predicate. */
export function revivalReason(pub, myId, targetId, online = true, now = serverNow()) {
  const rule = pub?.revival;
  const me = pub?.players?.find((p) => p.playerId === myId);
  const target = pub?.players?.find((p) => p.playerId === targetId);
  if (!rule?.enabled) return t('本局未开启复活');
  if (!online) return t('连接中断，等待重连');
  if (!target || target.playerId === myId || target.alive !== false) return t('只能复活已经死亡的队友');
  if (target.left) return t('队友已经主动退出');
  // 深潜（unlimited）不设次数限制：救过的人再倒还能救
  if (target.revived && !rule.unlimited) return t('该队友本局复活次数已经用完');
  if (!target.pendingDeath) {
    // 已经结算的死亡：只保留「本局已结束」这类仍然成立的状态，不再把死亡当回合的
    // 「队友都不足 11」当成当前提示（维护者 2026-12-13：窗口过后必须显示不能复活）。
    if (target.revivalUnavailableReason === 'match-ended') return diveReviveGone(isDivePub(pub));
    return t('死亡已经结算，无法复活');
  }
  if (pub.phase !== PHASE.SETTLE) return t('等待联防结算后的救援窗口');
  // SETTLE 里 pendingDeath 只在窗口开着时存在：窗口字段先关掉 / 倒计时先走完都说明窗口已经结束。
  if (!rule.windowOpen || !(rule.deadline > now)) return t('本次 15 秒救援窗口已结束，死亡已经结算');
  if (!me?.alive || me.left || me.isBot) return t('只有存活玩家可以提供救援');
  if (!(me.lp >= 11)) return t('至少需要 11 点生命值（支付 10 点）');
  // 救援资格由服务端计算：维护者 2026-12-04 放宽成「任一存活队友可救」（普通房与深潜同一套）。
  // 这条只用来解释按钮；服务端每次都会重算，客户端说什么都不构成授权。
  if (!rule.eligible?.includes(myId)) return t('只有存活且够 11 点生命的队友可以提供救援');
  return null;
}

export function RevivalNotice({ pub }) {
  if (!pub?.revival?.enabled || !pub.revival.windowOpen) return null;
  return html`<div class="team-rescue" role="status">
    <strong><${Icon} name="plus" /> ${t('联防救援窗口')}</strong>
    <${Countdown} deadline=${pub.revival.deadline} size="sm" gauge=${false} label=${t('救援剩余')} />
    <small>${t('任一存活队友且至少 11 生命，可支付 10 点救援')}</small>
  </div>`;
}

export function ReviveAction({ pub, myId, target, compact = false }) {
  const online = useStore((s) => s.connection.status === 'online');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  const row = reviveRowState(pub, myId, target);
  if (row === 'hidden') return null;
  const reason = revivalReason(pub, myId, target.playerId, online);
  // ★ 2026-12-13：死亡已结算（救援窗口已过 / 本轮根本没开窗）→ 不再画一个永远点不了的复活按钮，
  //   只用一行状态说明「无法复活」。下一回合这一行会彻底消失，由状态列的「已淘汰」接手。
  if (row === 'closed') {
    return html`<div class="team-rescue-action team-rescue-action--closed">
      <span class="team-rescue-status">${reason || t('死亡已经结算，无法复活')}</span>
    </div>`;
  }
  // 深潜不限次数：救过的人再倒，按钮仍然是「复活 · −10」
  const used = target.revived && !pub.revival.unlimited;
  const revive = async () => {
    if (inFlight.current || reason) return;
    inFlight.current = true;
    setBusy(true);
    const round = pub.round;
    const matchId = pub.revival.matchId;
    try {
      const me = pub.players.find((p) => p.playerId === myId);
      const confirmed = await confirmDialog({
        title: t('复活 {name}', { name: target.name || t('队友') }),
        text: pub.revival.unlimited
          ? t('支付你自己的 10 点生命，抵消队友这次死亡，将其恢复到 1 点生命；干员、装备和其他状态完整保留。本模式可以反复救援。支付后你将剩余 {lp} 点生命。', { lp: me.lp - 10 })
          : t('支付你自己的 10 点生命，抵消队友这次死亡，将其恢复到 1 点生命；干员、装备和其他状态完整保留。每人每局最多获救一次。支付后你将剩余 {lp} 点生命。', { lp: me.lp - 10 }),
        okText: t('支付 10 生命复活'),
      });
      if (!confirmed) return;
      const current = store.get();
      const latest = current.match.public;
      const invalid = latest?.revival?.matchId !== matchId || latest?.round !== round
        ? t('救援窗口已经变更')
        : revivalReason(latest, myId, target.playerId, current.connection.status === 'online');
      if (invalid) { toast(invalid, 'warn'); return; }
      await net.request('g.revive', { playerId: target.playerId, round, matchId });
    } catch (err) { toastError(err); } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  return html`<div class=${compact ? 'team-rescue-action team-rescue-action--compact' : 'team-rescue-action'}>
    <${Tooltip} text=${reason || t('至少持有 11 生命，支付 10 点抵消队友死亡')}>
      <${Button} variant="secondary" size="sm" icon="plus" disabled=${!!reason || busy} loading=${busy} onClick=${revive}
        aria-label=${used ? t('复活已用') : t('复活 · −10')}>
        ${compact ? null : used ? t('复活已用') : t('复活 · −10')}
      <//>
    <//>
    ${reason && !compact ? html`<small>${reason}</small>` : null}
  </div>`;
}
