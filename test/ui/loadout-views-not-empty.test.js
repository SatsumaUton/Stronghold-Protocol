// test/ui/loadout-views-not-empty.test.js —— 干员调配的视图不能因为「数据还没到」而停在空表
// （维护者 2026-12-01：「我是说干员调配中的甄选干员、皮肤、技能模组变成默认了」）。
//
// 机制：
//   `loadoutStore.entries`（干员调配的每个干员的技能 / 模组）是**按当前屏幕上那份 chess.json 的
//   charId→chessId 映射算出来的**（refreshViews → entriesView）。真正持久化的是 `byChar`
//   （按 charId 存的那份），它一直在。
//   而 `shownCharMap()` 要 `data.getRaw('chess')` 有值才返回映射：
//     · 首屏数据未加载、换版本、换内容集时它**返回 null**；
//     · 老代码在 map 为 null 时整段跳过 → `entries` 保持初始 `{}` → 界面每个干员都回落默认
//       （技能 / 模组 / 潜能显示成默认值），玩家看到的就是「我的设置变成默认了」。
//   而 `installSettingsViews` 的订阅只对「之后的 chess 变化」生效，赶不上「订阅之前数据就该有、
//   但 getRaw 当时还没好」的那一次 —— 于是视图可能再也不会被重算。
//
// 修法：
//   ① refreshViews 拿不到 map 时不动已有视图；
//   ② installSettingsViews 补一个「数据一就绪必重算」的兜底（成功即停，不是常驻定时器）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../../public/js/ui/loadoutSync.js', import.meta.url), 'utf8');

test('持久化的 byChar 与展示用的 entries 是两份数据（真正的设置在 byChar 里，不会因为视图算不出而丢）', () => {
  assert.match(SRC, /byChar: legacyEntries \? null : parseStoredByChar\(storedLoadout\)/,
    'byChar 必须从本地存储解析出来（这是唯一真正持久的那份）');
  assert.match(SRC, /entries: legacyEntries \|\| \{\}/, 'entries 只是视图，初始为空是正常的');
});

test('refreshViews 在拿不到映射时不覆盖已有视图', () => {
  const i = SRC.indexOf('export function refreshViews');
  assert.ok(i > 0);
  const block = SRC.slice(i, i + 2600);
  // 所有对 entries / notOwned 的写入都必须在 `map &&` 的保护内
  assert.match(block, /if \(map && s\.byChar\)/, 'entries 的更新必须要求 map 存在');
  assert.match(block, /if \(map && s\.notOwnedChars\)/, 'notOwned 的更新必须要求 map 存在');
  // 不能出现「map 为空就把 entries 清成 {}」这种写法
  assert.equal(/patch\.entries\s*=\s*\{\s*\}/.test(block), false, '不许在算不出时把 entries 清空');
});

test('数据就绪后必定重算一次视图（订阅赶不上时要兜底）', () => {
  const i = SRC.indexOf('export function installSettingsViews');
  assert.ok(i > 0, '要能找到 installSettingsViews');
  // 只取函数体（到第一个 `return off;` 为止），避免后面的代码干扰
  const body = SRC.slice(i, SRC.indexOf('return off;', i) + 'return off;'.length);
  assert.match(body, /const readyTick = \(\) => \{/, '要有 readyTick 兜底函数');
  assert.match(body, /if \(shownCharMap\(\)\) \{ refreshViews\(\); return; \}/,
    '数据一到就算一次并停止（不能是常驻轮询）');
  assert.match(body, /tries >= 60/, '要有次数上限，避免无限轮询');
  // ★ 关键一条：必须真的**启动**这个兜底（只定义不调用等于没修）
  assert.match(body, /if \(!shownCharMap\(\)\) setTimeout\(readyTick, 500\);/,
    '数据当时没就绪时必须启动兜底；只定义不启动等于没修');
});

test('换版本时 diy（甄选干员）会按新版本重新读取', () => {
  const i = SRC.indexOf('export function refreshViews');
  const block = SRC.slice(i, i + 2600);
  assert.match(block, /const version = pageVersion\(\)/);
  assert.match(block, /version !== s\.diyVersion[\s\S]{0,80}patch\.diy = readStoredDiy\(version\)/,
    '版本变了要重新读这一版的自选编队，否则会停在上一版的 picks');
});
