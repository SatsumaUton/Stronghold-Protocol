// server/match/match/phases.js — Match methods: the round flow up to the prep — INFO_CHECK, the strategy draft
// (BAND_DRAFT: one countdown of BAND_TURN_SECONDS per turn, 队友已选, the highlighted strategy on a timeout, skips),
// CUSTOM_CHECK (选择自编, only when the data has diyBringLimits), BATTLE_CHECK and ROUND_START (the round's enemies —
// a normal wave or the boss pairing — planned before the players' round start).
// Installed on Match.prototype by server/match/Match.js (a method container: never instantiated; `this` is the match).

import { PHASE, ERR } from '../../../shared/constants.js';
import { buildNormalWave, buildBossWave } from '../waves.js';
import { echoWaveGrowth, ECHO_DEEP_FROM, echoDeepWaveShape, ECHO_LAST_ROUND } from './echo.js';
import { pairPlayers, bossPairSalt } from '../finalAssault.js';
import { createRng, deriveSeed } from '../../sim/rng.js';
import { OK, fail, DELAYS, BAND_TURN_SECONDS } from './common.js';
import { SharedPool, bannedChessForBonds } from '../pool.js';
import { botPickBondGroup } from '../botBondGroups.js';
import { LEGACY_BOT } from '../botStrategyContract.js';
import { diySlot, diySlotIds } from '../../../shared/diy.js';
import { botPickDiy, checkDiyBring, defaultDiyBring } from '../../../shared/diyBring.js';

export class MatchPhases {
  enterInfoCheck() {
    this.phase = PHASE.INFO_CHECK;
    for (const ps of this.order) if (ps.botControlled) {
      this.pickBotBondGroup(ps);
      ps.infoReady = true;
    }
    // 规程 solo: the official 1/3 确认本局信息 opens with the first group already activated; the player may switch until
    // 准备就绪 (the owner's recording of 2026-11-30, 0:04 – 0:36: left group lit at once, right, left again)
    this.preselectBondGroup();
    // solo: no time limit (the player confirms); co-op: the official 25 s guard
    this.setDeadline(this.soloUntimed ? 0 : this.gd.timer('infoCheck'), () => this.enterBandDraft());
    this.markPublic();
    for (const ps of this.order) this.markPrivate(ps);
    this.flush(true);
    this.maybeEndInfo();
  }

  /**
   * An AI seat's pick (at INFO_CHECK's start, or a seat handed to the AI — 托管 — during it): the group of its plan's or
   * strategy's core. The briefing's own default (preselectBondGroup) is provisional: a seat taken over before its player
   * switched groups chooses as if nothing were chosen yet (both groups open, so its plan can see either group's cores);
   * a player's own switch stays.
   */
  pickBotBondGroup(ps) {
    const choice = this.bondChoice;
    if (!choice || this.phase !== PHASE.INFO_CHECK || this.setupVote) return;
    if (choice.picked !== null && !this._bondPreset) return;
    if (choice.picked !== null) this.applyBondGroup(null);
    this.pickBondGroup(ps, botPickBondGroup(this, ps), this.setupRevision);
  }

  /** Whether solo 规程's core group is unsettled or can still be switched (INFO_CHECK): no copies may leave the pool. */
  bondChoiceOpen() {
    return !!this.bondChoice && (this.bondChoice.picked === null || this.phase === PHASE.INFO_CHECK);
  }

  /** The official default: group 1 lit when the briefing opens (an AI seat's own pick, made first, stays).
   * `_bondPreset` (the match's own, not in m.public) marks it provisional until a player picks. */
  preselectBondGroup() {
    if (this.phase === PHASE.INFO_CHECK && !this.setupVote && this.bondChoice?.picked === null) {
      this.applyBondGroup(0);
      this._bondPreset = true;
    }
  }

  /**
   * g.bondGroup: activate one of solo 规程's two core groups — again and again while INFO_CHECK runs, until this player
   * confirms (准备就绪; the official switch, recording of 2026-11-30). Picking the active group again changes nothing.
   */
  pickBondGroup(ps, idx, revision) {
    if (this.phase !== PHASE.INFO_CHECK || this.setupVote || !this.bondChoice) return fail(ERR.WRONG_PHASE);
    if (ps.left || !this.players.has(ps.playerId)) return fail(ERR.NOT_IN_ROOM);
    if (revision !== this.setupRevision || !Number.isInteger(idx) || idx < 0 || idx > 1) return fail(ERR.BAD_TARGET);
    // a confirmed briefing keeps its group
    if (ps.infoReady && this.bondChoice.picked !== null) return fail(ERR.WRONG_PHASE);
    this.applyBondGroup(idx);
    this._bondPreset = false;
    return OK;
  }

  /**
   * Make group `idx` the active one: the other group's bonds join the drawn set (on a switch, the group left before
   * leaves it), and the banned chess, the pool and every player's provisional 自选 stock are rebuilt from that set.
   * `null` takes the choice back to none (both groups open, the match's opening state; pickBotBondGroup only).
   * No RNG or stock is consumed (bannedChessForBonds, SharedPool, buildDiyStock), so a switch leaves the match where a
   * first pick of the same group would.
   */
  applyBondGroup(idx) {
    const choice = this.bondChoice;
    if (choice.picked === idx) return;
    // INFO_CHECK has no shop roll or opening grants. Rebuild its provisional stock before the strategy draft.
    const left = choice.picked === null ? [] : choice.groups[1 - choice.picked];
    const base = this.disabledBonds.filter((b) => !left.includes(b));
    const drawn = [...base, ...(idx === null ? [] : choice.groups[1 - idx])].sort();
    const banned = bannedChessForBonds(this.gd, drawn, this.staticInactiveBonds);
    const pool = new SharedPool(this.gd, { banned });
    const off = new Set([...drawn, ...this.staticInactiveBonds]);
    const stocks = this.order.map(p => p.buildDiyStock(off));
    this.disabledBonds = drawn;
    this.bannedChess = banned;
    this.pool = pool;
    choice.picked = idx;
    for (const [i, p] of this.order.entries()) {
      p.diyStock = stocks[i].stock;
      p.diyBanned = stocks[i].banned;
      this.markPrivate(p);
    }
    this.markPublic();
  }

  maybeEndInfo() {
    if (this.phase !== PHASE.INFO_CHECK || this.setupVote || this._infoAdvanceTimer) return;
    if (this.order.every((p) => p.isBot || p.left || p.infoReady)) {
      this.setDeadline(0);
      this._infoAdvanceTimer = this.later(0, () => {
        this._infoAdvanceTimer = null;
        if (this.phase === PHASE.INFO_CHECK && !this.setupVote) this.enterBandDraft();
      });
    }
  }

  /**
   * The strategy draft (user playtest #4 item 4): ONE countdown — every turn has the same clock, BAND_TURN_SECONDS, and
   * m.public.deadline is the current turn's end (= draft.turnDeadline; the step header and the turn indicator show the
   * same number). No separate step cap: the turns bound the step (≤ (seats + skips) × turn). AI seats pick at once. A
   * turn that runs out takes the strategy the player has highlighted (g.bandFocus) while it is free, else the default
   * (timeoutBand). Solo, and any single-human match (soloUntimed): untimed. Solo also keeps seat order and has no skip.
   */
  enterBandDraft() {
    if (this.phase !== PHASE.INFO_CHECK) return;
    // the briefing opens on the first group (preselectBondGroup); kept here for a choice settled nowhere else
    if (this.bondChoice?.picked === null) this.applyBondGroup(0);
    this.phase = PHASE.BAND_DRAFT;
    // The opening is settled, so no reroll cooldown outlives this phase.
    this._rerollStartAt.clear();
    let order = this.order.map((p) => p.playerId);
    if (!this.isSolo) this.rngDraft.shuffle(order);
    order = this.humansFirst(order);
    // 并发草稿（5–20 人大厅）：所有人同时选一次，没有「跳过」这个动作
    const concurrent = this.concurrentDraft();
    const skips = this.isSolo || concurrent ? 0 : this.gd.bandDraft.skipsPerPlayer;
    const untimed = this.soloUntimed;
    this.draft = {
      order, idx: 0, picks: {}, skipsLeft: Object.fromEntries(order.map((pid) => [pid, skips])), untimed, turnDeadline: 0,
      /** playerId → the strategy highlighted in the draft screen (g.bandFocus) */
      focus: new Map(),
      ...(concurrent ? { concurrent: true } : {}),
    };
    this.setDeadline(0);
    this.startDraftTurn();
    this.markPublic();
    // 断点续玩：选人开始是一个安全点（恢复回来从这个回合的第一手接着选）
    this._checkpoint('band-draft');
  }

  /**
   * The co-op room option 「AI 队友最后选择」 (this.aiPicksLast, GitHub #338): every human seat before every AI seat, each
   * group in the order the draft drew (a stable partition applied AFTER the shuffle — no extra random draw: the order
   * with the option off is unchanged, and with it on every random stream stands where it would without it; only the
   * picks made in the new order can differ). A human is any seat that is not an AI seat (room.addBot): under AI 托管,
   * disconnected or departed it still counts as a human. Used by the strategy draft and the 机变 draft
   * (MatchSpDraft.enterSpDraft).
   * @param {string[]} order playerIds in drawn order
   * @returns {string[]}
   */
  humansFirst(order) {
    if (!this.aiPicksLast) return order;
    const bot = (pid) => !!this.players.get(pid)?.isBot;
    return [...order.filter((pid) => !bot(pid)), ...order.filter(bot)];
  }

  draftTurn() {
    const d = this.draft;
    if (!d || d.concurrent) return null;   // 并发草稿没有「当前这一位」
    return d.order[d.idx] ?? null;
  }

  /** Real ms of one strategy-draft turn (BAND_TURN_SECONDS × timerScale). */
  bandTurnMs() { return this.scaled(BAND_TURN_SECONDS * 1000); }

  startDraftTurn() {
    const d = this.draft;
    if (d.concurrent) { this._concurrentBandStep(); return; }
    this.cancel(this._turnTimer);
    this._turnTimer = null;
    if (this.test) this.setDeadline(0);
    while (d.idx < d.order.length && d.picks[d.order[d.idx]]) d.idx++; // loop-cap: draft order
    if (d.idx >= d.order.length) {
      d.turnDeadline = 0;
      this.deadline = 0;
      this.later(0, () => this.finishBandDraft(false));
      return;
    }
    const token = ++this._turnToken;
    if (!d.untimed) {
      const ms = this.bandTurnMs();
      d.turnDeadline = this.sched.now() + ms;
      // the step's countdown IS the turn's (one number everywhere)
      this.deadline = d.turnDeadline;
      const expire = () => {
        if (this.phase !== PHASE.BAND_DRAFT || token !== this._turnToken) return;
        const pid = this.draftTurn();
        if (pid) this._applyBand(this.players.get(pid), this.timeoutBand(pid));
      };
      if (this.test) { this.setDeadline(ms / 1000 / (this.timerScale || 1), expire); d.turnDeadline = this.deadline; }
      else this._turnTimer = this.later(ms, expire);
    } else {
      d.turnDeadline = 0;
      this.deadline = 0;
    }
    const cur = this.players.get(this.draftTurn());
    if (cur && cur.botControlled) this.scheduleBandBot();
    this.markPublic();
  }

  /**
   * 5–20 人大厅的并发草稿：**所有座位同时各选一次**，整个阶段共用一个倒计时。
   *
   * 这是本服 0.3.3 之前的实现，升级上游时被整段丢掉（`Match.concurrentDraft()` 和
   * `views.js` 的 `d.concurrent` 都还在，只有这里的执行逻辑没了），
   * 于是大房间退回成「一个一个按顺序选」——玩家反馈的正是这个。
   */
  _concurrentBandStep() {
    const d = this.draft;
    if (d.done) return;
    // 所有人都选完了：结束本阶段
    if (d.order.every((pid) => d.picks[pid])) {
      d.done = true;
      this.cancel(this._turnTimer);
      this._turnTimer = null;
      d.turnDeadline = 0;
      this.setDeadline(0);
      this.later(0, () => this.finishBandDraft(false));
      this.markPublic();
      return;
    }
    // 第一次进入：起一个覆盖整个阶段的倒计时
    if (!d.armed) {
      d.armed = true;
      const token = ++this._turnToken;
      if (!d.untimed) {
        const ms = this.bandTurnMs();
        d.turnDeadline = this.sched.now() + ms;
        this.deadline = d.turnDeadline;
        // 超时：所有还没选的人各自按 timeoutBand 兜底（高亮的策略优先，否则默认且尽量不重复）
        const expire = () => {
          if (this.phase !== PHASE.BAND_DRAFT || token !== this._turnToken || this.draft !== d) return;
          for (const pid of d.order) if (!d.picks[pid] && this.players.get(pid)) this._applyBand(this.players.get(pid), this.timeoutBand(pid));
        };
        if (this.test) { this.setDeadline(ms / 1000 / (this.timerScale || 1), expire); d.turnDeadline = this.deadline; }
        else this._turnTimer = this.later(ms, expire);
      } else {
        d.turnDeadline = 0;
        this.setDeadline(0);
      }
    }
    // 让还在等的 AI / 托管座位立刻出手（真人不受影响，各选各的）
    const deciding = d.order.filter((pid) => !d.picks[pid]).map((pid) => this.players.get(pid));
    const humansDeciding = deciding.some((p) => p && !p.isBot);
    for (const ps of deciding) {
      if (ps && ps.botControlled && (!this.aiPicksLast || !ps.isBot || !humansDeciding)) this.scheduleBandBot(ps);
    }
    this.markPublic();
  }

  /** An AI seat's (or an AI 托管 seat's) turn: it picks at once (user playtest #4 item 4 — nobody waits on the AI). */
  scheduleBandBot(target = null) {
    const token = this._turnToken;
    const d = this.draft;
    // 并发草稿：每个座位只排一次（避免重复排队）
    if (d?.concurrent) {
      if (!target || d.botQueued?.has(target.playerId)) return;
      (d.botQueued ||= new Set()).add(target.playerId);
    }
    this.later(0, () => {
      if (d?.concurrent) d.botQueued.delete(target.playerId);
      if (this.phase !== PHASE.BAND_DRAFT || token !== this._turnToken || this.draft !== d) return;
      const ps = d.concurrent ? target : this.players.get(this.draftTurn());
      if (!ps || !ps.botControlled) return;
      if (d.picks[ps.playerId]) return;
      // 房主给这个 AI 座位指定了策略（room.setBotBand）：它直接拿那个，
      // 而且该策略一直为它保留着（见 bandTaken / reservedBands），所以此刻仍然可选。
      const own = this.designatedBand(ps);
      if (own) { this._applyBand(ps, own, { dedupe: true }); return; }
      // a co-op seat gone before its pick has no game of its own to play: whatever strategy plays the AI seats, it drafts
      // by the team's rule (botPickBand's departedWeight: Touch while nobody else holds it, never 歌利亚; §37.65)
      const bot = !this.isSolo && ps.alive === false ? LEGACY_BOT : this.botFor(ps);
      const fallback = () => {
        // a strategy a teammate already took is not selectable (队友已选): the bot re-draws, else the first free one.
        // 「允许重复选择策略」开着时 bandTaken 恒为 false，AI 就按自己的意愿挑（可能与人重复）—— 与本服原始设计一致。
          let id = bot.pickBand(this, ps);
          for (let k = 0; k < 8 && this.bandTaken(id, ps.playerId); k++) id = bot.pickBand(this, ps);
        if (this.bandTaken(id, ps.playerId)) id = this.gd.bandIds().find((b) => !this.bandTaken(b, ps.playerId)) || id;
        this._applyBand(ps, id, { dedupe: true });
      };
      if (bot.decide?.(this, ps, { kind: 'band',
        valid: () => this.phase === PHASE.BAND_DRAFT && token === this._turnToken,
        complete: () => token !== this._turnToken || !!this.draft?.picks[ps.playerId], fallback })) return;
      fallback();
    });
  }

  /**
   * Whether `bandId` was already picked by another player of this draft. Research 09 §5 / DESIGN §14 corrections:
   * the strategy draft marks a teammate's pick as 队友已选 and it cannot be chosen again (co-op). The automatic
   * assignments — a turn that runs out, the AI's pick (also for a departed seat, scheduleBandBot) — obey the same rule:
   * see timeoutBand / defaultBand.
   */
  bandTaken(bandId, playerId) {
    if (this.allowRepeat) return false;
    const picks = this.draft?.picks || {};
    for (const [pid, id] of Object.entries(picks)) if (pid !== playerId && id === bandId) return true;
    // 房主给别的 AI 座位指定的策略（room.setBotBand）也算「已被占」，
    // 直到那个座位真的选走它为止 —— 否则玩家能抢先选掉，指定就落空了。
    for (const [pid, id] of this.botBands || []) if (pid !== playerId && id === bandId && !picks[pid]) return true;
    return false;
  }

  /**
   * The designated strategies still held (room.setBotBand): bandId → the AI seat's playerId, for every AI seat that has
   * not picked yet; {} when repeats are allowed (「允许重复选择策略」). m.public draft.reserved.
   * 客户端用它把「已经指定给某个 AI」的策略标出来，不让玩家误以为可以选。
   * @returns {Record<string, string>}
   */
  reservedBands() {
    const out = {};
    if (this.allowRepeat) return out;
    const picks = this.draft?.picks || {};
    for (const [pid, id] of this.botBands || []) if (!picks[pid]) out[id] = pid;
    return out;
  }

  /**
   * The strategy the host designated for this AI seat (room.setBotBand) while it can take it — allowed by the mode and
   * held by nobody else —, else null (the seat picks as without the option).
   * @param {any} ps
   * @returns {string | null}
   */
  designatedBand(ps) {
    const id = ps && this.botBands?.get(ps.playerId);
    return id && this.gd.bandAllowed(id) && !this.bandTaken(id, ps.playerId) ? id : null;
  }

  /**
   * The strategy an automatic assignment gives `playerId` (a departing seat; a timed-out turn without a usable
   * highlight, timeoutBand): the official default 「华法琳」 (bandDraft.timeoutBandId) while no teammate holds it, else the
   * first strategy of the mode (sortId order, gd.bandIds) that nobody else picked — never a duplicate (队友已选; the
   * client shows the same choice: public/js/screens/bandDraft.js timeoutBand). Solo drafts have no teammates, so it is
   * always the default.
   * @param {string} playerId
   */
  defaultBand(playerId) {
    const def = this.gd.bandDraft.timeoutBandId;
    if (!this.bandTaken(def, playerId)) return def;
    return this.gd.bandIds().find((b) => !this.bandTaken(b, playerId)) || def;
  }

  /**
   * What a turn that runs out assigns (user playtest #4 item 4): the strategy the player has highlighted in the draft
   * screen (g.bandFocus — the detail pane's band, the one 确认选择 would take) while it is allowed and no teammate holds
   * it, else defaultBand.
   * @param {string} playerId
   */
  timeoutBand(playerId) {
    const f = this.draft && this.draft.focus instanceof Map ? this.draft.focus.get(playerId) : null;
    // 玩家高亮的这个就是他想要的：allowRepeat 下允许它和队友重复（不算「自动」），
    // 没高亮才退到 defaultBand，那里才会去重。
    if (typeof f === 'string' && this.gd.bandAllowed(f) && !this.bandTaken(f, playerId)) return f;
    return this.defaultBand(playerId);
  }

  /**
   * g.bandFocus { bandId? }: the strategy the player highlights in the draft screen (any time before its pick; also
   * while waiting for its turn). A missing / null bandId clears it. Only a timed-out turn reads it (timeoutBand).
   */
  bandFocus(ps, bandId) {
    if (this.phase !== PHASE.BAND_DRAFT || !this.draft) return fail(ERR.WRONG_PHASE);
    const d = this.draft;
    if (d.picks[ps.playerId]) return fail(ERR.ALREADY);
    if (!(d.focus instanceof Map)) d.focus = new Map();
    if (bandId == null) { d.focus.delete(ps.playerId); return OK; }
    if (typeof bandId !== 'string' || !this.gd.bandAllowed(bandId)) return fail(ERR.BAD_TARGET);
    d.focus.set(ps.playerId, bandId);
    return OK;
  }

  pickBand(ps, bandId) {
    if (this.phase !== PHASE.BAND_DRAFT || !this.draft) return fail(ERR.WRONG_PHASE);
    if (this.draft.picks[ps.playerId]) return fail(ERR.ALREADY);
    // 并发草稿里人人都是「当前位」，没有轮次限制
    if (!this.draft.concurrent && this.draftTurn() !== ps.playerId) return fail(ERR.NOT_YOUR_TURN);
    if (typeof bandId !== 'string' || !this.gd.bandAllowed(bandId)) return fail(ERR.BAD_TARGET);
    if (this.bandTaken(bandId, ps.playerId)) return fail(ERR.BAD_TARGET, '队友已选'); // i18n-ignore: developer detail (players see ERR_TEXT)
    this._applyBand(ps, bandId);
    return OK;
  }

  _applyBand(ps, bandId, { dedupe = false } = {}) {
    const d = this.draft;
    if (!d || !ps || d.picks[ps.playerId]) return;
    let id = this.gd.bandAllowed(bandId) ? bandId : this.defaultBand(ps.playerId);
    // dedupe 只出现在自动分配路径上（超时 / 掉线托管）：避开队友已选的，给玩家一个有区分度的兜底。
    // allowRepeat 打开时 bandTaken 恒为 false，所以这里自然不生效。
    if (dedupe && this.bandTaken(id, ps.playerId)) id = this.gd.bandIds().find((b) => !this.bandTaken(b, ps.playerId)) || id;
    d.picks[ps.playerId] = id;
    ps.bandId = id;
    // the strategy's starting LP is a living seat's: one gone before its pick (its turn is the AI's) keeps the 0 it left
    // with (_quit), in m.public and the result as well (§37.65)
    if (ps.alive) ps.lp = this.gd.startLp(id);
    this.markPrivate(ps);
    this.markPublic();
    this.startDraftTurn();
  }

  skipBand(ps) {
    if (this.phase !== PHASE.BAND_DRAFT || !this.draft) return fail(ERR.WRONG_PHASE);
    const d = this.draft;
    if (this.isSolo) return fail(ERR.WRONG_PHASE, 'no skip in solo');
    if (d.picks[ps.playerId]) return fail(ERR.ALREADY);
    // 并发草稿没有「跳过」：没有人排在后面等你让位
    if (d.concurrent) return fail(ERR.WRONG_PHASE, 'no skip in a concurrent draft');
    if (this.draftTurn() !== ps.playerId) return fail(ERR.NOT_YOUR_TURN);
    if (!(d.skipsLeft[ps.playerId] > 0)) return fail(ERR.ALREADY, 'no skip left');
    if (d.order.length - d.idx <= 1) return fail(ERR.BAD_TARGET, 'nobody to pass to');
    d.skipsLeft[ps.playerId]--;
    d.order.splice(d.idx, 1);
    // the skipper goes to the end; with 「AI 队友最后选择」 to the end of the humans still to pick — behind them, ahead of
    // the AI seats — and to the very end only when no other human is left to pass to [ASSUMED: the option's intent,
    // humans before AI, kept through a skip; no source, a remake option]
    let at = d.order.length;
    if (this.aiPicksLast) {
      for (let j = d.order.length - 1; j >= d.idx; j--) {
        if (!this.players.get(d.order[j])?.isBot) { at = j + 1; break; }
      }
    }
    d.order.splice(at, 0, ps.playerId);
    this.startDraftTurn();
    return OK;
  }

  finishBandDraft(timeout) {
    if (this.phase !== PHASE.BAND_DRAFT) return;
    this.cancel(this._turnTimer);
    this._turnTimer = null;
    for (const ps of this.order) {
      if (!this.draft.picks[ps.playerId]) {
        // one after another in seat order, so each default sees the ones assigned before it (no duplicates)
        const id = this.defaultBand(ps.playerId);
        this.draft.picks[ps.playerId] = id;
        ps.bandId = id;
        if (ps.alive) ps.lp = this.gd.startLp(id); // a seat gone before its pick keeps its 0 (_applyBand)
      }
      this.markPrivate(ps);
    }
    void timeout;
    if (this.gd.diyBringLimits) this.enterCustomCheck();
    else this.enterBattleCheck();
  }

  _diyOff() { return new Set([...this.disabledBonds, ...this.staticInactiveBonds]); }

  /** Bond-excluded slot ids of this player's current roster (the cards 选择自编 greys out). */
  _diyBannedSlots(ps) {
    const off = this._diyOff();
    const banned = [];
    for (const slotId of Object.keys(ps?.diy || {})) {
      const rec = ps._diyRecords.get(slotId);
      if (rec && this.gd.bondsExclude(rec, off)) banned.push(slotId);
    }
    return banned;
  }

  /**
   * The bring for a controlled seat: a bot's ranked picks, or the first legal slots for a player who enabled autoplay
   * [ASSUMED]. An empty bot roster is synthesized first. A live human who does not confirm brings nothing.
   * @param {any} ps
   * @returns {string[]}
   */
  _diyChoice(ps) {
    const limits = this.gd.diyBringLimits;
    const off = this._diyOff();
    if (ps.isBot && Object.keys(ps.diy || {}).length === 0) ps.synthesizeBotRoster(off, limits);
    const data = this.gd.raw;
    const tierOf = (id) => diySlot(id, data)?.tier ?? null;
    const order = diySlotIds(data);
    const ctx = { roster: ps.diy || {}, banned: this._diyBannedSlots(ps), limits, tierOf };
    if (ps.isBot) {
      return botPickDiy(order, {
        ...ctx,
        rank: (id) => {
          const rec = ps._diyRecords.get(id);
          const bonds = Array.isArray(rec?.bonds) ? rec.bonds : [];
          return { count: bonds.filter((b) => !off.has(b)).length, charId: ps.diy[id]?.charId || '' };
        },
      });
    }
    return defaultDiyBring(order, ctx);
  }

  _applyDiyBring(ps, slots) {
    if (!ps || ps.diyBring != null) return;
    ps.diyBring = Object.freeze([...slots]);
    const built = ps.buildDiyStock(this._diyOff());
    ps.diyStock = built.stock;
    ps.diyBanned = built.banned;
    this.markPrivate(ps);
  }

  /**
   * 选择自编. Bot-controlled seats confirm immediately.
   * [ASSUMED] Solo and a lone human are untimed, like the other decision steps. Co-op with two or more humans uses
   * the enter-step seconds (30 on 规程).
   */
  enterCustomCheck() {
    if (!this.gd.diyBringLimits) { this.enterBattleCheck(); return; }
    this.phase = PHASE.CUSTOM_CHECK;
    for (const ps of this.order) {
      if (ps.botControlled) this._applyDiyBring(ps, this._diyChoice(ps));
    }
    this.setDeadline(this.soloUntimed ? 0 : this.gd.customCheckSeconds(), () => this.finishCustomCheck(true));
    this.markPublic();
    for (const ps of this.order) this.markPrivate(ps);
    this.flush(true);
    this.maybeEndCustom();
  }

  /**
   * g.diyBring { slots }: confirm the slots this match brings. Any illegal slot refuses the whole list.
   * An empty list is 禁用自选.
   * @param {any} ps
   * @param {string[]} slots
   */
  confirmDiyBring(ps, slots) {
    if (this.phase !== PHASE.CUSTOM_CHECK || !this.gd.diyBringLimits) return fail(ERR.WRONG_PHASE);
    if (!ps || ps.left || ps.spectator || !this.players.has(ps.playerId)) return fail(ERR.NOT_IN_ROOM);
    if (ps.diyBring != null) return fail(ERR.ALREADY);
    const data = this.gd.raw;
    const res = checkDiyBring(slots, {
      roster: ps.diy || {},
      banned: this._diyBannedSlots(ps),
      limits: this.gd.diyBringLimits,
      tierOf: (id) => diySlot(id, data)?.tier ?? null,
    });
    if (!res.ok) return fail(res.error === 'BAD_MSG' ? ERR.BAD_MSG : ERR.BAD_TARGET, res.detail);
    this._applyDiyBring(ps, res.slots);
    this.markPublic();
    this.maybeEndCustom();
    return OK;
  }

  maybeEndCustom() {
    if (this.phase !== PHASE.CUSTOM_CHECK || this._diyAdvanceTimer) return;
    if (!this.order.every((p) => p.diyBring != null || p.left)) return;
    this.setDeadline(0);
    this._diyAdvanceTimer = this.later(0, () => {
      this._diyAdvanceTimer = null;
      if (this.phase === PHASE.CUSTOM_CHECK) this.finishCustomCheck(false);
    });
  }

  finishCustomCheck(timeout) {
    if (this.phase !== PHASE.CUSTOM_CHECK) return;
    this.cancel(this._diyAdvanceTimer);
    this._diyAdvanceTimer = null;
    void timeout;
    for (const ps of this.order) {
      if (ps.diyBring == null) this._applyDiyBring(ps, ps.botControlled ? this._diyChoice(ps) : []);
    }
    this.enterBattleCheck();
  }

  enterBattleCheck() {
    this.phase = PHASE.BATTLE_CHECK;
    this.setDeadline(this.gd.timer('battleCheck'), () => this.afterBattleCheck(), { silent: this.soloUntimed });
    this.markPublic();
  }

  /**
   * BATTLE_CHECK is over: R1 is about to begin. A plugin window declared at `battleCheck` for this round opens here —
   * "before the round begins", the host's own step first (docs/PLUGINS.md §10b) — and holds R1 back until it closes; a
   * content set without a window continues exactly as before (`openOfferWindow` returns before it touches anything).
   */
  afterBattleCheck() {
    this.startRound(1);
  }

  startRound(r, afterStart = null) {
    // Every round, including boss rounds. [ASSUMED] Expire nonblocking windows at the next round.
    for (const w of this.offerWin) this._closeOffer(w);
    this.offersDispose(); // A test-console round jump must discard the older continuation too.
    const step = () => { this._startRoundAfterOffers(r); afterStart?.(); };
    if (this.openOfferWindow('battleCheck', r) !== 'open') { step(); return; }
    this._offerResume = step;
  }

  _startRoundAfterOffers(r) {
    this.phase = PHASE.ROUND_START;
    this.round = r;
    this.fields = [];
    this.watchers.clear();
    this.unitePlan = null;
    this.uniteResultView = null;
    this.sp = null;
    this.wave = null;
    this.bossWaves = null;
    this.bossPairsRound = null;
    // 「深渊回响」的返场 boss（25 / 35 / 45…）打完之后必须把 boss 战的**团队血池**复位
    // （维护者 2026-11-05 实测：67 层队友死亡救不了，界面提示「本局模拟已经结束，无法救援」）。
    // teamLp 一旦残留成数字，`revivalWindowOpen()`、settle 的 canRescue、`_revivalDeathReason()`
    // 都会一直按「boss 战」处理 —— 原版只打一次 boss 所以从来没暴露，深潜的 boss 回合会反复出现。
    // 例外：R14 → R15 的隐藏核心沿用上一场的 teamLp（startFinalAssault(true) 不重新开池）。
    if (this.teamLp != null && r !== this.gd.hiddenRound) this.teamLp = null;
    const alive = this.alivePlayers();
    // the round's enemies (shared composition, generated now so the prep preview is exact). Planned BEFORE the players'
    // round start: its recompute() checks the board on the field the player deploys on this round (deployFieldOf reads
    // the boss pairing), so R14 → R15 never re-checks a boss-field board against the normal field (user playtest #5
    // item 7). rngWaves is used only here, so the order leaves every random stream unchanged.
    // 「深渊回响」: a dive round is never a boss round — the line below would otherwise hit R15 for a team that never
    // reached the hidden core (boss map and boss wave with no boss on the field, DESIGN-ABYSS.md「深潜的回合语义」) —
    // and its wave template comes from the cycling data round while its enemy scaling stays on the display round.
    const dive = this._echoDiveRound(r);
    // 深潜的固定节点（R20 / R25 / R30 / R35…）放**强化 boss 返场**；其余深潜回合一律普通战场
    const echoBoss = dive && (this._echoBossReturn(r) || this._echoHiddenBossRound(r));
    const isBoss = echoBoss || (!dive && (r === this.gd.bossRound || r === this.gd.hiddenRound));
    // 排异到期要在**每一层**都检查（boss 层不走 _echoRefreshCurses，2026-11-05 实测漏掉）
    if (dive) {
      const dd = this._echoDepth(r);
      if (typeof this._echoExpireBondBans === 'function') this._echoExpireBondBans(dd);
      if (typeof this._echoExpireDeployBans === 'function') this._echoExpireDeployBans(dd);
    }
    if (isBoss) {
      // 特殊回合的入场播报（2026-11-05）：boss 返场 / 隐藏核心也要在**准备阶段**告诉玩家
      if (dive) this._echoAnnounceRoundKind(r);
      this._planBossWaves();
    } else if (dive) {
      // 深潜：波次模板查循环的数据回合，缩放仍按显示回合（见 buildNormalWave 的 dataRound）；
      // 怪种组合从模板库抽（每回合 10 套变体随机一套），精英每 3 个深潜回合一次。
      // 诅咒「滞重」（timeMul 0.9）：本回合时限乘系数；「蜂拥」（budgetMul）加厚出怪预算。
      // 先刷新本回合的诅咒（固定回合 + 随机回合诅咒），后面的波次/时限都吃它。
      this._echoRefreshCurses(r);
      const curseFx = this._echoCurseFx();
      const echoTimeMul = curseFx.timeMul;
      const deepWave = this._echoDepth(r) >= ECHO_DEEP_FROM;
      // 2026-12-11（服主：怪变多后时间要够出完 + 打得完）：按**原版最后一关**的节奏
      // 230 秒 / 69 只 = 3.333 秒/只 给时间；旧的 230/112（≈2.05 秒/只）在深层不够。
      // 「蜂拥」等诅咒会把只数乘大，时限跟着实际只数走，不能只按基础 shape 算。
      const echoUnitMul = Number(curseFx.budgetMul) > 0 ? Number(curseFx.budgetMul) : 1;
      const echoUnits = Math.round(echoDeepWaveShape(this._echoDepth(r)).units * echoUnitMul);
      const echoBaseLimit = deepWave
        ? Math.round((230 / 69) * echoUnits)
        : this.gd.combatTimeLimit(this._echoDataRound(r));
      this.wave = this._echoChallengeBoost(buildNormalWave(this.gd, this.rngWaves, this.factions, r, {
        dataRound: this._echoDataRound(r),
        // 1–15 层：以原版同回合的形状为底，再乘 echoWaveGrowth（小系数加码）。旋钮在 echo.js 的 ECHO_EARLY_GROWTH。
        // 16 层以后这两项不再决定只数（由 echoWaves 的 echoDeepWaveShape 按深度设计），只保留给
        // echoGrowth > 1 的判据与预算参数。
        // 1-15 层：走原版生成机制（buildNormalWave + 预生成的 pick），不进 echoRandomWave
        ...(this._echoDepth(r) <= 15
          ? { pick: this._echoPickVariant(this._echoDataRound(r)) }
          : { echoGrowth: echoWaveGrowth(this._echoDepth(r)), echoShapeScale: echoWaveGrowth(this._echoDepth(r)) }),
        // 「蜂拥」：深层只数按深度设计（echoDeepWaveShape），用单独的乘数加厚
        echoUnitMul: curseFx.budgetMul,
        echoDepth: this._echoDepth(r),
        echoPoolRound: Math.max(1, (this.gd.bossRound || 14) - 1),
        // 池子分档（维护者 2026-11-04）：1–15 层用「原版该回合的模板变体」；
        // 16 层以后走全敌人表（含跨版本并入的怪），只数仍由 echoDeepWaveShape 按深度设计。
        // 全表池子（含跨版本）：低层由血量闸控制强度
        // ★ 2026-12-07（维护者）：模板按**对应回合**取（横向汇总同一回合的跨版本变体），
        //   不跨回合混抽。1–13 层（以及 16 层以后循环到的数据回合 1–13）都用该回合自己的模板；
        //   全局种子（全敌人表随机组合）不再覆盖回合模板 —— 否则第 N 层抽到的其实是 1–13 回合的随机混合，
        //   看起来像「没有回合对齐」。
        // ★ 2026-12-10（玩家：后面出怪重复）：回合模板的怪种是固定的（同回合变体只改数量），
        //   只留它会让 16 层以后整段只有 2–6 种怪。所以**深层**把全表种子模板也作为候选并入
        //   （`echoSkipSeeds: !deepWave`），回合模板仍是候选之一，且 1–15 层不受影响
        //   （它们根本不进 echoRandomWave）。
        echoPoolAll: deepWave,
        echoPoolRoundOnly: false,
        echoTemplates: true,
        echoTemplatesAny: false,
        echoSkipSeeds: !deepWave,
        // 16 层以后两个出怪点都要用（维护者 2026-11-05）
        echoAllRoutes: deepWave,
        // 16 层以后每层的规模按深度设计（echoWaves.echoDeepWaveShape），时限也固定成最后一关的时长，
        // 免得轮回到数据回合 1 时只有 90 秒却要放 110 只（维护者 2026-11-04 §6）。
        // 1–15 层不传：它们仍用原版同回合的时限。
        // 16 层以后：时限按**原版最后一关的比例**随出怪量增长（原版 R13 = 230 秒 / 69 只），
        // 而不是固定 230 秒 —— 怪变多了，时间也要跟着多（维护者 2026-11-05；2026-12-11 改为 230/69，
        // 保证 1239 只的 231 层拿到约 4130 秒；同场最多 240 只（清掉再出），剩下的在队列里等。
        ...(deepWave || echoTimeMul !== 1
          ? { echoTimeLimitSec: Math.max(30, Math.round(echoBaseLimit * echoTimeMul)) }
          : {}),
        // 按钱出怪：用存活玩家的平均资金作为这一波的强度基准（维护者 2026-11-04）
        echoFunds: alive.length
          ? alive.reduce((sum, ps) => sum + (Number(ps.funds) || 0), 0) / alive.length
          : 0,
        echoElite: this._echoEliteCount(r),
        // 挑战关（深度 5 / 10）：不出 boss，换成更强的精英
        echoChallenge: this._echoChallengeRound(r),
      }), r);
    } else {
      this.wave = buildNormalWave(this.gd, this.rngWaves, this.factions, r);
    }
    // 深潜：频次怪降血（普通波与 boss 返场都吃，维护者 2026-11-05）
    if (dive && typeof this._echoSanitizeSpawns === 'function') this._echoSanitizeSpawns(this.wave);
    // 飞行怪不能沿「起点→终点」直线穿场（维护者 2026-11-05）
    if (dive && typeof this._echoFixFlyRoutes === 'function') this._echoFixFlyRoutes(this.wave);
    if (dive && typeof this._echoTuneHitCount === 'function') this._echoTuneHitCount(this.wave);
    // the dive's erosion words of this round (null on every other round, and on every other room)
    this._echoRollWords(r);
    // 「深渊回响」的祝福三选一：深潜里每 5 个回合开一次（echoBlessing.js；普通房间直接返回 null）
    // 先自愈一次「持有数超过上限」的存档状态（维护者 2026-11-09）：重连读档 / 诅咒或名额从别处变化之后，
    // 超出上限的祝福不会自己消失，也不能由服务端替玩家丢 —— 开一次「舍弃一个」面板交还给玩家。
    if (typeof this._echoHealBlessingCap === 'function') this._echoHealBlessingCap();
    this._echoMaybeOfferBlessing(r);
    // 深潜的悬赏：每 5 个深潜回合一次，目标从**刚生成的波次**里现抽（echoBounty.js）
    this._echoMaybeGrantBounty(r);
    // 深潜的免费刷新上限（只在深潜里裁；普通房间不动）
    this._echoClampFreeRefreshes();
    // 深潜补给（16 层起）：每层给每名玩家一次个人三选一
    if (typeof this._echoOpenSupply === 'function') this._echoOpenSupply();
    // 「盟约投影」（16 层起每 10 层一次的三选一，2026-11-07 起每人各自选）：与补给/祝福串行，面板一次只弹一个
    if (typeof this._echoOpenProjection === 'function') this._echoOpenProjection();
    // 深层后期操作（2026-12-27）：深渊抉择 / 悬赏合同 / 深渊工坊 / 祝福融合 / 符文清理
    if (typeof this._echoLateOnRoundStart === 'function') this._echoLateOnRoundStart(r);
    this._echoMaybeLootRefresh(r);
    for (const ps of alive) ps.startRound(r);
    for (const ps of alive) this.dispatch(ps, 'onRoundStart', { round: r });
    // an eliminated player's pending 信标 gift still goes to its teammate (effects flagged afterElimination; GitHub #86)
    for (const ps of this.order) {
      if (ps.alive) continue;
      try { this.dispatcher.dispatchEliminated(ps, 'onRoundStart', { round: r }); } catch (e) { this.reportError('dispatch onRoundStart (eliminated)', e); }
    }
    for (const ps of alive) ps.recompute();
    this.setDeadline(DELAYS.ROUND_START / 1000, () => this.afterRoundStart(), { silent: this.soloUntimed });
    this.markPublic();
    // 断点续玩：上一回合的结算（完美连胜 / 完美对战 / 伤害与金币等 stats）在这之前已经写进每个玩家，
    // 这里是第一个安全点（ROUND_START，canSnapshot 认这个阶段），立刻存一份：
    //   * 崩溃 / 重启发生在结算之后、下一个 10 秒定时存档之前时，读档回到「下一回合开始」，
    //     而不是回到这回合开战前、再重打一遍 —— 玩家刚拿到的「连续完美对战」标记不会在读档后少一截；
    //   * 战斗途中崩溃仍是「备战结束」的那份（更早、且带 replay），不受影响。
    this._checkpoint('round-start');
    // eliminated humans and spectator seats scout the board of the player they follow through the round's prep, not
    // their own empty board (community report of 2026-10-06, item 56; MatchWatch._followScout)
    for (const ps of this._viewers()) this._followScout(ps);
  }

  /** The round's pairs and their templates, generated before the prep preview / board validation. */
  _planBossWaves() {
    const r = this.round;
    // 深潜的 boss 返场（深度 5 / 10 / 15 / 25…）：这些回合没有自己的 roundCfg（数据表只到 15），
    // 模板借 `_echoBossTemplateRound()`（旧入口=深潜起点−1；从第 1 回合就深潜时=官方最后一关），
    // ⚠ 缩放**不再按深度递增**：维护者 2026-11-05 要求 boss 血量用官方最后一关的原始值，
    // 深潜 25/35/45 的返场 boss 与 R15 的 boss 同一套血量（否则深层 boss 变成打不动的墙）。
    const cfgRound = this._echoDiveRound(r) ? this._echoBossTemplateRound() : null;
    const eff = cfgRound ?? r;
    const hidden = eff === this.gd.hiddenRound && eff !== this.gd.bossRound;
    // 深潜：隐藏核心层用 hiddenBossId，返场层用随机 boss（含隐秘核心那只），其余用 R14 的 boss；
    // 普通房间沿用原来的判定。波次 / 共享血池 / 准备面板三处必须是同一个 id，所以统一走 _echoBossIdFor。
    const bossId = this.echoVariant === 'deepecho'
      ? this._echoBossIdFor(r)
      : (hidden ? this.hiddenBossId : this.bossId);
    // Pairing uses an independent seeded draw, consuming no shop, wave, draft or battle randomness. The Hidden Core
    // draws its pairs and sides anew (GitHub #845: the official R15 of BV1VCXyBjEN1 p1 pairs 1-2 / 3-4 after an R14 of
    // 1-4 / 2-3; DESIGN §35.27, superseding §30.12's kept partners) from a stream of its own, so the Final Assault's
    // draw is unchanged; a player who changes half keeps the board (bossFieldPlacement mirrors it, the halves' deploy
    // maps are identical). Only the round's first plan draws anew: a re-plan after a departure in its round start, 机变
    // draft or prep (platform.js _quit) keeps the intact pairs and re-pairs the orphan, as the Final Assault does.
    const fresh = hidden && this.bossPairsRound !== r;
    const groups = pairPlayers(this.alivePlayers(), createRng(deriveSeed(this.seed, bossPairSalt(this.gd, r))), fresh ? null : this.bossPairs);
    this.bossPairs = groups.map(g => g.map(p => p.playerId));
    this.bossPairsRound = r;
    this.bossWaves = groups.map((g) => ({
      players: g.map((p) => p.playerId),
      // 深潜的返场 boss：用 boss 专用曲线（_echoBossScale，随深度递增；与共享血池同源）
      wave: buildBossWave(this.gd, this.rngWaves, this.factions, r, { ...(this.echoVariant === 'deepecho' && this._echoDepth(r) > ECHO_LAST_ROUND ? { scale: this._echoBossScale(r) } : {}), bossId, solo: this.isSolo || g.length === 1, cfgRound }),
    }));
    // 深潜的首领 / 隐藏核心波次也要过飞行路线兜底：原版隐藏核心模板里 enemy_9014/9015 的路线没有航点，
    // 以前只对普通 this.wave 调 _echoFixFlyRoutes，bossWaves 里的飞行单位会沿起点→终点直线穿场。
    if (this.echoVariant === 'deepecho' && typeof this._echoFixFlyRoutes === 'function') {
      for (const g of this.bossWaves) if (g && g.wave) this._echoFixFlyRoutes(g.wave);
    }
  }

  afterRoundStart() {
    if (this.gd.spRounds().includes(this.round)) this.enterSpDraft();
    else this.beforePrepOffers();
  }

  beforePrepOffers() {
    // The official round start and its draw/draft finish first; only entering prep waits.
    this.sp = null;
    const step = () => this.enterPrep();
    // ★ 2026-11-29（维护者：16 层引导要「多人模式下所有人都点确认才继续，且不会卡住玩家」）：
    //   深潜 16 层的引导本身也是一个**阻塞窗口**：所有人点完才进 prep（= 才开始计时）。
    //   它排在普通 offer 之前，所以看到的顺序是「引导 → 其它窗口 → 备战」。
    //   15 秒超时自动收（_offerDeadline → _offerDefault），掉线/挂机的座位由 offersChanged 兜底 ——
    //   任何一个环节都不会留下「有人没点、全队永远卡住」的状态。
    if (this._echoOpenDeepGuide() === 'open') { this._offerResume = step; return; }
    if (this.openOfferWindow('prep', this.round) !== 'open') { step(); return; }
    this._offerResume = step;
  }
}