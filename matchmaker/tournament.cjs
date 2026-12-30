// matchmaker/tournament.cjs — 赛事队伍名单 + 管理后台接口（2026-12-21，维护者）。
//
// 「队长开房」模式：管理员在管理后台把某些账号绑定为某队队长并登记队员；节点建房 / 进房时
// 读同一份 content/tournament-teams.json：
//   · 只有 captain 能建 variant:'tournament' 房；
//   · 只有该队 members 里的账号能 join / spectate 这队房（按 accountId，改名不影响）。
//
// 存储：<部署根>/content/tournament-teams.json（运行时数据，不入本仓库）。
// 接口（都要管理员权限，非管理员一律 404，和 /admin.html 一样不暴露存在性）：
//   GET  /api/tournament/teams   → { ok, enabled, version, difficulty, teamSize, experimental, teams }
//   POST /api/tournament/teams   → body { enabled?, version?, difficulty?, teamSize?, experimental?, teams } 整份替换（页面先读后写）
//
// 全局规则：version / difficulty / teamSize（1–20）/ experimental（后台统一开启的实验性选项）。
// 队伍形状：{ id, name, captainAccountId, members: [{ accountId, label }] }
//   · captainAccountId 必须在 members 里；
//   · 同一账号只能属于一个队（避免串房 / 重复记分）。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const STORE = path.join(ROOT, 'content', 'tournament-teams.json');
const MAX_TEAMS = 2000;
// 一支队伍最多 20 人；实际人数由全局 `teamSize`（1–20）限制，见 normalize()。
const MAX_MEMBERS = 20;
const MAX_NAME = 40;
const TEAM_SIZE_MIN = 1;
const TEAM_SIZE_MAX = 20;
const DEFAULT_TEAM_SIZE = 4;
// 赛事名字（全局，默认「最强卫戍争霸赛」；后台可改成下一届的名字）
const MAX_MATCH_NAME = 60;
const normMatchName = (value) => String(value == null ? '' : value).trim().slice(0, MAX_MATCH_NAME);
// 观战延迟（秒）：0 = 实时；最大 120 秒。
const MAX_SPECTATOR_DELAY_SEC = 120;
const normSpectatorDelay = (value) => {
  const n = Math.round(Number(value));
  return Number.isInteger(n) && n >= 0 && n <= MAX_SPECTATOR_DELAY_SEC ? n : 0;
};
// 暂停策略：off = 禁止暂停；vote = 全员投票暂停；disconnect = 掉线自动暂停（仅掉线触发，不能手动投票暂停）；
// disconnect_vote = 掉线自动暂停 + 全员投票暂停（两者都开放）。
const PAUSE_POLICIES = ['off', 'vote', 'disconnect', 'disconnect_vote'];
const normPausePolicy = (value) => (PAUSE_POLICIES.includes(value) ? value : 'off');
// 观战延迟策略：seconds = 按秒延迟；round = 观战画面落后一回合（每回合结算后才放出该回合并回放，防对手报点）。
const normSpectatorDelayPolicy = (value) => (value === 'round' ? 'round' : 'seconds');
// 赛事房可以用后台统一开启的实验性规则。这里只做**白名单**整理；
// 节点建房时还会用 shared/experimental.js 的 isExperimental() 再校验一次。
// 与房间「实验性功能」一致的关系：
//   · 禁用鸭爵 / 允许重复策略 / 鸭爵叠加只在队伍人数 > 4 时存在；
//   · 鸭爵叠加必须同时满足「允许重复策略」且「没有禁用鸭爵」；
//   · AI 联防置后只对 AI 队友有意义，赛事房没有 AI，**不写入赛事配置**。
const EXP_FLAGS = ['disableDuckLord', 'allowRepeat', 'stackDuckLord', 'disableLayerCap', 'traitStackUnlimited', 'disableHitLimit'];
const EXP_CAPACITY_FLAGS = new Set(['disableDuckLord', 'allowRepeat', 'stackDuckLord']);
const EXP_MULTIPLIERS = ['enemyHpMul', 'enemyAtkMul', 'bossHpMul', 'bossAtkMul'];
const ENEMY_MULTIPLIERS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 5, 6, 8, 10];
const MAX_SEED = 0xFFFFFFFF;
// 与 server/lobby.js 的 TOURNAMENT_NODE_SEAT_BUDGET 保持一致：单节点同时进行的赛事座位上限。
const TOURNAMENT_NODE_SEAT_BUDGET = 24;

// 禁用策略（盟约 / band）：全赛事统一。后台把选中的 bandId 存进配置；节点开局时交给
// GameData.bandAllowed，被禁的策略不会出现在选策略界面、服务端也会拒绝直接选择。
// 名字不存进配置（只存 id）：后台展示时按当前版本从节点的 data/<...>/bands.json 读。
const MAX_BANNED_BANDS = 200;
// 官方版本 id → data/ 下的目录（与 shared/versions.js 的 dir 一致；默认版本在 data/ 根）。
const BAND_SLUGS = {
  'act2autochess': '',
  'act2autochess@V2_1': 'act2autochess-v2_1',
  'act1autochess': 'act1autochess',
  'act1autochess@V1_1': 'act1autochess-v1_1',
  'act3autochess@V3_1': 'act3autochess-v3_1',
  'act3autochess@V3_1_1': 'act3autochess-v3_1_1',
};

/** 规范化禁用策略列表：只保留字符串、去重、限长。 */
function normBannedBands(value) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(value) ? value : []) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim().slice(0, 64);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_BANNED_BANDS) break;
  }
  return out;
}

/** 与 server/lobby.js 同一个稳定 JSON / 规则指纹算法：后台与节点必须算出同一个值。 */
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
function rulesHashOf(doc) {
  const rules = {
    version: doc.version,
    difficulty: doc.difficulty,
    teamSize: doc.teamSize,
    experimental: doc.experimental || null,
    unifiedSeed: doc.unifiedSeed === true,
    seed: doc.unifiedSeed === true && doc.seed != null ? doc.seed >>> 0 : null,
    bannedBands: (Array.isArray(doc.bannedBands) ? doc.bannedBands : []).slice().sort(),
  };
  return crypto.createHash('sha256').update(stableJson(rules)).digest('hex').slice(0, 16);
}

/** 队伍名单指纹：只比较会影响比赛的字段（队伍 / 队长 / 队员），标签与显示顺序不算换人。 */
function teamsSignature(teams) {
  return JSON.stringify((Array.isArray(teams) ? teams : []).map((t) => [
    String(t && t.id), String(t && t.captainAccountId),
    (Array.isArray(t && t.members) ? t.members : []).map((m) => String(m && m.accountId)),
  ]));
}

/** data/ 下某个版本 bands.json 的实际路径：先找本仓库 data，再找各节点 data（运行时 matchmaker 没有 data 副本）。 */
function bandCatalogPath(slug) {
  const bases = [path.join(ROOT, 'data')];
  for (let n = 1; n <= 30; n++) bases.push(path.join(ROOT, `node-${n}`, 'data'));
  for (const base of bases) {
    const p = slug ? path.join(base, 'versions', slug, 'bands.json') : path.join(base, 'bands.json');
    try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return null;
}

const __bandCatalogCache = new Map();
/**
 * 某版本可展示的策略（多人模式）：id / name / sortId / effectName。读不到时返回 []。
 * 版本数据是静态的，按版本缓存；后台页只在打开 / 切版本时问。
 * @param {string} version
 * @returns {{ id: string, name: string, sortId: number, effectName: string, modeTypeList: string[]|null, inactiveModeIds: string[] }[]}
 */
function bandCatalog(version) {
  if (__bandCatalogCache.has(version)) return __bandCatalogCache.get(version);
  let out = [];
  const slug = BAND_SLUGS[version];
  if (slug !== undefined) {
    const p = bandCatalogPath(slug);
    if (p) {
      try {
        const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
        const records = raw && typeof raw === 'object' ? Object.values(raw) : [];
        out = records
          .filter((b) => b && typeof b.bandId === 'string')
          .filter((b) => !Array.isArray(b.modeTypeList) || b.modeTypeList.includes('MULTI'))
          .map((b) => ({
            id: b.bandId,
            name: String(b.name || b.bandId),
            sortId: Number.isFinite(Number(b.sortId)) ? Number(b.sortId) : 99,
            effectName: String(b.effectName || ''),
            modeTypeList: Array.isArray(b.modeTypeList) ? b.modeTypeList : null,
            inactiveModeIds: Array.isArray(b.inactiveModeIds) ? b.inactiveModeIds : [],
          }))
          .sort((a, b) => b.sortId - a.sortId || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      } catch { out = []; }
    }
  }
  __bandCatalogCache.set(version, out);
  return out;
}

/** 统一随机种子：uint32；无效返回 null。 */
function normSeed(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= MAX_SEED ? n : null;
}

/**
 * 节点返回的 `detail` 可能是可翻译消息对象（`{ msgid, params }`，shared/i18n.js 的 msg()）。
 * 管理后台是中文页面，这里直接渲染成中文，绝不能 String(object) → `[object Object]`。
 * 普通字符串 / 错误码逐字返回。
 */
function messageText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return String(value);
  const id = typeof value.msgid === 'string' ? value.msgid : '';
  if (!id) return typeof value.text === 'string' ? value.text
    : (typeof value.message === 'string' ? value.message : '');
  const params = value.params && typeof value.params === 'object' ? value.params : null;
  if (!params) return id;
  return id.replace(/\{([A-Za-z0-9_$]+)\}/g, (m, key) => (params[key] == null ? m : String(params[key])));
}

/** 队伍人数：1–20 的整数，缺省 4。 */
function normTeamSize(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= TEAM_SIZE_MIN && n <= TEAM_SIZE_MAX ? n : DEFAULT_TEAM_SIZE;
}

/** 后台实验性选项白名单；没有任何实际改动时返回 null（不写 `experimental` 字段）。 */
function normExperimental(raw, teamSize = DEFAULT_TEAM_SIZE) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const multi = teamSize > 4;
  const out = {
    revivalEnabled: raw.revivalEnabled === true,
    disableSharedPool: raw.disableSharedPool === true,
  };
  for (const key of EXP_FLAGS) {
    if (raw[key] !== true) continue;
    if (!multi && EXP_CAPACITY_FLAGS.has(key)) continue;   // 4 人及以下没有这些多人策略
    out[key] = true;
  }
  // 鸭爵叠加：没有「允许重复策略」或已经「禁用鸭爵」都无从谈起。
  if (out.stackDuckLord && (!out.allowRepeat || out.disableDuckLord)) delete out.stackDuckLord;
  for (const key of EXP_MULTIPLIERS) {
    const value = Number(raw[key]);
    if (ENEMY_MULTIPLIERS.includes(value) && value !== 1) out[key] = value;
  }
  // 作弊控制台永远不进赛事配置：开了会作废成绩。
  const changed = out.revivalEnabled || out.disableSharedPool
    || Object.keys(out).some((k) => k !== 'revivalEnabled' && k !== 'disableSharedPool');
  return changed ? out : null;
}
// 赛事统一规则：管理员在后台选，节点建房时读它（不再写死在代码里）。
// 官方版本 id 与 shared/versions.js 一致；难度与 shared/constants.js 的 DIFFICULTIES 一致。
const VERSIONS = [
  { id: 'act3autochess@V3_1_1', label: '第三期下半' },
  { id: 'act3autochess@V3_1', label: '第三期上半' },
  { id: 'act2autochess', label: '第二期下半' },
  { id: 'act2autochess@V2_1', label: '第二期上半' },
  { id: 'act1autochess', label: '第一期下半' },
  { id: 'act1autochess@V1_1', label: '第一期上半' },
];
const DIFFICULTIES = ['FUNNY', 'NORMAL', 'HARD', 'ABYSS'];
const DEFAULT_VERSION = 'act3autochess@V3_1_1';
const DEFAULT_DIFFICULTY = 'ABYSS';

function json(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(s);
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(new Error('BODY_TOO_LARGE')); req.destroy(); return; } parts.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch { reject(new Error('BAD_JSON')); } });
    req.on('error', reject);
  });
}

/** 读当前名单；缺失 / 损坏时返回空名单（fail-open 会让节点拒绝建房，见 lobby 侧）。 */
function readStore() {
  try {
    const j = JSON.parse(fs.readFileSync(STORE, 'utf8'));
    const teams = Array.isArray(j && j.teams) ? j.teams : [];
    const version = j && VERSIONS.some((v) => v.id === j.version) ? j.version : DEFAULT_VERSION;
    const difficulty = j && DIFFICULTIES.includes(j.difficulty) ? j.difficulty : DEFAULT_DIFFICULTY;
    const st = {
      enabled: j && j.enabled !== false, version, difficulty,
      matchName: normMatchName(j && j.matchName),
      spectatorDelaySec: normSpectatorDelay(j && j.spectatorDelaySec),
      spectatorDelayPolicy: normSpectatorDelayPolicy(j && j.spectatorDelayPolicy),
      pausePolicy: normPausePolicy(j && j.pausePolicy),
      teamSize: normTeamSize(j && j.teamSize),
      experimental: normExperimental(j && j.experimental, normTeamSize(j && j.teamSize)),
      unifiedSeed: j && j.unifiedSeed === true,
      seed: normSeed(j && j.seed),
      bannedBands: normBannedBands(j && j.bannedBands),
      allowOwnerTools: !(j && j.allowOwnerTools === false),
      rosterLocked: !!(j && j.rosterLocked === true),
      // 赛事招募：只在赛事报名期间由后台手动开放；默认关闭（不写进配置 = 关闭）。
      recruitOpen: !!(j && j.recruitOpen === true),
      teams,
    };
    st.rulesHash = rulesHashOf(st);
    return st;
  } catch {
    const st = {
      enabled: true, version: DEFAULT_VERSION, difficulty: DEFAULT_DIFFICULTY, matchName: '',
      spectatorDelaySec: 0, spectatorDelayPolicy: 'seconds', pausePolicy: 'off', teamSize: DEFAULT_TEAM_SIZE,
      experimental: null, unifiedSeed: false, seed: null, bannedBands: [], allowOwnerTools: true,
      rosterLocked: false, recruitOpen: false, teams: [],
    };
    st.rulesHash = rulesHashOf(st);
    return st;
  }
}

function writeStore(doc) {
  fs.mkdirSync(path.dirname(STORE), { recursive: true });
  const tmp = STORE + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8');
  fs.renameSync(tmp, STORE);
}

const accId = (v) => (/^[0-9]{1,20}$/.test(String(v || '').trim()) ? String(v).trim() : '');

/**
 * 管理页整份保存时，缺省的新字段沿用当前值（旧页面 / 旧缓存不会把 teamSize 重置成 4）。
 * 明确提交的字段（包括显式 null）以提交值为准。
 */
function mergeUpdate(current, body) {
  const cur = current && typeof current === 'object' ? current : readStore();
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  return {
    ...cur,
    ...b,
    matchName: Object.prototype.hasOwnProperty.call(b, 'matchName') ? b.matchName : cur.matchName,
    spectatorDelaySec: b.spectatorDelaySec != null && b.spectatorDelaySec !== '' ? b.spectatorDelaySec : cur.spectatorDelaySec,
    spectatorDelayPolicy: b.spectatorDelayPolicy === 'round' || b.spectatorDelayPolicy === 'seconds' ? b.spectatorDelayPolicy : cur.spectatorDelayPolicy,
    pausePolicy: b.pausePolicy != null && b.pausePolicy !== '' ? b.pausePolicy : cur.pausePolicy,
    teamSize: b.teamSize != null && b.teamSize !== '' ? b.teamSize : cur.teamSize,
    unifiedSeed: typeof b.unifiedSeed === 'boolean' ? b.unifiedSeed : cur.unifiedSeed,
    seed: Object.prototype.hasOwnProperty.call(b, 'seed') ? b.seed : cur.seed,
    bannedBands: Object.prototype.hasOwnProperty.call(b, 'bannedBands') ? b.bannedBands : cur.bannedBands,
    allowOwnerTools: typeof b.allowOwnerTools === 'boolean' ? b.allowOwnerTools : cur.allowOwnerTools,
    rosterLocked: typeof b.rosterLocked === 'boolean' ? b.rosterLocked : cur.rosterLocked,
    recruitOpen: typeof b.recruitOpen === 'boolean' ? b.recruitOpen : cur.recruitOpen,
    experimental: Object.prototype.hasOwnProperty.call(b, 'experimental') ? b.experimental : cur.experimental,
  };
}

/** 校验并规整整份名单；返回 { doc } 或 { error }。 */
function normalize(payload) {
  // 统一规则：版本 / 难度由管理员在后台选；缺省用默认值（旧文件没有这两个字段也能读）。
  const version = payload && payload.version != null && payload.version !== '' ? String(payload.version).trim() : DEFAULT_VERSION;
  if (!VERSIONS.some((v) => v.id === version)) return { error: 'unknown version' };
  const difficulty = payload && payload.difficulty != null && payload.difficulty !== '' ? String(payload.difficulty).trim() : DEFAULT_DIFFICULTY;
  if (!DIFFICULTIES.includes(difficulty)) return { error: 'unknown difficulty' };
  // 队伍人数（全赛事统一）1–20；赛事房容量与开局所需人数都用它。
  const teamSizeRaw = payload && payload.teamSize != null && payload.teamSize !== '' ? Number(payload.teamSize) : DEFAULT_TEAM_SIZE;
  if (!Number.isInteger(teamSizeRaw) || teamSizeRaw < TEAM_SIZE_MIN || teamSizeRaw > TEAM_SIZE_MAX) {
    return { error: `team size must be ${TEAM_SIZE_MIN}-${TEAM_SIZE_MAX}` };
  }
  const teamSize = teamSizeRaw;
  const matchName = normMatchName(payload && payload.matchName);
  const spectatorDelaySec = normSpectatorDelay(payload && payload.spectatorDelaySec);
  const spectatorDelayPolicy = normSpectatorDelayPolicy(payload && payload.spectatorDelayPolicy);
  const pausePolicy = normPausePolicy(payload && payload.pausePolicy);
  const experimental = normExperimental(payload && payload.experimental, teamSize);
  // 统一随机种子（公平性）：开启后所有赛事房用同一个 uint32 种子；没填就生成一个并保存。
  const unifiedSeed = !!(payload && payload.unifiedSeed === true);
  let seed = normSeed(payload && payload.seed);
  if (unifiedSeed && seed == null) seed = crypto.randomInt(1, 2 ** 32);
  // 禁用策略：只保存当前版本确实存在的 id（切版本时旧策略自动失效）；不能把全部策略都禁掉。
  let bannedBands = normBannedBands(payload && payload.bannedBands);
  const catalog = bandCatalog(version);
  if (catalog.length) {
    const known = new Set(catalog.map((b) => b.id));
    bannedBands = bannedBands.filter((id) => known.has(id));
    if (bannedBands.length >= catalog.length) return { error: 'cannot ban every strategy' };
  }
  const allowOwnerTools = !(payload && payload.allowOwnerTools === false);
  const rosterLocked = !!(payload && payload.rosterLocked === true);
  const recruitOpen = !!(payload && payload.recruitOpen === true);
  const src = Array.isArray(payload && payload.teams) ? payload.teams : null;
  if (!src) return { error: 'teams must be an array' };
  if (src.length > MAX_TEAMS) return { error: 'too many teams' };
  const seen = new Set();
  const ids = new Set();
  const teams = [];
  for (const raw of src) {
    if (!raw || typeof raw !== 'object') return { error: 'bad team' };
    const name = String(raw.name || '').trim().slice(0, MAX_NAME);
    if (!name) return { error: 'team name is required' };
    let id = String(raw.id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id) || ids.has(id)) id = 't-' + crypto.randomBytes(4).toString('hex');
    ids.add(id);
    const members = [];
    for (const m of Array.isArray(raw.members) ? raw.members : []) {
      const accountId = accId(m && (m.accountId ?? m.id));
      if (!accountId) continue;
      if (seen.has(accountId)) return { error: `account ${accountId} is in more than one team` };
      seen.add(accountId);
      const label = String((m && (m.label || m.nickname)) || '').trim().slice(0, 40);
      members.push({ accountId, ...(label ? { label } : {}) });
      if (members.length > MAX_MEMBERS) return { error: 'too many members' };
    }
    if (!members.length) return { error: `team ${name} has no members` };
    // 「队伍人数」就是每队正式出场人数：不能比它多（多了也没座位），少了可以保存但开不了局。
    if (members.length > teamSize) return { error: `team ${name} has ${members.length} members, more than the team size (${teamSize})` };
    const captainAccountId = accId(raw.captainAccountId);
    if (!captainAccountId || !members.some((m) => m.accountId === captainAccountId)) {
      return { error: `team ${name}: captain must be one of its members` };
    }
    teams.push({ id, name, captainAccountId, members });
  }
  return {
    doc: {
      enabled: payload.enabled !== false, version, difficulty, matchName, teamSize,
      spectatorDelaySec, spectatorDelayPolicy, pausePolicy,
      ...(experimental ? { experimental } : {}),
      unifiedSeed, ...(seed != null ? { seed } : {}), bannedBands, allowOwnerTools,
      rosterLocked, recruitOpen,
      teams,
    },
  };
}

async function handle(req, res, pathname, account, opts = {}) {
  if (!pathname.startsWith('/api/tournament')) return false;
  // 管理后台用的是 Bearer sp_admin_token + sp_sid cookie（不是玩家会话），所以走 adminSession。
  const ok = await account.adminSession(req);
  if (!ok) { json(res, 404, { error: 'NOT_FOUND' }); return true; }
  // 「赛事队伍」是后台权限设置里的一项（tournament.manage）；owner 恒有。
  // 没有权限的 admin 连这个接口都看不到（404，和后台页签一致）。
  const canManage = ok.role === 'owner' || (Array.isArray(ok.perms) && ok.perms.includes('tournament.manage'));
  if (!canManage) { json(res, 404, { error: 'NOT_FOUND' }); return true; }

  // 赛事房实时列表（后台 2 秒轮询）：节点状态变化时立即补报，匹配服务内存缓存直接返回。
  // 与 /api/rooms/open 不同：带每名队员的准备 / 在线状态和「为什么不能开始」，不等 10 秒落盘。
  if (pathname === '/api/tournament/rooms' && req.method === 'GET') {
    const rooms = typeof opts.tournamentRooms === 'function' ? opts.tournamentRooms() : [];
    json(res, 200, { ok: true, at: Date.now(), rooms });
    return true;
  }
  if (pathname === '/api/tournament/teams' && req.method === 'GET') {
    const st = readStore();
    json(res, 200, {
      ok: true, enabled: st.enabled, version: st.version, difficulty: st.difficulty,
      matchName: st.matchName, spectatorDelaySec: st.spectatorDelaySec, spectatorDelayPolicy: st.spectatorDelayPolicy, pausePolicy: st.pausePolicy,
      teamSize: st.teamSize, experimental: st.experimental || null, teams: st.teams,
      unifiedSeed: st.unifiedSeed, seed: st.seed, bannedBands: st.bannedBands, allowOwnerTools: st.allowOwnerTools,
      rosterLocked: st.rosterLocked, recruitOpen: st.recruitOpen === true, rulesHash: st.rulesHash,
      versions: VERSIONS, difficulties: DIFFICULTIES,
      teamSizeMin: TEAM_SIZE_MIN, teamSizeMax: TEAM_SIZE_MAX,
      enemyMultipliers: ENEMY_MULTIPLIERS, maxSeed: MAX_SEED,
    });
    return true;
  }
  // 某版本可禁用的策略列表（后台勾选框用）：id / 名字 / 排序。读不到版本数据时返回空表，
  // 后台会提示「无法读取策略列表」，已保存的 id 仍然保留、开局时照旧生效。
  if (pathname === '/api/tournament/bands' && req.method === 'GET') {
    let version = '';
    try { version = new URL(req.url, 'http://localhost').searchParams.get('version') || ''; } catch { /* ignore */ }
    if (!VERSIONS.some((v) => v.id === version)) version = readStore().version;
    json(res, 200, { ok: true, version, bands: bandCatalog(version) });
    return true;
  }
  if (pathname === '/api/tournament/teams' && req.method === 'POST') {
    let payload;
    // 几百支队伍（每队最多 20 名队员）整份提交，放大到 4 MB。
    try { payload = await readBody(req, 4 * 1024 * 1024); } catch (e) {
      json(res, e && e.message === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: e && e.message === 'BODY_TOO_LARGE' ? 'body too large' : 'bad json' });
      return true;
    }
    // 旧版后台（或浏览器里还没刷新的页面）可能不会提交后加的字段：缺省时**沿用当前值**，
    // 不能悄悄把 teamSize 重置成 4、把 experimental / 统一种子清空。
    const current = readStore();
    // 名单锁定：锁定后不能换人 / 改队长 / 增删队伍；要改先把 rosterLocked 提交为 false 解锁。
    // 标签、显示顺序不算换人（teamsSignature 只比较队伍 / 队长 / 账号）。
    if (current.rosterLocked && payload.rosterLocked !== false
      && teamsSignature(payload.teams) !== teamsSignature(current.teams)) {
      json(res, 409, { ok: false, error: 'roster is locked' });
      return true;
    }
    const norm = normalize(mergeUpdate(current, payload));
    if (norm.error) { json(res, 400, { ok: false, error: norm.error }); return true; }
    writeStore(norm.doc);
    json(res, 200, {
      ok: true, enabled: norm.doc.enabled, version: norm.doc.version, difficulty: norm.doc.difficulty,
      matchName: norm.doc.matchName, spectatorDelaySec: norm.doc.spectatorDelaySec, spectatorDelayPolicy: norm.doc.spectatorDelayPolicy, pausePolicy: norm.doc.pausePolicy,
      teamSize: norm.doc.teamSize, experimental: norm.doc.experimental || null, teams: norm.doc.teams,
      unifiedSeed: norm.doc.unifiedSeed, seed: norm.doc.seed, bannedBands: norm.doc.bannedBands,
      allowOwnerTools: norm.doc.allowOwnerTools, rosterLocked: norm.doc.rosterLocked,
      recruitOpen: norm.doc.recruitOpen === true,
      rulesHash: rulesHashOf(norm.doc),
      versions: VERSIONS, difficulties: DIFFICULTIES,
      teamSizeMin: TEAM_SIZE_MIN, teamSizeMax: TEAM_SIZE_MAX,
      enemyMultipliers: ENEMY_MULTIPLIERS, maxSeed: MAX_SEED,
    });
    return true;
  }
  // 精确同时开始：服务端统一算一个 startAt，所有房间用同一个时间戳排定（不依赖管理员浏览器的时钟）。
  if (pathname === '/api/tournament/start-all' && req.method === 'POST') {
    let body;
    try { body = await readBody(req, 64 * 1024); } catch (e) {
      json(res, e && e.message === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: 'bad json' });
      return true;
    }
    if (typeof opts.startRoom !== 'function') { json(res, 503, { ok: false, error: 'start unavailable' }); return true; }
    const delayRaw = Number(body && body.delaySec);
    const delaySec = Math.max(1, Math.min(120, Math.round(Number.isFinite(delayRaw) ? delayRaw : 5)));
    const seen = new Set();
    const rooms = [];
    for (const row of Array.isArray(body && body.rooms) ? body.rooms : []) {
      const code = String((row && row.code) || '').toUpperCase();
      const node = Number(row && row.node);
      if (!/^[A-Z0-9]{4,6}$/.test(code) || !Number.isInteger(node) || node < 1 || node > 200 || seen.has(code)) continue;
      seen.add(code);
      const capacity = Number(row && row.capacity);
      rooms.push({ code, node, capacity: Number.isInteger(capacity) && capacity >= 1 && capacity <= 20 ? capacity : 0 });
    }
    if (!rooms.length) { json(res, 400, { ok: false, error: 'no_rooms' }); return true; }
    // 单节点赛事座位预算：同时开始全部时，同一节点的房间容量之和不能超过 24。
    // 两间 20 人房会被拒绝（节点开第一间时第二间必然超预算）；20 + 4 仍允许。
    const byNode = new Map();
    for (const room of rooms) if (room.capacity) byNode.set(room.node, (byNode.get(room.node) || 0) + room.capacity);
    const over = [...byNode].filter(([, seats]) => seats > TOURNAMENT_NODE_SEAT_BUDGET);
    if (over.length) {
      const notReady = over.map(([node, seats]) => ({
        code: `节点 ${node}`, node,
        error: `赛事座位 ${seats}/${TOURNAMENT_NODE_SEAT_BUDGET}（服务端结算上限），请把其中一队换到其他节点后再开始`,
      }));
      json(res, 200, { ok: false, error: 'NODE_CAPACITY', delaySec, notReady });
      return true;
    }
    // 第一阶段：只检查满员 / 在线 / 准备，并给未准备的房间里的玩家弹准备提示。
    // 任何一间没准备好，**这一批一间都不排定**（同时开始全部要么全开，要么先让玩家准备）。
    const checks = await Promise.all(rooms.map(async ({ code, node }) => {
      const r = await opts.startRoom(node, 'check', code);
      return {
        code, node, ok: !!(r && r.ok),
        error: messageText(r && r.body && r.body.detail)
          || messageText(r && r.body && r.body.error)
          || messageText(r && r.error) || 'not_ready',
      };
    }));
    const notReady = checks.filter((x) => !x.ok).map((x) => ({ code: x.code, node: x.node, error: messageText(x.error) || 'not_ready' }));
    if (notReady.length) {
      json(res, 200, { ok: false, error: 'NOT_READY', delaySec, notReady, ready: checks.filter((x) => x.ok).map((x) => x.code) });
      return true;
    }
    // 第二阶段：所有房间都已准备，统一 startAt 排定。
    const startAt = Date.now() + delaySec * 1000;
    const results = await Promise.all(rooms.map(async ({ code, node }) => {
      const r = await opts.startRoom(node, 'start', code, startAt);
      return {
        code, node, ok: !!(r && r.ok),
        error: messageText(r && r.body && r.body.detail)
          || messageText(r && r.body && r.body.error)
          || messageText(r && r.error) || 'start_failed',
      };
    }));
    const scheduled = results.filter((x) => x.ok).map((x) => x.code);
    const failed = results.filter((x) => !x.ok).map((x) => ({ code: x.code, error: messageText(x.error) || 'start_failed' }));
    json(res, 200, { ok: true, startAt, delaySec, scheduled, failed });
    return true;
  }
  // 后台直接开始赛事房：签名转发到该节点的 /admin/room/start（管理员不必进房间占观战位）。
  if (pathname === '/api/tournament/start' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) {
      json(res, e && e.message === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: 'bad json' });
      return true;
    }
    const code = String((body && body.code) || '').toUpperCase();
    const node = Number(body && body.node);
    const startAtRaw = body && body.startAt;
    const startAt = startAtRaw == null || startAtRaw === '' ? 0 : Number(startAtRaw);
    if (!/^[A-Z0-9]{4,6}$/.test(code) || !Number.isInteger(node) || node < 1 || node > 200
      || (startAt !== 0 && (!Number.isInteger(startAt) || startAt < Date.now() - 1000 || startAt > Date.now() + 120_000))) {
      json(res, 400, { ok: false, error: 'bad_request' });
      return true;
    }
    if (typeof opts.startRoom !== 'function') {
      json(res, 503, { ok: false, error: 'start unavailable' });
      return true;
    }
    const r = await opts.startRoom(node, 'start', code, startAt || null);
    if (r && r.ok) {
      json(res, 200, { ok: true, code, node, ...(r.body && r.body.scheduledAt ? { scheduledAt: r.body.scheduledAt } : {}) });
      return true;
    }
    const status = r && r.status ? r.status : 502;
    const err = messageText(r && r.body && r.body.error)
      || messageText(r && r.body && r.body.detail)
      || messageText(r && r.error) || 'start_failed';
    // 把节点的中文原因（detail）一起带给后台，否则页面只显示一个 NOT_READY，管理员不知道差在哪。
    // detail 可能是 { msgid, params }，必须先渲染；直接 String() 会变成 [object Object]。
    const detail = messageText(r && r.body && r.body.detail);
    json(res, status, { ok: false, error: String(err), ...(detail ? { detail } : {}) });
    return true;
  }

  json(res, 404, { error: 'NOT_FOUND' });
  return true;
}

module.exports = {
  handle, readStore, normalize, mergeUpdate, normExperimental, normTeamSize, messageText, bandCatalog, normBannedBands,
  rulesHashOf, stableJson, teamsSignature,
  STORE, VERSIONS, DIFFICULTIES, DEFAULT_TEAM_SIZE, TEAM_SIZE_MIN, TEAM_SIZE_MAX, ENEMY_MULTIPLIERS, MAX_SEED,
  TOURNAMENT_NODE_SEAT_BUDGET,
};
