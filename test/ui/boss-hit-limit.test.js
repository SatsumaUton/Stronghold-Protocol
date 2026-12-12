// test/ui/boss-hit-limit.test.js —— boss 回合的悬浮限伤提示（2026-12-12）。
//
// 规则本身没变：boss / 隐藏核心战斗里，单次伤害达到限值会被**取消**（0 伤害），不是只扣到上限
// （shared/constants.js BOSS_HIT_LIMIT，docs/research/11-limits-official.md §2）。
// 这里钉住客户端的显示判定：普通模式的 boss / 隐藏核心回合显示 300000；深渊回响显示服务端
// m.public.echo.hitLimit（0 = 管理员关闭）；普通回合不显示。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOSS_HIT_LIMIT, PHASE } from '../../shared/constants.js';
import { isBossRoundPub, bossHitLimitOf, exactHitLimit } from '../../public/js/ui/bossHitLimit.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

test('普通模式：boss / 隐藏核心回合显示官方限伤，普通回合不显示', () => {
  const boss = { round: 14, bossRound: 14, hiddenRound: 15 };
  assert.equal(isBossRoundPub(boss), true);
  assert.equal(bossHitLimitOf(boss), BOSS_HIT_LIMIT);
  const hidden = { round: 15, bossRound: 14, hiddenRound: 15 };
  assert.equal(isBossRoundPub(hidden), true);
  assert.equal(bossHitLimitOf(hidden), BOSS_HIT_LIMIT);
  assert.equal(isBossRoundPub({ round: 13, bossRound: 14, hiddenRound: 15 }), false);
  assert.equal(bossHitLimitOf({ round: 13, bossRound: 14, hiddenRound: 15 }), null);
});

test('深渊回响：用服务端下发的当前限伤，非 boss 回合不显示', () => {
  const boss = { round: 25, bossRound: 14, echo: { deepecho: true, bossRound: true, hitLimit: 450000 } };
  assert.equal(isBossRoundPub(boss), true);
  assert.equal(bossHitLimitOf(boss), 450000);
  const normal = { round: 20, bossRound: 14, echo: { deepecho: true, bossRound: false, hitLimit: 300000 } };
  assert.equal(isBossRoundPub(normal), false);
  assert.equal(bossHitLimitOf(normal), null);
  // 深潜的 boss 界面已经开了、echo.bossRound 还没刷新：按阶段兜底，仍然给当前限伤
  assert.equal(bossHitLimitOf({ round: 25, echo: { deepecho: true, hitLimit: 600000 } }, PHASE.FINAL_ASSAULT), 600000);
});

test('管理员关闭限伤：显示「已关闭」，而不是数字', () => {
  const off = { round: 25, bossRound: 14, echo: { deepecho: true, bossRound: true, hitLimit: 0 } };
  assert.equal(bossHitLimitOf(off), 0, '0 是要显示的状态，不是「没有」');
  assert.equal(exactHitLimit(300000), '300,000');
  assert.equal(exactHitLimit(1723456), '1,723,456');
});

test('对局页挂上提示组件，四种语言都有文案', () => {
  const game = read('public/js/screens/game.js');
  assert.match(game, /import \{ BossHitLimit \} from '\.\.\/ui\/bossHitLimit\.js'/, '对局页要引入提示组件');
  assert.match(game, /<\$\{BossHitLimit\} pub=\$\{pub\} phase=\$\{phase\} \/>/, '提示要挂在对局 HUD 上');
  const ui = read('public/js/ui/bossHitLimit.js');
  assert.match(ui, /data-testid="boss-hit-limit"/, '要有可测试的标记');
  assert.match(ui, /t\('BOSS 回合限伤'\)/, '标题');
  assert.match(ui, /t\('关闭限伤提示'\)/, '关闭按钮的无障碍名称');
  const css = read('public/css/screens/match-popups.css');
  assert.match(css, /\.bhlimit\s*\{[^}]*position:\s*fixed/s, '提示是悬浮框');
  assert.match(css, /\.bhlimit__v/, '限伤数字的样式');
  for (const lang of ['en', 'ja', 'ko', 'zh-TW']) {
    const cat = JSON.parse(read(`public/i18n/${lang}.json`));
    for (const k of ['BOSS 回合限伤', '单次伤害达到或超过这个数值会被取消，不是只扣到上限。', '本回合不做单次伤害上限限制。', '关闭限伤提示', '已关闭']) {
      assert.equal(typeof cat[k], 'string', `${lang} 缺少「${k}」`);
      assert.ok(cat[k].length > 0, `${lang} 的「${k}」是空的`);
    }
  }
});
