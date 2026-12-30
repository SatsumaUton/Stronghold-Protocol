// 本局信息 dialog under the top bar (opened by the left 🔍, official btn_check_player / autochess_hud_player_info_dialog,
// research 09 §2.1) with two tabs:
//   本局信息 — own strategy, stage, greyed bonds with banned-member counts and the banned operator list (default) —
//              the same bonds, states and banned operators (by tier) as the briefing and the strategy draft's 本局信息
//              dialog: ui/matchInfo.js matchInfoModel, drawn here as compact chips and avatars;
//   敌方情报 — the secondary enemy list: m.private.nextEnemies (icons, names, counts, tags, 特训 faction tags) + this
//              match's factions and the enemy leader on boss rounds. The primary enemy preview is the pen on the board
//              (the right 🔍▶▶ pans the camera there; tapping an enemy in the pen opens its detail card) — research 09 §6.2.

import { useState } from '../../vendor/hooks.module.v2.js';
import { html, Icon, Tabs } from './components.js';
import { Img, UnitThumb, BondGlyph, BandIcon, RichText, GIcon } from './gameComponents.js';
import { groupEnemies, factionTypes, briefingBondTip, fmtNum } from './gameLogic.js';
import { enemyRecord } from './enemyRecords.js';
import { matchInfoModel, DiyBannedLine } from './matchInfo.js';
import { factionIconUrl } from './assetUrls.js';
import { data } from '../data.js';
import { useStore } from '../store.js';
import { actions } from './gameActions.js';
import { echoBuffChips } from './echoBuffs.js';
// 「深渊祭坛」（16 层起随机开放）：以前这块组件定义了却从没挂到界面上，玩家一直没见过祭坛
import { EchoAltar } from './echoStatus.js';
import { EchoLateInfo } from './echoLate.js';
import { t, tName, tParts, N_ } from '../../../shared/i18n.js';
import { StrategyProgress } from './strategyProgress.js';
import { effectDesc } from './effectsList.js';

const cx = (...p) => p.flat().filter(Boolean).join(' ');
const TAG = { boss: N_('领袖'), bounty: N_('悬赏'), escort: N_('护卫') };

function FactionChips({ types }) {
  const f = data.get('factions')?.types || {};
  const m = data.get('assets');
  return html`<div class="fchips">${types.map((t) => html`<span key=${t} class="fchip" title=${f[t]?.desc || ''}>
    <${Img} src=${factionIconUrl(m, f[t]?.icon)} class="fchip__icon" /><span>${f[t]?.name || t}</span></span>`)}</div>`;
}

/**
 * 「深渊回响」深潜的备战情报：原版这里是逐只敌人的列表（图标 + 名字 + 数量）。
 * 深潜的敌人是随机组合出来的，服务端在备战阶段**只发聚合情报**（views.js nextEnemiesFor 整段掐掉），
 * 所以把同一块位置换成我们自己的两项 —— **只有威胁值与是否精英**（维护者 2026-11-03 明确）：
 * 不告诉玩家敌人总数、也不告诉空中数量。明细全部留到开战。
 * 第三行「下次节点」是纯日程信息（R20 / R25 / R30… 的强化领袖返场还有几回合），不泄露任何敌人构成。
 * 它的用处是**干员与爆发节奏**（留谁不卖、什么时候交一次性道具），不是攒钱 —— 原版规则不允许留资金。
 */
/**
 * 「深渊回响」深潜的**附加**情报块：原版四项（回合数+总数 / 阵营 chips / 逐只列表 / boss 领袖块）
 * 全部照旧保留在下面，这一块只是额外补上原版没有的三项：威胁值 / 是否精英 / 下次节点，
 * 以及本回合挂在敌人身上的侵蚀词条。
 */
function EchoIntel({ echo }) {
  const i = echo.intel;
  // 本回合敌人身上挂着的侵蚀词条（复用 echoBuffs 的圆片描述，已被 test/ui/echo-buffs.test.js 覆盖）
  // 词条圆片已挪到「深渊回响」页（维护者 2026-11-04：敌方情报里不要再重复一遍）
  const wordChips = [];
  return html`<div class="edrawer__intel">
    <div class="edrawer__sum">
      <span>${tParts('深潜第 {d} 回合 · 威胁值 {threat}', {
        d: html`<b class="num">${echo.depth ?? '-'}</b>`,
        threat: html`<b class="num t-orange">${i.threat}</b>`,
        count: i.threat,
      })}</span>
    </div>
    <div class="elist">
      <div class="erow">
        <span class="erow__text"><b class="erow__name">${t('威胁值')}</b>
          <span class="erow__tags"><span class="etag">${t('强度指标，随深度增长')}</span></span></span>
        <b class="erow__count num">${i.threat}</b>
      </div>
      <div class="erow">
        <span class="erow__text"><b class="erow__name">${t('精英')}</b>
          <span class="erow__tags"><span class=${cx('etag', i.elite && 'etag--elite')}>${i.elite ? t('有') : t('无')}</span></span></span>
      </div>
      <div class="erow">
        <span class="erow__text"><b class="erow__name">${t('下次节点')}</b>
          <span class="erow__tags"><span class="etag">${t('R{r} · 强化领袖返场', { r: i.nextNodeRound })}</span></span></span>
        <b class="erow__count num">${i.nextNodeIn > 0 ? t('{n} 回合', { n: i.nextNodeIn }) : t('本回合')}</b>
      </div>
    </div>
    ${wordChips.length ? html`<div class="echochips" aria-label=${t('本回合侵蚀词条')}>
      ${wordChips.map((c) => html`<span key=${c.key} class=${`etag ecochip ecochip--${c.tone}`} title=${c.title}>
        <b class="ecochip__glyph">${c.glyph}</b>${c.label}</span>`)}
    </div>` : null}
    <p class="edrawer__empty"><${GIcon} name="target" />${t('深潜中敌人由威胁预算随机组合，阵容逐回合变化')}</p>
  </div>`;
}

function EnemiesTab({ pub, priv, onEnemy }) {
  // 「深渊回响」：**深潜回合**只给情报（威胁值 / 精英 / 下次节点），不列具体怪 ——
  // 敌人是按威胁预算随机组合的，提前列出来等于把随机的意义抹掉了。
  // R1~15 是原版开局，照旧显示完整列表（维护者 2026-11-03）。
  const echo = pub?.echo;
  const inDive = !!(echo && echo.diveStart && Number(pub?.round) >= Number(echo.diveStart));
  // 敌人记录走统一查找：跨版本敌人（act1autochess:enemy_…）本房数据表里没有，
  // 服务端随快照带了记录过来（维护者 2026-11-05）
  const rows = groupEnemies(priv?.nextEnemies, (k) => enemyRecord(k));
  const types = factionTypes(pub?.factions);
  const f = data.get('factions')?.types || {};
  const total = rows.reduce((s, r) => s + r.count, 0);
  // 深潜的普通回合不显示固定领袖块（敌人是随机组合的）；但 **boss 关**要显示：
  // 14 层 / 15 层隐藏核心 / 25·35·45 返场（维护者 2026-11-05：15 层的 boss 在准备阶段看不到了）。
  const bossId = inDive ? (echo && echo.bossRound ? echo.bossId : null) : pub?.bossId;
  // 深潜的领袖块：以准备阶段真正会出场的那只（nextEnemies 的 boss 条目）为准，避免旧存档 / 数据版本不一致时
  // 「情报里显示一只、场上刷另一只」；查不到 leader 时再退回 echo.bossId / pub.bossId。
  const leaderKey = inDive && Array.isArray(priv?.nextEnemies)
    ? (priv.nextEnemies.find((e) => e && e.boss)?.enemyKey || null) : null;
  const leaderBoss = leaderKey
    ? ((data.list('bosses') || []).find((b) => b && b.enemyKey === leaderKey) || null) : null;
  const boss = (inDive && echo?.deepecho === true && leaderBoss)
    || (bossId ? data.lookup('bosses', bossId) : null);
  return html`<div class="edrawer__body">
    ${echo && echo.intel ? html`<${EchoIntel} echo=${echo} />` : null}
    ${echo && !echo.intel && echo.schedule ? html`<div class="edrawer__intel">
      <div class="edrawer__sum"><span>${t('深潜第 {d} 回合 · 威胁值 {threat}', { d: html`<b class="num">${echo.depth ?? '-'}</b>`, threat: html`<b class="num t-orange">—</b>`, count: 0 })}</span></div>
      <div class="erow"><span class="erow__text"><b class="erow__name">${t('精英')}</b>
        <span class="erow__tags"><span class="etag">—</span></span></span></div>
      <div class="erow"><span class="erow__text"><b class="erow__name">${t('下次节点')}</b>
        <span class="erow__tags"><span class="etag">${t('R{r} · 强化领袖返场', { r: echo.schedule.nextNodeRound })}</span></span></span>
        <b class="erow__count num">${echo.schedule.nextNodeIn > 0 ? t('{n} 回合', { n: echo.schedule.nextNodeIn }) : t('本回合')}</b></div>
      <p class="edrawer__empty">${t('本回合是领袖返场 / 情报被诅咒遮蔽，具体阵容开战时揭晓')}</p>
    </div>` : null}
    ${inDive ? null : html`<div class="edrawer__sum">
      <span>${tParts('第 {r} 回合 · 即将迎击 {n} 名敌人', { r: html`<b class="num">${pub?.round ?? '-'}</b>`, n: html`<b class="num t-orange">${total}</b>`, count: total })}</span>
      ${types.length ? html`<${FactionChips} types=${types} />` : null}
    </div>`}
    ${inDive ? null : (rows.length ? html`<div class="elist">
      ${rows.map((r) => html`<button key=${`${r.enemyKey}|${r.tag}`} type="button" class=${cx('erow', r.tag && `erow--${r.tag}`, `erow--${r.rank.toLowerCase()}`)}
          onClick=${() => onEnemy(r.enemyKey, r.count)}>
        <${UnitThumb} kind="enemy" id=${r.enemyKey} rec=${enemyRecord(r.enemyKey)} size="md" />
        <span class="erow__text">
          <b class="erow__name">${r.name}</b>
          <span class="erow__tags">
            ${r.tag ? html`<span class=${`etag etag--${r.tag}`}>${t(TAG[r.tag] || r.tag)}</span>` : null}
            ${r.rank === 'ELITE' ? html`<span class="etag etag--elite">${t('精英')}</span>` : null}
            ${r.fly ? html`<span class="etag etag--fly">${t('空中')}</span>` : null}
            ${r.acTypes.map((ty) => html`<span key=${ty} class="etag etag--faction">${(f[ty]?.name || ty).replace(t('特训敌人·'), '')}</span>`)}
          </span>
        </span>
        <b class="erow__count num">×${r.count}</b>
      </button>`)}
    </div>` : html`<p class="edrawer__empty"><${GIcon} name="target" />${t('暂无敌方情报')}</p>`)}
    ${boss ? html`<div class="eboss">
      <${UnitThumb} kind="enemy" id=${boss.enemyKey} rec=${enemyRecord(boss.enemyKey)} size="md" />
      <div><span class="sw-sec__name"><i>[</i> ${t('ENEMY LEADER // 敌方领袖')} <i>]</i></span><b>${boss.name}</b>
        <span class="t-lo">${t('第 {r} 回合 · 最终攻势', { r: inDive ? (pub?.round ?? 0) : (data.get('config')?.modes?.[pub.modeId]?.bossRound ?? pub.lastRound ?? 14) })}</span></div>
    </div>` : null}
  </div>`;
}

function InfoTab({ pub, priv, onChess, onBond, bandId = null, bandOwner = null, effects = null }) {
  const model = matchInfoModel(pub, {
    bonds: data.list('bonds'), chess: (id) => data.lookup('chess', id), mode: data.get('config')?.modes?.[pub?.modeId],
    // the own 自选 pieces this match leaves out of the shop (m.private.diyBanned) — not while scouting a teammate
    priv: bandOwner ? null : priv, diyData: { chess: data.get('chess'), backups: data.get('backups') },
  });
  const { bonds, banned, perBond, stateOf } = model;
  const disabled = new Set(bonds.filter((b) => stateOf(b.bondId)).map((b) => b.bondId));
  // While watching a teammate's prep board or combat, the drawer shows their strategy and captured progress.
  const command = effects?.find(e => e.command === true);
  const strategyId = command?.descRef?.bandId || bandId || priv?.bandId;
  const band = strategyId ? data.lookup('bands', strategyId) : null;
  const bandEffect = command || (band && effects?.find(e => e.iconKind === 'band' && e.id === (band.effectId || band.bandId)));
  const stage = pub?.stageId ? data.lookup('stages', pub.stageId) : null;
  // only greyed bonds, most banned members first: a lit bond is never listed (perBond holds greyed bonds only; until
  // §37.396 a lit 规程 add-on whose members were banned through their cores came in with a red ring and a count)
  const withBans = bonds.filter((b) => disabled.has(b.bondId))
    .sort((a, b) => (perBond.get(b.bondId) || 0) - (perBond.get(a.bondId) || 0));
  return html`<div class="edrawer__body">
    ${band ? html`<div class="iband">
      <${BandIcon} bandId=${band.bandId} size="md" />
      <div><span class="sw-sec__name"><i>[</i> STRATEGY // ${bandOwner ? t('{bandOwner} 的策略', { bandOwner }) : t('我的策略')} <i>]</i></span><b>${band.name} <small class="t-lo">${command ? tName(command.name) : band.effectName}</small></b>
        <${RichText} text=${command ? effectDesc(command) : band.descRaw || band.desc} class="iband__desc" /><${StrategyProgress} effect=${bandEffect} /></div>
    </div>` : null}
    ${stage ? html`<p class="istage"><${Icon} name="rook" />${t('战场：')}<b>${stage.name || stage.id}</b></p>` : null}
    ${/* ★ 2026-12-22（维护者）：限伤数值只属于**深渊回响**——普通房 / 赛事房（官方限伤照旧生效）不显示任何数值。
          这里把 deepecho 写进判据：即使将来别的模式也带了 echo，这一行也不会漏到别的模式里。 */ null}
    ${pub?.echo?.deepecho === true && pub.echo.bossRound === true && Number.isFinite(Number(pub.echo.hitLimit)) ? html`<p class="istage echo-hitlimit" data-testid="echo-hit-limit"
      title=${Number(pub.echo.hitLimit) > 0 ? t('单次对领袖的伤害超过该值时，按该值结算（封顶），不会整次取消。') : ''}>
      <${Icon} name="shield" />${Number(pub.echo.hitLimit) > 0
        ? t('本回合限伤：{n}', { n: fmtNum(pub.echo.hitLimit) })
        : t('本回合限伤：关闭')}</p>` : null}
    <h4 class="ihead"><span class="sw-sec__name"><i>[</i> ${t('本局禁用干员情况')} <i>]</i></span> <small class="num">${banned.length}</small></h4>
    <div class=${cx('ibonds', model.regulation && 'ibonds--disc')}>
      ${withBans.length ? withBans.map((b) => {
        const bans = perBond.get(b.bondId) || 0;
        // [ASSUMED] 规程 draws these bonds as the briefing's grey discs. The chip hooks stay: .ibond, the unclassed name,
        // .ibond__ban, data-bond.
        return html`<button key=${b.bondId} type="button" class=${cx('ibond', model.regulation && 'ibond--disc', 'is-off')} data-bond=${b.bondId} onClick=${() => onBond(b.bondId)} title=${briefingBondTip(b.name, stateOf(b.bondId), bans, model.regulation && b.isCore)}>
          <${BondGlyph} bondId=${b.bondId} /><span>${b.name}</span>
          ${bans ? html`<span class="ibond__ban num" title=${t('该盟约中被禁用的干员数')}><${Icon} name="user" />${bans}</span>` : null}
        </button>`;
      }) : html`<span class="t-dim">${t('本局没有禁用盟约')}</span>`}
    </div>
    ${banned.length ? html`<div class="ibanned">${banned.map((id) => html`<button key=${id} type="button" class="ibanned__one" onClick=${() => onChess(id)}>
      <${UnitThumb} kind="chess" ownerId=${null} id=${id} size="sm" dim=${true} /></button>`)}</div>` : null}
    <${DiyBannedLine} model=${model} class="idiybanned" />
  </div>`;
}

/**
 * @param {{ tab:'enemies'|'info', onTab:(t:string)=>void, pub:any, priv:any, onClose:Function, onEnemy:(key:string, count:number)=>void, onChess:(id:string)=>void, onBond:(id:string)=>void,
 *   bandId?: string|null, bandOwner?: string|null, effects?: any[]|null }} props
 *   bandId / bandOwner: while watching a teammate's prep board or battle, the watched player's 策略 (m.public players[].bandId)
 *   replaces one's own in the 本局信息 tab (game.js scoutBandId; user playtest #2 item 2)
 */
export function EnemyDrawer({ tab, onTab, pub, priv, onClose, onEnemy, onChess, onBond, bandId = null, bandOwner = null, effects = bandOwner ? null : priv?.effects }) {
  const hasEcho = !!pub?.echo;
  const items = [
    { id: 'info', label: t('本局信息') },
    { id: 'enemies', label: t('敌方情报') },
    ...(hasEcho ? [{ id: 'bless', label: t('深渊回响') }] : []),
  ];
  return html`<div class="edrawer brackets" role="dialog" aria-label=${tab === 'info' ? t('本局信息') : tab === 'bless' ? t('深渊回响') : t('敌方情报')}>
    <div class="edrawer__top">
      <${Tabs} size="sm" value=${tab} onChange=${onTab} items=${items} />
      <button type="button" class="edrawer__close tapx" aria-label=${t('关闭')} onClick=${onClose}><${Icon} name="close" /></button>
    </div>
    ${tab === 'info' ? html`<${InfoTab} pub=${pub} priv=${priv} onChess=${onChess} onBond=${onBond} bandId=${bandId} bandOwner=${bandOwner} effects=${effects} />`
      : tab === 'bless' ? html`<${BlessTab} pub=${pub} priv=${priv} />`
        : html`<${EnemiesTab} pub=${pub} priv=${priv} onEnemy=${onEnemy} />`}
  </div>`;
}

/**
 * 「放弃深潜」的投票（维护者 2026-11-07 / 2026-11-08）。
 *
 * **发起入口**在左上角的「离开深潜」对话框（ui/matchChrome.js ExitModal，维护者 2026-11-07 晚：
 * 「放弃深潜的投票发起为什么不直接使用左上角退出界面里面的，而是你重新做了一个新的」）。
 *
 * **投票进行中的界面**是一个盖在整局上的浮层（screens/game/overlays.js GiveUpVoteOverlay，
 * 维护者 2026-11-08：「放弃深潜的投票你可以做个弹窗界面，不用放在放大镜中深渊回响按钮的最下面」）——
 * 投票一开自动出现，谁发起的、谁同意了、剩几秒都在上面，不用去翻放大镜。
 * 所以这个抽屉里**不再画投票块**（以前画在「已获祝福」最下面，发起之后抽屉没打开就什么都看不到）。
 */

/**
 * 「祝福」页：已获得的祝福 + 本回合侵蚀词条，**每条都带完整说明**（维护者 2026-11-04：
 * 原来的圆片只有缩写，玩家看不到效果）。
 */
function BlessTab({ pub, priv }) {
  const echo = pub?.echo;
  // 「盟约投影」每人各自选（维护者 2026-11-07）：它**不占祝福名额**，所以不在 echo.blessings 里，
  // 图鉴式的「已获祝福」列表以前因此完全看不到自己选的那条投影（玩家反馈）。
  // 这里把它作为列表末尾一行补进来（金色「盟约投影」角标），观战 / 前往查看时取屏幕上那位的。
  const myId = useStore((s) => s.me.playerId);
  const watchTarget = useStore((s) => s.ui?.watchTarget || null);
  const words = Array.isArray(echo?.words) ? echo.words : [];
  const bless = Array.isArray(echo?.blessings) ? echo.blessings : [];
  const projOf = (echo && echo.projections && typeof echo.projections === 'object') ? echo.projections[watchTarget || myId] : null;
  const proj = projOf && typeof projOf.id === 'string' ? projOf : null;
  // 反制祝福（一次性、不占名额）单独计数，别让它把 "/" 撑爆；
  // 一次性祝福（回血 / 资金…）与「护盾」也不占名额（维护者 2026-11-05）：列表照常显示，但不算进 n/3
  const normalBless = bless.filter((b) => !b.counter && !b.consumed && b.occupiesSlot !== false);
  const depth = Number(echo?.depth) || 0;
  const counters = Array.isArray(echo?.counters) ? echo.counters : [];
  const rows = proj ? [...bless, { id: `projection:${proj.id}`, name: proj.name, desc: proj.desc, projection: true }] : bless;
  // 2026-12-27：深渊回响内容变多，拆成子标签页，不再把祭坛 / 符文 / 工坊 / 交易所 / 祝福 / 词条全堆在一页
  const subItems = [
    ...(depth >= 16 ? [{ id: 'altar', label: t('祭坛') }, { id: 'late', label: t('深层探索') }] : []),
    { id: 'bless', label: t('祝福') },
    { id: 'info', label: t('词条与规则') },
  ];
  const [sub, setSub] = useState(() => (depth >= 16 ? 'altar' : 'bless'));
  return html`<div class="edrawer__body">
    <${Tabs} size="sm" value=${sub} onChange=${setSub} items=${subItems} class="echo-subtabs" />
    ${echo && sub === 'altar' ? html`<${EchoAltar} pub=${pub} />` : null}
    ${echo && sub === 'late' ? html`<${EchoLateInfo} pub=${pub} priv=${priv} />` : null}
    ${sub === 'bless' ? html`<div class="echo-subpane">
      ${counters.length ? html`<div class="echo-counters">
        <h4 class="ihead">${t('手上的反制')} <small class="num">${counters.length}</small></h4>
        <ul class="echo-list echo-list--counter">${counters.map((c) => html`<li key=${c.id}>
          <b>${c.name}</b>${Number(c.count) > 1 ? html`<em class="echo-rar is-common">${t('×{n}', { n: c.count })}</em>` : null}<span>${c.desc || ''}</span>
          ${c.canLiftBans && echo?.canLiftBans
            ? html`<button type="button" class="echo-counter__use" onClick=${() => actions.echoCounterUse()}>${t('提前结束排异/封锁')}</button>`
            : null}
        </li>`)}</ul>
      </div>` : null}
      <h4 class="ihead">${t('已获祝福')} <small class="num">${normalBless.length}/${Number(echo?.blessingMax) || 3}</small>
        <small class="t-dim">${t('深度 {n}', { n: depth })}</small></h4>
      ${rows.length ? html`<ul class="echo-list">${rows.map((b) => html`<li key=${b.id}>
        <b>${b.name}</b>${b.projection
          ? html`<em class="echo-rar is-projection" title=${t('盟约投影不占祝福名额，同一时间只有一条')}>${t('盟约投影')}</em>`
          : null}${b.rarityLabel ? html`<em class=${`echo-rar is-${b.rarity || 'common'}`}>${b.rarityLabel}</em>` : null}${b.oneShot ? html`<em class="echo-rar is-oneshot" title=${t('一次性：拿到时立刻结算，不挂在干员身上')}>${t('一次性')}</em>` : null}<span>${b.desc || ''}</span></li>`)}</ul>`
        : html`<p class="t-dim">${t('还没有获得祝福（深度 1、5、10、15… 各有一次三选一）')}</p>`}
    </div>` : null}
    ${sub === 'info' ? html`<div class="echo-subpane">
      ${echo?.wordsHidden === true ? null : html`<h4 class="ihead">${t('本回合侵蚀词条')} <small class="num">${words.length}</small></h4>
      ${words.length ? html`<ul class="echo-list echo-list--enemy">${words.map((w) => html`<li key=${w.id}>
        <b>${w.name}</b><span>${w.desc || ''}</span></li>`)}</ul>`
        : html`<p class="t-dim">${t('本回合没有词条')}</p>`}`}
      ${Array.isArray(echo?.rules) && echo.rules.length ? html`
        <h4 class="ihead">${t("\u56fa\u5b9a\u89c4\u5219")} <small class="num">${echo.rules.length}</small></h4>
        <ul class="echo-list echo-list--rule" data-testid="echo-fixed-rules">${echo.rules.map((c) => html`<li key=${c.id}>
          <b>${c.name}</b><span>${c.desc || ''}</span></li>`)}</ul>` : null}
      ${Array.isArray(echo?.curses) && echo.curses.length ? html`
        <h4 class="ihead">${t('诅咒')} <small class="num">${echo.curses.length}</small></h4>
        <ul class="echo-list echo-list--curse">${echo.curses.map((c) => html`<li key=${c.id}>
          <b>${c.name}</b>${c.rarityLabel ? html`<em class=${`echo-rar is-${c.rarity || 'common'}`}>${c.rarityLabel}</em>` : null}<span>${c.desc || ''}</span></li>`)}</ul>` : null}
    </div>` : null}
  </div>`;
}
