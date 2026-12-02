// 「kitted 缺该干员时，面板仍显示已存的干员」——维护者要求的方向 ③。
//
// 背景：loadout.js 的 `diyLegal = sanitizeDiyPicks(st.diy, data, diyKitted)` 只要有一条不合规
// 就整体返回 {}，面板随之整块空白，玩家不知道为什么。修法是保留原 picks 供显示
// （diyDropped / diyShown），这里把这条行为锁住。
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sanitizeDiyPicks } from '../../public/js/ui/diyModel.js';

const LOADOUT = new URL('../../public/js/screens/loadout.js', import.meta.url);
const src = () => readFileSync(LOADOUT, 'utf8');

describe('自选编队：kitted 缺该干员时不静默丢弃', () => {
  test('sanitizeDiyPicks 确实会整体返回 {}（这是需要被兜住的行为）', () => {
    // 一个「数据里有、但 kitted 里没有」的选取：应当被整体判掉
    const picks = { 'chess_char_5_diy1_a': { charId: 'char_003_kalts', skillIndex: 2, uniEquipId: null } };
    const data = {
      chess: { char_003_kalts: { name: '凯尔希', tier: 6, prof: 'MEDIC', position: 'RANGED' } },
      backups: { units: { char_003_kalts: { name: '凯尔希' } } },
    };
    const kept = sanitizeDiyPicks(picks, data, []); // kitted 为空
    assert.deepEqual(kept, {}, 'kitted 为空时整份被丢弃 —— 正是「保存了却看不见」的来源');
  });

  test('loadout.js 会用原始 picks 兜底显示（diyShown），并标记 diyDropped', () => {
    const s = src();
    assert.match(s, /const diySaved = st\.diy \|\| \{\};/, '要留一份原始 picks');
    assert.match(s, /const diyDropped = ready && Object\.keys\(diySaved\)\.length > 0 && Object\.keys\(diyLegal\)\.length === 0/,
      '要能判断「有存但全被丢掉」');
    assert.match(s, /const diyShown = diyDropped \? diySaved : diyLegal;/,
      '显示层要回落到原始 picks，而不是空白');
    assert.match(s, /diyDeckPicks\(diyShown/, '卡片视图也要用兜底后的集合');
  });

  test('被丢弃时给玩家一条明确提示，而不是什么都不说', () => {
    const s = src();
    const i = s.indexOf("tab === 'diy' && diyDropped ? t('");
    assert.ok(i > 0, '提示要挂在 diy 页签 + diyDropped 上');
    assert.match(s.slice(i, i + 160), /不在本版可选范围内/, '提示要说明原因');
    // 提示行的样式也要跟着「锁定」态
    assert.match(s, /cx\('lo-note', \(locked \|\| diyDropped\) && 'is-locked'\)/, '提示要有锁定样式');
  });

  test('diyLegal 仍是校验过的集合（bad 标记与上报不受影响）', () => {
    const s = src();
    assert.match(s, /const diyLegal = ready \? sanitizeDiyPicks\(diySaved, diyData\(\), st\.diyKitted \|\| \[\]\) : \{\};/,
      'diyLegal 必须继续走 sanitize，不能被 raw 顶替');
  });
});
