// 赛事房禁用策略（opts.bannedBands，后台 content/tournament-teams.json 的 bannedBands）：
// 被禁的 bandId 由 GameData.bandAllowed 统一拒绝 —— 不出现在可选列表、直接选择被拒、
// m.public 带上 bannedBands 让客户端也去掉这一项。普通房没有这个键，行为不变。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { PHASE } from '../../shared/constants.js';
import { loadData } from '../../server/data.js';
import { setGameData } from '../../server/sim/content/support/index.js';
import { makeMatch } from './harness.js';
import { beginCommandPrep, commandSkill, openSkillChangeDraft } from '../../server/match/bandCommands.js';
import { commandPassive } from '../../server/match/bandCommandEffects.js';

// 指令（投机骰子 / 追随者们）只有 3.x 版本的数据才有，默认数据是 act1（没有 band.skills）：
// 这组用例显式加载 3.1 版本，并让 sim 内容也读同一份（与 test/bands/regulation-commands.test.js 相同）。
const data3 = loadData(fileURLToPath(new URL('../../data/versions/act3autochess-v3_1', import.meta.url)), { log: { warn() {} } });
before(() => setGameData(data3));
after(() => setGameData(null));

/** A match driven to BAND_DRAFT (every human confirms the briefing). */
function toBandDraft(o) {
  const h = makeMatch({ mode: 'coop', ...o }).start();
  for (const ps of h.m.players.values()) if (!ps.isBot && !ps.left) h.m.handle(ps.playerId, { t: 'g.infoReady' });
  h.run(() => h.m.phase !== PHASE.INFO_CHECK);
  assert.equal(h.m.phase, PHASE.BAND_DRAFT);
  return h;
}

test('赛事禁用策略：不出现在候选、直接选择被拒、m.public 下发', () => {
  const banned = 'band_amiya';
  const h = toBandDraft({ humans: 2, bots: 2, seed: 11, fake: true, variant: 'tournament', bannedBands: [banned] });
  const ps = h.m.players.get(h.m.draftTurn());
  assert.equal(h.m.gd.bandAllowed(banned), false);
  assert.equal(h.m.gd.bandIds().includes(banned), false);
  assert.deepEqual(h.m.publicView().bannedBands, [banned]);
  assert.equal(h.m.pickBand(ps, banned).error, 'BAD_TARGET', '服务端不能只靠前端隐藏');
  const allowed = h.m.gd.bandIds().find((id) => !h.m.bandTaken(id, ps.playerId));
  assert.equal(h.m.pickBand(ps, allowed).ok, true, '其他策略仍可正常选择');
  h.m.dispose();
});

test('普通房（没有 bannedBands）完全不受影响', () => {
  const h = makeMatch({ mode: 'coop', humans: 1, bots: 1, seed: 11, fake: true }).start();
  assert.equal(h.m.gd.bandAllowed('band_amiya'), true);
  assert.equal(Object.hasOwn(h.m.publicView(), 'bannedBands'), false);
  h.m.dispose();
});

test('配置把全部策略都禁掉时服务端放弃禁用（避免无法选人）', () => {
  const probe = makeMatch({ mode: 'coop', humans: 1, bots: 1, seed: 11, fake: true }).start();
  const all = probe.m.gd.bandIds().slice();
  probe.m.dispose();
  const h = makeMatch({ mode: 'coop', humans: 1, bots: 1, seed: 11, fake: true, variant: 'tournament', bannedBands: all }).start();
  assert.equal(h.m.tournamentBannedBands.size, 0);
  assert.equal(h.m.gd.bandAllowed(all[0]), true);
  assert.equal(Object.hasOwn(h.m.publicView(), 'bannedBands'), false);
  h.m.dispose();
});

/** 指令候选池：shuffle 收到的那份数组就是 openSkillChangeDraft 的全部候选。 */
function captureCommandPool(ps, choiceId, rngOut) {
  let seen = null;
  const rng = { shuffle(arr) { seen = [...arr]; return [...arr]; } };
  ps.commandDrafts = [];
  assert.equal(openSkillChangeDraft(ps, choiceId, { rng }), true);
  if (rngOut) rngOut.seen = seen;
  return seen;
}

const bandOfSkill = (data, effectId) => Object.values(data.bands || {})
  .find((b) => b.skills?.some((s) => s.effectId === effectId))?.bandId;

/** 赛事房一局、指定策略和赛事禁用表；返回可以直接开指令草稿的座位。 */
function commandSeat(bannedBands, bandId = 'band_dance') {
  const h = makeMatch({ data: data3, mode: 'coop', humans: 2, bots: 0, seed: 11, fake: true, variant: 'tournament', bannedBands }).start();
  const ps = h.ps('p_0');
  h.m.round = 1;
  ps.bandId = bandId;
  ps.funds = 100;
  ps.offers = [];
  ps.commandDrafts = [];
  ps.recompute();
  beginCommandPrep(ps);
  return { h, ps };
}

test('投机骰子（skill_change_1）不会刷出赛事禁用的策略指令', () => {
  const banned = 'band_amiya';
  // 先证明没有禁用时这张牌确实会进池（否则下面的断言可能只是池子本来就空）。
  const plain = commandSeat([]);
  const plainPool = captureCommandPool(plain.ps, 'skill_change_1');
  assert.ok(plainPool.some((s) => bandOfSkill(plain.h.m.data, s.effectId) === banned), '普通房池里本来有这张');
  plain.h.m.dispose();

  const { h, ps } = commandSeat([banned]);
  const pool = captureCommandPool(ps, 'skill_change_1');
  assert.ok(pool.length > 0, '禁用一项后仍有其他可选指令');
  assert.equal(pool.some((s) => bandOfSkill(h.m.data, s.effectId) === banned), false, '被禁策略的指令不能出现在骰子里');
  h.m.dispose();
});

test('追随者们（skill_change_2 / prep 被动）不会刷出赛事禁用的策略指令', () => {
  const banned = 'band_amiya';
  const { h, ps } = commandSeat([banned], 'band_random');
  // 追随者们自己的休整期被动（gain_band_skill_from_pool_in_prep）就是二选一的指令草稿。
  commandPassive.onPrepStart(ps, commandSkill(ps), { round: ps.m.round });
  const draft = ps.commandDrafts.at(-1);
  assert.ok(draft, '追随者们开出指令草稿');
  assert.equal(draft.choiceId, 'skill_change_2');
  assert.ok(draft.cards.length > 0);
  assert.equal(draft.cards.some((id) => bandOfSkill(h.m.data, id) === banned), false, '被禁策略的指令不能出现在追随者们里');
  h.m.dispose();
});

test('被禁策略的指令不会出现在任何一条刷新路径上（池子统一过滤）', () => {
  const banned = 'band_amiya';
  const { h, ps } = commandSeat([banned], 'band_random');
  const bannedRow = h.m.gd.band(banned).skills[0].effectId;
  // 骰子（skill_change_1）和追随者们（skill_change_2 被动）都走 openSkillChangeDraft 的同一个池子。
  for (const choiceId of ['skill_change_1', 'skill_change_2']) {
    const pool = captureCommandPool(ps, choiceId);
    assert.equal(pool.some((s) => s.effectId === bannedRow), false, `${choiceId} 不含被禁策略的指令`);
  }
  h.m.dispose();
});
