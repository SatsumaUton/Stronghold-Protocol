// server/lobby.js — rooms, seats, host, AI seats, ready/start, reconnect, and room → Match wiring
// (DESIGN §2, §6.1 LOBBY, §8.1). Implements the handler interface consumed by server/net.js.
//
// Rules (the choices where DESIGN is silent are marked ▸):
//   * Rooms are keyed by 4-letter codes from an unambiguous alphabet (no I/O, letters only). Join codes are
//     case-insensitive.
//   * 'solo' rooms hold exactly one human and never bots. 'coop' rooms have 4 seats (humans + AI bots).
//     Humans and bots take the lowest free seat index; seat indexes never compact.
//   * ▸ Being in a LOBBY room and sending room.create / room.join implicitly leaves it. While your room is
//     in a match, create/join of another room fails with ROOM_STARTED (send g.leave or room.leave first).
//   * room.create {mode, difficulty?, test?}: ▸ without a difficulty the room starts at DEFAULT_DIFFICULTY (标准) and the
//     host changes it in the room — the event's 联合模拟 creates the room first (research 06 §3.2), the starting
//     difficulty is not recorded [ASSUMED: 标准, the first one unlocked; the event room research 06 §3.2 describes shows
//     ♜ 标准模拟 in its footer pill]. The game's own lobby always sends the remembered one.
//   * Host-only: room.setDifficulty, room.setAiPicksLast, room.setSoloUnlimited, room.addBot, room.removeBot, room.kick,
//     room.start.
//     ▸ Changing the difficulty or the AI-picks-last option (co-op only) un-readies the other humans.
//     ▸ 「不限时」 (room.setSoloUnlimited { on }, DESIGN §35.23.10): a solo room of a version whose rules.soloTimed is
//       true, off by default. On, the match is built with opts.soloUnlimited (preparation and 机变 untimed — the existing
//       Match opt-out). room.state carries `soloUnlimited: true` only while it is on, so a default room.state stays
//       identical. A switch to a version whose solo is not timed clears it. A create that sends the key on a co-op room
//       or an untimed version is ignored.
//     ▸ room.start requires every other human to be connected and ready; the host's start counts as the host's
//     ready (the host may still toggle room.ready for display).
//   * room.kick {seat, playerId} (community report #17, owner approved): before the match only, the host removes another
//     human like an AI seat (an AI seat stays room.removeBot's; never the host itself). `playerId` names the player the
//     host confirmed: a seat that changed hands meanwhile (left, someone else joined) is refused with BAD_TARGET. The
//     seat is freed at once and the player gets `room.closed {reason:'kicked'}` — now, or on the next resume when
//     offline (with the result replay, as the grace timeout) —, so the reconnect token no longer leads back to the seat
//     (it stays the player's identity: net.js sessions belong to players, not seats). ▸ No ban: the player may join
//     again with the code.
//   * Host migration: when the host leaves (or is removed), the lowest-seat remaining human (connected
//     ones first) becomes host. A room without humans is disposed (bots never keep a room alive).
//   * Disconnect in LOBBY: the seat shows connected=false and is freed after `lobbyGraceMs` (60 s); a
//     session that comes back after that gets `room.closed {reason:'timeout'}`.
//     Disconnect in a match: the seat is kept and match.onDisconnect(playerId) is called.
//   * Reconnect: `hello` with a known token (reconnect window, 10 min, see net.js) rebinds the session;
//     the lobby then broadcasts room.state and, in a match, calls match.onReconnect(playerId).
//     Solo runs (下半: "休整期及机变阶段没有时间限制…24小时内随时返回", research 01 §1 / 06 §17): a session that drops
//     while its solo room's match runs stays resumable for the official `config.constants.singleReconnectTime`
//     (86400 s; option `soloReconnectWindowMs` overrides it) instead of the 10-minute window (net.js
//     session.resumeWindowMs, set at every disconnect). 第一期's constData has no singleReconnectTime, so that solo
//     uses the same 24 h figure as a carried-over convenience [ASSUMED] — not because the run is untimed (a 第一期 solo
//     is timed unless the room's 「不限时」 is on, §35.23.10). Only after that does expiry turn into
//     match.onLeave ('abandoned'). The extension outlives the match, so a run that ended meanwhile (e.g. a server-run
//     Final Assault) still shows its result on the player's return.
//     A repeated hello on a live connection is a full resync: room.state goes to the requester only
//     (broadcast only when the seat visibly changed, e.g. a rename in LOBBY); the heavy part (match.onReconnect,
//     or the result replay below) runs at most once per `resyncMinGapMs` per session — extra requests inside
//     that window coalesce into one deferred resync, so hello spam cannot amplify into ~15 KB per request.
//   * Result replay: the match's final m.public and each human's m.result are kept after the match ends. A
//     human who resyncs (resume after a drop, a reloaded tab, a repeated hello) while the room is back in LOBBY
//     gets room.state followed by those two frames again, until they act in the room (ready, difficulty, the
//     AI-picks-last option, AI seats, start), leave it, or a new match starts. A human removed by the lobby grace
//     gets them right after `room.closed {timeout}` on their next resume (Match.onReconnect cannot do this: the
//     lobby drops the match reference at onEnd and disposes it on the next macrotask).
//   * Per-network limits (internet clients only, see net.js clientAddress): at most `maxRoomsPerAddr` rooms
//     created from one network may exist at once and at most `maxMatchesPerAddr` matches started from one
//     network may run at once (room.create / room.start → ERR.RATE). Without them a socket loop could fill
//     `maxRooms` or keep hundreds of unattended matches simulating for the whole reconnect window.
//   * Permanent departure during a match (room.leave, g.leave, reconnect window expired): the seat is
//     marked departed (shown as connected=false), match.onLeave(playerId) is called, and the seat is freed
//     when the match ends. 'g.leave' is handled here and never reaches match.handle().
//   * All other 'g.*' messages go to room.match.handle(playerId, msg); its {ok}/{error} becomes the reply.
//   * Match lifecycle: room.start → new Match({...}) → room.state (inMatch=true) → match.start(). The match gets
//     `matchNo` = the room's match number (1, 2, …): with the seed it keeps battleIds unique across the room's
//     matches, so a late b.progress / b.result of the previous match is ignored by the next one (DESIGN §14).
//     onEnd(summary) → room back to LOBBY (departed seats freed, humans un-readied, disconnected humans
//     get the lobby grace), dispose() on the next macrotask. Players can start again.
//   * room.closed reasons: 'timeout' (removed after lobby grace), 'kicked' (room.kick, room.removeSpectator), 'empty' (a
//     spectator whose room lost its last player), 'shutdown' (server stopping).
//   * Operator loadout (DESIGN §16): room.loadout { entries } is checked strictly against the game data
//     (shared/protocol.js checkLoadout: known visible chess, a skill index legal for the normal AND the elite status, a
//     module of the elite or 'none'; any bad entry rejects the whole message, nothing is stored). ▸ It is stored on the
//     session (it follows the player into every room they create/join, and survives a resume) and on the seat; the
//     match receives seats[].loadout (bots: none — they fight with the defaults). ▸ Accepted any time: in a LOBBY room
//     (or outside a room) it simply replaces the stored one; while the room's match runs it is also handed to
//     match.setLoadout(playerId, loadout), which accepts it only during INFO_CHECK (the 干员调配 entry of the briefing)
//     and refuses it afterwards (WRONG_PHASE: the match's loadout is locked, the stored one applies to the next match).
//     ▸ Its `ops` (0.2.2: the per-operator 潜能 / 练度, shared/protocol.js checkLoadoutOps — an operator of the 干员调配
//     roster or the 自选 owned pool, strict like the entries) travel with it: session.ops / seat.ops / seats[].ops and
//     match.setLoadout(playerId, loadout, ops); a message without `ops` sets none (every operator 潜能 6, 精英2 Lv.60).
//   * Operator ownership (干员持有, 0.2.0 补位, owner's decision 2026-10-05): room.ownership { notOwned } — the base chess
//     ids the player marked as not owned — is checked leniently (shared/protocol.js checkNotOwned: anything that is not
//     a droppable NORMAL chess is dropped, never the whole list; only a malformed list is BAD_MSG) and stored on the
//     session and the seat like the loadout. The match receives seats[].notOwned when it starts (bots: none — they own
//     every operator) and keeps it for its whole length: the setting is out of match ("局外设置，下一局生效"), so while
//     the room's match runs a new list is only stored for the next match (ROOM_STARTED 'stored for the next match',
//     never handed to the match). A spectator's list stays on its session.
//   * 自选编队 (0.2.0 DIY, the owner's decisions of 2026-10-05): room.diy { picks } — the player's picks for the four DIY
//     slots ({ [slotBaseId]: { charId, skillIndex?, uniEquipId? } | null }) — is checked leniently (shared/protocol.js
//     checkDiyPicks against the game data and the kit registry, server/sim/content/kits/index.js KITTED_CHARS: an
//     illegal pick — an operator without a kit, another tier's prototype, a prototype off its locked skill, a second slot
//     of one owned operator, the same operator twice in a tier, an unknown slot / skill / module — is dropped, never the
//     whole roster; only malformed picks are BAD_MSG) and stored on the session and the seat exactly like the
//     not-owned list: the match receives seats[].diy when it starts (bots: none — they field no 自选 piece [ASSUMED]),
//     and a change while it runs is stored for the next match (ROOM_STARTED 'stored for the next match'). Every
//     `welcome` carries `diyKitted` (welcomeInfo): the operators a DIY slot may field, so the client's picker offers
//     exactly what the server accepts.
//   * 干员皮肤 (docs/SKINS.md): room.skins { skins } — `{ [charId]: skinId }`, the appearance each operator wears — is
//     a plain map of charIds to skinIds, at most SKIN_LIMITS.entries (256 [ASSUMED]); a bad shape is BAD_MSG and does
//     not clear the stored choice. A charId neither the room's content nor the cross-period 名片干员 roster has is
//     dropped (shared/protocol.js checkSkinSelection; the roster since DESIGN §37.325, so a seat card of another period
//     wears its outfit — a match start keeps only the room's operators, seatSettings). An unknown skinId can do nothing
//     worse than fail to resolve in the client's spineEntry.
//     Stored on the session and the seat. Unlike
//     the settings above there is NO phase gate: a match receives seats[].skins when it starts AND takes a later change
//     at once (match.setSkins, any phase), because the choice is public — a teammate sees your model — and cosmetic.
//     The room's members see a seat's map as room.state seats[].skins (human seats with a non-empty map only, so a room
//     without skins sends what it sent before): the waiting room's 名片干员 seat cards wear the outfit of the operator
//     they show (the maintainer's decision 4 of 2026-10-21; the client picks that operator's entry — ui/seatArt.js
//     seatCardSkin — exactly as a match card reads Match.publicView().players[].skins). A changed map is broadcast while
//     the room waits; during a match its m.public carries it, and the room.state at the match's end. [ASSUMED] The whole
//     map rides in room.state, not one skinId per card: a seat without a pick shows an operator its clients choose by
//     player id (ui/seatArt.js seatOperator), which the server does not compute.
//   * 名片干员 (PR #643 split 6; other periods #877, DESIGN §37.325): room.card { charId } — the operator whose portrait
//     fills the player's seat card in the waiting room, '' for none — is kept only when cardAllowed: an operator of the
//     cross-period roster (data/card-roster.json, shared/cardRoster.js: every official period's visible, non-自选 chess
//     operators and 自选编队 pool), or a card candidate of the room's own content (cardCharIds: its visible chess records
//     and its 自选 pool — a plugin operator in a room with gameplay plugins). The roster is asked first, so a card of
//     another period never loads a version's data. Another id (a hidden preset, a stand-in body, an unknown id: BAD_MSG)
//     leaves the stored one. Stored on the session (it follows the player into the next room) and the seat; the room's
//     members see it as room.state seats[].card (human seats with a card only, so a room without one sends what it sent
//     before). Checked again when the player takes a seat (humanSeat), when the room switches version (applyVersion)
//     and when its plugins change (setPlugins, DESIGN §37.326): an official operator's card stays, one the room's content
//     no longer has (a plugin operator) is left off or taken off that seat — the session keeps it, and the player's page
//     sends the card it can show for the room (ui/loadoutSync.js installCardSync). Without a roster in the server's data
//     (a test data directory) only the room's content counts. Cosmetic: no phase gate, never handed to a match.
//     [ASSUMED] A card picked in this browser stands in for the event's account assistant (名片形象, display_meta_table
//     avatarTypeData ASSISTANT); the client's default for a seat without one is ui/seatArt.js'.
//   * Content identity (DESIGN §32, the plugin system's first step): the lobby is given the server's vanilla content
//     (server/plugins/identity.js; none in unit tests that build a Lobby without it). Every `welcome` carries
//     `content: { vanilla: <cs> }` — and `plugins: <n>` when this server has n > 0 unofficial plugins (every class but a
//     language: the title screen's 「本服务器安装了 N 个插件」; a page fetches the catalogue only when n > 0 and something
//     needs it, so a server without plugins sends exactly what it sent before) —, every room's `room.state.content` is
//     `{ cs, vanilla: true, plugins: [] }` while it has
//     no plugin, and the match receives `cs`, which it copies into every BattleSpec (the sim never reads it;
//     diagnostics and replays name the content with it).
//   * The room's plugins (DESIGN §32 P1a — cosmetic plugins only): room.setPlugins { plugins: [{ id }] } — host-only,
//     before the match, and ▸ like a difficulty change it un-readies the other humans. The lobby asks the server's
//     visual sets (server/plugins/visualSet.js resolve: loaded cosmetic plugins of scope `room`, their requirements
//     switched on, in load order, within the size limit — PLUGIN_UNKNOWN / PLUGIN_BLOCKED / PLUGIN_DEPENDENCY /
//     PLUGIN_CONFLICT / PLUGIN_LIMIT otherwise; none given to the Lobby → PLUGIN_UNKNOWN) and the room's content becomes
//     `{ cs, vanilla: true, vs, plugins: [{ id, version, class, hash, auto? }], warnings, bytes }`: `cs` stays the vanilla
//     one — art never changes a battle, so the match, its BattleSpecs and the golden results are those of the original
//     content and ▸ such a match counts as the original game in the statistics overview (the owner's decision of
//     2026-10-13: gameplay and numbers unchanged) —, `vs` names the
//     art every member's page draws with (/vs/<vs16>/overlay.json, composed by public/js/content.js on the page's own
//     manifest). An empty list brings back
//     exactly the vanilla shape above. The set is the room's: kept across its matches and a host change, held in the
//     visual sets while the room uses it (hold / release) and gone with the room. The same set again (the same `vs`)
//     un-readies nobody; ▸ when only its 「自动」 marks changed (a plugin first switched on automatically is now chosen, or
//     the other way round) the new state is broadcast without un-readying. A request that changes nothing (the same `vs`
//     and the same marks) — or a refused one — leaves the host's result replay (a settlement screen still open:
//     dropReplay; a change is the host moving on). ▸ When a plugin of the room's set changes on disk while the room holds
//     it (the visual sets' onStale, after the registry read the folders again), the host is told once (an m.toast: apply
//     the room's plugins again — the panel's 「重新应用」 sends the same list, which resolves to the set of the files as
//     they are now) — during a match, once the room is back in its lobby (onMatchEnd), when it can be done; nothing
//     changes by itself — ▸ but in a room the plugin studio names (DESIGN §32.9: `autoApplyPlugins`, set by
//     server/studio/index.js — a room whose host is the plugin's author or whose host is its only player) the same choice
//     is applied again at once, during a match too (refreshPlugins: art never changes a battle, the `cs` stays the vanilla
//     one; nobody is un-readied), and the host is told only when that fails.
//   * Gameplay plugins (DESIGN §32.6, P1c): room.setPlugins also takes the server's content plugins (data: numbers,
//     records, modes). The lobby's `plugins` (server/plugins/roomSets.js) closes the list over its requirements, refuses
//     conflicts, other classes and scopes, what the server owner's plugins/config.json does not allow and — unless it
//     allows them — gameplay plugins made for other game versions (PLUGIN_INCOMPATIBLE), and builds the room's content set:
//     a `cs` of its own (server/plugins/contentSets.js; at most limits.maxSets such sets held by rooms at once, else
//     PLUGIN_BUSY). The room's content is then `{ cs, vanilla: false, plugins: [{ id, version, class, hash, auto? }],
//     warnings, bytes, dataBytes, vs?, modes?, modeId? }` and ▸ the room is held to it like to a visual set (holdContent /
//     releaseContent). Its members' pages load and check that set (/cs/<cs16>/…, public/js/content.js) and say so with
//     room.contentReady { cs } — `seats[].content` (and `spectators[].content`) is 'loading' | 'ready' | 'failed' in such a
//     room only, reset to 'loading' when the set changes and when the member's socket drops (a reloaded page loads it
//     again); room.ready { ready: true } and room.start wait for every player's 'ready' (CONTENT_NOT_READY). A new room
//     starts with the policy's `default` plugins (none: the original game).
//     room.setMode { modeId } (host, before the match): an official mode of the room's type sets the difficulty; a mode
//     of the room's content set (content.modes, same room type) becomes content.modeId — the match's modeId — until the
//     host picks a difficulty or the set no longer has it; ▸ like a difficulty change it un-readies the other humans.
//     The match of such a room runs in that set's match host (server/match/host/ — a child process, a worker thread with
//     SP_MATCH_HOST=worker: hosts.create — the match is a MatchProxy whose answers are Promises), with opts.cs = the set's cs, opts.requireCs (a b.result naming another
//     content is refused) and opts.vs; ▸ every message and event of such a room is handled in order, one at a time, on
//     the room's own queue (serial): a request waits for the previous one's answer. A vanilla room never queues — its
//     match is in this process and answers at once, exactly as before. A loadout, 干员持有 list or 自选 roster stored while
//     the player was in a room of another content is filtered to the room's data when its match starts (an id the set
//     does not know is dropped, the rest kept — design study §6.9), and room.loadout / room.ownership / room.diy are
//     checked against the room's own data (and its 自选 list). When the worker stops (a crash, the watchdog), the match
//     ends with summary.reason 'plugin-crash' | 'plugin-hang' | 'plugin-start' and the room is back in its lobby.
//   * Spectator seats (community report #26, owner's decision 2026-10-04 — a remake feature, the official room has none):
//     room.spectate { code } takes one of a co-op room's spectator seats (default MAX_SPECTATORS = 2; SP_MAX_SPECTATORS
//     sets 1–8, option maxSpectators — 0 does not turn spectating off), in its lobby or while its
//     match runs (▸ solo rooms: ROOM_FULL). A spectator is not a player: never in `seats`, never counted for the 1–4 players
//     or the start gate, never host, never keeps a room alive (a room whose last human leaves closes with room.closed
//     {empty} for its spectators). It receives room.state (`spectators: [{ playerId, name, connected }]`) and every match
//     broadcast (m.public, m.ticker, m.emote, b.pool — public data); the match registers it (opts.spectators /
//     addSpectator) and shows it fields like an eliminated player (b.start watch / m.field), never an m.private. It may
//     only g.watch (the heavy bucket, like every watcher), g.leave / room.leave, and room.loadout / room.ownership /
//     room.diy (stored for its session, never handed to the match); anything else → SPECTATOR (▸ emotes too). Host: room.removeSpectator { playerId } any
//     time → room.closed {kicked} to it. A spectator in a LOBBY room may take a free player seat with room.join of the same
//     code. Before a match a player may switch to a free spectator seat if another connected human remains (a
//     disconnected seat does not count — NOT_READY 'at least one player must remain seated', so the host is never handed
//     to a seat that cannot start, kick or open a version vote). A full strip is ROOM_FULL 'no free spectator seat'; a
//     solo room stays ROOM_FULL 'solo room'. The spectator record keeps that seat's content and contentGen, so a
//     needsContent room (the lobby default, 规程) still stamps a loadout sent while watching with the room's cs. The
//     host migrates, a version vote is cancelled, and the session keeps its preferences (#76). Readiness and plugin
//     consent reset on the new seat. Disconnect / grace / reconnect / expiry work as for
//     a player seat (the seat is kept and given back on resume).
//   * Official versions (DESIGN §35.23, M1; shared/versions.js, server/versions.js): a room plays one official version,
//     `room.version` — room.create { version? } (omitted: the server's default version; refused VERSION_UNKNOWN when this
//     server does not enable it, VERSION_UNSUPPORTED when it does not offer the room mode, its data failed to load
//     (server/versions.js available; welcome then omits it) or the server owner's fixed plugins (plugins/config.json
//     rooms: fixed) cannot play it; a difficulty the version lacks is lowered — the highest it
//     offers below, else its lowest: 终极 → 绝境). A room of 第二期下半 (act2autochess, the code constant DEFAULT_VERSION)
//     is exactly the room of before: no new key in its room.state, its match in this process. Another version's room:
//     room.state.version, its content `{ cs: <the version's cs>, vanilla: true, version, plugins }` (official — never
//     unofficial without gameplay plugins; supported gameplay plugins compose over this base), every member's page
//     loads and checks that version's data like a gameplay plugin's set (room.needsContent: seats[].content, contentReady,
//     CONTENT_NOT_READY), room.setDifficulty / room.setMode accept only the version's modes (BAD_TARGET), settings are
//     checked against its data, and its match runs in that version's match host (server/match/host/, kind 'version':
//     opts.version, opts.requireCs) — never in this process, whose module singletons hold 第二期下半's data (INTERNAL
//     without one, unless a test gave its own MatchClass).
//     The version switch, before the match, modelled on 重刷 (server/match/match/setupVote.js): the host proposes
//     (room.proposeVersion { version }: refused NOT_IN_ROOM, SPECTATOR, NOT_HOST, ROOM_STARTED, VERSION_UNKNOWN,
//     VERSION_UNSUPPORTED — the room mode —, ALREADY, VERSION_VOTE,
//     RATE — `versionProposeGapMs` (300 ms) since the last proposal, `versionRetryMs` (5 s) after a declined or expired
//     vote [ASSUMED] —, NOT_READY — a seated human offline —, VERSION_UNSUPPORTED when the target's data failed to load,
//     and VERSION_UNSUPPORTED again when the room's plugins do not support or resolve on the target, checked last);
//     ▸ a lone active human switches at once; otherwise a vote opens: voters = the seated humans then (seat order; AI and
//     spectators never vote), the host counted as agreed, `versionVoteMs` (60 s [ASSUMED]: a room has no clock to pause,
//     unlike 重刷) to answer. room.versionVote { voteId, agree }: a decline cancels (toast to every member), the last
//     agreement switches. room.cancelVersionVote { voteId } (host). A seat taken by a human (a join, a spectator sitting
//     down), a player seat freed (leave, kick, grace timeout, expiry), a host change, a voter's socket dropping and a
//     match start void it (toast); spectators coming or going and AI seats do not. While it is open room.start,
//     room.setPlugins and room.setMode answer VERSION_VOTE. room.state.versionVote { id, proposerId, version, voters,
//     agreed, remainingMs } while open (remainingMs: a duration by the lobby's clock, never a wall clock).
//     The switch (applyVersion): room.version, the difficulty lowered as at create, the content the version's base with
//     the room's cosmetic plugins applied again (none when they do not resolve there), every member's page loading it
//     again, the other humans un-readied, the WHOLE result replay dropped (its frames name the old version's chess ids),
//     every human seat's loadout / 潜能 / 干员持有 / 自选 cleared (the pages send them again) and a seat card neither the
//     cross-period roster nor the version has dropped (header 名片干员). ▸ A setting sent in such a room before its page
//     reported the room's content ready is kept unverified
//     (the version's chess ids are reused with other operators: chess_char_1_02 is 角峰 in 第二期, 讯使 in 第一期) — a
//     version room's match then drops that loadout's skill / module choices and that 干员持有 list whole, while 潜能 /
//     练度 and 自选 (keyed by charId) are checked again against the version's data (seatSettings); a setting checked for
//     another content keeps only the ids whose operator (charId) is the same in both data sets.

import { aiTakeover, resetAiTakeover, reconcileAiTakeover, afterReconcile } from './aiTakeover.js';
import { randomBytes, randomInt, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { DIFFICULTIES, ERR, MAX_SEATS, MAX_SPECTATORS, ROOM_CODE_LEN, ROOM_LIST_MAX, ROOM_LIST_MIN_CAPACITY, acceptedSpectatorSeats, modeIdFor } from '../shared/constants.js';
/** 匹配队友最长搜索时间（默认 2 分钟；测试可用 SP_MATCHMAKING_TIMEOUT_MS 缩短）。 */
const MATCHMAKING_TIMEOUT_MS = Math.max(1000, Number(process.env.SP_MATCHMAKING_TIMEOUT_MS) || 2 * 60 * 1000);

/** 同盟列表（room.list）的一次扫描在这段时间内由所有提问者共用（毫秒）。 */
const ROOM_LIST_CACHE_MS = 3000;

/**
 * 赛事房观战延迟只拦**对局状态帧**（m.public / m.field / m.peek / m.unitStats / m.layer / m.result / b.*）。
 * 通知、表情、投票提示这类帧不延迟：它们不泄露对局内容，晚一回合只会让观战者莫名其妙。
 */
const DELAYED_SPECTATE_FRAMES = new Set(['m.public', 'm.field', 'm.peek', 'm.unitStats', 'm.layer', 'm.result']);
function delayedSpectateFrame(msg) {
  if (!msg || typeof msg.t !== 'string') return false;
  return DELAYED_SPECTATE_FRAMES.has(msg.t) || msg.t.startsWith('b.');
}

/** 节点编号只认 node-N 目录 / 3001–3030 的端口；测试/开发服务器的随机端口不能冒充节点。 */
const NODE_NUMBER_MIN = 1;
const NODE_NUMBER_MAX = 30;

function nodeNumberInRange(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= NODE_NUMBER_MIN && n <= NODE_NUMBER_MAX ? n : 0;
}

export function currentNodeNumber() {
  // 显式 SP_NODE_NO 优先；显式 0 / 非法值 = 明确「不是节点」，不再回退端口
  // （测试服务器 `startRealServer` 会发 0，防止 e2e 房间报进线上匹配服务）。
  const explicit = process.env.SP_NODE_NO;
  if (explicit != null && explicit !== '') return nodeNumberInRange(explicit);
  const fromDir = nodeNumberInRange((String(process.env.SP_NODE_DIR || '').match(/node-(\d+)/i) || [])[1]);
  if (fromDir) return fromDir;
  const port = Number(process.env.PORT);
  return Number.isInteger(port) && port >= 3000 + NODE_NUMBER_MIN && port <= 3000 + NODE_NUMBER_MAX
    ? port - 3000 : 0;
}

/** 房间开始/解散时把房间从 matchmaker 的整队队列里移除。 */
function notifyPartyLeave(room) {
  try {
    const node = currentNodeNumber();
    if (!node || !room || !room.code) return;
    fetch('http://127.0.0.1:3090/api/party/leave', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomCode: room.code, node }),
    }).catch(() => {});
  } catch { /* 匹配器通知失败不能影响房间 */ }
}

import { readFileSync } from 'node:fs';
import { roomCapacity, PLAYER_CAPACITIES } from '../shared/playerCapacity.js';
import { EXPERIMENTAL_DEFAULTS, isExperimental, experimentalOptions, experimentalRuleChanged, sameExperimental } from '../shared/experimental.js';
import { checkLoadout, checkLoadoutOps, cultivationCharIds, checkNotOwned, checkDiyPicks, charPotentialChanges, checkSkinSelection, operatorCharIds } from '../shared/protocol.js';
// 自选编队按版本分键（维护者 2026-11-16）：读/写某个版本那一格
import { pickDiyFor, storeDiyFor, DIY_CLEARED } from '../shared/diy.js';
import { encode, isErrCode, sendRaw, sendSession } from './net.js';
import { getData as defaultGetData, lookup } from './data.js';
import { Match as DefaultMatch } from './match/Match.js';
import { echoBoardEntry, echoBoardDisplayName, recordEchoBoard } from './match/match/echoBoard.js';
import { normalizeEchoConfig } from './match/match/echoConfig.js';
import { KITTED_CHARS } from './sim/content/kits/index.js';
import { PeerRelay } from './peerRelay.js';

const VANILLA_KITTED = new Set(KITTED_CHARS);
import { isContentHash } from '../shared/plugins/identity.js';
import { ruleOption } from '../shared/plugins/rules.js';
import { msg, renderMessage, wireMessage } from '../shared/i18n.js';
import { DEFAULT_VERSION, echoVersionSupported, versionById, versionSlug } from '../shared/versions.js';
import { CARD_ROSTER, cardEntries, parseCardRoster } from '../shared/cardRoster.js';
import { parseTestModeEnv, testModeGate, unrecognizedTestMode } from './testMode.js';
import { diveStarted, holdLeftText, SOLO_HOLD_FALLBACK_SEC, savedRunHoldOf, soloHoldConflictDetail, soloHoldOf } from './soloHold.js';

/** Room code alphabet: uppercase letters without I and O (and no digits, so no 0/1). */
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

/** 赛事房默认版本 / 难度（维护者 2026-12-21）；后台 `content/tournament-teams.json` 可覆盖。 */
export const TOURNAMENT_VERSION = 'act3autochess@V3_1_1';
export const TOURNAMENT_DIFFICULTY = 'ABYSS';
/** 赛事默认队伍人数（管理后台可改为 1–20）。 */
export const TOURNAMENT_TEAM_SIZE = 4;
/**
 * 单节点同时进行的赛事对局座位预算（不是每队人数）：赛事房强制服务端结算，
 * 20 个座位 ≈ 20 个同时模拟的战场。24 允许「20 人 + 4 人」同节点，但阻止两间 20 人房压在一起。
 */
export const TOURNAMENT_NODE_SEAT_BUDGET = 24;

/**
 * 多人匹配「多人同盟」那一档自己开房时用的人数：`PLAYER_CAPACITIES` 里第一个大于标准
 * {MAX_SEATS} 人的档位（本服是 8）。参考版 ui/matchmaking.js 的 `SCOPE_SEATS.multi`
 * 取的是 `PLAYER_CAPACITIES.filter((n) => n > MAX_SEATS)`，其最小值就是这里这个。
 */
export const MULTI_SEAT_DEFAULT = PLAYER_CAPACITIES.find((n) => n > MAX_SEATS) ?? MAX_SEATS + 1;

/** Tunables. */
export const LOBBY_DEFAULTS = Object.freeze({
  lobbyGraceMs: 60_000,   // disconnected humans keep their lobby seat this long
  maxRooms: 1000,
  /**
   * 一个网络键最多几间房 / 几局同时进行（0 = 不限）。
   *
   * ★ 2026-12-01：和 `net.js` 的 `maxConnectionsPerAddr` 同一个原因 —— IPv4 的网络键就是那个
   *   **公网 IP**，而手机运营商普遍在 CGNAT 后面（成千上万人共用一个出口 IP）。
   *   原来 16 间房 / 8 局的上限，在晚高峰会让同一运营商出口的玩家「开不了房 / 开不了局」，
   *   表现和「对局被结束」几乎一样。放宽到 48 / 24：正常滥用仍有闸门，
   *   CGNAT 出口不再轻易撞顶。
   */
  maxRoomsPerAddr: 48,    // rooms created from one client network that may exist at once (0 = unlimited)
  maxMatchesPerAddr: 24,  // matches started from one client network that may run at once (0 = unlimited)
  maxBotsPerAddr: 0,      // 同一 IP 跨房间累计的 AI 队友上限（0 = 不限）
  // ★★ 2026-10-31 维护者最终决定：**关闭按时间判定的挂机踢人**（默认 0）。
  //
  //   历史：今天先是开了 4 分钟（维护者要求「挂机 4 分钟也踢」），
  //   后来又要求「在房间中不应该出现挂机踢人」，最终明确定为：
  //   **只要「操作挂机检测」，不要「时间挂机检测」。**
  //
  //   现在唯一生效的消极判定是 server/match/match/intents.js 的 `_trackActivity`：
  //   对局中连续 2 回合「只花钱不部署」或「什么都不做」→ 踢出，且要求 ≥2 个真人。
  //
  //   设为正数可以恢复「坐在房间里 N 分钟不动就踢」（同时要恢复构造函数里的 idleTimer）。
  idleKickMs: 0,
  resyncMinGapMs: 1000,   // heavy resyncs (match state / result replay) per session at most this often on repeated hellos
  soloReconnectWindowMs: null, // a dropped solo run stays resumable this long (null = data singleReconnectTime, 24 h)
  versionVoteMs: 60_000,  // an open version vote is cancelled after this long (header "Official versions") [ASSUMED]
  versionRetryMs: 5_000,  // no new version proposal this long after a declined or expired vote [ASSUMED]
  versionProposeGapMs: 300, // nor this soon after the last proposal (重刷's debounce)
  roomCode: null,         // --room-code / roomCode: a fixed alliance key for every new room (null = random per room)
});

/** The stamp of a setting a version room's page sent before it reported the room's content ready (header). */
const UNVERIFIED_CS = 'unverified';

/**
 * The difficulty of a room created without one (room.create's `difficulty` left out; see the header) [ASSUMED: 标准 —
 * the event's room is changed by its creator after 创建同盟, its starting difficulty is not recorded; the event room of
 * research 06 §3.2 shows ♜ 标准模拟 in its footer pill].
 */
export const DEFAULT_DIFFICULTY = 'FUNNY';

/** Official `singleReconnectTime` (s) when the data lacks it (constData, research 01 §1). */
export const SOLO_RECONNECT_FALLBACK_SEC = 86_400;

/** Display names for AI teammates (the tutorial NPCs first, then a few familiar faces). */
export const BOT_NAMES = Object.freeze(['AI·华法琳', 'AI·阿米娅', 'AI·惊蛰', 'AI·杜宾', 'AI·凯尔希', 'AI·可露希尔']); // i18n-ignore: player names (docs/I18N.md)

const OK = Object.freeze({ ok: true });
const fail = (code, detail) => (detail ? { error: code, detail } : { error: code });
/**
 * 这个版本/模式的原始数据里，某个盟约是否开放。
 *
 * ★ 2026-11-02 修「指定 AI 策略报服务器内部错误」：
 *   `Lobby.dataFor(room)` 返回的是 `getData()` 的**原始数据记录**（键是 assets / bands / bonds / chess …），
 *   不是 `GameData` 实例 —— lobby 进程里根本没有 GameData。所以 `data.bandAllowed(id)` 会抛
 *   `data.bandAllowed is not a function`，未捕获异常一路冒到 net.js，玩家看到的就是「服务器内部错误」。
 *
 *   这里按 `GameData.bandAllowed`（server/match/gamedata.js:561）逐字重写，只依赖原始数据：
 *     · 盟约必须存在；
 *     · `modeTypeList` 缺省 = 全模式开放，否则必须含 'MULTI'（合作）/ 'SINGLE'（单人）。
 *   `disableDuckLord` 不在这里判 —— 它是 Match 开局时写到自己那份 gd 上的，lobby 看不到，
 *   由调用方按 `room.experimental.disableDuckLord` 单独补判（见 setBotBand）。
 * @param {object | null} data dataFor() 的结果 @param {string} bandId @param {string} mode 房间模式
 */
function bandOfferedIn(data, bandId, mode) {
  const bands = data && typeof data.bands === 'object' && data.bands ? data.bands : null;
  const band = bands && typeof bandId === 'string' ? bands[bandId] : null;
  if (!band || typeof band !== 'object') return false;
  const list = Array.isArray(band.modeTypeList) ? band.modeTypeList : null;
  return !list || list.includes(mode === 'solo' ? 'SINGLE' : 'MULTI');
}
/**
 * 「这个账号已经在别的房间里」的拒绝。普通情形的文案保持不变；**保存中的单人深潜**另说一句 ——
 * 那时「请先离开原房间」是错的办法（离开 = 放弃这局），要带上房号与剩余时间，
 * 客户端据 detail 换成 diverge 的说法（public/js/ui/diveWords.js）。
 * @param {{ room?: { code?: string }, hold?: { leftMs: number } | null } | null} conflict
 */
function inUseFail(conflict) {
  const detail = soloHoldConflictDetail(conflict);
  if (detail) return fail(ERR.SESSION_IN_USE, detail);
  return fail(ERR.SESSION_IN_USE, msg('该账号已在其他房间中，请先离开原房间'));
}
const matchAnswer = (res) => (res && typeof res === 'object' && res.error
  ? fail(isErrCode(res.error) ? res.error : ERR.INTERNAL, typeof res.detail === 'string' ? res.detail : undefined)
  : OK);
const noopLog = { info() {}, warn() {}, error() {}, debug() {} };

/**
 * @typedef {{ seat: number, playerId: string, name: string, isBot: boolean, ready: boolean,
 *             connected: boolean, left: boolean, loadout?: Record<string, { skill: number, module: string|null }> | null,
 *             ops?: Readonly<Record<string, { potential: number, cultivate: number }>> | null,
 *             notOwned?: readonly string[] | null, diy?: Readonly<Record<string, DiyLoadout>> | null,
 *             skins?: Readonly<Record<string, string>> | null,
 *             card?: string | null,
 *             content?: 'ready' | 'failed' | null, contentGen?: number, loadoutCs?: string | null, notOwnedCs?: string | null,
 *             diyCs?: string | null, consentCs?: string | null }} Seat
 *   content: a room with gameplay plugins — whether the player's page loaded and checked its content (header "Gameplay
 *   plugins"; null = still loading); contentGen: counts the seat's disconnects (a queued room.contentReady of an earlier
 *   page no longer counts); loadoutCs / notOwnedCs / diyCs: the content its settings were checked for
 * @typedef {{ charId: string, skillIndex: number, uniEquipId: string|null }} DiyLoadout
 */

/** Deep-frozen copy of a checked loadout (shared by the session, the seat and the match's PlayerState). */
/** 「玩家自己的设置」字段：座位和会话共用同一套名字（换设备接管时整份搬迁）。 */
export const SEAT_SETTING_FIELDS = Object.freeze([
  'loadout', 'ops', 'notOwned', 'diy', 'card',
  'loadoutCs', 'notOwnedCs', 'diyCs',
]);

function freezeLoadout(loadout) {
  const out = {};
  for (const [id, e] of Object.entries(loadout || {})) out[id] = Object.freeze({ skill: e.skill, module: e.module ?? null });
  return Object.freeze(out);
}

/** Deep-frozen copy of checked operator settings (0.2.2 潜能 / 练度; shared by the session, the seat and the match). */
function freezeOps(ops) {
  const out = {};
  for (const [id, e] of Object.entries(ops || {})) out[id] = Object.freeze({ potential: e.potential, cultivate: e.cultivate });
  return Object.freeze(out);
}

/** The charIds a player may set a potential / 练度 for, per data object (shared/protocol.js cultivationCharIds). */
const OPS_IDS = new WeakMap();
function opsCharIds(data) {
  if (!data || typeof data !== 'object') return new Set();
  let ids = OPS_IDS.get(data);
  if (!ids) { ids = cultivationCharIds(data.chess, data.backups); OPS_IDS.set(data, ids); }
  return ids;
}

/** The card candidates of one data set (shared/cardRoster.js cardEntries, per data object): the visible, non-自选 chess
 * records (no hidden preset) plus the 自选编队 pool (`backups.diy.ownedPool` — operators outside the chess pool with no
 * chess record of their own; a seat card shows their portrait like any other, the roster rules of the room unchanged).
 * room.card's whitelist is these of the room's content and the cross-period roster (Lobby#cardAllowed, DESIGN §37.325). */
const CARD_IDS = new WeakMap();
function cardCharIds(data) {
  if (!data || typeof data !== 'object') return new Set();
  let ids = CARD_IDS.get(data);
  if (ids) return ids;
  ids = new Set(cardEntries(data.chess, data.backups).keys());
  CARD_IDS.set(data, ids);
  return ids;
}

/** The roster of a server without data/card-roster.json: nothing (read only, never added to). */
const NO_CARD_IDS = new Set();

/** Deep-frozen copy of checked 自选 picks (shared by the session, the seat and the match's PlayerState). */
function freezeDiy(picks) {
  const out = {};
  for (const [id, p] of Object.entries(picks || {})) out[id] = Object.freeze({ charId: p.charId, skillIndex: p.skillIndex, uniEquipId: p.uniEquipId ?? null });
  return Object.freeze(out);
}

/**
 * Frozen copy of a skin selection (docs/SKINS.md), keyed by operator charId.
 *
 * A non-plain object, a key that is not a charId, a value that is not a skinId, or a map over the wire cap is refused
 * (`null` — the caller answers BAD_MSG and does not clear what is already stored). A charId `hasOperator` rejects is
 * dropped. The stored copy is then at most the operator count of the room's content, and ≤ 256 [ASSUMED].
 * @param {Record<string, string>} skins `{ [charId]: skinId }`
 * @param {(charId: string) => boolean} hasOperator
 * @returns {Readonly<Record<string, string>>|null}
 */
function freezeSkins(skins, hasOperator) {
  const res = checkSkinSelection(skins, hasOperator);
  if (!res.ok) return null;
  return Object.freeze({ ...res.skins });
}

/** Do two skin selections hold the same pairs (a resend of the same map is not broadcast again)? */
function sameSkins(a, b) {
  const ka = a ? Object.keys(a) : [], kb = b ? Object.keys(b) : [];
  return ka.length === kb.length && ka.every((k) => a[k] === b[k]);
}

/**
 * 房间自动解散（同盟 / 独立模拟的等待室）配置：shared/data/room-ttl.json
 *   { "enabled": true, "minutes": 15 }
 *
 * `enabled === false` 时**完全不解散**：房间一直保留到房主自己解散/离开，
 * 玩家界面上也不再显示倒计时。管理后台与节点控制台都能改，5 秒缓存，改完即生效。
 *
 * 注意路径：本文件在 node-N/server/ 下，`../../shared/data/` 才指向仓库根的
 * shared/data/room-ttl.json —— 也就是后台真正写入的那个文件。
 * （旧版写的是 `../data/`，那是每个节点自己的 node-N/data/，后台根本改不到它，
 *  于是这个开关一直形同虚设，所有节点都跑硬编码的 15 分钟。）
 */
let __roomTtlCache = { enabled: true, ms: 15 * 60 * 1000, at: 0 };
function roomTtlConfig() {
  if (Date.now() - __roomTtlCache.at > 5000) {
    let enabled = true;
    let ms = 15 * 60 * 1000;
    try {
      const j = JSON.parse(readFileSync(new URL('../../shared/data/room-ttl.json', import.meta.url), 'utf8'));
      if (j && j.enabled === false) enabled = false;
      const m = Number(j && j.minutes);
      if (Number.isFinite(m) && m >= 1 && m <= 1440) ms = Math.round(m * 60000);
    } catch { /* 配置缺失：开启、15 分钟 */ }
    __roomTtlCache = { enabled, ms, at: Date.now() };
  }
  return __roomTtlCache;
}
/** 房间多久没开始对局就解散（毫秒）。 */
function roomTtlMs() { return roomTtlConfig().ms; }
/** 自动解散总开关：false 时 sweepOldRooms 不再因超时解散任何房间。 */
function roomTtlEnabled() { return roomTtlConfig().enabled; }

/**
 * 后台维护开关（管理后台「维护开关」页）：
 *   data/create-room.json 的 enabled：是否允许创建新房间（同盟 + 独立）
 *   content/game-gate.json 的 start / match：是否允许开始游戏 / 匹配队友（匹配另见匹配服务器自己的校验）
 * 与 roomTtlMs 一样 5 秒缓存，后台一开关到点内生效。文件缺失或损坏时视为开放。
 */
let __gateCache = { at: 0, create: true, start: true, match: true, echo: true, tournament: true };
function maintenanceGate() {
  // 测试 / 排障开关：置 1 时三个门全开，完全不读配置文件。
  // 存在的理由：仓库里的 data/create-room.json 存的是「关闭」（公开仓库不该默认开放建房），
  // 而单测跑的就是仓库那份 —— 不忽略开关的话，quickMatch / create 相关测试在仓库里永远是红的。
  if (process.env.SP_GATE_IGNORE === '1') return { at: 0, create: true, start: true, match: true, echo: true, tournament: true };
  if (Date.now() - __gateCache.at > 5000) {
    let create = true, start = true, match = true, echo = true, tournament = true;
    try {
      // 每个节点自己的开关文件：node-N/data/create-room.json（本文件在 node-N/server/ 下，故为 ../data）。
      const j = JSON.parse(readFileSync(new URL('../data/create-room.json', import.meta.url), 'utf8'));
      if (j && j.enabled === false) create = false;
    } catch { /* 配置缺失 = 开放 */ }
    try {
      const j = JSON.parse(readFileSync(new URL('../../content/game-gate.json', import.meta.url), 'utf8'));
      if (j && j.start === false) start = false;
      if (j && j.match === false) match = false;
      if (j && j.echo === false) echo = false;   // 「深渊回响」专属门（维护者 2026-11-16）
      if (j && j.tournament === false) tournament = false;   // 赛事房专属门（维护者 2026-12-21）
    } catch { /* 配置缺失 = 开放 */ }
    __gateCache = { at: Date.now(), create, start, match, echo, tournament };
  }
  return __gateCache;
}

/**
 * 赛事队伍名单（content/tournament-teams.json，由管理后台写入）。
 * 5 秒缓存，与维护门一致；文件缺失 / 损坏时视为「没有队伍」（任何人都不是队长，建不了赛事房）。
 * @returns {{ enabled: boolean, teams: { id: string, name: string, captainAccountId: string,
 *   members: { accountId: string, label?: string }[] }[] }}
 */
let __tournamentCache = { at: 0, doc: null };
/** 赛事暂停策略归一化：off / vote（全员投票）/ disconnect（掉线自动暂停）/ disconnect_vote（掉线 + 手动投票都开放）。 */
const TOURNAMENT_PAUSE_POLICIES = ['off', 'vote', 'disconnect', 'disconnect_vote'];
const normTournamentPausePolicy = (value) => (TOURNAMENT_PAUSE_POLICIES.includes(value) ? value : 'off');
function tournamentTeams(fresh = false) {
  if (fresh || Date.now() - __tournamentCache.at > 5000 || !__tournamentCache.doc) {
    let doc = {
      enabled: false, version: TOURNAMENT_VERSION, difficulty: TOURNAMENT_DIFFICULTY, matchName: '',
      spectatorDelaySec: 0, spectatorDelayPolicy: 'seconds', pausePolicy: 'off', teamSize: TOURNAMENT_TEAM_SIZE,
      experimental: null, unifiedSeed: false, seed: null, bannedBands: [], allowOwnerTools: true, rosterLocked: false, teams: [],
    };
    try {
      const j = JSON.parse(readFileSync(new URL('../../content/tournament-teams.json', import.meta.url), 'utf8'));
      const teamSize = Number(j && j.teamSize);
      doc = {
        enabled: j && j.enabled !== false,
        // 版本 / 难度由管理员在后台统一设置；缺省 / 不认识时退回默认（建房时还会再按该版本校验一次）。
        version: j && typeof j.version === 'string' && j.version ? j.version : TOURNAMENT_VERSION,
        difficulty: j && DIFFICULTIES.includes(j.difficulty) ? j.difficulty : TOURNAMENT_DIFFICULTY,
        // 全局赛事名字（留空 = 客户端用默认「最强卫戍争霸赛」）。
        matchName: j && typeof j.matchName === 'string' ? j.matchName.trim().slice(0, 60) : '',
        // 观战延迟（0–120 秒）与暂停策略（off / vote / disconnect / disconnect_vote）。
        spectatorDelaySec: (() => {
          const n = Math.round(Number(j && j.spectatorDelaySec));
          return Number.isInteger(n) && n >= 0 && n <= 120 ? n : 0;
        })(),
        pausePolicy: normTournamentPausePolicy(j && j.pausePolicy),
        spectatorDelayPolicy: j && j.spectatorDelayPolicy === 'round' ? 'round' : 'seconds',
        // 队伍人数（1–20）：赛事房座位数、开局所需人数都由它决定。
        teamSize: Number.isInteger(teamSize) && teamSize >= 1 && teamSize <= 20 ? teamSize : TOURNAMENT_TEAM_SIZE,
        // 实验性规则（后台统一开启）；节点建房时还会用 isExperimental() 再校验。
        experimental: j && j.experimental && typeof j.experimental === 'object' && !Array.isArray(j.experimental)
          ? j.experimental : null,
        // 统一随机种子（公平性）：开启后所有赛事房用同一个 uint32 种子。
        unifiedSeed: j && j.unifiedSeed === true,
        seed: (() => {
          const n = Number(j && j.seed);
          return Number.isInteger(n) && n >= 0 && n <= 0xFFFFFFFF ? n : null;
        })(),
        // 禁用策略（全赛事统一）：后台勾选的 bandId；被禁策略不会出现在开局选策略里。
        bannedBands: Array.isArray(j && j.bannedBands)
          ? j.bannedBands.filter((id) => typeof id === 'string' && id).slice(0, 200) : [],
        // 赛事房是否允许 owner 在对局中用管理工具（默认允许；正式赛可在后台关闭）。
        allowOwnerTools: !(j && j.allowOwnerTools === false),
        rosterLocked: !!(j && j.rosterLocked === true),
        teams: Array.isArray(j && j.teams) ? j.teams : [],
      };
    } catch { /* 缺失 / 损坏 = 没有队伍 */ }
    __tournamentCache = { at: Date.now(), doc };
  }
  return __tournamentCache.doc;
}

const __watchSecretFile = new URL('../../.secrets/watch-secret', import.meta.url);
function watchSecret() {
  try { return readFileSync(__watchSecretFile, 'utf8').trim(); } catch { return ''; }
}
function verifyWatchToken(token, code) {
  if (typeof token !== 'string' || !token.includes('.')) return false;
  const sec = watchSecret();
  if (!sec) return false;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;
  const want = createHmac('sha256', sec).update(payload).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data && data.c === code && Number(data.exp) > Date.now();
  } catch { return false; }
}

/** One room: 4 seat slots, host, difficulty, optional running match. */
export class Room {
  /**
   * @param {string} code @param {'solo'|'coop'} mode @param {string} difficulty @param {number} now
   * @param {string} [version] the official version the room plays (header "Official versions")
   * @param {object} [experimental] 5–20 人实验房选项（本服）
   */
  constructor(code, mode, difficulty, now, version = DEFAULT_VERSION, experimental = null) {
    this.code = code;
    this.mode = mode;
    this.difficulty = difficulty;
    this.experimental = experimental || null;
    /**
     * 「深渊回响」(DESIGN-ABYSS.md, 2026-11-03): `mode: 'coop'` + `variant: 'deepecho'`. 不新增 mode 值 ——
     * 客户端 26 处 `mode === 'coop'` 分支因此全部自动成立，variant 只影响标题、结算文案与延伸逻辑。
     * null（默认）时房间文档不带这个键。
     * @type {'deepecho' | null}
     */
    this.variant = null;
    /** 5–20 人房间：座位数由实验选项决定 */
    this.capacity = roomCapacity(mode, this.experimental);
    /** 15 分钟未开始对局解散（管理员房**房主在线时**才 noExpire） */
    this.ttlMs = roomTtlMs();
    this.noExpire = false;
    /** 管理员房主离线时刻：人不在就从这时起走普通超时规则，回来清零（sweepOldRooms） */
    this.adminLeftAt = 0;
    /** the official version the room plays (shared/versions.js id; header "Official versions") */
    this.version = version;
    /**
     * the open version vote, else null: `{ id, proposerId, version, voters, agreed, expiresAt, timer }`
     * @type {{ id: number, proposerId: string, version: string, voters: string[], agreed: Set<string>, expiresAt: number, timer: any } | null}
     */
    this.versionVote = null;
    /** the last vote id (room.state.versionVote.id: 1, 2, …) */
    this.versionVoteSeq = 0;
    /** the lobby clock of the last proposal, and the time before which no proposal is taken (a declined / expired vote) */
    this.versionProposeAt = -Infinity;
    this.versionRetryAt = -Infinity;
    /**
     * 「AI 队友最后选择」 (room.setAiPicksLast, GitHub #338; co-op only, off by default): the match's strategy and 机变 drafts
     * put every human seat before every AI seat (Match opts.aiPicksLast). Kept across the room's matches.
     */
    this.aiPicksLast = false;
    // [ASSUMED] Remake cooperation option, approved 2026-10-24; host opt-in before the match.
    this.aiTakeoverEnabled = false;
    /**
     * 「不限时」 (room.setSoloUnlimited, DESIGN §35.23.10; a timed solo only, off by default): the match is built with
     * opts.soloUnlimited. room.state omits the key unless this is true.
     */
    this.soloUnlimited = false;
    /**
     * The official mode of a laddered room (header "Official versions": 规程's solo plays 规程等级 1–20 and 极速模拟, more
     * modes than one per difficulty — versions.laddered); null elsewhere, where the difficulty names the mode. room.state
     * omits the key while null.
     * @type {string | null}
     */
    this.modeId = null;
    /** @type {string | null} */
    this.hostId = null;
    /** @type {(Seat | null)[]} */
    this.seats = new Array(this.capacity).fill(null);
    /** @type {{ playerId: string, name: string, connected: boolean, content?: 'ready' | 'failed' | null, contentGen?: number }[]} spectator seats, ≤ MAX_SPECTATORS (header) */
    /** @type {{ playerId: string, name: string, connected: boolean, content?: 'ready' | 'failed' | null, contentGen?: number }[]} spectator seats, ≤ maxSpectators (header) */
    this.spectators = [];
    /** @type {{ playerId: string, name: string, connected: boolean }[]} hidden admin watchers */
    this.hiddenSpectators = [];
    /** @type {any} running Match instance */
    this.match = null;
    /** the lobby that owns this room (toState reads the session table for the solo-hold badge) */
    this.lobby = null;
    // 匹配队友期间暂停 15 分钟解散计时（本服）
    this.matchmaking = false;
    this.matchmakingAt = 0;
    this.matchmakingStartedAt = 0;
    /** @type {{ live: boolean, ended: boolean, disposed: boolean, match: any } | null} */
    this.matchCtx = null;
    this.matchCount = 0;
    /** @type {any} summary passed to onEnd by the last match */
    this.lastSummary = null;
    /**
     * 上一局是**怎么**没的（'admin-aborted' / 'restart-aborted' / 'plugin-crash' / …）。
     *
     * 为什么需要它：对局被打断时客户端没有结算帧（m.result 根本没生成），只能靠房间状态判断
     * 「这一局没了」—— 以前它没有原因可读，于是不管是被管理员终止、还是重启后恢复失败，
     * 一律显示「服务器重启导致对局中断，同盟已返回等待室」（ui/game/overlays.js MatchEnded）。
     * 管理员主动关的对局被说成服务器重启，玩家会以为是故障。
     * 只有房间**没有在跑对局**时才下发（见 toState），所以正常情况下 room.state 不变。
     * @type {string | null}
     */
    this.lastEndReason = null;
    /**
     * Frames of the last match's end, replayed on resync to humans who have not moved on yet.
     * @type {{ publicFrame: string | null, frames: Map<string, string>, pending: Set<string> } | null}
     */
    this.replay = null;
    /** @type {string[] | null} plugins of the room's set that changed on disk — the host not told yet (Lobby.pluginsChanged) */
    this.pluginsChanged = null;
    this.pluginNoticeKeys = {};
    /** @type {string | null} per-network limit key of the creator (net.js clientAddress) */
    this.ownerKey = null;
    /** @type {string | null} per-network limit key of whoever started the running match */
    this.matchKey = null;
    this.createdAt = now;
    this.disposed = false;
    /**
     * The content set the room plays (DESIGN §32): `{ cs, vanilla, plugins }` — the server's vanilla set, or with the
     * cosmetic plugins its host switched on (header "The room's plugins": `vs`, `warnings`, `bytes` beside them), or a
     * content set with gameplay plugins (header "Gameplay plugins": `vanilla: false`, its own cs, `dataBytes`, `modes`,
     * `modeId`); null when the lobby has no content identity (room.state then carries none).
     * @type {Readonly<{ cs: string, vanilla: boolean, plugins: readonly object[], vs?: string, warnings?: readonly object[],
     *   bytes?: number, dataBytes?: number, modes?: readonly object[], modeId?: string }> | null}
     */
    this.content = null;
    /** Test room (DESIGN §34.8). Set only at create, and only when the process switch is on. Never flipped later. */
    this.test = false;
    /**
     * 同盟列表 (room.setListed)：这个房间是否挂在「公开同盟」列表上，等陌生玩家进来。
     * 只有房主在对局开始前能开关；满员 / 已开局 / 房主掉线 / 有排队任务时自动从列表消失
     * （见 Lobby.roomOpen），不需要额外清理逻辑。默认 false = 不公开。
     */
    this.listed = false;
    /**
     * 房间的来源：'private' = 玩家自己建的（含同盟列表上的），'matchmaking' = 多人匹配配对成功后
     * 由服务器替玩家建的。只有 private 房能挂到同盟列表上（见 Lobby.listable）——
     * 否则匹配出来的房间会再被挂出去，玩家点进去会撞上已经配好的局。
     */
    this.source = 'private';
    /** the room's queue (header "Gameplay plugins": Lobby.serial): what is still waiting or running, and its tail */
    this.queue = { pending: 0, tail: Promise.resolve() };
  }

  /** Does the room play a content set with gameplay plugins (its own cs; header "Gameplay plugins")? */
  get modded() { return !!this.content && this.content.vanilla === false; }

  /** 5–20 人实验房：返回给客户端的实际座位上限。 */
  get playerCapacity() { return this.capacity; }

  /**
   * Must every member's page load and check the room's content before ready / start (header "Gameplay plugins",
   * "Official versions")? A set with gameplay plugins, or another official version than 第二期下半.
   */
  get needsContent() { return this.modded || this.version !== DEFAULT_VERSION; }

  /** @param {string} playerId @returns {Seat | null} */
  seatOf(playerId) {
    for (const s of this.seats) if (s && s.playerId === playerId) return s;
    return null;
  }

  /** @param {string} playerId @returns {{ playerId: string, name: string, connected: boolean, content?: 'ready' | 'failed' | null, contentGen?: number } | null} */
  spectatorOf(playerId) { return this.spectators.find((s) => s.playerId === playerId) || null; }
  hiddenSpectatorOf(playerId) { return this.hiddenSpectators.find((s) => s.playerId === playerId) || null; }
  watcherOf(playerId) { return this.spectatorOf(playerId) || this.hiddenSpectatorOf(playerId); }
  spectatorLimit() {
    if (this.mode !== 'coop') return 0;
    if (this.variant === 'tournament') return Number.MAX_SAFE_INTEGER;   // 赛事房观战不限人数
    return Math.max(MAX_SPECTATORS, Math.ceil(this.activeHumans().length / 2));
  }

  /**
   * Lowest free seat index, or -1.
   * ★ 2026-12-22：`left` 的座位只在**对局进行中**有意义（留给结算 / 重连排查），那时照旧算占位；
   * 没有对局时它只是上次对局 / 重启恢复的残影，位置应当重新算空位，否则同一账号回来时
   * `freeSeat()` 看不到自己的座位，房间一满就报「房间已满」。
   */
  freeSeat() {
    if (this.match) return this.seats.indexOf(null);
    return this.seats.findIndex((s) => !s || s.left);
  }

  /** Humans that have not departed, in seat order. @returns {Seat[]} */
  activeHumans() { return this.seats.filter((s) => s && !s.isBot && !s.left); }


  /**
   * `room.state` frame (DESIGN §8.1) plus `inMatch`.
   * @param {number} [now] the lobby's clock (an open version vote's remainingMs)
   */
  toState(now = Date.now(), viewerId = null) {
    // 「深渊回响」单人房的 24 小时保存标记（维护者 2026-11-08：B 保持硬截止，但剩余时间要**醒目**）。
    // 整间房只有 1 个真人、他又不在线时才有值 —— 和存档 / 控制台用的是同一条判据（server/soloHold.js）。
    // 只在深潜房里算，普通房的 room.state 逐字节不变。
    const hold = this.variant === 'deepecho' && !this.disposed
      ? soloHoldOf(this, (id) => this.lobby?.registry?.byId?.(id), undefined, now) : null;
    return {
      t: 'room.state',
      ...(this.aiTakeoverEnabled && this.variant !== 'tournament' ? { aiTakeoverEnabled: true, aiTakeoverVotes: this.aiTakeoverVotes || [] } : {}),
      code: this.code,
      hostId: this.hostId,
      mode: this.mode,
      difficulty: this.difficulty,
      capacity: this.capacity,
      experimental: this.experimental ? { ...this.experimental } : null,
      revival: { enabled: this.mode === 'coop' && this.experimental?.revivalEnabled === true },
      aiPicksLast: this.variant === 'tournament' ? false : this.aiPicksLast,
      inMatch: !!this.match,
      // 解散计时的基准：建房时间，或「上一局结束」的时间（取较晚者）。
      // 对局进行中不退出、不倒计时（sweepOldRooms 会跳过有 match 的房间），
      // 所以这里和 sweepOldRooms 用同一个 base，前端显示的剩余时间才不会与实际解散时机打架。
      // 自动解散关掉时（room-ttl.json 的 enabled=false）下发 null：前端据此不画倒计时浮层。
      expiresInMs: this.noExpire || !roomTtlEnabled() ? null
        : Math.max(0, Math.max(Number(this.createdAt) || 0, Number(this.lastMatchEndAt) || 0)
          + (this.ttlMs || roomTtlMs()) - now),
      ttlMs: this.noExpire || !roomTtlEnabled() ? null : (this.ttlMs || roomTtlMs()),
      // 房间**永不自动解散**（不是「管理员房」那种 ∞）。和 noExpire 分开：
      // 后者的浮层文案是「管理员房 · 不自动销毁」，全局关掉时不该这么写。
      autoExpire: roomTtlEnabled() && this.noExpire !== true,
      adminCreated: this.adminCreated === true,
      // 前端倒计时用它判断显示 ∞ 还是 mm:ss（mm/client.js installRoomCountdown）。
      // 之前只下发了 expiresInMs/ttlMs，唯独漏了 noExpire，导致管理员房
      // 明明不销毁却仍然显示倒计时。
      noExpire: this.noExpire === true,
      matchmaking: !!this.matchmaking,
      matchmakingAt: this.matchmaking ? (Number(this.matchmakingStartedAt) || this.matchmakingAt || 0) : 0,
      seats: this.seats.map((s) => (s
        ? { seat: s.seat, playerId: s.playerId, name: s.name, isBot: s.isBot, ready: s.ready, connected: s.connected && !s.left,
          // 账号 tag（4 位数字）：前端的 DOCTOR #1234 用它显示真实账号编号。
          // 上游是按 playerId 做 FNV 哈希，而 playerId 每次新建会话都随机生成（net.js: 'p_' + randomBytes(5)），
          // 于是同一账号的编号每次重连都变，玩家会以为"我的编号不对/立绘被改了"。
          // 这里下发真实 tag；拿不到（游客、老节点没这个字段）时前端回退到哈希，行为与上游一致。
          ...(typeof s.tag === 'string' && /^[0-9]{4}$/.test(s.tag) ? { tag: s.tag } : {}),
          // 称号（维护者 2026-11-07）：后台设置的，显示在座位卡的名字后面；没有就不带这个键
          ...(s.title && typeof s.title === 'object' && s.title.name ? { title: s.title } : {}),
          // 管理员/服主标记：控制台据此把「玩家」显示成「管理员」（仅展示用）
          ...(s.admin === true ? { admin: true } : {}),
          // a room with gameplay plugins (header "Gameplay plugins"): has this player's page loaded and checked its content?
          ...(this.needsContent && !s.isBot ? { content: s.content || 'loading' } : {}),
          // AI 座位被房主指定的策略（room.setBotBand）：只有 AI 座位、且真的指定了才带这个键
          // （null = AI 自己挑，不下发，保证没用到这个功能的房间 state 与以前逐字节一致）
          ...(s.isBot && s.band ? { band: s.band } : {}),
          // 名片干员 (room.card): only a human seat with a card carries the key
          ...(!s.isBot && s.card ? { card: s.card } : {}),
          // 干员皮肤 (room.skins, PUBLIC like Match.publicView().players[].skins): the seat card's outfit (header);
          // only a human seat with a non-empty map carries the key
          ...(!s.isBot && s.skins && Object.keys(s.skins).length ? { skins: s.skins } : {}) }
        : null)),
      spectators: this.spectators.map((s) => ({ playerId: s.playerId, name: s.name, connected: s.connected, ...(s.admin === true ? { admin: true } : {}), ...(s.title && typeof s.title === 'object' && s.title.name ? { title: s.title } : {}), ...(this.needsContent ? { content: /** @type {any} */ (s).content || 'loading' } : {}) })),
      // 赛事房：观战不限人数 —— 带 unlimitedSpectators，客户端据此不显示 /M、不判「观战席已满」。
      // 普通房保持原来的 maxSpectators 键（键集与以前逐字节一致）。
      ...(this.variant === 'tournament'
        ? (() => {
            const cfg = this.lobby?.tournamentConfig?.() || {};
            return {
              unlimitedSpectators: true,
              // 后台统一设置的赛事名字（留空 = 客户端用默认「最强卫戍争霸赛」）。
              tournamentMatchName: cfg.matchName || '',
              // 赛事房是否允许 owner 用对局内管理工具（后台开关；客户端 adminGate 据此隐藏入口）。
              ownerTools: cfg.allowOwnerTools !== false,
              // 统一种子：房间级快照（未开局时跟随后台；有对局进行中时冻结，避免同一轮不同种子）。
              tournamentUnifiedSeed: (this.tournamentUnifiedSeed !== undefined ? this.tournamentUnifiedSeed : cfg.unifiedSeed) === true,
              tournamentSeed: (this.tournamentUnifiedSeed !== undefined ? this.tournamentUnifiedSeed : cfg.unifiedSeed) === true
                ? (this.tournamentSeed != null ? this.tournamentSeed : (cfg.seed != null ? cfg.seed : null)) : null,
              // 规则指纹：同一轮所有赛事房应一致；后台房间列表用它高亮规则不一致的房间。
              tournamentRulesHash: this.tournamentRulesHash || cfg.rulesHash || '',
              // 本房禁用策略（开局选策略时不会出现）：房间级快照，对局中途后台改动不追溯。
              tournamentBannedBands: Array.isArray(this.tournamentBannedBands) ? [...this.tournamentBannedBands] : [],
              // 观战延迟（秒）；0 = 实时。round = 当前回合结束后才放出。
              spectatorDelaySec: Math.max(0, Math.round((this.spectatorDelayMs || 0) / 1000)),
              spectatorDelayPolicy: this.spectatorDelayPolicy === 'round' ? 'round' : 'seconds',
              pausePolicy: normTournamentPausePolicy(cfg.pausePolicy),
              // 后台点「同时开始全部 / 开始游戏」时有人没准备：给未准备的玩家一次提示窗口。
              ...(this.tournamentReadyPrompt ? { tournamentReadyPrompt: { ...this.tournamentReadyPrompt } } : {}),
              // 观看者本人能不能入座（本队队员 / 无队伍测试房登录即可）。
              // 只在单会话状态里带：广播状态没有观看者，不能给所有人同一个 true/false。
              ...(viewerId && this.lobby?.tournamentCanSit
                ? { tournamentCanSit: this.lobby.tournamentCanSit(this, this.lobby.registry?.byId?.(viewerId)) }
                : {}),
            };
          })()
        : {
            // 观战席上限随人数增长（max(2, ceil(人数 / 2))）：**不等于默认 2 时才下发**，
            // 默认房 / 单人房的 room.state 与加入观战席之前逐字节一致（客户端按 MAX_SPECTATORS 兜底）。
            // ★ 2026-12-22：以前这里还有一行 `...(this.maxSpectators !== MAX_SPECTATORS ? { maxSpectators: this.maxSpectators } : {})`，
            //   而 `this.maxSpectators` 从来没被赋值 → 展开成 `maxSpectators: undefined` 把上一行的真实上限覆盖掉，
            //   JSON 再把 undefined 丢掉 → 大房（5–20 人）明明有更多观战席，客户端却按 2 判「观战席已满」。
            ...(this.spectatorLimit() !== MAX_SPECTATORS ? { maxSpectators: this.spectatorLimit() } : {}),
          }),
      ...(this.content ? { content: this.content.trusted ? {...this.content, trusted:{...this.content.trusted, consent:Object.fromEntries(this.seats.filter(x => x && !x.isBot).map(x => [x.seat,x.consentCs === this.content.cs]))}} : this.content } : {}),
      // another official version than 第二期下半, and its open vote (header "Official versions"): omitted otherwise, so a
      // default room's room.state stays identical
      ...(this.version !== DEFAULT_VERSION ? { version: this.version } : {}),
      ...(this.versionVote ? { versionVote: { id: this.versionVote.id, proposerId: this.versionVote.proposerId, version: this.versionVote.version,
        voters: [...this.versionVote.voters], agreed: this.versionVote.voters.filter((id) => this.versionVote?.agreed.has(id)),
        remainingMs: Math.max(0, Math.round(this.versionVote.expiresAt - now)) } } : {}),
      // omitted when false so a normal room.state stays identical
      ...(this.test ? { test: true } : {}),
      // 「不限时」 (header): omitted unless on, so a default room.state stays identical
      ...(this.soloUnlimited === true ? { soloUnlimited: true } : {}),
      // 同盟列表 (room.setListed): omitted unless on, like the others
      ...(this.listed ? { listed: true } : {}),
      // 「深渊回响」：房间界面按这个标记换整套配色（深紫），并且房间标题也认它。
      // 「最强卫戍争霸赛」（tournament）同样要下发：房间页据此隐藏难度 / 版本 / 公开同盟 / 实验性 /
      // 接替 AI 等入口（这些在赛事房由管理员统一控制），并让 owner-only 的赛事管理员工具生效。
      // 普通房不带这个键 → room.state 与加这两个模式之前逐字节一致。
      ...(this.variant === 'deepecho' || this.variant === 'tournament' ? { variant: this.variant } : {}),
      // 保存中的单人深潜：页面据此**醒目地**写「还剩 N 小时、点哪里回去」
      // （以前只有退出确认框里一句，玩家以为「离开 = 丢局」）。`leftMs` 是发给页面的剩余毫秒。
      ...(hold ? { soloHold: { since: hold.since, until: hold.until, windowMs: hold.windowMs, name: hold.name, leftMs: hold.leftMs } } : {}),
      // 隐身观战（adminWatch，管理员功能）：这个会话既不在 seats 也不在 spectators，
      // 「跟我自己玩的时候一样，但点什么都不动」（服务端会拦掉隐身观战者的 g.*）。
      // 标记**只发给本人**：broadcastState 在房间里有隐身观战者时逐会话编码，
      // 其余人拿到的 room.state 与以前逐字节一致。
      ...(viewerId && this.hiddenSpectatorOf(viewerId) ? { hiddenWatch: true } : {}),
      // 上一局是怎么没的（'admin-aborted' / 'restart-aborted' / 'plugin-crash' / …）。
      // 只在房间**没在跑对局**、且确实有原因时才下发，所以正常房间的 room.state 逐字节不变。
      ...(!this.match && this.lastEndReason ? { endReason: this.lastEndReason } : {}),
      // ★ 2026-12-10（「重进房间显示在准备阶段」）：崩溃 / 重启打断的单人深潜留下了检查点，
      //   房间界面据此写明「上一局在第 N 层中断，点开始会从那里继续」。只有真的留着存档的房间
      //   才有这个键，普通房间的 room.state 逐字节不变。
      ...(!this.match && this.savedCheckpoint ? { savedRun: {
        round: Math.max(0, Math.floor(Number(this.savedCheckpoint.round) || 0)),
        phase: this.savedCheckpoint.phase || null,
        reason: this.savedCheckpoint.reason || null,
        at: Number(this.savedCheckpoint.at) || 0,
      } } : {}),
      // a laddered room's official mode (规程's solo): omitted elsewhere, so a default room.state stays identical
      ...(this.modeId ? { modeId: this.modeId } : {}),
    };
  }
}

/** Room registry + lobby message handlers. Pass an instance as the `handler` of net.js Network. */
// 账号当前昵称/编号（按 accountId，向本机 matchmaker 查；3 秒缓存）。
const accountNameCache = new Map();
async function accountNameOf(id) {
  const key = String(id || '');
  if (!key) return null;
  const now = Date.now();
  const hit = accountNameCache.get(key);
  if (hit && now - hit.at < 3000) return hit;
  if (typeof fetch !== 'function') return null;
  const base = String(process.env.SP_MM_URL || 'http://127.0.0.1:3090').replace(/\/+$/, '');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 800);
  try {
    const res = await fetch(`${base}/api/account/names`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [key] }), signal: ac.signal,
    });
    if (!res.ok) return null;
    const j = await res.json();
    const info = j && j.names && j.names[key];
    if (!info) return null;
    const full = String(info.name || '');
    const nickname = String(info.nickname || (full.includes('#') ? full.slice(0, full.lastIndexOf('#')) : full)).trim().slice(0, 32);
    if (!nickname) return null;
    const tag = typeof info.tag === 'string' && /^[0-9]{4}$/.test(info.tag) ? info.tag : null;
    const out = { nickname, tag, at: now };
    accountNameCache.set(key, out);
    return out;
  } catch { return null; } finally { clearTimeout(timer); }
}

/** 稳定 JSON（对象键排序）：规则指纹在所有节点 / 所有房间上必须一致。 */
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** 赛事规则指纹：版本 / 难度 / 人数 / 实验性 / 统一种子 / 禁用策略。展示名、延迟、owner 工具不算规则。 */
function tournamentRulesHash(cfg) {
  const rules = {
    version: cfg.version,
    difficulty: cfg.difficulty,
    teamSize: cfg.teamSize,
    experimental: cfg.experimental || null,
    unifiedSeed: cfg.unifiedSeed === true,
    seed: cfg.unifiedSeed === true && cfg.seed != null ? cfg.seed >>> 0 : null,
    bannedBands: (Array.isArray(cfg.bannedBands) ? cfg.bannedBands : []).slice().sort(),
  };
  return createHash('sha256').update(stableJson(rules)).digest('hex').slice(0, 16);
}

export class Lobby {

  /**
   * @param {{
   *   registry: import('./net.js').SessionRegistry,
   *   log?: { info: Function, warn: Function, error: Function, debug?: Function },
   *   MatchClass?: new (opts: object) => any,
   *   getData?: () => object,
   *   now?: () => number,
   *   seedFn?: () => number,
   *   content?: { cs: string } | null,
   *   plugins?: { resolve: (ids: string[], opts?: { scope?: 'room' | 'personal', settings?: object, replacing?: object | null, version?: string }) => any,
   *     hold?: (vs: string) => void, release?: (vs: string) => void, holdContent?: (cs: string) => void,
   *     releaseContent?: (cs: string) => void, onContentStale?: (fn: (cs: string, ids: string[]) => void) => () => void, onStale?: (fn: (vs: string, ids: string[]) => void) => () => void,
   *     unofficial?: () => number, hasNotices?: () => boolean, defaults?: () => string[], defaultsFor?: (version: string) => { ids: string[], skipped: string[] }, dataOf?: (cs: string) => any, kittedOf?: (cs: string) => any,
   *     contentInUse?: () => number } | null,
   *   hosts?: { create: (cs: string, opts: object) => any, stats?: () => object } | null,
   *   versions?: ReturnType<typeof import('./versions.js').createVersionSets> | null,
   *   versionHosts?: { create: (cs: string, opts: object) => any, stats?: () => object } | null,
   *   options?: Partial<typeof LOBBY_DEFAULTS>,
   * }} opts
   *   content: the server's vanilla content (server/plugins/identity.js; header "Content identity"); plugins: what a host
   *   chooses from — the room's sets (server/plugins/roomSets.js: visual sets and content sets; header "The room's
   *   plugins", "Gameplay plugins"); hosts: the match hosts a room with gameplay plugins runs its match in
   *   (server/match/host/index.js; none: such a match runs here, unit tests); versions: the official versions this server
   *   offers (server/versions.js; none: 第二期下半 alone — header "Official versions"); versionHosts: the match hosts of
   *   the other versions (server/match/host/index.js, kind 'version')
   */
  /**
   * 这间房「还有人（或有局）」吗 —— 判空解散的唯一入口。
   *
   * ★ 2026-11-29（维护者：保存中的深潜房重启后消失，逐个核对垃圾箱全是 `disposed (empty)`）：
   *   以前各处判空写的是 `!room.activeHumans().some(...)`，而 `activeHumans()` 会把 `left` 座位滤掉。
   *   启动读档时注册表为空，`restoreLobby` 会给「会话没回来」的座位打上 `left` —— 于是
   *   **还在 24 小时保存窗口里的房**在恢复途中就被判成空房、当场 dispose。
   *   现在：「只剩离场/离线座位的保存房」被视为**还在**（由 soloHoldOf 的窗口兜底，窗口到期才收），
   *   正在读档（`restorePending`）的房间也一律还在。
   * @param {import('./lobby.js').Room} room
   * @returns {boolean}
   */
  /**
   * 这间房还在**单人深潜的 24 小时保存窗口**里吗（2026-11-30）。
   *
   * 单独一个方法（而不是内联在 `sweepOldRooms` 里）有两个好处：
   *   * `sweepOldRooms` 的普通房间分支、以及 `hasLiveHuman`，问的是同一个问题；
   *   * 测试可以直接覆盖它，不必去改 `shared/data/room-ttl.json` 那个线上配置。
   * @param {Room} room @param {number} now
   */
  savedRunHold(room, now) {
    try { return savedRunHoldOf(room, undefined, now); } catch { return null; }
  }

  hasLiveHuman(room) {
    if (!room || room.disposed) return false;
    if (this.roomHoldsRestore(room)) return true;
    /**
     * ★ 2026-12-01（维护者：「确保重启后的保存房间不会被误删或者其他方式销毁」）：
     *   下面这行以前是 `activeHumans().some((s) => s && s.guest !== true)` —— 只要**座位还在**
     *   就算「有人」，**不管他是不是在线**。对普通房间这是对的（离线玩家还在重连窗口里，
     *   座位替他留着）；但对「保存中的单人深潜房」就是错的：那个座位**本来就该是离线的**，
     *   于是这一行永远返回 true，下面判断 24 小时窗口的 `savedRunHold` 永远走不到 ——
     *   窗口过了也不会被判成「没人」，房间既收不回、界面上还一直显示「保存中」。
     *
     *   现在把「保存中的单人深潜」单独摘出来：它的存活**只由 `savedRunHold`（24 小时窗口）说话**，
     *   不看座位是否在线。其余房间保持原来的判据不变（离线玩家仍然保住房间）。
     */
    const saving = this.savingSoloRoom(room);
    if (!saving && room.activeHumans().some((s) => s && s.guest !== true)) return true;
    // 深潜「保存中」：座位都离场/离线，但 24 小时窗口还没到 —— 它仍然属于玩家。
    // 注意 soloHoldOf 在「座位全部离场」（activeHumans 为空）时自己会回 null（它只认
    // 「1 个真人且不在线」），所以这里**不能**只靠它：窗口按 lastHumanLeftAt + 24h 自己算。
    const now = this.now();
    try {
      const hold = soloHoldOf(room, (id) => this.registry?.byId?.(id), undefined, now);
      if (hold && hold.until > now) return true;
    } catch { /* 判据出错时继续用下面的兜底 */ }
    // ★ 2026-11-30（维护者：「修正会因为更新重启导致玩家保存的单人房间被销毁的问题」）：
    //   这里原来自己拼了一套「真人座位 + lastHumanLeftAt + 24h」的判据，但它**只在有真人座位时成立**，
    //   而 `onMatchEnd` 会把已离场的座位清成 null → 刚打完一局的单人深潜房立刻变成「没人」。
    //   现在统一走 `savedRunHoldOf`（server/soloHold.js）：**不要求 room.match、也要求座位还在**，
    //   对局进行中 / 刚结束 / 重启后读档 三种情况用同一条判据，不再各写一套。
    try {
      const hold = this.savedRunHold(room, now);
      if (hold && hold.until > now) return true;
    } catch { /* ignore */ }
    return false;
  }

  /**
   * 这间「保存中的单人深潜房」的 24 小时窗口是不是**已经过了**（用于窗口到期就回收）。
   *
   * ★ 2026-12-01：与 `savedRunHoldOf` 用**同一个起点算法**（座位断线时刻 → lastHumanLeftAt →
   *   lastMatchEndAt → restoredAt → createdAt 取第一个有值的），区别只有：
   *   这里不要求 `until > now`，而是判断 `until <= now`。
   *   两套算法各写一遍是过去踩过的坑（`Math.max` 那一版把窗口无限往后推），所以起点这里直接复用。
   *
   * 只在 `savingSoloRoom(room)` 为真时才有意义 —— 正在玩的、多人局的房间不会被判「过期」。
   * @param {Room} room @param {number} now
   */
  savedWindowExpired(room, now) {
    if (!this.savingSoloRoom(room)) return false;
    const seat = (Array.isArray(room.seats) ? room.seats : []).find((s) => s && !s.isBot);
    if (!seat) return false;
    // 起点：与 savedRunHoldOf 逐条对齐（第一个有值的那个，不是最大值）
    const since = [
      Number(seat.disconnectedAt) || 0,
      Number(room.lastHumanLeftAt) || 0,
      Number(room.lastMatchEndAt) || 0,
      Number(room.restoredAt) || 0,
      Number(room.createdAt) || 0,
    ].find((t) => t > 0) || 0;
    if (!(since > 0)) return false;             // 连起点都不知道：不回收（宁可不收，也不误删）
    const windowMs = SOLO_HOLD_FALLBACK_SEC * 1000;
    return now > since + windowMs;
  }

  /**
   * 这间房是不是「正在保存中的单人深潜」—— 即「单人 + 深潜房 + 那个真人**此刻不在玩**」。
   *
   * ★ 2026-12-01：`hasLiveHuman` 用它把「保存中的单人深潜」从「普通房间」判据里摘出来。
   *   判据刻意写得很窄：多人局、普通房、有人在线在玩的深潜房，一律返回 false（走原来的判据）。
   * @param {Room} room
   */
  savingSoloRoom(room) {
    if (!room || room.disposed) return false;
    if (room.mode !== 'coop' || room.variant !== 'deepecho') return false;
    const humans = Array.isArray(room.seats) ? room.seats.filter((s) => s && !s.isBot) : [];
    if (humans.length !== 1) return false;      // 多人局没有「保存单人房」这回事
    const seat = humans[0];
    if (!seat) return false;
    return !(seat.connected && !seat.left);     // 有人在玩 → 不是「保存中」
  }

  /**
   * 保存中的单人深潜房里，这个**座位**是不是由 24 小时保存窗口接管（而不是靠宽限期定时器）。
   *
   * ★ 2026-12-03（维护者：「确保重启后的保存房间不会被误删或者其他方式销毁」）：
   *   `savingSoloRoom` 只说「这是一间保存中的单人深潜房」，它**不看座位是不是已经离场**。
   *   宽限期（`startGrace`）只该对「还会回来重连的普通房间」挂定时器：保存房的座位本来就该是
   *   `connected:false`，给它挂 60 秒定时器等于给房间挂了个「60 秒后销毁」的开关
   *   （`removeMember(..., {reason:'timeout'})` → 清座位 → `hasLiveHuman` 判空 → `disposeRoom('empty')`）。
   *   现场（node-13/node-26）：重启 → `roomFrom` 把会话没回来的座位标 left / 或会话回来了但没连上 →
   *   `restoreLobby` 挂 `startGrace` → 60 秒后房间连同 24 小时存档一起没。
   *
   * 只认**玩家座位**：观战席不属于这局存档，观战者离开照旧走宽限期清理。
   * @param {Room} room @param {any} seat
   */
  savedSeatHolds(room, seat) {
    try {
      if (!room || room.disposed || !seat || seat.isBot) return false;
      if (!this.savingSoloRoom(room)) return false;
      // 必须真的是这间房的玩家座位（不是 spectators / hiddenSpectators）
      if (typeof room.seatOf !== 'function' || room.seatOf(seat.playerId) !== seat) return false;
      if (seat.left) return false;                       // 已经离场：交给常规流程
      return !!this.savedRunHold(room, this.now());      // 窗口成立（savedRunHoldOf 已判 until > now）
    } catch { return false; }
  }

  /** 房间是否还在读档期（persister.restore 尚未跑完 / 尚未解除冻结）。 @param {Room} room */
  roomHoldsRestore(room) {
    if (!room || this.disposeHold === true) return false;
    if (room.restorePending === true) return true;
    return !!(this.restoreHold && this.restoreHold.has(room.code));
  }

  /** 读档开始：记下读档前就在的房间，冻结期间它们一律不因「空房」被解散。 */
  markRestoreStart() {
    this.restoreHold = new Set([...this.rooms.keys()]);
  }

  /**
   * 这间房的「保存窗口」是不是已经过了（用于给墓碑记原因：expired 还是 empty）。
   * 座位全离场时 soloHoldOf 会回 null，所以这里自己按 lastHumanLeftAt + 24h 算。
   * @param {import('./lobby.js').Room} room
   * @param {number} now
   * @returns {boolean}
   */
  restoreHoldExpired(room, now) {
    if (!room || room.mode !== 'coop' || room.variant !== 'deepecho') return false;
    const since = Number(room.lastHumanLeftAt) || 0;
    if (!(since > 0)) return false;
    return since + SOLO_RECONNECT_FALLBACK_SEC * 1000 <= now;
  }

  /**
   * 读档结束：解除全部冻结。冻结期间被判成空房的（例如对局恢复失败、座位确实走光了）在这里一次性回收，
   * 而不是在恢复途中被半路删掉。 @param {{ log?: object }} [opts]
   */
  releaseRestoredRooms({ log = null } = {}) {
    // ★ 2026-11-29：release 的对象是**读档期间恢复/仍在里面的房间**，不只是读档开始那一刻快照里的。
    //   （restoreLobby 会把新建的房放进 this.rooms；release 只看 restoreHold 会漏掉它们。）
    const freed = new Set([...(this.restoreHold || [])]);
    for (const room of this.rooms.values()) if (room && room.restorePending === true) freed.add(room.code);
    this.restoreHold = null;
    for (const room of this.rooms.values()) if (room) room.restorePending = false;
    const removed = [];
    const now = this.now();
    const savedHold = this.disposeHold;
    this.disposeHold = true;
    try {
      for (const code of freed) {
        const room = this.rooms.get(code);
        if (!room || room.disposed) continue;
        // 只有一个判据（hasLiveHuman 已经包含「窗口还没到」那一条）。
        if (this.hasLiveHuman(room)) continue;
        // 原因要分清：保存窗口过期的记 expired，其余（真的没人/恢复失败）记 empty ——
        // 运维复盘就是靠墓碑里的这个字段。
        this.disposeRoom(room, this.restoreHoldExpired(room, now) ? 'expired' : 'empty');
        removed.push(code);
      }
    } finally {
      this.disposeHold = savedHold;
    }
    if (removed.length) log?.info?.(`[persist] released ${removed.length} restored room(s) as empty/expired: ${removed.join(',')}`);
    return removed;
  }

  constructor({ registry, log = noopLog, MatchClass = DefaultMatch, getData = defaultGetData, now = Date.now, seedFn, content = null, plugins = null, hosts = null,
    versions = null, versionHosts = null, simPool = null, options = {} }) {
    this.registry = registry;
    /** the vanilla content set every room plays (header "Content identity"), or null */
    this.vanilla = content && isContentHash(content.cs) ? Object.freeze({ cs: content.cs, vanilla: true, plugins: Object.freeze([]) }) : null;
    /** the server's room sets — visual and content (header "The room's plugins", "Gameplay plugins"), or null */
    this.plugins = plugins;
    /** the match hosts (header "Gameplay plugins"), or null */
    this.hosts = hosts;
    /** the official versions this server offers and their match hosts (header "Official versions"), or null */
    this.versions = versions;
    this.versionHosts = versionHosts;
    /**
     * The server's own simulation pool for bot rehearsals (server/workers/roomPool.js), or null when the operator
     * started none — then every rehearsal stays on this thread, exactly as before.
     */
    this.simPool = simPool;
    this.log = log;
    this.MatchClass = MatchClass;
    this.getData = getData;
    this.now = now;
    this.seedFn = seedFn || (() => randomInt(2 ** 32));
    const testModeOpt = options.testMode;
    const testHostOpt = options.testHost;
    if (Object.hasOwn(options, 'testMode') || Object.hasOwn(options, 'testHost')) {
      options = { ...options };
      delete options.testMode;
      delete options.testHost;
    }
    this.opts = { ...LOBBY_DEFAULTS, ...options };
    // An unusable spectator cap (0, junk, above 8) is dropped, so rooms keep MAX_SPECTATORS (config.js already warned).
    if (Object.hasOwn(this.opts, 'maxSpectators') && acceptedSpectatorSeats(this.opts.maxSpectators) == null) {
      delete this.opts.maxSpectators;
    }
    // A fixed alliance key (--room-code / roomCode): every room this process creates uses it. server/index.js parses
    // the argument once at startup; a test passes it directly. Nothing is read from the environment or persisted.
    if (this.opts.roomCode) {
      // The fixed key is an admission secret: ordinary room lifecycle logs must not expose it either.
      const key = this.opts.roomCode;
      this.log = Object.fromEntries(['info', 'warn', 'error', 'debug'].map(level => [level,
        (...args) => log[level]?.(...args.map(value => typeof value === 'string' ? value.split(key).join('[fixed room]') : value)),
      ]));
    }
    // Test rooms stay off until the bound address is known (setTestHost). An empty host fails closed, so a
    // server that is about to bind 0.0.0.0 does not briefly accept test rooms on the default. [ASSUMED] the
    // env words are parsed in server/testMode.js.
    const rawMode = testModeOpt != null ? testModeOpt : (typeof process !== 'undefined' && process.env ? process.env.SP_TEST_MODE : undefined);
    this.testMode = parseTestModeEnv(rawMode);
    this.testUnrecognized = unrecognizedTestMode(rawMode);
    this.testHost = '';
    this.testEnabled = false;
    this.testWarn = this.testUnrecognized;
    if (testHostOpt != null) this.setTestHost(testHostOpt);
    /** @type {Map<string, Room>} */
    this.rooms = new Map();
    /** 其他节点上「账号 → 房号」（跨节点单账号单房；由房间上报顺带刷新） */
    this.remoteOwners = new Map();
    // 房间目录：每 10 秒把本节点房间码报给匹配服务（跨节点邀请链接找房、控制台房间列表）。
    // 升级 0.3.3 时这段丢了，导致 matchmaker 的 content/rooms.json 一直是空的，
    // 节点控制台和后台都看不到任何房间。匹配服务侧 POST /api/rooms/report 仍在。
    //
    // 2026-12-22：除了 10 秒一次的目录，**赛事房状态变化**（入座 / 准备 / 开局 / 离场）会通过
    // `_queueRoomReport()` 立即补报一次。后台赛事房列表直接从匹配服务的内存缓存读，不再等
    // 10 秒一次的 Redis 房间文档 + 3 秒列表缓存，基本做到「点完准备 1~2 秒内后台可见」。
    this.nodeNo = currentNodeNumber();
    /** @type {NodeJS.Timeout|null} 合并中的立即上报（赛事房状态变化时） */
    this._roomReportQueued = null;
    if (this.nodeNo > 0) {
      this.roomReportTimer = setInterval(() => {
        try { this.reportRoomDirectory(); } catch { /* ignore */ }
      }, 10_000);
      this.roomReportTimer.unref?.();
    }
    /**
     * 其他节点上「正在打赛事对局的账号 → 赛事房号」（跨节点比赛观战限制）。
     * 赛事对局中的座位即使玩家退出（seat.left）也还算「比赛中」：退出的人不能换个标签页去
     * 观战对手的比赛。由房间上报顺带刷新（见上面的 tournamentLive）。
     */
    this.remoteTournamentLive = new Map();
    /** @type {Map<string, NodeJS.Timeout>} lobby grace timers by playerId */
    this.graceTimers = new Map();
    /** @type {Map<string, NodeJS.Timeout>} deferred (coalesced) resyncs by playerId */
    this.resyncTimers = new Map();
    /** 挂机检测定时器（**已停用**，见下面说明） */
    this.idleTimer = null;
    // ★★ 2026-10-31（维护者要求：**去掉按时间判定的挂机踢人，只保留「操作挂机检测」**）
    //
    //   停用的是「按时间」那条：在房间里坐着超过 idleKickMs 没有任何消息 → 踢出。
    //   它会在房主等人、去趟厕所、切出去看攻略的时候把人踢掉 ——
    //   而等待阶段没有任何人因此受损（没有对手、没有计时）。
    //
    //   **保留**的「操作挂机检测」在 server/match/match/intents.js 的 `_trackActivity`：
    //   对局中连续 2 回合「只花钱不部署」或「什么都不做」才判定，且要求 ≥2 个真人。
    //   那条走 `MatchIntents.onIdleKick` → `lobby.kickIdle(...)`，与这里无关，不受影响。
    //
    //   要恢复：把下面这段取消注释，并把 idleKickMs 设成正数。
    // if (this.opts.idleKickMs > 0) {
    //   this.idleTimer = setInterval(() => {
    //     try { this.sweepIdle(); } catch (e) { this.log.warn('[lobby] idle sweep failed', e); }
    //   }, 20_000);
    //   this.idleTimer.unref?.();
    // }
    /** 15 分钟房间扫描定时器 */
    this.roomTimer = setInterval(() => {
      try { this.sweepOldRooms(); } catch (e) { this.log.warn('[lobby] room sweep failed', e); }
    }, 20_000);
    this.roomTimer.unref?.();
    /** 后台改「队伍人数」后，现有未开局赛事房几秒内跟随（配置缓存 5 秒）。 */
    this.tournamentTimer = setInterval(() => {
      try { this.syncTournamentRooms(); } catch (e) { this.log.warn('[lobby] tournament size sync failed', e); }
    }, 5_000);
    this.tournamentTimer.unref?.();
    /** 多人匹配排队：每秒扫一次（凑够人就成形；等满 MATCHMAKING_TIMEOUT_MS 也成形） */
    this.quickTimer = setInterval(() => {
      try { this.sweepQuickQueue(); } catch (e) { this.log.warn('[lobby] quick queue sweep failed', e); }
    }, 1_000);
    this.quickTimer.unref?.();
    /** per-network limit warnings: at most one log line per 10 s (the rest are counted) */
    this.limitLog = { at: -Infinity, suppressed: 0 };
    this.peerRelay = new PeerRelay({ now, log });
    this.publicDeliveries = new WeakMap();
    /** log lines said once (warnOnce) */
    this.told = new Set();
    /** 同盟列表（room.list）的扫描结果缓存：{ at, rooms } 或 null（改过 listed 就置空）。 */
    this.roomListCache = null;
    /** a held visual set whose plugins changed on disk: its rooms' hosts are told (header "The room's plugins") */
    this.offStale = typeof plugins?.onStale === 'function' ? plugins.onStale((vs, ids) => this.pluginsChanged(vs, ids)) : null;
    /**
     * Whether a room applies a change of its plugins on disk by itself (header "The room's plugins"): `({ code, hostId,
     * humans, inMatch }) => boolean`, set by the plugin studio (server/studio/index.js); null — every host is told.
     * @type {((room: { code: string, hostId: string, humans: number, inMatch: boolean }) => boolean) | null}
     */
    this.autoApplyPlugins = null;
    this.offContentStale = plugins?.onContentStale?.((cs, ids) => this.pluginsChanged(cs, ids, 'content')) || null;
  }

  /**
   * The address this process bound. Test rooms stay disabled until this runs. `host` empty fails closed.
   * @param {string} host
   * @returns {{ enabled: boolean, warn: string|null }}
   */
  setTestHost(host) {
    this.testHost = typeof host === 'string' ? host : '';
    const gate = testModeGate(this.testMode, this.testHost);
    this.testEnabled = gate.enabled === true;
    this.testWarn = this.testUnrecognized || gate.warn;
    return { enabled: this.testEnabled, warn: this.testWarn };
  }

  /**
   * The plugins `ids` of the visual set `vs` changed on disk: the host of every room using it is told to apply the room's
   * plugins again (header "The room's plugins") — a host offline now misses it; the panel's 「重新应用」 is always there.
   * @param {string} vs @param {string[]} ids
   */
  pluginsChanged(vs, ids, kind = 'visual') {
    for (const room of this.rooms.values()) {
      if (room.disposed || (kind === 'content' ? room.content?.cs : room.content?.vs) !== vs) continue;
      const noticeKey = `${room.content?.cs}|${room.content?.vs || ''}`;
      if (room.pluginNoticeKeys[kind] === noticeKey) continue;
      // the plugin studio's rooms (the author hosts, or plays alone): the same choice again at once (refreshPlugins)
      let auto;
      try { auto = !!this.autoApplyPlugins?.({ code: room.code, hostId: room.hostId, humans: room.activeHumans().length, inMatch: !!room.match }); } catch { auto = false; }
      if (kind === 'visual' && auto && this.refreshPlugins(room)) continue;
      room.pluginNoticeKeys[kind] = noticeKey;
      this.log.info(`[lobby] ${room.code} plugins changed on disk: ${ids.join(', ')} — the host is asked to apply them again`);
      // during a match the panel cannot change them: the host hears it once the room is back in its lobby (onMatchEnd)
      room.pluginsChanged = [...new Set([...(room.pluginsChanged || []), ...ids])];
      if (!room.match) this.tellPluginsChanged(room);
    }
  }

  /**
   * Apply a room's plugins again as they are on disk now (header "The room's plugins": the plugin studio's rooms) — the
   * plugins its host chose (not the 「自动」 ones), resolved again (resolveContent); the room's content becomes the new set,
   * held in its place, and every member hears it. Allowed during a match: a cosmetic set never changes a battle (the `cs`
   * stays the vanilla one) and nobody is un-readied. Only a room of cosmetic plugins: one with gameplay plugins (DESIGN
   * §32.6) would get another `cs` — every page loads and checks it again, the players are un-readied, a match keeps its
   * set — so its host is told instead, as is the host of a room whose plugins would now make one. Whether it worked
   * (false: the host is told).
   * @param {Room} room
   */
  refreshPlugins(room) {
    const before = room.content;
    if (!before?.vs || before.vanilla === false || !this.vanilla || !this.plugins) return false;
    const ids = before.plugins.filter((p) => !p.auto).map((p) => p.id);
    const r = this.resolveContent(room, ids);
    if (!('content' in r) || !r.content) { this.log.info(`[lobby] ${room.code} plugins changed on disk and no longer apply: ${'detail' in r && r.detail ? r.detail : ('error' in r ? r.error : '?')}`); return false; }
    const next = r.content;
    if (next.vanilla === false || !next.vs) return false;
    room.pluginsChanged = null;
    if (next.vs === before.vs) return true;
    room.content = next;
    this.holdContent(next);
    this.releaseContent(before);
    this.log.info(`[lobby] ${room.code} plugins applied again: ${next.plugins.map((p) => `${p.id}@${p.version}`).join(', ')}`);
    this.broadcastState(room);
    return true;
  }

  /** Tell the host of `room` that its plugins changed on disk (pluginsChanged), once. @param {Room} room */
  tellPluginsChanged(room) {
    const ids = room.pluginsChanged;
    room.pluginsChanged = null;
    // the room's set changed since (re-applied, switched off): nothing to tell
    if (!ids || !room.content?.plugins?.length) return;
    const names = ids.slice(0, 8).join('、');
    this.sendToPlayer(room, room.hostId, { t: 'm.toast', kind: 'warn', ...wireMessage(msg('房间插件「{names}」的文件在服务器上变了，请在插件面板中点「重新应用」', { names })) });
  }

  /** @param {string} code @returns {Room | null} */
  getRoom(code) { return this.rooms.get(String(code).toUpperCase()) || null; }

  /** Counters for /healthz. */
  stats() {
    let matches = 0;
    let humans = 0;
    let offline = 0;
    let departed = 0;
    let bots = 0;
    let spectators = 0;
    for (const r of this.rooms.values()) {
      if (r.match) matches++;
      for (const s of r.seats) {
        if (!s) continue;
        if (s.isBot) { bots++; continue; }
        // ★ 2026-11-29（维护者：「被踢」和「离线」不要用同一个状态显示）：
        //   永久离场的座位（挂机 / 投票移出 / 自己退出 / 窗口到期）以前被 `continue` 掉，
        //   与「掉线等重连」一起消失在同一个人数里。现在三档分开：在线 / 离线 / 已离场。
        if (s.left) { departed++; continue; }
        if (s.connected) humans++; else offline++;
      }
      spectators += r.spectators.length;
    }
    // queued：多人匹配**正在排队等**的人数。他们没有房间、没进对局，光看 rooms/matches 完全看不见，
  // 所以控制台和后台要能读到 —— 否则「有人点了开始多人匹配但还没成局」在运维侧是隐形的。
  return { rooms: this.rooms.size, matches, humans, offline, departed, bots, spectators, queued: this.quickQueue?.size || 0 };
  }

  // ---------------------------------------------------------------------------------------------------
  // net.js handler interface
  // ---------------------------------------------------------------------------------------------------

  /**
   * 改名后同步会话/座位/对局里的名字：旧 token 可能带着旧昵称，这里按 accountId 再查一次。
   * 房间列表由 matchmaker 直接查账号库，不走这条；这里管的是游戏内 room.state / m.public。
   * @param {any} session
   * @returns {Promise<boolean>}
   */
  async syncSessionAccountName(session) {
    const id = session && session.accountId;
    if (!id) return false;
    const info = await accountNameOf(id);
    if (!info) return false;
    const room = this.roomOf(session);
    let changed = false;
    if (info.nickname && session.name !== info.nickname) { session.name = info.nickname; changed = true; }
    if (info.tag && session.tag !== info.tag) { session.tag = info.tag; changed = true; }
    if (room) {
      const seat = room.seatOf(session.playerId) || room.watcherOf(session.playerId);
      if (seat) {
        if (info.nickname && seat.name !== info.nickname) { seat.name = info.nickname; changed = true; }
        if (info.tag && seat.tag !== info.tag) { seat.tag = info.tag; changed = true; }
      }
      if (changed) {
        if (room.match && info.nickname) {
          try { room.match.renamePlayer?.(session.playerId, info.nickname); } catch { /* 对局里改名失败不挡恢复 */ }
        }
        this.broadcastState(room);
      }
    }
    return changed;
  }

  /**
   * After `welcome`: resend room state / match state for resumed (or repeated) hellos.
   * @param {import('./net.js').Session} session
   * @param {{ resumed: boolean, repeat: boolean }} info
   */
  onHello(session, { resumed, repeat }) {
    if (!resumed && !repeat) return;
    const room = this.roomOf(session);
    if (!room) {
      if (session.notice) {
        sendSession(session, { t: 'room.closed', reason: session.notice });
        session.notice = null;
      }
      if (session.pendingResult) {
        for (const frame of session.pendingResult) if (frame) sendRaw(session.ws, frame);
        session.pendingResult = null;
      }
      return;
    }
    session.notice = null;
    // ★ 2026-10-31：**这里不能无条件清掉 pendingResult**。
    //   原来这一行把「等玩家回来时补发的结算帧」直接抹了：
    //   对局结束时玩家断线（座位还在、connected=false）→ onMatchEnd 把结果塞进
    //   session.pendingResult → 他重连时房间还在 → 走到这里被清成 null →
    //   等房间消散再重连，结果早没了。玩家看到的就是「打完没结算、还停在暂停态」。
    //   现在：房间还在、但手里有等待补发的结算 → 立刻补发（他已经连上了）。
    if (session.pendingResult) {
      try {
        for (const frame of session.pendingResult) if (frame) sendRaw(session.ws, frame);
      } catch { /* 发不出去就留着，下次重连再试 */ }
      session.pendingResult = null;
    }
    // ★ 2026-10-31：座位上的「管理员」标记同步成最新值。
    //
    //   两件事必须分清（维护者两次反馈引出：先是「控制台把我显示成玩家了」，
    //   后来是「没有游戏工具权限也该显示管理员徽章」）：
    //     seat.admin      = **身份**（账号是 owner/admin）—— 控制台据此显示「管理员」徽章。
    //                       它**不该**要求 tools.game 权限，也不该要求兑换过验证码：
    //                       权限是「能不能用工具」，身份是「是不是管理员」，两码事。
    //     ps.admin (Match) = **能不能改这局数据** —— g.test 放行用它，要求三道门全过
    //                       （adminId + gameTool + 验证码）。
    //   以前 seat.admin 用过 session.admin（三道门），也用过 adminId && gameTool，
    //   两次都把「没换码的 owner」/「没勾 tools.game 的 admin」显示成了「玩家」。
    const wantBadge = session.adminId === true;
    // 赛事房：只有**最高管理员（owner）**能用游戏内管理员工具；普通 admin 在这一局只能看/打。
    const wantTool = session.admin === true
      && !(room.variant === 'tournament'
        && (session.accountRole !== 'owner' || this.tournamentConfig(true).allowOwnerTools === false));
    // 座位与观战席（含隐身观战）都记管理员身份：踢人判定和「管理员不能被移出」都读这个值。
    const seat0 = room.seatOf(session.playerId) || room.watcherOf(session.playerId);
    if (seat0 && seat0.admin !== wantBadge) seat0.admin = wantBadge;
    if (room.match && room.match.players?.get) {
      const ps = room.match.players.get(session.playerId);
      if (ps && ps.admin !== wantTool) ps.admin = wantTool;
      // 身份门也要同步（维护者 2026-11-05：管理员无视惩罚机制，判定读的是 ps.adminId）
      if (ps && ps.adminId !== wantBadge) ps.adminId = wantBadge;
    } else if (typeof room.match?.setAdmin === 'function') {
      // ★ 2026-11-18（维护者：已兑换验证码却回「没有使用权限」）：宿主房间（规程 / 一期 / 二期 / 插件房）
      //   的 room.match 是 MatchProxy，**没有 players**，上面那段同步会被整段跳过 —— worker 里的
      //   ps.admin 永远停在建局那一刻，兑码后仍然过不了 applyTestCommand 的第一道门（TEST_FORBIDDEN），
      //   而前端 welcome.adminTools 已是 true，面板显示「验码已生效」却点不动。改走这条通知。
      try { room.match.setAdmin(session.playerId, wantTool, wantBadge); } catch { /* 宿主已结束：忽略 */ }
    }
    // a player seat, or a spectator seat (header): both carry `connected` / `name`
    const seat = room.seatOf(session.playerId) || room.watcherOf(session.playerId);
    this.clearGrace(session.playerId);
    // Only a visible change (reconnect, rename, new host) is broadcast; a plain resync (repeated hello on a
    // live socket) answers the requester alone, so hello spam cannot amplify into room-wide traffic.
    let changed = !seat.connected;
    seat.connected = true;
    // ★ 2026-12-22（玩家反馈「比赛房进不去，显示满名额了」）：没有对局时，座位上的 `left` 只可能是
    //   上一次对局 / 重启中断恢复留下的残影（见 join 的接管分支）。人已经回到房间里了，座位就该恢复在座 ——
    //   否则 `activeHumans()` 数不到他（准备 / 开局都说他不在），房间列表的 `filled` 又把他算占位，
    //   别人看到的是一间「满员但没人能进」的房。
    if (!room.match && seat.left && room.seatOf(session.playerId) === seat) {
      seat.left = false;
      seat.leftReason = null;
      changed = true;
    }
    // 回填账号身份：落座时 hello 里可能还没带账号令牌（令牌是异步补发的，比首帧 hello 晚），
    // 而 humanSeat() 只写一次、之后没有任何地方补。座位 accountId 为空会直接破坏
    // 「一个账号只能占一处席位」的判定（accountRoomConflict 靠它比对），
    // 后果是同一账号能一边坐着一边去旁观（实测：新标签页没回到对局，旧标签页变成观战）。
    // 这里在每次重连 / 重复 hello 时补上，属于幂等操作。
    if (session.accountId && String(seat.accountId || '') !== String(session.accountId)) {
      seat.accountId = String(session.accountId);
      changed = true;
    }
    if (session.tag && seat.tag !== session.tag) { seat.tag = session.tag; changed = true; }
    // 称号（2027-01-02）：玩家在称号仓库更换 / 随机轮换后重签令牌并重新握手，座位 / 观战席同步新称号。
    {
      const nextTitle = (session.title && typeof session.title === 'object' && session.title.name) ? session.title : null;
      const curTitle = (seat.title && typeof seat.title === 'object' && seat.title.name) ? seat.title : null;
      const sameTitle = (!nextTitle && !curTitle)
        || (nextTitle && curTitle && nextTitle.id === curTitle.id && nextTitle.name === curTitle.name
          && nextTitle.tone === curTitle.tone && nextTitle.desc === curTitle.desc);
      if (!sameTitle) {
        if (nextTitle) seat.title = nextTitle;
        else delete seat.title;
        changed = true;
      }
    }
    // 有人回来了：卡死对局的回收计时作废（房间重新有活人，sweepOldRooms 不会再碰它）
    if (room.lastHumanLeftAt) room.lastHumanLeftAt = 0;
    // 管理员房主回来了：恢复「永久保留」，管理员房重新不计时
    if (room.adminLeftAt && room.hostId === session.playerId) room.adminLeftAt = 0;
    if (seat.name !== session.name) {
      seat.name = session.name;
      changed = true;
      if (room.match) {
        try { room.match.renamePlayer?.(session.playerId, session.name); } catch { /* 对局里名称同步失败不挡恢复 */ }
      }
    }
    if (!room.hostId) { this.migrateHost(room); changed = true; }
    // 有人回来了：还在打的对局里，其余掉线的人重新进入「AI 代打、等他们回来」的状态
    if (changed && room.match && room.seatOf(session.playerId)) this.refreshMatchWindows(room);
    if (changed) this.broadcastState(room);
    else this.sendState(room, session);
    // 旧 token 里没有当前昵称时，按 accountId 向 matchmaker 再查一次；改名后恢复对局也能换成新名字。
    this.syncSessionAccountName(session).catch(() => {});
    this.resync(session, !resumed);
  }

  /**
   * Validated client message from an identified session. A room whose match runs in a match host handles its
   * messages one at a time, in order (serial; header "Gameplay plugins"): the answer is then a Promise (server/net.js
   * replies when it settles).
   * @param {import('./net.js').Session} session
   * @param {any} msg
   * @returns {{ ok: true } | { error: string, detail?: string } | Promise<{ ok: true } | { error: string, detail?: string }>}
   */
  /** 每 20 秒扫描：超过 TTL 仍未开始对局的房间解散；匹配超过 2 分钟强制开局。 */
  /**
   * 让**还没开局**的赛事房跟随后台「队伍人数」：后台改了人数后，现有房间的座位数也会变，
   * 不用等队长重新建房。缩小时只允许裁掉空位；尾巴上有人就跳过（避免把人挤掉）。
   */
  /** 赛事房进行中对局：按后台开关立即授予 / 收回 owner 的 ps.admin（g.test 权限）。 */
  applyTournamentOwnerTools(room, allow) {
    if (!room || !room.match || typeof room.match.setAdmin !== 'function') return;
    const apply = (s) => {
      if (!s || s.isBot) return;
      const sess = this.registry?.byId?.(s.playerId);
      const admin = allow === true && sess?.admin === true && sess?.accountRole === 'owner';
      try { room.match.setAdmin(s.playerId, admin, sess?.adminId === true); } catch { /* ignore */ }
    };
    for (const s of room.seats) apply(s);
    for (const s of room.spectators) apply(s);
    // 隐身观战（管理员）：不在 seats / spectators 里；漏掉的话后台改开关时它的
    // ps.admin 不会跟着变（虽然发 g.test 前 routeGameNow 还会再同步一次，这里保持一致）。
    for (const s of (Array.isArray(room.hiddenSpectators) ? room.hiddenSpectators : [])) apply(s);
  }

  syncTournamentRooms() {
    // 同一队伍只保留一间赛事房：旧版 / 换节点 / 重启前留下的重复房间在这里收掉（维护者 2026-12-23）。
    try { this.dedupeTournamentTeamRooms(); } catch (e) { this.log?.warn?.('[lobby] tournament dedupe failed', e); }
    // 每 5 秒直接读一次文件：后台保存后最多一个定时周期就能同步，不受 5 秒缓存的时间点影响。
    const cfg = this.tournamentConfig(true);
    const size = cfg.teamSize;
    const matchName = cfg.matchName || '';
    const delayMs = Math.max(0, Math.min(120, cfg.spectatorDelaySec || 0)) * 1000;
    const delayPolicy = cfg.spectatorDelayPolicy === 'round' ? 'round' : 'seconds';
    const sig = JSON.stringify({
      version: cfg.version, difficulty: cfg.difficulty, teamSize: size,
      experimental: cfg.experimental || null, unifiedSeed: cfg.unifiedSeed, seed: cfg.seed,
      bannedBands: cfg.bannedBands || [],
      allowOwnerTools: cfg.allowOwnerTools, matchName,
      spectatorDelaySec: cfg.spectatorDelaySec, spectatorDelayPolicy: delayPolicy, pausePolicy: cfg.pausePolicy,
    });
    const dynSig = JSON.stringify({
      matchName, allowOwnerTools: cfg.allowOwnerTools, unifiedSeed: cfg.unifiedSeed, seed: cfg.seed,
      spectatorDelaySec: cfg.spectatorDelaySec, spectatorDelayPolicy: delayPolicy, pausePolicy: cfg.pausePolicy,
    });
    // 队伍名单（绑定队员 / 队长 / 删除队伍）也要让现有房间立即重发 room.state：
    // 前端「入座」按钮依据逐会话的 tournamentCanSit，而 join 永远读最新名单；
    // 不重发的话，后台把某人加进队伍后，他在观战席上仍看不到「入座」（点了才会被 join 允许）。
    const teamsDoc = this.tournamentTeamsDoc(true) || {};
    const teamsSig = JSON.stringify((Array.isArray(teamsDoc.teams) ? teamsDoc.teams : [])
      .map((t) => [String(t && t.id), String((t && t.captainAccountId) || ''), (Array.isArray(t && t.members) ? t.members : []).map((m) => String(m && m.accountId))]));
    const expEqual = (a, b) => (a == null && b == null) || (!!a && !!b && sameExperimental(a, b));
    // 赛事进行中：只要还有任何一间赛事房在打，规则类字段（版本/难度/人数/实验性/种子/禁用策略）
    // 就不往未开局房同步。否则已开局房保持旧种子、未开局房拿到新种子，同一轮会出现不同随机环境。
    // 展示类字段（名字 / owner 工具 / 观战延迟 / 暂停策略）照常同步。
    const anyLive = [...this.rooms.values()].some((r) => r && !r.disposed && r.variant === 'tournament' && r.match)
      || (this.remoteTournamentLive?.size || 0) > 0;
    for (const room of this.rooms.values()) {
      if (!room || room.disposed || room.variant !== 'tournament') continue;
      if (room._tournamentTeamsSig !== teamsSig) {
        room._tournamentTeamsSig = teamsSig;
        this.broadcastState(room);
      }
      // 开局中的房：只更新纯展示 / 显示设置（比赛名字、owner 工具、种子）；规则类改动等这局结束再应用。
      if (room.match) {
        if (room._tournamentDynSig !== dynSig) {
          room._tournamentDynSig = dynSig;
          // 对局进行中改「允许 owner 管理工具」：立即改 ps.admin，不用等下一局。
          this.applyTournamentOwnerTools(room, cfg.allowOwnerTools !== false);
          // 观战延迟变化：清掉旧队列，从新延迟重新开始。
          if ((Number(room.spectatorDelayMs) || 0) !== delayMs || room.spectatorDelayPolicy !== delayPolicy) {
            room.spectatorDelayMs = delayMs;
            room.spectatorDelayPolicy = delayPolicy;
            this.clearSpectatorQueues(room);
          }
          // 暂停策略变化：立即反映到对局（关闭对应策略时如果正暂停，直接恢复）。
          // 托管对局经 MatchProxy → worker 的 setTournamentPauseVote / setTournamentAutoPause，进程内对局直接调用。
          const pauseVoteOn = cfg.pausePolicy === 'vote' || cfg.pausePolicy === 'disconnect_vote';
          const pauseAutoOn = cfg.pausePolicy === 'disconnect' || cfg.pausePolicy === 'disconnect_vote';
          try { this.callMatch(room, 'setTournamentPauseVote', pauseVoteOn); } catch { /* ignore */ }
          try { this.callMatch(room, 'setTournamentAutoPause', pauseAutoOn); } catch { /* ignore */ }
          this.broadcastState(room);
        }
        continue;
      }
      // 有赛事对局进行中：未开局房只同步展示项，规则项等本批全部结束后再应用。
      if (anyLive) {
        const displaySig = JSON.stringify({
          matchName, allowOwnerTools: cfg.allowOwnerTools,
          spectatorDelaySec: cfg.spectatorDelaySec, spectatorDelayPolicy: delayPolicy, pausePolicy: cfg.pausePolicy,
        });
        let changed = false;
        if ((Number(room.spectatorDelayMs) || 0) !== delayMs || room.spectatorDelayPolicy !== delayPolicy) {
          room.spectatorDelayMs = delayMs;
          room.spectatorDelayPolicy = delayPolicy;
          this.clearSpectatorQueues(room);
          changed = true;
        }
        if (room._tournamentDisplaySig !== displaySig) {
          room._tournamentDisplaySig = displaySig;
          changed = true;
        }
        if (changed) {
          this.roomListCache = null;
          this.broadcastState(room);
        }
        continue;
      }
      if (room._tournamentSig === sig) continue;
      const old = room.seats.length;
      const shrinkBlocked = size < old && room.seats.slice(size).some(Boolean);
      const effectiveSize = shrinkBlocked ? old : size;
      let fieldsChanged = false;
      let resetReady = false;

      // 1) 版本：走正常切版本流程（内容 / 座位设置 / 名片清理 / 广播），再按后台配置补齐难度。
      if (room.version !== cfg.version && this.versionEnabled(cfg.version)
        && this.versionAvailable(cfg.version) && this.offered(cfg.version, room.mode).length) {
        const r = this.applyVersion(room, cfg.version, 'admin');
        if (!(r && r.error)) {
          fieldsChanged = true;
          resetReady = true;
        }
      }
      // 2) 难度（该版本支持才应用；不静默改成别的档）。
      if (room.version === cfg.version && this.offered(room.version, room.mode).includes(cfg.difficulty)
        && room.difficulty !== cfg.difficulty) {
        room.difficulty = cfg.difficulty;
        if (this.laddered(room.version, room.mode)) room.modeId = this.ladderMode(room.version, room.mode, room.difficulty, room.modeId);
        fieldsChanged = true;
        resetReady = true;
      }
      // 3) 实验性选项（统一由 tournamentExperimental 处理依赖与 playerCapacity）。
      const nextExperimental = this.tournamentExperimental(cfg.experimental, effectiveSize);
      if (!expEqual(room.experimental, nextExperimental)) {
        room.experimental = nextExperimental;
        fieldsChanged = true;
        resetReady = true;
      }
      // 4) 队伍人数 / 座位（缩小只裁空位；尾巴有人就保持原人数）。
      if (!shrinkBlocked && (room.capacity !== size || old !== size)) {
        room.capacity = size;
        if (size > old) room.seats.push(...new Array(size - old).fill(null));
        else room.seats.length = size;
        this.dropUnofferedBotBands(room);
        fieldsChanged = true;
        resetReady = true;
        this.log?.info?.(`[lobby] ${room.code} tournament size ${old} → ${size}`);
      } else if (shrinkBlocked && room.capacity !== old) {
        room.capacity = old;
        fieldsChanged = true;
      }
      // 统一随机种子也是房间级快照：开局 / 房间页显示 / 读档都用这一份，不再现读配置。
      const nextUnified = cfg.unifiedSeed === true;
      const nextSeed = nextUnified && cfg.seed != null ? cfg.seed >>> 0 : null;
      if (room.tournamentUnifiedSeed !== nextUnified || (room.tournamentSeed ?? null) !== nextSeed) {
        room.tournamentUnifiedSeed = nextUnified;
        room.tournamentSeed = nextSeed;
        fieldsChanged = true;
      }
      if (room.tournamentRulesHash !== cfg.rulesHash) {
        room.tournamentRulesHash = cfg.rulesHash;
        fieldsChanged = true;
      }
      // 观战延迟是展示/传输设置，不改准备状态；变化时直接更新并广播。
      if ((Number(room.spectatorDelayMs) || 0) !== delayMs || room.spectatorDelayPolicy !== delayPolicy) {
        room.spectatorDelayMs = delayMs;
        room.spectatorDelayPolicy = delayPolicy;
        this.clearSpectatorQueues(room);
      }
      // 禁用策略是规则：变化后现有未开局房一起跟随，并清空准备（保存时已按版本校验过 id）。
      const nextBans = Array.isArray(cfg.bannedBands) ? cfg.bannedBands : [];
      if (JSON.stringify(room.tournamentBannedBands || []) !== JSON.stringify(nextBans)) {
        room.tournamentBannedBands = [...nextBans];
        resetReady = true;
      }

      room._tournamentSig = sig;
      room._tournamentDynSig = dynSig;
      // 规则真正变了才清空准备（改名字 / 允许 owner 工具 / 种子不需要重准备）。
      if (resetReady) for (const s of room.seats) if (s && !s.isBot) s.ready = false;
      this.roomListCache = null;
      this.broadcastState(room);
      if (fieldsChanged) {
        try { this.persistFlush?.('tournament-rules'); } catch { /* ignore */ }
      }
    }
  }

  sweepOldRooms() {
    const now = this.now();
    // 自动解散总开关（shared/data/room-ttl.json 的 enabled，后台/控制台可改）。
    // 关掉时**不因超时解散任何房间**：正在等人、卡死的对局都原样保留，由房主自己解散。
    // 「匹配超时强制开局」不受影响 —— 那不是解散。
    const ttlOff = !roomTtlEnabled();
    for (const room of [...this.rooms.values()]) {
      if (!room || room.disposed) continue;
      // 「永久保留」只在房主（管理员/服主）本人**在线**时才成立。
      // 以前 noExpire 一旦为 true 就无条件跳过所有过期判定，于是管理员断线后再不回来，
      // 房间就永远挂在那里 —— 比普通玩家的卡死房更糟，连 15 分钟 TTL 都不走。
      // 管理员房也要有回收出口：人不在，就按普通房间的规则计时回收。
      const forever = room.noExpire === true && this.adminOwnerOnline(room);
      // 对局进行中的房间：正常情况下不碰它（玩家在打，绝不能因为计时器被解散）。
      // 但必须能回收「卡死的对局」——以前这里直接 `continue`，于是只要 room.match 还在，
      // 房间就永远不会过期。node-19 的 DTTW 就是这样卡了 5 个半小时：
      // 房主 08:20 断线再没回来，对局停在 BAND_DRAFT（liveRound=0）永远推不动，
      // 而 sweepOldRooms 看到 room.match 就跳过，15 分钟 TTL 形同虚设。
      //
      // 判据只有一条：房间里的真人都已经断线（没有在线玩家）。这时对局不可能再推进，
      // 保留它只会占着房间、挡住建房、让后台显示一个假「对局中」。
      // 只要还有任何一个真人连着，就照旧跳过 —— 不影响正常对局。
      // 对局进行中的房间：正常回收由 refreshMatchWindows 负责 ——
      //   还有真人在线 → 掉线队友的窗口拉到 24h（AI 代打）；
      //   全员掉线   → 窗口退回普通重连窗口，从那一刻起算，到期 onExpire 释放座位、对局 'abandoned'。
      // 这里只做**兜底**，而且只兜一种情况：重启后用存档恢复的房间可能**一个 session 都没有**
      // （registry 是内存的），没有任何人能走完重连窗口 —— 那种僵尸房必须由这里回收。
      //
      // ★ 2026-11-02：这条兜底**不受 room-ttl.json 的开关影响**。
      //   以前 `if (forever || ttlOff) continue;` 把对局房的回收一起关掉了，而开关当前就是
      //   enabled:false —— 于是 node-1 上「全员掉线的对局」永远不回收（node-19 的 DTTW 卡 5.5 小时
      //   就是这么来的）。开关的语义是「不因超时解散**等人中**的房间」，不该管僵尸对局。
      if (room.match) {
        if (forever) continue;
        // ★ 2026-11-29：还在读档期（restorePending）的房间不算「没人」—— 见 releaseRestoredRooms
        if (this.roomHoldsRestore(room)) continue;
        if (room.activeHumans().some((s) => s && s.connected)) continue;
        const humans = room.activeHumans();
        // 有 session 还在走重连窗口 → 交给 refreshMatchWindows，这里不抢（它的账算得更准）
        const hasSession = humans.some((s) => this.registry?.byId?.(s.playerId));
        if (hasSession) continue;
        // 没有任何 session：给存档恢复留一个 TTL 的宽限，然后再回收。
        // 注意不能写 `|| now` —— 那样 `now - since` 恒为 0，永远判不到过期（这个坑踩过一次）。
        // 时间戳全缺失时按 0 处理，也就是「很老」，直接回收：真僵尸房没有别的出口。
        const since = Math.max(
          Number(room.lastHumanLeftAt) || 0,
          Number(room.restoredAt) || 0,
          Number(room.createdAt) || 0,
        );
        // ★ 2026-11-09（维护者：「重启以后原本显示保存的房间没有了」）：
        //   「保存中的单人房」（单人 / 单人深潜）不走 15 分钟 TTL —— 它拿的就是 24 小时窗口，
        //   到点由 soloHoldOf 的 until 说话。以前重启后会话被判过期、房间只剩 15 分钟，
        //   14 台节点上的保存房**全部**在这个分支被回收（日志 `对局无任何在线 session 且已过 15 分钟`）。
        //   判据与存档 / 控制台同一个（server/soloHold.js），所以「界面上显示保存中」和
        //   「服务端还留着」永远是同一件事。
        const hold = soloHoldOf(room, (id) => this.registry?.byId?.(id), undefined, now);
        if (hold && now < hold.until) continue;
        if (now - since < (room.ttlMs || roomTtlMs())) continue;
        this.log?.info?.(`[lobby] ${room.code} 对局无任何在线 session 且已过 ${Math.round((room.ttlMs || roomTtlMs()) / 60000)} 分钟，回收僵尸房间`);
        try { this.disposeRoom(room, 'expired'); } catch { /* ignore */ }
        continue;
      }
      if (room.matchmaking) {
        const started = Number(room.matchmakingAt) || now;
        // 人满即开：匹配的目的就是凑齐人，等满员了还让房主再点一次「开始」是多余的。
        // 只有 1 个真人时不这么干（房间里可能有 AI 座位把座位占满，那不算「匹配到了」）。
        const full = room.freeSeat() < 0 && room.activeHumans().length >= 2;
        if (full || now - started >= MATCHMAKING_TIMEOUT_MS) {
          try { this.forceStartMatchmaking(room); } catch (e) { this.log?.warn?.('[lobby] 匹配开局失败 ' + (e && e.message)); }
        }
        continue;
      }
      // ★ 2026-11-30（维护者：「修正会因为更新重启导致玩家保存的单人房间被销毁的问题」
      //   +「我是说深渊回响模式的单人房间24小时的保存」）：
      //   **保存中的单人深潜房不走这条 15 分钟 TTL。**
      //   对局一结束（放弃 / 团灭 / 结算）`onMatchEnd` 就把 `room.match` 置空，于是房间落到这个分支，
      //   而这里只认 `lastMatchEndAt + 15 分钟` —— 24 小时窗口根本没参与判定。
      //   现场：房间 WKMN（玩家「12」，深度 44）对局结束后 78 秒被判空删除，存档一起没了；
      //   Node 重启后更糟（会话全丢，读回来的房 15 分钟内必被扫掉）。
      //
      //   ⚠ 必须放在 `if (forever || ttlOff) continue;` **之前**：
      //     `ttlOff`（data/room-ttl.json 的 enabled:false）关掉的是「普通房间的超时解散」，
      //     而保存中的单人深潜房本来就该活在它自己的 24 小时窗口里 —— 这条判据与开关无关，
      //     否则开关一关这块代码永远不执行，等于没修（第一版就是这么写错的）。
      //     窗口到点（until）之后照旧交给下面的常规判定回收。
      try {
        const hold = this.savedRunHold(room, now);
        if (hold && hold.until > now) {
          // 窗口还没到：保留房间（等玩家回来读档）。只记一次，避免每 20 秒刷屏。
          if (room.heldRunLogged !== true) {
            room.heldRunLogged = true;
            this.log?.info?.(`[lobby] ${room.code} 单人深潜保存在窗口内（${holdLeftText(hold.leftMs)}），保留房间`);
          }
          continue;
        }
        /**
         * ★ 2026-12-01（维护者：「窗口到期就自动收掉保存房」而**不影响其他房间**）：
         *   这是一条只对「保存中的单人深潜房」生效的独立回收规则。
         *
         *   以前窗口一过期，`hold` 变 null 就往下走常规判定 —— 而常规判定受
         *   `data/room-ttl.json` 的 `enabled` 开关管（本服是 `false` = 不自动解散），
         *   于是过期的保存房**永远不会被收**，一直占着座位、界面也一直显示「保存中」。
         *
         *   现在：只要这间房是「单人深潜 + 曾经在保存窗口里」（`hold` 为 null 但
         *   屋主已经很久没回来过），就地回收，**与 ttl 开关无关**，也**不碰任何其他房间**。
         *   判据用 `savingSoloRoom` + 「真的过了 24 小时」，不会误伤正在玩的深潜房
         *   （那种 `savingSoloRoom` 为 false，根本进不到这里）。
         */
        if (!hold && this.savingSoloRoom(room) && this.savedWindowExpired(room, now)) {
          this.log?.info?.(`[lobby] ${room.code} 单人深潜的保存窗口已到期，回收保存房`);
          try { this.disposeRoom(room, 'expired'); } catch { /* ignore */ }
          continue;
        }
        if (hold) room.heldRunLogged = false;
      } catch { /* 判据出错时按原来的 TTL 走 */ }
      if (forever || ttlOff) continue;
      // 普通房间：从建房 / 上一局结束算起。
      // 管理员房（noExpire 但人已离线）：从「管理员离线」算起 —— 他人在的时候房间一直保留，
      // 人一走才开始走 15 分钟倒计时，回来续上。
      const ttl = room.ttlMs || roomTtlMs();
      // 刚恢复的房间至少给满一个 TTL 的宽限：管理员房没存下 adminLeftAt（老存档）时，
      // base 会回退到 createdAt，一个建了半天的房间重启后会被立刻判过期 ——
      // 玩家点「返回同盟」就得到「未找到该同盟密钥对应的房间」。恢复时刻记在 restoredAt。
      const restoredAt = Number(room.restoredAt) || 0;
      if (restoredAt && now - restoredAt < ttl) continue;
      const base = room.noExpire === true
        ? Math.max(Number(room.adminLeftAt) || Number(room.createdAt) || now)
        : Math.max(Number(room.createdAt) || now, Number(room.lastMatchEndAt) || 0);
      if (now - base < ttl) continue;
      this.log?.info?.(`[lobby] ${room.code} expired (${room.noExpire === true ? '管理员离线，' : ''}15 min without a match)`);
      try { this.disposeRoom(room, 'expired'); } catch { /* ignore */ }
    }
  }

  /**
   * 掉线由 AI 接管（参考版 2026-10-14 的规则）：一局**非独立模拟**的对局只要还有一个真人在线，
   * 掉线的人就一直保持可恢复（窗口拉到 solo 那档 24h，实际上没有对局撑得到），
   * 期间他的座位由 AI 代打，人回来再交还。
   *
   * 一旦整局**没有任何真人在线**，每个掉线的人就退回普通的 10 分钟重连窗口，
   * 并且从「现在」重新起算（`matchHeld` 保证只重算一次，之后的调用不会再往后推）。
   * 窗口到期的 session 会被 registry 清掉 → onExpire → 座位释放、对局以 'abandoned' 结束。
   *
   * 这就是「无在线玩家的房间」的正确出口：房间活得和它的玩家能回来一样久，
   * 不需要另一套独立 TTL 去猜（`sweepOldRooms` 现在只当重启后的兜底）。
   *
   * 调用时机：运行中的对局里有人掉线 / 回来 / 永久离开。
   * @param {Room} room
   */
  /**
   * 这间房能不能像「空房」一样在同一个账号建房时直接收掉：**单人深潜 + 还没开过局 + 没人在线**。
   *
   * ★ 2026-12-10（维护者：在「确认本局信息」点「保存并退出」后，再建房报「已有一间正在进行对局的房间」）：
   *   备战阶段 `room.match` 已经建好（开局那一刻就存在），所以 `create()` 里原来那句
   *   `if (prior.match) return fail(...)` 会把玩家永远挡在门外 —— 他既没有恢复入口，也建不了新房。
   *   而备战阶段的房没有回合、没有结算、也没有存档（`diveStarted` 为 false），收掉它不会损失任何东西。
   *
   * 判据刻意很窄：
   *   * `coop + deepecho`（深潜房），且 `diveStarted` 为 false（第一回合还没开始）；
   *   * 最多 1 个真人座位（多人局不替别人做决定）；
   *   * 房间里没有任何**在线**的真人（另一个标签页正在备战时不动它，仍按原样拒绝）。
   * @param {any} room
   * @returns {boolean}
   */
  unstartedSoloRoom(room) {
    if (!room || room.disposed) return false;
    if (room.mode !== 'coop' || room.variant !== 'deepecho') return false;
    if (diveStarted(room)) return false;
    const seats = (Array.isArray(room.seats) ? room.seats : []).filter((s) => s && !s.isBot);
    if (seats.length > 1) return false;
    if (seats.some((s) => !s.left && s.connected === true)) return false;
    return true;
  }

  /**
   * 该会话账号在本节点已经拥有的房间（不含正在被创建的那间）。
   * 「一个账号同时只能有一间房」的判据（维护者 2026-12-02）。座位上的 accountId 由落座时写入；
   * 会话自身的 accountId 也要算 —— 换设备接管后座位上的 accountId 可能还没刷新。
   * @param {{ accountId?: string|null }} session
   * @returns {import('./lobby.js').Room | null}
   */
  oneRoomPerAccount(session) {
    const acc = session && session.accountId;
    if (!acc) return null;
    const mine = (seat) => seat && !seat.isBot && seat.accountId && String(seat.accountId) === String(acc);
    for (const room of this.rooms.values()) {
      if (!room || room.disposed) continue;
      if (room.code === session.roomCode) continue;          // 就是他要重开的那间，交给调用方
      if (room.activeHumans().some(mine)) return room;
    }
    return null;
  }

  refreshMatchWindows(room) {
    if (!room?.match || room.disposed || this.soloLikeRun(room)) return;
    const humans = room.activeHumans();
    const online = humans.some((s) => s && s.connected);
    const now = this.now();
    for (const s of humans) {
      const session = s.connected ? null : this.registry?.byId ? this.registry.byId(s.playerId) : null;
      if (!session || session.connected || session.roomCode !== room.code || session.disconnectedAt == null) continue;
      if (online) {
        session.resumeWindowMs = this.soloResumeWindowMs(room);
        session.matchHeld = true;
      } else if (session.matchHeld) {
        // 从现在重新起算普通窗口 —— 不是把窗口「缩短」（net.js 只认更长的那个），
        // 而是把起点挪到「最后一个人离开」的此刻，避免整局挂到 24h 之后。
        session.resumeWindowMs = now - session.disconnectedAt + this.registry.reconnectWindowMs;
        session.matchHeld = false;
      }
    }
  }

  /**
   * 房间的房主是不是一个**在线**的管理员/服主。「永久保留」（noExpire）只在这种时候生效。
   * 管理员建完房就走、再也不回来时，房间必须能按超时规则回收，否则就是僵尸房。
   * @param {Room} room
   */
  adminOwnerOnline(room) {
    if (!room || !room.hostId) return false;
    const host = room.hostId ? room.seatOf?.(room.hostId) || room.watcherOf?.(room.hostId) : null;
    // 房主座位还在，但人没连着：不算在线
    if (host && host.connected !== true) return false;
    const session = this.registry?.byId ? this.registry.byId(room.hostId) : null;
    // ★ 2026-10-31：只看身份（session.adminId），不看验证码。
    //   这个方法只服务于「管理员房免销毁」（调用点 964 的 forever），
    //   和 room.adminCreated 是同一件事，判据必须一致 —— 否则会出现
    //   「房间被标成管理员房、但仍在倒计时」这种自相矛盾的状态。
    return !!(session && session.adminId === true && session.connected === true);
  }

  /** 匹配队友 2 分钟没凑满：按当前人数直接开局，并通知匹配器移出队列。 */
  forceStartMatchmaking(room) {
    if (!room || room.match) return;
    const humans = room.activeHumans();
    // 2026-11-29：这条解散也走统一判据（读档期间 / 还在保存窗口里的房不收）
    if (!humans.some((s) => s.connected)) { if (!this.hasLiveHuman(room)) this.disposeRoom(room, 'empty'); return; }
    for (const s of humans) {
      s.ready = true;
      if (room.modded) s.content = 'ready';
    }
    room.matchmaking = false;
    room.matchmakingAt = 0;
    room.matchmakingStartedAt = 0;
    notifyPartyLeave(room);
    const host = room.seatOf(room.hostId);
    const hostSession = host && this.registry?.byId ? this.registry.byId(host.playerId) : null;
    const key = hostSession ? hostSession.limitKey : null;
    this.log?.info?.(`[lobby] ${room.code} 匹配超时，按当前 ${humans.length} 人开局`);
    this.startMatch(room, key);
  }

  onMessage(session, msg) {
    // 挂机检测：任何一条来自玩家的消息都算「还在操作」
    session.lastActiveAt = this.now();
    // Transport handshakes/leases belong to the live socket, independently of a plugin match's IPC queue.
    // In particular, an old queued enable must never opt a replacement socket into peer delivery.
    if (msg?.t === 'p2p.enable' || msg?.t === 'p2p.signal' || msg?.t === 'p2p.ready') return this.handleMessage(session, msg);
    const room = this.queuedRoom(session);
    if (!room) return this.handleMessage(session, msg);
    // a queued room.contentReady speaks for the page that sent it: the seat and its generation now — a disconnect in
    // between bumps it, and the page that comes back checks the set again (contentReady)
    const ctx = msg && msg.t === 'room.contentReady' ? { from: this.seatGen(room, session.playerId) } : null;
    return this.serial(room, () => this.handleMessage(session, msg, ctx));
  }

  /** A seat (or spectator seat) of `room` and its content generation (header "Gameplay plugins"), or null. */
  seatGen(room, playerId) {
    const seat = room.seatOf(playerId) || room.spectatorOf(playerId);
    return seat ? { seat, gen: seat.contentGen || 0 } : null;
  }

  /**
   * The room of `session` when its messages go through the room's queue: its match runs in a match host
   * (MatchProxy `hosted`), or something of the room is still pending. Null for every vanilla room.
   * @param {import('./net.js').Session} session
   */
  queuedRoom(session) {
    const room = session.roomCode ? this.rooms.get(session.roomCode) : null;
    return room && !room.disposed && (room.queue.pending > 0 || room.match?.hosted === true) ? room : null;
  }

  /**
   * Run `fn` on the room's queue (header "Gameplay plugins"): at once when nothing of the room is pending — a synchronous
   * answer stays synchronous —, else after everything before it has settled. An answer that is a Promise keeps the room's
   * queue busy until it settles.
   * @template T
   * @param {Room} room @param {() => T} fn
   * @returns {T | Promise<Awaited<T>>}
   */
  serial(room, fn) {
    const q = room.queue;
    if (q.pending === 0) {
      const r = fn();
      if (!r || typeof /** @type {any} */ (r).then !== 'function') return r;
      q.pending++;
      const done = Promise.resolve(r).finally(() => { q.pending--; });
      q.tail = done.then(() => {}, () => {});
      return /** @type {any} */ (done);
    }
    q.pending++;
    const done = q.tail.then(() => fn()).finally(() => { q.pending--; });
    q.tail = done.then(() => {}, () => {});
    return /** @type {any} */ (done);
  }

  /** An event of the room (a disconnect, a resync, an expiry) on its queue: nothing waits for it; a failure is logged. */
  queueEvent(room, fn) {
    let r;
    try { r = this.serial(room, fn); } catch (e) { this.log.error(`[lobby] ${room.code} a room event failed`, e); return; }
    if (r && typeof r.then === 'function') r.then(null, (e) => this.log.error(`[lobby] ${room.code} a room event failed`, e));
  }

  /**
   * One message (onMessage), now. `ctx`: what onMessage noted when it queued the message (a contentReady's seat
   * generation), else null.
   * @param {import('./net.js').Session} session
   * @param {any} msg
   * @param {{ from?: { seat: Seat, gen: number } | null } | null} [ctx]
   */
  handleMessage(session, msg, ctx = null) {
    switch (msg.t) {
      case 'room.create': return this.create(session, msg);
      case 'room.join': return this.join(session, msg);
      case 'room.leave': return this.leave(session);
      case 'account.resume': return this.resumeAccount(session);
      case 'room.ready': return this.ready(session, msg);
      case 'room.setDifficulty': return this.setDifficulty(session, msg);
      case 'room.setListed': return this.setListed(session, msg);
case 'room.list': return this.roomList(msg, session);
      case 'room.setExperimental': return this.setExperimental(session, msg);
      case 'room.setAiPicksLast': return this.setAiPicksLast(session, msg);
      case 'room.setBotBand': return this.setBotBand(session, msg);
      case 'room.setSoloUnlimited': return this.setSoloUnlimited(session, msg);
      case 'room.setAiTakeover': return this.setAiTakeover(session, msg);
      case 'room.aiRequest':
      case 'room.aiVote': return aiTakeover(this, session, msg);
      case 'room.addBot': return this.addBot(session);
      case 'room.removeBot': return this.removeBot(session, msg);
      case 'room.kick': return this.kick(session, msg);
      case 'room.matchmaking': return this.matchmaking(session, msg);
    case 'room.quickMatch': return this.quickMatch(session, msg);
    case 'room.quickState': return this.quickState(session, msg);
    case 'room.quickLeave': return this.quickLeave(session, msg);
      case 'room.start': return this.start(session);
      case 'room.rerollSetup': return this.rerollSetup(session, msg);
      case 'room.cancelReroll': return this.rerollSetup(session, msg, true);
      case 'room.loadout': return this.loadout(session, msg);
      case 'room.ownership': return this.ownership(session, msg);
      case 'room.diy': return this.diy(session, msg);
      case 'room.skins': return this.skins(session, msg);
      case 'room.card': return this.card(session, msg);
      case 'room.spectate': return this.spectate(session, msg);
      case 'room.removeSpectator': return this.removeSpectator(session, msg);
      case 'room.setPlugins': return this.setPlugins(session, msg);
      case 'plugins.preview': return this.previewPlugins(session, msg);
      case 'room.setMode': return this.setMode(session, msg);
      case 'room.contentReady': return this.contentReady(session, msg, ctx);
      case 'room.consent': return this.consent(session,msg);
      case 'room.proposeVersion': return this.proposeVersion(session, msg);
      case 'room.versionVote': return this.versionVote(session, msg);
      case 'room.cancelVersionVote': return this.cancelVersionVote(session, msg);
      // A client that missed a state-delta frame asks for a full one (shared/stateDelta.js StateReceiver; server/net.js
      // throttles it like the other resend-heavy intents). This is the same heavy resync a repeated hello runs, so it
      // draws from the same per-session budget: the match resends its full state, or the lobby its room state.
      case 'state.resync': return this.resync(session, true) ?? { ok: true };
      case 'p2p.enable': {
        this.peerRelay.enable(session, msg.enabled);
        const room = this.roomOf(session);
        if (room) this.peerRelay.sync(room, [...this.memberSessions(room)], session);
        else sendSession(session, { t: 'p2p.config', enabled: false });
        return OK;
      }
      case 'p2p.signal':
      case 'p2p.ready': {
        const room = this.roomOf(session);
        if (!room) return fail(ERR.NOT_IN_ROOM);
        this.peerRelay.sync(room, [...this.memberSessions(room)]);
        return msg.t === 'p2p.signal' ? this.peerRelay.signal(room, session, msg) : this.peerRelay.ready(room, session, msg);
      }
      default:
        if (typeof msg.t === 'string' && msg.t.startsWith('g.')) return this.routeGameNow(session, msg);
        return fail(ERR.BAD_MSG, `unhandled type ${String(msg.t).slice(0, 32)}`);
    }
  }

  /** The session's socket closed. @param {import('./net.js').Session} session */
  onDisconnect(session) {
    this.peerRelay.disconnect(session);
    this.clearResync(session.playerId); // the next resume resyncs immediately
    const room = this.roomOf(session);
    this.clearSpectatorQueue(room, session.playerId);
    // a solo run may be resumed within singleReconnectTime (24 h); everything else keeps the registry's window
    // （维护者 2026-11-07：单人深潜也算 —— 深潜房是 mode:'coop' + variant:'deepecho'，见 soloLikeRun）
    session.resumeWindowMs = this.soloLikeRun(room) ? this.soloResumeWindowMs(room) : null;
    if (!room) return;
    const player = room.seatOf(session.playerId);
    // roomOf() 认三种身份：座位、普通观战、隐身观战（hiddenSpectators）。这里必须同样认全，
    // 否则隐身观战者的 socket 一断，seat 就是 null，下面 seat.connected = false 直接抛
    // TypeError（[net] onDisconnect crashed）。后果不是「少记一个字段」：net.js 里
    // session.connected 已经置 false 了，而 onDisconnect 余下的 startGrace / broadcastState /
    // lastHumanLeftAt 全部没跑 —— 房间状态和真实情况脱节，刷新后回不到自己的座位。
    // 线上 2026-10-26 ~ 10-30 共 12 个节点 31 次（日志 `onDisconnect crashed`）。
    const seat = player || room.watcherOf(session.playerId);
    if (!seat) return; // 已不在这个房间（被踢/已移除），没有任何要标记的席位
    seat.connected = false;
    // the page may come back as a new one (a reload): it loads and checks the room's content again (header "Gameplay
    // plugins") — and a room.contentReady of the page that went, still on the room's queue, no longer counts (seatGen)
    if (room.needsContent) seat.content = null;
    seat.contentGen = (seat.contentGen || 0) + 1;
    // a voter's socket dropped: the version vote is void (header "Official versions")
    if (player && room.versionVote?.voters.includes(session.playerId)) this.voidVersionVote(room, 'members');
    // 记下「最后一个真人断线」的时刻：sweepOldRooms 用它来回收
    //  —— 卡死的对局房间（对局推不动，onMatchEnd 永远不来）
    //  —— 管理员房（noExpire，人在时永久保留，人走了才开始计时）
    if (!room.activeHumans().some((s) => s && s.connected)) room.lastHumanLeftAt = this.now();
    // 管理员房主本人离线：从这一刻起让房间走普通超时规则（人回来会清零）
    if (room.noExpire === true && room.hostId === session.playerId) room.adminLeftAt = this.now();
    // a spectator's seat is kept like a player's (nothing to tell the match: it plays no field)
    if (room.match) {
      if (player) {
        // a match in a match host hears it in order with the room's messages (header "Gameplay plugins") — not at
        // all when the player is back by then (the resync after the reconnect tells it onReconnect)
        if (this.queuedRoom(session)) this.queueEvent(room, () => { if (!session.connected) this.callMatch(room, 'onDisconnect', session.playerId); });
        else this.callMatch(room, 'onDisconnect', session.playerId);
      }
      // 还在打的对局：只要还有一个真人在线，掉线的人的恢复窗口就拉到 24h（AI 代打等它回来）；
      // 全员掉线则退回普通窗口，从这里开始计时，最终让这局以 'abandoned' 结束。
      this.refreshMatchWindows(room);
    } else this.startGrace(room, seat);
    this.broadcastState(room);
  }

  /** The session's reconnect window elapsed (already removed from the registry). */
  onExpire(session) {
    session.notice = null;
    session.pendingResult = null;
    this.clearResync(session.playerId);
    const code = session.roomCode;
    const room = code ? this.rooms.get(code) : null;
    // in order with the room's messages when its match runs in a match host (header "Gameplay plugins")
    if (room && this.queuedRoom(session)) {
      this.queueEvent(room, () => { if (session.roomCode === code) session.roomCode = null; this.removeMember(room, session.playerId, { reason: 'expired' }); });
      return;
    }
    session.roomCode = null;
    if (room) this.removeMember(room, session.playerId, { reason: 'expired' });
  }

  /**
   * Dispose every room (notifying members with room.closed) — used on server shutdown.
   * @param {string} [reason]
   */
  shutdown(reason = 'shutdown') {
    this.offStale?.();
    this.offContentStale?.();
    this.offStale = null;
    this.offContentStale = null;
    if (this.idleTimer) { clearInterval(this.idleTimer); this.idleTimer = null; }
    if (this.roomTimer) { clearInterval(this.roomTimer); this.roomTimer = null; }
    if (this.tournamentTimer) { clearInterval(this.tournamentTimer); this.tournamentTimer = null; }
    for (const room of [...this.rooms.values()]) this.disposeRoom(room, reason);
    for (const t of this.graceTimers.values()) clearTimeout(t);
    this.graceTimers.clear();
    for (const t of this.resyncTimers.values()) clearTimeout(t);
    this.resyncTimers.clear();
    this.peerRelay.dispose();
  }

  // ---------------------------------------------------------------------------------------------------
  // 挂机踢人（**已停用按时间那条**，见 LOBBY_DEFAULTS.idleKickMs 的注释）
  // ---------------------------------------------------------------------------------------------------

  /**
   * 【已停用】按时间判定的挂机踢人。
   *
   * ★★ 2026-10-31 维护者最终决定：**只要「操作挂机检测」，不要「时间挂机检测」。**
   *   这个方法如果被调用，现在直接返回 —— 不会踢任何人。
   *
   *   为什么停用：它会按「多久没发消息」踢人，而房间等待阶段挂机是正常行为
   *   （等朋友、去趟厕所、切出去看攻略），没有任何人因此受损。
   *   维护者实测被踢过一次之后明确要求取消。
   *
   *   **仍然生效的消极判定**在 `server/match/match/intents.js` 的 `_trackActivity`：
   *   对局中连续 2 回合「只花钱不部署」或「什么都不做」→ 踢出，
   *   且要求 ≥2 个真人（单人局不判定）。它走 `MatchIntents.onIdleKick`
   *   → `lobby.kickIdle(...)`，是完全独立的一条路径，不受这里影响。
   *
   *   要恢复：把 idleKickMs 设成正数、恢复构造函数里的 idleTimer，并去掉下面的 return。
   * @returns {void}
   */
  sweepIdle() {
    return;   // ← 已停用（见上）
    /* 原来的实现保留在下面，供将来恢复时参考：
    const idleMs = this.opts.idleKickMs;
    if (!idleMs || idleMs <= 0) return;
    const now = this.now();
    for (const room of [...this.rooms.values()]) {
      if (room.disposed) continue;
      if (!room.match) continue;
      for (const seat of room.seats) {
        if (!seat || seat.isBot || seat.left) continue;
        if (seat.ready) continue;
        const session = this.registry.byId(seat.playerId);
        if (!session || !session.connected) continue;
        const last = session.lastActiveAt || now;
        if (now - last < idleMs) continue;
        this.kickIdle(room, seat.playerId, session);
      }
    }
    */
  }

  /**
   * 把一个挂机的真人移出房间：先提示，再按「被移出」关房；断线中的玩家等回来时看到提示。
   *
   * ★ 2026-10-31：这个函数现在有两个调用方 ——
   *   · sweepIdle（房间等待中，超过 idleKickMs 没有任何操作）
   *   · MatchIntents 的 onIdleKick（对局中，连续 2 回合消极游戏）
   *   第二种情况下 session 可能已经断了（AI 托管中），所以这里必须容错：
   *   session 为空时照样把人从房间里摘掉，只是没法给他发提示。
   */
  kickIdle(room, playerId, session, { reason = 'idle' } = {}) {
    // 管理员不受任何「移出房间」惩罚（挂机 / 投票 / 消极游戏），2026-12-12 维护者要求。
    if (this.isAdminMember(room, playerId)) {
      this.log?.info?.(`[lobby] ${room.code} admin ${playerId} immune to kickIdle (${reason})`);
      return;
    }
    const replay = this.replayFor ? this.replayFor(room, playerId) : null;
    // ★ 2026-10-31 维护者要求：**被踢出的人不能自己加回来**。
    //   在房间上留一条「踢出记录」（按账号，不按 playerId —— 重连会换 playerId），
    //   join() 会认它并回 IDLE_KICKED。记录跟房间走：房间解散 / 这一局结束就自然没了，
    //   不需要额外的过期逻辑，也避免「被踢一次、以后永远进不了这个房」。
    try {
      const acct = (session && session.accountId) || null;
      if (!room.idleKicked) room.idleKicked = new Map();      // accountId → 记录
      if (acct) {
        room.idleKicked.set(String(acct), {
          at: this.now(),
          name: (session && session.name) || null,
          reason,
        });
      }
    } catch { /* 记录失败不影响踢人本身 */ }
    // 对局中被判定消极游戏时，先把人从对局里摘出来（等对局继续，但他不再参与）
    // ★ 2026-11-29：kickIdle 有两个来源 —— sweepIdle/onIdleKick 传 reason='idle'（房间里久未操作），
    //   platform.js 的 _removeIdle 传 'afk'（挂机判定）或 'kicked'（投票移出）。座位上的离场原因要照实留。
    this.removeMember(room, playerId, { reason: reason === 'kicked' ? 'kicked' : 'afk' });
    if (session) {
      if (session.roomCode === room.code) session.roomCode = null;
      session.lastActiveAt = this.now();
    }
    const text = reason === 'idle' && room.match
      ? msg('检测到消极游戏，你已被移出同盟')
      : msg('长时间未操作，你已被自动移出同盟');
    if (session && session.connected) {
      sendSession(session, { t: 'm.toast', kind: 'warn', text });
      sendSession(session, { t: 'room.closed', reason: 'kicked' });
    } else if (session) {
      session.notice = 'kicked';
      session.pendingResult = replay;
    }
    this.log.info(`[lobby] ${room.code} ${(session && session.name) || playerId} removed (${reason})`);
  }
  // ---------------------------------------------------------------------------------------------------
  // room.* handlers
  // ---------------------------------------------------------------------------------------------------

  /** 队伍名单来源：生产读 content/tournament-teams.json；测试/嵌入可设 tournamentTeamsProvider。 */
  tournamentTeamsDoc(fresh = false) {
    try { if (typeof this.tournamentTeamsProvider === 'function') return this.tournamentTeamsProvider(); } catch { /* fall through */ }
    return tournamentTeams(fresh);
  }

  /** 赛事队伍（按 id）。名单不可用 / 关闭时返回 null。 `fresh`：入座 / 建房等关键时刻绕过 5 秒缓存。 */
  tournamentTeamById(id, fresh = false) {
    if (id == null) return null;
    const st = this.tournamentTeamsDoc(fresh);
    if (!st || !st.enabled) return null;
    return (st.teams || []).find((t) => t && String(t.id) === String(id)) || null;
  }

  /** 该账号是队长的队伍（不是队长返回 null）。 */
  tournamentCaptainTeam(accountId, fresh = false) {
    if (accountId == null) return null;
    const st = this.tournamentTeamsDoc(fresh);
    if (!st || !st.enabled) return null;
    const acc = String(accountId);
    return (st.teams || []).find((t) => t && String(t.captainAccountId) === acc) || null;
  }

  /** 这个会话能不能建赛事房 / 是不是队长（welcome 用）。 */
  tournamentCaptainOf(session) {
    return !!this.tournamentCaptainTeam(session && session.accountId);
  }

  /**
   * 本节点上该队伍现存的赛事房（多间时挑最该保留的一间：对局中 > 真人数多 > 新建的）。
   * 维护者 2026-12-23：后台看到「1 个队伍有 4 个赛事房」——队长换节点 / 掉线重开时旧房可能还在。
   */
  tournamentTeamRoom(teamId) {
    if (teamId == null || teamId === '') return null;
    let best = null;
    for (const room of this.rooms.values()) {
      if (!room || room.disposed || room.variant !== 'tournament') continue;
      if (String(room.tournamentTeamId || '') !== String(teamId)) continue;
      if (!best) { best = room; continue; }
      if (!!room.match !== !!best.match) { if (room.match) best = room; continue; }
      const humans = room.activeHumans().length;
      const bestHumans = best.activeHumans().length;
      if (humans !== bestHumans) { if (humans > bestHumans) best = room; continue; }
      if ((Number(room.createdAt) || 0) > (Number(best.createdAt) || 0)) best = room;
    }
    return best;
  }

  /**
   * 同一队伍只保留一间赛事房。对局中的房绝不动；多间都在打只记日志。
   * 其余按「真人数多 → 新」保留，收掉空壳 / 旧房（玩家会回到大厅，可从「赛事大厅」进保留的那间）。
   */
  dedupeTournamentTeamRooms() {
    const byTeam = new Map();
    for (const room of this.rooms.values()) {
      if (!room || room.disposed || room.variant !== 'tournament' || room.tournamentTeamId == null) continue;
      const key = String(room.tournamentTeamId);
      const list = byTeam.get(key);
      if (list) list.push(room); else byTeam.set(key, [room]);
    }
    for (const [teamId, list] of byTeam) {
      if (list.length < 2) continue;
      const live = list.filter((r) => !!r.match);
      if (live.length > 1) {
        this.log?.warn?.(`[lobby] team ${teamId} has ${live.length} live tournament rooms; left untouched`);
        continue;
      }
      const keep = live[0] || list.slice().sort((a, b) =>
        (b.activeHumans().length - a.activeHumans().length)
        || ((Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)))[0];
      for (const room of list) {
        if (room === keep || room.match) continue;
        this.log?.info?.(`[lobby] ${room.code} duplicate tournament room of team ${teamId} removed (kept ${keep.code})`);
        try { this.disposeRoom(room, 'duplicate-team'); } catch { /* ignore */ }
      }
    }
  }

  /**
   * 最高管理员（账号角色 owner）无视队伍绑定：可以坐进任何赛事队伍的房间。
   * 普通 admin 仍按队伍名单判断。
   * @param {{ adminId?: boolean, accountRole?: string|null }|null} session
   */
  isTournamentOwner(session) {
    return !!(session && session.adminId === true && session.accountRole === 'owner');
  }

  /**
   * 这个会话能不能在这间**赛事房**入座（座位规则与 `join` 完全同一条）：
   *   · 最高管理员（owner）：无视队伍名单，任何赛事房都能入座；
   *   · 有队伍：按当前队伍名单（accountId）判断；
   *   · 无队伍（owner 测试房）：登录玩家即可。
   * `room.state` 用它给观看者下发 `tournamentCanSit`，前端据此决定显示「入座」还是「仅本队可入座」。
   * @param {Room|null} room @param {{ accountId?: string|null }|null} session
   * @returns {boolean}
   */
  tournamentCanSit(room, session, fresh = false) {
    if (!room || room.variant !== 'tournament') return true;
    if (this.isTournamentOwner(session)) return true;
    const team = this.tournamentTeamById(room.tournamentTeamId, fresh);
    const acc = session && session.accountId != null ? String(session.accountId) : '';
    if (team) return !!acc && Array.isArray(team.members) && team.members.some((m) => m && String(m.accountId) === acc);
    return !!acc;
  }

  /**
   * 这个账号是不是正在打一场赛事对局（本节点或别的节点）？返回赛事房号，否则 null。
   * 「正在打」= `room.variant === 'tournament'` 且 `room.match` 存在；座位即使 `seat.left`
   * （玩家退出了对局界面）也还算 —— 否则退出的人可以换个标签页去观战对手的比赛。
   * 对局结束后 `room.match` 置空，账号就不再算「比赛中」，自然可以观战。
   * 跨节点信息来自房间上报（见 /api/rooms/report 的 `tournamentLive`）。
   * @param {string | number | null | undefined} accountId
   * @returns {string | null}
   */
  tournamentLiveRoomOf(accountId) {
    const id = accountId == null ? '' : String(accountId);
    if (!id) return null;
    for (const room of this.rooms.values()) {
      if (!room || room.disposed || room.variant !== 'tournament' || !room.match) continue;
      const inRoom = (room.seats || []).some((s) => {
        if (!s || s.isBot) return false;
        if (s.accountId && String(s.accountId) === id) return true;
        const sess = this.registry?.byId?.(s.playerId);
        return !!(sess && sess.accountId && String(sess.accountId) === id);
      });
      if (inRoom) return room.code;
    }
    return this.remoteTournamentLive?.get(id) || null;
  }

  /** 本节点正在跑的赛事对局占用的座位数（不含 exclude 自己）。 */
  tournamentNodeSeatLoad(exclude = null) {
    let used = 0;
    for (const room of this.rooms.values()) {
      if (!room || room === exclude || room.disposed || room.variant !== 'tournament' || !room.match) continue;
      used += Number(room.capacity) || (Array.isArray(room.seats) ? room.seats.length : 0);
    }
    return used;
  }

  /** 是否还有任何赛事对局在进行（本节点或跨节点）。用于冻结规则 / 阻止中途新建赛事房。 */
  hasLiveTournamentRoom() {
    for (const room of this.rooms.values()) {
      if (room && !room.disposed && room.variant === 'tournament' && room.match) return true;
    }
    return (this.remoteTournamentLive?.size || 0) > 0;
  }

  /** 赛事统一规则（版本 / 难度 / 队伍人数 / 实验性选项），由管理后台 `content/tournament-teams.json` 设置。 */
  tournamentConfig(fresh = false) {
    const st = this.tournamentTeamsDoc(fresh);
    const size = Number(st && st.teamSize);
    const out = {
      version: st && typeof st.version === 'string' && st.version ? st.version : TOURNAMENT_VERSION,
      difficulty: st && DIFFICULTIES.includes(st.difficulty) ? st.difficulty : TOURNAMENT_DIFFICULTY,
      matchName: st && typeof st.matchName === 'string' ? st.matchName.trim().slice(0, 60) : '',
      spectatorDelaySec: (() => {
        const n = Math.round(Number(st && st.spectatorDelaySec));
        return Number.isInteger(n) && n >= 0 && n <= 120 ? n : 0;
      })(),
      pausePolicy: normTournamentPausePolicy(st && st.pausePolicy),
      spectatorDelayPolicy: st && st.spectatorDelayPolicy === 'round' ? 'round' : 'seconds',
      teamSize: Number.isInteger(size) && size >= 1 && size <= 20 ? size : TOURNAMENT_TEAM_SIZE,
      experimental: st && st.experimental && typeof st.experimental === 'object' && !Array.isArray(st.experimental)
        && Object.keys(st.experimental).length ? { ...st.experimental } : null,
      unifiedSeed: !!(st && st.unifiedSeed === true),
      seed: (() => {
        const n = Number(st && st.seed);
        return Number.isInteger(n) && n >= 0 && n <= 0xFFFFFFFF ? n : null;
      })(),
      bannedBands: Array.isArray(st && st.bannedBands)
        ? st.bannedBands.filter((id) => typeof id === 'string' && id).slice(0, 200) : [],
      allowOwnerTools: !(st && st.allowOwnerTools === false),
      rosterLocked: !!(st && st.rosterLocked === true),
    };
    out.rulesHash = tournamentRulesHash(out);
    return out;
  }

  /**
   * 后台赛事实验性配置 → 房间 experimental（统一在这里算，create 和「后台改配置」共用）。
   * 规则关系与房间实验性面板一致：多人策略只在人数 > 4 时存在；鸭爵叠加还要求允许重复且未禁用鸭爵；
   * 赛事没有 AI，所以 AI 联防置后永远丢弃；作弊控制台永远不允许。
   */
  tournamentExperimental(raw, size) {
    const multi = size > 4;
    if (!raw) {
      return multi ? experimentalOptions({ revivalEnabled: false, disableSharedPool: false, playerCapacity: size }) : null;
    }
    const rest = { ...raw };
    delete rest.playerCapacity;
    delete rest.cheatConsole;
    delete rest.poolPlan;
    delete rest.uniteHumansFirst;
    if (!multi) {
      delete rest.disableDuckLord;
      delete rest.allowRepeat;
      delete rest.stackDuckLord;
    }
    if (rest.disableDuckLord === true) delete rest.stackDuckLord;
    const input = {
      revivalEnabled: rest.revivalEnabled === true,
      disableSharedPool: rest.disableSharedPool === true,
      ...rest,
      ...(size >= 4 ? { playerCapacity: size } : {}),
    };
    if (!isExperimental(input)) return null;
    return experimentalOptions(input);
  }

  create(session, { mode, difficulty: asked, test, version: askedVersion, soloUnlimited, variant: askedVariant, echo: askedEcho, experimental = null, modeId: askedMode, discardSaved = false, plugins } = {}) {
    // 5–20 人实验房：只接受合法选项；独立模拟始终只有 1 个座位。
    if (experimental != null && !isExperimental(experimental)) return fail(ERR.BAD_MSG, 'invalid experimental options');
    if (mode === 'solo') experimental = null;
    // 后台维护开关：关闭「创建房间」时，同盟房与独立模拟一律拒绝（页面侧按钮同时置灰并给出提示）。
    // 管理员/服主无视维护开关，便于维护期间自测；服务端仍是最终判据。
    // ★ 2026-10-31：只看身份（adminId），不要求兑换验证码 —— 这是身份待遇，不是「改数据」。
    if (session.adminId !== true && !maintenanceGate().create) return fail(ERR.CREATE_DISABLED);
    // 本服：游客不能建房，先给出明确原因，避免只拿到 BAD_MSG。
    // 测试专用：`SP_GATE_IGNORE=1`（只在本机测试里设置，生产 ecosystem 从不设置）同时放开游客限制，
    // 因为上游的 test/lobby.test.js 直接用游客连接建房；否则整套平台测试都会在这一步失败。
    // 只放开**已经 hello 的**会话：hello 之前发来的 room.create 仍然按协议拒绝（test/lobby.test.js 的 BAD_MSG 用例）。
    const testGuest = process.env.SP_GATE_IGNORE === '1' && !!session.playerId;
    if ((session.guest || !session.accountId) && !testGuest) {
      return fail(ERR.BAD_MSG, mode === 'solo'
        ? msg('游客不能开始独立模拟，请先登录')
        : msg('游客不能创建同盟模拟房间，请先登录'));
    }
    // ★ 2026-12-03（维护者：「确保重启后的保存房间不会被误删或者其他方式销毁」）：
    //   **必须排在最前面**，早于 `oneRoomPerAccount`（它会直接 disposeRoom(prior,'replaced')）、
    //   也早于 `accountRoomConflict` / `dropStaleAccountSeats`（它们会清掉 `left:false, connected:false`
    //   的同账号座位）。这三处都是「建房顺手把旧房收掉」，等走到下面那个原来的守卫位置时，
    //   存档房早已连同座位和检查点一起没了 —— 重启后重连回来、座位是 `left:false, connected:false`，
    //   `oneRoomPerAccount` 的 activeHumans() 正好看见它，于是静默删除，玩家只看到「返回房间」不见了。
    //
    //   语义与下面那段完全一致：有存档就先拒绝（detail = `saved-run:<房号>:<剩余分钟>`，
    //   客户端据此弹「返回存档 / 放弃并新建」），只有 `discardSaved:true` 才放行。
    if (!discardSaved) {
      const saved = this.savedSoloRoomOf(session);
      if (saved) {
        const minutes = Math.max(0, Math.ceil(Number(saved.hold.leftMs) / 60000) || 0);
        return fail(ERR.ROOM_STARTED, `saved-run:${saved.room.code}:${minutes}`);
      }
    } else {
      // 玩家选择「放弃存档，直接新建」：把那间保存房当场按 abandoned 收掉，
      // 不能让它在后台又留 24 小时（否则同一账号会同时挂着两间房）。
      const saved = this.savedSoloRoomOf(session);
      if (saved) {
        // ★ 必须**先**把座位标成玩家主动放弃，再回收（顺序不能反：disposeRoom 会把 room 清空）。
        //   墓碑回填（persister.restore 的自动救援）靠 `seatAbandoned` 排除「玩家已放弃」的房间；
        //   只写 `disposeRoom` 而不标 leftReason 的话，那张墓碑看起来仍像「还在窗口里」，
        //   重启时会被自动救回来 —— 玩家刚点的「放弃并新建」等于没生效。
        try {
          for (const seat of saved.room.seats || []) {
            if (!seat || seat.isBot || seat.left) continue;
            seat.left = true;
            seat.leftReason = 'left';
            seat.connected = false;
          }
        } catch { /* 标不上也要继续收房 */ }
        try {
          if (saved.room.match) this.callMatch(saved.room, 'finish', { victory: false, reason: 'abandoned' });
        } catch { /* 结算失败不阻塞建房 */ }
        try { this.disposeRoom(saved.room, 'expired'); } catch { /* ignore */ }
        this.log?.info?.(`[lobby] ${saved.room.code} 玩家在建房时明确放弃了保存中的单人深潜`);
      }
    }
    // ★ 2026-12-02（玩家实测「同一账号同时开两间房」）：一个账号同一时间只能有一间房。
    //   本节点强制：已有房 → 没有对局就直接收掉（disposeRoom），有对局则拒绝（不能把别人正在打的局拆了）。
    //   跨节点的兜底在匹配器侧，下一步补。
    //   ⚠ 存档守卫已经在上面，所以这里收掉的 prior 一定不是「保存中的单人深潜房」。
    const prior = this.oneRoomPerAccount(session);
    if (prior) {
      // ★ 2026-12-10：备战阶段（还没开第一回合）的单人深潜房没有存档可丢，直接收掉。
      //   见 unstartedSoloRoom：多人 / 有人在线的房仍然按原样拒绝。
      if (prior.match && !this.unstartedSoloRoom(prior)) return fail(ERR.BAD_MSG, msg('你已有一间正在进行对局的房间，请先结束或离开它'));
      try { this.disposeRoom(prior, 'replaced'); } catch { /* ignore */ }
    }
    // 跨节点（2026-12-02）：本节点没有，但该账号在**别的节点**上可能还有一间。
    // remoteOwners 由每 10 秒的上报顺带刷新（匹配器在响应里回「其他节点上各账号占用的房号」），
    // 所以这里是同步查表、零延迟，不会拖慢建房。
    const elsewhere = this.remoteOwners && this.remoteOwners.get(session.accountId);
    if (elsewhere) {
      return fail(ERR.BAD_MSG, msg('你已在另一个房间上有一间房（{code}），请先离开或结束它', { code: elsewhere }));
    }
    // 「深渊回响」（DESIGN-ABYSS.md）：**对所有玩家开放**（维护者 2026-11-07 取消测试名单 / 管理员限制）。
    // 以前这里有一道 `session.adminId / echoTester` 的门禁，连同管理后台的「深渊回响测试权限」一起删掉了。
    // 赛事房（2026-12-21）：独立 variant，管理员在后台绑定队长；只有队长能建，固定 4 人 / 第三期下半 / 终极。
    const isTournament = askedVariant === 'tournament';
    const variant = isTournament ? 'tournament' : (askedVariant === 'deepecho' ? 'deepecho' : null);
    let tournamentTeam = null;
    let tournamentSize = TOURNAMENT_TEAM_SIZE;
    let tournamentSpectatorDelayMs = 0;
    let tournamentSpectatorDelayPolicy = 'seconds';
    let tournamentBannedBands = [];
    let tournamentUnifiedSeed = false;
    let tournamentSeed = null;
    let tournamentHash = '';
    if (isTournament) {
      // 最高管理员（owner）无视队长绑定：即使没被绑成队长，也能开一间赛事测试房。
      const isOwner = session.adminId === true && session.accountRole === 'owner';
      if (session.adminId !== true && !maintenanceGate().tournament) return fail(ERR.BAD_MSG, msg('赛事暂未开放'));
      if (!session.accountId) return fail(ERR.BAD_MSG, msg('请先登录账号再创建赛事房'));
      const team = this.tournamentCaptainTeam(session.accountId, true);
      if (!team && !isOwner) return fail(ERR.BAD_MSG, msg('你还没有被绑定为赛事队长'));
      if (team && (!Array.isArray(team.members) || !team.members.some((m) => m && String(m.accountId) === String(session.accountId)))) {
        return fail(ERR.BAD_MSG, msg('队伍名单里没有你'));
      }
      // 规则冻结：本轮已有赛事对局在进行时，不允许中途新建赛事房（否则会用新规则/新种子）。
      if (!isOwner && this.hasLiveTournamentRoom()) {
        return fail(ERR.BAD_MSG, msg('本轮赛事对局进行中，暂不能新建赛事房；等本批全部结束后再建'));
      }
      tournamentTeam = team || null;
      // ★ 2026-12-23（维护者：后台看到「1 个队伍有 4 个赛事房」）：
      //   一支队伍只能有一间赛事房。队长换节点 / 掉线后重开时旧房可能还在（座位只是 connected=false），
      //   原来没有队伍级判据，于是同一个队伍可以开出多间，后台列表出现 4 个同名房间、队员也被分散。
      //   已有房间：房间还在等人 / 有真人 → 拒绝新建，让玩家从「赛事大厅」进那一间；只是空壳 → 收掉再建。
      if (tournamentTeam) {
        const existing = this.tournamentTeamRoom(tournamentTeam.id);
        if (existing) {
          if (!existing.match && existing.activeHumans().length === 0) {
            try { this.disposeRoom(existing, 'replaced'); } catch { /* ignore */ }
          } else {
            return fail(ERR.BAD_MSG, msg('本队已有赛事房 {code}：请从大厅「赛事大厅」进入；管理员结束旧房后才能新建', { code: existing.code }));
          }
        }
      }
      // 统一规则：队伍人数（1–20）人 coop；版本 / 难度 / 实验性选项都由管理员在后台统一设置。
      // 建房直接读最新文件：管理员保存后队长立刻建房也不会拿到 5 秒缓存里的旧配置。
      const cfg = this.tournamentConfig(true);
      mode = 'coop';
      asked = cfg.difficulty;
      askedVersion = cfg.version;
      tournamentSize = cfg.teamSize;
      tournamentSpectatorDelayMs = Math.max(0, Math.min(120, cfg.spectatorDelaySec || 0)) * 1000;
      tournamentSpectatorDelayPolicy = cfg.spectatorDelayPolicy === 'round' ? 'round' : 'seconds';
      tournamentBannedBands = Array.isArray(cfg.bannedBands) ? [...cfg.bannedBands] : [];
      tournamentUnifiedSeed = cfg.unifiedSeed === true;
      tournamentSeed = tournamentUnifiedSeed && cfg.seed != null ? cfg.seed >>> 0 : null;
      tournamentHash = cfg.rulesHash || '';
      experimental = this.tournamentExperimental(cfg.experimental, tournamentSize);
    }
    // 「深渊回响」有独立维护开关（维护者 2026-11-16）：关掉它只挡深潜，同盟/单人建房不受影响。
    // 管理员同样无视（与上面 create 门一致，便于维护期自测）。
    if (variant === 'deepecho' && session.adminId !== true && !maintenanceGate().echo) return fail(ERR.ECHO_DISABLED);
    // 深潜**不支持**实验性功能（维护者 2026-11-03 定）：enemyHpMul/Atk 会和 echoScale 叠乘、
    // playerCapacity 会改变配对与 boss 半场、poolPlan 会破坏「随机出怪」这个前提、
    // disableLayerCap 本来就是深潜的固定行为。这里**直接拒绝**而不是静默丢掉 ——
    // 悄悄丢掉会让玩家以为自己开的设置生效了。
    if (variant === 'deepecho' && experimental != null) return fail(ERR.BAD_MSG, msg('「深渊回响」不支持实验性功能'));
    // 「深渊回响」只支持**基础版本**（`DEFAULT_VERSION`，第二期下半）。
    // 原因：深渊的模板、跨版本怪物池、悬赏/词条都是按这个版本的数据标定的，
    // 换个版本会出现「模板对不上 / 数值漂移」。这里直接拒绝。
    //
    // ⚠ `version` 必须**先解析再用**：它原来声明在下面（ticket 1591），这里提前引用会触发
    // `ReferenceError: Cannot access 'version' before initialization` —— 深潜房一点「开始深潜」就 500。
    //
    // ⚠ 深潜**不能**跟着大厅默认版本走（2026-11-15，上游 0.4.0）：
    //   0.4.0 起大厅默认版本是「规程」（`LOBBY_DEFAULT_VERSION = 'act3autochess@V3_1'`），
    //   而 `DEFAULT_VERSION` 仍是 `act2autochess`。原来这里写 `askedVersion ?? this.defaultVersion()`，
    //   升级后 `defaultVersion()` 返回规程 → 下面那道检查直接把深潜房拒掉，
    //   玩家点「开始深潜」只会看到「只支持第二期下半」。深潜必须自己钉住基础版本。
    // ★ 2026-11-20（维护者：深渊房要跟大厅版本，同时保持深渊紫）：默认版本跟着大厅默认版本走，
    //   前提是该版本支持深潜（shared/versions.js 的 echoVersionSupported）；不支持才退回 DEFAULT_VERSION。
    //   房间配色与版本无关（见 room.css 的 .rs--deepecho），所以规程深潜房依然是紫的。
    const echoDefault = echoVersionSupported(this.defaultVersion()) ? this.defaultVersion() : DEFAULT_VERSION;
    const version = variant === 'deepecho'
      ? (askedVersion ?? echoDefault)
      : (askedVersion ?? this.defaultVersion());
    // 2026-12-27：深渊回响已适配全部正式版本；仍按 shared/versions.js 的 ECHO_VERSIONS 白名单校验（防未知版本）
    if (variant === 'deepecho' && !echoVersionSupported(version)) {
      return fail(ERR.VERSION_UNSUPPORTED, msg('「深渊回响」不支持该版本'));
    }
    // 深潜只开放 险境(NORMAL) / 绝境(HARD) / 终极(ABYSS) 三档：标准模拟(FUNNY)的强度曲线
    // 是按前 14 回合配的，R15 之后压力太低，谁都能潜到底 → 深度失去区分度（维护者 2026-11-03 选 B）。
    if (variant === 'deepecho' && asked === 'FUNNY') return fail(ERR.BAD_MSG, msg('「深渊回响」不支持标准模拟难度'));
    // 房间级调参：只有管理员能传（上面那道门已经挡住非管理员建房），且**只有真的改了默认值才记下来** ——
    // 调过参的房间不进排行榜（榜要的是「标准配置下的深度」，否则深度之间不可比）。
    let echoCfg = null;
    if (variant === 'deepecho' && askedEcho != null) {
      const norm = normalizeEchoConfig(askedEcho);
      if (norm.errors.length) return fail(ERR.BAD_MSG, `invalid echo config: ${norm.errors.join(', ')}`);
      if (norm.changed) echoCfg = norm.cfg;
    }
    let conflict = this.accountRoomConflict(session);
    // 遗留座位（刷新页面 / 换设备后的旧会话）不再是拦路石：清掉它即可建房。
    if (conflict && conflict.stale) {
      this.dropStaleAccountSeats(session);
      conflict = this.accountRoomConflict(session);
    }
    if (conflict && conflict.room !== this.roomOf(session)) {
      return inUseFail(conflict);
    }
    // ★ 2026-11-30（维护者：要有窗口提示玩家「是否返回房间」，并告知建房会删掉旧存档）：
    //   这个账号名下有一局**正在 24 小时保存中的单人深潜**。以前这里什么都不说就让他建新房 ——
    //   新房一建，旧存档所在的那间房没了人、过了窗口就被回收（WKMN 就是这么丢的）。
    //   现在除非玩家**明确同意放弃**（`discardSaved: true`），否则拒绝并回一个可识别的 detail，
    //   客户端据此弹窗：「返回存档」还是「放弃并新建」。
    //   ⚠ 这段判定已经前移到 `oneRoomPerAccount` 之前（见上面「必须排在最前面」那段）——
    //     放在这里太晚：先前的 disposeRoom(prior,'replaced') / dropStaleAccountSeats 已经把存档房收掉了，
    //     守卫到了这里就只能看着一间空房，什么也拦不住（这正是重启后建房丢存档的原因）。
    // A test room exists only when the process switch allowed it. The check runs before the room is built.
    if (test === true && this.testEnabled !== true) return fail(ERR.TEST_DISABLED);
    // the official version (header "Official versions"): resolved above (before the deepecho checks)
    if (!this.versionEnabled(version)) return fail(ERR.VERSION_UNKNOWN);
    if (!this.offered(version, mode).length) return fail(ERR.VERSION_UNSUPPORTED, `${version} has no ${mode} rooms`);
    if (!this.versionAvailable(version)) return fail(ERR.VERSION_UNSUPPORTED, 'the data of this version is not available');
    // 赛事房：后台配置的版本 / 难度必须在这台节点可用（按该版本的可选难度校验，不做静默降级）。
    if (variant === 'tournament' && !this.offered(version, mode).includes(asked)) {
      return fail(ERR.VERSION_UNSUPPORTED, msg('赛事配置的版本或难度当前不可用'));
    }
    // left out: the default (header); the protocol refuses any other value that is not a difficulty; one the version
    // lacks is lowered (终极 → 绝境)
    const difficulty = this.fallbackDifficulty(version, mode, DIFFICULTIES.includes(asked) ? asked : DEFAULT_DIFFICULTY);
    if (variant === 'tournament' && difficulty !== asked) {
      return fail(ERR.VERSION_UNSUPPORTED, msg('赛事配置的难度当前不可用'));
    }
    const cur = this.roomOf(session);
    if (cur && cur.match) return fail(ERR.ROOM_STARTED, 'leave your running match first');
    if (this.rooms.size >= this.opts.maxRooms) return fail(ERR.INTERNAL, 'too many rooms');
    const key = session.limitKey || null;
    // The room being left disappears with this create when the creator is its only human (a spectator is none).
    const leaving = !!cur && cur.activeHumans().length === 1 && !cur.spectatorOf(session.playerId);
    // 同网段建房数上限：管理员/服主豁免（维护期自测会反复建房）
    if (key && this.opts.maxRoomsPerAddr > 0 && session.adminId !== true) {
      if (this.countRooms((r) => r.ownerKey === key) - (leaving && cur.ownerKey === key ? 1 : 0) >= this.opts.maxRoomsPerAddr) {
        this.limitWarn(`room limit (${this.opts.maxRoomsPerAddr}) reached for ${session.addr}`);
        return fail(ERR.RATE, 'too many rooms from your network');
      }
    }
    // A fixed key (--room-code) can only belong to one room. This player's own room may hold it and can be left
    // below (then the key is free again); any other room — or a room this session only watches as a spectator —
    // keeps it, and the create is refused before anything is removed.
    const fixed = this.opts.roomCode || null;
    const fixedIsMine = !!fixed && !!cur && this.rooms.get(fixed) === cur;
    if (fixed) {
      const taken = this.rooms.get(fixed);
      const mine = cur && cur.seatOf(session.playerId);
      const onlyMe = mine && cur.activeHumans().length === 1;
      if (taken && !(taken === cur && onlyMe)) {
        return fail(ERR.ROOM_CODE_TAKEN, 'the fixed alliance key is in use');
      }
    }
    // Treat this sole-human room as yielding its key, but keep membership until all content/version checks pass.
    const code = this.genCode(fixedIsMine ? cur : null);
    if (!code) return fixed ? fail(ERR.ROOM_CODE_TAKEN, 'the fixed alliance key is in use')
      : fail(ERR.INTERNAL, 'no room code available');
    // the server owner's default plugins (plugins/config.json `default`; header "Gameplay plugins"): none — the original
    // game. Keep the defaults that support the room's official version; fixed rooms must support the entire list. Resolved
    // before the creator leaves the old room (a refusal keeps them there), so a set that room alone holds counts as freed
    // (limits.maxSets), as when the room went first before M1
    let initial = this.baseContent(version);
    // 赛事公平性：赛事房**只用原版内容**，不加载服务器的默认玩法插件（否则不同时间开的房可能规则不同）。
    const selected = isTournament ? null : this.plugins?.defaultsFor?.(version);
    const defaults = isTournament ? [] : (selected?.ids || this.plugins?.defaults?.() || []);
    if (selected?.skipped.length) this.warnOnce(`[lobby] default plugins (${selected.skipped.join(', ')}) do not support ${version}: skipped`);
    if (defaults.length) {
      const r = this.resolveContent(null, defaults, {}, version, leaving ? cur.content : null);
      if ('error' in r) {
        const fixed = (() => { try { return this.plugins?.fixed?.() || null; } catch { return null; } })();
        if (fixed && fixed.length && r.error === ERR.VERSION_UNSUPPORTED) return r;
        this.warnOnce(`[lobby] the default plugins (${defaults.join(', ')}) cannot be applied${version !== DEFAULT_VERSION ? ` to ${version}` : ''}: ${r.error}${r.detail ? ` (${r.detail})` : ''}`);
      } else initial = r.content;
    }
    if (cur) {
      this.removeMember(cur, session.playerId, { reason: 'switch' });
      // ★ 2026-11-29（维护者：「为什么 node-7 有 2 个房间显示空的也没有回合数」）：
      //   换房（建房 / 落座 / 观战）时，旧房如果**已经没人了**（只剩 AI 座位、没有对局在跑），
      //   就当场收掉，别留成控制台上一间「没有回合数、没有真人」的空壳房。
      //   以前只调 removeMember：它对局中只把座位标 left（给结算/重连用，这是对的），
      //   而对局已经结束的房则什么都不做 —— 于是玩家每打完一局就换一间，空壳房越攒越多。
      //   `hasLiveHuman` 已经包含「保存中的单人深潜还在 24 小时窗口里」这一条，
      //   所以保存房不会被这里误收；有真人在线 / 有对局在跑的旧房也照旧留着。
      if (!cur.disposed && !cur.match && !this.hasLiveHuman(cur)) this.disposeRoom(cur, 'switched');
    }
    const room = new Room(code, mode, difficulty, this.now(), version, experimental);
    room.lobby = this;
    // a laddered version (规程's solo): the asked official mode, else the first of the difficulty (标准 → 规程等级1); the
    // room's difficulty follows the mode (极速模拟's FAST counts as 标准)
    if (this.laddered(version, mode)) {
      room.modeId = this.ladderMode(version, mode, difficulty, askedMode ?? null);
      const m = this.versionModes(version, mode).find((x) => x.id === room.modeId);
      if (m) room.difficulty = DIFFICULTIES.includes(m.difficulty) ? m.difficulty : 'FUNNY';
    }
    room.test = test === true;
    // 「深渊回响」/ 赛事房的房间标记：普通房间保持 null，键集不变。
    room.variant = variant;
    // 赛事房座位数 = 队伍人数（1–20）。共享的 roomCapacity 只接受 4–20，1–3 人房在这里直接裁剪座位。
    if (variant === 'tournament') {
      room.capacity = tournamentSize;
      room.seats = new Array(tournamentSize).fill(null);
      room.spectatorDelayMs = tournamentSpectatorDelayMs;
      room.spectatorDelayPolicy = tournamentSpectatorDelayPolicy;
      // 禁用策略随房间保存：对局中途后台改配置不追溯这间房，恢复 / 开场都用同一份。
      room.tournamentBannedBands = [...tournamentBannedBands];
      room.tournamentUnifiedSeed = tournamentUnifiedSeed;
      room.tournamentSeed = tournamentSeed;
      room.tournamentRulesHash = tournamentHash;
    }
    // 赛事房记住所属队伍（join 时按该队的**当前**成员名单校验）。
    if (tournamentTeam) room.tournamentTeamId = tournamentTeam.id;
    if (tournamentTeam) room.tournamentTeamName = tournamentTeam.name;
    // 赛事房默认就挂到公开列表上（供所有人观战）；不能用「公开同盟」开关摘下来。
    if (variant === 'tournament') room.listed = true;
    // 调过参的房间（没有调参就是 null，协议里不带这个键）
    room.echoCfg = echoCfg;
    // 管理员建房：不自动过期，并在控制台标记。
    // noExpire 只在房主本身是管理员/服主时成立，房主换人会由 migrateHost 重新判定。
    //
    // ★ 2026-10-31（维护者反馈「管理员建的房间怎么也倒计时」）：
    //   原来判据是 `session.admin === true` —— 那是**三道门全过**（身份 + tools.game + 验证码）。
    //   后果：一个 owner 建了房，只要没去后台兑换 6 位验证码，房间就照样 15 分钟倒计时。
    //   但「管理员房免销毁」是**身份层面**的待遇（维护者本人在管理服务器），
    //   不该要求他每 4 小时去换一次码才保住自己的房间。
    //   → 改成只看身份 `session.adminId`，与 seat.admin（后台那个「管理员」徽章）同一口径。
    //   ⚠ 与「能不能改对局数据」（ps.admin，三道门）无关，那是另一件事。
    room.adminCreated = session.adminId === true;
    room.noExpire = room.adminCreated;
    // 「不限时」 only on a solo room of a version whose solo is timed (header). Anywhere else the key is ignored, so a
    // stray true cannot change a default or co-op create.
    if (mode === 'solo' && soloUnlimited === true && this.versionSoloTimed(version)) room.soloUnlimited = true;
    room.content = initial;
    if (initial !== this.baseContent(version)) this.holdContent(initial);
    room.ownerKey = key;
    room.seats[0] = this.humanSeat(0, session, room);
    room.hostId = session.playerId;
    this.rooms.set(code, room);
    session.roomCode = code;
    session.notice = null;
    session.pendingResult = null;
    this.log.info(`[lobby] ${code} created (${mode}/${difficulty}${version !== DEFAULT_VERSION ? `, ${version}` : ''}${room.test ? ', test' : ''}) by ${session.name}`);
    if (plugins !== undefined && initial?.plugins?.length) {
      this.log.info(`[lobby] ${code} plugins: ${initial.plugins.map((p) => `${p.id}@${p.version}`).join(', ')}${room.modded ? ` (content ${initial.cs.slice(0, 8)})` : ''}`);
    }
    this.broadcastState(room);
    // 建房立刻持久化，避免重启前 10 秒窗口丢房间
    try { this.persistFlush?.('room-create'); } catch { /* ignore */ }
    return OK;
  }

  join(session, { code, testAck }) {
    const norm = String(code).trim().toUpperCase();
    const room = norm.length === ROOM_CODE_LEN ? this.rooms.get(norm) : undefined;
    if (!room) return fail(ERR.ROOM_NOT_FOUND);
    if (room.test && testAck !== true) return fail(ERR.TEST_CONFIRM);
    // 赛事房：只有该队的**当前**成员能入座（按 accountId；管理员改名单后立刻生效）。
    // 观战（room.spectate）不受此限 —— 任何玩家都可以看，且不限人数。
    // 与 room.state 的 `tournamentCanSit` 共用 tournamentCanSit()，前端「入座」按钮不会和后端判断分叉。
    if (room.variant === 'tournament' && !this.tournamentCanSit(room, session, true)) {
      return fail(ERR.BAD_MSG, msg(this.tournamentTeamById(room.tournamentTeamId, true)
        ? '你不是本队队员，不能进入这间赛事房'
        : '请先登录账号再进入赛事房'));
    }
    // 跨节点单账号单房（2026-12-02/2026-12-18）：该账号在别的节点已有活跃房间时，不允许再加入另一间。
    // 只拦“别的房号”；本房号不可能来自 remoteOwners（remoteOwners 只包含其他节点）。
    const remoteCode = session.accountId ? this.remoteOwners?.get(String(session.accountId)) : null;
    if (remoteCode && String(remoteCode).toUpperCase() !== norm) {
      return fail(ERR.BAD_MSG, msg('你已在另一个房间上有一间房（{code}），请先离开或结束它', { code: remoteCode }));
    }
    // 这个会话原本在这间房观战吗？落座前会撤掉自己的观战席（一人一条记录），
    // 但它见过切换版本投票，投票被这次落座取消时要照样收到提示（voidVersionVote 的 also）。
    const wasSpectator = !!(room.spectatorOf(session.playerId) || room.hiddenSpectatorOf(session.playerId));
    const cur = this.roomOf(session);
    // idempotent for members; a spectator of this room goes on below: it may take a free player seat (header)
    // ★ 2026-11-06：**只有真的坐着**才算 idempotent。若会话仍挂在本房间、座位却已经没了
    //   （dedupeSeats 收敛 / 同账号接管 / 释放），旧代码在这里直接 return OK，于是玩家变成
    //   「在房间里但没有座位」：点准备时 room.seatOf() 返回 null，ready() 直接抛 TypeError，
    //   客户端只看到一句没头没尾的「准备失败」。实测症状就是「一个人占两个座位，另一个人准备不了」。
    //   现在没座位就继续往下走：能接管自己的旧座位就接管，否则重新落座（满员照常报 ROOM_FULL）。
    if (cur === room && !room.spectatorOf(session.playerId) && room.seatOf(session.playerId)) {
      // ★ 2026-12-22：没有对局时座位上的 `left` 只是上次对局 / 重启恢复留下的残影。
      //   人已经回到这间房了，座位就该恢复在座 —— 否则他既准备不了，又占着房间列表的座位数（显示满员）。
      //   对局中保持离场语义（离场的人要靠观战 / 下一局回来，不能靠 join 复活）。
      const mine = room.seatOf(session.playerId);
      if (!room.match && mine.left) {
        mine.left = false;
        mine.leftReason = null;
        mine.connected = true;
        this.broadcastState(room);
      }
      this.sendState(room, session);
      return OK;
    }
    // ★ 2026-10-31 维护者要求：被踢出的人不能自己加回来。
    //   按**账号**判断（重连会换 playerId，按 playerId 记等于没记）。
    //   放行条件只有两个：房主主动邀请（invited 标记）或管理员——这里只做前者，
    //   即「房主重新把人加进来」走另一条路径（seat 由房主创建时不会被拦）。
    //   记录跟房间走：房间散了这份 Map 一起没，不会让人「以后永远进不来」。
    try {
      const acct = session.accountId != null ? String(session.accountId) : null;
      if (acct && room.idleKicked && room.idleKicked.has(acct)) {
        return fail(ERR.IDLE_KICKED);
      }
    } catch { /* 记录读坏就当没有，别把人挡在门外 */ }
    if (cur && cur.match) return fail(ERR.ROOM_STARTED, 'leave your running match first');
    let conflict = this.accountRoomConflict(session);
    // ★ 顺序很关键：先判断「能不能在本房间接管」，再考虑清理遗留座位。
    //
    // 以前这里先无条件 dropStaleAccountSeats()：同一账号在**目标房间自己的座位**被当成
    // "遗留"删掉，而那个座位往往是房间里唯一的人类座位 —— 删完房间就空了、被解散。
    // 实测事故（13:53）：玩家开新标签页想回到自己正在对局的 ZUHW，
    // 服务端把旧会话的座位清了 → 「ZUHW disposed (empty)」→
    // 新旧标签页都失去房间，加入时报「未找到该同盟密钥对应的房间」。
    //
    // 正确做法：同房间的座位应当**接管**（下面的 takeover 分支会把 playerId 换成当前会话、
    // 关掉旧 socket），清理只用于「账号在**别的**房间留下的座位」。
    if (conflict && conflict.room === room && conflict.kind === 'spectator') {
      // 同账号在这间房里先挂着观战席（刷新/换设备/从观战转上场）：落座前撤掉，避免「座位 + 观战」两条
      this._purgeIdentitySpectators(room, session);
      conflict = this.accountRoomConflict(session);
    }
    if (conflict && conflict.room === room && conflict.kind === 'player') {
      // 同房间：无论对局是否在跑，都走接管（旧设备让位），绝不删除座位。
    } else if (conflict && conflict.stale) {
      // 账号在别的房间留下了旧座位：清掉，不再挡住这次加入
      this.dropStaleAccountSeats(session);
      conflict = this.accountRoomConflict(session);
    }
    // ★ 2026-10-29：同房间接管时顺手收敛同账号的重复座位（房间 DVWE「山雎」出现两次）。
    //   accountRoomConflict 只返回第一个匹配座位，房间里的第二个座位它永远看不到；
    //   dropStaleAccountSeats 又要求座位自带 accountId，落座时令牌还没到的那种座位清不掉。
    //   接管把座位换成本会话之后，再调 dedupeSeats 清掉同账号的其它旧座位。
    //   对局进行中 dedupeSeats 内部直接返回 0，不会把人踢出对局。
    if (conflict && conflict.room === room && conflict.kind === 'player') {
      // 对局进行中也允许：同账号接管自己的座位（旧设备让位）。
      const oldSeatPid = conflict.seat.playerId;
      const oldSess = this.registry.byId(oldSeatPid);
      if (oldSess && oldSess.playerId !== session.playerId) {
        if (oldSess.ws && oldSess.connected) {
          try { sendSession(oldSess, { t: 'account.detached', roomCode: room.code, playerId: oldSeatPid }); } catch { /* ignore */ }
          const oldWs = oldSess.ws;
          setTimeout(() => { try { oldWs.close(4001, 'account moved'); } catch { /* ignore */ } }, 120);
        }
        oldSess.ws = null;
        oldSess.connected = false;
        oldSess.disconnectedAt = this.now();
        oldSess.roomCode = null;
      }
      // 把座位交给当前会话
      const seat = conflict.seat;
      /**
       * ★ 2026-12-01（维护者：「更换设备后保存的甄选干员还有干员设置的皮肤和技能模组都变成空了」）：
       *   换设备 = 新会话 + 同账号接管同一个座位。座位本身一直带着这些设置
       *   （`SEAT_FIELDS` 里有 `loadout` / `ops` / `notOwned` / `diy` / `card` / `skins` 以及
       *   各自的 `*Cs` 内容集标记），可**新会话是空的**：`session.loadout / diy / skins` 全是 null。
       *   以前接管只换了 `playerId / name / connected`，一个设置字段都没搬 ——
       *   于是新设备上「甄选干员（自选编队）」、干员皮肤、技能模组全部显示为空。
       *   客户端只在**用户主动修改**时才会上报这些设置，所以不搬就等于丢了。
       *
       *   现在接管时把座位上的设置原样灌进即将持有座位的那条会话。顺序放在改 `playerId`
       *   **之前** —— 旧座位的设置属于「这个座位」，不属于旧的那条会话。
       */
      const settingsInto = (sess) => {
        for (const k of SEAT_SETTING_FIELDS) {
          if (seat[k] !== undefined) sess[k] = seat[k];
        }
        // 皮肤是座位上的单独字段（其余设置走 SEAT_SETTING_FIELDS），一起搬
        if (seat.skins && typeof seat.skins === 'object') sess.skins = seat.skins;
      };
      /**
       * ★ 2026-12-10（玩家反馈「对局进行中退出房间再重进，界面一直停在正在进入深潜…」）：
       *   对局进行中**绝不能**把座位改成新会话的 playerId ——
       *   `Match.players` / 平台推送全部以旧 pid 为键，改完之后 `sendToPlayer(oldPid)` 在房间里
       *   找不到座位，玩家就只收到 `room.state`（`inMatch:true`）而收不到任何 `m.public`，
       *   客户端便永远停在「正在进入深潜…」。
       *   改为让新连接**继承旧座位的身份**（与 `resumeAccount` 完全同一条路径）：
       *     · 旧会话还在 → 轮换它的 token，旧设备让位（上面已经关掉）；
       *     · 旧会话已经没了 → 按座位重建一条（`registry.adopt`，和 account.resume 的兜底一样）；
       *     · 把 token + 旧 playerId 交给本页，本页重连后用旧身份 hello，`onHello` 照常 resync。
       *   座位一个字段都不动，对局完全不知道换过设备。
       */
      if (room.match) {
        let target = this.registry.byId(oldSeatPid);
        if (!target) target = this.registry.adopt(oldSeatPid, seat.name || session.name);
        if (!target) return fail(ERR.INTERNAL, 'cannot readopt the seat');
        if (target.accountId == null && session.accountId != null) target.accountId = session.accountId;
        // 上面通用的让位分支把 roomCode 清成了 null —— 这条身份仍然属于这间房，要还回去，
        // 否则重连上来的 onHello 找不到房间，结果和改 pid 一样（对局帧全丢）。
        target.roomCode = room.code;
        if (!target.name) target.name = session.name;
        settingsInto(target);
        const token = this.registry.rotateToken(target);
        if (!token) return fail(ERR.INTERNAL, 'cannot rotate seat token');
        // 座位此刻由这条身份的主人占着（新的 socket 马上重连上来）
        seat.connected = true;
        session.notice = null;
        this.broadcastState(room);
        // 先让 room.join 的 ok 回包出去，再送账号接管：客户端收下 token 后重连。
        setImmediate(() => {
          try {
            sendSession(session, { t: 'account.resume', token, roomCode: room.code, playerId: oldSeatPid, name: target.name || seat.name || '' });
          } catch { /* ignore */ }
        });
        return OK;
      }
      settingsInto(session);
      seat.playerId = session.playerId;
      seat.name = session.name;
      seat.connected = true;
      // ★ 2026-12-22（玩家反馈「比赛房进不去，显示满名额了」）：上一次对局里离场的座位会被读档 /
      //   中断恢复保留成 `left: true`，而这里接管座位时没有清掉它 —— 人明明回来了，房间还当他离场：
      //   `activeHumans` 数不到他（准备 / 开局都判他不在），`filled` 又把他算成占位（别人看到满员）。
      //   没有对局就没有「离场」，接管一律恢复在座（对局中的接管走上面的分支，不动 left 语义）。
      seat.left = false;
      seat.leftReason = null;
      // 新会话此刻是「在线、就在这间房」：把这几个与断线窗口有关的状态重置，
      // 否则它会带着旧会话的 disconnectedAt / matchHeld 参与 hasLiveHuman 之类的判断。
      session.disconnectedAt = null;
      session.matchHeld = false;
      if (room.hostId === oldSeatPid) room.hostId = session.playerId;
      session.roomCode = room.code;
      session.notice = null;
      session.pendingResult = null;
      // 座位已经属于当前会话：清掉同账号**其它**的旧座位（房间 DVWE「山雎」出现两次的收口）。
      // 对局进行中 dedupeSeats 直接返回 0，接管行为与以前完全一致。
      this.dedupeSeats(room, session);
      this.broadcastState(room);
      if (room.match) { try { this.callMatch(room, 'onReconnect', session.playerId); } catch { /* ignore */ } }
      return OK;
    }
    if (conflict) return inUseFail(conflict);
    // 对局进行中（维护者 2026-11-07）：刷新页面后点「刷新按钮」会重新 room.join 回原房，
    // 但新会话的账号身份可能还没送到 —— 直接回 ROOM_STARTED 的话客户端以为进不去、退回大厅
    // （深潜 / 普通房在结算界面点刷新都踩过）。身份在途时回 IDENTITY_PENDING，
    // 客户端等 sp-account-token 到了重新握手再试一次，那时走上面的「同账号接管座位」，
    // 连对局一起恢复。真游客没有身份可等，照旧 ROOM_STARTED。
    if (room.match) {
      if (!session.guest && !session.accountId) return fail(ERR.IDENTITY_PENDING, 'account identity not received yet');
      return fail(ERR.ROOM_STARTED);
    }
    if (room.mode === 'solo') return fail(ERR.ROOM_FULL, 'solo room');
    // 同一身份在这间房还挂着观战席（同会话或刷新出的新会话）：落座前撤掉，保证一人一条记录。
    this._purgeIdentitySpectators(room, session);
    const idx = room.freeSeat();
    if (idx < 0) {
      // 满员。若这次会话还没有账号身份（刷新后立刻点「加入同盟」，accountToken 尚未送到），
      // 就判断不了他是不是原座位的主人 —— 而那个座位可能正是「他自己刷新前留下的幽灵」。
      // 这时不能直接报 ROOM_FULL 把玩家挡在门外；改成 IDENTITY_PENDING，
      // 让客户端等 sp-account-token 到了重新握手、重试一次。
      // 真游客（guest）不受影响：他们本来就没有账号身份，重试也没用。
      if (!session.guest && !session.accountId) {
        return fail(ERR.IDENTITY_PENDING, 'account identity not received yet');
      }
      return fail(ERR.ROOM_FULL);
    }
    // a human takes a player seat: the version vote is void (header "Official versions") — before the seat is taken, so
    // its toast reaches the members who saw the vote (a spectator sitting down too), never a joiner who did not.
    // A spectator sitting down has just been dropped from the spectator list (one record per identity), so it is also
    // named explicitly: it saw the vote and must still get the toast.
    if (room.versionVote) this.voidVersionVote(room, 'members', '', wasSpectator ? [session] : null);
    if (cur) {
      this.removeMember(cur, session.playerId, { reason: 'switch' });
      // 同 create：换到别的房间时，旧房若已没人（只剩 AI、没有对局在跑）就当场收掉，不留空壳房
      if (!cur.disposed && !cur.match && !this.hasLiveHuman(cur)) this.disposeRoom(cur, 'switched');
    }
    room.seats[idx] = this.humanSeat(idx, session, room);
    session.roomCode = room.code;
    session.notice = null;
    session.pendingResult = null;
    if (!room.hostId) room.hostId = session.playerId;
    // ★ 2026-10-29：落座**之后**再收敛同账号的旧座位。
    //   accountRoomConflict 只返回第一个匹配座位，座位 accountId 为空时它也会漏判；
    //   于是新 playerId 占了新座位，旧座位还留着 → 一个人两个座位（房间 DVWE「山雎」）。
    //   这里自己已有座位（刚落的这个），dedupeSeats 会把同账号的其它旧座位清掉。
    //   必须放在落座之后：落座前调用会把自己的新座位当成「多余」处理。
    this.dedupeSeats(room, session);
    this.broadcastState(room);
    return OK;
  }

  leave(session) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    this.removeMember(room, session.playerId, { reason: 'left' });
    return OK;
  }

  /**
   * room.spectate: one of a co-op room's spectator seats (room.maxSpectators: SP_MAX_SPECTATORS, default MAX_SPECTATORS), in its lobby or during its match (header). In a
   * running match the match registers the spectator and resends what it may see (Match.addSpectator).
   */
  spectate(session, { code, testAck, hidden, adminToken }) {
    const norm = String(code).trim().toUpperCase();
    const room = norm.length === ROOM_CODE_LEN ? this.rooms.get(norm) : undefined;
    if (!room) return fail(ERR.ROOM_NOT_FOUND);
    if (room.test && testAck !== true) return fail(ERR.TEST_CONFIRM);
    // ★ 2026-12-21（维护者）：管理员（账号 owner/admin）的**普通观战**不受「一个账号一间房」约束 ——
    //   多个标签页 = 多条独立 session（各自 playerId / roomCode，各收自己房间的广播），
    //   所以管理员可以同时普通观战多间房（含跨节点）。这里只放行观战，不改 create / join：
    //   「一个玩家同时只能创建或游玩一个对局」对管理员照旧生效。
    //   隐身观战（hidden）本来就整段豁免，下面两处只影响 hidden=false 的普通观战。
    const adminSpectateBypass = session.adminId === true || session.admin === true;
    // 跨节点单账号单房：观战也不能跨到别的节点另一间房（管理员豁免）。
    const remoteCode = (!hidden && !adminSpectateBypass && session.accountId) ? this.remoteOwners?.get(String(session.accountId)) : null;
    if (remoteCode && String(remoteCode).toUpperCase() !== norm) {
      return fail(ERR.BAD_MSG, msg('你已在另一个房间上有一间房（{code}），请先离开或结束它', { code: remoteCode }));
    }
    const wantHidden = hidden === true;
    if (wantHidden && !verifyWatchToken(adminToken, room.code)) return fail(ERR.BAD_MSG, 'admin watch denied');
    // ★ 2026-12-22（赛事公平性）：正在打赛事对局的玩家不能观战**其他**赛事房 ——
    //   换标签页、退出对局界面、掉线重连都不行，否则可以把对手的实时画面报给队友。
    //   未在对局状态（房间还没开局 / 本局已结束）的参赛者照常可以观看；管理员照常实时观战。
    if (!wantHidden && !adminSpectateBypass && room.variant === 'tournament' && session.accountId) {
      const live = this.tournamentLiveRoomOf(session.accountId);
      if (live && String(live).toUpperCase() !== norm) {
        return fail(ERR.BAD_MSG, msg('你正在赛事对局中，不能观战其他赛事房（本局结束后才能观看）'));
      }
    }
    const cur = this.roomOf(session);
    if (cur === room) {
      if (wantHidden && room.hiddenSpectatorOf(session.playerId)) { this.sendState(room, session); return OK; }
        if (!room.spectatorOf(session.playerId)) return this.becomeSpectator(room, session);
      this.sendState(room, session);
      return OK;
    }
    if (cur && cur.match) return fail(ERR.ROOM_STARTED, 'leave your running match first');
    // 同一身份在这间房里已经有**玩家座位**（包括对局中离开后留下的座位，seat.left）：
    // 再挂一条观战席就会在界面上出现两个「自己」，退出观战后还会剩下座位那一条。
    // 座位在场时请走 room.join / account.resume 接管（同账号换设备/刷新），不要用观战。
    if (room.seats.some((s) => s && !s.isBot && this._sameIdentity(session, s))) {
      return fail(ERR.ROOM_STARTED, 'you are already seated in this room');
    }
    // 一个账号只能在一个房间里（玩家席或观战席），与 create / join 同一条规则。
    // 以前观战没有这道检查：账号可以「在 A 房打对局的同时去 B 房观战」，或者
    // 静默退出原房间后才进观战席。现在与 join 一致：已在别的房间就先离开。
    // 隐藏观战（adminWatch，管理员隐身）是例外：它不占观战席、不算房间成员。
    // ★ 2026-12-21：管理员的普通观战同为例外（adminSpectateBypass）—— 账号级单房判定对管理员放行，
    //   但「同一身份在本房间已有玩家座位」（上面的 _sameIdentity 那条）和「当前会话在对局中」仍生效。
    if (!wantHidden && !adminSpectateBypass) {
      let conflict = this.accountRoomConflict(session);
      // 同账号的遗留座位（刷新/换设备后的旧会话）先清掉，不再挡观战。
      if (conflict && conflict.room === room && conflict.kind === 'spectator') {
        // 同账号在这间房的观战席（刷新/换设备/旧会话遗留）：接管——撤掉旧行，按当前会话重新落座。
        // 以前这里直接 SESSION_IN_USE，玩家的旧观战席既进不去也撤不掉。
        room.spectators = room.spectators.filter((s) => !this._sameIdentity(session, s));
        conflict = this.accountRoomConflict(session);
      }
      if (conflict && conflict.stale) {
        this.dropStaleAccountSeats(session);
        this.dropStaleSpectators(session);
        conflict = this.accountRoomConflict(session);
      }
      if (conflict) return inUseFail(conflict);
    }
    if (!wantHidden && room.mode === 'solo') return fail(ERR.ROOM_FULL, 'solo room');
    // ★ 2026-10-30：**先去重、再判满员**。
    //   刷新页面会得到新的 playerId，旧观战席还挂在 room.spectators 里。
    //   如果先判满员，这个账号自己的旧记录会把名额占住 → 观战席满时玩家连「取回自己的席位」都做不到。
    //
    //   身份依据（按可靠性排序，**绝不使用名字** —— 玩家可以重名，用名字会互相抢占）：
    //     1. playerId —— 同一次会话重复调用观战
    //     2. accountId —— 已登录账号，刷新后仍是同一个（最可靠）
    //     3. token   —— **游客的唯一依据**：游客没有 accountId，但 reconnect token 在刷新后
    //                   由 sessionStorage 保留、服务端 byToken 能认回同一会话，所以刷新前后 token 相同。
    //                   座位/观战席需要记录 token（下面落座时写入）。
    if (!wantHidden) {
      const before = room.spectators.length;
      room.spectators = room.spectators.filter((s) => {
        if (!s) return false;
        if (s.playerId === session.playerId) return false;
        if (session.accountId && s.accountId && String(s.accountId) === String(session.accountId)) return false;
        // 游客（以及已登录玩家）：同 token 即同一会话
        if (session.token && s.token && String(s.token) === String(session.token)) return false;
        return true;
      });
      if (room.spectators.length !== before) {
        this.log?.debug?.(`[lobby] ${room.code} 清掉 ${before - room.spectators.length} 条本账号旧观战席`);
      }
    }
    // 2026-12-12（维护者：管理员可以无视人数上限进行普通观战）：管理员观战不受观战席上限限制。
    if (!wantHidden && session.adminId !== true && session.admin !== true
      && room.spectators.length >= room.spectatorLimit()) return fail(ERR.ROOM_FULL, 'no free spectator seat');
    if (cur) {
      this.removeMember(cur, session.playerId, { reason: 'switch' });
      // 同 create：换去观战时，旧房若已没人（只剩 AI、没有对局在跑）就当场收掉，不留空壳房
      if (!cur.disposed && !cur.match && !this.hasLiveHuman(cur)) this.disposeRoom(cur, 'switched');
    }
    if (wantHidden) {
      // 同样先去重：刷新会换 playerId，只按 playerId 判断会留下多条隐身观战记录。
      // 依据与普通观战一致：playerId / accountId / token（游客靠 token）。
      room.hiddenSpectators = room.hiddenSpectators.filter((s) => {
        if (!s) return false;
        if (s.playerId === session.playerId) return false;
        if (session.accountId && s.accountId && String(s.accountId) === String(session.accountId)) return false;
        if (session.token && s.token && String(s.token) === String(session.token)) return false;
        return true;
      });
      if (!room.hiddenSpectatorOf(session.playerId)) {
        room.hiddenSpectators.push({
          playerId: session.playerId, name: session.name, connected: session.connected,
          ...(session.adminId === true ? { admin: true } : {}),
          ...(session.accountId ? { accountId: String(session.accountId) } : {}),
          ...(session.token ? { token: String(session.token) } : {}),
        });
      }
      session.roomCode = room.code;
      session.notice = null;
      session.pendingResult = null;
      this.sendState(room, session);
      // 隐身观战（管理员）是实时画面：buffered = false。
      if (room.match) this.callMatch(room, 'addSpectator', session.playerId, true, false);
      return OK;
    }
    // 旁观席也要记 accountId：accountRoomConflict 用它判断「同一账号是否已占席位」，
    // 不写的话同一个账号可以在别的房间坐着、同时还来这边旁观。
    // token 也要记：**游客没有 accountId**，刷新后靠 token 认回自己那条记录
    // （见上面先去重那段）。token 是服务端随机串，不会出现在 room.state 的公开字段里。
    // （本账号的旧观战席已在上面「先去重、再判满员」那一步清掉了，这里直接落座。）
    room.spectators.push({
      playerId: session.playerId,
      name: session.name,
      connected: session.connected,
      // 管理员身份：观战席也不能被房主移出（2026-12-12）。
      ...(session.adminId === true ? { admin: true } : {}),
      // 称号（维护者 2026-11-07）：观战席也显示，和座位卡同一套
      ...(session.title && typeof session.title === 'object' && session.title.name ? { title: session.title } : {}),
      ...(session.accountId ? { accountId: String(session.accountId) } : {}),
      ...(session.tag ? { tag: String(session.tag) } : {}),
      ...(session.token ? { token: String(session.token) } : {}),
    });
    session.roomCode = room.code;
    session.notice = null;
    session.pendingResult = null;
    this.broadcastState(room);
    // 「回合结束后观看」：本回合的帧要到回合结算才放出（delayedSpectator 对所有普通观战者成立），
    // 这一帧 m.public 会先压进延迟队列，观战者在回合结束时把它连同整回合一起看完。
    // buffered：延迟画面要收到**所有**战场的帧，点别人时才能在延迟时间轴里立刻切过去。
    if (room.match) {
      if (this.delayedSpectator(room, session)) this.seedDelayedSpectator(room, session.playerId);
      this.callMatch(room, 'addSpectator', session.playerId, false, this.delayedSpectator(room, session));
    }
    return OK;
  }

  /** Change roles before a match without leaving the room or discarding the session's loadout. */
  becomeSpectator(room, session) {
    if (room.match) return fail(ERR.ROOM_STARTED);
    if (room.mode === 'solo') return fail(ERR.ROOM_FULL, 'solo room');
    // 管理员可以无视普通观战人数上限（2026-12-12）。
    // ★ 2026-12-22（玩家反馈「比赛房间里的玩家也不能下到观战位」）：这里以前用 `room.maxSpectators`
    //   ——那是**从来没被赋值**的字段，于是永远退回 MAX_SPECTATORS（2），赛事房的「观战不限人数」
    //   （spectatorLimit() = MAX_SAFE_INTEGER）根本不生效：房里已有 2 名观战者时，在座队员点「转为观战」
    //   直接回 ROOM_FULL「观战席已满」。与 room.spectate / room.state / room.list 统一用 spectatorLimit()。
    if (session.adminId !== true && session.admin !== true
      && room.spectators.length >= room.spectatorLimit()) return fail(ERR.ROOM_FULL, 'no free spectator seat');
    const seat = room.seatOf(session.playerId);
    if (!seat || seat.left || seat.isBot) return fail(ERR.NOT_IN_ROOM);
    // A disconnected seat is not a successor: the room would have nobody online who can start or vote.
    if (!room.activeHumans().some((s) => s.playerId !== session.playerId && s.connected)) return fail(ERR.NOT_READY, 'at least one player must remain seated');
    this.clearGrace(session.playerId);
    this.dropReplay(room, session.playerId);
    room.seats[seat.seat] = null;
    this._purgeIdentitySpectators(room, session);
    room.spectators.push({
      playerId: session.playerId, name: session.name, connected: session.connected,
      ...(session.adminId === true ? { admin: true } : {}),
      ...(session.tag ? { tag: String(session.tag) } : {}),
      // Keep the content report so settingsCs still stamps a needsContent room's cs while they watch.
      content: seat.content ?? null, contentGen: seat.contentGen || 0,
    });
    session.notice = null;
    session.pendingResult = null;
    // Freeing a player seat invalidates the version vote, including when its host stays as a spectator.
    if (room.versionVote) this.voidVersionVote(room, 'members');
    if (room.hostId === session.playerId) this.migrateHost(room);
    this.broadcastState(room);
    return OK;
  }

  /**
   * 管理员身份（账号角色 owner/admin）或管理员座位/观战席：不能被房主移出，也不能被投票移出。
   * 会话还在时以会话为准，人不在（掉线 / AI 托管）才退回房间记录上的 admin 标记。
   * @param {any} room @param {string} playerId
   * @returns {boolean}
   */
  isAdminMember(room, playerId) {
    const session = this.registry?.byId ? this.registry.byId(playerId) : null;
    if (session && (session.adminId === true || session.admin === true)) return true;
    const seat = room?.seatOf?.(playerId);
    if (seat && seat.admin === true) return true;
    const watcher = room?.watcherOf?.(playerId);
    return !!(watcher && watcher.admin === true);
  }

  /** room.removeSpectator (host, any time): the spectator gets room.closed {kicked} and its seat is freed. */
  removeSpectator(session, { playerId }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    if (!room.spectatorOf(playerId)) return fail(ERR.BAD_TARGET, 'not a spectator of this room');
    // 观战席同样是「房间成员」：管理员不能被房主移出（2026-12-12）。
    if (this.isAdminMember(room, playerId)) return fail(ERR.BAD_TARGET, msg('管理员不能被移出房间'));
    const target = this.registry.byId(playerId);
    const wasHere = !!target && target.roomCode === room.code;
    const replay = this.replayFor(room, playerId);
    this.removeMember(room, playerId, { reason: 'kicked' });
    if (wasHere) {
      // like room.kick: now, or on the next resume (with the result replay, as after the grace timeout)
      if (target.connected) sendSession(target, { t: 'room.closed', reason: 'kicked' });
      else { target.notice = 'kicked'; target.pendingResult = replay; }
    }
    return OK;
  }

  /** account.resume: move this account's seat to this device; the old device loses the seat, not the account. */
  resumeAccount(session) {
    if (!session.accountId) return fail(ERR.BAD_TARGET, 'account login required');
    if (session.guest) return fail(ERR.BAD_TARGET, 'guest cannot resume');
    const candidates = this.registry.byAccount(session.accountId)
      .filter((s) => s !== session && s.roomCode && this.rooms.get(s.roomCode)?.seatOf(s.playerId));
    // 2026-11-08（玩家反馈跨设备恢复报「当前节点没有可恢复的账号对局」）：
    // 旧设备的会话可能已经不在了（关掉超过重连窗口 / 被 evict / 节点重启后只剩存档），
    // 但**座位还在** —— 房间里的 `accountId` 认人。以前这里直接失败，明明对局还活着却救不回来。
    // 现在：先按会话找（原来的路，能接管在线的那台）；找不到就按**座位**接管，重建一个会话。
    if (!candidates.length) {
      const hit = this._accountSeat(session.accountId);
      const seatSession = hit ? this.registry.adopt(hit.seat.playerId, hit.seat.name || session.name) : null;
      if (!seatSession) {
        this.log?.info?.(`[lobby] account.resume：账号 ${session.accountId} 在这台节点既没有会话也没有座位（房间不在本节点？）`);
        return fail(ERR.BAD_TARGET, 'no active match for this account');
      }
      seatSession.accountId = session.accountId;
      seatSession.roomCode = hit.room.code;
      seatSession.connected = false;
      this.log?.info?.(`[lobby] account.resume：座位 ${hit.seat.playerId}@${hit.room.code} 的旧会话已不在，按座位重建会话接管`);
      sendSession(session, {
        t: 'account.resume',
        token: seatSession.token,
        roomCode: hit.room.code,
        playerId: hit.seat.playerId,
        name: hit.seat.name || '',
      });
      return OK;
    }
    const old = candidates.find((s) => s.connected) || candidates[0];
    const token = this.registry.rotateToken(old);
    if (!token) return fail(ERR.INTERNAL, 'cannot rotate seat token');
    if (old.connected) sendSession(old, { t: 'account.detached', roomCode: old.roomCode, playerId: old.playerId });
    if (old.ws) {
      const oldWs = old.ws;
      setTimeout(() => { try { oldWs.close(4001, 'account moved'); } catch { /* ignore */ } }, 120);
      old.ws = null;
      old.connected = false;
      old.disconnectedAt = this.now();
    }
    sendSession(session, {
      t: 'account.resume',
      token,
      roomCode: old.roomCode,
      playerId: old.playerId,
      name: old.name,
    });
    return OK;
  }

  /**
   * 这台节点上某个账号的座位（只认**已开局**的对局，且座位没离开）。
   *
   * `resumeAccount` 的兜底：会话表里找不到时按座位认人。房间里的座位记着 `accountId`
   * （`humanSeat`），所以旧设备关掉 / 会话被回收之后，跨设备恢复依然能回到原位。
   * @param {string} accountId @returns {{ room: Room, seat: any } | null}
   */
  _accountSeat(accountId) {
    if (typeof accountId !== 'string' || !accountId) return null;
    for (const room of this.rooms.values()) {
      if (!room || room.disposed || !room.match) continue;
      const seat = room.seats.find((s) => s && !s.isBot && !s.left
        && s.accountId != null && String(s.accountId) === accountId);
      if (seat) return { room, seat };
    }
    return null;
  }

  ready(session, { ready }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.spectatorOf(session.playerId)) return fail(ERR.SPECTATOR);
    if (room.match) return fail(ERR.ROOM_STARTED);
    this.dropReplay(room, session.playerId);
    let seat = room.seatOf(session.playerId);
    // ★ 2026-11-06：会话在房间里却没有座位时，旧代码会在这里抛 TypeError（seat 为 null），
    //   客户端只拿到一句「准备失败」，看着像按钮坏了。现在：还没开局 + 有空格就自动补座；
    //   补不了（房间满了）才给一句能看懂的错误，让玩家重新进房。
    let reseated = false;
    if (!seat) {
      const idx = room.freeSeat();
      if (idx < 0) return fail(ERR.NOT_IN_ROOM, 'seat lost; rejoin the room');
      seat = this.humanSeat(idx, session, room);
      room.seats[idx] = seat;
      session.roomCode = room.code;
      if (!room.hostId) room.hostId = session.playerId;
      this.dedupeSeats(room, session);
      seat = room.seatOf(session.playerId) || seat;
      reseated = true;
    }
    // a room with gameplay plugins: ready once the page has loaded and checked its content (header "Gameplay plugins")
    if (ready && room.needsContent && seat.content !== 'ready') return fail(ERR.CONTENT_NOT_READY);
    if (seat.ready !== ready) {
      seat.ready = ready;
      reseated = true;
    }
    if (reseated) this.broadcastState(room);
    return OK;
  }

  /** Room-owned experimental rules (host-only, before a match); enlarging keeps seats, shrinking requires empty tail seats. */
  setExperimental(session, { experimental }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    if (room.mode === 'solo') return fail(ERR.BAD_MSG, 'experimental options are for co-op only');
    // 赛事房：实验性功能由管理员在后台统一设置，房间里不许改（维护者 2026-12-21 / 2026-12-22）。
    if (room.variant === 'tournament') return fail(ERR.BAD_MSG, msg('赛事房实验性功能由管理员在后台统一设置'));
    // 「深渊回响」：不支持实验性功能（建房时已拒），房间里同样不许改 —— 否则房主能把
    // 人数调到 5–20、或者开 enemyHpMul 破坏深潜的数值口径。深潜固定最多 4 人。
    if (room.variant === 'deepecho') return fail(ERR.BAD_MSG, msg('「深渊回响」不支持实验性功能（固定最多 4 人）'));
    if (room.match) return fail(ERR.ROOM_STARTED);
    // 兜底：`isExperimental` 要求两个默认键都在，老客户端 / 手动编组可能只发其中一个 ——
    // 这里补成显式 false 再校验，避免把合法请求判成「无效的请求」（维护者 2026-11-05）。
    const input = {
      revivalEnabled: !!(experimental && experimental.revivalEnabled === true),
      disableSharedPool: !!(experimental && experimental.disableSharedPool === true),
      ...(experimental && typeof experimental === 'object' ? experimental : {}),
    };
    if (!isExperimental(input)) return fail(ERR.BAD_MSG, 'invalid experimental options');
    const next = experimentalOptions(input);
    const capacity = roomCapacity(room.mode, next);
    if (room.seats.some((s, i) => s && i >= capacity)) return fail(ERR.ROOM_FULL, 'occupied seats exceed the new capacity');
    room.experimental = next;
    room.capacity = capacity;
    if (room.mode !== 'solo') {
      while (room.seats.length < capacity) room.seats.push(null);
      room.seats.length = capacity;
    }
    // 扩容/缩容后，座位可能被裁掉，指定策略也可能是新规则不开放的 —— 一并退回自动
    this.dropUnofferedBotBands(room);
    // 容量变了可能已经不够「公开同盟」的门槛（ROOM_LIST_MIN_CAPACITY），这时直接把房间摘下来，
    // 免得列表里留一条点不进去的死行。
    if (room.listed && !this.listable(room)) {
      room.listed = false;
      this.roomListCache = null;
    }
    for (const s of room.seats) if (s && !s.isBot && s.playerId !== room.hostId) s.ready = false;
    this.broadcastState(room);
    return OK;
  }

  /**
   * 这个房间能不能挂到同盟列表上：合作房、玩家自己建的（不是匹配器配出来的）、不是测试房、
   * 容量够大（ROOM_LIST_MIN_CAPACITY = MAX_SEATS = 4，也就是本服**所有**合作房都能挂）、
   * 没装玩法插件（插件房的内容和官方版本不一致，陌生人进来会一脸问号）。
   */
  listable(room) {
    // ★ 2026-11-17：开用作弊控制台的房间**不进公开同盟列表** —— 陌生人进来就会被作弊影响，
    //   而且这局本来就不记记录，没有理由挂到公共列表上。
    return room.mode === 'coop' && room.source === 'private' && !room.test
      && room.experimental?.cheatConsole !== true
      // 赛事房的队伍人数可以是 1–3，低于普通公开列表的最小容量，仍然要能出现在列表里。
      && (room.variant === 'tournament' || room.capacity >= ROOM_LIST_MIN_CAPACITY) && !room.modded;
  }

  /**
   * 房间里还有没有排队中的任务（房间的串行队列，以及多人匹配队列里有没有它的玩家）。
   * 有排队任务时房间不该出现在列表上 —— 它可能下一秒就被配对走 / 正在换规则。
   */
  roomQueued(room) {
    if (room.queue && room.queue.pending > 0) return true;
    // 多人匹配队列（server/matchmaking.js）存在时才查；没有这个子系统时只看房间队列。
    if (this.queue && typeof this.queue.has === 'function') {
      return room.activeHumans().some((seat) => this.queue.has(seat));
    }
    return false;
  }

  /** 挂在列表上的房间此刻是不是真的在等人：满员 / 已开局 / 房主掉线 / 有排队任务的自动消失。 */
  roomOpen(room) {
    // 「深渊回响」房也允许公开（维护者 2026-11-06：「公开深潜」按钮）——是否真的在等人仍由下面的 listed 判据决定。
    // 2026-11-07 起深潜对所有人开放，公开的深潜房普通玩家也能加入（不再有 ECHO_FORBIDDEN 那道门）。
    // ★ 2026-11-28（维护者：开局后仍要留在列表上、可点观战进去看）：
    //   以前这里要求 `!room.match` —— 一开局就从列表消失。现在分成两种可见状态：
    //     · 还没开局 + 有空位 → 可加入（原来的行）
    //     · 已开局 + 观战席没满 → 仍列出，标 started，只能观战
    //   别的判据（listed / 未销毁 / listable / 房主在线 / 没在排队）两种状态共用。
    if (!room.listed || room.disposed || !this.listable(room)) return false;
    if (room.seatOf(room.hostId)?.connected !== true) return false;
    if (this.roomQueued(room)) return false;
    if (room.match) return room.spectatorLimit() > room.spectators.length;
    // 赛事房满员（4/4）仍留在列表里：管理后台要能找到它并开始对局，其他玩家也能进去观战。
    if (room.variant === 'tournament') return true;
    return room.freeSeat() >= 0;
  }

  /**
   * room.setListed { listed }（房主，开局前）：挂上「同盟列表」或摘下来。
   * 这不是谁的规则，所以谁的就绪状态都不动。
   */
  setListed(session, { listed }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    // 赛事房固定公开（创建即上列表，供所有人观战），不能用「公开同盟」开关摘下来。
    if (room.variant === 'tournament') {
      if (listed === true && room.listed) return OK;
      return fail(ERR.BAD_MSG, msg('赛事房固定公开，不能取消'));
    }
    if (room.match) return fail(ERR.ROOM_STARTED);
    if (this.roomQueued(room)) return fail(ERR.QUEUED);
    // 「深渊回响」房也能挂到公开同盟列表（维护者 2026-11-06 的「公开深潜」按钮）：
    // 列表里会显示成深渊回响；进房仍是管理员 / 测试名单专属。其余判据不变。
    if (listed && !this.listable(room)) return fail(ERR.BAD_TARGET, 'this room cannot be listed');
    if (room.listed !== listed) {
      room.listed = listed;
      this.roomListCache = null;
      this.broadcastState(room);
    }
    return OK;
  }

  /**
   * room.list：同盟列表上还在等人的房间，空位最少的排前面（同样多则先建的在前），
   * 一次最多 ROOM_LIST_MAX 个。只有列表界面开着时才问；ROOM_LIST_CACHE_MS 内多个
   * 提问者共用一次扫描（net.js 也把它算进 heavy 桶）。
   * 只回列表要显示的东西：没有 playerId、没有地址、没有座位明细。行过期了也不打紧 ——
   * 点进去时 room.join 会再全部校验一遍。
   */
roomList({ variant = null } = {}, session = null) {
    // 「深渊回响」：自己的公开列表（维护者 2026-11-06）。普通同盟列表**不再**混进深潜房。
    const wantEcho = variant === 'deepecho';
    const now = this.now();
if (!this.roomListCache || this.roomListCache.variant !== wantEcho || now - this.roomListCache.at >= ROOM_LIST_CACHE_MS) {
      const rows = [];
      for (const room of this.rooms.values()) {
        if (!this.roomOpen(room)) continue;
        if ((room.variant === 'deepecho') !== wantEcho) continue;
        // 占位只数**没离场**的座位：`left: true` 是上一次对局里退场留下的记录（对局中要保留给结算 / 重连），
        // 但它不占位置 —— 否则房间看着 4/4「已满」，实际那些座位根本没人，队员就进不来了。
        const taken = room.seats.filter((s) => s && !s.left);
        rows.push({ code: room.code, host: room.seatOf(room.hostId).name, humans: room.activeHumans().length,
          filled: taken.length, capacity: room.capacity, difficulty: room.difficulty,
          // ★ 2026-11-21（维护者：公开同盟 / 公开深潜要跨版本显示并带版本号）：
        //   以前默认版本（第二期下半）不带 version → 列表里那一行没有版本徽章。现在一律带上。
        version: room.version,
          // ★ 2026-11-28（维护者：开局后仍留在列表、显示「已开始」、可点观战）：
          //   `started` 让客户端把「加入」换成「已开始」，观战按钮保留；
          //   `spectators`/`maxSpectators` 让「观战席满了」也能提前说明。
          started: !!room.match,
          spectators: room.spectators.length,
          // 赛事房观战不限人数：不要下发 MAX_SAFE_INTEGER（客户端会用它算「观战席满」）。
          maxSpectators: room.variant === 'tournament' ? null : room.spectatorLimit(),
          // 「深渊回响」（深潜）：列表里要能认出深潜房（维护者 2026-11-06 的「公开深潜」）
          ...(room.variant ? { variant: room.variant } : {}),
          ...(room.variant === 'tournament' ? { unlimitedSpectators: true } : {}),
          // 赛事房：列表直接显示队伍名字（维护者 2026-12-21）；teamId 只用来按观看者算 joinable。
          // readyHumans：后台「赛事队伍」页显示已准备人数，管理员点「开始游戏」前就知道差谁。
          ...(room.variant === 'tournament' ? {
            teamName: this.tournamentTeamById(room.tournamentTeamId)?.name || '',
            teamId: room.tournamentTeamId,
            readyHumans: room.activeHumans().filter((s) => s.ready === true && s.connected !== false).length,
            // 规则指纹：后台房间列表用它比较同一轮所有房间是否用了同一份规则。
            rulesHash: room.tournamentRulesHash || this.tournamentConfig().rulesHash || '',
          } : {}),
          experimental: { ...room.experimental }, free: room.capacity - taken.length, at: room.createdAt });
      }
      rows.sort((a, b) => a.free - b.free || a.at - b.at);
      this.roomListCache = { at: now, variant: wantEcho, rooms: rows.slice(0, ROOM_LIST_MAX).map(({ free, at, ...row }) => row) };
    }
    const rows = this.roomListCache.rooms;
    if (!session) return { ok: true, reply: { rooms: rows } };
    // 赛事房：按观看者算 joinable（同队成员才能从列表入座；最高管理员无视队伍；其他人只能观战）。
    const acc = session.accountId != null ? String(session.accountId) : '';
    const ownerBypass = this.isTournamentOwner(session);
    const view = rows.map((row) => {
      if (row.variant !== 'tournament') return row;
      const team = this.tournamentTeamById(row.teamId, true);
      // 无队伍（owner 测试房）：登录玩家即可加入；有队伍：仅本队成员或最高管理员。
      const joinable = ownerBypass || (team ? !!(acc && team.members.some((m) => m && String(m.accountId) === acc)) : !!acc);
      const { teamId, ...rest } = row;
      return { ...rest, joinable };
    });
    return { ok: true, reply: { rooms: view } };
  }

  setDifficulty(session, { difficulty }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    // 赛事房难度由管理员统一固定（终极模拟），房间内不能改。
    if (room.variant === 'tournament') return fail(ERR.BAD_MSG, msg('赛事房难度由管理员统一控制'));
    if (room.match) return fail(ERR.ROOM_STARTED);
    // the room's version offers it (header "Official versions": 第二期上半 / 第一期 have no 终极)
    if (!this.offered(room.version, room.mode).includes(difficulty)) return fail(ERR.BAD_TARGET, 'not a mode of this version');
    this.dropReplay(room, session.playerId);
    // a laddered room (规程's solo) moves to the first official mode of that difficulty
    const modeId = this.laddered(room.version, room.mode) ? this.ladderMode(room.version, room.mode, difficulty, null) : null;
    // a plugin mode chosen (header "Gameplay plugins") carries its own difficulty: picking one leaves it
    if (room.difficulty !== difficulty || room.content?.modeId || room.modeId !== modeId) {
      room.difficulty = difficulty;
      room.modeId = modeId;
      if (room.content?.modeId) { const rest = { ...room.content }; delete rest.modeId; room.content = Object.freeze(rest); }
      // 换难度后，新难度不开放的「指定策略」要退回自动（否则会留下一个选不出来的值）
      this.dropUnofferedBotBands(room);
      for (const s of room.seats) if (s && !s.isBot && s.playerId !== room.hostId) s.ready = false;
      this.broadcastState(room);
    }
    return OK;
  }

  /** 「AI 队友最后选择」 (GitHub #338): host-only, before the match, co-op rooms only (a solo room has no AI seat). */
  /** Host-only opt-in, fixed before play; inherited seat metrics never become personal rewards (§35.100). */
  setAiTakeover(session, { on }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    if (room.match) return fail(ERR.ROOM_STARTED);
    // 赛事房没有 AI 队友，也不允许观战者接替 AI（2026-12-22）；界面同样不显示这个开关。
    if (room.variant === 'tournament') return fail(ERR.BAD_MSG, msg('赛事房不能允许观战者接替 AI'));
    if (room.mode === 'solo' || (on && room.modded)) return fail(ERR.BAD_TARGET);
    if (room.aiTakeoverEnabled !== on) {
      this.dropReplay(room, session.playerId);
      room.aiTakeoverEnabled = on;
      resetAiTakeover(room);
      for (const seat of room.seats) if (seat && !seat.isBot && seat.playerId !== room.hostId) seat.ready = false;
      this.broadcastState(room);
    }
    return OK;
  }

  setAiPicksLast(session, { on }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    if (room.match) return fail(ERR.ROOM_STARTED);
    if (room.mode === 'solo') return fail(ERR.BAD_TARGET, 'solo rooms have no AI teammates');
    // 赛事房没有 AI 队友：这个选项没有意义，也不允许改（会清掉队员准备）。
    if (room.variant === 'tournament') return fail(ERR.BAD_MSG, msg('赛事房没有 AI 队友'));
    this.dropReplay(room, session.playerId);
    if (room.aiPicksLast !== on) {
      room.aiPicksLast = on;
      for (const s of room.seats) if (s && !s.isBot && s.playerId !== room.hostId) s.ready = false;
      this.broadcastState(room);
    }
    return OK;
  }

  /**
   * 房主给某个 AI 座位指定策略（「AI 可以指定策略」）。
   * `bandId: null` = 取消指定，AI 恢复自己挑。
   *
   * 限制（与参考版一致）：
   *   · 只有房主能改，且只能在对局开始前改；
   *   · 单人房没有 AI 队友，直接拒；
   *   · 目标座位必须坐着一个 AI；
   *   · 策略必须是当前模式/版本开放的（`bandOfferedIn`，GameData.bandAllowed 的 lobby 版）；
   *   · 一个策略只能指定给一个 AI 座位（两个 AI 不能抢同一个盟约）。
   *
   * 改完把其他真人的「准备」清掉 —— 和 setAiPicksLast / setDifficulty 一样，
   * 避免有人已经点了准备却被房主改掉规则就开局。
   */
  /**
   * 这个房间是否允许两个 AI 座位被指定同一个策略（实验项「允许重复选择策略」）。
   * 判据与 Match.js:342-345 逐字一致，否则 lobby 的校验会和 Match 的 bandTaken() 打架。
   */
  roomAllowsRepeatBands(room) {
    if (!room || room.mode === 'solo') return false;
    if (!(Number(room.capacity) > MAX_SEATS)) return false;      // 非扩容房：没有这个实验项
    return room.experimental?.allowRepeat === true;
  }

  setBotBand(session, { seat, bandId = null }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    if (room.match) return fail(ERR.ROOM_STARTED);
    if (room.variant === 'tournament') return fail(ERR.BAD_MSG, msg('赛事房没有 AI 队友'));
    if (room.mode === 'solo') return fail(ERR.BAD_TARGET, 'solo rooms have no AI teammates');
    const target = room.seats[seat];
    if (!target || !target.isBot) return fail(ERR.BAD_TARGET, 'seat does not hold an AI');
    if (bandId !== null) {
      const data = this.dataFor(room);
      // 注意两件事一起判：
      //   · bandOfferedIn —— 这个版本/模式开放哪些盟约（只看 MULTI/SINGLE，与难度无关）；
      //     注意：lobby 手里只有 getData() 的原始记录，没有 GameData 实例，所以不能直接调
      //     data.bandAllowed()（那样会抛 not a function → 玩家看到「服务器内部错误」）。
      //   · 房间实验项「禁用鸭爵策略」—— disableDuckLord 是 Match 在开局时写到它自己的 gd 上的
      //     （Match.js: this.gd.disableDuckLord = ...），lobby 手里的这份数据并不知道。
      //     只查 bandOfferedIn 会放行 band_ducklord，然后 Match 再静默丢掉它 —— 房主看到的就是
      //     「指定了但没生效」。所以这里要显式补判。
      if (bandId === 'band_ducklord' && room.experimental?.disableDuckLord === true) {
        return fail(ERR.BAD_TARGET, 'strategy disabled in this room');
      }
      if (!bandOfferedIn(data, bandId, room.mode)) return fail(ERR.BAD_TARGET, 'strategy not offered in this mode');
      // ★ 2026-11-02：扩容房开了「允许重复选择策略」(allowRepeat) 时，两个 AI 可以拿同一个盟约。
      //   判据必须与 Match 完全一致（Match.js:342-345）：
      //     capacityExperiment = !isSolo && playerCapacity > 4
      //     allowRepeat       = capacityExperiment && experimental.allowRepeat === true
      //   否则会与 phases.js 的 bandTaken()（allowRepeat 下恒为 false）打架：
      //   房间允许重复，但房主给第二个 AI 选同一个盟约却被拒 —— 玩家看到的就是「允许重复了还不让我选」。
      if (!this.roomAllowsRepeatBands(room)
        && room.seats.some((s) => s && s !== target && s.isBot && s.band === bandId)) {
        return fail(ERR.BAD_TARGET, 'strategy designated to another AI');
      }
    }
    this.dropReplay(room, session.playerId);
    if ((target.band ?? null) !== bandId) {
      target.band = bandId;
      for (const s of room.seats) if (s && !s.isBot && s.playerId !== room.hostId) s.ready = false;
      this.broadcastState(room);
    }
    return OK;
  }

  /**
   * 换难度/改实验项之后：AI 座位被指定的策略如果新规则不再开放，就退回「自己挑」。
   * 否则会留下一个选不出来的指定值，开局时 Match 会静默忽略它（看起来像「指定失效」）。
   */
  dropUnofferedBotBands(room) {
    if (!room.seats.some((s) => s && s.isBot && s.band != null)) return;
    const data = this.dataFor(room);
    const duckOff = room.experimental?.disableDuckLord === true;
    for (const s of room.seats) {
      if (!s || !s.isBot || s.band == null) continue;
      // 与 setBotBand 同一套判据（含 disableDuckLord，见那里的说明）
      if ((duckOff && s.band === 'band_ducklord') || !bandOfferedIn(data, s.band, room.mode)) s.band = null;
    }
  }

  /**
   * 「不限时」 (DESIGN §35.23.10): host-only, before the match, a solo room of a version whose solo is timed. `on: false`
   * clears the flag and drops the room.state key. A co-op room or a version whose solo is already untimed is BAD_TARGET.
   */
  setSoloUnlimited(session, { on }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.spectatorOf(session.playerId)) return fail(ERR.SPECTATOR);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    if (room.match) return fail(ERR.ROOM_STARTED);
    if (room.mode !== 'solo' || !this.versionSoloTimed(room.version)) return fail(ERR.BAD_TARGET, 'this version\'s solo is not timed');
    this.dropReplay(room, session.playerId);
    const next = on === true;
    if (room.soloUnlimited !== next) {
      room.soloUnlimited = next;
      this.broadcastState(room);
    }
    return OK;
  }

  /** Extract deduplicated plugin ids and per-plugin scalar settings from a C2S selection array. */
  parsePluginSelection(plugins) {
    const ids = [...new Set(plugins.map((p) => p.id))];
    /** @type {Record<string, Record<string, unknown>>} */
    const settings = {};
    for (const p of plugins) if (p.settings) settings[p.id] = p.settings;
    return { ids, settings };
  }

  /** Summary of plugins/config.json policy for lobby preview clients. */
  pluginPolicySummary() {
    try {
      const p = this.plugins?.policy?.();
      if (p) return p;
    } catch { /* fallback below */ }
    return { rooms: this.plugins ? 'host' : 'off', default: [] };
  }

  /**
   * Resolve initial room/preview content for `version`: explicit client `plugins` selection or server policy defaults.
   * @param {Array<{ id: string, settings?: Record<string, unknown> }> | undefined} plugins
   * @param {string} version
   * @param {Room['content'] | null} [replacing]
   * @param {{ warn?: boolean }} [opts]
   */
  resolveInitialContent(plugins, version, replacing = null, { warn = true } = {}) {
    if (plugins !== undefined) {
      const { ids, settings } = this.parsePluginSelection(plugins);
      return this.resolveContent(null, ids, settings, version, replacing);
    }
    let initial = this.baseContent(version);
    const selected = this.plugins?.defaultsFor?.(version);
    const defaults = selected?.ids || this.plugins?.defaults?.() || [];
    if (warn && selected?.skipped.length) this.warnOnce(`[lobby] default plugins (${selected.skipped.join(', ')}) do not support ${version}: skipped`);
    if (defaults.length) {
      const r = this.resolveContent(null, defaults, {}, version, replacing);
      if ('error' in r) {
        const fixed = (() => { try { return this.plugins?.fixed?.() || null; } catch { return null; } })();
        if (fixed && fixed.length && r.error === ERR.VERSION_UNSUPPORTED) return r;
        if (warn) this.warnOnce(`[lobby] the default plugins (${defaults.join(', ')}) cannot be applied${version !== DEFAULT_VERSION ? ` to ${version}` : ''}: ${r.error}${r.detail ? ` (${r.detail})` : ''}`);
      } else initial = r.content;
    }
    return { content: initial };
  }

  /**
   * plugins.preview: resolve (without holding) a plugin set for the client lobby so DIY pickers and cosmetics match
   * what the player's next created room will play.
   */
  previewPlugins(session, { version: askedVersion, plugins } = {}) {
    const version = askedVersion ?? this.defaultVersion();
    if (!this.versionEnabled(version)) return fail(ERR.VERSION_UNKNOWN);
    if (!this.versionAvailable(version)) return fail(ERR.VERSION_UNSUPPORTED, 'the data of this version is not available');
    const r = this.resolveInitialContent(plugins, version, null, { warn: false });
    if ('error' in r) return r;
    return { ok: true, reply: { content: r.content, policy: this.pluginPolicySummary() } };
  }

  /**
   * room.setPlugins (header "The room's plugins", "Gameplay plugins"): host-only, before the match; the set of the plugins
   * asked for becomes the room's content and the other humans are un-readied — nothing changes (and nobody is un-readied)
   * when it is the set the room already has. The host's result replay (a settlement screen still open) is dropped only
   * when the set did change: re-applying the same plugins, or a refused set, leaves it.
   */
  setPlugins(session, { plugins }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    if (room.match) return fail(ERR.ROOM_STARTED);
    // 赛事房强制原版内容：不能临时加载玩法插件（会改变规则 / 数值，公平性）。
    if (room.variant === 'tournament') return fail(ERR.BAD_MSG, msg('赛事房强制原版内容，不能加载插件'));
    if (room.versionVote) return fail(ERR.VERSION_VOTE);
    const { ids, settings } = this.parsePluginSelection(plugins);
    const r = this.resolveContent(room, ids, settings);
    if ('error' in r) return r;
    let content = r.content;
    const before = room.content;
    const sameSet = (before?.vs ?? null) === (content?.vs ?? null) && (before?.cs ?? null) === (content?.cs ?? null);
    const marks = (c) => JSON.stringify((c?.plugins || []).map((p) => [p.id, !!p.auto, p.settings || null]));
    if (sameSet && marks(before) === marks(content)) return OK;
    this.dropReplay(room, session.playerId);
    // another set: a notice still waiting for the end of a match (pluginsChanged) is moot
    if (!sameSet) { room.pluginsChanged = null; room.pluginNoticeKeys = {}; }
    // the plugin mode chosen stays while the set still provides it (header "Gameplay plugins")
    if (before?.modeId && content?.modes?.some((m) => m.id === before.modeId)) content = Object.freeze({ ...content, modeId: before.modeId });
    room.content = content;
    if (!sameSet) {
      this.holdContent(content);
      this.releaseContent(before);
      for (const s of room.seats) if (s && !s.isBot && s.playerId !== room.hostId) s.ready = false;
      // another content set: every page loads and checks it again (room.contentReady)
      if ((before?.cs ?? null) !== (content?.cs ?? null)) for (const s of [...room.seats, ...room.spectators]) if (s && !s.isBot)  { s.content = null; s.consentCs = null; }
      // 名片干员 (header, DESIGN §37.326): a card the room's new content lacks (a plugin operator of the set it left) is
      // taken off the seat; the session keeps it, as humanSeat leaves it off a room without that operator
      for (const s of room.seats) if (s && !s.isBot && s.card && !this.cardAllowed(room, s.card)) s.card = null;
      this.log.info(`[lobby] ${room.code} plugins: ${content?.plugins?.length ? content.plugins.map((p) => `${p.id}@${p.version}`).join(', ') : 'none'}${room.modded ? ` (content ${content.cs.slice(0, 8)})` : ''}`);
    }
    this.broadcastState(room);
    return OK;
  }

  /**
   * The content a room gets for the plugins `ids` (header "The room's plugins", "Gameplay plugins"): the vanilla set for
   * none, else what the room sets resolve — cosmetic plugins only: the vanilla cs with their `vs`; content plugins: the
   * content set's own cs (`vanilla: false`). Nothing is held yet (holdContent). On another official version (header
   * "Official versions") the base is that version's content (its cs, `version`); every gameplay plugin must support it.
   * @param {Room | null} room @param {string[]} ids @param {Record<string, Record<string, unknown>>} [settings]
   * @param {string} [version] the version the content is for (default: the room's)
   * @param {Room['content'] | null} [replacing] the content this change frees (default: the room's — room.create passes
   *   the creator's old room's when it goes away with the create: its set counts as freed against limits.maxSets)
   * @returns {{ content: Room['content'] } | { error: string, detail?: string }}
   */
  resolveContent(room, ids, settings = {}, version = room ? room.version : DEFAULT_VERSION, replacing = room?.content ?? null) {
    const base = this.baseContent(version);
    if (!ids.length) {
      // the server owner may fix every room's plugins (plugins/config.json rooms: fixed): the original game is not one
      const fixed = (() => { try { return this.plugins?.fixed?.() || null; } catch { return null; } })();
      if (fixed && fixed.length) return fail(ERR.PLUGIN_BLOCKED, 'this server fixes every room\'s plugins (plugins/config.json rooms: fixed)');
      return { content: base };
    }
    if (!this.vanilla || !this.plugins || !base) return fail(ERR.PLUGIN_UNKNOWN, 'this server applies no plugins');
    let r;
    try { r = this.plugins.resolve(ids, { scope: 'room', settings, replacing, version }); } catch (e) {
      this.log.error(`[lobby] ${room?.code ?? '----'} plugin set failed`, e);
      return fail(ERR.INTERNAL);
    }
    if (!r || !r.ok) return fail(r && isErrCode(r.error) ? r.error : ERR.INTERNAL, r && typeof r.detail === 'string' ? r.detail.slice(0, 200) : undefined);
    const { cs, vs, plugins: list, warnings, bytes, dataBytes, modes, kitted, trusted, execution, rules } = r.set;
    const modded = isContentHash(cs) && cs !== base.cs;
    const frozen = (a) => Object.freeze((Array.isArray(a) ? a : []).map((p) => Object.freeze({ ...p })));
    // the operators its plugins add to a 自选 slot's list (welcome.diyKitted holds the server's own): the pages' pickers
    const extra = modded && Array.isArray(kitted) ? kitted.filter((id) => typeof id === 'string' && !VANILLA_KITTED.has(id)).slice(0, 200) : [];
    return {
      content: Object.freeze({
        cs: modded ? cs : base.cs,
        vanilla: !modded,
        ...(base.version ? { version: base.version } : {}),
        ...(vs ? { vs } : {}),
        plugins: frozen(list),
        ...(trusted ? {trusted} : {}),
        ...(execution ? {execution} : {}),
        warnings: Object.freeze([...(warnings || [])]),
        bytes: Number(bytes) || 0,
        ...(modded ? { dataBytes: Number(dataBytes) || 0, modes: frozen(modes), ...(extra.length ? { kittedExtra: Object.freeze(extra) } : {}) } : {}),
        ...(rules ? { rules } : {}),
      }),
    };
  }

  /** A room now uses `content`: its visual set and its content set are held (released by releaseContent). */
  holdContent(content) {
    if (content?.vs) this.plugins?.hold?.(content.vs);
    if (content && content.vanilla === false) this.plugins?.holdContent?.(content.cs);
  }

  /** A room no longer uses `content`. */
  releaseContent(content) {
    if (content?.vs) this.plugins?.release?.(content.vs);
    if (content && content.vanilla === false) this.plugins?.releaseContent?.(content.cs);
  }

  /**
   * room.setMode (header "Gameplay plugins"): host-only, before the match. An official mode of the room's type sets its
   * difficulty (and leaves a plugin mode); a mode of the room's content set (content.modes, the room's type) becomes
   * content.modeId — its difficulty the room's. Like a difficulty change it un-readies the other humans.
   */
  setMode(session, { modeId }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    // 赛事房模式/难度由管理员统一固定。
    if (room.variant === 'tournament') return fail(ERR.BAD_MSG, msg('赛事房模式由管理员统一控制'));
    if (room.match) return fail(ERR.ROOM_STARTED);
    if (room.versionVote) return fail(ERR.VERSION_VOTE);
    // a laddered room (规程's solo): any official mode of the version's room mode; the room's difficulty follows it
    // (极速模拟's FAST counts as 标准 FUNNY for the difficulty-keyed parts of the room)
    const laddered = this.laddered(room.version, room.mode);
    const ladder = laddered ? this.versionModes(room.version, room.mode).find((m) => m.id === modeId) : null;
    if (ladder) {
      const difficulty = DIFFICULTIES.includes(ladder.difficulty) ? ladder.difficulty : 'FUNNY';
      if (room.modeId === ladder.id && room.difficulty === difficulty && !room.content?.modeId) return OK;
      room.modeId = ladder.id;
      room.difficulty = difficulty;
      if (room.content?.modeId) { const rest = { ...room.content }; delete rest.modeId; room.content = Object.freeze(rest); }
      this.dropReplay(room, session.playerId);
      for (const s of room.seats) if (s && !s.isBot && s.playerId !== room.hostId) s.ready = false;
      this.broadcastState(room);
      return OK;
    }
    // a laddered room's official modes are the ones above: mode_single_<difficulty> is no mode there (规程 has none)
    const official = laddered ? undefined : DIFFICULTIES.find((d) => modeIdFor(room.mode, d) === modeId);
    let difficulty = room.difficulty;
    let content = room.content;
    if (official) {
      // the room's version offers it (header "Official versions")
      if (!this.offered(room.version, room.mode).includes(official)) return fail(ERR.BAD_TARGET, 'not a mode of this version');
      difficulty = official;
      if (content?.modeId) { const rest = { ...content }; delete rest.modeId; content = Object.freeze(rest); }
    } else {
      const mode = Array.isArray(content?.modes) ? content.modes.find((m) => m && m.id === modeId) : null;
      if (!mode) return fail(ERR.BAD_TARGET, 'not a mode of this room');
      if (mode.roomMode !== room.mode) return fail(ERR.BAD_TARGET, `a mode of ${mode.roomMode} rooms`);
      if (DIFFICULTIES.includes(mode.difficulty)) difficulty = mode.difficulty;
      if (content.modeId !== modeId) content = Object.freeze({ ...content, modeId });
    }
    if (difficulty === room.difficulty && content === room.content) return OK;
    this.dropReplay(room, session.playerId);
    room.difficulty = difficulty;
    room.content = content;
    for (const s of room.seats) if (s && !s.isBot && s.playerId !== room.hostId) s.ready = false;
    this.broadcastState(room);
    return OK;
  }

  /**
   * room.contentReady { cs, ok? } (header "Gameplay plugins"): the member's page has loaded and checked the room's content
   * set (`ok: false`: it could not). Recorded for the room's current set only — a page that checked an older one is
   * answered OK and changes nothing — and only for the page that is there: a session whose socket is gone, or a message
   * that waited on the room's queue across a disconnect of its seat (`ctx.from`: the seat's generation when it was
   * queued), is answered OK and writes nothing (the page that comes back checks the set again).
   * @param {import('./net.js').Session} session @param {{ cs: string, ok?: boolean }} msg
   * @param {{ from?: { seat: Seat, gen: number } | null } | null} [ctx]
   */
  contentReady(session, { cs, ok }, ctx = null) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (!room.needsContent || room.content?.cs !== cs) return OK;
    if (!session.connected) return OK;
    const seat = room.seatOf(session.playerId) || room.watcherOf(session.playerId);
    if (!seat) return OK;
    if (ctx && ctx.from && (ctx.from.seat !== seat || ctx.from.gen !== (seat.contentGen || 0))) return OK;
    if (ok !== false && room.content?.trusted && room.seatOf(session.playerId) && seat.consentCs !== cs) return fail(ERR.PLUGIN_CONSENT);
    const state = ok === false ? 'failed' : 'ready';
    if (seat.content === state) return OK;
    seat.content = state;
    if (state === 'failed') this.log.warn(`[lobby] ${room.code} ${session.name}: the room's content ${cs.slice(0, 8)} did not load or check on that page`);
    this.broadcastState(room);
    return OK;
  }

  /** Each live session consents only for its own seat and the current cs. Reconnect keeps the seat. */
  consent(session, {cs,accept}) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    const seat = room.seatOf(session.playerId);
    if (!seat || seat.isBot) return fail(ERR.SPECTATOR);
    if (!session.connected || !room.content?.trusted || room.content.cs !== cs) return fail(ERR.PLUGIN_CONSENT);
    if (room.match) return fail(ERR.ROOM_STARTED);
    const changed = (seat.consentCs === cs) !== accept;
    seat.consentCs = accept ? cs : null;
    if (changed) seat.content = null;
    if (!accept) { seat.ready = false; seat.content = null; }
    this.broadcastState(room);
    return OK;
  }

  // ---------------------------------------------------------------------------------------------------
  // Official versions (header "Official versions")
  // ---------------------------------------------------------------------------------------------------

  /**
   * The server's default version (a room created without one, the settings outside a room). When the configured one's
   * data failed to load: 第二期下半 if enabled, else the first enabled version that loads (server/versions.js welcome
   * marks the same one the default).
   */
  defaultVersion() {
    const v = this.versions;
    const id = v?.defaultId ?? DEFAULT_VERSION;
    if (!v || this.versionAvailable(id)) return id;
    if (v.isEnabled(DEFAULT_VERSION)) return DEFAULT_VERSION;
    return v.ids.find((x) => this.versionAvailable(x)) ?? id;
  }

  /** Does this server offer the version `id`? @param {unknown} id */
  versionEnabled(id) { return this.versions ? this.versions.isEnabled(id) : id === DEFAULT_VERSION; }

  /**
   * Can a room play the enabled version `id` now? Another version's data loads on first use (a room of it loads it
   * anyway); a failed load is remembered (server/versions.js available), and such a version is never offered again.
   * @param {string} id
   */
  versionAvailable(id) { return id === DEFAULT_VERSION || typeof this.versions?.available !== 'function' || this.versions.available(id); }

  /** A room's content base for a version: the vanilla content for 第二期下半, else the version's own. @param {string} v */
  baseContent(v) {
    if (v === DEFAULT_VERSION || !this.versions) return this.vanilla;
    return this.versions.content(v) || null;
  }

  /**
   * The difficulties a version offers a room mode (DIFFICULTIES for 第二期下半 / a server without versions).
   * @param {string} v @param {string} mode @returns {readonly string[]}
   */
  offered(v, mode) {
    if (!this.versions || v === DEFAULT_VERSION) return DIFFICULTIES;
    return this.versions.offered(v, /** @type {'solo' | 'coop'} */ (mode));
  }

  /** The official modes of a version's room mode (versions.modesOf), [] without the service. */
  versionModes(v, mode) { return this.versions?.modesOf?.(v, /** @type {'solo' | 'coop'} */ (mode)) ?? []; }

  /** Does a room of this version and mode keep its own mode id (规程's solo ladder; versions.laddered)? */
  laddered(v, mode) { return v !== DEFAULT_VERSION && !!this.versions?.laddered?.(v, /** @type {'solo' | 'coop'} */ (mode)); }

  /**
   * A laddered room's official mode: `asked` when the version offers it, else the first mode of `difficulty` (sortId
   * order: 标准 → 规程等级1, 险境 → 规程等级5 …), else the first mode.
   * @param {string} v @param {string} mode @param {string} difficulty @param {string | null} asked
   */
  ladderMode(v, mode, difficulty, asked) {
    const list = this.versionModes(v, mode);
    return list.find((m) => m.id === asked)?.id ?? list.find((m) => m.difficulty === difficulty)?.id ?? list[0]?.id ?? null;
  }

  /**
   * 房间开局该用哪个官方模式 id（**按房间版本校验**，2026-11-25）。
   *
   * 背景：`modeIdFor(mode, difficulty)` 只会拼出 `mode_single_<难度>` / `mode_multi_<难度>`，
   * 而有些版本的官方模式不是这个命名：
   *   · 规程·序列Ⅰ 的单人全是阶梯模式（`mode_single_15/16…`），`mode_single_normal/hard/abyss` 一个都没有；
   *   · 第一期 / 第二期上半 / 第二期下半的 ABYSS 单人没有对应模式（它们也不提供该难度）。
   * 旧代码在**恢复房间**时只会退回 `modeIdFor()`（因为 `room.modeId` 没进存档），于是宿主拒绝建局：
   * `Match: mode mode_single_abyss is unavailable in act3autochess@V3_1` —— 玩家的对局直接丢失。
   *
   * @param {any} room
   * @returns {string | null}
   */
  officialModeId(room) {
    const asked = (room && (room.content?.modeId || room.modeId)) || null;
    const fallback = modeIdFor(room.mode, room.difficulty);
    let list = [];
    try { list = this.versionModes(room.version, room.mode) || []; } catch { list = []; }
    if (!Array.isArray(list) || !list.length) return asked || fallback;
    if (asked && list.some((m) => m && m.id === asked)) return asked;
    // 该版本没有 `asked`：按难度挑它的官方式模式，再不行用它列表里的第一个
    const byDiff = list.find((m) => m && m.difficulty === room.difficulty);
    if (byDiff && byDiff.id) return byDiff.id;
    const naive = list.find((m) => m && m.id === fallback);
    if (naive) return naive.id;
    return (list[0] && list[0].id) || asked || fallback;
  }

  /**
   * Does this version's solo use the official per-round timers (`config.version.rules.soloTimed`)? 第二期下半, a server
   * without the versions service, and a version whose data cannot be read: no.
   * @param {string} id
   */
  versionSoloTimed(id) {
    if (!id || id === DEFAULT_VERSION || !this.versions) return false;
    try {
      const data = this.versions.data(id);
      return data?.config?.version?.rules?.soloTimed === true;
    } catch (e) {
      this.log.error(`[lobby] the solo timer of ${id} failed`, e);
      return false;
    }
  }

  /**
   * `d`, or the difficulty the version offers instead: the highest below it, else its lowest (终极 → 绝境).
   * @param {string} v @param {string} mode @param {string} d
   */
  fallbackDifficulty(v, mode, d) {
    const offered = this.offered(v, mode);
    if (!offered.length || offered.includes(d)) return d;
    const below = DIFFICULTIES.slice(0, Math.max(0, DIFFICULTIES.indexOf(d))).reverse().find((x) => offered.includes(x));
    return below || offered[0];
  }

  /**
   * room.proposeVersion { version } (host, before the match): a lone active human switches at once, else the seated
   * humans vote (header "Official versions").
   */
  proposeVersion(session, { version }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.spectatorOf(session.playerId)) return fail(ERR.SPECTATOR);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    // 赛事房版本由管理员统一固定（第三期下半），房间内不能发起切换。
    if (room.variant === 'tournament') return fail(ERR.BAD_MSG, msg('赛事房版本由管理员统一控制'));
    if (room.match) return fail(ERR.ROOM_STARTED);
    // 「深渊回响」只玩默认版本（第二期下半）：`create` 早就拒绝了这种组合，这里以前**漏了**——
    // 深潜房能通过 room.proposeVersion 被切到第一期下半，于是「建房时不许、进房后随便切」，
    // 而深渊的模板 / 怪物池 / 词条都是按默认版本标定的，切过去只会数值漂移。
    // 维护者 2026-11-08：「深潜房里那个版本标签也不该显示」—— 界面不再给入口，服务端也必须堵住。
    // 2026-12-27：深渊回响已适配全部正式版本；仍按 shared/versions.js 的 ECHO_VERSIONS 白名单校验
    if (room.variant === 'deepecho' && !echoVersionSupported(version)) {
      return fail(ERR.VERSION_UNSUPPORTED, msg('「深渊回响」不支持该版本'));
    }
    if (!this.versionEnabled(version)) return fail(ERR.VERSION_UNKNOWN);
    if (!this.offered(version, room.mode).length) return fail(ERR.VERSION_UNSUPPORTED, `${version} has no ${room.mode} rooms`);
    if (version === room.version) return fail(ERR.ALREADY);
    if (room.versionVote) return fail(ERR.VERSION_VOTE);
    const now = this.now();
    // 版本提议频率/冷却：管理员/服主豁免（同一人自测时来回切换版本会被 300ms / 5s 卡住）
    if (session.adminId !== true
      && (now - room.versionProposeAt < this.opts.versionProposeGapMs || now < room.versionRetryAt)) return fail(ERR.RATE);
    const humans = room.activeHumans();
    if (humans.some((s) => !s.connected)) return fail(ERR.NOT_READY);
    if (!this.versionAvailable(version)) return fail(ERR.VERSION_UNSUPPORTED, 'the data of this version is not available');
    room.versionProposeAt = now;
    // the room's plugins must resolve on the target (the server owner's policy, a plugin refused there)
    const ids = (room.content?.plugins || []).filter((p) => !p.auto).map((p) => p.id);
    if (ids.length) {
      const r = this.resolveContent(room, ids, this.pluginSettings(room.content), version);
      if ('error' in r) return fail(ERR.VERSION_UNSUPPORTED, `the room's plugins do not apply to ${version}: ${r.detail || r.error}`);
    }
    this.dropReplay(room, session.playerId);
    if (humans.length === 1) return this.applyVersion(room, version, 'alone');
    room.versionVoteSeq = room.versionVoteSeq >= 2 ** 31 ? 1 : room.versionVoteSeq + 1;
    const id = room.versionVoteSeq;
    const ms = Math.max(0, Number(this.opts.versionVoteMs) || 0);
    const timer = setTimeout(() => {
      const run = () => { if (!room.disposed && room.versionVote?.id === id) this.voidVersionVote(room, 'expired'); };
      // in order with the room's messages when something of the room is still pending (header "Gameplay plugins")
      if (room.queue.pending > 0) this.queueEvent(room, run); else run();
    }, ms);
    timer.unref?.();
    room.versionVote = { id, proposerId: session.playerId, version, voters: humans.map((s) => s.playerId), agreed: new Set([session.playerId]), expiresAt: now + ms, timer };
    this.log.info(`[lobby] ${room.code} version vote #${id} → ${version} (${humans.length} voters)`);
    this.broadcastState(room);
    return OK;
  }

  /** room.versionVote { voteId, agree } (a voter): a decline cancels the vote, the last agreement switches. */
  versionVote(session, { voteId, agree }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.spectatorOf(session.playerId)) return fail(ERR.SPECTATOR);
    const vote = room.versionVote;
    if (!vote) return fail(ERR.WRONG_PHASE);
    if (vote.id !== voteId) return fail(ERR.BAD_TARGET, 'vote changed');
    if (!vote.voters.includes(session.playerId)) return fail(ERR.BAD_TARGET, 'not a voter');
    this.dropReplay(room, session.playerId);
    if (!agree) {
      this.voidVersionVote(room, 'declined', session.name);
      return OK;
    }
    if (vote.agreed.has(session.playerId)) return OK;
    vote.agreed.add(session.playerId);
    if (vote.voters.every((id) => vote.agreed.has(id))) return this.applyVersion(room, vote.version, 'vote');
    else this.broadcastState(room);
    return OK;
  }

  /** room.cancelVersionVote { voteId } (host): the vote ends, the room keeps its version. */
  cancelVersionVote(session, { voteId }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.spectatorOf(session.playerId)) return fail(ERR.SPECTATOR);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    if (!room.versionVote) return fail(ERR.WRONG_PHASE);
    if (room.versionVote.id !== voteId) return fail(ERR.BAD_TARGET, 'vote changed');
    this.dropReplay(room, session.playerId);
    this.voidVersionVote(room, 'cancelled');
    return OK;
  }

  /**
   * End the room's open version vote without a switch and tell its members (header "Official versions"): `declined`
   * (by `name`; every member), `expired` (every member), `members` (a seat or the host changed, a voter dropped, a match
   * started; every member), `cancelled` (by the host; everyone but the host). A declined or expired vote holds the next
   * proposal back versionRetryMs. room.state is broadcast — but for `members`: every such caller broadcasts it next.
   * @param {Room} room @param {'declined' | 'expired' | 'members' | 'cancelled'} reason @param {string} [name]
   * @param {any[] | null} [also] extra sessions to toast even though they are no longer in the room's seats /
   *   spectators (a spectator that has just sat down: its spectator row was dropped first)
   */
  voidVersionVote(room, reason, name = '', also = null) {
    const vote = room.versionVote;
    if (!vote) return;
    clearTimeout(vote.timer);
    room.versionVote = null;
    if (reason === 'declined' || reason === 'expired') room.versionRetryAt = this.now() + this.opts.versionRetryMs;
    this.log.info(`[lobby] ${room.code} version vote #${vote.id} ended (${reason})`);
    if (room.disposed) return;
    if (reason !== 'members') this.broadcastState(room);
    const text = reason === 'declined' ? msg('{name}拒绝了切换版本', { name })
      : reason === 'expired' ? msg('切换版本投票已超时，房间版本未改变')
        : reason === 'cancelled' ? msg('创建者取消了切换版本投票')
          : msg('同盟成员有变动，切换版本投票已取消');
    const toast = { t: 'm.toast', kind: reason === 'cancelled' ? 'info' : 'warn', ...wireMessage(text) };
    if (reason !== 'cancelled') {
      this.broadcastRoom(room, toast);
      if (Array.isArray(also)) for (const s of also) { try { if (s) sendSession(s, toast); } catch { /* ignore */ } }
      return;
    }
    for (const s of [...room.seats, ...room.spectators]) if (s && !/** @type {any} */ (s).isBot && s.playerId !== room.hostId) this.sendToPlayer(room, s.playerId, toast);
  }

  /** The per-plugin settings of a room content's plugins (to resolve the same choice again). */
  pluginSettings(content) {
    /** @type {Record<string, Record<string, unknown>>} */
    const out = {};
    for (const p of content?.plugins || []) if (p.settings && typeof p.settings === 'object') out[p.id] = { ...p.settings };
    return out;
  }

  /**
   * Switch the room to `version` (header "Official versions"): its difficulty, its content (the version's base with the
   * room's plugins composed again — a gameplay failure preserves the original room), every member's page loading it, the other humans
   * un-readied, the whole result replay and every human seat's stored settings dropped, a seat card neither the
   * cross-period roster nor the new content has dropped (cardAllowed: an official operator's card stays). Broadcast.
   * @param {Room} room @param {string} version @param {'vote' | 'alone'} how
   */
  applyVersion(room, version, how) {
    if (room.versionVote) { clearTimeout(room.versionVote.timer); room.versionVote = null; }
    const before = room.content;
    let next = this.baseContent(version);
    const ids = (before?.plugins || []).filter((p) => !p.auto).map((p) => p.id);
    if (ids.length) {
      const r = this.resolveContent(room, ids, this.pluginSettings(before), version);
      if ('content' in r && r.content) next = r.content;
      else if (room.modded) {
        // A changed plugin or a newly full pool during the vote must not silently turn the match vanilla.
        this.broadcastState(room);
        return 'error' in r ? r : fail(ERR.VERSION_UNSUPPORTED);
      } else this.warnOnce(`[lobby] ${room.code} plugins (${ids.join(', ')}) dropped on the switch to ${version}: ${'error' in r ? r.error : '?'}${'detail' in r && r.detail ? ` (${r.detail})` : ''}`);
    }
    room.version = version;
    // 「不限时」 belongs to a timed solo only (header): a co-op room, or a version whose solo is not timed, drops it.
    // Switching between the two 第一期 versions keeps it.
    if (room.mode !== 'solo' || !this.versionSoloTimed(version)) room.soloUnlimited = false;
    room.difficulty = this.fallbackDifficulty(version, room.mode, room.difficulty);
    room.modeId = this.laddered(version, room.mode) ? this.ladderMode(version, room.mode, room.difficulty, room.modeId) : null;
    room.content = next;
    this.holdContent(next);
    this.releaseContent(before);
    room.pluginsChanged = null;
    room.pluginNoticeKeys = {};
    room.replay = null;
    for (const s of [...room.seats, ...room.spectators]) {
      if (!s || /** @type {any} */ (s).isBot) continue;
      const seat = /** @type {Seat} */ (s);
      seat.content = null;
      seat.consentCs = null;
    }
    for (const s of room.seats) {
      if (!s || s.isBot) continue;
      if (s.playerId !== room.hostId) s.ready = false;
      s.loadout = null; s.ops = null; s.notOwned = null; s.diy = null;
      s.loadoutCs = null; s.notOwnedCs = null; s.diyCs = null;
      if (s.card && !this.cardAllowed(room, s.card)) s.card = null;
    }
    this.log.info(`[lobby] ${room.code} version → ${version} (${how})`);
    this.roomListCache = null;
    this.broadcastState(room);
    return OK;
  }

  addBot(session) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    if (room.match) return fail(ERR.ROOM_STARTED);
    // 赛事房必须是 4 名真人队员，不能用 AI 补位（维护者 2026-12-21）。
    if (room.variant === 'tournament') return fail(ERR.BAD_MSG, msg('赛事房不能加入 AI 队友'));
    this.dropReplay(room, session.playerId);
    if (room.mode === 'solo') return fail(ERR.ROOM_FULL, 'solo rooms cannot have AI teammates');
    // 同一个网络地址能挂的 AI 队友总数（跨房间累计），防止用一堆机器人占满 CPU。
    // 管理员/服主豁免这次限流：维护期自测（尤其 5–20 人房）需要一次加很多 AI，
    // 被「操作过于频繁」挡住就没法测试（玩家就是管理员本人）。
    if (this.opts.maxBotsPerAddr > 0 && session.adminId !== true) {
      const key = session.limitKey;
      if (key && this.countBots(key) >= this.opts.maxBotsPerAddr) {
        this.limitWarn(`AI teammate limit (${this.opts.maxBotsPerAddr}) reached for ${session.addr}`);
        return fail(ERR.RATE, 'too many AI teammates from your network');
      }
    }
    const idx = room.freeSeat();
    if (idx < 0) return fail(ERR.ROOM_FULL);
    const used = new Set(room.seats.filter((s) => s && s.isBot).map((s) => s.name));
    const name = BOT_NAMES.find((n) => !used.has(n)) || `AI·${idx + 1}`;
    let playerId;
    do playerId = 'ai_' + randomBytes(4).toString('hex'); while (room.seatOf(playerId));
    room.seats[idx] = { seat: idx, playerId, name, isBot: true, ready: true, connected: true, left: false };
    this.broadcastState(room);
    return OK;
  }

  removeBot(session, { seat }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    if (room.match) return fail(ERR.ROOM_STARTED);
    this.dropReplay(room, session.playerId);
    const target = room.seats[seat];
    if (!target || !target.isBot) return fail(ERR.BAD_TARGET, 'seat does not hold an AI');
    room.seats[seat] = null;
    this.broadcastState(room);
    return OK;
  }

  /** Host removes another human before the match (header: room.kick). */
  kick(session, { seat, playerId }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    if (room.match) return fail(ERR.ROOM_STARTED);
    this.dropReplay(room, session.playerId);
    const target = room.seats[seat];
    if (!target || target.left) return fail(ERR.BAD_TARGET, 'seat holds no player');
    if (target.isBot) return fail(ERR.BAD_TARGET, 'seat holds an AI (room.removeBot)');
    // 2026-12-12（维护者：管理员不能被踢出房间）：身份门（adminId）或管理员座位都豁免。
    // 用 msg() 而不是裸 detail：服务端会同时下发 detailMsg，旧客户端也能翻成正确提示。
    // 先按**当前座位**判管理员，再看 playerId：房主端缓存了旧 playerId（管理员重连后换了 id）时，
    // 仍要回「管理员不能被移出房间」，而不是笼统的「座位已换人 / 无效的目标」。
    if (this.isAdminMember(room, target.playerId)) return fail(ERR.BAD_TARGET, msg('管理员不能被移出房间'));
    if (target.playerId !== playerId) return fail(ERR.BAD_TARGET, 'seat changed hands'); // the confirmed player left meanwhile
    if (target.playerId === session.playerId) return fail(ERR.BAD_TARGET, 'cannot kick yourself');
    const kicked = this.registry.byId(target.playerId);
    const wasHere = !!kicked && kicked.roomCode === room.code;
    const replay = this.replayFor(room, target.playerId);
    this.removeMember(room, target.playerId, { reason: 'kicked' });
    if (wasHere) {
      if (kicked.connected) sendSession(kicked, { t: 'room.closed', reason: 'kicked' });
      else { kicked.notice = 'kicked'; kicked.pendingResult = replay; }
    }
    this.log.info(`[lobby] ${room.code} ${target.name} removed by the host`);
    return OK;
  }

  /** 房主进入/退出「匹配队友」：匹配期间暂停 15 分钟解散计时。 */
  matchmaking(session, intent) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    if (room.match) return fail(ERR.ROOM_STARTED);
    // 注意：参数不要叫 `msg` —— 会遮住模块导入的 msg() 文案助手。
    const on = !!(intent && intent.on);
    if (on === room.matchmaking) return OK;
    // 赛事房不参与匹配：队伍由后台绑定、固定 4 名队员，不能拉路人凑桌（取消匹配仍放行，清理旧状态）。
    if (on && room.variant === 'tournament') return fail(ERR.BAD_MSG, msg('赛事房不能匹配队友'));
    // 后台维护开关：关闭「匹配队友」时不能进入匹配队列（取消匹配不受影响，免得房间卡在队列里）。
    // 管理员/服主无视该开关（只看身份 adminId，不要求验证码；同 create 处）。
    if (on && session.adminId !== true && !maintenanceGate().match) return fail(ERR.MATCH_DISABLED);
    if (on) {
      const humans = room.activeHumans();
      if (humans.some((s) => s.playerId !== room.hostId && (!s.connected || !s.ready))) {
        return fail(ERR.NOT_READY, 'all players must be ready before matchmaking');
      }
    }
    const now = this.now();
    if (on) {
      room.matchmaking = true;
      room.matchmakingAt = now;
      room.matchmakingStartedAt = now;
      this.log?.info?.('[lobby] ' + room.code + ' 开始匹配队友，暂停解散计时');
    } else {
      const started = Number(room.matchmakingStartedAt) || now;
      room.matchmaking = false;
      room.matchmakingAt = 0;
      room.matchmakingStartedAt = 0;
      // 暂停计时：把匹配期间的时间补回房间寿命，剩余时间不被消耗
      const elapsed = Math.max(0, now - started);
      room.createdAt = (Number(room.createdAt) || now) + elapsed;
      if (room.lastMatchEndAt) room.lastMatchEndAt = Number(room.lastMatchEndAt) + elapsed;
      this.log?.info?.('[lobby] ' + room.code + ' 取消匹配，恢复解散计时（暂停 ' + Math.round(elapsed / 1000) + 's）');
    }
    this.broadcastState(room);
    return OK;
  }

  /**
   * room.quickMatch（大厅「多人匹配」）：一键参与匹配。
   *
   * 本服是 30 个独立节点进程，每个节点的 Lobby 只认识自己那批房间，所以这里**不做跨节点配对**：
   * 候选来自本节点「公开同盟 + 匹配中 + 还缺人」的房间，凑不到就自己开一间并立刻进入匹配状态，
   * 由既有的 matchmaking 超时（MATCHMAKING_TIMEOUT_MS）或「人满即开」负责开局。
   * 跨节点配对需要一套共享队列（参考版的 server/matchmaking.js + cluster/lobby.js），
   * 那是另一个量级的改动，见 MAINTENANCE.md「多人匹配」一节。
   *
   * 语义：已经在房间里就用 SESSION_IN_USE 拒绝（页面侧只在大厅显示这个按钮，正常不会撞上）。
   *
   * ★ 2026-11-02 维护者要求移植参考版「多人匹配」屏下方的设置项，所以这里多了两个维度
   *   （参考版 ui/matchmaking.js 的 `matchScope`）：
   *   - `seats`：'four'（只要标准 {MAX_SEATS} 人同盟，默认）/ 'multi'（只要 5–20 人的多人同盟）/
   *     'both'（两种都行，人最多的优先）。
   *   - `rules`：'standard'（只要没改过规则的，默认）/ 'experimental'（只要改过规则的）/
   *     'both'。改过规则 = `room.experimental` 非空（复活、敌人倍率、人数上限那些）。
   *   两个维度都用在**筛选候选**上；自己开房时按 `seats` 决定人数、按 `rules` 决定是否带实验性选项。
   *   参考版还有服务端队列与 30 秒确认入场，我们这边没有（见上面那段说明），
   *   所以这里只做「筛 + 自己开」，不做队列。
   */
  quickMatch(session, { difficulty, seats, rules, variant, version } = {}) {
    // 「深渊回响」（深潜）：自己的匹配池。深潜房只和深潜房配，普通房永远进不来（反之亦然）。
    const wantVariant = variant === 'deepecho' ? 'deepecho' : null;
    // 版本也是匹配池的一维（2026-12-05，第三期下半）：大厅选的版本带进匹配，不会把人配进另一个版本的
    // 匹配房，也不会把两个版本的人凑进同一局；不传版本的旧客户端按本服默认版本。
    const wantVersion = typeof version === 'string' && version ? version : this.defaultVersion();
    if (session.adminId !== true && !maintenanceGate().match) return fail(ERR.MATCH_DISABLED);
    if (this.roomOf(session)) return fail(ERR.SESSION_IN_USE, 'already in a room');
    const asked = DIFFICULTIES.includes(difficulty) ? difficulty : null;
    // 人数范围：'multi' 只找多人同盟，'both' 两种都要，其余（含不传）按标准的 MAX_SEATS 人同盟
    // 「深渊回响」的池子固定 4 人 + 标准规则：客户端就算带上了普通房的 5–20 人 / 实验规则参数，
    // 这里也一律按 4 人 / 标准处理（否则深潜房 capacity 永远不满足 >4，玩家会一直等不到人）。
    const seatsEff = wantVariant === 'deepecho' ? 'four' : seats;
    const rulesEff = wantVariant === 'deepecho' ? 'standard' : rules;
    const wantMulti = seatsEff === 'multi' || seatsEff === 'both';
    const wantFour = seatsEff !== 'multi';
    // 规则：'experimental' 只找改过规则的，'both' 都要，其余（含不传）只要标准规则的
    const wantExperimental = rulesEff === 'experimental' || rulesEff === 'both';
    const wantStandard = rulesEff !== 'experimental';
    const fitsSeats = (room) => (wantFour && room.capacity === MAX_SEATS) || (wantMulti && room.capacity > MAX_SEATS);
    // 「改过规则」必须用 experimentalRuleChanged，不能只看 `!!room.experimental`：
    // 容量 4 的房间也会带一个 experimental 对象（playerCapacity 恒在），
    // 直接判断会把所有普通房都当成实验房，标准规则就永远匹配不到人。
    const fitsRules = (room) => {
      const custom = experimentalRuleChanged(room.experimental);
      return (wantStandard && !custom) || (wantExperimental && custom);
    };
    // 1) 找一间正在匹配、还缺人、且在公开列表上的房间：人最多的优先（更快凑满开局）
    let best = null;
    for (const room of this.rooms.values()) {
      if (!room.matchmaking || room.mode !== 'coop') continue;
      if ((room.variant === 'deepecho') !== (wantVariant === 'deepecho')) continue;
      // 同名版本才算同一个池（room.state.version 缺省 = 第二期下半）
      if ((room.version || DEFAULT_VERSION) !== wantVersion) continue;
      if (!this.roomOpen(room)) continue;
      // ★ 2026-11-28：roomOpen 现在也包含「已开局但还能观战」的房 —— 多人匹配**绝不能**把人配进去，
      //   它只该匹配「还没开局、有空位」的房（否则 join 会拿 ROOM_STARTED）。
      if (room.match) continue;
      if (asked && room.difficulty !== asked) continue;
      if (!fitsSeats(room) || !fitsRules(room)) continue;
      if (!best || room.activeHumans().length > best.activeHumans().length) best = room;
    }
    if (best) {
      const res = this.join(session, { code: best.code });
      if (!res || !res.error) return { ok: true, reply: { code: best.code, joined: true } };
    }
    // 2) 没有可加入的房间：**排队等**，不替玩家建房。
    //    维护者 2026-11-02 明确要求：没人匹配时玩家就停在多人匹配界面等人，
    //    不要给他开一间房让他在房间里等 —— 那样看起来像「已经在房间里了」，
    //    而且他会看不到自己在所有节点里排第几位。
    // ★ 2026-11-21：把建房者大厅选的版本带进队列（房间默认版本 = 他所在大厅的版本）
    const queued = this.quickEnqueue(session, {
      difficulty: asked, seats, rules, wantMulti, wantFour, wantExperimental, variant: wantVariant,
      version: wantVersion,
    });
    // 排队失败（游客 / 维护开关）要原样返回，不能套进 reply，否则前端只看得到 ok:true
    if (queued && queued.error) return queued;
    return { ok: true, reply: queued };
  }

  /**
   * 多人匹配的节点内排队（维护者 2026-11-02）：没人可加入时不建房，先把玩家放进队列，
   * 前端停在「搜寻中」界面轮询 `room.quickState`。
   *
   * 成形条件（`sweepQuickQueue`）：同一个池（难度 + 人数 + 规则）里等够 `capacity` 个人；
   * 或者最老的一个人已经等满 `MATCHMAKING_TIMEOUT_MS`（照既有超时语义：到点了就开局，
   * 不能再让一个人无限等下去）。成形后由第一个人当房主建房，其余人加入，然后**立刻开局**
   * （`forceStartMatchmaking`），这样玩家点完确认就直接进对局，不用再在房间里点开始。
   */
  quickEnqueue(session, { difficulty, seats, rules, wantMulti, wantFour, wantExperimental, variant = null, version = null }) {
    // 以前靠 create() 顺带拒绝游客；现在没人匹配时不再建房，所以这里要自己拦一道，
    // 否则游客会排进队列、等 2 分钟超时才发现开不了局。
    //
    // ★ 但要把「真游客」和「身份还在路上」分开：刷新后立刻点「多人匹配」时，
    //   accountToken 可能还没送到服务端（session.accountId 空）。那不是游客，
    //   直接回 BAD_MSG 会让玩家只看到一句「无效的请求」（BAD_MSG 的通用文案），
    //   完全看不出该怎么办。口径与 join() 一致：身份在途 → IDENTITY_PENDING，
    //   客户端等 sp-account-token 到了重新握手再试一次。
    if (session.guest) return fail(ERR.BAD_MSG, msg('游客不能参与多人匹配，请先登录'));
    if (!session.accountId) return fail(ERR.IDENTITY_PENDING, 'account identity not received yet');
    if (!this.quickQueue) this.quickQueue = new Map();
    const ticket = `q${(this.quickSeq = (this.quickSeq || 0) + 1)}${Math.random().toString(36).slice(2, 8)}`;
    const capacity = wantMulti && !wantFour ? MULTI_SEAT_DEFAULT : MAX_SEATS;
    const entry = {
      ticket,
      playerId: session.playerId,
      session,
      difficulty: difficulty ?? null,
      seats: seats ?? null,
      rules: rules ?? null,
      // 「深渊回响」（深潜）：池键多一维，深潜与普通同盟不混坐
      variant: variant === 'deepecho' ? 'deepecho' : null,
      // ★ 2026-11-21：建房者大厅选的版本（建房时作为 askedVersion 用）
      // 2026-12-05：版本同时是池键的一维（sweepQuickQueue），不传按本服默认版本
      version: typeof version === 'string' && version ? version : this.defaultVersion(),
      // 池键：难度 + 人数 + 规则。'standard' / 'experimental' 不能混坐（规则不一样打不了）。
      capacity,
      standard: !wantExperimental,
      createdAt: Date.now(),
    };
    this.quickQueue.set(ticket, entry);
    this.log?.info?.(`[lobby] 多人匹配排队 ${session.name || session.playerId} 难度=${difficulty || '任意'} ${capacity}人${variant === 'deepecho' ? ' 深潜' : ''}`);
    return { queued: true, ticket, state: this.quickQueueState(entry) };
  }

  /** 一条排队票据的对外状态：还在等（位置 / 队列人数 / 还差几人），或已成局（房间码）。 */
  quickQueueState(entry) {
    if (entry.room) {
      return { state: 'matched', code: entry.room.code, difficulty: entry.room.difficulty, capacity: entry.room.capacity };
    }
    const pool = [...(this.quickQueue?.values() || [])]
      .filter((x) => !x.room && x.difficulty === entry.difficulty && x.capacity === entry.capacity && x.standard === entry.standard
        && (x.variant || null) === (entry.variant || null) && (x.version || null) === (entry.version || null))
      .sort((a, b) => a.createdAt - b.createdAt);
    const waiting = pool.length;
    const position = pool.findIndex((x) => x.ticket === entry.ticket) + 1;
    return {
      state: 'queued',
      difficulty: entry.difficulty,
      capacity: entry.capacity,
      position: position || 1,
      waiting,
      need: Math.max(0, entry.capacity - waiting),
      elapsedMs: Date.now() - entry.createdAt,
    };
  }

  /** 前端轮询：还我这条票据的状态。票据不在队列里了（成局后已转成房间）就看分配结果。 */
  quickState(session, { ticket } = {}) {
    const entry = this.quickQueue?.get(ticket);
    if (!entry) {
      const done = this.quickDone?.get(ticket);
      if (done?.error) return { ok: true, reply: { state: 'failed', reason: done.error } };
      if (done) return { ok: true, reply: { state: 'matched', code: done.code, difficulty: done.difficulty, capacity: done.capacity } };
      return fail(ERR.ROOM_NOT_FOUND, 'queue ticket unknown');
    }
    if (entry.playerId !== session.playerId) return fail(ERR.BAD_MSG, 'not your ticket');
    return { ok: true, reply: this.quickQueueState(entry) };
  }

  /** 玩家点了「取消匹配」：把他从队列里拿掉。 */
  quickLeave(session, { ticket } = {}) {
    const entry = this.quickQueue?.get(ticket);
    if (!entry) return { ok: true, reply: { state: 'left' } };
    if (entry.playerId !== session.playerId) return fail(ERR.BAD_MSG, 'not your ticket');
    this.quickQueue.delete(ticket);
    this.log?.info?.(`[lobby] 多人匹配取消排队 ${session.name || session.playerId}`);
    return { ok: true, reply: { state: 'left' } };
  }

  /** 每秒扫一次队列：够人就成形，等太久的也成形。 */
  sweepQuickQueue() {
    if (!this.quickQueue?.size) return;
    const now = Date.now();
    if (!this.quickDone) this.quickDone = new Map();
    // 断线 / 已经进了别的房间的票据直接丢掉
    for (const [ticket, entry] of this.quickQueue) {
      const alive = entry.session?.connected !== false;
      if (!alive || this.roomOf(entry.session)) this.quickQueue.delete(ticket);
    }
    const pools = new Map();
    for (const entry of this.quickQueue.values()) {
      // 池键：难度 + 人数 + 规则 + 模式（深潜/同盟）+ 版本（2026-12-05，第三期上下各自成局）
      const key = `${entry.difficulty || 'any'}|${entry.capacity}|${entry.standard ? 'std' : 'exp'}|${entry.variant || 'std'}|${entry.version || ''}`;
      if (!pools.has(key)) pools.set(key, []);
      pools.get(key).push(entry);
    }
    for (const pool of pools.values()) {
      pool.sort((a, b) => a.createdAt - b.createdAt);
      const capacity = pool[0].capacity;
      const oldest = now - pool[0].createdAt;
      const full = pool.length >= capacity;
      if (!full && oldest < MATCHMAKING_TIMEOUT_MS) continue;
      const group = pool.slice(0, Math.max(1, Math.min(pool.length, capacity)));
      this.formQuickMatch(group);
    }
    // 成局结果留着给前端取一次，5 分钟后清掉
    for (const [ticket, done] of this.quickDone) {
      if (now - done.at > 5 * 60_000) this.quickDone.delete(ticket);
    }
  }

  /** 把一组排队玩家变成一间真正的房间，并立刻开局。 */
  formQuickMatch(group) {
    const host = group[0];
    if (!host?.session?.connected) { this.quickQueue.delete(host?.ticket); return; }
    // 建房要带人数（多人同盟）与规则（改过规则就带上，否则标准房）
    const wantCapacity = host.capacity > MAX_SEATS ? host.capacity : null;
    const experimental = wantCapacity
      ? experimentalOptions({ ...EXPERIMENTAL_DEFAULTS, playerCapacity: wantCapacity })
      : (host.standard ? null : experimentalOptions({ ...EXPERIMENTAL_DEFAULTS, revivalEnabled: true }));
    const made = this.create(host.session, { mode: 'coop', difficulty: host.difficulty ?? undefined, experimental, variant: host.variant || null, ...(host.version ? { version: host.version } : {}) });
    if (made && made.error) {
      // 建房失败（维护开关关掉了建房、账号冲突……）：**把这一组放掉**，不要留在队列里
      // 每秒重试 —— 那只会刷日志，而玩家永远等不到房间。用 quickDone 告诉前端原因。
      this.log?.warn?.(`[lobby] 多人匹配建房失败，解散这组（${group.length} 人）: ${made.error}`);
      for (const entry of group) {
        this.quickQueue.delete(entry.ticket);
        this.quickDone.set(entry.ticket, { error: made.error, at: Date.now() });
      }
      return;
    }
    const room = this.roomOf(host.session);
    if (!room) return;
    try { if (this.listable(room)) this.setListed(host.session, { listed: true }); } catch { /* ignore */ }
    for (const entry of group.slice(1)) {
      try { this.join(entry.session, { code: room.code }); } catch { /* ignore */ }
    }
    // 所有人都进房了：直接开局（凑满的意义就是马上能打），不等房主再点开始
    this.quickQueue.delete(host.ticket);
    for (const entry of group.slice(1)) this.quickQueue.delete(entry.ticket);
    for (const entry of group) {
      this.quickDone.set(entry.ticket, { code: room.code, difficulty: room.difficulty, capacity: room.capacity, at: Date.now() });
    }
    this.log?.info?.(`[lobby] 多人匹配成局 ${room.code}（${group.length} 人${room.variant === 'deepecho' ? ' 深潜' : ''}）`);
    try { this.forceStartMatchmaking(room); } catch (e) { this.log?.warn?.('[lobby] 匹配开局失败 ' + (e && e.message)); }
  }

  start(session) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.variant === 'tournament') {
      // 点开始前先把后台刚改的版本 / 难度 / 实验性 / 人数 / 种子同步到房间（规则变了会清空准备）。
      try { this.syncTournamentRooms(); } catch { /* ignore */ }
      // 赛事房由管理员开始游戏；管理员可以是普通观战/隐身观战，不必坐座位（维护者 2026-12-21）。
      if (session.adminId !== true) return fail(ERR.NOT_HOST, msg('赛事房由管理员开始游戏'));
    } else if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    if (room.match) return fail(ERR.ROOM_STARTED);
    // 后台维护开关：关闭「开始游戏」时，已建好的房间也不能开局（房主先看到提示，页面侧同时会把按钮置灰）。
    // 管理员/服主无视该开关（只看身份 adminId，不要求验证码；同 create 处）。
    if (session.adminId !== true && !maintenanceGate().start) return fail(ERR.START_DISABLED);
    if (room.versionVote) return fail(ERR.VERSION_VOTE);
    const humans = room.activeHumans();
    // 赛事房必须「队伍人数」名队员全部入场才能开始；不接受 AI 凑数。
    if (room.variant === 'tournament' && humans.length !== room.capacity) {
      return fail(ERR.NOT_READY, msg('赛事房需要 {n} 名队员全部入场后才能开始', { n: room.capacity }));
    }
    if (room.content?.trusted && humans.some(s => s.consentCs !== room.content.cs)) return fail(ERR.PLUGIN_CONSENT);
    if (room.variant === 'tournament') {
      // 赛事房：全体队员（含队长）全部在线并准备就绪，管理员才能开始。
      // 队长现在和队员一样点「准备就绪」—— 房主没有「开始游戏」按钮，开局只在管理后台。
      if (humans.some((s) => !s.connected)) return fail(ERR.NOT_READY, msg('有队员已离线，无法开始赛事'));
      if (humans.some((s) => !s.ready)) return fail(ERR.NOT_READY, msg('还有队员没有准备就绪，无法开始赛事'));
    } else {
      for (const s of humans) {
        if (s.playerId !== room.hostId && (!s.connected || !s.ready)) return fail(ERR.NOT_READY);
      }
    }
    // a room with gameplay plugins, or of another official version, starts once every player's page has loaded and checked
    // its content (the host's too)
    if (room.needsContent && humans.some((s) => s.content !== 'ready')) return fail(ERR.CONTENT_NOT_READY);
    const bots = room.seats.filter((s) => s && s.isBot);
    if (humans.length < 1 || (room.mode === 'solo' && (humans.length !== 1 || bots.length > 0))) {
      return fail(ERR.BAD_MSG, 'invalid seat configuration');
    }
    const key = session.limitKey || null;
    // 同网段同时对局数上限：管理员/服主豁免（维护期要能同时开多局自测）
    if (key && this.opts.maxMatchesPerAddr > 0 && session.adminId !== true
      && this.countRooms((r) => !!r.match && r.matchKey === key) >= this.opts.maxMatchesPerAddr) {
      this.limitWarn(`match limit (${this.opts.maxMatchesPerAddr}) reached for ${session.addr}`);
      return fail(ERR.RATE, 'too many running matches from your network');
    }
    // ★ 2026-12-10（断点续玩）：崩溃 / 重启打断的单人深潜，房间留着最后一个检查点。
    //   点「开始」= 从那个检查点继续，而不是从第 1 层重来（NKSL 实测：深度 56 的一局被 version-hang
    //   打断，玩家重进只看到一间准备阶段的房，检查点也没了）。不可续时照常开新局。
    const resumed = this.startSavedRun(room, key);
    if (resumed) return resumed;
    return this.startMatch(room, key);
  }

  /**
   * 后台直接开始一间**赛事房**（管理员不必在房内，也不必占观战位）。
   * 只允许 tournament 房；要求「队伍人数」名真人全部入场且就绪（与 start() 的赛事判定一致）。
   * @param {string} code
   */
  startByAdmin(code) {
    const room = this.rooms.get(String(code || '').trim().toUpperCase());
    if (!room) return fail(ERR.ROOM_NOT_FOUND);
    if (room.variant !== 'tournament') return fail(ERR.BAD_MSG, 'only tournament rooms can be started from the admin panel');
    if (room.match) return fail(ERR.ROOM_STARTED);
    if (room.versionVote) return fail(ERR.VERSION_VOTE);
    // 后台点「开始游戏」前先把刚改的配置同步到房间；版本/难度/实验性/人数变了会让队员重新准备。
    try { this.syncTournamentRooms(); } catch { /* ignore */ }
    const blocker = this.tournamentStartBlocker(room);
    if (blocker) {
      // 有人没准备 / 没到齐 / 掉线：给房间里的玩家弹「请准备」提示，后台同时收到 NOT_READY。
      // 节点座位预算不是玩家的问题，不要误弹准备提示。
      if (blocker.reason !== 'node-capacity') this.promptTournamentReady(room, blocker.reason);
      return fail(blocker.error, blocker.detail);
    }
    // 全员准备：清掉之前的准备提示，再开这一局。
    room.tournamentReadyPrompt = null;
    // ★ 2026-12-31：赛事房因宿主异常结束留下的续玩检查点，管理员再点开始时接着上一局；没有则照常新开。
    const resumed = this.startSavedRun(room, null);
    if (resumed) return resumed;
    return this.startMatch(room, null) || fail(ERR.INTERNAL);
  }

  /**
   * 赛事房能不能开始：满员 + 全员在线 + 全员准备（有内容集时还要全部载入）。
   * 返回 null 表示可以；否则 { error, reason, detail }。后台「开始游戏」和 HTTP 开始接口共用。
   * @param {Room} room
   */
  tournamentStartBlocker(room) {
    if (!room || room.variant !== 'tournament') {
      return { error: ERR.BAD_MSG, reason: 'room', detail: 'only tournament rooms can be started from the admin panel' };
    }
    // 单节点赛事座位预算：服务端结算的战场数上限，防止两间 20 人房压在同一节点。
    const nodeUsed = this.tournamentNodeSeatLoad(room);
    const nodeNeed = Number(room.capacity) || room.seats.filter(Boolean).length;
    if (nodeUsed + nodeNeed > TOURNAMENT_NODE_SEAT_BUDGET) {
      return {
        error: ERR.NOT_READY, reason: 'node-capacity',
        detail: msg('本节点赛事对局容量已满（已用 {used} / 上限 {budget} 个座位，本队需要 {need} 个）；请把其中一队换到其他节点后再开始', {
          used: nodeUsed, budget: TOURNAMENT_NODE_SEAT_BUDGET, need: nodeNeed,
        }),
      };
    }
    const humans = room.activeHumans();
    if (humans.length !== room.capacity) {
      return { error: ERR.NOT_READY, reason: 'missing', detail: msg('赛事房需要 {n} 名队员全部入场后才能开始', { n: room.capacity }) };
    }
    if (humans.some((s) => !s.connected)) {
      return { error: ERR.NOT_READY, reason: 'offline', detail: msg('有队员已离线，无法开始赛事') };
    }
    if (humans.some((s) => !s.ready)) {
      return { error: ERR.NOT_READY, reason: 'unready', detail: msg('还有队员没有准备就绪，无法开始赛事') };
    }
    if (room.needsContent && humans.some((s) => s.content !== 'ready')) {
      return { error: ERR.CONTENT_NOT_READY, reason: 'content', detail: null };
    }
    return null;
  }

  /**
   * 给赛事房里还没准备的玩家发一次「准备」提示（room.state.tournamentReadyPrompt）。
   * 客户端只在**自己没准备**且房间未开局时弹窗；已经准备的人不会被打扰。
   * @param {Room} room @param {string} [reason] 'missing' | 'offline' | 'unready' | 'content'
   */
  promptTournamentReady(room, reason = 'unready') {
    if (!room || room.variant !== 'tournament' || room.disposed || room.match) return false;
    const id = (Number(room.tournamentReadyPrompt?.id) || 0) + 1;
    room.tournamentReadyPrompt = { id, at: this.now(), reason: String(reason || 'unready') };
    this.broadcastState(room);
    return true;
  }

  /**
   * 这间房点「开始」时，是不是该**接着上一局**打（崩溃 / 重启打断的单人深潜）。
   *
   * 判据（与 persister.keepResume 落引用时同一条，逐条再验一遍）：
   *   * 房间确实留着 `savedCheckpoint`（只有单人深潜被异常打断才会留）；
   *   * 引用的那一刻还在 24 小时保存窗口里（窗口与 `soloResumeWindowMs` 同一条）；
   *   * 房间里仍然只有**这一个**真人，而且就是中断时座位上的那个人 —— 换人 / 多人都不续，
   *     否则等于把别人的存档交给现在坐在这个座位上的人。
   * 返回 null 表示「不续，照常开新局」；返回 Promise 表示已经在恢复（失败也会回退到新开一局）。
   * @param {any} room @param {string | null} [key]
   * @returns {Promise<object> | null}
   */
  startSavedRun(room, key = null) {
    const ref = room && room.savedCheckpoint;
    if (!ref || typeof ref.id !== 'string' || !this.persistence?.resumeSavedRun) return null;
    const at = Number(ref.at) || 0;
    if (!(at > 0) || this.now() > at + this.soloResumeWindowMs(room)) {
      room.savedCheckpoint = null;                 // 窗口已过：引用作废，下一轮 flush 连带删掉检查点
      return null;
    }
    const humans = (Array.isArray(room.seats) ? room.seats : []).filter((s) => s && !s.isBot && !s.left);
    const savedSeats = Array.isArray(ref.seats) ? ref.seats : null;
    if (savedSeats) {
      // ★ 2026-12-31：普通对局的异常续玩只认原班人马（按座位顺序；同一账号换了 playerId 也算同一人）。
      //   有人离开 / 换人 / 多出新人时不续，摘掉引用照常开新局，避免把别人的存档带进来。
      const all = (Array.isArray(room.seats) ? room.seats : []).filter((s) => s && !s.isBot);
      const same = all.length === savedSeats.length && humans.length === all.length
        && savedSeats.every((ss, i) => {
          const s = humans[i];
          if (!ss || !s) return false;
          if (ss.playerId && ss.playerId === s.playerId) return true;
          const sess = this.registry?.byId?.(s.playerId) || null;
          const acct = String((sess && sess.accountId) ?? (s.accountId ?? ''));
          return !!(ss.accountId && acct && String(ss.accountId) === acct);
        });
      if (!same) { room.savedCheckpoint = null; return null; }
    } else {
      if (humans.length !== 1) return null;
      const seat = humans[0];
      const sess = this.registry?.byId?.(seat.playerId) || null;
      const samePerson = !ref.playerId || ref.playerId === seat.playerId
        || (!!ref.accountId && ref.accountId === String((sess && sess.accountId) ?? (seat.accountId ?? '')));
      if (!samePerson) { room.savedCheckpoint = null; return null; }
    }
    this.log.info(`[lobby] ${room.code} 点开始：从保存的检查点继续上一局（回合 ${Number(ref.round) || 0}）`);
    return Promise.resolve(this.persistence.resumeSavedRun(room, key, room.matchKeys))
      .then((ok) => {
        if (ok) return OK;
        // 检查点读不回来（store 掉了 / 版本不符）：不能让「开始」变成一个死按钮，照常新开一局。
        this.log.warn(`[lobby] ${room.code}: the saved run could not be resumed, starting a new match`);
        return this.startMatch(room, key);
      });
  }

  /**
   * Any seated player may open or cancel the vote (issue #854); the match owns the vote, the per-seat cooldown and the
   * setup replacement itself. A spectator has no seat and therefore nothing to reroll.
   */
  rerollSetup(session, msg, cancel = false) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.spectatorOf(session.playerId)) return fail(ERR.SPECTATOR);
    // 赛事房禁止「重刷本局」（维护者 2026-12-21）。这里的 `msg` 是第二个参数（消息对象），不能用 msg()。
    if (room.variant === 'tournament') return fail(ERR.BAD_MSG, '赛事房不能重刷本局');
    const method = cancel ? 'cancelSetupReroll' : 'requestSetupReroll';
    if (!room.match || typeof room.match[method] !== 'function') return fail(ERR.WRONG_PHASE);
    return this.callMatch(room, method, session.playerId, cancel ? msg.voteId : msg.setupRevision) || fail(ERR.INTERNAL);
  }

  /**
   * room.loadout (DESIGN §16): check the operator loadout — and its per-operator 潜能 / 练度 `ops` (0.2.2) — against the
   * game data, store both on the session and the seat, and — while a match runs — hand them to the match (accepted only
   * during INFO_CHECK, see the header). Either part refused: nothing is stored.
   */
  loadout(session, { entries, ops }) {
    const room = this.roomOf(session);
    // checked against the room's own data: a room with gameplay plugins knows its plugins' operators (header "Gameplay plugins")
    const data = this.dataFor(room);
    const res = checkLoadout(entries, (id) => lookup('chess', id, data));
    if (!res || res.error) return fail(res && isErrCode(res.error) ? res.error : ERR.BAD_MSG, res && res.detail);
    const ids = opsCharIds(data);
    const resOps = checkLoadoutOps(ops, (id) => ids.has(id), (id) => charPotentialChanges(data, id));
    if (!resOps || resOps.error) return fail(resOps && isErrCode(resOps.error) ? resOps.error : ERR.BAD_MSG, resOps && resOps.detail);
    const loadout = freezeLoadout(res.loadout);
    const opsSet = freezeOps(resOps.ops);
    const cs = this.settingsCs(room, session.playerId);
    session.loadout = loadout;
    session.ops = opsSet;
    session.loadoutCs = cs;
    if (!room) return OK;
    const seat = room.seatOf(session.playerId);
    if (seat) { seat.loadout = loadout; seat.ops = opsSet; seat.loadoutCs = cs; }
    if (!room.match || !seat) return OK; // a spectator's loadout stays on its session, never reaching the match
    if (typeof room.match.setLoadout !== 'function') return fail(ERR.ROOM_STARTED, 'stored for the next match');
    let r;
    try {
      // Preserve named defaults for prep merging: normalisation drops them, but they mean reset this operator.
      r = ruleOption(room.content?.rules, 'prepLoadout') === 'prep'
        ? room.match.setLoadout(session.playerId, entries, ops)
        : room.match.setLoadout(session.playerId, loadout, opsSet);
    } catch (e) {
      this.log.error(`[lobby] ${room.code} match.setLoadout threw`, e);
      return fail(ERR.INTERNAL);
    }
    // a match in a match host answers later (header "Gameplay plugins")
    if (r && typeof r.then === 'function') return Promise.resolve(r).then(matchAnswer, () => fail(ERR.INTERNAL));
    return matchAnswer(r);
  }

  /**
   * room.ownership (0.2.0 补位): keep the droppable chess of the not-owned list, store it on the session and the seat
   * (see the header). A running match never takes it: it keeps the list its seat had at its start.
   */
  ownership(session, { notOwned }) {
    const room = this.roomOf(session);
    const data = this.dataFor(room);
    const res = checkNotOwned(notOwned, (id) => lookup('chess', id, data));
    if (!res || res.error) return fail(ERR.BAD_MSG, res && res.detail);
    const list = Object.freeze(res.notOwned.slice());
    const cs = this.settingsCs(room, session.playerId);
    session.notOwned = list;
    session.notOwnedCs = cs;
    if (!room) return OK;
    const seat = room.seatOf(session.playerId);
    if (seat) { seat.notOwned = list; seat.notOwnedCs = cs; }
    if (room.match && seat) return fail(ERR.ROOM_STARTED, 'stored for the next match');
    return OK;
  }

  /**
   * room.diy (0.2.0 自选编队): keep the legal picks (checkDiyPicks against the data and KITTED_CHARS — the room's own in a
   * room with gameplay plugins), store them on the session and the seat (see the header). A running match never takes
   * them: it keeps the picks its seat had at its start.
   */
  diy(session, { picks, version }) {
    const room = this.roomOf(session);
    const res = checkDiyPicks(picks, { data: this.dataFor(room), kitted: this.kittedFor(room) });
    if (!res || !('ok' in res)) return fail(ERR.BAD_MSG, res && res.detail);
    // 按版本分键（维护者 2026-11-16）：规程 5/6 阶各 6 槽、二期各 2 槽，混在一张表里会互相裁掉。
    // 版本取客户端上报的那一版（它校验用的就是这版数据），没有就退回房间版本、再退回默认。
    const diySlug = (() => {
      const want = typeof version === 'string' ? version : null;
      for (const id of [want, room ? room.version : null, DEFAULT_VERSION]) {
        if (typeof id === 'string' && id) return versionSlug(versionById(id) || { id, dir: '' });
      }
      return 'act2autochess';
    })();
    // 墓碑（维护者 2026-11-18）：本版显式清空过的槽位随 picks 一起存进该版本的 bucket —— 否则
  // `pickDiyFor` 无法区分「没设过」和「设成了空」，清空会回退成第二期下半那份（玩家只能把那边也删掉才正常）。
  const cleared = Array.isArray(res.cleared) ? res.cleared : [];
  const frozen = freezeDiy(res.picks);
  const kept = storeDiyFor(session.diy, diySlug, cleared.length ? Object.freeze({ ...frozen, [DIY_CLEARED]: Object.freeze(cleared) }) : frozen);
    const cs = this.settingsCs(room, session.playerId);
    session.diy = kept;
    session.diyCs = cs;
    if (!room) return OK;
    const seat = room.seatOf(session.playerId);
    if (seat) { seat.diy = kept; seat.diyCs = cs; }
    if (room.match && seat) return fail(ERR.ROOM_STARTED, 'stored for the next match');
    return OK;
  }

  /**
   * room.skins (docs/SKINS.md): store the appearances this player chose for their operators, on the session and the
   * seat, and hand them to a running match. A waiting room is shown a changed map (room.state seats[].skins: its seat
   * cards wear them — header 干员皮肤).
   *
   * Unlike room.loadout there is no phase gate. The loadout is frozen at INFO_CHECK because it changes what a unit
   * *does*; a skin changes only what it looks like, and it is public — a teammate switching model mid-match is
   * harmless, and the next `m.public` broadcast carries it to everyone.
   */
  skins(session, { skins }) {
    const room = this.roomOf(session);
    // the operators of the room's content, and every 名片干员 of the cross-period roster (DESIGN §37.325: a seat card of
    // another period wears its outfit; a match start still keeps only the room's, seatSettings) — the room's data is read
    // only for an id the roster lacks
    const official = this.officialCardIds();
    let ids = null;
    const kept = freezeSkins(skins, (id) => official.has(id) || (ids ??= operatorCharIds(this.dataFor(room))).has(id));
    if (!kept) return fail(ERR.BAD_MSG, 'bad skin selection');
    session.skins = kept;
    if (!room) return OK;
    const seat = room.seatOf(session.playerId);
    if (seat) {
      const changed = !sameSkins(seat.skins, kept);
      seat.skins = kept;
      // the waiting room's seat cards wear them (room.state seats[].skins, header); a match shows them in its m.public
      if (changed && !room.match) this.broadcastState(room);
    }
    if (!room.match || !seat) return OK;
    if (typeof room.match.setSkins !== 'function') return fail(ERR.ROOM_STARTED, 'stored for the next match');
    return matchAnswer(this.callMatch(room, 'setSkins', session.playerId, kept));
  }

  /**
   * 名片干员 (room.card): the operator whose portrait fills the player's seat card — cardAllowed (an operator of the
   * cross-period roster, or a card candidate of the room's content; outside a room, of the server's default version's),
   * '' for none. Kept on the session and the seat; a change is broadcast to the room. Cosmetic: accepted in any phase,
   * never touches a match.
   */
  card(session, { charId }) {
    const room = this.roomOf(session);
    if (charId && !this.cardAllowed(room, charId)) return fail(ERR.BAD_MSG, 'unknown operator');
    session.card = charId || null;
    const seat = room ? room.seatOf(session.playerId) : null;
    if (seat && seat.card !== session.card) {
      seat.card = session.card;
      this.broadcastState(room);
    }
    return OK;
  }

  /**
   * The cross-period 名片干员 roster's charIds (DESIGN §37.325): data/card-roster.json of the server's data
   * (shared/cardRoster.js parseCardRoster, parsed once per data object) — an empty set when the data has none.
   * @returns {Set<string>}
   */
  officialCardIds() {
    return parseCardRoster(this.safeData()[CARD_ROSTER])?.ids ?? NO_CARD_IDS;
  }

  /**
   * May a seat card show `charId` in `room` (header 名片干员)? An operator of the cross-period roster — asked first, so
   * an official operator never loads a version's data — or a card candidate of the room's content (outside a room, of
   * the server's default version).
   * @param {Room | null} room @param {string} charId
   */
  cardAllowed(room, charId) {
    return this.officialCardIds().has(charId) || cardCharIds(this.dataFor(room)).has(charId);
  }

  /**
   * The game data of a room's content (header "Gameplay plugins", "Official versions"): its content set's, else its
   * version's — outside a room, the server's default version's —, else the server's. Another version's data that cannot
   * be read is logged and nothing (every check then refuses), never 第二期下半's.
   * @param {Room | null} room
   */
  dataFor(room) {
    if (room?.modded) {
      try {
        const d = this.plugins?.dataOf?.(room.content.cs);
        if (d) return d;
      } catch (e) { this.log.error(`[lobby] ${room.code} content data failed`, e); }
    }
    const v = room ? room.version : this.defaultVersion();
    if (v !== DEFAULT_VERSION) {
      try {
        const d = this.versions?.data(v);
        if (d) return d;
        this.warnOnce(`[lobby] the data of ${v} is not available`);
      } catch (e) { this.log.error(`[lobby] ${room?.code ?? '----'} the data of ${v} failed`, e); }
      return Object.freeze({});
    }
    return this.safeData();
  }

  /** The operators a 自选 slot may field in a room (its content set's list, else the vanilla one). @param {Room | null} room */
  kittedFor(room) {
    if (room?.modded) {
      try {
        const k = this.plugins?.kittedOf?.(room.content.cs);
        if (Array.isArray(k)) return k;
      } catch (e) { this.log.error(`[lobby] ${room.code} content 自选 list failed`, e); }
    }
    return KITTED_CHARS;
  }

  /**
   * The content a setting stored now is checked for: the room's cs, else (outside a room) the server's default version's
   * — the vanilla one unless the server's default is another version. @param {Room | null} room
   */
  csOf(room) { return room?.content?.cs ?? this.baseContent(this.defaultVersion())?.cs ?? this.vanilla?.cs ?? null; }

  /**
   * The stamp of a setting a player sends now (loadout / ownership / diy): csOf(room) — but in a room whose pages must
   * load its content (needsContent) only once the sender's page reported that content ready; before, UNVERIFIED_CS: the
   * page may still show another version's data, whose chess ids name other operators (header "Official versions").
   * A player who switches to a spectator seat keeps that report on the spectator record (becomeSpectator), so a setting
   * sent while watching stays on the room's cs. The seat they take again starts without one.
   * @param {Room | null} room @param {string} playerId
   */
  settingsCs(room, playerId) {
    if (!room || !room.needsContent) return this.csOf(room);
    const seat = room.seatOf(playerId) || room.spectatorOf(playerId);
    return seat && /** @type {any} */ (seat).content === 'ready' ? this.csOf(room) : UNVERIFIED_CS;
  }

  /**
   * The data a setting stamped with `cs` was checked against: the vanilla data, a version's, a content set's — null when
   * none is known (an unverified stamp, a set no longer kept). @param {string | null} cs
   */
  dataOfCs(cs) {
    if (!cs || cs === UNVERIFIED_CS) return null;
    if (this.vanilla && cs === this.vanilla.cs) return this.safeData();
    try {
      const v = this.versions?.dataOfCs?.(cs);
      if (v) return v;
      const p = this.plugins?.dataOf?.(cs);
      if (p) return p;
    } catch (e) { this.log.error(`[lobby] the data of content ${String(cs).slice(0, 8)} failed`, e); }
    return null;
  }

  /**
   * A human seat's stored settings for a match of `room` (header "Gameplay plugins", the design study's §6.9): kept as
   * they are when they were checked for the room's content; filtered to its data otherwise — an id it does not know is
   * dropped, the rest kept (never the whole setting refused). A loadout or 干员持有 list checked for another data set also
   * loses every chess id whose operator (charId) differs between the two (header "Official versions": chess ids are
   * reused across versions); in a room of another version than 第二期下半, one whose data is unknown (an unverified
   * stamp) is dropped whole.
   * @param {Room} room @param {Seat} s @param {Readonly<Record<string, any>>} data
   */
  seatSettings(room, s, data) {
    const cs = this.csOf(room);
    const vanillaCs = this.vanilla?.cs ?? null;
    const other = (checked) => !!cs && (checked ?? vanillaCs) !== cs;
    const versioned = room.version !== DEFAULT_VERSION;
    let loadout = s.loadout || null;
    let ops = s.ops || null;
    let notOwned = s.notOwned || null;
    let diy = s.diy || null;
    // 版本切换后座位上的设置会被清空，等页面重新发送 room.diy；若玩家在重发到达前就开局，
    // 回退到会话里按版本分键保存的 picks（下面按房间版本取平表并对房间数据重新校验）。
    if (!diy) diy = this.registry?.byId?.(s.playerId)?.diy || null;
    const chess = (id) => lookup('chess', id, data);
    /** the chess ids of `from` whose operator is the room data's too (null `from`: every id) */
    const sameOperator = (from, id) => !from || (lookup('chess', id, from)?.charId ?? null) === (chess(id)?.charId ?? undefined);
    if (loadout && other(s.loadoutCs)) {
      const from = this.dataOfCs(s.loadoutCs ?? vanillaCs);
      const keep = {};
      if (from || !versioned) {
        for (const [id, e] of Object.entries(loadout)) {
          if (!sameOperator(from, id)) continue;
          const r = checkLoadout({ [id]: { skill: e.skill, ...(e.module != null ? { module: e.module } : {}) } }, chess);
          if (r && !r.error && r.loadout[id]) keep[id] = r.loadout[id];
        }
      }
      loadout = freezeLoadout(keep);
      const ids = opsCharIds(data);
      const changes = (x) => charPotentialChanges(data, x);
      const keepOps = {};
      for (const [id, e] of Object.entries(ops || {})) {
        // a 潜能 that changes nothing on this content's operator (a plugin's char_x_ without a curve) is dropped, its 练度
        // kept — as the page's sanitizeOps does (public/js/ui/loadoutModel.js)
        const one = changes(id) === false ? { cultivate: e.cultivate } : { potential: e.potential, cultivate: e.cultivate };
        const r = checkLoadoutOps({ [id]: one }, (x) => ids.has(x), changes);
        if (r && !r.error && r.ops[id]) keepOps[id] = r.ops[id];
      }
      ops = freezeOps(keepOps);
    }
    if (notOwned && other(s.notOwnedCs)) {
      const from = this.dataOfCs(s.notOwnedCs ?? vanillaCs);
      const r = from || !versioned ? checkNotOwned(notOwned.filter((id) => sameOperator(from, id)), chess) : null;
      notOwned = r && !r.error ? Object.freeze(r.notOwned.slice()) : null;
    }
    if (diy) {
      // 自选编队按版本分键存（session.diy / seat.diy 是 { [slug]: picks }）：
      // 必须先取出**房间版本**那一份平表，再按房间数据重新校验。
      // 以前这里直接 checkDiyPicks({ ...diy }) 把整张分键表当 picks —— 版本键不是 DIY 槽位，
      // 于是只要 diyCs 和房间内容集不一致（大厅默认版本配的、进另一个版本/插件房），整份 picks 被清空，
      // 开局就没有自选干员（玩家反馈 2026-12-24）。
      const diySlug = versionSlug(versionById(room.version) || { id: room.version, dir: '' });
      const flat = pickDiyFor(diy, diySlug);
      if (other(s.diyCs)) {
        const r = flat ? checkDiyPicks({ ...flat }, { data, kitted: this.kittedFor(room) }) : null;
        diy = r && 'ok' in r ? freezeDiy(r.picks) : null;
      } else {
        diy = flat;
      }
    }
    // 干员皮肤 (docs/SKINS.md): the skinId lives in a cosmetic overlay, not the content set, but the KEY is an operator
    // of this room. A charId the content does not have is dropped; a map that is no longer a plain charId→skinId
    // selection is left off the seat rather than handed to the match.
    let skins = null;
    if (s.skins && typeof s.skins === 'object') {
      const ids = operatorCharIds(data);
      const res = checkSkinSelection(s.skins, (id) => ids.has(id));
      if (res.ok) skins = Object.freeze({ ...res.skins });
    }
    return { loadout, ops, notOwned, diy, skins };
  }

  /**
   * Extra fields of every `welcome` (net.js): the operators a 自选 slot may field (shared/diy.js `kitted`) and the
   * server's content identity (header "Content identity").
   */
  welcomeInfo() {
    let info;
    if (!this.vanilla) info = { diyKitted: KITTED_CHARS };
    else {
      let n;
      try { n = Number(this.plugins?.unofficial?.()) || 0; } catch { n = 0; }
      info = { diyKitted: KITTED_CHARS, content: n > 0 ? { vanilla: this.vanilla.cs, plugins: n } : { vanilla: this.vanilla.cs } };
      // Catalogue metadata, never part of a room or match; omitted when no loaded plugin publishes a notice.
      if (this.plugins?.hasNotices?.()) info.content.notices = true;
    }
    // the official versions (header "Official versions"): only when the server offers more than 第二期下半, so a
    // welcome from a server narrowed to that version alone stays without `versions`
    let versions = null;
    try { versions = this.versions?.welcome?.() || null; } catch (e) { this.log.error('[lobby] the versions list failed', e); }
    if (versions) info.versions = versions;
    // Omitted when the switch is off, so a welcome from a normal server stays identical.
    if (this.testEnabled === true) info.testMode = true;
    // Omitted at the default (2), so a welcome from a normal server stays identical; the client falls back to
    // MAX_SPECTATORS. A welcomeInfo() call with no lobby options (a catalogue probe) has none.
    const seats = this.opts?.maxSpectators;
    if (seats != null && seats !== MAX_SPECTATORS) info.maxSpectators = seats;
    return info;
  }

  /**
   * ★ 2026-12-02（玩家：换到另一台已登录的设备，物资调配处显示的还是本机配置）：
   * `session.diy` 是**按版本分键**的（`{ <slug>: { slotId: pick } }`，见 `diy()` 里的 `storeDiyFor`），
   * 而客户端的 `diy` 是扁平的一版。`welcome` 要发的是**这台设备当前这一版**的那份，
   * 所以这里给出该会话所在房间（没有房间时用默认版）对应的 slug。
   * @param {any} session @returns {string}
   */
  diySlugOf(session) {
    try {
      const room = this.roomOf(session);
      const id = room?.version || DEFAULT_VERSION;
      return versionSlug(versionById(id) || { id, dir: '' });
    } catch {
      return versionSlug(versionById(DEFAULT_VERSION) || { id: DEFAULT_VERSION, dir: '' });
    }
  }

  /** 该会话在 `slug` 这一版的自选编队 picks（扁平），供 welcome 下发。 @param {any} map @param {string} slug */
  pickDiyFor(map, slug) {
    return pickDiyFor(map, slug);
  }

  // ---------------------------------------------------------------------------------------------------
  // Match wiring
  // ---------------------------------------------------------------------------------------------------

  /** Is this room's match run in a match host (another official version / a content plugin set)? */
  matchIsHosted(room) {
    if (!room) return false;
    if (room.modded) return !!this.hosts;
    return room.version !== DEFAULT_VERSION && !!this.versionHosts;
  }

  /** @param {Room} room @param {string | null} [key] per-network limit key of the starter */
  /**
   * 开一局。
   *
   * `restore`（server/persist/persister.js 的 restoreLocal）—— 从检查点**恢复**的一局：
   * 用它自己存下来的座位、seed 和局号，并用 `apply(match)` 代替 `start()`。
   *
   * ★ 2026-11-02：这个参数以前**不存在**，于是 persister 里写好的 restoreLocal 是死代码
   *   （它按 4 个参数调用，而这里只收 2 个），进程重启后对局一律被 abortRestoredMatch 丢掉 ——
   *   玩家看到的就是「服务器重启导致对局中断，同盟已返回等待室」，点按钮回同盟，没法继续打。
   */
  startMatch(room, key = null, keys = null, { restore = null } = {}) {
    if (room.matchmaking) {
      room.matchmaking = false;
      room.matchmakingAt = 0;
      room.matchmakingStartedAt = 0;
      notifyPartyLeave(room);
    }
    if (room.test && !this.testEnabled) return fail(ERR.TEST_DISABLED);
    // another official version's match runs in that version's match host — never here, where every module singleton
    // holds 第二期下半's data (header "Official versions"); a test that gave its own MatchClass runs it in place
    const versioned = room.version !== DEFAULT_VERSION;
    if (versioned && !(room.modded ? this.hosts : this.versionHosts) && this.MatchClass === DefaultMatch) {
      this.log.error(`[lobby] ${room.code} has no match host for ${room.version}`);
      return fail(ERR.INTERNAL, 'no match host for this version');
    }
    // (room.start refuses during a vote; a start from elsewhere voids it)
    if (room.versionVote) this.voidVersionVote(room, 'members');
    const host = room.seatOf(room.hostId);
    if (host) host.ready = true;
    // the room's data: its content set's in a room with gameplay plugins (header "Gameplay plugins")
    const data = this.dataFor(room);
    // ★ 恢复时座位取自检查点（restore.seats），不重新从房间算 —— 那局的座位/卡池/练度
    //   必须和存档一致，否则恢复出来的局面和玩家的记忆对不上。
    const seats = restore ? restore.seats : room.seats.filter(Boolean).map((s) => {
      // a setting checked for another content is filtered to this room's data (header "Gameplay plugins")
      const own = s.isBot ? null : this.seatSettings(room, s, data);
      return {
        seat: s.seat, playerId: s.playerId, name: s.name, isBot: s.isBot, connected: s.connected,
        // DESIGN §16: the human's checked operator loadout and (0.2.2) per-operator 潜能 / 练度 (bots fight with the defaults)
        loadout: own ? own.loadout : null,
        ops: own ? own.ops : null,
        // 0.2.0 补位: the chess the human marked as not owned (bots own every operator)
        notOwned: own ? own.notOwned : null,
        // 0.2.0 自选编队: the human's checked DIY picks (bots field no 自选 piece [ASSUMED])
        // 自选编队已在 seatSettings 里按房间版本取出平表并校验（见 Lobby.diy）。
        diy: own ? own.diy : null,
        // 干员皮肤 (docs/SKINS.md): the appearances the human wears, keyed by operator charId (bots always default)
        skins: own ? own.skins : null,
        // 本服：管理员标记必须一起传下去 —— PlayerState 用 seat.admin 得出 ps.admin，
        // Match.applyTestCommand 靠它放行游戏内管理员工具。这里曾经漏掉，
        // 结果管理员一开局 ps.admin 就是 false，每个 g.test 都回 TEST_FORBIDDEN。
        //
        // ★ 不能只信 seat.admin：房间从存档兜底恢复（fallbackRoom）时，历史上丢过这个字段，
        //   坏值还会被写回存档，于是「房间明明是我建的、前端也显示已授权，开场后却没权限」。
        //   这里以**当前会话**为准重新算一遍：session 还在（人连着）就用它的 admin；
        //   人不在（AI 托管/掉线）才退回座位上的旧值。
        admin: (() => {
          // 赛事房：只有 owner 能用对局内工具，且后台可整体关闭（默认允许）。
          if (room.variant === 'tournament' && this.tournamentConfig(true).allowOwnerTools === false) return false;
          const sess = this.registry?.byId ? this.registry.byId(s.playerId) : null;
          if (sess) {
            if (room.variant === 'tournament' && sess.accountRole !== 'owner') return false;
            return sess.admin === true;
          }
          // 会话不在（AI 托管 / 掉线）：座位上的 admin 已经是 onHello 按 owner-only 算过的值。
          return s.admin === true;
        })(),
        // 管理员**身份**（账号角色 owner/admin，不看 tools.game 与验证码）：维护者 2026-11-05
        // 要求管理员无视所有惩罚机制（挂机移出 / 消极游戏）。seat.admin 在 hello 里同步的是身份门，
        // 这里优先用会话的 adminId，人不在（AI 托管 / 掉线）才退回座位上的值。
        adminId: (() => {
          const sess = this.registry?.byId ? this.registry.byId(s.playerId) : null;
          if (sess) return sess.adminId === true;
          return s.adminId === true || s.admin === true;
        })(),
        // 房主给这个 AI 座位指定的策略（room.setBotBand）：Match 用它填 this.botBands。
        // null = 没指定（AI 自己挑），只有 AI 座位才可能有值。
        band: s.isBot && s.band ? s.band : null,
      };
    });
    // lastPublic / results: the latest m.public broadcast and the m.result frames (encoded), kept for the replay.
    const ctx = { live: true, ended: false, disposed: false, match: null, lastPublic: null, sharedResult: null, results: new Map() };
    let seed = 0;
    // ★ 恢复时用存档里的 seed —— 整局的 RNG 都从它派生，换一个 seed 就不是同一局了。
    try { seed = restore ? restore.seed >>> 0 : this.seedFn() >>> 0; } catch { seed = randomInt(2 ** 32); }
    // 赛事公平性：后台开启「统一种子」时，所有**新开**的赛事房用同一个种子（恢复中的对局仍用原种子）。
    // 开局读最新配置：后台刚保存的种子 / owner 工具开关不等 5 秒缓存。
    const tournamentCfg = room.variant === 'tournament' ? this.tournamentConfig(true) : null;
    if (!restore && room.variant === 'tournament') {
      // 单节点赛事对局座位预算：赛事房强制服务端结算，20 人房 ≈ 20 个同时模拟的战场；
      // 允许 20 + 4，但阻止两间 20 人房压在同一节点。
      const used = this.tournamentNodeSeatLoad(room);
      const need = Number(room.capacity) || room.seats.filter(Boolean).length;
      if (used + need > TOURNAMENT_NODE_SEAT_BUDGET) {
        return fail(ERR.BAD_MSG, msg('本节点赛事对局容量已满（已用 {used} / 上限 {budget} 个座位，本队需要 {need} 个）；请把其中一队换到其他节点后再开始', {
          used, budget: TOURNAMENT_NODE_SEAT_BUDGET, need,
        }));
      }
    }
    if (!restore && tournamentCfg) {
      // 房间级快照优先：有对局进行中时后台改种子不会污染未开局房；旧房 / 旧存档回退到当前配置。
      const unified = room.tournamentUnifiedSeed !== undefined ? room.tournamentUnifiedSeed : tournamentCfg.unifiedSeed;
      const roomSeed = room.tournamentSeed != null ? room.tournamentSeed : tournamentCfg.seed;
      if (unified && roomSeed != null) seed = roomSeed >>> 0;
    }
    const modded = room.modded;
    const matchNo = restore ? restore.matchNo : room.matchCount + 1;
    try {
      const opts = {
        roomCode: room.code,
        mode: room.mode,
        difficulty: room.difficulty,
        // a plugin mode the host chose (header "Gameplay plugins"), a laddered room's official mode (规程's solo), else the
        // official mode of the difficulty
        // ★ 2026-11-25（玩家反馈：规程单人绝境房重启后恢复即失败 `mode_single_abyss is unavailable`）：
        //   规程没有 `mode_single_<难度>` 这种 id（单人全是 `mode_single_15/16…` 阶梯模式），而
        //   `room.modeId` 以前没进存档 → 恢复时退回 modeIdFor() 拼出来的不存在 id，宿主直接拒绝建局。
        //   现在统一走 officialModeId()：**按房间版本校验**，取该版本该难度真实存在的模式。
        //   （第一期 / 第二期上半的 ABYSS 单人同样没有对应模式，一并覆盖。）
        modeId: this.officialModeId(room),
        // 「AI 队友最后选择」 (GitHub #338): fixed for the match
        aiPicksLast: room.variant !== 'tournament' && room.mode !== 'solo' && room.aiPicksLast === true,
        seats,
        // 赛事暂停策略（后台统一设置）：
        //   vote            = 全员投票暂停（开放 pauseVote，手动发起 / 全票通过）
        //   disconnect      = 掉线自动暂停（有人掉线立即暂停，重连后全员确认 / 10 分钟兜底恢复；不能手动投票暂停）
        //   disconnect_vote = 掉线自动暂停 + 全员投票暂停（两者都开放）
        tournamentPauseVote: room.variant === 'tournament'
          && (tournamentCfg?.pausePolicy === 'vote' || tournamentCfg?.pausePolicy === 'disconnect_vote'),
        tournamentAutoPause: room.variant === 'tournament'
          && (tournamentCfg?.pausePolicy === 'disconnect' || tournamentCfg?.pausePolicy === 'disconnect_vote'),
        // the spectator seats (header): watched like eliminated players, never players
        spectators: room.spectators.map((s) => s.playerId),
        // 隐身观战者（管理员）：同样要能被 Match 当作观察者，
        // 否则开局后才进来的 hidden spectator 收不到 m.public（会卡在「正在进入模拟…」）。
        hiddenSpectators: (Array.isArray(room.hiddenSpectators) ? room.hiddenSpectators : []).map((s) => s.playerId),
        // the room's host: the current executor of a delegated bot layout rehearsal (DESIGN §14; setHost follows a
        // migration while the match runs)
        hostId: room.hostId,
        // only a room created as a test room; a normal match opts object does not grow a test key
        ...(room.test === true ? { test: true } : {}),
        seed,
        // 赛事统一出怪，但商店按队伍 + 局号派生（见 Match.js 的 shopSalt）：
        // 同一局所有队伍敌人/奖励一致，商店不会完全同一排；同一个队同一局可复现。
        ...(room.variant === 'tournament'
          ? { shopSalt: `${room.tournamentTeamId || room.code}:${matchNo}` }
          : {}),
        // the room's match number: with the seed it keeps battleIds unique across the room's matches (DESIGN §14)
        // ★ 恢复时沿用存档里的局号（restore.matchNo），否则 battleId 会重号。
        matchNo,
        // the room's content hash (header "Content identity"): copied into every BattleSpec; its visual set too (a
        // replay names the art), and with gameplay plugins a b.result must name the room's cs (header "Gameplay plugins")
        ...(room.content ? { cs: room.content.cs } : {}),
        ...(room.content?.vs ? { vs: room.content.vs } : {}),
        ...(modded || versioned ? { requireCs: true } : {}),
        // another official version (header "Official versions"): its registry id; a default room's opts keep their keys
        ...(versioned ? { version: room.version } : {}),
        // 「不限时」 (header): only while the room's flag is on, so a default match's opts keep their keys
        ...(room.mode === 'solo' && room.soloUnlimited === true ? { soloUnlimited: true } : {}),
        // 「深渊回响」(DESIGN-ABYSS.md): 只有带 variant 的房间才传这个键；普通 match 的 opts 键集不变
        ...(room.variant ? { variant: room.variant } : {}),
        // 赛事公平性：赛事房强制服务端结算（clientCombat=false）。客户端只负责渲染，
        // 战斗结果不再由浏览器上报 —— 包括普通战斗、BOSS / 隐藏关和 联防。
        ...(room.variant === 'tournament' ? { clientCombat: false } : {}),
        // 赛事房禁用策略：房间级快照（未开局时跟随后台，开局后固定），空表时不带这个键。
        ...(room.variant === 'tournament' && Array.isArray(room.tournamentBannedBands) && room.tournamentBannedBands.length
          ? { bannedBands: [...room.tournamentBannedBands] } : {}),
        // 深潜的房间级调参（没有调参就不带这个键 → Match 用默认配置）
        ...(room.echoCfg ? { echo: room.echoCfg } : {}),
        // 本服：5–20 人实验房。Match 由 room.experimental 推出 playerCapacity，并在座位数超过容量时抛
        // RangeError（Match.js「seats exceed room capacity」）。之前这里漏传，match 一律按默认 4 人算，
        // 于是只要有第 5 个座位就「服务器内部错误」。普通房不带这个键（保持上游 match 的键集不变）。
        ...(room.mode !== 'solo' && room.experimental ? { experimental: { ...room.experimental } } : {}),
        // The list the lobby just checked the picks with (kittedFor). Vanilla rooms omit it: setDiy stays on
        // KITTED_CHARS, and the worker payload / test journal of a normal match do not grow a key.
        ...(modded ? { kitted: this.kittedFor(room) } : {}),
        ...(room.content?.rules ? { rules: room.content.rules } : {}),
        data,
        log: this.log,
        now: this.now,
        // the server's own simulation pool (server/workers/roomPool.js) for bot rehearsals, when the operator started
        // one: null keeps every rehearsal on this thread, exactly as before (Match.simPool / MatchRehearsal.poolRehearsal)
        ...(!modded && !versioned && this.simPool ? { simPool: this.simPool } : {}),
        send: (playerId, msg, encoded) => (ctx.live ? this.matchSend(room, ctx, playerId, msg, encoded) : false),
        broadcast: (msg, encoded) => { if (ctx.live) this.matchBroadcast(room, ctx, msg, encoded); },
        onEnd: (summary) => this.onMatchEnd(room, ctx, summary),
        // 赛事房：每完成一回合把累计积分上报一次（普通房不传这个键）。
        ...(room.variant === 'tournament' ? {
          onTournamentRound: () => { try { this._recordTournament(room, null); } catch { /* ignore */ } },
        } : {}),
        // ★ 2026-10-31：**接上防消极踢人**。以前这里没有这个键，于是
        //   MatchIntents 里的 `this.onIdleKick?.(...)` 永远不执行 ——
        //   两条消极游戏规则只弹一个 toast，人照样留在局里，等于没生效（维护者实测确认）。
        //   （patcher/new/server/lobby.js 里本来有这个接线，升级时漏合并到了当前文件。）
        onIdleKick: (playerId, reason) => {
          try { this.kickIdle(room, playerId, this.registry.byId(playerId), { reason }); }
          catch (e) { this.log?.warn?.('[lobby] onIdleKick failed', e); }
        },
        // 断点续玩的安全点（server/match/snapshot.js，Match._checkpoint）：选人开始 / 备战结束 / 选秀开始
        // 各存一次档 —— 只靠 10 秒定时存，掉线时可能正好卡在两回合之间，恢复回来要重打一整回合。
        // ★ 与上面 onIdleKick 同一个坑：以前这里没有这个键，Match._checkpoint 就是空操作。
        onCheckpoint: (match, reason) => {
          if (ctx.live && room.matchCtx === ctx) this.onCheckpoint?.(room, ctx, match, reason);
        },
        // 断点续玩（版本宿主）：宿主在安全点把 snapshotMatch 的结果回传，这里转给 persister 存。
        // 只有本进程开着持久化（persister 设了 onCheckpoint）时才让宿主做快照 ——
        // 关闭持久化时这两个键都不出现，普通房间的 opts 与以前一模一样。
        ...(this.onCheckpoint ? { checkpoints: true, onCheckpointDoc: (doc, reason) => {
          if (ctx.live && room.matchCtx === ctx) this.onHostedCheckpoint?.(room, ctx, ctx.match, doc, reason);
        } } : {}),
        // 带存档创建：由宿主在 create 里 restoreMatch（主进程拿不到 Match 本体）
        ...(restore?.hostedDoc ? { restoreDoc: restore.hostedDoc, restoreReplay: restore.replay === true } : {}),
      };
      // a room with gameplay plugins plays in its content set's match host, a room of another official version in that
      // version's; every other room here, as always
      const match = modded && this.hosts ? this.hosts.create(room.content.cs, opts)
        : versioned && this.versionHosts ? this.versionHosts.create(room.content.cs, opts)
          : new this.MatchClass(opts);
      ctx.match = match;
      room.match = match;
      room.matchCtx = ctx;
      room.matchKey = key;
      room.matchKeys = keys;
      room.replay = null;
      // 对局刚开始：延迟观战者先拿入场画面（否则要等第一回合结算，屏幕一直空白）。
      for (const s of room.spectators || []) {
        const sess = this.registry?.byId?.(s.playerId);
        if (sess && this.delayedSpectator(room, sess)) this.seedDelayedSpectator(room, s.playerId);
      }
      // ★ 2026-11-21（玩家：规程房点「开始游戏」提示「本局模拟已结束 / 服务器重启导致对局中断」）：
      //   `lastEndReason` 是**上一局**的死因，toState 在「房间没在对局」时下发它 → 客户端据此渲染
      //   MatchEnded 浮层。新一局真的开起来了就该清掉；start 失败时更要清 —— 否则一次「开局被拒」
      //   会被说成「上一局结束了」，而且那块浮层会盖住真正的错误提示。
      room.lastEndReason = null;
      // ★ 新开一局（不是从检查点恢复）：玩家主动放弃的标记要清掉，新的这一局仍然可以正常保存。
      if (!restore && room.variant === 'deepecho') room.runAbandoned = false;
      // ★ 恢复时局号沿用存档，不 ++（否则这一局会被记成「下一局」，battleId 重号、回放对不上）
      room.matchCount = restore ? restore.matchNo : room.matchCount + 1;
      this.log.info(`[lobby] ${room.code} match #${room.matchCount} ${restore ? 'restored' : 'starting'} (${room.mode}/${room.difficulty}, ${seats.length} seats, seed ${seed}${room.test ? ', test' : ''}${modded ? `, content ${room.content.cs.slice(0, 8)}${match.hosted ? ' in its match host' : ''}` : ''}${versioned ? `, version ${room.version}${match.hosted ? ' in its match host' : ''}` : ''})`);
      this.broadcastState(room);
      // ★ 恢复走 apply(match)（把存档灌回 Match），正常开局走 match.start()
      // 版本宿主的恢复例外：存档随 create 一起送进宿主（opts.restoreDoc），start() 就是发那条 create。
      if (restore) { if (restore.hostedDoc) match.start(); else restore.apply(match); } else match.start();
      // 赛事房：座位上的 owner 权限已在 seats[].admin 里；这里补齐**观战席 / 隐身观战**
      // 的 ps.admin（它们不在 seats 里，Match 建局时默认 false）。必须在 match.start() 之后：
      // 托管对局的 MatchProxy 先发 create，再 sendAdmin 才不会落到「对局还不存在」的空处。
      if (room.variant === 'tournament') {
        try { this.applyTournamentOwnerTools(room, this.tournamentConfig(true).allowOwnerTools !== false); } catch { /* ignore */ }
      }
    } catch (e) {
      this.log.error(`[lobby] ${room.code} match failed to start`, e);
      if (room.matchCtx === ctx) {
        resetAiTakeover(room);
        room.match = null; room.matchCtx = null; room.matchKey = null;
        // 开局失败也要清：别让「上一局的死因」冒充这一局的结局
        room.lastEndReason = null;
      }
      this.disposeMatchCtx(ctx);
      this.broadcastState(room);
      // the match hosts refuse one content set more than they run (PLUGIN_BUSY: server/match/host/index.js)
      return fail(e && isErrCode(e.code) ? e.code : ERR.INTERNAL, 'match failed to start');
    }
    return OK;
  }

  /**
   * 「深渊回响」深潜排行榜：把这一局的深度写进共用 Redis（server/match/match/echoBoard.js）。
   *
   * 只记真进过深潜的对局（`echoDiveStart > 0`）；没有 Redis（`SP_REDIS_URL` 未设）时 store 为空，
   * 这里直接返回 —— 功能静默关闭，不影响对局与结算。
   */
  /**
   * 「深渊回响」深潜排行榜：结算时写一条成绩。
   *
   * ★ 2026-11-21（玩家反馈：规程版本里玩深渊回响没有记录）：
   *   规程房跑在**版本宿主**里，`room.match` 是 MatchProxy（只有 hosted / opts / roomCode / ended …），
   *   没有 `echoVariant` / `echoDiveStart` / `gd` / `order` —— 旧代码第一行就 return，规程的成绩一条都写不进来
   *   （Redis 里只有默认版本那三张榜）。
   *   现在**优先用结算回传的 summary**（buildResult 的 m.result 已带 variant / echoDepth / echoDiveStart /
   *   version / seed / durationMs / players[].bonds），本进程的 Match 只用于补充（gd 的盟约名字等）。
   */
  /**
   * 恢复失败的深潜局：把「打到第几层」记进排行榜（2026-11-25）。
   *
   * 只在 `room.variant === 'deepecho'` 且 `room.liveRound > 0` 时生效；由 persister.abortRestoredMatch
   * 在清零 liveRound **之前**调用，所以这是节点重启/恢复失败时唯一还能拿到的深度。
   * @param {any} room @param {string} reason
   */
  recordAbortedEchoRun(room, reason = 'restart-abort') {
    if (!room || room.variant !== 'deepecho') return;
    try { this._recordEchoBoard(room, { reason }); } catch { /* 记不上不影响恢复流程 */ }
  }

  /**
   * 这一局结束时，要不要把最后一个检查点留给房间（玩家点「开始」接着打）。
   *
   * 只在「单人深渊回响 + 被**异常打断**（宿主崩溃 / 版本宿主停止 / 启动失败）」时成立：
   *   * 自然结算（团灭 / 通关）与玩家主动结束（admin-aborted / abandoned）不留 —— 那一局已经结束，
   *     留着就等于让玩家回到一个已经记过榜的存档；
   *   * 多人深潜不留 —— 检查点里的座位是当时那几个人，重开会把别人挡在外面；
   *   * 调参房 / 作弊控制台房不留 —— 本来就不进榜，也不需要断点续玩。
   * @param {any} room @param {any} summary onMatchEnd 的结算 summary（异常结束时只有 { reason }）
   * @returns {{ id: string, seed: number, matchNo: number, round: number, phase: string | null,
   *   reason: string, at: number } | null}
   */
  _keepSavedCheckpoint(room, summary) {
    if (!room || room.disposed) return null;
    if (room.test === true || room.echoCfg || room.experimental?.cheatConsole === true) return null;
    const why = summary && typeof summary.reason === 'string' ? summary.reason : '';
    // 崩溃 / 卡死 / 宿主启不起来 / 版本宿主停了：这些都算「被打断」，可以接着打。
    // 自然结算（胜利/团灭）和玩家自己放弃（abandoned）不保留：那一局已经有结果了。
    if (!/^(?:plugin|version)-(?:crash|hang|start)$/.test(why) && why !== 'host-stopped') return null;
    const humans = (Array.isArray(room.seats) ? room.seats : []).filter((s) => s && !s.isBot);
    // ★ 2026-12-31（维护者：所有模式的对局因宿主异常被意外结束后都能续玩）：普通对局（含多人 coop）、
    //   赛事房、多人深潜同样保留最近检查点；恢复时要求原班座位都在（见 startSavedRun）。
    if (!humans.length || humans.some((s) => s.left)) return null;
    if (room.variant === 'deepecho' && room.mode !== 'coop') return null;
    const ref = this.persistence?.keepResume?.(room, room.match, why) || null;
    return ref ? { ...ref, reason: why, at: this.now() } : null;
  }

  /**
   * 赛事积分上报（2026-12-21，维护者）：只对 `tournament` 房生效，普通房 / 深潜房一行都不走。
   *
   * 每完成一回合，Match 按总式重算 `tournamentScore` 并回调这里（onTournamentRound）；结算时再报一次最终分。
   *   完美作战   = 本局没有进入联防、直接完成回合的次数 × 4（Match.tournamentPerfectRounds）
   *   队友兜住了 = 联防成功（漏出去的敌人清干净）的次数 × 2（Match.tournamentUniteSuccess）
   *   盟约层数   = 每名队员最高盟约层数之和的**本局峰值**，每 50 层 +1（只计一次，不逐回合重复加）
   *   普通 BOSS  = 通关 +5；隐藏关 = hiddenCleared +15
   * 上报到 `/api/tournament/report`，按 matchKey 去重 / 更新。
   */
  _recordTournament(room, summary) {
    if (!room || room.variant !== 'tournament' || !room.tournamentTeamId) return;
    if (room.test || room.experimental?.cheatConsole === true) return;
    const m = room.match;
    if (!m) return;
    // 版本宿主的对局：主进程只有 MatchProxy。恢复失败（version-start）或刚开局、还没收到任何
    // worker 积分快照时，这里的计数全是 0 —— 上报会拿 0 覆盖榜单上同一场已经算好的分数。
    // 没拿到过快照就不上报；恢复成功后 worker 会立刻回传一份（host/entry.js）。
    if (m.hosted === true && m.tournamentKnown !== true) return;
    try {
      const fromSummary = summary && Array.isArray(summary.players) ? summary.players : null;
      // 赛事积分要算房间里的**所有人**（一队）：优先 summary，其次是最近一次结算的队员快照，
      // 最后才是进程内 Match 的 players。保留 `left` 的玩家：他们的有效盟约层数同样计入队伍。
      const live = [...(m.players?.values?.() || [])].filter((ps) => ps && !ps.isBot);
      const snap = Array.isArray(m.tournamentPlayers) ? m.tournamentPlayers : null;
      // 三份来源合在一起，按 playerId 去重：summary 最全（带 stats），快照补有效层数，
      // 进程内 Match 的 players 兜底。保证「房间里的所有人」都在明细里。
      const source = [...(fromSummary || []), ...(snap || []), ...live];
      const byPid = new Map();
      for (const ps of live) byPid.set(ps.playerId, ps);
      for (const p of snap || []) if (p && p.playerId) byPid.set(p.playerId, p);
      const seatOf = (pid) => (Array.isArray(room.seats) ? room.seats.find((s) => s && s.playerId === pid) : null);
      // 个人盟约层数 = 该队员当时**已激活盟约的永久层数**（不含临时层）。
      // 优先用最近一次结算的队员快照（终局时棋盘已清空，现场再算会变 0）；
      // 其次才是 summary 的 activatedLayers / 进程内 PlayerState 现算。
      const bondOf = (p, ps) => {
        if (ps && Number.isFinite(Number(ps.bondLayers))) return Math.max(0, Math.floor(Number(ps.bondLayers)));
        if (p && Number.isFinite(Number(p.bondLayers))) return Math.max(0, Math.floor(Number(p.bondLayers)));
        if (p && Number.isFinite(Number(p.activatedLayers))) return Math.max(0, Math.floor(Number(p.activatedLayers)));
        if (ps && typeof ps.activatedLayers === 'function') return Math.max(0, Math.floor(Number(ps.activatedLayers()) || 0));
        return 0;
      };
      const seen = new Set();
      const players = [];
      for (const p of source) {
        if (!p || p.isBot || !p.playerId || seen.has(p.playerId)) continue;
        seen.add(p.playerId);
        const ps = byPid.get(p.playerId);
        const seat = seatOf(p.playerId);
        const stat = (key) => Number((p.stats && p.stats[key]) ?? p[key]) || 0;
        players.push({
          playerId: p.playerId,
          accountId: seat && seat.accountId ? String(seat.accountId) : (p.accountId ? String(p.accountId) : null),
          name: p.name, seat: p.seat, left: p.left === true,
          perfectRounds: stat('perfectRounds'), leaks: stat('leaks'),
          bondLayers: bondOf(p, ps),
        });
      }
      if (!players.length) return;
      const perfect = Math.max(0, Number(m.tournamentPerfectRounds) || 0);
      const unite = Math.max(0, Number(m.tournamentUniteSuccess) || 0);
      // 队伍盟约层数 = 最近一次结算时全队「已激活盟约」的永久层数之和（可能因盟约失效而下降）。
      const bondLayers = Math.max(0, Number(m.tournamentBondLayers) || 0);
      const boss = Number(m.tournamentBoss) || 0;
      const hidden = Number(m.tournamentHidden) || 0;
      const score = Math.max(0, Number(m.tournamentScore) || 0);
      // 有效盟约：全队已激活盟约的永久层数相加，每 50 层 1 分（允许队员混合凑 50）。
      const bondPoints = Math.floor(bondLayers / 50);
      // 个人盟约积分只是把这笔队伍分按各自层数分摊（最大余数法），保证个人之和 == 队伍盟约分；
      // 它是个人明细的展示口径，不是「每人自己到 50 才算分」。
      const totalLayers = players.reduce((n, p) => n + p.bondLayers, 0);
      const shares = (() => {
        if (!(bondPoints > 0)) return players.map(() => 0);
        if (!(totalLayers > 0)) {
          const out = players.map(() => 0);
          if (out.length) out[0] = bondPoints;
          return out;
        }
        const exact = players.map((p) => bondPoints * p.bondLayers / totalLayers);
        const out = exact.map(Math.floor);
        let left = bondPoints - out.reduce((a, b) => a + b, 0);
        const order = exact
          .map((v, i) => ({ i, frac: v - Math.floor(v), layers: players[i].bondLayers }))
          .sort((a, b) => b.frac - a.frac || b.layers - a.layers || a.i - b.i);
        for (let k = 0; left > 0 && order.length; k++, left--) out[order[k % order.length].i] += 1;
        return out;
      })();
      players.forEach((p, i) => { p.bondScore = shares[i] || 0; });
      const nodeNo = currentNodeNumber();
      // 每回合积分流水：正常最多 20 回合，每条只带有效 / 未激活 / 临时层证据。
      // 主体超过 200KB 时只带最近 5 回合（更早的回合早已在之前的上报里入库，不会丢）。
      const roundLog = Array.isArray(m.tournamentRounds) ? m.tournamentRounds.slice(-20) : [];
      const report = {
        matchKey: `${room.code}:${m.startedAt || room.createdAt || Date.now()}`,
        teamId: room.tournamentTeamId, teamName: room.tournamentTeamName || '', node: nodeNo, roomCode: room.code,
        matchName: this.tournamentConfig(true).matchName || '',
        endedAt: Date.now(), score, perfect, unite, bondLayers, bondPoints, boss, hidden,
        victory: boss === 1, rounds: Number(m.round) || 0,
        seed: Number(m.seed ?? m.opts?.seed) >>> 0,
        version: room.version || '', difficulty: room.difficulty || '',
        rulesHash: room.tournamentRulesHash || this.tournamentConfig(true).rulesHash || '',
        startedAt: Number(m.startedAt) || Number(room.createdAt) || 0,
        players,
        roundLog,
      };
      let body = JSON.stringify(report);
      if (body.length > 200_000) body = JSON.stringify({ ...report, roundLog: roundLog.slice(-5) });
      const base = String(process.env.SP_MM_URL || 'http://127.0.0.1:3090').replace(/\/+$/, '');
      // 与 matchmaker 共享 .secrets/watch-secret：签名防伪造（nginx 会把 /mm/ 暴露到公网）。
      const sec = watchSecret();
      const sig = sec ? createHmac('sha256', sec).update(body).digest('base64url') : '';
      const run = async () => {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 1500);
        try {
          await fetch(`${base}/api/tournament/report`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(sig ? { 'x-sp-report-sig': sig } : {}) },
            body, signal: ac.signal,
          });
        } finally { clearTimeout(timer); }
      };
      run().catch((e) => { try { this.log?.warn?.(`[tournament] archive failed: ${e && e.message}`); } catch { /* ignore */ } });
    } catch { /* 记分永远不能影响结算 */ }
  }

  _recordEchoBoard(room, summary) {    const store = this.persistStore;
    if (!store || !room) return;
    // 榜上的玩家要带「#+编号」，而且改名后要能立刻换成新名字：
    //   · 记录时把座位的 accountId / tag 一起写进明细；
    //   · 读榜时凭 accountId 向 matchmaker 取当前昵称（echoBoard.js resolveEchoBoardNames）。
    // 座位按 playerId → seat → name 逐级匹配（summary 的旧行可能只有其中一个）。
    const seatRows = Array.isArray(room.seats) ? room.seats.filter(Boolean) : [];
    const seatOfRow = (row) => {
      if (!row || typeof row !== 'object') return null;
      if (row.playerId) {
        const byId = seatRows.find((s) => s && s.playerId === row.playerId);
        if (byId) return byId;
      }
      if (Number.isInteger(row.seat)) {
        const bySeat = seatRows.find((s) => s && s.seat === row.seat);
        if (bySeat) return bySeat;
      }
      return row.name ? seatRows.find((s) => s && s.name === row.name) || null : null;
    };
    const accountOfRow = (row) => {
      const st = seatOfRow(row);
      const id = st && st.accountId != null && /^\d{1,20}$/.test(String(st.accountId)) ? String(st.accountId) : null;
      const rawTag = st && (st.accountTag || st.tag);
      const tag = typeof rawTag === 'string' && /^[0-9]{4}$/.test(rawTag) ? rawTag : null;
      return { ...(id ? { accountId: id } : {}), ...(tag ? { tag } : {}) };
    };
    const m = room.match;                       // 本进程 Match，或 MatchProxy（宿主内）
    const fromSummary = !!summary && summary.variant === 'deepecho';
    const local = !!m && m.echoVariant === 'deepecho';
    // ★ 2026-11-25（玩家：深潜打到 63 层卡死，出来后排行榜没有记录）：
    //   宿主对局**异常结束**（version-hang / version-crash）时，结算 summary 里只有 `{ reason }`，
    //   没有 `variant`；`room.match` 是 MatchProxy、也没有 echoVariant —— 于是旧代码在这里直接 return，
    //   玩家辛苦打到的深度**一条记录都留不下**。
    //   现在多一条 fallback：房间本身记得是深潜房（room.variant）且知道最后的回合（room.liveRound，
    //   由 matchBroadcast 维护并随存档持久化），就按「到此为止」记一条成绩（无盟约明细）。
    const abnormal = !fromSummary && !local && room.variant === 'deepecho';
    if (!fromSummary && !local && !abnormal) return;
    // 「深渊回响」：调过参的房间**不进排行榜**（深度只在标准配置下可比）
    if (room.echoCfg) return;
    // 作弊控制台（2026-11-17）：开着的房间一行成绩都不写（深潜本身禁实验性功能，这里是双保险）
    if (room.experimental?.cheatConsole === true) return;
    // ★ 2026-11-23（玩家：规程榜的盟约显示成 ursusShip 这种 id）：宿主房（规程/其它官方版本）的
    //   `room.match` 是 MatchProxy，没有 `.gd` —— 以前直接 null，于是盟约名字退回 bondId。
    //   房间的版本数据其实取得到（lobby.versions.data(room.version)，与开局用的是同一份），
    //   这里包一个最小适配器，只提供 squadFromRow 需要的 `bond(id)`。
    const versionGd = (() => {
      try {
        const data = room && room.version ? this.versions?.data?.(room.version) : null;
        if (!data || !data.bonds) return null;
        return { bond: (bid) => data.bonds[bid] || null };
      } catch { return null; }
    })();
    const gd = (local && m.gd) || versionGd || null;
    /**
     * 一行盟约数据（来自 `m.public` 的 players[]、结算行、或房间缓存的 `liveSquads`）→ 榜上那一条。
     * ★ 2026-12-01：从下面原位置**提到这里**，因为「异常结束」分支也要用它 —— 见维护者的
     * 「要对应排行榜需要的内容提交：回合数、核心盟约、最高层数、玩家名字」。
     */
    const squadFromRow = (row) => {
      const peak = row && row.bondPeak && typeof row.bondPeak === 'object' ? row.bondPeak : null;
      const bonds = Array.isArray(row && row.bonds) ? row.bonds : [];
      const live = bonds.filter((b) => b && Number(b.count) > 0);
      const coreName = (id) => (id ? (gd ? (gd.bond(id) || {}).name || id : id) : null);
      // ★ 2026-12-06（玩家：规程榜很多成绩只有层数和名字，核心盟约 / 最高盟约数是空的）：
      //   团灭时 eliminate() 会把棋盘退回卡池，`summary.players[].bonds` 的 count 全归零，
      //   这里只按 count>0 取「已激活核心 / 最高层数」就什么都取不到。宿主房（规程）的 summary
      //   现在带 `bondPeak`（PlayerState 每回合记的峰值），优先用它；旧 summary / 异常结束的
      //   liveSquads 没有 peak，再退回下面的当前口径。
      let topId = peak && typeof peak.top === 'string' && peak.top ? peak.top : null;
      if (!topId && peak && Array.isArray(peak.cores) && peak.cores.length) topId = peak.cores[0];
      if (!topId) {
        // 只显示**最高的一个已激活核心盟约**（口径与维护者 2026-11-07 晚一致）：
        // 层数优先、同层比人数、再同按 bondOrder 靠前。跨进程没有 gd 的 isCore，
        // 那就退一步在所有已激活盟约里挑层数最高的（榜上不会因此空着）。
        let best = null;
        for (const b of live) {
          if (b.active !== true) continue;
          const core = gd ? !!gd.bond(b.bondId)?.isCore : false;
          if (gd && !core) continue;
          const n = Math.max(0, Math.floor(Number(b.layers) || 0));
          const count = Math.max(0, Math.floor(Number(b.count) || 0));
          const order = gd ? Number(gd.bond(b.bondId)?.bondOrder) || 0 : 0;
          if (!best || n > best.n || (best && n === best.n && count > best.count)
            || (best && n === best.n && count === best.count && order < best.order)) {
            best = { id: b.bondId, n, count, order };
          }
        }
        topId = best ? best.id : null;
      }
      // 层数：峰值 / 当前所有盟约（含 count 已归零的）/ 在用盟约，三者取最大。
      const bondMax = Math.max(0, ...bonds.map((b) => Math.max(0, Math.floor(Number(b && b.layers) || 0))));
      const liveMax = Math.max(0, ...live.map((b) => Math.max(0, Math.floor(Number(b && b.layers) || 0))));
      const peakMax = Math.max(0, Math.floor(Number(peak && peak.maxLayers) || 0));
      const maxLayers = Math.max(peakMax, bondMax, liveMax);
      const peakBonds = Math.max(0, Math.floor(Number(peak && peak.bonds) || 0));
      return { name: row && row.name, ...accountOfRow(row), cores: topId ? [coreName(topId)] : [], bonds: Math.max(live.length, peakBonds), maxLayers };
    };
    // ★ 2026-11-25：异常结束（宿主卡死 / 崩溃）单独走一条路 —— 用房间记得的最后回合当深度，
    //   玩家名单取房间座位（真人），盟约明细拿不到就留空。至少「打到第几层」留得下来。
    if (abnormal) {
      const lastRound = Math.max(0, Math.floor(Number(room.liveRound) || 0));
      if (!(lastRound > 0)) return;                      // 还没走过第一回合：没什么可记
      const seats = (Array.isArray(room.seats) ? room.seats : [])
        .filter((s) => s && s.isBot !== true && typeof s.name === 'string' && s.name);
      if (!seats.length) return;
      /**
       * ★ 2026-12-01（维护者：「要对应排行榜需要的内容提交，回合数、核心盟约、最高层数、玩家名字」）：
       *   这一支以前是 `squads: []` —— 榜上「核心盟约」「最高层数」两列全空，只剩深度和名字。
       *   现在用 `room.liveSquads`（`matchBroadcast` 每帧 `m.public` 顺手缓存的真人盟约行）。
       *   它只在内存里、不写进房间文档：广播每秒都在变，进文档会让 `roomKey` 每帧都变、
       *   每帧重写一次 Redis。重启后由恢复的对局重新广播、自然补齐。
       *   缓存没有时（例如刚恢复还没广播就回收）退回按座位名记 —— 与以前一致，不会更差。
       */
      const stash = Array.isArray(room.liveSquads) ? room.liveSquads : [];
      const squads = stash.length ? stash.map(squadFromRow) : [];
      const entry = echoBoardEntry({
        depth: lastRound,
        round: lastRound,
        victory: false,
        // 名字优先用缓存的（真人、且与 squads 一一对应），没有才退回座位
        players: squads.length ? squads.map((s) => echoBoardDisplayName(s.name, s.tag)) : seats.map((s) => echoBoardDisplayName(s.name, s.accountTag || s.tag)),
        squads,
        clearMs: 0,
        at: this.now(),
        roomCode: room.code,
        matchNo: room.matchCount,
        difficulty: room.difficulty,
        version: room.version,
      });
      if (entry) {
        this.log.info?.(`[lobby] ${room.code} 深潜异常结束（${summary && summary.reason ? summary.reason : '?'}），`
          + `按最后回合记一条成绩：深度 ${lastRound}`);
        recordEchoBoard(store, entry).catch(() => {});
        this._archiveEchoBoard(entry);
      }
      return;
    }
    const diveStart = Math.max(1, Math.floor(Number(local ? m.echoDiveStart : summary.echoDiveStart) || 1));
    const round = Math.max(1, Math.floor(Number(local ? m.round : summary.echoRound ?? summary.roundsPassed) || 1));
    const depth = Math.max(0, Math.floor(Number(fromSummary ? summary.echoDepth : round - diveStart + 1) || 0));
    const playersOf = (local && Array.isArray(m.order)) ? m.order : null;
    const rowsOf = (fromSummary && Array.isArray(summary.players)) ? summary.players : null;
    const namesOfLocal = playersOf ? playersOf.filter((ps) => ps && ps.isBot !== true && typeof ps.name === 'string').map((ps) => ps.name) : [];
    // 同上：玩家名一栏也不能出现 AI（第二期下半榜一直是纯真人）
    const namesOfRowsHuman = (rowsOf || []).filter((r) => r && r.isBot !== true && typeof r.name === 'string').map((r) => r.name);
    const names = namesOfLocal.length ? namesOfLocal : namesOfRowsHuman;
    // 本进程：沿用原来的峰值口径（`bondPeak` 优先，团灭后现算全是 0）
    const squadFromPlayer = (ps) => {
      const peak = ps.bondPeak && typeof ps.bondPeak === 'object' ? ps.bondPeak : null;
      const used = ps.bonds && typeof ps.bonds === 'object' ? Object.entries(ps.bonds) : [];
      const live = used.filter(([, rec]) => rec && Number(rec.count) > 0);
      const coreName = (id) => (id ? (gd.bond(id) || {}).name || id : null);
      let topId = peak && typeof peak.top === 'string' ? peak.top : null;
      if (!topId) {
        let best = null;
        for (const [id, rec] of live) {
          const bond = typeof gd.bond === 'function' ? gd.bond(id) : null;
          if (!bond || bond.isCore !== true || !rec || rec.active !== true) continue;
          const n = Math.max(0, Math.floor(Number(ps.layers && ps.layers[id]) || 0));
          const count = Math.max(0, Math.floor(Number(rec.count) || 0));
          if (!best || n > best.n || (n === best.n && count > best.count)
            || (n === best.n && count === best.count && (Number(bond.bondOrder) || 0) < best.order)) {
            best = { id, n, count, order: Number(bond.bondOrder) || 0 };
          }
        }
        topId = best ? best.id : null;
      }
      const nowMax = Math.max(0, ...live.map(([id]) => Math.max(0, Math.floor(Number(ps.layers && ps.layers[id]) || 0))));
      const maxLayers = Math.max(nowMax, Math.max(0, Math.floor(Number(peak && peak.maxLayers) || 0)));
      const bonds = Math.max(live.length, Math.max(0, Math.floor(Number(peak && peak.bonds) || 0)));
      return { name: ps.name, ...accountOfRow(ps), cores: topId ? [coreName(topId)] : [], bonds, maxLayers };
    };
    // ★ 2026-11-23（玩家：规程榜带了 AI）：第二期下半的榜**只有真人**（本进程分支一直是
    //   `ps.isBot !== true`）。走 summary 的分支以前只查了 name，于是 AI 队友也上了榜。
    //   两条路统一成「AI 不上榜」—— 结算行里带 `isBot`，直接滤掉。
    const humansOfRows = (rowsOf || []).filter((r) => r && r.isBot !== true && typeof r.name === 'string');
    const squads = playersOf && gd
      ? playersOf.filter((ps) => ps && ps.isBot !== true && typeof ps.name === 'string').map(squadFromPlayer)
      : humansOfRows.map(squadFromRow);
    const entry = echoBoardEntry({
      depth,
      round,
      victory: !!(summary && summary.victory === true),
      players: squads.length ? squads.map((s) => echoBoardDisplayName(s.name, s.tag)) : names,
      squads,
      clearMs: Math.max(0, Math.floor(Number(this.now()) - Number(local ? m.startedAt : summary && summary.durationMs != null
        ? this.now() - Math.max(0, Number(summary.durationMs)) : this.now()))),
      at: this.now(),
      roomCode: room.code,
      matchNo: room.matchCount,
      seed: local ? m.seed : (summary && summary.seed),
      // 榜按难度分开存（深度跨难度不可比），所以这条必须带上
      difficulty: room.difficulty,
      // ★ 2026-11-20：规程也能深潜，榜还要按**版本**分开（深度跨版本同样不可比）
      version: room.version,
    });
    if (entry) {
      recordEchoBoard(store, entry).catch(() => {});
      // 同时**归档到 MySQL**（matchmaker 的 dive_board 表）：Redis 只留 90 天，这里做永久留档。
      // fire-and-forget —— matchmaker 挂了 / 超时都不影响结算。
      this._archiveEchoBoard(entry);
    }
  }

  /**
   * 把一条成绩 POST 给 matchmaker 归档（2026-11-05，维护者要求「成绩永久留档」）。
   *
   * 目标：`SP_MM_URL`（默认 http://127.0.0.1:3090）。1.5 秒超时、失败只写日志，
   * 绝不阻塞或影响对局结算。matchmaker 按 member 幂等（重复上报不会多一行）。
   */
  _archiveEchoBoard(entry) {
    try {
      if (!entry || typeof fetch !== 'function') return;           // 老 Node：静默跳过
      const base = String(process.env.SP_MM_URL || 'http://127.0.0.1:3090').replace(/\/+$/, '');
      const body = JSON.stringify({
        member: entry.member,
        depth: entry.depth,
        difficulty: entry.difficulty,
        // 2026-12-27：全部版本都有各自的榜，永久归档也必须记版本（旧版这里漏了，归档里分不出是哪一版）
        version: entry.version,
        round: entry.round,
        victory: entry.victory,
        players: entry.players,
        roomCode: entry.roomCode,
        seed: entry.seed ?? null,
        at: entry.at,
      });
      const run = async () => {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 1500);
        try {
          await fetch(`${base}/api/dive/report`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: ac.signal,
          });
        } finally {
          clearTimeout(timer);
        }
      };
      run().catch((e) => { try { this.log?.warn?.(`[dive] archive failed: ${e && e.message}`); } catch { /* ignore */ } });
    } catch { /* 归档永远不能影响结算 */ }
  }

  /** onEnd callback: return the room to LOBBY and dispose the match on the next macrotask. */
  onMatchEnd(room, ctx, summary) {
    if (ctx.ended || !ctx.live || room.matchCtx !== ctx || room.disposed) return;
    ctx.ended = true;
    // ★ 2026-12-10（玩家反馈「退出房间后重进显示在准备阶段」）：崩溃 / 重启打断的**单人**深潜，
    //   把最后一个检查点留给房间，玩家点「开始」时接着打（见 persister.keepResume / start()）。
    //   也必须在 room.match 置空之前 —— 检查点引用只认还活着的对局。
    // ★ 2026-12-12：先算 resumeRef；保留检查点的对局**先不记排行榜**（它还没最终结束，之后恢复再打），
    //   否则中途放弃/重启会记一条，恢复后再记一条，排行榜重复。
    const resumeRef = this._keepSavedCheckpoint(room, summary);
    // 「深渊回响」深潜排行榜：必须在 room.match 置空**之前**读冻结前的状态。普通房一行都不走。
    if (!resumeRef) {
      try { this._recordEchoBoard(room, summary); } catch { /* 记不上不影响结算 */ }
      try { this._recordTournament(room, summary); } catch { /* 记不上不影响结算 */ }
    }
    if (resumeRef) {
      room.savedCheckpoint = resumeRef;
      this.log.info(`[lobby] ${room.code} 单人深潜中断，保留检查点（回合 ${resumeRef.round || 0}），点「开始」可从那里继续`);
      // 立刻落一轮：房间文档要马上带上这个引用，否则进程在这之前退出时检查点会被下一轮 flush 当孤儿删掉。
      try { this.persistFlush?.('saved-run'); } catch { /* ignore */ }
    } else if (room.savedCheckpoint) {
      // 这一局是**正常结算 / 主动结束**的：旧的中断存档就该作废（不能再让玩家回到它）。
      room.savedCheckpoint = null;
    }
    // ★ 2026-12-12：玩家在深潜里**主动放弃**（投一票「放弃深潜」/ 全队放弃）结束的局，
    //   不是「保存」也不是「对局中直接关页面」。这个标记让房间之后即使断线也不再进入 24 小时保存，
    //   否则放弃的局会被当成存档房挡住下一局（MACS/GJEW/CYYU/BURZ 的形态）。
    //   新开一局时在 startMatch 里清掉。
    room.lastSummary = summary ?? null;
    room.runAbandoned = room.variant === 'deepecho' && !!summary && summary.reason === 'abandoned';
    // 这一局为什么没的：给客户端说对话用（管理员终止 ≠ 服务器重启）。自然打完的一局里
    // summary.victory 是有值的（settle.js finish 把 m.result 原样传进来），客户端那时看结算
    // 界面、不会读这个字段；被打断的只有 reason。
    room.lastEndReason = summary && typeof summary.reason === 'string' ? summary.reason : null;
    // ★ 2026-11-22：这一局结束了，`liveRound` 就不再是「活着的对局进度」——
    //   不清掉的话，房间回到等待室后后台还会显示上一局的回合数（matchmaker 用 liveRound 兜底）。
    room.liveRound = 0;
    room.livePhase = null;
    resetAiTakeover(room);
    room.match = null;
    room.matchCtx = null;
    room.matchKey = null;
    room.replay = this.buildReplay(room, ctx);
    setImmediate(() => this.disposeMatchCtx(ctx));
    // 本服：对局结束后重新开始「15 分钟未开始对局就解散」的计时。
    // 以前这里什么都没做，解散计时一直按 room.createdAt（建房那一刻）算，
    // 而 lastMatchEndAt 只被读取、从来没被赋值 —— 于是一局打完回到房间后，
    // 剩余时间早就耗光，房间立刻被判超时解散（玩家反馈「对局结束房间自动解散 / 房间时间到了」）。
    // 现在：对局一结束就把计时基准推到「现在」，玩家有完整的 15 分钟再来一局。
    room.lastMatchEndAt = this.now();
    room.createdAt = room.lastMatchEndAt;
    // a match of gameplay plugins, or of an official version, whose match host stopped (header "Gameplay plugins",
    // "Official versions"; its members were told: proxy.js)
    const why = summary && typeof summary.reason === 'string' && /^(?:plugin|version)-/.test(summary.reason) ? ` (${summary.reason}${summary.detail ? `: ${summary.detail}` : ''})` : '';
    this.log.info(`[lobby] ${room.code} match #${room.matchCount} ended${why}`);
    // ★ 2026-11-30（维护者：「修正会因为更新重启导致玩家保存的单人房间被销毁的问题」）：
    //   以前这里无条件把已离场的座位清成 null。对**保存中的单人深潜房**是致命的 ——
    //   座位是「这局属于谁、还剩多久」的唯一线索，清掉之后：
    //     · `savedRunHoldOf` 找不到真人座位 → 不算保存；
    //     · `hasLiveHuman` 判空 → 房间被 dispose；
    //     · 墓碑里 `seats:[null,null,null,null]`，重启后也没法把它认回来。
    //   现场就是 WKMN（玩家「12」，深度 44）。现在：还在 24 小时窗口里的单人深潜房**保留座位**
    //   （它本来就要靠这个座位读档），其余情况照旧清空。
    const keepSavedSeat = (() => {
      try { return !!this.savedRunHold(room, this.now()); } catch { return false; }
    })();
    for (let i = 0; i < room.seats.length; i++) {
      const s = room.seats[i];
      if (!s || s.isBot) continue;
      if (s.left) { if (!keepSavedSeat) room.seats[i] = null; continue; }
      s.ready = false;
      if (!s.connected) this.startGrace(room, s);
    }
    // ★ 2026-10-31：**对局结束时已经断线的人，要把结果留给他**。
    //
    //   实测（玩家 希儿芙乐艾 / 房间 YKKB / node-1）：
    //     17:28 掉线 → 17:31 对局结束 → 17:33 房间因空解散 → 玩家重连后什么都没收到。
    //   原因：`m.result` 走 matchSend → sendToPlayer → sendSession，
    //   而 sendSession 第 377 行是 `if (!session.connected) return false;` —— 断线时**直接丢弃**。
    //   房间结束时断线的人还占着座位（只是 connected=false），所以 onHello 会走
    //   「房间还在」那条分支，把 session.pendingResult 清成 null（第 888 行），
    //   于是等房间消散、他终于重连时，那份结果早就没了。
    //   表现就是维护者看到的：客户端停在「暂停中」，点继续报「当前阶段无法进行该操作」。
    //
    //   修法：结算帧先生成好（room.replay 本来就是给这个用的），
    //   凡是「还躺在座位上但没连上」的人，直接把属于他的那份塞进 session.pendingResult，
    //   等他下一次 hello 时 onHello 的 `!room` 分支会补发。
    try {
      for (const s of [...room.seats, ...room.spectators]) {
        if (!s || s.isBot || s.left || s.connected) continue;
        const sess = this.registry?.byId ? this.registry.byId(s.playerId) : null;
        if (!sess) continue;
        const frames = this.replayFor(room, s.playerId);
        if (frames && frames.length) sess.pendingResult = frames;
      }
    } catch (e) { this.log?.warn?.('[lobby] 结算补发准备失败', e); }
    for (const s of room.spectators) if (!s.connected) this.startGrace(room, s);
    const host = room.hostId ? room.seatOf(room.hostId) : null;
    if (!host || host.isBot || host.left) this.migrateHost(room);
    if (!this.hasLiveHuman(room)) this.disposeRoom(room, 'empty');
    else {
      this.broadcastState(room);
      // its plugins changed on disk during the match: the host can apply them again now
      if (room.pluginsChanged) this.tellPluginsChanged(room);
    }
  }

  /** Match unicast; m.result frames are also kept for the replay. */
  matchSend(room, ctx, playerId, msg, encoded = null) {
    if (msg && msg.t === 'm.result') {
      const data = encoded ?? encode(msg);
      if (data != null) ctx.results.set(playerId, data);
    }
    return this.sendToPlayer(room, playerId, msg, encoded);
  }

  /** Match broadcast; the latest m.public and a broadcast m.result are also kept for the replay. */
  matchBroadcast(room, ctx, msg, encoded = null) {
        if (msg.t === 'm.public') afterReconcile(this, room, reconcileAiTakeover(this, room));
    // 本服：把对局进度回填到 room，供后台/控制台的「回合」列显示。
    // 以前 room.liveRound / livePhase 从来没被赋值，持久化时永远是 0，
    // 后台只能显示「准备中」（玩家反馈「看不到玩家所在的回合」）。
    // 注意 m.public 帧是扁平的：{ t:'m.public', phase, round, players, ... }，
    // round / phase 直接在顶层（match/match/views.js publicView）。
    if (msg.t === 'm.public') {
      const r = Number(msg.round);
      if (Number.isSafeInteger(r) && r >= 0) room.liveRound = r;
      // ★ 2026-12-10：第一回合的 m.public 一到，这间深潜就算「真的开过局」（见 soloHold.js diveStarted）。
      //   备战阶段（round 0）不算；这个标记随房间文档持久化，重启后 24 小时保存仍认得出来。
      if (Number.isSafeInteger(r) && r > 0) room.runStarted = true;
      if (typeof msg.phase === 'string') room.livePhase = msg.phase;
      /**
       * ★ 2026-12-01（维护者：「房间被清理了记录依然要提交到排行榜，而且要有排行榜需要的内容」）：
       *   顺手把真人的盟约行缓存到房间上，供**房间被回收时**补记成绩用。
       *
       *   为什么需要：回收那一刻宿主对局（规程房）的 `room.match` 是 MatchProxy，拿不到
       *   `m.order` / 玩家盟约，榜上「核心盟约」「最高层数」只能是空的。
       *   `m.public` 的 players[] 里本来就有 `bonds`（views.js bondList），这是唯一能拿到的来源。
       *
       *   为什么**只放内存、不写进房间文档**：`m.public` 每帧都变，进了文档就会进 `roomKey`，
       *   于是每一帧都重写一次 Redis（`docWrites` 会从「每 10 秒 1 次」变成「每秒好几次」）。
       *   重启后缓存自然消失，但那时对局恢复完会重新广播、很快又补齐。
       */
      if (Array.isArray(msg.players)) {
        room.liveSquads = msg.players
          .filter((p) => p && p.isBot !== true && typeof p.name === 'string' && Array.isArray(p.bonds))
          .map((p) => ({ name: p.name, bonds: p.bonds }));
      }
    }
    const data = this.broadcastRoom(room, msg, encoded);
    if (data == null) return;
    if (msg.t === 'm.public') ctx.lastPublic = data;
    else if (msg.t === 'm.result') ctx.sharedResult = data;
  }

  /**
   * Replay record for the humans still seated when a match ends (null when the match produced no m.result,
   * e.g. it was abandoned: those clients then see "simulation closed").
   * @param {Room} room @returns {Room['replay']}
   */
  buildReplay(room, ctx) {
    const frames = new Map();
    for (const s of [...room.seats, ...room.spectators]) {
      if (!s || s.isBot || s.left) continue;
      const frame = ctx.results.get(s.playerId) || ctx.sharedResult;
      if (frame) frames.set(s.playerId, frame);
    }
    if (frames.size === 0) return null;
    return { publicFrame: ctx.lastPublic, frames, pending: new Set(frames.keys()) };
  }

  /** The replay frames still owed to a player (null when they moved on). @returns {string[] | null} */
  replayFor(room, playerId) {
    const r = room.replay;
    if (!r || !r.pending.has(playerId)) return null;
    return [r.publicFrame, r.frames.get(playerId)].filter(Boolean);
  }

  /** The player moved on from the result screen (acted in the room, left): stop replaying it. */
  dropReplay(room, playerId) {
    const r = room.replay;
    if (!r || !r.pending.delete(playerId)) return;
    r.frames.delete(playerId);
    if (r.pending.size === 0) room.replay = null;
  }

  /**
   * The heavy part of a resync — full match state (match.onReconnect) or, back in LOBBY, the result replay.
   * Immediate after a (re)connect; for repeated hellos on a live socket at most once per resyncMinGapMs
   * (requests inside the window coalesce into one deferred resync).
   * @param {import('./net.js').Session} session @param {boolean} coalesce
   */
  resync(session, coalesce) {
    const pid = session.playerId;
    if (coalesce) {
      if (this.resyncTimers.has(pid)) return; // the scheduled resync answers this request too
      const wait = (Number.isFinite(session.resyncAt) ? session.resyncAt : -Infinity) + this.opts.resyncMinGapMs - this.now();
      if (wait > 0) {
        const t = setTimeout(() => { this.resyncTimers.delete(pid); this.runResync(session); }, wait);
        t.unref?.();
        this.resyncTimers.set(pid, t);
        return;
      }
    } else {
      this.clearResync(pid);
    }
    this.runResync(session);
  }

  /** @param {import('./net.js').Session} session */
  runResync(session) {
    if (!session.connected || this.registry.byId(session.playerId) !== session) return;
    const room = this.roomOf(session);
    if (!room) return;
    // in order with the room's messages when its match runs in a match host (header "Gameplay plugins")
    if (this.queuedRoom(session)) { this.queueEvent(room, () => this.resyncNow(session)); return; }
    this.resyncNow(session);
  }

  /** runResync, now. @param {import('./net.js').Session} session */
  resyncNow(session) {
    if (!session.connected || this.registry.byId(session.playerId) !== session) return;
    const room = this.roomOf(session);
    if (!room) return;
    session.resyncAt = this.now();
    if (room.match) {
      // 观战者重新同步时丢掉延迟队列里的旧帧，重新从当前延迟点开始，避免回放旧状态。
      if (room.spectatorOf(session.playerId) || room.hiddenSpectatorOf(session.playerId)) {
        this.clearSpectatorQueue(room, session.playerId);
      }
      if (room.spectatorOf(session.playerId)) {
        if (this.delayedSpectator(room, session)) this.seedDelayedSpectator(room, session.playerId);
        this.callMatch(room, 'addSpectator', session.playerId, false, this.delayedSpectator(room, session));
      } else {
        this.callMatch(room, 'onReconnect', session.playerId);
      }
      return;
    }
    const frames = this.replayFor(room, session.playerId);
    if (frames) for (const frame of frames) sendRaw(session.ws, frame);
  }

  clearResync(playerId) {
    const t = this.resyncTimers.get(playerId);
    if (t) { clearTimeout(t); this.resyncTimers.delete(playerId); }
  }

  /** Log a per-network limit refusal without letting a refusal loop flood the log. */
  limitWarn(text) {
    const now = this.now();
    if (now - this.limitLog.at < 10_000) { this.limitLog.suppressed++; return; }
    const more = this.limitLog.suppressed ? ` (+${this.limitLog.suppressed} similar refusals)` : '';
    this.limitLog.at = now;
    this.limitLog.suppressed = 0;
    this.log.warn(`[lobby] ${text}${more}`);
  }

  /** A warning logged once per text (the default plugins that cannot be applied …). @param {string} line */
  warnOnce(line) {
    if (this.told.has(line)) return;
    if (this.told.size < 256) this.told.add(line);
    this.log.warn(line);
  }

  /** 某个网络地址在所有房间里的 AI 队友总数（maxBotsPerAddr）。 */
  countBots(key) {
    let n = 0;
    for (const r of this.rooms.values()) {
      if (r.disposed || r.ownerKey !== key) continue;
      for (const s of r.seats) if (s && s.isBot) n++;
    }
    return n;
  }
  /** Number of rooms matching a predicate. */
  countRooms(pred) {
    let n = 0;
    for (const r of this.rooms.values()) if (pred(r)) n++;
    return n;
  }

  /**
   * Route a 'g.*' intent or a 'b.*' report (server/net.js) to the running match — on the room's queue when its match runs
   * in a match host (header "Gameplay plugins").
   */
  routeGame(session, msg) {
    const room = this.queuedRoom(session);
    return room ? this.serial(room, () => this.routeGameNow(session, msg)) : this.routeGameNow(session, msg);
  }

  /** routeGame, now. */
  routeGameNow(session, msg) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    // 本服：管理员（session.admin，由 net.js 验 adminToken 得出）在**正常房间**里也能用测试指令，
    // 对应「游戏内管理员工具」。普通玩家仍走原来的两道门，判定来源只有服务端这一个。
    // ★ 赛事房：只有最高管理员（owner）能用；普通 admin 在这一局被拒（维护者 2026-12-21）。
    //   后台「允许 owner 管理工具」关闭时，owner 也一样不能用 —— 与开局 seat.admin / hello 同步同一口径。
    const isAdmin = session.admin === true
      && !(room.variant === 'tournament'
        && (session.accountRole !== 'owner' || this.tournamentConfig(true).allowOwnerTools === false));
    if (msg.t === 'g.test') {
      // ★ 2026-11-17（维护者）：房间开了「作弊控制台」之后，本局房主不需要管理员身份也不需要 process 级
      //   测试开关就能下命令。这一局不写对局记录、不进深渊回响排行榜（settle 与 _recordEchoBoard 都会跳过）。
      // ★ 2026-11-17（维护者：「开了控制台的房间，房内所有玩家都要能用」）：一行原来是
//   `cheatHost = … && room.hostId === session.playerId`，只放房主。现在放宽到房内**所有真人座位**；
//   观战 / 隐身观战 / AI 座位仍然不行（下面有专门的 SPECTATOR 拦截）。
//   作弊房本来就不写对局记录、不进深渊回响排行榜，放宽到全员没有刷榜风险。
const cheatRoom = room.experimental?.cheatConsole === true && !room.watcherOf(session.playerId);
      if (!this.testEnabled && !isAdmin && !cheatRoom) return fail(ERR.TEST_DISABLED);
      if (room.test !== true && !isAdmin && !cheatRoom) return fail(ERR.TEST_FORBIDDEN);
    }
    if (!room.match) return fail(ERR.WRONG_PHASE, 'no running match');
    if (msg.t === 'g.leave') {
      this.removeMember(room, session.playerId, { reason: 'left' });
      return OK;
    }
    // a spectator only watches (header): nothing else of it ever reaches the match.
    // 隐身观战（hiddenSpectators）同样是「只能看」：以前只拦了 spectators，
    // 隐身观战者的其它 g.* 会被直接转发给对局，等于能替玩家操作。
    // 管理员观战可对其他玩家发 g.test（Match.applyTestCommand 仍会校验权限/目标并禁止改自己）。
    // 作弊房里的非观战真人 g.test 也放行，真正权限判定在 Match.applyTestCommand。
    if (msg.t !== 'g.watch' && !(room.test && msg.t === 'g.test') && room.watcherOf(session.playerId)) {
      if (msg.t === 'g.test' && (isAdmin || room.experimental?.cheatConsole === true)) { /* 放行给 Match 再判 */ }
      else return fail(ERR.SPECTATOR);
    }
    // 观战管理员：Match 的观战替身不在 players 里，hello 的座位同步够不到它 ——
    // 发 g.test 前把三道门的结果推进去（applyTestCommand 读 ps.admin；幂等）。
    if (msg.t === 'g.test' && room.watcherOf(session.playerId) && typeof room.match.setAdmin === 'function') {
      try { room.match.setAdmin(session.playerId, isAdmin, session.adminId === true); } catch { /* 宿主已结束 */ }
    }
    let res;
    // 延迟观战的观战者切换观战对象：等对局收下这次 g.watch 之后，把目标战场在**延迟时间轴**里的
    // 最新 meta + 快照立刻放出去 —— 画面当场切换，不必等下一回合的回放（玩家反馈「只有名字和盟约变」）。
    const delayedWatch = msg.t === 'g.watch' && this.delayedSpectator(room, session);
    try {
      res = room.match.handle(session.playerId, msg);
      afterReconcile(this, room, reconcileAiTakeover(this, room));
    } catch (e) {
      this.log.error(`[lobby] ${room.code} match.handle(${msg.t}) threw`, e);
      return fail(ERR.INTERNAL);
    }
    if (res && typeof res.then === 'function') {
      // a match in a match host answers later (header "Gameplay plugins"): the reply waits for it
      if (room.match?.hosted === true) {
        return Promise.resolve(res).then((r) => {
          if (delayedWatch && (!r || !r.error)) this.switchDelayedSpectator(room, session, msg);
          return matchAnswer(r);
        }, (e) => {
          this.log.error(`[lobby] ${room.code} match.handle(${msg.t}) rejected`, e);
          return fail(ERR.INTERNAL);
        });
      }
      // Contract violation (handle must be synchronous): never let the rejection go unhandled.
      this.log.error(`[lobby] ${room.code} match.handle(${msg.t}) returned a Promise; it must be synchronous`);
      Promise.resolve(res).catch((e) => this.log.error(`[lobby] ${room.code} match.handle(${msg.t}) rejected`, e));
      return OK;
    }
    if (delayedWatch && (!res || !res.error)) this.switchDelayedSpectator(room, session, msg);
    return matchAnswer(res);
  }

  /** Call an optional match hook without letting it throw. onLeave falls back to onDisconnect. */
  callMatch(room, method, ...args) {
    const m = room.match;
    if (!m) return undefined;
    let fn = m[method];
    if (typeof fn !== 'function' && method === 'onLeave') fn = m.onDisconnect;
    if (typeof fn !== 'function') return undefined;
    try {
      return fn.apply(m, args);
    } catch (e) {
      this.log.error(`[lobby] ${room.code} match.${method} threw`, e);
      return undefined;
    }
  }

  disposeMatchCtx(ctx) {
    if (ctx.disposed) return;
    ctx.disposed = true;
    ctx.live = false;
    try { ctx.match?.dispose?.(); } catch (e) { this.log.error('[lobby] match.dispose threw', e); }
  }

  safeData() {
    try { return this.getData(); } catch (e) { this.log.error('[lobby] getData failed', e); return Object.freeze({}); }
  }

  /**
   * How long a dropped solo run stays resumable (ms): the option, else data singleReconnectTime — the room's version's
   * (header "Official versions": 第一期 has none, so the 24 h figure below) —, else 24 h. The 24 h fallback is a
   * carried-over convenience [ASSUMED]: 第一期's constData never gained singleReconnectTime, and M2 did not add it.
   * The code path is unchanged (§35.23.10). It is not official 第一期 data, and it is not "because the solo is untimed"
   * — a 第一期 solo is timed unless the room's 「不限时」 is on.
   * @param {Room | null} [room]
   */
  soloResumeWindowMs(room = null) {
    const o = this.opts.soloReconnectWindowMs;
    if (typeof o === 'number' && Number.isFinite(o) && o > 0) return o;
    const data = room && room.version !== DEFAULT_VERSION ? this.dataFor(room) : this.safeData();
    const sec = data?.config?.constants?.singleReconnectTime;
    return (typeof sec === 'number' && Number.isFinite(sec) && sec > 0 ? sec : SOLO_RECONNECT_FALLBACK_SEC) * 1000;
  }

  /**
   * 这局是不是「深渊回响的单人深潜」—— **只有深潜房**才享受 24 小时保存（维护者 2026-11-10 重申）：
   *   · 必须是深潜房（`variant === 'deepecho'`）；
   *   · 房间里只有一个真人（AI 座位不算人）；
   *   · 大厅单人房（`mode:'solo'`）照旧算，但那是原版的单人模式，与「保存 24 小时」无关
   *     —— 它走 `solo` 分支自己的窗口逻辑。
   *
   * **普通同盟模拟不在此列**（维护者 2026-11-10：「24 小时的保存功能只对深渊回响有效」）。
   * 历史上 2026-11-08 曾把判据放宽成「1 个真人就算单人房」（含同盟房），导致一个人开同盟模拟
   * 退出时也会弹「想留着这局？直接关掉页面就行」—— 那不是玩家要的语义，已收回。
   *
   * 用途：掉线后的重连窗口（`soloResumeWindowMs` = 官方 `singleReconnectTime` 24 小时）与
   * `refreshMatchWindows` 的「不缩短」判定。深潜单人房没有「等队友回来」的问题，所以只要人走了
   * 就一直保留到他回来为止（`sweepOldRooms` 见到还有 session 在走窗口就不碰房间）。
   * @param {Room | null} [room]
   */
  soloLikeRun(room = null) {
    if (!room || !room.match) return false;
    if (room.mode === 'solo') return true;
    // 深渊回响的单人房：深潜是 `mode:'coop'` + `variant:'deepecho'`
    if (room.variant !== 'deepecho') return false;
    // AI 座位不算人（activeHumans 已经过滤掉 isBot / left）
    return room.activeHumans().length <= 1;
  }

  // ---------------------------------------------------------------------------------------------------
  // Membership helpers
  // ---------------------------------------------------------------------------------------------------

  /** The session's current room (self-heals stale `roomCode`). @returns {Room | null} */
  roomOf(session) {
    if (!session.roomCode) return null;
    const room = this.rooms.get(session.roomCode);
    const seat = room ? room.seatOf(session.playerId) : null;
    // ★ 2026-11-16（玩家反馈「对局中退出、用观战进来，切换观战目标一直报『你不在房间中』」）：
    //   观战席优先于**失效的**旧座位。`removeMember` 在对局进行中退场时只把座位标记成 `seat.left = true`
    //   （座位记录保留给结算/重连），于是这个人身上同时有「一张 left 的旧座位」和「一条新的观战记录」。
    //   旧代码的观战判定要求 `!seat`（完全没有座位），这里 seat 是存在的 → 跳到下一行 `seat.left`
    //   → `session.roomCode = null` → 之后每一次 g.watch 都走 routeGameNow → roomOf → NOT_IN_ROOM，
    //   玩家看到的就是「观战中，但点谁都不换、一直弹你不在房间中」。
    //   判定条件改成「没有**有效**座位时，观战席说了算」：有效座位（未离场、非 AI）仍走原来的座位路径。
    const liveSeat = !!seat && !seat.left && !seat.isBot;
    // 观战席（含隐身观战 adminWatch）在「没有有效座位」时说了算：有效座位（未离场、非 AI）仍走下面的座位路径。
    if (room && !liveSeat && (room.spectatorOf(session.playerId) || room.hiddenSpectatorOf(session.playerId))) return room;
    if (!room || !seat || seat.left || seat.isBot) {
      // ★ 2026-11-02 兜底：座位按 **playerId** 找，刷新/换设备后 playerId 会变；
      //   旧代码一找不到就把 roomCode 清成 null → onHello 发 room.closed → 玩家掉回大厅。
      //   这里补一次「按账号认人」：同 accountId、座位还在、且原会话已经没了（幽灵座位），
      //   就把座位改绑到这次的新会话。只在**没有进行中的对局**时做 —— 对局中的恢复走检查点那条路。
      const ghost = room && !room.match && session.accountId
        ? room.seats.findIndex((x) => x && !x.left && !x.isBot
          && x.accountId != null && String(x.accountId) === String(session.accountId)
          && x.playerId !== session.playerId
          && !this.registry?.byId?.(x.playerId))
        : -1;
      if (ghost >= 0) {
        const s0 = room.seats[ghost];
        const wasHost = room.hostId === s0.playerId;
        s0.playerId = session.playerId;
        if (wasHost) room.hostId = session.playerId;
        session.roomCode = room.code;
        this.roomListCache = null;
        this.log?.info?.(`[lobby] ${room.code} 座位 ${ghost + 1} 按账号重新绑定（刷新回来）`);
        return room;
      }
      session.roomCode = null;
      return null;
    }
    return room;
  }

  /**
   * A human seat for `session` in `room`. The card is checked with cardAllowed (header 名片干员): one neither the
   * cross-period roster nor the room's content has is left off the seat, never cleared from the session.
   * @param {number} idx @param {any} session @param {Room} room
   * @returns {Seat}
   */
  /**
   * The account may hold at most one seat (player or spectator) across all rooms.
   *
   * 遗留座位（stale）处理：玩家刷新页面 / 换设备 / 断线重连后会拿到**新的 playerId**，
   * 而旧房间里的座位还挂着同一个 accountId 和旧的 playerId。以前这里只比 playerId，
   * 于是把自己遗留的座位当成「别人的房间」拒绝建房，可玩家界面上根本看不到那个房间，
   * 也没有入口离开 —— 表现就是「对局结束 / 中途退出后不能再创建房间」，怎么点都失败，
   * 只能等 15 分钟房间超时解散。（玩家雾灯等人反馈的就是这个。）
   *
   * 现在：同一账号的座位如果是**旧会话**（playerId 不同）且那个会话已经断线/不存在，
   * 就当作遗留座位，交给调用方清理掉再继续，不再拦截。
   * `stale` 在返回值里标明，方便调用方决定怎么处理。
   */
  /**
   * 这个账号名下**正在 24 小时保存中的单人深潜房**（没有就 null）。
   *
   * 与 `accountRoomConflict` 分开：那一个回答「有没有挡路的座位」（同一账号只能占一处），
   * 这一个回答「有没有一局存档在等他」—— 两者在**重启之后**正好分工相反：
   * 重启后座位被标成 `left`，`accountRoomConflict` 会跳过它，可存档明明还在。
   *
   * ★ 2026-12-10（玩家反馈「在确认本局信息界面误关窗口后重开，存档也放弃不了」）：
   *   这里原来还有一条 `room.match` 就 `continue` —— 那是按「对局已经结束（match 置空）」写的，
   *   可是**备战/确认本局信息阶段 match 已经建好**（`room.match` 在开局那一刻就存在），
   *   此时玩家误关窗口、座位离线，`soloHoldOf`（`matchmaker /api/account/room` 用它下发
   *   `soloHold`）**认得出这是一局保存中的单人深潜**，大厅于是弹出「返回存档 / 放弃并新建」；
   *   而这里却因为 `room.match` 把它跳过，返回 null：
   *     · `discardSaved:true` 的分支找不到那间房，收不掉；
   *     · 紧接着 `oneRoomPerAccount` 又看到那个 `match`，回「你已有一间正在进行对局的房间」。
   *   玩家既要回去回不去、要放弃也放弃不了。
   *   判据改为只认 `savedRunHold`（`savedRunHoldOf` 已经限定「深潜 + 最多 1 个真人座位 +
   *   这个座位离线且不是自己放弃 + 窗口未过期」）—— 备战中的保存房与打完的保存房走同一条路，
   *   多人对局（多个真人座位）依然不会被当成「保存房」误收。
   * @param {any} session
   * @returns {{ room: any, hold: any } | null}
   */
  savedSoloRoomOf(session) {
    const accountId = session && session.accountId != null ? String(session.accountId) : null;
    if (!accountId) return null;
    const now = this.now();
    for (const room of this.rooms.values()) {
      if (!room || room.disposed) continue;
      const hold = this.savedRunHold(room, now);
      if (!hold) continue;
      const seats = Array.isArray(room.seats) ? room.seats.filter((s) => s && !s.isBot) : [];
      if (seats.length !== 1) continue;
      const seat = seats[0];
      const seatAccount = seat.accountId != null ? String(seat.accountId)
        : (this.registry?.byId?.(seat.playerId)?.accountId != null ? String(this.registry.byId(seat.playerId).accountId) : null);
      if (seatAccount !== accountId) continue;
      return { room, hold };
    }
    return null;
  }

  /**
   * 「这条座位/观战席是不是这个会话本人」——账号优先，其次服务端签发的 reconnect token（游客唯一身份），
   * 座位上的 accountId 可能没回填，再按会话反查一次。绝不按名字（重名玩家必须都能进）。
   * @param {any} session @param {any} entry seat or spectator
   */
  _sameIdentity(session, entry) {
    if (!session || !entry) return false;
    if (entry.playerId === session.playerId) return true;
    let old = null;
    try { old = this.registry.byId(entry.playerId); } catch { old = null; }
    const acc = (x) => (x && x.accountId != null ? String(x.accountId) : null);
    if (session.accountId) {
      const mine = String(session.accountId);
      if (acc(entry) === mine) return true;
      if (old && acc(old) === mine) return true;
      return false;
    }
    // 游客（或账号令牌还没到）：只认 reconnect token。token 是服务端自己发的，刷新前后一致。
    const tok = (x) => (x && x.token ? String(x.token) : null);
    if (session.token && tok(entry) === String(session.token)) return true;
    if (session.token && old && tok(old) === String(session.token)) return true;
    return false;
  }

  /** 把这间房里「同一身份」的其它观战席清掉（一人一条记录；座位不动）。 */
  _purgeIdentitySpectators(room, session, exceptPlayerId = null) {
    if (!room || !session) return 0;
    const before = room.spectators.length;
    room.spectators = room.spectators.filter((s) => {
      if (!s) return false;
      if (exceptPlayerId && s.playerId === exceptPlayerId) return true; // 保留正在处理的那条
      return !this._sameIdentity(session, s);
    });
    return before - room.spectators.length;
  }

  accountRoomConflict(session) {
    const accountId = session.accountId;
    // 座位上的 accountId 可能是 null：建房/落座时 hello 里还没带账号令牌（令牌是异步补发的），
    // 而 humanSeat() 只写一次，之后没人回填。这时同一个账号可以"坐在座位上 + 再开一个旁观席"，
    // 因为下面这条 != 判断直接把这排除了。实测踩到：玩家新开标签页没回到对局，
    // 反而旧标签页变成旁观状态。
    // 兜底：座位没有 accountId 时，用 playerId 反查会话的 accountId 再比对。
    const seatAccountId = (seat) => {
      if (seat.accountId) return String(seat.accountId);
      const s = this.registry.byId(seat.playerId);
      return s && s.accountId ? String(s.accountId) : null;
    };
    for (const room of this.rooms.values()) {
      if (!room || room.disposed) continue;
      for (const seat of room.seats) {
        if (!seat || seat.isBot) continue;
        // ★ 2026-12-22：`left` 的座位在对局中代表「已经离场、不回来了」（继续跳过，不能靠它复活）；
        //   但**没有对局**时的 left 只是上次对局 / 重启恢复留下的残影 —— 必须认成「这就是我自己的座位」，
        //   否则同一个账号回到房间时 `freeSeat()` 看不到这个位置，房间一满就报「房间已满」进不来。
        if (seat.left && room.match) continue;
        if (seat.playerId === session.playerId) continue;
        // 有 accountId 时按账号比对（原有逻辑）；没有时退回「幽灵座位」判定（见 sameGhostSeat）
        if (accountId ? seatAccountId(seat) !== accountId
          : !(session.token && (seat.token || (this.registry.byId(seat.playerId) || {}).token)
              && String(seat.token || (this.registry.byId(seat.playerId) || {}).token) === String(session.token))
            && !this.sameGhostSeat(session, seat, room)) continue;
        // 同一账号的另一处座位：判断是不是「已经没人的旧会话」
        const old = this.registry.byId(seat.playerId);
        const stale = !old || old.connected !== true;
        // 那间房是不是「保存中的单人深潜」：是的话，拒绝语要说清楚「离开 = 放弃这局」（维护者 2026-11-08）
        return { room, kind: 'player', seat, stale, hold: soloHoldOf(room, (id) => this.registry.byId(id), undefined, this.now()) };
      }
      for (const spec of room.spectators) {
        if (!spec || spec.playerId === session.playerId) continue;
        if (accountId ? seatAccountId(spec) !== accountId
          : !(session.token && (spec.token || (this.registry.byId(spec.playerId) || {}).token)
              && String(spec.token || (this.registry.byId(spec.playerId) || {}).token) === String(session.token))
            && !this.sameGhostSeat(session, spec, room)) continue;
        const old = this.registry.byId(spec.playerId);
        const stale = !old || old.connected !== true;
        return { room, kind: 'spectator', seat: spec, stale, hold: null };
      }
    }
    return null;
  }

  /**
   * 「这个座位是我自己刷新后留下的幽灵座位吗」—— 只在 session.accountId 为空时使用。
   *
   * 背景（2026-10-30）：玩家刷新页面时客户端可能换掉 reconnect token，服务端于是把它当成
   * 新玩家建了新会话；此刻 session.accountId 还没送到（账号令牌异步补发）。原来的
   * accountRoomConflict 在 `if (!accountId) return null` 处直接放弃，认不出「房间里那个
   * 座位就是我自己」，于是走普通加入 → 座位被旧会话占着 → 报
   * 「该同盟人数已满，无法加入」；而旧会话要等 15 分钟才过期，这段时间玩家既进不去也出不来。
   *
   * 判定必须很严，否则会抢别人的座位。三条同时成立才算：
   *   1. 名字完全相同（非空）；
   *   2. 该座位对应的旧会话**已经断开**（connected !== true）—— 真人在线的座位绝不动；
   *   3. 旧会话没有 accountId，或与当前会话一致。
   * 任何一条不满足就返回 false，走原来的「满员」拒绝。
   * @param {any} session 当前会话
   * @param {any} seat 候选座位（玩家座或旁观席）
   * @returns {boolean}
   */
  sameGhostSeat(session, seat, room) {
    // ⚠ 绝不用「名字」判断身份：玩家可以重名，用名字会让两个同名玩家互相接管，
    //   出现维护者明确禁止的「两个重名玩家只有一个能进」。所以这里只认服务端自己知道的身份。
    if (!session || !seat || !room) return false;
    if (session.guest || seat.guest) return false;

    // 旧会话还活着 = 真人在用这个座位，绝不动
    const old = this.registry.byId(seat.playerId);
    if (old && old.connected === true) return false;

    const eq = (a, b) => {
      const x = String(a == null ? '' : a).trim();
      const y = String(b == null ? '' : b).trim();
      return !!x && !!y && x === y;
    };
    const oldAcc = old ? old.accountId : null;
    const seatAcc = seat.accountId;

    // 1) accountId：唯一标识，最可靠
    if (session.accountId && (oldAcc || seatAcc)) return eq(session.accountId, oldAcc || seatAcc);
    // 2) tag：账号的四位代码，同一账号固定；不同账号撞码概率极低，且必须两边都有才算
    const oldTag = old ? (old.tag || seat.tag) : seat.tag;
    if (session.tag && oldTag) return eq(session.tag, oldTag);

    // 3) 两者都没有 —— **一律不接管**。
    //    这时无法证明「这个座位是我的」，接管就可能踢掉另一个真人（尤其重名时）。
    //    宁可让玩家手动用密钥回去，也不能误伤别人。
    return false;
  }

  /**
   * 清掉同一账号遗留的旧座位（刷新页面 / 换设备 / 断线后残留）。
   * 返回被清理的房间码列表，便于日志。房间因此变空就照常解散。
   *
   * ★ 判定必须保守，否则会误删正在使用的房间：
   *   之前只看 registry.byId(seat.playerId) 是否为 null/已断线，
   *   但 registry 查不到 ≠ 这个座位真的没人用了（会话可能还没登记、或刚重连）。
   *   实测踩过：WS 建好 4 个房、同一批账号又建 4 个房时，
   *   旧房被误判为「遗留」直接解散，而匹配池里还记着旧房号，
   *   于是成局后玩家进不去 —— 表现就是「卡在匹配界面」。
   *
   * 现在要求同时满足才算遗留：
   *   ① 座位自己标记为未连接（seat.connected === false，由断线处理写入）
   *   ② registry 里确实查不到这个会话，或该会话已断开
   * 任何一条不成立就当作「还在用」，不动它。
   */
  /**
   * 同一账号在一个房间里只允许占**一个**玩家座位。
   *
   * ★ 2026-10-29 事故：房间 DVWE，玩家「山雎」在座位表里出现两次，房主连踢两次才清干净
   *   （日志里 `DVWE 山雎 removed by the host` 出现两条，相隔 4 秒）。
   *
   *   成因是「清理只清一个，查询也只返回一个」：
   *   - accountRoomConflict() 找到第一个匹配座位就 return，房间里的第二个座位永远看不见；
   *   - dropStaleAccountSeats() 要求 `seat.accountId === accountId` 才清，而 humanSeat()
   *     只在落座那一刻写一次 accountId —— 玩家落座时 hello 还没带账号令牌（令牌是异步补发的），
   *     座位 accountId 就是 null。这种座位既不被当成「同账号」，也过不了清理的账号比对，
   *     于是变成永久孤儿；玩家下次进来（新 playerId）又占一个新座位 → 一个人两个座位。
   *
   *   这里做一次全量收敛：同一账号（或同一 playerId）在同一房间里，只保留一个座位。
   *   保留优先级：正在连接 > 座位号小；对局进行中一律不删（重启/断线不能把人踢出对局）。
   * @param {Room} room @param {{ accountId?: string|null, playerId?: string }} session
   * @returns {number} 清掉的座位数
   */
  dedupeSeats(room, session) {
    if (!room || room.disposed) return 0;
    const accountId = session && session.accountId ? String(session.accountId) : null;
    const playerId = session && session.playerId ? session.playerId : null;
    // ★ 只有「已登录账号」才做去重。
    //   游客 / 测试里没带 accountId 的会话一律不动 —— 它们本来就可能多人共用一个
    //   空 accountId，凭它去重会把队友顶掉（2026-10-29：这条曾让 5 个 lobby 测试全红）。
    if (!accountId) return 0;
    // 对局进行中：绝不动座位（与 dropStaleAccountSeats 的保护一致）
    if (room.match || room.matchCtx) return 0;
    /**
     * 这个座位是「同一账号的**另一个**会话」吗？
     * 当前会话自己的座位（playerId 相同）必须排除，否则会把本人座位删掉。
     */
    const otherSessionOfSameAccount = (seat) => {
      if (!seat || seat.isBot || seat.left) return false;
      if (playerId && seat.playerId === playerId) return false;   // 自己，保留
      if (seat.accountId && String(seat.accountId) === accountId) return true;
      // 座位 accountId 为空时反查会话（humanSeat 只在落座时写过一次，之后没人回填）。
      // 这里也要求查到的会话 accountId 一致，绝不靠空值兜底。
      const s = this.registry.byId(seat.playerId);
      return !!(s && s.accountId && String(s.accountId) === accountId);
    };
    const held = [];
    for (let i = 0; i < room.seats.length; i++) {
      if (otherSessionOfSameAccount(room.seats[i])) held.push(i);
    }
    // 当前会话自己在这个房间里有座位吗？有就保留它；没有再决定留哪个旧的。
    const mine = playerId ? room.seatOf(playerId) : null;
    if (mine) {
      // 自己有座位：把同账号的其它旧座位全部清掉
    } else if (held.length <= 1) {
      return 0;   // 自己还没落座，且旧座位至多一个 —— 交给前面的 takeover 分支处理
    }
    // 保留一个：优先正在连接的，其次座位号小的
    held.sort((a, b) => {
      const ca = room.seats[a].connected === true ? 0 : 1;
      const cb = room.seats[b].connected === true ? 0 : 1;
      return ca - cb || a - b;
    });
    let keep = mine ? mine.seat : held[0];
    const targets = mine ? held : held.slice(1);
    let removed = 0;
    for (const i of targets) {
      const seat = room.seats[i];
      room.seats[i] = null;
      removed++;
      // ★ 2026-11-06：座位没了，会话就不能再算「在房间里」—— 否则它变成「在房间里但没有座位」
      //   的幽灵会话，之后点准备会在 ready() 里撞到 null。
      const gone = seat && seat.playerId ? this.registry.byId(seat.playerId) : null;
      if (gone && gone.roomCode === room.code) gone.roomCode = null;
      this.log.info(`[lobby] ${room.code} 清除同账号重复座位 seat ${i}（${seat.name}），保留 seat ${keep}`);
    }
    if (removed) {
      if (room.hostId && !room.seatOf(room.hostId)) this.migrateHost(room);
      if (!this.hasLiveHuman(room)) this.disposeRoom(room, 'empty');
      else this.broadcastState(room);
    }
    return removed;
  }

  /**
   * 清掉同一身份（账号 / 游客 reconnect token）在**任意房间**里留下的断线观战席。
   * 与 dropStaleAccountSeats 同理：旧会话还连着就绝不动；对局是否进行中都不影响观战席（它不承载对局状态）。
   */
  dropStaleSpectators(session) {
    if (!session) return [];
    const cleaned = [];
    for (const room of [...this.rooms.values()]) {
      if (!room || room.disposed) continue;
      const before = room.spectators.length;
      room.spectators = room.spectators.filter((s) => {
        if (!s) return false;
        if (s.playerId === session.playerId) return true;
        if (!this._sameIdentity(session, s)) return true;
        const old = this.registry.byId(s.playerId);
        if (s.connected !== false && old && old.connected === true) return true;
        if (old && old.connected === true) return true;
        return false;
      });
      if (room.spectators.length !== before) {
        cleaned.push(room.code);
        this.log?.info?.(`[lobby] ${room.code} 清理同身份的断线观战席 ${before - room.spectators.length} 条`);
        this.broadcastState(room);
      }
    }
    return cleaned;
  }

  dropStaleAccountSeats(session) {
    const accountId = session.accountId;
    if (!accountId) return [];
    const cleaned = [];
    for (const room of [...this.rooms.values()]) {
      if (!room || room.disposed) continue;
      for (let i = 0; i < room.seats.length; i++) {
        const seat = room.seats[i];
        if (!seat || seat.isBot || seat.left) continue;
        if (seat.accountId !== accountId || seat.playerId === session.playerId) continue;
        // ① 座位仍然标记为连接中：这个人还在用，绝不清理
        if (seat.connected !== false) continue;
        // ② 会话仍然存活：也不清理
        const old = this.registry.byId(seat.playerId);
        if (old && old.connected === true) continue;
        // ③ ★ 2026-10-28：对局进行中的座位绝不清理 —— 与 startGrace 的保护一致。
        //
        //   当天 nginx 重启（改分流规则）把所有人的 socket 都断了。玩家重连时拿到的是
        //   **新的 playerId**，于是这里把旧座位判成「同账号遗留」，删掉。
        //   实测事故：VAHS（node-1）里 4 人房的 seat 3 被删，那位玩家对自己座位
        //   做任何操作都报「你不在房间中」，而 UI 上他还看着 4 个队友。
        //
        //   宽限期（startGrace）本来就有 if (room.match) return —— 对局中不踢人。
        //   这个函数绕过了那一层，现在补回来：只要对局在跑，座位就留着，
        //   让人自己重连回来（他会拿到原座位，因为 playerId 在接管时会被换回）。
        if (room.match || room.matchCtx) continue;
        room.seats[i] = null;
        cleaned.push(room.code);
        this.log.info(`[lobby] ${room.code} 清理账号 ${accountId} 的遗留座位（旧会话 ${seat.playerId}，未连接）`);
        if (room.hostId === seat.playerId || !room.hostId) this.migrateHost(room);
        // 同 removeMember：没有注册玩家了（空房或只剩游客）就解散
        if (!this.hasLiveHuman(room)) this.disposeRoom(room, 'empty');
        else this.broadcastState(room);
      }
      for (let i = room.spectators.length - 1; i >= 0; i--) {
        const spec = room.spectators[i];
        if (!spec || spec.accountId !== accountId || spec.playerId === session.playerId) continue;
        const old = this.registry.byId(spec.playerId);
        if (old && old.connected === true) continue;
        room.spectators.splice(i, 1);
        if (!cleaned.includes(room.code)) cleaned.push(room.code);
        if (!room.disposed) this.broadcastState(room);
      }
    }
    return cleaned;
  }

  humanSeat(idx, session, room) {
    const card = session.card && this.cardAllowed(room, session.card) ? session.card : null;
    return {
      seat: idx, playerId: session.playerId, name: session.name, tag: session.tag || null, title: session.title || null, accountId: session.accountId || null, isBot: false, ready: false, connected: session.connected, left: false,
      // 游客标记：游客只能游玩/旁观，不能当选房主（migrateHost 用它排除游客）。
      guest: session.guest === true || !session.accountId,
      // 后台/服主标记：只用于控制台把「玩家」显示成「管理员」，不参与任何规则判定。
      // ★ 2026-10-31（维护者纠正）：**只看 adminId**，即「这个账号是不是管理员/服主」。
      //
      //   这里曾经写成 `adminId && gameTool`，把两件不同的事混成了一件：
      //     · adminId  —— 身份：账号角色是 owner/admin（**徽章就是表达这个**）
      //     · gameTool —— 能力：有没有 tools.game 权限（能不能用游戏内管理员工具）
      //   后果：一个 admin 账号没被授予 tools.game，徽章就被降级成「玩家」，
      //   看上去「我不是管理员了」—— 维护者实测遇到的就是这个。
      //   权限是权限，身份是身份，徽章只说身份。
      //
      //   「能不能改数据」由 Match 的 ps.admin 决定（三道门全过：adminId + gameTool + 验证码），
      //   那是另一回事，和徽章无关。
      admin: session.adminId === true,
      loadout: session.loadout || null,
      ops: session.ops || null,
      notOwned: session.notOwned || null,
      diy: session.diy || null,
      // 干员皮肤 (docs/SKINS.md): the appearances this player wears, keyed by operator charId (PUBLIC: the match
      // publishes them to teammates)
      skins: session.skins || null,
      // 名片干员 (room.card): the operator on this player's seat card (PUBLIC: room.state seats[].card)
      card,
      // the content each was checked for (header "Gameplay plugins": filtered at the match start when it is another)
      loadoutCs: session.loadoutCs ?? null,
      notOwnedCs: session.notOwnedCs ?? null,
      diyCs: session.diyCs ?? null,
    };
  }

  /**
   * Remove a human from a room permanently (leave, grace timeout, expiry, switching rooms).
   * In LOBBY the seat is freed; during a match it is marked departed and match.onLeave is called.
   *
   * ★ 2026-11-29（维护者：「被踢」和「离线」不要用同一个状态显示）：`left` 只说明「这个座位
   *   永久离场了」，看不出为什么。`reason` 把原因留下来（`seat.leftReason`），写进房间文档
   *   （lobbyState 的 SEAT_FIELDS）→ 控制台/后台显示成「已离场 · 挂机移出」而不是含糊的「离线」。
   *   取值：'kicked'（投票/房主移出）/ 'afk'（挂机判定）/ 'left'（自己退出）/ 'expired'
   *   （重连窗口到期）/ 'timeout'（掉线宽限到期）/ 'switch'（换房/换座位）/ null（未知）。
   * @param {Room} room @param {string} playerId
   * @param {{ reason?: string }} [opts]
   */
  removeMember(room, playerId, { reason = null } = {}) {
    const session = this.registry.byId(playerId);
    if (session && session.roomCode === room.code) session.roomCode = null;
    this.clearGrace(playerId);
    this.dropReplay(room, playerId);
    if (this.freeSpectatorSeat(room, playerId)) {
      // 一条观战席离开时，同身份的其它遗留行（刷新/旧版本重复 push）一并收掉——「退出后还有一个我」
      if (session) {
        const n = this._purgeIdentitySpectators(room, session, playerId);
        if (n > 0) this.broadcastState(room);
      }
      return;
    }
    if (session) this._purgeIdentitySpectators(room, session);
    const seat = room.seatOf(playerId);
    if (!seat || seat.isBot || seat.left || room.disposed) return;
    // ★ 2026-12-03（维护者：「确保重启后的保存房间不会被误删或者其他方式销毁」）：
    //   「系统替他超时」不能吃掉保存中的单人深潜座位。座位一被清成 null，
    //   savedRunHoldOf / soloHoldOf 就再也算不出窗口（它们都要求「还有 1 个真人座位」），
    //   房间随即被 hasLiveHuman 判空、disposeRoom('empty')，24 小时存档一起没。
    //   `startGrace` 的 60 秒宽限期是**唯一**会带 'timeout' 进来的地方，它已经改成不挂这个定时器；
    //   这里再挡一道，防的是更早挂上、或者别的路径复用了同一个 reason。
    //   ⚠ 只挡系统原因（timeout / expired）：玩家自己点「离开」或换房（'left' / 'switch'）必须照常松开座位，
    //     否则他既走不掉、界面还一直显示他在房间里 —— 那等于把「放弃」变成「永远保留」。
    if ((reason === 'timeout' || reason === 'expired') && !room.match) {
      // 保存中的单人深潜房，`timeout` / `expired` 都不清座位。
      // ⚠ `onExpire` 传的 'expired' 例外：那是**会话自己的重连窗口真的过完了**（普通房 15 分钟、
      //   单人深潜 24 小时），这时窗口本来就已结束，座位该松。区分靠 savedRunHold ——
      //   它是「还在 24 小时保存窗口里」的唯一判据，窗口过了就返回 null，这里自然放行。
      try {
        if (this.savedSeatHolds(room, seat)) {
          this.log?.info?.(`[lobby] ${room.code} 保存中的单人深潜：${playerId} 超时但不清座位（窗口内，等玩家回来读档）`);
          return;
        }
      } catch { /* 判据出错时按原来的流程走 */ }
    }
    if (room.match) {
      seat.left = true;
      seat.connected = false;
      seat.ready = false;
      // 离场原因跟着座位走（只有对局中的座位会保留在 seats 里，见上面 lobbyState 的注释）
      if (reason) seat.leftReason = reason;
      this.callMatch(room, 'onLeave', playerId);
    } else {
      room.seats[seat.seat] = null;
      // a player seat freed: the version vote is void (header "Official versions")
      if (room.versionVote) this.voidVersionVote(room, 'members');
    }
    if (room.disposed) return; // onLeave may have ended the match and emptied the room
    // 最后一批在线的人离开了：其余掉线队友的恢复窗口从这里重新起算（见 refreshMatchWindows）
    if (room.match) this.refreshMatchWindows(room);
    if (room.hostId === playerId) this.migrateHost(room);
    // ★ 2026-11-29（维护者：node-7 控制台出现 2 个「空的、没有回合数」的房间）：
    //   真人换房 / 退出后，房间里可能只剩 **AI 座位**。对局进行中我们只把座位标成 left（给结算与重连），
    //   房间本体留着是对的；但**没人之后必须记下时刻**，否则 sweepOldRooms 只能从 createdAt 起算 ——
    //   而那可能已经是几小时前，于是这些「只剩 AI 的空壳房」在控制台上赖着不走
    //   （UI 上就是一间没有回合数、没有真人的空房）。
    //   掉线分支本来就在 onDisconnect 里记（1573 行），换房/退出这条路径以前**没有**记。
    if (!room.activeHumans().some((s) => s && s.connected)) room.lastHumanLeftAt = this.now();
    // 没有注册玩家了（空房，或只剩游客）：解散。
    // 只剩游客时必须解散 —— migrateHost 不再把房主给游客，
    // 留着就是一间没有房主、谁也开不了局的僵尸房。
    if (!this.hasLiveHuman(room)) this.disposeRoom(room, 'empty');
    else this.broadcastState(room);
  }

  /**
   * Free a spectator seat (removeMember): the match forgets the spectator; never a host change or a disposal — a
   * spectator neither holds the host nor keeps a room alive. @returns {boolean} true when it was a spectator seat
   */
  freeSpectatorSeat(room, playerId) {
    let i = room.spectators.findIndex((s) => s.playerId === playerId);
    let hidden = false;
    if (i < 0) { i = room.hiddenSpectators.findIndex((s) => s.playerId === playerId); hidden = i >= 0; }
    if (i < 0) return false;
    if (hidden) room.hiddenSpectators.splice(i, 1);
    else room.spectators.splice(i, 1);
    this.clearSpectatorQueue(room, playerId);
    if (room.disposed) return true;
    this.callMatch(room, 'removeSpectator', playerId);
    if (!hidden) this.broadcastState(room);
    return true;
  }

  /**
   * 赛事房队长的座位：队伍名单里的 captainAccountId（账号在重连后仍是稳定身份）；
   * 没有队伍（owner 测试房）/ 名单读不到时退回当前 host 座位。已离场（left）的不算。
   * @param {Room} room
   * @returns {any|null}
   */
  tournamentCaptainSeat(room) {
    if (!room || room.variant !== 'tournament') return null;
    const seats = (room.seats || []).filter((s) => s && !s.isBot && !s.left);
    let team = null;
    try { team = room.tournamentTeamId ? this.tournamentTeamById(room.tournamentTeamId, true) : null; } catch { team = null; }
    if (team && team.captainAccountId) {
      const byAccount = seats.find((s) => s.accountId != null && String(s.accountId) === String(team.captainAccountId));
      if (byAccount) return byAccount;
    }
    return seats.find((s) => s.playerId === room.hostId) || null;
  }

  /**
   * Lowest-seat connected human becomes host (else lowest-seat human, else null).
   * 游客永远不继承房主：游客只能游玩/旁观，不能创建同盟模拟房间，自然也不该成为房主
   * （玩家反馈「游客成了房主」）。
   *
   * 以前的写法是：房主退出后房主落到第一个非游客；如果房里只剩游客，
   * 就退回给游客（日志标记 all guests, fallback），理由是「避免房间无主卡住」。
   * 但这样一来游客就拿到了开始对局、调实验选项、踢人、解散房间等房主权限，
   * 违背设计。而且「房间无主会卡住」本来就不成立 —— 房间里已经没有任何注册玩家，
   * 没有人会继续玩，直接解散才是正确的收尾。
   *
   * 现在：房里只剩游客 → 房主置空，房间随即解散（调用方负责）。
   */
  migrateHost(room) {
    const humans = room.activeHumans();
    const nonGuest = humans.filter((s) => s && s.guest !== true);
    // ★ 2026-12-22（维护者：「赛季房队长退出就解散房间，而不是把房主交给其他人」）：
    //   赛事房只有队长能创建，房主 = 队长；队长走后不把房主移交给队员：
    //   · 等待中的房：直接解散（disposeRoom 会给其他队员发 room.closed{host_left}）；
    //   · 正在对局：先把 hostId 置空，比赛照常打完；终局 onMatchEnd 再走这里回收房间。
    if (room.variant === 'tournament') {
      const captain = this.tournamentCaptainSeat(room);
      if (captain) {
        const prevHost = room.hostId;
        room.hostId = captain.playerId;
        if (prevHost !== room.hostId) this.log.info(`[lobby] ${room.code} host → ${captain.name}（赛事队长）`);
        return;
      }
      const prevHost = room.hostId;
      room.hostId = null;
      this.log.info(`[lobby] ${room.code} 赛事队长已离开（${prevHost || '无房主'}），不转交房主`);
      if (!room.match) this.disposeRoom(room, 'host_left');
      return;
    }
    const pick = nonGuest.find((s) => s.connected) || nonGuest[0] || null;
    const prev = room.hostId;
    room.hostId = pick ? pick.playerId : null;
    if (pick && prev !== pick.playerId) {
      this.log.info(`[lobby] ${room.code} host → ${pick.name}`);
    }
    if (!pick && humans.length) {
      // 只剩游客：不给房主，房间由调用方解散，别让游客拿到房主权限
      this.log.info(`[lobby] ${room.code} 只剩游客，不给房主（房间将解散）`);
    }
    // 房主换人后重新判定「不自动销毁」：noExpire 只在房主本人是管理员/服主时成立。
    // 管理员建房后离开、房主交给普通玩家，房间必须恢复 15 分钟销毁计时，
    // 否则 adminCreated/noExpire 会一直停在 true，这个房间永远扫不掉（僵尸房）。
    // 反向也成立：普通房主走了、接任的是管理员，则从此刻起不再销毁。
    if (room.hostId !== prev) this.syncNoExpire(room);
    // a host change voids the version vote (header "Official versions") — defensive: while a vote is open (no match) the
    // host only changes by leaving, kick or grace timeout, whose freed seat voided it already (removeMember)
    if (room.hostId !== prev && room.versionVote) this.voidVersionVote(room, 'members');
    // a running match follows the host change: its delegated bot rehearsals fall back to the server and later ones ask
    // the new host (DESIGN §14, Match.setHost)
    if (room.match && room.hostId !== prev) this.callMatch(room, 'setHost', room.hostId);
  }

  /**
   * 按「当前房主是不是管理员」重新设置 adminCreated / noExpire。
   * 只有建房那一刻和房主换人时需要调用；匹配开始后不再改（房间已不属于大厅）。
   * @param {Room} room
   */
  syncNoExpire(room) {
    if (!room || room.match) return;
    // 没有房主（房间里已经没人、即将销毁）：保持原状，不要在这里把 noExpire 抹掉。
    // 房间会紧接着被 disposeRoom('empty') 处理，此时改动只会产生误导性的日志。
    if (!room.hostId) return;
    const session = this.registry.byId(room.hostId);
    // ★ 2026-10-31：只看身份（与 create 里同一口径，见那里的注释）。
    //   房主是 owner/admin 账号 → 房间免销毁，不要求他兑换过验证码。
    const isAdmin = !!(session && session.adminId === true);
    const before = room.noExpire === true;
    room.adminCreated = isAdmin;
    room.noExpire = isAdmin;
    // 从「不销毁」切回「计时」时，把起点重置为现在：否则会拿很久以前的 createdAt
    // 去比 15 分钟，房间可能在切回的瞬间就被判定过期直接删掉。
    if (before && !isAdmin) room.createdAt = this.now();
    // adminLeftAt 跟着房主身份走：
    //  —— 新房主是在线管理员：清掉（永久保留生效）
    //  —— 新房主不是管理员（或管理员但不在线）：从现在起计时，否则会拿旧的 adminLeftAt 立刻判定过期
    if (isAdmin && session && session.connected === true) room.adminLeftAt = 0;
    else if (!room.adminLeftAt) room.adminLeftAt = this.now();
    if (before !== isAdmin) {
      this.log?.info?.(`[lobby] ${room.code} noExpire ${before} -> ${isAdmin}`);
    }
  }

  startGrace(room, seat) {
    const playerId = seat.playerId;
    this.clearGrace(playerId);
    // ★ 2026-12-03（维护者：「确保重启后的保存房间不会被误删或者其他方式销毁」）：
    //   **保存中的单人深潜房不挂宽限期定时器。** 这个定时器到点会 `removeMember(..., {reason:'timeout'})`，
    //   而无对局分支会把座位清成 null —— 座位正是「这局存档属于谁、还剩多久」的唯一线索，
    //   清掉之后 savedRunHoldOf 立刻返回 null、hasLiveHuman 判空、房间被 disposeRoom('empty')。
    //   重启（restoreLobby 对读回来的房间挨个 startGrace）和「对局结束后 onMatchEnd 再挂一次」都会走到这里，
    //   于是 24 小时保存被 60 秒宽限期偷偷接管。保存房的人不在是**设计如此**，
    //   该由 24 小时窗口 / savedRunHold / sweepOldRooms 收口，不该由宽限期踢人。
    try {
      if (this.savedSeatHolds(room, seat)) {
        this.log?.debug?.(`[lobby] ${room.code} 保存中的单人深潜：不给座位 ${playerId} 挂宽限期`);
        return;
      }
    } catch { /* 判据出错时按原来的宽限期走 */ }
    const t = setTimeout(() => {
      this.graceTimers.delete(playerId);
      if (room.disposed || room.match) return;
      const s = room.seatOf(playerId) || room.watcherOf(playerId);
      if (!s || s.connected) return;
      const session = this.registry.byId(playerId);
      if (session && session.roomCode === room.code) {
        session.notice = 'timeout';
        session.pendingResult = this.replayFor(room, playerId); // still shown after room.closed on resume
      }
      this.removeMember(room, playerId, { reason: 'timeout' });
    }, this.opts.lobbyGraceMs);
    t.unref?.();
    this.graceTimers.set(playerId, t);
  }

  clearGrace(playerId) {
    const t = this.graceTimers.get(playerId);
    if (t) { clearTimeout(t); this.graceTimers.delete(playerId); }
  }

  /**
   * 本服：强制结束房间当前这一局，但**保留房间**，让玩家留在大厅里可以重新开局。
   *
   * 和 disposeRoom 的区别（这是维护者 2026-10-29 明确要的第二个按钮）：
   *   * disposeRoom      → 房间整个没了，玩家被踢回大厅/首页（room.closed）
   *   * abortMatch       → 只是这一局结束，房间还在、座位还在、玩家还在房间里
   *
   * 走的是和对局自然结束完全一样的收尾路径 onMatchEnd：它会把房间退回大厅状态
   * （match/matchCtx/matchKey 置空）、重置座位 ready、必要时迁移房主、
   * 并把「15 分钟未开始对局就解散」的计时重新推到现在 —— 所以不会因为
   * 「房间创建时间太早」而在结束对局后立刻被解散。
   *
   * 用 summary.reason = 'admin-aborted'：这个值会经 room.lastEndReason 下发给客户端
   * （room.state.endReason），ui/game/overlays.js 的 MatchEnded 据它显示「管理员终止了这一局」，
   * 而不是那句写死的服务器重启文案。
   *
   * ★ 2026-11-02：这里以前写的是「结算界面会据此显示『对局已被管理员终止』」—— 并不存在。
   *   打断的对局没有结算帧（m.result 压根没生成），客户端也就没有结算界面可显示，
   *   它看到的是 MatchEnded 那个浮层，而那个浮层把原因写死成了「服务器重启」。
   *   现在原因真的下发了，两边才对得上。
   *
   * @param {Room} room @param {{ reason?: string }} [opts]
   * @returns {{ ok: true, code: string, wasRunning: boolean } | { ok: false, reason: string }}
   */
  abortMatch(room, { reason = 'admin-aborted' } = {}) {
    if (!room || room.disposed) return { ok: false, reason: 'no_room' };
    const ctx = room.matchCtx;
    // 没有对局在跑：不报错，如实说明（房间可能只是开着没开局）
    if (!ctx || !room.match) return { ok: false, reason: 'no_match' };
    if (ctx.ended || !ctx.live) return { ok: false, reason: 'no_match' };
    const round = Number(room.match.round) || 0;
    this.log.info(`[lobby] ${room.code} match aborted by admin at round ${round}`);
    // 和自然结束同一条路径：房间留下，只是这一局没了
    this.onMatchEnd(room, ctx, { reason: String(reason), detail: 'admin', adminAborted: true });
    // 对局中房间里的玩家就算断着线，也要让他们回来就能看到房间还在
    if (!room.disposed) this.broadcastState(room);
    return { ok: true, code: room.code, wasRunning: true };
  }

  /**
   * Delete a room, detach its members (room.closed unless the room simply emptied) and dispose its match.
   * @param {Room} room @param {string} reason
   */
  disposeRoom(room, reason) {
    if (room.disposed) return;
    if (room.variant === 'tournament') this._queueRoomReport?.();
    // ★ 2026-11-29（维护者：保存中的深潜房重启后消失）：读档期间**不因 `empty` 收房** ——
    //   启动时注册表是空的，恢复流程里任何一次「没人在了」都是假象；真的该收的由
    //   releaseRestoredRooms() 在读档结束后统一收，那时重连窗口已经挂好、判据才是准的。
    //   `expired`（真的过了 24 小时）、管理员手动关房、进程退出仍然照常生效。
    if (reason === 'empty' && this.disposeHold !== true && this.roomHoldsRestore(room)) {
      this.log?.info?.(`[lobby] ${room.code} 读档期间暂不回收（empty）；读档结束后由 releaseRestoredRooms 统一判`);
      return;
    }
    // 记下回收原因：persister 的墓碑（tomb:<房号>）要把它一起存，运维复盘时才知道是谁删的（维护者 2026-11-09）
    room.disposeReason = reason;
    /**
     * ★ 2026-12-01（维护者：「增加之后如果房间被清理了记录依然会被提交到排行榜信息中」）：
     *   房间被回收 = 这一局再也没有「结算」的机会了。以前只有两条路会写深渊回响排行榜：
     *     · `onMatchEnd`（正常打完 / 被打断，结算里带 summary）
     *     · `abortRestoredMatch`（重启后恢复失败）
     *   其余回收路径 —— TTL 到期、空房解散、24 小时保存窗口过期、管理员关房、进程退出 ——
     *   都把房间连同玩家打到的深度**一起删掉**，排行榜上一条记录都没有。
     *   现在统一在回收之前补一次。`_recordEchoBoard` 自己会：
     *     · 跳过普通房（非 deepecho）、调过参的房（`echoCfg` 不进榜）、作弊控制台房；
     *     · 在对局**已经结束**时因为 `liveRound` 已被 `onMatchEnd` 清零而直接 return
     *       —— 所以正常结算过的那一局不会被记两次。
     *   回收原因一并传进去（`empty` / `expired` / …），便于事后区分「打完没打」。
     */
    try { this.recordAbortedEchoRun(room, reason); } catch (e) { this.log?.warn?.(`[lobby] ${room.code} echo board record failed (${e.message})`); }
    // 房间被删前的最后一次机会（persister 的墓碑钩子）：这一刻 match / seats / 检查点都还完整。
    // 钩子自己吞掉异常 —— 写不了墓碑也不能挡住回收（持久化是尽力而为）。
    if (typeof this.onRoomDisposing === 'function') {
      try { this.onRoomDisposing(room, reason); } catch (e) { this.log.warn?.(`[lobby] ${room.code} onRoomDisposing failed (${e.message})`); }
    }
        this.peerRelay.clear(room);
    room.disposed = true;
    this.clearSpectatorQueues(room);
    if (this.rooms.get(room.code) === room) { this.trustedRuntime?.event('roomClosed',{room:room.toState(this.now())}); this.rooms.delete(room.code); }
    // an open version vote ends with the room (its timer)
    if (room.versionVote) { clearTimeout(room.versionVote.timer); room.versionVote = null; }
    const ctx = room.matchCtx;
    resetAiTakeover(room);
    room.match = null;
    room.matchCtx = null;
    room.matchKey = null;
    room.replay = null;
    for (const s of room.seats) {
      if (!s || s.isBot) continue;
      this.clearGrace(s.playerId);
      const session = this.registry.byId(s.playerId);
      if (!session || session.roomCode !== room.code) continue;
      session.roomCode = null;
      if (s.left || reason === 'empty') continue;
      if (session.connected) sendSession(session, { t: 'room.closed', reason });
      else session.notice = reason;
    }
    // spectators did not leave: they are told whatever closed the room (its last human leaving included)
    for (const s of room.spectators) {
      this.clearGrace(s.playerId);
      const session = this.registry.byId(s.playerId);
      if (!session || session.roomCode !== room.code) continue;
      session.roomCode = null;
      if (session.connected) sendSession(session, { t: 'room.closed', reason });
      else session.notice = reason;
    }
    if (ctx) this.disposeMatchCtx(ctx);
    // the room's visual set and content set are no longer held by it (server/plugins/visualSet.js, contentSets.js)
    this.releaseContent(room.content);
    // 记下回收原因：persister 的墓碑（tomb:<房号>）要把它一起存，运维复盘时才知道是谁删的（维护者 2026-11-09）
    room.disposeReason = reason;
    this.log.info(`[lobby] ${room.code} disposed (${reason})`);
  }

  genCode(yieldingRoom = null) {
    // create() may reuse its caller's sole-human room only after validation; no membership changes here.
    const fixed = this.opts.roomCode || null;
    if (fixed) return this.rooms.has(fixed) && this.rooms.get(fixed) !== yieldingRoom ? null : fixed;
    for (let attempt = 0; attempt < 1000; attempt++) {
      let code = '';
      for (let i = 0; i < ROOM_CODE_LEN; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      if (!this.rooms.has(code)) return code;
    }
    return null;
  }

  // ---------------------------------------------------------------------------------------------------
  // Sending
  // ---------------------------------------------------------------------------------------------------

  /**
   * Connected, non-departed human sessions of a room (room.state, match broadcasts).
   * 包含席位、观战席，以及「隐身观战」的观察者（hiddenSpectators）。
   * 以前这里只遍历 seats + spectators，隐身观战者只收到 room.state、
   * 收不到任何对局帧（m.public），前端就一直停在「正在进入模拟…」
   * —— 玩家反馈「隐身观战加载不出来」。
   */
  *memberSessions(room) {
    const all = [...room.seats, ...room.spectators, ...(Array.isArray(room.hiddenSpectators) ? room.hiddenSpectators : [])];
    const seen = new Set();
    for (const s of all) {
      if (!s || s.isBot || s.left) continue;
      if (s.playerId && seen.has(s.playerId)) continue;   // 同一人只发一次
      const session = this.registry.byId(s.playerId);
      if (session && session.connected && session.roomCode === room.code) {
        if (s.playerId) seen.add(s.playerId);
        yield session;
      }
    }
  }

  /**
   * 把本节点的房间目录 POST 给匹配服务（每 10 秒一次；赛事房状态变化时 `_queueRoomReport` 会立即补报）。
   * 除了房号 / 账号占用，还带**赛事房的实时座位状态**（谁准备了、谁离线、为什么不能开始）。
   * 管理后台的赛事房列表直接读匹配服务的这份缓存，不再等 Redis 房间文档的 10 秒落盘。
   */
  reportRoomDirectory() {
    if (!(this.nodeNo > 0)) return;
    let body;
    try {
      const rooms = [...this.rooms.values()];
      body = JSON.stringify({
        node: this.nodeNo,
        // 「深渊回响」房**不进** codes：不进跨节点公开同盟列表，也不会被匹配器选中
        // （管理员专属，公开前隔离）。但单独放进 echoCodes —— 节点控制台与管理后台的房间
        // 列表要能看到这些房在跑、跑到第几层（维护者 2026-11-06）。
        codes: rooms.filter((r) => r.variant !== 'deepecho').map((r) => r.code),
        echoCodes: rooms.filter((r) => r.variant === 'deepecho').map((r) => r.code),
        // ★ 2026-12-02：房号 → 占用该房的账号（数组）。匹配器据此做**跨节点**「同账号单房」
        //   （A 在 node-3 有房、换到 node-7 再建一间时，本节点的 oneRoomPerAccount 看不见）。
        //   2026-12-18：不只上报房主 —— 真实玩家都要算占用；否则房主/首个账号之外的人可跨节点再开一间。
        owners: Object.fromEntries(rooms
          .map((r) => [r.code, [...new Set((r.seats || [])
            .filter((x) => x && !x.isBot && !x.left && x.accountId)
            .map((x) => String(x.accountId)))]] )
          .filter(([, ids]) => Array.isArray(ids) && ids.length > 0)),
        // ★ 2026-12-22：正在进行的**赛事对局**里有哪些账号（房号 → 账号数组）。
        //   和 owners 不同：`seat.left` 的人也要算 —— 他退出了对局界面，但比赛还在打，
        //   不能换到另一间赛事房去观战（公平性）。只在 room.match 存在时上报。
        tournamentLive: Object.fromEntries(rooms
          .filter((r) => r && !r.disposed && r.variant === 'tournament' && r.match)
          .map((r) => [r.code, [...new Set((r.seats || [])
            .filter((x) => x && !x.isBot && x.accountId)
            .map((x) => String(x.accountId)))]] )
          .filter(([, ids]) => Array.isArray(ids) && ids.length > 0)),
        // 赛事房实时状态（后台列表用；字段只做展示，不参与玩法）
        tournamentRooms: rooms
          .filter((r) => r && !r.disposed && r.variant === 'tournament')
          .map((r) => {
            const seats = (r.seats || []).filter(Boolean).map((s) => ({
              name: String(s.name || '').slice(0, 40),
              isBot: s.isBot === true,
              left: s.left === true,
              ready: s.ready === true,
              connected: s.connected !== false,
            }));
            let blocker = null;
            if (!r.match) {
              try { blocker = this.tournamentStartBlocker(r); } catch { blocker = null; }
            }
            return {
              code: r.code,
              teamId: r.tournamentTeamId || null,
              teamName: String(r.tournamentTeamName || '').slice(0, 40),
              rulesHash: String(r.tournamentRulesHash || '').slice(0, 32),
              capacity: Math.max(0, Number(r.capacity) || seats.length),
              filled: seats.filter((s) => !s.left).length,
              readyHumans: seats.filter((s) => !s.isBot && !s.left && s.connected && s.ready).length,
              started: !!r.match,
              round: r.match ? (Number(r.match.round) || 0) : 0,
              phase: r.match && typeof r.match.phase === 'string' ? r.match.phase : null,
              seats,
              // ★ 2026-12-22（后台赛事房列表显示 [object Object]）：blocker.detail 是 `msg('…', {…})`
              //   ——`String()` 会把它拼成 "[object Object]"。这里渲染成中文文本再上报。
              blocker: blocker ? { reason: String(blocker.reason || ''), detail: renderMessage(blocker.detail) } : null,
            };
          }),
      });
    } catch { return; }
    fetch('http://127.0.0.1:3090/api/rooms/report', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    }).then((r) => r.json()).then((d) => {
      // 匹配器在响应里回「其他节点上各账号占用的房号」（见 matchmaker/server.js）
      if (d && d.elsewhere && typeof d.elsewhere === 'object') {
        this.remoteOwners = new Map(Object.entries(d.elsewhere));
      }
      // 其他节点上正在打赛事对局的账号（跨节点比赛观战限制）
      if (d && d.tournamentLive && typeof d.tournamentLive === 'object') {
        this.remoteTournamentLive = new Map(Object.entries(d.tournamentLive));
      }
    }).catch(() => {});
  }

  /** 赛事房状态变化（入座 / 准备 / 开局 / 离场）时合并成一次立即上报，后台 1~2 秒内可见。 */
  _queueRoomReport(delay = 300) {
    if (!(this.nodeNo > 0) || this._roomReportQueued) return;
    this._roomReportQueued = setTimeout(() => {
      this._roomReportQueued = null;
      try { this.reportRoomDirectory(); } catch { /* ignore */ }
    }, Math.max(50, Number(delay) || 300));
    this._roomReportQueued.unref?.();
  }

  broadcastState(room) {
    if (room.disposed) {
      if (room.variant === 'tournament') this._queueRoomReport();
      return;
    }
    // 赛事房：准备 / 入座 / 开局状态变化后立即补报房间目录（匹配服务内存缓存，后台 2 秒轮询可见）。
    if (room.variant === 'tournament') this._queueRoomReport();
    const rec = reconcileAiTakeover(this, room);
    // A version host answers the eligibility read later. Publish once that read has cancelled what it should.
    // An in-process match returns a boolean, so this send stays synchronous.
    if (rec && typeof rec.then === 'function') {
      rec.then(() => { if (!room.disposed) this.emitRoomState(room); }, (e) => {
        this.log.error(`[lobby] ${room.code} AI handover reconcile failed`, e);
        if (!room.disposed) this.emitRoomState(room);
      });
      return;
    }
    this.emitRoomState(room);
  }

  /** room.state after AI-handover votes have been reconciled. */
  emitRoomState(room) {
    if (room.disposed) return;
    if (this.trustedRuntime) {
      const state = room.toState(this.now()), prev = room.trustedPrevious;
      const event = (name,extra={}) => this.trustedRuntime.event(name,{room:state,...extra});
      if (!prev) event('roomCreated');
      const before = new Set((prev?.seats || []).filter(Boolean).map(s => s.playerId));
      const after = new Set(state.seats.filter(Boolean).map(s => s.playerId));
      for (const id of after) if (!before.has(id)) event('playerJoined',{playerId:id});
      for (const id of before) if (!after.has(id)) event('playerLeft',{playerId:id});
      if (state.inMatch && !prev?.inMatch) event('matchStarted');
      room.trustedPrevious = state;
    }
        this.peerRelay.sync(room, [...this.memberSessions(room)]);
    // 房间里有隐身观战者时不能一份广播给所有人：hiddenWatch 只该发给本人。
    // 赛事房也要逐会话：`tournamentCanSit` 是观看者本人的（队员才能入座），不能给所有人同一份。
    // 这两种情况都很少（赛事房人数小、隐身观战只给管理员），照旧走快路径，只有需要时才逐会话编码。
    const hiddenCount = Array.isArray(room.hiddenSpectators) ? room.hiddenSpectators.length : 0;
    const perViewer = hiddenCount > 0 || room.variant === 'tournament';
    if (perViewer) {
      const now = this.now();
      for (const session of this.memberSessions(room)) {
        sendSession(session, room.toState(now, session.playerId));
      }
      return;
    }
    const data = encode(room.toState(this.now()));
    for (const session of this.memberSessions(room)) sendRaw(session.ws, data);
  }

  sendState(room, session) {
        this.peerRelay.sync(room, [...this.memberSessions(room)], session);
        sendSession(session, room.toState(this.now(), session.playerId));
  }

  /** The room's delivery stream: one order shared by the WebSocket and the peer path. */
  publicStream(room) {
    let stream = this.publicDeliveries.get(room);
    if (!stream) {
      stream = { epoch: randomBytes(16).toString('hex'), seq: 0 };
      this.publicDeliveries.set(room, stream);
    }
    return stream;
  }

  /**
   * Append the room's delivery stamps to bytes a caller already produced (a lane Worker's m.public). Splicing them
   * into the finished JSON keeps the pass-through: the public view is still serialized exactly once per broadcast.
   * Bytes that are not a JSON object come back unchanged — that frame carries no cross-transport order to honour.
   * @param {string} bytes @param {string} epoch @param {number} seq
   * @returns {string}
   */
  stampPublicBytes(bytes, epoch, seq) {
    const end = bytes.lastIndexOf('}');
    if (end < 0) return bytes;
    let view;
    try { view = JSON.parse(bytes); } catch { return bytes; }
    if (!view || typeof view !== 'object' || Array.isArray(view)) return bytes;
    return `${bytes.slice(0, end)},"deliveryEpoch":${JSON.stringify(epoch)},"deliverySeq":${seq}}`;
  }

  /**
   * A public view joins the room's delivery stream: the peer route signs and forwards these stamped bytes, so a
   * delayed copy from either transport can never overwrite newer state. Inert while `SP_P2P` is not enabled, which
   * leaves the wire byte-identical with the merged state-delta transport (it owns its own per-connection baseline).
   * @param {object} room @param {object} msg @param {string | null} [encoded] bytes a caller already produced
   * @returns {{ msg: object, bytes: string }}
   */
  stampPublic(room, msg, encoded = null) {
    if (!this.peerRelay.enabled || msg?.t !== 'm.public') return { msg, bytes: encoded ?? encode(msg) };
    const stream = this.publicStream(room);
    const deliverySeq = ++stream.seq;
    const bytes = this.stampPublicBytes(encoded ?? encode(msg), stream.epoch, deliverySeq);
    return { msg: { ...msg, deliveryEpoch: stream.epoch, deliverySeq }, bytes };
  }

  /** Match broadcast: encode once, send to every connected member. @returns {string | null} the encoded frame */
  /** 赛事房的观战延迟（毫秒）；普通房 / 非赛事房始终 0。round 策略不看秒数。 */
  spectatorDelayMs(room) {
    if (!room || room.variant !== 'tournament') return 0;
    if (room.spectatorDelayPolicy === 'round') return 0;
    const ms = Number(room.spectatorDelayMs) || 0;
    return ms > 0 ? Math.min(120_000, ms) : 0;
  }

  /**
   * 需要延迟的观战者：赛事房 + 非座位 + 非管理员（管理员观战/隐身观战实时，方便处理事故）。
   * 「回合结束后观看」下所有普通观战者都延迟：这一回合的帧要等回合结算才放出。
   * @param {any} room @param {any} session
   */
  delayedSpectator(room, session) {
    if (!session || !session.playerId) return false;
    if (!this.spectatorDelayMs(room) && room?.spectatorDelayPolicy !== 'round') return false;
    if (room.seatOf(session.playerId)) return false;
    if (session.adminId === true || session.admin === true) return false;
    return !!(room.spectatorOf(session.playerId) || room.hiddenSpectatorOf(session.playerId));
  }

  clearSpectatorQueue(room, playerId) {
    if (!room) return;
    room._spectatorQueues?.delete(playerId);
    room._spectatorCursor?.delete(playerId);
    room._spectatorField?.delete(playerId);
    room._spectatorStash?.delete(playerId);
    room._spectatorSeed?.delete(playerId);
    this.syncDelayedSpectators(room);
  }

  clearSpectatorQueues(room) {
    if (!room) return;
    if (room._spectatorTimer) { clearTimeout(room._spectatorTimer); room._spectatorTimer = null; }
    room._spectatorQueues = null;
    room._spectatorCursor = null;
    room._spectatorField = null;
    room._spectatorStash = null;
    room._spectatorSeed = null;
    this.syncDelayedSpectators(room);
  }

  /**
   * 延迟观战者刚进入 / 重连 / 对局刚开始：先放 3 帧（m.public + 指定战场 meta + 快照）当**入场画面**，
   * 之后的帧才按延迟队列走。否则「回合结束后观看」下要等本回合结算，屏幕会一直空白（玩家反馈：
   * 进来只有空白场地，要自己点玩家才看得到）。这 3 帧是入场快照，不改变「落后一回合」的回放节奏
   * （`scheduleSpectatorReplay` 只从第一个未到点的帧开始）。
   */
  seedDelayedSpectator(room, playerId) {
    if (!room || !playerId) return;
    if (!room._spectatorSeed) room._spectatorSeed = new Map();
    // 入场快照的 3 类帧（谁先到就先放谁），再加一个上限防止某类一直不来时把后续帧也提前放出去。
    room._spectatorSeed.set(playerId, { public: true, field: true, snap: true, left: 6 });
  }

  /**
   * 把「哪些观战者的画面是延迟的」同步给对局：这些观战者要收到**所有**战场的帧（观战延迟期间），
   * 这样他们在延迟时间轴里点别人时能立刻切过去（Lobby 的队列决定现在放出哪一场）。
   * 管理员观战是实时的，不在名单里。
   * @param {any} room
   */
  syncDelayedSpectators(room) {
    const m = room && !room.disposed ? room.match : null;
    if (!m || typeof m.setBufferedSpectators !== 'function') return;
    const ids = [];
    for (const s of room.spectators || []) {
      const sess = this.registry?.byId?.(s.playerId);
      if (sess && this.delayedSpectator(room, sess)) ids.push(s.playerId);
    }
    // A spectator that stopped being delayed keeps no entry-snapshot state.
    for (const pid of [...(room._spectatorSeed?.keys?.() || [])]) if (!ids.includes(pid)) room._spectatorSeed.delete(pid);
    try { m.setBufferedSpectators(ids); } catch { /* 宿主已结束 */ }
  }

  /** 记住一份「他现在不是在看这一场」的延迟帧（最新 meta / 快照），切换观战对象时立刻放出去。 */
  stashDelayedFrame(room, playerId, f) {
    if (!f.fieldId || (f.msg.t !== 'm.field' && f.msg.t !== 'b.snap')) return;
    if (!room._spectatorStash) room._spectatorStash = new Map();
    let byField = room._spectatorStash.get(playerId);
    if (!byField) { byField = new Map(); room._spectatorStash.set(playerId, byField); }
    let slot = byField.get(f.fieldId);
    if (!slot) { slot = {}; byField.set(f.fieldId, slot); }
    slot[f.msg.t === 'm.field' ? 'meta' : 'snap'] = f;
  }

  /**
   * 延迟观战者点了别的队友：把目标战场**在延迟时间轴里**的最新 meta + 快照立刻发出去
   * （都是队列里已经到点、属于「他正在看的那一回合」的帧，不会提前泄露当前回合），
   * 战斗画面因此立刻切换；之后的帧继续按原来的节奏放。
   * @param {any} room @param {any} session @param {{ fieldId?: string }} msg
   */
  switchDelayedSpectator(room, session, msg) {
    const playerId = session.playerId;
    const fieldId = typeof msg.fieldId === 'string' ? msg.fieldId : '';
    if (!fieldId) return;
    if (!room._spectatorField) room._spectatorField = new Map();
    room._spectatorField.set(playerId, fieldId);
    const slot = room._spectatorStash?.get(playerId)?.get(fieldId);
    if (!slot) return;
    for (const f of [slot.meta, slot.snap]) {
      if (f && f.session && f.session.connected && f.session.roomCode === room.code) this.deliverSpectatorFrame(room, f);
    }
  }

  queueSpectatorFrame(room, session, msg, data) {
    const delay = this.spectatorDelayMs(room);
    const roundPolicy = room?.spectatorDelayPolicy === 'round';
    if ((!delay && !roundPolicy) || !delayedSpectateFrame(msg)) {
      return sendSession(session, msg, data);
    }
    if (!this.delayedSpectator(room, session)) return sendSession(session, msg, data);
    if (!room._spectatorQueues) room._spectatorQueues = new Map();
    let list = room._spectatorQueues.get(session.playerId);
    if (!list) { list = []; room._spectatorQueues.set(session.playerId, list); }
    const now = this.now();
    const fieldId = typeof msg?.fieldId === 'string' ? msg.fieldId : null;
    // round 策略：先一直压到这一回合结束（at = Infinity），届时 scheduleSpectatorReplay 再按
    // 捕获时的帧间距排期回放。seconds 策略：按墙钟延迟，到点即发。
    // `assign`: 服务端的「你现在看这一场 / 这一块棋盘」标记 —— 在**放出这一帧的时候**才改当前战场，
    // 否则「落后一回合」的队列会在直播那边换阶段时提前改掉他正在看的那一回合（画面卡住）。
    const assign = msg?.t === 'm.field' && (msg.assigned === true || msg.watched === true);
    // 入场快照：刚进入 / 重连 / 对局刚开始的观战者先立即看到当前画面（m.public + 指定战场 meta + 快照），
    // 否则「回合结束后观看」要等本回合结算，屏幕一直是空白（玩家反馈「要自己点玩家」）。
    // 之后的帧仍按延迟队列放；回放排期只从第一个未到点的帧开始，这 3 类帧不会改变「落后一回合」。
    const seed = room._spectatorSeed?.get(session.playerId) || null;
    let seeded = false;
    if (seed) {
      if (msg.t === 'm.public' && seed.public) { seed.public = false; seeded = true; }
      else if (msg.t === 'm.field' && seed.field && assign) { seed.field = false; seeded = true; }
      else if (msg.t === 'b.snap' && seed.snap) { seed.snap = false; seeded = true; }
      if (seeded) {
        seed.left -= 1;
        if (seed.left <= 0 || (!seed.public && !seed.field && !seed.snap)) room._spectatorSeed.delete(session.playerId);
      }
    }
    list.push({ at: seeded ? now : (roundPolicy ? Infinity : now + delay), srcAt: now, session, msg, data, fieldId, assign });
    this.armSpectatorFlush(room);
    return true;
  }

  armSpectatorFlush(room) {
    if (!room || room.disposed || room._spectatorTimer) return;
    let next = Infinity;
    for (const list of room._spectatorQueues?.values?.() || []) {
      if (list.length && list[0].at < next) next = list[0].at;
    }
    if (!Number.isFinite(next)) return;
    const wait = Math.max(20, next - this.now());
    room._spectatorTimer = setTimeout(() => {
      room._spectatorTimer = null;
      this.flushSpectatorQueues(room);
    }, wait);
    room._spectatorTimer.unref?.();
  }

  /**
   * 「回合结束后观看」：本回合 SETTLE 时把压住的帧按**捕获时的间距**重新排期
   * （`at = start + (srcAt - 第一帧的 srcAt)`），随后由定时器按这个节奏逐帧放出。
   * 观战者因此落后整整一回合，但看的是完整的战斗回放（动画、倒计时都连续），
   * 而不是每回合只收到一张「截图」。`start` 接在上一次回放的末尾，连续两个回合之间不留空档。
   * @param {any} room @param {string} playerId @param {any[]} list
   */
  scheduleSpectatorReplay(room, playerId, list) {
    const firstPending = list.findIndex((f) => !Number.isFinite(f.at));
    if (firstPending < 0) return;
    const pending = list.slice(firstPending);
    const base = Number(pending[0].srcAt) || this.now();
    const start = Math.max(this.now(), Number(room._spectatorCursor?.get(playerId)) || 0);
    for (const f of pending) {
      f.at = start + Math.max(0, (Number(f.srcAt) || base) - base);
    }
    if (!room._spectatorCursor) room._spectatorCursor = new Map();
    room._spectatorCursor.set(playerId, pending[pending.length - 1].at);
  }

  flushSpectatorQueues(room, force = false) {
    if (!room || room.disposed || !room._spectatorQueues) return;
    const now = this.now();
    const roundPolicy = room.spectatorDelayPolicy === 'round';
    for (const [playerId, list] of [...room._spectatorQueues]) {
      // 回合结束：先给这一回合的帧排好回放档期，再把已经到点的发出去。
      if (force && roundPolicy) this.scheduleSpectatorReplay(room, playerId, list);
      const ready = [];
      while (list.length && list[0].at <= now) ready.push(list.shift());
      for (const f of ready) {
        if (!f.session || !f.session.connected || f.session.roomCode !== room.code) continue;
        if (f.fieldId) {
          // 服务端的指定（这一回合看哪一场 / 哪块棋盘）：到这一帧才切，保持「落后一回合」的节奏。
          if (f.assign) {
            if (!room._spectatorField) room._spectatorField = new Map();
            room._spectatorField.set(playerId, f.fieldId);
            this.deliverSpectatorFrame(room, f);
            continue;
          }
          const cur = room._spectatorField?.get(playerId) || null;
          // 还没有「当前战场」（旧录像 / 缺了指定帧）：第一场到的战场就是当前的，别把画面吞掉。
          if (!cur) {
            if (!room._spectatorField) room._spectatorField = new Map();
            room._spectatorField.set(playerId, f.fieldId);
            this.deliverSpectatorFrame(room, f);
            continue;
          }
          // 不是他现在看的那一场：留一份最新的 meta / 快照（延迟时间轴上的），供他点别人时立刻切换。
          if (f.fieldId !== cur) { this.stashDelayedFrame(room, playerId, f); continue; }
          // 战斗中的 m.field 只用来刷新 stash（客户端靠 b.ev / 快照渲染；战斗中重复 m.field 会让它重新进场）。
          // 备战棋盘（prep）要照常实时刷新。
          if (f.msg.t === 'm.field' && f.msg.prep !== true) { this.stashDelayedFrame(room, playerId, f); continue; }
        }
        this.deliverSpectatorFrame(room, f);
      }
      if (!list.length) room._spectatorQueues.delete(playerId);
    }
    this.armSpectatorFlush(room);
  }

  /**
   * 对局结束（`m.result`）：延迟队列里剩下的一律立刻按顺序放完。之后不会再有「回合结束」可等，
   * 而且房间随时可能因为对局结束被回收 —— 再按节奏回放会连结算界面都看不到。
   */
  releaseSpectatorQueuesNow(room) {
    if (!room || room.disposed || !room._spectatorQueues) return;
    for (const [playerId, list] of [...room._spectatorQueues]) {
      const cur = room._spectatorField?.get(playerId) || null;
      for (const f of list) {
        // 只放他现在看的那一场（其它战场的帧一起塞过去会让画面来回跳），m.public / m.result 照常。
        if (f.fieldId && cur && f.fieldId !== cur) continue;
        if (f.session && f.session.connected && f.session.roomCode === room.code) sendSession(f.session, f.msg, f.data);
      }
      room._spectatorQueues.delete(playerId);
    }
    room._spectatorCursor = null;
    this.armSpectatorFlush(room);
  }

  /** 送出延迟队列里的一帧：m.public 的绝对时钟按回放滞后平移（见 shiftSpectatorClock）。 */
  deliverSpectatorFrame(room, f) {
    if (!f.session || !f.session.connected || f.session.roomCode !== room.code) return false;
    const lag = Number(f.at) - Number(f.srcAt);
    if (f.msg?.t === 'm.public' && Number.isFinite(lag) && lag > 0) {
      const shifted = this.shiftSpectatorClock(f.msg, lag);
      const stamped = this.stampPublic(room, shifted, null);
      return sendSession(f.session, stamped.msg, stamped.bytes);
    }
    return sendSession(f.session, f.msg, f.data);
  }

  /**
   * 回放帧的绝对时间戳整体后移 `lag` 毫秒：回放的这几秒里，观战者看到的 deadline 仍要相对
   * 他此刻的 `serverNow()` 走 —— 不平移的话，回放帧里的 deadline 早就过期，右上角倒计时会
   * 从第一帧起就停在 0（玩家反馈「延迟观战右上角时间不动」）。
   * 只处理 m.public 里客户端直接和本地时钟比较的字段。
   * @param {any} msg @param {number} lag @returns {any}
   */
  shiftSpectatorClock(msg, lag) {
    const shift = (v) => (Number(v) > 0 ? Number(v) + lag : v);
    const out = { ...msg, deadline: shift(msg.deadline), serverNow: shift(msg.serverNow) };
    if (Number(msg.overtimeAt) > 0) out.overtimeAt = shift(msg.overtimeAt);
    if (msg.draft && typeof msg.draft === 'object') out.draft = { ...msg.draft, turnDeadline: shift(msg.draft.turnDeadline) };
    if (msg.revival && typeof msg.revival === 'object') out.revival = { ...msg.revival, deadline: shift(msg.revival.deadline) };
    if (msg.pauseActive && typeof msg.pauseActive === 'object') out.pauseActive = { ...msg.pauseActive, endsAt: shift(msg.pauseActive.endsAt) };
    return out;
  }

  broadcastRoom(room, msg, encoded = null) {
    if (room.disposed) return null;
    let data = encoded ?? encode(msg);
    if (data == null) { this.log.error(`[lobby] ${room.code} unserializable broadcast ${msg && msg.t}`); return null; }
    const stamped = this.stampPublic(room, msg, data);
    msg = stamped.msg;
    data = stamped.bytes;
    const members = [...this.memberSessions(room)];
    const delay = this.spectatorDelayMs(room);
    const anyDelayed = delay > 0 || room.spectatorDelayPolicy === 'round';
    // 观战延迟：对局帧只经 WebSocket 延迟队列发给观战者，不经过 peer relay（那条通道是实时的）。
    const relayMembers = anyDelayed ? members.filter((s) => !!room.seatOf(s.playerId)) : members;
    // Peer delivery (server/peerRelay.js) takes the relay and its ready receivers out of the loop below: the relay
    // gets the signed frame over its own socket (never compressed into a delta — it forwards these exact bytes) and
    // each ready receiver is served by the channel, with the lobby's watchdog re-sending over WebSocket on timeout.
    const routed = this.peerRelay.enabled && msg.t === 'm.public' ? this.peerRelay.broadcast(room, relayMembers, data) : null;
    // per connection: sendSession runs the state transport, which owns each socket's delta baseline (and the
    // droppable/backpressure rules) - one shared byte string in, one frame per member out
    for (const session of members) {
      if (routed?.has(session)) continue;
      if (this.delayedSpectator(room, session)) {
        this.queueSpectatorFrame(room, session, msg, data);
        continue;
      }
      sendSession(session, msg, data);
    }
    // round 策略：本回合 SETTLE 时把压住的一整回合排期回放；对局结束（m.result）时立刻放完。
    if (msg.t === 'm.result') {
      if (anyDelayed) this.releaseSpectatorQueuesNow(room);
    } else if (room.spectatorDelayPolicy === 'round' && msg.t === 'm.public' && msg.phase === 'SETTLE') {
      this.flushSpectatorQueues(room, true);
    }
    return data;
  }

  /** Match unicast. @returns {boolean} */
  sendToPlayer(room, playerId, msg, encoded = null) {
    if (room.disposed) return false;
    // 隐身观战（adminWatch）只存在于 hiddenSpectators：既不是 seat 也不在 spectators。
    // 以前这里只查 seatOf / spectatorOf，隐身观战者的单播一律被拒，
    // 于是 addSpectator → _resync 发不出去，前端停在「正在进入模拟…」。
    const seat = room.seatOf(playerId) || room.spectatorOf(playerId) || room.hiddenSpectatorOf(playerId);
    if (!seat || seat.isBot || seat.left) return false;
    const session = this.registry.byId(playerId);
    if (!session || session.roomCode !== room.code) return false;
    // A unicast m.public joins the room's delivery stream too (its stamps order it against peer frames).
    const stamped = this.stampPublic(room, msg, encoded ?? encode(msg));
    if (this.delayedSpectator(room, session)) {
      this.queueSpectatorFrame(room, session, stamped.msg, stamped.bytes);
      // 回合结束帧即使只单播给某个观战者，也要给其他被压住的观战者排期（或在对局结束时立刻放完）。
      if (stamped.msg.t === 'm.result') this.releaseSpectatorQueuesNow(room);
      else if (room.spectatorDelayPolicy === 'round'
        && stamped.msg.t === 'm.public' && stamped.msg.phase === 'SETTLE') this.flushSpectatorQueues(room, true);
      return true;
    }
    return sendSession(session, stamped.msg, stamped.bytes);
  }
}
