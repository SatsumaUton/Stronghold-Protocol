// test/ui/revive-expired-state.test.js —— 救援窗口结束后不能再画「复活」按钮
// （维护者 2026-12-13：「复活机制已经过了被复活的时间，就应该显示不能被复活的状态，
//   但是我看到复活按钮和『存活队友的生命值都不足 11，无法支付救援』的提示依然存在」）。
//
// 根因：`ReviveAction` 只看「队友已死 + 本局开了复活」，于是死亡结算后（pendingDeath=false）
// 仍然渲染一个永远点不了的按钮，并把死亡当回合记下的 `revivalUnavailableReason`（donor-lp）
// 当成当前提示一直挂着。窗口早关了，那句话不再是当前状态。
//
// 现在的口径：
//   * pendingDeath=true  → 救援按钮（窗口没开/已过则禁用并写窗口已结束）；
//   * pendingDeath=false → 只在 SETTLE 里显示一行「无法复活」，不再有按钮；
//   * 下一回合起连这行也不画，由状态列的「已淘汰」接手。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { revivalReason, reviveRowState } from '../../public/js/ui/revival.js';
import { t } from '../../shared/i18n.js';
import { PHASE } from '../../shared/constants.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

const ME = 'p_0';
const TARGET = 'p_1';
const NOW = 1_800_000_000_000;

/** m.public fragment with one living donor (me) and one dead teammate. */
function frame({ pendingDeath = true, reason = undefined, phase = PHASE.SETTLE, windowOpen = false, deadline = 0,
  unlimited = false, targetLp = 0, targetRevived = false, targetLeft = false, meLp = 20, meAlive = true } = {}) {
  return {
    phase,
    revival: { enabled: true, matchId: 'm1', windowOpen, deadline: deadline || 0, unlimited, eligible: [ME] },
    players: [
      { playerId: ME, alive: meAlive, lp: meLp, left: false, isBot: false },
      { playerId: TARGET, alive: false, lp: targetLp, pendingDeath, revived: targetRevived, left: targetLeft,
        ...(reason ? { revivalUnavailableReason: reason } : {}) },
    ],
  };
}

test('窗口已关：pendingDeath 仍为真时说的是「15 秒窗口已结束」，不是「等待窗口」', () => {
  const pub = frame({ pendingDeath: true, windowOpen: false });
  assert.equal(revivalReason(pub, ME, TARGET, true, NOW), t('本次 15 秒救援窗口已结束，死亡已经结算'));
  assert.equal(reviveRowState(pub, ME, pub.players[1]), 'action');
});

test('倒计时已走完（服务端窗口字段还没刷新）：同样按窗口已结束处理', () => {
  const pub = frame({ pendingDeath: true, windowOpen: true, deadline: NOW - 1 });
  assert.equal(revivalReason(pub, ME, TARGET, true, NOW), t('本次 15 秒救援窗口已结束，死亡已经结算'));
});

test('窗口开着、我够 11 血：按钮可用（reason 为 null）', () => {
  const pub = frame({ pendingDeath: true, windowOpen: true, deadline: NOW + 15_000 });
  assert.equal(revivalReason(pub, ME, TARGET, true, NOW), null);
  assert.equal(reviveRowState(pub, ME, pub.players[1]), 'action');
});

test('死亡已结算：不再显示当回合的 donor-lp，只说「死亡已经结算，无法复活」', () => {
  const pub = frame({ pendingDeath: false, reason: 'donor-lp', windowOpen: false });
  const reason = revivalReason(pub, ME, TARGET, true, NOW);
  assert.equal(reason, t('死亡已经结算，无法复活'));
  assert.notEqual(reason, t('存活队友的生命值都不足 11，无法支付救援'), '结算后不能再挂 donor-lp');
  assert.equal(reviveRowState(pub, ME, pub.players[1]), 'closed', '结算界面里给一行状态，不画按钮');
});

test('已结算的死亡：下一回合起整块消失（状态列的「已淘汰」接手）', () => {
  const pub = frame({ pendingDeath: false, reason: 'donor-lp', phase: PHASE.PREP });
  assert.equal(reviveRowState(pub, ME, pub.players[1]), 'hidden');
});

test('本局已结束：保留「本局模拟已经结束，无法救援」', () => {
  const pub = frame({ pendingDeath: false, reason: 'match-ended' });
  assert.equal(revivalReason(pub, ME, TARGET, true, NOW), t('本局模拟已经结束，无法救援'));
});

test('主动退出 / 复活次数用完：仍然说各自的原因', () => {
  const left = frame({ pendingDeath: false, phase: PHASE.PREP, targetLeft: true });
  assert.equal(revivalReason(left, ME, TARGET, true, NOW), t('队友已经主动退出'));
  const used = frame({ pendingDeath: false, phase: PHASE.PREP, targetRevived: true });
  assert.equal(revivalReason(used, ME, TARGET, true, NOW), t('该队友本局复活次数已经用完'));
});

test('组件：closed 分支只有状态行，且在 revive 闭包/按钮之前返回', () => {
  const src = read('public/js/ui/revival.js');
  const closed = src.indexOf("if (row === 'closed')");
  const button = src.indexOf('const revive = async');
  assert.ok(closed > 0, '有「已结算」分支');
  assert.ok(button > closed, '已结算分支必须在渲染复活按钮之前返回');
  assert.match(src, /class="team-rescue-action team-rescue-action--closed"/);
  assert.match(src, /class="team-rescue-status"/);
});

test('样式与四语包：状态行有样式，新文案已翻译', () => {
  const css = read('public/css/screens/game.css');
  assert.match(css, /\.team-rescue-status\s*\{[^}]*color:\s*var\(--text-dim\)/, '状态行有独立样式');
  assert.match(css, /\.team-rescue-action--closed\s*\{\s*display:\s*none;?\s*\}/, '矮屏不再多占一行');
  for (const lang of ['en', 'ja', 'ko', 'zh-TW']) {
    const pack = JSON.parse(read(`public/i18n/${lang}.json`));
    assert.ok(pack['死亡已经结算，无法复活'], `${lang} 缺少新文案`);
  }
});
