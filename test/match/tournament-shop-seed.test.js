// 赛事房「统一出怪，商店按队伍分种子」（维护者 2026-12-23）。
//
// 统一随机种子原本让所有赛事房共用 `rngShop`，于是每个队伍看到同一排商店，重复感很强。
// 现在只给商店 RNG 加一个 `队伍:局号` salt：出怪 / 奖励 / 抽签仍是同一个种子，商店序列按队伍不同，
// 同一个队同一局仍可复现。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Match } from '../../server/match/Match.js';
import { wireOptions } from '../../server/match/host/proxy.js';
import { VirtualScheduler } from '../../server/match/scheduler.js';
import { DATA } from './harness.js';

const seats = [0, 1].map((seat) => ({
  seat, playerId: `p_${seat}`, name: `P${seat}`, isBot: false, connected: true,
}));

function make(opts = {}) {
  return new Match({
    roomCode: 'TT', mode: 'coop', difficulty: 'NORMAL', modeId: 'mode_multi_normal',
    seed: 123456, data: DATA, scheduler: new VirtualScheduler(),
    send() {}, broadcast() {}, onEnd() {}, seats,
    ...opts,
  });
}

const draws = (m, n = 8) => Array.from({ length: n }, () => m.rngShop());

test('相同种子 / 相同 salt 商店流一致；队伍或局号不同则不同', () => {
  const plain = make();
  const a1 = make({ shopSalt: 't1:1' });
  const a1copy = make({ shopSalt: 't1:1' });
  const b1 = make({ shopSalt: 't2:1' });
  const a2 = make({ shopSalt: 't1:2' });
  try {
    assert.deepEqual(draws(a1), draws(a1copy), '同队同局的商店序列可复现');
    assert.notDeepEqual(draws(a1), draws(plain), '赛事房不再和旧版一样直接使用 shop');
    assert.notDeepEqual(draws(a1), draws(b1), '不同队伍商店序列不同');
    assert.notDeepEqual(draws(a1), draws(a2), '同一队伍下一局商店序列也会换');
  } finally {
    for (const m of [plain, a1, a1copy, b1, a2]) m.dispose();
  }
});

test('出怪 / 奖励 / 抽签仍由统一比赛种子决定（只有商店分队伍）', () => {
  const a = make({ shopSalt: 't1:1' });
  const b = make({ shopSalt: 't2:3' });
  try {
    for (const rng of ['rngWaves', 'rngDraft', 'rngMeta', 'rngSetup']) {
      assert.deepEqual(
        Array.from({ length: 6 }, () => a[rng]()),
        Array.from({ length: 6 }, () => b[rng]()),
        `${rng} 不受商店 salt 影响`,
      );
    }
    // 「封禁的盟约」来自 rngSetup 的 drawDisabledBonds，必须所有赛事房一致。
    assert.deepEqual(a.disabledBonds, b.disabledBonds, '封禁的盟约（随机禁用羁绊）一致');
    assert.deepEqual(a.bannedChess, b.bannedChess, '因封禁盟约排除的干员也一致');
  } finally {
    a.dispose(); b.dispose();
  }
});

test('worker 的 wireOptions 必须转发 shopSalt；大厅赛事房按队伍 + 局号派生', () => {
  const wire = wireOptions({ roomCode: 'TT', mode: 'coop', variant: 'tournament', seed: 7, shopSalt: 't1:2' });
  assert.equal(wire.shopSalt, 't1:2', '服务器侧结算的赛事房在 worker 里也要拿到 salt');
  const lobby = readFileSync(new URL('../../server/lobby.js', import.meta.url), 'utf8');
  assert.match(lobby, /shopSalt: `\$\{room\.tournamentTeamId \|\| room\.code\}:\$\{matchNo\}`/,
    '大厅开赛时按队伍 + 局号生成商店 salt');
});
