// server/match/match/watch.js — Match methods: watching (research 09 §3.1 / §6.3) — spectator seats (community report
// #26: stand-ins shown fields like an eliminated player), g.watch in both combat modes (cross-group boss viewing, prep
// scouting of a teammate's board), who is shown which field (the default watch, the boss fields, the resend on a
// reconnect, the spectator's spec without the funds), a field's m.field + b.snap (server-run mode) and the prep-scout
// pushes (GitHub #87). Eliminated humans and spectator seats follow a player through every phase reset (community
// report of 2026-10-06, item 56; the official DeadAutoObDn { obIndex, state, preparation }, research 09 §3.1; the idea
// of PR #189): the player they last watched with a manual g.watch (`watchPref`), else the first player still in.
// Installed on Match.prototype by server/match/Match.js (a method container: never instantiated; `this` is the match).

import { PHASE, ERR } from '../../../shared/constants.js';
import { attachLiveBondLayers, snapFrame } from '../fields.js';
import { OK, fail } from './common.js';

export class MatchWatch {
  /**
   * A spectator seat (community report #26; server/lobby.js spectate) joined during the match, came back or asked for a
   * resync: registered once, then resent what an eliminated player watching sees (_resync — never an m.private).
   * `buffered`: a 观战延迟 spectator (the lobby replays their frames a round / N seconds behind). They receive **every**
   * field's frames instead of only the watched one, so the lobby can switch their POV inside the delayed timeline.
   */
  addSpectator(playerId, hidden = false, buffered = false) {
    if (this.disposed) return;
    const s = this._spectator(playerId);
    if (hidden && this.hiddenSpectators) this.hiddenSpectators.add(playerId);
    if (s) s.buffered = buffered === true;
    if (s) this.guard(() => this._resync(s));
  }

  /** Which spectator seats are delayed (server/lobby.js: the delay policy changed / a spectator left). */
  setBufferedSpectators(ids) {
    const want = new Set(Array.isArray(ids) ? ids.filter((x) => typeof x === 'string') : []);
    for (const [pid, ps] of this.spectators) if (ps) ps.buffered = want.has(pid);
  }

  /** The ids of the delayed spectators (they get every field's frames). */
  bufferedSpectatorIds() {
    const out = [];
    for (const [pid, ps] of this.spectators) if (ps && ps.buffered) out.push(pid);
    return out;
  }

  /** The spectator left (room.leave / g.leave, removed by the host, reconnect window expired). */
  removeSpectator(playerId) {
    if (this.spectators.delete(playerId)) this.watchers.delete(playerId);
    if (this.hiddenSpectators) this.hiddenSpectators.delete(playerId);
  }

  /** The stand-in of a spectator seat, created once (null for a player's id or a bad id). */
  _spectator(playerId) {
    if (typeof playerId !== 'string' || !playerId || this.players.has(playerId)) return null;
    let s = this.spectators.get(playerId);
    if (!s) {
      // 观战管理员：lobby 在发 g.test 前会用 Match.setAdmin 同步这里的 admin/adminId
      //（观战替身不在 players 里，hello 的座位同步够不到它），所以这里不能冻结。
      s = { playerId, isBot: false, left: false, alive: false, connected: true, spectator: true, admin: false, adminId: false, buffered: false };
      this.spectators.set(playerId, s);
    }
    return s;
  }

  /** Everyone shown fields: the seated humans still in (seat order), then the spectator seats' stand-ins. */
  _viewers() {
    const out = this.order.filter((ps) => !ps.isBot && !ps.left);
    for (const s of this.spectators.values()) out.push(s);
    return out;
  }

  /**
   * g.watch { fieldId, playerId? } — `playerId`: the player the viewer tapped (a shared 联防 / boss pair field shows two,
   * its id does not say which; recorded as the watch preference when that player is on the field).
   */
  watch(ps, fieldId, playerId = null) {
    if (typeof fieldId !== 'string') return fail(ERR.BAD_TARGET);
    if (this.clientCombat && this.fields.length && this.fields.some((x) => x.cc)) return this._watchClient(ps, fieldId, playerId);
    const f = this.fields.find((x) => x.fieldId === fieldId);
    if (f) {
      this.watchers.set(ps.playerId, fieldId);
      this._watchPrefSet(ps, f, playerId);
      this._sendField(ps.playerId, fieldId, ps.buffered === true, this._followedOnField(ps, f));
      return OK;
    }
    if (fieldId.startsWith('n:')) {
      // prep scouting, only while no battle field is up: during 各自行动 / 联防 / 最终攻势 / 隐秘核心 an 'n:<pid>' id
      // must name an existing field, so the viewer cannot switch to a prep board and lose the battle stream.
      // ★ 2026-12-22：先把 `n:<pid>` 解释成**那个人现在所在的战场**（普通 / 联防 / boss 半区）。观战延迟
      //   （画面落后一回合 / N 秒）时观战者看到的阶段和服务器当前阶段对不上，旧代码在这里一律
      //   `no such field` 拒掉 —— 观战者点队友头像就像没反应（玩家反馈「只能观战房主」）。
      const target = this.players.get(fieldId.slice(2));
      if (!target || !target.alive) return fail(ERR.BAD_TARGET);
      const live = this.fields.find((x) => Array.isArray(x.players) && x.players.includes(target.playerId));
      if (live) {
        this.watchers.set(ps.playerId, live.fieldId);
        this._watchPrefSet(ps, live, target.playerId);
        this._sendField(ps.playerId, live.fieldId, ps.buffered === true, target.playerId);
        return OK;
      }
      if (this.fields.length) return fail(ERR.BAD_TARGET, 'no such field');
      // The scout stays in `watchers` so a later board change pushes prepFieldMeta again
      // (GitHub #87); combat start clears the map and reassigns live fields, spectators included.
      this.watchers.set(ps.playerId, fieldId);
      if (target !== ps) this.watchPref.set(ps.playerId, target.playerId);
      this._notifyPrepScouts(target, { to: ps.playerId });
      return OK;
    }
    return fail(ERR.BAD_TARGET);
  }

  /**
   * Record the player a manual watch of field `f` names: `playerId` when it is one of the field's players, else the
   * field's only player — never the viewer itself; a shared field without `playerId` names nobody (PR #189's review).
   * Only manual watches write it: the automatic assignments below read it.
   */
  _watchPrefSet(ps, f, playerId = null) {
    const players = Array.isArray(f?.players) ? f.players : [];
    const pid = typeof playerId === 'string' && players.includes(playerId) ? playerId : players.length === 1 ? players[0] : null;
    if (pid && pid !== ps.playerId) this.watchPref.set(ps.playerId, pid);
  }

  /**
   * The player a viewer follows (an eliminated human, a spectator seat): its watch preference while that player is
   * still in, else the first player still in (seat order — the official FindFirstAvailObTarget, AI teammates included:
   * the remake's AI seats are players), never the viewer itself; null when nobody is left.
   */
  _watchTargetOf(ps) {
    const ok = (pid) => { const t = typeof pid === 'string' && pid !== ps.playerId ? this.players.get(pid) : null; return !!t && t.alive && !t.left; };
    const pref = this.watchPref.get(ps.playerId);
    if (ok(pref)) return pref;
    return this.order.find((q) => ok(q.playerId))?.playerId ?? null;
  }

  /** The field of the player `ps` follows among `fields` (null when that player has none this phase). */
  _watchTargetField(ps, fields) {
    const pid = this._watchTargetOf(ps);
    return pid ? fields.find((f) => Array.isArray(f.players) && f.players.includes(pid)) || null : null;
  }

  /**
   * The player on field `f` a viewer outside it follows: its watch preference when that player is on the field, else
   * the field's first player. Null when the viewer itself is on `f` (a player needs no auto-follow).
   */
  _followedOnField(ps, f) {
    if (!f || !Array.isArray(f.players) || f.players.includes(ps.playerId)) return null;
    const t = this._watchTargetOf(ps);
    return t && f.players.includes(t) ? t : (f.players[0] || null);
  }

  /** Does `ps` follow a player (an eliminated human or a spectator seat, still in the room)? */
  _follows(ps) {
    return !!ps && !ps.isBot && !ps.left && (ps.spectator || !ps.alive);
  }

  /**
   * A prep phase (回合开始 / 机变 / 休整期): an eliminated human / spectator seat scouts the board of the player it follows
   * — `keep`: a scout it already has this phase stays (a manual pick, a resync). Until 0.2.0 a phase reset dropped it
   * onto its own empty board every round (community report of 2026-10-06, item 56).
   */
  _followScout(ps, { keep = false } = {}) {
    if (!this._follows(ps) || this.fields.length) return;
    const cur = keep ? this.watchers.get(ps.playerId) : null;
    const kept = typeof cur === 'string' && cur.startsWith('n:') ? this.players.get(cur.slice(2)) : null;
    const target = kept && kept.alive && !kept.left ? kept : this.players.get(this._watchTargetOf(ps));
    if (!target) return;
    this.watchers.set(ps.playerId, `n:${target.playerId}`);
    if (ps.connected) this._notifyPrepScouts(target, { to: ps.playerId, watched: ps.buffered === true });
    // 延迟观战的观战者：把其他队友**现在的**备战棋盘也推一份。他的队列里因此每块棋盘都有
    // 「这一回合的 m.field」，在延迟回放里点别人时能立刻切过去（否则要等下一回合）。
    if (ps.connected && ps.buffered) {
      for (const p of this.order) {
        if (p === target || p.isBot || p.left || !p.alive) continue;
        this._notifyPrepScouts(p, { to: ps.playerId });
      }
    }
  }

  /**
   * g.watch under client-side combat: the watcher gets the field's spec (b.start, display only) and runs a local
   * replica fast-forwarded to the field's clock. Normal, boss and hidden fields can all be watched while the own
   * battle continues independently (上游 0.4.1 放开了「另一组 boss 战场不给看」的限制); changing the display never
   * transfers simulation authority.
   */
  _watchClient(ps, fieldId, playerId = null) {
    const f = this.fields.find((x) => x.fieldId === fieldId) || null;
    if (!f) return fail(ERR.BAD_TARGET, 'no such field');
    this.watchers.set(ps.playerId, f.fieldId);
    this._watchPrefSet(ps, f, playerId);
    this.sendTo(ps.playerId, this._startMsg(f, ps.playerId, { watch: !f.players.includes(ps.playerId) }));
    return OK;
  }

  /**
   * Reconnect / resync: the spec of the field the player is on (fast-forwarded by the client); an eliminated human /
   * spectator seat the field it watches, else the one of the player it follows. With no client field up (a prep phase):
   * the board of the player it follows (item 56; PR #189's review — a resync in prep used to show nothing).
   */
  _resendBattle(ps) {
    if (!this.fields.some((f) => f.cc)) { this._followScout(ps, { keep: true }); return; }
    const fid = this.watchers.get(ps.playerId);
    let f = fid ? this.fields.find((x) => x.fieldId === fid) : null;
    if (!f) f = this.fields.find((x) => x.players.includes(ps.playerId)) || (this.phase === PHASE.UNITE ? this.fields[0] : null);
    if (!f && !ps.alive) f = this._watchTargetField(ps, this.fields) || this.fields[0] || null;
    if (!f) return;
    this.watchers.set(ps.playerId, f.fieldId);
    this.sendTo(ps.playerId, this._startMsg(f, ps.playerId, { watch: !f.players.includes(ps.playerId) }));
  }

  _defaultWatch() {
    this.watchers.clear();
    for (const ps of this._viewers()) {
      const own = this.fields.find((f) => f.players.includes(ps.playerId));
      // an eliminated human / spectator seat: the field of the player it follows (item 56), else the first
      const f = own || this._watchTargetField(ps, this.fields) || this.fields[0];
      if (!f) continue;
      this.watchers.set(ps.playerId, f.fieldId);
      // 「跟着谁」只对非本场玩家有意义（观战席 / 被淘汰的人 / 漏怪后没进联防的人）：阶段换场
      //（各自行动 → 联防 / 最终攻势）时客户端据此把画面自动切到那个人所在的战场、相机对准他那半。
      const followed = this._followedOnField(ps, f);
      if (ps.connected) this._sendField(ps.playerId, f.fieldId, ps.buffered === true, followed);
      if (ps.buffered) this._sendAllFieldMetas(ps.playerId);
    }
  }

  /**
   * 「回合结束后观看」/「按秒延迟」的观战者：把**每一场**战场的 meta 都发一份（只发 meta）。
   * 他们的延迟队列因此对每场战场都有「这一回合的 m.field」，切换 POV 时能立刻拿到目标战场的
   * 关卡 / 阵型信息（内容仍来自延迟时间轴，不会提前泄露当前回合）。
   */
  _sendAllFieldMetas(playerId) {
    for (const f of this.fields) {
      let meta;
      try { meta = f.battle.fieldMeta(); } catch (e) { this.reportError('fieldMeta', e); continue; }
      this.sendTo(playerId, { t: 'm.field', ...meta, fieldId: f.fieldId, kind: f.kind, live: !!f.live });
    }
  }

  /** A field's watchers plus the delayed spectators (they receive every field's frames; the lobby picks one). */
  fieldViewers(fieldId) {
    const out = this.watchersOf(fieldId);
    for (const pid of this.bufferedSpectatorIds()) if (!out.includes(pid)) out.push(pid);
    return out;
  }

  /**
   * b.start of the boss fields: players get their own pair field, eliminated humans and spectator seats the field of
   * the player they follow (item 56), else the first.
   */
  _watchBossFields(fields) {
    for (const ps of this._viewers()) {
      const own = fields.find((f) => f.players.includes(ps.playerId)) || null;
      const f = own || this._watchTargetField(ps, fields) || fields[0];
      if (!f) continue;
      this.watchers.set(ps.playerId, f.fieldId);
      this._sendStart(ps.playerId, f, { watch: !own });
    }
  }

  /**
   * The spec a spectator seat is shown: the field's own, minus the players' `contentInfo.funds` — a private number (the
   * player's funds at the battle start) that no battle effect reads, so the replica still plays the same battle. The
   * other contentInfo counters stay: battle effects read them (sim/content: handUnits, roundStats.gainedChess).
   */
  _spectatorSpec(f) {
    if (!f.spectatorSpec) {
      const s = f.spec;
      const strip = (p) => {
        if (!p || !p.contentInfo || !Object.hasOwn(p.contentInfo, 'funds')) return p;
        const { funds, ...contentInfo } = p.contentInfo;
        void funds;
        return { ...p, contentInfo };
      };
      f.spectatorSpec = s && Array.isArray(s.players) ? { ...s, players: s.players.map(strip) } : s;
    }
    return f.spectatorSpec;
  }

  /** Humans currently shown a field (its players and its watchers, spectator seats included). */
  _humansShowing(f) {
    const out = new Set();
    for (const pid of f.players) out.add(pid);
    for (const [pid, fid] of this.watchers) if (fid === f.fieldId) out.add(pid);
    return [...out].filter((pid) => { const ps = this.players.get(pid) || this.spectators.get(pid); return ps && !ps.isBot && !ps.left; });
  }

  watchersOf(fieldId) {
    const out = [];
    for (const [pid, fid] of this.watchers) if (fid === fieldId) out.push(pid);
    return out;
  }

  /**
   * `assigned`: 这是「你现在看这一场」的指定信息（延迟观战的队列据此决定放哪一场；其它战场的 meta 由
   * _sendAllFieldMetas 发出，没有这个标记）。`watchedPlayer`: 这个观战者跟着谁 —— 阶段切换到联防 / 最终攻势
   * 时战场 id 变了（`u` / `b1`），客户端据此把画面和相机自动对准那位玩家所在的战场 / 半场（原版行为；
   * 客户端的 game.js 会认这个字段）。两个标记各自独立：实时观战 / 被淘汰 / 漏怪的人没有 `assigned`，
   * 但同样需要 `watchedPlayer`（2026-12-23：以前只有 buffered 的延迟观战者拿得到）。
   */
  _sendField(playerId, fieldId, assigned = false, watchedPlayer = null) {
    const who = typeof watchedPlayer === 'string' && watchedPlayer ? watchedPlayer : null;
    const extra = assigned || who ? { ...(assigned ? { assigned: true } : {}), ...(who ? { watchedPlayer: who } : {}) } : null;
    const f = this.fields.find((x) => x.fieldId === fieldId);
    if (f) {
      let meta;
      try { meta = f.battle.fieldMeta(); } catch (e) { this.reportError('fieldMeta', e); return; }
      this.sendTo(playerId, { t: 'm.field', ...meta, fieldId: f.fieldId, kind: f.kind, live: !!f.live, ...(extra || {}) });
      try { this.sendTo(playerId, attachLiveBondLayers(f.battle, snapFrame(f.fieldId, f.battle.snapshot()))); } catch (e) { this.reportError('snapshot', e); }
      return;
    }
    if (typeof fieldId === 'string' && fieldId.startsWith('n:')) {
      const target = this.players.get(fieldId.slice(2));
      if (target && target.alive) this.sendTo(playerId, extra ? { ...this.prepFieldMeta(target), ...extra } : this.prepFieldMeta(target));
    }
  }

  /**
   * Push prepFieldMeta to whoever is scouting `ps` during prep (GitHub #87). `to` always receives the current view
   * (the player who just asked to watch); everyone scouting it receives a new `m.field` only when that view changed.
   * A live battle field owns the `n:<pid>` id, so this stays quiet once fields exist.
   */
  _notifyPrepScouts(ps, { to = null, watched = false } = {}) {
    if (!ps || !ps.alive || this.fields.length) return;
    const fid = `n:${ps.playerId}`;
    const watchers = this.watchersOf(fid);
    // 延迟观战的观战者同样要收到**所有**队友的备战棋盘：他在延迟回放里点别人时要立刻切过去，
    // 服务端得先有那几块棋盘的延迟帧（content 仍然是备战阶段的公开视图，没有 m.private）。
    for (const pid of this.bufferedSpectatorIds()) if (!watchers.includes(pid)) watchers.push(pid);
    if (!watchers.length) return;
    const meta = this.prepFieldMeta(ps);
    // Deduplicate the public payload itself: effects and enemy previews can change without any piece moving (#346).
    const sig = JSON.stringify(meta);
    const changed = sig !== ps._prepScoutSig;
    ps._prepScoutSig = sig;
    const dest = changed ? watchers : (to ? [to] : []);
    if (!dest.length) return;
    // `watched`: 这是「你现在看这一块」的指定棋盘（延迟观战的队列据此决定他的当前战场）。
    for (const pid of dest) this.sendTo(pid, watched && pid === to ? { ...meta, watched: true } : meta);
  }
}
