// 「确认本局信息左上角出现两个难度」回归测试（维护者 2026-12-02）。
//
// 根因：ui/matchChrome.js 的 StepHeader 里有一段**重复的** `stephead__mode` 块，
// 两处都渲染 <DifficultyTag>，于是同一行出现两个难度；`${extra}` 也在模式条和右侧栏
// 各渲染一次。上游 0.4.1 只有一处（单个 stephead__mode，内里带 extra）。
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = () => readFileSync(new URL('../../public/js/ui/matchChrome.js', import.meta.url), 'utf8');

/** StepHeader 函数体（到下一个顶层 `export ` 之前）。 */
function stepHeaderBody(s) {
  const i = s.indexOf('export function StepHeader');
  assert.ok(i > 0, '找不到 StepHeader');
  const rest = s.slice(i + 10);
  const j = rest.search(/\nexport (function|const|class) /);
  return j < 0 ? rest : rest.slice(0, j);
}

describe('StepHeader 的难度只显示一次', () => {
  test('模板里只有一个 <DifficultyTag>', () => {
    const body = stepHeaderBody(src());
    const n = (body.match(/<\\\$\{DifficultyTag\}/g) || body.match(/DifficultyTag/g) || []).length;
    assert.equal(n, 1, `难度标签应只出现一次，实际 ${n} 次 —— 重复会让左上角出现两个难度`);
  });

  test('只有一个 stephead__mode 容器', () => {
    const body = stepHeaderBody(src());
    const n = (body.match(/stephead__mode/g) || []).length;
    assert.equal(n, 1, `stephead__mode 应只有一个，实际 ${n} 个`);
  });

  test('${extra} 只渲染一次（上游把它放在模式条里，不在右侧栏）', () => {
    const body = stepHeaderBody(src());
    const n = (body.match(/\$\{extra\}/g) || []).length;
    assert.equal(n, 1, `extra 应只渲染一次，实际 ${n} 次`);
    // 且它必须与难度在同一个容器内：模式条那一段要同时含 DifficultyTag 与 extra
    const seg = body.slice(body.indexOf('stephead__mode'), body.indexOf('</div>', body.indexOf('stephead__mode')));
    assert.match(seg, /extra/, 'extra 要和难度在同一个 stephead__mode 里');
  });
});
