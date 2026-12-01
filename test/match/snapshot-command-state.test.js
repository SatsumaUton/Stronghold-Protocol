// test/match/snapshot-command-state.test.js —— 「投机骰子」换掉的策略指令必须进存档
// （维护者 2026-11-30：「断点续玩是不是没有保存随机骰子改变的策略，导致重启恢复成原来的策略」）。
//
// 根因：`bandId` 一直是存的（PLAYER_FIELDS.saved），但 `command*` 这组**从来没被分类过** ——
//   既不在 saved，也不在 derived / transient（那条「每个字段都必须分类」的规则一直没覆盖它们）。
//   于是读档回来 `ps.command` 是构造函数给的 null，`syncCommand()` 一看就**重建**
//   从该策略第一条指令开始的初始状态：
//     · 骰子（`openSkillChangeDraft` 的 skill_change_1）换过的指令 → 退回第一条；
//     · 已解锁的升级、本回合已用次数 → 归零；
//     · `commandDiscounts`（按次数打折）→ 丢失；
//     · `commandMarks`（指令留下的箱子 / 标记）→ 丢失；
//     · `commandDrafts`（骰子开了还没选的三张）→ 丢失（重启等于白送一次重摇）。
//   玩家看到的就是「重启后恢复正常策略」。
import test from 'node:test';
import assert from 'node:assert/strict';

import { PLAYER_FIELDS, snapshotMatch, restoreMatch } from '../../server/match/snapshot.js';
import { makeMatch } from './harness.js';
import { createRngFromState } from '../../server/sim/rng.js';

const FIELDS = ['command', 'commandMarks', 'commandDrafts', 'commandDiscounts'];

test('四个指令状态字段都必须分类（saved 或 live 之一）—— 以前它们哪儿都不在', () => {
  for (const k of FIELDS) {
    assert.ok(PLAYER_FIELDS.saved.includes(k), `${k} 必须进存档`);
  }
});

test('存档里真的带着换过的指令（不只是常量表里有）', () => {
  const h = makeMatch({ mode: 'solo', humans: 1, bots: 0, seed: 7, fake: false });
  const m = h.m;
  const ps = m.alivePlayers()[0];
  ps.bandId = 'band_bldsk';
  ps.command = {
    bandId: 'band_bldsk', currentEffectId: 'SWAPPED_EFFECT', swapped: true,
    records: { SWAPPED_EFFECT: { currentCost: 1, used: 2, round: 5, readyRound: 0, totalUsed: 3 } },
  };
  ps.commandMarks = [{ id: 'mark1', round: 5 }];
  ps.commandDrafts = [{ id: 'command.1', choiceId: 'skill_change_1', cards: ['a', 'b', 'c'] }];
  ps.commandDiscounts = [{ remaining: 2, amount: 3 }];
  m.phase = 'PREP';
  m.round = 5;
  const doc = snapshotMatch(m);
  assert.ok(doc, '应当能存档');
  const p = doc.players.find((x) => x.playerId === ps.playerId);
  assert.ok(p, '要有这个玩家的记录');
  const f = p.f || {};
  assert.equal(f.command && f.command.currentEffectId, 'SWAPPED_EFFECT', '换过的指令必须原样存下');
  assert.equal(f.command.swapped, true, '「已换过」标记也要存（否则 UI 显示成初始指令）');
  assert.deepEqual(f.commandMarks, [{ id: 'mark1', round: 5 }], '指令标记（箱子等）要存');
  assert.deepEqual(f.commandDrafts, [{ id: 'command.1', choiceId: 'skill_change_1', cards: ['a', 'b', 'c'] }],
    '开出来没选的骰子要不存，否则重启能白摇一次');
  assert.deepEqual(f.commandDiscounts, [{ remaining: 2, amount: 3 }], '打折次数要存');
  m.dispose();
});

// ★ 下面这条用**真实的 act3autochess@V3_1 策略数据**跑端到端（线上默认版本就是它，61 个策略全带指令链）。
//   仓库根的 data/bands.json 没有 skills，用它验不出问题 —— 第一版测试就是因此假绿的。
//
//   修复前的实测结果：骰子换过的 `aceffect_band_22_swapped` 读档后变回第一条 `aceffect_band_22`。
test('真实数据：骰子换过的指令读档后仍是换过的那条，syncCommand 也不会重置', async () => {
  const { syncCommand } = await import('../../server/match/bandCommands.js');
  const { readFileSync } = await import('node:fs');
  const V3 = JSON.parse(readFileSync(new URL('../../data/versions/act3autochess-v3_1/bands.json', import.meta.url), 'utf8'));
  const BAND = 'band_amiya';
  assert.ok(V3[BAND] && V3[BAND].skills && V3[BAND].skills.length, `前提：${BAND} 在 V3_1 里有指令链`);
  const FIRST = V3[BAND].skills[0].effectId;
  const SWAPPED = `${FIRST}_swapped`;

  const h = makeMatch({ mode: 'solo', humans: 1, bots: 0, seed: 7, fake: false });
  const m = h.m;
  const ps = m.alivePlayers()[0];
  m.gd.raw = { ...m.gd.raw, bands: V3 };
  ps.bandId = BAND;
  syncCommand(ps);
  assert.equal(ps.command.currentEffectId, FIRST, '前提：初始是第一条指令');
  // 骰子（投机骰子 skill_change_1）把它换成另一条
  ps.command.currentEffectId = SWAPPED;
  ps.command.swapped = true;
  m.phase = 'PREP';
  m.round = 5;
  const doc = snapshotMatch(m);
  const pid = ps.playerId;
  m.dispose();
  assert.ok(doc, '前提：拿到存档');

  const h2 = makeMatch({ mode: 'solo', humans: 1, bots: 0, seed: 7, fake: false });
  const m2 = h2.m;
  m2.gd.raw = { ...m2.gd.raw, bands: V3 };
  assert.ok(restoreMatch(m2, doc, { createRngFromState }) !== false, '读档应当成功');
  const ps2 = m2.players.get(pid);
  assert.equal(ps2.command && ps2.command.currentEffectId, SWAPPED,
    '读档后必须仍是骰子换过的那条（修复前这里是第一条，正是玩家看到的「恢复成原来的策略」）');
  assert.equal(ps2.command.swapped, true, '「已换过」标记要保住');
  syncCommand(ps2);
  assert.equal(ps2.command.currentEffectId, SWAPPED, '每个准备阶段都会跑的 syncCommand 不得重置它');
  m2.dispose();
});

test('反过来：换了策略（bandId 变了）才允许重建指令 —— 这是正常的换策略路径', async () => {
  const { syncCommand } = await import('../../server/match/bandCommands.js');
  const bandId = 'band_skills_stub2';
  const skills = [{ effectId: 'NEW_FIRST', name: '新策略第一条', desc: '', cost: 1, type: 'ACTIVE', unlockType: 'none' }];
  const band = { bandId, skills };
  const ps = {
    bandId,
    command: { bandId: 'band_old', currentEffectId: 'OLD_SKILL', swapped: true, records: {} },
    m: { round: 5 },
    shop: { level: 1 },
    stats: { gold: 0 },
    bonds: {},
    gd: { band: (id) => (id === bandId ? band : null), raw: { bands: { [bandId]: band } } },
    dirty() {},
  };
  syncCommand(ps);
  assert.equal(ps.command.currentEffectId, 'NEW_FIRST', '换策略后应当从新策略的第一条开始');
  assert.equal(ps.command.bandId, bandId);
});