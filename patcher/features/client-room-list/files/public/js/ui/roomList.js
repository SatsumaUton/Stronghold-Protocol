// 公开同盟（同盟列表）：大厅的「公开同盟」列表 + 房主建房后的「要不要公开」询问。
//
// 服务端见 server/lobby.js 的 setListed / roomList（room.setListed / room.list）。
// 列表只在弹窗开着、页面可见时问（ROOM_LIST_POLL_MS），服务端自己 3 秒内共用一次扫描，
// 从不主动推。加入走页面平常的密钥加入，服务端会再全部校验一遍 —— 行过期了只是被正常拒绝。
import { useEffect, useRef, useState } from '../../vendor/hooks.module.v2.js';
import { DIFFICULTY_COLORS, DIFFICULTY_NAMES, ROOM_LIST_MIN_CAPACITY, MAX_SPECTATORS } from '../../../shared/constants.js';
import { html, Button, DifficultyIcon, Icon, Modal, Spinner } from './components.js';
import { net } from '../net.js';
import { useStore } from '../store.js';
import { versionLabel } from '../versions.js';
import { t } from '../../../shared/i18n.js';

/** 列表开着时多久再问一次（毫秒）。 */
export const ROOM_LIST_POLL_MS = 10_000;

/**
 * 别的节点上正在等人的公开同盟（跨节点列表）。
 *
 * `room.list` 只能看见**本节点**的房间 —— 本服是 30 个独立进程，各自一个 Lobby。
 * 所以这里另外问一次匹配服务 `/mm/api/rooms/open`：它从 Redis 把所有节点的
 * `lobby:rooms` 哈希扫一遍，挑出「挂了公开同盟 + 没开局 + 有空位」的房，并带上节点号。
 * 每条都带 `node`，客户端据此用 nginx 的 `?n=<node>` 直接连到那台节点。
 * 失败就当没有（列表照旧只显示本节点，不报错、不挡住本节点的房）。
 */
async function fetchRemoteRooms(variant = null) {
  try {
    const r = await fetch(`/mm/api/rooms/open${variant === 'deepecho' ? '?variant=deepecho' : ''}`, { credentials: 'same-origin', cache: 'no-store' });
    if (!r.ok) return [];
    const j = await r.json();
    const rooms = Array.isArray(j?.rooms) ? j.rooms : [];
    // 赛事大厅：这个接口没有 variant 参数，返回的是普通公开房 + 赛事房；只留赛事房。
    return variant === 'tournament' ? rooms.filter((x) => x && x.variant === 'tournament') : rooms;
  } catch { return []; }
}

/**
 * 大厅「赛事大厅」磁贴用：现在有没有赛事房可以看 / 进。
 * 只问匹配服务的跨节点目录（3 秒缓存），不打开列表；失败就当没有。
 * @returns {Promise<Array<object>>} 赛事房行（带 node）
 */
export async function fetchTournamentRooms() {
  return fetchRemoteRooms('tournament');
}


/**
 * 一行规则摘要（参考版有 ui/experimental.js 的 experimentalSummary，本服没有那个模块，
 * 这里只挑玩家真正关心的几条）。没有改动就回「标准规则」。
 */
export function expSummary(exp) {
  const e = exp && typeof exp === 'object' ? exp : {};
  const bits = [];
  const cap = Number(e.playerCapacity) || 0;
  if (cap > 4) bits.push(t('{n} 人', { n: cap }));
  if (e.revivalEnabled) bits.push(t('复活'));
  if (e.disableSharedPool) bits.push(t('独立卡池'));
  if (e.disableDuckLord) bits.push(t('禁用鸭爵'));
  if (e.layerCapOff) bits.push(t('关闭层数上限'));
  if (e.hitLimitOff) bits.push(t('禁用单次伤害上限'));
  if (e.traitStackUnlimited) bits.push(t('取消叠层限制'));
  if (Number(e.enemyHp) > 1) bits.push(t('敌方生命 ×{n}', { n: e.enemyHp }));
  if (Number(e.enemyAtk) > 1) bits.push(t('敌方攻击 ×{n}', { n: e.enemyAtk }));
  if (Array.isArray(e.poolPlan) && e.poolPlan.length) bits.push(t('手动卡池'));
  return bits.length ? bits.join(' · ') : t('标准规则');
}

function RoomRow({ row, disabled, onJoin, joinLabel = null, onSpectate = null, isAdmin = false }) {
  const bots = row.filled - row.humans;
  // 深潜房不是同盟：观战的提示里要说「每次深潜」（维护者 2026-11-08）
  const dive = row.variant === 'deepecho';
  // 赛事房（维护者 2026-12-21）：列表显示队名；只有本队成员能从列表加入，其他人只能观战。
  const tournament = row.variant === 'tournament';
  // 有队伍：只有本队成员；无队伍：登录即可。还要真的有**空座位**（满员赛事房仍会为了后台开始而列出）。
  const hasSeat = Number(row.filled) < Number(row.capacity);
  const canJoin = !tournament || row.joinable === true;
  const joinableNow = hasSeat && canJoin;
  // ★ 2026-11-28（维护者：开局后仍留在列表上、显示「已开始」、可点观战进去看）：
  //   已开局的房不能再加入（服务器会回 ROOM_STARTED），所以「加入」按钮禁用、文案换成「已开始」；
  //   观战按钮保留 —— 模拟/深潜进行中都能进去看。观战席满了则说明原因。
  const started = row.started === true;
  // 管理员可以无视普通观战人数上限（2026-12-12）。
  const specFull = !isAdmin && started && Number.isFinite(row.maxSpectators) && Number(row.spectators) >= Number(row.maxSpectators);
  return html`<li class="rlist__row" style=${`--d-color:${DIFFICULTY_COLORS[row.difficulty]}`} data-testid="room-row" data-code=${row.code} data-started=${started ? '1' : null}>
    <span class="rlist__diff">${row.variant === 'deepecho' ? html`<${Icon} name="target" />${t('深渊回响')}` : html`<${DifficultyIcon} difficulty=${row.difficulty} />${t(DIFFICULTY_NAMES[row.difficulty])}`}</span>
    <span class="rlist__who"><b class="selectable">${tournament && row.teamName ? row.teamName : row.host}</b><small title=${expSummary(row.experimental)}>${tournament ? t('赛事房') : expSummary(row.experimental)}</small></span>
    ${/* 不显示房间在哪台节点上：编号对玩家没有意义，加入时客户端自己带 ?n= 跳过去。 */ null}
    ${row.version ? html`<span class="rlist__ver"><${Icon} name="book" />${versionLabel(row.version)}</span>` : html`<span></span>`}
    <span class="rlist__seats num" title=${t('{humans} 名博士，{bots} 名 AI', { humans: row.humans, bots })}>${row.filled}<i>/</i>${row.capacity}</span>
    ${/* 观战（维护者 2026-11-07）：只想看的人不必占一个博士席位；跨节点的房间同样带 ?n= 跳过去。
         两个按钮包在一个格子里，行的 4 列网格不因「有没有观战」而错位。 */ null}
    <span class="rlist__actions">
      ${onSpectate ? html`<${Button} size="sm" variant="secondary" class="rlist__spec" data-testid="room-spectate" disabled=${disabled || specFull}
          title=${specFull
            ? t('观战席已满（{max} 名）：等有人离开后再试', { max: row.maxSpectators })
            : tournament
              ? t('以观战者身份进入：不占博士席位，只能观看（赛事房不限观战人数，进行中也可进入）')
              : dive
                ? t('以观战者身份进入：不占博士席位，只能观看（每次深潜最多 {MAX_SPECTATORS} 名，深潜进行中也可进入）', { MAX_SPECTATORS })
                : t('以观战者身份进入：不占博士席位，只能观看（每个同盟最多 {MAX_SPECTATORS} 名，模拟进行中也可进入）', { MAX_SPECTATORS })}
          onClick=${() => onSpectate(row.code, row.node || 0)}>${t('观战')}<//>` : null}
      ${/* 已开局：不能再加入（服务器会回「模拟已开始」），按钮显示成「已开始」并禁用 */ null}
      <${Button} size="sm" variant="primary" class="rlist__join" data-testid="room-join" disabled=${disabled || started || !joinableNow}
          title=${!canJoin ? t('只有本队队员能加入这间赛事房；其他博士可以点「观战」') : !hasSeat ? t('房间已满，只能观战') : started ? t('这一局已经开始，只能观战') : null}
          onClick=${() => onJoin(row.code, row.node || 0)}>${!canJoin ? t('仅本队可加入') : !hasSeat ? t('已满') : started ? t('已开始') : (joinLabel || (tournament ? t('加入赛事房') : t('加入同盟')))}<//>
    </span>
  </li>`;
}

/**
 * 公开同盟列表。
 * @param {{ online: boolean, queued?: boolean, busy?: string | null, onJoin: (code: string) => void, onClose: () => void }} props
 */
export function RoomListDialog({ online, queued = false, busy = null, onJoin, onClose, variant = null, onSpectate = null }) {
  // 管理员可以无视普通观战人数上限（2026-12-12）。
  const adminId = useStore((s) => s.adminId === true);
  const [rows, setRows] = useState(null);
  const [failed, setFailed] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);
  // 「深渊回响」有**自己的**公开列表（维护者 2026-11-06）：只列深潜房，和普通「公开同盟」互不混。
  const echo = variant === 'deepecho';
  // 赛事大厅（维护者 2026-12-23）：只列赛事房，队员加入、其他人观战；不用再去「公开同盟」里翻。
  const tournament = variant === 'tournament';
  const load = async () => {
    if (!online || inFlight.current || document.hidden) return;
    inFlight.current = true;
    try {
      // 本节点的房间（快、字段全）+ 别的节点的房间（跨节点）；本节点有的优先，按房间码去重。
      const [answer, remote] = await Promise.all([net.request('room.list', echo ? { variant: 'deepecho' } : {}), fetchRemoteRooms(variant)]);
      if (!alive.current) return;
      const local = Array.isArray(answer?.rooms) ? answer.rooms : [];
      const seen = new Set(local.map((r) => r.code));
      const merged = [...local, ...remote.filter((r) => r && r.code && !seen.has(r.code))];
      // 节点内 room.list 不带 variant 时返回普通公开房 + 赛事房，赛事大厅只要赛事房。
      setRows(tournament ? merged.filter((r) => r && r.variant === 'tournament') : merged);
      setFailed(false);
    } catch { if (alive.current) setFailed(true); } finally { inFlight.current = false; }
  };
  useEffect(() => {
    alive.current = true;
    load();
    const timer = setInterval(load, ROOM_LIST_POLL_MS);
    return () => { alive.current = false; clearInterval(timer); };
  }, [online, variant]);
  return html`<${Modal} open=${true} title=${echo ? t('公开深潜') : tournament ? t('赛事大厅') : t('公开同盟')} micro=${echo ? 'OPEN DEEP DIVES' : tournament ? 'TOURNAMENT HALL' : 'OPEN ALLIANCES'}
      class=${`lobby-dialog rlist-dialog${echo ? ' is-echo' : ''}${tournament ? ' is-tournament' : ''}`} onClose=${onClose}
      actions=${html`<${Button} variant="secondary" icon="refresh" disabled=${!online} onClick=${load}>${t('刷新')}<//><${Button} icon="close" onClick=${onClose}>${t('关闭')}<//>`}>
    <p class="modal__text">${tournament
      ? t('正在等待或进行中的赛事房显示在这里：本队队员可以直接加入，其他博士可以观战。')
      : echo
        ? t('由创建者公开、尚未开局的深渊回响房显示在这里（进房仍需深潜资格）。')
        : t('{n} 人及以上、由创建者公开且尚未开局的同盟显示在这里。', { n: ROOM_LIST_MIN_CAPACITY })}</p>
    <p class="modal__text rlist__cross">${tournament
      ? t('包括别的服务器上的赛事房：点「加入赛事房」或「观战」会自动连过去。')
      : echo
        ? t('包括别的服务器上的深渊回响房：点「加入深潜」会自动连过去并进入房间。')
        : t('包括别的服务器上的同盟：点「加入」会自动连过去并进入房间。')}</p>
    ${failed ? html`<p class="rlist__note" role="status"><${Icon} name="warn" />${t('列表暂时无法更新，稍后自动重试')}</p>` : null}
    ${rows === null ? html`<p class="rlist__note" role="status"><${Spinner} size="sm" />${tournament ? t('正在载入赛事房…') : echo ? t('正在载入深潜列表…') : t('正在载入同盟列表…')}</p>`
      : rows.length ? html`<ul class="rlist" data-testid="room-list">${rows.map((row) => html`<${RoomRow} key=${row.code} row=${row} disabled=${!online || queued || !!busy} onJoin=${onJoin} onSpectate=${onSpectate} joinLabel=${echo ? t('加入深潜') : null} isAdmin=${adminId} />`)}</ul>`
      : html`<p class="rlist__note" data-testid="room-list-empty">${tournament ? t('现在还没有赛事房') : echo ? t('暂时没有公开的深渊回响房') : t('暂时没有等待博士的公开同盟')}</p>`}
  <//>`;
}

/** 建房后询问的会话标记（同一个标签页内跨页面跳转有效，关掉标签页就忘）。 */
export const LIST_PROMPT_KEY = 'sp.listPrompt';
/** 「以后不要再问」的持久偏好：勾过以后建房就不再弹这个询问。 */
export const LIST_SKIP_KEY = 'sp.lobby.skipListPrompt';

/** 玩家勾过「下次不再提醒」吗？ */
export function isListPromptSkipped() {
  try { return localStorage.getItem(LIST_SKIP_KEY) === '1'; } catch { return false; }
}

/** 打开 / 关掉「下次不再提醒」（关掉 = 建房时重新询问）。 */
export function setListPromptSkipped(on) {
  try {
    if (on) localStorage.setItem(LIST_SKIP_KEY, '1');
    else localStorage.removeItem(LIST_SKIP_KEY);
  } catch { /* 隐私模式忽略 */ }
  // 偏好变了，同一标签页里挂着的会话标记也要跟着失效
  if (on) { try { sessionStorage.removeItem(LIST_PROMPT_KEY); } catch { /* ignore */ } }
}

/** 房主刚建好一个合作房时记一笔，进房后问一次要不要公开（勾过「不再提醒」就不记）。 */
export function markListPrompt() {
  if (isListPromptSkipped()) return;
  try { sessionStorage.setItem(LIST_PROMPT_KEY, '1'); } catch { /* 隐私模式忽略 */ }
}

/** 取走标记（只问一次）。 */
export function takeListPrompt() {
  try {
    const on = sessionStorage.getItem(LIST_PROMPT_KEY) === '1';
    sessionStorage.removeItem(LIST_PROMPT_KEY);
    return on && !isListPromptSkipped();
  } catch { return false; }
}

/**
 * 建房后的询问：要不要把房间公开到同盟列表，让其他博士看得见、能进来。
 * 「下次不再提醒」勾上以后（无论点公开还是先不公开），以后建房不再弹这个框 ——
 * 大厅的「公开同盟」入口和房间里的开关都还在，随时可以手动公开。
 * @param {{ busy?: boolean, onPublic: (skip: boolean) => void, onPrivate: (skip: boolean) => void }} props
 */
export function ListPromptDialog({ busy = false, onPublic, onPrivate, echo = false }) {
  const [skip, setSkip] = useState(false);
  // 「深渊回响」：同一个询问框，深潜房说「公开深潜」（维护者 2026-11-06）
  return html`<${Modal} open=${true} title=${echo ? t('要公开这次深潜吗？') : t('要公开这个同盟吗？')} micro=${echo ? 'OPEN DEEP DIVE' : 'OPEN ALLIANCE'}
      class="lobby-dialog listask-dialog" onClose=${() => onPrivate(skip)}
      actions=${html`
        <${Button} variant="secondary" onClick=${() => onPrivate(skip)} disabled=${busy}>${t('先不公开')}<//>
        <${Button} variant="primary" icon="link" onClick=${() => onPublic(skip)} disabled=${busy}>${echo ? t('公开深潜') : t('公开同盟')}<//>`}>
    <p class="modal__text">${echo
      ? t('公开以后，你创建的这个深潜房会出现在「深渊回响 → 公开深潜」列表里，其他博士可以直接看到并加入（需要深潜资格）。')
      : t('公开以后，你创建的这个同盟会出现在大厅的「公开同盟」列表里，其他博士可以直接看到并加入。')}</p>
    <label class="listask__skip">
      <input type="checkbox" checked=${skip} onChange=${(e) => setSkip(e.target.checked)} data-testid="listask-skip" />
      <span>${t('下次不再提醒')}</span>
    </label>
    <p class="modal__text rlist__hint">${echo
      ? t('勾选后建房不再询问。以后想公开时：进房后打开「同盟设置」，把里面的「公开深潜」打开即可；大厅「深渊回响 → 公开深潜」里能看别人的深潜房。')
      : t('勾选后建房不再询问。以后想公开时：进房后打开「同盟设置」，把里面的「公开同盟」打开即可；大厅「同盟模拟 → 公开同盟」里能看别人的同盟。')}</p>
  <//>`;
}
