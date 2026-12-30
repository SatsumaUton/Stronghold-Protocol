// matchmaker/tournamentBoard.cjs — 赛事积分归档 + 榜单（MySQL，2026-12-21）。
//
// 节点在赛事房结算时算分并 POST /api/tournament/report（body 用 .secrets/watch-secret HMAC 签名，
// 防止有人经 nginx 的 /mm/ 直接伪造分数）。榜单 GET /api/tournament/board 公开只读。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const account = require('./account.cjs');

const ROOT = path.join(__dirname, '..');
const MAX_TEAMS = 50;

async function ensureSchema() {
  await account.db().query(`CREATE TABLE IF NOT EXISTS tournament_results (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    match_key VARCHAR(80) NOT NULL,
    team_id VARCHAR(32) NOT NULL,
    team_name VARCHAR(40) NOT NULL DEFAULT '',
    match_name VARCHAR(60) NOT NULL DEFAULT '',
    node INT NOT NULL DEFAULT 0,
    room_code VARCHAR(8) NOT NULL DEFAULT '',
    ended_at BIGINT NOT NULL,
    score INT NOT NULL DEFAULT 0,
    perfect INT NOT NULL DEFAULT 0,
    unite INT NOT NULL DEFAULT 0,
    bond_layers INT NOT NULL DEFAULT 0,
    boss TINYINT NOT NULL DEFAULT 0,
    hidden TINYINT NOT NULL DEFAULT 0,
    victory TINYINT NOT NULL DEFAULT 0,
    rounds INT NOT NULL DEFAULT 0,
    players JSON NULL,
    seed BIGINT NOT NULL DEFAULT 0,
    version VARCHAR(40) NOT NULL DEFAULT '',
    difficulty VARCHAR(10) NOT NULL DEFAULT '',
    rules_hash VARCHAR(32) NOT NULL DEFAULT '',
    started_at BIGINT NOT NULL DEFAULT 0,
    UNIQUE KEY uk_match (match_key)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 老库补列（首次部署 / 之前没有这些审计字段）。重复执行时 MySQL 会报重复列，忽略即可。
  try {
    await account.db().query(`ALTER TABLE tournament_results
      ADD COLUMN seed BIGINT NOT NULL DEFAULT 0,
      ADD COLUMN version VARCHAR(40) NOT NULL DEFAULT '',
      ADD COLUMN difficulty VARCHAR(10) NOT NULL DEFAULT '',
      ADD COLUMN started_at BIGINT NOT NULL DEFAULT 0`);
  } catch { /* 列已存在 */ }
  try {
    await account.db().query(`ALTER TABLE tournament_results ADD COLUMN rules_hash VARCHAR(32) NOT NULL DEFAULT ''`);
  } catch { /* 列已存在 */ }
  try {
    await account.db().query(`ALTER TABLE tournament_results ADD COLUMN match_name VARCHAR(60) NOT NULL DEFAULT ''`);
  } catch { /* 列已存在 */ }
  // 每回合积分流水：赛后和玩家对峙用的原始证据（加减分明细 + 当时每名队员的盟约层数）。
  await account.db().query(`CREATE TABLE IF NOT EXISTS tournament_rounds (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    match_key VARCHAR(80) NOT NULL,
    team_id VARCHAR(32) NOT NULL,
    node INT NOT NULL DEFAULT 0,
    room_code VARCHAR(8) NOT NULL DEFAULT '',
    round_no INT NOT NULL DEFAULT 0,
    kind VARCHAR(8) NOT NULL DEFAULT 'round',
    at BIGINT NOT NULL,
    score_before INT NOT NULL DEFAULT 0,
    score_after INT NOT NULL DEFAULT 0,
    delta INT NOT NULL DEFAULT 0,
    perfect TINYINT NOT NULL DEFAULT 0,
    unite TINYINT NOT NULL DEFAULT 0,
    bond_layers INT NOT NULL DEFAULT 0,
    bond_points INT NOT NULL DEFAULT 0,
    bond_delta INT NOT NULL DEFAULT 0,
    boss TINYINT NOT NULL DEFAULT 0,
    hidden TINYINT NOT NULL DEFAULT 0,
    players JSON NULL,
    changes JSON NULL,
    UNIQUE KEY uk_round (match_key, round_no, kind)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

function reportSecret() {
  try { return fs.readFileSync(path.join(ROOT, '.secrets', 'watch-secret'), 'utf8').trim(); } catch { return ''; }
}
/** 节点上报签名：base64url(HMAC-SHA256(watch-secret, 原始 body))。 */
function verifyReportSig(raw, sig) {
  const sec = reportSecret();
  if (!sec || typeof sig !== 'string' || !sig) return false;
  const want = crypto.createHmac('sha256', sec).update(raw).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const int = (v, max = 1e9) => Math.max(0, Math.min(max, Math.trunc(Number(v) || 0)));
const str = (v, n) => String(v == null ? '' : v).slice(0, n);

/** 有效盟约：全队层数相加，每 50 层 1 分（允许队员混合凑 50）。 */
const teamBondPoints = (layers) => Math.floor(layers.reduce((n, v) => n + Math.max(0, Number(v) || 0), 0) / 50);

/** 把队伍盟约分按各自层数分摊给队员（最大余数法），合计等于 points；仅用于个人明细展示。 */
function allocateShares(layers, points) {
  const total = layers.reduce((n, v) => n + Math.max(0, Number(v) || 0), 0);
  const p = Math.max(0, Math.trunc(Number(points) || 0));
  if (!(p > 0) || !(total > 0)) return layers.map(() => 0);
  const exact = layers.map((v) => p * Math.max(0, Number(v) || 0) / total);
  const out = exact.map(Math.floor);
  let left = p - out.reduce((a, b) => a + b, 0);
  const order = exact
    .map((v, i) => ({ i, frac: v - Math.floor(v), layers: Math.max(0, Number(layers[i]) || 0) }))
    .sort((a, b) => b.frac - a.frac || b.layers - a.layers || a.i - b.i);
  for (let k = 0; left > 0 && order.length; k++, left--) out[order[k % order.length].i] += 1;
  return out;
}

/** Signed integer (score deltas / bond deltas can be negative). */
const signed = (v, max = 1e9) => Math.max(-max, Math.min(max, Math.trunc(Number(v) || 0)));

/** JSON column → array (mysql2 may hand back a Buffer or a string). */
function jsonList(v) {
  if (Buffer.isBuffer(v)) v = v.toString('utf8');
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') { try { const x = JSON.parse(v); return Array.isArray(x) ? x : []; } catch { return []; } }
  return [];
}

/** Keep a bond list small: only the fields the dispute view needs. */
function cleanBonds(v) {
  return (Array.isArray(v) ? v.slice(0, 16) : []).map((b) => ({
    id: str(b && b.id, 60), name: str(b && b.name, 40), layers: int(b && b.layers, 1e8),
  })).filter((b) => b.layers > 0);
}

/** The per-player evidence of one round (active / inactive / temporary bond layers). */
function cleanPlayers(v) {
  return (Array.isArray(v) ? v.slice(0, 20) : []).map((p) => ({
    playerId: str(p && p.playerId, 60), name: str(p && p.name, 40), seat: int(p && p.seat, 20),
    left: p && p.left === true,
    bondLayers: int(p && p.bondLayers, 1e8), activeLayers: int(p && p.activeLayers, 1e8),
    bondScore: int(p && p.bondScore, 1e8),
    perfectRounds: int(p && p.perfectRounds, 1e6), leaks: int(p && p.leaks, 1e6),
    bonds: cleanBonds(p && p.bonds), off: cleanBonds(p && p.off), temp: cleanBonds(p && p.temp),
  }));
}

function cleanChanges(v) {
  const list = (a) => (Array.isArray(a) ? a.slice(0, 30) : []).map((c) => ({
    playerId: str(c && c.playerId, 60), player: str(c && c.player, 40),
    bondId: str(c && c.bondId, 60), bond: str(c && c.bond, 40),
    from: int(c && c.from, 1e8), to: int(c && c.to, 1e8),
  }));
  return { lost: list(v && v.lost), gained: list(v && v.gained) };
}

async function report(body) {
  const matchKey = str(body && body.matchKey, 80);
  const teamId = str(body && body.teamId, 32);
  if (!matchKey || !teamId) return { ok: false, error: 'bad_report' };
  // 同一场比赛每回合上报一次：按 matchKey 覆盖成**最新累计分**（榜单汇总的是每场的最终分数，不重复累加）。
  await account.db().query(
    `INSERT INTO tournament_results (match_key, team_id, team_name, match_name, node, room_code, ended_at, score, perfect, unite, bond_layers, boss, hidden, victory, rounds, players, seed, version, difficulty, rules_hash, started_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE team_name=VALUES(team_name), match_name=IF(VALUES(match_name) = '', match_name, VALUES(match_name)), node=VALUES(node), room_code=VALUES(room_code),
       ended_at=VALUES(ended_at), score=VALUES(score), perfect=VALUES(perfect), unite=VALUES(unite),
       bond_layers=VALUES(bond_layers), boss=VALUES(boss), hidden=VALUES(hidden), victory=VALUES(victory),
       rounds=VALUES(rounds), players=VALUES(players), seed=VALUES(seed), version=VALUES(version),
       difficulty=VALUES(difficulty), rules_hash=VALUES(rules_hash), started_at=VALUES(started_at)`,
    [matchKey, teamId, str(body.teamName, 40), str(body.matchName, 60), int(body.node, 999), str(body.roomCode, 8), Number(body.endedAt) || Date.now(),
      int(body.score), int(body.perfect, 1e6), int(body.unite, 1e5), int(body.bondLayers, 1e8), body.boss ? 1 : 0,
      body.hidden ? 1 : 0, body.victory ? 1 : 0, int(body.rounds, 1e4),
      JSON.stringify(Array.isArray(body.players) ? body.players.slice(0, 20) : []),
      int(body.seed, 0xFFFFFFFF), str(body.version, 40), str(body.difficulty, 10), str(body.rulesHash, 32), int(body.startedAt, 1e15)],
  );
  // 每回合流水：按 (match_key, round_no, kind) 覆盖。节点每次上报带最近 20 回合，
  // 所以即使某一次上报丢了，下一次也会把缺的回合补齐。
  const log = Array.isArray(body && body.roundLog) ? body.roundLog.slice(-40) : [];
  if (log.length) {
    const rows = [];
    for (const e of log) {
      if (!e || typeof e !== 'object') continue;
      const kind = e.kind === 'final' ? 'final' : 'round';
      rows.push([
        matchKey, teamId, int(body.node, 999), str(body.roomCode, 8), int(e.no, 1e4), kind,
        Number(e.at) || Number(body.endedAt) || Date.now(),
        signed(e.scoreBefore), signed(e.scoreAfter), signed(e.delta),
        e.perfect ? 1 : 0, e.unite ? 1 : 0,
        int(e.bondLayers, 1e8), int(e.bondPoints, 1e8), signed(e.bondDelta),
        e.boss ? 1 : 0, e.hidden ? 1 : 0,
        JSON.stringify(cleanPlayers(e.players)), JSON.stringify(cleanChanges(e.changes)),
      ]);
    }
    if (rows.length) {
      const cols = 19;
      await account.db().query(
        `INSERT INTO tournament_rounds (match_key, team_id, node, room_code, round_no, kind, at, score_before, score_after, delta, perfect, unite, bond_layers, bond_points, bond_delta, boss, hidden, players, changes)
         VALUES ${rows.map(() => '(' + Array(cols).fill('?').join(',') + ')').join(',')}
         ON DUPLICATE KEY UPDATE at=VALUES(at), score_before=VALUES(score_before), score_after=VALUES(score_after),
           delta=VALUES(delta), perfect=VALUES(perfect), unite=VALUES(unite), bond_layers=VALUES(bond_layers),
           bond_points=VALUES(bond_points), bond_delta=VALUES(bond_delta), boss=VALUES(boss), hidden=VALUES(hidden),
           players=VALUES(players), changes=VALUES(changes)`,
        rows.flat(),
      );
    }
  }
  return { ok: true };
}

/**
 * 赛事榜：按比赛名字（match_name）分场记录；不传 matchName = 全部赛事，传 '' = 未命名赛事。
 * @param {{ matchName?: string | null }} [q]
 */
async function board({ matchName = null } = {}) {
  const name = matchName == null ? null : str(matchName, 60);
  const filter = name == null ? '' : 'WHERE match_name = ?';
  const filterParams = name == null ? [] : [name];
  const [rows] = await account.db().query(
    `SELECT team_id, MAX(team_name) AS team_name, COUNT(*) AS matches, SUM(score) AS score, MAX(score) AS best,
            MAX(ended_at) AS last_at, SUM(perfect) AS perfect, SUM(unite) AS unite, SUM(bond_layers) AS bond_layers,
            SUM(boss) AS boss, SUM(hidden) AS hidden
     FROM tournament_results ${filter} GROUP BY team_id ORDER BY score DESC, last_at ASC LIMIT ${MAX_TEAMS}`,
    filterParams,
  );
  const teams = rows.map((r) => ({
    teamId: r.team_id, teamName: r.team_name, matches: Number(r.matches) || 0, score: Number(r.score) || 0,
    best: Number(r.best) || 0, lastAt: Number(r.last_at) || 0, perfect: Number(r.perfect) || 0,
    unite: Number(r.unite) || 0, bondLayers: Number(r.bond_layers) || 0, boss: Number(r.boss) || 0, hidden: Number(r.hidden) || 0,
    // 队伍盟约分不在汇总里按「总层数 / 50」估算：有效盟约按个人结算，必须由下文的个人明细相加得到。
    players: [], bondPoints: 0,
  }));
  // 每个队员的个人明细：按账号（没有则 playerId）跨场次累计盟约层数 / 个人积分，
  // 这样榜单既能显示「队伍总积分」，也能展开看「每个人多少分」。
  const ids = teams.map((t) => t.teamId).filter(Boolean);
  if (ids.length) {
    try {
      const detailWhere = `team_id IN (${ids.map(() => '?').join(',')})${name == null ? '' : ' AND match_name = ?'}`;
      const detailParams = name == null ? ids : [...ids, name];
      const [detail] = await account.db().query(
        `SELECT team_id, players, bond_layers, score, perfect, unite, boss, hidden FROM tournament_results WHERE ${detailWhere}
         ORDER BY ended_at DESC`,
        detailParams,
      );
      const agg = new Map();
      // 队伍总分按新口径重算：完美 / 兜住 / BOSS / 隐藏 + **个人**盟约分（每人 floor(自己的层数 / 50)）。
      // 旧记录当时可能按「队伍总层数 / 50」算过盟约分，这里一并纠正，榜单与个人明细保持一致。
      const recalc = new Map();
      const keyOf = (p) => (p.accountId ? `a:${p.accountId}` : (p.playerId ? `p:${p.playerId}` : `s:${p.seat}:${p.name}`));
      const listOf = (v) => {
        if (Buffer.isBuffer(v)) v = v.toString('utf8');
        if (Array.isArray(v)) return v;
        if (typeof v === 'string') { try { const x = JSON.parse(v); return Array.isArray(x) ? x : []; } catch { return []; } }
        return [];
      };
      for (const row of detail) {
        const list = listOf(row.players);
        let stat = recalc.get(row.team_id);
        if (!stat) { stat = { score: 0, best: 0 }; recalc.set(row.team_id, stat); }
        if (!list.length) {
          // 旧记录没有个人明细：无法按个人口径还原，保留该场入库时记录的分数。
          const stored = Math.max(0, Number(row.score) || 0);
          stat.score += stored;
          stat.best = Math.max(stat.best, stored);
          continue;
        }
        const layers = list.map((p) => (p && typeof p === 'object' ? p.bondLayers : 0));
        const bondPoints = teamBondPoints(layers);
        const shares = allocateShares(layers, bondPoints);
        // 旧记录可能没有个人层数：退回该场入库时的分数，避免把已经记下的分抹成 0。
        const noLayers = layers.every((v) => !(Number(v) > 0)) && (Number(row.bond_layers) || 0) > 0;
        const matchScore = noLayers ? Math.max(0, Number(row.score) || 0)
          : 4 * Math.max(0, Number(row.perfect) || 0)
            + 2 * Math.max(0, Number(row.unite) || 0)
            + bondPoints
            + (row.boss ? 5 : 0) + (row.hidden ? 15 : 0);
        stat.score += matchScore;
        stat.best = Math.max(stat.best, matchScore);
        let map = agg.get(row.team_id);
        if (!map) { map = new Map(); agg.set(row.team_id, map); }
        for (const [idx, p] of list.entries()) {
          if (!p || typeof p !== 'object' || !p.name) continue;
          const key = keyOf(p);
          let e = map.get(key);
          if (!e) {
            e = {
              accountId: p.accountId ? String(p.accountId) : null,
              playerId: p.playerId ? String(p.playerId) : null,
              name: String(p.name), seat: Number.isInteger(p.seat) ? p.seat : null,
              bondLayers: 0, bondScore: 0, perfectRounds: 0, leaks: 0, matches: 0, left: p.left === true,
            };
            map.set(key, e);
          }
          e.bondLayers += Math.max(0, Number(p.bondLayers) || 0);
          // 个人分是把队伍盟约分按各自层数分摊的结果（展示用），合计等于队伍盟约分。
          e.bondScore += shares[idx] || 0;
          e.perfectRounds += Math.max(0, Number(p.perfectRounds) || 0);
          e.leaks += Math.max(0, Number(p.leaks) || 0);
          e.matches += 1;
        }
      }
      for (const t of teams) {
        const stat = recalc.get(t.teamId);
        if (stat) { t.score = stat.score; t.best = stat.best; }
        const map = agg.get(t.teamId);
        if (!map) continue;
        t.players = [...map.values()].sort((a, b) => (a.seat ?? 999) - (b.seat ?? 999) || a.name.localeCompare(b.name));
        t.bondPoints = t.players.reduce((n, p) => n + p.bondScore, 0);
      }
      // 重算后顺序可能变化
      teams.sort((a, b) => b.score - a.score || a.lastAt - b.lastAt);
    } catch { /* 个人明细读不到时仍返回队伍汇总 */ }
  }
  // 比赛名字列表：后台「赛事榜」用它切换不同赛事；空字符串是旧记录 / 未命名的测试局。
  let events = [];
  try {
    const [ev] = await account.db().query(
      `SELECT match_name, COUNT(DISTINCT match_key) AS matches, MAX(ended_at) AS last_at
       FROM tournament_results GROUP BY match_name ORDER BY last_at DESC LIMIT 200`,
    );
    events = ev.map((r) => ({
      matchName: String(r.match_name == null ? '' : r.match_name),
      matches: Number(r.matches) || 0,
      lastAt: Number(r.last_at) || 0,
    }));
  } catch { /* 赛事名字列表读不到时仍返回榜单 */ }
  return { ok: true, teams, events, matchName: name };
}

/**
 * 一支队伍（或一场比赛）的每回合积分流水。后台「回合明细」用，只读。
 * @param {{ teamId?: string, matchKey?: string }} [q]
 * @returns {Promise<{ ok: boolean, matches?: object[], error?: string }>}
 */
async function rounds({ teamId = '', matchKey = '', matchName = null } = {}) {
  const team = str(teamId, 32), key = str(matchKey, 80);
  if (!team && !key) return { ok: false, error: 'bad_request' };
  const name = matchName == null ? null : str(matchName, 60);
  const params = [key || team];
  const eventFilter = name == null ? ''
    : ' AND EXISTS (SELECT 1 FROM tournament_results tr WHERE tr.match_key = tournament_rounds.match_key AND tr.match_name = ?)';
  if (name != null) params.push(name);
  const [rows] = await account.db().query(
    `SELECT match_key, team_id, node, room_code, round_no, kind, at, score_before, score_after, delta,
            perfect, unite, bond_layers, bond_points, bond_delta, boss, hidden, players, changes
     FROM tournament_rounds WHERE ${key ? 'match_key = ?' : 'team_id = ?'}${eventFilter}
     ORDER BY at DESC, round_no ASC, kind ASC LIMIT 300`,
    params,
  );
  const byMatch = new Map();
  for (const r of rows) {
    const matchKey = String(r.match_key || '');
    let m = byMatch.get(matchKey);
    if (!m) {
      m = {
        matchKey, teamId: String(r.team_id || ''), node: Number(r.node) || 0, roomCode: String(r.room_code || ''),
        endedAt: 0, score: 0, rounds: 0, victory: false, seed: 0, version: '', difficulty: '', rulesHash: '', matchName: '', startedAt: 0, roundLog: [],
      };
      byMatch.set(matchKey, m);
    }
    let changes = { lost: [], gained: [] };
    try {
      if (Buffer.isBuffer(r.changes)) r.changes = r.changes.toString('utf8');
      const x = typeof r.changes === 'string' ? JSON.parse(r.changes) : r.changes;
      if (x && typeof x === 'object') changes = { lost: jsonList(x.lost), gained: jsonList(x.gained) };
    } catch { /* 旧记录没有 changes */ }
    m.roundLog.push({
      round: Number(r.round_no) || 0, kind: r.kind === 'final' ? 'final' : 'round', at: Number(r.at) || 0,
      scoreBefore: Number(r.score_before) || 0, scoreAfter: Number(r.score_after) || 0, delta: Number(r.delta) || 0,
      perfect: r.perfect ? 1 : 0, unite: r.unite ? 1 : 0,
      bondLayers: Number(r.bond_layers) || 0, bondPoints: Number(r.bond_points) || 0, bondDelta: Number(r.bond_delta) || 0,
      boss: r.boss ? 1 : 0, hidden: r.hidden ? 1 : 0,
      players: jsonList(r.players), changes,
    });
  }
  const matches = [...byMatch.values()];
  matches.forEach((m) => m.roundLog.sort((a, b) => (a.round - b.round) || (a.kind === 'final' ? 1 : 0) - (b.kind === 'final' ? 1 : 0)));
  if (matches.length) {
    const keys = matches.map((m) => m.matchKey);
    try {
      const [sums] = await account.db().query(
        `SELECT match_key, ended_at, score, rounds, victory, seed, version, difficulty, rules_hash, match_name, started_at
         FROM tournament_results WHERE match_key IN (${keys.map(() => '?').join(',')})`,
        keys,
      );
      for (const s of sums) {
        const m = byMatch.get(String(s.match_key || ''));
        if (!m) continue;
        m.endedAt = Number(s.ended_at) || 0;
        m.score = Number(s.score) || 0;
        m.rounds = Number(s.rounds) || 0;
        m.victory = !!s.victory;
        m.seed = Number(s.seed) || 0;
        m.version = String(s.version || '');
        m.difficulty = String(s.difficulty || '');
        m.rulesHash = String(s.rules_hash || '');
        m.matchName = String(s.match_name || '');
        m.startedAt = Number(s.started_at) || 0;
      }
    } catch { /* 汇总读不到时仍返回流水 */ }
  }
  matches.sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0));
  return { ok: true, matches: matches.slice(0, 10) };
}

/**
 * 删除赛事记录（后台测试用）：按比赛名字删除；可选只删某个队伍。
 * `matchName` 必须由调用方显式提供（空字符串 = 未命名赛事）；不提供时不删除全部。
 * @param {{ matchName: string, teamId?: string }} q
 */
async function deleteRecords({ matchName, teamId = '' } = {}) {
  if (typeof matchName !== 'string') return { ok: false, error: 'bad_request' };
  const name = str(matchName, 60);
  const team = str(teamId, 32);
  const [keys] = await account.db().query(
    `SELECT DISTINCT match_key FROM tournament_results WHERE match_name = ?${team ? ' AND team_id = ?' : ''}`,
    team ? [name, team] : [name],
  );
  const list = keys.map((r) => String(r.match_key || '')).filter(Boolean);
  let roundsDeleted = 0;
  let resultsDeleted = 0;
  if (list.length) {
    const ph = list.map(() => '?').join(',');
    const [r1] = await account.db().query(
      `DELETE FROM tournament_rounds WHERE match_key IN (${ph})${team ? ' AND team_id = ?' : ''}`,
      team ? [...list, team] : list,
    );
    roundsDeleted = Number(r1.affectedRows) || 0;
  }
  const [r2] = await account.db().query(
    `DELETE FROM tournament_results WHERE match_name = ?${team ? ' AND team_id = ?' : ''}`,
    team ? [name, team] : [name],
  );
  resultsDeleted = Number(r2.affectedRows) || 0;
  return { ok: true, results: resultsDeleted, rounds: roundsDeleted };
}

module.exports = { ensureSchema, report, board, rounds, deleteRecords, verifyReportSig };
