// matchmaker/test/recruit.test.cjs — 赛事招募（matchmaker/recruit.cjs）。
//
// 招募板数据存 JSON 文件，不依赖 MySQL；这里用临时文件跑完整流程（校验 / 发布 / 列表 / 编辑 / 权限 / 换届隔离）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = path.join(os.tmpdir(), `sp-recruit-test-${process.pid}-${Date.now()}.json`);
process.env.SP_RECRUIT_STORE = TMP;
const recruit = require(path.join(__dirname, '..', 'recruit.cjs'));
const tournament = require(path.join(__dirname, '..', 'tournament.cjs'));

test.after(() => { try { fs.rmSync(TMP, { force: true }); } catch { /* ignore */ } });

const BONDS = recruit.bondCatalog('act3autochess@V3_1_1');
const CORE = BONDS.find((b) => b.isCore).id;
const ADDON = BONDS.find((b) => !b.isCore).id;

function meta(overrides = {}) {
  const m = { open: true, matchName: '元旦杯', version: 'act3autochess@V3_1_1', difficulty: 'ABYSS', teamSize: 4, ...overrides };
  m.eventKey = recruit.eventKeyOf(m);
  m.bonds = BONDS;
  m.levels = recruit.LEVELS;
  return m;
}
function user(id, role = 'player') {
  return { id, role, nickname: `玩家${id}`, tag: '0001', name: `玩家${id}#0001` };
}
function teamPayload(extra = {}) {
  return {
    kind: 'team',
    teamName: '元旦冲分队',
    members: [
      { name: '甲', level: 'hard', bonds: [CORE] },
      { name: '乙', level: 'normal', bonds: [ADDON] },
      { name: '丙', level: 'expert', bonds: [] },
    ],
    wantLevel: 'normal',
    wantBonds: [ADDON],
    note: '来一个能听指挥的队友',
    contact: 'QQ 123456789',
    ...extra,
  };
}

test('招募板：默认关闭，只有后台勾选开放且赛事启用时才开放', () => {
  const closed = recruit.lightStatus({ enabled: true, recruitOpen: false, matchName: '元旦杯', teamSize: 4 });
  assert.equal(closed.open, false);
  const disabled = recruit.lightStatus({ enabled: false, recruitOpen: true, matchName: '元旦杯', teamSize: 4 });
  assert.equal(disabled.open, false);
  const open = recruit.lightStatus({ enabled: true, recruitOpen: true, matchName: '元旦杯', teamSize: 4 });
  assert.deepEqual(open, { open: true, matchName: '元旦杯', teamSize: 4 });
  const normalized = tournament.normalize({ teams: [], matchName: '元旦杯' });
  assert.equal(normalized.doc.recruitOpen, false, '旧配置 / 未提交字段默认关闭');
  const on = tournament.normalize({ teams: [], matchName: '元旦杯', recruitOpen: true });
  assert.equal(on.doc.recruitOpen, true);
  // 旧页面保存不带 recruitOpen：沿用当前值，不会悄悄关掉
  const merged = tournament.mergeUpdate({ ...normalized.doc, recruitOpen: true }, { teams: [], matchName: '元旦杯' });
  assert.equal(merged.recruitOpen, true);
});

test('招募板校验：队伍招人 / 个人求组 / 人数 / 盟约 / 长度 / 1 人赛', () => {
  const ok = recruit.validatePost(teamPayload(), { teamSize: 4, bonds: BONDS });
  assert.ok(!ok.error);
  assert.equal(ok.value.members.length, 3);
  assert.equal(ok.value.wantBonds[0], ADDON);
  // 个人求组固定 1 人、不需要队名
  const solo = recruit.validatePost({ ...teamPayload(), kind: 'solo', teamName: '会被忽略', members: [{ name: '甲', level: 'novice', bonds: [CORE] }] }, { teamSize: 4, bonds: BONDS });
  assert.ok(!solo.error);
  assert.equal(solo.value.kind, 'solo');
  assert.equal(solo.value.teamName, '');
  assert.equal(recruit.validatePost({ ...teamPayload(), kind: 'solo', members: teamPayload().members.slice(0, 2) }, { teamSize: 4, bonds: BONDS }).field, 'members');
  // 队伍人数 4 时最多 3 名现有成员
  const tooMany = recruit.validatePost(teamPayload({ members: [...teamPayload().members, { name: '丁', level: 'normal', bonds: [] }] }), { teamSize: 4, bonds: BONDS });
  assert.equal(tooMany.field, 'members');
  // 队名必填
  assert.equal(recruit.validatePost(teamPayload({ teamName: '   ' }), { teamSize: 4, bonds: BONDS }).field, 'teamName');
  // 盟约必须是当前版本目录里的；最多 3 个
  assert.equal(recruit.validatePost(teamPayload({ wantBonds: ['noSuchBond'] }), { teamSize: 4, bonds: BONDS }).field, 'wantBonds');
  assert.equal(recruit.validatePost({ ...teamPayload(), members: [{ name: '甲', level: 'hard', bonds: [CORE, ADDON, CORE, ADDON] }] }, { teamSize: 4, bonds: BONDS }).field, 'members[0].bonds');
  // 水平 / 联系方式 / 说明长度
  assert.equal(recruit.validatePost(teamPayload({ wantLevel: 'bogus' }), { teamSize: 4, bonds: BONDS }).field, 'wantLevel');
  assert.equal(recruit.validatePost(teamPayload({ contact: '' }), { teamSize: 4, bonds: BONDS }).field, 'contact');
  assert.equal(recruit.validatePost(teamPayload({ note: '字'.repeat(301) }), { teamSize: 4, bonds: BONDS }).field, 'note');
  // 1 人赛没有缺人概念
  assert.equal(recruit.validatePost(teamPayload(), { teamSize: 1, bonds: BONDS }).error, 'NO_SLOTS');
  // 缺人数由 teamSize - 现有人数自动算
  assert.equal(recruit.validatePost({ ...teamPayload(), members: teamPayload().members.slice(0, 2) }, { teamSize: 4, bonds: BONDS }).value.members.length, 2);
  // 人数上限跟随后台赛事队伍人数（不是写死 4 人）：6 人队最多 5 人、20 人队最多 19 人、超过上限拒绝
  const many = (n) => Array.from({ length: n }, (_, i) => ({ name: '成员' + (i + 1), level: 'normal', bonds: [] }));
  const five = recruit.validatePost(teamPayload({ members: many(5) }), { teamSize: 6, bonds: BONDS });
  assert.ok(!five.error);
  assert.equal(five.value.members.length, 5);
  assert.equal(recruit.validatePost(teamPayload({ members: many(6) }), { teamSize: 6, bonds: BONDS }).field, 'members');
  const nineteen = recruit.validatePost(teamPayload({ members: many(19) }), { teamSize: 20, bonds: BONDS });
  assert.ok(!nineteen.error);
  assert.equal(nineteen.value.members.length, 19);
  assert.equal(recruit.validatePost(teamPayload({ members: many(20) }), { teamSize: 20, bonds: BONDS }).field, 'members');
  // 2 人队只能填 1 名现有成员；超出 1–20 的后台人数不开放
  assert.ok(!recruit.validatePost(teamPayload({ members: many(1) }), { teamSize: 2, bonds: BONDS }).error);
  assert.equal(recruit.validatePost(teamPayload({ members: many(2) }), { teamSize: 2, bonds: BONDS }).field, 'members');
  assert.equal(recruit.validatePost(teamPayload(), { teamSize: 21, bonds: BONDS }).error, 'NO_SLOTS');
});

test('赛事招募人数：boardMeta 跟随后台队伍人数返回上限，缺人数按各自队伍人数计算', () => {
  for (const [size, max] of [[1, 0], [2, 1], [3, 2], [4, 3], [6, 5], [20, 19]]) {
    const b = recruit.boardMeta({ enabled: true, recruitOpen: true, matchName: '元旦杯', version: 'act3autochess@V3_1_1', difficulty: 'ABYSS', teamSize: size });
    assert.equal(b.teamSize, size);
    assert.equal(b.maxMembers, max, `${size} 人队现有成员上限 ${max}`);
  }
  try { fs.rmSync(TMP, { force: true }); } catch { /* ignore */ }
  const m6 = meta({ teamSize: 6 });
  assert.equal(recruit.maxMembersOf(6), 5);
  const five = ['甲', '乙', '丙', '丁', '戊'].map((name) => ({ name, level: 'normal', bonds: [] }));
  const team = recruit.createPost(teamPayload({ members: five }), user(201), m6);
  assert.ok(!team.error);
  assert.equal(team.item.teamSize, 6);
  assert.equal(team.item.missing, 1, '5=1');
  const solo = recruit.createPost({ kind: 'solo', teamName: '', members: [{ name: '独狼', level: 'expert', bonds: [] }], wantLevel: '', wantBonds: [], note: '', contact: 'QQ 1' }, user(202), m6);
  assert.ok(!solo.error);
  assert.equal(solo.item.missing, 5, '1=5');
  const three = recruit.updatePost(team.item.id, teamPayload({ members: five.slice(0, 3) }), user(201), m6);
  assert.equal(three.item.missing, 3, '3=3');
  // 6 人配置与 4 人配置按 eventKey 隔离，互不串帖
  const m4 = meta();
  assert.notEqual(m4.eventKey, m6.eventKey);
  assert.equal(recruit.listPosts(new URL('http://x/api/recruit/posts'), null, m4).items.length, 0);
});

test('赛事招募回复：校验 / 公开显示 / 已招满与隐藏限制 / 邮件通知发布者', async () => {
  try { fs.rmSync(TMP, { force: true }); } catch { /* ignore */ }
  const m = meta();
  const u1 = user(301);
  const u2 = user(302);
  const created = recruit.createPost(teamPayload(), u1, m);
  assert.ok(!created.error);
  // 校验
  assert.equal(recruit.validateReply({ text: '', contact: 'QQ 1' }).field, 'text');
  assert.equal(recruit.validateReply({ text: '来', contact: '' }).field, 'contact');
  assert.equal(recruit.validateReply({ text: '字'.repeat(301), contact: 'QQ 1' }).field, 'text');
  assert.equal(recruit.validateReply({ text: '来', contact: 'Q'.repeat(61) }).field, 'contact');
  assert.equal(recruit.validateReply({ text: '来', contact: 'QQ 1' }, { repliesCount: 100 }).error, 'REPLIES_FULL');
  // 未登录 / 不存在
  assert.equal(recruit.addReply(created.item.id, { text: '来', contact: 'QQ 1' }, null, m).error, 'LOGIN_REQUIRED');
  assert.equal(recruit.addReply(9999, { text: '来', contact: 'QQ 1' }, u2, m).error, 'NOT_FOUND');
  // 其他玩家回复：公开显示在帖子里，不暴露账号 id
  const r1 = recruit.addReply(created.item.id, { text: '我们这边 1 号位可以打，晚上有空', contact: 'QQ 987654321' }, u2, m);
  assert.ok(!r1.error);
  assert.equal(r1.isOwn, false);
  assert.equal(r1.reply.author, '玩家302#0001');
  assert.equal(r1.reply.id, 1);
  assert.equal(r1.item.replyCount, 1);
  assert.equal(r1.item.replies.length, 1);
  assert.equal(r1.item.replies[0].mine, true);
  assert.equal(Object.prototype.hasOwnProperty.call(r1.item.replies[0], 'accountId'), false);
  // 发布者自己回复：允许，但不属于「通知自己」
  const own = recruit.addReply(created.item.id, { text: '还差 1 人，欢迎', contact: 'QQ 111' }, u1, m);
  assert.ok(!own.error);
  assert.equal(own.isOwn, true);
  assert.equal(own.reply.id, 2);
  assert.equal(own.item.replies.length, 2);
  assert.equal(own.item.replies[0].mine, false);
  // 列表与单帖详情都能读到回复
  const list = recruit.listPosts(new URL('http://x/api/recruit/posts'), null, m);
  assert.equal(list.items[0].replyCount, 2);
  assert.equal(list.items[0].replies[1].text, '还差 1 人，欢迎');
  const one = recruit.getPost(created.item.id, null, m);
  assert.equal(one.item.replyCount, 2);
  assert.equal(one.item.replies[0].contact, 'QQ 987654321');
  // 已招满不能再回复
  recruit.updatePost(created.item.id, { status: 'full' }, u1, m);
  assert.equal(recruit.addReply(created.item.id, { text: '再来', contact: 'QQ 1' }, u2, m).error, 'POST_FULL');
  // 被隐藏后普通玩家看不到也不能回复
  recruit.adminSetHidden(created.item.id, true, user(900, 'admin'), m);
  assert.equal(recruit.addReply(created.item.id, { text: '再来', contact: 'QQ 1' }, u2, m).error, 'NOT_FOUND');
  assert.equal(recruit.getPost(created.item.id, u2, m).error, 'NOT_FOUND');
  // 关闭时不能回复
  assert.equal(recruit.addReply(created.item.id, { text: '来', contact: 'QQ 1' }, u2, meta({ open: false })).error, 'CLOSED');

  // 邮件内容
  const mail = recruit.replyMail(
    { id: 42, kind: 'team', teamName: '元旦冲分队', author: '玩家301#0001' },
    { author: '玩家302#0001', text: '我来', contact: 'QQ 987654321' });
  assert.ok(mail.subject.includes('元旦冲分队'));
  assert.ok(mail.text.includes('我来'));
  assert.ok(mail.text.includes('QQ 987654321'));
  assert.ok(mail.text.includes('玩家302#0001'));
  assert.ok(mail.link.endsWith('/mm/recruit.html?id=42'));

  // 通知发布者：有邮箱 → 调 sendMail；发布者自己的回复不发送
  const accPath = require.resolve(path.join(__dirname, '..', 'account.cjs'));
  const prevCache = require.cache[accPath];
  const sent = [];
  require.cache[accPath] = {
    id: accPath,
    filename: accPath,
    loaded: true,
    exports: {
      db: () => ({ query: async () => [[{ email: 'poster@qq.com' }]] }),
      mail: () => ({ sendMail: async (payload) => { sent.push(payload); } }),
      MAIL: { user: 'bot@qq.com' },
    },
  };
  try {
    const ok = await recruit.notifyPostAuthor(
      { id: 42, kind: 'team', teamName: '元旦冲分队', accountId: 301 },
      { accountId: 302, author: '玩家302#0001', text: '我来', contact: 'QQ 987654321' });
    assert.equal(ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'poster@qq.com');
    assert.ok(sent[0].subject.includes('元旦冲分队'));
    assert.ok(sent[0].text.includes('QQ 987654321'));
    const self = await recruit.notifyPostAuthor(
      { id: 42, kind: 'team', teamName: '元旦冲分队', accountId: 301 },
      { accountId: 301, author: '玩家301#0001', text: '自己', contact: 'QQ 1' });
    assert.equal(self, false);
    assert.equal(sent.length, 1);
  } finally {
    if (prevCache) require.cache[accPath] = prevCache;
    else delete require.cache[accPath];
  }
});

test('招募板查询参数：默认仅招募中、分页与非法值', () => {
  const ok = (qs) => recruit.parseQuery(new URL('http://x/api/recruit/posts' + qs));
  assert.deepEqual(ok(''), { kind: '', status: 'open', bond: '', q: '', before: null, limit: 20, includeHidden: false });
  assert.equal(ok('?kind=all').kind, '');
  assert.equal(ok('?kind=solo').kind, 'solo');
  assert.equal(ok('?status=all').status, 'all');
  assert.equal(ok('?limit=999').limit, 50);
  assert.equal(ok('?kind=bogus').error, 'kind');
  assert.equal(ok('?status=bogus').error, 'status');
  assert.equal(ok('?before=-1').error, 'before');
  assert.equal(ok('?limit=0').error, 'limit');
  assert.equal(ok('?q=' + 'a'.repeat(65)).error, 'q');
});

test('招募板流程：发布 / 一账号一帖 / 列表详情（缺人数）/ 搜索与盟约筛选 / 编辑 / 已招满 / 权限 / 换届隔离', () => {
  try { fs.rmSync(TMP, { force: true }); } catch { /* ignore */ }
  const m = meta();
  const u1 = user(101);
  const u2 = user(102);
  const admin = user(900, 'admin');
  const created = recruit.createPost(teamPayload(), u1, m);
  assert.ok(!created.error);
  assert.equal(created.item.id, 1);
  assert.equal(created.item.missing, 1, '3=1');
  assert.equal(created.item.status, 'open');
  assert.equal(created.item.mine, true);
  assert.equal(created.item.author, '玩家101#0001');
  // 一名账号同赛事只能有一条有效招募
  const dup = recruit.createPost(teamPayload({ teamName: '第二队' }), u1, m);
  assert.equal(dup.error, 'ALREADY_POSTED');
  assert.equal(dup.id, 1);

  // 列表：未登录公开可读，联系方式与成员信息齐全；mine 正确
  const anon = recruit.listPosts(new URL('http://x/api/recruit/posts'), null, m);
  assert.equal(anon.items.length, 1);
  assert.equal(anon.items[0].mine, false);
  assert.equal(anon.items[0].members.length, 3);
  assert.equal(anon.items[0].contact, 'QQ 123456789');
  assert.deepEqual(anon.counts, { all: 1, team: 1, solo: 0 });
  const mine = recruit.listPosts(new URL('http://x/api/recruit/posts'), u1, m);
  assert.equal(mine.items[0].mine, true);
  assert.equal(recruit.myPost(u1, m).item.id, 1);
  assert.equal(recruit.myPost(u2, m).item, null);

  // 个人求组帖：1=3
  const solo = recruit.createPost({ kind: 'solo', teamName: '', members: [{ name: '独狼', level: 'expert', bonds: [CORE] }], wantLevel: 'hard', wantBonds: [], note: '', contact: 'QQ 987654321' }, u2, m);
  assert.ok(!solo.error);
  assert.equal(solo.item.missing, 3, '1=3');
  assert.equal(solo.item.teamName, '');

  // 筛选：类型 / 盟约 / 搜索（队名、成员名、盟约名、说明）
  const soloList = recruit.listPosts(new URL('http://x/api/recruit/posts?kind=solo'), null, m);
  assert.equal(soloList.items.length, 1);
  assert.equal(soloList.counts.all, 2);
  assert.equal(soloList.counts.team, 1);
  assert.equal(soloList.counts.solo, 1);
  const byBond = recruit.listPosts(new URL('http://x/api/recruit/posts?bond=' + encodeURIComponent(ADDON)), null, m);
  assert.equal(byBond.items.length, 1, '带该盟约或希望该盟约的帖子命中');
  const byQ = recruit.listPosts(new URL('http://x/api/recruit/posts?q=' + encodeURIComponent('元旦冲分')), null, m);
  assert.equal(byQ.items.length, 1);
  const byMember = recruit.listPosts(new URL('http://x/api/recruit/posts?q=' + encodeURIComponent('独狼')), null, m);
  assert.equal(byMember.items.length, 1);
  const byBondName = recruit.listPosts(new URL('http://x/api/recruit/posts?q=' + encodeURIComponent(BONDS.find((b) => b.id === ADDON).name)), null, m);
  assert.equal(byBondName.items.length, 1);
  assert.equal(recruit.listPosts(new URL('http://x/api/recruit/posts?bond=noSuchBond'), null, m).error, 'bond');

  // 编辑：只有作者本人能改；可以更新队伍情况，联系方式
  const forbidden = recruit.updatePost(1, teamPayload({ teamName: '抢改' }), u2, m);
  assert.equal(forbidden.error, 'FORBIDDEN');
  const edited = recruit.updatePost(1, teamPayload({ teamName: '元旦冲分队·改', members: teamPayload().members.slice(0, 2) }), u1, m);
  assert.ok(!edited.error);
  assert.equal(edited.item.teamName, '元旦冲分队·改');
  assert.equal(edited.item.missing, 2, '2=2');
  // 标记已招满：默认列表不再显示，status=all 能看到；本人可重新开放
  const full = recruit.updatePost(1, { status: 'full' }, u1, m);
  assert.equal(full.item.status, 'full');
  assert.equal(recruit.listPosts(new URL('http://x/api/recruit/posts'), null, m).items.length, 1);
  const all = recruit.listPosts(new URL('http://x/api/recruit/posts?status=all'), null, m);
  assert.equal(all.items.length, 2);
  assert.equal(recruit.updatePost(1, { status: 'bogus' }, u1, m).error, 'INVALID');
  assert.equal(recruit.updatePost(1, { status: 'open' }, u1, m).item.status, 'open');

  // 管理员隐藏 / 恢复 / 删除；普通玩家不能隐藏
  assert.equal(recruit.adminSetHidden(1, true, u2, m).error, 'FORBIDDEN');
  const hidden = recruit.adminSetHidden(1, true, admin, m);
  assert.equal(hidden.item.hidden, true);
  const publicAfterHide = recruit.listPosts(new URL('http://x/api/recruit/posts'), null, m);
  assert.equal(publicAfterHide.items.length, 1, '隐藏帖对普通玩家不可见');
  const adminList = recruit.listPosts(new URL('http://x/api/recruit/posts?includeHidden=1'), admin, m);
  assert.equal(adminList.items.length, 2);
  assert.equal(adminList.items.find((x) => x.id === 1).hidden, true);
  assert.equal(recruit.adminSetHidden(1, false, admin, m).item.hidden, false);
  // 隐藏状态下的作者不能编辑 / 不能绕过重复帖检查？作者可在隐藏后重新发布新帖
  assert.equal(recruit.deletePost(1, u2).error, 'FORBIDDEN');
  assert.equal(recruit.deletePost(2, u2).ok, true);
  assert.equal(recruit.deletePost(1, admin).ok, true);
  assert.equal(recruit.listPosts(new URL('http://x/api/recruit/posts'), null, m).items.length, 0);

  // 关闭时拒绝读写（即使直接调用函数）
  const closedMeta = meta({ open: false });
  assert.equal(recruit.createPost(teamPayload(), u1, closedMeta).error, 'CLOSED');
  assert.equal(recruit.listPosts(new URL('http://x/api/recruit/posts'), null, closedMeta).error, 'CLOSED');
  assert.equal(recruit.myPost(u1, closedMeta).error, 'CLOSED');

  // 换届（比赛名 / 版本 / 难度 / 人数变化）：旧帖不串到新赛事，写入时清理旧帖
  const old = recruit.createPost(teamPayload(), u1, m);
  assert.ok(!old.error);
  const nextMeta = meta({ matchName: '新春杯' });
  assert.notEqual(nextMeta.eventKey, m.eventKey);
  assert.equal(recruit.listPosts(new URL('http://x/api/recruit/posts'), null, nextMeta).items.length, 0);
  const nextPost = recruit.createPost(teamPayload({ teamName: '新春队' }), u2, nextMeta);
  assert.ok(!nextPost.error);
  const after = recruit.listPosts(new URL('http://x/api/recruit/posts'), null, nextMeta);
  assert.equal(after.items.length, 1);
  assert.equal(after.items[0].teamName, '新春队');
  const raw = JSON.parse(fs.readFileSync(TMP, 'utf8'));
  assert.equal(raw.posts.length, 1, '换届后旧赛事帖子在写入时清理');
});
