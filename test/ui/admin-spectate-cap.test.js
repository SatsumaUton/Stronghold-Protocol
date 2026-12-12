// test/ui/admin-spectate-cap.test.js —— 管理员无视普通观战人数上限（2026-12-12）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spectateSwitchReason } from '../../public/js/screens/room.js';
import { describeError } from '../../public/js/ui/toasts.js';
import { ERR } from '../../shared/constants.js';

test('观战席满：普通玩家被挡，管理员放行', () => {
  const seat = (id, connected) => ({ playerId: id, isBot: false, connected, ready: false });
  const facts = (humans, spectators = []) => ({ humans, spectators, mine: humans[0] });
  const room = { mode: 'coop', inMatch: false, hostId: 'h', maxSpectators: 2 };
  const humans = [seat('h', true), seat('g', true)];
  const full = [{ playerId: 's1' }, { playerId: 's2' }];
  assert.equal(spectateSwitchReason(room, facts(humans, full), 'h'), '观战席已满');
  assert.equal(spectateSwitchReason(room, facts(humans, full), 'h', true), '', '管理员越过上限');
  assert.equal(spectateSwitchReason({ ...room, inMatch: true }, facts(humans, full), 'h', true), '模拟已开始', '开局仍不能换位');
});

test('admin-immune 的提示语', () => {
  assert.equal(describeError({ code: ERR.BAD_TARGET, detail: 'admin-immune' }), '管理员不能被移出房间');
});
