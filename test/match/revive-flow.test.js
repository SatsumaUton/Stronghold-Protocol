// 复活（联防救援）完整流程验证。
//
// 覆盖三件事：
//   1. Match.revive() 在满足条件时能把死亡队友救回来（lp=1，donor 扣 10）
//   2. 各种不满足条件时的拒绝原因正确
//   3. _revivalDeathReason() 的提示不再因为「死者自己」而误报「都不足 11」
//      （2026-10-29 维护者反馈的 bug，见 MAINTENANCE §9.25）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeMatch } from './harness.js';
import { PHASE } from '../../shared/constants.js';
import { REVIVAL_COST, REVIVAL_MIN_DONOR_LP } from '../../server/match/match/common.js';

/**
 * 构造一个已进入 SETTLE、救援窗口打开的双人合作局。
 * 直接改内部状态而不是跑完一整局：本测试验证的是 revive 的准入与效果，不是战斗。
 */
function rescueFixture(t) {
  const h = makeMatch({ mode: 'coop', humans: 2, seed: 7, fake: true }).start().toPrep(1);
  t.after(() => h.m.dispose());
  const m = h.m;
  const donor = h.ps('p_0');
  const victim = h.ps('p_1');

  // 模拟「本轮联防结束、victim 被打死、窗口打开」的状态
  m.revivalEnabled = true;
  m.phase = PHASE.SETTLE;
  m.ended = false;
  m.teamLp = null;
  m._revival = {
    round: m.round,
    eligible: new Set([donor.playerId]),
    windowOpen: true,
    deadline: m.sched.now() + 15000,
  };
  donor.alive = true;
  donor.left = false;
  donor.lp = 20;
  // victim 处于 pendingDeath：死了但还能救
  victim.alive = false;
  victim.pendingDeath = true;
  victim.left = false;
  victim.revived = false;
  victim.lp = 0;
  return { ...h, m, donor, victim };
}

test('复活：满足条件时队友回到 1 点，施救者扣 10 点', (t) => {
  const { m, donor, victim } = rescueFixture(t);
  assert.equal(m.revivalWindowOpen(), true, '窗口应当是开的');

  const r = m.revive(donor, { playerId: victim.playerId, round: m.round, matchId: m.battlePrefix });
  assert.deepEqual(r, { ok: true }, '复活应当成功');

  assert.equal(victim.alive, true, '队友应当复活');
  assert.equal(victim.pendingDeath, false, '不再处于待死状态');
  assert.equal(victim.lp, 1, '复活的队友回到 1 点生命');
  assert.equal(victim.revived, true, '标记本局已用过复活');
  assert.equal(donor.lp, 20 - REVIVAL_COST, '施救者扣 10 点');
});

test('复活：同一队友第二次复活被拒绝', (t) => {
  const { m, donor, victim } = rescueFixture(t);
  assert.deepEqual(m.revive(donor, { playerId: victim.playerId, round: m.round, matchId: m.battlePrefix }), { ok: true });

  // 第一次复活消耗 10 点，补给施救者后让他仍够门槛，这样拒绝原因才是「目标已用过」
  donor.lp = REVIVAL_MIN_DONOR_LP + 5;
  victim.alive = false;
  victim.pendingDeath = true;
  const r2 = m.revive(donor, { playerId: victim.playerId, round: m.round, matchId: m.battlePrefix });
  assert.equal(r2.ok, undefined, '第二次应当失败');
  assert.equal(r2.detail, 'revival-target-ineligible', '原因：目标本局已用过复活');
});

test('复活：施救者必须 >10 血（恰好 10 点也付不起）', (t) => {
  const { m, donor, victim } = rescueFixture(t);
  // 维护者要求「满足大于 10 血的条件」：门槛是 >10（即 ≥ 11），支付 10 点后还要活着
  for (const [lp, ok, why] of [[REVIVAL_MIN_DONOR_LP - 1, false, '恰好 10 点：付 10 后归零'], [REVIVAL_MIN_DONOR_LP, true, '11 点：付完剩 1']]) {
    donor.lp = lp;
    donor.alive = true;
    victim.alive = false; victim.pendingDeath = true; victim.revived = false; victim.lp = 0;
    m._revival.windowOpen = true;
    const r = m.revive(donor, { playerId: victim.playerId, round: m.round, matchId: m.battlePrefix });
    assert.equal(r.ok === true, ok, `${lp} 点生命：${why}`);
    if (ok) assert.equal(victim.alive, true, '救回来了');
    else assert.equal(r.detail, 'revival-lp-insufficient', '原因必须是生命值不足');
  }
});

// 维护者 2026-12-04：「普通模式下的也是任一存活队友可救」—— 不再要求「本轮未漏怪且实际参与联防」。
// 这四条把放宽后的判据钉住，同时把「没上联防场 / 自己漏了怪 / 结算里没有他」这些旧理由全部反过来断言。
test('普通房间：没上联防场、结算里也没有他的队友，照样能救', (t) => {
  const h = makeMatch({ mode: 'coop', humans: 3, seed: 7, fake: true }).start().toPrep(1);
  t.after(() => h.m.dispose());
  const m = h.m;
  const [a, b, c] = ['p_0', 'p_1', 'p_2'].map((id) => h.ps(id));
  m.revivalEnabled = true;
  m.phase = PHASE.SETTLE;
  m.ended = false;
  m.teamLp = null;
  const plan = { helpers: [a, b], leakers: [], leaked: [], notReentered: new Map() };
  m.unitePlan = plan;
  // 参考版口径下 c 完全不合格：没上联防场、结算里也没有他的 perPlayer
  m.fields = [{ fieldId: 'u', kind: 'unite', players: [a.playerId, b.playerId], live: false }];
  m.lastResults.set(a.playerId, { perfect: true, leaked: [] });
  m.lastResults.set(b.playerId, { perfect: true, leaked: [] });
  const perPlayer = { [a.playerId]: { perfect: true, leaked: [] }, [b.playerId]: { perfect: true, leaked: [] } };
  assert.equal(m._revivalHelpers(plan, { reason: 'cleared', perPlayer }).has(c.playerId), false,
    '前置条件：参考版口径确实不把 c 当 helper');

  // 结算：a 被打穿到 0 血，c 完全没事（c 才是施救者）
  m._revival = { round: m.round, eligible: new Set([b.playerId]), windowOpen: true, deadline: m.sched.now() + 15000 };
  a.alive = false; a.pendingDeath = true; a.lp = 0; a.left = false; a.revived = false;
  b.alive = true; b.left = false; b.lp = 20;
  c.alive = true; c.left = false; c.lp = REVIVAL_MIN_DONOR_LP + 2;
  assert.equal(m.revivalDonorEligible(c), true, 'c 没上联防场也能付救援');
  const r = m.revive(c, { playerId: a.playerId, round: m.round, matchId: m.battlePrefix });
  assert.deepEqual(r, { ok: true }, '没上联防场的队友把 a 救回来了');
  assert.equal(a.alive, true);
  assert.equal(a.lp, 1);
  assert.equal(c.lp, REVIVAL_MIN_DONOR_LP + 2 - REVIVAL_COST);
});

test('普通房间：自己这一轮漏了怪的队友，也能救人', (t) => {
  const h = makeMatch({ mode: 'coop', humans: 2, seed: 7, fake: true }).start().toPrep(1);
  t.after(() => h.m.dispose());
  const m = h.m;
  const [a, b] = ['p_0', 'p_1'].map((id) => h.ps(id));
  m.revivalEnabled = true;
  m.phase = PHASE.SETTLE;
  m.ended = false;
  m.teamLp = null;
  m._revival = { round: m.round, eligible: new Set(), windowOpen: true, deadline: m.sched.now() + 15000 };
  // a 这一轮自己漏了怪（参考版口径下会被踢出 eligible）
  m.lastResults.set(a.playerId, { perfect: false, leaked: [{ counted: true }] });
  a.alive = true; a.left = false; a.lp = REVIVAL_MIN_DONOR_LP + 4;
  b.alive = false; b.pendingDeath = true; b.lp = 0; b.left = false; b.revived = false;
  assert.equal(m.revivalDonorEligible(a), true, '漏过怪不再影响救人资格');
  const r = m.revive(a, { playerId: b.playerId, round: m.round, matchId: m.battlePrefix });
  assert.deepEqual(r, { ok: true }, '漏怪的队友救人应当成功');
  assert.equal(b.alive, true);
  assert.equal(a.lp, REVIVAL_MIN_DONOR_LP + 4 - REVIVAL_COST);
});

test('普通房间：eligible 名单为空也不影响「任一存活队友可救」', (t) => {
  const { m, donor, victim } = rescueFixture(t);
  m._revival.eligible = new Set();   // 参考版口径下没有合格 helper
  assert.equal(m.revivalDonorEligible(donor), true, 'donor 判定不再读 eligible 名单');
  const r = m.revive(donor, { playerId: victim.playerId, round: m.round, matchId: m.battlePrefix });
  assert.deepEqual(r, { ok: true }, '名单为空时依然能救');
});

test('救援窗口仍然只在联防结算后开：各自行动的回合没人能救', (t) => {
  const { m, donor, victim } = rescueFixture(t);
  // 窗口不开（不是联防结算、或者已过期）：唯一的授权点是 revive()，它先查 revivalWindowOpen()
  m._revival.windowOpen = false;
  const r = m.revive(donor, { playerId: victim.playerId, round: m.round, matchId: m.battlePrefix });
  assert.equal(r.detail, 'revival-window-closed', '各自行动的回合没有救援');
  // ⚠ revivalDonorEligible 刻意**不看** windowOpen：settle() 在窗口打开之前就要用它判断
  //   「这一轮要不要开窗」。看它就是死锁 —— 窗口永远开不起来。真实授权只在 revive() 里。
  assert.equal(m.revivalDonorEligible(donor), true, 'donor 判定是「谁付得起」，与窗口开没开无关');
  // 上一轮的结算残留也不能当成本轮的窗口
  const before = m._revival.round;
  m._revival.round = m.round + 1;
  assert.equal(m.revivalDonorEligible(donor), false, '跨回合的救援状态不算数');
  m._revival.round = before;
});

test('复活：窗口关闭后无法复活', (t) => {
  const { m, donor, victim } = rescueFixture(t);
  m._revival.windowOpen = false;
  const r = m.revive(donor, { playerId: victim.playerId, round: m.round, matchId: m.battlePrefix });
  assert.equal(r.ok, undefined, '应当失败');
  assert.equal(r.detail, 'revival-window-closed', '原因：窗口已关');
});

// ---- 2026-10-29 bug：提示「都不足 11」把死者自己算了进去 ----

test('提示：除死者外仍有队友能付款时，不报 donor-lp', (t) => {
  const { m, donor, victim } = rescueFixture(t);
  donor.lp = 15;   // 够 11
  // 死者自己 lp=0，但 donorsome 是别人，所以不能因此报「都不足 11」
  const reason = m._revivalDeathReason(victim);
  assert.notEqual(reason, 'donor-lp', '有人能付款时不该说「都不足 11」');
});

test('提示：确实全队都不足 11 时才报 donor-lp', (t) => {
  const { m, donor, victim } = rescueFixture(t);
  donor.lp = 5;    // 不够
  const reason = m._revivalDeathReason(victim);
  assert.equal(reason, 'donor-lp', '全队不够时才是 donor-lp');
});

test('提示：没有存活队友时是 no-helper 而不是 donor-lp', (t) => {
  const { m, victim } = rescueFixture(t);
  // 2026-12-04 放宽后，救援资格不再看 eligible 名单；「没人能救」只由「除死者外没有别的存活真人」决定。
  m._revival.eligible = new Set();   // 名单空了也不该再触发 no-helper
  const donor = m.order.find((p) => p !== victim);
  donor.alive = true;
  donor.lp = 15;
  assert.notEqual(m._revivalDeathReason(victim), 'no-helper', '名单为空不影响「有人能救」的判断');

  // 真正的 no-helper：除死者外没有别的存活真人（队友已死 / 已退出 / 只剩 AI）
  for (const p of m.order) if (p !== victim) { p.alive = false; }
  assert.equal(m._revivalDeathReason(victim), 'no-helper', '没有存活队友');
});

// 维护者 2026-11-06：深潜取消「每人每局只能被救一次」——只要条件满足就能反复救。
// 普通房间仍是一命一次（上一条用例钉住）。
test('深潜：救援不限次数，同一队友可以反复救回', (t) => {
  const h = makeMatch({ mode: 'coop', humans: 2, seed: 7, fake: true, variant: 'deepecho' }).start().toPrep(1);
  t.after(() => h.m.dispose());
  const m = h.m;
  const donor = h.ps('p_0');
  const victim = h.ps('p_1');
  assert.equal(m.revivalUnlimited, true, '深潜必须开启不限次数');
  m.revivalEnabled = true;
  m.phase = PHASE.SETTLE;
  m.ended = false;
  m.teamLp = null;
  m._revival = { round: m.round, eligible: new Set([donor.playerId]), windowOpen: true, deadline: m.sched.now() + 15000 };
  donor.alive = true;
  donor.left = false;
  donor.lp = 40;

  for (let n = 1; n <= 3; n++) {
    victim.alive = false;
    victim.pendingDeath = true;
    victim.left = false;
    victim.lp = 0;
    const r = m.revive(donor, { playerId: victim.playerId, round: m.round, matchId: m.battlePrefix });
    assert.deepEqual(r, { ok: true }, `第 ${n} 次救援应当成功`);
    assert.equal(victim.alive, true);
    assert.equal(victim.lp, 1, '每次都回到 1 点生命');
    assert.equal(victim.revivedCount, n, `复活次数应当累计到 ${n}`);
    assert.equal(donor.lp, 40 - REVIVAL_COST * (n - 1) - REVIVAL_COST, '每次扣 10 点');
  }

  // 施救者自己没血了就不再能救 —— 上限是「生命值」，不是次数
  donor.lp = REVIVAL_MIN_DONOR_LP - 1;
  victim.alive = false;
  victim.pendingDeath = true;
  victim.lp = 0;
  const r2 = m.revive(donor, { playerId: victim.playerId, round: m.round, matchId: m.battlePrefix });
  assert.equal(r2.ok, undefined, '付不起时仍然拒绝');
});

// 维护者 2026-12-04：救援**资格**放宽成「任一存活队友可救」（普通房与深潜同一套）；
// `_revivalHelpers` 只保留「本轮流联防里打得干净、实际出场的 helper」的记账用途（接力联防用），
// 不再决定谁能救人。下面两条锁住「记账口径」本身，放宽后的施救者判定见前面的用例。
test('记账：普通房间各自行动回合没有「干净 helper」', (t) => {
  const h = makeMatch({ mode: 'coop', humans: 2, seed: 7, fake: true }).start().toPrep(1);
  t.after(() => h.m.dispose());
  const m = h.m;
  assert.equal(m.revivalUnlimited, false, '普通房间一命一次');
  m.revivalEnabled = true;
  m.phase = PHASE.SETTLE;
  assert.equal(m._revivalHelpers(null, null).size, 0, '各自行动的回合没人有资格');
  m.phase = PHASE.COMBAT;
  assert.equal(m._revivalHelpers(null, null).size, 0);
});

test('记账：联防回合只收「实际出场且本轮未漏怪」的 helper（只用于接力记账）', (t) => {
  const h = makeMatch({ mode: 'coop', humans: 3, seed: 7, fake: true }).start().toPrep(1);
  t.after(() => h.m.dispose());
  const m = h.m;
  m.revivalEnabled = true;
  const [a, b, c] = ['p_0', 'p_1', 'p_2'].map((id) => h.ps(id));
  const plan = { helpers: [a, b, c], leakers: [], leaked: [], notReentered: new Map() };
  m.phase = PHASE.UNITE;
  m.unitePlan = plan;
  m.fields = [{ fieldId: 'u', kind: 'unite', players: [a.playerId, b.playerId], live: false }];
  m.lastResults.set(a.playerId, { perfect: true, leaked: [] });
  m.lastResults.set(b.playerId, { perfect: false, leaked: [{ counted: true }] });
  m.lastResults.set(c.playerId, { perfect: true, leaked: [] });
  const perPlayer = { [a.playerId]: { perfect: true, leaked: [] }, [b.playerId]: { perfect: true, leaked: [] } };
  assert.deepEqual([...m._revivalHelpers(plan, { reason: 'cleared', perPlayer })], [a.playerId],
    'c 没上联防场、b 自己漏了怪，只有 a 合格');
  // 没打穿 / 没跑起来的联防：一个人都不合格
  assert.equal(m._revivalHelpers(plan, { reason: 'failed', perPlayer }).size, 0);
  assert.equal(m._revivalHelpers(plan, { reason: 'cleared', synthetic: true, perPlayer }).size, 0);
  // 不是本轮的联防（旧 plan）：不合格
  assert.equal(m._revivalHelpers({ helpers: [a], leakers: [] }, { reason: 'cleared', perPlayer }).size, 0);
});

test('记账：深潜的 helper 记账与普通房间同一套（非联防回合没有），次数仍不限', (t) => {
  const h = makeMatch({ mode: 'coop', humans: 2, seed: 7, fake: true, variant: 'deepecho' }).start().toPrep(1);
  t.after(() => h.m.dispose());
  const m = h.m;
  assert.equal(m.revivalUnlimited, true, '深潜保留不限次数');
  m.revivalEnabled = true;
  m.phase = PHASE.COMBAT;
  assert.equal(m._revivalHelpers(null, null).size, 0, '各自行动回合没有干净 helper');
  // 联防回合：和普通房间一样只收「实际出场且本轮未漏怪」的 helper（记账用）
  const [a, b] = ['p_0', 'p_1'].map((id) => h.ps(id));
  const plan = { helpers: [a, b], leakers: [], leaked: [], notReentered: new Map() };
  m.phase = PHASE.UNITE;
  m.unitePlan = plan;
  m.fields = [{ fieldId: 'u', kind: 'unite', players: [a.playerId], live: false }];
  m.lastResults.set(a.playerId, { perfect: true, leaked: [] });
  m.lastResults.set(b.playerId, { perfect: true, leaked: [] });
  const perPlayer = { [a.playerId]: { perfect: true, leaked: [] }, [b.playerId]: { perfect: true, leaked: [] } };
  assert.deepEqual([...m._revivalHelpers(plan, { reason: 'cleared', perPlayer })], [a.playerId], 'b 没上联防场');

  // 但救人不再看这份记账：b 照样能把 a 救回来
  m.phase = PHASE.SETTLE;
  m.ended = false;
  m.teamLp = null;
  m._revival = { round: m.round, eligible: new Set([a.playerId]), windowOpen: true, deadline: m.sched.now() + 15000 };
  a.alive = false; a.pendingDeath = true; a.lp = 0; a.left = false; a.revived = false;
  b.alive = true; b.left = false; b.lp = REVIVAL_MIN_DONOR_LP + 1;
  assert.equal(m.revivalDonorEligible(b), true, '深潜里不在记账名单的队友也能救');
  assert.deepEqual(m.revive(b, { playerId: a.playerId, round: m.round, matchId: m.battlePrefix }), { ok: true });
});

// 2026-12-03（维护者：深潜里 12 血队友不能救人 / 救过一次的人再倒救不了）：
// 这条锁住 settle 的「要不要进入待救援」与 reviveTargetEligible 是同一口径 ——
// 深潜不限次数时，救过的人再倒也必须留救援窗口；普通房间仍然一命一次。
test('深潜：救过的人再倒仍然进入待救援（settle 不能被 !revived 提前淘汰）', async (t) => {
  const h = makeMatch({ mode: 'coop', humans: 2, seed: 7, fake: true, variant: 'deepecho' }).start().toPrep(1);
  t.after(() => h.m.dispose());
  const m = h.m;
  const [a, b] = ['p_0', 'p_1'].map((id) => h.ps(id));
  assert.equal(m.revivalUnlimited, true);
  m.revivalEnabled = true;
  m.teamLp = null;
  m.phase = PHASE.UNITE;
  const plan = { helpers: [b], leakers: [a], leaked: [{ lpr: 1 }], notReentered: new Map() };
  m.unitePlan = plan;
  m.fields = [{ fieldId: 'u', kind: 'unite', players: [b.playerId], live: false }];
  m.lastResults.set(a.playerId, { perfect: false, leaked: [{ counted: true }] });
  m.lastResults.set(b.playerId, { perfect: true, leaked: [] });
  const res = { reason: 'cleared', perPlayer: { [b.playerId]: { perfect: true, leaked: [] } } };
  // A 已经死过一次、被 B 救回来了（revivedCount=1），这一轮又漏穿到 0 血
  a.revived = true;
  a.revivedCount = 1;
  a.alive = true;
  a.left = false;
  a.lp = 0;
  b.alive = true;
  b.left = false;
  b.lp = 12;
  a.lastResults = m.lastResults.get(a.playerId);
  // settle() 自己会把资格算出来（phase 还是 UNITE），这里直接调用真实结算
  const origDeadline = m.setDeadline.bind(m);
  let deadlineSec = 0;
  m.setDeadline = (sec, fn, opts) => { deadlineSec = sec; return origDeadline(sec, () => {}, opts); };
  m.settle(plan, res);
  m.setDeadline = origDeadline;
  assert.equal(a.pendingDeath, true, '已救过的人再倒，必须进入待救援（而不是被当场淘汰）');
  assert.equal(m.revivalWindowOpen(), true, '救援窗口要开着');
  assert.equal(deadlineSec, 15, '窗口是 15 秒');
  assert.equal(m.revive(b, { playerId: a.playerId, round: m.round, matchId: m.battlePrefix }).ok, true, '12 血队友能把他再救回来');
  assert.equal(a.lp, 1);
});
