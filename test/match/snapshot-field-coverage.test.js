// test/match/snapshot-field-coverage.test.js —— 护栏：**每个字段都必须被分类**（saved / special / derived / transient）。
//
// 为什么要有这条（维护者 2026-11-30：「断点续玩是不是没有保存随机骰子改变的策略，导致重启恢复成原来的策略」）：
//   snapshot.js 的头部一直写着「EVERY FIELD IS CLASSIFIED」，但**从来没有测试真的去检查这件事**。
//   于是 `command` / `commandMarks` / `commandDrafts` / `commandDiscounts` 四个字段
//   既不在 saved、也不在 derived / transient —— 它们就这样静默地从存档里消失了：
//   玩家用「投机骰子」换过的策略指令，重启后变回该策略的第一条。
//   `bondChoice`（开局禁盟约的二选一）和 `diyBring`（选择自编已确认的槽位）是同一类漏项。
//   这条护栏把「漏登记」变成一条会红的测试。
import test from 'node:test';
import assert from 'node:assert/strict';

import { MATCH_FIELDS, PLAYER_FIELDS } from '../../server/match/snapshot.js';
import { makeMatch } from './harness.js';

/** 某个对象上属于这个 spec 之外的字段。 */
function unclassified(obj, spec) {
  const known = new Set([...spec.saved, ...spec.special, ...spec.derived, ...spec.transient]);
  return Object.keys(obj).filter((k) => !known.has(k));
}

test('MATCH_FIELDS：构造函数产出的每个字段都被分类', () => {
  const h = makeMatch({ mode: 'coop', humans: 2, bots: 0, seed: 11, fake: false });
  const m = h.m;
  const left = unclassified(m, MATCH_FIELDS);
  m.dispose();
  assert.deepEqual(left, [], `未分类的 Match 字段（断点续玩会静默丢掉它们）：${left.join(', ')}`);
});

test('PLAYER_FIELDS：构造函数产出的每个字段都被分类', () => {
  const h = makeMatch({ mode: 'solo', humans: 1, bots: 0, seed: 12, fake: false });
  const ps = h.m.alivePlayers()[0];
  const left = unclassified(ps, PLAYER_FIELDS);
  h.m.dispose();
  assert.deepEqual(left, [], `未分类的 PlayerState 字段（断点续玩会静默丢掉它们）：${left.join(', ')}`);
});

test('四个分类两两不重叠（一个字段只能属于一类）', () => {
  for (const [name, spec] of [['MATCH_FIELDS', MATCH_FIELDS], ['PLAYER_FIELDS', PLAYER_FIELDS]]) {
    const kinds = ['saved', 'special', 'derived', 'transient'];
    const seen = new Map();
    for (const kind of kinds) {
      for (const k of spec[kind] || []) {
        assert.ok(!seen.has(k), `${name}.${k} 同时登记在 ${seen.get(k)} 和 ${kind}`);
        seen.set(k, kind);
      }
    }
  }
});
