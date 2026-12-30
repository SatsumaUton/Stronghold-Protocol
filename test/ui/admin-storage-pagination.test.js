// test/ui/admin-storage-pagination.test.js —— 管理后台「数据占用」不再只返回前 20 个账号（2026-12-12）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

test('storage API 返回全部账号，不再 SQL LIMIT 20；账号数按 user_id 去重', () => {
  const src = read('matchmaker/account.cjs');
  const start = src.indexOf("pathname === '/api/admin2/storage'");
  assert.ok(start >= 0, '找不到 storage 接口');
  const block = src.slice(start, start + 1400);
  const query = /const \[rows\] = await db\(\)\.query\('([^']+)'/.exec(block)?.[1] || '';
  assert.ok(query, '找不到 storage 的查询语句');
  assert.doesNotMatch(query, /LIMIT\s+20/i, '★ 不能再把结果截在前 20 条');
  assert.match(query, /ORDER BY bytes DESC, u\.id ASC/, '按占用降序返回全部账号');
  assert.match(block, /COUNT\(DISTINCT user_id\) AS users/, '统计账号数要去重');
});

test('前端分页仍在，且每页 20 条（拿到全部行后可以翻到后面的账号）', () => {
  const src = read('matchmaker/public/admin.html');
  assert.match(src, /const PAGE_SIZE = 20/);
  assert.match(src, /paginateTable\('storageBody', 'storagePager', 'storage'\)/);
});
