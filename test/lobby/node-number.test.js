// 节点身份不能靠「端口 > 3000」猜（2026-12-23）。
//
// 事故：本地 e2e 用 `startRealServer` 随机端口起测试服，旧逻辑把 PORT-3000 当节点号，
// 测试服于是每 10 秒把房间上报到**线上匹配服务**；测试里用队长账号开的赛事房进入了正式管理后台，
// 显示成「1 个队伍有 4 个房间」。
//
// 现在：只有 node-N 目录 / 3001–3030 的端口 / 显式 SP_NODE_NO=1..30 才算节点；其余一律 0（不上报）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { currentNodeNumber } from '../../server/lobby.js';

const MM = readFileSync(new URL('../../matchmaker/server.js', import.meta.url), 'utf8');

function withEnv(env, fn) {
  const keys = ['SP_NODE_NO', 'SP_NODE_DIR', 'PORT'];
  const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    for (const k of keys) delete process.env[k];
    Object.assign(process.env, env);
    return fn();
  } finally {
    for (const k of keys) {
      if (before[k] == null) delete process.env[k];
      else process.env[k] = before[k];
    }
  }
}

test('节点号只认 1..30 / 3001–3030；随机端口与显式 0 一律不是节点', () => {
  withEnv({ PORT: '44513' }, () => assert.equal(currentNodeNumber(), 0, '测试服的随机端口不能冒充节点'));
  withEnv({ PORT: '44513', SP_NODE_NO: '0' }, () => assert.equal(currentNodeNumber(), 0, '测试服显式 0'));
  withEnv({ PORT: '3005' }, () => assert.equal(currentNodeNumber(), 5, '3005 = node-5'));
  withEnv({ PORT: '3030' }, () => assert.equal(currentNodeNumber(), 30, '3030 = node-30'));
  withEnv({ PORT: '3031' }, () => assert.equal(currentNodeNumber(), 0, '范围外不是节点'));
  withEnv({ SP_NODE_NO: '7', PORT: '44513' }, () => assert.equal(currentNodeNumber(), 7, '显式编号优先'));
  withEnv({ SP_NODE_NO: '99999' }, () => assert.equal(currentNodeNumber(), 0, '非法显式编号不上报'));
  withEnv({ SP_NODE_DIR: 'D:/deploy/node-12', PORT: '44513' }, () => assert.equal(currentNodeNumber(), 12, 'node-N 目录'));
});

test('匹配服务拒绝非 1..30 的节点上报，并清掉已有的伪节点条目', () => {
  assert.match(MM, /const isNodeNumber = \(n\) => Number\.isInteger\(n\) && n >= 1 && n <= NODE_NAMES\.length/);
  assert.match(MM, /if \(isNodeNumber\(node\) && Array\.isArray\(d\.codes\)\)/,
    '房间上报必须是合法节点号');
  assert.match(MM, /for \(const n of \[\.\.\.roomDirModule\.keys\(\)\]\) if \(!isNodeNumber\(n\)\) roomDirModule\.delete\(n\)/,
    '已有伪节点条目要清掉');
  assert.match(MM, /for \(const \[node, entry\] of roomDirModule\.entries\(\)\) \{\s*if \(!isNodeNumber\(node\)\) continue;/,
    '后台实时赛事房列表不能显示伪节点');
});
