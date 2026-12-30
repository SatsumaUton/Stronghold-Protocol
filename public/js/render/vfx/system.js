// render/vfx/system.js — the official battle effects layer (设置「官方特效」; client docs: the fx layer, DESIGN §33):
// owns the effect instances, their library (render/vfx/library.js) and the WebGL2 renderer (render/vfx/gl.js), and
// draws them as two Pixi display objects of the field view — a ground pass under the units (flat ranges / decals) and
// an over pass above them — with the shared battle camera (render/projection.js; the prefabs are authored for it).
// Verified standing backgrounds can instead draw inside their owner's root, before its body but after its tile row.
//
//   const ofx = new OfficialFx({ P, renderer, assets, cam, heightAt })
//   ofx.ground / ofx.over                       Pixi containers to add to the layers (they draw through raw GL)
//   ofx.setTier('off' | 'lite' | 'full')        精简 = half-size textures, emission × 0.5, FxLODSetting, exotic
//                                                shaders fall back (render/vfx/materials.js)
//   await ofx.init() → ofx.available             the extracted effects exist (data/local-fx.json lists prefabs)
//   ofx.spawn(key, place, opts) → handle         handle.effect (once loaded), handle.stop(o), handle.kill(), handle.place(o)
//   ofx.update(dt)                               battle seconds (paused battle: 0)
//   ofx.clear(); ofx.stats(); ofx.destroy()
//
// Pooling and caps: compiled prefabs are shared (library); instances are cheap records over them. The live effects are
// capped per tier (MAX_EFFECTS) and so is the sum of live particles (MAX_PARTICLES): past it, new one-shot effects are
// skipped (loops and projectiles still start). A prefab not loaded yet starts when it arrives if that is within
// LATE_START s (else a one-shot is dropped); the battle's units preload their effects at the prep → battle switch.
// Effects never touch the sim: they only read the views (render/vfx/wiring.js).

import { FxLibrary } from './library.js';
import { FxGL } from './gl.js';
import { Effect } from './effect.js';
import { FrameData, cameraBasis } from './geom.js';
import { mat4, mat4Mul } from './math.js';

export const TIERS = Object.freeze(['off', 'lite', 'full']);
export const MAX_EFFECTS = Object.freeze({ lite: 90, full: 220 });
export const MAX_PARTICLES = Object.freeze({ lite: 2500, full: 6000 });
/**
 * 敌方**循环**特效的独立预算（2026-12-12 维护者：「很多特效的敌对目标特别卡」）。
 *
 * 循环特效按设计不占一次性的 MAX_EFFECTS：一个光环/天赋循环要一直跟着单位，不能因为场上
 * 命中特效多就被挤掉。但深潜一次能同时有 160~240 个敌人，每个都带 1~2 个循环时，循环数
 * 会远超 220 的普通预算 —— 每个循环都还有粒子系统，PC/手机都会掉帧。这里给敌方循环单独
 * 设一个硬上限：超出的**新**循环不再创建（玩家/首领已有的循环不受影响），并让 TalentFx
 * 在 0.5 秒后再试，避免每帧重复撞预算。
 */
export const MAX_ENEMY_LOOPS = Object.freeze({ lite: 40, full: 80 });
const isEnemyOwner = (v) => !!(v && (v.isEnemy === true || v.info?.side === 'enemy'));

/** Battle seconds a pending one-shot may start late (its prefab still loading) before it is dropped. */
export const LATE_START = 0.6;
/** Finished instances kept per prefab for reuse (at most; `_preloadCnt` sets the share of each). */
export const POOL_MAX = 12;
/** Battle seconds a one-shot without an authored duration (it loops) may play before it is stopped. */
export const ONE_SHOT_TTL = 4;
/** Battle seconds a looping effect nobody owns lasts at most (the wiring stops a cast loop at its end event). */
export const LOOP_TTL = 8;
/** Real milliseconds per frame spent compiling programs / uploading textures ahead of their first draw. */
export const WARM_MS = 2;

/** Unity battle frame → board frame (x + 10, y + 9, −z) as a column-major matrix. */
const U2B = (() => { const m = mat4(); m[10] = -1; m[12] = 10; m[13] = 9; return m; })();

/**
 * View-projection of a projection.js Camera for a W × H CSS px viewport (board frame → clip space), exactly
 * Camera.project's pinhole with an OpenGL depth range [near, far] along the view axis.
 */
export function boardViewProj(cam, W, H, near = 0.5, far = 80, out = mat4()) {
  const t = cam.tilt * Math.PI / 180, s = Math.sin(t), c = Math.cos(t);
  const k = cam.scale * cam.dist;
  const P = cam.position();
  const ax = 2 * cam.cx / W - 1, ay = 1 - 2 * cam.cy / H;
  const A = (far + near) / (far - near), B = -2 * far * near / (far - near);
  // rows: x = (2k/W)·r + ax·f, y = (2k/H)·u + ay·f, z = A·f (+B), w = f; with r = (1,0,0), u = (0,c,s), f = (0,s,−c)
  const rx = [2 * k / W, ax * s, -ax * c];
  const ry = [0, (2 * k / H) * c + ay * s, (2 * k / H) * s - ay * c];
  const rz = [0, A * s, -A * c];
  const rw = [0, s, -c];
  const dot = (r) => r[0] * P.x + r[1] * P.y + r[2] * P.z;
  out[0] = rx[0]; out[4] = rx[1]; out[8] = rx[2]; out[12] = -dot(rx);
  out[1] = ry[0]; out[5] = ry[1]; out[9] = ry[2]; out[13] = -dot(ry);
  out[2] = rz[0]; out[6] = rz[1]; out[10] = rz[2]; out[14] = -dot(rz) + B;
  out[3] = rw[0]; out[7] = rw[1]; out[11] = rw[2]; out[15] = -dot(rw);
  return out;
}

/** The same for points in the Unity battle frame. */
export function unityViewProj(cam, W, H, near, far, out = mat4()) {
  return mat4Mul(boardViewProj(cam, W, H, near, far, _vpb), U2B, out);
}
const _vpb = mat4();

/** Board heightfield triangles (tile tops + the walls of raised tiles) for the depth pre-pass. */
export function heightfield(heightAt, rows = 19, cols = 21, bias = 0.02) {
  const out = [];
  const h = (r, c) => (r < 0 || c < 0 || r >= rows || c >= cols ? 0 : Math.max(0, Number(heightAt(r, c)) || 0));
  const quad = (a, b, c, d) => out.push(...a, ...b, ...c, ...a, ...c, ...d);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const z = h(r, c) - bias;
    quad([c - 0.5, r - 0.5, z], [c + 0.5, r - 0.5, z], [c + 0.5, r + 0.5, z], [c - 0.5, r + 0.5, z]);
    // walls towards lower neighbours (front and sides: the camera looks from −y)
    for (const [dr, dc] of [[-1, 0], [0, -1], [0, 1], [1, 0]]) {
      const zn = h(r + dr, c + dc) - bias;
      if (zn >= z - 1e-3) continue;
      if (dr === -1) quad([c - 0.5, r - 0.5, zn], [c + 0.5, r - 0.5, zn], [c + 0.5, r - 0.5, z], [c - 0.5, r - 0.5, z]);
      else if (dr === 1) quad([c - 0.5, r + 0.5, zn], [c + 0.5, r + 0.5, zn], [c + 0.5, r + 0.5, z], [c - 0.5, r + 0.5, z]);
      else if (dc === -1) quad([c - 0.5, r - 0.5, zn], [c - 0.5, r + 0.5, zn], [c - 0.5, r + 0.5, z], [c - 0.5, r - 0.5, z]);
      else quad([c + 0.5, r - 0.5, zn], [c + 0.5, r + 0.5, zn], [c + 0.5, r + 0.5, z], [c + 0.5, r - 0.5, z]);
    }
  }
  return new Float32Array(out);
}

/**
 * Pixi's GL state is stale after raw GL calls: its program, VAO, texture and render-state caches are reset so its
 * systems rebind on their next use. Not `renderer.reset()`: that also rebinds the render target, which syncs Pixi's
 * global uniforms while our program is still bound (WebGL INVALID_OPERATION).
 */
export function resetPixi(renderer) {
  // ★ 2026-11-18：raw GL 画完之后要把我们自己改过的 GL 状态交还给 Pixi，
  //   否则下一帧 Pixi 的批次会带着被我们关掉的 SCISSOR/STENCIL 状态继续画。
  //   renderer.state.reset() 会恢复 Pixi 记录的状态；SCISSOR_TEST 不在 Pixi 的记录里，所以显式再关一次。
  try { renderer.gl?.disable(renderer.gl.SCISSOR_TEST); } catch { /* ignore */ }
  try { renderer.gl?.disable(renderer.gl.STENCIL_TEST); } catch { /* ignore */ }
  try { renderer.shader.reset(); } catch { /* ignore */ }
  try { renderer.batch.reset(); } catch { /* ignore */ }
  try { renderer.geometry.reset(); } catch { /* ignore */ }
  try { renderer.texture.reset(); } catch { /* ignore */ }
  try { renderer.state.reset(); } catch { /* ignore */ }
}

/** Draw order of two items: sorting layer, sorting order, render queue, then back to front (Unity's transparent sort). */
function byUnityOrder(a, b) {
  return (a.layer - b.layer) || (a.order - b.order) || (a.queue - b.queue) || (b.dist - a.dist) || (a.seq - b.seq);
}

export class OfficialFx {
  /**
   * @param {{ P: any, renderer: any, assets?: any, cam: () => any, heightAt?: (r: number, c: number) => number,
   *           fieldRect?: () => any, lib?: FxLibrary, tier?: string }} ctx
   */
  constructor(ctx) {
    this.ctx = ctx;
    this.P = ctx.P;
    this.renderer = ctx.renderer;
    this.lib = ctx.lib || new FxLibrary({ assets: ctx.assets });
    this.glr = null;
    this.unsupported = false;
    this.tier = TIERS.includes(ctx.tier) ? ctx.tier : 'off';
    this.effects = [];
    this.pending = [];
    this.time = 0;
    this.frameNo = 0;
    this.prepared = -1;
    this.depthDone = -1;
    this.fd = new FrameData();
    this.items = { ground: [], over: [] };
    this.unitBack = new Map(); // owner view → { container, items }: depth-sorted with that owner, not below high ground
    this.needDepth = false;
    this.particles = 0;
    this.dropped = 0;
    this.loops = 0;          // active looping effects (def.loops)
    this.enemyLoops = 0;     // of those, owned by an enemy view
    this.hfSig = null;
    this.paused = false;
    this.vpB = mat4(); this.vpU = mat4();
    this.camU = [0, 0, 0];
    this.seed = 1;
    this.warmQueue = [];       // { kind, mat } programs / { tex } textures to put on the GPU ahead of their first draw
    this.pool = new Map();     // compiled prefab → finished instances to reuse (this tier's)
    this.pooled = 0;
    const mk = (pass) => {
      const c = new this.P.Container();
      c._render = (renderer) => this.renderPass(pass, renderer);
      return c;
    };
    this.ground = mk('ground');
    this.over = mk('over');
  }

  /** Load the file list; resolves to `available`. */
  init() { return this.lib.init(); }

  get available() { return this.lib.available; }

  /** Effects are drawn: a tier is on, the files exist and the context is WebGL2. */
  get active() { return this.tier !== 'off' && !this.unsupported && this.lib.available; }

  get lite() { return this.tier === 'lite'; }

  /**
   * Whether a new **enemy looping** effect may start now: under MAX_ENEMY_LOOPS and below the particle budget.
   * Pending loads count too, so a burst of 80 spawns in one frame cannot all pass before the first update.
   */
  canSpawnEnemyLoop() {
    const cap = MAX_ENEMY_LOOPS[this.tier] || 64;
    if (this.enemyLoops >= cap) return false;
    if (this.particles >= (MAX_PARTICLES[this.tier] || 5000)) return false;
    let pending = 0;
    for (const h of this.pending) if (h.opts?.loop && isEnemyOwner(h.opts.owner)) pending++;
    return this.enemyLoops + pending < cap;
  }

  setTier(t) {
    const tier = TIERS.includes(t) ? t : 'off';
    if (tier === this.tier) return;
    const wasLite = this.tier === 'lite';
    this.tier = tier;
    if (tier === 'off') this.clear();
    else if (wasLite !== (tier === 'lite')) this.clear(); // the instances were built for the other tier
    if (wasLite !== (tier === 'lite')) this.pool.clear();
  }

  /**
   * Start an effect. place: { pos (Unity), yaw, pitch, mirror, groundZ }; opts: { loop?: boolean (keep pending until
   * it loads), important?: boolean, seed?: number, track?: fn, onFinish?: fn, data?: any, skip?: s to start it in,
   * owner?: the unit it plays on (PauseAnotherEffect pauses by it) }.
   * Returns a handle (its `effect` is null until the prefab is loaded) or null when off / absent / over the caps.
   */
  spawn(key, place, opts = {}) {
    if (!this.active || !key) return null;
    const k = String(key).toLowerCase();
    if (!this.lib.has(k)) return null;
    const lim = MAX_EFFECTS[this.tier] || 200;
    const important = !!opts.loop || !!opts.important;
    // [ASSUMED] Author loops never bypass tier budgets; pending plugin loads also count toward 128 instances.
    if (k.startsWith('plugin:') && (this.effects.length + this.pending.length >= Math.min(128, lim) || this.particles >= (MAX_PARTICLES[this.tier] || 5000))) { this.dropped++; return null; }
    // 敌方循环单独限流：MAX_EFFECTS 的“循环不占预算”只应保护少量光环，不该让 80+ 只敌人各带一套。
    // 首领的循环永远保留（数量少、且是玩家判断技能的关键视觉）。
    if (opts.loop && isEnemyOwner(opts.owner) && opts.owner?.isBoss !== true
      && !this.canSpawnEnemyLoop()) { this.dropped++; return null; }
    if (!important && (this.effects.length >= lim || this.particles >= (MAX_PARTICLES[this.tier] || 5000))) { this.dropped++; return null; }
    const handle = new FxHandle(this, k, place, opts);
    const def = this.lib.def(k);
    if (def) handle._start(def);
    else if (def === null && this.lib.defs.has(k)) return null; // known absent
    else {
      handle.t0 = this.time;
      this.pending.push(handle);
      this.lib.load(k).then((d) => {
        const i = this.pending.indexOf(handle);
        if (i < 0) return;
        this.pending.splice(i, 1);
        if (!d || handle.cancelled || !this.active) return;
        if (!important && this.time - handle.t0 > LATE_START) return;
        handle._start(d);
      }, () => {});
    }
    return handle;
  }

  _add(fx) {
    const lim = MAX_EFFECTS[this.tier] || 200;
    if (this.effects.length >= lim * 1.25) {
      // over the hard limit: the oldest one-shot goes
      const i = this.effects.findIndex((e) => !e.def.loops);
      if (i >= 0) this.effects.splice(i, 1)[0].kill();
    }
    this.effects.push(fx);
    // Count immediately: a burst of already-loaded enemy loops must hit the budget in the same frame,
    // not only after the next update recomputes it.
    if (fx.def.loops) {
      this.loops++;
      if (isEnemyOwner(fx.owner)) this.enemyLoops++;
    }
  }

  /** Advance every effect by dt battle seconds. */
  update(dt) {
    const d = dt > 0 ? Math.min(dt, 0.25) : 0;
    this.time += d;
    this.frameNo++;
    let w = 0, parts = 0, loops = 0, enemyLoops = 0;
    for (const fx of this.effects) {
      if (d > 0) fx.update(d);
      if (fx.done) { if (fx.handle) { fx.handle.effect = null; fx.handle.done = true; } this._recycle(fx); continue; }
      for (const s of fx.sys) if (s) parts += s.count;
      if (fx.def.loops) { loops++; if (isEnemyOwner(fx.owner)) enemyLoops++; }
      this.effects[w++] = fx;
    }
    this.effects.length = w;
    this.loops = loops;
    this.enemyLoops = enemyLoops;
    for (const [owner, bucket] of this.unitBack) {
      if (owner.root?.destroyed || !this.effects.some(fx => fx.owner === owner)) {
        if (!bucket.container.destroyed) bucket.container.destroy();
        this.unitBack.delete(owner);
      }
    }
    this.particles = parts;
    this._pauseOthers();
  }

  /**
   * PauseAnotherEffect (effect.js `def.pauses`, DESIGN §33.11): an effect playing on a unit (`owner`, FxWiring.playOn)
   * pauses that unit's effects of the keys it names once its `_preDelay` has passed, until it stops — the client's way to
   * show one variant of a stack (泥岩's and 鼠王's shield layers: the top layer's effect pauses the lower ones) or to put
   * a skill's range in place of a talent's aura (塑心 S3, 调香师 S2). A paused effect keeps running but is not drawn
   * [ASSUMED: the client's pause hides it; `_checkUpdate` 0 — check at the start only — is treated as 1].
   */
  _pauseOthers() {
    let pausers = null;
    for (const fx of this.effects) {
      fx.pausedBy = false;
      if (fx.def.pauses?.length && fx.owner != null && fx.state === 'play') (pausers || (pausers = [])).push(fx);
    }
    if (!pausers) return;
    for (const p of pausers) {
      for (const q of p.def.pauses) {
        if (p.time < q.delay) continue;
        for (const fx of this.effects) if (fx !== p && fx.owner === p.owner && fx.def.key === q.key) fx.pausedBy = true;
      }
    }
  }

  /**
   * Programs and textures of these prefabs go to the GPU ahead of their first draw, a few per frame (WARM_MS of each
   * frame's pass): a battle's effects compile at its start instead of hitching when each first plays.
   */
  warm(keys) {
    const seenP = new Set(this.warmQueue.map((w) => w.id));
    for (const key of keys) {
      const def = this.lib.def(key);
      if (!def) continue;
      const add = (kind, mi) => {
        if (mi == null) return;
        const mat = def.material(mi, this.lite);
        if (!mat) return;
        const id = `${kind}|${mat.key}`;
        if (!seenP.has(id)) { seenP.add(id); this.warmQueue.push({ id, kind, mat }); }
        for (const t of mat.textures) if (t.key && !seenP.has('t|' + t.key)) { seenP.add('t|' + t.key); this.warmQueue.push({ id: 't|' + t.key, tex: t.key, tries: 0 }); }
      };
      for (let i = 0; i < def.n; i++) {
        const r = def.psr[i];
        if (r && r.enabled && r.mode !== 'none') { add(r.mode === 'mesh' ? 'mesh' : 'quad', r.mats[0]); if (def.ps[i]?.trail) add('strip', r.mats[1]); }
        for (const x of [def.mesh[i]]) if (x) for (const mi of x.mats) add('mesh', mi);
        for (const x of [def.skinned[i], def.trail[i], def.line[i]]) if (x) for (const mi of x.mats) add('strip', mi);
      }
    }
  }

  _warmStep() {
    if (!this.warmQueue.length || !this.glr) return;
    const t0 = performance.now();
    while (this.warmQueue.length && performance.now() - t0 < WARM_MS) {
      const w = this.warmQueue.shift();
      if (w.kind) this.glr.program(w.kind, w.mat);
      else if (!this.glr.texture(w.tex, this.lite) && ++w.tries < 120) this.warmQueue.push(w); // its image still loads
    }
  }

  /** Keep a finished instance for the next play of its prefab (up to its `_preloadCnt`, POOL_MAX). */
  _recycle(fx) {
    if (fx.lite !== this.lite) return;
    let list = this.pool.get(fx.def);
    if (!list) { list = []; this.pool.set(fx.def, list); }
    const cap = Math.min(POOL_MAX, Math.max(2, Number((fx.def.pe || fx.def.proj || {})._preloadCnt) || 2));
    if (list.length < cap) { fx.handle = null; fx.track = null; fx.onFinish = null; list.push(fx); }
  }

  /** A pooled instance of a prefab, reset for another play (null when none is free). */
  _take(def, seed) {
    const list = this.pool.get(def);
    const fx = list && list.pop();
    if (!fx) return null;
    this.pooled++;
    return fx.reset(seed);
  }

  /** Stop persistent effects and late loads; existing one-shots finish on the presentation clock. */
  finish() {
    for (const h of this.pending) h.cancelled = true;
    this.pending.length = 0;
    for (const fx of this.effects) if (fx.handle?.opts.loop || fx.def.loops) fx.stop();
    this.timers = [];
  }

  /** Remove every effect (battle reset). */
  clear() {
    for (const fx of this.effects) fx.kill();
    this.effects.length = 0;
    for (const h of this.pending) h.cancelled = true;
    this.pending.length = 0;
    for (const bucket of this.unitBack.values()) if (!bucket.container.destroyed) bucket.container.destroy();
    this.unitBack.clear();
    this.loops = 0;
    this.enemyLoops = 0;
  }

  /** Raw-GL geometry already uses world coordinates; the container contributes only its owner's painter order. */
  _unitBackground(owner) {
    if (!owner?.root?.addChildAt || owner.root.destroyed) return null;
    let bucket = this.unitBack.get(owner);
    if (!bucket) {
      const container = new this.P.Container();
      bucket = { container, items: [] };
      container._render = renderer => this.renderPass('unitBack', renderer, bucket.items);
      owner.root.addChildAt(container, 0);
      this.unitBack.set(owner, bucket);
    }
    return bucket.items;
  }

  /** The board's heights for the ZTest materials' depth pre-pass (rebuilt when they change). */
  setGround(heightAt, sig) {
    if (sig !== undefined && sig === this.hfSig) return;
    this.hfSig = sig;
    this._hf = heightfield(heightAt);
    if (this.glr) this.glr.setHeightfield(this._hf);
  }

  /** Build and upload this frame's geometry, sorted per pass (once per frame, by the first pass drawn). */
  _prepare(renderer) {
    this.prepared = this.frameNo;
    const cam = this.ctx.cam();
    const W = renderer.screen.width, H = renderer.screen.height;
    boardViewProj(cam, W, H, 0.5, cam.dist + 60, this.vpB);
    mat4Mul(this.vpB, U2B, this.vpU);
    const P = cam.position();
    this.camU[0] = P.x - 10; this.camU[1] = P.y - 9; this.camU[2] = -P.z;
    const basis = cameraBasis(cam.tilt, this.camU, H, 2 * Math.atan(H / 2 / Math.max(1e-6, cam.scale * cam.dist)));
    const fd = this.fd;
    fd.reset();
    const g = this.items.ground, o = this.items.over;
    g.length = 0; o.length = 0;
    for (const bucket of this.unitBack.values()) bucket.items.length = 0;
    let seq = 0, depth = false;
    const sink = (e) => {
      e.seq = seq++;
      if (e.mat.state.zTest) depth = true;
      const layer = e.unitBack ? 'unitBack' : e.ground ? 'ground' : 'over';
      (e.unitBack ? this._unitBackground(e.effect.owner) || g : e.ground ? g : o).push(e);
      // ★ 2026-11-18：每个 entry 最终进了哪一层 —— ground 层画在**单位之下**，
      //   贴地的大面积技能特效一旦被判为 isFlatParticles&&nearGround 就会被地形/单位盖住。
      const key = e.effect?.def?.key;
      if (key) {
        const rec = (this._dbgLayer || (this._dbgLayer = new Map())).get(key) || { ground: 0, over: 0, unitBack: 0 };
        rec[layer]++;
        this._dbgLayer.set(key, rec);
      }
    };
    // ★ 2026-11-18（玩家：银灰 S3 / 遥 / 塔露拉的特效看不到）：
    //   取一次快照永远可能撞上「特效已经播完」（parts=0、gathered=0，能看到的与看不到的读数一模一样）。
    //   所以改在**每一帧**累计每个 key 的峰值：本帧 gather 收集了多少 entry、粒子峰值多少。
    //   只要某 key 的 peakEntries 曾经 > 0，它就进过绘制列表；一直是 0 才是渲染层的问题。
    this._dbgPeak = this._dbgPeak || new Map();
    for (const fx of this.effects) {
      const before = seq;
      fx.gather(basis, sink);
      const key = fx.def?.key;
      if (!key) continue;
      let parts = 0;
      for (const sy of fx.sys) if (sy && sy.count) parts += sy.count;
      const e = seq - before;
      const rec = this._dbgPeak.get(key) || { frames: 0, peakEntries: 0, peakParts: 0, zero: 0 };
      rec.frames++;
      if (e > rec.peakEntries) rec.peakEntries = e;
      if (parts > rec.peakParts) rec.peakParts = parts;
      if (e === 0 && parts > 0) rec.zero++;
      this._dbgPeak.set(key, rec);
    }
    const lists = [g, ...[...this.unitBack.values()].map(bucket => bucket.items), o];
    for (const list of lists) list.sort(byUnityOrder);
    // geometry in draw order: neighbours of one material and kind become one draw (their ranges are contiguous)
    const frameNo = this.frameNo;
    for (const list of lists) {
      let w = 0, prev = null;
      for (const e of list) {
        const r = e.effect.build(e, basis, fd, frameNo);
        if (!r || !r.count) continue;
        e.kind = r.kind; e.first = r.first; e.count = r.count;
        if (prev && prev.mat === e.mat && prev.kind === e.kind && !prev.ov && !e.ov && prev.meshKey === e.meshKey && prev.submesh === e.submesh
          && prev.first + prev.count === e.first) { prev.count += e.count; continue; }
        list[w++] = e;
        prev = e;
      }
      list.length = w;
    }
    this.needDepth = depth;
    this.glr.upload(fd);
  }

  /** Draw one pass from inside Pixi's render (see the header). */
  renderPass(pass, renderer, selectedItems = null) {
    // ★ 2026-11-18：诊断每层实际画了多少次、多少件 —— 若 ground 层一直有 draw 而画面看不到，
    //   就是「画在单位之下被盖住」。这里的计数与 fxPeaks 的分层计数配套使用。
    this._dbgPass = this._dbgPass || {};
    const pk = pass === 'unitBack' ? 'unitBack' : pass;
    this._dbgPass[pk] = (this._dbgPass[pk] || 0) + 1;
    if (!this.active || (!this.effects.length && !this.warmQueue.length)) return;
    const gl = renderer.gl;
    // a lost context draws nothing (a phone's screen off): its objects are dropped when Pixi restores it (contextLost)
    if (gl && typeof gl.isContextLost === 'function' && gl.isContextLost()) return;
    if (!this.glr) {
      if (!gl || renderer.context?.webGLVersion !== 2) { this.unsupported = true; return; }
      try {
        this.glr = new FxGL(gl, this.lib);
        if (this._hf) this.glr.setHeightfield(this._hf);
      } catch (err) { console.warn('[fx] renderer unavailable', err); this.unsupported = true; return; }
    }
    renderer.batch.flush();
    try {
      if (pass === 'ground' || this.prepared !== this.frameNo) this._warmStep();
      if (this.prepared !== this.frameNo) this._prepare(renderer);
      const items = selectedItems || this.items[pass];
      if (this.needDepth && this.depthDone !== this.frameNo) { this.glr.depthPrepass(this.vpB); this.depthDone = this.frameNo; }
      if (items.length) {
        this._dbgDrawn = this._dbgDrawn || {};
        this._dbgDrawn[pk] = (this._dbgDrawn[pk] || 0) + items.length;
        this.glr.draw(items, { vp: this.vpU, cam: this.camU, time: this.time, half: this.lite, pass: this.frameNo * 3 + (pass === 'over' ? 2 : pass === 'unitBack' ? 1 : 0) });
      }
    } catch (err) {
      // ★ 2026-11-18（玩家：官方特效全都看不到，只有我们的程序化泡泡能看见）：
      //   这里以前只 console.error 一次就永久静默 —— 而 _prepare() 的第一行已经把 prepared 设成本帧，
      //   抛错后每帧都跳过 _prepare，items 永远是空的，整个官方特效层就此死掉。
      //   现在：把错误记进诊断、并把 prepared 复位让它下一帧重试，同时每次都记计数。
      this._renderErr = String(err && err.stack || err);
      this._renderErrCount = (this._renderErrCount || 0) + 1;
      this.prepared = -1;
      if (!this._warned) { this._warned = true; console.error('[fx] render failed', err); }
    } finally {
      resetPixi(renderer);
    }
  }

  stats() {
    let systems = 0;
    for (const fx of this.effects) for (const s of fx.sys) if (s && s.count) systems++;
    return {
      tier: this.tier, available: this.available, effects: this.effects.length, pending: this.pending.length, particles: this.particles, reused: this.pooled,
      systems, dropped: this.dropped, draws: this.glr ? this.glr.stats.draws : 0, programs: this.glr ? this.glr.stats.programs : 0,
      textures: this.glr ? this.glr.stats.textures : 0, texMB: this.glr ? Math.round(this.glr.stats.texBytes / 1048576) : 0,
      // ★ 2026-11-18：被静默跳过的绘制，以及 program 编译失败的原因 —— 这些才是「特效在跑、画面却没有」的出口。
      skipNoProg: this.glr ? this.glr.stats.skipNoProg : 0,
      skipNoTex: this.glr ? this.glr.stats.skipNoTex : 0,
      skipNoMesh: this.glr ? this.glr.stats.skipNoMesh : 0,
      progFail: this.glr ? this.glr.stats.progFail : 0,
      failLog: this.glr ? this.glr.stats.failLog : [],
    };
  }

  /**
   * ★ 2026-11-18（玩家：银灰 S3 / 遥 / 塔露拉的特效「看不到」，但 effects/systems/particles 都有值）：
   * json_effect.js 的 gather() 有四个**静默早退** —— state === 'done'、ctime < 0（还没到播放时刻）、
   * hidden、pausedBy（被 PauseAnotherEffect 暂停）。任何一个成立，特效就在跑、却不画。
   * 这里把每个 fx 的这四项、活跃粒子数、以及 gather() 实际会收集到的 entry 数量报出来，
   * 一眼就能看出是哪一个条件把它吞了。仅供控制台诊断（__SP_FX_DEBUG__()）。
   */
  /** Per-key peaks accumulated every frame (see _prepare): the timing-proof version of fxDetail. */
  fxPeaks() {
    const out = {};
    for (const [k, r] of this._dbgPeak || []) out[k] = { ...r, ...((this._dbgLayer || new Map()).get(k) || {}) };
    return out;
  }

  /** Render-pass counters: how often each layer ran and how many items it drew this battle. */
  fxPasses() {
    return {
      passes: { ...(this._dbgPass || {}) },
      drawn: { ...(this._dbgDrawn || {}) },
      // gl.js 里所有「静默跳过绘制」的出口：program 失败 / 贴图没就绪 / 网格缺失
      skip: this.glr ? { noProg: this.glr.stats.skipNoProg, noTex: this.glr.stats.skipNoTex, noMesh: this.glr.stats.skipNoMesh, missingTex: this.glr.stats.missingTex, texFail: this.lib.texFail || 0, texFailKeys: this.lib.texFailKeys || [] } : null,
      progFail: this.glr ? this.glr.stats.progFail : 0,
      failLog: this.glr ? this.glr.stats.failLog : [],
      // ★ 2026-11-18：按 key 的累计绘制量 —— 时机无关，打完一局任何时候读都有效。
      drawnByKey: this.glr ? this.glr.stats.drawnByKey : {},
      lastSpawn: this.glr ? this.glr.stats.lastSpawn : {},
      glQuads: this.glr ? this.glr.stats.quads : 0,
      glTris: this.glr ? this.glr.stats.tris : 0,
      // ★ 2026-11-18：渲染层抛错的原文与次数 —— 以前它只 console.error 一次就永久静默。
      // probe: 一次性前后像素对比结果（__SP_FX_DEBUG__().probe() 置位后的下一帧）
      probe: this.glr ? this.glr.stats.probe || null : null,
      err: this._renderErr || null,
      errCount: this._renderErrCount || 0,
    };
  }

  fxDetail() {
    const out = [];
    for (const fx of this.effects) {
      let parts = 0, hier = 0;
      for (const s of fx.sys) if (s && s.count) parts += s.count;
      for (let i = 0; i < (fx.def?.n || 0); i++) if (fx.hier?.[i]) hier++;
      // gather 实际收多少（一次只读遍历，不改状态）
      let gathered = 0;
      try {
        fx.gather({ pos: [0, 0, 0] }, () => { gathered++; });
      } catch { gathered = -1; }
      out.push({
        key: fx.def?.key ?? null,
        state: fx.state, ctime: fx.ctime, hidden: !!fx.hidden, pausedBy: !!fx.pausedBy,
        parts, hier, gathered,
        n: fx.def?.n ?? 0,
        lite: !!fx.lite,
        zTest: undefined,
        ownerId: fx.owner?.id ?? fx.owner?.info?.id ?? null,
      });
      if (out.length >= 40) break;
    }
    return out;
  }

  /** Per-frame counters reset (draw counts are per frame). */
  frameStats() { if (this.glr) { this.glr.stats.draws = 0; this.glr.stats.tris = 0; } }

  /**
   * The GL context was lost / restored: drop GPU objects (rebuilt lazily). Called by render/app.js from Pixi's
   * contextChange runner: the programs, buffers, VAOs and textures of FxGL belong to the lost context, and drawing with
   * them after a restore bound stale vertex arrays over whatever texture Pixi had bound — sprites of the operators'
   * atlases smeared over the field (the owner's report of 2026-11-29, after the phone's screen went off).
   */
  contextLost() {
    this.glr = null;
    this.lib.dropImages();
  }

  destroy() {
    this.clear();
    try { this.glr?.destroy(); } catch { /* the context may be gone */ }
    this.glr = null;
    this.ground.destroy();
    this.over.destroy();
  }
}

/** A started (or pending) effect, as the wiring keeps it. */
export class FxHandle {
  constructor(sys, key, place, opts) {
    this.sys = sys;
    this.key = key;
    this.placeArgs = place || {};
    // 统一缩放：playOn/spawn 的 opts.scale 折进 placeArgs，Effect.place 会读取（塔露拉车道拖尾用）。
    if (opts && typeof opts.scale === 'number' && opts.scale > 0 && opts.scale !== 1) {
      this.placeArgs = { ...this.placeArgs, scale: opts.scale };
    }
    this.opts = opts;
    this.effect = null;
    this.cancelled = false;
    this.done = false;
    this.t0 = 0;
  }

  _start(def) {
    const s = this.sys;
    const seed = this.opts.seed ?? ((s.seed = (s.seed * 1103515245 + 12345) >>> 0) || 1);
    const fx = s._take(def, seed) || new Effect(def, { lite: s.lite, lib: s.lib, seed });
    fx.place(this.placeArgs);
    fx.track = this.opts.track || null;
    fx.owner = this.opts.owner ?? null;
    fx.handle = this;
    // a one-shot nobody stops is capped: its authored duration (plus its linger), else ONE_SHOT_TTL; a looping prefab
    // nobody owns (the wiring stops it at its end event) ends after LOOP_TTL at the latest
    // ★ 2026-11-18（玩家截图：银灰 S3 的地面范围把半个战场糊成一片蓝白）：
    //   important 以前同时免掉了 LATE_START 与这里 —— 于是一个 **循环** prefab（range_01 的 isLoop=true）
    //   被 one-shot 播却永远不会 done：每攻击一次就永久多一份，几击之后整片战场被叠加成一大片。
    //   现在 important 只绕过 LATE_START（spawn 里那一处），不再免于寿命上限。
    if (!this.opts.loop) {
      const d = Number(def.stats?.duration);
      // 循环 prefab 被 one-shot 播（银灰 S3 的地面贴花就是这种）：用更短的 ONE_SHOT_TTL，
      // 否则 8 秒的上限会让它同时叠 4~8 份，整片战场被糊住。
      fx.ttl = def.isLoop ? (this.opts.important ? ONE_SHOT_TTL : LOOP_TTL) : Number.isFinite(d) && d > 0 ? Math.min(ONE_SHOT_TTL * 2, d + def.delayToPlay + 0.5) : ONE_SHOT_TTL;
    }
    fx.data = this.opts.data ?? null;
    if (this.opts.onFinish) fx.onFinish = this.opts.onFinish;
    // a chained effect of the prefab itself (OnPlayEmitter) starts with the same placement and owner; a looping one
    // stops with it (OnFinishEmitter's start where it finished)
    this.children = [];
    const own = { track: this.opts.track, data: this.opts.data, loop: this.opts.loop, important: this.opts.important, owner: this.opts.owner };
    for (const e of def.onPlay) for (const k of e.keys) if (k !== def.key) { const c = s.spawn(k, this.placeArgs, own); if (c) this.children.push(c); }
    const prev = fx.onFinish;
    fx.onFinish = (f) => {
      prev?.(f);
      this._stopChildren();
      for (const k of def.onFinish) if (k !== def.key) s.spawn(k, { pos: f.anchor.slice(), yaw: f.yaw, mirror: f.mirror, groundZ: f.groundZ }, { track: this.opts.track, owner: this.opts.owner });
    };
    this.effect = fx;
    // started late (a cast whose wind-up began past the clip's start): advanced to where it would be
    if (this.opts.skip > 0) fx.update(Math.min(1, this.opts.skip));
    if (this.stopped) fx.stop(this.stopped);
    s._add(fx);
    return fx;
  }

  place(o) { Object.assign(this.placeArgs, o); this.effect?.place(o); return this; }

  stop(o = {}) { this.stopped = o; this.cancelled = !this.effect; this.effect?.stop(o); this._stopChildren(); }

  kill() { this.cancelled = true; this.effect?.kill(); for (const c of this.children || []) c.kill(); }

  /** The looping chained effects end with this one (a one-shot child plays out). */
  _stopChildren() {
    for (const c of this.children || []) if (this.sys.lib.def(c.key)?.isLoop) c.stop();
  }

  get alive() { return !this.cancelled && !this.done && (!this.effect || !this.effect.done); }
}
