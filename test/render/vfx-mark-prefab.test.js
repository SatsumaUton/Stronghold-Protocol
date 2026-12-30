// test/render/vfx-mark-prefab.test.js —— 标记特效不再退化成「!」（2026-12-12）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SkillFx } from '../../public/js/render/vfx/skillfx.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

function fxStub() {
  const calls = [];
  const w = {
    ofx: { active: true, time: 0, lib: { has: (k) => /^logos_talent_|^mantra_mark_/.test(k) } },
    idx: {},
    view: (id) => ({ id }),
    playOn: (key, v, opts = {}) => { calls.push({ key, id: v.id, follow: opts.follow === true }); return {}; },
  };
  return { fx: new SkillFx(w), calls };
}

test('Logos / Mantra 的标记映射到官方 mark prefab，并先于程序化 ! 播放', () => {
  const src = read('public/js/render/vfx/skillfx.js');
  assert.match(src, /logosLexicon: 'logos_talent_hit_01'/, 'Logos 语汇演化的官方命中特效');
  assert.match(src, /mantraGrant: 'mantra_mark_01'/, 'Mantra 的麻痹标记');
  const block = src.slice(src.indexOf('const markKey = SIM_MARK_PREFABS[kind]'));
  assert.match(block.slice(0, 1600), /this\.w\.playOn\(markKey, v, \{ follow: true \}\)/, '用官方 prefab 跟随目标');
  assert.match(block.slice(0, 1600), /return true;/, '已由官方层接手，不能再落到 !');
});

test('Mantra 的标记事件带上目标 id，客户端才能逐只敌人播放 mark', () => {
  const src = read('server/sim/content/kits/ops/op-mantra.js');
  assert.match(src, /battle\.fx\('mantraGrant', \{[^}]*targets: foes\.map\(\(e\) => e\.id\)/);
});

test('运行时：Logos / Mantra 的 fx 由官方 prefab 接手，返回 true（不再落 !）', () => {
  const logos = fxStub();
  assert.equal(logos.fx.simFx('logosLexicon', 1, 2, { id: 10, target: 20 }), true);
  assert.deepEqual(logos.calls, [
    { key: 'logos_talent_start_01', id: 10, follow: true },
    { key: 'logos_talent_hit_01', id: 20, follow: true },
  ]);
  const mantra = fxStub();
  assert.equal(mantra.fx.simFx('mantraGrant', 1, 2, { id: 30, targets: [41, 42] }), true);
  assert.deepEqual(mantra.calls, [
    { key: 'mantra_mark_01', id: 41, follow: true },
    { key: 'mantra_mark_01', id: 42, follow: true },
  ]);
});
