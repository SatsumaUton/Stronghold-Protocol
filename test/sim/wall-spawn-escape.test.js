// test/sim/wall-spawn-escape.test.js —— 出生在墙格上的敌人，必须走到**本段真正的终点**，不能「挪一格就消失」
// （维护者 2026-12-01：「规程也会出现敌对目标从红门刷新以后站在原地没动的情况，之后就消失了，
//   导致玩家打不到只能等待时间结束扣血」）。
//
// 根因：`planLeg` 的「脚下是墙」分支（出生压墙 / 被推挤 / 潮汐变深海）只把**最近的可走格**当成
//   唯一航点就收工。敌人走到那一格后 `R.ptIdx >= R.pts.length` 成立，`advanceRoute` 判定
//   「这一段走完了」—— 而绝大多数出兵路线的最后一段是 `final`，于是直接按**到达终点**处理：
//   漏怪、消失、玩家打不到（也拿不到击杀），只能等时间结束扣血。
//
// 数据侧的证据（act3autochess@V3_1 的 6 张图 + 全部 5 个版本都同样存在）：
//   `act3autochess_h08_01` 的 route#7 / #8 起点是 [3,12] / [3,8]，在 m02/m03/m05/m06/m09/m12
//   六张图上都是墙格（`tile_forbidden`，groundPassable=false），而这两条路线正是
//   两个领袖分体（enemy_9014_acstma / enemy_9015_acstmb）唯一的出兵路线。
//   实测修复前：出生后走 0.5–1 格，第 2–3 秒「消失」。
//
// 修法：脱困航点走完之后**就地重规划**到本段终点（`R.replanAfterPts`），而不是当成到达。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { makeBattle } from '../helpers/battleHarness.js';
import { DataSource, getDefaultSource, normalizeRoute, spawnsFromTemplate } from '../../server/sim/simdata.js';

const VDIR = new URL('../../data/versions/act3autochess-v3_1/', import.meta.url);
const readJson = (name) => JSON.parse(readFileSync(new URL(name, VDIR), 'utf8'));
const WAVES = readJson('waves.json');
const STAGES = readJson('stages.json');
/** 规程（V3_1）的数据源 —— 线上默认版本。 */
const DATA = new DataSource({ stages: STAGES, waves: WAVES, enemies: {}, chess: {}, tokens: {} }, getDefaultSource());

/** `h08_01` 的 route#7：起点 [3,12] 在多数图上都是墙格。 */
function wallRoute(i = 7) {
  return normalizeRoute(WAVES.act3autochess_h08_01.routes[i]);
}

/** 让一只敌人沿 `route` 从出生点跑到结束；返回它的轨迹摘要。 */
function runOne(stageId, route, seconds = 60, kind = 'hidden') {
  const h = makeBattle({ stage: STAGES[stageId], kind, routes: [route], enemies: [], timeLimit: seconds, autoFinish: false, data: DATA });
  const e = h.b.spawnEnemy('enemy_1001_slime', { routeIndex: 0 });
  assert.ok(e, '应当能生成敌人');
  const start = [e.x, e.y];
  let travelled = 0, leakedAt = null;
  let last = [e.x, e.y];
  for (let i = 0; i < seconds; i++) {
    try { h.run(1); } catch { break; }
    if (!e.alive) { leakedAt = i + 1; break; }
    travelled += Math.hypot(e.x - last[0], e.y - last[1]);
    last = [e.x, e.y];
  }
  const out = { start, end: [e.x, e.y], travelled, leakedAt, alive: e.alive, route: route.end };
  h.b.dispose?.();
  return out;
}

test('前提：h08_01 的 route#7 起点的确压在墙格上（数据如此）', () => {
  const r = wallRoute(7);
  assert.ok(r && r.start, '要能解析出这条路线');
  const h = makeBattle({ stage: STAGES.act3autochess_m02, kind: 'hidden', routes: [r], enemies: [], timeLimit: 5, autoFinish: false, data: DATA });
  const wall = !h.b.grid.walkable(r.start[0], r.start[1], true);
  h.b.dispose?.();
  assert.equal(wall, true, `起点 ${JSON.stringify(r.start)} 应当是墙格（这条用例的前提）`);
});

test('出生在墙格上的敌人不会「挪一格就消失」：它要走到终点才漏怪', () => {
  const r = wallRoute(7);
  for (const sid of ['act3autochess_m02', 'act3autochess_m03', 'act3autochess_m09', 'act3autochess_m12']) {
    const o = runOne(sid, r);
    // 修复前：走 0.5–1 格，第 2–3 秒就消失
    assert.ok(o.travelled > 5, `${sid}: 只走了 ${o.travelled.toFixed(1)} 格 —— 这是「挪一格就消失」的旧症状`);
    if (o.leakedAt != null) {
      assert.ok(o.leakedAt > 10, `${sid}: 第 ${o.leakedAt} 秒就消失了，太早`);
    }
  }
});

test('走到的位置是本段的终点（不是脱困用的那一格）', () => {
  const r = wallRoute(7);
  const o = runOne('act3autochess_m02', r, 120);
  const goal = r.end;
  const near = Math.hypot(o.end[0] - goal[1], o.end[1] - goal[0]) <= 1.5;
  assert.ok(near, `最终位置 ${o.end.map((v) => v.toFixed(1))} 离终点 ${JSON.stringify(goal)} 太远`);
});

test('route#8（另一个领袖分体）同样修好', () => {
  const r = wallRoute(8);
  const o = runOne('act3autochess_m02', r, 120);
  assert.ok(o.travelled > 5, `只走了 ${o.travelled.toFixed(1)} 格`);
});

test('普通场次（起点本来就在地上）不受影响：路线照常走完', () => {
  // act3autochess_01 的 route#0：start [9,10] → end [9,2]，标准出兵口
  const w = WAVES.act3autochess_01;
  const conv = spawnsFromTemplate(w);
  const r = normalizeRoute(w.routes[0]);
  const h = makeBattle({ stage: STAGES.act3autochess_m02, kind: 'normal', routes: conv.routes, enemies: [], timeLimit: 90, autoFinish: false, data: DATA });
  const e = h.b.spawnEnemy(conv.spawns[0]?.enemyKey || 'enemy_1001_slime', { routeIndex: 0 });
  assert.ok(e, '应当能生成敌人');
  let leakedAt = null;
  for (let i = 0; i < 90; i++) {
    try { h.run(1); } catch { break; }
    if (!e.alive) { leakedAt = i + 1; break; }
  }
  h.b.dispose?.();
  assert.ok(leakedAt != null, '正常出兵口的敌人最终应当走到终点（漏怪）');
  assert.ok(r.start[0] === 9 || r.start[0] === 12, '前提：这是普通出兵口');
});
