// server/match/match/prep.js — Match methods: the PREP phase — its start (deferred item merges, onPrepStart), the AI
// seats' sliced preps (scheduleBotPrep: economy + layout, rehearsal, Ready), Ready and the deadline, and its end
// (onPrepEnd, PlayerState.endPrep, then COMBAT or the Final Assault / Hidden Core).
// Installed on Match.prototype by server/match/Match.js (a method container: never instantiated; `this` is the match).

import { PHASE } from '../../../shared/constants.js';
import { testSlice } from '../testTrace.js';
import { DELAYS } from './common.js';
import { beginCommandPrep } from '../bandCommands.js';

/**
 * §37.72 [ASSUMED] Wall-clock ms the built-in bot's prep may still need once an external plan seat's decision ends (its
 * plan arrives or its budget runs out): server/match/externalAI.js keeps this much of a timed prep out of the plan's
 * budget (planReserveMs, never more than half of what is left). Measured in the round-62 coop4 终极 botbench (480
 * matches, about 9 busy threads; handoff/round65 diag coop-timing §4): 1.5 × the p99 of the four seats' summed prep wall
 * time — four plans can land together and then share one event loop — is at most 3.9 s in R1–R5, 8.0 s in R6–R8, 10.7 s
 * in R9–R13, 35.4 s at the Final Assault prep and 23.7 s at the Hidden Core prep. `rounds` lists [last round, ms] (a
 * later normal round takes the last entry), `boss` / `hidden` are gd.bossRound / gd.hiddenRound, `choice` a band, 机变
 * or offer decision (a weighted draw or the window's default, far below a millisecond; the second keeps the pick ahead
 * of the turn timer). Revisit when the prep gets heavier (§37.47 doubled the rehearsal candidates).
 */
export const BOT_PREP_RESERVE_MS = Object.freeze({
  rounds: Object.freeze([Object.freeze([5, 5000]), Object.freeze([8, 9000]), Object.freeze([13, 12000])]),
  boss: 36000,
  hidden: 24000,
  choice: 1000,
});

export class MatchPrep {
  enterPrep() {
    this.phase = PHASE.PREP;
    this.sp = null;
    const alive = this.alivePlayers();
    for (const ps of alive) {
      ps.ready = false;
      beginCommandPrep(ps);
      // Items gained as the previous prep ended waited unmerged (acquireItem deferMerge), including a fusion
      // component. Merge them now, before this prep's onPrepStart grants and before the player acts — not in
      // endPrep, which runs in the same prep that granted them and would take an equipped copy off for the fight
      // about to start. releaseDeferred is this call only: a scroll's equipDirect must still see the mark.
      ps.checkItemMerges({ releaseDeferred: true });
      ps.recompute();
      try {
        this.dispatch(ps, 'onPrepStart', { round: this.round });
      } finally {
        delete ps.tempLayers;
      }
      ps.recompute();
    }
    // 被淘汰的玩家 / 观战席：进入准备阶段时**再推一次**它跟随的那块棋盘。
    // 回合开始（_startRoundAfterOffers → _followScout）那一次推送可能被上一场战斗的 m.field 顶掉 —— 客户端
    // 的 runner 在 reshow / 掉帧重进时会把「屏幕上那一场」的 meta 重新写回 store（battle/runner.js show()），
    // 于是 screen 收到的最后一条 m.field 是战斗棋盘（没有 prep:true），`followedScout` 认不出来，整个准备阶段
    // 就停在自己的空棋盘上（玩家反馈 2026-11-08：深渊回响第 15 回合的准备阶段，视角回到自己场地的主视角）。
    // 在 PREP 里再推一次（keep：本阶段已经手动选的观战对象不被覆盖）就把这条竞态关掉了。
    for (const ps of this._viewers()) this._followScout(ps, { keep: true });
    // solo / single-human matches: untimed (soloUntimed); co-op: the round's prepTime
    const secs = this.soloUntimed ? null : this.gd.prepTime(this.round);
    // 维护者 2026-11-05：**决策面板还开着就别开始倒数**。
    // 祝福三选一 / 弃选 / 刷新投票 / 深潜补给 / 盟约投影都是在 ROUND_START 阶段就开好的，
    // 那时 phase 还不是 PREP，`_echoPausePrepClock()` 什么也没做；等到进入 PREP 才设 deadline，
    // 于是面板明明还开着，右上角已经在倒数（玩家反馈）。这里把整段准备时间先扣住，
    // 等面板全部结算完由 `_echoMaybeResumePrepClock()` 接回来。
    //
    // ★ 2026-12-30 修复（玩家反馈：深渊回响准备阶段真人已准备，AI 却不自动准备）：
    //   以前这里扣住时钟后直接 `return`，把下面的 `scheduleBotPrep`（以及 markPublic / maybeEndPrep）
    //   一起跳过了 —— 只要进入 PREP 时有决策面板开着（祝福 / 补给 / 投影 / 个人选择等），AI 座位
    //   根本没被调度，整回合都不会自动准备。现在只跳过 `setDeadline`，AI 准备照常调度。
    const held = typeof this._echoHoldPrepClock === 'function' && this._echoHoldPrepClock(secs);
    if (!held) this.setDeadline(secs, () => this.prepDeadline());
    let i = 0;
    for (const ps of alive) {
      if (!ps.botControlled) continue;
      ps._botPrepAwaitingEcho = false;
      this.scheduleBotPrep(ps, i++);
    }
    this.markPublic();
    this.maybeEndPrep();
  }

  /**
   * 让一个 AI 托管座位完成准备。若深渊回响的决策面板还开着，`PlayerPrep.setReady` 会拒绝；
   * 这里记下 `_botPrepAwaitingEcho`，等面板结算完由 `resumeBotPrepsAfterEchoPanels()` 重新点准备
   * （不再重跑整段 AI 购物 / 布阵）。
   * @param {import('../PlayerState.js').PlayerState} ps
   * @returns {boolean} 是否已经 ready（或由 setReady 正常处理）
   */
  _botSeatReady(ps) {
    if (ps.ready) { ps._botPrepAwaitingEcho = false; return true; }
    if (this.phase !== PHASE.PREP || !ps.alive || !ps.botControlled) return false;
    ps.autoPickCommands();
    this.autoPickPersonalChoice(ps, 'random');
    ps.resolveTemp();
    const res = ps.setReady(true);
    if (res && res.error) {
      if (this.echoVariant === 'deepecho' && typeof this._echoChoiceOpen === 'function' && this._echoChoiceOpen()) {
        ps._botPrepAwaitingEcho = true;
        return false;
      }
      this.reportError(`bot ${ps.playerId} ready`, new Error(res.detail || res.error));
      return false;
    }
    ps._botPrepAwaitingEcho = false;
    return true;
  }

  /** 深渊回响面板全部结算完：把「准备动作已做完、只被面板拦住 ready」的 AI 座位补点准备。 */
  resumeBotPrepsAfterEchoPanels() {
    if (this.phase !== PHASE.PREP || this.ended || this.disposed) return;
    if (typeof this._echoChoiceOpen === 'function' && this._echoChoiceOpen()) return;
    for (const ps of this.alivePlayers()) {
      if (!ps.botControlled || ps.ready || !ps._botPrepAwaitingEcho) continue;
      ps._botPrepAwaitingEcho = false;
      this._botSeatReady(ps);
    }
  }

  /**
   * The bot plays a prep in three stages, every one in slices of ≤ botSliceMs wall-clock ms (one scheduler callback
   * each, so other rooms' battles and every player's requests keep flowing): economy + the default layout
   * (bot.js botPrepBeginSteps — shop decisions and layout planning, 50–120 ms late in a 4-bot match), the layout
   * rehearsal (whole simulated battles, 0.2–1 s of CPU per bot late in a match), then botPrepEndSteps (the rehearsed
   * layout, temp, Ready). The step generators run the same actions in the same order as the one-shot routine (same
   * rng draws, same decisions); in virtual time (botSliceMs unbounded) each stage runs at once. The prep ending first
   * (deadline) or a newer schedule for the seat drops the job (a step never leaves a transient board behind).
   * A rehearsal offered to the host's browser (botRehearsalDelegate, DESIGN §14 — AI teammates only) is not stepped
   * here: the job stays `pending` until MatchRehearsal accepts the host's pick (`done`, the layout ready to apply) or
   * takes it over, and only a takeover runs `job.run` — the server's slices, never a second simulation of what the host
   * already ran; a pick accepted before this driver subscribed to the job is applied just the same (`job.done`). Either
   * outcome is applied once the generator that offered the task has finished — it still places the default layout after
   * the delegation — which is why the continuation is installed here and not with the frame.
   */
  scheduleBotPrep(ps, i = 0) {
    const round = this.round;
    ps._botPrepAwaitingEcho = false;
    const token = (ps._botPrepToken = (ps._botPrepToken || 0) + 1);
    const valid = () => this.phase === PHASE.PREP && this.round === round && ps.alive && !ps.ready && ps.botControlled && ps._botPrepToken === token;
    const bounded = Number.isFinite(this.botSliceMs);
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    // Test replay ignores the wall clock and stops after the journalled step count (testSlice).
    const sliceCtl = testSlice(this);
    /** Step a generator until done or the slice budget is used; `then(value)` once it is done (null on an error). */
    const drive = (gen, label, then) => {
      const t0 = now();
      let r = null;
      try {
        do {
          r = gen.next();
          if (!r || typeof r.done !== 'boolean') throw new TypeError('Bot prep hooks must return a synchronous iterator');
          if (sliceCtl) sliceCtl.note(1);
        } while (!r.done && !(sliceCtl ? sliceCtl.wall(now() - t0, this.botSliceMs) : (bounded && now() - t0 >= this.botSliceMs))); // loop-cap: generator and the bot time slice
      } catch (e) {
        this.reportError(`bot ${ps.playerId}${label}`, e);
        then(null);
        return;
      }
      if (r.done) { then(r.value); return; }
      this.later(0, () => { if (valid()) drive(gen, label, then); });
    };
    const ready = () => {
      if (!ps.ready) this._botSeatReady(ps);
    };
    const end = (job) => {
      let gen = null;
      try { gen = this.botFor(ps).prepEnd(this, ps, job); } catch (e) { this.reportError(`bot ${ps.playerId}`, e); }
      if (!gen) { ready(); return; }
      drive(gen, '', ready);
    };
    /** The layout the finished job chose is applied in a callback of its own (bounded slices end one stage per call). */
    const finish = (job) => {
      if (bounded) this.later(0, () => { if (valid()) end(job); });
      else end(job);
    };
    /** The rehearsal's slices, once the job simulates locally (nobody answered, or the server took it over). */
    const runJob = (job) => {
      const slice = () => {
        if (!valid()) return;
        let done = true;
        try { done = job.run(this.botSliceMs, sliceCtl); } catch (e) { this.reportError(`bot ${ps.playerId} rehearsal`, e); }
        if (done) finish(job);
        else this.later(0, slice);
      };
      // bounded slices start in a callback of their own (the economy + default layout above already used this one)
      if (bounded) this.later(0, slice);
      else slice();
    };
    const begin = () => {
      if (!valid()) return;
      let gen;
      try { gen = this.botFor(ps).prepBegin(this, ps, { delegate: this.botRehearsalDelegate, pooled: !!this.simPool }); }
      catch (e) { this.reportError(`bot ${ps.playerId}`, e); end(null); return; }
      drive(gen, '', (job) => {
        if (!job) { end(null); return; }
        // A job is finished when it has nothing left to simulate: the server's own run over the candidates, or — with a
        // delegated one — the host's pick, which MatchRehearsal accepts as soon as it arrives, possibly while the
        // generator above was still placing the default layout (its `done` is already true here). Either way the layout
        // is ready: it is applied, never simulated again, and a later local run cannot overwrite the accepted pick.
        if (job.done) { finish(job); return; }
        // delegated and unanswered: MatchRehearsal calls back here — `done`, the pick already in `job.best`, nothing
        // left to simulate — or after the server took the job over, whose own slices follow; never once the prep ended.
        // The continuation is installed here rather than when the frame went out: the generator that offered the task
        // still places the default layout after the delegation returns (`applyPlanSteps`), so an outcome applied earlier
        // would set the seat Ready and drop those steps — an answer that arrived in the meantime is the `done` above.
        if (job.pending) {
          job.onSettled = () => {
            if (!valid()) return;
            if (job.done) finish(job);
            else { job.takeOver(); runJob(job); }
          };
          return;
        }
        runJob(job);
      });
    };
    this.later(this.scaled(DELAYS.BOT_ACTION + i * DELAYS.BOT_STAGGER), () => {
      if (!valid()) return;
      if (this.botFor(ps).decide?.(this, ps, { kind: 'prep', valid, complete: () => ps.ready,
        fallback: () => this.later(0, begin) })) return;
      begin();
    });
  }

  onReadyChanged(ps) {
    this.markPublic();
    void ps;
    this.maybeEndPrep();
  }

  maybeEndPrep() {
    if (this.phase !== PHASE.PREP || this._prepEndQueued) return;
    // 「暂停游戏」（投票暂停）期间不结束准备阶段：全员就绪也不能把这一回合推走（维护者 2026-11-08）
    if (this.echoPaused) return;
    const allReady = () => { const alive = this.alivePlayers(); return alive.length > 0 && alive.every((p) => p.ready); };
    if (!allReady()) return;
    const round = this.round;
    this._prepEndQueued = true;
    // 2027-01-01: the last Ready often lands inside the 100 ms m.public throttle window. Previously the
    // 0 ms endPrep callback overtook the throttled flush, so clients jumped from "3/4 ready" (PREP) straight
    // to COMBAT while the prep countdown still showed time — players read that as "not all 4 ready but it
    // auto-started". Force the all-ready PREP frame out now and give the page one throttle beat to paint it
    // before the phase changes; a player who un-readies in that window still cancels the end.
    try { this.flush(true); } catch (e) { this.reportError('flush', e); }
    // the prep deadline stays armed until the phase really ends: a player may un-ready before this runs
    this.later(DELAYS.PUBLIC_THROTTLE, () => {
      this._prepEndQueued = false;
      if (this.phase === PHASE.PREP && this.round === round && allReady()) this.endPrep();
    });
  }

  prepDeadline() {
    if (this.phase !== PHASE.PREP) return;
    for (const ps of this.alivePlayers()) {
      if (ps.ready) continue;
      ps.autoPickCommands();
      this.autoPickPersonalChoice(ps, 'random');
      ps.resolveTemp();
      ps.ready = true;
      ps.dirty();
    }
    this.endPrep();
  }

  endPrep() {
    if (this.phase !== PHASE.PREP) return;
    // 断点续玩：本回合的存档点 —— 存的是「备战已完成、结束逻辑还没改动任何东西」这一刻。
    // 本回合战斗期间掉线，恢复回来就落在这里，不用重打一遍备战。
    this._checkpoint('prep-end');
    // 挂机移出（消极游戏）：在本回合战斗开始前判定，移出可能直接结束整局。
    // 放在 checkpoint 之后 —— 断点续玩恢复的是「备战已完成」那一刻，
    // 恢复时不该重复判定一遍（否则同一个人会被判两次）。
    this._checkIdle();
    // 掉线由 AI 接管（OFFLINE_TAKEOVER_ROUNDS）：排在挂机判定之后 —— 掉线不算挂机，
    // 但连续掉线 N 个备战结束就交给 AI 打，之后才允许被「投票移出」。
    if (this.ended || this.disposed) return;
    this._checkOffline();
    if (this.ended || this.disposed || this.phase !== PHASE.PREP) return;
    // rehearsals still waiting for a host's answer die with the prep: their bots place the default layout, a late answer
    // is ignored (Match._takeOverRehearsal / MatchRehearsal) and nothing of them runs after the phase ended
    this._cancelRehearsal();
    this.setDeadline(0);
    const alive = this.alivePlayers();
    // The temp pieces due at this prep go before the <休整期结束时> effects however the prep ends (§37.356): the
    // deadline already resolved every seat that was not ready, and a 规程 seat that readied with overflow after the
    // cleanup confirmation must not carry them into a prep-end merge, a carried item's prep-end grant or a hand-count
    // gate. What arrives during the effects is due at the next prep (_tempDueNow) and stays.
    for (const ps of alive) ps.resolveTemp();
    for (const ps of alive) this.dispatch(ps, 'onPrepEnd', { round: this.round });
    for (const ps of alive) ps.endPrep();
    const r = this.round;
    // 「深渊回响」的 boss 返场节点（25 / 35 / 45…）不是原版的 gd.bossRound，必须单独判断，
    // 否则会走 startCombat() —— 而深潜 boss 回合的 `this.wave` 是 null，
    // 战斗瞬间结束、直接跳到下一层（维护者 2026-11-05 实测：25 层没打 boss 就进了 26）。
    const echoBossRound = this.echoVariant === 'deepecho'
      && typeof this._echoBossReturn === 'function' && this._echoBossReturn(r);
    const echoHiddenRound = this.echoVariant === 'deepecho'
      && typeof this._echoHiddenBossRound === 'function' && this._echoHiddenBossRound(r);
    if (r === this.gd.bossRound || echoBossRound) {
      this.hiddenLayerSum = alive.reduce((s, p) => s + p.activatedLayers(), 0);
      this.startFinalAssault(false);
    } else if (r === this.gd.hiddenRound || echoHiddenRound) {
      this.startFinalAssault(true);
    } else {
      this.startCombat();
    }
  }
}
