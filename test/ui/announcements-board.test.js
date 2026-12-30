// 公告板内容：content/announcements.json（matchmaker /mm/api/announcements → 公告板）。
// 2026-12-12 新增「深渊回响修复与调整」：钉住存在性、最新在最前、以及本次几条关键修复都写到了。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const list = JSON.parse(readFileSync(path.join(ROOT, 'content/announcements.json'), 'utf8'));

test('公告板：深渊回响修复公告在最新一条，且结构合法', () => {
  assert.ok(Array.isArray(list) && list.length > 0);
  const first = list[0];
  assert.equal(first.date, '2026-12-12');
  assert.match(first.title, /深渊回响/);
  assert.ok(Array.isArray(first.paragraphs) && first.paragraphs.length >= 5);
  for (const p of first.paragraphs) assert.equal(typeof p, 'string');
  // 最新在最前：后面的日期不能比第一条新
  for (const en of list.slice(1)) assert.ok(String(en.date) <= String(first.date), `${en.date} 不该排在 ${first.date} 前面`);
  // 公告板会把行首的【tag】渲染成粗体标签（mm/client.js），tag 不能超过 20 字
  for (const p of first.paragraphs) {
    const m = /^【([^】]+)】/.exec(p);
    if (m) assert.ok(m[1].length <= 20, `tag 太长：${m[1]}`);
  }
});

test('公告板：本次修复的关键点都写到了', () => {
  const text = list[0].paragraphs.join('\n');
  for (const key of ['限伤', '敌人血量 / 攻击', '出怪数量', '祭坛 · 生命', '出怪节奏', '迷雾 / 遮蔽', '返场首领', '播报']) {
    assert.ok(text.includes(key), `公告缺少「${key}」`);
  }
  assert.match(text, /400 层约 5\.0 万亿/);
  assert.match(text, /900 层约 12\.2 万亿/);
  assert.match(text, /999 层 13\.5 万亿/);
});
