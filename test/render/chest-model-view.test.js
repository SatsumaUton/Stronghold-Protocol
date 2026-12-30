// 模拟宝藏（enemy_9038_achest）战斗里也要画宝箱模型，而不是 DeviceView 的通用箱子盒。
// 0.4.2 原版把寻宝人的宝藏用 sim spawnDevice(CHEST_ENEMY) 生成为我方 device，客户端见 kind==='device'
// 一律走 DeviceView（箱子/炮台盒子），于是准备阶段还是宝箱模型、开战就变成木箱。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const app = readFileSync(path.join(ROOT, 'public/js/render/app.js'), 'utf8');

test('模拟宝藏战斗视图按 Spine 模型（UnitView），不用通用 DeviceView 盒子', () => {
  assert.match(app, /const isChestDevice = \(info\) => !!info && info\.kind === 'device' && \/\(\?:\^\|:\)enemy_9038_achest\$\/\.test\(String\(info\.defId \|\| ''\)\);/);
  assert.match(app, /info\.kind === 'device' && !isChestDevice\(info\) \? new DeviceView\(ctx, info\)/,
    '只有非模拟宝藏的装置走 DeviceView');
  assert.match(app, /new UnitView\(ctx, info, \{ prep:/,
    '模拟宝藏走 UnitView，沿用 prepMapChars 同款 Spine 宝箱模型');
  assert.match(app, /if \(!v\.info \|\| \(v\.info\.kind === 'device' && !isChestDevice\(v\.info\)\)\) continue;/,
    '战斗里点模拟宝藏也能选中查看详情');
  assert.match(app, /if \(v && info\.kind !== 'device'\) wiring\.spawned\(v\);/,
    '装置不跑敌方出生天赋特效');
  assert.match(app, /if \(v && v\.info\?\.kind !== 'device'\) \{ v\.onDeploy\?\.\(\); if \(!wiring\.deploy\(v\)\) fx\.deploy\(v\); \}/,
    '装置不播部署音效/特效');
});
