// ui/echoProjection.js — 「盟约投影」（维护者 2026-11-05；2026-11-07 改为**每人各自选**）。
//
// 16 层起每 10 层一次：拿到之后**即使没有那条核心盟约**，自己的场上所有己方干员都算它的成员（同名只算一个）。
// 全程只能同时存在一个，不占 3 个祝福名额，也不进原版三选一池；再触发时选新的会替换旧的。
//
// 为什么不再全队投票（维护者 2026-11-07）：团队选中的那条可能正好是某个玩家自己已经在走的盟约，
// 对他等于白拿一个投影 —— 所以候选仍然是同一组，但各选各的，互不影响。
//
// 两次点击（维护者 2026-11-08）：点卡片只是**选中**，再按「确认」才提交 —— 和祝福三选一
// （ui/echoBlessing.js）同一套操作，确认前可以改。以前是「点一张卡立刻生效」，
// 投影一旦换上就会替换掉旧的那条，误触没有反悔机会；面板本身就是三张并排的大卡，
// 手机上一滑就容易点错。
import { useEffect, useRef, useState } from '../../vendor/hooks.module.v2.js';
import { html } from './components.js';
import { actions } from './gameActions.js';
import { useStore, serverNow } from '../store.js';
import { t } from '../../../shared/i18n.js';

export function EchoProjectionPanel({ pub, priv }) {
  const myId = useStore((s) => s.me.playerId);
  const meAlive = useStore((s) => {
    const me = (s.match?.public?.players || []).find((p) => p.playerId === s.me.playerId);
    return me ? me.alive !== false : true;
  });
  const online = useStore((s) => s.connection.status === 'online');
  const [now, setNow] = useState(() => serverNow());
  // 选中但还没确认的那一项（候选索引；= 候选数表示放弃）—— 维护者 2026-11-08：确认前可以改
  const [armed, setArmed] = useState(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const box = pub?.echo?.projection?.offer || null;
  const options = box && Array.isArray(box.options) ? box.options : [];
  // 自己已经选过哪一项（候选索引；= 候选数表示放弃）—— 选完就收面板，不等别人
  const myPick = priv && priv.projectionPick != null ? priv.projectionPick : null;
  // 自己当前生效的那条（服务端按 playerId 下发）
  const current = (pub?.echo?.projections || {})[myId] || null;
  const left = box && Number.isFinite(box.endsAt) && box.endsAt > 0 ? Math.max(0, Math.ceil((box.endsAt - now) / 1000)) : null;

  useEffect(() => {
    if (left == null) return undefined;
    const id = setInterval(() => setNow(serverNow()), 500);
    return () => clearInterval(id);
  }, [left == null]);

  // 候选换了（下一次投影 / 服务端重发了一组新的）就把上一次的选中作废 ——
  // 否则 `armed` 会指到新的一组里的别的卡，甚至越界（越界会被服务端判成 BAD_TARGET）。
  const sig = `${box?.round ?? ''}|${options.join(',')}`;
  useEffect(() => { setArmed(null); }, [sig]);

  if (!meAlive || !box || !options.length || myPick != null) return null;

  /** 点卡片 = 只选中（可以反悔改选），真正提交走「确认」。 */
  const choose = (i) => { if (busy || !online) return; setArmed(i); };
  // 提交期间按钮置灰、连点只发一次（和祝福三选一的 send() 同一条规则）
  const confirm = async () => {
    if (pending.current || busy || !online || armed == null) return;
    pending.current = true;
    setBusy(true);
    try { await actions.echoProjection(armed); } finally { pending.current = false; setBusy(false); }
  };

  const card = (o, i) => {
    const isCurrent = current && current.id === o.id;
    return html`<button type="button" key=${o.id}
      class=${`echo-bless__card${isCurrent ? ' is-current' : ''}${armed === i ? ' is-armed' : ''}`}
      disabled=${busy || !online}
      onClick=${() => choose(i)}>
      <b class="echo-bless__name">${o.name}</b>
      ${o.desc ? html`<span class="echo-bless__desc">${o.desc}</span>` : null}
      <em class="echo-bless__rar is-epic">${isCurrent ? t('当前投影') : t('核心盟约 · 投影')}</em>
    </button>`;
  };

  // 「放弃本次」也走同一个两次点击：它同样是一次不可撤销的提交（会保留自己当前的投影）
  const skipAt = options.length;
  const armedName = armed == null ? null : (armed === skipAt ? t('放弃本次') : (options[armed]?.name || null));

  return html`<div class="echo-bless-overlay" role="dialog" aria-label=${t('盟约投影')} aria-live="polite">
    <div class="echo-bless echo-supply">
      <header class="echo-bless__head">
        <b>${t('盟约投影 · 各自选择')}</b>
        <span>${t('每人各自选一条核心盟约：你自己的全体干员都算它的成员（同名只算一个），不影响队友；选中后按「确认」才生效')}</span>
        ${left != null ? html`<span class="echo-bless__timer" aria-live="off"><b>${left}</b><i>${t('秒')}</i></span>` : null}
      </header>
      <div class="echo-bless__cards">
        ${options.map(card)}
        <button type="button" key="skip"
          class=${`echo-bless__card echo-bless__skip${armed === skipAt ? ' is-armed' : ''}`}
          disabled=${busy || !online}
          onClick=${() => choose(skipAt)}>
          <b class="echo-bless__name">${t('放弃本次')}</b>
          <span class="echo-bless__desc">${t('保留自己当前的投影，不替换')}</span>
        </button>
      </div>
      <footer class="echo-bless__foot">
        <span class="echo-bless__hint">${armedName != null
          ? t('已选中「{name}」，按「确认」才提交（确认前可以改）。', { name: armedName })
          : html`${t('点一张卡选中，再按「确认」提交（不用等队友）。')}${current ? html` ${t('你当前的投影：{name}', { name: current.name })}` : null}`}</span>
        <button type="button" class="echo-bless__confirm" data-testid="echo-projection-confirm"
          disabled=${busy || !online || armed == null} onClick=${confirm}>${t('确认')}</button>
      </footer>
    </div>
  </div>`;
}
