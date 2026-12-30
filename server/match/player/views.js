// server/match/player/views.js — PlayerState methods: the views — pieceView, effectsView (the effects column: 策略 / 机变 /
// 悬赏 …) and m.private (privateView).
// Installed on PlayerState.prototype by server/match/PlayerState.js (a method container: never instantiated; `this` is
// the player state).

import { itemProgress } from '../itemProgress.js';
import { itemShowTags, garrisonShowTags } from '../showTags.js';
import { PHASE } from '../../../shared/constants.js';
import { boardOrder, pieceDir } from '../board.js';
import { bondList, offBondCounts } from '../bondsMeta.js';
import { bountyText, bountyCard } from '../choices.js';
import { bandProgressView } from '../bandProgress.js';
import { commandBondOverrides, commandView, commandDraftView } from '../bandCommands.js';
import { commandDisplayEffects } from '../../../shared/commandDisplay.js';

export class PlayerViews {
  /**
   * The appearance a summon wears (docs/SKINS.md): the outfit of the operator that owns it. A token record has no
   * charId, so `skinFor` alone cannot resolve it; the owner piece can (hand, temp or board).
   * @param {any} p a board / hand / temp piece
   * @returns {string|null}
   */
  tokenSkin(p) {
    if (!p || p.kind !== 'token' || p.ownerUid == null) return null;
    const owner = this.find(p.ownerUid)?.piece;
    if (!owner || owner.kind !== 'chess') return null;
    // Match battleInput: a 自选 owner wears its pick's outfit; otherwise resolve the effective body, stand-in included.
    const pick = this.diyPickOf(owner.id);
    return this.skinFor(this.gd.chess(owner.id), pick ? pick.charId : null);
  }

  pieceView(p, rc = null) {
    const rec = p.kind === 'item' ? this.gd.item(p.id) : p.kind === 'token' ? this.gd.token(p.id) : this.gd.chess(p.id);
    // 皮肤 (docs/SKINS.md): skinFor resolves the effective body, including stand-ins and 自选 picks, on every surface;
    // a summon wears its owner's outfit (tokenSkin).
    const skinId = p.kind === 'chess' ? this.skinFor(rec) : p.kind === 'token' ? this.tokenSkin(p) : null;
    const v = {
      uid: p.uid,
      kind: p.kind,
      id: p.id,
      golden: !!(rec && rec.isGolden),
      tier: rec && Number.isInteger(rec.tier) ? rec.tier : null,
      items: p.kind === 'chess' ? (p.items || []).map((it) => ({ uid: it.uid, id: it.id, ...this._itemProgressView(it) })) : [],
      ...(p.kind === 'item' ? this._itemProgressView(p) : {}),
      // the live numbers of the record's {showtag_value_N} texts (§37.201, showTags.js) — only 规程 records carry them
      ...(p.kind === 'chess' ? this._garrisonTagsView(p) : {}),
      count: p.kind === 'token' ? (p.count || 1) : 1,
      ownerUid: p.kind === 'token' ? p.ownerUid ?? null : null,
      // 皮肤: the prep board / hand / temp views carry it too, so a piece shows its appearance before it is deployed and
      // the deploy wheel's preview matches the model that will actually fight
      ...(skinId ? { skin: skinId } : {}),
      // Only an effect-resolved price. The table price stays on the chess record, so a default view omits this.
      ...(p.meta && typeof p.meta.sellPrice === 'number' && Number.isFinite(p.meta.sellPrice)
        ? { sellPrice: Math.max(0, Math.trunc(p.meta.sellPrice)) } : {}),
    };
    if (rc) { v.row = rc[0]; v.col = rc[1]; v.dir = pieceDir(p); }
    return v;
  }

  bandProgressView() {
    return bandProgressView(this);
  }

  effectsView() {
    const out = [];
    const band = this.bandId ? this.gd.band(this.bandId) : null;
    const legacyBand = () => ({ id: band.effectId || band.bandId, name: band.effectName || band.name, desc: band.desc || '', iconKind: 'band', iconId: band.iconId || band.bandId, ...this.bandProgressView() });
    if (band?.skills?.length) {
      const command = commandView(this);
      // Current command, then the replacement effects the battle uses, then a retained opening passive.
      // A chain that cannot be resolved keeps the single strategy row, so the column does not go blank.
      const rows = command && commandDisplayEffects({
        bands: this.gd.raw.bands,
        originalBandId: this.bandId,
        commandEffectId: command.effectId,
        effectOf: (id) => this.gd.effect(id),
        progress: this.bandProgressView(),
        commandType: command.type,
        bonds: this.gd.raw.bonds,
        bondStates: this.bondsView(),
        effectOverrides: commandBondOverrides(this),
      });
      if (rows?.length) out.push(...rows);
      else out.push(legacyBand());
    } else if (band) {
      out.push(legacyBand());
    }
    for (const e of this.effects) {
      if (e.hidden) continue;
      const v = { id: e.id, name: e.name || e.id, desc: e.desc || '', iconKind: e.iconKind || 'choice', iconId: e.iconId || e.id };
      if (e.counter != null) v.counter = e.counter;
      out.push(v);
    }
    for (const b of this.bounties) {
      // the battles the bounty's enemies still come for (an official multi-round card: every battle, no counter) and
      // the card's official rich text (blue "下场作战" / "两场作战", red "每场"; a multi-round card reads as long as it
      // lasts — choices.js bountyText, MULTI_ROUND_BOUNTY_BATTLES) — user playtest #6 item 4
      const left = b.roundsLeft >= 90 ? null : b.roundsLeft;
      const eff = b.card.effectId ? this.gd.effect(b.card.effectId) : null;
      out.push({
        id: b.id, name: b.card.name || '悬赏', desc: bountyText((eff && eff.descRaw) || b.card.desc || '', b.card), iconKind: 'choice', iconId: b.card.effectId || 'bounty', // i18n-ignore: a data-less card's fallback name
        counter: left, counterText: left == null ? '之后的每场作战' : `还剩 ${left} 场作战`, // i18n-ignore: older clients (ui/effectsList.js builds it from counter)
      });
    }
    return out;
  }

  /**
   * 挂机移出警告：下一回合备战结束仍没有实质操作就会被移出（参考版口径，维护者 2026-11-06 补齐移植）。
   * 与 `_checkIdle` 的判定同源：差一回合时给客户端一条常驻提示，而不是只弹一次几秒就消失的 toast。
   */
  afkWarned() {
    // 与 _checkIdle 同一个口径：深渊回响的生效回合数比普通房宽（Match._afkLimit）
    const limit = typeof this.m._afkLimit === 'function' ? this.m._afkLimit() : this.m.afkRemoveRounds;
    return limit > 1 && !this.isBot && !this.left && !this.botControlled && !this.afkActed && this.afkRounds >= limit - 1;
  }

  privateView() {
    const slots = this.shop.slots.map((s) => (s ? { kind: s.kind, id: s.id, price: this.priceOf(s), basePrice: s.basePrice, sold: !!s.sold, frozen: !!s.frozen } : null));    const offer = this.offers[0] || null;
    const free = this.shop.freeRefreshes > 0;
    const board = [];
    for (const { r, c, piece } of boardOrder(this.board)) board.push(this.pieceView(piece, [r, c]));
    // a boss round's prep: the partner's board on its half of the boss field (Match.bossMateView, item 51)
    const bossMate = typeof this.m.bossMateView === 'function' ? this.m.bossMateView(this) : null;
    const echoPanelOpen = this.m.echoVariant === 'deepecho'
      && typeof this.m._echoChoiceOpen === 'function' && this.m._echoChoiceOpen() === true;
    return {
      t: 'm.private',
      playerId: this.playerId,
      ...(Number.isInteger(this.aiTakeoverRound) ? { aiTakeoverRound: this.aiTakeoverRound } : {}),
      seat: this.seat,
      alive: this.alive,
      lp: this.lp,
      pendingDeath: this.pendingDeath === true,
      revived: this.revived === true,
      ...(this.revivalUnavailableReason ? { revivalUnavailableReason: this.revivalUnavailableReason } : {}),
      funds: this.funds,
      bandId: this.bandId,
      ...(this.command ? { command: commandView(this), commandDraft: commandDraftView(this) } : {}),
      ready: this.ready,
      echoPanelOpen,
      canReady: this.alive && !this.tempBlocksReady && !this.personalChoice && !this.commandDrafts.length
        && !echoPanelOpen && this.m.phase === PHASE.PREP,
      afkWarn: this.afkWarned(),
      // 「盟约投影」每人各自选（维护者 2026-11-07）：自己已经选过哪一项（候选索引；= 候选数表示放弃）
      projectionPick: (() => {
        const box = this.m && this.m.echoProjectionOffer;
        if (!box || box.round !== this.m.round || !(box.picks instanceof Map)) return null;
        return box.picks.has(this.playerId) ? box.picks.get(this.playerId) : null;
      })(),
      personalChoice: this.personalChoice ? {
        id: this.personalChoice.id,
        round: this.personalChoice.round,
        sourceItemId: this.personalChoice.sourceItemId,
        cards: this.personalChoice.cards.map((c) => bountyCard(this.gd, c)),
      } : null,
      shop: {
        level: this.shop.level,
        maxLevel: this.gd.maxShopLevel,
        upgradePrice: this.shop.level >= this.gd.maxShopLevel ? 0 : this.shop.upgradePrice,
        // 深潜 16 层后刷新价随深度上涨（深渊通胀）+ 诅咒通胀：这里必须发**实际价格**，
        // 否则按钮显示 1、服务端收 2，玩家满资金点下去却提示「资金不足」（维护者 2026-11-05 实测）。
        refreshPrice: free ? 0 : Math.max(0, Math.round(this.gd.refreshPrice * this._refreshPriceMul())),
        freeRefreshes: this.shop.freeRefreshes,
        frozen: this.shop.frozen,
        // 上游 0.4.1：画布商店按 refreshSeq 播放整行刷新动画；特殊刷新（佩佩升级/助力排队）
        // 用 specialRefresh / specialRefreshArmed 表示「本行是特殊状态」「还有充能未用」。
        refreshSeq: Number(this.shop.refreshSeq) || 0,
        specialRefresh: !!this.shop.specialRefresh,
        specialRefreshArmed: (Number(this.shop.specialRefreshCharges) || 0) > 0
          || (Array.isArray(this.shop.bondRefresh) && this.shop.bondRefresh.length > 0),
        // Empty slots carry no kind. The server knows whether each slot belongs to the operator
        // or equipment column, so the shop can keep an unopened equipment slot on its own side.
        layout: { ...(this.shop.layout || this.gd.shopSlots(this.shop.level)) },
        slots,
        // `source` 'merge' = the promotion reward (晋升奖励); any other offer (a strategy, an item, a 特质) carries the
        // `label` the bar shows instead; `queued` = offers waiting behind it (player report #6 after 0.1.0)
        rewardOffer: offer ? { tier: offer.tier, source: offer.source === 'merge' ? 'merge' : 'special', label: offer.label || null, queued: this.offers.length - 1, slots: offer.slots.map((s) => ({ kind: s.kind === 'item' ? 'item' : 'chess', id: s.id, price: s.price, sold: !!s.sold })) } : null,
      },
      hand: this.hand.map((p) => (p ? this.pieceView(p) : null)),
      temp: (this.equipHand ? this.temp.slice(0, this.gd.tempSize) : this.temp).map((p) => (p ? this.pieceView(p) : null)),
      // 深渊工坊可分解的手牌/临时栏装备（2026-12-27，仅深潜房间下发，普通房间键集不变）
      ...(this.m.echoVariant === 'deepecho' ? { echoSalvage: this.m._echoWorkshopSalvageView?.(this) || [] } : {}),
      ...(this.equipHand ? { stashCount: this.tempPieces().length } : {}),
      board,
      // 「同盟盟约速查」浮窗（PR #922 批注）：自己的场上干员，供该浮窗使用。刻意按观众裁剪——m.public 是一条面向
      // 所有座位与观战席的广播，放 boardOps 会绕过 g.watch。队友的干员通过屏上的侦察 / 战场视图，或通过 peek
      // （g.peek / m.peek）到达客户端。
      boardOps: typeof this.m._boardOps === 'function' ? this.m._boardOps(this) : [],
      // The stage's 外勤医疗 reserve medic is present during prep, but is not a draggable board piece.
      prepMapChars: this.m.prepMapChars(this),
      deployCap: this.deployCap,
      deployCount: this.deployCount,
      // + the mode-off bonds it has members of (`off: true`, the strip's grey 本局禁用 discs — bondsMeta.offBondCounts)
      bonds: bondList(this.gd, this.bondsView(), { full: true, tempLayers: this.tempLayers, off: offBondCounts(this.gd, this), effectOverrides: commandBondOverrides(this) }),
      effects: this.effectsView(),
      nextEnemies: this.m.nextEnemiesFor(this),
      // DESIGN §16: the effective operator loadout ({ [baseChessId]: { skill, module } }; chess not listed use defaults)
      loadout: this.loadout,
      // 0.2.2: the effective per-operator 潜能 / 练度 ({ [charId]: { potential, cultivate } }; operators not listed: 潜能 6,
      // 精英2 Lv.60) — the client's cards compose the numbers from it (shared/potential.js)
      ops: this.ops,
      // 0.2.0 补位: the base chess ids this player fields as their stand-ins in this match (the not-owned list the seat had
      // at the match start; [] = every operator owned) — the client shows these as their stand-ins (cards, pieces, the
      // detail card, with a small 「替补」 mark)
      standIns: this.standIns,
      // 0.2.0 自选编队: this player's 自选 picks in this match ({ [slotBaseId]: { charId, skillIndex, uniEquipId } } — the seat's
      // when the match started; {} = none) — the client composes the operator's record for its own cards and pieces
      // (shared/diy.js diyRecord); `diyBanned`: the slotted slots out of the shop this match (every bond of the operator
      // switched off)
      diy: this.diy,
      diyBanned: this.diyBanned,
      // 选择自编: omitted on a season without the step, so those private views stay byte-identical.
      // null = not confirmed yet; an array (possibly empty) is the confirmation.
      ...(this.m.gd.diyBringLimits ? { diyBring: this.diyBring != null ? [...this.diyBring] : null } : {}),
      // 最终攻势 / 隐秘核心 prep (community report of 2026-10-06, item 51): `{ playerId, side, units }` — the pair partner's
      // board pieces as UnitInfo on its half of the boss field (mirrored on the right half, as the battle places them);
      // the own prep view draws them beside the own half, read-only. Absent otherwise.
      ...(bossMate ? { bossMate } : {}),
      stats: {
        dmgDealt: Math.round(this.stats.dmgDealt), kills: this.stats.kills, leaks: this.stats.leaks, gold: this.stats.gold,
        refreshes: this.stats.refreshes, merges: this.stats.merges,
      },
    };
  }

  _itemProgressView(item) {
    const progress = itemProgress(this, item);
    const showTag = itemShowTags(this, item);
    return { ...(progress ? { progress } : {}), ...(showTag ? { showTag } : {}) };
  }

  _garrisonTagsView(piece) {
    const garrisonTags = garrisonShowTags(this, piece);
    return garrisonTags ? { garrisonTags } : {};
  }
}
