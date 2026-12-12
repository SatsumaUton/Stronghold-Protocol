// test/render/vfx-loop-budget.test.js —— 敌方循环特效的独立预算（2026-12-12）。
//
// 现场：深潜一次 160+ 敌人，每个敌人的天赋/光环循环都不占 MAX_EFFECTS（循环是 important），
// 于是一个 220 的普通预算被 300+ 个循环绕过；PC/手机都在出怪时掉帧。
// 现在 MAX_ENEMY_LOOPS 给敌方循环单独设上限，TalentFx 在满时暂停 0.5s 再试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OfficialFx, MAX_ENEMY_LOOPS } from '../../public/js/render/vfx/system.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
class StubContainer { constructor() { this.destroyed = false; } addChild() {} }
function fx() {
  return new OfficialFx({
    P: { Container: StubContainer }, tier: 'full',
    lib: { available: true, has: () => true, def: () => null, defs: new Map(), load: () => Promise.resolve(null) },
    cam: () => ({ tilt: 30, dist: 13, scale: 100, cx: 960, cy: 540, position: () => ({ x: 0, y: 0, z: 0 }) }),
    heightAt: () => 0, fieldRect: () => ({ r0: 0, r1: 18, c0: 0, c1: 20 }),
  });
}

test('敌方循环预算：满了就拒绝新循环，普通一次性特效仍可创建', () => {
  const ofx = fx();
  const enemy = { isEnemy: true };
  assert.equal(ofx.canSpawnEnemyLoop(), true);
  ofx.enemyLoops = MAX_ENEMY_LOOPS.full;
  assert.equal(ofx.canSpawnEnemyLoop(), false);
  const place = { pos: [0, 0, 0], groundZ: 0, yaw: 0, mirror: false, flipY: false };
  assert.equal(ofx.spawn('enemy_aura', place, { loop: true, owner: enemy }), null, '敌方循环被预算拒绝');
  assert.equal(ofx.dropped, 1);
  assert.ok(ofx.spawn('boss_aura', place, { loop: true, owner: { isEnemy: true, isBoss: true } }), '首领循环不占普通敌方预算');
  // 一次性特效不是循环，仍走原来的 MAX_EFFECTS 路径（这里 lib 的 def 未加载，会进入 pending，而不是被预算拒绝）
  const one = ofx.spawn('enemy_hit', place, { owner: enemy });
  assert.ok(one, '一次性命中特效不受敌方循环预算影响');
  ofx.clear();
  assert.equal(ofx.enemyLoops, 0, '清场后预算归零');
});

test('TalentFx 在预算满时暂停新循环并在 0.5s 后重试', () => {
  const src = read('public/js/render/vfx/talentfx.js');
  assert.match(src, /canSpawnEnemyLoop[\s\S]{0,120}return null/, '播放前查预算');
  assert.match(src, /loopWait = now \+ 0\.5/, '失败后 0.5s 再试');
  assert.match(src, /now < \(U\.loopWait \|\| 0\)/, '等待期内不再创建');
});
