// test/ui/detail-projection-onboard.test.js —— 整备区的干员，干员信息界面里**不该**有盟约投影的描述
// （维护者 2026-11-30：「我看整备区的干员在干员信息界面中还有关于盟约投影的描述」）。
//
// 规则：投影是「**场上**己方干员都算它的成员」。没上场的干员（整备区第 7 行 / 临时区第 8 行）
//   在服务端本来就不吃投影 —— `match/effectsMeta.js` 的 `ctx.pieceBonds` 按 `ps.find().area === 'board'`
//   决定要不要把投影那条塞进这块棋子的盟约列表，`match/bondsMeta.js` 的 membership 对 hand 集合也传 null。
//   但卡面上曾经**无视**这个位置，任何干员都画一行「盟约投影：视为【X】盟约成员」——
//   于是玩家在整备区看到一行服务端并不承认的说明。
//
// 修法：ChessDetail 渲染 ProjectionLine 时**重新带上 `onBoard`**，与盟约条上的「投影」角标同一口径。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const PANEL = read('public/js/ui/detailPanel.js');

/** 去掉注释（注释里会提到旧写法）。 */
const code = PANEL.replace(/\/\*[\s\S]*?\*\//g, '').split('\n')
  .map((l) => (l.trim().startsWith('//') ? '' : l))
  .join('\n');

test('渲染投影说明时带上了 onBoard 条件', () => {
  const m = /<\\?\$?\{?ProjectionLine[^>]*>/.exec(code);
  assert.ok(m, '要能找到 <ProjectionLine ... /> 的渲染点');
  // 找到那一整行
  const line = code.split('\n').find((l) => l.includes('ProjectionLine') && l.includes('/>'));
  assert.ok(line, '要找到自闭合的那一行');
  assert.match(line, /onBoard/, 'ProjectionLine 的渲染条件必须包含 onBoard（整备区不画）');
});

test('条件写法是「有投影 + 有 projection 数据 + 在场上」三者同时成立', () => {
  const line = code.split('\n').find((l) => l.includes('ProjectionLine') && l.includes('/>'));
  assert.match(line, /projectedBond\s*&&\s*projection\s*&&\s*onBoard/, '三个条件缺一不可');
});

test('与盟约角标同一口径（角标本来就只在场上打）', () => {
  assert.match(code, /projected=\$\{onBoard \? projectedBond : null\}/,
    '盟约条的「投影」角标只在场上打，说明行必须一致');
});

test('onBoard 判定：场上 9–12 行，整备区 7 / 临时区 8 都不算', () => {
  // 与 detailPanel 里那段等价
  const onBoardOf = (piece, unit) => {
    const row = Number(piece?.row);
    if (Number.isInteger(row)) return row >= 9 && row <= 12;
    if (piece && typeof piece.area === 'string') return piece.area === 'board';
    return !!unit;
  };
  assert.equal(onBoardOf({ row: 9 }, null), true);
  assert.equal(onBoardOf({ row: 12 }, null), true);
  assert.equal(onBoardOf({ row: 7 }, null), false, '整备区');
  assert.equal(onBoardOf({ row: 8 }, null), false, '临时区');
  assert.equal(onBoardOf({ area: 'board' }, null), true);
  assert.equal(onBoardOf({ area: 'hand' }, null), false, '整备区');
  assert.equal(onBoardOf({ area: 'temp' }, null), false, '临时区');
});

test('ProjectionLine 的注释不再声称「商店/备战区也显示」', () => {
  // 旧注释写的是「商店 / 备战区的卡片写『部署后生效』（2026-11-07 晚：描述卡片上也要能看到投影）」，
  // 与现在的规则相反，留着会误导下一个维护者。
  const docBlock = PANEL.slice(PANEL.indexOf('「盟约投影」的效果条目'), PANEL.indexOf('export function ProjectionLine'));
  assert.doesNotMatch(docBlock, /描述卡片上也要能看到投影/, '过时的说法要删掉');
});
