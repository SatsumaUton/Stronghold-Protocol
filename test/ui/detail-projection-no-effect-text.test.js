// test/ui/detail-projection-no-effect-text.test.js —— 干员卡的「盟约投影」说明不再附效果原文
// （维护者 2026-12-10：「只收掉效果原文」）。
//
// 这条说明现在只写「盟约投影：视为【X】盟约成员」+ 生效标签。以前它还会用
// bondEffectRecord 解析策略替换后的效果、退回投影 desc / 盟约原文，在卡面多画一段长文字。
// 效果看盟约条即可；服务端 `_echoProjectionInfo` 仍照旧给 desc / effectId（buff 栏、
// 已获祝福、战斗都在用），只是干员卡这里不再渲染。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PANEL = readFileSync(join(ROOT, 'public/js/ui/detailPanel.js'), 'utf8');

function projectionLine() {
  const i = PANEL.indexOf('export function ProjectionLine');
  assert.ok(i >= 0, '要有 ProjectionLine');
  return PANEL.slice(i, PANEL.indexOf('\n}', i));
}

test('ProjectionLine 不再渲染效果原文（desc / bondEffectRecord 都收掉）', () => {
  const body = projectionLine();
  assert.doesNotMatch(body, /bondEffectRecord/, '不再按策略替换解析效果');
  assert.doesNotMatch(body, /\bdesc\b/, '不再取投影 / 盟约的效果原文');
  assert.doesNotMatch(body, /RichText/, '不画效果正文');
});

test('标签与生效措辞保留：仍写「视为【X】盟约成员」+ 生效中 / 部署后生效', () => {
  const body = projectionLine();
  assert.match(body, /t\('盟约投影：视为【\{bond\}】盟约成员', \{ bond: bond\.name \}\)/, '说明文字还在');
  assert.match(body, /onBoard \? t\('生效中'\) : t\('部署后生效'\)/, '两种措辞都还在');
  assert.match(body, /data-projection=\$\{bondId\}/, '仍挂 data-projection 方便其他界面定位');
});

test('不再引用 bondEffect.js（import 也一并收掉，避免未使用导入）', () => {
  assert.doesNotMatch(PANEL, /from '\.\/bondEffect\.js'/, '没有别的用途就不该再导入');
});
