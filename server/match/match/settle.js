// server/match/match/settle.js — Match methods: SETTLE (the LP loss — a leaker's 联防 survivors —, stats, bounty coins,
// the IN_BATTLE layer gains clamped by layerGainRoom, CHAR_DAMAGE tickers, eliminations, the 联防 outcome the SETTLE
// view carries) and RESULT (finish: m.result to every human still here, onEnd).
// Installed on Match.prototype by server/match/Match.js (a method container: never instantiated; `this` is the match).

import { PHASE, layerGainRoom } from '../../../shared/constants.js';
import { uniteSurvivors } from '../unite.js';
import { buildResult } from '../results.js';
import { FLOW_TICKER_PRIORITY, DELAYS, REVIVAL_WINDOW_SECONDS, applyTempLayers } from './common.js';
import { msg } from '../../../shared/i18n.js';
import { onSettle, resetRoundCounters } from '../botEmotes.js';
import { creditedKillsOf } from '../../sim/spec.js';

export class MatchSettle {
  settle(plan, uniteResult) {
    // 救援资格必须在 phase 改成 SETTLE 之前算：参考版的 _revivalHelpers 只在 UNITE 阶段认人
    // （维护者 2026-11-07：普通房间恢复参考版设计 —— 只有联防结算后、未漏怪的 helper 能救人）。
    const relay = this._uniteRelay?.rounds.at(-1)?.plan === plan ? this._uniteRelay : null;
    // 参考版的资格计算（维护者 2026-11-07：所有模式统一）：接力联防取 relay.eligible（完美 helper），
    // 单轮联防走 _revivalHelpers 的严格口径。
    const revivalEligible = relay ? new Set(relay.eligible) : this._revivalHelpers(plan, uniteResult);
    this.phase = PHASE.SETTLE;
    this.runner = null;
    this._stopClientCombat();
    const combinedUnite = relay ? { ...uniteResult,
      perPlayer: Object.assign({}, ...relay.rounds.map((r) => r.result?.perPlayer || {})) } : uniteResult;
    // the pending in-battle gains the views showed become persistent below (alive players) or lapse (DESIGN §20.15)
    for (const ps of this.order) if (ps.pendingLayerGains) { ps.pendingLayerGains = null; ps.dirty(); }
    const cap = this.gd.lpCapPerRound;
    // a 联防 battle that could not run at all (synthetic result) must not wipe the leakers' losses: charge their own leaks
    const uniteRan = relay ? relay.rounds.some((r) => r.result && !r.result.synthetic)
      : !!(plan && uniteResult && !uniteResult.synthetic);
    const survivors = relay ? relay.rounds.at(-1).survivors : uniteRan ? uniteSurvivors(plan, uniteResult) : null;
    // 赛事积分（2026-12-21，维护者口径）：
    //   完美作战 = 本回合**没有进入联防**（没人漏怪触发联防），直接完成这一回合；
    //   队友兜住了 = 联防**成功**（漏出去的敌人被清干净），不是只要进了联防就算。
    const perfectThisRound = !uniteRan;
    if (perfectThisRound) this.tournamentPerfectRounds++;
    // The 联防's outcome as data for the SETTLE view (m.public.uniteResult, views.js; GitHub #235, PR #112 by @Convey123):
    // each client pops the official result box from it (ui/gameLogic/phases.js uniteResultBox) — `through` = the leakers'
    // enemies that still got through (uncapped; only decides whether 「完美作战！」 is true), `losses` = every alive
    // player's own LP charge of this round, the same `loss` deducted below, so the box and the LP bar never disagree. A
    // leaker's own battle leaks are not its charge in a 联防 round, which is why the client cannot work the number out
    // itself. No ticker line: the official reports the outcome in the one dialog. null when no 联防 resolved.
    this.uniteResultView = uniteRan && plan.leakers.length ? {
      through: plan.leakers.reduce((n, lk) => n + Math.max(0, survivors.get(lk.playerId) || 0), 0),
      helpers: plan.helpers.map((p) => p.playerId),
      leakers: plan.leakers.map((p) => p.playerId),
      losses: {},
    } : null;
    // 联防成功（through === 0：漏出去的敌人一个都没放过去）才算「队友兜住了」。
    const uniteSuccessThisRound = !!(uniteRan && plan && Array.isArray(plan.leakers) && plan.leakers.length
      && this.uniteResultView && this.uniteResultView.through === 0);
    if (uniteSuccessThisRound) this.tournamentUniteSuccess++;
    // 赛事积分：完美 / 兜住每回合累计，盟约层数在**本回合结算完（含战斗获得的永久层）之后**重算。
    // 盟约层数只算每名队员「已激活盟约」的永久层数之和（`activatedLayers`，不含临时层）：
    // 上一回合激活的盟约这一回合失效了，这里会得到更低的层数，积分随之扣除。
    const alive = this.alivePlayers();
    // 「深渊回响」挑战关（深度 5 / 10）：奖励是**全队一次祝福三选一**，不再发资金（维护者 2026-11-05）。
    // 必须在 per-player 循环外调用 —— 旧实现写在循环里，「团队完美 +1 抽取」4 个人会重复发 4 次。
    if (this.echoVariant === 'deepecho') this._echoSettleChallenge();
    // 悬赏目标没打掉 → 加诅咒（维护者 2026-11-05）：在悬赏倒计时还没减之前判断
    if (this.echoVariant === 'deepecho') this._echoSettleBountyFailure(alive);
    // 诅咒「失血 / 溃血 / 剧痛」的扣血放大在 _echoLpLoss 里（只放大已有漏怪，没有漏怪不扣）；
    // 普通房间它等价于原来的 min(cap, raw)。
    for (const ps of alive) {
      const r = this.lastResults.get(ps.playerId) || { leaked: [], perfect: true, coins: 0, layerGains: {}, killed: 0, damageDealt: 0 };
      const counted = (r.leaked || []).filter((l) => l && l.counted !== false).length;
      const rawLoss = uniteRan && plan.leakers.includes(ps) ? (survivors.get(ps.playerId) || 0) : counted;
      // 诅咒「失血 / 溃血 / 剧痛」的放大在 _echoLpLoss 里；普通房间它等价于原来的 min(cap, raw)。
      const loss = this._echoLpLoss(rawLoss, cap);
      if (this.uniteResultView) this.uniteResultView.losses[ps.playerId] = loss;
      ps.lp -= loss;
      ps.stats.lpLost += loss;
      ps.stats.leaks += counted;
      ps.stats.kills += Number(r.killed) || 0;
      ps.stats.dmgDealt += Number(r.damageDealt) || 0;
      ps.stats.healing += Number(r.healingDone) || 0;
      if (r.perfect !== false && counted === 0) ps.stats.perfectRounds++;
      // 完美连胜 (§37.148): a round that cost no LP (the official 完美作战: AUTOCHESS_REST_NO_HP_LOSS) adds to the streak.
      // A leaker whose counted leaks a teammate's 联防 stopped (loss 0) still ends it: its own battle let enemies through
      // (the owner, 2026-11-14 「自己漏了但是队友成功联防漏怪的人的完美连胜也该中断」, §37.201)
      ps.stats.perfectStreak = loss > 0 || counted > 0 ? 0 : (ps.stats.perfectStreak || 0) + 1;
      // bounty coins (own battle + unite kills) are credited to the next prep
      let coins = Math.max(0, Math.trunc(Number(r.coins) || 0));
      const up = combinedUnite && combinedUnite.perPlayer && combinedUnite.perPlayer[ps.playerId];
      if (up) {
        coins += Math.max(0, Math.trunc(Number(up.coins) || 0));
        ps.stats.dmgDealt += Number(up.damageDealt) || 0;
        ps.stats.kills += Number(up.killed) || 0;
      }
      ps.creditedKills += creditedKillsOf(r) + creditedKillsOf(up);
      // 悬赏合同（2026-12-27）：记录本回合判定所需的每人数据，循环结束后统一结算
      if (this.echoVariant === 'deepecho') {
        if (!this._echoContractRound || typeof this._echoContractRound !== 'object') this._echoContractRound = {};
        this._echoContractRound[ps.playerId] = {
          counted,
          loss,
          kills: (Number(r.killed) || 0) + (Number(up && up.killed) || 0),
          refreshes: Math.max(0, Number(ps.round && ps.round.refreshes) || 0),
        };
      }
      // perfect-payout bounties (战术特训): own phase perfect
      for (const b of ps.bounties) if (b.card.payout === 'perfect' && counted === 0 && r.perfect !== false) coins += b.card.coin;
      // C 类祝福「丰收」：全局资金掉落 +20%（echoBlessing.js；普通房间 `_echoCoinMul()` 恒为 1，一个字节不变）
      if (coins > 0) {
        const mul = this._echoCoinMul();
        if (mul !== 1) coins = Math.max(0, Math.round(coins * mul));
      }
      if (coins > 0) { ps.pendingFunds += coins; ps.stats.fundsGained += coins; }
      for (const b of ps.bounties) b.roundsLeft--;
      ps.bounties = ps.bounties.filter((b) => b.roundsLeft > 0);
      // IN_BATTLE layer gains (normal battles only), at most the room left under BOND_LAYER_CAP (999, as the battle's
      // live copy: Battle.addLayers); a bond at the cap gains nothing and dispatches nothing
      for (const [bondId, n] of Object.entries(r.layerGains || {})) {
        if (!this.gd.bond(bondId) || (this.gd.regulationLayers && this.gd.bond(bondId).noStack) || !(n > 0)) continue;
        const before = ps.layers[bondId] || 0;
        const add = layerGainRoom(before, Math.floor(n), this.layerCapOff);
        if (!(add > 0)) continue;
        ps.layers[bondId] = before + add;
        this.dispatch(ps, 'onLayers', { bondId, from: before, to: ps.layers[bondId], reason: 'battle' });
      }
      this._charDamageTickers(ps, r);
      // 规程: temporary layers outlive SETTLE. The converters are garrison hooks on `onPrepStart`
      // (SERVER_CONVERT_TEMP_BOND / _BY_BOND_CHAR), so the ledger must reach the next prep, where enterPrep clears it
      // after that dispatch. Rebuilding it from the settled result also clears a stale balance the round no longer
      // reports; the helper of a 联防 keeps its own result's gains here (unite results can never add more).
      applyTempLayers(this.gd, ps, r);
      this.dispatch(ps, 'onBattleResult', { result: r, lpLoss: loss, perfect: counted === 0 && r.perfect !== false, unite: combinedUnite || null });
      ps.recompute();
    }
    // 悬赏合同判定 / 返场 boss 结晶（2026-12-27）：必须在 per-player 循环之后（需要本回合每人的数据）
    if (this.echoVariant === 'deepecho' && typeof this._echoLateOnSettle === 'function') {
      try { this._echoLateOnSettle(alive); } catch { /* 后期结算失败不影响对局 */ }
    }
    // 赛事积分：本回合的永久层数已经写入 `ps.layers`，这里按「当前**已激活**盟约的永久层数」重算。
    // 放在淘汰判定之前：这一回合还在场上的队员，其盟约按这一回合的有效状态计分；
    // 下一回合如果盟约失效（或人已淘汰），层数会变低，积分随之扣除。
    // `activatedLayers()` 读的是 `ps.bonds` 里 active 的 `layers`（computeBonds 只从 `ps.layers` 取值），
    // 所以临时层（`ps.tempLayers`）永远不会被算进来。
    if (this.tournament) {
      const prevLayers = Math.max(0, Math.floor(Number(this.tournamentBondLayers) || 0));
      const prevPoints = Math.floor(prevLayers / 50);
      const prevScore = Math.max(0, Number(this.tournamentScore) || 0);
      const rows = [];
      let layers = 0;
      for (const ps of this.order) {
        if (!ps || ps.isBot) continue;
        const row = tournamentPlayerEvidence(this.gd, ps);
        layers += row.activeLayers;
        rows.push(row);
      }
      // 有效盟约：全队已激活盟约的永久层数相加，每 50 层 1 分（允许队员混合凑 50）。
      // 个人明细里的 bondScore 只是把这笔队伍分按各自层数分摊展示（最大余数法），合计等于队伍盟约分。
      const bondPoints = Math.floor(layers / 50);
      const shares = allocateBondShares(rows, bondPoints);
      rows.forEach((row, i) => { row.bondScore = shares[i] || 0; });
      const score = this.tournamentPerfectRounds * 4
        + this.tournamentUniteSuccess * 2
        + bondPoints
        + this.tournamentBoss * 5 + this.tournamentHidden * 15;
      const entry = {
        no: Number(this.round) || 0, kind: 'round', at: Date.now(),
        scoreBefore: prevScore, scoreAfter: score, delta: score - prevScore,
        perfect: perfectThisRound ? 1 : 0, unite: uniteSuccessThisRound ? 1 : 0,
        bondLayers: layers, bondPoints, bondDelta: bondPoints - prevPoints,
        boss: 0, hidden: 0,
        changes: tournamentBondChanges(this.tournamentPlayers, rows),
        players: rows,
      };
      this.tournamentPlayers = rows;
      this.tournamentBondLayers = layers; // 可以下降（未激活 / 临时层不计）
      this.tournamentScore = score;
      this.tournamentRounds = [...(Array.isArray(this.tournamentRounds) ? this.tournamentRounds : []), entry].slice(-100);
      try { this.onTournamentRound?.(); } catch { /* 上报失败不影响对局 */ }
    }
    // `_revivalHelpers` 现在只喂接力联防的记账（`_uniteRelay.eligible`）—— 救援资格已按维护者 2026-12-04 的
    // 「任一存活队友可救」放宽（`Match.revivalDonorEligible`），不再读这份名单；窗口仍只在联防结算后开。
    this._revival = { round: this.round, eligible: revivalEligible, windowOpen: false, deadline: 0 };
    const canRescue = this.revivalEnabled && this.teamLp == null && this.order.some((ps) => this.revivalDonorEligible(ps));
    // 「深渊回响」救援不限次数（`revivalUnlimited`）：救过的人再倒，仍然要进入待救援，不能在这里被 `!ps.revived`
    // 直接淘汰 —— 否则 settle 的延缓与下面 reviveTargetEligible 各说一套：窗口会为「已救过的人」开，他却已经被 finalize。
    // 普通房间保持原版：每名玩家每局只能被救一次。
    const canTarget = (ps) => !!(canRescue && ps.alive && !ps.left && (this.revivalUnlimited || !ps.revived));
    for (const ps of alive) {
      if (ps.lp <= 0) {
        if (canTarget(ps)) this._deferDeath(ps);
        else this._finalizeDeath(ps);
      }
    }
    this.fields = [];
    this.watchers.clear();
    const rescue = canRescue && this.order.some((ps) => this.revivalTargetEligible(ps));
    this.setDeadline(rescue ? REVIVAL_WINDOW_SECONDS : DELAYS.SETTLE / 1000,
      () => this.afterSettle({ reason: 'window-expired' }), { silent: !rescue && this.soloUntimed });
    if (rescue) { this._revival.windowOpen = true; this._revival.deadline = this.deadline; }
    this.markPublic();
    onSettle(this); // one emote per alive AI per round (enabled by default; SP_BOT_EMOTES=0 silences it)
  }

  /**
   * CHAR_DAMAGE tickers: one per board unit of the battle (its highest threshold); units created in battle (summons,
   * no board uid) count once per unit type (the highest of them) — a result can never announce more units than the
   * lineup has kinds of.
   */
  _charDamageTickers(ps, r) {
    const steps = (Array.isArray(this.gd.config.broadcasts) ? this.gd.config.broadcasts : []).filter((b) => b.type === 'CHAR_DAMAGE' && Array.isArray(b.params)).map((b) => Number(b.params[0])).filter((n) => n > 0).sort((a, b) => b - a);
    if (!steps.length) return;
    const board = new Set();
    for (const p of ps.board.values()) board.add(p.uid);
    const best = new Map();
    for (const u of r.unitStats || []) {
      if (!u) continue;
      const key = Number.isInteger(u.uid) && board.has(u.uid) ? `uid:${u.uid}` : `def:${u.defId}`;
      const cur = best.get(key);
      if (!cur || (Number(u.dmg) || 0) > (Number(cur.dmg) || 0)) best.set(key, u);
    }
    for (const u of best.values()) {
      const hit = steps.find((s) => (u.dmg || 0) >= s);
      if (hit) this.tickerFor('CHAR_DAMAGE', [ps.name, u.name || u.defId, String(hit)], { playerId: ps.playerId, param: String(hit) });
    }
  }

  /**
   * Drop every alive player whose LP is already gone. Settlement calls this after the round's LP loss.
   * An accepted test round jump calls the same helper before the next round starts, so LP 0 cannot be
   * written back into a new prep. The LP command itself stays a raw write.
   */
  eliminateBroken() {
    for (const ps of this.alivePlayers()) {
      if (ps.lp <= 0) {
        ps.lp = 0;
        ps.eliminate(this.round);
        this.toast(ps, 'error', '你的目标生命值耗尽，已被淘汰');
        this.tickerText(msg('{name}博士的目标生命值已耗尽', { name: ps.name }), FLOW_TICKER_PRIORITY);
      }
    }
  }

  afterSettle({ reason } = {}) {
    this._finalizePendingDeaths({ reason });
    if (!this.alivePlayers().length) { this.finish({ victory: false, reason: 'eliminated' }); return; }
    // 「深渊回响」无尽：正常只会在团灭时结束（上一行），这里只有撞到安全阀（ECHO_SAFE_ROUND）才走。
    if (this._echoAtEnd()) { this.finish({ victory: true, reason: 'victory' }); return; }
    resetRoundCounters(this); // AI bot merge-counter resets each round (server/match/botEmotes.js)
    this.startRound(this.round + 1);
  }

  /**
   * 赛事积分：BOSS（R14）/ 隐藏核心（R15）的战斗结束时，`_finishFinal` 会把战斗内叠的层数写进
   * `ps.layers` 并 recompute，但 `settle()` 只跑普通回合 —— 以前这里不重新记录，终局与回合明细就
   * 停在最后一个普通回合的盟约层数，玩家实际打出来的 BOSS / 隐藏关层数没有进榜。
   * 在终局前按当前有效盟约补一条本回合流水（终局奖励仍由 `finish()` 的 final 条目记录）。
   */
  recordTournamentBossRound() {
    if (!this.tournament || this.ended) return;
    const rounds = Array.isArray(this.tournamentRounds) ? this.tournamentRounds : [];
    const last = rounds[rounds.length - 1];
    // 同一回合只记一次（`_finishFinal` 可能被重入 / 同一回合既有普通结算也有终局）
    if (last && Number(last.no) === Number(this.round) && last.kind === 'round') return;
    const prevPlayers = Array.isArray(this.tournamentPlayers) ? this.tournamentPlayers : [];
    const prevPoints = Math.floor(Math.max(0, Number(this.tournamentBondLayers) || 0) / 50);
    const prevScore = Math.max(0, Number(this.tournamentScore) || 0);
    const rows = [];
    let layers = 0;
    for (const ps of this.order) {
      if (!ps || ps.isBot) continue;
      const row = tournamentPlayerEvidence(this.gd, ps);
      layers += row.activeLayers;
      rows.push(row);
    }
    const bondPoints = Math.floor(layers / 50);
    const shares = allocateBondShares(rows, bondPoints);
    rows.forEach((row, i) => { row.bondScore = shares[i] || 0; });
    const score = this.tournamentPerfectRounds * 4 + this.tournamentUniteSuccess * 2
      + bondPoints + this.tournamentBoss * 5 + this.tournamentHidden * 15;
    const entry = {
      no: Number(this.round) || 0, kind: 'round', at: Date.now(),
      scoreBefore: prevScore, scoreAfter: score, delta: score - prevScore,
      perfect: 0, unite: 0,
      bondLayers: layers, bondPoints, bondDelta: bondPoints - prevPoints,
      boss: 0, hidden: 0,
      changes: tournamentBondChanges(prevPlayers, rows),
      players: rows,
    };
    this.tournamentPlayers = rows;
    this.tournamentBondLayers = layers;
    this.tournamentScore = score;
    this.tournamentRounds = [...rounds, entry].slice(-100);
    // 立即上报一次：BOSS 回合之后如果隐藏关还要打很久，进程重启也不会丢掉这段层数。
    try { this.onTournamentRound?.(); } catch { /* 上报失败不影响对局 */ }
  }

  finish({ victory, hiddenCleared = false, reason = 'defeat' }) {
    // A command that ends a test match must be audited/counted before publishing its result.
    if (this.test && this._testApplying) { this._testOutcome = { victory, hiddenCleared, reason }; return; }
    if (this.ended || this.disposed) return;
    // 赛事积分：终局加 BOSS / 隐藏关，并按总式重算。
    // 盟约沿用**最后一次结算**的有效层数（`tournamentBondLayers` / `tournamentPlayers`）：
    // 淘汰会把棋盘退回卡池、`bonds` 清空，若在这里重新读当前状态，最后一回合已经打出来的
    // 盟约分会在终局凭空消失；这里要的是「最后一回合场上真实激活的层数」。
    if (this.tournament) {
      const prevScore = Math.max(0, Number(this.tournamentScore) || 0);
      this.tournamentBoss = victory ? 1 : 0;
      this.tournamentHidden = hiddenCleared ? 1 : 0;
      const bondLayers = Math.max(0, Math.floor(Number(this.tournamentBondLayers) || 0));
      const bondPoints = Math.floor(bondLayers / 50);
      const score = this.tournamentPerfectRounds * 4 + this.tournamentUniteSuccess * 2
        + bondPoints + this.tournamentBoss * 5 + this.tournamentHidden * 15;
      this.tournamentScore = score;
      // 终局流水：BOSS +5 / 隐藏 +15 单独记一条，方便和玩家对账。
      // 失败且没有任何终局奖励时不重复记（最后一回合那条已经是最终分数）。
      const rounds = Array.isArray(this.tournamentRounds) ? this.tournamentRounds : [];
      if (this.tournamentBoss || this.tournamentHidden || !rounds.length) {
        const entry = {
          no: Number(this.round) || 0, kind: 'final', at: Date.now(),
          scoreBefore: prevScore, scoreAfter: score, delta: score - prevScore,
          perfect: 0, unite: 0,
          bondLayers, bondPoints, bondDelta: 0,
          boss: this.tournamentBoss, hidden: this.tournamentHidden,
          changes: { lost: [], gained: [] },
          players: Array.isArray(this.tournamentPlayers) ? this.tournamentPlayers : [],
        };
        this.tournamentRounds = [...rounds, entry].slice(-100);
      }
      // 终局也要上报一次（BOSS / 隐藏关的分只在 finish 里加）；和每回合一样，失败不影响结算。
      try { this.onTournamentRound?.(); } catch { /* ignore */ }
    }
    this._finalizePendingDeaths({ notify: false, reason: 'match-ended' });
    this.offersDispose();
    this.ended = true;
    this.externalAI?.close();
    if (this.runner) { try { this.runner.stop(); } catch { /* ignore */ } this.runner = null; }
    this._stopClientCombat();
    this.cancel(this._phaseTimer);
    this.cancel(this._turnTimer);
    for (const h of this._timers) { try { this.sched.clearTimeout(h); } catch { /* ignore */ } }
    this._timers.clear();
    this.phase = PHASE.RESULT;
    this.deadline = 0;
    for (const f of this.fields) f.live = false;
    this.outcome = { victory: !!victory, hiddenReached: this.hiddenReached, hiddenCleared: !!hiddenCleared, reason,
      // 「深渊回响」无尽：把**深度**记进结算 —— 深度就是这个模式的成绩。
      // 普通房间不出现这几个键，outcome 的形状与加这个模式之前逐字不变（golden 守着）。
      ...(this.echoVariant === 'deepecho'
        ? { variant: 'deepecho', echoRound: this.round, echoDepth: this._echoDepth(), echoDiveStart: this.echoDiveStart }
        : {}) };
    let result;
    try {
      result = buildResult(this, this.outcome);
    } catch (e) {
      this.reportError('buildResult', e);
      result = { t: 'm.result', victory: !!victory, roundsPassed: 0, reason, modeId: this.modeId, difficulty: this.difficulty, players: [] };
    }
    if (this.test) {
      result.test = true;
      result.testActions = this.testActions;
      if (this.testReplayable === false) result.testReplayable = false;
    }
    this.lastResultMsg = result;
    this.markPublic();
    try { this.flush(true); } catch (e) { this.reportError('flush', e); }
    // every human still here gets the settlement — the spectator seats the same public rows (none of them their own)
    for (const ps of this._viewers()) this.sendTo(ps.playerId, { ...result, playerId: ps.playerId });
    const { t, ...summary } = result;
    void t;
    summary.errors = this.errorCount;
    try { this.onEndFn(summary); } catch (e) { this.reportError('onEnd', e); }
  }
}

// ---------------------------------------------------------------------------------------------------
// 赛事积分流水（供赛后与玩家对峙）：每回合的加减分证据。
// ---------------------------------------------------------------------------------------------------

/** 一条盟约层数（只收正数层；名字截断，流水只用于展示）。 */
function tournamentBondItem(gd, id, layers) {
  const n = Math.max(0, Math.floor(Number(layers) || 0));
  if (!(n > 0)) return null;
  let name = String(id);
  try { name = String(gd?.bond?.(id)?.name || id); } catch { /* 数据缺失时用 id */ }
  return { id: String(id).slice(0, 60), name: name.slice(0, 40), layers: n };
}

/**
 * 一名队员在本回合结算时的盟约证据：
 *   bonds   —— 已激活盟约的永久层数（计分）
 *   off     —— 未激活 / 本局禁用盟约的永久层数（不计分，但保留证据）
 *   temp    —— 临时层（不计分）
 * 同时给出 activeLayers（= `activatedLayers()`）与个人战绩。
 * @param {any} gd @param {any} ps
 */
function tournamentPlayerEvidence(gd, ps) {
  const active = [], off = [], temp = [];
  const inBonds = new Set();
  for (const [id, rec] of Object.entries(ps.bonds || {})) {
    if (!rec) continue;
    inBonds.add(id);
    const item = tournamentBondItem(gd, id, rec.layers);
    if (!item) continue;
    if (rec.active === true) active.push(item); else off.push(item);
  }
  // computeBonds 不认识的盟约（本局禁用 / 数据里没有）同样有层数：放进「未计入」证据里，
  // 否则玩家只看到层数凭空消失，解释不清。
  for (const [id, n] of Object.entries(ps.layers || {})) {
    if (inBonds.has(id)) continue;
    const item = tournamentBondItem(gd, id, n);
    if (item) off.push(item);
  }
  for (const [id, n] of Object.entries(ps.tempLayers || {})) {
    const item = tournamentBondItem(gd, id, n);
    if (item) temp.push(item);
  }
  const byLayers = (a, b) => b.layers - a.layers || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  active.sort(byLayers); off.sort(byLayers); temp.sort(byLayers);
  const activeLayers = active.reduce((n, b) => n + b.layers, 0);
  return {
    playerId: ps.playerId, name: ps.name, seat: ps.seat, left: ps.left === true,
    bondLayers: activeLayers, activeLayers,
    perfectRounds: Math.max(0, Number(ps.stats && ps.stats.perfectRounds) || 0),
    leaks: Math.max(0, Number(ps.stats && ps.stats.leaks) || 0),
    bonds: active.slice(0, 16), off: off.slice(0, 16), temp: temp.slice(0, 16),
  };
}

/** 与上一回合相比：哪些盟约的「计入层数」增加 / 减少（含失效）。 */
function tournamentBondChanges(prevPlayers, rows) {
  const before = new Map(), after = new Map();
  const add = (map, p) => {
    if (!p || typeof p !== 'object') return;
    for (const b of Array.isArray(p.bonds) ? p.bonds : []) {
      map.set(`${p.playerId}|${b.id}`, { playerId: p.playerId, player: p.name, bondId: b.id, bond: b.name, layers: b.layers });
    }
  };
  for (const p of Array.isArray(prevPlayers) ? prevPlayers : []) add(before, p);
  for (const p of rows) add(after, p);
  const lost = [], gained = [];
  for (const [k, b] of before) {
    const now = after.get(k);
    if (!now) lost.push({ ...b, from: b.layers, to: 0 });
    else if (now.layers < b.layers) lost.push({ ...b, from: b.layers, to: now.layers });
  }
  for (const [k, b] of after) {
    const was = before.get(k);
    if (!was) gained.push({ ...b, from: 0, to: b.layers });
    else if (b.layers > was.layers) gained.push({ ...b, from: was.layers, to: b.layers });
  }
  return { lost: lost.slice(0, 30), gained: gained.slice(0, 30) };
}

/** 把队伍盟约分按各自有效层数分摊给队员（最大余数法），保证合计等于 points。个人分只是展示，不参与计分。 */
function allocateBondShares(rows, points) {
  const p = Math.max(0, Math.trunc(Number(points) || 0));
  const total = rows.reduce((n, r) => n + Math.max(0, Number(r && r.activeLayers) || 0), 0);
  if (!(p > 0)) return rows.map(() => 0);
  if (!(total > 0)) { const out = rows.map(() => 0); if (out.length) out[0] = p; return out; }
  const exact = rows.map((r) => p * Math.max(0, Number(r && r.activeLayers) || 0) / total);
  const out = exact.map(Math.floor);
  let left = p - out.reduce((a, b) => a + b, 0);
  const order = exact
    .map((v, i) => ({ i, frac: v - Math.floor(v), layers: Math.max(0, Number(rows[i] && rows[i].activeLayers) || 0) }))
    .sort((a, b) => b.frac - a.frac || b.layers - a.layers || a.i - b.i);
  for (let k = 0; left > 0 && order.length; k++, left--) out[order[k % order.length].i] += 1;
  return out;
}
