// The boss round's single-hit damage cap ("限伤"): a small floating notice on the field while the round
// is a Final Assault / Hidden Core (or, in 深渊回响, a boss / hidden-core round), so players see the
// threshold before a very large hit is cancelled. Official modes keep the rule unchanged: a hit whose final
// damage is >= the limit deals 0 — see shared/constants.js BOSS_HIT_LIMIT and docs/research/11-limits-official.md §2.
// 深渊回响 overrides that with a clamp: an over-limit hit still lands for exactly the limit
// (spec flag `hitLimitClamp`; server/sim/attack/health.js).
//
// Deep dive sends its own effective limit in `m.public.echo.hitLimit` (0 = the admin disabled it);
// other modes use BOSS_HIT_LIMIT. Normal rounds get no notice.
import { useEffect, useState } from '../../vendor/hooks.module.v2.js';
import { html, Icon } from './components.js';
import { isBossPhase } from './gameLogic.js';
import { BOSS_HIT_LIMIT, PHASE } from '../../../shared/constants.js';
import { t } from '../../../shared/i18n.js';

/**
 * Whether `pub` is a boss round: in 深渊回响 the server sets `echo.bossRound` for the round (a boss return
 * or the hidden core), otherwise the round equals the mode's boss / hidden round.
 * @param {any} pub m.public
 */
export function isBossRoundPub(pub) {
  const r = Math.trunc(Number(pub?.round));
  if (!(r > 0)) return false;
  const echo = pub?.echo;
  if (echo && echo.deepecho === true) return echo.bossRound === true;
  const boss = Math.trunc(Number(pub?.bossRound));
  const hidden = Math.trunc(Number(pub?.hiddenRound));
  return (Number.isFinite(boss) && r === boss) || (Number.isFinite(hidden) && r === hidden);
}

/**
 * The round's single-hit limit, or null when this is not a boss round.
 * 0 means off (disabled / no cap); the caller shows that state too.
 * @param {any} pub m.public
 * @param {string} [phase] the current phase (deep dive's boss plate may open before `echo.bossRound` settles)
 */
export function bossHitLimitOf(pub, phase) {
  const echo = pub?.echo;
  const deep = !!(echo && echo.deepecho === true);
  const boss = isBossRoundPub(pub) || (deep && isBossPhase(phase));
  if (!boss) return null;
  const raw = deep ? Number(echo.hitLimit) : Number(BOSS_HIT_LIMIT);
  // 0 / Infinity = off (shared/constants.js BOSS_HIT_LIMIT)
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/** Exact digits with thousands separators: the threshold is a number players compare a hit against. */
export const exactHitLimit = (n) => Math.round(Number(n)).toLocaleString('en-US');

/**
 * The floating notice. It stays for the round (closed by its button or when the round changes); the
 * settlement and result screens drop it, as the boss health is already over.
 * @param {{ pub:any, phase?:string }} props
 */
export function BossHitLimit({ pub, phase }) {
  const round = Math.trunc(Number(pub?.round));
  const [closed, setClosed] = useState(null);
  useEffect(() => { setClosed(null); }, [round]);   // a new boss round asks again
  const limit = bossHitLimitOf(pub, phase);
  if (limit == null) return null;
  if (phase === PHASE.SETTLE || phase === PHASE.RESULT) return null;
  if (closed === round) return null;
  const off = limit <= 0;
  const deep = pub?.echo?.deepecho === true;
  return html`<div class=${`bhlimit${off ? ' is-off' : ''}`} role="status" aria-live="polite" data-testid="boss-hit-limit">
    <span class="bhlimit__ico" aria-hidden="true"><${Icon} name="shield" /></span>
    <span class="bhlimit__body">
      <span class="bhlimit__k">${t('BOSS 回合限伤')}</span>
      ${off
        ? html`<b class="bhlimit__v">${t('已关闭')}</b>`
        : html`<b class="bhlimit__v num">${exactHitLimit(limit)}</b>`}
      <span class="bhlimit__n">${off
        ? t('本回合不做单次伤害上限限制。')
        : deep
          ? t('单次伤害超过这个数值时，会按这个数值结算（封顶），不会整次取消。')
          : t('单次伤害达到或超过这个数值会被取消，不是只扣到上限。')}</span>
    </span>
    <button type="button" class="bhlimit__x" aria-label=${t('关闭限伤提示')} title=${t('关闭限伤提示')}
      onClick=${() => setClosed(round)}><${Icon} name="close" /></button>
  </div>`;
}
