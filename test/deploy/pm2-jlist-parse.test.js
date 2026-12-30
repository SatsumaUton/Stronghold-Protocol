// test/deploy/pm2-jlist-parse.test.js —— 运维脚本必须能在 5.1 下解析 pm2 状态
//
// 背景（2026-12-04）：`pm2 jlist` 输出里存在**只差大小写**的对象键：
//   username / USERNAME（一直都有）、Path / PATH（晚近的 pm2 / Windows 更新后新增）。
// 三个计划任务脚本（rolling-restart / env-reload / restart-watch）跑在
// WindowsPowerShell 5.1 上，它拒绝这种 JSON：
//   ConvertFrom-Json: 无法转换 JSON 字符串，因为它包含具有不同大小写的键（Path/PATH）
// 而 -AsHashtable 是 PowerShell 7 的参数，5.1 直接用不了。
//
// 后果不是报错，是**静默失效**：
//   rolling-restart.log 每轮只剩 "pm2 json unreadable -> skip" → 空闲节点永远不重启，
//   server/ 的修复迟迟不生效；restart-watch.log 里的重启计数一次都没写出来。
//
// 修法：改为由 deploy/_pm2-probe.cjs（Node 的 JSON.parse 接受重复键，取后者）解析一次，
// 只输出脚本需要的字段。这里把「解析器真的能解析带大小写重复键的 pm2 输出」
// 和「三个脚本都用它、没有退回 -AsHashtable / 写死键名的 -replace」一起锁住。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, unlinkSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
// 断言只看**代码**：这几个脚本的注释里正是写着「以前用 -AsHashtable / 写死键名」，
// 按原文断言会把修好之后的说明文字当成残留。PowerShell 的单行注释就是 `#`，
// 本项目这几个脚本没有块注释和跨行字符串，逐行去掉 `#` 开头的行即可。
const readCode = (p) =>
  read(p)
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
const PROBE = 'deploy/_pm2-probe.cjs';
const FIXTURES = join(ROOT, 'test', '.tmp-deploy-fixtures');

// 一份尽量贴近真实 pm2 的最小样本：pm2_env 里同时有 username/USERNAME 和 Path/PATH，
// 并且 env 里也有同名的 PATH（这就是线上 jlist 的形状）。
const PM2_JLIST = [
  {
    name: 'node-1',
    pm2_env: {
      name: 'node-1',
      username: 'Administrator',
      USERNAME: 'Administrator',
      Path: 'C:\\Windows\\system32',
      PATH: 'C:\\Windows\\system32;D:\\nodejs',
      pm_uptime: 1796315724843,
      status: 'online',
      restart_time: 3,
      env: { PORT: '3001', Path: 'C:\\Windows\\system32', PATH: 'C:\\Windows\\system32;D:\\nodejs', SP_BOT_STRATEGY: 'adaptive' },
    },
  },
  { name: 'dashboard', pm2_env: { name: 'dashboard', status: 'online', pm_uptime: 1796315761416, restart_time: 1, env: {} } },
];

let seq = 0;
function fixturePath(tag) {
  mkdirSync(FIXTURES, { recursive: true });
  return join(FIXTURES, `${tag}-${process.pid}-${seq++}.json`);
}
function writeJlist(tag, apps) {
  const file = fixturePath(tag);
  writeFileSync(file, JSON.stringify(apps, null, 2), 'utf8');
  return file;
}
function cleanup(file) {
  try { unlinkSync(file); } catch { /* already gone */ }
}
test.after(() => {
  // 整个临时目录一起收：别把空的 fixtures 目录留在仓库里
  try { rmSync(FIXTURES, { recursive: true, force: true }); } catch { /* ignore */ }
});

function runProbe(file, ...keys) {
  return JSON.parse(execFileSync(process.execPath, [join(ROOT, PROBE), file, ...keys], { encoding: 'utf8' }));
}

test('探针能解析带大小写重复键的 pm2 jlist（5.1 的 ConvertFrom-Json 不能）', () => {
  const file = writeJlist('ok', PM2_JLIST);
  try {
    const rows = runProbe(file);
    assert.equal(rows.length, 2, '两个应用都要出现');
    const n1 = rows.find((r) => r.name === 'node-1');
    assert.ok(n1, 'node-1 必须在结果里');
    assert.equal(n1.uptime, 1796315724843, 'pm_uptime 要原样带出（rolling-restart 用它判断新旧代码）');
    assert.equal(n1.status, 'online');
    assert.equal(n1.restartTime, 3);
    assert.deepEqual(n1.env, {}, '没要求 env 键时不输出任何环境变量');
  } finally {
    cleanup(file);
  }
});

test('探针只输出被要求的环境变量键（PATH 那种长值不跟着走）', () => {
  const file = writeJlist('env', PM2_JLIST);
  try {
    const rows = runProbe(file, 'SP_BOT_STRATEGY', 'SP_SHUTDOWN_TIMEOUT_MS');
    const n1 = rows.find((r) => r.name === 'node-1');
    assert.deepEqual(Object.keys(n1.env), ['SP_BOT_STRATEGY'], '只应有被要求且真的存在的键');
    assert.equal(n1.env.SP_BOT_STRATEGY, 'adaptive');
  } finally {
    cleanup(file);
  }
});

test('探针在 JSON 损坏时明确失败，不静默返回空', () => {
  const file = fixturePath('bad');
  writeFileSync(file, '{"apps": [', 'utf8');
  try {
    assert.throws(
      () => execFileSync(process.execPath, [join(ROOT, PROBE), file], { encoding: 'utf8', stdio: 'pipe' }),
      /cannot parse pm2 jlist/,
    );
  } finally {
    cleanup(file);
  }
});

test('探针缺少参数时明确失败', () => {
  assert.throws(
    () => execFileSync(process.execPath, [join(ROOT, PROBE)], { encoding: 'utf8', stdio: 'pipe' }),
    /usage: node deploy\/_pm2-probe\.cjs/,
  );
});

test('三个运维脚本都改走探针，没有残留 -AsHashtable / 写死键名的 -replace', () => {
  for (const [path, why] of [
    ['deploy/rolling-restart.ps1', '空闲节点重启（server/ 改动生效的唯一自动通道）'],
    ['deploy/env-reload.ps1', '环境变量变更后的 reload'],
    ['deploy/restart-watch.ps1', '重启巡检的重启计数'],
  ]) {
    const src = read(path);
    const code = readCode(path);
    assert.match(code, /_pm2-probe\.cjs/, `${path}（${why}）必须用 deploy/_pm2-probe.cjs 解析 pm2 状态`);
    assert.doesNotMatch(code, /-AsHashtable/, `${path}（${why}）不能用只有 PowerShell 7 才有的 -AsHashtable`);
    // 写死键名的 -replace 正是上次失效的形状：pm2 一加新键就整段抛异常
    assert.doesNotMatch(
      code,
      /-replace '"username"/,
      `${path}（${why}）不能再用写死键名清单的 -replace 兜底（pm2 新增 Path/PATH 时它会再次静默失效）`,
    );
    // 注释里必须写明为什么换成探针，否则下一个人很容易「顺手改回去」
    assert.match(src, /_pm2-probe\.cjs/, `${path} 的注释要指名探针，便于排查`);
  }
});

test('restart-watch 的状态文件解析不能再用 PS7 专属参数', () => {
  const code = readCode('deploy/restart-watch.ps1');
  // 5.1 的 ConvertFrom-Json 返回 PSCustomObject：没有 .Keys，必须走 PSObject.Properties
  assert.match(code, /PSObject\.Properties/, '状态文件要用 PSObject.Properties 遍历（5.1 没有 Hashtable）');
});

test('rolling-restart 解析失败时只跳过、绝不误重启', () => {
  const src = read('deploy/rolling-restart.ps1');
  // 解析失败必须 exit 0：重启纪律（有对局/有连接就不动）优先于「把新代码推上去」
  assert.match(src, /pm2 json unreadable -> skip/, '解析失败要写明确的日志行');
  assert.match(
    src,
    /catch \{\s*\n\s*Write-Log \('pm2 json unreadable -> skip: ' \+ \$_.Exception\.Message\)\s*\n\s*exit 0/,
    '解析失败分支必须 exit 0（跳过这一轮），而不是继续用空表做判定',
  );
  const iProbe = src.indexOf('$probeOut = & $nodeExe $pm2Probe');
  // 注释里也出现过这句日志文案，所以取最后一次出现（真正的 catch 分支）
  const iSkip = src.lastIndexOf('pm2 json unreadable -> skip: ');
  assert.ok(iProbe > 0, '必须有真正的探针调用（不只是探测文件存在）');
  assert.ok(iSkip > iProbe, '跳过分支必须在探针调用之后');
});

test('rolling-restart 的重启纪律仍然完整（三道闸门一个都不能少）', () => {
  const src = read('deploy/rolling-restart.ps1');
  assert.match(src, /if \(\[int\]\$h\.matches -ne 0\) \{ continue \}/, '有对局的节点不动');
  assert.match(src, /if \(\[int\]\$h\.sockets -ne 0\) \{ continue \}/, '有连接的节点不动');
  assert.match(src, /if \(\[int\]\$h\.rooms -ne 0\) \{ continue \}/, '有房间的节点不动');
  assert.match(src, /data\\rolling-restart-disabled/, '一键关闭开关不能被改动');
});
