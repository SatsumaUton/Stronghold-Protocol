// 赛事大厅（维护者 2026-12-23）：大厅直接列出当前赛事房，队员加入、其他人观战。
//
// 入口是左侧磁贴（和队长的「赛事房」创建磁贴同一列）：有赛事房时才出现，点开是
// 只列 `variant: 'tournament'` 的房间列表；不用再去「同盟模拟 → 公开同盟」里翻。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

const LOBBY = read('public/js/screens/lobby.js');
const LIST = read('public/js/ui/roomList.js');

test('大厅有「赛事大厅」磁贴：有赛事房才显示，点开只列赛事房', () => {
  assert.match(LOBBY, /import \{[^}]*fetchTournamentRooms[^}]*\} from '\.\.\/ui\/roomList\.js'/);
  assert.match(LOBBY, /label=\$\{t\('赛事大厅'\)\}/, '磁贴名字是「赛事大厅」');
  assert.match(LOBBY, /testId="tournament-browse-tile"/, '赛事大厅磁贴要有稳定的 test id');
  assert.match(LOBBY, /setInterval\(load, 15_000\)/, '有赛事房才显示：大厅每 15 秒刷新一次目录');
  assert.match(LOBBY, /variant="tournament"[\s\S]{0,400}onJoin=/, '点开的是赛事房专用列表');
  assert.match(LOBBY, /variant="tournament"[\s\S]{0,500}onSpectate=/, '赛事房列表要能观战');
});

test('赛事房列表只保留 variant=tournament，并有自己的文案', () => {
  assert.match(LIST, /merged\.filter\(\(r\) => r && r\.variant === 'tournament'\)/,
    '节点内 room.list 也带普通公开房，赛事大厅要滤掉');
  assert.match(LIST, /variant === 'tournament' \? rooms\.filter\(\(x\) => x && x\.variant === 'tournament'\)/,
    '跨节点目录同样只留赛事房');
  assert.match(LIST, /t\('赛事大厅'\)/, '标题是「赛事大厅」');
  assert.match(LIST, /t\('现在还没有赛事房'\)/, '空列表文案');
  assert.match(LIST, /本队队员可以直接加入，其他博士可以观战/, '说明队员加入 / 其他人观战');
});

test('fetchTournamentRooms 只返回赛事房', async () => {
  const local = new Map();
  const session = new Map();
  globalThis.localStorage = { getItem: (k) => (local.has(k) ? local.get(k) : null), setItem: (k, v) => local.set(k, String(v)), removeItem: (k) => local.delete(k) };
  globalThis.sessionStorage = { getItem: (k) => (session.has(k) ? session.get(k) : null), setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) };
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ rooms: [
      { code: 'AAAA', variant: 'tournament' },
      { code: 'BBBB', variant: null },
      { code: 'CCCC', variant: 'deepecho' },
      { code: 'DDDD', variant: 'tournament' },
    ] }),
  });
  const { fetchTournamentRooms } = await import('../../public/js/ui/roomList.js');
  const rows = await fetchTournamentRooms();
  assert.deepEqual(rows.map((r) => r.code), ['AAAA', 'DDDD']);
});
