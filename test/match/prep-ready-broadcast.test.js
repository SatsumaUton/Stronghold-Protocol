import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PHASE } from '../../shared/constants.js';
import { makeMatch } from './harness.js';

test('all-ready: the final PREP m.public frame (4/4 ready) is sent before COMBAT even inside the public throttle window', () => {
  const h = makeMatch({ mode: 'coop', humans: 4, bots: 0, seed: 77, fake: true });
  const m = h.m;
  h.start();
  h.toPrep(1);
  // Ready 0 first (this public frame sets _lastPubAt), then the other three synchronously: without the fix
  // the last Ready is swallowed by the 100 ms throttle and the first frame after it is COMBAT.
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(m.handle(`p_${i}`, { t: 'g.ready', ready: true }), { ok: true });
  }
  const prepAll = h.bc.findIndex((msg) => msg.t === 'm.public' && msg.phase === PHASE.PREP
    && msg.players.length === 4 && msg.players.every((p) => p.ready === true));
  assert.ok(prepAll >= 0, 'a PREP m.public frame with all 4 players ready must be broadcast');
  h.sched.runUntil(() => m.phase !== PHASE.PREP);
  const combat = h.bc.findIndex((msg, i) => i > prepAll && msg.t === 'm.public' && msg.phase !== PHASE.PREP);
  assert.ok(combat > prepAll, 'the all-ready PREP frame must precede the battle phase frame');
  // The short beat lets a player un-ready and cancel the end before it happens.
  m.dispose();
});

test('all-ready: un-readying during the short all-ready beat cancels the phase change', () => {
  const h = makeMatch({ mode: 'coop', humans: 2, bots: 0, seed: 78, fake: true });
  const m = h.m;
  h.start();
  h.toPrep(1);
  assert.deepEqual(m.handle('p_0', { t: 'g.ready', ready: true }), { ok: true });
  assert.deepEqual(m.handle('p_1', { t: 'g.ready', ready: true }), { ok: true });
  assert.equal(m.phase, PHASE.PREP);
  h.sched.advance(10);
  assert.equal(m.phase, PHASE.PREP, 'still PREP inside the beat');
  assert.deepEqual(m.handle('p_1', { t: 'g.ready', ready: false }), { ok: true });
  h.sched.advance(200);
  assert.equal(m.phase, PHASE.PREP, 'un-ready cancels the queued endPrep');
  assert.equal(h.ps('p_1').ready, false);
  m.dispose();
});


