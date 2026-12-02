// ui/echoStatus.js — 「深渊回响」无尽模式的对局内状态条。
//
// 显示三样东西（都来自 m.public.echo，服务端已是唯一真源）：
//   * 深潜深度（第几个深潜回合）—— 这个模式的「分数」
//   * 当前生效的侵蚀词条（每 3 层叠一条；上限随深度：1–15=2 / 16–25=3 / 26–44=4，
//     45 层起 5 条，之后每 10 层 +1，12 条封顶）
//   * 已获得的祝福（每 5 层一次三选一，同类不叠加）
//
// 折叠状态只在本浏览器记，不发给服务器；不阻塞任何操作（pointer-events 由 .echo-status 自己控制）。
import { useEffect, useRef, useState } from '../../vendor/hooks.module.v2.js';
import { html, Icon, ICONS } from './components.js';
import { echoSigil } from './echoSigils.js';
import { echoBuffChips } from './echoBuffs.js';
import { actions } from './gameActions.js';
import { loadPref, savePref, useStore } from '../store.js';
import { t } from '../../../shared/i18n.js';

/**
 * 词条 / 祝福的圆片行：用「首字圆片」表达图标（与 BondDisc / sw-disc__txt 同一套兜底思路），
 * 悬浮 title 给全名与描述。不改美术资源，所以不会出现图标缺失。
 */
function BuffChips({ chips, side }) {
  const list = chips.filter((c) => c.side === side);
  if (!list.length) return html`<span class="etag">${t('无')}</span>`;
  return html`<span class="echochips">${list.map((c) => html`<span key=${c.key}
      class=${`etag ecochip ecochip--${c.tone}${c.consumed ? ' is-consumed' : ''}${c.left != null || c.temp ? ' is-timed' : ''}`} title=${c.title} aria-label=${c.title}>
      <b class="ecochip__glyph">${c.glyph}</b>${c.label}<${TempBadge} chip=${c} /></span>`)}</span>`;
}

/**
 * 紧凑图标行（维护者 2026-11-05）：不用点放大镜，HUD 上直接能看到「词条 / 祝福 / 诅咒」。
 * 只画首字圆片（不写名字），悬浮 title 给全名 + 效果；三组用不同前缀色区分。
 */
function CompactChips({ chips }) {
  const group = (side, cls) => {
    const list = chips.filter((c) => c.side === side);
    if (!list.length) return null;
    return html`<span class=${`echo-status__group ${cls}`}>${list.map((c) => html`<span key=${c.key}
        class=${`etag ecochip ecochip--${c.tone}${c.consumed ? ' is-consumed' : ''}${c.left != null || c.temp ? ' is-timed' : ''}`} title=${c.title} aria-label=${c.title}><${BuffSigil} chip=${c} /><${TempBadge} chip=${c} /></span>`)}</span>`;
  };
  const enemy = group('enemy', 'is-enemy');
  const ally = group('ally', 'is-ally');
  const curse = group('curse', 'is-curse');
  if (!enemy && !ally && !curse) return html`<span class="etag">${t('无')}</span>`;
  return html`<span class="echo-status__icons">${enemy}${ally}${curse}</span>`;
}

const ROUND_BADGE = '本';  // i18n-ignore: 角标字形

export function EchoStatus({ pub }) {
  // 默认折叠：深度已经顶替了 HUD 上的回合数字，这条只是「词条 / 祝福」的补充说明，
  // 展开后才占地方（维护者 2026-11-04：悬浮条挡住了 HUD 和按钮）。
  const [open, setOpen] = useState(false);  const echo = pub?.echo;
  // hook 必须在任何 return 之前（早期返回会让 hook 顺序变化）
  const myId = useStore((s) => s.me.playerId);
  // 观战 / 前往查看：圆片里的盟约投影按屏幕上那位取（与 HUD buff 栏同一口径）
  const watchTarget = useStore((s) => s.ui?.watchTarget || null);
  if (!echo) return null;
  const words = Array.isArray(echo.words) ? echo.words : [];
  const blessings = Array.isArray(echo.blessings) ? echo.blessings : [];
  const depth = echo.depth ?? 0;
  // 深潜之前（还没打完最后一个 boss）没有深度可报，状态条只在深潜里出现
  if (!(depth > 0)) return null;
  const chips = echoBuffChips(echo, watchTarget || myId);
  // 祭坛账户余额（维护者 2026-11-06）：钱存在祭坛里、跨回合不清空，玩家得随时看得见自己存了多少
  const bank = Number(echo.altarDonate && echo.altarDonate.bank && echo.altarDonate.bank[myId]) || 0;
  return html`<section class="brief-reroll echo-status" aria-label=${t('深渊回响状态')}>
    <div class="brief-reroll__text">
      <strong>${t('深渊回响 · 深度 {n}', { n: depth })}</strong>
      ${bank > 0 ? html`<span class="etag echo-bank-chip" data-testid="echo-altar-bank" title=${t('祭坛账户：{n} 资金', { n: bank })}>${t('祭坛账户：{n} 资金', { n: bank })}</span>` : null}
      ${echo.altar
        ? html`<span class="etag echo-altar-chip" data-testid="echo-altar-open">${t('祭坛开放 · 放大镜里献祭')}</span>`
        : depth < 16
          ? html`<span class="etag echo-altar-chip is-off" data-testid="echo-altar-locked">${t('祭坛 16 层起开放')}</span>`
          : html`<span class="etag echo-altar-chip is-off" data-testid="echo-altar-closed">${t('祭坛本回合未开放')}</span>`}
      ${open ? html`
        <span>${t('当前词条：')}<${BuffChips} chips=${chips} side="enemy" /></span>
        <span>${t('已获祝福：')}<${BuffChips} chips=${chips} side="ally" /></span>
        <span>${t('当前诅咒：')}<${BuffChips} chips=${chips} side="curse" /></span>
      ` : html`<${CompactChips} chips=${chips} />`}
    </div>
    <div class="brief-reroll__actions">
      <button type="button" class="btn btn--ghost btn--sm" onClick=${() => setOpen(!open)}>
        ${open ? t('收起') : t('展开')}
      </button>
    </div>
  </section>`;
}

/**
 * 「深渊祭坛」（16 层起，随机开放）：成型后的资金出口（维护者 2026-11-05）。
 *
 * ⚠ 这块以前叫 EchoInfoBlock，**从来没有被挂到界面上**（死代码）—— 玩家因此一直没见过祭坛
 * （维护者 2026-11-05 反馈「我好像没有见过这个深渊祭坛」）。现在拆成独立组件，
 * 挂在「本局信息 → 深渊回响」页的顶部。
 */
export function EchoAltar({ pub }) {
  const myId = useStore((s) => s.me.playerId);
  // 祭坛提示里要显示「你现在有多少资金」（维护者 2026-11-05）
  const myFunds = useStore((s) => Number(s.match?.private?.funds) || 0);
  const echo = pub?.echo;
  const a = echo && echo.altar;
  // 主动捐献（维护者 2026-11-06）：钱存进**祭坛账户**，跨回合不清空，买献祭时优先从这笔钱扣。
  // 祭坛没开放的回合也能存，所以服务端单独下发 `echo.altarDonate`（按 playerId 的一张表）。
  const dn = echo && echo.altarDonate;
  const bank = (a && a.donate && Number(a.donate.bank)) || (dn && dn.bank && Number(dn.bank[myId])) || 0;
  const donateBlock = (available) => {
    if (!available) return null;
    const can5 = myFunds >= 5;
    const can10 = myFunds >= 10;
    return html`
      <div class="erow echo-altar__row" data-testid="echo-altar-donate">
        <span class="erow__text"><b class="erow__name">${t('捐献 · 存钱')}</b>
          <span class="erow__tags"><span class="etag">${t('资金存进祭坛账户，跨回合不会清零；买献祭时优先从这笔钱扣')}</span></span></span>
        <span class="echo-altar__donate">
          <button type="button" class="btn btn--primary btn--sm" disabled=${!can5} onClick=${() => actions.echoAltar('donate5')}>${t('捐献 5')}</button>
          <button type="button" class="btn btn--secondary btn--sm" disabled=${!can10} onClick=${() => actions.echoAltar('donate10')}>${t('捐献 10')}</button>
        </span>
      </div>
      <p class="echo-infoblock__row t-dim">${t('祭坛账户：{n} 资金', { n: bank })}</p>`;
  };
  if (!a) {
    const d = Number(echo && echo.depth) || 0;
    if (!(d > 0)) return null;
    return html`<div class="echo-infoblock echo-altar is-closed" data-testid="echo-altar-closed-note">
      <h4 class="ihead">${t('深渊祭坛')}</h4>
      <p class="echo-infoblock__row t-dim">${d < 16
        ? t('第 {d} 层起开放：每 3 层必开一次，其余层随机。', { d: 16 })
        : t('本回合未开放：每 3 层必开一次，其余层随机。')}</p>
      ${donateBlock(dn)}
    </div>`;
  }
  const used = (a.used && a.used[myId]) || {};
  const bought = (a.bought && a.bought[myId]) || {};
  // 目标生命上限（维护者 2026-11-08）：服务端 m.public.echo.lpCap（99）。祭坛的「献祭 · 生命」与回血祝福
  // 共用这一个上限 —— 到了就买不了，按钮直接禁用并写「生命已满」，而不是让玩家点了才被退款。
  const lpCap = Math.max(1, Number(echo && echo.lpCap) || 99);
  const myRow = ((pub && pub.players) || []).find((p) => p && p.playerId === myId) || null;
  const myLp = Math.max(0, Number(myRow && myRow.lp) || 0);
  // 被淘汰的席位不能再买祭坛商品（服务端同样会拒）—— 维护者 2026-11-08：没达成条件的商品直接不能点
  const myAlive = !myRow || myRow.alive !== false;
  // 「献祭 · 永久」每 5 层开放一次（维护者 2026-11-07 恢复层数门），并且**整局只能买一次**。
  const permLayerOk = a.permanentLayerOk !== false;
  const permNext = Math.max(0, Number(a.permanentNextLayer) || 0);
  // 每件商品的文案（服务端只下发 id / 价格 / 限购范围，名字与说明留在这里走 t()）
  const GOOD_TEXT = {
    blessing: { name: t('献祭 · 祝福'), hint: t('抽一个一次性祝福（不占名额）') },
    buff: { name: t('献祭 · 强化'), hint: t('本回合全队 +6% 攻击 / +4% 攻速 / +5% 生命（可叠 2 层）') },
    life: { name: t('献祭 · 生命'), hint: t('+1 目标生命（上限 {n}）', { n: lpCap }) },
    refresh: { name: t('献祭 · 刷新'), hint: t('本回合 +2 次免费刷新') },
    word: { name: t('献祭 · 词条'), hint: t('本回合随机词条：攻击 +8% / 攻速 +6% / 生命 +8%') },
    counter: { name: t('献祭 · 反制'), hint: t('随机一张反制祝福（可提前结束「排异 / 封锁」）') },
    cash: { name: t('献祭 · 提现'), hint: t('把祭坛账户里的钱全部取回手头资金') },
    cleanse: { name: t('献祭 · 净化'), hint: t('移除 1 层诅咒（优先清稀有度最高的）') },
    purge: { name: t('献祭 · 涤罪'), hint: t('移除所有普通诅咒（稀有 / 传说保留）') },
    guard: { name: t('献祭 · 守护'), hint: t('本回合全队受到伤害 -6%') },
    haste: { name: t('献祭 · 疾行'), hint: t('本回合全队攻速 +8%') },
    might: { name: t('献祭 · 强攻'), hint: t('本回合全队攻击 +10%') },
    bulwark: { name: t('献祭 · 重甲'), hint: t('本回合全队防御 +80') },
    mend: { name: t('献祭 · 治愈'), hint: t('本回合全队每秒回复 40 生命') },
    permanent: {
      name: t('献祭 · 永久'),
      hint: permLayerOk
        ? t('本回合可买；+1 部署位，整局只能买一次，价格随深度上涨')
        : t('每 5 层开放一次；下一次可买：第 {n} 层', { n: permNext }),
    },
    slot: { name: t('献祭 · 扩容'), hint: t('祝福名额 +1（本局，全队共享），并立刻补一次抽取') },
    insight: { name: t('献祭 · 洞彻'), hint: t('全场敌人永久现形（占 1 个祝福名额）') },
    frost: { name: t('献祭 · 朔风'), hint: t('每 10 秒寒风使全场敌人寒冷（占 1 个祝福名额）') },
    titan: { name: t('献祭 · 阵列'), hint: t('全体干员阻挡数 +1（占 1 个祝福名额）') },
    pierce: { name: t('献祭 · 破甲'), hint: t('全体干员无视 80 点防御（占 1 个祝福名额）') },
  };
  // 本层上架的商品（服务端每次开启从 20 件里随机 5 件，抽签时已滤掉全队都用不了的货）；老服务端没有 goods 时退回原来的固定四项
  const goods = Array.isArray(a.goods) && a.goods.length ? a.goods
    : ['blessing', 'buff', 'life', 'permanent'].map((id) => ({ id, limit: (a.limits && a.limits[id]) || 1 }));
  const row = (g) => {
    const id = g.id;
    const txt = GOOD_TEXT[id] || { name: id, hint: '' };
    const scope = g.scope === 'match' ? 'match' : 'layer';
    const limit = Math.max(0, Number(g.limit != null ? g.limit : (a.limits && a.limits[id])) || 0);
    // 全队共享的商品（扩容）由服务端直接算好 used / left / capped，客户端照抄
    const usedN = g.used != null ? Math.max(0, Number(g.used) || 0)
      : scope === 'match' ? Math.max(0, Number(bought[id]) || 0) : Math.max(0, Number(used[id]) || 0);
    const left = g.left != null ? Math.max(0, Number(g.left) || 0) : Math.max(0, limit - usedN);
    // 价格由服务端按深度算好（「永久」每 5 层 +10，不封顶），客户端只负责展示
    const cost = Math.max(0, Number(a.costs && a.costs[id]) || 0);
    // 买得起才可点：祭坛账户 + 手上资金（服务端就是按这个顺序扣的），
    // 避免「账户显示 60、点 60 的东西却失败」这种错觉（维护者 2026-11-06 玩家反馈）
    const affordable = bank + myFunds >= cost;
    const layerOk = g.layerOk !== false;
    const capped = scope === 'match' && left <= 0;
    // 买了也没用的货（维护者 2026-11-08，玩家反馈「洞彻因为祝福栏已满买不了，扣钱又退款」）：
    // 服务端在 `goods[].blocked` 里给原因（blessing-full / no-curse / refresh-full / bank-empty /
    // buff-max / lp-full），这里直接把按钮禁掉并把原因写在按钮上 —— 不再让玩家点了才看到「未生效」。
    const BLOCKED_TEXT = {
      // 2026-11-09：名额满但**能换**的不再 blocked（买下之后弹舍弃面板），所以这条现在专指
      // 「已经持有同一条」或「名额满且没东西可弃」。
      'blessing-full': t('已持有或无可替换'),
      'no-curse': t('没有诅咒'),
      'refresh-full': t('刷新已满'),
      'bank-empty': t('账户没钱'),
      'buff-max': t('强化已满'),
      'lp-full': t('生命已满（{n}）', { n: lpCap }),
      'no-blessing': '—',
    };
    // 老服务端没有 blocked：生命那一项客户端自己也算得出来（兜底，行为与之前一致）
    const blocked = typeof g.blocked === 'string' && g.blocked
      ? g.blocked
      : (id === 'life' && myLp >= lpCap ? 'lp-full' : null);
    // 维护者 2026-11-08：**没达成条件的商品直接不能点**（防恶意利用）。服务端已经把这些都算进
    // `goods[].canBuy`（层数门 / 限购 / 没效果），这里以它为准，再叠上客户端自己的两个判断（钱够不够、
    // 席位还在不在），任何一条不满足都禁用，并保证按钮上一定写着原因。
    const canBuyServer = g.canBuy !== false;
    const disabled = !canBuyServer || !!blocked || !affordable || !myAlive;
    const label = !myAlive ? t('已被淘汰')
      : blocked ? (BLOCKED_TEXT[blocked] || t('现在买不了'))
        : capped ? t('本局已买过')
          : !layerOk ? t('第 {n} 层开放', { n: permNext })
            : left <= 0 ? t('已用完')
              : !affordable ? t('资金不足')
                : `${t('{n} 资金', { n: cost })}${t(' · 剩 {n}', { n: left })}`;
    return html`<div class=${`erow echo-altar__row${blocked || !myAlive ? ' is-blocked' : ''}`} data-testid=${`echo-altar-${id}`}>
      <span class="erow__text"><b class="erow__name">${txt.name}</b>
        <span class="erow__tags"><span class="etag">${txt.hint}</span>
          ${/* 维护者 2026-11-08：非永久（只在这一回合生效）的商品也要有明确标注 —— 以前只有整局唯一的
                那些写「整局 1 次」，按回合消耗的什么都没写，玩家以为买了就一直在 */ null}
          ${scope === 'match'
            ? html`<span class="etag echo-altar__scope">${t('整局 1 次')}</span>`
            : html`<span class="etag echo-altar__scope echo-altar__scope--round">${t('仅本回合')}</span>`}</span></span>
      <button type="button" class="btn btn--primary btn--sm" disabled=${disabled}
        onClick=${() => actions.echoAltar(id)}>${label}</button>
    </div>`;
  };
  return html`<div class="echo-infoblock echo-altar" data-testid="echo-altar">
    <h4 class="ihead">${t('深渊祭坛')} <small class="num">${t('第 {d} 层起开放', { d: 16 })}</small></h4>
    <p class="echo-infoblock__row echo-altar__hint">
      ${t('本回合商品每次开启都会随机更换；每次献祭都会从你的资金里扣除对应价格，不返还。')}
      <b class="num">${t('我的资金：{n}', { n: myFunds })}</b>
    </p>
    ${goods.map((g) => row(g))}
    ${donateBlock(dn)}
    ${a.stacks ? html`<p class="echo-infoblock__row t-dim">${t('本回合强化已叠 {n} 层', { n: a.stacks })}</p>` : null}
  </div>`;
}

/**
 * 一个 buff 的徽记：类别轮廓（仓库 ICONS 的 path）+ 由 id 哈希决定的 3 个点。
 * 同类别的两条 buff 轮廓一样、点阵不一样 —— 仓库只有 39 个图标而 buff 有 110+ 条，
 * 直接映射必然重复（截图里三个盾、三个皇冠），这是「每条都有独立图标」的可行做法。
 */
function BuffSigil({ chip }) {
  const sig = echoSigil(chip.raw || { id: chip.id }, chip.side);
  const ic = ICONS[sig.base];
  if (!ic) return null;
  const up = sig.dir === 'up';
  const arrows = [];
  for (let i = 0; i < sig.level; i++) {
    arrows.push(html`<polygon key=${i} class=${up ? 'sigil-arrow is-up' : 'sigil-arrow is-down'}
      points=${up ? '0,-3.2 3,2 -3,2' : '0,3.2 3,-2 -3,-2'} transform=${'translate(' + (12 + i * 5) + ', 20.5)'} />`);
  }
  return html`<svg class="ecochip__icon" viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true" focusable="false">
    <path d=${ic.d} fill-rule=${ic.eo ? 'evenodd' : undefined} />
    ${arrows}
  </svg>`;
}

/**
 * HUD 常驻的 buff 图标栏（维护者 2026-11-05）。
 *
 * 为什么单独一个组件：`EchoStatus` 那条浮在屏幕上的状态条 2026-11-04 已按维护者要求摘掉
 * （会挡 HUD 和按钮），把图标加进它等于没加 —— 玩家根本看不到。
 * 这里改成右下角一小条只读圆片：容器 pointer-events: none，不挡任何操作，悬停才有 title。
 */
export function EchoBuffBar({ pub }) {
  const echo = pub?.echo;
  // 「盟约投影」每人各自选（维护者 2026-11-07）：自己那条要从 projections[myId] 取，所以先拿 playerId。
  // 观战 / 前往查看时改取**屏幕上是哪位**的投影（`ui.watchTarget`，由 screens/game.js 发布）——
  // 否则观战别人的对局时，自己的金色投影圆片会一直挂着，而对方的那条永远不显示。
  const myId = useStore((s) => s.me.playerId);
  const watchTarget = useStore((s) => s.ui?.watchTarget || null);
  // 手机：点圆片弹出说明（桌面鼠标悬停有原生 title 气泡；触屏没有 hover，只能点）
  const [tip, setTip] = useState(null);
  // ★ 2026-11-30（维护者：手机上 buff 一多这一栏就拖得很长，要能收起来）：
  //   折叠状态记在本地（`sp.pref.echoBuffCollapsed`），刷新 / 换局都记得住，不发给服务器。
  //   收起后只剩一个「词条 / 祝福 N」的小按钮 —— 一条的高度，不再占屏幕。
  const [collapsed, setCollapsed] = useState(() => loadPref('echoBuffCollapsed', false) === true);
  const depth = Number(echo?.depth) || 0;
  /**
   * ★ 2026-12-01（维护者：「安卓手机中当有很多盟约时依然会挡住 BUFF 栏」）：
   * `top: 2.3rem` 是照**默认盟约栏**（`top: 1.36rem` + 下沿 `HUD_REM.bondStripBottom = 2.16rem`）算死的。
   * 可盟约栏的真实高度是内容决定的：
   *   · 盟约名换行 → `.bslot` 变高；
   *   · HUD 变体（联防守家 / 竖屏 5–20 人房）把盟约栏整体往下挪；
   *   · 观战别人的对局时前面还多一个「👁 名字」胶囊。
   * 任何一条命中，盟约栏的下沿就越过 2.3rem；而盟约栏的 `z-index: 5` 高于本栏的 2，
   * 于是**盟约把 buff 圆片整片压住**。写死几个 rem 兜不住这些组合，所以改成**运行时量**：
   * 读出 `.gm__bonds` 的真实下沿，把本栏排在它下面。
   * 量不到（没有盟约栏 / 栏被收起 / 不在游戏里）时清掉行内样式，退回 CSS 的默认值。
   */
  const barRef = useRef(null);
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    if (!(depth > 0)) return undefined;
    const el = barRef.current;
    if (!el) return undefined;
    const BONDS = '.gm__bonds';
    const GAP = 6;                                  // 与盟约栏留出的空隙（px）
    let frame = null;
    const sync = () => {
      frame = null;
      const mine = barRef.current;
      if (!mine) return;
      const bonds = document.querySelector(BONDS);
      if (!bonds) { mine.style.top = ''; return; }   // 没有盟约栏 → 用 CSS 默认值
      const r = bonds.getBoundingClientRect();
      // 收起 / 未渲染 / 被移出屏幕：高度为 0 时量不到有效下沿，同样退回默认
      if (!(r.height > 0) || !(r.bottom > 0)) { mine.style.top = ''; return; }
      mine.style.top = `${Math.round(r.bottom + GAP)}px`;
    };
    const schedule = () => { if (frame === null) frame = requestAnimationFrame(sync); };
    let ro = null;
    try {
      ro = new ResizeObserver(schedule);
      const bonds = document.querySelector(BONDS);
      if (bonds) ro.observe(bonds);
    } catch { /* 老浏览器没有 ResizeObserver：只靠窗口 resize / 首次同步 */ }
    window.addEventListener('resize', schedule);
    window.addEventListener('orientationchange', schedule);
    sync();
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      try { ro?.disconnect(); } catch { /* ignore */ }
      window.removeEventListener('resize', schedule);
      window.removeEventListener('orientationchange', schedule);
      const mine = barRef.current;
      if (mine) mine.style.top = '';
    };
  }, [depth]);
  if (!(depth > 0)) return null;
  const chips = echoBuffChips(echo, watchTarget || myId);
  if (!chips.length) return null;
  // 本回合新刷出的诅咒：排最前面 + 单独一条红色提示条（维护者 2026-11-05：
  // 要「明显标注」，玩家才知道这一层多了哪条诅咒、好及时去看它的效果）
  const rc = echo?.roundCurse && typeof echo.roundCurse.name === 'string' ? echo.roundCurse : null;
  const ordered = rc ? [...chips.filter((c) => c.roundCurse), ...chips.filter((c) => !c.roundCurse)] : chips;
  const toggle = (key, label, title) => setTip((cur) => (cur && cur.key === key ? null : { key, label, title }));
  const flip = () => setCollapsed((v) => { const next = !v; savePref('echoBuffCollapsed', next); return next; });
  return html`<div ref=${barRef} class=${`echo-buffbar${collapsed ? ' is-collapsed' : ''}`} data-testid="echo-buffbar"
    data-collapsed=${collapsed ? 'true' : 'false'} aria-label=${t('深渊回响：当前词条 / 祝福 / 诅咒')}>
    <button type="button" class="echo-buffbar__toggle" data-testid="echo-buffbar-toggle"
      aria-expanded=${!collapsed}
      title=${collapsed ? t('展开词条与祝福') : t('收起词条与祝福')}
      onClick=${(e) => { e.stopPropagation(); flip(); }}>
      <${Icon} name="chevronRight" class=${`echo-buffbar__chev${collapsed ? ' is-collapsed' : ''}`} />
      <span class="echo-buffbar__toggle-t">${collapsed
        ? t('词条与祝福 · {n}', { n: ordered.length })
        : t('收起')}</span>
    </button>
    ${collapsed ? null : html`<div class="echo-buffbar__scroll" data-testid="echo-buffbar-scroll">
    ${ordered.map((c) => html`<span key=${c.key} class=${`etag ecochip ecochip--${c.tone} is-${c.side}${c.consumed ? ' is-consumed' : ''}${c.left != null || c.temp ? ' is-timed' : ''}${c.roundCurse ? ' is-roundcurse' : ''}${c.projection ? ' is-projection' : ''}`}
      title=${c.title} aria-label=${c.title} role="button" tabindex="0"
      onClick=${() => toggle(c.key, c.label, c.title)}><${BuffSigil} chip=${c} /><${TempBadge} chip=${c} /></span>`)}
    </div>`}
    ${rc && !collapsed ? html`<div class="echo-buffbar__alert" data-testid="echo-round-curse"
      title=${rc.desc ? `${t('本回合诅咒')}：${rc.name} · ${rc.desc}` : `${t('本回合诅咒')}：${rc.name}`}
      onClick=${() => toggle('roundcurse', t('本回合诅咒'), rc.desc ? `${rc.name} · ${rc.desc}` : rc.name)}>
      <b>${t('本回合诅咒')}</b><span>${rc.name}</span>
    </div>` : null}
    ${tip && !collapsed ? html`<div class="echo-buffbar__tip" data-testid="echo-buff-tip" role="dialog" aria-label=${tip.label}
      onClick=${() => setTip(null)}>
      <b>${tip.label}</b><span>${tip.title}</span>
    </div>` : null}
  </div>`;
}

/**
 * buff 圆片右下角的时效角标（维护者 2026-11-05）：
 *   「本」= 只在本回合/本层生效（深潜补给的本层词条、本回合随机诅咒）
 *   「N」 = 还会持续 N 层（排异 / 封锁这类按层数到期的诅咒）
 * 没有时效的 buff 不画角标，保持原来的干净外观。
 */
function TempBadge({ chip }) {
  if (chip.left == null && !chip.temp) return null;
  const text = chip.left != null ? String(chip.left) : ROUND_BADGE;
  return html`<i class="ecochip__left" aria-hidden="true">${text}</i>`;
}
