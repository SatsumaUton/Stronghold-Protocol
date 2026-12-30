'use strict';
// matchmaker/recruit.cjs — 赛事招募（3=1 / 1=3 等组队招募，仅赛事报名期间开放）。
//
// 设计要点：
//   · 默认关闭：只有管理后台在「赛事队伍」页勾选「开放赛事招募」且赛事启用时才开放；
//     关闭后玩家端入口隐藏、接口拒绝读写（历史帖子文件保留，下次同一赛事重新开放还能用）。
//   · 读公开（可未登录浏览），写必须登录账号；署名取账号展示名，不接受客户端自称。
//   · 一名账号在同一届赛事只保留一条有效招募帖（可编辑 / 标记已招满 / 删除）。
//   · 数据存 JSON 文件（content/recruit-posts.json），与赛事队伍名单同一套运行时数据风格，
//     不依赖数据库；按赛事（比赛名 + 版本 + 难度 + 队伍人数）隔离，换届不会串帖。
//   · 人数上限完全跟随管理后台的赛事「队伍人数」（1–20）：现有成员最多 teamSize-1 人，
//     缺人数由 teamSize - 现有人数自动算出，不写死 4 人。
//   · 帖子信息：类型（队伍招人 / 个人求组）、队名、现有成员（代号 / 水平 / 常用盟约）、
//     期望队友水平与盟约、补充说明、联系方式。
const fs = require('node:fs');
const path = require('node:path');
const tournament = require('./tournament.cjs');

// 测试可用 SP_RECRUIT_STORE 指向临时文件，避免污染生产 content/。
const storePath = () => process.env.SP_RECRUIT_STORE || path.join(__dirname, '..', 'content', 'recruit-posts.json');

const KINDS = Object.freeze(['team', 'solo']);
const STATUSES = Object.freeze(['open', 'full', 'closed']);
// 自评水平（id 存库，展示名给前端；后续改文案不影响旧帖）。
const LEVELS = Object.freeze([
  { id: 'novice', name: '新手', desc: '刚接触，主要打标准 / 低难' },
  { id: 'normal', name: '进阶', desc: '熟悉机制，能稳定打险境 / 绝境' },
  { id: 'hard', name: '熟练', desc: '能挑战终极模拟' },
  { id: 'expert', name: '大神', desc: '冲榜 / 隐藏关 / 高难速通' },
]);
const LEVEL_IDS = new Set(LEVELS.map((l) => l.id));
const DIFF_LABEL = Object.freeze({ FUNNY: '标准模拟', NORMAL: '险境模拟', HARD: '绝境模拟', ABYSS: '终极模拟' });
const DEFAULT_MATCH_NAME = '最强卫戍争霸赛';
const DEFAULT_TEAM_SIZE = Number(tournament.DEFAULT_TEAM_SIZE) || 4;
const TEAM_SIZE_MIN = Number(tournament.TEAM_SIZE_MIN) || 1;
const TEAM_SIZE_MAX = Number(tournament.TEAM_SIZE_MAX) || 20;

// 与 tournament.cjs 的 BAND_SLUGS 一致：官方版本 id → data/versions 下的目录名（默认版本在 data/ 根）。
const BOND_SLUGS = Object.freeze({
  act2autochess: '',
  'act2autochess@V2_1': 'act2autochess-v2_1',
  act1autochess: 'act1autochess',
  'act1autochess@V1_1': 'act1autochess-v1_1',
  'act3autochess@V3_1': 'act3autochess-v3_1',
  'act3autochess@V3_1_1': 'act3autochess-v3_1_1',
});

const LIMITS = Object.freeze({
  teamName: [1, 30],
  memberName: [1, 24],
  note: [0, 300],
  contact: [1, 60],
  author: [0, 48],
  memberBonds: 3,
  wantBonds: 3,
  q: 64,
  pageDefault: 20,
  pageMax: 50,
  maxPosts: 500,
  replyText: [1, 300],
  replyContact: [1, 60],
  maxReplies: 100,
});
const MAX_BODY = 32 * 1024;
const Q_WORDS = 5;

// ── 文本清洗（与 feedback.cjs 同口径）────────────────────────────────────────

function stripControls(s, keep) {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    const isCtl = (c < 0x20 && !keep.includes(ch)) || (c >= 0x7f && c <= 0x9f);
    if (!isCtl) out += ch;
  }
  return out;
}
const cps = (s) => [...String(s == null ? '' : s)].length;
function cleanLine(v) {
  if (typeof v !== 'string') return '';
  return stripControls(v.normalize('NFC'), ' \t\n\r\f\v').replace(/[\s\u00a0\u3000]+/g, ' ').trim();
}
function cleanBody(v) {
  if (typeof v !== 'string') return '';
  return stripControls(v.normalize('NFC').replace(/\r\n?/g, '\n'), '\n\t')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}
const truncCp = (s, n) => [...String(s == null ? '' : s)].slice(0, n).join('');

// ── 盟约目录（按当前赛事版本读取 data/versions/.../bonds.json）─────────────────

const bondCache = new Map();
function bondCatalogPath(slug) {
  const root = path.join(__dirname, '..');
  const bases = [path.join(root, 'data')];
  for (let n = 1; n <= 30; n++) bases.push(path.join(root, `node-${n}`, 'data'));
  for (const base of bases) {
    const p = slug ? path.join(base, 'versions', slug, 'bonds.json') : path.join(base, 'bonds.json');
    try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return null;
}
/** 当前版本可展示的盟约列表：{ id, name, isCore }，核心盟约排前。 */
function bondCatalog(version) {
  const key = String(version || '');
  if (bondCache.has(key)) return bondCache.get(key);
  let out = [];
  const slug = BOND_SLUGS[key];
  if (slug !== undefined) {
    const p = bondCatalogPath(slug);
    if (p) {
      try {
        const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
        const list = raw && typeof raw === 'object' ? Object.values(raw) : [];
        out = list
          .filter((r) => r && typeof (r.bondId || r.id) === 'string' && r.name)
          .map((r, i) => ({
            id: String(r.bondId || r.id),
            name: String(r.name),
            isCore: r.isCore === true,
            _i: i,
          }))
          .sort((a, b) => (Number(b.isCore) - Number(a.isCore)) || a._i - b._i)
          .map(({ id, name, isCore }) => ({ id, name, isCore }));
      } catch { out = []; }
    }
  }
  bondCache.set(key, out);
  return out;
}

// ── 赛事状态 / 招募板开放状态 ────────────────────────────────────────────────

function teamSizeOf(st) {
  const n = Number(st && st.teamSize);
  return Number.isInteger(n) && n >= TEAM_SIZE_MIN && n <= TEAM_SIZE_MAX ? n : DEFAULT_TEAM_SIZE;
}

function maxMembersOf(teamSize) {
  const n = Number(teamSize);
  if (!Number.isInteger(n) || n < 2) return 0;
  return Math.max(1, Math.min(TEAM_SIZE_MAX, n) - 1);
}

function eventKeyOf(st) {
  const name = String((st && st.matchName) || '').trim();
  return [name, String((st && st.version) || ''), String((st && st.difficulty) || ''), String(teamSizeOf(st))]
    .join('|').slice(0, 190);
}

/** 轻量状态（/api/pulse 与 /api/recruit/status 用，不读招募文件）。 */
function lightStatus(st = tournament.readStore()) {
  const enabled = !st || st.enabled !== false;
  const open = enabled && !!(st && st.recruitOpen === true);
  const teamSize = teamSizeOf(st);
  return {
    open,
    matchName: String((st && st.matchName) || '').trim() || DEFAULT_MATCH_NAME,
    teamSize,
  };
}

/** 页面初始化完整信息（含当前版本盟约目录）。 */
function boardMeta(st = tournament.readStore()) {
  const light = lightStatus(st);
  const versions = Array.isArray(tournament.VERSIONS) ? tournament.VERSIONS : [];
  const v = versions.find((x) => x.id === st.version);
  const version = String((st && st.version) || '');
  const difficulty = String((st && st.difficulty) || 'ABYSS');
  return {
    ...light,
    enabled: !st || st.enabled !== false,
    recruitOpen: !!(st && st.recruitOpen === true),
    maxMembers: maxMembersOf(light.teamSize),
    eventKey: eventKeyOf(st),
    version,
    versionLabel: (v && v.label) || version,
    difficulty,
    difficultyLabel: DIFF_LABEL[difficulty] || difficulty,
    levels: LEVELS,
    bonds: bondCatalog(version),
  };
}

// ── 校验 ─────────────────────────────────────────────────────────────────────

function isAdmin(user) {
  return !!user && (user.role === 'admin' || user.role === 'owner');
}

function normalizeBondList(raw, bondIds) {
  if (raw == null) return { list: [] };
  if (!Array.isArray(raw)) return { error: true };
  if (raw.length > LIMITS.memberBonds) return { error: true };
  const out = [];
  for (const x of raw) {
    if (typeof x !== 'string') return { error: true };
    const id = cleanLine(x);
    if (!id) continue;
    if (!bondIds.has(id)) return { error: true };
    if (!out.includes(id)) out.push(id);
    if (out.length > LIMITS.memberBonds) return { error: true };
  }
  return { list: out };
}

/**
 * 校验并规范化一条招募。返回 { value } 或 { error: 'INVALID', field } / { error: 'NO_SLOTS' }。
 * @param {any} input
 * @param {{ teamSize?: number, bonds?: { id: string }[] }} [opts]
 */
function validatePost(input, opts = {}) {
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const teamSize = Number(opts.teamSize);
  if (!Number.isInteger(teamSize) || teamSize < 2 || teamSize > TEAM_SIZE_MAX) return { error: 'NO_SLOTS', field: 'teamSize' };
  const maxMembers = maxMembersOf(teamSize);
  const bondIds = new Set((Array.isArray(opts.bonds) ? opts.bonds : []).map((b) => (typeof b === 'string' ? b : b && b.id)).filter(Boolean));

  const kind = cleanLine(body.kind || 'team');
  if (!KINDS.includes(kind)) return { error: 'INVALID', field: 'kind' };

  let teamName = '';
  if (kind === 'team') {
    teamName = cleanLine(body.teamName);
    const n = cps(teamName);
    if (n < LIMITS.teamName[0] || n > LIMITS.teamName[1]) return { error: 'INVALID', field: 'teamName' };
  }

  const rawMembers = Array.isArray(body.members) ? body.members : [];
  if (!rawMembers.length) return { error: 'INVALID', field: 'members' };
  if (kind === 'solo' && rawMembers.length !== 1) return { error: 'INVALID', field: 'members' };
  if (rawMembers.length > maxMembers) return { error: 'INVALID', field: 'members' };
  const members = [];
  for (let i = 0; i < rawMembers.length; i++) {
    const m = rawMembers[i] && typeof rawMembers[i] === 'object' ? rawMembers[i] : {};
    const name = cleanLine(m.name);
    const nn = cps(name);
    if (nn < LIMITS.memberName[0] || nn > LIMITS.memberName[1]) return { error: 'INVALID', field: `members[${i}].name` };
    const level = cleanLine(m.level);
    if (!LEVEL_IDS.has(level)) return { error: 'INVALID', field: `members[${i}].level` };
    const bonds = normalizeBondList(m.bonds, bondIds);
    if (bonds.error) return { error: 'INVALID', field: `members[${i}].bonds` };
    members.push({ name, level, bonds: bonds.list });
  }

  const wantLevel = cleanLine(body.wantLevel || '');
  if (wantLevel && !LEVEL_IDS.has(wantLevel)) return { error: 'INVALID', field: 'wantLevel' };
  const wantBondsRes = normalizeBondList(body.wantBonds, bondIds);
  if (wantBondsRes.error || wantBondsRes.list.length > LIMITS.wantBonds) return { error: 'INVALID', field: 'wantBonds' };

  const note = cleanBody(body.note == null ? '' : body.note);
  if (cps(note) > LIMITS.note[1]) return { error: 'INVALID', field: 'note' };

  const contact = cleanLine(body.contact);
  const cn = cps(contact);
  if (cn < LIMITS.contact[0] || cn > LIMITS.contact[1]) return { error: 'INVALID', field: 'contact' };

  return {
    value: {
      kind,
      teamName,
      members,
      wantLevel,
      wantBonds: wantBondsRes.list,
      note,
      contact,
    },
  };
}

/** 校验一条回复：内容 1–300 字，联系方式 1–60 字（必填，方便发布者联系）。 */
function validateReply(input, opts = {}) {
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  if (opts.repliesCount != null && Number(opts.repliesCount) >= LIMITS.maxReplies) return { error: 'REPLIES_FULL' };
  const text = cleanBody(body.text == null ? '' : body.text);
  const tn = cps(text);
  if (tn < LIMITS.replyText[0] || tn > LIMITS.replyText[1]) return { error: 'INVALID', field: 'text' };
  const contact = cleanLine(body.contact);
  const cn = cps(contact);
  if (cn < LIMITS.replyContact[0] || cn > LIMITS.replyContact[1]) return { error: 'INVALID', field: 'contact' };
  return { value: { text, contact } };
}

// ── 查询参数 ─────────────────────────────────────────────────────────────────

function parseQuery(url) {
  const q = url.searchParams;
  let kind = cleanLine(q.get('kind') || '');
  if (kind === 'all') kind = '';
  if (kind && !KINDS.includes(kind)) return { error: 'kind' };
  let status = cleanLine(q.get('status') || '') || 'open';
  if (!['open', 'full', 'all'].includes(status)) return { error: 'status' };
  const bond = cleanLine(q.get('bond') || '');
  if (cps(bond) > 64) return { error: 'bond' };
  const rawQ = q.get('q') || '';
  if (cps(rawQ) > LIMITS.q) return { error: 'q' };
  let before = null;
  if (q.get('before') != null && q.get('before') !== '') {
    const n = Number(q.get('before'));
    if (!Number.isSafeInteger(n) || n <= 0) return { error: 'before' };
    before = n;
  }
  let limit = LIMITS.pageDefault;
  if (q.get('limit') != null && q.get('limit') !== '') {
    const n = Number(q.get('limit'));
    if (!Number.isSafeInteger(n) || n <= 0) return { error: 'limit' };
    limit = Math.min(n, LIMITS.pageMax);
  }
  const includeHidden = q.get('includeHidden') === '1' || q.get('includeHidden') === 'true';
  return { kind, status, bond, q: cleanLine(rawQ), before, limit, includeHidden };
}

// ── 存储（JSON 文件，单进程同步读写 + 临时文件 rename 原子写入）────────────────

function storeFile() { return storePath(); }

function emptyStore() { return { version: 1, nextId: 1, nextReplyId: 1, posts: [] }; }

function maxReplyIdOf(posts) {
  let max = 0;
  for (const p of posts) {
    for (const r of Array.isArray(p && p.replies) ? p.replies : []) max = Math.max(max, Number(r && r.id) || 0);
  }
  return max;
}

function readStore() {
  try {
    const raw = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
    if (Array.isArray(raw)) {
      const posts = raw.filter((p) => p && typeof p === 'object');
      return {
        version: 1,
        nextId: Math.max(1, ...posts.map((p) => (Number(p.id) || 0) + 1)),
        nextReplyId: maxReplyIdOf(posts) + 1,
        posts,
      };
    }
    const posts = Array.isArray(raw && raw.posts) ? raw.posts.filter((p) => p && typeof p === 'object') : [];
    const maxId = posts.reduce((m, p) => Math.max(m, Number(p.id) || 0), 0);
    const nextId = Math.max(Number(raw && raw.nextId) || 1, maxId + 1);
    const nextReplyId = Math.max(Number(raw && raw.nextReplyId) || 1, maxReplyIdOf(posts) + 1);
    return { version: 1, nextId, nextReplyId, posts };
  } catch {
    return emptyStore();
  }
}

function writeStore(doc) {
  const p = storeFile();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

function authorOf(user) {
  const raw = user && (user.name || user.displayName
    || (user.nickname ? (user.tag ? `${user.nickname}#${user.tag}` : user.nickname) : ''));
  return truncCp(cleanLine(String(raw || '')), LIMITS.author[1]);
}

function toItem(post, meta, viewer, { adminView = false } = {}) {
  const members = Array.isArray(post.members) ? post.members.map((m) => ({
    name: String(m && m.name || ''),
    level: String(m && m.level || ''),
    bonds: Array.isArray(m && m.bonds) ? m.bonds.filter((b) => typeof b === 'string') : [],
  })) : [];
  const wantBonds = Array.isArray(post.wantBonds) ? post.wantBonds.filter((b) => typeof b === 'string') : [];
  const teamSize = teamSizeOf({ teamSize: post.teamSize != null ? post.teamSize : (meta && meta.teamSize) });
  const replies = (Array.isArray(post.replies) ? post.replies : []).slice(-LIMITS.maxReplies).map((r) => ({
    id: Number(r && r.id) || 0,
    author: String(r && r.author || ''),
    contact: String(r && r.contact || ''),
    text: String(r && r.text || ''),
    createdAt: Number(r && r.createdAt) || 0,
    mine: !!(viewer && viewer.id != null && r && r.accountId != null && String(r.accountId) === String(viewer.id)),
  }));
  const item = {
    id: Number(post.id) || 0,
    kind: post.kind === 'solo' ? 'solo' : 'team',
    teamName: String(post.teamName || ''),
    author: String(post.author || ''),
    members,
    wantLevel: String(post.wantLevel || ''),
    wantBonds,
    note: String(post.note || ''),
    contact: String(post.contact || ''),
    status: STATUSES.includes(post.status) ? post.status : 'open',
    createdAt: Number(post.createdAt) || 0,
    updatedAt: Number(post.updatedAt) || 0,
    teamSize,
    missing: Math.max(0, teamSize - members.length),
    replies,
    replyCount: replies.length,
    mine: !!(viewer && viewer.id != null && post.accountId != null && String(post.accountId) === String(viewer.id)),
  };
  if (adminView) item.hidden = !!post.hidden;
  return item;
}

function bondNameMap(meta) {
  const map = new Map();
  for (const b of Array.isArray(meta && meta.bonds) ? meta.bonds : []) map.set(b.id, b.name);
  return map;
}

function postHaystack(post, meta) {
  const names = bondNameMap(meta);
  const parts = [post.teamName, post.author, post.note, post.contact];
  for (const m of Array.isArray(post.members) ? post.members : []) {
    parts.push(m && m.name);
    for (const b of Array.isArray(m && m.bonds) ? m.bonds : []) parts.push(names.get(b) || b);
  }
  for (const b of Array.isArray(post.wantBonds) ? post.wantBonds : []) parts.push(names.get(b) || b);
  return parts.filter(Boolean).join(' ').toLowerCase();
}

function postHasBond(post, bond) {
  if (!bond) return true;
  for (const m of Array.isArray(post.members) ? post.members : []) {
    if (Array.isArray(m && m.bonds) && m.bonds.includes(bond)) return true;
  }
  return Array.isArray(post.wantBonds) && post.wantBonds.includes(bond);
}

// ── 读写逻辑（直接导出给测试；生产路径统一经 handle + currentUser）──────────────

function listPosts(url, viewer, meta) {
  if (!meta || !meta.open) return { error: 'CLOSED' };
  const parsed = parseQuery(url);
  if (parsed.error) return parsed;
  const adminView = isAdmin(viewer);
  const includeHidden = adminView && parsed.includeHidden;
  const bondIds = new Set((Array.isArray(meta.bonds) ? meta.bonds : []).map((b) => b.id));
  if (parsed.bond && !bondIds.has(parsed.bond)) return { error: 'bond' };
  const words = parsed.q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, Q_WORDS);
  const doc = readStore();
  const base = doc.posts.filter((p) => {
    if (String(p.eventKey || '') !== String(meta.eventKey || '')) return false;
    if (!includeHidden && p.hidden) return false;
    if (p.status === 'closed') return false;
    if (parsed.status !== 'all' && p.status !== parsed.status) return false;
    if (parsed.bond && !postHasBond(p, parsed.bond)) return false;
    if (words.length) {
      const hay = postHaystack(p, meta);
      if (!words.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
  const counts = { all: base.length, team: 0, solo: 0 };
  for (const p of base) {
    if (p.kind === 'solo') counts.solo += 1;
    else counts.team += 1;
  }
  let rows = parsed.kind ? base.filter((p) => (p.kind === 'solo' ? 'solo' : 'team') === parsed.kind) : base;
  rows = rows.slice().sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));
  if (parsed.before != null) rows = rows.filter((p) => (Number(p.id) || 0) < parsed.before);
  const next = rows.length > parsed.limit ? Number(rows[parsed.limit - 1].id) : null;
  const items = rows.slice(0, parsed.limit).map((p) => toItem(p, meta, viewer, { adminView }));
  return { items, next, counts };
}

/** 单帖详情（邮件里的直达链接 /mm/recruit.html?id=N 用）。 */
function getPost(id, viewer, meta) {
  if (!meta || !meta.open) return { error: 'CLOSED' };
  const pid = Number(id);
  if (!Number.isSafeInteger(pid) || pid <= 0) return { error: 'NOT_FOUND' };
  const doc = readStore();
  const post = doc.posts.find((p) => Number(p.id) === pid && String(p.eventKey || '') === String(meta.eventKey || ''));
  if (!post || post.status === 'closed') return { error: 'NOT_FOUND' };
  if (post.hidden && !isAdmin(viewer)) return { error: 'NOT_FOUND' };
  return { item: toItem(post, meta, viewer, { adminView: isAdmin(viewer) }) };
}

function myPost(user, meta) {
  if (!meta || !meta.open) return { error: 'CLOSED' };
  if (!user || user.id == null) return { item: null };
  const doc = readStore();
  const mine = doc.posts
    .filter((p) => String(p.eventKey || '') === String(meta.eventKey || '')
      && String(p.accountId) === String(user.id) && !p.hidden && p.status !== 'closed')
    .sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));
  return { item: mine.length ? toItem(mine[0], meta, user, { adminView: isAdmin(user) }) : null };
}

function createPost(body, user, meta) {
  if (!meta || !meta.open) return { error: 'CLOSED' };
  if (!user || user.id == null) return { error: 'LOGIN_REQUIRED' };
  const v = validatePost(body, { teamSize: meta.teamSize, bonds: meta.bonds });
  if (v.error) return v;
  const doc = readStore();
  const current = doc.posts.filter((p) => String(p.eventKey || '') === String(meta.eventKey || ''));
  const existing = current.find((p) => String(p.accountId) === String(user.id) && p.status !== 'closed' && !p.hidden);
  if (existing) return { error: 'ALREADY_POSTED', id: Number(existing.id) };
  // 只保留当前赛事的帖子；换届后旧帖在第一次写入时清理，避免文件无限增长。
  const fresh = current;
  if (fresh.length >= LIMITS.maxPosts) return { error: 'BOARD_FULL' };
  const now = Date.now();
  const post = {
    id: doc.nextId,
    eventKey: meta.eventKey,
    teamSize: teamSizeOf(meta),
    accountId: user.id,
    author: authorOf(user),
    ...v.value,
    status: 'open',
    hidden: 0,
    createdAt: now,
    updatedAt: now,
  };
  doc.nextId += 1;
  doc.posts = [...fresh, post];
  writeStore(doc);
  return { item: toItem(post, meta, user, { adminView: isAdmin(user) }) };
}

function updatePost(id, body, user, meta) {
  if (!meta || !meta.open) return { error: 'CLOSED' };
  if (!user || user.id == null) return { error: 'LOGIN_REQUIRED' };
  const doc = readStore();
  const idx = doc.posts.findIndex((p) => Number(p.id) === Number(id) && String(p.eventKey || '') === String(meta.eventKey || ''));
  if (idx < 0) return { error: 'NOT_FOUND' };
  const post = doc.posts[idx];
  if (String(post.accountId) !== String(user.id)) return { error: 'FORBIDDEN' };
  if (post.hidden) return { error: 'NOT_FOUND' };
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const keys = Object.keys(input);
  // 只改状态：标记已招满 / 重新开放。
  if (keys.length > 0 && keys.every((k) => k === 'status')) {
    const status = cleanLine(input.status);
    if (status !== 'open' && status !== 'full') return { error: 'INVALID', field: 'status' };
    post.status = status;
    post.updatedAt = Date.now();
    writeStore(doc);
    return { item: toItem(post, meta, user, { adminView: isAdmin(user) }) };
  }
  const v = validatePost(input, { teamSize: meta.teamSize, bonds: meta.bonds });
  if (v.error) return v;
  Object.assign(post, v.value, {
    teamSize: teamSizeOf(meta),
    author: authorOf(user),
    status: cleanLine(input.status) === 'full' ? 'full' : 'open',
    updatedAt: Date.now(),
  });
  writeStore(doc);
  return { item: toItem(post, meta, user, { adminView: isAdmin(user) }) };
}

function deletePost(id, user) {
  if (!user || user.id == null) return { error: 'LOGIN_REQUIRED' };
  const doc = readStore();
  const idx = doc.posts.findIndex((p) => Number(p.id) === Number(id));
  if (idx < 0) return { error: 'NOT_FOUND' };
  const post = doc.posts[idx];
  if (!isAdmin(user) && String(post.accountId) !== String(user.id)) return { error: 'FORBIDDEN' };
  doc.posts.splice(idx, 1);
  writeStore(doc);
  return { ok: true };
}

/**
 * 回复一条招募帖。回复公开显示在帖子里；返回 post / reply 供路由发送邮件通知（不阻塞保存）。
 * 已招满 / 已隐藏 / 已关闭的帖子拒绝回复；自己也可以回复自己的帖子（补充说明），但不给自己发邮件。
 */
function addReply(postId, input, user, meta) {
  if (!meta || !meta.open) return { error: 'CLOSED' };
  if (!user || user.id == null) return { error: 'LOGIN_REQUIRED' };
  const doc = readStore();
  const idx = doc.posts.findIndex((p) => Number(p.id) === Number(postId) && String(p.eventKey || '') === String(meta.eventKey || ''));
  if (idx < 0) return { error: 'NOT_FOUND' };
  const post = doc.posts[idx];
  if (post.hidden) return { error: 'NOT_FOUND' };
  if (post.status !== 'open') return { error: 'POST_FULL' };
  const existing = Array.isArray(post.replies) ? post.replies : [];
  const v = validateReply(input, { repliesCount: existing.length });
  if (v.error) return v;
  const now = Date.now();
  const reply = {
    id: Number(doc.nextReplyId) || 1,
    accountId: user.id,
    author: authorOf(user),
    text: v.value.text,
    contact: v.value.contact,
    createdAt: now,
  };
  doc.nextReplyId = reply.id + 1;
  post.replies = [...existing, reply];
  writeStore(doc);
  return {
    item: toItem(post, meta, user, { adminView: isAdmin(user) }),
    reply: { id: reply.id, accountId: reply.accountId, author: reply.author, text: reply.text, contact: reply.contact, createdAt: now },
    post,
    isOwn: post.accountId != null && String(post.accountId) === String(user.id),
  };
}

// ── 回复邮件通知（发不出去不影响回复保存）────────────────────────────────────

const PUBLIC_ORIGIN = process.env.SP_PUBLIC_ORIGIN || 'https://stronghold.luobomiao.love';

function replyMail(post, reply) {
  const title = post.kind === 'team'
    ? (String(post.teamName || '').trim() || '未命名队伍')
    : (String(post.author || '').trim() || '个人求组');
  const link = PUBLIC_ORIGIN.replace(/\/+$/, '') + '/mm/recruit.html?id=' + encodeURIComponent(String(post.id || ''));
  const subject = `【萝卜喵公益服】你的招募帖收到新回复：${title}`.slice(0, 180);
  const text = [
    `你的招募帖「${title}」收到了新的回复：`,
    '',
    String(reply && reply.text || ''),
    '',
    `回复人：${(reply && reply.author) || '玩家'}`,
    `联系方式：${(reply && reply.contact) || '（未填写）'}`,
    '',
    '查看并回复：' + link,
    '（也可以在游戏大厅顶部「赛事招募」里打开你的招募帖查看。）',
  ].join('\n');
  return { title, link, subject, text };
}

/** 有玩家回复招募帖 → 给发布者账号邮箱发一封通知（fire-and-forget）。 */
async function notifyPostAuthor(post, reply) {
  try {
    if (!post || !reply || post.accountId == null) return false;
    if (reply.accountId != null && String(post.accountId) === String(reply.accountId)) return false;
    let account = null;
    try { account = require('./account.cjs'); } catch { return false; }
    const { db, mail, MAIL } = account || {};
    if (typeof db !== 'function' || typeof mail !== 'function' || !MAIL || !MAIL.user) return false;
    const [rows] = await db().query(
      'SELECT email FROM accounts WHERE id = ? AND disabled = 0 AND deleted_at IS NULL',
      [post.accountId]);
    const row = rows && rows[0];
    const to = row && row.email ? String(row.email).trim() : '';
    if (!to) return false;
    const m = replyMail(post, reply);
    await mail().sendMail({
      from: `"萝卜喵公益服" <${MAIL.user}>`,
      to,
      subject: m.subject,
      text: m.text,
    });
    return true;
  } catch (e) {
    console.error('[recruit] 回复邮件通知失败: ' + (e && e.message));
    return false;
  }
}

function adminSetHidden(id, hidden, user, meta) {
  if (!isAdmin(user)) return { error: 'FORBIDDEN' };
  const doc = readStore();
  const post = doc.posts.find((p) => Number(p.id) === Number(id));
  if (!post) return { error: 'NOT_FOUND' };
  post.hidden = hidden ? 1 : 0;
  post.updatedAt = Date.now();
  writeStore(doc);
  return { item: toItem(post, meta || boardMeta(), user, { adminView: true }) };
}

// ── 限流（内存；只按账号限制写入频率）────────────────────────────────────────

const writeHits = new Map();
function rateLimited(accountId, now) {
  const key = String(accountId);
  const arr = (writeHits.get(key) || []).filter((t) => now - t < 10 * 60_000);
  writeHits.set(key, arr);
  if (arr.length >= 30) {
    const wait = Math.max(1, Math.ceil((arr[0] + 10 * 60_000 - now) / 1000));
    return wait;
  }
  return 0;
}
function recordHit(accountId, now) {
  const key = String(accountId);
  const arr = (writeHits.get(key) || []).filter((t) => now - t < 10 * 60_000);
  arr.push(now);
  writeHits.set(key, arr);
}

// ── HTTP 路由 ────────────────────────────────────────────────────────────────

const SEC_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'cache-control': 'no-store',
});

function sendJson(res, status, payload, extra) {
  const bodyStr = JSON.stringify(payload);
  res.writeHead(status, {
    ...SEC_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(bodyStr),
    ...(extra || {}),
  });
  res.end(bodyStr);
}
const fail = (res, status, error, extra) => sendJson(res, status, extra ? { error, ...extra } : { error });

function readJson(req) {
  return new Promise((resolve, reject) => {
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (ct !== 'application/json') return reject(Object.assign(new Error('UNSUPPORTED_MEDIA_TYPE'), { code: 415 }));
    let size = 0;
    const chunks = [];
    req.on('data', (buf) => {
      size += buf.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('TOO_LARGE'), { code: 413 }));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('BAD_JSON');
        resolve(v);
      } catch {
        reject(Object.assign(new Error('BAD_JSON'), { code: 400 }));
      }
    });
    req.on('error', () => reject(Object.assign(new Error('BAD_REQUEST'), { code: 400 })));
  });
}

function sameOrigin(req) {
  const site = String(req.headers['sec-fetch-site'] || '');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = String(req.headers.origin || '');
  if (!origin) return true;
  try {
    const o = new URL(origin);
    const host = String(req.headers.host || '');
    return o.host === host;
  } catch { return false; }
}

async function authUser(req) {
  try {
    const { currentUser } = require('./account.cjs');
    return await currentUser(req);
  } catch {
    return null;
  }
}

function sendOutcome(res, out, { created = false } = {}) {
  if (!out || !out.error) {
    if (out && Object.prototype.hasOwnProperty.call(out, 'item')) return sendJson(res, created ? 201 : 200, { item: out.item }), true;
    if (out && out.ok) return sendJson(res, 200, out), true;
    return sendJson(res, 200, out), true;
  }
  const e = out.error;
  if (e === 'RATE_LIMITED') return sendJson(res, 429, { error: e, retryAfter: out.retryAfter }, { 'retry-after': String(out.retryAfter) }), true;
  if (e === 'ALREADY_POSTED') return sendJson(res, 409, { error: e, id: out.id }), true;
  if (e === 'LOGIN_REQUIRED') return fail(res, 401, e), true;
  if (e === 'CLOSED') return fail(res, 403, e), true;
  if (e === 'FORBIDDEN') return fail(res, 403, e), true;
  if (e === 'NOT_FOUND') return fail(res, 404, e), true;
  if (e === 'BOARD_FULL') return fail(res, 409, e), true;
  if (e === 'POST_FULL') return fail(res, 409, e), true;
  if (e === 'REPLIES_FULL') return fail(res, 409, e), true;
  if (e === 'NO_SLOTS') return fail(res, 400, e, { field: out.field || 'teamSize' }), true;
  return fail(res, 400, e || 'INVALID', out.field ? { field: out.field } : undefined), true;
}

async function handle(req, res, pathname) {
  if (!pathname.startsWith('/api/recruit')) return false;
  const method = req.method || 'GET';
  try {
    const url = new URL(req.url, 'http://localhost');
    const rest = pathname.slice('/api/recruit'.length) || '/';

    if (rest === '/status' && method === 'GET') {
      sendJson(res, 200, { ok: true, ...lightStatus() });
      return true;
    }
    if (rest === '/meta' && method === 'GET') {
      sendJson(res, 200, { ok: true, ...boardMeta() });
      return true;
    }

    const meta = boardMeta();
    const open = !!meta.open;

    if (rest === '/posts' && method === 'GET') {
      if (!open) return fail(res, 403, 'CLOSED'), true;
      const viewer = await authUser(req);
      const out = listPosts(url, viewer, meta);
      if (out.error === 'CLOSED') return fail(res, 403, 'CLOSED'), true;
      if (out.error) return fail(res, 400, 'INVALID', { field: out.error }), true;
      sendJson(res, 200, out);
      return true;
    }

    if (rest === '/mine' && method === 'GET') {
      if (!open) return fail(res, 403, 'CLOSED'), true;
      const user = await authUser(req);
      if (!user) { sendJson(res, 200, { item: null }); return true; }
      const out = myPost(user, meta);
      if (out.error === 'CLOSED') return fail(res, 403, 'CLOSED'), true;
      sendJson(res, 200, out);
      return true;
    }

    if (rest === '/posts' && method === 'POST') {
      if (!sameOrigin(req)) return fail(res, 403, 'ORIGIN'), true;
      if (!open) return fail(res, 403, 'CLOSED'), true;
      const user = await authUser(req);
      if (!user) return fail(res, 401, 'LOGIN_REQUIRED'), true;
      const now = Date.now();
      const wait = rateLimited(user.id, now);
      if (wait) return sendJson(res, 429, { error: 'RATE_LIMITED', retryAfter: wait }, { 'retry-after': String(wait) }), true;
      const body = await readJson(req);
      recordHit(user.id, now);
      return sendOutcome(res, createPost(body, user, meta), { created: true });
    }

    const mReply = /^\/posts\/(\d+)\/replies$/.exec(rest);
    if (mReply) {
      if (method !== 'POST') { res.writeHead(405, { ...SEC_HEADERS, allow: 'POST' }); return res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' })), true; }
      if (!sameOrigin(req)) return fail(res, 403, 'ORIGIN'), true;
      if (!open) return fail(res, 403, 'CLOSED'), true;
      const user = await authUser(req);
      if (!user) return fail(res, 401, 'LOGIN_REQUIRED'), true;
      const id = Number(mReply[1]);
      if (!Number.isSafeInteger(id) || id <= 0) return fail(res, 400, 'BAD_REQUEST'), true;
      const now = Date.now();
      const wait = rateLimited(user.id, now);
      if (wait) return sendJson(res, 429, { error: 'RATE_LIMITED', retryAfter: wait }, { 'retry-after': String(wait) }), true;
      const body = await readJson(req);
      const out = addReply(id, body, user, meta);
      if (out.error) return sendOutcome(res, out);
      recordHit(user.id, now);
      // 邮件通知发布者（fire-and-forget，失败只记日志，不影响回复保存）。
      if (!out.isOwn) {
        try { notifyPostAuthor(out.post, out.reply); } catch { /* ignore */ }
      }
      sendJson(res, 201, { item: out.item, replyId: out.reply && out.reply.id });
      return true;
    }

    const mAdmin = /^\/posts\/(\d+)\/admin$/.exec(rest);
    if (mAdmin) {
      if (method !== 'POST') { res.writeHead(405, { ...SEC_HEADERS, allow: 'POST' }); return res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' })), true; }
      if (!sameOrigin(req)) return fail(res, 403, 'ORIGIN'), true;
      const user = await authUser(req);
      if (!user) return fail(res, 401, 'LOGIN_REQUIRED'), true;
      if (!isAdmin(user)) return fail(res, 403, 'FORBIDDEN'), true;
      const id = Number(mAdmin[1]);
      if (!Number.isSafeInteger(id) || id <= 0) return fail(res, 400, 'BAD_REQUEST'), true;
      const body = await readJson(req);
      if (typeof body.hidden !== 'boolean') return fail(res, 400, 'INVALID', { field: 'hidden' }), true;
      return sendOutcome(res, adminSetHidden(id, body.hidden, user, meta));
    }

    const m = /^\/posts\/(\d+)$/.exec(rest);
    if (m) {
      const id = Number(m[1]);
      if (!Number.isSafeInteger(id) || id <= 0) return fail(res, 400, 'BAD_REQUEST'), true;
      if (method === 'GET') {
        if (!open) return fail(res, 403, 'CLOSED'), true;
        const viewer = await authUser(req);
        const out = getPost(id, viewer, meta);
        if (out.error) return sendOutcome(res, out);
        sendJson(res, 200, out);
        return true;
      }
      if (method === 'POST') {
        if (!sameOrigin(req)) return fail(res, 403, 'ORIGIN'), true;
        if (!open) return fail(res, 403, 'CLOSED'), true;
        const user = await authUser(req);
        if (!user) return fail(res, 401, 'LOGIN_REQUIRED'), true;
        const now = Date.now();
        const wait = rateLimited(user.id, now);
        if (wait) return sendJson(res, 429, { error: 'RATE_LIMITED', retryAfter: wait }, { 'retry-after': String(wait) }), true;
        const body = await readJson(req);
        recordHit(user.id, now);
        return sendOutcome(res, updatePost(id, body, user, meta));
      }
      if (method === 'DELETE') {
        if (!sameOrigin(req)) return fail(res, 403, 'ORIGIN'), true;
        const user = await authUser(req);
        if (!user) return fail(res, 401, 'LOGIN_REQUIRED'), true;
        return sendOutcome(res, deletePost(id, user));
      }
      res.writeHead(405, { ...SEC_HEADERS, allow: 'GET, POST, DELETE' });
      return res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' })), true;
    }

    return fail(res, 404, 'NOT_FOUND'), true;
  } catch (e) {
    const code = e && e.code;
    if (code === 413) return fail(res, 413, 'TOO_LARGE'), true;
    if (code === 415) return fail(res, 415, 'UNSUPPORTED_MEDIA_TYPE'), true;
    if (code === 400) return fail(res, 400, e.message === 'BAD_JSON' ? 'BAD_JSON' : 'BAD_REQUEST'), true;
    console.error('[recruit] internal error', e && e.message);
    return fail(res, 500, 'INTERNAL'), true;
  }
}

module.exports = {
  handle,
  lightStatus,
  boardMeta,
  validatePost,
  validateReply,
  parseQuery,
  listPosts,
  getPost,
  myPost,
  createPost,
  updatePost,
  addReply,
  deletePost,
  adminSetHidden,
  replyMail,
  notifyPostAuthor,
  eventKeyOf,
  teamSizeOf,
  maxMembersOf,
  bondCatalog,
  cleanLine,
  cleanBody,
  cps,
  KINDS,
  STATUSES,
  LEVELS,
  LIMITS,
};
