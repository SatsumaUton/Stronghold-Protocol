// 称号仓库（2027-01-02）：管理后台给账号授予 / 收回称号，玩家在前端「称号仓库」里自己佩戴 / 更换。
//
// 数据模型：
//   · titles            称号目录（后台新增 / 软删）
//   · account_titles    账号拥有的称号（后台授予 / 收回；老数据由 accounts.title 迁移）
//   · accounts.title    当前佩戴的称号 id（房间座位卡 / 观战席靠令牌里的 title 显示）
//
// 这里做源码级回归守卫：接口、权限、老数据迁移与前后端入口都还在。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Lobby } from '../server/lobby.js';
import { SessionRegistry } from '../server/net.js';
import { DATA } from './match/harness.js';
import { TITLES, TITLE_IDS } from '../shared/titles.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const ACCOUNT = read('matchmaker/account.cjs');
const ADMIN = read('matchmaker/public/admin.html');
const TITLE = read('matchmaker/public/account-title.js');
const TITLE_CSS = read('public/css/screens/title.css');
const ROOM_CSS = read('public/css/screens/room.css');

test('内置称号包含服主与管理员，角色变更自动维护角色称号', () => {
  const owner = TITLES.find((t) => t.id === 'server_owner');
  const admin = TITLES.find((t) => t.id === 'server_admin');
  assert.equal(owner && owner.name, '服主');
  assert.equal(admin && admin.name, '管理员');
  assert.ok(TITLE_IDS.includes('server_owner') && TITLE_IDS.includes('server_admin'));
  assert.match(ACCOUNT, /async function syncRoleTitles/);
  assert.match(ACCOUNT, /syncRoleTitles\(id, role, me2\.admin_id\)/, '改角色时要同步角色称号');
  assert.match(ACCOUNT, /syncRoleTitles\(id, target\.role, me2\.admin_id\)/, '恢复账号时要补回角色称号');
  assert.match(ACCOUNT, /seededTitleIds\.includes\('server_owner'\)/, '首次播种服主称号要给现有 owner 回填');
  assert.match(ACCOUNT, /seededTitleIds\.includes\('server_admin'\)/, '首次播种管理员称号要给现有 admin 回填');
});

test('称号仓库：数据表、老数据迁移与删除联动', () => {
  assert.match(ACCOUNT, /CREATE TABLE IF NOT EXISTS account_titles/, '要有 account_titles 表');
  assert.match(ACCOUNT, /PRIMARY KEY \(account_id, title_id\)/, '同一账号同一称号只记一次');
  assert.match(ACCOUNT, /INSERT IGNORE INTO account_titles \(account_id, title_id\) SELECT id, title FROM accounts/,
    '老数据迁移：以前后台直接设置的称号要进入仓库并保持佩戴');
  assert.match(ACCOUNT, /DELETE FROM account_titles WHERE title_id = \?/,
    '删除称号时要收回所有账号的持有记录');
});

test('称号仓库：管理后台授予 / 收回接口与权限', () => {
  assert.ok(ACCOUNT.includes('accounts\\/([0-9]+)\\/titles'),
    '要有账号称号仓库接口');
  assert.match(ACCOUNT, /accounts\/:id\/titles\/grant|tw\[2\] === 'grant'/,
    '要有授予动作');
  assert.match(ACCOUNT, /tw\[2\] === 'revoke'|revoke-title/,
    '要有收回动作');
  assert.match(ACCOUNT, /grant-title/, '授予要写审计日志');
  assert.match(ACCOUNT, /revoke-title/, '收回要写审计日志');
  assert.match(ACCOUNT, /UPDATE accounts SET title = NULL WHERE id = \?/,
    '收回正在佩戴的称号时要同时卸下');
  assert.match(ACCOUNT, /INSERT IGNORE INTO account_titles/,
    '旧版直接设置称号的接口也要写入称号仓库');
  assert.match(ACCOUNT, /COUNT\(\*\) AS n FROM account_titles/,
    '称号管理要能统计持有人数');
});

test('称号仓库：玩家端只允许佩戴自己拥有的称号，并重新签发令牌', () => {
  assert.match(ACCOUNT, /pathname === '\/api\/account\/titles'/, '要有玩家仓库列表接口');
  assert.match(ACCOUNT, /pathname === '\/api\/account\/titles\/equip'/, '要有玩家佩戴接口');
  assert.match(ACCOUNT, /SELECT 1 FROM account_titles WHERE account_id = \? AND title_id = \?/,
    '佩戴前必须校验称号在玩家仓库里');
  assert.match(ACCOUNT, /error: 'not_owned'/, '未拥有的称号要拒绝');
  assert.match(ACCOUNT, /userToken: userTokenFor\(next/, '佩戴后要重签 userToken，房间才能显示新称号');
  assert.match(ACCOUNT, /self-equip-title/, '玩家更换佩戴称号要留痕');
});

test('称号仓库：后台页面入口与弹窗', () => {
  assert.match(ADMIN, /data-titles="/, '玩家账号列表要有称号仓库入口');
  assert.match(ADMIN, /const canTitle = canPerm\('accounts\.rename'\) && myRank >= \(RANK\[a\.role\] \|\| 0\)/, '自己与同等级账号也要显示称号仓库按钮');
  assert.match(ADMIN, /if \(canTitle\) bits\.push\('<button class="ghost" data-titles="/, '称号按钮使用 canTitle 条件');
  assert.match(ACCOUNT, /if \(\(RANK\[target\.role\] \|\| 0\) > myRank\) return sendJson\(res, 403, \{ ok: false, error: 'rank_denied' \}\)/, '称号仓库接口允许自己与同等级（仅拒绝更高等级）');
  assert.match(ACCOUNT, /mr\[2\] === 'title' \? tgtRank > myRank : tgtRank >= myRank/, '旧称号接口允许同等级，其他操作仍要求严格高于');
  assert.match(ADMIN, /id="titleGrantMask"/, '要有称号仓库弹窗');
  assert.match(ADMIN, /\/titles\/grant/, '弹窗要能调用授予接口');
  assert.match(ADMIN, /\/titles\/revoke/, '弹窗要能调用收回接口');
  assert.match(ADMIN, /'grant-title': '授予称号'/, '审计动作要有中文名');
  assert.match(ADMIN, /'revoke-title': '收回称号'/, '审计动作要有中文名');
  assert.match(ADMIN, /持有人数<\/th><th>佩戴人数/, '称号管理要区分持有人数与佩戴人数');
});

test('标题页账号行与页脚布局：按钮不挤压换行、底部法务行不被资源按钮遮挡', () => {
  assert.match(TITLE, /flex-wrap:wrap;gap:6px/, '账号行放不下时整颗按钮换到下一行');
  assert.match(TITLE, /white-space:nowrap;box-sizing:border-box/, '账号按钮文字不折行');
  assert.match(TITLE, /flex:0 0 auto/, '账号按钮不被压缩');
  assert.match(TITLE_CSS, /\.title-screen \{[^}]*padding-bottom: 1\.05rem/, '标题页为底部页脚预留空间');
});

test('称号仓库：玩家端入口、弹窗与令牌刷新', () => {
  assert.match(TITLE, /id="mm-acc-titles"/, '标题页账号行要有称号仓库入口');
  assert.match(TITLE, /称号仓库/, '要有称号仓库文案');
  assert.match(TITLE, /modal__box[^"]*tw-modal/, '称号仓库弹窗要复用游戏 .modal__box 样式');
  assert.match(TITLE, /class="btn btn--sm/, '称号仓库按钮要复用游戏 .btn 样式');
  assert.match(TITLE_CSS, /\.modal__box\.tw-modal/, '仓库列表样式使用主题变量');
  assert.match(TITLE_CSS, /\.tw-row \{ flex: 0 0 auto;/, '仓库列表行不能被 flex 压缩（超长时由 .tw-list 滚动）');
  assert.match(TITLE, /api\/account\/titles'/, '要读取玩家仓库');
  assert.match(TITLE, /api\/account\/titles\/equip/, '要能佩戴 / 卸下称号');
  assert.match(TITLE, /dispatchEvent\(new Event\('sp-account-token'\)\)/,
    '更换后要通知游戏侧重新握手');
  assert.match(TITLE, /不佩戴称号/, '要支持不佩戴');
});

test('服主 / 管理员称号佩戴时高亮（称号仓库 + 房间座位卡 / 观战席）', () => {
  assert.match(TITLE, /t\.id === 'server_owner' \? ' is-owner' : t\.id === 'server_admin' \? ' is-admin'/, '称号仓库行要给角色称号加高亮类');
  assert.match(TITLE_CSS, /\.tw-row\.is-owner\.is-equipped[^{]*\{[^}]*--role-fg/, '服主称号佩戴时金色高亮');
  assert.match(TITLE_CSS, /\.tw-row\.is-admin\.is-equipped[^{]*\{[^}]*--role-fg/, '管理员称号佩戴时蓝色高亮');
  assert.match(TITLE_CSS, /@keyframes tw-role-foil/, '称号仓库文字流光动画');
  assert.match(TITLE_CSS, /@keyframes tw-role-shine/, '称号仓库佩戴行扫光动画');
  assert.match(TITLE_CSS, /@keyframes tw-role-pulse/, '称号仓库佩戴行呼吸光晕');
  assert.match(TITLE_CSS, /\.tw-row\.is-owner \.tw-name::before \{ content: '♛'/, '服主称号皇冠标记');
  assert.match(ROOM_CSS, /\.seat__title\.seat__title\[data-title="server_owner"\]/, '房间座位卡服主称号高亮');
  assert.match(ROOM_CSS, /\.seat__title\.seat__title\[data-title="server_admin"\]/, '房间座位卡管理员称号高亮');
  assert.match(ROOM_CSS, /@keyframes seat-role-sheen/, '房间称号流光动画');
  assert.match(ROOM_CSS, /@keyframes seat-role-glow/, '房间称号呼吸光晕');
  assert.match(ROOM_CSS, /\.seat__title\.seat__title\[data-title="server_owner"\]::before \{ content: '♛'/, '房间服主称号皇冠标记');
  assert.match(TITLE_CSS, /prefers-reduced-motion: reduce/, '尊重减少动态效果');
  assert.match(ROOM_CSS, /prefers-reduced-motion: reduce/, '尊重减少动态效果');
});

test('称号随机轮换：服务端 2–5 个已拥有称号、随机换一个与手动佩戴关闭轮换', () => {
  assert.match(ACCOUNT, /const TITLE_ROTATION_MAX = 5/, '轮换池上限 5 个');
  assert.match(ACCOUNT, /title_rotation VARCHAR\(255\) NULL/, 'accounts 要存轮换池');
  assert.match(ACCOUNT, /pathname === '\/api\/account\/titles\/rotation'/, '要有保存轮换池接口');
  assert.match(ACCOUNT, /pathname === '\/api\/account\/titles\/rotate'/, '要有随机换一个接口');
  assert.match(ACCOUNT, /error: 'rotation_need_two'/, '只选 1 个不能开启轮换');
  assert.match(ACCOUNT, /error: 'too_many_titles'/, '超过上限要拒绝');
  assert.match(ACCOUNT, /pickRotatedTitle\(pool, u\.title\)/, '轮换要尽量避开当前称号');
  assert.match(ACCOUNT, /title = \?, title_rotation = NULL WHERE id = \?/, '手动佩戴 / 卸下要关闭随机轮换');
});

test('称号随机轮换：玩家端勾选、保存、手动随机换与自动轮换', () => {
  assert.match(TITLE, /TITLE_ROTATE_INTERVAL_MS = 10 \* 60 \* 1000/, '每 10 分钟自动轮换一次');
  assert.match(TITLE, /data-mm-tw-rot=/, '称号列表要有轮换勾选框');
  assert.match(TITLE, /api\/account\/titles\/rotation/, '要能保存轮换池');
  assert.match(TITLE, /api\/account\/titles\/rotate/, '要能随机换一个 / 自动轮换');
  assert.match(TITLE, /随机换一个/, '要有手动随机换一个按钮');
  assert.match(TITLE, /setInterval\(\(\) => \{ void autoRotateTitle\(\); \}, TITLE_ROTATE_INTERVAL_MS\)/, '要挂自动轮换定时器');
  assert.match(TITLE, /void autoRotateTitle\(\)/, '登录 / 刷新后也要触发一次随机轮换');
});

test('称号随机轮换：房间重新握手时座位 / 观战席同步新称号', () => {
  const prev = process.env.SP_GATE_IGNORE;
  process.env.SP_GATE_IGNORE = '1';
  try {
    const quiet = { info() {}, warn() {}, error() {}, debug() {} };
    const host = {
      playerId: 'p_h', name: 'H', connected: true, roomCode: null, ws: null,
      guest: false, accountId: null, adminId: true, tag: '1234', title: null,
    };
    const registry = new SessionRegistry();
    const lobby = new Lobby({ registry, MatchClass: class { constructor() {} start() {} dispose() {} }, getData: () => DATA, log: quiet });
    registry.byPlayerId.set(host.playerId, host);
    assert.equal(lobby.create(host, { mode: 'coop', difficulty: 'NORMAL' }).ok, true);
    const room = lobby.roomOf(host);
    host.title = { id: 'firstecho', name: '初响见证者', tone: 'echo', desc: '' };
    lobby.onHello(host, { resumed: true, repeat: true });
    const seat = room.toState(Date.now(), host.playerId).seats.find((s) => s && s.playerId === 'p_h');
    assert.equal(seat.title && seat.title.id, 'firstecho', '重新握手后座位要显示新称号');
    host.title = null;
    lobby.onHello(host, { resumed: true, repeat: true });
    const seat2 = room.toState(Date.now(), host.playerId).seats.find((s) => s && s.playerId === 'p_h');
    assert.equal(Object.hasOwn(seat2, 'title'), false, '卸下称号后座位不再带 title 键');
  } finally {
    if (prev === undefined) delete process.env.SP_GATE_IGNORE;
    else process.env.SP_GATE_IGNORE = prev;
  }
});
