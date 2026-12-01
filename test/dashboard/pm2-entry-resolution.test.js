// test/dashboard/pm2-entry-resolution.test.js —— dashboard 必须以 SYSTEM 身份也能找到 pm2
// （维护者 2026-12-01：「无法读取 pm2 进程列表（pm2 未运行？）」—— 但 pm2 明明在跑）。
//
// 根因：`PM2_JS` 以前只用 `process.env.APPDATA` 推导：
//     path.join(APPDATA, 'npm', 'node_modules', 'pm2', 'bin', 'pm2')
//   而 dashboard 是由 pm2 以 **SYSTEM** 身份拉起的（系统计划任务 SP-PM2-Resurrect）。
//   SYSTEM 的 APPDATA 指向 C:\Windows\system32\config\systemprofile\AppData\Roaming，
//   那里没有 pm2；pm2 实际装在 C:\Users\<用户>\AppData\Roaming\npm\... 。
//   于是 `node <不存在的路径> jlist` 报错 → 列表为空 → 控制台误报「pm2 未运行？」。
//
// 修法：按候选顺序逐个探测真实存在的那一个（SP_PM2_JS → APPDATA → USERPROFILE →
//       各用户目录 → PATH），并让错误提示说明**真实原因**而不是笼统的「pm2 未运行」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../../dashboard/server.js', import.meta.url), 'utf8');

test('PM2 入口按候选路径探测，不再只认 APPDATA', () => {
  assert.match(SRC, /function resolvePm2Js\(\)/, '要有 resolvePm2Js 候选探测');
  const body = SRC.slice(SRC.indexOf('function resolvePm2Js()'), SRC.indexOf('const PM2_JS = resolvePm2Js()'));
  // 必须包含每一种候选来源
  assert.match(body, /SP_PM2_JS/, '① 显式指定的环境变量优先');
  assert.match(body, /process\.env\.APPDATA[\s\S]{0,80}npm[\s\S]{0,40}pm2/, '② 进程自己的 APPDATA');
  assert.match(body, /process\.env\.USERPROFILE/, '③ USERPROFILE（SYSTEM 身份时是 systemprofile）');
  assert.match(body, /Users/, '④ 各用户目录（SYSTEM 身份时的关键兜底）');
  assert.match(body, /process\.env\.PATH/, '⑤ PATH 里的 npm 全局 bin');
  // 必须真的探测存在性，而不是取第一个就返回
  assert.match(body, /fs\.existsSync\(p\)/, '要逐个用 fs.existsSync 探测');
});

test('不再出现「只用 APPDATA 推导」的旧写法（那正是 SYSTEM 下失败的写法）', () => {
  assert.doesNotMatch(SRC, /const PM2_JS = process\.env\.SP_PM2_JS\s*\n?\s*\|\| require\('node:path'\)\.join\(process\.env\.APPDATA/,
    '旧的单一路径推导必须已被替换');
});

test('错误提示说明真实原因，不再一律甩「pm2 未运行？」', () => {
  const i = SRC.indexOf('error: list ? null');
  assert.ok(i > 0, '要能找到那处错误提示');
  const block = SRC.slice(i, i + 700);
  assert.match(block, /PM2_AVAILABLE/, '要区分「入口找不到」和「入口找到了但 jlist 失败」');
  assert.equal(/'无法读取 pm2 进程列表（pm2 未运行？）'/.test(block), false,
    '旧的误导性文案必须已被替换');
  assert.match(block, /找不到 pm2 的可执行入口/, '入口找不到时要说清楚是这个原因');
  assert.match(block, /SP_PM2_JS/, '要提示可以用 SP_PM2_JS 指定');
});

test('pm2 入口的存在性在启动时算一次（供提示使用）', () => {
  assert.match(SRC, /const PM2_AVAILABLE = \(\(\) => \{[\s\S]{0,160}fs\.existsSync\(PM2_JS\)/, 'PM2_AVAILABLE 要真实探测');
});

// ─────────────────────────────────────────────────────────────────────────────
// 维护者 2026-12-01：「刚刚提示 pm2 可执行入口找到了，但 jlist 读取失败」。
// 实测 `node <pm2> jlist` 只要 0.8 秒、输出 300+ KB，所以 8 秒本来是够的 ——
// 失败是**偶发**的（守护进程正忙 / 那一瞬间 fork 太慢）。一次失败就把整块面板
// 判成「pm2 没运行」太脆，必须重试 + 沿用上一次成功的列表。
// ─────────────────────────────────────────────────────────────────────────────
test('jlist 有超时上限、失败重试一次，并沿用上一次成功的列表', () => {
  const i = SRC.indexOf('function pm2JlistOnce()');
  assert.ok(i > 0, '要拆出单次调用 pm2JlistOnce');
  const block = SRC.slice(SRC.indexOf('function pm2Jlist()'), SRC.indexOf('async function probe('));
  assert.match(block, /for \(let attempt = 1; attempt <= 2/, '失败要重试一次');
  assert.match(block, /lastPm2List/, '要留下上一次成功的列表');
  assert.match(block, /stale: true/, '沿用旧列表时必须标记 stale');
  assert.match(block, /return \{ list: null, error: lastPm2Error/, '两次都失败才真的返回空');
});

test('jlist 的超时从 8 秒放宽到 25 秒（30 个应用的输出更大）', () => {
  const i = SRC.indexOf('function pm2JlistOnce()');
  const block = SRC.slice(i, i + 900);
  assert.match(block, /timeout:\s*25000/, '超时要是 25 秒');
  assert.doesNotMatch(block, /timeout:\s*8000/, '旧的 8 秒必须已改掉');
});

test('jlist 失败时把 pm2 自己的 stderr 带出来，而不是吞掉', () => {
  const i = SRC.indexOf('function pm2JlistOnce()');
  const block = SRC.slice(i, i + 900);
  assert.match(block, /stderr/, '要读 stderr');
  assert.match(block, /error:\s*why/, '要把真实原因放进 error');
});

test('页面拿得到「这份数据是上次已知」的标记', () => {
  assert.match(SRC, /pm2Stale:\s*!!pm2\.stale/, '快照要带 pm2Stale，前端才能标注');
});
