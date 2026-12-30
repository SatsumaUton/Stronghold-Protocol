// test/render/carrier-skins.test.js — 伊利昂的木驮兽 (enemy_10159_mntrjn) passenger Spine skins:
// content/enemies/passengers.js sets the model form 'half' at bus.half_cnt (2) and 'full' at bus.max_cnt (5) — the
// client's FORMS selects skeleton skins 'Half' (passengers B/D) / 'Full' (B–F) on top of the default look (bike + A),
// and reverts to default below the threshold. “越长尘” (enemy_1302_ymtro_2) has only its default skin and no form.
// Real camel skeleton data through the real pixi-spine runtime (node_modules/@pixi-spine/runtime-3.8) on the fake PIXI
// harness; the manifest entries of data/assets.json name the animations the view expects.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { installFakePixi, fakeViewCtx } from './fakepixi.js';
import { presetCamera } from '../../public/js/render/projection.js';
import { spineEntry } from '../../public/js/assets.js';
import { fxForm } from '../../shared/protocol.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const Runtime = require('@pixi-spine/runtime-3.8');
const assets = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/assets.json'), 'utf8'));
const CAMEL = 'enemy_10159_mntrjn', BUS = 'enemy_1302_ymtro_2';

const assetFile = (...rel) => [
  path.join(ROOT, '..', 'shared', 'assets', ...rel),
  path.join(ROOT, 'shared', 'assets', ...rel),
  path.join(ROOT, 'public', 'assets', ...rel),
].find((p) => fs.existsSync(p));

const loader = {
  newRegionAttachment: (_s, n) => new Runtime.RegionAttachment(n),
  newMeshAttachment: (_s, n) => new Runtime.MeshAttachment(n),
  newBoundingBoxAttachment: (_s, n) => new Runtime.BoundingBoxAttachment(n),
  newPathAttachment: (_s, n) => new Runtime.PathAttachment(n),
  newPointAttachment: (_s, n) => new Runtime.PointAttachment(n),
  newClippingAttachment: (_s, n) => new Runtime.ClippingAttachment(n),
};
const skeletonData = (id, part) => {
  const file = assetFile('spine', 'enemy', id, `${id}.${part}`);
  assert.ok(file, `local asset ${id}.${part}`);
  return new Runtime.SkeletonBinary(loader).readSkeletonData(fs.readFileSync(file));
};

let fake, UnitView, FORMS, SpineActor, applySkeletonSkin, stepClipBounds, pendingClipBounds, camData, busData;
before(async () => {
  fake = installFakePixi();
  fake.P.spine.Spine = Runtime.Spine;
  ({ UnitView, FORMS } = await import('../../public/js/render/units.js'));
  ({ SpineActor, applySkeletonSkin, stepClipBounds, pendingClipBounds } = await import('../../public/js/render/spine.js'));
  camData = skeletonData(CAMEL, 'skel');
  busData = skeletonData(BUS, 'skel');
});
after(() => fake.restore());

const tick = () => new Promise((r) => setImmediate(r));
const cam = () => presetCamera('normal', { width: 1280, height: 720 });
/** Attached slots grouped by their sprite prefix (Bike / GuysA …). */
function groups(skel) {
  const out = {};
  for (const slot of skel.slots) {
    const att = typeof slot.getAttachment === 'function' ? slot.getAttachment() : slot.attachment;
    if (!att) continue;
    const k = slot.data.name.split('_')[0];
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}
function store(data) {
  return {
    picture: () => null, image: async () => null,
    spineEntry: (id, o) => spineEntry(assets, id, o),
    spine: { acquire: async () => data, release() {} },
  };
}
async function view(data, info = {}) {
  const ctx = fakeViewCtx(fake.P, { assets: store(data), cam });
  const v = new UnitView(ctx, {
    id: 1, side: 'enemy', kind: 'enemy', defId: CAMEL, spine: CAMEL, tier: 2, x: 5, y: 9, maxHp: 100, ...info,
  });
  await tick(); await tick();
  assert.ok(v.actor, 'Spine model built');
  return v;
}

describe('伊利昂的木驮兽 passenger skins', () => {
  test('FORMS selects the two passenger skins and no clips; “越长尘” has none', () => {
    const f = FORMS[CAMEL];
    assert.ok(f?.half && f?.full);
    assert.equal(f.half.skin, 'Half');
    assert.equal(f.full.skin, 'Full');
    for (const form of [f.half, f.full]) {
      assert.equal(form.change, null);
      assert.deepEqual(form.roles, {});
    }
    assert.equal(FORMS[BUS], undefined, '“越长尘” has no alternate model form');
    assert.deepEqual(camData.skins.map((s) => s.name).sort(), ['Full', 'Half', 'default']);
    assert.deepEqual(busData.skins.map((s) => s.name), ['default']);
  });

  test('applySkeletonSkin shows 0 / 2 / 5 passengers and reverts, keeping an animated wheel frame', () => {
    const skel = new Runtime.Skeleton(camData);
    skel.setToSetupPose();
    assert.deepEqual(groups(skel), { Bike: 5, GuysA: 16 });
    // Move / Die swap these setup slots to the rolling frames from the default skin
    const wheelIdx = camData.findSlotIndex('Bike_Wheel_A');
    const wheelSlot = skel.slots[wheelIdx];
    wheelSlot.setAttachment(skel.getAttachment(wheelIdx, 'Bike_Wheel_RollingB'));
    assert.equal(wheelSlot.getAttachment().name, 'Bike_Wheel_RollingB');

    applySkeletonSkin(skel, 'Half');
    assert.deepEqual(groups(skel), { Bike: 5, GuysA: 16, GuysB: 17, GuysD: 17 });
    assert.equal(wheelSlot.getAttachment().name, 'Bike_Wheel_RollingB', 'a base-skin wheel frame is not reset');

    applySkeletonSkin(skel, 'Full');
    assert.deepEqual(groups(skel), { Bike: 5, GuysA: 16, GuysB: 17, GuysC: 17, GuysD: 17, GuysE: 17, GuysF: 17 });
    assert.equal(wheelSlot.getAttachment().name, 'Bike_Wheel_RollingB');

    applySkeletonSkin(skel, 'Half');
    assert.deepEqual(groups(skel), { Bike: 5, GuysA: 16, GuysB: 17, GuysD: 17 }, 'C/E/F removed again');

    applySkeletonSkin(skel, null);
    assert.deepEqual(groups(skel), { Bike: 5, GuysA: 16 });
    assert.equal(wheelSlot.getAttachment().name, 'Bike_Wheel_RollingB');
  });

  test('SpineActor.setSkin switches the real camel skeleton in place', () => {
    const entry = spineEntry(assets, CAMEL);
    const actor = new SpineActor(camData, entry);
    assert.equal(actor.skinName, null);
    assert.deepEqual(groups(actor.spine.skeleton), { Bike: 5, GuysA: 16 });
    actor.setSkin('Half');
    assert.equal(actor.skinName, 'Half');
    assert.deepEqual(groups(actor.spine.skeleton), { Bike: 5, GuysA: 16, GuysB: 17, GuysD: 17 });
    actor.setSkin('Full');
    assert.equal(actor.skinName, 'Full');
    assert.equal(groups(actor.spine.skeleton).GuysC, 17);
    actor.setSkin(null);
    assert.equal(actor.skinName, null);
    assert.deepEqual(groups(actor.spine.skeleton), { Bike: 5, GuysA: 16 });
    actor.setSkin('Full');
    actor.setSkin('unknown');
    assert.equal(actor.skinName, null, 'unknown skin falls back to default');
    assert.deepEqual(groups(actor.spine.skeleton), { Bike: 5, GuysA: 16 });
  });

  test('UnitView starts in UnitInfo.form (Half), switches Half → Full → default, and the form fx carries the skin', async () => {
    assert.equal(fxForm(['fx', 'phase', 5, 9, { id: 1, kind: 'half', form: 'half' }]), 'half');
    assert.equal(fxForm(['fx', 'phase', 5, 9, { id: 1, kind: 'full', form: 'full' }]), 'full');
    assert.equal(fxForm(['fx', 'phase', 5, 9, { id: 1, kind: null, form: null }]), null);

    const v = await view(camData, { form: 'half' });
    assert.equal(v.form, 'half');
    assert.equal(v.actor.skinName, 'Half');
    assert.deepEqual(groups(v.actor.spine.skeleton), { Bike: 5, GuysA: 16, GuysB: 17, GuysD: 17 });

    v.setForm('full', { id: 1, kind: 'full', form: 'full' });
    assert.equal(v.form, 'full');
    assert.equal(v.actor.skinName, 'Full');
    assert.equal(groups(v.actor.spine.skeleton).GuysF, 17);

    v.setForm(null, { id: 1, kind: null, form: null });
    assert.equal(v.form, null);
    assert.equal(v.actor.skinName, null);
    assert.deepEqual(groups(v.actor.spine.skeleton), { Bike: 5, GuysA: 16 });
  });

  test('the impostor box measures the attachments of every form skin (Full passengers are not cut)', async () => {
    assert.deepEqual(new UnitView(fakeViewCtx(fake.P, { assets: store(camData), cam }), {
      id: 1, side: 'enemy', kind: 'enemy', defId: CAMEL, spine: CAMEL, tier: 2, x: 5, y: 9, maxHp: 100,
    })._formSkins().sort(), ['Full', 'Half']);
    const v = await view(camData);
    for (let i = 0; i < 200 && pendingClipBounds() > 0; i++) stepClipBounds(50);
    assert.equal(pendingClipBounds(), 0);
    const box = v._impBox();
    assert.ok(box, 'box measured');
    assert.ok(box.h > 650, `Full idle height 710 fits the box (got ${box.h})`);
  });
});
