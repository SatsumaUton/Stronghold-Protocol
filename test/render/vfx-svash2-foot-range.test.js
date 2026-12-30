// test/render/vfx-svash2-foot-range.test.js —— 凛御银灰 S3 开启后脚下的范围框（svash2_skill_03_range_01）。
//
// 现场（2026-12-26，玩家：S3 开启后干员脚下的范围特效没了）：
//   这个特效在官方包里挂在 projectile_chr_svash2_s3 的
//   `Svash2ProjectileEffectBehaviour._effectsAlignToTargetDirection` 上，语义是**施法者脚下、按朝向对齐**的
//   技能范围，不是投射物到达目标时在目标脚下播的 onReached。
//   旧版索引曾手工把它塞进 skill.uses 的 role=range；索引重新生成后那一行丢了（projectile.onReached 也没有），
//   于是 plan.range 为空、脚下范围框完全不播。现在 skillPlan 直接从 behaviours 补回 owner 的 range 行
//   （hold=skill，跟施法者、随皮肤/朝向换变体），并且 wiring._arrive 不再把同一个 key 当 onReached 播到目标脚下。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SP = process.env.SP_ROOT || join(ROOT, '..');
const IDX_PATH = [join(SP, 'shared/assets/local/fx/index.json'), join(ROOT, 'public/assets/local/fx/index.json')]
  .find((p) => existsSync(p));

test('静读：skillPlan 读取投射物的 owner range，wiring 不再把它当 onReached 播到目标', () => {
  const skills = readFileSync(join(ROOT, 'public/js/render/vfx/skills.js'), 'utf8');
  assert.match(skills, /export function projectileOwnRangeKeys\(proj\)/, '要有 behaviours 读取');
  assert.match(skills, /export function alignRangeUses\(idx, skill\)/, '要有 owner range 行生成');
  assert.match(skills, /const aligned = alignRangeUses\(idx, skill\)/, 'skillPlan 必须把 aligned 并进 uses');
  assert.match(skills, /\.\.\.uses, \.\.\.attach, \.\.\.aligned/, 'aligned 行要交给 planUses');
  const wiring = readFileSync(join(ROOT, 'public/js/render/vfx/wiring.js'), 'utf8');
  assert.match(wiring, /projectileOwnRangeKeys/, 'wiring 要识别 owner range');
  assert.match(wiring, /if \(ownRange\.has\(lc\(k\)\)\) continue;/, '同一个 key 不能又在目标脚下 onReached 播一次');
});

test('凛御银灰 S3：范围框是 owner 的 range 行（持续整个技能、地面摆放）', { skip: IDX_PATH ? false : '本机没有 fx index' }, async () => {
  const IDX = JSON.parse(readFileSync(IDX_PATH, 'utf8'));
  const GD = JSON.parse(readFileSync(join(ROOT, 'data/versions/act3autochess-v3_1/chess.json'), 'utf8'));
  const rec = Object.values(GD).find((c) => c && c.charId === 'char_1045_svash2') || {};
  const { planFor, planKeys, projectileOwnRangeKeys } = await import(pathToFileURL(join(ROOT, 'public/js/render/vfx/skills.js')).href);
  const r = planFor(IDX, { info: { id: 'x', charId: 'char_1045_svash2', skillIndex: 2 }, rec, unitKey: 'char_1045_svash2' });
  const range = r.plan.range.find((e) => e.key === 'svash2_skill_03_range_01');
  assert.ok(range, '★ S3 的范围框必须在 plan.range');
  assert.equal(range.at, 'owner');
  assert.equal(range.hold, 'skill', '技能期间持续（不是 0.6 秒就停）');
  assert.equal(range.loop, true);
  assert.equal(range.point, 'GROUND_CENTER_WITH_ZERO_HEIGHT', '铺在施法者脚下的地面');
  assert.ok(planKeys(r.plan, IDX.projectiles).includes('svash2_skill_03_range_01'), '要进预加载 key');
  assert.ok(!r.plan.attacks.some((a) => [...a.cast, ...a.range].some((e) => e.key === 'svash2_skill_03_range_01')),
    '不能又作为攻击 cast/range 每击重播');
  const proj = IDX.projectiles.projectile_chr_svash2_s3;
  assert.ok(projectileOwnRangeKeys(proj).has('svash2_skill_03_range_01'));
});
