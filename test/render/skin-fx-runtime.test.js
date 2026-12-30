// test/render/skin-fx-runtime.test.js — skin-fx v2 at the wiring level: operator vs token maps, target-placed effects
// (hit rows / projectile hits) use the caster's skin, and a projectile's own flying effect is skin-replaced too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FxWiring } from '../../public/js/render/vfx/wiring.js';
import { normalizeSkinFx } from '../../public/js/render/vfx/skinfx.js';

const SKIN = 'char_x_sale_1';
const MAP = normalizeSkinFx({
  skins: {
    char_x: {
      [SKIN]: {
        op: {
          hit: 'hit_sale#1',
          trail: 'trail_sale#1',
          buff_only: 'buff_only_sale#1',
          common_char_birth_01: 'birth_sale#1',
        },
        token: {
          hit: 'token_hit_sale#1',
          token_buff: 'token_buff_sale#1',
        },
      },
    },
  },
});

function setup() {
  const keys = ['hit', 'trail', 'buff_only', 'common_char_birth_01', 'hit_sale#1', 'trail_sale#1', 'buff_only_sale#1',
    'birth_sale#1', 'token_hit_sale#1', 'token_buff_sale#1'];
  const defs = new Map(keys.map((k) => [k, { key: k, nodes: [], materials: [], spawn: 2, refs: [] }]));
  const index = {
    version: 3, skins: {}, generic: {}, prefabs: Object.fromEntries(keys.map((k) => [k, {}])), units: {}, skills: {},
    projectiles: { p1: { main: 'trail', onHit: ['hit'], onReached: [], toTargetOnStart: [], toTileOnStart: [], movement: { speed: 10 } } },
  };
  const views = new Map();
  const op = { id: 1, x: 5, y: 9, z: 0, dir: 'RIGHT', visFacing: 1, flags: 0, alive: true,
    info: { id: 1, kind: 'op', side: 'ally', defId: 'char_x', spine: 'char_x', skin: SKIN } };
  const enemy = { id: 2, x: 7, y: 9, z: 0, dir: 'LEFT', visFacing: 1, flags: 0, alive: true, isEnemy: true,
    info: { id: 2, kind: 'enemy', side: 'enemy', defId: 'enemy_x', spine: 'enemy_x' } };
  const token = { id: 3, x: 5, y: 9, z: 0, dir: 'RIGHT', visFacing: 1, flags: 0, alive: true,
    info: { id: 3, kind: 'token', side: 'ally', defId: 'token_x', spine: 'token_x', skin: SKIN } };
  for (const v of [op, enemy, token]) views.set(v.id, v);
  const spawns = [];
  const ofx = {
    active: true, time: 100, timers: [], ctx: { heightAt: () => 0, cam: () => null },
    lib: {
      defs,
      has: (k) => defs.has(k),
      def: (k) => defs.get(k) || null,
      index: async () => index,
      preload: async () => 0,
    },
    spawn(key, place, opts) {
      const h = { key, place, opts, alive: true, time: 0, anchor: (place.pos || [0, 0, 0]).slice(), def: defs.get(key),
        stop() { this.alive = false; }, kill() { this.alive = false; } };
      spawns.push(h);
      return h;
    },
  };
  const w = new FxWiring(ofx, { view: (id) => views.get(id), record: () => null });
  w.idx = index;
  w.skinFx = MAP;
  w.skills.ownsHit = () => false;
  w.skills.bindsReached = () => false;
  return { w, index, op, enemy, token, spawns, ofx };
}

test('skinKey: 干员用 op 表、召唤物用 token 表并回落到 op 表', () => {
  const { w, op, token } = setup();
  assert.equal(w.skinKey('hit', op), 'hit_sale#1');
  assert.equal(w.skinKey('hit', token), 'token_hit_sale#1');
  assert.equal(w.skinKey('token_buff', token), 'token_buff_sale#1');
  assert.equal(w.skinKey('buff_only', token), 'buff_only_sale#1', 'token 表没有的键回落到 op 表');
  assert.equal(w.skinKey('hit', op), 'hit_sale#1');
});

test('playOn: 打在敌人身上的命中特效按施法者皮肤替换；召唤物视图查召唤物表', () => {
  const { w, op, enemy, token, spawns } = setup();
  assert.ok(w.playOn('hit', enemy, { skinView: op }));
  assert.equal(spawns.at(-1).key, 'hit_sale#1', '目标视图是敌人（无皮肤），皮肤取施法者');
  assert.ok(w.playOn('common_char_birth_01', enemy, { skinView: op }));
  assert.equal(spawns.at(-1).key, 'birth_sale#1');
  assert.ok(w.playOn('hit', token));
  assert.equal(spawns.at(-1).key, 'token_hit_sale#1');
  assert.ok(w.playOn('buff_only', token));
  assert.equal(spawns.at(-1).key, 'buff_only_sale#1');
});

test('_landed / projectile hit: 攻击命中行与投射物命中都按攻击者皮肤替换', () => {
  const { w, index, op, enemy, spawns } = setup();
  const m = { src: op, hits: [{ k: 'hit', along: false }], n: 0, hitT: null, t: 100, window: 10 };
  assert.ok(w._landed(m, enemy, 100, 'phys'));
  assert.equal(spawns.at(-1).key, 'hit_sale#1');

  spawns.length = 0;
  w._arrive(index.projectiles.p1, enemy, [0, 0, 0], null, null, op);
  assert.ok(spawns.some((s) => s.key === 'hit_sale#1'), 'onHit 命中用攻击者皮肤版');
});

test('_fly: 投射物的飞行主特效按射手皮肤替换', () => {
  const { w, index, op, enemy, spawns } = setup();
  w._fly(index.projectiles.p1, op, enemy, 'ranged', 100, { dur: 0.2 });
  const main = spawns.find((s) => s.key === 'trail_sale#1');
  assert.ok(main, 'main 特效解析为皮肤版 trail_sale#1');
  assert.ok(!spawns.some((s) => s.key === 'trail'), '基础 trail 未播放');
});
