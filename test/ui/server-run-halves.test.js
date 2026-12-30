// test/ui/server-run-halves.test.js —— 服务端结算（赛事房 / SP_COMBAT=server）的 boss / 联防 回合也要有「左右半场」相机按钮。
//
// 2026-12-22：赛事房为保证公平改成服务端结算（clientCombat=false）。左右半场的 ‹ › 按钮以前只算给客户端结算的
// 本地战场（`cc && field.local`），于是 14 回合进入战斗后下面没有切换左右半场的按钮。相机本来是客户端的，
// 服务端只是发帧，所以两种模式都该有：m.field 不带 players（阵型在 m.public.fields 里），按 fieldId 补上。
// 2026-12-23：联防的左右与 boss 相反（第一个 helper 在右，unite.js colOffset +8），且延迟观战每次单位增减补发的
// m.field 不能把玩家切到的半场 / 前往查看的半场拉回全景。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cameraLayers, sidesOf } from '../../public/js/battle/observe.js';
import { playerLayer, bondOwnerId } from '../../public/js/ui/watchBonds.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

test('boss / 隐秘核心 / 联防 的战场 meta 加回 players 后能算出左右半场', () => {
  const rect = { x: 0, y: 0, w: 16, h: 8 };
  // m.field（服务端结算）没有 players；客户端的 layerField 从 m.public.fields 按 fieldId 补上
  const meta = { fieldId: 'b1', kind: 'boss', rect, units: [] };
  assert.deepEqual(cameraLayers(meta, { players: [] }, 'p_1'), [], '没有 players 时算不出半场');
  const merged = { ...meta, players: ['p_1', 'p_2'] };
  assert.deepEqual(sidesOf(merged), { p_1: 'L', p_2: 'R' }, '按 players 顺序分左右（与服务端 side 一致）');
  const layers = cameraLayers(merged, { players: [{ playerId: 'p_1', name: 'A' }, { playerId: 'p_2', name: 'B' }] }, 'p_1');
  assert.deepEqual(layers.map((l) => l.key), ['L', 'ALL', 'R']);
  assert.equal(layers[0].self, true, '左半场是自己');
  assert.equal(layers[2].watch, true, '右半场可以看队友');
  // 隐秘核心同理
  assert.equal(cameraLayers({ ...merged, kind: 'hidden' }, { players: [] }, 'p_1').length, 3);
  // 联防（u）：单人 helper 也算（另一半写「无人在家」）
  assert.equal(cameraLayers({ ...merged, kind: 'unite', fieldId: 'u', players: ['p_1'] }, { players: [] }, 'p_1').length, 3);
  // 普通战场没有半场
  assert.deepEqual(cameraLayers({ ...merged, kind: 'normal' }, { players: [] }, 'p_1'), []);
});

test('game.js：半场按钮不再只给客户端结算（服务端结算也传，缺 players 时按 m.public.fields 补）', () => {
  const game = read('public/js/screens/game.js');
  assert.match(game, /const layers = combat && layerField && \(!watchingOther \|\| layerField\.fieldId === watching\) \? cameraLayers\(layerField/,
    '半场 layer 两种战斗模式都算');
  assert.doesNotMatch(game, /const layers = cc && combat/, '不再要求客户端结算');
  assert.match(game, /const pubField = \(Array\.isArray\(pub\?\.fields\) \? pub\.fields : \[\]\)\.find\(\(f\) => f && f\.fieldId === field\.fieldId\)/,
    'm.field 没有 players 时从 m.public.fields 补');
  assert.match(game, /layers=\$\{cc \? null : layers\} layer=\$\{layer\} onLayer=\$\{setLayer\}/,
    '服务端结算也把 layer 传给 HUD');
});

test('联防（服务端结算）：第一个 helper 在右半场 —— sides / 跟随目标 / 入场半场都按这个算', () => {
  // unite.js uniteBattleOpts: 两个 helper 时第一个 colOffset +8（右半场），单人 helper 在左半场。
  // 服务端 m.field 不带 sides / players，客户端按 players 顺序（helperOrder）补，不能按 boss 的“第二个人在右”算。
  const pair = { fieldId: 'u', kind: 'unite', players: ['p_1', 'p_2'] };
  assert.deepEqual(sidesOf(pair), { p_1: 'R', p_2: 'L' }, '第一个 helper 在右');
  assert.equal(playerLayer(pair, { players: [] }, 'p_0', 'p_1'), 'R', '跟 p_1 看右半场');
  assert.equal(playerLayer(pair, { players: [] }, 'p_0', 'p_2'), 'L', '跟 p_2 看左半场');
  assert.deepEqual(sidesOf({ fieldId: 'u', kind: 'unite', players: ['p_1'] }), { p_1: 'L' }, '单人 helper 在左半场');
  // client-run 的 m.field 自带 sides（runner 按 colOffset 算），以它为准
  assert.deepEqual(sidesOf({ ...pair, sides: { p_1: 'L', p_2: 'R' } }), { p_1: 'L', p_2: 'R' });
  // 盟约条跟着屏幕上的半场：右半是第一个 helper（此前会一直跟着 前往查看 的人）
  const pub = { players: [{ playerId: 'p_0' }, { playerId: 'p_1' }, { playerId: 'p_2' }] };
  assert.equal(bondOwnerId({ pub, myId: 'p_0', fieldId: 'u', field: pair, layer: 'R', halves: true, watched: 'p_2' }), 'p_1');
  assert.equal(bondOwnerId({ pub, myId: 'p_0', fieldId: 'u', field: pair, layer: 'L', halves: true, watched: 'p_1' }), 'p_2');
  // boss / 隐秘核心 不变：第二个人在右
  assert.deepEqual(sidesOf({ kind: 'boss', players: ['p_1', 'p_2'] }), { p_1: 'L', p_2: 'R' });
  assert.deepEqual(sidesOf({ kind: 'hidden', players: ['p_1', 'p_2'] }), { p_1: 'L', p_2: 'R' });
});

test('game.js：同战场的新 meta（延迟观战的单位增减补发）不把玩家手动切到的半场打回全景', () => {
  const game = read('public/js/screens/game.js');
  assert.match(game, /const sameField = !!prevField && prevField\.fieldId === field\.fieldId && prevField\.kind === field\.kind/, '先判断是不是同一个战场 / 同一场战斗');
  const i = game.indexOf('const sameField = !!prevField');
  const block = game.slice(i, i + 5000);
  assert.match(block, /if \(!sameField\) \{\s*setLayer\(startLayer\);/, '只在进入新战场时重置 layer');
  assert.match(block, /const sideMap = sidesOf\(\{ \.\.\.field, players: members \}\)/, '入场半场按 sidesOf（联防第一个 helper 在右）');
  assert.match(game, /battleFieldId, field: layerField, layers, layer/, '盟约条也按补好的战场（半场归属）选人');
  assert.match(game, /flyOpsFor\(\{ myId, priv, field: layerField, players: pub\?\.players/, '浮窗的队友干员也按补好的战场判断成员');
  // 前往查看的“跟到某人半场”也只应用一次：同一战场的新 meta 对象不能把它拉回来
  assert.match(game, /if \(A\.who === who && A\.key === key\) return;/, '跟随的半场按稳定的 field 键去重');
});

test('combatHud：服务端结算的分支也画 ‹ › 半场药丸', () => {
  const hud = read('public/js/ui/combatHud.js');
  assert.match(hud, /function LayerPill\(/, '两种模式共用一个半场药丸');
  assert.match(hud, /layers = null, layer = 'ALL', onLayer = null/, 'CombatHud 接受 layer 参数');
  assert.match(hud, /Array\.isArray\(layers\) && layers\.length && onLayer[\s\S]{0,120}LayerPill/, '非客户端分支也渲染它');
});

test('联防相机状态跟上游：两人 / 观战者先全景，只有单人 helper 或手点才切半场', () => {
  const game = read('public/js/screens/game.js');
  assert.match(game, /const startLayer = helperHalf \|\| 'ALL';/, '入场层默认全景');
  assert.doesNotMatch(game, /observerHalf/, '不再按观战者自动切半场');
  assert.match(game, /setWatchWho\(\{ fieldId: field\.fieldId, playerId: who, auto: true \}\)/, '自动跟随带 auto');
  assert.match(game, /if \(who\.auto\) return;/, 'auto 跟随只换战场，不改相机半场');
  const observe = read('public/js/battle/observe.js');
  assert.match(observe, /export function loneHalf/, '单人 helper 仍按半场取景');
});

test('服务端结算：观战 / 被淘汰的人换场（联防 / 最终攻势）自动跟着那个人（原版行为）', () => {
  const game = read('public/js/screens/game.js');
  // 服务端的指定战场 meta 带 watchedPlayer；客户端在服务端结算时认它，把 watching / watchWho 设成那个人
  assert.match(game, /const who = typeof field\.watchedPlayer === 'string' \? field\.watchedPlayer : null/,
    '认服务端下发的 watchedPlayer');
  // m.field（服务端结算）没有 players：用补好的 layerField（m.public.fields 的成员）判断
  assert.match(game, /if \(!layerField \|\| !Array\.isArray\(layerField\.players\) \|\| !layerField\.players\.includes\(who\)\) return;/,
    '按 m.public.fields 的成员判断跟随目标');
  assert.match(game, /if \(layerField\.players\.includes\(myId\)\) return;/, '自己在这一场时不自动跟随（返回战场不被旧偏好拉走）');
  assert.match(game, /setWatchWho\(\{ fieldId: field\.fieldId, playerId: who/, '自动跟随那位玩家');
  assert.match(game, /if \(cur && cur\.playerId && cur\.playerId !== who && curFieldLive\) return;/,
    '手动点过别人时不被旧帧拉回');
  // 客户端结算有自己的 b.start watch 路径，不参与这条
  assert.match(game, /if \(!field \|\| pub\?\.combatMode === 'client'\) return;/, '客户端结算不受影响');
});
