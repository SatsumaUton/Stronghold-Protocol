// server/match/match/intents.js — Match methods: the g.* / b.* intent router (_handle: the prep intents go to
// PlayerState, the drafts, watching, the pause and the battle reports to the match), emotes, AI 托管 (setAutoplay,
// kickBot) and g.unitStats (the stats the board's units start their next battle with: a preview battle, started, read
// and dropped).
// Installed on Match.prototype by server/match/Match.js (a method container: never instantiated; `this` is the match).

import { unitStatsEntry } from '../../../shared/protocol.js';
import { PHASE, ERR, EMOTES, EMOTE_COOLDOWN_MS, GEO } from '../../../shared/constants.js';
import { deriveSeed } from '../../sim/rng.js';
import { OK, fail, AFK_ACTIONS } from './common.js';
import { onHumanEmote } from '../botEmotes.js';
import { bossLayerGainsEnabled } from '../finalAssault.js';

export class MatchIntents {
  /**
   * 这个座位是不是**管理员**（维护者 2026-11-05：管理员无视所有惩罚机制）。
   *
   * 两个口径任一为真就算：
   *   `ps.adminId` —— **身份门**：账号角色是 owner/admin（net.js session.adminId → 座位 adminId）。
   *                  管理员平时就是拿普通号在打，没去后台换码也依然是管理员。
   *   `ps.admin`   —— 三道门全过（身份 + tools.game + 验证码），也就是能用 g.test 的那个。
   * 以前只有 `ps.admin`，且它每次 hello 都会被重算成三道门的结果，所以「没换码的管理员」
   * 照样会被挂机 / 消极游戏判定踢出（维护者实测：自己挂机被移出对局）。
   * @param {object} ps
   * @returns {boolean}
   */
  _isPunishImmune(ps) {
    return !!(ps && (ps.admin === true || ps.adminId === true));
  }

  /**
   * 记录「这一回合有没有实质操作」（common.js AFK_ACTIONS）。
   *
   * 维护者 2026-11-07：**挂机踢人完全改用参考版口径** —— 这里只负责打标记，
   * 判定统一由 prep.js endPrep → platform.js `_checkIdle` 每回合结算一次
   *（掉线 / AI 托管 / 有实质操作都归零，否则 +1；到 afkRemoveRounds 移出）。
   * 我们原先那两条更严的规则（「只花钱不部署」「什么都不做」）已删除。
   */
  _trackActivity(ps, msg) {
    if (!ps || ps.isBot) return;
    const t = msg && msg.t;
    if (AFK_ACTIONS.has(t)) ps.afkActed = true;
  }

  /**
   * 预约盟约 g.bondPlan { bondId? }（移植自参考版，**纯显示**）：
   * 玩家声明「这一局我打算走哪个核心盟约」，下发给 m.public 的 players[].bondPlan，
   * 队友和观战者整局都看得见。
   *
   * 从 INFO_CHECK 到第 1 回合的战斗开始前都可以改（`bondPlanOpen()`）；
   * `bondId` 必须是 `gd.plannableBondIds()` 之一（否则 BAD_TARGET），
   * 省略 / null = 取消预约；重复预约同一个不产生任何变化（不 markPublic）。
   *
   * ★ 没有任何规则、AI、计时或挂机判定读这个字段 —— 它不影响对局。
   * AI 座位和观战座位发不了（handle 在更早的地方就拒了），不需要额外判断。
   * @param {any} ps @param {string|null} bondId
   */
  planBond(ps, bondId) {
    if (!this.bondPlanOpen()) return fail(ERR.WRONG_PHASE);
    if (bondId !== null && !this.gd.bondPlannable(bondId)) return fail(ERR.BAD_TARGET);
    if (ps.bondPlan === bondId) return OK;
    ps.bondPlan = bondId;
    this.markPublic();
    return OK;
  }

  /**
   * 什么时候还能改预约盟约：INFO_CHECK、选策略、战前确认，以及第 1 回合开始后到它的战斗之前。
   * 第 1 回合的战斗一开打就不能改了 —— 那时阵容已经定型，再改只会误导队友。
   */
  bondPlanOpen() {
    switch (this.phase) {
      case PHASE.INFO_CHECK: case PHASE.BAND_DRAFT: case PHASE.BATTLE_CHECK: return true;
      case PHASE.ROUND_START: case PHASE.SP_DRAFT: case PHASE.PREP: return this.round <= 1;
      default: return false;
    }
  }

  _handle(ps, msg) {
    try { this._trackActivity(ps, msg); } catch { /* ignore */ }
    switch (msg.t) {
      case 'g.infoReady':
        if (this.phase !== PHASE.INFO_CHECK) return fail(ERR.WRONG_PHASE);
        if (this.setupVote) return fail(ERR.WRONG_PHASE, 'setup reroll vote in progress');
        if ((msg.setupRevision ?? 0) !== this.setupRevision) return fail(ERR.BAD_TARGET, 'setup changed; confirm the current revision');
        if (!ps.infoReady) { ps.infoReady = true; this.markPublic(); this.maybeEndInfo(); }
        return OK;
      case 'g.bondGroup': return this.pickBondGroup(ps, msg.idx, msg.setupRevision);
      case 'g.rerollVote': return this.voteSetupReroll(ps, msg.voteId, msg.agree);
      // 战斗 2 倍速: the seat's standing vote (speedVote.js)
      case 'g.speedVote': return this.setSpeedVote(ps, msg.agree === true);
      // 「暂停游戏」的全员投票（维护者 2026-11-08，pauseVote.js）：agree=true 发起/同意，false 撤回
      case 'g.pauseVote': return this.setPauseVote(ps, msg.agree === true);
      // 暂停中确认「可以继续」：全员确认后恢复
      case 'g.pauseResume': return this.pauseResume(ps);
      // 深渊回响：祝福三选一的投票（echoBlessing.js）
      case 'g.echoBlessing': return this.setEchoBlessingVote(ps, msg.pick);
      // 祝福名额已满时的「弃选」投票（维护者 2026-11-05，同样 30 秒时限）
      case 'g.echoBlessingDiscard': return this.setEchoBlessingDiscardVote(ps, msg.pick);
    // 刷新祝福三选一：start=true 发起投票，否则按 agree 投票
    case 'g.echoBlessingRefresh': return msg.start ? this.requestEchoBlessingRefresh(ps) : this.setEchoBlessingRefreshVote(ps, msg.agree === true);
      // 提前结束排异 / 封锁（持有「开路」这类反制祝福时）
      case 'g.echoCounterUse': return this.setEchoCounterUse(ps);
      case 'g.echoAltar': return this.buyEchoAltar(ps, msg.kind);
      // 祭坛 2.0（2026-12-27）：付费刷新 / 锁定商品 / 定向许愿
      case 'g.echoAltarRefresh': return this.echoAltarRefresh(ps);
      case 'g.echoAltarLock': return this.echoAltarLock(ps, msg.id ?? null);
      case 'g.echoAltarWish': return this.echoAltarWish(ps, msg.category);
      // 深层后期操作（2026-12-27，match/echoLate.js）：抉择 / 合同 / 工坊 / 融合 / 符文
      case 'g.echoChoice': return this.setEchoChoiceVote(ps, msg.pick);
      case 'g.echoContract': return this.setEchoContractVote(ps, msg.pick);
      case 'g.echoWorkshop': return msg.op ? this.echoWorkshopOp(ps, msg.op, msg.target) : this.setEchoWorkshopVote(ps, msg.pick);
      case 'g.echoFuse': return this.setEchoFuseVote(ps, msg.pick);
      case 'g.echoExchange': return this.echoExchange(ps, msg.kind);
      case 'g.echoRune': return this.setEchoRune(ps, msg);
      case 'g.echoSupply': return this.setEchoSupplyPick(ps, msg.pick);
    // 盟约投影（16 层起每 10 层）：每人各自三选一（2026-11-07 起不再全队投票）
    case 'g.echoProjection': return this.setEchoProjectionPick(ps, msg.pick);
      // 「护盾」祝福：投票指定要保护的盟约
      case 'g.echoShield': return this.setEchoShieldVote(ps, msg.pick);
      // 主动放弃深潜（维护者 2026-11-07）：start=true 发起（单人直接结算 / 多人开全员投票），否则按 agree 投票
      case 'g.echoGiveUp': return msg.start ? this.requestEchoGiveUp(ps) : this.setEchoGiveUpVote(ps, msg.agree === true);
      case 'g.band': return this.pickBand(ps, msg.bandId);
      case 'g.diyBring': return this.confirmDiyBring(ps, msg.slots);
      case 'g.bandSkip': return this.skipBand(ps);
      // 预约盟约（纯显示，移植自参考版）：声明这一局打算走哪个核心盟约
      case 'g.bondPlan': return this.planBond(ps, msg.bondId ?? null);
      // the strategy highlighted in the draft screen (what a timed-out turn takes, timeoutBand)
      case 'g.bandFocus': return this.bandFocus(ps, msg.bandId ?? null);
      case 'g.buy': return ps.buy(msg.slot);
      case 'g.command': return ps.useCommand(msg.effectId, msg.target);
      case 'g.commandChoice': return ps.pickCommand(msg.choiceId, msg.idx);
      case 'g.refresh': return ps.refresh();
      case 'g.freeze': return ps.freeze();
      case 'g.levelUp': return ps.levelUp();
      case 'g.sell': return ps.sell(msg.uid);
      // dir: the deploy wheel's facing (DESIGN §3; absent ⇒ PlayerState reads to.dir, then RIGHT)
      case 'g.move': return ps.move(msg.uid, msg.to, msg.dir);
      case 'g.equip': return ps.equip(msg.itemUid, msg.targetUid, msg.replaceUid ?? null);
      case 'g.art': return ps.useArt(msg.itemUid, msg.row, msg.col, msg.dir);
      case 'g.destroy': return ps.destroy(msg.uid);
      case 'g.unequip': return ps.unequip(msg.itemUid);
      case 'g.reward': return ps.pickReward(msg.idx);
      case 'g.choice': return msg.choiceId !== undefined
        ? this.pickPersonalChoice(ps, msg.idx, msg.choiceId)
        : this.pickCard(ps, msg.idx);
      // a plugin interaction window (PLUGIN API v2, docs/PLUGINS.md §10b): the window's own id, not a draft card —
      // the host applies the declared primitive, a plugin never reaches the match state itself
      case 'g.offer': return this.requestOffer(ps, msg.offerId, msg.idx, msg);
      case 'g.offerRefresh': return this.requestOfferRefresh(ps, msg.offerId, msg.idx, msg);
      case 'g.ready':
        // 「暂停游戏」期间不接受准备：全员就绪会把这一回合推走（维护者 2026-11-08）
        if (this.echoPaused) return fail(ERR.WRONG_PHASE, 'paused');
        return ps.setReady(!!msg.ready);
      case 'g.emote': return this.emote(ps, msg.id);
      // playerId: the player tapped (a shared field names two) — the watch preference (item 56)
      case 'g.revive': return this.revive(ps, msg);
      // 投票移出掉线队友（参考版 GitHub feedback #12 移植）
      case 'g.kickVote': return this.requestKickVote(ps, msg.targetId);
      case 'g.kickBallot': return this.answerKickVote(ps, msg.voteId, msg.agree === true);
      case 'g.watch': return this.watch(ps, msg.fieldId, msg.playerId ?? null);
      // 「同盟盟约速查」浮窗：订阅 / 解除其按观众裁剪的干员名单
      case 'g.peek': return this.peek(ps, !!msg.open);
      case 'g.autoplay': return this.setAutoplay(ps, !!msg.on);
      case 'g.pause': return this.setPause(ps, !!msg.on);
      // the stats the board's units start their next battle with (the detail card in prep, user playtest #4 item 7)
      case 'g.unitStats': return this.unitStats(ps, msg.seq ?? null);
      case 'g.leave': this.onLeave(ps.playerId); return OK;
      case 'g.test': return this.applyTestCommand(ps, msg);
      case 'b.progress': return this._onProgress(ps, msg);
      case 'b.result': return this._onResult(ps, msg);
      // the host's answer to a delegated bot layout rehearsal (DESIGN §14): a report, never an error — an unknown,
      // expired or foreign task is ignored (MatchRehearsal._onRehearsalResult)
      case 'b.rehearsalResult': this._onRehearsalResult(ps, msg); return OK;
      default: return fail(ERR.BAD_MSG);
    }
  }

  emote(ps, id) {
    if (!EMOTES.includes(id)) return fail(ERR.BAD_MSG, 'unknown emote');
    const now = this.sched.now();
    if (now - ps.lastEmoteAt < EMOTE_COOLDOWN_MS) return fail(ERR.RATE);
    ps.lastEmoteAt = now;
    this.broadcast({ t: 'm.emote', playerId: ps.playerId, id });
    // an AI teammate can react to a human's emote (enabled by default: server/match/botEmotes.js, SP_BOT_EMOTES=0 silences it)
    onHumanEmote(this, ps.playerId, id);
    return OK;
  }

  setAutoplay(ps, on) {
    // 赛事房：不允许手动 / 掉线的 AI 托管（公平性 2026-12-22）。
    if (this.tournament) return fail(ERR.WRONG_PHASE, 'tournament room: no AI takeover');
    if (ps.autoplay === on) return OK;
    ps.autoplay = on;
    this.markPublic();
    if (on) this.kickBot(ps);
    return OK;
  }

  /** Let the bot act for a (newly) bot-controlled seat in the current phase. */
  kickBot(ps) {
    if (!ps.botControlled || this.ended) return;
    this.offersChanged();
    if (this.phase === PHASE.INFO_CHECK) { this.pickBotBondGroup(ps); ps.infoReady = true; this.markPublic(); this.maybeEndInfo(); }
    else if (this.phase === PHASE.BAND_DRAFT && this.draftTurn() === ps.playerId) this.scheduleBandBot();
    // 选择自编: a seat that turns AI-controlled (托管, AI handover) confirms its bring at once, as at the step's start
    else if (this.phase === PHASE.CUSTOM_CHECK && ps.diyBring == null) { this._applyDiyBring(ps, this._diyChoice(ps)); this.markPublic(); this.maybeEndCustom(); }
    else if (this.phase === PHASE.SP_DRAFT && this.spTurn() === ps.playerId) this.scheduleSpBot();
    else if (this.phase === PHASE.PREP && ps.alive && !ps.ready) this.scheduleBotPrep(ps, 0);
  }

  /**
   * g.unitStats { seq? } (user playtest #4 item 7: the detail card showed fixed record stats): the stats every unit of
   * the player's board will fight with at the start of its next battle — equipment, bonds and their layers, 特质, the
   * band and 机变 effects — computed exactly by the shared sim. The player's battle input after the onBattleStart meta
   * handlers (`ev.preview: true`, no enemies — those handlers must not change the match for a preview) builds a Battle
   * of the battle's options that is started (initial deployment + battleStart hooks), read and dropped: it is never
   * stepped: deployment skills contribute their initial stats but their timers do not advance. No SP / skill timer is
   * sent, and the real battle gets fresh units. Pushed to the player as `m.unitStats { seq, round, units }`
   * (units: shared/protocol.js unitStatsEntry, board operators and summons by uid); cached per input (a build costs
   * ≈ 0.3–0.7 ms). Prep phases only (ROUND_START, 机变, PREP); a battle's live stats come from the browser's own sim.
   * @param {PlayerState} ps @param {number|null} seq echoed (the client keeps the newest answer)
   */
  unitStats(ps, seq = null) {
    if (!ps.alive) return fail(ERR.ELIMINATED);
    if (this.phase !== PHASE.ROUND_START && this.phase !== PHASE.SP_DRAFT && this.phase !== PHASE.PREP) return fail(ERR.WRONG_PHASE);
    const units = this._unitStatsOf(ps);
    this.sendTo(ps.playerId, { t: 'm.unitStats', seq: Number.isInteger(seq) ? seq : null, round: this.round, units });
    return OK;
  }

  /** The start-of-battle stats of a player's board units (see unitStats); [] when the preview battle cannot be built. */
  _unitStatsOf(ps) {
    const input = ps.battleInput({ side: 'L', colOffset: 0 });
    const ev = { input, kind: 'normal', round: this.round, preview: true };
    this.dispatch(ps, 'onBattleStart', ev);
    const players = [ev.input && typeof ev.input === 'object' ? ev.input : input];
    let key = null;
    try { key = JSON.stringify([this.round, this.stageId, this.battleContent, players]); } catch { key = null; }
    if (!this._unitStatsCache) this._unitStatsCache = new WeakMap(); // PlayerState → { key, units } (the last preview)
    const cached = this._unitStatsCache.get(ps);
    if (key && cached && cached.key === key) return cached.units;
    const units = [];
    // the flags of the battle it previews: a normal round gains IN_BATTLE layers from its start (a <战斗开始时> layer gain
    // raises bond stats at t = 0 there too); the Final Assault / Hidden Core fight without (previewed as a normal field)
    // 深潜：显示回合会一路涨（15、16…），不能直接跟 gd.bossRound / hiddenRound 比 —— 那样会把普通深潜回合
    // 误判成 boss 回合、把 layerGainsEnabled 关掉（玩家反馈：15 回合以后战斗中触发叠层完全不涨）。
    // 判据改成**映射后的数据回合**：只有真正的 boss 回合才关层。
    const bossRound = this.echoVariant === 'deepecho'
      ? (typeof this._echoDataRound === 'function' && this._echoDataRound(this.round) === this.gd.bossRound)
      : (this.round === this.gd.bossRound || this.round === this.gd.hiddenRound);
    const b = this.newBattle({
      seed: deriveSeed(this.seed, `preview:${this.round}:${ps.seat}`), kind: 'normal', modeId: this.modeId, round: this.round,
      stageId: this.stageId, rect: { ...GEO.NORMAL_RECT }, timeLimit: 60, players, spawns: [], routes: this.wave ? this.wave.routes : [],
      sharedBoss: null, flags: { layerGainsEnabled: !bossRound || bossLayerGainsEnabled(this.gd), ...this.gd.dp, ...this._ruleFlags() }, fieldId: `n:${ps.playerId}`, recordEvents: false,
    });
    try {
      if (typeof b.start === 'function') b.start();
      for (const u of Array.isArray(b.allyUnits) ? b.allyUnits : []) {
        if (u && Number.isInteger(u.uid) && (u.kind === 'op' || u.kind === 'token')) units.push(unitStatsEntry(u, u.s));
      }
    } catch (e) { this.reportError('unitStats', e); }
    this._unitStatsCache.set(ps, { key, units });
    return units;
  }
}
