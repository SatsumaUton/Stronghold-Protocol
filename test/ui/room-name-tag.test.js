// test/ui/room-name-tag.test.js — 房间列表显示账号当前昵称 + 编号；同一昵称编号唯一（维护者 2026-12-11）
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ROOT = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]):/, '$1:');
const read = (rel) => readFileSync(`${ROOT}/${rel}`, 'utf8');
const account = read('matchmaker/account.cjs');
const server = read('matchmaker/server.js');

test('房间列表按账号当前昵称+编号，不用进房时的旧会话名', () => {
  assert.match(server, /SELECT id, nickname, tag FROM accounts WHERE id IN \(\?\)/, '按 accountId 取当前昵称/编号');
  assert.match(server, /if \(c\.nickname\) p\.name = c\.nickname;/, '名字改成当前昵称');
  assert.match(server, /if \(c\.tag\) p\.tag = c\.tag;/, '编号用当前编号');
  assert.match(server, /roomAccountCache/, '短缓存');
});

test('同一昵称编号唯一；改名会换一个新编号且不撞同名', () => {
  assert.match(account, /async function freshTagFor\(nickname, excludeId = 0, avoidTag = null\)/);
  assert.match(account, /SELECT tag FROM accounts WHERE nickname = \? AND id <> \?/, '同昵称已用编号');
  assert.match(account, /if \(avoidTag\) used\.add\(String\(avoidTag\)\)/, '改名不沿用旧编号');
  assert.match(account, /ALTER TABLE accounts ADD UNIQUE KEY uk_nick_tag \(nickname, tag\)/, '数据库唯一索引');
  assert.match(account, /freshTagFor\(nickname, u\.id, u\.tag\)/, '自助改名');
  assert.match(account, /freshTagFor\(nick, id, target\.tag\)/, '后台改名');
});

test('恢复对局用账号当前昵称：token + 旧 token 兜底同步', () => {
  const net = read('server/net.js');
  const lobby = read('server/lobby.js');
  assert.match(account, /nickname: u\.nickname \|\| null/, 'token 带当前昵称');
  assert.match(net, /account\.nickname/, 'hello 用 token 昵称');
  assert.match(lobby, /async syncSessionAccountName\(session\)/, '旧 token 兜底');
  assert.match(lobby, /if \(seat\.name !== session\.name\)/, '对局中也更新座位名');
  assert.match(lobby, /room\.match\.renamePlayer/, '同步对局 m.public');
});

test('登录 IP 忽略回环：本地/测试登录不再记录 127.0.0.1', () => {
  assert.match(account, /function ipOf\(req\)/);
  assert.match(account, /v === '127\.0\.0\.1' \|\| v\.startsWith\('127\.'\)/, '回环判定');
  assert.match(account, /return '';/, '没有可用公网 IP 时返回空');
  assert.match(account, /if \(ip\) \{/, '空 IP 不写设备/审计');
});
