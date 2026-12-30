// server/match/host/entry.js — a match host (DESIGN §32.6, P1c; the design study's §6.4 方案 B): one child process — or,
// with the `worker` transport (SP_MATCH_HOST=worker), one worker thread (server/match/host/index.js) — per content set
// with gameplay plugins, running every match of that set. Either has its own module table ("worker" below means either),
// so the process-wide singletons of the server's code — server/data.js getData(), the content modules' gameData(), the
// kit registries, the meta effect registry — are this content set's: not one line of the sim, the match or the content
// code changes for it.
//
// Boot (a worker's workerData — a child process's first message, { type: 'init', … } — is { cs, hashInput, files, bounds,
// options }):
//   1. heartbeats start (every options.heartbeatMs, default 1 s: server/match/host/index.js terminates a worker whose
//      heartbeats stop — its matches end with 'plugin-hang');
//   2. the content set is checked: every data file's bytes (`files`, as served) hash to its entry of `hashInput.data`,
//      and `hashInput` hashes to `cs` (shared/plugins/identity.js contentHashOf) — the same composition a browser checks;
//      anything else: 'boot-error' and the worker exits (the room's match ends with 'plugin-start');
//   3. the files are parsed and installed with server/data.js setData — before anything that reads the data is imported —
//      and `bounds`, the official-bounds snapshot the main process validated the set against (shared/plugins/officialBounds.js,
//      DESIGN §32.5), with installOfficialBounds: the engine's plugin caps are the ones the set's pages install (none: the floor);
//   4. when the set carries data.dsl, each prep spec is registered on this process's MetaRegistry
//      (getDefaultRegistry + registerDslMeta) and remembered as a prep-only grant;
//   5. server/match/Match.js is imported (options.matchModule instead: tests only, like the lobby's MatchClass) and
//      wrapped so each player receives those grants, 'ready'.
// Messages (from index.js / proxy.js; queued until booted, then handled in order):
//   { type: 'create', matchId, opts }       new Match({ ...options.matchOptions, ...opts, data, log, now, send, broadcast,
//                                           onEnd }) and start() — send / broadcast / onEnd post 'send' / 'broadcast' /
//                                           'end' back; a match that cannot be created posts 'failed', and so does one whose
//                                           opts.version (absent: act2autochess) is not the installed data's version
//                                           (shared/versions.js versionOfData; DESIGN §35.23 — an official version's host)
//   { type: 'call', matchId, method, args, id? }   one MATCH INTERFACE call; with `id` its answer is posted as 'reply'
//   { type: 'dispose', matchId }            the match is disposed and forgotten
// Logs go to the main process ('log': its logger prefixes them with the set's `[cs:<8 hex>]`).
// options.virtualTime (tests / tools only): the matches run on a VirtualScheduler stepped in 20 ms slices — an all-AI
// match to its end in seconds — with the heartbeats still going.

import { parentPort, workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { getData, setData } from '../../data.js';
import { snapshotMatch, restoreMatch } from '../snapshot.js';
import { createRngFromState } from '../../sim/rng.js';
import { installOfficialBounds } from '../../../shared/plugins/officialBounds.js';
import { contentHashOf } from '../../../shared/plugins/identity.js';
import { DEFAULT_VERSION, versionOfData } from '../../../shared/versions.js';

/** A worker thread (parentPort), else a child process (its IPC channel). */
const viaWorker = !!parentPort;
const rawPost = viaWorker ? (m) => parentPort.postMessage(m) : (m) => { if (process.connected) process.send(m); };
const post = (m) => { try { rawPost(m); } catch (e) { try { rawPost({ type: 'log', level: 'error', text: `[host] a message could not be posted: ${e?.message || e}` }); } catch { /* gone */ } } };
/** The content set and the options: a worker's workerData now, a child process's first message (init). */
let cs = null;
let hashInput = null;
let files = null;
let bounds = null;
let scripts = [];
let sandbox = false;
/** PLUGIN API v2: the content set's interaction windows (docs/PLUGINS.md §10b) — data, injected into every match. */
let offers = [];
let options = {};
const adopt = (init) => { ({ cs, hashInput, files, bounds = null, scripts = [], sandbox = false, offers = [] } = init || {}); options = (init && init.options) || {}; };
if (viaWorker) adopt(workerData);
// a child process whose parent is gone has nothing left to do
if (!viaWorker) process.on('disconnect', () => process.exit(0));
const text = (a) => a.map((x) => (x instanceof Error ? (x.stack || x.message) : typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(' ').slice(0, 4000);
const log = {
  info: (...a) => post({ type: 'log', level: 'info', text: text(a) }),
  warn: (...a) => post({ type: 'log', level: 'warn', text: text(a) }),
  error: (...a) => post({ type: 'log', level: 'error', text: text(a) }),
  debug: () => {},
};
let beat = null;
/**
 * 心跳 + **卡顿诊断**（2026-11-25）。
 *
 * 背景：玩家深潜打到 63 层「一刀卡死」，宿主日志只有 `version-hang: no heartbeat for 19 s` ——
 * 只知道事件循环被阻塞了 19 秒，**不知道卡在哪一回合、什么阶段、多少单位**。
 * 这里记录每次心跳与上一次的间隔：正常情况下就是一个心跳周期（1 s），
 * 一旦间隔明显超出（> 2.5 个周期或 > 3 s），说明上一个 tick 里的同步计算把事件循环占住了，
 * 于是把当时每个对局的回合/阶段/单位数/内存打出来 —— 下次再卡就有据可查。
 */
const beatEvery = Math.max(50, Number(options.heartbeatMs) || 1000);
let lastBeatAt = 0;
const describeMatches = () => {
  const parts = [];
  for (const [id, m] of matches) {
    if (!m) continue;
    const info = (() => {
      try {
        const units = (m.fields || []).reduce((n, f) => n + ((f && f.units && f.units.size) || 0), 0);
        return `round=${m.round} phase=${m.phase} units=${units}`;
      } catch { return 'round=? phase=?'; }
    })();
    parts.push(`${id}(${info})`);
  }
  return parts.length ? parts.join(', ') : '(no match)';
};
const startBeat = () => {
  if (beat) return;
  beat = setInterval(() => {
    const now = Date.now();
    const gap = lastBeatAt ? now - lastBeatAt : 0;
    if (lastBeatAt && gap > Math.max(3000, beatEvery * 2.5)) {
      const mb = Math.round(process.memoryUsage().heapUsed / 1048576);
      log.warn(`[host] event loop stalled ~${gap} ms (heartbeat ${beatEvery} ms, heap ${mb} MB): ${describeMatches()}`);
    }
    lastBeatAt = now;
    post({ type: 'hb' });
  }, beatEvery);
};
if (viaWorker) startBeat();

/** @type {any[]} messages that came before the boot finished */
const queue = [];
let booted = false;
let MatchClass = null;
let VirtualScheduler = null;
/** Prep EffectRefs this content set grants to every player. Empty when the set has no data.dsl. */
let dslGrants = [];
/** @type {Map<string, any>} */
const matches = new Map();
const ERR_INTERNAL = 'INTERNAL';

let started = viaWorker;
const onMessage = (m) => {
  if (!started) {
    // a child process: the first message is the content set (init); the boot starts then
    if (m && m.type === 'init') { started = true; adopt(m); startBeat(); run(); }
    return;
  }
  if (!booted) queue.push(m); else handle(m);
};
if (viaWorker) parentPort.on('message', onMessage); else process.on('message', onMessage);

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Register every prep spec on this process's MetaRegistry and return the keys to grant.
 * A throw fails the boot: a match must not start with a dropped prep effect.
 * [ASSUMED] A content-set DSL meta spec is on for every player of that set. Authors cannot register global:
 * (DESIGN §32.7). The grant itself is applied when the match constructs its players.
 */
async function installPrepDsl(data) {
  const table = data && data.dsl;
  if (!table || typeof table !== 'object' || Array.isArray(table) || !Object.keys(table).length) return [];
  const { getDefaultRegistry } = await import('../effectsMeta.js');
  const { registerDslMeta } = await import('../dslMeta.js');
  const registry = getDefaultRegistry();
  const grants = [];
  const seen = new Set();
  for (const [pluginId, specs] of Object.entries(table)) {
    if (!Array.isArray(specs)) {
      const err = new Error('PLUGIN_DSL_SHAPE data.dsl: entries must be arrays');
      err.code = 'PLUGIN_DSL_SHAPE';
      throw err;
    }
    for (const spec of specs) {
      registerDslMeta(registry, spec, { pluginId });
      const key = spec && spec.meta && spec.meta.key;
      if (typeof key === 'string' && !seen.has(key)) { seen.add(key); grants.push({ key }); }
    }
  }
  return grants;
}

/** Push the set's prep grants onto each player. A probe match with no effects array is left alone. */
function grantPrepDsl(match, grants) {
  if (!grants.length || !match || !match.players || typeof match.players.values !== 'function') return;
  for (const ps of match.players.values()) {
    if (!ps || !Array.isArray(ps.effects)) continue;
    for (const g of grants) {
      if (ps.effects.some((e) => e && e.key === g.key)) continue;
      // battle: false keeps the grant out of the battle's playerEffects (player/round.js).
      ps.effects.push({ id: `dsl:${g.key}`, key: g.key, battle: false, hidden: true });
    }
  }
}

async function boot() {
  if (!hashInput || typeof hashInput !== 'object' || !hashInput.data || !files) throw new Error('no content set was given');
  if (sandbox) for (const name of Object.keys(files)) files[name] = Uint8Array.from(files[name]);
  for (const [name, h] of Object.entries(hashInput.data)) {
    // (a child process receives the bytes as a Uint8Array: the IPC channel's structured clone)
    const b = files[name];
    if (!b) throw new Error(`data/${name}.json is missing`);
    if (sha256(b) !== h) throw new Error(`data/${name}.json does not match its hash in the content set (changed on disk since the server started?)`);
  }
  if (contentHashOf(hashInput) !== cs) throw new Error('the content set does not hash to its cs');
  const decoder = new TextDecoder('utf-8');
  /** @type {Record<string, any>} */
  const data = {};
  for (const name of Object.keys(hashInput.data)) data[name] = JSON.parse(decoder.decode(files[name]));
  setData(data);
  installOfficialBounds(bounds && bounds.v === 1 ? bounds : null);
  if (Object.values(data.garrisons ?? {}).some(g => g.operatorTrait)) {
    const { installServerOperatorTraits } = await import('../../plugins/operatorTraits.js');
    await installServerOperatorTraits(data);
  }
  if (scripts.length) {
    const { verifyScripts, scriptExecution, loadScripts } = await import('../../../shared/plugins/scriptLoad.js');
    verifyScripts(scripts, hashInput);
    if (sandbox !== (scriptExecution(scripts) === 'sandbox')) throw new Error('script execution mode mismatch');
    if (sandbox) {
      if (viaWorker || !process.permission || process.env.SP_PLUGIN_SCRIPTS !== 'sandbox') throw new Error('PLUGIN_SANDBOX_DISABLED');
      const sandboxModule = await import('../../../shared/plugins/sandbox.js');
      await sandboxModule.initializeSandbox({ loadSES: () => import('ses') });
      await import('../../sim/spec.js');
      const { parse } = await import('acorn');
      await sandboxModule.installSandboxScripts(scripts, { hashInput, parse, log: log.info });
    } else await loadScripts(scripts, { hashInput, log: log.info });
  }
  // After setData, before Match: Match reads opts.registry || getDefaultRegistry(), the same singleton.
  dslGrants = await installPrepDsl(data);
  const mod = await import(typeof options.matchModule === 'string' && options.matchModule ? pathToFileURL(options.matchModule).href : '../Match.js');
  const Inner = mod.Match || mod.default;
  if (typeof Inner !== 'function') throw new Error('the match module exports no Match');
  // [ASSUMED] Grant the prep EffectRefs after super(), once players exist (DESIGN §32.7).
  MatchClass = class ContentMatch extends Inner {
    constructor(opts) {
      // Rules come from the verified content identity, never the per-room create payload.
      const bound = { ...opts, offers };
      delete bound.rules;
      if (hashInput.rules) bound.rules = hashInput.rules;
      super(bound);
      grantPrepDsl(this, dslGrants);
    }
  };
  if (options.virtualTime) ({ VirtualScheduler } = await import('../scheduler.js'));
}

/** A MATCH INTERFACE method a match class may lack: what the platform does then (server/lobby.js callMatch). */
function fallback(match, method, args) {
  if (method === 'onLeave' && typeof match.onDisconnect === 'function') return match.onDisconnect(...args);
  if (method === 'setLoadout') return { error: 'ROOM_STARTED', detail: 'stored for the next match' };
  if (method === 'requestSetupReroll' || method === 'cancelSetupReroll') return { error: 'WRONG_PHASE' };
  return undefined;
}

/** A plain copy of a match's answer that a MessagePort can carry. */
function plain(r) {
  if (r == null || typeof r !== 'object') return r ?? { ok: true };
  try { return JSON.parse(JSON.stringify(r)); } catch { return { error: ERR_INTERNAL }; }
}

/** 赛事积分快照：每回合 / 终局由 worker 回传主进程，主进程再按 matchKey 上报榜单。 */
function tournamentView(m) {
  // 优先用对局里**最近一次结算**留下的队员快照：终局时玩家已被淘汰、棋盘清空，
  // 现场再读 activatedLayers() 会变成 0，而最后一次结算的盟约层数是真实有效的。
  let players = Array.isArray(m.tournamentPlayers) && m.tournamentPlayers.length
    ? m.tournamentPlayers.map((p) => ({ ...p }))
    : null;
  if (!players) {
    players = [];
    try {
      for (const ps of m.players?.values?.() || []) {
        if (!ps || ps.isBot) continue;
        players.push({
          playerId: ps.playerId, name: ps.name, seat: ps.seat, left: ps.left === true,
          perfectRounds: Number(ps.stats?.perfectRounds) || 0, leaks: Number(ps.stats?.leaks) || 0,
          // 只算这名队员**已激活盟约**的永久层数（PlayerState.activatedLayers），不含临时层。
          bondLayers: Math.max(0, Math.floor(Number(typeof ps.activatedLayers === 'function' ? ps.activatedLayers() : 0) || 0)),
        });
      }
    } catch { /* 快照失败不拖累对局 */ }
  }
  return {
    score: Math.max(0, Number(m.tournamentScore) || 0),
    perfect: Math.max(0, Number(m.tournamentPerfectRounds) || 0),
    unite: Math.max(0, Number(m.tournamentUniteSuccess) || 0),
    bondLayers: Math.max(0, Number(m.tournamentBondLayers) || 0),
    boss: Number(m.tournamentBoss) || 0,
    hidden: Number(m.tournamentHidden) || 0,
    round: Number(m.round) || 0,
    players,
    // 每回合积分流水（结算 / 终局）：主进程上报给 matchmaker 存下来，供赛后与玩家对峙。
    // 只带最近 20 回合：更早的回合早已在之前的帧 / 上报里入库，避免 IPC 帧无限增长。
    roundLog: Array.isArray(m.tournamentRounds) ? m.tournamentRounds.slice(-20) : [],
  };
}

/** The diagnostics of a match (tests): its phase, errors, verify counters and fields. */
function diag(match) {
  return {
    phase: match.phase ?? null, round: match.round ?? null, ended: !!match.ended, cs: match.cs ?? null, modeId: match.modeId ?? null,
    version: versionOfData(installed),
    errorCount: match.errorCount ?? 0, errors: (match.errors || []).slice(0, 3).map((e) => String(e?.label || e?.message || e).slice(0, 200)),
    verifyStats: match.verifyStats ? { ...match.verifyStats } : null, simErrors: match.simErrors ?? 0,
    fields: Array.isArray(match.fields) ? match.fields.map((f) => ({ fieldId: f.fieldId, kind: f.kind, players: Array.isArray(f.players) ? [...f.players] : [], mode: f.mode ?? null,
      authority: f.authority ?? null, done: !!f.done, resultSource: f.resultSource ?? null, battleId: f.battleId ?? null })) : [],
  };
}

function create(matchId, opts) {
  // an official version's match runs on that version's data only (DESIGN §35.23): never another version's data set
  const want = typeof opts.version === 'string' ? opts.version : DEFAULT_VERSION;
  if (want !== versionOfData(installed)) {
    log.error(`[host] match ${matchId} asks for version ${want}, this host runs ${versionOfData(installed)}`);
    post({ type: 'failed', matchId, error: `version ${want} is not this host's (${versionOfData(installed)})` });
    return;
  }
  const sched = options.virtualTime && VirtualScheduler ? new VirtualScheduler({ start: Date.now() }) : null;
  let match;
  try {
    match = new MatchClass({
      ...(options.matchOptions || {}),
      ...opts,
      // 断点续玩：宿主里的对局也在安全点把检查点回传主进程（server/persist/persister.js）。
      // 主进程拿不到 Match 本体，只能由这里 snapshotMatch（opts.checkpoints 由 lobby 在开启持久化时置位）。
      ...(opts.checkpoints === true ? { onCheckpoint: (m, reason) => {
        try {
          const doc = snapshotMatch(m);
          if (doc) post({ type: 'checkpoint', matchId, reason: String(reason || 'tick'), doc });
        } catch (e) { log.warn?.(`[host] match ${matchId} checkpoint failed: ${e?.message || e}`); }
      } } : {}),
      // the content set installed at boot (server/data.js getData)
      data: installed,
      // the match names itself in its lines ([match <code>] …), as in the server process (the host adds [cs:<8 hex>])
      log,
      now: Date.now,
      send: (playerId, msg) => { post({ type: 'send', matchId, playerId, msg }); return true; },
      broadcast: (msg) => post({ type: 'broadcast', matchId, msg }),
      onEnd: (summary) => post({ type: 'end', matchId, summary: plain(summary) }),
      // 赛事积分：worker 里的 Match 每回合 / 终局调用，回传快照给主进程（由 MatchProxy 触发 lobby 上报）。
      onTournamentRound: () => {
        try { post({ type: 'tournament', matchId, data: plain(tournamentView(match)) }); } catch { /* ignore */ }
      },
      ...(sched ? { scheduler: sched } : {}),
    });
  } catch (e) {
    log.error(`[host] match ${matchId} could not be created`, e);
    post({ type: 'failed', matchId, error: String(e?.message || e).slice(0, 300) });
    return;
  }
  matches.set(matchId, match);
  // 断点续玩：带存档创建时不再 start()，而是把存档灌回去（与主进程 restoreLocal 的 apply 同一个函数）
  if (opts.restoreDoc) {
    let ok = false;
    try {
      ok = restoreMatch(match, opts.restoreDoc, { createRngFromState, log, replay: opts.restoreReplay === true });
    } catch (e) {
      log.error(`[host] match ${matchId} could not be restored: ${e?.message || e}`);
      ok = false;
    }
    if (!ok) {
      matches.delete(matchId);
      try { match.dispose?.(); } catch { /* ignore */ }
      post({ type: 'failed', matchId, error: 'checkpoint refused' });
      return;
    }
    post({ type: 'restored', matchId, ok: true });
    // 赛事房：恢复成功后立刻回传一份积分快照。
    // 不这样做的话，主进程的 MatchProxy 里积分计数会一直是 0，直到下一次结算；
    // 这段时间里如果宿主再次出错 / 被停掉，_recordTournament 会拿 0 覆盖榜单上已有的分数。
    if (match.tournament) {
      try { post({ type: 'tournament', matchId, restored: true, data: plain(tournamentView(match)) }); } catch { /* ignore */ }
    }
    if (sched) pump(match, sched);
    return;
  }
  try { match.start(); } catch (e) {
    log.error(`[host] match ${matchId} failed to start`, e);
    matches.delete(matchId);
    try { match.dispose?.(); } catch { /* ignore */ }
    post({ type: 'failed', matchId, error: String(e?.message || e).slice(0, 300) });
    return;
  }
  if (sched) pump(match, sched);
}

/** server/data.js getData() is the content set after the boot (setData): every match gets it as its data. */
let installed = null;

/** Virtual time (tests): run the match's scheduler in slices, the heartbeats in between. */
function pump(match, sched) {
  const slice = () => {
    if (match.disposed || !matches.has(findId(match))) return;
    const t0 = Date.now();
    while (sched.pending() > 0 && Date.now() - t0 < 20) sched.runNext(); // loop-cap: 20 ms of wall time a slice (virtual time, tests only)
    if (sched.pending() > 0) setImmediate(slice);
  };
  setImmediate(slice);
}
const findId = (match) => { for (const [id, m] of matches) if (m === match) return id; return null; };

function handle(m) {
  if (!m || typeof m !== 'object') return;
  if (m.type === 'create') { if (!matches.has(m.matchId)) create(m.matchId, m.opts || {}); return; }
  const match = matches.get(m.matchId);
  if (m.type === 'dispose') {
    if (match) { matches.delete(m.matchId); try { match.dispose?.(); } catch (e) { log.error(`[host] match ${m.matchId} dispose threw`, e); } }
    return;
  }
  if (m.type === 'call') {
    let result;
    if (!match) result = { error: 'WRONG_PHASE', detail: 'no running match' };
    else if (m.method === 'diag') result = diag(match);
    else {
      try {
        // aiHandoverView / acceptAiHandover are ordinary match calls. Their reply is { ok } | { error, detail },
        // the same frame as handle (aiHandoverView also carries the eligibility snapshot).
        const fn = match[m.method];
        result = typeof fn === 'function' ? fn.apply(match, Array.isArray(m.args) ? m.args : []) : fallback(match, m.method, m.args || []);
      } catch (e) {
        log.error(`[host] match ${m.matchId} ${m.method} threw`, e);
        result = { error: ERR_INTERNAL };
      }
    }
    if (m.id != null) post({ type: 'reply', matchId: m.matchId, id: m.id, result: plain(result) });
  }
}

function run() {
  boot().then(async () => {
    installed = getData();
    booted = true;
    post({ type: 'ready' });
    for (const m of queue.splice(0)) handle(m);
  }, (e) => {
    post({ type: 'boot-error', error: String(e?.message || e).slice(0, 300) });
    log.error('[host] the content set did not boot', e);
    setTimeout(() => process.exit(1), 50);
  });
}
if (viaWorker) run();
