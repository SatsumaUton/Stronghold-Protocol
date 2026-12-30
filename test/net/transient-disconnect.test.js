// test/net/transient-disconnect.test.js —— 网络波动不能把玩家从对局里踢掉（维护者 2026-12-01）
//
// 玩家反馈：「网络波动会导致游戏对局被强制结束」。查下来是三个**独立**的硬阈值叠在一起：
//
//   ① 心跳只容忍 **一个** 间隔（30 s）：`_heartbeatConn` 里 `if (!conn.alive) conn.ws.terminate()`。
//      手机网络一次很平常的抖动（隧道 / 电梯 / 4G↔5G 切换）就超过 30 秒，socket 被直接 terminate
//      （不是正常关闭握手），客户端正在跑的本地战斗当场作废、服务端还要重新接管战场。
//   ② 每网络并发 socket 上限 **64**，而 IPv4 的网络键就是那个**公网 IP**（`limitKeyOf`）。
//      手机运营商普遍在 CGNAT 后面，晚高峰一个出口 IP 很容易撞顶，
//      撞顶后 `admission()` 在协议升级阶段就返回 `per-address`（HTTP 429）——
//      那时还没有 hello，**没法因为是「老玩家回来」而放行**。重连被拒 = 回不到对局。
//   ③ 每网络的房间 / 对局上限 16 / 8，同样是 CGNAT 出口撞顶 → 「开不了房 / 开不了局」。
//
// 这里钉住：心跳要容忍 2 次、并发/房间/对局上限要足够 CGNAT 用。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const NET = readFileSync(new URL('../../server/net.js', import.meta.url), 'utf8');
const LOBBY = readFileSync(new URL('../../server/lobby.js', import.meta.url), 'utf8');

test('心跳容忍 2 次漏 pong，不再是一次就 terminate', () => {
  assert.match(NET, /heartbeatMisses:\s*2\b/, '默认要容忍 2 次');
  const i = NET.indexOf('_heartbeatConn(conn, now) {');
  assert.ok(i > 0, '要能找到 _heartbeatConn');
  const body = NET.slice(i, i + 1200);
  assert.match(body, /conn\.misses = \(conn\.misses \| 0\) \+ 1/, '要用连续漏包计数');
  assert.match(body, /conn\.misses >= \(this\.opts\.heartbeatMisses \?\? NET_DEFAULTS\.heartbeatMisses\)/,
    '计数到上限才 terminate');
  assert.equal(/if \(!conn\.alive\) \{ conn\.ws\.terminate\(\); return; \}/.test(body), false,
    '旧的「漏一次就 terminate」必须已删掉');
});

test('Connection 带 misses 计数器（每连接独立）', () => {
  assert.match(NET, /this\.misses = 0;/, '构造函数要初始化 misses');
  const i = NET.indexOf('class Connection');
  const body = NET.slice(i, i + 2000);
  assert.match(body, /this\.misses = 0;/, 'misses 属于 Connection');
});

test('每网络并发 socket 上限放到 256（IPv4 是整 IP，CGNAT 会共用）', () => {
  assert.match(NET, /maxConnectionsPerAddr:\s*256\b/, '默认要是 256');
  assert.equal(/maxConnectionsPerAddr:\s*64\b/.test(NET), false, '旧的 64 必须已改掉');
  // 说明清楚为什么：CGNAT / 公网 IP
  const i = NET.indexOf('maxConnectionsPerAddr: 256');
  const around = NET.slice(Math.max(0, i - 1400), i);
  assert.match(around, /CGNAT/, '注释要说明 CGNAT 的原因');
});

test('每网络的房间 / 对局上限放宽到 48 / 24', () => {
  assert.match(LOBBY, /maxRoomsPerAddr:\s*48\b/, '房间上限 48');
  assert.match(LOBBY, /maxMatchesPerAddr:\s*24\b/, '对局上限 24');
  assert.equal(/maxRoomsPerAddr:\s*16\b/.test(LOBBY), false, '旧的 16 必须已改掉');
  assert.equal(/maxMatchesPerAddr:\s*8\b/.test(LOBBY), false, '旧的 8 必须已改掉');
});

test('会话重连窗口不小于房间 TTL（不会出现「房间还在、人已被踢出」）', () => {
  const m = /reconnectWindowMs:\s*15 \* 60_000/.exec(NET);
  assert.ok(m, '重连窗口要维持 15 分钟（与房间 TTL 对齐）');
});
