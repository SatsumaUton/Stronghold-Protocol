// test/ui/join-entry-stuck.test.js —— 玩家反馈：「在『确认本局信息』界面误关窗口后重开，
// 一直卡在『正在进入深潜』加载界面，回不去大厅，存档也放弃不了」。
//
// 这一页钉住两件事（服务端那一半见 test/persist/saved-run-create-guard.test.js）：
//
//   1) **不能永久停在 entering**。`/r/CODE` 深链的待加入（`ui.pendingJoin`）会等账号恢复
//      （`__SP_ACCOUNT_RESUME_PENDING`）。旧代码在这里有两个死胡同：
//        · 等恢复时每 350 ms 也消耗一次重试次数，14 秒就耗尽；
//        · 耗尽那一支只是 `pendingJoinTries = 0; return;` —— 不清 `pendingJoin`，
//          路由便永远停在 `entering`（画面正是「正在进入深潜…」）。
//      现在：等恢复不计数（`retry(false)`），另有一条整体时长上限；到上限一律
//      `clearPendingJoin()` + 明确提示，让页面回到大厅。
//
//   2) **`__SP_ACCOUNT_RESUME_PENDING` 必须有看门狗**。这个标记为真时深链不会去 room.join。
//      以前有几条早退路径只把它设成 true、从不清理（令牌迟到 / 恢复重试放弃），
//      深链就等一个永远不会结束的恢复。现在所有写入都走 `setResumePending`，30 秒兜底。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

const TIMEOUT_TOAST = '进入房间超时，已返回大厅。若对局还在，请在大厅右上角点「恢复对局」。';

test('main.js：待加入有整体时长兜底，到点清掉 pendingJoin 并提示回大厅', () => {
  const src = read('public/js/main.js');
  assert.match(src, /const WAIT_RESUME_MS = 40_000;/, '要有整体时长上限（覆盖一次账号恢复的最坏耗时）');
  assert.match(src, /let pendingJoinSince = 0;/, '要记住这次待加入是什么时候开始的');
  assert.match(src, /pendingJoinSince = 0;/, '清掉待加入时同时归零');
  assert.match(src, /const giveUp = \(\) => \{\s*clearPendingJoin\(\);/,
    '到上限必须清掉 pendingJoin，否则路由永远停在 entering');
  assert.ok(src.includes(`toast(t('${TIMEOUT_TOAST}'), 'warn', { ttl: 10000 })`),
    '要给玩家一句明确的下一步（大厅右上角「恢复对局」）');
});

test('main.js：等账号恢复不消耗重试次数；旧「耗尽后重置计数就 return」的死胡同已删除', () => {
  const src = read('public/js/main.js');
  // 注释里正好引用了旧代码作为反例 —— 只看代码行
  const code = src.split('\n')
    .filter((l) => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*')).join('\n');
  assert.match(code, /if \(window\.__SP_ACCOUNT_RESUME_PENDING\) \{ retry\(false\); return; \}/,
    '等恢复时传 count=false，别把 40 次上限烧在「还在等」上');
  assert.match(code, /const retry = \(count = true\) => \{/, 'retry 要区分这次等不算数');
  assert.doesNotMatch(code, /pendingJoinTries = 0; return;/, '旧代码这里既不重试也不清 pendingJoin，正是卡死的原因');
  assert.match(code, /if \(pendingJoinTries >= MAX_TRIES\) \{ giveUp\(\); return; \}/, '计数到上限也要走同一个收尾');
});

test('accountObserver.js：__SP_ACCOUNT_RESUME_PENDING 有唯一写入口 + 看门狗', () => {
  const src = read('public/js/ui/accountObserver.js');
  assert.match(src, /function setResumePending\(on\) \{/, '唯一写入口');
  assert.match(src, /const RESUME_PENDING_MAX_MS = 30_000;/,
    '看门狗要长于一次恢复请求的最坏耗时（6+8+8 秒）');
  assert.match(src, /resumePendingTimer = setTimeout\(\(\) => \{[\s\S]*?window\.__SP_ACCOUNT_RESUME_PENDING = false;/,
    '置 true 时必须挂一个到点清除的定时器');
  // 三条会「设了 true 就不回来」的早退路径，现在都必须主动清掉
  assert.match(src, /if \(autoAttempts >= 4\) \{ autoWanted = false; setResumePending\(false\);/,
    '重试放弃时清标记');
  assert.match(src, /autoWanted = false;\s*setResumePending\(false\); log\('not-ready-gave-up'\);?/,
    'NOT_READY 放弃时清标记');
  assert.match(src, /if \(!window\.__SP_ACCOUNT_USER\) \{\s*autoWanted = false;\s*setResumePending\(false\);/,
    '确认没有账号时清标记（只是令牌晚到则交给看门狗）');
  assert.match(src, /setResumePending\(false\);\s*resumePromise = null;/,
    'requestAccountResume 的 finally 也要走同一个入口');
});

test('超时提示的文案进了四个语言包（i18n 提取器只认直接写在 t() 里的字面量）', () => {
  for (const lang of ['en', 'ja', 'ko', 'zh-TW']) {
    const pack = JSON.parse(read(`public/i18n/${lang}.json`));
    assert.ok(typeof pack[TIMEOUT_TOAST] === 'string' && pack[TIMEOUT_TOAST].length > 0,
      `${lang}.json 缺少「进入房间超时」提示`);
  }
});
