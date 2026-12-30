// 赛事房创建即公开：从「同盟模拟」点「赛事房」不能弹出「要公开这个同盟吗」（维护者 2026-12-23）。
//
// 现场：点「赛事房」后进房，跳出「要公开这个同盟吗？」——那是普通合作房建房后的询问。
// 赛事房由服务端直接置为公开（`room.listed = true`），前端 `create()` 本来就跳过 `markListPrompt()`。
// 真正的问题是一个**没被消费的旧标记** `sp.listPrompt`：它会在下一次进入任何房间时被
// `takeListPrompt()` 取走并弹框，于是赛事房 / 已公开的房也会问。
//
// 这里钉住三层：
//   1. 新建房间前先清掉上一次的标记（`create()` 开头的 `takeListPrompt()`）；
//   2. 大厅仍只为普通合作房写入标记（赛事房跳过）；
//   3. 房间页只在「房主 + 合作房 + 未开局 + 不是赛事房 + 还没公开」时弹询问。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

const LOBBY = read('public/js/screens/lobby.js');
const ROOM = read('public/js/screens/room.js');
const LIST = read('public/js/ui/roomList.js');

test('新建房间前清掉上一次未消费的「要公开同盟吗」标记', () => {
  assert.match(LOBBY, /const create = \(mode, variant = null, overrides = null\) => \{[\s\S]{0,700}?takeListPrompt\(\);/,
    'create() 要在发 room.create 之前 takeListPrompt() 清掉旧标记');
  assert.match(LOBBY, /import \{[^}]*takeListPrompt[^}]*\} from '\.\.\/ui\/roomList\.js'/,
    '大厅要引入 takeListPrompt');
});

test('大厅只为普通合作房写「要公开同盟吗」，赛事房跳过', () => {
  assert.match(LOBBY,
    /if \(mode === 'coop' && variant !== 'tournament' && !\(variant === 'deepecho' && overrides && overrides\.listed\)\) markListPrompt\(\);/,
    '赛事房创建即公开，不写询问标记；已公开的深潜房也不写');
});

test('房间页不在赛事房 / 已公开房上弹公开同盟询问', () => {
  assert.match(ROOM,
    /listAsk && facts\.isHost && room\.mode === 'coop' && room\.variant !== 'tournament' && room\.listed !== true && !room\.match/,
    '赛事房和已公开的房不该问「要公开这个同盟吗」');
});

test('标记的生命周期：写一次、取一次就自毁', async () => {
  const local = new Map();
  const session = new Map();
  globalThis.localStorage = {
    getItem: (k) => (local.has(k) ? local.get(k) : null),
    setItem: (k, v) => local.set(k, String(v)),
    removeItem: (k) => local.delete(k),
  };
  globalThis.sessionStorage = {
    getItem: (k) => (session.has(k) ? session.get(k) : null),
    setItem: (k, v) => session.set(k, String(v)),
    removeItem: (k) => session.delete(k),
  };
  const { markListPrompt, takeListPrompt, setListPromptSkipped } = await import('../../public/js/ui/roomList.js');
  setListPromptSkipped(false);
  markListPrompt();
  assert.equal(takeListPrompt(), true, '写入后取走一次');
  assert.equal(takeListPrompt(), false, '取走即自毁，不能在下一次进房时再弹');
  assert.ok(LIST.includes("export const LIST_PROMPT_KEY = 'sp.listPrompt'"), '标记的键名不变');
});
