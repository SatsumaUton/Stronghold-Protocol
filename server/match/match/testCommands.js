// server/match/match/testCommands.js — Match methods: g.test, the host's test-mode commands
// (DESIGN §34.8 phase 2). Installed on Match.prototype by server/match/Match.js.
//
// Every command calls a primitive the real match already uses (addFunds, acquireChess,
// acquireItem, addLayers, pickBand, startRound, levelUp, addBounty, pickCard,
// pickPersonalChoice, enterPrep, enterSpDraft, finishBandDraft, prepDeadline). Nothing here
// retargets another player, another room, a file, or a plugin script. The commanding seat is
// the host's own PlayerState.
//
// [ASSUMED] Choices no official source settles:
//   * Co-op test rooms are allowed. Only the current host commands, and a command changes that
//     host's seat only. A normal room never gains the flag.
//   * funds / lp / bond layers / team LP are absolute counts. Bond layers may also be lowered
//     (the maintainer's 2026-12-10 report: the admin panel could only add); a lower value writes
//     the count directly and recomputes, so no gain event / milestone payout fires and nothing is
//     refunded. 0 deletes the entry. An equal count is a success that changes nothing.
//   * hp is the shared boss pool's current HP, written directly so it does not credit boss
//     damage. It is refused while the pool does not exist. It is also accepted during
//     FINAL_ASSAULT / HIDDEN_CORE, which is when the pool exists in a real match. teamLp is
//     the same. Operator HP inside a running battle is sim state and is not a command.
//   * Equipment grants use the existing displayed-offer overdraw bookkeeping, even with no stock.
//   * A token grant is +1 of a placeable token of a chess the host already owns (board, hand
//     or temp), even past that token's deploy limit. An unowned token is refused.
//   * strategy during BAND_DRAFT is pickBand (that method sets the strategy's starting LP).
//     After the draft, bandId changes and LP is kept unless resetLp is true.
//   * level calls levelUp: it spends the real upgrade price and obeys that method's gate
//     (PREP, not ready, not max level).
//   * round calls startRound. Intermediate rounds are not settled. An accepted jump first
//     eliminates every alive player with LP <= 0, the same helper settlement uses. If nobody
//     remains, the match ends eliminated and the round does not start. A jump into the hidden
//     round opens team LP with the Final Assault's helper when that pool was never opened.
//     Refused before a strategy is chosen, and while a battle is live. A refusal does not eliminate.
//   * phase prep from ROUND_START calls enterPrep and therefore skips a 机变 draft that has
//     not started. From SP_DRAFT it is refused until every pick is in, so an open draft is
//     not aborted. phase combat calls prepDeadline (the real timeout path), not a new jump.
//   * The shop queue replaces the whole next roll once, frozen slots included. A queued shop blocks level upgrades until consumed.
//   * Timers off holds the phase callback instead of scaling time to zero (a zero delay would
//     fire at once). Turning them on re-arms the original duration, not the leftover.
//   * Rate: 8 attempted commands of one type per 10s of scheduler time, counted before the
//     audit. Guests (NOT_HOST) and spectators (SPECTATOR) share that bucket. TEST_FORBIDDEN
//     does not. An oversized id or string is refused before it is traced (BAD_TARGET or
//     BAD_MSG, never clamped). The audit keeps the parsed args, or { rejected: true } when
//     the shape itself was refused.
//   * bond count sets the ordinary extra-member bonus (0..99), allowing activation without
//     pieces. computeBonds still decides the tier; a mode-disabled bond is refused.

import { ERR, PHASE, layerGainRoom, BOND_LAYER_CAP, BOND_LAYER_SAFE_MAX } from '../../../shared/constants.js';
import { parseTestArgs, isTestCommand, TEST_LOG_CAP, TEST_RATE_COUNT, TEST_RATE_WINDOW_MS } from '../../../shared/testMode.js';
import { OK, fail } from './common.js';
import { echoBlessingById, echoBlessingFree, echoBlessingOneShot } from './echoBlessing.js';
import { echoCurseById } from './echoCurse.js';
import { echoWordById } from './echoWords.js';
import { projectionsForGd } from './echoProjection.js';
import { ECHO_ALTAR_GOODS } from './echoPhase.js';
import { echoRuneById } from './echoLate.js';
import { inField } from '../board.js';
import { createRng, deriveSeed } from '../../sim/rng.js';

const BLOCKED = new Set([PHASE.LOBBY, PHASE.COMBAT, PHASE.UNITE, PHASE.FINAL_ASSAULT, PHASE.HIDDEN_CORE, PHASE.RESULT]);

export class MatchTestCommands {
  /**
   * g.test { cmd, args? }. Refused unless this match was created as a test match. Every attempt
   * is rated first. Spectators and other seats are then refused. Only the current host runs a command.
   * @param {import('../PlayerState.js').PlayerState} ps
   * @param {{ cmd?: string, args?: object }} msg
   */
  applyTestCommand(ps, msg) {
    // 本服：持 adminToken 进房的管理员在普通对局里也能用这些命令（游戏内管理员工具）。
    // 放行条件只有一个来源 —— 座位上的 admin 标记，它由 lobby 从已校验的 session.admin 写入。
    // ★ 2026-11-17（维护者）：房间开了「作弊控制台」之后，本局房主不需要管理员身份也能下命令。
    //   这一局不记入对局记录、不进排行榜（结算时两端都会跳过），所以不存在「刷榜」的风险。
    const cheat = this.experimental?.cheatConsole === true;
    if (this.test !== true && !cheat && !(ps && ps.admin === true)) return fail(ERR.TEST_FORBIDDEN);
    if (!ps) return fail(ERR.NOT_HOST);
    // ★ 2026-10-31：按需补一次计量状态。
    //   Match.js 只在**建局那一刻**存在管理员座位时才初始化 _testRate / _testLog / testTimers。
    //   但维护者的场景是「开局之后才兑换授权码」：建局时没有管理员座位 → 这些字段全没建，
    //   之后 ps.admin 变成 true，一调命令就在 _testRateAllows 里
    //   `Cannot read properties of undefined (reading 'get')` 崩掉（实测 node-12 报错）。
    //   这里兜一次：谁先把 ps.admin 变成 true，就给谁补上。
    if (this._testRate === undefined) {
      this.testTimers = this.testTimers === true;
      this.testActions = Number(this.testActions) || 0;
      this.testLog = Array.isArray(this.testLog) ? this.testLog : [];
      this._testRate = new Map();
      this._testSeq = Number(this._testSeq) || 0;
    }
    // [ASSUMED] Every seat shares one bucket per command, including a guest or a spectator.
    // The stamp happens before the refusal audit so those attempts consume a slot.
    const cmd = isTestCommand(msg?.cmd) ? msg.cmd : 'invalid';
    if (!this._testRateAllows(cmd)) {
      this._testAudit(ps, cmd, { rejected: true }, ERR.RATE);
      return fail(ERR.RATE);
    }
    this._testStamp(cmd);
    // 观战管理员允许对房间内其他玩家发 g.test（不能改自己）；普通观战者仍禁止。
    if (ps.spectator && !(ps.admin === true)) {
      this._testAudit(ps, cmd, { rejected: true }, ERR.SPECTATOR);
      return fail(ERR.SPECTATOR);
    }
    // ★ 2026-10-31（维护者要求）：**管理员不必是房主**。
    //
    //   上游的设计是「测试模式只有房主能下命令」（58fe3d50，host-only），那是对的：
    //   测试模式开关挂在房间上，命令改的也是房主的座位，别人来下没有意义。
    //   但本服的「游戏内管理员工具」是另一回事 —— 拥有 tools.game 权限、且兑换了
    //   验证码的管理员，应该能在**自己参与的这局里**直接改数据，不管房主是谁。
    //   维护者实测：只有房主时，管理员点任何工具都回「只有房主能执行这条指令」。
    //
    //   放行条件（二选一，都要先过上面的 TEST_FORBIDDEN 闸门）：
    //     * ps.admin === true —— 三道门全过的管理员（身份 + tools.game 权限 + 验证码）
    //     * ps.playerId === this.hostId —— 上游原有的房主（测试模式下房主仍可下命令）
    //   注意 ps.admin 只来自 lobby 对已校验 session.admin 的写入，客户端改不了。
    // ★ 2026-11-17（维护者：「开了控制台的房间，房内所有玩家都要能用」）：
    //   作弊房放行**所有真人座位**，不再限于房主；测试房仍按上游的老规矩只给房主。
    //   管理员（ps.admin）任何房间都照旧可用。
    const seatHost = ps.playerId === this.hostId;
    const cheatSeat = this.experimental?.cheatConsole === true && !ps.spectator;
    if (!seatHost && !cheatSeat && ps.admin !== true) {
      this._testAudit(ps, cmd, { rejected: true }, ERR.NOT_HOST);
      return fail(ERR.NOT_HOST);
    }
    if (msg && (msg.oversize === 'BAD_TARGET' || msg.oversize === 'BAD_MSG')) {
      this._testAudit(ps, cmd, { rejected: true }, msg.oversize);
      return fail(msg.oversize === 'BAD_TARGET' ? ERR.BAD_TARGET : ERR.BAD_MSG);
    }
    if (msg && typeof msg === 'object') {
      for (const k of Object.keys(msg)) {
        if (k === 't' || k === 'cmd' || k === 'args' || k === 'rid') continue;
        this._testAudit(ps, cmd, { rejected: true }, ERR.BAD_MSG);
        return fail(ERR.BAD_MSG);
      }
    }
    const parsed = parseTestArgs(cmd, msg && msg.args);
    if ('error' in parsed) {
      this._testAudit(ps, cmd, { rejected: true }, parsed.error);
      return fail(parsed.error === 'BAD_TARGET' ? ERR.BAD_TARGET : ERR.BAD_MSG);
    }
    const targetId = typeof parsed.args.targetId === 'string' ? parsed.args.targetId : '';
    const PLAYER_SCOPED = new Set(['funds','chess','item','token','lp','bond','strategy','level','bounty','choice','echoProjection','echoAltar','shop']);
    let target = ps;
    if (targetId) {
      if (!ps.admin) {
        this._testAudit(ps, cmd, { rejected: true, targetId }, ERR.TEST_FORBIDDEN, 'target_not_admin');
        return fail(ERR.TEST_FORBIDDEN, 'target_not_admin');
      }
      const tp = this.players.get(targetId);
      if (!tp || tp.spectator) {
        this._testAudit(ps, cmd, { rejected: true, targetId }, ERR.BAD_TARGET, 'target_missing');
        return fail(ERR.BAD_TARGET, 'target_missing');
      }
      // 禁止观战位管理员修改自己；座位上的管理员仍可默认操作自己（不传 targetId）。
      if (tp.playerId === ps.playerId && ps.spectator) {
        this._testAudit(ps, cmd, { rejected: true, targetId }, ERR.BAD_TARGET, 'target_self');
        return fail(ERR.BAD_TARGET, 'target_self');
      }
      target = tp;
    } else if (ps.spectator) {
      if (PLAYER_SCOPED.has(cmd)) {
        // 观战位管理员没有可操作的“自己”座位；必须显式选择房间内其他玩家。
        this._testAudit(ps, cmd, { rejected: true }, ERR.BAD_TARGET, 'target_required');
        return fail(ERR.BAD_TARGET, 'target_required');
      }
      // 全局指令（跳回合 / 阶段 / 计时）没有“自己的座位”：观战管理员也必须落到一个真实座位。
      // 2026-12-12（服主：跳回合 300 明明在准备阶段，却回「当前阶段不允许」）：以前 target 还是
      // 观战替身，`_testRound` 看到 `ps.bandId` 为空就回 WRONG_PHASE。用房主 / 第一个存活真人兜底。
      const seats = this.players instanceof Map ? [...this.players.values()] : [];
      const fallback = seats.find((p) => p.playerId === this.hostId && !p.spectator)
        || seats.find((p) => !p.spectator && p.alive)
        || seats.find((p) => !p.spectator)
        || null;
      if (fallback) target = fallback;
    }
    const execArgs = { ...parsed.args };
    delete execArgs.targetId;
    let res;
    this._testApplying = true;
    try {
      res = this._applyTest(target, cmd, execArgs);
    } catch (e) {
      this.reportError(`g.test ${cmd}`, e);
      res = fail(ERR.INTERNAL);
    } finally { this._testApplying = false; }
    const code = res && res.error ? res.error : null;
    this._testAudit(ps, cmd, { ...parsed.args, ...(target !== ps ? { targetId: target.playerId } : {}) }, code, res && res.detail);
    if (this._testOutcome) {
      const outcome = this._testOutcome; this._testOutcome = null; this.finish(outcome);
    }
    return code ? res : OK;
  }

  _testRateAllows(cmd) {
    const now = this.sched.now();
    const list = (this._testRate.get(cmd) || []).filter((t) => now >= t && now - t < TEST_RATE_WINDOW_MS);
    this._testRate.set(cmd, list);
    return list.length < TEST_RATE_COUNT;
  }

  _testStamp(cmd) {
    const list = this._testRate.get(cmd) || [];
    list.push(this.sched.now());
    this._testRate.set(cmd, list);
  }

  _testAudit(ps, cmd, args, code, detail) {
    const ok = !code;
    const entry = {
      seq: ++this._testSeq,
      playerId: ps.playerId,
      cmd: String(cmd || '').slice(0, 16),
      args,
      at: this.sched.now(),
      ok,
    };
    if (code) entry.code = String(code).slice(0, 32);
    if (typeof detail === 'string' && detail) entry.detail = detail.slice(0, 120);
    this.log.info?.(`[test-audit ${this.roomCode}] ${JSON.stringify(entry)}`);
    this.testLog.push(entry);
    if (this.testLog.length > TEST_LOG_CAP) this.testLog.splice(0, this.testLog.length - TEST_LOG_CAP);
    if (ok) this.testActions++;
    this.markPublic();
  }

  _applyTest(ps, cmd, args) {
    switch (cmd) {
      case 'funds': return this._testFunds(ps, args.amount);
      case 'chess': return this._testChess(ps, args.id);
      case 'item': return this._testItem(ps, args.id);
      case 'token': return this._testToken(ps, args.id, args.ownerUid);
      case 'lp': return this._testLp(ps, args.value);
      case 'hp': return this._testHp(args.value);
      case 'teamLp': return this._testTeamLp(args.value);
      case 'round': return this._testRound(ps, args.round);
      case 'phase': return this._testPhase(args.name);
      case 'shop': return this._testShop(ps, args.slots);
      case 'timers': return this._testTimers(args.on);
      case 'bond': return this._testBond(ps, args.id, args.layers, args.count);
      case 'strategy': return this._testStrategy(ps, args.id, args.resetLp === true);
      case 'level': return ps.levelUp();
      case 'bounty': return this._testBounty(ps, args.enemyKey ?? args.id, args.count);
      case 'choice': return this._testChoice(ps, args.idx, args.choiceId);
      // 深渊回响专用（维护者 2026-11-17）
      case 'echoBlessing': return this._testEchoBlessing(args.id, args.clear === true);
      case 'echoCurse': return this._testEchoCurse(args.id, args.clear === true);
      case 'echoWord': return this._testEchoWord(args.ids, args.clear === true);
      case 'echoProjection': return this._testEchoProjection(ps, args.id, args.clear === true);
      case 'echoAltar': return this._testEchoAltar(ps, args.id);
      case 'echoCrystal': return this._testEchoCrystal(args);
      case 'echoRune': return this._testEchoRune(args);
      case 'echoPanel': return this._testEchoPanel(args.kind);
      default: return fail(ERR.BAD_MSG);
    }
  }

  /** Economy and grants: not during a live battle or a terminal phase. */
  _testQuiet() {
    if (this.fields.some((f) => f && f.live)) return fail(ERR.WRONG_PHASE);
    if (BLOCKED.has(this.phase)) return fail(ERR.WRONG_PHASE);
    return null;
  }

  _testFunds(ps, amount) {
    const blocked = this._testQuiet();
    if (blocked) return blocked;
    ps.addFunds(amount - ps.funds, { reason: 'test' });
    return OK;
  }

  _testChess(ps, id) {
    const blocked = this._testQuiet();
    if (blocked) return blocked;
    const rec = ps.gd.chess(id);
    // ★ 2026-11-18（维护者：管理员工具「拿干员」回「无效的目标」）：以前这里只会回一个**不带原因**的
    //   BAD_TARGET，控制台上只显示「无效的目标」，看不出是 id 拼错、自选位没编入，还是这局被禁用。
    //   `acquireChess` 有四个拒绝分支（见 player/acquire.js），这里逐条给出具体 detail，
    //   客户端的 explainTestDetail 会把它们翻成人话。
    if (!rec) return fail(ERR.BAD_TARGET, 'no-such-chess');
    if (rec.isDiy && !rec.diyFor) return fail(ERR.BAD_TARGET, 'diy-empty');
    if (this.bondChoice?.picked === null) return fail(ERR.BAD_TARGET, 'bond-unpicked');
    // ★ 维护者 2026-11-18 追加：**本局被置灰的干员也要能发**（原版测试工具同样发不出来，这不是我们改坏的）。
    //   只有这条管理员指令传 allowExcluded —— 购买 / 奖励 / 效果仍然按本局规则拒绝。
    const owned = ps.acquireChess(id, { source: 'grant', allowExcluded: true });
    if (!owned) return fail(ERR.BAD_TARGET, 'grant-failed');
    return OK;
  }

  _testItem(ps, id) {
    const blocked = this._testQuiet();
    if (blocked) return blocked;
    if (!this.gd.item(id)) return fail(ERR.BAD_TARGET);
    const owned = ps.acquireItem(id, { source: 'grant', displayed: true });
    if (!owned) return fail(ERR.SOLD_OUT);
    return OK;
  }

  _testToken(ps, id, ownerUid) {
    const blocked = this._testQuiet();
    if (blocked) return blocked;
    const loc = ps.find(ownerUid);
    if (!loc || loc.piece.kind !== 'chess') return fail(ERR.BAD_TARGET);
    const owner = loc.piece;
    const rec = ps.gd.chess(owner.id);
    if (!rec || (typeof ps.fieldsStandIn === 'function' && ps.fieldsStandIn(rec))) return fail(ERR.BAD_TARGET);
    const placeable = ps.gd.placeableTokens(owner.id, ps.loadoutFor(rec));
    if (!placeable.some((t) => t.tokenId === id)) return fail(ERR.BAD_TARGET);
    const stack = [...ps.hand, ...ps.temp].find((p) => p && p.kind === 'token' && p.ownerUid === owner.uid && p.id === id);
    if (stack) stack.count = (stack.count || 1) + 1;
    else ps.stow(ps.newPiece('token', id, { count: 1, ownerUid: owner.uid }), { allowTemp: true });
    ps.dirty();
    return OK;
  }

  _testLp(ps, value) {
    const blocked = this._testQuiet();
    if (blocked) return blocked;
    ps.lp = value;
    ps.dirty();
    this.markPrivate(ps);
    return OK;
  }

  /** Boss-pool HP. [ASSUMED] also during the boss phases, where the pool actually exists. */
  _testHp(value) {
    if (this.phase === PHASE.LOBBY || this.phase === PHASE.COMBAT || this.phase === PHASE.UNITE || this.phase === PHASE.RESULT) return fail(ERR.WRONG_PHASE);
    if (this.fields.some((f) => f && f.live) && this.phase !== PHASE.FINAL_ASSAULT && this.phase !== PHASE.HIDDEN_CORE) return fail(ERR.WRONG_PHASE);
    const pool = this.bossPool;
    if (!pool || !Number.isFinite(pool.maxHp)) return fail(ERR.WRONG_PHASE);
    if (value > pool.maxHp) return fail(ERR.BAD_TARGET);
    pool.hp = value;
    this._broadcastPool(true);
    this.markPublic();
    return OK;
  }

  _testTeamLp(value) {
    if (this.phase === PHASE.LOBBY || this.phase === PHASE.COMBAT || this.phase === PHASE.UNITE || this.phase === PHASE.RESULT) return fail(ERR.WRONG_PHASE);
    if (this.teamLp == null || !Number.isFinite(this.teamLp)) return fail(ERR.WRONG_PHASE);
    this.teamLp = value;
    if (this.bossPool) this._broadcastPool(true);
    this.markPublic();
    return OK;
  }

  _testRound(ps, round) {
    const blocked = this._testQuiet();
    if (blocked) return blocked;
    if (this.phase === PHASE.INFO_CHECK || this.phase === PHASE.BAND_DRAFT || !ps.bandId) return fail(ERR.WRONG_PHASE);
    // 深潜是无尽模式：跳到该回合**不设上限**（管理员工具；回合号只是显示/深度参数）。
    // 普通房仍然是「最末回合 / 隐藏核心回合」这两个原版上限。
    const hidden = this.gd.hiddenRound;
    const base = Math.max(this.gd.lastRound || 0, hidden > 0 ? hidden : 0);
    const hi = this.echoVariant === 'deepecho' ? Number.MAX_SAFE_INTEGER : base;
    if (round > hi) return fail(ERR.BAD_TARGET, `round|${JSON.stringify({ hi })}`);
    this.eliminateBroken();
    if (!this.alivePlayers().length) {
      this.finish({ victory: false, reason: 'eliminated' });
      return OK;
    }
    this.setDeadline(0);
    this.cancel(this._turnTimer);
    this._turnToken++;
    this.startRound(round, () => {
      // Run after any blocking battleCheck window and the actual round start. Ordinary progression
      // keeps the Final Assault's LP; a jump never fought it. Boss prep itself still has no team LP.
      if (hidden > 0 && hidden !== this.gd.bossRound && this.round === hidden && this.teamLp == null) this._openTeamLp();
    });
    return OK;
  }

  _testPhase(name) {
    if (name === 'advance') return this._testAdvance();
    if (name === 'battleCheck') {
      if (this.phase !== PHASE.BAND_DRAFT) return fail(ERR.WRONG_PHASE);
      this.finishBandDraft();
      return OK;
    }
    if (name === 'prep') {
      if (this.phase === PHASE.ROUND_START) { this.setDeadline(0); this.enterPrep(); return OK; }
      if (this.phase === PHASE.SP_DRAFT) {
        const s = this.sp;
        if (s && s.order.some((id) => s.picks[id] == null)) return fail(ERR.WRONG_PHASE);
        this.finishSpDraft();
        return OK;
      }
      return fail(ERR.WRONG_PHASE);
    }
    if (name === 'sp') {
      if (this.phase !== PHASE.ROUND_START || !this.gd.spRounds().includes(this.round)) return fail(ERR.WRONG_PHASE);
      this.setDeadline(0);
      this.enterSpDraft();
      return OK;
    }
    if (name === 'combat') {
      if (this.phase !== PHASE.PREP) return fail(ERR.WRONG_PHASE);
      this.prepDeadline();
      return OK;
    }
    return fail(ERR.BAD_TARGET);
  }

  _testAdvance() {
    const held = this._testHeld;
    if (!held || typeof held.fn !== 'function') return fail(ERR.WRONG_PHASE);
    this._testHeld = null;
    this._testArmed = null;
    held.fn();
    return OK;
  }

  _testShop(ps, slots) {
    const blocked = this._testQuiet();
    if (blocked) return blocked;
    const spec = this.gd.shopSlots(ps.shop.level);
    const n = spec.chess + spec.item;
    const shopDetail = `shop|${JSON.stringify({ chess: spec.chess, item: spec.item })}`;
    if (slots.length !== n) return fail(ERR.BAD_TARGET, shopDetail);
    for (let i = 0; i < n; i++) {
      const want = i < spec.chess ? 'chess' : 'item';
      const s = slots[i];
      if (!s || s.kind !== want) return fail(ERR.BAD_TARGET, shopDetail);
      if (want === 'chess' ? !ps.gd.chess(s.id) || (ps.gd.chess(s.id).isDiy && !ps.gd.chess(s.id).diyFor) : !ps.gd.item(s.id)) return fail(ERR.BAD_TARGET);
    }
    ps._testShopNext = slots.map((s) => ({ kind: s.kind, id: s.id }));
    ps.dirty();
    return OK;
  }

  _testTimers(on) {
    // COMBAT / UNITE / FINAL_ASSAULT / HIDDEN_CORE write this.deadline themselves. Zeroing it
    // hides every countdown and turning timers back on cannot restore that clock.
    if (this.phase === PHASE.COMBAT || this.phase === PHASE.UNITE || this.phase === PHASE.FINAL_ASSAULT || this.phase === PHASE.HIDDEN_CORE || this.fields.some((f) => f && f.live)) {
      return fail(ERR.WRONG_PHASE, 'timers');
    }
    if (this.phase === PHASE.LOBBY || this.phase === PHASE.RESULT) return fail(ERR.WRONG_PHASE);
    if (on === this.testTimers) return OK;
    if (on) {
      const held = this._testHeld;
      this.testTimers = true;
      this._testHeld = null;
      if (held) this.setDeadline(held.seconds, held.fn, { silent: !!held.silent });
    } else {
      this.testTimers = false;
      const armed = this._testArmed;
      this.cancel(this._phaseTimer);
      this._phaseTimer = null;
      this.deadline = 0;
      this._testHeld = armed || null;
    }
    if (this.phase === PHASE.BAND_DRAFT && this.draft) this.draft.turnDeadline = this.deadline;
    this.markPublic();
    return OK;
  }

  _testBond(ps, id, layers, count) {
    const blocked = this._testQuiet();
    if (blocked) return blocked;
    // 每种拒绝都带 detail：不带 detail 的 BAD_TARGET 在控制台里只能显示成一句
    // 通用话（更糟的情况是漏出原始 code），维护者看不出到底哪儿不对。
    if (!this.gd.bond(id)) return fail(ERR.BAD_TARGET, 'no-such-bond');
    if (this.gd.modeInactiveBonds.has(id)) return fail(ERR.BAD_TARGET, 'bond');
    const cur = ps.layers[id] || 0;
    // layers 省略（管理员工具那种一键列表就是这样发的）＝加一层。绝对值语义保持不变：
    // 明确给了数字就按数字来 —— 比现在高就加、比现在低就减、相同就只重算（count）。
    // ★ 2026-12-10（维护者：管理员工具的盟约层数只能增加不能减少）：
    //   以前这里对 want < cur 直接 BAD_TARGET（addLayers 只会加层）。现在下调也是绝对设置：
    //   直接写层数并 recompute，**不**走 addLayers —— 不会触发 onLayers（按层发奖的
    //   远见/奇迹/维多利亚等不该为一次调试回调），也不会退还已经发过的奖励。
    //   0 层删掉这个键（addLayers 的 `layers[id] || 0` 语义不变）。
    const want = layers === undefined ? cur + 1 : layers;
    // [ASSUMED] count is an absolute extra member count, applied by the ordinary bond calculator.
    // A count-only change still recomputes, so the player's own bond strip updates.
    if (count !== undefined) ps.bondCountBonus[id] = count;
    if (want === cur) {
      if (count !== undefined) ps.recompute();
      return OK;
    }
    if (want < cur) {
      if (want > 0) ps.layers[id] = want;
      else delete ps.layers[id];
      ps.recompute();
      return OK;
    }
    const delta = want - cur;
    if (layerGainRoom(cur, delta, this.layerCapOff) !== delta) {
      const max = this.layerCapOff ? BOND_LAYER_SAFE_MAX : BOND_LAYER_CAP;
      return fail(ERR.BAD_TARGET, `cap|${JSON.stringify({ cur, want, max })}`);
    }
    const add = ps.addLayers(id, delta, { reason: 'test' });
    if (add !== delta) return fail(ERR.BAD_TARGET, `add|${JSON.stringify({ cur, want, got: cur + add })}`);
    return OK;
  }

  _testStrategy(ps, id, resetLp) {
    if (this.fields.some((f) => f && f.live)) return fail(ERR.WRONG_PHASE);
    if (BLOCKED.has(this.phase) || this.phase === PHASE.INFO_CHECK) return fail(ERR.WRONG_PHASE);
    if (!this.gd.bandAllowed(id)) return fail(ERR.BAD_TARGET);
    if (this.phase === PHASE.BAND_DRAFT) return this.pickBand(ps, id);
    if (this.bandTaken(id, ps.playerId)) return fail(ERR.BAD_TARGET);
    ps.bandId = id;
    if (this.gd.band(id)?.skills) ps.recompute();
    if (this.draft) this.draft.picks[ps.playerId] = id;
    if (resetLp) ps.lp = this.gd.startLp(id);
    ps.dirty();
    this.markPrivate(ps);
    this.markPublic();
    return OK;
  }

  _testBounty(ps, enemyKey, count) {
    const blocked = this._testQuiet();
    if (blocked) return blocked;
    const enemy = this.gd.enemy(enemyKey);
    if (!enemy || this.gd.inactiveEnemies.has(enemyKey)) return fail(ERR.BAD_TARGET);
    // ★ 2026-11-18（维护者：悬赏提示「指令参数不对」，且没有数量输入框）：
    //   ① 原来只读 `args.enemyKey`，而管理面板发的是 `{ id }` —— 别的页签都读 `args.id`，只有悬赏读
    //      `enemyKey`，于是 enemyKey 是 undefined → 立刻 BAD_TARGET（「指令参数不对」）。
    //      现在两者都认（`enemyKey ?? id`，兼容旧客户端）。
    //   ② 数量（count）以前写死 1；现在按面板输入，缺省 1，范围 1..99（面板默认 1）。
    //
    // ★ 2026-12-28（维护者：管理员工具里设置的数量与实际不符）：
    //   以前是在玩家已有的悬赏后面继续追加 N 张卡：之前点过一次、或本局本来就有悬赏
    //   （悬赏决策 / 深潜 16 层后的自然悬赏）时，实际出怪数 = 旧卡 + N，和输入的数量对不上。
    //   管理员工具是「设置」状态，这里先清空目标玩家现有的悬赏卡，再按输入数量重新发 N 张，
    //   保证之后实际出场的悬赏敌人数量就是设置的数量（同一 enemyKey 的 N 张卡各 1 只）。
    const n = Number.isInteger(count) && count > 0 ? Math.min(count, 99) : 1;
    ps.bounties = [];
    for (let i = 0; i < n; i++) {
      const id = this.addBounty(ps, {
        enemyKey,
        name: typeof enemy.name === 'string' && enemy.name ? enemy.name : enemyKey,
        coin: 0,
        payout: 'kill',
        count: 1,
        rounds: 1,
      });
      if (!id) return fail(ERR.BAD_TARGET);
    }
    return OK;
  }

  _testChoice(ps, idx, choiceId) {
    if (choiceId !== undefined) return this.pickPersonalChoice(ps, idx, choiceId);
    if (this.phase !== PHASE.SP_DRAFT) return fail(ERR.WRONG_PHASE);
    return this.pickCard(ps, idx);
  }

  // ── 「深渊回响」专用指令（维护者 2026-11-17）─────────────────────────────
  // 都只在深潜局生效，都调用对局已有的原语（_echoGrantBlessing / _echoAddCurse /
  // echoWordsActive / ps.echoProjection + recompute），不新写任何玩法逻辑。

  /** 给全队发一条祝福（与三选一 / 祭坛 / 补给走的同一个发放函数）。`clear` 清空已持有的祝福。 */
  _testEchoBlessing(id, clear) {
    if (this.echoVariant !== 'deepecho') return fail(ERR.WRONG_PHASE, 'echo');
    const blocked = this._testQuiet();
    if (blocked) return blocked;
    if (clear) {
      this.echoBlessings = [];
      this.echoCounterIds = [];
      this.echoOneShotIds = [];
      this.markPublic();
      return OK;
    }
    const b = echoBlessingById(id);
    if (!b) return fail(ERR.BAD_TARGET, 'no-such-blessing');
    const res = this._testGrantBlessing(b);
    this.markPublic();
    return res;
  }

  /**
   * 管理员发一条祝福（祝福页签与祭坛的指名祝福共用）：名额满时挂成待发，
   * 走全队「舍弃一个」面板，投完先弃后发。**不扣**三选一的抽取次数。
   * @param {any} b ECHO_BLESSINGS 的一项
   */
  _testGrantBlessing(b) {
    // 先给出「已持有 / 名额满」的具体原因：`_echoGrantBlessing` 两种都回 null，
    // 客户端以前只能显示通用的「无效的目标」。
    const owned = Array.isArray(this.echoBlessings) ? this.echoBlessings : [];
    if (!echoBlessingFree(b) && !echoBlessingOneShot(b)) {
      const maxCopies = b.stackable === true ? Math.max(1, Math.floor(Number(b.maxStacks) || 2)) : 1;
      if (owned.filter((x) => x === b.id).length >= maxCopies) {
        return fail(ERR.BAD_TARGET, `blessing-owned|${JSON.stringify({ name: b.name || b.id })}`);
      }
      // 可叠加祝福按 id 去重：炎佑之契已有 1 层时加第 2 层不占新槽位。
      const already = owned.includes(b.id);
      const held = new Set(owned.filter((id) => {
        if (id === 'shield_bond') return false;
        const x = echoBlessingById(id);
        return x ? !echoBlessingOneShot(x) : true;
      })).size;
      const max = this._echoBlessingCap();
      if (held > max) {
        // 已经超上限（诅咒「静默」压低名额）：先让玩家把名额弃回上限，别在超限时再塞一条。
        return fail(ERR.BAD_TARGET, `blessing-full|${JSON.stringify({ name: b.name || b.id, held, max })}`);
      }
      if (!already && held >= max) {
        // 管理员发的祝福也要能塞进已满的队列：先挂成待发，再由全队投票丢弃一个旧祝福。
        // 与三选一替换同一条路径（`_echoSettleDiscard` 先弃后发）；只是不扣抽取次数，
        // 也不占用 `echoBlessingPendingPick`（那是三选一自己的待发槽）。
        if (this._echoDiscardCandidates().length <= 0) {
          return fail(ERR.BAD_TARGET, `blessing-full|${JSON.stringify({ name: b.name || b.id, held, max })}`);
        }
        this.echoAdminPendingPick = b.id;
        if (this._echoOtherChoiceOpen()) this.echoDiscardPending = 'replace';
        else this._echoOpenDiscardPanel('replace');
        return OK;
      }
    }
    const got = this._echoGrantBlessing(b);
    // null = 同类已持有（这一条没生效），要明说，否则管理员以为加上了
    if (got === null) return fail(ERR.BAD_TARGET, `blessing-owned|${JSON.stringify({ name: b.name || b.id })}`);
    return OK;
  }

  /**
   * 管理员发一件「深渊祭坛」商品（2026-12-12，维护者：祭坛商品在管理员工具里发不了）。
   * 直接调用 `_echoAltarApply` 结算效果：**免费**，不看是否上架、不看本回合 / 整局限购，
   * 也不消耗玩家的购买次数（与管理员祝福同一套口径）。指名祝福类碰到名额满时，
   * 与祝福页签一样挂待发、走全队弃选。
   * @param {any} ps 目标座位（生命 / 刷新 / 部署位 / 取钱等个人商品用它）
   * @param {string} id ECHO_ALTAR_GOODS 的 id
   */
  _testEchoAltar(ps, id) {
    if (this.echoVariant !== 'deepecho') return fail(ERR.WRONG_PHASE, 'echo');
    const blocked = this._testQuiet();
    if (blocked) return blocked;
    const good = ECHO_ALTAR_GOODS.find((g) => g.id === id);
    if (!good) return fail(ERR.BAD_TARGET, 'no-such-altar');
    const detail = (reason) => `altar|${JSON.stringify({ name: good.name || good.id, reason })}`;
    if (good.grant) {
      const b = echoBlessingById(good.grant);
      if (!b) return fail(ERR.BAD_TARGET, detail('no-blessing'));
      const res = this._testGrantBlessing(b);
      this.markPublic();
      return res;
    }
    // `_echoAltarBlockedFor` 会先把「生命满了 / 刷新满了 / 没诅咒 / 强化 2 层 / 账户没钱」等
    // 明确原因挑出来，别让管理员只看到通用的「无效的目标」。
    const why = this._echoAltarBlockedFor(ps, good.id);
    if (why) return fail(ERR.BAD_TARGET, detail(why));
    if (!this._echoAltarApply(ps, good)) return fail(ERR.BAD_TARGET, detail('no-effect'));
    this.markPublic();
    return OK;
  }

  /** 管理员设置 / 增减深渊结晶（2026-12-27）：`value` 绝对值、`delta` 增减、`clear` 清零。 */
  _testEchoCrystal(args = {}) {
    if (this.echoVariant !== 'deepecho') return fail(ERR.WRONG_PHASE, 'echo');
    const blocked = this._testQuiet();
    if (blocked) return blocked;
    if (args.clear === true) this.echoCrystals = 0;
    else if (args.value !== undefined) this.echoCrystals = Math.max(0, Math.trunc(Number(args.value) || 0));
    else if (args.delta !== undefined) this.echoCrystals = Math.max(0, (Number(this.echoCrystals) || 0) + Math.trunc(Number(args.delta) || 0));
    else return fail(ERR.BAD_TARGET);
    this.markPublic();
    return OK;
  }

  /** 管理员设置 / 清除本层深渊符文（2026-12-27）：不填坐标时默认放在部署区中心 (10, 6)。 */
  _testEchoRune(args = {}) {
    if (this.echoVariant !== 'deepecho') return fail(ERR.WRONG_PHASE, 'echo');
    const blocked = this._testQuiet();
    if (blocked) return blocked;
    if (args.clear === true) {
      this.echoRune = null;
      this.markPublic();
      return OK;
    }
    const type = String(args.type || args.id || '');
    if (!echoRuneById(type)) return fail(ERR.BAD_TARGET, 'no-such-rune');
    const row = Number.isInteger(args.row) ? args.row : 10;
    const col = Number.isInteger(args.col) ? args.col : 6;
    if (!inField(row, col)) return fail(ERR.BAD_TILE);
    this.echoRune = { round: this.round, type, row, col };
    this.markPublic();
    return OK;
  }

  /** 管理员强制打开一个深层后期投票面板（2026-12-27）：choice / contract / workshop / fuse。 */
  _testEchoPanel(kind) {
    if (this.echoVariant !== 'deepecho') return fail(ERR.WRONG_PHASE, 'echo');
    const blocked = this._testQuiet();
    if (blocked) return blocked;
    let options = [];
    try {
      if (kind === 'choice') options = this._echoChoiceOptions(this.round);
      else if (kind === 'contract') options = this._echoContractOptions(this.round);
      else if (kind === 'workshop') options = this._echoWorkshopOptions(this.round);
      else if (kind === 'fuse') options = this._echoFuseOptions(this.round);
      else return fail(ERR.BAD_TARGET);
    } catch { options = []; }
    if (!Array.isArray(options) || !options.length) return fail(ERR.BAD_TARGET, 'no-options');
    if (!this._echoLateOpenPanel(kind, options)) return fail(ERR.WRONG_PHASE, 'panel-busy');
    this.markPublic();
    return OK;
  }

  /** 加一条诅咒（与定期挂诅咒走的同一个入口，副作用一起施加）。`clear` 清空全部诅咒。 */
  _testEchoCurse(id, clear) {
    if (this.echoVariant !== 'deepecho') return fail(ERR.WRONG_PHASE, 'echo');
    const blocked = this._testQuiet();
    if (blocked) return blocked;
    if (clear) {
      const removed = Array.isArray(this.echoCurseIds) ? this.echoCurseIds.slice() : [];
      this.echoCurseIds = [];
      this.echoRoundCurse = null;
      if (removed.length) this._echoSyncBanCurse(removed);
      this.markPublic();
      return OK;
    }
    const c = this._echoAddCurse(id, createRng(deriveSeed(this.seed, 'test:curse')));
    if (!c) return fail(ERR.BAD_TARGET, 'curse-refused');
    this.markPublic();
    return OK;
  }

  /**
   * 给本回合追加侵蚀词条（`ids` 省略或空数组 / clear = 清空）。
   *
   * 2026-12-28（维护者：管理员工具里给敌人增加侵蚀会把原有词条全删掉）：
   * 以前这里直接 `echoWordsActive = known`，点一条新词条会把本回合已经随机出来的词条全部覆盖。
   * 管理员面板里的每条词条是「追加一条」的意思：保留现有词条，只把新选的加进去（去重、保序）。
   */
  _testEchoWord(ids, clear) {
    if (this.echoVariant !== 'deepecho') return fail(ERR.WRONG_PHASE, 'echo');
    const blocked = this._testQuiet();
    if (blocked) return blocked;
    if (clear || !Array.isArray(ids) || !ids.length) {
      this.echoWordsActive = null;
      this.markPublic();
      return OK;
    }
    const known = ids.filter((x) => echoWordById(x));
    if (!known.length) return fail(ERR.BAD_TARGET, 'no-such-word');
    const prev = Array.isArray(this.echoWordsActive) ? this.echoWordsActive.filter((x) => echoWordById(x)) : [];
    const merged = prev.slice();
    for (const id of known) if (!merged.includes(id)) merged.push(id);
    this.echoWordsActive = merged;
    this.markPublic();
    return OK;
  }

  /** 给房主自己设一条盟约投影（走与 g.echoProjection 同一个字段 + recompute）。 */
  _testEchoProjection(ps, id, clear) {
    if (this.echoVariant !== 'deepecho') return fail(ERR.WRONG_PHASE, 'echo');
    if (clear) {
      ps.echoProjection = null;
      try { ps.recompute(); } catch { /* ignore */ }
      this.markPrivate(ps);
      this.markPublic();
      return OK;
    }
    if (!projectionsForGd(this.gd).some((p) => p.id === id)) return fail(ERR.BAD_TARGET, 'no-such-projection');
    ps.echoProjection = id;
    try { ps.recompute(); } catch { /* ignore */ }
    ps.dirty?.();
    this.markPrivate(ps);
    this.markPublic();
    return OK;
  }
}
