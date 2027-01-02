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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const ACCOUNT = read('matchmaker/account.cjs');
const ADMIN = read('matchmaker/public/admin.html');
const TITLE = read('matchmaker/public/account-title.js');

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
  assert.match(ADMIN, /id="titleGrantMask"/, '要有称号仓库弹窗');
  assert.match(ADMIN, /\/titles\/grant/, '弹窗要能调用授予接口');
  assert.match(ADMIN, /\/titles\/revoke/, '弹窗要能调用收回接口');
  assert.match(ADMIN, /'grant-title': '授予称号'/, '审计动作要有中文名');
  assert.match(ADMIN, /'revoke-title': '收回称号'/, '审计动作要有中文名');
  assert.match(ADMIN, /持有人数<\/th><th>佩戴人数/, '称号管理要区分持有人数与佩戴人数');
});

test('称号仓库：玩家端入口、弹窗与令牌刷新', () => {
  assert.match(TITLE, /id="mm-acc-titles"/, '标题页账号行要有称号仓库入口');
  assert.match(TITLE, /称号仓库/, '要有称号仓库文案');
  assert.match(TITLE, /api\/account\/titles'/, '要读取玩家仓库');
  assert.match(TITLE, /api\/account\/titles\/equip/, '要能佩戴 / 卸下称号');
  assert.match(TITLE, /dispatchEvent\(new Event\('sp-account-token'\)\)/,
    '更换后要通知游戏侧重新握手');
  assert.match(TITLE, /不佩戴称号/, '要支持不佩戴');
});
