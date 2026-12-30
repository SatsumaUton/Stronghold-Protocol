// public/js/ui/adminTools.js — 游戏内管理员工具（本服新增，2026-10-31）
//
// 用途：维护者用管理员账号在**正常对局**里直接改对局状态，复现玩家反馈的场景。
// 原来靠测试房（SP_TEST_MODE）做，但那等于对全服开放刷分入口，代价太大。
//
// 权限四层（前端只有第一层，后面三层才是真的）：
//   1) 前端：store.adminTools 为真才渲染。它来自 welcome.adminTools，服务端 net.js 用
//      .secrets/watch-secret 验签 adminToken 后置位 —— 前端改不了。
//   2) 验证码：adminToken 不再是「登录账号就有」，而是要用**只能在管理后台生成**的 6 位码换取，
//      有效期 4 小时。过期后面板变灰、只能输新码。
//   3) 服务端 routeGameNow：g.test 在非测试房里 session.admin 不为真就拒绝。
//   4) 服务端 Match.applyTestCommand：再查一次 ps.admin。
//
// 入口：对局中点击左上角的「节点状态」胶囊（mm/client.js 派发 sp-open-admin-tools，
// ui/hud.js 监听）。★ 不是延迟胶囊：PingPill 只是个延迟显示，没有点击事件。
import { useEffect, useState } from '../../vendor/hooks.module.v2.js';
import { html, Icon } from './components.js';
import { store, useStore } from '../store.js';
import { data, useData } from '../data.js';
import { net } from '../net.js';
import { toast } from './toasts.js';
// 服务端对 BAD_TARGET 之类的拒绝会带 detail（'no-such-bond'、'cap|{…}'、'add|{…}'…），
// 只有 testAudit 的 explainTestDetail 认得这些格式。不接进来时这里只能显示一句
// 「服务端拒绝：BAD_TARGET」，维护者看不出到底哪儿不对。
import { explainTestDetail, testRefusalText } from './testAudit.js';
import { t } from '../../../shared/i18n.js';
import { shownVersion } from '../versions.js';

/** 全部 16 条 g.test 指令（server/match/match/testCommands.js 的 _applyTest 一一对应）。 */
// 管理员指令的服务端回执 → 给使用者看的一句话。
// 只登记「玩家看到会困惑」的那些；写清原因和下一步，不要只说失败。
const ERR_HINT = {
  TEST_FORBIDDEN: t('没有使用权限。请确认本局你的座位带管理员身份（重新登录游戏账号后进房）；或到管理后台生成验证码。'),
  TEST_DISABLED: t('这个节点没有开启测试指令开关。换一个节点（例如 node-1）再试。'),
  SPECTATOR: t('观战席只能观看，不能执行管理指令。'),
  // ★ 2026-10-31：服务端已放行管理员（不再要求房主），所以这条现在只在两种情况下出现：
  //   ① 座位上的 admin 标记没同步上（例如刚兑换完验证码、还没重连）；
  //   ② 测试模式房间里由非房主、非管理员的人下命令。
  NOT_HOST: t('这条指令需要管理员身份或房主身份。若你刚兑换了验证码，刷新一次页面再试。'),
  WRONG_PHASE: t('当前阶段不允许这条操作（例如战斗中不能改经济或棋子）。'),
  NOT_IN_ROOM: t('你不在房间里。'),
  RATE: t('操作太频繁，稍等一下再点。'),
  BAD_MSG: t('指令参数不对，检查填的数值或 ID。'),
  INTERNAL: t('服务端出错了，请看节点日志。'),
};

const TABS = [
  { id: 'chess', label: '干员', field: 'chess' },  // i18n-ignore: 管理员面板（中文专用）
  { id: 'item', label: '装备', field: 'items' },  // i18n-ignore: 管理员面板（中文专用）
  { id: 'bond', label: '盟约', field: 'bonds' },  // i18n-ignore: 管理员面板（中文专用）
  { id: 'strategy', label: '策略', field: 'bands' },  // i18n-ignore: 管理员面板（中文专用）
  { id: 'bounty', label: '悬赏', field: 'enemies' },  // i18n-ignore: 管理员面板（中文专用）
  { id: 'funds', label: '数值' },  // i18n-ignore: 管理员面板（中文专用）
  { id: 'phase', label: '阶段' },  // i18n-ignore: 管理员面板（中文专用）
  { id: 'token', label: '召唤' },  // i18n-ignore: 管理员面板（中文专用）
  { id: 'shop', label: '商店' },  // i18n-ignore: 管理员面板（中文专用）
  { id: 'choice', label: '机变' },  // i18n-ignore: 管理员面板（中文专用）
  // 「深渊回响」专用（维护者 2026-11-17）：祝福 / 诅咒 / 侵蚀词条 / 盟约投影
  { id: 'echo', label: '深渊回响' },  // i18n-ignore: 管理员面板（中文专用）
];

// 与 server/match/gamedata.js 的 shopSlots 保持一致（管理员商店构建器用）。
const SHOP_SLOTS = {
  1: { chess: 3, item: 1 },
  2: { chess: 4, item: 1 },
  3: { chess: 4, item: 1 },
  4: { chess: 5, item: 1 },
  5: { chess: 5, item: 1 },
  6: { chess: 5, item: 1 },
};

const nameOf = (rec, key) => (rec && (data.localeName?.(rec.name || rec.displayName) || rec.name)) || key;

// 换来的验码令牌在 sessionStorage 里的键。刷新/重连后靠它恢复
// （只放内存会在 location.reload() 后丢失，见 verify() 里的说明）。
const ADMIN_TOKEN_KEY = 'sp.adminToken';

// ★ 2026-10-31：模块一加载就把上次兑换的令牌放回 window.__SP_ADMIN_TOKEN。
//   必须放在模块顶层（而不是组件里）：面板只在打开时才挂载，而 net 的 hello
//   在页面一加载就发出去了 —— 等面板挂载再恢复就太晚了，那次 hello 已经不带令牌。
//   net.js 的 hello 只从 window.__SP_ADMIN_TOKEN 取这个值。
//
//   ⚠ 恢复之前先看**有没有过期**：过期的令牌绝不能恢复，
//   否则「4 小时到了」这件事只在面板打开时才被发现，没开面板时页面仍带着一枚
//   服务端已经不认（或刚好还在认）的旧令牌，状态很混乱。
//   sp.adminCodeExp 记的是兑换那一刻 + ttl，过期就当没换过。
try {
  const expAt = Number((globalThis.localStorage && globalThis.localStorage.getItem('sp.adminCodeExp')) || 0);
  const expired = !Number.isFinite(expAt) || expAt <= Date.now();
  if (expired) {
    // 授权已到期：连存下来的令牌一起清掉，回到「必须先输码」的状态。
    try { globalThis.sessionStorage && globalThis.sessionStorage.removeItem(ADMIN_TOKEN_KEY); } catch { /* ignore */ }
    try { globalThis.localStorage && globalThis.localStorage.removeItem('sp.adminCodeExp'); } catch { /* ignore */ }
    if (typeof window.__SP_ADMIN_TOKEN === 'string') window.__SP_ADMIN_TOKEN = '';
  } else {
    const saved = globalThis.sessionStorage && globalThis.sessionStorage.getItem(ADMIN_TOKEN_KEY);
    if (saved && !(typeof window.__SP_ADMIN_TOKEN === 'string' && window.__SP_ADMIN_TOKEN)) {
      window.__SP_ADMIN_TOKEN = saved;
    }
  }
} catch { /* 隐私模式：忽略 */ }

/**
 * 管理员工具面板。
 * @param {{ open: boolean, onClose: () => void }} props
 */
export function AdminTools({ open, onClose, anchor = null }) {
  const [tab, setTab] = useState('chess');
  const [q, setQ] = useState('');
  // 盟约的层数（绝对值）。留空 = 老行为「加一层」；填了数字就按这个层数设置。
  const [bondLayers, setBondLayers] = useState('');
  // 悬赏的数量（维护者 2026-11-18）。留空 = 1 张。
  const [bountyCount, setBountyCount] = useState('');
  // 召唤页签：当前选中的场上干员 uid（维护者 2026-11-18 —— 不再手填 uid / token id）。
  const [tokenOwner, setTokenOwner] = useState(null);
  // 「深渊回响」页签：图鉴（祝福/诅咒/词条/投影的 id + 名字）与当前子分类
  const [codex, setCodex] = useState(null);
  const [echoKind, setEchoKind] = useState('blessing');
  const [echoNum, setEchoNum] = useState('1');
  // 商店页签：按槽位选干员/装备（避免手输未知 id）
  const [shopPicks, setShopPicks] = useState([]); // [{kind,id}] 按 chess...item 顺序
  const [shopSlot, setShopSlot] = useState(0);
  const [busy, setBusy] = useState('');
  const [log, setLog] = useState([]);
  const [logOpen, setLogOpen] = useState(false);
  // 数值类指令的三个输入（资金 / LP / 回合 / 商店位）
  const [num1, setNum1] = useState('999');
  const [num2, setNum2] = useState('0');
  // 验证码
  const [code, setCode] = useState('');
  const [codeMsg, setCodeMsg] = useState('');
  // 验证码区（仅未授权时渲染）。已授权时整块不出现，只留顶部状态行与「退出授权」。
  const [showCode, setShowCode] = useState(false);
  // ★ 「已授权」必须反映**验证码**的状态，而不是登录身份。
  //   owner/admin 账号登录时 welcome.adminTools 就是 true，那是账号身份，跟验证码无关；
  //   以前拿它当「已授权」显示，于是明明没换码也写着已授权，等于误导。
  //   这里读 localStorage 里兑换成功时记下的到期时间。
  const readLeftMin = () => {
    try {
      const exp = Number(localStorage.getItem('sp.adminCodeExp') || 0);
      if (!Number.isFinite(exp) || exp <= Date.now()) return 0;
      return Math.max(1, Math.ceil((exp - Date.now()) / 60000));
    } catch { return 0; }
  };
  const [codeAuthed, setCodeAuthed] = useState(() => readLeftMin() > 0);
  // 本局是不是「深渊回响」（m.public.echo.deepecho，server/match/match/echoPhase.js 的 _echoPublic）。
  // ★ 2026-11-17（维护者反馈）：深渊页签以前在任何模式都出现，但那些指令只有深潜局才生效
  //   （服务端每条 echo 指令都以 `echoVariant !== 'deepecho'` 拒绝，回 WRONG_PHASE + detail 'echo'）。
  //   没有深潜的对局不该把这个页签摆出来。
  const isEcho = useStore((st) => st.match.public?.echo?.deepecho === true);
  const myId = useStore((st) => st.me?.playerId || null);
  const roomSeats = useStore((st) => (Array.isArray(st.room?.seats) ? st.room.seats : []));
  const spectatorIds = useStore((st) => (Array.isArray(st.room?.spectators) ? st.room.spectators : []).map((x) => x && x.playerId).filter(Boolean));
  // 隐身观战（?adminWatch=1）只拿到 room.hiddenWatch 标记，既不在 seats 也不在 spectators；
  // 它同样是「没有自己座位的观战管理员」，必须要求选目标，且召唤页签要去读目标的棋盘。
  const hiddenWatch = useStore((st) => st.room?.hiddenWatch === true);
  const isSpectatorAdmin = (hiddenWatch || (!!myId && spectatorIds.includes(myId)))
    && !roomSeats.some((x) => x && x.playerId === myId);
  const targetChoices = roomSeats.filter((x) => x && x.playerId && !(isSpectatorAdmin && x.playerId === myId)).map((x) => ({
    id: x.playerId,
    name: x.name ? `${x.name}${x.tag ? `#${x.tag}` : ''}` : x.playerId,
    ai: !!x.ai,
    dead: !!x.dead,
    isSelf: !!myId && x.playerId === myId,
  }));
  const [targetId, setTargetId] = useState('');
  // 观战管理员没有自己的座位：没选目标时不发玩家级指令。座位管理员默认目标是自己。
  const boardTarget = targetId || (!isSpectatorAdmin ? (myId || '') : '');
  // ★ 2026-12-10（维护者：盟约层数只能增加不能减少）：
  //   列表里直接显示「目标当前层数」，否则管理员只能盲填一个数 —— 填高了是加层，想减层也不知道当前是几。
  //   数据来自 m.public.players[].bonds（服务端 bondList 已经带 layers，观战/队友都看得见）。
  const pubPlayers = useStore((st) => (Array.isArray(st.match.public?.players) ? st.match.public.players : []));
  const bondLayersNow = (bondId) => {
    const who = targetId || myId;
    const p = pubPlayers.find((x) => x && x.playerId === who);
    const row = p && Array.isArray(p.bonds) ? p.bonds.find((b) => b && b.bondId === bondId) : null;
    return row && Number.isFinite(row.layers) && row.layers > 0 ? row.layers : 0;
  };
  // ★ 2026-11-18：召唤页签要「场上干员 → 该干员的召唤物」两级列表，所以订阅自己的棋盘。
  //   privateView().board 的每块带 uid / kind / id（chessId）/ tier（server/match/player/views.js pieceView）。
  //   只取 chess 的项：召唤物必须挂在一块在场的干员上（server 的 _testToken 校验 ps.find(ownerUid).piece.kind === 'chess'）。
  //
  // ★ 2026-12-12（维护者：观战中召唤不能用）：观战/隐身观战没有 m.private，原来这里永远是空表。
  //   目标不是自己时改读该目标的准备期侦察棋盘 m.field（fieldId 'n:<pid>' 的 units：uid / defId / ownerId / area）。
  //   目标不是自己时下面的 effect 会发 g.watch 'n:<pid>'，观战/队友都允许，服务端随后推来目标的棋盘。
  const myBoard = useStore((st) => (Array.isArray(st.match.private?.board) ? st.match.private.board : []));
  const viewField = useStore((st) => st.match.field || null);
  const viewPhase = useStore((st) => st.match.public?.phase || null);
  const boardChess = (() => {
    const raw = boardTarget && boardTarget !== myId
      ? (viewField && viewField.fieldId === `n:${boardTarget}` && Array.isArray(viewField.units) ? viewField.units : [])
      : myBoard;
    return raw
      .filter((p) => p && (p.kind === 'chess' || p.kind === 'op') && Number.isInteger(p.uid)
        && (!p.ownerId || p.ownerId === boardTarget) && (!p.area || p.area === 'board'))
      .map((p) => ({ uid: p.uid, id: p.defId || p.id }));
  })();
  // 商店/机变页签需要的实时对局信息（避免手输未知 id）。
  const pubPhase = useStore((st) => st.match.public?.phase || null);
  const pubSp = useStore((st) => st.match.public?.sp || null);
  const myPersonalChoice = useStore((st) => st.match.private?.personalChoice || null);
  const targetPlayer = pubPlayers.find((p) => p && p.playerId === (boardTarget || myId || '')) || null;
  const shopLevelNow = Math.max(1, Math.min(6, Number(targetPlayer?.shopLevel) || 1));
  const shopSpec = SHOP_SLOTS[shopLevelNow] || SHOP_SLOTS[1];
  const shopNeed = [...Array(shopSpec.chess).fill('chess'), ...Array(shopSpec.item).fill('item')];
  useEffect(() => {
    setShopPicks((prev) => shopNeed.map((kind, i) => (prev[i] && prev[i].kind === kind ? prev[i] : { kind, id: '' })));
    setShopSlot((s) => Math.min(s, Math.max(0, shopNeed.length - 1)));
  }, [shopLevelNow, shopSpec.chess, shopSpec.item]);
  useEffect(() => { if (tab !== 'shop') setShopSlot(0); }, [tab]);
  useEffect(() => {
    if (!open || tab !== 'token' || !boardTarget || boardTarget === myId) return;
    if (viewField && viewField.fieldId === `n:${boardTarget}`) return;
    // 战斗中 / 结算后没有准备期棋盘；召唤指令本来也会被 _testQuiet 拒绝。
    if (!viewPhase || viewPhase === 'LOBBY' || viewPhase === 'COMBAT' || viewPhase === 'UNITE'
      || viewPhase === 'FINAL_ASSAULT' || viewPhase === 'HIDDEN_CORE' || viewPhase === 'RESULT') return;
    try { net.send('g.watch', { fieldId: `n:${boardTarget}` }); } catch { /* 观战席也可能被服务端拒绝 */ }
  }, [open, tab, boardTarget, myId, viewField?.fieldId, viewPhase]);
  // 换目标时清掉上一名玩家的召唤物选择，避免把别人的 uid 发到新的目标座位上。
  useEffect(() => { setTokenOwner(null); }, [boardTarget]);
  const [codeLeftMin, setCodeLeftMin] = useState(() => readLeftMin());
  // 必须订阅才会真正去加载 data/*.json；否则下面 list() 拿到的永远是空表。
  // 一次订阅全部列表数据集，切页签不会又变回空白。
  useData('chess', 'items', 'bonds', 'bands', 'enemies', 'tokens');
  // 每 5 秒核对一次有效期。到点要做的不只是「改一个布尔值」：
  // 必须把令牌一起清掉并重新握手，否则 window.__SP_ADMIN_TOKEN 还留着，
  // 服务端也还认它（服务端只看令牌 exp）—— 面板会退回取码界面，
  // 但手里那枚过期令牌还在，属于「以为退出了其实没有」的隐患。
  useEffect(() => {
    const t2 = setInterval(() => {
      const m = readLeftMin();
      setCodeAuthed((prev) => (prev === (m > 0) ? prev : m > 0));
      setCodeLeftMin((prev) => (prev === m ? prev : m));
      if (m <= 0) {
        // 4 小时（或测试时的短时长）到期：彻底清掉授权，回到「未授权」状态。
        try {
          if (typeof window.__SP_ADMIN_TOKEN === 'string' && window.__SP_ADMIN_TOKEN) {
            window.__SP_ADMIN_TOKEN = '';
            try { sessionStorage.removeItem(ADMIN_TOKEN_KEY); } catch { /* ignore */ }
            try { localStorage.removeItem('sp.adminCodeExp'); } catch { /* ignore */ }
            try { net.rehandshake?.(); } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
      }
    }, 5000);
    return () => clearInterval(t2);
  }, []);
  // ★ 服务端这一次连接认不认（welcome.adminTools = 身份门 + 权限门 + 验码门全过）。
  //   这是唯一可信的「已生效」依据：本地计时器只知道兑换过、还没到 4 小时，
  //   但令牌可能已被后台「退出授权」吊销（.secrets/admin-revoke-at 早于令牌 iat），
  //   或者这一局的座位标记还没同步。只看本地计时会骗人（维护者 2026-11-15 实测）。
  const serverOk = useStore((s) => s.adminTools === true);
  // 服务端实际拒绝过一次（TEST_FORBIDDEN / NOT_HOST）：比任何本地判断都可信，
  // 一旦发生就在面板上说明「授权没被认」，而不是让玩家自己去猜。
  const [denied, setDenied] = useState(false);
  // 身份门：是 owner/admin 账号（不看有没有验证码）。面板的「能不能打开」用它判断。
  const adminId = useStore((s) => s.adminId === true);
  // 权限门（2026-10-31）：这个管理员账号有没有 tools.game 权限。owner 恒真。
  // 没有权限的 admin 连取码框都不该看到 —— 见下面 `if (!adminId || !gameTool)`。
  const gameTool = useStore((s) => s.gameTool === true);
  // 验码门：✱ 2026-10-31 维护者重新明确规则 ✱
  //   「打开第一次先输入授权码，超过 4 小时过期了就需要重新输入」
  //   ——所以光有身份不够，必须**兑换过验证码**，而且必须在有效期内。
  //
  //   判据同时看两处，缺一不可：
  //   · 服务端这一次连接认不认（adminCode，来自 welcome）—— 决定功能点下去会不会被拒；
  //   · 本机记的兑换截止时刻（sp.adminCodeExp）—— 决定 4 小时到没到。
  //   只看服务端：/api/auth/me 以前会自动发令牌，登录即有权限（已修）。
  //   只看 localStorage：前端说已生效、点功能却回没有权限（2026-10-31 实测过）。
  const adminCode = useStore((s) => s.adminCode === true);
  // codeAuthed 由上面那个 5 秒轮询跟着 sp.adminCodeExp 走，过期会自己变 false。
  const codeValid = adminCode && codeAuthed;
  if (!open) return null;

  const push = (ok, text) => setLog((l) => [{ ok, text }, ...l].slice(0, 10));

  // 二次确认：按「会不会影响到别的座位 / 整局进程」分三档。
  //   全局 —— 改的是房间级状态或所有人生效的阶段推进，别的玩家会当场看见变化；
  //   他人 —— 改的是别人的座位（领队生命 / 队伍生命 / 给别人发召唤物），对方会直接受影响；
  //   自身 —— 只改自己这一份（自己的干员 / 装备 / 资金 / 商店），误点撤销即可，不打断。
  // 判定写成表而不是散在 22 个按钮里，新增指令漏登记时会落到 '自身'，再加一条测试兜住。
  const GLOBAL = new Set(['phase', 'round', 'timers', 'shop']);
  const OTHERS = new Set(['teamLp']);
  function confirmKind(cmd, args) {
    if (OTHERS.has(cmd)) return '他人';  // i18n-ignore: 管理员面板（中文专用）
    if (GLOBAL.has(cmd)) return '全局';  // i18n-ignore: 管理员面板（中文专用）
    // 给自己发东西是「自身」，指定了别人的 ownerUid 就是「他人」。
    if (cmd === 'token') {
      const mine = Number(window.__SP_SELF_UID) || 0;
      return args && args.ownerUid && mine && args.ownerUid !== mine ? '他人' : '自身';  // i18n-ignore: 管理员面板（中文专用）
    }
    return '自身';  // i18n-ignore: 管理员面板（中文专用）
  }
  // 会话内「本次不再确认」：这类指令勾过之后不再弹窗，关掉面板即失效。默认关闭。
  const [trusted, setTrusted] = useState({});
  const ask = (kind, note) => {
    if (kind === '自身') return true;              // 只动自己这一份，误点可撤销，不打断
    if (trusted[kind]) return true;
    const detail = kind === '全局'
      ? '这条会改变整个房间的状态，场上所有人立刻可见'  // i18n-ignore: 管理员面板（中文专用）
      : '这条会影响其他玩家的座位，对方会直接受到变化';  // i18n-ignore: 管理员面板（中文专用）
    // 一段式确认：确认框里直接说明影响范围。免确认走面板顶部的开关，不在弹窗里问第二次，
    // 这样每次全局操作只要一次确认，不会因为两次弹窗把人烦到养成「连点确定」的坏习惯。
    return window.confirm(`【${kind}影响】${note}\n\n${detail}。\n\n确定执行吗？`);  // i18n-ignore: 管理员面板（中文专用）
  };

  const send = async (cmd, args, note) => {
    const chosen = targetChoices.find((x) => x.id === targetId) || null;
    const effectiveTarget = chosen ? chosen.id : (!isSpectatorAdmin ? (myId || '') : '');
    if (isSpectatorAdmin && !effectiveTarget) {
      const why = '请先选择要修改的房间玩家（观战管理员不能修改自己）';
      push(false, `${note || cmd} — ${why}`);
      toast(why, 'error');
      return;
    }
    // 观战位管理员不得修改自己；在座管理员仍可修改自己（原行为）。
    if (effectiveTarget && effectiveTarget === myId && isSpectatorAdmin) {
      const why = '不能修改自己，请选择其他房间玩家';
      push(false, `${note || cmd} — ${why}`);
      toast(why, 'error');
      return;
    }
    const finalArgs = { ...(args || {}) };
    const PLAYER_SCOPED = new Set(['funds','chess','item','token','lp','bond','strategy','level','bounty','choice','echoProjection','echoAltar','shop']);
    if (effectiveTarget && effectiveTarget !== myId && PLAYER_SCOPED.has(cmd)) finalArgs.targetId = effectiveTarget;
    if (isSpectatorAdmin && PLAYER_SCOPED.has(cmd) && !finalArgs.targetId) {
      const why = '请先选择要修改的房间玩家（观战管理员不能修改自己）';
      push(false, `${note || cmd} — ${why}`);
      toast(why, 'error');
      return;
    }
    const who = (finalArgs.targetId && chosen) ? ` → ${chosen.name}` : '';
    const kind = confirmKind(cmd, finalArgs);
    if (kind !== '自身' && !ask(kind, (note || cmd) + who)) {
      push(false, `${note || cmd}${who} — ${t('已取消')}`);
      return;
    }
    setBusy(cmd);
    try {
      await net.request('g.test', { cmd, args: finalArgs });
      if (denied) setDenied(false);
      push(true, (note || cmd) + who);
      toast(t('已执行'), 'info');
    } catch (e) {
      const code = e?.code || String(e?.message || e);
      if (code === 'TEST_FORBIDDEN' || code === 'NOT_HOST') setDenied(true);
      // 服务端会拒绝：WRONG_PHASE（战斗中不能改经济/棋子）、NOT_HOST、RATE、TEST_FORBIDDEN…
      // 原始错误码对使用者没有意义（"TEST_FORBIDDEN" 看不出该怎么办），所以翻成一句话再说。
      // 顺序：detail 里的具体原因 > 本面板的友好提示 > 错误码的通用文案。
      // detail 优先是关键：盟约的 cap/add 会带上「现在几层、最多几层」，比任何固定文案都准。
      const why = explainTestDetail(e?.detail)
        || ERR_HINT[code]
        || testRefusalText(e);
      push(false, `${note || cmd} — ${why}`);
      toast(why, 'error');
    } finally {
      setBusy('');
    }
  };

  async function verify() {
    const c = String(code || '').trim();
    if (!/^[0-9]{6}$/.test(c)) { setCodeMsg(t('请输入 6 位数字')); return; }
    // ★ 2026-10-31：**不再把 email 发给服务端**。
    //   兑换的身份由服务端从登录会话取（cookie），前端传什么都不算数 ——
    //   否则谁都能把 email 改成别人的，去用别人的码。
    //   这里只做一次「有没有登录」的前置提示，真正的判定在服务端。
    if (!window.__SP_ACCOUNT_TOKEN) { setCodeMsg(t('请先登录账号')); return; }
    setCodeMsg(t('验证中…'));
    try {
      const r = await fetch('/mm/api/admintool/exchange', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: c }),
      });
      const j = await r.json().catch(() => null);
      if (!j || !j.ok || !j.adminToken) {
        setCodeMsg(j?.error === 'code_wrong' ? t('验证码不对')
          : j?.error === 'code_expired' ? t('验证码已过期，请到后台重新生成')
          : j?.error === 'not_your_code' ? t('这个验证码不是你的，请用自己后台生成的码')
          : j?.error === 'login_required' ? t('请先登录账号')
          : j?.error === 'not_admin' ? t('这个账号不是管理员')
          : t('验证失败'));
        return;
      }
      window.__SP_ADMIN_TOKEN = j.adminToken;
      try {
        // ★ 2026-10-31：换来的令牌必须落盘（sessionStorage）。
        //   原来只放内存，紧接着下面 location.reload() 一刷就没了 ——
        //   于是「验证成功 → 重连 → 刷新 → 又要求输码」（维护者实测撞到）。
        //   用 sessionStorage 而不是 localStorage：关掉标签页授权就结束，符合「4 小时临时授权」的语义。
        sessionStorage.setItem(ADMIN_TOKEN_KEY, String(j.adminToken));
        // ★ 有效期以**服务端**为准：服务端回 ttlMs（默认 4 小时，测试时可调短）。
        //   前端不要再写死 4 小时 —— 两边必须一致，否则会出现
        //   「服务端已过期、前端还以为能用」或反过来「前端先退回、服务端还认」。
        const ttlMs = Number(j.ttlMs) > 0 ? Number(j.ttlMs) : (Number(j.hours) || 4) * 3600_000;
        localStorage.setItem('sp.adminCodeExp', String(Date.now() + ttlMs));
        setCodeAuthed(true);
        setCodeLeftMin(Math.max(1, Math.ceil(ttlMs / 60000)));
      } catch { /* ignore */ }
      // ★ 2026-10-31：**不再刷新页面**（维护者：刷新很影响体验）。
      //   只要在**同一条连接上重发一次 hello**，服务端就会重新校验令牌、
      //   并通过 welcome 把 adminCode / adminTools 推下来 —— 界面自动就切到功能面板。
      //   （rehandshake 就是干这个的：net.js 注释写明「服务端接受同一连接上的重复 hello」
      //   并重新同步身份。）
      setCodeMsg(t('验证成功'));
      try { net.rehandshake?.(); } catch { /* 老版本没有 */ }
      // 兜底：真的没连上（离线/重连中）时，等它连上会自动带令牌握手，不必刷新。
      // 但如果 3 秒后服务端还是没认，起码给个明确的提示，别让人对着「验证成功」发呆。
      setTimeout(() => {
        let ok;
        try { ok = store.get().adminCode === true; } catch { ok = false; }
        if (!ok) setCodeMsg(t('验证成功，但服务端还没确认。请确认已连接后关掉面板重开。'));
      }, 3000);
    } catch { setCodeMsg(t('网络错误')); }
  }

  // 验证码区块：未验证时是面板里的唯一内容；已验证时这块不渲染，
  // 因为 owner/admin 账号只要登录游戏就自带 session.admin —— 他们不需要验证码也能用，
  // 但仍然应该能换一枚 4 小时的 adminToken（比如游戏账号换了设备、或想让授权自动过期）。
  // 管理员面板（中文专用）：下面三句不入 i18n 词条，按本文件的约定用字面量。
  const stickWarn = '● 服务端未确认';  // i18n-ignore: 管理员面板（中文专用）
  const waitText = '等待服务端确认';  // i18n-ignore: 管理员面板（中文专用）
  const staleHint = '本机记着兑换没过期，但服务端这次连接没有认这份授权：通常是令牌已被后台「退出授权」吊销，或这一局的座位标记还没同步。到管理后台重新生成一个验证码再兑换；若本局在兑换之前就已开始，还要退出房间重进。';  // i18n-ignore: 管理员面板（中文专用）
  const codeBox = (autoOpen) => html`<div class=${'admintools__code' + (autoOpen ? ' is-open' : '')}>
    <div class="admintools__codehead">
      <span>${t('验证码授权')}</span>
      ${serverOk
        ? html`<b class="admintools__stick--on">${t('● 验码已生效')}</b>`
        : html`<b class="admintools__stick--on" style="color:#ff9f43">${stickWarn}</b>`}
      ${codeLeftMin > 0
        ? html`<span class="admintools__stick--id" title=${serverOk ? t('剩余 {m} 分钟', { m: codeLeftMin }) : '本机计时（服务端未确认时不可信）'}>${t('剩余 {m} 分钟', { m: codeLeftMin })}</span>`
        : html`<span class="admintools__stick--id" title=${t('本机没记剩余时间，以服务端授权为准')}>${serverOk ? t('服务端已授权') : waitText}</span>`}
      <button type="button" class="admintools__mini" onClick=${async () => {
          // 退出授权：调服务端吊销接口，让**所有已签发**的验码令牌失效。
          // 令牌是无状态 HMAC，前端删不干净 —— 必须由服务端记一个吊销时间点，
          // 节点校验时拒绝 iat 早于该时刻的令牌（见 account.cjs /api/admintool/revoke + server/adminAuth.js）。
          try {
            await fetch('/mm/api/admintool/revoke', { method: 'POST', credentials: 'same-origin', cache: 'no-store' });
          } catch { /* 网络失败也继续清本地 */ }
          try { localStorage.removeItem('sp.adminCodeExp'); } catch { /* ignore */ }
          try { sessionStorage.removeItem(ADMIN_TOKEN_KEY); } catch { /* ignore */ }
          try { window.__SP_ADMIN_TOKEN = ''; } catch { /* ignore */ }
          // ★ 2026-10-31：退出授权也**不再刷新页面**。
          //   重发 hello 后服务端会拿「没有令牌」重算 → welcome.adminCode/adminTools 变 false，
          //   界面自己就退回取码框。刷新只是为了「让状态生效」，而重握手已经能做到。
          try { net.rehandshake?.(); } catch { /* ignore */ }
          setCodeAuthed(false); setCodeLeftMin(0);
          // 退出后直接把取码框展开：不刷新页面时，用户不用再点一次「验证码授权」才看到输入框。
          setShowCode(true);
          setCodeMsg(t('已退出授权'));
        }} title=${t('已吊销全部验码令牌，下次要重新输码')}>${t('退出授权')}</button>
    </div>
    ${(!serverOk && codeAuthed) || denied ? html`<p class="admintools__note" style="color:#ff9f43" data-testid="admintool-stale">
      ${staleHint}
    </p>` : null}
    ${(autoOpen || showCode) ? html`
      <p class="admintools__note">${t('到管理后台点「生成游戏内验证码」，把 6 位码填在下面。码 10 分钟内有效，兑换后本面板可用 4 小时。')}</p>
      <div class="admintools__funds">
        <input value=${code} onInput=${(e) => setCode(e.target.value)} inputmode="numeric" maxlength="6"
          placeholder="000000" aria-label=${t('验证码')} />
        <button type="button" onClick=${verify}>${t('验证')}</button>
      </div>
      ${codeMsg ? html`<div class="admintools__msg">${codeMsg}</div>` : null}` : null}
  </div>`;

  // ── 未验证：只显示取码提示 ──
  // ═══ 两道门，缺一不可（维护者 2026-10-31 定） ═══
  //   ① 身份门：必须是 owner/admin 账号（服务端 welcome.adminTools）；
  //   ② 验码门：必须兑换过验证码且未过期（localStorage 的 sp.adminCodeExp）。
  // 只过第一道 → 只能看见取码框，功能全部不渲染；
  // 只过第二道 → 身份门已挡在前面，连面板入口都不会出现（hud 用 store.adminTools 判）。
  // ★ 必须在所有 return 之前定义：const 有 TDZ，声明在使用之后会抛
  //   "Cannot access 'panelStyle' before initialization"，面板整个渲染不出来。
  const panelStyle = (() => {
    if (!anchor) return '';
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const W = Math.min(440, vw - 32);
    const H = Math.min(720, Math.round(vh * 0.78));
    // 用**右对齐**：面板右边缘贴住胶囊右边缘。
    // 之前用 left 定位，胶囊在屏幕右侧时面板会从胶囊左边缘往右铺，
    // 结果整块落到屏幕中间（DevTools 里 inset: 69px auto auto 225px 就是这现象）。
    // anchor.left + anchor.width = 胶囊右边缘；从右边量就是 vw - 这个值。
    const pillRight = anchor.left + (anchor.width || 0);
    let right = Math.max(16, Math.round(vw - pillRight));
    // 面板宽度不能把左边界顶出屏幕
    right = Math.min(right, Math.max(16, Math.round(vw - W - 16)));
    let top = Math.round(anchor.top);
    // 下方空间不够就往上翻
    if (top + H > vh - 16) top = Math.max(16, Math.round(anchor.top - H - 16));
    return `right:${right}px;top:${top}px;left:auto;bottom:auto;`;
  })();

  if (!adminId || !gameTool) {
    // ① 不是管理员，或 ①b 管理员但没被授予 tools.game 权限：
    //    都**返回 null，连面板外壳都不渲染**。
    //    维护者 2026-10-31：「管理员如果没有权限也不能打开授权界面和管理员工具界面」——
    //    连取码框都不给看，因为展示它本身就是在透露「这里有管理员工具」。
    // 以前这里返回一个「本账号不是管理员」的提示面板 —— 那等于告诉普通玩家
    // 「这里有个管理员工具」，属于信息泄露。
    // 真正的拦截在更外层：hud.js / adminGate.js / mm/client.js 都会先判
    // adminId && gameTool；这里是最后一层兜底（防止有人直接渲染本组件）。
    // ★ 判据用 adminId + gameTool（身份+权限），**不是** adminTools（三道门全过）：
    //   用 adminTools 会让「管理员退出授权后」看不到取码框 —— 死锁。
    return null;
  }
  if (!codeValid) {
    // 是管理员，但还没兑换 / 码已过期 / 4 小时到期：只给取码框，功能一律不渲染。
    return html`<div class="admintools" style=${panelStyle} data-testid="admin-tools" role="dialog" aria-label=${t('管理员工具')}>
      <header class="admintools__head">
        <b>${t('管理员工具')}</b>
        <button type="button" class="admintools__x" onClick=${onClose} aria-label=${t('关闭')}><${Icon} name="close" /></button>
      </header>
      <p class="admintools__note">${t('需要验证码才能使用。到管理后台点「生成游戏内验证码」，把 6 位码填在下面。码 10 分钟内有效，兑换后本面板可用 4 小时。')}</p>
      <div class="admintools__funds">
        <input value=${code} onInput=${(e) => setCode(e.target.value)} inputmode="numeric" maxlength="6"
          placeholder="000000" aria-label=${t('验证码')} />
        <button type="button" onClick=${verify}>${t('验证')}</button>
      </div>
      ${codeMsg ? html`<div class="admintools__msg">${codeMsg}</div>` : null}
    </div>`;
  }

  // 面板定位：优先贴在触发它的胶囊正下方；拿不到坐标时退回右侧固定位置。
  // 用 fixed + 计算出的 left/top，并夹在视口内，保证任何屏幕宽度都不会跑出去。

  // 「深渊回响」页签第一次打开时拉一次图鉴（服务端已缓存 5 分钟，体积很小）。
  useEffect(() => {
    if (tab !== 'echo' || codex) return undefined;
    let stop = false;
    (async () => {
      try {
        // 2026-12-27：按当前房间 / 屏幕版本取图鉴（盟约投影按该版本核心盟约生成）；默认版本也显式带参数，
        // 否则服务器默认版本是第三期下半时会拿错图鉴。
        const ver = shownVersion(store.get() || {});
        const q = ver ? '?version=' + encodeURIComponent(ver) : '';
        const res = await fetch(`/api/deepecho/codex${q}`, { cache: 'no-store' });
        const body = res.ok ? await res.json() : null;
        if (!stop && body && Array.isArray(body.sections)) setCodex(body.sections);
      } catch { /* 拉不到就显示空列表，不打扰 */ }
    })();
    return () => { stop = true; };
  }, [tab, codex]);

  const list = () => {
    const tabDef = TABS.find((x) => x.id === tab);
    if (!tabDef || !tabDef.field) return [];
    const raw = data.get(tabDef.field);
    if (!raw || typeof raw !== 'object') return [];
    return Object.entries(raw).filter(([k, v]) => v && typeof v === 'object' && k !== 'name' && k !== 'displayName');
  };
  // ★ 2026-11-18（维护者：悬赏提示「指令参数不对」，且没有数量输入框）：
  //   列表里的每一条发出什么参数，集中在这里，避免每个页签各写一套（悬赏就是这么漏掉 count 的）。
  //   · 盟约：填了层数（含 0）就按绝对值设置，否则老行为「加一层」
  //   · 悬赏：填了数量就按这个数量发（覆盖该玩家原有悬赏卡，保证实际数量一致），缺省 1
  //     （服务端 _testBounty 认 count，范围 1..99；输入框也把值限制在 1..99，不悄悄改小）
  //   · 其余：只发 id
  const argsForRow = (tabId, key, rec) => {
    // ★ 2026-12-10（维护者：盟约层数只能增加不能减少）：
    //   以前是 `> 0` 判断，于是「0」既不按绝对值发，又被当成空字符串 → 反而加一层；
    //   现在只要输入框非空就按绝对层数发（0 = 清空），空着才走「加一层」。
    if (tabId === 'bond' && String(bondLayers).trim() !== '') return { id: key, layers: Number(bondLayers) };
    if (tabId === 'bounty') {
      const n = Number(bountyCount);
      return Number.isInteger(n) && n > 0 ? { id: key, enemyKey: key, count: Math.min(n, 99) } : { id: key, enemyKey: key };
    }
    return { id: key };
  };

  // ★ 2026-11-18：选中的干员能放哪些召唤物 —— 与 server 的 gd.placeableTokens 同一判据
  //   （tokens.json: placeable === true 且 owners / variants 里有这个 chessId）。
  //   这里只求「列出来是对的」，最终合法性仍由服务端 _testToken 裁决。
  const tokensOfOwner = (() => {
    if (tokenOwner == null) return [];
    const piece = boardChess.find((p) => p.uid === tokenOwner);
    if (!piece) return [];
    const all = data.get('tokens');
    if (!all || typeof all !== 'object') return [];
    const out = [];
    for (const [tid, t] of Object.entries(all)) {
      if (!t || typeof t !== 'object' || t.placeable !== true) continue;
      const owners = Array.isArray(t.owners) ? t.owners : [];
      const vs = t.variants && typeof t.variants === 'object' ? t.variants : {};
      // 与 placeableTokens 一致：variants 里认 chessId，也认它的 _b → _a 写法
      const alias = String(piece.id).replace(/_b$/, '_a');
      if (!owners.includes(piece.id) && !vs[piece.id] && !vs[alias]) continue;
      out.push({ tokenId: tid, name: data.localeName?.(t.name || '') || t.name || tid });
    }
    return out;
  })();

  const shown = (() => {
    const all = list();
    // ★ 本服 2026-11-01：**空搜索时不截断**，列出全部条目。
    // 以前是无条件 `f.slice(0, 80)`，于是干员（data/chess.json 266 条）只看得到前 80 条，
    // 后 83 个干员（断崖、斯卡蒂、瑕光、初雪、风笛…）在搜索框空着时根本不出现在列表里 ——
    // 维护者以为「下拉框显示不全」，实际是被砍掉的。列表本来就带滚动条，266 个按钮渲染没有压力。
    // 搜索时仍保留 80 条上限：输入一个宽泛的关键字（比如「char」）也能出上百条，那时截断是为了不让面板卡。
    if (!q) return all;
    const f = all.filter(([k, rec]) => (k + ' ' + nameOf(rec, k)).toLowerCase().includes(q.toLowerCase()));
    return f.slice(0, 80);
  })();

  return html`<div class="admintools" style=${panelStyle} data-testid="admin-tools" role="dialog" aria-label=${t('管理员工具')}>
    <header class="admintools__head">
      <b>${t('管理员工具')}</b>
      <button type="button" class="admintools__x" onClick=${onClose} aria-label=${t('关闭')}><${Icon} name="close" /></button>
    </header>

    <nav class="admintools__tabs admintools__tabs--wide">
      ${TABS.filter((x) => x.id !== 'echo' || isEcho).map((x) => html`<button key=${x.id} type="button"
        class=${`admintools__tab${tab === x.id ? ' is-on' : ''}`}
        onClick=${() => { setTab(x.id); setQ(''); }}>${t(x.label)}</button>`)}
    </nav>

    <div class="admintools__warn">
      <label class="admintools__chk" title=${t('默认关闭。勾上后本面板内的全局/他人指令不再弹确认；关掉面板或点「恢复确认」即复原')}>
        <input type="checkbox" checked=${!!trusted['全局'] || !!trusted['他人']}
          onChange=${(e) => setTrusted(e.target.checked ? { 全局: true, 他人: true } : {})} />
        <span>${t('免确认（全局 / 他人指令）')}</span>
      </label>
      ${(trusted['全局'] || trusted['他人']) ? html`
        <b class="admintools__warnon">${t('⚠ 正在绕过二次确认')}</b>
        <button type="button" class="admintools__mini" onClick=${() => setTrusted({})}>${t('恢复确认')}</button>` : null}
    </div>

    ${codeBox(false)}

    <label class="admintools__field">${t('目标玩家')}
      <select value=${targetId} onChange=${(e) => setTargetId(e.target.value)} data-testid="admintools-target">
        ${isSpectatorAdmin ? html`<option value="">${t('请选择（观战管理员不能改自己）')}</option>` : null}
        ${targetChoices.map((p) => html`<option key=${p.id} value=${p.id} disabled=${isSpectatorAdmin && p.isSelf}>
          ${p.name}${p.isSelf ? t('（自己）') : ''}${p.ai ? ' · AI' : ''}${p.dead ? ` · ${t('已出局')}` : ''}
        </option>`)}
      </select>
    </label>
    ${isSpectatorAdmin ? html`<p class="admintools__note" style="margin-top:-2px;">${t('你当前处于观战位，只能修改房间内其他玩家，不能修改自己。')}</p>` : null}

    ${
      // 干员 / 装备 / 盟约 / 策略 / 悬赏：从数据表里挑一条
      ['chess', 'item', 'bond', 'strategy', 'bounty'].includes(tab) ? html`
        ${tab === 'bond' ? html`<label class="admintools__field">${t('层数')}
          <input value=${bondLayers} onInput=${(e) => setBondLayers(e.target.value.replace(/[^0-9]/g, ''))}
            inputmode="numeric" placeholder=${t('留空 = 加一层')} data-testid="bond-layers" />
        </label>` : null}
        ${/* ★ 2026-11-18（维护者：悬赏没有数量输入框）：与盟约的层数一样给一个数字框，缺省 1。 */ ''}
        ${tab === 'bounty' ? html`<label class="admintools__field">${t('数量')}
          <input value=${bountyCount} onInput=${(e) => {
            const digits = e.target.value.replace(/[^0-9]/g, '');
            // 上限 99 与服务端解析一致：输入框里直接显示最终会发送的数量，不再输入 100 却只发 99
            setBountyCount(digits === '' ? '' : String(Math.min(Number(digits) || 0, 99)));
          }}
            inputmode="numeric" placeholder=${t('默认 1')} data-testid="bounty-count" />
        </label>` : null}
        <input class="admintools__search" value=${q} onInput=${(e) => setQ(e.target.value)}
          placeholder=${t('搜索…')} aria-label=${t('搜索')} />
        <div class="admintools__list">
          ${shown.length ? shown.map(([key, rec]) => html`<button key=${key} type="button" class="admintools__row"
            disabled=${!!busy} title=${key} onClick=${() => send(tab, argsForRow(tab, key, rec), nameOf(rec, key))}>
            <span class="admintools__name">${nameOf(rec, key)}</span>
            ${tab === 'bond'
              ? html`<span class="admintools__tier">${t('层数')} ${bondLayersNow(key)}</span>`
              : rec && rec.tier ? html`<span class="admintools__tier">${rec.tier}</span>` : null}
          </button>`) : html`<div class="admintools__empty">${t('没有匹配的条目')}</div>`}
        </div>`

      // 数值：资金 / 目标生命 / 领袖生命 / 队伍生命
      : tab === 'funds' ? html`
        <label class="admintools__field">${t('数值')}
          <input value=${num1} onInput=${(e) => setNum1(e.target.value)} inputmode="numeric" />
        </label>
        <div class="admintools__row3">
          <button type="button" disabled=${!!busy} onClick=${() => send('funds', { amount: Number(num1) || 0 }, `${t('资金')}=${num1}`)}>${t('资金')}</button>
          <button type="button" disabled=${!!busy} onClick=${() => send('lp', { value: Number(num1) || 0 }, `${t('目标生命')}=${num1}`)}>${t('目标生命')}</button>
          <button type="button" disabled=${!!busy} onClick=${() => send('hp', { value: Number(num1) || 0 }, `${t('领袖生命')}=${num1}`)}>${t('领袖生命')}</button>
          <button type="button" disabled=${!!busy} onClick=${() => send('teamLp', { value: Number(num1) || 0 }, `${t('队伍生命')}=${num1}`)}>${t('队伍生命')}</button>
        </div>
        <div class="admintools__row3">
          <button type="button" disabled=${!!busy} onClick=${() => send('level', {}, t('升级调度中心'))}>${t('升级调度中心')}</button>
          <button type="button" disabled=${!!busy} onClick=${() => send('round', { round: Number(num1) || 1 }, `${t('跳到回合')} ${num1}`)}>${t('跳到该回合')}</button>
        </div>`

      // 「深渊回响」专用（维护者 2026-11-17）：加祝福 / 加诅咒 / 设侵蚀词条 / 设盟约投影
      : tab === 'echo' ? (() => {
        const KINDS = [
          { id: 'blessing', name: '祝福', cmd: 'echoBlessing', section: 'blessing' },
          { id: 'curse', name: '诅咒', cmd: 'echoCurse', section: 'curse' },
          { id: 'word', name: '侵蚀词条', cmd: 'echoWord', section: 'word' },
          { id: 'projection', name: '盟约投影', cmd: 'echoProjection', section: 'projection' },
          // 深渊祭坛商品（2026-12-12）：直接发效果，不走购买 / 上架 / 限购。
          { id: 'altar', name: '深渊祭坛', cmd: 'echoAltar', section: 'altar' },
          // 深层探索（2026-12-27）：结晶 / 符文 / 强制打开深层试炼面板
          { id: 'crystal', name: '深渊结晶', cmd: 'echoCrystal' },
          { id: 'rune', name: '深渊符文', cmd: 'echoRune', section: 'rune' },
          { id: 'panel', name: '深层试炼面板', cmd: 'echoPanel' },
        ];
        const cur = KINDS.find((k) => k.id === echoKind) || KINDS[0];
        const section = codex ? codex.find((x) => x.id === cur.section) : null;
        const items = (section && Array.isArray(section.items) ? section.items : []).filter((it) => it && it.id);
        const list = items.filter((it) => !q || (`${it.name} ${it.id}`).toLowerCase().includes(q.toLowerCase())).map((it) => html`
          <button key=${it.id} type="button" class="admintools__row" disabled=${!!busy} title=${it.id}
            onClick=${() => send(cur.cmd, cur.cmd === 'echoWord' ? { ids: [it.id] } : cur.cmd === 'echoRune' ? { id: it.id } : { id: it.id }, it.name)}>
            <span class="admintools__name">${it.name}</span>
            <span class="admintools__tier">${it.tag || ''}</span>
          </button>`);
        return html`
          <div class="admintools__tabs admintools__tabs--wide">
            ${KINDS.map((k) => html`<button key=${k.id} type="button"
              class=${`admintools__tab${echoKind === k.id ? ' is-on' : ''}`}
              onClick=${() => setEchoKind(k.id)}>${k.name}</button>`)}
          </div>
          ${cur.cmd === 'echoCrystal' ? html`
            <p class="admintools__note">${t('设置 / 增减全队共享的深渊结晶（用于深渊工坊）。')}</p>
            <label class="admintools__field">${t('数量')}
              <input value=${echoNum} onInput=${(e) => setEchoNum(e.target.value)} inputmode="numeric" />
            </label>
            <div class="admintools__row3">
              <button type="button" disabled=${!!busy} onClick=${() => send('echoCrystal', { delta: Number(echoNum) || 1 }, `结晶 +${echoNum}`)}>${t('增加')}</button>
              <button type="button" disabled=${!!busy} onClick=${() => send('echoCrystal', { value: Number(echoNum) || 0 }, `结晶=${echoNum}`)}>${t('设为')}</button>
              <button type="button" disabled=${!!busy} onClick=${() => send('echoCrystal', { clear: true }, t('结晶清零'))}>${t('清零')}</button>
            </div>`
          : cur.cmd === 'echoPanel' ? html`
            <p class="admintools__note">${t('强制打开一个深层试炼投票面板（需要当前没有别的决策面板开着）。')}</p>
            <div class="admintools__row3">
              ${[['choice', '深渊抉择'], ['contract', '悬赏合同'], ['workshop', '深渊工坊'], ['fuse', '祝福融合']].map(([k, label]) => html`
                <button type="button" key=${k} disabled=${!!busy}
                  onClick=${() => send('echoPanel', { kind: k }, `${t('打开面板')}：${label}`)}>${label}</button>`)}
            </div>`
          : html`
            ${cur.cmd === 'echoAltar' ? html`<p class="admintools__note">${t('免费发给选中玩家，不受上架与限购限制。生命 / 刷新 / 部署位 / 取钱等个人商品用选中的玩家；强化、祝福类作用于全队。')}</p>`
              : cur.cmd === 'echoRune' ? html`<p class="admintools__note">${t('点击符文即放到部署区中心 (10, 6)，可在对局里手动调整；作用于当前层。')}</p>`
                : null}
            <div class="admintools__funds">
              <button type="button" disabled=${!!busy} onClick=${() => send(cur.cmd, { clear: true }, `${cur.name}：全部清除`)}>${t('全部清除')}</button>
            </div>
            <input class="admintools__search" value=${q} onInput=${(e) => setQ(e.target.value)}
              placeholder=${t('搜索…')} aria-label=${t('搜索')} />
            <div class="admintools__list">
              ${list.length ? list
                : html`<div class="admintools__empty">${codex ? t('没有匹配的条目') : t('正在载入深渊图鉴…')}</div>`}
            </div>`}`;
      })()

      // 阶段控制
      : tab === 'phase' ? html`
        <div class="admintools__row3">
          <button type="button" disabled=${!!busy} onClick=${() => send('phase', { name: 'advance' }, t('继续被暂停的阶段'))}>${t('继续阶段')}</button>
          <button type="button" disabled=${!!busy} onClick=${() => send('phase', { name: 'battleCheck' }, t('结束策略选择'))}>${t('结束策略选择')}</button>
          <button type="button" disabled=${!!busy} onClick=${() => send('phase', { name: 'prep' }, t('进入休整'))}>${t('进入休整')}</button>
          <button type="button" disabled=${!!busy} onClick=${() => send('phase', { name: 'sp' }, t('进入机变'))}>${t('进入机变')}</button>
          <button type="button" disabled=${!!busy} onClick=${() => send('phase', { name: 'combat' }, t('开始作战'))}>${t('开始作战')}</button>
        </div>
        <div class="admintools__row3">
          <button type="button" disabled=${!!busy} onClick=${() => send('timers', { on: false }, t('关闭计时'))}>${t('关闭计时')}</button>
          <button type="button" disabled=${!!busy} onClick=${() => send('timers', { on: true }, t('开启计时'))}>${t('开启计时')}</button>
        </div>`

      // 下一轮商店：按槽位选干员/装备（避免手输未知 id）
      : tab === 'shop' ? (() => {
        const pick = shopPicks[shopSlot] || shopNeed[shopSlot] && { kind: shopNeed[shopSlot], id: '' } || { kind: 'chess', id: '' };
        const wantKind = (shopNeed[shopSlot] || 'chess');
        const source = wantKind === 'chess' ? (data.get('chess') || {}) : (data.get('items') || {});
        const rows = Object.entries(source).filter(([k, v]) => {
          if (!v || typeof v !== 'object' || k === 'name' || k === 'displayName') return false;
          if (wantKind === 'chess') {
            if (!k.startsWith('chess_char_')) return false;
            if (v.isDiy && !v.diyFor) return false;
          }
          return true;
        }).filter(([k, rec]) => !q || (k + ' ' + nameOf(rec, k)).toLowerCase().includes(q.toLowerCase()));
        const shownRows = q ? rows.slice(0, 120) : rows.slice(0, 120);
        const ready = shopPicks.length === shopNeed.length && shopPicks.every((s, i) => s && s.kind === shopNeed[i] && typeof s.id === 'string' && s.id);
        const setPick = (id) => {
          setShopPicks((prev) => {
            const next = shopNeed.map((kind, i) => (prev[i] && prev[i].kind === kind ? prev[i] : { kind, id: '' }));
            next[shopSlot] = { kind: wantKind, id };
            return next;
          });
          // 选完自动跳到下一个空槽位
          const nextEmpty = shopNeed.findIndex((_, i) => i !== shopSlot && !(shopPicks[i] && shopPicks[i].id));
          if (nextEmpty >= 0) setShopSlot(nextEmpty);
        };
        return html`
          <p class="admintools__note">${t('为目标玩家设置下一次刷新后的商店内容。先点槽位，再从下方列表选择；不需要手输 id。')}</p>
          <p class="admintools__note" style="margin-top:-2px;">${t('目标')}: ${targetPlayer ? (targetPlayer.name || targetPlayer.playerId) : (boardTarget || t('未选择'))} · ${t('调度中心等级')} ${shopLevelNow} · ${t('槽位')} ${shopSpec.chess}${t('干员')}/${shopSpec.item}${t('装备')}</p>
          <div class="admintools__row3" style="flex-wrap:wrap;gap:6px;">
            ${shopNeed.map((kind, i) => {
              const cur = shopPicks[i];
              const rec = cur && cur.id ? data.lookup(kind === 'chess' ? 'chess' : 'items', cur.id) : null;
              const label = cur && cur.id ? nameOf(rec, cur.id) : (kind === 'chess' ? t('干员') : t('装备'));
              return html`<button key=${i} type="button" class=${`admintools__row${shopSlot === i ? ' is-on' : ''}`} style="width:auto;min-width:88px;max-width:100%;"
                onClick=${() => setShopSlot(i)} title=${cur && cur.id ? cur.id : ''}>
                <span class="admintools__name">${i + 1}. ${label}</span>
                <span class="admintools__tier">${kind === 'chess' ? t('干员') : t('装备')}</span>
              </button>`;
            })}
          </div>
          <div class="admintools__row3">
            <button type="button" disabled=${!!busy} onClick=${() => setShopPicks(shopNeed.map((kind) => ({ kind, id: '' })))}>${t('清空')}</button>
            <button type="button" disabled=${!!busy || !ready}
              onClick=${() => send('shop', { slots: shopNeed.map((kind, i) => ({ kind, id: shopPicks[i].id })) }, t('设置下一轮商店'))}>${t('设置')}</button>
          </div>
          <p class="admintools__note">${t('当前槽位')}: #${shopSlot + 1} ${wantKind === 'chess' ? t('干员') : t('装备')}${(shopPicks[shopSlot] && shopPicks[shopSlot].id) ? ` · ${shopPicks[shopSlot].id}` : ''}</p>
          <input class="admintools__search" value=${q} onInput=${(e) => setQ(e.target.value)} placeholder=${t('搜索名称或 id…')} aria-label=${t('搜索')} />
          <div class="admintools__list">
            ${shownRows.length ? shownRows.map(([key, rec]) => html`<button key=${key} type="button" class="admintools__row"
              disabled=${!!busy} title=${key} onClick=${() => setPick(key)}>
              <span class="admintools__name">${nameOf(rec, key)}</span>
              <span class="admintools__tier">${key}</span>
            </button>`) : html`<div class="admintools__empty">${t('没有匹配的条目')}</div>`}
          </div>`;
      })()

      // 机变：显示当前可选项并按序号/点击选择
      : tab === 'choice' ? (() => {
        const sp = pubSp && Array.isArray(pubSp.cards) ? pubSp : null;
        const personal = (!sp && myPersonalChoice && Array.isArray(myPersonalChoice.cards)) ? myPersonalChoice : null;
        const cards = sp ? sp.cards : (personal ? personal.cards : []);
        const title = sp ? (sp.name || t('机变')) : (personal ? t('个人抉择') : t('机变'));
        const turnPid = sp ? (typeof sp.turn === 'string' ? sp.turn : null) : (personal ? (myId || null) : null);
        const turnName = turnPid ? ((pubPlayers.find((p) => p && p.playerId === turnPid) || {}).name || turnPid) : '';
        const canPickPersonal = !!personal && !!personal.id && (boardTarget || myId) && (boardTarget || myId) === myId;
        return html`
          <p class="admintools__note">${sp ? t('当前机变选项（点击即可选择）') : personal ? t('当前个人抉择（教鞭等）。管理员代选仅支持对自己生效，且需要 choiceId。') : t('当前没有可用的机变/个人抉择。若有进行中的机变，可在下方按序号选择（0 起）。')}</p>
          ${sp || personal ? html`<p class="admintools__note" style="margin-top:-2px;">${title}${turnName ? ` · ${t('当前轮到')} ${turnName}` : ''}${personal && personal.id ? ` · choiceId: ${personal.id}` : ''}</p>` : null}
          ${cards.length ? html`<div class="admintools__list">
            ${cards.map((c, idx) => {
              const taken = c && (c.takenBy || c.soldOut);
              const rec = c && c.id ? (data.lookup('items', c.id) || data.lookup('chess', c.id) || data.lookup('enemies', c.id) || null) : null;
              const label = (c && (c.name || (rec && (data.localeName?.(rec.name || rec.displayName) || rec.name)))) || (c && c.id) || `#${idx}`;
              const desc = (c && (c.desc || c.description)) || (rec && (rec.desc || rec.description)) || '';
              return html`<button key=${idx} type="button" class="admintools__row" disabled=${!!busy || !!taken || (personal && !canPickPersonal)}
                title=${c && c.id ? c.id : ''}
                onClick=${() => personal
                  ? send('choice', { idx, choiceId: personal.id }, `${t('机变')} ${label}`)
                  : send('choice', { idx }, `${t('机变')} ${label}`)}>
                <span class="admintools__name">#${idx} ${label}</span>
                <span class="admintools__tier">${taken ? t('已选') : (c && c.id ? c.id : '')}</span>
              </button>`;
            })}
          </div>` : null}
          <label class="admintools__field">${t('序号（0 起）')}
            <input value=${num2} onInput=${(e) => setNum2(e.target.value)} inputmode="numeric" />
          </label>
          <div class="admintools__row3">
            <button type="button" disabled=${!!busy}
              onClick=${() => {
                const idx = Number(num2) || 0;
                if (personal && personal.id) return send('choice', { idx, choiceId: personal.id }, `${t('机变')} #${idx}`);
                return send('choice', { idx }, `${t('机变')} #${idx}`);
              }}>${t('按序号选择')}</button>
          </div>`;
      })()

      // 召唤物（★ 2026-11-18 维护者：以前要手填干员 uid 和召唤物 id，没人记得住）：
      //   改成两级列表 —— 先选场上干员（名字 + uid 直接给你），再列这个干员**能放**的召唤物。
      //   发出去的组合必然合法：与 testCommands._testToken 校验的两条完全一致
      //   （ownerUid 是场上 chess，tokenId 在该干员的 placeableTokens 里）。
      : tab === 'token' ? html`
        <p class="admintools__note">${t('先选场上干员，再点它能放的召唤物，每个发 1 个。')}</p>
        <div class="admintools__row3">
          <input class="admintools__search" value=${q} onInput=${(e) => setQ(e.target.value)}
            placeholder=${t('搜索干员…')} aria-label=${t('搜索')} />
        </div>
        <div class="admintools__list">
          ${boardChess.length ? boardChess.filter((p) => {
            if (!q) return true;
            const nm = data.localeName?.(data.lookup('chess', p.id)?.name || '') || (data.lookup('chess', p.id)?.name || '');
            return (`${nm} ${p.id} ${p.uid}`).toLowerCase().includes(q.toLowerCase());
          }).map((p) => {
            const rec = data.lookup('chess', p.id) || {};
            const nm = data.localeName?.(rec.name || rec.displayName) || rec.name || p.id;
            const on = tokenOwner === p.uid;
            return html`<button key=${p.uid} type="button"
              class=${`admintools__row${on ? ' is-on' : ''}`} title=${`${p.id} · uid ${p.uid}`}
              onClick=${() => setTokenOwner(on ? null : p.uid)}>
              <span class="admintools__name">${nm}</span>
              <span class="admintools__tier">uid ${p.uid}</span>
            </button>`;
          }) : html`<div class="admintools__empty">${t('场上没有干员（要在作战/休整阶段）')}</div>`}
        </div>
        ${tokenOwner != null ? html`
          <div class="admintools__list">
            ${tokensOfOwner.length ? tokensOfOwner.map((tk) => html`<button key=${tk.tokenId} type="button"
              class="admintools__row" disabled=${!!busy} title=${tk.tokenId}
              onClick=${() => send('token', { id: tk.tokenId, ownerUid: tokenOwner }, tk.name)}>
              <span class="admintools__name">${tk.name}</span>
              <span class="admintools__tier">${tk.tokenId}</span>
            </button>`) : html`<div class="admintools__empty">${t('这个干员没有可放置的召唤物')}</div>`}
          </div>` : null}`
      : null
    }

    ${log.length ? html`<div class="admintools__status">
      <div class=${`admintools__latest${log[0].ok ? ' is-ok' : ' is-bad'}`} title=${log[0].text} role="status" aria-live="polite">${log[0].text}</div>
      <button type="button" class="admintools__mini" aria-expanded=${logOpen ? 'true' : 'false'}
        onClick=${() => setLogOpen((v) => !v)}>${logOpen ? t('收起') : t('日志')} (${log.length})</button>
      ${logOpen ? html`<ul class="admintools__log" role="log">
        ${log.map((e, i) => html`<li key=${i} class=${e.ok ? 'is-ok' : 'is-bad'}>${e.text}</li>`)}
      </ul>` : null}
    </div>` : null}
  </div>`;
}
