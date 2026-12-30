// regression: Yu S3 FX_COVER only when the official wall really drew; the 折桠 S2 onAttack row survives
import test from 'node:test';
import assert from 'node:assert/strict';
import { FxWiring } from '../../public/js/render/vfx/wiring.js';
import { FX_BINDINGS, planFor, skillPlan } from '../../public/js/render/vfx/skills.js';

const YU = 'char_2026_yu';
const comp = (key, behaviours = []) => ({
  key, nodes: [{ id: 0, parent: null, children: [], active: true, pos: [0, 0, 0], rot: [0, 0, 0, 1], scale: [1, 1, 1], behaviours }], materials: [],
});
const beh = (cls, fields) => ({ class: cls, enabled: true, fields });
const SOURCE = 'yu_skill3_range_01_source';
const ROOT = 'yu_skill3_range_01_root';
const rect = { r0: 9, r1: 12, c0: 0, c1: 10 };

/** A wiring whose official wall either loads (defs) or not, with a skill record for Yu's S3. */
async function yuSetup({ wallLoaded, fieldRect = rect }) {
  const defs = new Map();
  if (wallLoaded) {
    defs.set(SOURCE, comp(SOURCE, [beh('YuS3EffectBehaviour', { _effectEachGrid: ROOT })]));
    defs.set(ROOT, comp(ROOT, [beh('YuS3EffectWithEdgeBehaviour', {
      _offset: 0.4, _edgeEffectInterval: 2, _edgeEffectIntervalFirstTick: 0.05,
      _effectWhenHorizontal: 'horizontal', _effectVerticalWhenAtWorldLeft: 'vertical_l', _effectVerticalWhenAtWorldRight: 'vertical_r',
      _effectEdgeWhenHorizontalLeft: 'left_end', _effectEdgeWhenHorizontalRight: 'right_end',
      _effectEdgeWhenVerticalWorldLeftUp: 'lu_end', _effectEdgeWhenVerticalWorldLeftDown: 'ld_end',
      _effectEdgeWhenVerticalWorldRightUp: 'ru_end', _effectEdgeWhenVerticalWorldRightDown: 'rd_end',
    })]));
    for (const k of ['horizontal', 'vertical_l', 'vertical_r', 'left_end', 'right_end', 'lu_end', 'ld_end', 'ru_end', 'rd_end']) defs.set(k, comp(k));
  }
  const prefabs = Object.fromEntries([SOURCE, ROOT, 'horizontal', 'vertical_l', 'yu_skill3_buff_01'].map((k) => [k, { looping: k === ROOT }]));
  const units = {
    [YU]: { kind: 'char', modes: [{ name: 'Default' }, { name: 'S1' }, { name: 'S2' }, { name: 'S3' }], skills: {} },
  };
  const index = { version: 3, skins: {}, generic: {}, projectiles: {}, prefabs, units, skills: { skchr_yu_3: { rootClass: 'CastSkill', effects: [SOURCE], uses: [
    { role: 'start', keys: [SOURCE], from: 'BuffToOwner._buffs', on: 'owner' },
    { role: 'loop', keys: ['yu_skill3_buff_01'], from: 'BuffToOwner._buffs', on: 'owner' },
  ] } } };
  const views = new Map();
  const handles = [];
  const ofx = {
    active: true, time: 100, timers: [], ctx: { fieldRect: () => fieldRect, heightAt: () => 0, cam: () => ({ position: () => ({ x: 10 }) }) },
    lib: { defs, index: async () => index, def: (k) => defs.get(k), has: (k) => defs.has(k), preload: async () => 0 },
    spawn(key, place, opts) { const h = { key, place, opts, alive: true, stop() { this.alive = false; }, kill() { this.alive = false; } }; handles.push(h); return h; },
  };
  const view = { id: 1, x: 4, y: 10, z: 0, dir: 'RIGHT', visFacing: 1, flags: 0, alive: true, info: { id: 1, spine: YU, defId: YU, kind: 'op', skillIndex: 2 } };
  views.set(1, view);
  const w = new FxWiring(ofx, { view: (id) => views.get(id), record: (info) => (info.spine === YU ? { skill: { skillId: 'skchr_yu_3', duration: 41, skillType: 'MANUAL', bb: {} } } : null) });
  await w.ready();
  return { w, ofx, view, handles };
}

test('Yu S3: the official wall draws → the 2D firewall stays covered', async () => {
  const { w, ofx, view } = await yuSetup({ wallLoaded: true });
  w.begin([view]);
  w.skill(view, true);
  // 火墙控制器在 w.tick() 里组装（YuWall.update），先让一帧过去再断言
  ofx.time = 101; w.sync([view]); w.tick();
  const parts = [...w.walls].flatMap((x) => x.parts).filter((p) => p.h && p.h.alive !== false);
  assert.ok(parts.length > 0, 'the official wall must assemble over the field');
  assert.equal(w.simFx('firewall', 4, 10, { id: 1, dir: 'RIGHT', axis: 'col' }), true, 'drawn officially → skip the 2D wall');
});

test('Yu S3: the official wall does not load → the 2D firewall still plays (no empty skill)', async () => {
  const { w, ofx, view } = await yuSetup({ wallLoaded: false });
  w.begin([view]);
  w.skill(view, true);
  ofx.time = 101; w.tick();
  assert.equal(w.simFx('firewall', 4, 10, { id: 1, dir: 'RIGHT', axis: 'col' }), false,
    'no official wall drawn → the procedural firewall must not be swallowed');
});

test('Yu S3: no field rectangle (the wall cannot be laid out) → the 2D firewall still plays', async () => {
  const { w, ofx, view } = await yuSetup({ wallLoaded: true, fieldRect: null });
  w.begin([view]);
  w.skill(view, true);
  ofx.time = 101; w.sync([view]); w.tick();
  assert.equal(w.simFx('firewall', 4, 10, { id: 1, dir: 'RIGHT', axis: 'col' }), false,
    'the wall needs a battlefield rect; without one the procedural wall must play');
});

test('Yu S3 with the nian skin: the skin wall controller is still a wall (the skin map must not swallow it)', async () => {
  const { w, ofx, view } = await yuSetup({ wallLoaded: true });
  const skin = 'char_2026_yu_nian_12';
  const src = 'yu_skill3_range_01_source_nian#12';
  const root = 'yu_skill3_range_01_root_nian#12';
  ofx.lib.defs.set(src, comp(src, [beh('YuS3EffectBehaviour', { _effectEachGrid: root })]));
  ofx.lib.defs.set(root, comp(root, [beh('YuS3EffectWithEdgeBehaviour', {
    _offset: 0.4, _edgeEffectInterval: 2, _edgeEffectIntervalFirstTick: 0.05,
    _effectWhenHorizontal: 'horizontal', _effectVerticalWhenAtWorldLeft: 'vertical_l', _effectVerticalWhenAtWorldRight: 'vertical_r',
    _effectEdgeWhenHorizontalLeft: 'left_end', _effectEdgeWhenHorizontalRight: 'right_end',
    _effectEdgeWhenVerticalWorldLeftUp: 'lu_end', _effectEdgeWhenVerticalWorldLeftDown: 'ld_end',
    _effectEdgeWhenVerticalWorldRightUp: 'ru_end', _effectEdgeWhenVerticalWorldRightDown: 'rd_end',
  })]));
  view.info.skin = skin;
  w.skinFx = new Map([[skin, new Map([[SOURCE, src], [ROOT, root]])]]);
  w.begin([view]);
  w.skill(view, true);
  ofx.time = 101; w.sync([view]); w.tick();
  assert.equal([...w.walls].length, 1, '皮肤的火墙控制器也必须建成 YuWall');
  const parts = [...w.walls].flatMap((x) => x.parts).filter((p) => p.h && p.h.alive !== false);
  assert.ok(parts.length > 0, 'the skin wall must assemble over the field');
  assert.equal(w.simFx('firewall', 4, 10, { id: 1, dir: 'RIGHT', axis: 'col' }), true, 'skin wall drawn → skip the 2D wall');
});

test('Yu S3 with a skin whose wall prefab is missing: falls back to the base wall (never empty)', async () => {
  const { w, ofx, view } = await yuSetup({ wallLoaded: true });
  const skin = 'char_2026_yu_nian_12';
  view.info.skin = skin;
  // 皮肤表指向一个没有加载的变体：YuWall 必须回退到基础墙
  w.skinFx = new Map([[skin, new Map([[SOURCE, 'yu_skill3_range_01_source_nian#12']])]]);
  w.begin([view]);
  w.skill(view, true);
  ofx.time = 101; w.sync([view]); w.tick();
  const parts = [...w.walls].flatMap((x) => x.parts).filter((p) => p.h && p.h.alive !== false);
  assert.ok(parts.length > 0, 'missing skin prefab → the base wall still draws');
});

test('0.4.1 onAttack binding survives the merge (折桠 S2): its key joins the attack hit groups', () => {
  const bind = FX_BINDINGS.skchr_branch_2?.onAttack;
  assert.ok(bind && Array.isArray(bind.keys) && bind.keys.length, 'FX_BINDINGS must carry the onAttack row');
});
