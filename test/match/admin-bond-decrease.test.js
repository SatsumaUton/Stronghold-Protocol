// test/match/admin-bond-decrease.test.js —— 管理员工具「盟约层数只能增加不能减少」（2026-12-10 玩家/维护者报告）。
//
// 两层原因都钉在这里：
//   1) 服务端 `_testBond` 以前对 `want < cur` 直接 BAD_TARGET（addLayers 只会加层）；
//   2) 管理面板 `argsForRow` 以前只在 `Number(bondLayers) > 0` 时发绝对值，于是输入「0」既不按
//      0 设置、又被当成空输入 → 反而加了一层；填一个比当前低的数则被服务端拒绝。
//
// 现在：输入框非空 = 绝对值（0 清空、低于当前即减少），留空才是「加一层」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseTestArgs } from '../../shared/testMode.js';
import { makeMatch } from './harness.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SRC = readFileSync(join(ROOT, 'server/match/match/testCommands.js'), 'utf8');
const UI = readFileSync(join(ROOT, 'public/js/ui/adminTools.js'), 'utf8');

const pickBond = (m) => m.gd.bondIds.find((id) => {
  const b = m.gd.bond(id);
  return b && !m.gd.modeInactiveBonds.has(id) && !(m.gd.regulationLayers && b.noStack);
});

test('解析层：层数 0 与更低的绝对值都能过；负数/非整数照旧拒绝', () => {
  assert.ok(parseTestArgs('bond', { id: 'x', layers: 0 }).args, '0 要能过解析层（清空）');
  assert.ok(parseTestArgs('bond', { id: 'x', layers: 2 }).args);
  for (const layers of [-1, 1.5, '2']) {
    assert.equal(parseTestArgs('bond', { id: 'x', layers }).error, 'BAD_TARGET', String(layers));
  }
});

test('服务端 _testBond 有下调分支，且不再返回 layers 拒绝', () => {
  const body = SRC.slice(SRC.indexOf('_testBond(ps, id, layers, count)'));
  const head = body.slice(0, 1800);
  assert.match(head, /if \(want < cur\)/, '要有下调分支');
  assert.match(head, /ps\.layers\[id\] = want/, '下调直接写层数（不经过只加层的 addLayers）');
  assert.match(head, /delete ps\.layers\[id\]/, '0 层要清掉键');
  assert.match(head, /ps\.recompute\(\)/, '写完后重算盟约/视图');
  assert.doesNotMatch(head, /return fail\(ERR\.BAD_TARGET, 'layers'\)/, '不能再拒绝减少');
});

test('管理面板：输入非空就发绝对值（0 也发），不再用 > 0 判断', () => {
  const block = UI.slice(UI.indexOf('const argsForRow'));
  const head = block.slice(0, 700);
  assert.match(head, /String\(bondLayers\)\.trim\(\) !== ''/, '非空（含 0）都按绝对值发');
  assert.doesNotMatch(head, /Number\(bondLayers\) > 0/, '旧的 >0 判断会把 0 当成「加一层」');
  assert.match(head, /layers: Number\(bondLayers\)/, '发绝对层数');
});

test('管理面板：盟约列表显示目标当前层数（减层不再盲填）', () => {
  assert.match(UI, /const bondLayersNow = \(bondId\)/, '要有当前层数读取');
  assert.match(UI, /tab === 'bond'[\s\S]{0,260}bondLayersNow\(key\)/, '盟约行要显示当前层数');
});

test('真实对局：座位管理员把自己 7 层下调到 2，再清空为 0，视图跟着变', (t) => {
  const h = makeMatch({ mode: 'coop', humans: 1, bots: 0, seed: 7, fake: true });
  t.after(() => h.m.dispose());
  h.start(); h.toPrep(1);
  const me = h.ps('p_0');
  me.admin = true;
  const id = pickBond(h.m);

  const up = h.m.applyTestCommand(me, { cmd: 'bond', args: { id, layers: 7 } });
  assert.equal(up.error, undefined, `加层必须成功（${up.error || ''} ${up.detail || ''}）`);
  assert.equal(me.layers[id], 7);

  const down = h.m.applyTestCommand(me, { cmd: 'bond', args: { id, layers: 2 } });
  assert.equal(down.error, undefined, `降层必须成功（${down.error || ''} ${down.detail || ''}）`);
  assert.equal(me.layers[id], 2, '绝对层数直接写到 2');
  assert.equal(me.privateView().bonds.find((b) => b.bondId === id)?.layers, 2, '自己的盟约栏立即显示 2');

  const clear = h.m.applyTestCommand(me, { cmd: 'bond', args: { id, layers: 0 } });
  assert.equal(clear.error, undefined, `清空必须成功（${clear.error || ''} ${clear.detail || ''}）`);
  assert.equal(me.layers[id] || 0, 0, '0 层即清空');
  assert.equal(me.privateView().bonds.find((b) => b.bondId === id)?.layers ?? 0, 0, '视图回到 0/不出现在列表');
});

test('真实对局：观战管理员把别人从 9 层调到 3（targetId 继续生效）', (t) => {
  const h = makeMatch({ mode: 'coop', humans: 2, bots: 0, seed: 7, fake: true, spectators: ['spec_0'] });
  t.after(() => h.m.dispose());
  h.start(); h.toPrep(1);
  const target = h.ps('p_0');
  const spec = h.m.spectators.get('spec_0');
  spec.admin = true;
  const id = pickBond(h.m);

  const up = h.m.applyTestCommand(spec, { cmd: 'bond', args: { id, layers: 9, targetId: target.playerId } });
  assert.equal(up.error, undefined, `观战管理员加层必须成功（${up.error || ''} ${up.detail || ''}）`);
  assert.equal(target.layers[id], 9);

  const down = h.m.applyTestCommand(spec, { cmd: 'bond', args: { id, layers: 3, targetId: target.playerId } });
  assert.equal(down.error, undefined, `观战管理员降层必须成功（${down.error || ''} ${down.detail || ''}）`);
  assert.equal(target.layers[id], 3);
});
