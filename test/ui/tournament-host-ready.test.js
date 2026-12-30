// test/ui/tournament-host-ready.test.js —— 赛事房房主也要点「准备就绪」（2026-12-22）。
//
// 普通房：房主点「开始」就等于准备，`roomFacts` 把房主默认算作已就绪。
// 赛事房：开局由管理员控制，房主没有「开始」按钮，必须和其他队员一样准备；
// 所以 readyHumans 不能默认把房主算进去，座位卡也要显示「准备中」直到真的 ready。
import test from 'node:test';
import assert from 'node:assert/strict';
import { roomFacts, normalizeSeats } from '../../public/js/screens/room.js';

const seats = () => ([
  { seat: 0, playerId: 'h', name: 'H', ready: false, connected: true },
  { seat: 1, playerId: 'm', name: 'M', ready: true, connected: true },
]);
const room = (variant) => ({ variant, hostId: 'h', mode: 'coop', capacity: 2, seats: seats() });

test('普通房：房主默认算已就绪（开始即准备）', () => {
  const r = room(null);
  const f = roomFacts(r, 'h');
  assert.equal(f.isReady(r.seats[0]), true);
  assert.equal(f.readyHumans, 2);
});

test('赛事房：房主默认未就绪，点了准备才计入', () => {
  const r = room('tournament');
  const f = roomFacts(r, 'h');
  assert.equal(f.isReady(r.seats[0]), false, '房主不能再被默认算成已就绪');
  assert.equal(f.readyHumans, 1, '只有队员 m 已准备');
  r.seats[0].ready = true;
  assert.equal(roomFacts(r, 'h').readyHumans, 2, '房主准备后计入');
});

test('前后端座位数一致：容量 1–20 都按 capacity 渲染，空位数量与后端 freeSeat 对齐', () => {
  for (let cap = 1; cap <= 20; cap++) {
    const list = Array.from({ length: cap }, (_, i) => ({
      seat: i, playerId: `p${i}`, name: `P${i}`, isBot: false, ready: false, connected: true,
    }));
    const r = { mode: 'coop', capacity: cap, hostId: 'p0', seats: list };
    assert.equal(normalizeSeats(r).length, cap, `容量 ${cap} 的前端座位数`);
    assert.deepEqual(normalizeSeats(r).map((s) => s && s.seat), Array.from({ length: cap }, (_, i) => i));
    // 后端 freeSeat() 是 seats.indexOf(null)：这里全满 → 前端 emptySeats 也必须是 0。
    assert.equal(roomFacts(r, 'p0').emptySeats, 0, `容量 ${cap} 满员时空位数`);
    const free = list.slice();
    if (free.length > 1) free[1] = null; else free[0] = null;
    assert.equal(roomFacts({ ...r, seats: free }, 'p0').emptySeats, 1, `容量 ${cap} 空一个座位`);
  }
});

test('赛事房「入座」只看服务端 tournamentCanSit：非队员不会出现可点的入座按钮', () => {
  const base = { ...room('tournament'), capacity: 2, seats: [seats()[0], null] };
  assert.equal(roomFacts({ ...base, tournamentCanSit: true }, 'x').tournamentCanSit, true);
  assert.equal(roomFacts({ ...base, tournamentCanSit: false }, 'x').tournamentCanSit, false);
  assert.equal(roomFacts({ ...base }, 'x').tournamentCanSit, false, '服务端没下发时默认不可入座');
  assert.equal(roomFacts(room(null), 'h').tournamentCanSit, true, '普通房不受影响');
});
