// HANDOFF-主站 §2-A plan 1: the 3D board switch. A low-power device (pure touch, ≤ 4 GB or ≤ 4 cores) may keep the
// 2D atlas only while the board choice is automatic; an explicit 3D choice is never downgraded by lowPower.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { want3dFor } from '../../public/js/render/app/view.js';

test('an explicit 3D choice is never downgraded by lowPower', () => {
  assert.equal(want3dFor('3d', true, true), true);
});

test('the automatic choice falls back to 2D on a low-power device', () => {
  assert.equal(want3dFor('auto', true, true), false);
});

test('the automatic choice keeps 3D on a device that is not lowPower', () => {
  assert.equal(want3dFor('auto', false, true), true);
});

test('2D always wins, and a missing WebGL2 always means 2D', () => {
  assert.equal(want3dFor('2d', false, true), false);
  assert.equal(want3dFor('2d', true, true), false);
  assert.equal(want3dFor('3d', false, false), false);
  assert.equal(want3dFor('3d', true, false), false);
  assert.equal(want3dFor('auto', true, false), false);
});
