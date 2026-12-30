// shared/testMode.js — match test-mode command catalogue (DESIGN §34.8 phase 2).
// Plain ESM, no Node APIs. The protocol and the browser import it. The server applies a parsed
// command with the match's own primitives; this module only accepts or refuses the shape.
//
// [ASSUMED] No official source settles a test console. Bounds are absolute and strict (a value
// outside them is an error, never a clamp): funds 0..99999, LP 0..999, team LP 0..9999, bond
// layers 0..TEST_LAYERS_MAX (an absolute count: a lower one is accepted and lowers it, 0 clears it),
// shop lists of 1..12 slots, round 1..MAX_SAFE_INTEGER (no practical
// upper limit; the match rechecks the mode's last / hidden round: deep echo is endless, normal
// rooms still stop at lastRound / hiddenRound). A shape the catalogue does not name is BAD_MSG. A present field of the
// wrong type or out of range is BAD_TARGET. A shape refusal is audited as { rejected: true } so
// the log does not keep the raw payload.

import { BOND_LAYER_CAP, BOND_LAYER_SAFE_MAX } from './constants.js';

export const TEST_FUNDS_MAX = 99999;
export const TEST_LP_MAX = 999;
export const TEST_TEAM_LP_MAX = 9999;
// 层数上限取「解除封顶后的安全值」：深潜本来就不封顶（Match.layerCapOff），
// 以前这里卡在 BOND_LAYER_CAP=999，管理员在深潜里想把层数设到 1000+ 一律 BAD_TARGET。
// 普通房仍然由 Match._testBond 用它自己的真实上限拒绝（会带 cap|{cur,max} 说明）。
export const TEST_LAYERS_MAX = BOND_LAYER_SAFE_MAX;
export const TEST_SHOP_SLOTS_MAX = 12;
// 跳到回合不设实际上限（维护者：管理员工具里的跳回合不要封顶）。深潜是无尽模式，回合号
// 只是一个显示/深度参数；普通房仍由 Match 按 lastRound / hiddenRound 拒绝。
export const TEST_ROUND_MAX = Number.MAX_SAFE_INTEGER;
export const TEST_RATE_COUNT = 8;
export const TEST_RATE_WINDOW_MS = 10_000;
export const TEST_LOG_CAP = 200;
export const TEST_PUBLIC_LOG = 12;

export const TEST_COMMANDS = Object.freeze([
  'funds', 'chess', 'item', 'token', 'lp', 'hp', 'teamLp', 'round', 'phase',
  'shop', 'timers', 'bond', 'strategy', 'level', 'bounty', 'choice',
  // 「深渊回响」专用（维护者 2026-11-17）：祝福 / 诅咒 / 侵蚀词条 / 盟约投影 / 祭坛商品 / 深层后期
  'echoBlessing', 'echoCurse', 'echoWord', 'echoProjection', 'echoAltar',
  'echoCrystal', 'echoRune', 'echoPanel',
]);

/** Phase jumps the match can make by calling a phase method it already has. */
export const TEST_PHASES = Object.freeze(['advance', 'battleCheck', 'prep', 'sp', 'combat']);

const CMD = new Set(TEST_COMMANDS);
const PHASES = new Set(TEST_PHASES);

export const isTestCommand = (v) => typeof v === 'string' && CMD.has(v);

const TEST_ARG_STR = 64;
const TEST_CMD_STR = 16;
const TEST_ARG_DEPTH = 4;
const TEST_ARG_KEYS = 8;
const TEST_ARG_ARRAY = 16;

/**
 * Refuse a g.test body that is too large to trace, before any journal clone.
 * A short unknown command is left alone (the match audits it as invalid).
 * An oversized command string is BAD_MSG. An oversized id or other string is BAD_TARGET.
 * A too-wide object or array, or a value nested too deep, is BAD_MSG.
 * The returned message never keeps the oversized text. A message that is already small is returned as-is.
 * A top-level field other than t, cmd, args, rid and oversize is BAD_MSG (it is not ignored).
 * [ASSUMED] These bounds match the catalogue's id length and the audit's command slice.
 * rid is the protocol request id on every C2S message; other extra keys are not.
 * @param {object} msg
 */
export function guardTestMessage(msg) {
  if (!msg || typeof msg !== 'object' || msg.t !== 'g.test') return msg;
  if (msg.oversize === 'BAD_TARGET' || msg.oversize === 'BAD_MSG') {
    return { t: 'g.test', cmd: isTestCommand(msg.cmd) ? msg.cmd : 'invalid', oversize: msg.oversize };
  }
  const cmdOk = isTestCommand(msg.cmd);
  let problem = null;
  if (msg.cmd != null && typeof msg.cmd !== 'string') problem = 'BAD_MSG';
  else if (typeof msg.cmd === 'string' && msg.cmd.length > TEST_CMD_STR) problem = 'BAD_MSG';
  if (!problem && msg.args !== undefined) problem = scanTestValue(msg.args, 0);
  if (!problem) {
    const keys = Object.keys(msg);
    if (keys.length > TEST_ARG_KEYS) problem = 'BAD_MSG';
    for (const k of keys) {
      if (problem) break;
      if (k === 't' || k === 'cmd' || k === 'args' || k === 'oversize' || k === 'rid') continue;
      problem = 'BAD_MSG';
    }
  }
  if (!problem) return msg;
  return { t: 'g.test', cmd: cmdOk ? msg.cmd : 'invalid', oversize: problem };
}

function scanTestValue(v, depth) {
  if (typeof v === 'string') return v.length > TEST_ARG_STR ? 'BAD_TARGET' : null;
  if (v == null || typeof v !== 'object') return null;
  if (depth > TEST_ARG_DEPTH) return 'BAD_MSG';
  if (Array.isArray(v)) {
    if (v.length > TEST_ARG_ARRAY) return 'BAD_MSG';
    for (const x of v) {
      const p = scanTestValue(x, depth + 1);
      if (p) return p;
    }
    return null;
  }
  const keys = Object.keys(v);
  if (keys.length > TEST_ARG_KEYS) return 'BAD_MSG';
  for (const k of keys) {
    if (k.length > TEST_ARG_STR) return 'BAD_TARGET';
    const p = scanTestValue(v[k], depth + 1);
    if (p) return p;
  }
  return null;
}

const isPlain = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const isId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 64 && !['__proto__', 'prototype', 'constructor'].includes(v) && /^[A-Za-z0-9_\-.:]+$/.test(v);

/** `args` omitted is {}. A non-plain object or an unknown key is BAD_MSG.
 * @returns {{ error: 'BAD_MSG', args?: undefined } | { args: any, error?: undefined }}
 */
function exact(args, keys) {
  const a = args === undefined ? {} : args;
  if (!isPlain(a)) return { error: 'BAD_MSG' };
  const got = Object.keys(a);
  if (got.length > 8) return { error: 'BAD_MSG' };
  for (const k of got) if (!keys.includes(k)) return { error: 'BAD_MSG' };
  return { args: a };
}

function pickTarget(r, out) {
  if (r.args.targetId === undefined) return { args: out };
  if (!isId(r.args.targetId)) return { error: 'BAD_TARGET' };
  return { args: { ...out, targetId: r.args.targetId } };
}

/**
 * Strict parse of one `g.test` body. `{ error }` or `{ args }` — `args` is a fresh plain object
 * containing only the fields the command accepts.
 * @param {string} cmd
 * @param {object} [args]
 * @returns {{ error: 'BAD_MSG' | 'BAD_TARGET' } | { args: object }}
 */
export function parseTestArgs(cmd, args) {
  if (!isTestCommand(cmd)) return { error: 'BAD_MSG' };
  switch (cmd) {
    case 'funds': {
      const r = exact(args, ['amount', 'targetId']);
      if (r.error) return r;
      if (!isInt(r.args.amount, 0, TEST_FUNDS_MAX)) return { error: 'BAD_TARGET' };
      return pickTarget(r, { amount: r.args.amount });
    }
    case 'chess':
    case 'item': {
      const r = exact(args, ['id', 'targetId']);
      if (r.error) return r;
      if (!isId(r.args.id)) return { error: 'BAD_TARGET' };
      return pickTarget(r, { id: r.args.id });
    }
    // ★ 2026-12-08（维护者：悬赏「指令参数不对」，自己和观战改别人都一样）：
    //   管理面板发的是 `{ id, enemyKey, count }`（见 public/js/ui/adminTools.js 的 argsForRow），
    //   而这里以前只放行 `enemyKey` —— `id` 被判成未知字段，请求根本到不了 `_applyTest`，
    //   直接 BAD_MSG（界面上就是「指令参数不对」）。2026-11-18 那次只改了 `_applyTest` / `_testBounty`
    //   （它们已经认 `enemyKey ?? id` 和 count），漏掉了这层严格解析。
    //   现在两者都认（兼容旧客户端只发 id），并放行 1..99 的 count；别的不合法值照旧拒绝。
    case 'bounty': {
      const r = exact(args, ['enemyKey', 'id', 'count', 'targetId']);
      if (r.error) return r;
      const key = r.args.enemyKey ?? r.args.id;
      if (!isId(key)) return { error: 'BAD_TARGET' };
      if (r.args.count !== undefined && !isInt(r.args.count, 1, 99)) return { error: 'BAD_TARGET' };
      return pickTarget(r, {
        enemyKey: key,
        ...(r.args.count === undefined ? {} : { count: r.args.count }),
      });
    }
    case 'token': {
      const r = exact(args, ['id', 'ownerUid', 'targetId']);
      if (r.error) return r;
      if (!isId(r.args.id) || !isInt(r.args.ownerUid, 1, 2 ** 31)) return { error: 'BAD_TARGET' };
      return pickTarget(r, { id: r.args.id, ownerUid: r.args.ownerUid });
    }
    case 'lp': {
      const r = exact(args, ['value', 'targetId']);
      if (r.error) return r;
      if (!isInt(r.args.value, 0, TEST_LP_MAX)) return { error: 'BAD_TARGET' };
      return pickTarget(r, { value: r.args.value });
    }
    case 'hp':
    case 'teamLp': {
      const hi = cmd === 'teamLp' ? TEST_TEAM_LP_MAX : 1e9;
      const r = exact(args, ['value']);
      if (r.error) return r;
      if (!isInt(r.args.value, 0, hi)) return { error: 'BAD_TARGET' };
      return { args: { value: r.args.value } };
    }
    case 'round': {
      const r = exact(args, ['round']);
      if (r.error) return r;
      if (!isInt(r.args.round, 1, TEST_ROUND_MAX)) return { error: 'BAD_TARGET' };
      return { args: { round: r.args.round } };
    }
    case 'phase': {
      const r = exact(args, ['name']);
      if (r.error) return r;
      if (!PHASES.has(r.args.name)) return { error: 'BAD_TARGET' };
      return { args: { name: r.args.name } };
    }
    case 'shop': {
      const r = exact(args, ['slots']);
      if (r.error) return r;
      const slots = r.args.slots;
      if (!Array.isArray(slots) || slots.length < 1 || slots.length > TEST_SHOP_SLOTS_MAX) return { error: 'BAD_TARGET' };
      const out = [];
      for (const s of slots) {
        if (!isPlain(s) || Object.keys(s).length !== 2 || !Object.hasOwn(s, 'kind') || !Object.hasOwn(s, 'id')) return { error: 'BAD_MSG' };
        if (s.kind !== 'chess' && s.kind !== 'item') return { error: 'BAD_TARGET' };
        if (!isId(s.id)) return { error: 'BAD_TARGET' };
        out.push({ kind: s.kind, id: s.id });
      }
      return { args: { slots: out } };
    }
    case 'timers': {
      const r = exact(args, ['on']);
      if (r.error) return r;
      if (typeof r.args.on !== 'boolean') return { error: 'BAD_TARGET' };
      return { args: { on: r.args.on } };
    }
    case 'bond': {
      const r = exact(args, ['id', 'layers', 'count', 'targetId']);
      if (r.error) return r;
      if (!isId(r.args.id)) return { error: 'BAD_TARGET' };
      // `layers` 可选：省略表示「比这个玩家现在多一层」，由 _testBond 补（只有它知道当前层数）。
      // 管理员工具那个面板是「点一下就生效」的列表，无从知道当前层数；以前这里强制要求绝对值，
      // 导致在管理员工具里点任何盟约都必然 BAD_TARGET（而且是不带 detail 的那种）。
      if (r.args.layers !== undefined && !isInt(r.args.layers, 0, TEST_LAYERS_MAX)) return { error: 'BAD_TARGET' };
      if (r.args.count !== undefined && !isInt(r.args.count, 0, 99)) return { error: 'BAD_TARGET' };
      return pickTarget(r, {
        id: r.args.id,
        ...(r.args.layers === undefined ? {} : { layers: r.args.layers }),
        ...(r.args.count === undefined ? {} : { count: r.args.count }),
      });
    }
    case 'strategy': {
      const r = exact(args, ['id', 'resetLp', 'targetId']);
      if (r.error) return r;
      if (!isId(r.args.id)) return { error: 'BAD_TARGET' };
      const out = { id: r.args.id };
      if (r.args.resetLp !== undefined) {
        if (typeof r.args.resetLp !== 'boolean') return { error: 'BAD_TARGET' };
        out.resetLp = r.args.resetLp;
      }
      return pickTarget(r, out);
    }
    case 'level': {
      const r = exact(args, ['targetId']);
      if (r.error) return r;
      return pickTarget(r, {});
    }
    case 'choice': {
      const r = exact(args, ['idx', 'choiceId', 'targetId']);
      if (r.error) return r;
      if (!isInt(r.args.idx, 0, 5)) return { error: 'BAD_TARGET' };
      const out = { idx: r.args.idx };
      if (r.args.choiceId !== undefined) {
        if (!isId(r.args.choiceId)) return { error: 'BAD_TARGET' };
        out.choiceId = r.args.choiceId;
      }
      return pickTarget(r, out);
    }
    // 深渊回响专用：id 或 ids + 可选 clear（清除而不是添加）
    case 'echoBlessing':
    case 'echoCurse': {
      const r = exact(args, ['id', 'clear']);
      if (r.error) return r;
      if (r.args.id !== undefined && !isId(r.args.id)) return { error: 'BAD_TARGET' };
      if (r.args.clear !== undefined && typeof r.args.clear !== 'boolean') return { error: 'BAD_TARGET' };
      if (r.args.clear !== true && r.args.id === undefined) return { error: 'BAD_TARGET' };
      return { args: { ...(r.args.id === undefined ? {} : { id: r.args.id }), ...(r.args.clear === undefined ? {} : { clear: r.args.clear }) } };
    }
    case 'echoProjection': {
      const r = exact(args, ['id', 'clear', 'targetId']);
      if (r.error) return r;
      if (r.args.id !== undefined && !isId(r.args.id)) return { error: 'BAD_TARGET' };
      if (r.args.clear !== undefined && typeof r.args.clear !== 'boolean') return { error: 'BAD_TARGET' };
      if (r.args.clear !== true && r.args.id === undefined) return { error: 'BAD_TARGET' };
      return pickTarget(r, { ...(r.args.id === undefined ? {} : { id: r.args.id }), ...(r.args.clear === undefined ? {} : { clear: r.args.clear }) });
    }
    // 管理员直接发一件深渊祭坛商品（2026-12-12）：只认目录里的 id，指名玩家在 targetId。
    case 'echoAltar': {
      const r = exact(args, ['id', 'targetId']);
      if (r.error) return r;
      if (!isId(r.args.id)) return { error: 'BAD_TARGET' };
      return pickTarget(r, { id: r.args.id });
    }
    // 深层后期管理员指令（2026-12-27）：结晶 / 符文 / 强制打开后期面板
    case 'echoCrystal': {
      const r = exact(args, ['value', 'delta', 'clear']);
      if (r.error) return r;
      if (r.args.clear !== undefined && typeof r.args.clear !== 'boolean') return { error: 'BAD_TARGET' };
      if (r.args.value !== undefined && !isInt(r.args.value, 0, 99999)) return { error: 'BAD_TARGET' };
      if (r.args.delta !== undefined && !isInt(r.args.delta, -99999, 99999)) return { error: 'BAD_TARGET' };
      if (r.args.clear !== true && r.args.value === undefined && r.args.delta === undefined) return { error: 'BAD_TARGET' };
      return { args: r.args };
    }
    case 'echoRune': {
      const r = exact(args, ['id', 'type', 'row', 'col', 'clear']);
      if (r.error) return r;
      if (r.args.clear !== undefined && typeof r.args.clear !== 'boolean') return { error: 'BAD_TARGET' };
      if (r.args.clear === true) return { args: { clear: true } };
      const type = r.args.type !== undefined ? r.args.type : r.args.id;
      if (!isId(type)) return { error: 'BAD_TARGET' };
      if (r.args.row !== undefined && !isInt(r.args.row, 0, 30)) return { error: 'BAD_TARGET' };
      if (r.args.col !== undefined && !isInt(r.args.col, 0, 40)) return { error: 'BAD_TARGET' };
      return { args: { type, ...(r.args.row === undefined ? {} : { row: r.args.row }), ...(r.args.col === undefined ? {} : { col: r.args.col }) } };
    }
    case 'echoPanel': {
      const r = exact(args, ['kind']);
      if (r.error) return r;
      if (!['choice', 'contract', 'workshop', 'fuse'].includes(r.args.kind)) return { error: 'BAD_TARGET' };
      return { args: { kind: r.args.kind } };
    }
    case 'echoWord': {
      const r = exact(args, ['ids', 'clear']);
      if (r.error) return r;
      if (r.args.clear === true) return { args: { clear: true } };
      const ids = r.args.ids;
      if (!Array.isArray(ids) || ids.length > 12) return { error: 'BAD_TARGET' };
      for (const id of ids) if (!isId(id)) return { error: 'BAD_TARGET' };
      return { args: { ids: ids.map(String) } };
    }
    default:
      return { error: 'BAD_MSG' };
  }
}
