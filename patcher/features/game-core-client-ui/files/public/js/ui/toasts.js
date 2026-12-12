// Global toast notifications (top-centre stack).
//
// Imperative API usable from anywhere: `toast(text, kind)`, `toastError(err)`; render <ToastHost/>
// once near the app root. Identical messages shown within a short window are merged (with a ×N
// counter) instead of stacking, and the stack is capped so an error storm cannot flood the screen.

import { h } from '../../vendor/preact.module.v2.js';
import { useEffect, useReducer } from '../../vendor/hooks.module.v2.js';
import htm from '../../vendor/htm.module.v2.js';
import { ERR_TEXT, SETUP_REROLL_COOLDOWN_MS } from '../../../shared/constants.js';
import { t, N_, translateWire } from '../../../shared/i18n.js';
import { recordError } from '../diag.js';
import { catalog, pluginName } from '../content.js';
import { parseSoloHoldDetail, soloHoldBlockedText } from './diveWords.js';

// no shared static vnodes (see components.js hFresh: htm's static cache would retain unmounted DOM)
function hFresh(type, props, ...children) {
  if (this && typeof this === 'object') this[0] = 3;
  return h(type, props, ...children);
}
const html = htm.bind(hFresh);

export const TOAST_KINDS = ['info', 'success', 'warn', 'error'];
const MAX_TOASTS = 4;
const DEFAULT_MS = { info: 2600, success: 2400, warn: 3200, error: 3600 };
const MERGE_WINDOW_MS = 2500;

let seq = 0;
/** @type {{id:number, text:string, kind:string, count:number, at:number, ttl:number, leaving:boolean}[]} */
let toasts = [];
const listeners = new Set();
const timers = new Map();

const emit = () => { for (const fn of [...listeners]) { try { fn(toasts); } catch (err) { console.error(err); } } };

function schedule(t) {
  clearTimeout(timers.get(t.id));
  timers.set(t.id, setTimeout(() => dismissToast(t.id), t.ttl));
}

/**
 * Show a toast.
 * @param {string} text message (plain text)
 * @param {'info'|'success'|'warn'|'error'} [kind]
 * @param {{ ttl?: number }} [opts]
 * @returns {number} toast id
 */
export function toast(text, kind = 'info', opts = {}) {
  const k = TOAST_KINDS.includes(kind) ? kind : 'info';
  const msg = String(text ?? '').slice(0, 200).trim();
  if (!msg) return -1;
  // 隐藏观战不是玩家页面：不提示开局/加入失败等玩家向消息。
  let hiddenWatch = false;
  try {
    const qs = new URLSearchParams(location.search);
    hiddenWatch = qs.get('adminWatch') === '1' || qs.get('watchGuest') === '1' || !!qs.get('watchToken')
      || !!sessionStorage.getItem('sp_admin_watch_code');
  } catch { /* ignore */ }
  if (hiddenWatch && /^(模拟已开始|Simulation already started|加入失败：|观战失败：|当前节点没有可恢复的账号对局|恢复对局失败：)/.test(msg)) return -1;
  const now = Date.now();
  const ttl = Number.isFinite(opts.ttl) && opts.ttl > 0 ? opts.ttl : DEFAULT_MS[k];
  const same = toasts.find((t) => !t.leaving && t.text === msg && t.kind === k && now - t.at < MERGE_WINDOW_MS + t.ttl);
  if (same) {
    toasts = toasts.map((t) => (t === same ? { ...t, count: t.count + 1, at: now, ttl } : t));
    schedule(toasts.find((t) => t.id === same.id));
    emit();
    return same.id;
  }
  const t = { id: ++seq, text: msg, kind: k, count: 1, at: now, ttl, leaving: false };
  toasts = [...toasts, t];
  // Cap the stack: drop the oldest immediately.
  while (toasts.length > MAX_TOASTS) {
    const old = toasts[0];
    clearTimeout(timers.get(old.id));
    timers.delete(old.id);
    toasts = toasts.slice(1);
  }
  schedule(t);
  emit();
  return t.id;
}

/**
 * Dismiss a toast (plays the exit animation, then removes it).
 * @param {number} id
 */
export function dismissToast(id) {
  const t = toasts.find((x) => x.id === id);
  if (!t) return;
  clearTimeout(timers.get(id));
  if (t.leaving) return;
  toasts = toasts.map((x) => (x.id === id ? { ...x, leaving: true } : x));
  emit();
  timers.set(id, setTimeout(() => {
    timers.delete(id);
    toasts = toasts.filter((x) => x.id !== id);
    emit();
  }, 200));
}

/**
 * Text for an error-ish value: NetError / {code,msg} / Error / string — in the current language (the Chinese texts are
 * msgids: ERR_TEXT, net.js CLIENT_ERR_TEXT, a server `msg`; anything else is shown as it is).
 * @param {any} err
 * @returns {string}
 */
export function describeError(err) {
  if (!err) return t('发生未知错误');
  if (typeof err === 'string') return t(Object.hasOwn(ERR_TEXT, err) ? ERR_TEXT[err] : err);
  // 2026-11-08：服务端用 `fail(ERR.X, msg('…'))` 给出的**给玩家看的**那句解释（以前在路上变成
  // "[object Object]"，只剩通用文案 —— 例如深潜房的「只支持第二期下半」）。有它就优先说它。
  if (err.detailMsg && typeof err.detailMsg === 'object' && typeof err.detailMsg.msgid === 'string') {
    return translateWire(err.detailMsg);
  }
  // 保存中的单人深潜挡住了别的房间：通用文案会让玩家「先离开」，而离开正好放弃那局
  // （server/soloHold.js 的 soloHoldConflictDetail）
  if (err.code === 'SESSION_IN_USE' && typeof err.detail === 'string') {
    const held = parseSoloHoldDetail(err.detail);
    if (held) return soloHoldBlockedText(held);
  }
  if (err.code === 'PLUGIN_RULE_CONFLICT') {
    // Existing wire detail is bounded to 120 characters. The ids precede the longer developer explanation.
    const match = typeof err.detail === 'string' && /^PLUGIN_RULE_CONFLICT (\w+): ([a-z0-9-]{2,32}) and ([a-z0-9-]{2,32}) set /.exec(err.detail);
    const labels = { shopBias: N_('商店装备偏向'), prepLoadout: N_('休整期调配'), morphPairing: N_('变形同构体配对'), unequip: N_('卸下装备') };
    if (match && Object.hasOwn(labels, match[1])) {
      const name = id => { const p = catalog.get().plugins.find(p => p.id === id); return p ? pluginName(p) : id; };
      return t('「{a}」和「{b}」的规则开关「{rule}」选项冲突', { a: name(match[2]), b: name(match[3]), rule: t(labels[match[1]]) });
    }
  }
  // the per-seat 重刷本局 cooldown (PR #860, DESIGN §28.21): say which limit it is, not the generic RATE text
  if (err.code === 'RATE' && err.detail === 'setup reroll cooldown') return t('每人 {s} 秒内只能发起一次重刷投票', { s: SETUP_REROLL_COOLDOWN_MS / 1000 });
  // room.spectate role change: these two refusals name themselves. A solo room's ROOM_FULL ('solo room') and a start
  // blocked by NOT_READY keep the generic texts.
  if (err.code === 'NOT_READY' && err.detail === 'at least one player must remain seated') return t('至少保留一名参赛博士');
  if (err.code === 'ROOM_FULL' && err.detail === 'no free spectator seat') return t('观战席已满');
  // 管理员豁免：房主移出座位/观战席、或投票移出管理员时，服务端回 BAD_TARGET + 'admin-immune'。
  if (err.code === 'BAD_TARGET' && err.detail === 'admin-immune') return t('管理员不能被移出房间');
  if (err.code && Object.hasOwn(ERR_TEXT, err.code)) return t(ERR_TEXT[err.code]);
  if (typeof err.message === 'string' && err.message) return t(err.message);
  if (typeof err.msg === 'string' && err.msg) return t(err.msg);
  return t('发生未知错误');
}

/**
 * Show an error toast for a failed request / error push.
 * @param {any} err
 * @returns {number}
 */
export function toastError(err) {
  // ★ 2026-11-26（玩家诊断里只有「操作过于频繁 (RATE)」，看不出是哪个动作被挡）：
  //   NetError 自带 `detail`（服务端写的是 `<msg.t> too often`，例如 'g.watch too often'），
  //   以前没进诊断 —— 把它当 detail 记下来，下次玩家一贴诊断就知道是哪条请求。
  recordError('request', err, err && typeof err.detail === 'string' && err.detail ? `detail: ${err.detail}` : null);
  try {
    const qs = new URLSearchParams(location.search);
    const hiddenWatch = qs.get('adminWatch') === '1' || qs.get('watchGuest') === '1' || !!qs.get('watchToken');
    if (hiddenWatch && err && err.code === 'ROOM_STARTED') return -1;
  } catch { /* ignore */ }
  return toast(describeError(err), 'error');
}

const ICONS = {
  info: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm1 15h-2v-6h2v6Zm0-8h-2V7h2v2Z',
  success: 'M9.5 16.2 5.3 12l-1.4 1.4 5.6 5.6L20.1 8.4 18.7 7z',
  warn: 'M1 21h22L12 2 1 21Zm12-3h-2v-2h2v2Zm0-4h-2v-4h2v4Z',
  error: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm5 13.6L15.6 17 12 13.4 8.4 17 7 15.6 10.6 12 7 8.4 8.4 7 12 10.6 15.6 7 17 8.4 13.4 12 17 15.6Z',
};

/** Renders the toast stack. Mount once. */
export function ToastHost() {
  const [, force] = useReducer((c) => c + 1, 0);
  useEffect(() => {
    listeners.add(force);
    return () => listeners.delete(force);
  }, []);
  return html`
    <div class="toast-host" role="status" aria-live="polite">
      ${toasts.map((t) => html`
        <div key=${t.id} class=${`toast toast--${t.kind}${t.leaving ? ' is-leaving' : ''}`}
             onClick=${() => dismissToast(t.id)}>
          <svg class="toast__icon" viewBox="0 0 24 24" aria-hidden="true"><path d=${ICONS[t.kind]} /></svg>
          <span class="toast__text">${t.text}</span>
          ${t.count > 1 ? html`<span class="toast__count">×${t.count}</span>` : null}
        </div>`)}
    </div>`;
}
