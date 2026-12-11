// test/match/rename-player.test.js — 账号改名后对局显示名同步（维护者 2026-12-11）
import test from 'node:test';
import assert from 'node:assert/strict';
import { Match } from '../../server/match/Match.js';

function fakeMatch() {
  return {
    players: new Map([['p1', { name: '武桐_Uton' }]]),
    spectators: new Map([['s1', { name: '观战旧名' }]]),
    marked: false, flushed: null,
    markPublic() { this.marked = true; },
    flush(force) { this.flushed = force; },
  };
}

test('renamePlayer 更新对局玩家/观战者名字并立即刷新 m.public', () => {
  const m = fakeMatch();
  Match.prototype.renamePlayer.call(m, 'p1', '小艾');
  assert.equal(m.players.get('p1').name, '小艾');
  assert.equal(m.marked, true);
  assert.equal(m.flushed, true);
  Match.prototype.renamePlayer.call(m, 's1', '观战新名');
  assert.equal(m.spectators.get('s1').name, '观战新名');
  // 不存在的玩家 / 空名字：无副作用
  assert.deepEqual(Match.prototype.renamePlayer.call(m, 'nope', 'x'), { ok: true });
  assert.deepEqual(Match.prototype.renamePlayer.call(m, 'p1', ''), { ok: true });
});
