// test/match/admin-bounty-count.test.js —— 悬赏指令的字段名与数量（2026-11-18 维护者报告）。
//
// 报告：「管理员工具中悬赏功能下面的敌对目标生成时提示指令参数不对」+「是不是漏了可以输入数量的输入框」。
//
// 第一次修复只改了 `_applyTest` / `_testBounty`（认 `enemyKey ?? id` 与 count），
// **漏掉了 `shared/testMode.js` 的严格解析层**：它当时只放行 `enemyKey`，
// 面板实际发的 `id` 被判成未知字段 → BAD_MSG（「指令参数不对」）。
// 2026-12-08 维护者再次报告：观战管理员点悬赏，以及坐在座位上的管理员改自己，都会这样 ——
// 说明和「改谁」无关，纯粹是参数形状被解析层拒了。
//
// 这里同时钉住三层：
//   1) 源码：_applyTest / _testBounty 认两种字段名与 count；
//   2) 解析层：面板那一整套 `{ id, enemyKey, count }`（+ targetId）能过 parseTestArgs；
//   3) 真实对局：观战管理员改别人、座位管理员改自己都能真的发出悬赏卡。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseTestArgs } from '../../shared/testMode.js';
import { makeMatch } from './harness.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SRC = readFileSync(join(ROOT, 'server/match/match/testCommands.js'), 'utf8');

test('bounty 分支同时认 enemyKey 与 id（面板发的是 id）', () => {
  const line = SRC.split('\n').find((l) => l.includes("case 'bounty'"));
  assert.ok(line, 'bounty 分支要在 _applyTest 里');
  assert.match(line, /args\.enemyKey/, '要认 enemyKey（旧客户端）');
  assert.match(line, /args\.id/, '要认 id（管理面板实际发的）');
});

test('bounty 把 count 传进 _testBounty', () => {
  const line = SRC.split('\n').find((l) => l.includes("case 'bounty'"));
  assert.match(line, /args\.count/, 'count 要传给处理器（数量输入框）');
});

test('_testBounty 的 count 有缺省与上限', () => {
  const body = SRC.slice(SRC.indexOf('_testBounty(ps, enemyKey, count)'));
  // 窗口放宽：前面有一段解释性注释
  const head = body.slice(0, 1200);
  assert.match(head, /Number\.isInteger\(count\)/, '要校验 count 是整数');
  assert.match(head, /Math\.min\(count, 99\)/, '上限 99');
  assert.match(head, /: 1;/, '缺省 1');
});

test('面板的悬赏数量输入框存在且缺省 1', () => {
  const ui = readFileSync(join(ROOT, 'public/js/ui/adminTools.js'), 'utf8');
  assert.match(ui, /data-testid="bounty-count"/, '要有数量输入框（与 bond-layers 同一写法）');
  assert.match(ui, /bountyCount/, '要有 bountyCount 状态');
  assert.match(ui, /默认 1/, '占位说缺省 1');
});

test('面板发悬赏时带上 count 与 enemyKey', () => {
  const ui = readFileSync(join(ROOT, 'public/js/ui/adminTools.js'), 'utf8');
  const block = ui.slice(ui.indexOf('const argsForRow'));
  assert.match(block.slice(0, 500), /tabId === 'bounty'/, 'argsForRow 要单独处理悬赏');
  assert.match(block.slice(0, 500), /enemyKey: key/, '同时发 enemyKey');
  assert.match(block.slice(0, 500), /count:/, '发 count');
});

test('解析层放行面板整套参数（id + enemyKey + count [+ targetId]）', () => {
  // 维护者 2026-12-08：「检查填的数值或 ID」的提示就来自这里 —— 以前 id 是未知字段。
  for (const args of [
    { id: 'e1', enemyKey: 'e1' },
    { id: 'e1', enemyKey: 'e1', count: 3 },
    { id: 'e1', enemyKey: 'e1', count: 3, targetId: 'p_0' },
  ]) {
    assert.ok(parseTestArgs('bounty', args).args, `要能过解析层：${JSON.stringify(args)}`);
  }
  assert.equal(parseTestArgs('bounty', { count: 3 }).error, 'BAD_TARGET');
  assert.equal(parseTestArgs('bounty', { enemyKey: 'e1', count: 100 }).error, 'BAD_TARGET');
});

test('真实对局：观战管理员对别人发悬赏（面板原样参数）', (t) => {
  const h = makeMatch({ mode: 'coop', humans: 2, bots: 0, seed: 7, fake: true, spectators: ['spec_0'] });
  t.after(() => h.m.dispose());
  h.start(); h.toPrep(1);
  const spec = h.m.spectators.get('spec_0');
  spec.admin = true;
  const key = Object.keys(h.m.gd.raw.enemies).find((k) => h.m.gd.enemy(k) && !h.m.gd.inactiveEnemies.has(k));
  assert.ok(key, '要有一个可用的敌人 key');

  const r = h.m.applyTestCommand(spec, { cmd: 'bounty', args: { id: key, enemyKey: key, count: 2, targetId: 'p_0' } });
  assert.equal(r.error, undefined, `观战管理员发悬赏必须成功（得到 ${r.error || ''} ${r.detail || ''}）`);
  assert.equal(h.ps('p_0').bounties.length, 2, '两张卡落到目标玩家');
  assert.equal(h.ps('p_1').bounties.length, 0, '不能落到别人');

  const self = h.m.applyTestCommand(spec, { cmd: 'bounty', args: { enemyKey: key, targetId: 'spec_0' } });
  assert.equal(self.error, 'BAD_TARGET', '观战管理员不能改自己（target_self）');
});

test('真实对局：座位上的管理员改自己发悬赏（不带 targetId）', (t) => {
  const h = makeMatch({ mode: 'coop', humans: 1, bots: 0, seed: 7, fake: true });
  t.after(() => h.m.dispose());
  h.start(); h.toPrep(1);
  const me = h.ps('p_0');
  me.admin = true;
  const key = Object.keys(h.m.gd.raw.enemies).find((k) => h.m.gd.enemy(k) && !h.m.gd.inactiveEnemies.has(k));

  const r = h.m.applyTestCommand(me, { cmd: 'bounty', args: { id: key, enemyKey: key } });
  assert.equal(r.error, undefined, `管理员改自己发悬赏必须成功（得到 ${r.error || ''} ${r.detail || ''}）`);
  assert.equal(me.bounties.length, 1, '缺省 1 张');
});

test('真实对局：悬赏实际出怪数量与设置的数量一致（覆盖原有悬赏，不累加）', (t) => {
  const h = makeMatch({ mode: 'coop', humans: 1, bots: 0, seed: 7, fake: true });
  t.after(() => h.m.dispose());
  h.start(); h.toPrep(1);
  const m = h.m;
  const me = h.ps('p_0');
  me.admin = true;
  const key = Object.keys(m.gd.raw.enemies).find((k) => m.gd.enemy(k) && !m.gd.inactiveEnemies.has(k));
  const spawnedBounty = () => m.nextEnemiesFor(me)
    .filter((e) => e.source === 'bounty')
    .reduce((n, e) => n + (e.count || 0), 0);

  // 本局已有悬赏（例如悬赏决策 / 深潜自然悬赏 / 之前点过一次）：设置新数量后必须只按新数量出怪
  m.addBounty(me, { enemyKey: key, name: key, coin: 0, payout: 'kill', count: 4, rounds: 1 });
  assert.equal(spawnedBounty(), 4, '原有悬赏 4 只');

  let r = m.applyTestCommand(me, { cmd: 'bounty', args: { id: key, enemyKey: key, count: 3 } });
  assert.equal(r.error, undefined, '设置数量 3 成功');
  assert.equal(me.bounties.length, 3, '旧悬赏被替换为 3 张卡');
  assert.equal(spawnedBounty(), 3, '实际预告的悬赏出怪数 = 3');

  r = m.applyTestCommand(me, { cmd: 'bounty', args: { id: key, enemyKey: key, count: 5 } });
  assert.equal(r.error, undefined, '再次设置数量 5 成功');
  assert.equal(me.bounties.length, 5, '不累加，仍是 5 张卡');
  assert.equal(spawnedBounty(), 5, '实际出怪数跟着变成 5');
});
