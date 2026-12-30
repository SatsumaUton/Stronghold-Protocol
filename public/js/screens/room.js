// Room screen (同盟等待室), laid out like the event's room: 4 tall seat cards (the 名片干员 portrait or the avatar frame,
// 创建者, the ready state at the bottom, the name plate under the card; an empty seat offers 邀请 — copies the key — and,
// to the host, 添加 AI 队友; the host's 移出 / 移除 AI 队友 at a card's top right), the top bar (leave, mode and ping, 统计 /
// 设置 / 玩法说明, 干员调配 and the 同盟密钥 with 复制 / the link), the bottom: the ready count and status line, the
// difficulty pill and ⚙ 同盟设置 (co-op; a timed solo's ⚙ is 模拟设置 and holds 「不限时」, DESIGN §35.23.10; the ⚙ sits where the event's pill has 快速搜寻 — matchmaking is dropped by the
// maintainer's PR #643 keep / drop list of 2026-10-15), and the big 开始模拟 / 准备就绪 button (its disabled reason in
// the project's Tooltip: hover, or a long press on touch; the status line says it too).
// Room settings: a co-op room is created at once from the lobby's 创建同盟 (the event's 联合模拟, research 06 §3.2; the
// maintainer's decision of 2026-10-21), so the difficulty is chosen here — the host's pill (or ⚙'s 模拟难度 row) opens
// 选择模拟协议 (screens/lobby.js ProtocolSelect; in a 规程 room outside 设置「经典界面」 the official 请选择模拟难度, §37.397)
// whose 确认 sends room.setDifficulty; the dialog closes only once the
// server took it (a refusal keeps it open with the error toast), and its hint states the server's rules: the other
// doctors have to ready again, a plugin mode the host chose is left. ⚙ 同盟设置 lists the 模拟难度 and the
// 「AI 队友最后选择」 switch. The other doctors (and spectators) open the same screens read-only — the cards shown,
// not chosen, 由创建者选择 / 由创建者设置 — and a toast tells them when the host changed the difficulty [ASSUMED: a
// remake aid, since the change reset their ready state; how the event tells the others is not recorded].
//
// Start rule (server/lobby.js): room.start needs every *other* human connected and ready; the
// host's start counts as the host's ready. So 开始模拟 is enabled exactly then and sends room.start
// alone (no separate room.ready round trip that could leave the host "ready" after a failed start).
// Solo rooms show a single seat.
// Spectator seats (community report #26, a remake feature): a co-op room shows the 观战席 strip under the seats —
// x/N from room.state.maxSpectators (default MAX_SPECTATORS). Up to three names stay inline, with the host's ✕
// (room.removeSpectator). More than three keeps one row: the count, and the same roster the match uses
// (ui/hud.js SpectatorPill); the host still removes someone from that list. A spectator's own view swaps the ready
// button for 观战中 and offers 入座 (room.join of the room) while a player seat is free.
// Plugins (DESIGN §32 P1a): the tag under the title — 「原版」 or 「插件 ×N」 — opens the 插件 panel (ui/pluginPanel.js:
// the host switches the room's plugins, everybody else reads them). With gameplay plugins (§32.6: a content set of its
// own — the tag reads 「非官方」 too) every seat shows whether its page has loaded and checked the room's content
// (seats[].content: 载入中 / 就绪 / 校验失败), 准备就绪 and 开始模拟 wait for it (the server refuses them before:
// CONTENT_NOT_READY), and a plugin mode the host chose shows beside the mode name in the top bar (the orange chip).
// 名片干员 (PR #643 split 6): a doctor's seat card shows an operator's portrait — the one the player picked (更换立绘 on
// one's own seat opens the picker: search, rarity, 默认; kept as a pref — ui/seatArt.js cardStore — and sent as
// room.card by ui/loadoutSync.js installCardSync, so the room sees it as seats[].card), else one of the 5★/6★ operators
// chosen by the player id (ui/seatArt.js), the same on every client. [ASSUMED] The pick made here and kept in this
// browser stands in for the event's account assistant (名片形象); [ASSUMED] the default by player id is a remake rule.
// Other periods (#877, DESIGN §37.325): the picker also offers every other official period's card candidates (the roster
// data/card-roster.json, shared/cardRoster.js — loaded with the screen, never a version's data), grouped after the room's
// version newest period first; only the cards show them, the room's pool stays. While the roster loads a teammate's
// cross-period pick keeps the avatar frame (no default operator for a moment); without it the picker says so and offers
// 重试, and such a pick draws the default.
// Outfits (docs/SKINS.md; the maintainer's decision 4 of 2026-10-21): the portrait wears the player's outfit — one's own
// card this browser's choice at once, another doctor's the map that seat published (room.state seats[].skins) unless
// 「显示其他玩家的皮肤」 is off; an outfit this page's appearance plugins do not have draws the default art (ui/seatArt.js
// seatCardSkin). The picker is one's own picker, so its tiles wear one's own outfits too (like 干员调配's).
// Without the art pack the card keeps its avatar frame; a bot keeps its robot frame.
// Official versions (DESIGN §35.23, M1; versions.js): a room plays one version (room.state.version; absent = 第二期下半).
// Another version's name shows beside the mode in the top bar (ui/pluginTag.js VersionTag) and every page loads and checks
// its data like a gameplay plugin's content set (content.js) — the seat tags read 版本数据载入中 / 就绪 / 校验失败 and
// 准备就绪 / 开始模拟 wait for it (needsContent: gameplay plugins or another version; 非官方 stays the plugins' alone).
// The version pill beside the difficulty (and ⚙'s 版本 row in co-op) opens the version picker (ui/versionPicker.js): the
// host's pick proposes the switch (room.proposeVersion: a lone human's room switches at once; otherwise the seated humans
// vote — ui/versionVote.js, the strip between the 观战席 and the footer); everybody else reads it (由创建者发起). It is off
// during a vote and offline; gameplay plugins must support the target. A switch is told to everybody (a toast,
// never on entering a room), and a room whose version is not this browser's lobby choice says that leaving restores it.
// Texts go through t() (docs/I18N.md).

import { useEffect, useMemo, useRef, useState } from '../../vendor/hooks.module.v2.js';
import { DIFFICULTY_NAMES, DIFFICULTY_COLORS, MAX_SEATS, spectatorSeatLimit, MAX_SPECTATORS } from '../../../shared/constants.js';
import {
  html, Button, Icon, MicroLabel, PingPill, AvatarFrame, DifficultyIcon, Tooltip, Spinner, confirmDialog, anyDialogOpen, doctorNo, Modal,
  TextField,
} from '../ui/components.js';
import { toast, toastError } from '../ui/toasts.js';
import { useDocClass } from '../ui/device.js';
import { useGameData, BandIcon } from '../ui/gameComponents.js';
import { allowedBands } from './bandDraft.js';
import { TestMark } from '../ui/testConsole.js';
import { copyText } from '../ui/clipboard.js';
import { GuideButton } from '../ui/guide.js';
import { openStats } from './stats.js';
import { SettingsButton, useSettings } from '../ui/settings.js';
import { LoadoutButton } from './loadout.js';
import { PluginTag, VersionTag, isModdedRoom } from '../ui/pluginTag.js';
import { VersionVote, versionVoteOf } from '../ui/versionVote.js';
import { VersionPicker } from '../ui/versionPicker.js';
import { DEFAULT_VERSION, REGULATION_SEASON, ECHO_VERSIONS, ladderModes, lobbyVersion, needsContent, offeredDifficulties, roomVersion, seasonOf, serverDefaultVersion, soloTimedOf, soloTimeMsgid, versionLabel } from '../versions.js';
import { hasScriptConsent, rememberScriptConsent, pageVersion } from '../content.js';
import { net } from '../net.js';
import { store, useStore, shallowEqual, emptyMatch, isSpectating, savePref } from '../store.js';
import { data, useData, getConfig } from '../data.js';
import { chessAvatarUrl, chessPortraitUrl } from '../ui/assetUrls.js';
import { CARD_KEY, CARD_SYNC_KEY, cardStore, setCard, cardOperators, cardContext, cardGroups, cardMatches, rosterOperators, seatOperator, seatCardSkin, seatArtSrc,
  withCardZh } from '../ui/seatArt.js';
import { CARD_ROSTER } from '../../../shared/cardRoster.js';
import { skinsStore, SKINS_KEY, SKINS_SYNC_KEY, ownerSkin } from '../ui/skins.js';
import { settingsStore } from '../ui/settingsStore.js';
import { AI_LAST_PREF, difficultyInfo, modeInfo, ProtocolSelect, DEEP_ECHO_DIFFICULTIES, EchoDifficultyCard, ProtoFit, ProtocolArt, BackPlate } from './lobby.js';
import { useRise } from '../ui/transitions.js';
import { t, tc } from '../../../shared/i18n.js';
// 实验性战斗规则的可选倍率（shared/experimental.js 是唯一来源，服务端校验同一份）
import { ENEMY_MULTIPLIERS, isEnemyMultiplier } from '../../../shared/experimental.js';
// 手动指定卡池编组（移植自参考版，反馈 #49）：房主自己排「谁跟谁共用一个卡池」
// 实验性弹窗里只放一行摘要，真正排布在独立弹窗里（20 人也不会溢出，见 ui/poolEditor.js 顶部说明）
import { PoolSummary, PoolEditorDialog } from '../ui/poolEditor.js';
import { autoPoolPlan } from '../../../shared/poolPlan.js';
import { ListPromptDialog, takeListPrompt, setListPromptSkipped } from '../ui/roomList.js';

/**
 * Seats padded to the room's capacity (co-op 4, solo 1), each null or a seat record.
 * @param {any} room room.state payload
 * @returns {(null | {seat:number, playerId:any, name:string, isBot:boolean, ready:boolean, connected:boolean})[]}
 */
export function normalizeSeats(room) {
  const cap = room?.mode === 'solo' ? 1 : (Number(room?.capacity) || MAX_SEATS);
  const src = Array.isArray(room?.seats) ? room.seats : [];
  const out = [];
  for (let i = 0; i < cap; i++) {
    const s = src[i];
    out.push(s && typeof s === 'object' ? { ...s, seat: Number.isInteger(s.seat) ? s.seat : i } : null);
  }
  return out;
}

/**
 * Derived room facts for the local player.
 * @param {any} room
 * @param {any} myId
 */
export function roomFacts(room, myId) {
  const seats = normalizeSeats(room);
  const occupied = seats.filter(Boolean);
  const humans = occupied.filter((s) => !s.isBot);
  const mine = occupied.find((s) => s.playerId === myId) || null;
  const isHost = room?.hostId != null && room.hostId === myId;
  const others = humans.filter((s) => s.playerId !== myId);
  // 普通房里房主不需要准备（开始 = 准备）；赛事房由管理员开局，房主也必须点「准备就绪」，
  // 所以这里不能把赛事房房主默认算成已就绪。
  const hostAutoReady = room?.variant !== 'tournament';
  // 离线座位不算「已就绪」：与后端 start / startByAdmin 的 connected 检查一致。
  const isReady = (s) => s.connected !== false && (!!s.ready || (hostAutoReady && s.playerId === room?.hostId));
  const readyHumans = humans.filter(isReady).length;
  const othersReady = others.every((s) => s.ready && s.connected !== false);
  // a room with gameplay plugins (DESIGN §32.6) or another official version (§35.23): every player's page has loaded and
  // checked its content (the host's too); `modded` (非官方) is the plugins' alone
  const modded = isModdedRoom(room);
  const loadsContent = needsContent(room);
  const contentReady = !loadsContent || humans.every((s) => s.content === 'ready');
  return {
    seats, occupied, humans, mine, isHost, readyHumans, isReady,
    emptySeats: seats.filter((s) => !s).length,
    canStart: isHost && othersReady && !!mine && contentReady && (!room?.content?.trusted || humans.every(s => room.content.trusted.consent[s.seat])),
    othersReady,
    modded,
    needsContent: loadsContent,
    // another official version (its seat tags and texts; a gameplay plugin room keeps the plugins' words)
    versionRoom: loadsContent && !modded,
    contentReady,
    myContent: loadsContent ? (mine?.content || 'loading') : 'ready',
    // spectator seats (never players: not in `humans`, never counted for ready / start)
    spectators: Array.isArray(room?.spectators) ? room.spectators.filter((s) => s && typeof s === 'object') : [],
    // 赛事房：观战不限人数（服务端 room.state.unlimitedSpectators）。普通房没有这个键。
    unlimitedSpectators: room?.unlimitedSpectators === true,
    // 赛事房：观看者本人能不能入座（服务端按队伍名单逐会话下发；广播状态不带，默认 false）。
    // 前端「入座」按钮据此显示；后端 join 用同一条规则，不会再出现「看着有空位、点了被拦」。
    tournamentCanSit: room?.variant === 'tournament' ? room.tournamentCanSit === true : true,
    maxSpectators: Number(room?.maxSpectators) > 0 ? Number(room.maxSpectators) : 2,
    spectating: isSpectating(room, myId) || (() => {
      try {
        return /(?:^|[?&])adminWatch=1(?:&|$)/.test(location.search) || !!sessionStorage.getItem('sp_admin_watch_code');
      } catch { return false; }
    })(),
  };
}

/** The waiting-room strip lists names inline through this many. More opens the in-match roster instead. */
export const SPECTATOR_STRIP_INLINE = 3;

/** @param {number} count seated spectators @returns {boolean} */
export function spectatorStripCompact(count) {
  return count > SPECTATOR_STRIP_INLINE;
}

/**
 * Why 「转为观战」 is disabled, or '' when a seated player may switch.
 * The same predicates as server/lobby.js becomeSpectator: another seated human must be connected
 * (`s.connected`); a full spectator strip (room.maxSpectators, else MAX_SPECTATORS) and a running match refuse on their own.
 * @param {any} room
 * @param {{ humans?: { playerId: any, connected?: boolean }[], spectators?: unknown[] }} facts
 * @param {any} myId
 * @returns {string}
 */
export function spectateSwitchReason(room, facts, myId, admin = false) {
  if (room?.inMatch) return t('模拟已开始');
  // 管理员可以无视普通观战人数上限（2026-12-12）；赛事房本身不限人数（2026-12-21）。
  if (!admin && room?.unlimitedSpectators !== true && (facts?.spectators?.length || 0) >= spectatorSeatLimit(room?.maxSpectators)) return t('观战席已满');
  if (!facts?.humans?.some((s) => s.playerId !== myId && s.connected)) return t('至少保留一名参赛博士');
  return '';
}

/**
 * Whether a pointerdown should close the 同盟设置 / 模拟设置 popover as a 「click outside」.
 *
 * 维护者 2026-11-17（作弊控制台「点了仍然开启」却没生效）的根因就在这里：以前只放行 `.rs-opts`
 * 与齿轮按钮，于是点确认框（它由 <UiHosts/> 渲染、在屏幕上与面板并列）被当成「点空白处」，
 * pointerdown 先把面板卸载、弹窗的 resolve 落到已卸载的组件上，选项从未发出去。
 *
 * 现在三种都算「不是空白处」：面板自己、齿轮按钮、任何 `.modal`（含命令式弹窗）。
 * 另外只要有命令式弹窗开着，这一层按下就属于弹窗，一律不动面板。
 * @param {any} target 事件目标（需要能调用 closest；没有 closest 就当空白处）
 * @param {boolean} dialogOpen 现在有没有命令式弹窗（components.js 的 anyDialogOpen）
 * @returns {boolean} true = 应当关闭面板
 */
export function panelClosesOn(target, dialogOpen) {
  if (dialogOpen) return false;
  const inside = !!target && typeof target.closest === 'function'
    && !!target.closest('.rs-opts, .rs-pill__gear, .modal');
  return !inside;
}

/**
 * The co-op room option 「AI 队友最后选择」 (GitHub #338; room.setAiPicksLast, room.state.aiPicksLast): in the strategy and
 * 机变 drafts every human picks before the AI teammates. null in a solo room (no AI teammates); otherwise its state (off
 * when the server sends none) and whether this player may switch it — the host only, the others see it read-only.
 * @param {any} room room.state payload
 * @param {any} myId
 * @returns {{ on: boolean, editable: boolean } | null}
 */
export function aiLastOption(room, myId) {
  // 赛事房没有 AI 队友：不显示「AI 队友最后选择」（服务端也会拒绝）。
  if (!room || room.mode === 'solo' || room.variant === 'tournament') return null;
  return { on: room.aiPicksLast === true, editable: room.hostId != null && room.hostId === myId };
}

/** Spectator handover in an original-content co-op room of any official version, with a host opt-in. */
export function aiTakeoverOption(room, myId) {
  // 赛事房没有 AI 队友，也不允许观战者接替 AI。
  if (!room || room.mode === 'solo' || room.variant === 'tournament' || room.content?.vanilla === false) return null;
  return { on: room.aiTakeoverEnabled === true, editable: room.hostId != null && room.hostId === myId && !room.inMatch };
}

/**
 * The solo room option 「不限时」 (DESIGN §35.23.10; room.setSoloUnlimited). null unless the room is solo AND `timed`
 * is exactly true (a version whose solo is timed, and whose data is on screen). Off when room.state omits the key.
 * The host switches it; everybody else sees it read-only.
 * @param {any} room room.state payload
 * @param {any} myId
 * @param {boolean | null} timed soloTimedOf(config, room version)
 * @returns {{ on: boolean, editable: boolean } | null}
 */
export function soloUnlimitedOption(room, myId, timed) {
  if (!room || room.mode !== 'solo' || timed !== true) return null;
  return { on: room.soloUnlimited === true, editable: room.hostId != null && room.hostId === myId };
}

/**
 * An AI teammate's name split into its 「AI·」 prefix and the rest, for the plate (room.css hides the prefix on a phone:
 * the avatar's badge and the card's AI 队友 tag say it, and at 特大 the prefix left one character of the name,
 * 「AI·华…」). Null for a human seat and for a name that is only a number after the prefix (`AI·2`).
 * @param {{ isBot?: boolean, name?: string } | null | undefined} seat
 * @returns {[string, string] | null}
 */
export function botNameParts(seat) {
  const m = seat?.isBot ? /^(AI\s*·\s*)(\D.*)$/su.exec(seat.name || '') : null;
  return m ? [m[1], m[2]] : null;
}

/** Invite link for a room code (current page URL with ?room=CODE). */
export function inviteLink(code) {
  const loc = globalThis.location;
  const base = loc ? `${loc.origin}${loc.pathname}` : '';
  return `${base}?room=${encodeURIComponent(code)}`;
}

/**
 * Copy text to the clipboard (async API with a textarea fallback for insecure contexts). Moved to ui/clipboard.js so
 * 干员调配 can use it without importing this screen (which imports loadout.js): re-exported here for existing callers.
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export { copyText };

/** A picker tile's avatar; the name's first character when the art pack has none or it fails to load. */
function CardThumb({ src, name }) {
  const [bad, setBad] = useState(false);
  return html`<span class="cardpick__img">${src && !bad
    ? html`<img src=${src} alt="" loading="lazy" draggable=${false} onError=${() => setBad(true)} />`
    : html`<span class="cardpick__glyph">${[...(name || '?')][0]}</span>`}</span>`;
}

/**
 * 名片干员 picker (更换立绘 on one's own seat card): the operators a seat card can show (ui/seatArt.js cardOperators —
 * search by name, rarity tabs) and 默认, no pick: the card shows the operator chosen by the player id. Picking closes it;
 * the current choice takes the focus (no on-screen keyboard on a phone). A local picker: each tile wears this browser's
 * outfit for that operator (`localSkins`, docs/SKINS.md), as the card will.
 * Other periods (#877, DESIGN §37.325): the tiles in groups (ui/seatArt.js cardGroups) — 「本房间版本 · X」 with 默认 first,
 * then 「其他时期 · Y」 newest first, each heading across the grid; the rarity tabs and the search (ui/seatArt.js
 * cardMatches: the shown name, the Chinese one — the room's records carry it too, withCardZh —, the appellation) cover
 * every group, and a group with nothing left hides with its heading. A cross-period
 * tile's title names its periods. Under the grid: the roster still loading, or failed with 重试 (data.js invalidate); a
 * pick this page cannot show (`byChar` lacks it, nothing loading: `pending`) says the card shows the default meanwhile.
 * [ASSUMED] no tabs, no period marks on the cards — the note under the grid says other periods only show on the card.
 */
   /** A name with a Latin word of 12 or more characters (「Miss.Christine」, English 「Leizi the Thunderbringer」) is set smaller
    *  in the picker's tiles (room.css `.cardpick__name.is-long`): such a word is about as wide as the tile. */
   const longWord = (name) => String(name || '').split(/\s+/).some((w) => w.length >= 12 && /^[\x21-\x7e]+$/.test(w));

function CardPicker({ current, list, others = [], byChar = null, pending = false, rosterState = 'ready',
  roomVersion: version = DEFAULT_VERSION, m, localSkins = {}, onPick, onClose, echo = false }) {
  const [q, setQ] = useState('');
  const [star, setStar] = useState(0);
  const groups = useMemo(() => cardGroups(list, others, version), [list, others, version]);
  const stars = useMemo(() => [...new Set(groups.flatMap((g) => g.ops.map((c) => c.rarity)).filter((r) => r > 0))].sort((a, b) => b - a), [groups]);
  const known = !!current && (byChar ? byChar.has(current) : list.some((c) => c.charId === current));
  // a pick still loading (the 自选 pool, the roster): neither 默认 nor a notice yet
  const waiting = !!current && !known && pending;
  const lost = !!current && !known && !pending;
  const autoOn = !known && !waiting;
  const needle = q.trim().toLowerCase();
  const shown = groups.map((g) => ({ ...g, ops: g.ops.filter((c) => (!star || c.rarity === star) && cardMatches(c, needle)) }));
  const count = shown.reduce((n, g) => n + g.ops.length, 0);
  const rosterBusy = rosterState === 'idle' || rosterState === 'loading';
  const tile = (c, key) => {
    const src = chessAvatarUrl(m, c, { skin: ownerSkin(c.charId, { localSkins }) });
    const on = known && c.charId === current;
    const title = c.other && Array.isArray(c.periods) && c.periods.length ? `${c.name} · ${c.periods.map((p) => versionLabel(p)).join(' / ')}` : c.name;
    return html`<button key=${c.charId} type="button" class=${`cardpick__op r${c.rarity}${on ? ' is-on' : ''}`} aria-pressed=${on ? 'true' : 'false'}
        data-char=${c.charId} data-group=${key} data-autofocus=${on ? '' : undefined} title=${title} onClick=${() => onPick(c.charId)}>
      <${CardThumb} src=${src} name=${c.name} />
      <span class=${`cardpick__name${longWord(c.name) ? ' is-long' : ''}`}>${c.name}</span>${c.rarity ? html`<span class="cardpick__star num">${c.rarity}★</span>` : null}
    </button>`;
  };
  const roomOps = shown.find((g) => g.key === 'room')?.ops || [];
  return html`<${Modal} open=${true} class="cardpick" micro="SEAT CARD OPERATOR" title=${t('名片干员')} width="min(10.4rem, 96vw)"
      onClose=${onClose} actions=${html`<${Button} variant="ghost" onClick=${onClose}>${t('关闭')}<//>`}>
    <div class="cardpick__bar">
      <${TextField} class="cardpick__search" size="sm" icon="search" value=${q} onInput=${setQ} placeholder=${t('搜索干员')} />
      <div class="cardpick__stars" role="radiogroup" aria-label=${t('稀有度')}>
        ${[0, ...stars].map((v) => html`<button key=${v} type="button" role="radio" aria-checked=${star === v ? 'true' : 'false'}
          class=${star === v ? 'is-on' : ''} onClick=${() => setStar(v)}>${v ? html`<span class="num">${v}★</span>` : t('全部')}</button>`)}
      </div>
    </div>
    <div class="cardpick__grid" data-testid="card-picker">
      <p key="h-room" class="cardpick__group" role="heading" aria-level="3" data-group="room">${t('本房间版本 · {version}', { version: versionLabel(version) })}</p>
      <button key="auto" type="button" class=${`cardpick__op cardpick__op--auto${autoOn ? ' is-on' : ''}`} aria-pressed=${autoOn ? 'true' : 'false'}
          data-char="" data-group="room" data-autofocus=${autoOn ? '' : undefined} title=${t('按博士编号自动分配')} onClick=${() => onPick('')}>
        <span class="cardpick__img"><${Icon} name="refresh" /></span><span class="cardpick__name">${t('默认')}</span>
      </button>
      ${roomOps.map((c) => tile(c, 'room'))}
      ${shown.filter((g) => g.key !== 'room' && g.ops.length).map((g) => [
        html`<p key=${`h-${g.key}`} class="cardpick__group" role="heading" aria-level="3" data-group=${g.key}>${t('其他时期 · {version}', { version: versionLabel(g.version) })}</p>`,
        ...g.ops.map((c) => tile(c, g.key)),
      ])}
    </div>
    ${shown.length ? null : html`<p class="cardpick__empty">${t('没有符合条件的干员')}</p>`}
    <p class="cardpick__note"><${Icon} name="info" />${echo ? t('选择后，深潜房里的博士都会看到这张立绘') : t('选择后，同盟里的博士都会看到这张立绘')}</p>
  <//>`;
}

/**
 * The 4-digit number on a seat card's name plate (`DOCTOR #1234`).
 *
 * 优先用账号的真实 tag（room.state seats[].tag，来自 users.tag）：那是玩家在后台/资料里看到的编号，
 * 稳定、跨设备、跨重连都不变。
 *
 * 上游的做法是对 playerId 做 FNV-1a 哈希（components.js doctorNo），而 playerId 是
 * net.js 里 `'p_' + randomBytes(5).toString('hex')` 随机生成的**每次会话都不一样**——
 * 于是同一个玩家的编号每次重连都变。玩家会以为"我的编号不对/资料被改了"。
 *
 * 拿不到 tag 时（游客、或连到还没更新 lobby.js 的老节点）回退到上游的哈希，行为与本服改造前一致。
 * @param {{ tag?: string|null, playerId?: any }} seat
 * @returns {string}
 */
function seatNo(seat) {
  const tag = seat && typeof seat.tag === 'string' && /^[0-9]{4}$/.test(seat.tag) ? seat.tag : null;
  return tag || doctorNo(seat ? seat.playerId : null);
}

/**
 * One seat: a tall card — the top strip (P#), the 名片干员 portrait (or the avatar frame: a bot, no art pack), 创建者, the
 * state at the bottom (准备中 / 待命中 / 已就绪 with its box) — and the name plate under it. The art's text sits in two
 * groups in flow, `.rseat__top` (the badge, 更换立绘, the tags) and `.rseat__low` (the operator's name, the state), so a
 * larger 文字大小 wraps and pushes them apart rather than drawing one over another (§35.18 review). One's own card offers 更换立绘
 * (`onPickCard`); the host gets 移出 / 移除 AI 队友 at the top right. One's own card in a co-op room carries 转为观战 at
 * that corner too (`onSpectate`), shown only on a short screen, where the 观战席 bar gives its line up (room.css). An
 * empty seat: 邀请 (copies the key) and, for the host of a co-op room, 添加 AI 队友. `portrait` is the outfit's picture,
 * `portraitDefault` the operator's default one (given when an outfit is worn): a picture that fails to load gives way to
 * the next, the last to the avatar frame.
 */
/** An AI seat's strategy (自动选择 when none is set); the host's is a button opening the picker. */
function BotBandChip({ seat, gd, editable, busy, onOpen }) {
  const band = typeof seat.band === 'string' ? gd.band(seat.band) : null;
  const body = html`${band ? html`<${BandIcon} bandId=${band.bandId} size="sm" />` : html`<${Icon} name="robot" />`}
    <span class="seat__band-name">${band ? band.name : typeof seat.band === 'string' ? seat.band : t('自动选择')}</span>`;
  return editable
    ? html`<button type="button" class="seat__band rseat__band is-editable" disabled=${busy} onClick=${onOpen}
        title=${t('指定该 AI 队友选择的策略')} aria-label=${t('指定该 AI 队友选择的策略')}>
        <span class="seat__band-k">${t('策略')}</span>${body}<${Icon} name="edit" /></button>`
    : html`<span class="seat__band rseat__band"><span class="seat__band-k">${t('策略')}</span>${body}</span>`;
}

/**
 * 房主给某个 AI 座位指定策略的选择框：第一项是「自动选择」，后面是这个模式开放的全部盟约。
 * 已经指定给**别的** AI 座位的策略会置灰并标出是哪个 AI 拿了（服务端也会拒绝重复指定）。
 *
 * ★ 2026-11-02：扩容房开了「允许重复选择策略」(allowRepeat) 时**不置灰也不标占用** ——
 *   那时两个 AI 拿同一个盟约是合法的（服务端 roomAllowsRepeatBands 同口径，
 *   Match 的 bandTaken() 在 allowRepeat 下也恒为 false）。
 */
function BotBandPicker({ seat, room, gd, busy, onClose, onPick }) {
  const seats = roomFacts(room, null).seats;
  // 扩容房开了「禁用鸭爵策略」时这个盟约要从列表里去掉（与服务端同一套规则）
  const bands = allowedBands(gd.list('bands'), 'MULTI', seats.length > MAX_SEATS && room.experimental?.disableDuckLord === true, null, room.tournamentBannedBands || []);
  // 与 server/lobby.js roomAllowsRepeatBands 同口径：扩容房 + 实验项打开
  const allowRepeat = seats.length > MAX_SEATS && room.experimental?.allowRepeat === true;
  const usedBy = new Map();
  if (!allowRepeat) {
    for (const s of seats) if (s && s.isBot && s.seat !== seat.seat && typeof s.band === 'string') usedBy.set(s.band, s.name);
  }
  return html`<${Modal} open=${true} onClose=${onClose} title=${t('指定 AI 策略：{name}', { name: seat.name })} micro="AI STRATEGY"
      class="botband-dlg" actions=${html`<${Button} variant="secondary" data-autofocus onClick=${onClose}>${t('关闭')}<//>`}>
    <p class="botband-dlg__tip t-dim">${allowRepeat
      ? t('开局选择策略时，该 AI 队友会直接选择指定的策略。本房允许重复选择策略，多个 AI 可以选同一个。')
      : t('开局选择策略时，该 AI 队友会直接选择指定的策略，其他博士不能再选它。')}</p>
    <div class="botband-dlg__grid" role="listbox" aria-label=${t('策略')}>
      <button type="button" role="option" aria-selected=${seat.band == null ? 'true' : 'false'} disabled=${busy}
          class=${`botband ${seat.band == null ? 'is-sel' : ''}`} onClick=${() => onPick(null)}>
        <span class="botband__auto"><${Icon} name="robot" /></span><span class="botband__name">${t('自动选择')}</span>
      </button>
      ${bands.map((b) => {
        const other = usedBy.get(b.bandId);
        return html`<button key=${b.bandId} type="button" role="option" aria-selected=${seat.band === b.bandId ? 'true' : 'false'}
            disabled=${busy || !!other} title=${other ? t('已指定给 {name}', { name: other }) : b.effectName || b.name}
            class=${`botband ${seat.band === b.bandId ? 'is-sel' : ''} ${other ? 'is-used' : ''}`} onClick=${() => onPick(b.bandId)}>
          <${BandIcon} bandId=${b.bandId} size="md" /><span class="botband__name">${b.name}</span>
          ${other ? html`<span class="botband__used">${other}</span>` : b.effectName ? html`<span class="botband__eff">${b.effectName}</span>` : null}
        </button>`;
      })}
    </div>
  <//>`;
}

function SeatCard({ seat, index, room, facts, myId, busy, onAddBot, onRemoveBot, onKick, onInvite, portrait = null, portraitDefault = null, operator = null, onPickCard = null, onSpectate = null, fresh = false, gd = null, onBotBand = null }) {
  const [badArt, setBadArt] = useState([]);
  const adminId = useStore((s) => s.adminId === true);
  const coop = room.mode !== 'solo';
  // 「深渊回响」房间：同一张座位卡，深潜房说「深潜密钥 / 移出深潜」（维护者 2026-11-08：
  // 「深渊回响房间中的同盟模拟去掉改成深渊回响，同盟密钥也改成深渊回响使用的名字的密钥」）
  const echo = room.variant === 'deepecho';
  const tournament = room.variant === 'tournament';
  // the 转场 flash: a seat that turns ready (or becomes the host's), and an AI teammate added while the room is open
  // (`fresh`: this card mounted after the room was already on screen).
  // 赛事房的房主也要手动准备：不能用 hostId 默认点亮，否则房主点准备时不会触发和其他人一样的闪光。
  const hostCountsAsReady = room.variant !== 'tournament' && seat?.playerId === room.hostId;
  const flash = useRise(!!seat && (seat.ready || seat.isBot || hostCountsAsReady), 700, fresh);
  if (!seat) {
    // 赛事房禁止 AI 补位（服务端 room.addBot 会直接拒），空位只留给本队队员。
    const canAdd = coop && facts.isHost && room.variant !== 'tournament';
    const invitable = coop && !facts.spectating;
    return html`<article class="seat seat--empty rseat rseat--empty" style=${`--i:${index}`}>
      <span class="rseat__clip" aria-hidden="true"></span>
      <header class="rseat__strip"><i></i><span class="num">P${index + 1}</span></header>
      <div class="rseat__art">
        ${invitable
          ? html`<button type="button" class="rseat__invite" onClick=${onInvite} title=${echo ? t('复制深潜密钥以邀请队友') : tournament ? t('复制赛事密钥以邀请队友（仅本队队员能入座）') : t('复制同盟密钥以邀请队友')}>
              <span class="rseat__plus" aria-hidden="true"></span><b>${t('邀请')}</b><small>${echo ? t('复制深潜密钥以邀请队友') : tournament ? t('复制赛事密钥以邀请队友') : t('复制同盟密钥以邀请队友')}</small></button>`
          : html`<span class="rseat__wait"><small>${t('等待博士加入')}</small></span>`}
        ${canAdd ? html`<${Button} variant="secondary" size="sm" icon="robot" class="rseat__add" loading=${busy === 'add'} onClick=${onAddBot}>${t('添加 AI 队友')}<//>` : null}
        <span class="rseat__noinfo" aria-hidden="true">NOINFO</span>
      </div>
      <div class="rseat__plate rseat__plate--empty"><span class="seat__state t-dim">${t('空位')}</span></div>
    </article>`;
  }
  const consent = room.content?.trusted?.consent?.[seat.seat];
  const isMe = seat.playerId === myId;
  const isHostSeat = seat.playerId === room.hostId;
  const offline = seat.connected === false && !seat.isBot;
  // 普通房房主用「开始」代替准备；赛事房房主也必须点「准备就绪」，座位状态跟其他队员一样切换。
  const hostAutoReady = isHostSeat && room.variant !== 'tournament';
  const state = offline ? 'offline' : hostAutoReady ? 'host' : seat.ready || seat.isBot ? 'ready' : 'waiting';
  const lit = state === 'ready' || state === 'host';
  const art = seat.isBot ? null : seatArtSrc([portrait, portraitDefault], badArt);
  const canPick = isMe && !seat.isBot && !!onPickCard;
  // an AI teammate's name without its 「AI·」 prefix on a phone (room.css; botNameParts)
  const botPrefix = botNameParts(seat);
  return html`<article class=${`seat rseat${isMe ? ' is-me' : ''}${isHostSeat ? ' is-host' : ''}${seat.isBot ? ' is-bot' : ''}${art ? ' has-art' : ''}${lit ? ' is-lit' : ''}${flash ? ' is-flash' : ''} is-${state}`}
      style=${`--i:${index}`}>
    <span class="rseat__clip" aria-hidden="true"></span>
    <header class="rseat__strip"><i></i><span class="num">P${index + 1}</span></header>
    <div class="seat__art rseat__art">
      ${art
        ? html`<img key=${art} class="seat__portrait" src=${art} alt="" draggable=${false} onError=${() => setBadArt((b) => (b.includes(art) ? b : [...b, art]))} />`
        : html`<${AvatarFrame} size="xl" name=${seat.name} seat=${index} bot=${seat.isBot} self=${isMe} ready=${state === 'ready'} offline=${offline} />`}
      <div class="rseat__top">
        ${isHostSeat ? html`<span class="rseat__host"><${Icon} name="crown" />${t('创建者')}</span>` : null}
        ${seat.isBot ? html`<span class="rseat__bot"><${Icon} name="robot" />${t('AI 队友')}</span>` : null}
        ${canPick ? html`<button type="button" class="rseat__pick" data-testid="seat-card-pick" onClick=${onPickCard}
          title=${t('更换名片干员')} aria-label=${t('更换名片干员')}><${Icon} name="edit" /><span>${t('更换立绘')}</span></button>` : null}
        ${consent ? html`<span class="rseat__tag" data-testid="script-consented">${t('已同意')}</span>` : null}
        ${facts.needsContent && !seat.isBot ? html`<span class=${`rseat__tag seat__content is-${seat.content || 'loading'}`} data-testid="seat-content">
          ${facts.versionRoom
            ? seat.content === 'ready' ? t('版本数据就绪') : seat.content === 'failed' ? t('版本数据校验失败') : t('版本数据载入中')
            : seat.content === 'ready' ? t('插件内容就绪') : seat.content === 'failed' ? t('插件内容校验失败') : t('插件内容载入中')}
        </span>` : null}
      </div>
      ${offline ? html`<span class="rseat__lost"><${Icon} name="wifiOff" />${t('连接中断')}</span>` : null}
      ${seat.isBot && coop && gd && onBotBand && room.variant !== 'tournament'
        ? html`<${BotBandChip} seat=${seat} gd=${gd} editable=${facts.isHost && !room.matchmaking} busy=${busy === `band${index}`}
            onOpen=${() => onBotBand(index)} />`
        : null}
      <div class="rseat__low">
        ${art ? html`<span class="seat__op">${operator?.name || ''}</span>` : null}
        <span class=${`rseat__state seat__state--${state}`}>
          <span class="rseat__box">${lit ? html`<${Icon} name="check" />` : null}</span>
          <span class="rseat__said">${state === 'ready' ? t('已就绪') : state === 'host' ? t('待命中') : state === 'offline' ? t('连接中断') : t('准备中')}</span>
        </span>
      </div>
    </div>
    ${seat.isBot && facts.isHost ? html`<button type="button" class="rseat__kick" disabled=${busy === `rm${index}`} onClick=${() => onRemoveBot(index)}
      title=${t('移除该 AI 队友')} aria-label=${t('移除 AI 队友')}><${Icon} name="robot" /><${Icon} name="close" /></button>` : null}
    ${!seat.isBot && !isMe && facts.isHost ? (seat.admin === true
      ? html`<button type="button" class="rseat__kick" disabled title=${t('管理员不能被移出房间')} aria-label=${t('管理员不能被移出房间')}><${Icon} name="user" /><${Icon} name="close" /></button>`
      : html`<button type="button" class="rseat__kick" disabled=${busy === `kick${index}`}
        onClick=${() => onKick(index, seat.name, seat.playerId)} title=${echo ? t('将该博士移出深潜') : t('将该博士移出同盟')} aria-label=${t('移出该博士')}><${Icon} name="user" /><${Icon} name="close" /></button>`) : null}
    ${isMe && coop && onSpectate ? (() => {
      const why = spectateSwitchReason(room, facts, myId, adminId);
      return html`<button type="button" class="rseat__spectate" data-testid="seat-spectate" disabled=${!!why || !!busy}
        onClick=${onSpectate} title=${why || t('转为观战')} aria-label=${t('转为观战')}><${Icon} name="eye" /></button>`;
    })() : null}
    <div class="rseat__plate">
      ${isMe ? html`<span class="rseat__me" role="img" aria-label=${t('你')} title=${t('你')}><${Icon} name="info" /></span>` : null}
      <${AvatarFrame} size="sm" name=${seat.name} seat=${index} bot=${seat.isBot} self=${isMe} />
      <span class="rseat__who"><b class="seat__name">${botPrefix ? html`<span class="seat__name-pre">${botPrefix[0]}</span>${botPrefix[1]}` : seat.name || t('博士')}</b>${isMe ? html`<span class="seat__you" aria-hidden="true">${t('你')}</span>` : null}<${SeatTitle} title=${seat.title} /></span>
      <small class="rseat__doc">${seat.isBot ? 'AUTONOMOUS UNIT' : `DOCTOR #${seatNo(seat)}`}</small>
    </div>
  </article>`;
}

/**
 * 称号（维护者 2026-11-07）：后台给账号设的，显示在玩家名字后面（座位卡 / 观战席）。
 *
 * 数据是服务端随令牌下发的 { id, name, tone, desc }（后台可以自定义称号，所以前端不查目录）：
 * 名字过 t()（内置称号在四个语言包里有 msgid，自定义的原样显示），
 * 配色是 CSS 钩子 .seat__title.is-<tone>；字段缺失就不显示，绝不抛错。
 */
function SeatTitle({ title }) {
  // 称号信息**全部随令牌下发**（{ id, name, tone, desc }）：后台可以自定义，
  // 所以浏览器不依赖 shared/titles.js 那份内置目录，少一个 ESM 依赖也就少一种 404 的可能。
  const rec = title && typeof title === 'object' ? title : null;
  if (!rec || !rec.name) return null;
  const tone = rec.tone || 'echo';
  return html`<span class=${'seat__title is-' + tone} title=${rec.desc ? t(rec.desc) : ''} data-title=${rec.id || ''}>${t(rec.name)}</span>`;
}

/** 观战席: the room's spectators (host: ✕ frees a seat), and 入座 for a spectator while a player seat is free. */
function SpectatorBar({ room, facts, myId, busy, onRemove, onSit, onSpectate }) {
  const adminId = useStore((s) => s.adminId === true);
  if (room.mode === 'solo') return null;
  const reason = spectateSwitchReason(room, facts, myId, adminId);
  const compact = spectatorStripCompact(facts.spectators.length);
  const cap = spectatorSeatLimit(room?.maxSpectators);
  // 赛事房：只有本队队员能从观战席入座。后端 room.state 逐会话下发 tournamentCanSit，
  // 前端不再只凭「有空位」就显示「入座」—— 那会让非队员点了才被后端拒绝。
  const canSit = facts.spectating && facts.emptySeats > 0 && facts.tournamentCanSit;
  const sitBlocked = facts.spectating && facts.emptySeats > 0 && !facts.tournamentCanSit;
  // an empty bar (no spectator yet: only the count and 转为观战) gives its line up on a short screen (room.css)
  return html`<section class=${`specbar${facts.spectators.length ? '' : ' specbar--empty'}`} aria-label=${t('观战席')}>
    <span class="specbar__label"><${Icon} name="eye" />${t('观战席')}<b class="num">${facts.spectators.length}</b>${facts.unlimitedSpectators ? null : html`<span class="num t-dim">/${facts.maxSpectators}</span>`}</span>
    ${facts.spectators.map((s) => html`<span key=${s.playerId} class=${`specbar__who${s.playerId === myId ? ' is-me' : ''}${s.connected === false ? ' is-offline' : ''}`}>
      ${s.connected === false ? html`<${Icon} name="wifiOff" />` : null}${s.name || t('博士')}${s.playerId === myId ? html`<span class="seat__you">${t('你')}</span>` : null}<${SeatTitle} title=${s.title} />
      ${facts.isHost ? (s.admin === true
        ? html`<${Button} variant="ghost" size="sm" square=${true} icon="close" disabled=${true}
          aria-label=${t('管理员不能被移出房间')} title=${t('管理员不能被移出房间')} />`
        : html`<${Button} variant="ghost" size="sm" square=${true} icon="close" loading=${busy === `rs${s.playerId}`}
          onClick=${() => onRemove(s.playerId)} aria-label=${t('移出观战者 {name}', { name: s.name || '' })} title=${t('移出该观战者')} />`) : null}
    </span>`)}
    ${canSit ? html`<${Button} size="sm" icon="user" loading=${busy === 'sit'} onClick=${onSit}>${t('入座')}<//>` : null}
    ${sitBlocked ? html`<span class="t-dim">${t('仅本队可加入')}</span>` : null}
    ${facts.mine ? html`<${Button} variant="secondary" size="sm" icon="eye" disabled=${!!reason || !!busy} loading=${busy === 'spectate'}
      title=${reason || t('转为观战')} data-testid="room-spectate" onClick=${onSpectate}>${t('转为观战')}<//>` : null}
  </section>`;
}

/** The 「不限时」 switch (a timed solo): the host toggles it, everybody else sees its state. */
function SoloUnlimitedToggle({ option, busy, onToggle }) {
  if (!option) return null;
  return html`<div class="ailast">
    <${Tooltip} text=${t('关闭本局休整与机变的计时。官方为休整期每轮 300 秒、机变 150 秒。')}>
      <button type="button" role="switch" aria-checked=${option.on ? 'true' : 'false'} data-testid="room-solo-unlimited"
          class=${`dpick__opt ailast__opt${option.on ? ' is-active' : ''}`} disabled=${!option.editable || !!busy}
          onClick=${() => option.editable && onToggle(!option.on)}>
        <${Icon} name="check" class=${option.on ? 'is-on' : ''} />${t('不限时')}
      </button>
    <//>
    ${option.editable ? null : html`<span class="t-dim">${t('由创建者设置')}</span>`}
  </div>`;
}

/** The 「AI 队友最后选择」 switch (co-op): the host toggles it, everybody else sees its state. */
function AiLastToggle({ option, busy, onToggle }) {
  if (!option) return null;
  return html`<div class="ailast">
    <${Tooltip} text=${t('策略与机变轮选时，所有博士先于 AI 队友选择')}>
      <button type="button" role="switch" aria-checked=${option.on ? 'true' : 'false'}
          class=${`dpick__opt ailast__opt${option.on ? ' is-active' : ''}`} disabled=${!option.editable || !!busy}
          onClick=${() => option.editable && onToggle(!option.on)}>
        <${Icon} name="check" class=${option.on ? 'is-on' : ''} />${t('AI 队友最后选择')}
      </button>
    <//>
    ${option.editable ? null : html`<span class="t-dim">${t('由创建者设置')}</span>`}
  </div>`;
}

function AiTakeoverToggle({ option, busy, onToggle }) {
  if (!option) return null;
  return html`<div class="ailast">
    <${Tooltip} text=${t('默认关闭。开启后，观战者可在休整期经同房间真人投票接替 AI；继承记录不计个人统计或奖励。')}>
      <button type="button" role="switch" aria-checked=${option.on ? 'true' : 'false'} data-testid="room-ai-takeover"
          class=${`dpick__opt ailast__opt${option.on ? ' is-active' : ''}`} disabled=${!option.editable || !!busy}
          onClick=${() => option.editable && onToggle(!option.on)}>
        <${Icon} name="check" class=${option.on ? 'is-on' : ''} />${t('允许观战者接替 AI')}
      </button>
    <//>
    ${option.editable ? null : html`<span class="t-dim">${t('由创建者设置')}</span>`}
  </div>`;
}

/**
 * ⚙ of the bottom pill (co-op): 同盟设置 — the 模拟难度 (opens 选择模拟协议: the host's 确认, the others' read-only view)
 * and the 「AI 队友最后选择」 switch. Closes on a click outside it or Esc.
 */
/** Experimental room button (the host owns the options; every other seat sees them read-only). */
function ExperimentalControl({ room, isHost, busy, onApply }) {
  const [open, setOpen] = useState(false);
  const [capacity, setCapacity] = useState(4);
  const [capOpen, setCapOpen] = useState(false);
  const [revival, setRevival] = useState(false);
  const [independent, setIndependent] = useState(false);
  const [noDuck, setNoDuck] = useState(false);
  const [repeat, setRepeat] = useState(false);
  // 鸭爵叠加（本服新增）：只在「允许重复选择策略」打开时出现，见下方 showDuckStack。
  const [stackDuck, setStackDuck] = useState(false);
  // 实验性战斗规则（任意模式、任意容量都能开，与人数无关）
  const [layerCapOff, setLayerCapOff] = useState(false);
  const [traitStackOff, setTraitStackOff] = useState(false);
  const [hitLimitOff, setHitLimitOff] = useState(false);
  // 【AI 联防置后】：联防优先真人，AI 队友 / 托管中的博士排后
  const [uniteFirst, setUniteFirst] = useState(false);
  // 作弊控制台（维护者 2026-11-17）：开了之后房主在对局里能用测试控制台，且本局不记录、不进排行榜
  const [cheatConsole, setCheatConsole] = useState(false);
  const [enemyHp, setEnemyHp] = useState(1);
  // 【按回合设置敌人生命倍率】：null = 用单值；数组 = [[起始回合, 倍率], …]（第一段必须从第 1 回合起）
  const [hpPlan, setHpPlan] = useState(null);
  const [atkPlan, setAtkPlan] = useState(null);
  // BOSS 独立倍率：1 = 跟全体走
  const [bossHp, setBossHp] = useState(1);
  const [bossAtk, setBossAtk] = useState(1);
  const [enemyAtk, setEnemyAtk] = useState(1);
  // 手动指定卡池编组（shared/poolPlan.js）：null = 用自动规则
  const [poolPlan, setPoolPlan] = useState(null);
  const [poolOpen, setPoolOpen] = useState(false);
  const wrapRef = useRef(null);
  // 实验性弹窗是挂在 .rs-opts 里的 position: fixed 整屏遮罩，而 .rs-opts 带 translateX(-50%)，
  // 会成为固定后代的包含块：弹窗于是相对那个小面板定位，被推到屏幕外，「应用」点不到。
  // 打开时给 .rs-opts 加 .has-exp-modal（CSS 去掉它的 transform），关闭时移除。
  useEffect(() => {
    const opts = wrapRef.current?.closest('.rs-opts');
    if (!opts) return undefined;
    opts.classList.toggle('has-exp-modal', open);
    return () => opts.classList.remove('has-exp-modal');
  }, [open]);
  if (room?.mode === 'solo') return null;
  // The host alone may change the options regardless of account role; server-side
  // experimentalOpen() is the separate gate for whether the node allows these rooms.
  const canEdit = isHost;
  const exp = room?.experimental || {};
  const currentCap = Number(room?.capacity) || Number(exp.playerCapacity) || 4;
  // 卡池编辑器的座位表：按座位号排好，空位留 null（编辑器自己画「空席」）
  const myId = useStore((s) => s.me.playerId);
  // ★ 2026-11-20（维护者：观战者不需要看到这个按钮）：观战时整块「作弊控制台」不渲染 ——
  //   服务端对观战者是拒绝的（room.watcherOf / ERR.SPECTATOR），客户端也只在有座位时给控制台入口，
  //   所以这个开关对观战者只是噪音。
  const amSpectator = isSpectating(room, myId);
  const seatsForPools = (() => {
    const out = new Array(currentCap).fill(null);
    for (const s of Array.isArray(room?.seats) ? room.seats : []) {
      const i = Number(s?.seat);
      if (Number.isInteger(i) && i >= 0 && i < currentCap) out[i] = s;
    }
    return out;
  })();
  // 已坐的席位号：初始编组按它来撒（参考版 takenSeats）。20 人房只坐了 6 个人时，
  // 自动规则是 3+3 两个池，而不是按满员撒成 5 个池 —— 空席跟着前一个席位走。
  const takenSeats = seatsForPools.flatMap((s, i) => (s ? [i] : []));
  const autoPlan = autoPoolPlan(currentCap, { seats: takenSeats, independent: !!exp.disableSharedPool });
  // 手动编组和「独立卡池」是同一件事的两种说法：编组由房主自己排时，独立卡池就没有意义了
  // （参考版 poolRows 也是这样：手动编组开着就把「禁用共享卡池」那个开关禁用并注明）。
  const manualPools = Array.isArray(poolPlan) && poolPlan.length === currentCap;
  /** 鸭爵叠加（本服新增）：没有「允许重复选择策略」就没有多个鸭爵可叠，所以跟着 repeat 一起显示/收起。 */
  /**
   * 鸭爵叠加（本服新增）的显示条件：
   *   - 扩展房（人数 > 4）：普通 4 人房没有这些选项
   *   - 勾了「允许重复选择策略」：去重时一支队伍最多一个鸭爵，叠加无从谈起
   *   - **没有勾「禁用鸭爵策略」**：鸭爵都被禁了，再来一个「鸭爵可叠加」是自相矛盾的选项
   */
  const showDuckStack = capacity > 4 && repeat && !noDuck;
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next) {
      setCapacity(currentCap);
      setCapOpen(false);
      setRevival(exp.revivalEnabled === true);
      setIndependent(exp.disableSharedPool === true);
      setNoDuck(exp.disableDuckLord === true);
      setRepeat(exp.allowRepeat === true);
      setStackDuck(exp.stackDuckLord === true);
      setLayerCapOff(exp.disableLayerCap === true);
      setTraitStackOff(exp.traitStackUnlimited === true);
      setHitLimitOff(exp.disableHitLimit === true);
      setUniteFirst(exp.uniteHumansFirst === true);
      setCheatConsole(exp.cheatConsole === true);
      setEnemyHp(isEnemyMultiplier(exp.enemyHpMul) ? exp.enemyHpMul : 1);
      setHpPlan(Array.isArray(exp.enemyHpPlan) ? exp.enemyHpPlan.map((s) => [s[0], s[1]]) : null);
      setAtkPlan(Array.isArray(exp.enemyAtkPlan) ? exp.enemyAtkPlan.map((s) => [s[0], s[1]]) : null);
      setBossHp(isEnemyMultiplier(exp.bossHpMul) ? exp.bossHpMul : 1);
      setBossAtk(isEnemyMultiplier(exp.bossAtkMul) ? exp.bossAtkMul : 1);
      setEnemyAtk(isEnemyMultiplier(exp.enemyAtkMul) ? exp.enemyAtkMul : 1);
      // 卡池编组：房间已有的照搬，没有就从「自动规则会怎么分」开始（编辑器的起点）
      setPoolPlan(Array.isArray(exp.poolPlan) ? exp.poolPlan.slice() : null);
    }
  };
  const apply = () => {
    if (!canEdit) return;
    const experimental = {
      revivalEnabled: revival,
      // ⚠ `disableSharedPool` 必须**永远**写出来：`isExperimental` 要求两个默认键都存在，
      // 少一个服务端就判成 BAD_MSG（玩家看到的「无效的请求」）—— 手动编组时写 false 即可。
      disableSharedPool: manualPools ? false : independent,
      ...(capacity > 4 ? { playerCapacity: capacity } : {}),
      ...(capacity > 4 && noDuck ? { disableDuckLord: true } : {}),
      ...(capacity > 4 && repeat ? { allowRepeat: true } : {}),
      ...(capacity > 4 && repeat && stackDuck ? { stackDuckLord: true } : {}),
      // 实验性战斗规则：关闭时一个键都不写（房间指纹与旧房间保持一致）
      ...(layerCapOff ? { disableLayerCap: true } : {}),
      ...(traitStackOff ? { traitStackUnlimited: true } : {}),
      ...(hitLimitOff ? { disableHitLimit: true } : {}),
      ...(uniteFirst ? { uniteHumansFirst: true } : {}),
      ...(cheatConsole ? { cheatConsole: true } : {}),
      ...(hpPlan && hpPlan.length ? { enemyHpPlan: hpPlan } : enemyHp !== 1 ? { enemyHpMul: enemyHp } : {}),
      ...(atkPlan && atkPlan.length ? { enemyAtkPlan: atkPlan } : enemyAtk !== 1 ? { enemyAtkMul: enemyAtk } : {}),
      ...(bossHp !== 1 ? { bossHpMul: bossHp } : {}),
      ...(bossAtk !== 1 ? { bossAtkMul: bossAtk } : {}),
      // 手动指定卡池编组：长度必须等于人数，对不上就不发（服务端也会拒）
      ...(manualPools ? { poolPlan: poolPlan.slice() } : {}),
    };
    setOpen(false);
    setCapOpen(false);
    onApply(experimental);
  };
  return html`<div class="exp-wrap" ref=${wrapRef}>
    <${Tooltip} text=${t('调整同盟人数与特殊规则：队友复活、独立卡池、禁用鸭爵策略、允许重复选择策略')}>
      <button type="button" class=${`dpick__opt ailast__opt exp-btn${open ? ' is-active' : ''}`} disabled=${!!busy} onClick=${toggle}
        title=${t('实验性选项')} aria-haspopup="dialog" aria-expanded=${open ? 'true' : 'false'}>
        <${Icon} name="gear" class=${open ? 'is-on' : ''} />${t('实验性功能')}
      </button>
    <//>
    ${open ? html`<div class=${`modal exp-modal${capOpen ? ' has-cap-open' : ''}`} role="dialog" aria-modal="true" aria-label=${t('实验性选项')} onClick=${() => setOpen(false)}>
      <div class="modal__box exp-modal__box" onClick=${(e) => e.stopPropagation()}>
      <h4>${t('实验性选项')}</h4>
      <div class="exp-modal__body">
      <div class="rs-opts__row">
        <span class="rs-opts__k">${t('同盟人数')}</span>
        <div class="exp-cap">
          <button type="button" class=${`rs-opts__diff exp-cap__btn${capOpen ? ' is-open' : ''}`} disabled=${!!busy || !canEdit}
            aria-haspopup="listbox" aria-expanded=${capOpen ? 'true' : 'false'}
            onClick=${() => canEdit && !busy && setCapOpen(!capOpen)}>
            <span class="num">${capacity}</span>
            <svg class="exp-cap__arrow" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="square" /></svg>
          </button>
          ${capOpen ? html`<div class="exp-cap__menu" role="listbox" aria-label=${t('同盟人数')}>
            ${Array.from({ length: 17 }, (_, i) => i + 4).map((n) => html`<button key=${n} type="button" role="option"
              aria-selected=${capacity === n ? 'true' : 'false'} class=${capacity === n ? 'is-selected' : ''}
              onClick=${() => { setCapacity(n); setCapOpen(false); }}>${n}</button>`)}
          </div>` : null}
        </div>
        <span class="t-dim">${t('每队人数上限')}</span>
      </div>
      <div class="exp-modal__switches">
      <${Tooltip} text=${t('没漏怪的队友可用 10 点生命救回队友')}>
        <button type="button" role="switch" aria-checked=${revival ? 'true' : 'false'} data-testid="exp-revival"
            class=${`dpick__opt ailast__opt${revival ? ' is-active' : ''}`} disabled=${!!busy || !canEdit}
            onClick=${() => { setCapOpen(false); canEdit && setRevival(!revival); }}>
          <${Icon} name="check" class=${revival ? 'is-on' : ''} />${t('队友复活')}
        </button>
      <//>
      <${Tooltip} text=${manualPools ? t('已由手动编组决定。') : t('每名博士使用自己的卡池，不与他人共享')}>
        <button type="button" role="switch" aria-checked=${independent ? 'true' : 'false'} data-testid="exp-independent"
            class=${`dpick__opt ailast__opt${independent ? ' is-active' : ''}`} disabled=${!!busy || !canEdit || manualPools}
            onClick=${() => { setCapOpen(false); canEdit && !manualPools && setIndependent(!independent); }}>
          <${Icon} name="check" class=${independent ? 'is-on' : ''} />${t('独立卡池')}
        </button>
      <//>
      ${capacity > 4 ? html`<${Tooltip} text=${t('多人大厅里不出现鸭爵策略')}>
        <button type="button" role="switch" aria-checked=${noDuck ? 'true' : 'false'} data-testid="exp-no-duck"
            class=${`dpick__opt ailast__opt${noDuck ? ' is-active' : ''}`} disabled=${!!busy || !canEdit}
            onClick=${() => { setCapOpen(false); if (canEdit) { setNoDuck(!noDuck); if (!noDuck) setStackDuck(false); } }}>
          <${Icon} name="check" class=${noDuck ? 'is-on' : ''} />${t('禁用鸭爵策略')}
        </button>
      <//>` : null}
      ${capacity > 4 ? html`<${Tooltip} text=${t('允许同一队伍中重复出现同一种策略')}>
        <button type="button" role="switch" aria-checked=${repeat ? 'true' : 'false'} data-testid="exp-repeat"
            class=${`dpick__opt ailast__opt${repeat ? ' is-active' : ''}`} disabled=${!!busy || !canEdit}
            onClick=${() => { setCapOpen(false); if (canEdit) { setRepeat(!repeat); if (repeat) setStackDuck(false); } }}>
          <${Icon} name="check" class=${repeat ? 'is-on' : ''} />${t('允许重复选择策略')}
        </button>
      <//>` : null}
      ${showDuckStack ? html`<${Tooltip} text=${t('多名队友同时选择鸭爵策略时，各自替换一部分敌人')}>
        <button type="button" role="switch" aria-checked=${stackDuck ? 'true' : 'false'} data-testid="exp-stack-duck"
            class=${`dpick__opt ailast__opt${stackDuck ? ' is-active' : ''}`} disabled=${!!busy || !canEdit}
            onClick=${() => { setCapOpen(false); canEdit && setStackDuck(!stackDuck); }}>
          <${Icon} name="check" class=${stackDuck ? 'is-on' : ''} />${t('鸭爵策略可叠加')}
        </button>
      <//>` : null}
      <${Tooltip} text=${t('盟约层数不再停在 999，可以一直叠加（上限 1e9）')}>
        <button type="button" role="switch" aria-checked=${layerCapOff ? 'true' : 'false'} data-testid="exp-layer-cap"
            class=${`dpick__opt ailast__opt${layerCapOff ? ' is-active' : ''}`} disabled=${!!busy || !canEdit}
            onClick=${() => { setCapOpen(false); canEdit && setLayerCapOff(!layerCapOff); }}>
          <${Icon} name="check" class=${layerCapOff ? 'is-on' : ''} />${t('禁用层数上限')}
        </button>
          <${Tooltip} text=${t('打开后取消每回合叠层限制，干员特质每次触发都会叠加')}>
            <button type="button" role="switch" aria-checked=${traitStackOff ? 'true' : 'false'} data-testid="exp-trait-stack"
              class=${`dpick__opt ailast__opt${traitStackOff ? ' is-active' : ''}`} disabled=${!!busy || !canEdit}
              onClick=${() => { setCapOpen(false); canEdit && setTraitStackOff(!traitStackOff); }}>
              <${Icon} name="check" class=${traitStackOff ? 'is-on' : ''} />${t('取消特质每回合叠层限制')}
            </button>
          <//>
      <//>
      <${Tooltip} text=${t('对敌方领袖的单次 30 万以上伤害不再被取消')}>
        <button type="button" role="switch" aria-checked=${hitLimitOff ? 'true' : 'false'} data-testid="exp-hit-limit"
            class=${`dpick__opt ailast__opt${hitLimitOff ? ' is-active' : ''}`} disabled=${!!busy || !canEdit}
            onClick=${() => { setCapOpen(false); canEdit && setHitLimitOff(!hitLimitOff); }}>
          <${Icon} name="check" class=${hitLimitOff ? 'is-on' : ''} />${t('禁用单次伤害上限')}
        </button>
      <//>
      <${Tooltip} text=${t('联防阶段优先挑选真人博士；AI 队友与托管中的博士排在后面')}>
        <button type="button" role="switch" aria-checked=${uniteFirst ? 'true' : 'false'} data-testid="exp-unite-humans-first"
            class=${`dpick__opt ailast__opt${uniteFirst ? ' is-active' : ''}`} disabled=${!!busy || !canEdit}
            onClick=${() => { setCapOpen(false); canEdit && setUniteFirst(!uniteFirst); }}>
          <${Icon} name="check" class=${uniteFirst ? 'is-on' : ''} />${t('AI 联防置后')}
        </button>
      <//>
      ${amSpectator ? null : html`<${Tooltip} text=${t('打开后本房间所有玩家（观战除外）都能在对局里用控制台改数据；本局不记入对局记录，也不会进入公开同盟列表或被多人匹配选中')}>
        <button type="button" role="switch" aria-checked=${cheatConsole ? 'true' : 'false'} data-testid="exp-cheat-console"
            class=${`dpick__opt ailast__opt${cheatConsole ? ' is-active' : ''}`} disabled=${!!busy || !canEdit}
            onClick=${() => {
              setCapOpen(false);
              if (!canEdit) return;
              // 打开时先确认一次（写清后果）；关闭时直接关，不再弹框
              if (cheatConsole) { setCheatConsole(false); return; }
              void (async () => {
                const yes = await confirmDialog({
                  title: t('开启作弊控制台'),
                  text: html`<div>
                    <p>${t('开启后，本房间所有玩家（观战除外）都能在对局中使用控制台：加资金、加层数、加干员、跳回合等。')}</p>
                    <p>${t('这一局不会记入对局记录；本房间也不会出现在公开同盟列表里，不会被多人匹配选中。')}</p>
                  </div>`,
                  okText: t('仍然开启'),
                  cancelText: t('取消'),
                  danger: true,
                });
                if (yes) setCheatConsole(true);
              })();
            }}>
          <${Icon} name="check" class=${cheatConsole ? 'is-on' : ''} />${t('作弊控制台')}
        </button>
      <//>
      `}
      </div>
      <div class="exp-modal__muls">
        <div class="exp-mul">
          <span class="exp-mul__k">${t('敌人生命')}</span>
          <div class="exp-mul__opts" role="group" aria-label=${t('敌人生命倍率')}>
            ${ENEMY_MULTIPLIERS.map((m) => html`<button key=${m} type="button"
                class=${`dpick__opt ailast__opt exp-mul__opt${enemyHp === m ? ' is-active' : ''}`}
                aria-pressed=${enemyHp === m ? 'true' : 'false'} data-testid=${`exp-enemy-hp-${m}`}
                disabled=${!!busy || !canEdit}
                onClick=${() => { setCapOpen(false); canEdit && setEnemyHp(m); }}>×${m}</button>`)}
          </div>
          ${canEdit || hpPlan ? html`<div class="exp-hpplan">
            <button type="button" class=${`dpick__opt ailast__opt${hpPlan ? ' is-active' : ''}`} data-testid="exp-hp-plan-toggle"
                disabled=${!!busy || !canEdit} onClick=${() => { setCapOpen(false); canEdit && setHpPlan(hpPlan ? null : [[1, enemyHp]]); }}>
              <${Icon} name="check" class=${hpPlan ? 'is-on' : ''} />${t('按回合设置')}
            </button>
            ${hpPlan ? html`<div class="exp-hpplan__rows">
              ${hpPlan.map(([from, mul], i) => html`<div key=${i} class="exp-hpplan__row">
                <span class="exp-hpplan__lbl">${t('第')}</span>
                <input type="number" min="1" max="20" value=${from} disabled=${!!busy || !canEdit || i === 0}
                  onInput=${(e) => { const v = Math.max(1, Math.min(20, Number(e.currentTarget.value) || 1)); setHpPlan(hpPlan.map((s, j) => (j === i ? [v, s[1]] : s))); }} />
                <span class="exp-hpplan__lbl">${t('回合起')}</span>
                <span class="exp-hpplan__pick">
                  <select value=${String(mul)} disabled=${!!busy || !canEdit}
                    onChange=${(e) => { const v = Number(e.currentTarget.value); setHpPlan(hpPlan.map((s, j) => (j === i ? [s[0], v] : s))); }}>
                    ${ENEMY_MULTIPLIERS.map((m) => html`<option key=${m} value=${String(m)}>×${m}</option>`)}
                  </select>
                </span>
                ${i > 0 ? html`<button type="button" class="exp-hpplan__del" aria-label=${t('删除')} disabled=${!!busy || !canEdit}
                  onClick=${() => setHpPlan(hpPlan.filter((_, j) => j !== i))}>×</button>` : null}
              </div>`)}
              ${hpPlan.length < 6 ? html`<button type="button" class="exp-hpplan__add" data-testid="exp-hp-plan-add"
                disabled=${!!busy || !canEdit}
                onClick=${() => setHpPlan([...hpPlan, [Math.min(20, (hpPlan[hpPlan.length - 1][0] || 1) + 5), hpPlan[hpPlan.length - 1][1]]])}>${t('＋ 添加一段')}</button>` : null}
            </div>` : null}
          </div>` : null}
        </div>
        <div class="exp-mul">
          <span class="exp-mul__k">${t('敌人攻击')}</span>
          <div class="exp-mul__opts" role="group" aria-label=${t('敌人攻击倍率')}>
            ${ENEMY_MULTIPLIERS.map((m) => html`<button key=${m} type="button"
                class=${`dpick__opt ailast__opt exp-mul__opt${enemyAtk === m ? ' is-active' : ''}`}
                aria-pressed=${enemyAtk === m ? 'true' : 'false'} data-testid=${`exp-enemy-atk-${m}`}
                disabled=${!!busy || !canEdit}
                onClick=${() => { setCapOpen(false); canEdit && setEnemyAtk(m); }}>×${m}</button>`)}
          </div>
          ${canEdit || atkPlan ? html`<div class="exp-hpplan">
            <button type="button" class=${`dpick__opt ailast__opt${atkPlan ? ' is-active' : ''}`} data-testid="exp-atk-plan-toggle"
                disabled=${!!busy || !canEdit} onClick=${() => { setCapOpen(false); canEdit && setAtkPlan(atkPlan ? null : [[1, enemyAtk]]); }}>
              <${Icon} name="check" class=${atkPlan ? 'is-on' : ''} />${t('按回合设置')}
            </button>
            ${atkPlan ? html`<span class="exp-hpplan__rows">
              ${atkPlan.map(([from, mul], i) => html`<span key=${i} class="exp-hpplan__row">
                <span class="t-dim">${t('第')}</span>
                <input type="number" min="1" max="20" value=${from} disabled=${!!busy || !canEdit || i === 0}
                  onInput=${(e) => { const v = Math.max(1, Math.min(20, Number(e.currentTarget.value) || 1)); setAtkPlan(atkPlan.map((x, j) => (j === i ? [v, x[1]] : x))); }} />
                <span class="t-dim">${t('回合起')}</span>
                <select value=${String(mul)} disabled=${!!busy || !canEdit}
                  onChange=${(e) => { const v = Number(e.currentTarget.value); setAtkPlan(atkPlan.map((x, j) => (j === i ? [x[0], v] : x))); }}>
                  ${ENEMY_MULTIPLIERS.map((m) => html`<option key=${m} value=${String(m)}>×${m}</option>`)}
                </select>
                ${i > 0 ? html`<button type="button" class="btn btn--ghost btn--sm" disabled=${!!busy || !canEdit}
                  onClick=${() => setAtkPlan(atkPlan.filter((_, j) => j !== i))}>×</button>` : null}
              </span>`)}
              ${atkPlan.length < 6 ? html`<button type="button" class="btn btn--secondary btn--sm" data-testid="exp-atk-plan-add"
                disabled=${!!busy || !canEdit}
                onClick=${() => setAtkPlan([...atkPlan, [Math.min(20, (atkPlan[atkPlan.length - 1][0] || 1) + 5), atkPlan[atkPlan.length - 1][1]]])}>${t('＋ 添加一段')}</button>` : null}
            </span>` : null}
          </div>` : null}
        </div>
        <div class="exp-mul">
          <span class="exp-mul__k">${t('敌方领袖生命')}</span>
          <div class="exp-mul__opts" role="group" aria-label=${t('BOSS 生命倍率')}>
            ${ENEMY_MULTIPLIERS.map((m) => html`<button key=${`hp${m}`} type="button" data-testid=${`exp-boss-hp-${m}`}
                class=${`dpick__opt ailast__opt exp-mul__opt${bossHp === m ? ' is-active' : ''}`}
                aria-pressed=${bossHp === m ? 'true' : 'false'} disabled=${!!busy || !canEdit}
                onClick=${() => { setCapOpen(false); canEdit && setBossHp(m); }}>×${m}</button>`)}
          </div>
        </div>
        <div class="exp-mul">
          <span class="exp-mul__k">${t('敌方领袖攻击')}</span>
          <div class="exp-mul__opts" role="group" aria-label=${t('BOSS 攻击倍率')}>
            ${ENEMY_MULTIPLIERS.map((m) => html`<button key=${`atk${m}`} type="button" data-testid=${`exp-boss-atk-${m}`}
                class=${`dpick__opt ailast__opt exp-mul__opt${bossAtk === m ? ' is-active' : ''}`}
                aria-pressed=${bossAtk === m ? 'true' : 'false'} disabled=${!!busy || !canEdit}
                onClick=${() => { setCapOpen(false); canEdit && setBossAtk(m); }}>×${m}</button>`)}
          </div>
        </div>
      </div>
      ${capacity > 4 ? html`<${PoolSummary} plan=${Array.isArray(poolPlan) && poolPlan.length === capacity ? poolPlan : null}
        capacity=${capacity} auto=${autoPlan} editable=${canEdit} busy=${!!busy} onEdit=${() => { setCapOpen(false); setPoolOpen(true); }} />` : null}
      </div>
      ${canEdit ? html`<div class="exp-pop__foot">
        <span class="t-dim">${t('开局后不可更改')}</span>
        <${Button} variant="primary" size="sm" disabled=${!!busy} onClick=${apply}>${t('应用')}<//>
      </div>` : html`<div class="exp-pop__foot"><span class="t-dim">${t('由创建者设置')}</span></div>`}
      </div>
    </div>` : null}
    ${capacity > 4 ? html`<${PoolEditorDialog} open=${poolOpen}
      plan=${Array.isArray(poolPlan) && poolPlan.length === capacity ? poolPlan : autoPlan}
      seats=${seatsForPools} hostId=${room?.hostId} myId=${myId} busy=${!!busy}
      onClose=${() => setPoolOpen(false)} onPlan=${setPoolPlan} />` : null}
  </div>`;
}


function RoomOptions({ option, takeoverOption, onAiTakeover, soloOption = null, room, isHost, busy, onAiLast, onSetDifficulty = null, onEchoDifficulty = null, onSoloUnlimited, onExperimental, onDifficulty, onClose, version = null,
  listed = false, onToggleListed = () => {}, cheat = false }) {
  // 「深渊回响」：同一个开关，深潜房叫「公开深潜」（列表也是深潜专属的）
  const echoRoom = room.variant === 'deepecho';
  // 赛事房：难度 / 版本 / 公开同盟 / 实验性全部由管理员统一控制，这里只保留观战/离开等基本项。
  const tournamentRoom = room.variant === 'tournament';
  const info = difficultyInfo(room.mode, room.difficulty);
  // 深潜房不叫「同盟设置 / 同盟人数 / 出同盟」——它根本不是同盟（维护者 2026-11-08）
  const title = soloOption ? t('模拟设置') : tournamentRoom ? t('赛事设置') : echoRoom ? t('深潜设置') : t('同盟设置');
  useEffect(() => {
    // 点空白处关闭。三种「不算空白处」的情况：
    //   · .rs-opts / 齿轮按钮 —— 面板自己；
    //   · .modal —— 任何弹窗（含命令式确认框，它挂在 <UiHosts/> 上、位于屏幕之外）；
    //   · 有命令式弹窗开着 —— 那一层按下属于弹窗，不该连带把面板关掉。
    //   ★ 2026-11-17：以前只看 .rs-opts，于是点「开启作弊控制台」的「仍然开启」时，
    //   pointerdown 先把面板卸载，弹窗的 resolve 落到已卸载的组件上，选项从未发出去。
    const away = (e) => { if (panelClosesOn(e.target, anyDialogOpen())) onClose(); };
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      if (anyDialogOpen()) return;   // 交给弹窗自己关（它有自己的 Esc 处理）
      e.stopPropagation();
      onClose();
    };
    addEventListener('pointerdown', away);
    addEventListener('keydown', onKey);
    return () => { removeEventListener('pointerdown', away); removeEventListener('keydown', onKey); };
  }, []);
  return html`<div class="rs-opts" role="dialog" aria-label=${title}>
    <h4>${title}</h4>
    ${soloOption || tournamentRoom ? null : html`<div class="rs-opts__row" data-testid="room-opt-difficulty">
      <span class="rs-opts__k">${echoRoom ? t('深潜难度') : t('模拟难度')}</span>
      ${room?.variant === 'deepecho' && isHost && onEchoDifficulty ? html`<button type="button" class="rs-opts__diff"
        style=${`--d-color:${DIFFICULTY_COLORS[room.difficulty] || 'var(--amber)'}`}
        disabled=${isHost && !!busy} onClick=${() => { onEchoDifficulty(); }}>
        DE-${DEEP_ECHO_DIFFICULTIES.indexOf(room.difficulty) + 1} · ${DIFFICULTY_NAMES[room.difficulty] ? t(DIFFICULTY_NAMES[room.difficulty]) : room.difficulty}
      </button>` : html`<button type="button" class="rs-opts__diff" disabled=${isHost && !!busy} onClick=${onDifficulty}
          title=${isHost ? t(echoRoom ? '更改深潜难度' : '更改模拟难度') : t('由创建者选择')}>
        <${DifficultyIcon} difficulty=${room.difficulty} />${DIFFICULTY_NAMES[room.difficulty] ? t(DIFFICULTY_NAMES[room.difficulty]) : ''}<span class="num rs-pill__code">${info.code}</span>
        ${isHost ? html`<em>${t('更改')}</em>` : null}
      </button>`}
      ${isHost ? null : html`<span class="t-dim">${t('由创建者选择')}</span>`}
    </div>`}
    ${!soloOption && !tournamentRoom && version ? html`<div class="rs-opts__row" data-testid="room-opt-version">
      <span class="rs-opts__k">${t('版本')}</span>
      <${Tooltip} text=${version.why}>
        <button type="button" class="rs-opts__diff rs-opts__ver" disabled=${version.disabled} onClick=${version.onOpen}
            title=${version.editable ? t('发起切换版本') : t('由创建者发起')}>
          <${Icon} name="book" />${versionLabel(version.id)}${version.editable ? html`<em>${t('切换')}</em>` : null}
        </button>
      <//>
      ${version.editable ? null : html`<span class="t-dim">${t('由创建者发起')}</span>`}
    </div>` : null}
    ${tournamentRoom ? null : html`<${AiTakeoverToggle} option=${takeoverOption} busy=${busy} onToggle=${onAiTakeover} />`}
    ${/* 公开同盟（同盟列表）：挂了以后别的博士能在大厅「公开同盟」里看见这个房间、直接加入。
           开局后服务端会拒（ROOM_STARTED），所以对局中这项显示成不可操作。 */ null}
    ${soloOption || tournamentRoom ? null : html`<${Tooltip} text=${cheat
        ? t('开了作弊控制台的房间不能公开，也不会被多人匹配选进去')
        : listed
          ? t(echoRoom ? '其他博士可以在「深渊回响 → 公开深潜」里看到这个房间并加入（需要深潜资格）' : '其他博士可以在大厅的「公开同盟」里看到这个房间并直接加入')
          : t(echoRoom ? '挂到「深渊回响 → 公开深潜」列表上，让其他博士能找到这个房间' : '挂到大厅的「公开同盟」列表上，让其他博士能找到这个房间')}>
      <button type="button" role="switch" aria-checked=${listed ? 'true' : 'false'} data-testid="room-opt-listed"
          class=${`dpick__opt ailast__opt rs-opts__listed${listed ? ' is-active' : ''}`} disabled=${!!busy || !isHost || !!room.match || cheat}
          onClick=${() => { if (isHost && !room.match && !cheat) onToggleListed(!listed); }}>
          <${Icon} name=${listed ? 'check' : 'users'} class=${listed ? 'is-on' : ''} />${echoRoom ? (listed ? t('公开深潜：已公开') : t('公开深潜：未公开')) : (listed ? t('公开同盟：已公开') : t('公开同盟：未公开'))}
      </button>
    <//>`}
    ${/* ★ 2026-11-02 维护者要求：同盟设置里**不放**「匹配队友」开关。
           凑人改由大厅 / 同盟模拟的「多人匹配」整屏（lobby.js 的 MatchmakingSelect）负责，
           它自己会把房间挂上公开同盟并置为匹配中。房间这边只保留「公开同盟」一个开关。 */ null}
    ${soloOption
      ? html`<${SoloUnlimitedToggle} option=${soloOption} busy=${busy} onToggle=${onSoloUnlimited} />`
      : html`<${AiLastToggle} option=${option} busy=${busy} onToggle=${onAiLast} />`}
    ${soloOption || tournamentRoom || room?.variant === 'deepecho' ? null : html`<${ExperimentalControl} room=${room} isHost=${isHost} busy=${busy} onApply=${onExperimental} />`}
  </div>`;
}

/** A gear (the pill's ⚙, in the place of the event's 快速搜寻: matchmaking is dropped — the maintainer's PR #643 keep / drop list, 2026-10-15). */
function GearGlyph() {
  return html`<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill-rule="evenodd" d="M10.3 2h3.4l.5 2.6 1.9.8 2.2-1.5 2.4 2.4-1.5 2.2.8 1.9 2.6.5v3.4l-2.6.5-.8 1.9 1.5 2.2-2.4 2.4-2.2-1.5-1.9.8-.5 2.6h-3.4l-.5-2.6-1.9-.8-2.2 1.5-2.4-2.4 1.5-2.2-.8-1.9L2 13.7v-3.4l2.6-.5.8-1.9-1.5-2.2 2.4-2.4 2.2 1.5 1.9-.8zM12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z" /></svg>`;
}

/**
 * The big button of the bottom right (开始模拟 / 准备就绪 / 已就绪 / 观战中), styled like 选择模拟协议's. A disabled reason goes in
 * the project's Tooltip around it (review of PR #813: a native title never shows on touch).
 */
function GoButton({ label, onClick, disabled, loading = false, ready = null, icon = null }) {
  return html`<button type="button" class=${`proto-start rs-go${ready ? ' is-ready' : ''}`} disabled=${disabled} onClick=${onClick}
      aria-busy=${loading ? 'true' : 'false'}>
    ${ready != null
      ? html`<span class="rs-go__box" aria-hidden="true">${ready ? html`<${Icon} name="check" />` : null}</span>`
      : icon
        // (a spectator's 观战中: its eye in the mark's place, so the label keeps the width — §35.18 review)
        ? html`<span class="rs-go__icon" aria-hidden="true"><${Icon} name=${icon} /></span>`
        : html`<span class="proto-start__mark" aria-hidden="true"><span class="proto-start__rook"><i>[</i><${Icon} name="rook" /><i>]</i></span><small>STRONGHOLD<br />PROTOCOL</small></span>`}
    <span class="proto-start__label">${loading ? html`<${Spinner} size="sm" />` : null}${label}</span>
    <span class="proto-start__deco" aria-hidden="true"></span>
  </button>`;
}

/** How long a version proposal refused as too frequent (RATE) waits before it is sent once more [ASSUMED]. */
const PROPOSE_RETRY_MS = 1200;

/**
 * 5–20 人房座位行的「拖动翻页」（维护者 2026-11-16：不要底部滚动条，直接拖座位行）。
 *
 * 只接管鼠标/笔（pointerType !== 'touch'）：触屏保持浏览器原生横扫（CSS 已设 touch-action: pan-x），
 * 不去抢手势。拖动超过 6px 才进入平移，否则放过点击（卡片上的按钮照常可点）。
 * 触屏设备/带触摸屏的笔记本同样能用鼠标拖。
 *
 * @param {import('../../vendor/hooks.module.v2.js').RefObject<HTMLElement|null>} ref
 */
function useDragScroll(ref) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    let id = null, startX = 0, startLeft = 0, moved = false, panning = false;
    // 惯性滑动（维护者 2026-11-16：要「有延迟感」的滑动，不是「拖多少走多少」）：
    // 记最近几次采样的位移与时间算速度，松手后按速度继续滚，每帧乘摩擦衰减，
    // 到边界或速度足够小就停 —— 手感接近手机原生滚动（甩一下会滑一段）。
    let lastX = 0, lastT = 0, vel = 0, raf = 0;
    const FRICTION = 0.94;          // 每帧速度衰减（0.94 ≈ 顺滑且不飘）
    const MIN_VEL = 0.015;          // px/ms，低于这个就停
    const stopMomentum = () => { if (raf) cancelAnimationFrame(raf); raf = 0; vel = 0; };
    const tick = () => {
      raf = 0;
      if (!Math.abs(vel)) return;
      const before = el.scrollLeft;
      // 每帧 16ms 的位移；速度是 px/ms，负号因为「往右拖 = scrollLeft 变小」
      el.scrollLeft = before - vel * 16;
      const moved = el.scrollLeft !== before;
      if (!moved) { stopMomentum(); return; }   // 到边界了
      vel *= FRICTION;
      if (Math.abs(vel) < MIN_VEL) { stopMomentum(); return; }
      raf = requestAnimationFrame(tick);
    };
    const startMomentum = () => {
      if (Math.abs(vel) < MIN_VEL * 4) return;   // 甩得太轻就不滑，避免「点一下就飘走」
      stopMomentum();
      raf = requestAnimationFrame(tick);
    };
    const onDown = (e) => {
      if (e.pointerType === 'touch' || e.button !== 0) return;      // 触屏走原生平移（自带惯性）
      if (el.scrollWidth <= el.clientWidth + 1) return;             // 没有可滚内容
      stopMomentum();                                               // 按住就刹住
      id = e.pointerId; startX = e.clientX; startLeft = el.scrollLeft; moved = false; panning = false;
      lastX = e.clientX; lastT = e.timeStamp || performance.now(); vel = 0;
    };
    const onMove = (e) => {
      if (id == null || e.pointerId !== id) return;
      const dx = e.clientX - startX;
      if (!moved && Math.abs(dx) < 6) return;                        // 抖动阈值：短按仍是点击
      if (!moved) {
        moved = true; panning = true;
        el.classList.add('is-panning');
        try { el.setPointerCapture(id); } catch { /* ignore */ }
      }
      const now = e.timeStamp || performance.now();
      const dt = Math.max(1, now - lastT);
      vel = (e.clientX - lastX) / dt;                                // px/ms（右为正）
      lastX = e.clientX; lastT = now;
      el.scrollLeft = startLeft - dx;
      e.preventDefault();
    };
    const finish = (e) => {
      if (id == null || (e && e.pointerId !== id)) return;
      const wasPanning = panning;
      if (wasPanning) {
        // 拖完那一下的 click 要吞掉，否则会误触卡片上的按钮（如 添加 AI / 移出）
        const swallow = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
        el.addEventListener('click', swallow, { capture: true, once: true });
        setTimeout(() => el.removeEventListener('click', swallow, true), 0);
      }
      el.classList.remove('is-panning');
      try { if (id != null) el.releasePointerCapture(id); } catch { /* ignore */ }
      id = null; moved = false; panning = false;
      if (wasPanning) {
        // 松手前若停顿过（速度自然衰减到 0），就不要滑
        const now = (e && e.timeStamp) || performance.now();
        if (now - lastT > 80) vel = 0;
        startMomentum();
      }
    };
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', finish);
    // 滚轮/触控板自己滚的时候把惯性停掉，避免两套动画打架
    el.addEventListener('wheel', stopMomentum, { passive: true });
    return () => {
      stopMomentum();
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', finish);
      el.removeEventListener('pointercancel', finish);
      el.removeEventListener('wheel', stopMomentum);
      el.classList.remove('is-panning');
    };
  }, [ref]);
}

/** Room screen component. */
export function RoomScreen() {
  const room = useStore((s) => s.room);
  // 「深渊回响」房间：整套主题换色（见 theme.css 的 html.sp-deepecho）。普通房间不挂这个类。
  // 5–20 人房座位行的拖动滚动（维护者 2026-11-16：去掉底部滚动条，改成拖座位行）
  const seatsRef = useRef(null);
  useDragScroll(seatsRef);
  useDocClass('sp-deepecho', room?.variant === 'deepecho');
  const me = useStore((s) => s.me, shallowEqual);
  // 规程's official 请选择模拟难度 for the difficulty pill, unless 设置「经典界面」 keeps the earlier one (§37.397)
  const classicUi = useSettings().classicUi === true;
  // a 规程 room outside 设置「经典界面」 wears the official look (§37.397 / §37.402)
  const officialProto = seasonOf(roomVersion(room)) === REGULATION_SEASON && !classicUi;
  const conn = useStore((s) => s.connection, shallowEqual);
  const [busy, setBusy] = useState(null);
  // 建房后进房问一次「要不要公开到同盟列表」（大厅 create 时用 sessionStorage 留了标记）。
  // 只问房主、只在合作房、且这局还没开始 —— 对局中改不了公开状态。
  const [listAsk, setListAsk] = useState(() => takeListPrompt());
  const [listAsking, setListAsking] = useState(false);
  // 赛事房：后台点「同时开始全部」时若有人没准备，服务端下发 tournamentReadyPrompt；
  // 只给**还没准备**的玩家弹窗，提示去点「准备就绪」。
  const [readyPrompt, setReadyPrompt] = useState(null);
  const [promptSeen, setPromptSeen] = useState('');
  const alive = useRef(true);
  const inFlight = useRef(false); // synchronous guard against double clicks (state updates are async)
  useEffect(() => () => { alive.current = false; }, []);
  // 名片干员: the operators a seat card can show and the default pool (ui/seatArt.js), one's own pick (a pref the sync
  // engine sends: ui/loadoutSync.js installCardSync), and the outfits the cards wear — this browser's choices and the
  // 「显示其他玩家的皮肤」 switch (docs/SKINS.md)
  // (#877, DESIGN §37.325: the cross-period roster with them — one small file, never another version's data)
  useData('chess', 'assets', 'config', 'backups', CARD_ROSTER);
  const chess = data.get('chess');
  const backups = data.get('backups');
  const roster = data.getRaw(CARD_ROSTER);
  const rosterState = data.status(CARD_ROSTER);
  const lang = data.locale();
  // the room version's chess records and 自选编队 pool (ui/seatArt.js cardOperators — the room's part of the server's
  // cardAllowed; each with its Chinese name too in another language, withCardZh, for the picker's search), then the other
  // periods' operators the room lacks (rosterOperators: they resolve a pick, never the default pool); a pick waits while
  // the pool or the roster loads
  const rawChess = data.getRaw('chess');
  const rawBackups = data.getRaw('backups');
  const cardList = useMemo(() => withCardZh(cardOperators(data.list('chess'), backups), cardOperators(data.listRaw('chess'), rawBackups)),
    [chess, backups, rawChess, rawBackups]);
  const others = useMemo(() => rosterOperators(roster, { exclude: new Set(cardList.map((c) => c.charId)), lang, localeName: (s) => data.localeName(s) }),
    [roster, cardList, lang]);
  const cards = useMemo(() => cardContext(cardList, { pending: !backups || rosterState === 'idle' || rosterState === 'loading', extra: others }),
    [cardList, backups, others, rosterState]);
  const myCard = useStore((s) => s[CARD_KEY], Object.is, cardStore);
  const cardSync = useStore((s) => s[CARD_SYNC_KEY], Object.is, cardStore);
  const localSkins = useStore((s) => s[SKINS_KEY], Object.is, skinsStore);
  const skinsSync = useStore((s) => s[SKINS_SYNC_KEY], Object.is, skinsStore);
  const otherSkins = useStore((s) => s.otherSkins !== false, Object.is, settingsStore);
  const [picking, setPicking] = useState(false);
  // the room whose seats are on screen: a seat card that mounts after its first render is new (an AI teammate added)
  const shownRoom = useRef('');
  useEffect(() => { shownRoom.current = room?.code || ''; });
  useEffect(() => {
    const p = room && room.variant === 'tournament' && !room.inMatch ? room.tournamentReadyPrompt : null;
    if (!p || !p.id) { if (readyPrompt) setReadyPrompt(null); return; }
    const seat = Array.isArray(room.seats) ? room.seats.find((s) => s && s.playerId === me.playerId) : null;
    if (!seat || seat.ready) { if (readyPrompt) setReadyPrompt(null); return; }
    const key = `${room.code}:${p.id}:${p.at || 0}`;
    if (key === promptSeen) return;
    setPromptSeen(key);
    setReadyPrompt({ ...p, key });
  }, [room, me.playerId, promptSeen, readyPrompt]);
  // 选择模拟协议 over the room — open, and the host's pick before 确认 (the others read it: the room's difficulty) — and
  // the ⚙ menu
  const [protoOpen, setProtoOpen] = useState(false);
  // ★ 2026-11-21（维护者：深渊回响改难度要和同盟一样弹选择界面，但用**深潜自己的难度卡**）
  const [echoDiffOpen, setEchoDiffOpen] = useState(false);
  const [echoDiffPick, setEchoDiffPick] = useState(null);
  const [protoPick, setProtoPick] = useState(null);
  const [opts, setOpts] = useState(false);
  // the host's change of difficulty, told to the others (see the header); never on entering a room or switching rooms
  const seenDiff = useRef(room ? `${room.code}|${room.difficulty}` : '');
  useEffect(() => {
    if (!room) return;
    const key = `${room.code}|${room.difficulty}`;
    const before = seenDiff.current;
    seenDiff.current = key;
    if (!before || before === key || !before.startsWith(`${room.code}|`) || room.hostId === me.playerId) return;
    const name = DIFFICULTY_NAMES[room.difficulty] ? t(DIFFICULTY_NAMES[room.difficulty]) : room.difficulty;
    // 深潜房不叫「模拟难度」（维护者 2026-11-08：深潜房里不该出现「同盟 / 模拟」）
    toast(t(room.variant === 'deepecho' ? '创建者已将深潜难度改为「{name}」' : '创建者已将模拟难度改为「{name}」', { name }), 'info');
  }, [room?.code, room?.difficulty]);
  // official versions (DESIGN §35.23): the room's switch is told to everybody (the host's own page included — a vote's
  // result arrives later than the pick); never on entering a room or switching rooms
  const versions = useStore((s) => s.versions);
  const myLobby = useStore(lobbyVersion);
  const serverDefault = useStore(serverDefaultVersion);
  const [versionOpen, setVersionOpen] = useState(false);
  const seenVersion = useRef(room ? `${room.code}|${roomVersion(room)}` : '');
  useEffect(() => {
    if (!room) return;
    const key = `${room.code}|${roomVersion(room)}`;
    const before = seenVersion.current;
    seenVersion.current = key;
    if (!before || before === key || !before.startsWith(`${room.code}|`)) return;
    setVersionOpen(false);
    toast(t(room.variant === 'deepecho' ? '深潜已切换到「{version}」' : '同盟已切换到「{version}」', { version: versionLabel(roomVersion(room)) }), 'success');
  }, [room?.code, room?.version]);
  // the room sees one's pick once the server has it (seats[].card): ui/loadoutSync.js installCardSync sends it after
  // every pick, welcome and content change and retries a RATE / TIMEOUT / OFFLINE refusal (review of PR #813)
  const pickCard = (charId) => { setCard(charId); setPicking(false); };

  // 「AI 指定策略」选择框当前针对哪个座位（null = 关着）。
  // 用座位号而不是 playerId：AI 座位被移掉再加回来 playerId 会变，座位号才是稳定的。
  const [bandSeat, setBandSeat] = useState(null);
  // 策略名/图标要查 game data（band.name、BandIcon 的图），这里取一次给座位卡和选择框共用
  const gd = useGameData();

  // 后台维护开关：'开始游戏' 关闭时，房主的开始按钮也要置灰，并用上游同款 Tooltip 说明原因
  // （上游 GoButton 的禁用原因走 .tooltip，不用浏览器原生 title）。
  // 管理员/服主无视维护开关，维护期间可自测。
  const [startGateOpen, setStartGateOpen] = useState(true);
  useEffect(() => {
    let stop = false;
    const load = () => {
      fetch('/maintenance.json', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => { if (!stop && j) setStartGateOpen(j.start !== false); })
        .catch(() => {});
    };
    load();
    const timer = setInterval(load, 15000);
    return () => { stop = true; clearInterval(timer); };
  }, []);
  // window.__SP_ACCOUNT_ROLE 由账号接口异步写入，可能晚于本组件首帧。
  // 一次性读取会把「令牌还没到」误判成普通玩家，之后「开始模拟」永远置灰，
  // 管理员在维护期间就没法自测。这里跟着变化刷新。
  const [accountRole, setAccountRole] = useState(() => {
    try { return window.__SP_ACCOUNT_ROLE || null; } catch { return null; }
  });
  useEffect(() => {
    const sync = () => { try { setAccountRole(window.__SP_ACCOUNT_ROLE || null); } catch { /* ignore */ } };
    sync();
    window.addEventListener('sp:account-changed', sync);
    const t = setInterval(sync, 2000);
    return () => { window.removeEventListener('sp:account-changed', sync); clearInterval(t); };
  }, []);
  const isAdminUser = !!accountRole && accountRole !== 'player';
  const startLocked = !isAdminUser && !startGateOpen;

  if (!room) return null;
  const online = conn.status === 'online';
  const coop = room.mode !== 'solo';
  const facts = roomFacts(room, me.playerId);
  const myReady = !!facts.mine?.ready;
  // a laddered room (规程's solo) shows its official mode (规程等级 n · AC-SP-n) instead of the difficulty
  const info = room.modeId ? modeInfo(room.modeId) : difficultyInfo(room.mode, room.difficulty);
  // 「深渊回响」房间（2026-11-05）：难度编号是 DE-1/2/3，不是全模式共用的 AC-x；
  // 点难度胶囊也不能打开**正式模式**的选择协议（那个界面里没有深潜档位）。
  const echoRoom = room.variant === 'deepecho';
  // 赛事房（最强卫戍争霸赛）：难度 / 版本 / 公开同盟 / 实验性 / AI 相关入口全部隐藏，
  // 开局也由管理员在后台控制 —— 房间页只保留座位、观战与离开。
  const tournamentRoom = room.variant === 'tournament';
  const echoCode = echoRoom ? `DE-${DEEP_ECHO_DIFFICULTIES.indexOf(room.difficulty) + 1}` : info.code;
  /**
   * ★ 2026-12-10（断点续玩）：崩溃 / 重启打断的单人深潜，服务端在 room.state 里带回 `savedRun`
   * （回合 + 阶段 + 中断原因）。有它 = 点「开始」会从那一局的检查点继续，而不是从第 1 层重来。
   */
  const savedRun = room.savedRun && typeof room.savedRun === 'object' ? room.savedRun : null;
  const savedRound = savedRun ? Math.max(0, Math.floor(Number(savedRun.round) || 0)) : 0;
  const savedReason = savedRun ? (() => {
    switch (savedRun.reason) {
      case 'version-crash': case 'version-hang': case 'version-start': return t('游戏版本运行异常');
      case 'plugin-crash': case 'plugin-hang': case 'plugin-start': return t('插件运行异常');
      case 'host-stopped': return t('对局宿主停止');
      default: return t('上一局异常中断');
    }
  })() : '';
  const savedRunText = savedRun
    ? (savedRound > 0
      ? t('上一局在第 {round} 层中断（{reason}）。点「继续深潜」会从那一层的检查点继续。', { round: savedRound, reason: savedReason })
      : t('上一局中断（{reason}）。点「继续深潜」会从那一局的检查点继续。', { reason: savedReason }))
    : '';

  /** Runs one request at a time; resolves true once the server took it (false: not sent, or refused — toasted). */
  const run = async (kind, fn) => {
    if (inFlight.current) return false;
    if (!online) { toast(t('连接中断，请稍候重试'), 'warn'); return false; }
    inFlight.current = true;
    setBusy(kind);
    try { await fn(); return true; } catch (err) { toastError(err); return false; } finally {
      inFlight.current = false;
      if (alive.current) setBusy(null);
    }
  };

  const toggleReady = () => run('ready', () => net.request('room.ready', { ready: !myReady }));
  const start = () => run('start', () => net.request('room.start', {}));
  const addBot = () => run('add', () => net.request('room.addBot', {}));
  const removeBot = (seat) => run(`rm${seat}`, () => net.request('room.removeBot', { seat }));
  // the host removes a human before the match (community report #17): asked first; the player may join again. The
  // confirmed player's id goes along: if they left and someone else took the seat meanwhile, the server refuses it.
  const kick = async (seat, name, playerId) => {
    if (inFlight.current) return;
    const ok = await confirmDialog({ title: echoRoom ? t('移出深潜') : tournamentRoom ? t('移出赛事') : t('移出同盟'), text: echoRoom ? t('确定将「{name}」移出这次深潜吗？对方可以凭深潜密钥重新加入。', { name: name || t('博士') }) : tournamentRoom ? t('确定将「{name}」移出这场赛事吗？对方可以凭赛事密钥重新加入。', { name: name || t('博士') }) : t('确定将「{name}」移出同盟吗？对方可以凭同盟密钥重新加入。', { name: name || t('博士') }), okText: t('移出'), danger: true });
    if (ok) run(`kick${seat}`, () => net.request('room.kick', { seat, playerId }));
  };
  const setDifficulty = (difficulty) => run('diff', () => net.request('room.setDifficulty', { difficulty }));
  const setAiTakeover = (on) => run('aihandover', () => net.request('room.setAiTakeover', { on }));
  // the room is the authority; an accepted switch is this browser's default for the next co-op room it creates
  // (#995: lobby.js sendRememberedAiLast) — a guest's read-only switch sends nothing, so it remembers nothing
  const setAiLast = async (on) => {
    const sent = await run('ailast', () => net.request('room.setAiPicksLast', { on }));
    if (sent) savePref(AI_LAST_PREF, on === true);
  };
  // 公开同盟（同盟列表）：房主把房间挂上 / 摘下大厅的「公开同盟」列表
  const setListed = (on) => run('listed', () => net.request('room.setListed', { listed: on }));
  // 给 AI 座位指定策略（bandId = null 表示「自动选择」，即取消指定）
  const setBotBand = (seat, bandId) => run(`band${seat}`, async () => {
    await net.request('room.setBotBand', { seat, bandId });
    setBandSeat(null);
  });
  const setExperimental = (experimental) => run('experimental', () => net.request('room.setExperimental', { experimental }));
  // the room is the authority; the lobby card reads the same pref the next time this browser creates a solo room
  const setSoloUnlimited = async (on) => {
    const sent = await run('solofree', () => net.request('room.setSoloUnlimited', { on }));
    if (sent) savePref('lobby.soloUnlimited', on === true);
  };
  // spectator seats: the host frees one; a spectator takes a free player seat with room.join of this room
  const removeSpectator = (playerId) => run(`rs${playerId}`, () => net.request('room.removeSpectator', { playerId }));
  const sit = () => run('sit', () => net.request('room.join', { code: room.code, ...(room.test ? { testAck: true } : {}) }));
  const spectate = async () => {
    if (inFlight.current) return;
    const ok = await confirmDialog({ title: t('转为观战'),
      text: facts.isHost ? t('转入观战席后，创建者身份将移交给其他博士。有空位时可以重新入座。')
        : t('转入观战席后仅观看模拟，有空位时可以重新入座。'), okText: t('转为观战') });
    if (ok) run('spectate', () => net.request('room.spectate', { code: room.code, ...(room.test ? { testAck: true } : {}) }));
  };
  const leave = async () => {
    if (inFlight.current) return;
    const othersHere = facts.humans.some((s) => s.playerId !== me.playerId);
    if (facts.isHost && othersHere) {
      const ok = await confirmDialog({ title: echoRoom ? t('离开深潜') : t('离开同盟'), text: echoRoom ? t('你是这次深潜的发起者，离开后发起者身份将移交或这次深潜结束。确定离开吗？') : t('你是同盟的创建者，离开后创建者身份将移交或同盟解散。确定离开吗？'), okText: t('离开'), danger: true });
      if (!ok) return;
    }
    inFlight.current = true;
    setBusy('leave');
    try {
      await net.request('room.leave', {});
    } catch (err) {
      if (err?.code !== 'NOT_IN_ROOM') toastError(err);
    } finally {
      // Leaving locally is always safe: the server either confirmed or no longer has us in the room.
      store.set({ room: null, match: emptyMatch() });
      inFlight.current = false;
      if (alive.current) setBusy(null);
    }
  };

  const statusLine = !online
    ? html`<span class="t-orange"><${Icon} name="wifiOff" />${t('连接中断，正在重连…')}</span>`
    : facts.spectating
      ? html`<span class="t-lo"><${Icon} name="eye" />${echoRoom ? t('观战中 · 不占博士席位，深潜开始后可切换观看各位博士') : t('观战中 · 不占博士席位，模拟开始后可切换观看各位博士')}</span>`
    : !coop
      ? html`<span class="t-mint">${t('*模拟协议已就绪，准许进入模拟')}</span>`
    : facts.versionRoom && !facts.contentReady
      ? html`<span class="t-lo">${t('等待所有博士载入「{version}」的数据', { version: versionLabel(roomVersion(room)) })}</span>`
    : facts.needsContent && !facts.contentReady
      ? html`<span class="t-lo">${t('等待所有博士载入房间的插件内容')}</span>`
    : savedRun && facts.isHost
      ? html`<span class="t-mint">${t('上一局留有检查点 · 点「继续深潜」接着打')}</span>`
    : facts.isHost
      ? facts.canStart
        ? html`<span class="t-mint">${echoRoom ? t('*深潜人数达标，准许开始深潜') : t('*同盟人数达标，准许进入模拟')}</span>`
        : html`<span class="t-lo">${t('等待所有博士准备就绪')}</span>`
      : myReady
        ? html`<span class="t-mint">${echoRoom ? t('已就绪 · 等待发起者开始深潜') : t('已就绪 · 等待创建者开始模拟')}</span>`
        : html`<span class="t-lo">${echoRoom ? t('准备就绪后，发起者即可开始深潜') : t('准备就绪后，创建者即可开始模拟')}</span>`;

  const copy = async (what) => {
    // the copied link carries an invitation line (#103): 「{name}邀请你加入卫戍协议：盟约【{difficulty}】」 — with the
    // version's name for another official version (DESIGN §35.23)
    const params = { name: me.name ?? '', difficulty: DIFFICULTY_NAMES[room.difficulty] ? t(DIFFICULTY_NAMES[room.difficulty]) : '' };
    // 后台统一设置的赛事名字；没设就用默认「最强卫戍争霸赛」。
    const tournamentTitle = room.tournamentMatchName || t('最强卫戍争霸赛');
    // 「深渊回响」不是普通同盟房间：邀请语单独写，别让玩家以为点进去是标准模拟（维护者 2026-11-05）
    const invite = room.variant === 'deepecho'
      ? t('{name}邀请你加入卫戍协议：盟约【深渊回响】【{difficulty}】', params)
      : tournamentRoom
        ? t('{name}邀请你加入{event}【{difficulty}】', { ...params, event: tournamentTitle })
        : roomVersion(room) !== DEFAULT_VERSION
          ? t('{name}邀请你加入卫戍协议：盟约·{version}【{difficulty}】', { ...params, version: versionLabel(roomVersion(room)) })
          : t('{name}邀请你加入卫戍协议：盟约【{difficulty}】', params);
    const ok = await copyText(what === 'code' ? room.code : `${inviteLink(room.code)} ${invite}`);
    if (ok) toast(what === 'code' ? (echoRoom ? t('已复制深潜密钥 {code}', { code: room.code }) : tournamentRoom ? t('已复制赛事密钥 {code}', { code: room.code }) : t('已复制同盟密钥 {code}', { code: room.code })) : t('已复制邀请链接'), 'success');
    else toast(t('复制失败，请手动复制'), 'warn');
  };
  // 选择模拟协议 over the room: the host picks and sends the difficulty on 确认 (nothing to send when it did not change —
  // unless a plugin mode is on, which picking a difficulty leaves: server/lobby.js setDifficulty); it closes only once the
  // server took it, and the accepted pick becomes the remembered difficulty (`lobby.difficulty`, the one 创建同盟 and
  // 独立模拟's 选择模拟协议 start from — README / PLAYING 难度沿用上次选的). Everybody else opens it read-only.
  // a laddered room (规程's solo) picks its official mode (room.modeId) instead of a difficulty
  const ladder = room.modeId ? ladderModes(pageVersion() === roomVersion(room) ? getConfig() : null, room.mode) : null;
  const openProto = () => { setOpts(false); setProtoPick(ladder ? room.modeId : room.difficulty); setProtoOpen(true); };
  /** 深潜改难度：打开深潜专用的难度卡浮层（和深潜大厅同一套卡片）。 */
  const openEchoDiff = () => { setOpts(false); setEchoDiffPick(room.difficulty); setEchoDiffOpen(true); };
  const closeProto = () => { setProtoOpen(false); setProtoPick(null); };
  const pluginMode = room.content?.modeId ? (room.content.modes || []).find((m) => m.id === room.content.modeId)?.name || room.content.modeId : null;
  const confirmDifficulty = async () => {
    if (ladder) {
      const id = protoPick || room.modeId;
      if (id === room.modeId) { closeProto(); return; }
      if (!(await run('diff', () => net.request('room.setMode', { modeId: id })))) return;
      savePref('lobby.ladderMode', id);
      if (alive.current) closeProto();
      return;
    }
    const d = protoPick || room.difficulty;
    if (d === room.difficulty && !pluginMode) { closeProto(); return; }
    if (!(await setDifficulty(d))) return;
    savePref('lobby.difficulty', d);
    // the plugin mode is gone: said, as a same-difficulty 确认 changes nothing else the host sees (§35.51; §35.18's nit)
    if (pluginMode) toast(t('已退出插件模式「{name}」', { name: pluginMode }), 'info');
    if (alive.current) closeProto();
  };
  // the difficulties the room's version offers (its config's modes, versions.js) — the page shows that version's data
  // once it is loaded; until then (or for a gameplay plugin room's own modes) all four
  // ★ 2026-11-21（维护者：深潜难度要和同盟一样弹选择界面）：深潜只有三档，直接给协议选择器这三档。
  const protoDifficulties = echoRoom
    ? DEEP_ECHO_DIFFICULTIES
    : offeredDifficulties(pageVersion() === roomVersion(room) ? getConfig() : null, room.mode);
  const protoHint = pluginMode
    ? t('确认后将退出插件模式「{name}」', { name: pluginMode })
    : facts.humans.length > 1 ? t('更改难度后，其他博士需要重新准备就绪') : '';
  const aiLast = aiLastOption(room, me.playerId);
  const soloTimed = soloTimedOf(pageVersion() === roomVersion(room) ? getConfig() : null, roomVersion(room));
  const soloOpt = soloUnlimitedOption(room, me.playerId, soloTimed);
  const soloBrief = soloTimeMsgid('brief', { timed: soloTimed, unlimited: room.soloUnlimited === true });
  // 深潜房不是同盟：左上角写「深渊回响」，不写「同盟模拟」（维护者 2026-11-08：
  // 「深渊回响房间中的同盟模拟去掉改成深渊回响，同盟密钥也改成深渊回响使用的名字的密钥」）
  const modeName = !coop ? t('独立模拟') : room.variant === 'deepecho' ? t('深渊回响')
    : tournamentRoom ? (room.tournamentMatchName || t('最强卫戍争霸赛')) : t('同盟模拟');
  // the room's version (DESIGN §35.23): the pill and ⚙'s row on a server that enables versions (or in a version room).
  // 「深渊回响」永远玩第二期下半（server/lobby.js 的 create / proposeVersion 都只接受默认版本），
  // 所以深潜房既不显示版本胶囊、也不给切换入口 —— 那个「第二期下半」标签在这里只是噪音
  // （维护者 2026-11-08：VersionTag 在深潜房里要不要显示 → 不显示）。
  const vote = versionVoteOf(room);
  const curVersion = roomVersion(room);
  const showVersion = Array.isArray(versions) || curVersion !== DEFAULT_VERSION;
  const versionWhy = !online ? t('连接中断，请稍候重试')
    : vote ? t('切换版本投票进行中，请等投票结束')
    : !Array.isArray(versions) || versions.length < 2 ? t('本服务器只启用了这一个版本') : null;
  const versionEditable = facts.isHost && !facts.spectating && !room.inMatch;
  // the room's version is not this browser's lobby choice: the banner says leaving restores it (on a short screen, where
  // the banner gives its room to the seats, the pill's tooltip says it)
  const bannerText = curVersion !== myLobby && Array.isArray(versions) ? t('本房间为「{room}」，离开后恢复你的大厅版本「{mine}」', { room: versionLabel(curVersion), mine: versionLabel(myLobby) }) : null;
  const versionCtl = showVersion && !tournamentRoom ? {
    id: curVersion, editable: versionEditable, why: [versionEditable ? versionWhy : t('由创建者发起'), bannerText].filter(Boolean).join(' · ') || null,
    disabled: versionEditable ? !!versionWhy || !!busy : !Array.isArray(versions),
    onOpen: () => { setOpts(false); setVersionOpen(true); },
  } : null;
  // (a switch makes every page send its settings again, which share the server's budget of heavy messages with
  // room.proposeVersion: a RATE right after one is tried once more a moment later; the server's own 5 s pause after a
  // declined or expired vote answers RATE again and is told)
  const proposeVersion = async (version) => {
    const send = () => net.request('room.proposeVersion', { version });
    const sent = await run('version', async () => {
      try { await send(); } catch (err) {
        if (err?.code !== 'RATE') throw err;
        await new Promise((r) => setTimeout(r, PROPOSE_RETRY_MS));
        await send();
      }
    });
    if (sent && alive.current) setVersionOpen(false);
  };

  // the room wears its version's season look like the lobby (规程: data-season="act3autochess", room.css)
// ★ 2026-11-21（玩家：深潜房整片变成规程配色）：深潜房**不写行内 --d-color** ——
//   行内值优先级最高，CSS 里怎么覆盖都没用（原来写的是规程红 #ff0024），交给 .rs--deepecho 决定。
  return html`<div class=${`screen room-screen rs${coop ? '' : ' rs--solo'}${room.variant === 'deepecho' ? ' rs--deepecho' : ''}`} data-season=${seasonOf(roomVersion(room))} style=${`${room.variant === 'deepecho' ? '' : `--d-color:${room.modeId ? info.color : DIFFICULTY_COLORS[room.difficulty] || 'var(--amber)'}; `}--n:${facts.seats.length}`}>
    <div class="rs__bg" aria-hidden="true"></div>
    <header class="topbar rs-top">
      <div class="topbar__left rs-top__left">
        <${Tooltip} text=${echoRoom ? t('离开深潜') : t('离开同盟')} placement="bottom">
          <button type="button" class="rs-exit" disabled=${busy === 'leave'} onClick=${leave} aria-label=${echoRoom ? t('离开深潜') : t('离开同盟')}><${Icon} name="exit" /></button>
        <//>
        <div class="rs-clock">
          <b>${modeName}${room.test ? html` <${TestMark} />` : null}${echoRoom ? null : html`<${VersionTag} room=${room} class="rs-clock__ver" />`}
            ${pluginMode ? html`<span class="rs-clock__sep"></span><span class="room-mode" data-testid="room-mode">${pluginMode}</span>` : null}
            ${tournamentRoom && facts.spectating && (room.spectatorDelayPolicy === 'round' || Number(room.spectatorDelaySec) > 0)
              ? html`<span class="rs-delay" data-testid="spectator-delay">${room.spectatorDelayPolicy === 'round'
                ? t('回合结束后观看')
                : t('观战延迟 {n} 秒', { n: Number(room.spectatorDelaySec) })}</span>` : null}</b>
          <span class="rs-clock__ping">${t('当前延迟')}<${PingPill} ms=${conn.ping} online=${online} /></span>
        </div>
        <div class="rs-tools">
          <${Button} variant="secondary" size="sm" square=${true} icon="chart" class="stats-entry" onClick=${openStats} title=${t('统计数据')} aria-label=${t('统计数据')} />
          <${SettingsButton} class="room-settings" variant="secondary" square=${true} />
          <${GuideButton} class="room-guide" variant="secondary" square=${true} />
        </div>
        <${PluginTag} room=${room} myId=${me.playerId} />
      </div>
      <div class="rs-top__right">
        <${LoadoutButton} from="room" size="md" class="hub-plate hub-plate--loadout rs-loadout room-loadout" label=${officialProto ? t('物资调配处') : t('干员调配')} />
        ${coop ? html`<div class="rs-key">
          <span class="rs-key__k">${echoRoom ? t('深潜密钥') : tournamentRoom ? t('赛事密钥') : t('同盟密钥')}</span>
          <b class="rs-key__code num selectable" aria-label=${echoRoom ? t('深潜密钥 {code}', { code: room.code }) : tournamentRoom ? t('赛事密钥 {code}', { code: room.code }) : t('同盟密钥 {code}', { code: room.code })}>${room.code}</b>
          <button type="button" class="rs-key__copy" onClick=${() => copy('code')} title=${t('复制密钥')}>${t('复制')}</button>
          <button type="button" class="rs-key__link" onClick=${() => copy('link')} title=${t('复制链接')} aria-label=${t('复制链接')}><${Icon} name="link" /></button>
        </div>` : html`<div class="rs-key rs-key--solo"><${MicroLabel}>SINGLE OPERATOR<//><span>${t('仅限 1 名博士')}</span></div>`}
      </div>
    </header>

    <main ref=${seatsRef} class=${`seats rs-seats${coop ? '' : ' seats--solo'}${facts.seats.length > 4 ? ' seats--expanded' : ''}`}>
      ${facts.seats.map((s, i) => {
        // 自己的名片干员 / 皮肤：同步进行中用本地值（点完立刻有反馈），同步结束（成功或失败）后一律用
        // 服务端 seats[].card / seats[].skins —— 否则自己看到的是本地设置，别人看到的是服务端结果，两边不一样。
        const cardPending = cardSync === 'pending' || cardSync === 'sending';
        const skinPending = skinsSync === 'pending' || skinsSync === 'sending';
        const ownCard = cardPending ? myCard : (facts.mine?.card || '');
        const ownSkins = skinPending ? localSkins : (facts.mine?.skins || {});
        const op = seatOperator(s, cards, { myId: me.playerId, myCard: ownCard });
        // the player's outfit for that operator (header "Outfits"); null = the default art
        const skin = op ? seatCardSkin(s, op.chess.charId, { myId: me.playerId, localSkins: ownSkins, players: facts.occupied, otherSkins }) : null;
        return html`<${SeatCard} key=${s ? `p${s.playerId}` : `e${i}`} seat=${s} index=${i} room=${room} facts=${facts}
          myId=${me.playerId} busy=${busy} onAddBot=${addBot} onRemoveBot=${removeBot} onKick=${kick} onInvite=${() => copy('code')} onSpectate=${spectate}
          portrait=${op ? chessPortraitUrl(data.get('assets'), op.chess, { skin }) : null}
          portraitDefault=${op && skin ? chessPortraitUrl(data.get('assets'), op.chess) : null} operator=${op?.chess} onPickCard=${() => setPicking(true)}
          fresh=${shownRoom.current === room.code} gd=${gd} onBotBand=${setBandSeat} />`;
      })}
      ${coop ? null : html`<aside class="solo-brief rs-brief brackets">
        <${MicroLabel} tone="mint">BRIEFING<//>
        <h2>${room.modeId ? info.name : DIFFICULTY_NAMES[room.difficulty] ? t(DIFFICULTY_NAMES[room.difficulty]) : ''} <span class="num t-dim">${info.code}</span></h2>
        <p>${info.desc}</p>
        <ul>
          ${info.effects.map((e) => html`<li key=${e}>${e}</li>`)}
          <li>${t('共')} <b class="num">${info.rounds}</b> ${tc('rounds', '回合')}${info.hidden ? t('，满足条件时进入隐秘核心') : ''}</li>
          ${soloBrief ? html`<li>${t(soloBrief)}</li>` : null}
        </ul>
      </aside>`}
    </main>
    <${SpectatorBar} room=${room} facts=${facts} myId=${me.playerId} busy=${busy} onRemove=${removeSpectator} onSit=${sit} onSpectate=${spectate} />
    <${VersionVote} room=${room} />
    ${bannerText ? html`<p class="rs-verbanner" data-testid="version-banner"><${Icon} name="info" />${bannerText}</p>` : null}
    ${savedRun ? html`<p class="rs-verbanner rs-resume" data-testid="room-saved-run" data-round=${savedRound}><${Icon} name="info" />${savedRunText}</p>` : null}
    ${/* 匹配等待中的提示条（维护者 2026-11-02）：房主先在房间里打开「公开同盟」，这个房间就会
           进入等待匹配状态，别人在大厅点「多人匹配」时会被安排进来。以前这个状态在任何地方
           都没有显示 —— 房主以为没生效、别人以为没人等。这里把它明说出来：还差几个人、
           什么难度、几个人的人同盟。开局后就自动消失（room.match 存在时不显示）。 */ null}
    ${room.matchmaking === true && !room.match ? html`<p class="rs-matchwait" data-testid="room-matchwait">
      <${Icon} name="search" />
      <b>${t('正在等人')}</b>
      <span>${t('还差 {n} 人', { n: Math.max(0, (Number(room.capacity) || MAX_SEATS) - facts.humans.length) })}</span>
      <span class="rs-matchwait__sep" aria-hidden="true">·</span>
      ${echoRoom ? html`<span class="rs-matchwait__echo">${t('深渊回响')}</span>` : html`<span>${t(DIFFICULTY_NAMES[room.difficulty] || '')}</span>`}
      <span class="rs-matchwait__sep" aria-hidden="true">·</span>
      <span>${echoRoom ? t('{n} 人深潜', { n: Number(room.capacity) || MAX_SEATS }) : t('{n} 人同盟', { n: Number(room.capacity) || MAX_SEATS })}</span>
      <span class="rs-matchwait__sep" aria-hidden="true">·</span>
      <em>${echoRoom ? t('其他博士在深潜房里点「匹配队友」就会被配到一起，人满后自动开局') : t('其他博士在大厅点「多人匹配」就会被安排进来，人满后自动开局')}</em>
    </p>` : null}

    <footer class="room-bar rs-foot">
      <div class="rs-foot__left" aria-hidden="true"></div>
      <div class="rs-foot__center">
        <p class="rs-hint">${coop ? html`<span class="rs-ready num" title=${t('已就绪')}>${facts.humans.map((s) => html`<${Icon} key=${s.playerId} name="user" class=${facts.isReady(s) ? 'is-on' : ''} />`)}<b>${facts.readyHumans}</b>/${facts.humans.length}</span>` : null}<span class="room-bar__status">${statusLine}</span></p>
        <div class="rs-pill">
          ${tournamentRoom ? html`<span class="rs-pill__diff is-ro" style=${`--d-color:${DIFFICULTY_COLORS[room.difficulty] || 'var(--amber)'}`}
              title=${t('赛事难度由管理员统一设置')}><${DifficultyIcon} difficulty=${room.difficulty} />${DIFFICULTY_NAMES[room.difficulty] ? t(DIFFICULTY_NAMES[room.difficulty]) : ''}<span class="num rs-pill__code">${echoCode}</span></span>` : html`<button type="button" class=${`rs-pill__diff${facts.isHost ? '' : ' is-ro'}`} disabled=${facts.isHost && !!busy}
            style=${`--d-color:${DIFFICULTY_COLORS[room.difficulty] || 'var(--amber)'}`}
              onClick=${facts.isHost ? (echoRoom ? openEchoDiff : openProto) : () => {}}
              title=${facts.isHost ? (echoRoom ? t('更改深潜难度') : t('更改模拟难度')) : t('由创建者选择')}><${DifficultyIcon} difficulty=${room.difficulty} />${room.modeId ? info.name : DIFFICULTY_NAMES[room.difficulty] ? t(DIFFICULTY_NAMES[room.difficulty]) : ''}<span class="num rs-pill__code">${echoCode}</span></button>`}
          ${versionCtl ? html`<${Tooltip} text=${versionCtl.why} class="rs-pill__version"><button type="button" class=${`rs-pill__ver${versionCtl.editable ? '' : ' is-ro'}`} data-testid="room-version"
            disabled=${versionCtl.disabled} onClick=${versionCtl.onOpen} aria-label=${t('游戏版本：{name}', { name: versionLabel(curVersion) })}><${Icon} name="book" /><span class="rs-pill__vername">${versionLabel(curVersion)}</span></button><//>` : null}
          ${!tournamentRoom && (aiLast || soloOpt) ? html`<button type="button" class=${`rs-pill__gear${opts ? ' is-on' : ''}`} onClick=${() => setOpts((v) => !v)} title=${aiLast ? (echoRoom ? t('深潜设置') : t('同盟设置')) : t('模拟设置')} aria-label=${aiLast ? (echoRoom ? t('深潜设置') : t('同盟设置')) : t('模拟设置')}
            aria-expanded=${opts ? 'true' : 'false'}><${GearGlyph} /></button>` : null}
          ${!tournamentRoom && opts && (aiLast || soloOpt) ? html`<${RoomOptions} takeoverOption=${aiTakeoverOption(room, me.playerId)} onAiTakeover=${setAiTakeover} option=${aiLast} soloOption=${soloOpt} room=${room} isHost=${facts.isHost} busy=${busy} onAiLast=${setAiLast}
            onSoloUnlimited=${setSoloUnlimited} onExperimental=${setExperimental} onDifficulty=${openProto} onSetDifficulty=${setDifficulty} onEchoDifficulty=${openEchoDiff} onClose=${() => setOpts(false)} version=${versionCtl}
              listed=${room.listed === true} onToggleListed=${setListed} cheat=${room.experimental?.cheatConsole === true} />` : null}
        </div>
      </div>
      <div class="room-bar__right rs-foot__right">
        ${facts.isHost && !tournamentRoom
          ? html`<${Tooltip} text=${startLocked ? t('服务器暂时关闭了开始游戏，请稍后再试') : facts.canStart ? null : vote ? t('切换版本投票进行中，请等投票结束') : !facts.contentReady ? (facts.versionRoom ? t('仍有博士未载入「{version}」的数据', { version: versionLabel(curVersion) }) : t('仍有博士未载入房间的插件内容')) : t('仍有博士未准备就绪')}>
              <${GoButton} label=${room.variant === 'deepecho' ? (savedRun ? t('继续深潜') : t('开始深渊回响')) : t('开始模拟')} loading=${busy === 'start'} disabled=${!facts.canStart || !online || busy === 'start' || !!vote || startLocked} onClick=${start} />
            <//>`
          : facts.spectating
            ? html`<${GoButton} label=${t('观战中')} icon="eye" disabled=${true} />`
          : html`<${Tooltip} text=${!myReady && facts.myContent !== 'ready' ? (facts.versionRoom ? t('「{version}」的数据载入并通过校验后才能准备', { version: versionLabel(curVersion) }) : t('房间的插件内容载入并通过校验后才能准备')) : null}>
              <${GoButton} label=${myReady ? t('已就绪') : t('准备就绪')} ready=${myReady} loading=${busy === 'ready'}
                disabled=${!online || !facts.mine || busy === 'ready' || (!myReady && facts.myContent !== 'ready')} onClick=${toggleReady} />
            <//>`}
      </div>
    </footer>
    ${!tournamentRoom && bandSeat != null && facts.isHost && facts.seats[bandSeat]?.isBot
      ? html`<${BotBandPicker} seat=${facts.seats[bandSeat]} room=${room} gd=${gd}
          busy=${busy === `band${bandSeat}`} onClose=${() => setBandSeat(null)} onPick=${(bandId) => setBotBand(bandSeat, bandId)} />`
      : null}
    ${picking ? html`<${CardPicker} current=${myCard} list=${cardList} m=${data.get('assets')} roomVersion=${roomVersion(room)} localSkins=${localSkins} echo=${echoRoom} onPick=${pickCard} onClose=${() => setPicking(false)} />` : null}
    ${protoOpen ? facts.isHost
      ? html`<${ProtocolSelect} roomMode=${room.mode} difficulty=${ladder ? room.difficulty : protoPick || room.difficulty} onDifficulty=${setProtoPick} onClose=${closeProto}
          onCreate=${confirmDifficulty} busy=${busy === 'diff' ? 'create' : null} online=${online} action=${t('确认')} hint=${protoHint} difficulties=${protoDifficulties}
          ladder=${ladder} modeId=${ladder ? protoPick || room.modeId : null} onMode=${setProtoPick} season=${seasonOf(roomVersion(room))} official=${officialProto} />`
      : html`<${ProtocolSelect} roomMode=${room.mode} difficulty=${room.difficulty} onDifficulty=${() => {}} onClose=${closeProto}
          online=${online} readOnly=${true} difficulties=${protoDifficulties} ladder=${ladder} modeId=${room.modeId || null} season=${seasonOf(roomVersion(room))} official=${officialProto} />` : null}
    ${/* ★ 2026-11-21：深潜难度选择（整屏，和同盟模拟的 ProtocolSelect 同一套骨架，内容用深潜难度卡） */ null}
    ${echoDiffOpen ? html`<${Modal} open=${true} onClose=${() => setEchoDiffOpen(false)} class="proto proto--match" veilClass="proto-veil">
      <div class="proto__body" data-mode="deepecho" data-fit="full"
        data-difficulty=${echoDiffPick || room.difficulty}
        data-season=${seasonOf(roomVersion(room))}
        style="--d-color:#b79cff">
        <div class="proto__bg" aria-hidden="true"></div>
        <${ProtoFit} />
        <header class="proto-top">
          <${BackPlate} onClick=${() => setEchoDiffOpen(false)} class="proto__back" />
          <div class="proto-title">
            <h2 class="modal__title">${t('深渊回响')}</h2>
            <span class="proto-title__mode"><${Icon} name="book" />${t('深渊回响')}<i>DEEP ECHO</i></span>
          </div>
        </header>
        <div class="proto-body">
          <section class="proto-stage">
            <div key=${echoDiffPick || room.difficulty} class="proto__pic">
              <${ProtocolArt} difficulty=${echoDiffPick || room.difficulty} season=${seasonOf(roomVersion(room))} />
            </div>
            <div class="proto-brief">
              <b class="proto-brief__name">DE-${DEEP_ECHO_DIFFICULTIES.indexOf(echoDiffPick || room.difficulty) + 1} · ${t(DIFFICULTY_NAMES[echoDiffPick || room.difficulty] || (echoDiffPick || room.difficulty))}</b>
              <p>${t('选好难度后确认，房间里的所有人都会看到新的深潜难度。')}</p>
            </div>
          </section>
          <section class="proto-side">
            <div class="proto-list" role="group" aria-label=${t('深潜难度')}>
              ${DEEP_ECHO_DIFFICULTIES.map((d, i) => html`<${EchoDifficultyCard} key=${d} difficulty=${d} index=${i}
                selected=${(echoDiffPick || room.difficulty) === d} onSelect=${setEchoDiffPick} />`)}
            </div>
            <div class="proto-foot">
              <p class="proto-hint">${t('确认后，其他人需要重新准备。')}</p>
              <button type="button" class="proto-start" disabled=${!echoDiffPick || echoDiffPick === room.difficulty || !!busy}
                onClick=${async () => { if (await setDifficulty(echoDiffPick)) setEchoDiffOpen(false); }}>
                <span class="proto-start__label">${t('确认')}</span>
                <span class="proto-start__deco" aria-hidden="true"></span>
              </button>
            </div>
          </section>
        </div>
      </div>
    <//>` : null}
    ${versionOpen && versionCtl ? html`<${VersionPicker} mode="room" versions=${(echoRoom ? (versions || []).filter((v) => ECHO_VERSIONS.includes(v.id)) : versions) || [{ id: curVersion, roomModes: [room.mode] }]} current=${curVersion}
      serverDefault=${serverDefault} roomMode=${room.mode} editable=${versionEditable && !versionWhy} busy=${busy === 'version'}
      note=${versionEditable ? versionWhy || (facts.humans.length > 1 ? t('其他博士同意后才会切换；切换后需要重新准备。') : null) : t('由创建者发起')}
      onPick=${proposeVersion} onClose=${() => setVersionOpen(false)} />` : null}
    ${/* 建房后的询问：要不要把这个同盟公开到大厅的「公开同盟」列表。
         只在房主、合作房、还没开局、不是赛事房、还没公开时问一次（标记由大厅 create 写入，takeListPrompt 取走后自毁）。 */ null}
    ${listAsk && facts.isHost && room.mode === 'coop' && room.variant !== 'tournament' && room.listed !== true && !room.match ? html`<${ListPromptDialog}
      echo=${echoRoom}
      busy=${listAsking}
      onPublic=${async (skip) => {
        setListAsk(false);
        if (skip) setListPromptSkipped(true);
        setListAsking(true);
        try { await net.request('room.setListed', { listed: true }); } catch (err) { toastError(err); } finally { setListAsking(false); }
      }}
      onPrivate=${(skip) => { setListAsk(false); if (skip) setListPromptSkipped(true); }} />` : null}
    ${readyPrompt ? html`<${Modal} open=${true} onClose=${() => setReadyPrompt(null)} title=${t('赛事房')} micro="TOURNAMENT READY"
      actions=${html`<${Button} variant="secondary" onClick=${() => setReadyPrompt(null)}>${t('关闭')}<//>
        <${Button} variant="primary" onClick=${() => { setReadyPrompt(null); toggleReady(); }}>${t('准备就绪')}<//>`}>
      <p class="modal__text">${t('等待所有博士准备就绪')}</p>
    </${Modal}>` : null}
  </div>`;
}

/** Persistent across room/game routes, including spectators who never consent. */
export function TrustedNotice() {
  const state = useStore(s => s);
  const room = state.room, cs = room?.content?.cs, trusted = room?.content?.trusted;
  const seat = room?.seats?.find(s => s && s.playerId === state.me?.playerId);
  const [dismissed,setDismissed] = useState(null);
  const [busy,setBusy] = useState(false);
  const [review,setReview] = useState(false);
  const choose = async accept => {
    setBusy(true);
    try {
      if (seat) await net.request('room.consent',{cs,accept});
      rememberScriptConsent(cs,accept);
      setDismissed(cs); setReview(false);
      if (accept && trusted.plugins.some(p => p.permissions.includes('trusted.page'))) {
        const url = new URL(location.href); url.searchParams.set('cs',cs); url.searchParams.set('room',room.code);
        location.assign(url.href); return;
      }
      store.set({room:{...store.get().room}}); // wake the content loader after local persistence
    } catch (e) { toastError(e); }
    finally { setBusy(false); }
  };
  useEffect(() => {
    if (trusted && seat && hasScriptConsent(cs) && !trusted.consent?.[seat.seat] && !room.inMatch) {
      net.request('room.consent',{cs,accept:true}).catch(toastError);
    }
  },[cs,seat?.seat,!!trusted?.consent?.[seat?.seat]]);
  if (!trusted) return null;
  return html`<aside class="trusted-banner" data-testid="trusted-banner">
    <strong>${t('受信任插件')}</strong>
    <button onClick=${() => setReview(true)}>${t('查看风险与同意状态')}</button>
    <${Modal} open=${review || (dismissed !== cs && !hasScriptConsent(cs))} title=${t('受信任插件')} tone="red" closeOnBackdrop=${false}
      onClose=${() => room.inMatch ? setReview(false) : choose(false)} actions=${html`<${Button} disabled=${busy} onClick=${() => choose(false)} data-testid="script-decline">${t('拒绝')}<//>
        <${Button} disabled=${busy} onClick=${() => choose(true)} data-testid="script-accept">${t('同意运行')}<//>`}>
      <p>${t('它可以完全控制你的游戏页面')}</p>
      <p>${t('仅在你信任所有作者及以下代码时同意。换了内容组合需要重新同意。')}</p>
      <ul>${trusted.plugins.map(p => html`<li key=${p.id}><strong>${p.id} ${p.version}</strong>
        <p>${t('作者：{authors}',{authors:(p.authors || []).join(', ') || '—'})}</p>
        <p class="trusted-hash">SHA-256: ${p.hash}</p><p>${t('权限：{permissions}',{permissions:p.permissions.join(', ')})}</p></li>`)}</ul>
    <//>
  </aside>`;
}