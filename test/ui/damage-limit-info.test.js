// test/ui/damage-limit-info.test.js — 「深渊回响」本局信息里的「本回合限伤」数值（2026-12-12）。
//
// 玩家要求：在「本局信息」里看到每回合的限伤数值。服务端在 m.public.echo.hitLimit 里下发
// （300000 × 本回合血量缩放；关闭限伤时为 0），客户端 InfoTab 用 fmtNum 显示，
// 0 显示「关闭」，并带一句「达到该值会被取消，不是只扣到该值」的说明。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

test('本局信息（深渊回响）：渲染本回合限伤，关闭时显示「关闭」', () => {
  const drawer = read('public/js/ui/enemyDrawer.js');
  assert.match(drawer, /data-testid="echo-hit-limit"/, '本局信息要有限伤行');
  assert.match(drawer, /pub\.echo\.hitLimit/, '数值来自 m.public.echo.hitLimit');
  assert.match(drawer, /fmtNum\(pub\.echo\.hitLimit\)/, '数字要按界面格式显示');
  assert.match(drawer, /t\('本回合限伤：\{n\}', \{ n: fmtNum\(pub\.echo\.hitLimit\) \}\)/, '有数值时的文案');
  assert.match(drawer, /t\('本回合限伤：关闭'\)/, '关闭限伤时的文案');
  assert.match(drawer, /单次对领袖的伤害达到该值会被取消（不是只扣到该值）。/, '要有取消而非钳制的说明');
});

test('本回合限伤的四套语言包齐全', () => {
  for (const f of ['en', 'ja', 'ko', 'zh-TW']) {
    const pack = JSON.parse(read(`public/i18n/${f}.json`));
    for (const key of ['本回合限伤：{n}', '本回合限伤：关闭', '单次对领袖的伤害达到该值会被取消（不是只扣到该值）。']) {
      assert.ok(Object.hasOwn(pack, key), `${f} 缺 ${key}`);
      assert.equal(typeof pack[key], 'string');
      assert.ok(pack[key].length > 0);
    }
  }
});
