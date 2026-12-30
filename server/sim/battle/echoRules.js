// server/sim/battle/echoRules.js — 特殊模式的战斗规则，由 **BattleSpec.flags.echoRules** 驱动（2026-11-06）。
//
// 为什么要有这一层：特殊模式的战斗效果原先全部写在 `server/match/match/echoPhase.js` 的 `_echoHookBattle()`
// 里 —— 那是 Match 层，只挂在**服务端那份 battle** 上。而 `SP_COMBAT` 未设时特殊模式默认由浏览器按 BattleSpec
// 跑（`public/js/battle/runner.js` → `/sim/spec.js`），客户端重建出来的战斗里没有这些钩子，于是玩家反馈
// 「侵蚀词条没效果」「部分祝福不生效」。
//
// 解法：Match 不再挂回调，而是把规则序列化成 **纯 JSON** 放进 spec；这份文件在 sim 里解释它。
// sim 是服务端与浏览器共用的同一套代码，所以两边逐字节一致；flag 缺省时这里什么都不做，原版 / golden 不变。
//
// 目前搬运到这里的：
//   * 侵蚀词条（敌人生成时挂 buff，含「护盾 = 最大生命 30%」这种按敌人算的字段）
//   * 对敌异常祝福（按概率挂永久 debuff）
//   * 祝福 / 祭坛 / 补给的部署加成（deploy 时挂 mods）
//   * 朔风（周期性寒冷）、炎佑之契（开战召唤）、照破（周期性现形）
// 仍在 Match 层（尚未搬运）：主题转化的反震/霜噬/惊惧/震荡/鲸吞、干员减益诅咒。
import { startColdWind } from '../content/devices.js';
import { spawnYanyou } from '../content/tokens.js';
import { hpBasisOf } from '../content/enemies/helpers.js';

/**
 * 这只刚生成的敌人是不是**召唤物**（维护者 2026-11-06：侵蚀词条只挂本体，召唤物一律不吃）。
 *
 * 为什么必须排除：召唤物是本体的一部分（首领的分体、只会跟着本体出现的敌人），它们本来就按本体的
 * 强度结算；词条再叠一遍生命 / 护盾 / 防御，同一条词条就收了两次费。其中一批还是「打几下就碎」的
 * 频次怪（器物类），被护盾 + 巨兽一叠就彻底打不动 —— 玩家反馈的「召唤物打不死」就是这里。
 *
 * 判定（任一命中即是）：
 *   * `tag === 'part'`：首领分体（胄的双手、铳的部件…），出怪时就带这个 tag；
 *   * `def.tokenOnly`：数据里只能被召唤出来的敌人；
 *   * 键名 `token_*`：数据侧另一套召唤物命名；
 *   * `keys`：spec 下发的召唤物名单（Match 侧 `echoSummonOnly(gd)`：tokenOnly + 别人的 `summons`
 *     目标 + 波次里 tag:part 的分体）——这是这套代码里「召唤物」的既有定义，出怪处也用它。
 *
 * @param {any} enemy 刚生成的单位
 * @param {Set<string>|null} [keys] spec 下发的召唤物键集合
 * @returns {boolean}
 */
export function isEchoSummon(enemy, keys = null) {
  if (!enemy) return false;
  if (enemy.tag === 'part' || enemy.tag === 'summon') return true;
  const def = enemy.def || null;
  if (def && def.tokenOnly === true) return true;
  const key = enemy.defId ?? (def && def.key) ?? null;
  if (typeof key !== 'string') return false;
  if (key.startsWith('token_')) return true;
  return !!(keys && typeof keys.has === 'function' && keys.has(key));
}

/**
 * 「护盾」词条给一只敌人的绝对盾量（spec 只发比例 `shieldPct`，这里按这只敌人的血量换算）。
 *
 * 共享血池的领袖（`enemy.bossPool`）要按**剩余血量**算，不能按 `maxHp`：
 * `spawns._syncBossHp` 把 `pool.maxHp`（整池）抄进 `base.maxHp`，而它的血条显示的是池子的剩余。
 * 按 maxHp 算的话盾永远是「整池的 16.8%」—— 池子剩 17% 时盾等于剩余血的 99%，剩 5% 时是 336%，
 * 血条看起来冻住，打穿盾之后血「几秒钟就没了」（维护者 2026-11-08 实测并反馈）。
 * 按剩余血量算，盾就始终是「当前这条命的 16.8%」。
 *
 * Match 层的老钩子路径（match/echoWords.js applyEchoWords → buffFor）也调这里，两条路径逐字节一致。
 * @param {any} enemy 刚生成的单位
 * @param {number} shieldPct 比例（0.12 × 深度系数）
 * @returns {number} 至少 1
 */
export function echoShieldAmount(enemy, shieldPct) {
  const pct = Number(shieldPct);
  if (!(pct > 0)) return 0;
  const basis = hpBasisOf(enemy) || (enemy && enemy.bossPool ? Number(enemy.bossPool.hp) || 0 : 0);
  if (!(basis > 0)) return 1;
  return Math.max(1, Math.round(basis * pct));
}

/**
 * 装上 spec 带来的特殊模式战斗规则。幂等（同一个 battle 调两次不会重复挂）。
 * @param {import('../Battle.js').Battle} battle
 * @returns {number} 装上的规则组数（诊断 / 测试用）
 */
export function installEchoRules(battle) {
  const rules = battle && battle.flags && battle.flags.echoRules;
  if (!rules || typeof rules !== 'object' || typeof battle.on !== 'function') return 0;
  if (battle.__echoRulesInstalled) return 0;
  let groups = 0;

  const words = Array.isArray(rules.words) ? rules.words.filter((w) => w && w.key) : [];
  const debuffs = Array.isArray(rules.enemyDebuffs) ? rules.enemyDebuffs.filter((d) => d && d.key && d.mods) : [];
  // 召唤物名单（spec `summonKeys`）：词条只挂本体，见 isEchoSummon
  const summonKeys = new Set((Array.isArray(rules.summonKeys) ? rules.summonKeys : []).filter((k) => typeof k === 'string'));
  if (words.length || debuffs.length) {
    battle.on('enemySpawn', ({ enemy }) => {
      if (!enemy || enemy.alive === false || typeof battle.addBuff !== 'function') return;
      const have = new Set((enemy.buffs || []).map((b) => (b && b.key) || null).filter(Boolean));
      // 召唤物不吃侵蚀词条（维护者 2026-11-06）；祝福的对敌异常（debuffs）照旧
      const wordList = isEchoSummon(enemy, summonKeys) ? [] : words;
      const seen = new Map();
      // 「护盾」一条就够（维护者 2026-11-10）：词条是**绝对值**，两条叠起来就是 33.6%、三条 50.4%，
      // 而玩家在界面上只看到「护盾」两个字 —— 数值翻倍却没有任何提示，实测 45 层起词池抽空后允许重复，
      // 就成了「小怪盾特别厚、盾破了瞬间就死」。所以这一条**每只敌人只吃一次**，
      // 其它词条仍按老规矩叠（mods 是乘率，重复时按 key 加序号叠加）。
      let shieldGiven = false;
      for (const w of wordList) {
        if (Number(w.shieldPct) > 0) {
          if (shieldGiven) continue;
          shieldGiven = true;
        }
        // 同一条词条出现多次（深层允许重复）→ key 加序号，mods 会叠加（与 Match 层的老实现一致）
        const k = seen.get(w.key) || 0;
        seen.set(w.key, k + 1);
        const key = k === 0 ? w.key : `${w.key}#${k}`;
        if (have.has(key)) continue;
        const buff = { key, name: w.name, desc: w.desc || '', persist: true, visible: true };
        if (w.mods && typeof w.mods === 'object') buff.mods = { ...w.mods };
        if (Number(w.shieldPct) > 0) buff.shield = echoShieldAmount(enemy, w.shieldPct);
        battle.addBuff(enemy, buff);
      }
      for (const d of debuffs) {
        if ((have && have.has(d.key))) continue;
        const roll = Number(typeof battle.rng === 'function' ? battle.rng() : 0) || 0;
        if (roll >= (Number(d.chance) || 0)) continue;
        if ((enemy.buffs || []).some((x) => x && x.key === d.key)) continue;
        battle.addBuff(enemy, { key: d.key, name: d.name, desc: d.desc || '', mods: { ...d.mods }, persist: true, visible: true });
      }
    }, { priority: 60, owner: 'echo:rules' });
    groups++;
  }

  const mods = rules.deployMods && typeof rules.deployMods === 'object' ? rules.deployMods : null;
  if (mods && Object.keys(mods).length && typeof battle.addBuff === 'function') {
    battle.on('deploy', ({ unit }) => {
      if (!unit || unit.side !== 'ally') return;
      const key = 'echo:bl:mods';
      if ((unit.buffs || []).some((x) => x && x.key === key)) return;
      battle.addBuff(unit, { key, name: '疾风', desc: '攻速 +10%', mods: { ...mods }, persist: true, visible: true });
    }, { priority: 60, owner: 'echo:rules' });
    groups++;
  }

  // 主题转化（11 条祝福）：开局前 N 秒的对敌施压 / 反震 / 霜噬 / 惊惧 / 震荡 / 鲸吞。
  // 逻辑与 Match 层的老实现逐行对应（`secs` 由 Match 按稀有度算好一起下发）。
  const bondDebuffs = Array.isArray(rules.bondDebuffs) ? rules.bondDebuffs : [];
  if (bondDebuffs.length) {
    for (const b of bondDebuffs) {
      const secs = Number(b.secs) || 0;
      const leftNow = () => secs - (Number(battle.time) || 0);
      // 开局窗口内对全场敌人挂异常（new 出来的敌人也补挂）
      const strike = (e, left) => {
        if (!e || e.alive === false || !(left > 0)) return;
        if (typeof battle.applyStatus !== 'function') return;
        for (const st of (b.statuses || [])) {
          battle.applyStatus(e, st.key, { duration: left, value: st.value == null ? undefined : st.value, source: null });
        }
      };
      if (Array.isArray(b.statuses) && b.statuses.length) {
        for (const e of battle.enemies || []) strike(e, leftNow());
        battle.on('enemySpawn', ({ enemy }) => strike(enemy, leftNow()), { priority: 57, owner: 'echo:rules' });
      }
      // 反震：窗口内敌人对己方造成伤害时吃真实反伤（source 为 null 的伤害不会触发，所以不递归）
      if (Number(b.reflect) > 0 && typeof battle.dealDamage === 'function') {
        battle.on('damaged', (c) => {
          if (!(leftNow() > 0)) return;
          if (!c || !c.source || c.source.side !== 'enemy') return;
          if (!c.target || c.target.side !== 'ally') return;
          const amount = Number(c.amount) || 0;
          if (!(amount > 0)) return;
          battle.dealDamage(null, c.source, {
            amount: amount * Number(b.reflect), type: 'true', canDodge: false, tags: ['echo:reflect'],
          });
        }, { priority: 40, owner: 'echo:rules' });
      }
      // 霜噬：处于寒冷 / 冻结的敌人受到的伤害 +X%
      if (Number(b.coldAmp) > 0) {
        battle.on('hit', (c) => {
          const t = c && c.target;
          if (!t || t.side !== 'enemy' || !c.dmg) return;
          const f = t.s && t.s.flags;
          if (!f || (!f.cold && !f.freeze)) return;
          c.dmg.mul = (Number(c.dmg.mul) || 1) * (1 + Number(b.coldAmp));
        }, { priority: 45, owner: 'echo:rules' });
      }
      // 惊惧：窗口内被己方击中的敌人恐惧 duration 秒
      if (b.fearOnHit && Number(b.fearOnHit.secs) > 0) {
        const win = Number(b.fearOnHit.secs);
        const dur = Math.max(0.5, Number(b.fearOnHit.duration) || 3);
        battle.on('damaged', (c) => {
          if ((Number(battle.time) || 0) >= win) return;
          if (!c || !c.source || c.source.side !== 'ally') return;
          const t = c.target;
          if (!t || t.side !== 'enemy' || t.alive === false) return;
          if (t.s && t.s.flags && t.s.flags.fear) return;
          if (typeof battle.applyStatus === 'function') battle.applyStatus(t, 'fear', { duration: dur, source: c.source });
        }, { priority: 38, owner: 'echo:rules' });
      }
      // 震荡：窗口内每 interval 秒对全场敌人造成「己方最高攻击 × atkScale」的真实伤害
      if (b.pulse && Number(b.pulse.secs) > 0 && typeof battle.every === 'function') {
        const win = Number(b.pulse.secs);
        const iv = Math.max(0.5, Number(b.pulse.interval) || 2);
        const scale = Number(b.pulse.atkScale) || 0.6;
        battle.every(iv, () => {
          if ((Number(battle.time) || 0) > win + 1e-9) return;
          let atk = 0;
          for (const u of battle.units || []) {
            if (!u || u.side !== 'ally' || u.alive === false || !u.s) continue;
            if (Number.isFinite(u.s.atk)) atk = Math.max(atk, u.s.atk);
          }
          const amount = atk * scale;
          if (!(amount > 0) || typeof battle.dealDamage !== 'function') return;
          for (const e of battle.enemies || []) {
            if (!e || e.alive === false) continue;
            battle.dealDamage(null, e, { amount, type: 'true', canDodge: false, tags: ['echo:pulse'] });
          }
        }, { owner: 'echo:rules' });
      }
      // 鲸吞：开战吞掉第一只出场的非领袖敌人（直接击杀，记真实伤害）
      if (b.devour === true && typeof battle.dealDamage === 'function') {
        let done = false;
        battle.on('enemySpawn', ({ enemy }) => {
          if (done || !enemy || enemy.alive === false) return;
          if (enemy.tag === 'boss' || (enemy.def && enemy.def.rank === 'BOSS')) return;
          done = true;
          const hp = Number(enemy.hp ?? (enemy.s && enemy.s.hp) ?? (enemy.s && enemy.s.maxHp)) || 0;
          battle.dealDamage(null, enemy, {
            amount: Math.max(hp, 1), type: 'true', canDodge: false, tags: ['echo:devour'],
          });
        }, { priority: 37, owner: 'echo:rules' });
      }
      groups++;
    }
  }

  // 干员减益诅咒：部署时按站位过滤给己方干员挂负面 mods（敌人、召唤物、装置都不吃）。
  const unitCurses = Array.isArray(rules.unitCurses) ? rules.unitCurses : [];
  if (unitCurses.length && typeof battle.addBuff === 'function') {
    const matches = (filter, unit) => {
      if (!unit || !filter || typeof filter !== 'object') return false;
      if (filter.position) {
        const pos = (unit.def && unit.def.position) || unit.position || null;
        if (pos !== filter.position) return false;
      }
      return true;
    };
    battle.on('deploy', ({ unit }) => {
      if (!unit || unit.side !== 'ally') return;
      for (let ci = 0; ci < unitCurses.length; ci++) {
        const c = unitCurses[ci];
        if (!matches(c.filter, unit)) continue;
        // 同一条诅咒叠了 N 层就要挂 N 个 buff，所以 key 带序号
        const key = `echo:curse:${c.id}:${ci}`;
        if ((unit.buffs || []).some((x) => x && x.key === key)) continue;
        battle.addBuff(unit, { key, name: c.name, desc: '', mods: { ...c.mods }, persist: true, visible: true });
      }
    }, { priority: 59, owner: 'echo:rules' });
    groups++;
  }

  // 「腐蚀 / 溃烂」：全场己方单位每秒按最大生命比例掉血（诅咒 DOT）。
  if (Number(rules.curseDot) > 0) {
    const dot = Number(rules.curseDot);
    let acc = 0;
    battle.on('tick', ({ dt } = {}) => {
      acc += Math.max(0, Number(dt) || 0);
      if (acc < 1) return;
      acc -= 1;
      const units = Array.isArray(battle.allyUnits) ? battle.allyUnits : [];
      for (const u of units) {
        // 「全场己方**单位**」= 干员 / 召唤物；障碍工事（`kind === 'device'`：木箱、射击台、路障，
        // 包括 阻隔工事 trap_1105_accrate）是场地设施，不能被诅咒每秒扣血扣到消失。
        // 与 Match 层 `echoPhase.js` 的同一循环保持同一口径。
        if (!u || !u.alive || u.kind === 'device') continue;
        const maxHp = Number(u.maxHp ?? (u.s && u.s.maxHp)) || 0;
        if (!(maxHp > 0)) continue;
        const amount = Math.max(1, Math.round(maxHp * dot));
        if (typeof battle.dealHPLose === 'function') battle.dealHPLose({ target: u, amount });
      }
    }, { priority: 30, owner: 'echo:rules' });
    groups++;
  }

  // 朔风（谢拉格寒风）：每 interval 秒让全场敌人寒冷 duration 秒 —— 直接用原版盟约的实现。
  if (rules.coldWind && Number(rules.coldWind.interval) > 0) {
    try {
      startColdWind(battle, {
        playerId: null,
        interval: Number(rules.coldWind.interval),
        duration: Number(rules.coldWind.duration) || 3,
      });
      groups++;
    } catch { /* 数值异常时当作没有这条祝福 */ }
  }

  // 炎佑之契：开战召唤 count 只炎佑，攻/血按「己方场上干员总和的 30%」，lifetime 秒后消失。
  if (rules.yanyou && typeof battle.spawnToken === 'function') {
    const stacks = Math.max(1, Math.min(2, Math.floor(Number(rules.yanyou.stacks) || 1)));
    const lifetime = Math.max(0, Number(rules.yanyou.lifetime) || 0);
    battle.on('battleStart', () => {
      const pid = battle.players && battle.players[0] ? battle.players[0].playerId : null;
      if (pid == null) return;
      let atk = 0;
      let hp = 0;
      for (const u of battle.units || []) {
        if (u.side !== 'ally' || u.ownerId !== pid) continue;
        if (u.kind !== 'op' && u.kind !== 'chess') continue;
        atk += Number(u.s && u.s.atk) || 0;
        hp += Number(u.s && u.s.maxHp) || 0;
      }
      if (!(hp > 0)) return;
      const out = spawnYanyou(battle, pid, { atk: atk * 0.3, hp: hp * 0.3, count: stacks });
      if (lifetime > 0 && out && out.length) {
        battle.after(lifetime, () => { for (const y of out) if (y && y.alive) battle.kill(y, null); });
      }
    }, { once: true, owner: 'echo:rules' });
    groups++;
  }

  // 照破：每 interval 秒让隐匿敌人现形 duration 秒（出场时也给一次，和 Match 层原实现一致）。
  if (rules.revealPulse && Number(rules.revealPulse.interval) > 0 && typeof battle.addBuff === 'function') {
    const dur = Math.max(0.5, Number(rules.revealPulse.duration) || 3);
    const reveal = (e) => {
      if (!e || e.alive === false) return;
      if (e.hidden && typeof battle._setHidden === 'function') battle._setHidden(e, false);
      battle.addBuff(e, { key: 'echo:reveal', name: '照破', duration: dur, flags: { reveal: true } });
    };
    battle.on('enemySpawn', ({ enemy }) => reveal(enemy), { priority: 58, owner: 'echo:rules' });
    if (typeof battle.every === 'function') {
      battle.every(Math.max(1, Number(rules.revealPulse.interval)), () => {
        for (const e of battle.enemies || []) reveal(e);
      }, { owner: 'echo:rules' });
    }
    groups++;
  }

  // 特殊模式后期操作（2026-12-27）：符文 + 工坊干员觉醒/装备改铸
  if (rules.runes || rules.unitBuffs) {
    try { if (installEchoLateRules(battle, rules)) groups++; } catch { /* 规则异常时忽略，不影响原版战斗 */ }
  }

  // 敌方加护（2026-12-28）：20 层起每 10 层一项 + 返场 Boss 额外加护
  if (Array.isArray(rules.enemyBoons) || Array.isArray(rules.bossBoons)) {
    try {
      const n = installEchoBoonRules(battle, rules);
      if (n) groups += n;
    } catch { /* 规则异常时忽略，不影响原版战斗 */ }
  }

  battle.__echoRulesInstalled = groups > 0;
  return groups;
}

/** 敌方 buff key 前缀：与 match/echoBoons.js 的 ECHO_BOON_PREFIX / ECHO_BOSS_BOON_PREFIX 保持一致。 */
const BOON_PREFIX = 'echo:boon:';
const BOSS_BOON_PREFIX = 'echo:bossboon:';

/** 这只敌人是不是首领（返场 Boss / 隐藏核心等，含共享血池领袖）。 */
export function isEchoBossEnemy(enemy) {
  if (!enemy) return false;
  if (enemy.tag === 'boss' || enemy.isBoss === true) return true;
  return !!(enemy.def && enemy.def.rank === 'BOSS');
}

/**
 * 装敌方「加护」规则（2026-12-28）。spec 路径与 Match 老钩子路径共用同一份实现，保证行为一致。
 *   * `enemyBoons`：20 层起每 10 层获得一项，对全体非召唤敌人挂 buff（`echo:boon:<id>`）；
 *   * `bossBoons` ：返场 Boss 额外携带 1–2 项（`echo:bossboon:<id>`），只挂给首领本体。
 * 加护的数值 / 机制都在这里解释：mods 类走 addBuff 的 mods；thorns / pulse / regen 走事件与周期定时器。
 * 幂等：同一个 battle 只装一次。
 * @param {import('../Battle.js').Battle} battle
 * @param {{ enemyBoons?: any[], bossBoons?: any[], summonKeys?: string[] }} rules
 * @returns {number} 装上的规则组数
 */
export function installEchoBoonRules(battle, rules = {}) {
  if (!battle || typeof battle.on !== 'function' || !rules || typeof rules !== 'object') return 0;
  if (battle.__echoBoonRulesInstalled) return 0;
  const norm = (list) => (Array.isArray(list) ? list : [])
    .filter((b) => b && typeof b.id === 'string' && b.id)
    .map((b) => ({
      id: b.id,
      name: b.name || b.id,
      desc: b.desc || '',
      kind: typeof b.kind === 'string' ? b.kind : 'mods',
      mods: b.mods && typeof b.mods === 'object' ? { ...b.mods } : null,
      pct: Number(b.pct) > 0 ? Number(b.pct) : 0,
      maxHpPct: Number(b.maxHpPct) > 0 ? Number(b.maxHpPct) : 0,
      icd: Number(b.icd) > 0 ? Number(b.icd) : 0,
      interval: Number(b.interval) > 0 ? Number(b.interval) : 0,
    }));
  const boons = norm(rules.enemyBoons);
  const bossBoons = norm(rules.bossBoons);
  if (!boons.length && !bossBoons.length) return 0;
  const summonKeys = new Set((Array.isArray(rules.summonKeys) ? rules.summonKeys : []).filter((k) => typeof k === 'string'));
  const hasKey = (enemy, key) => !!(enemy && Array.isArray(enemy.buffs) && enemy.buffs.some((b) => b && b.key === key));
  const hasBoon = (enemy, boon) => hasKey(enemy, BOON_PREFIX + boon.id) || hasKey(enemy, BOSS_BOON_PREFIX + boon.id);
  const addBoonBuff = (enemy, boon, prefix) => {
    if (!enemy || enemy.alive === false || typeof battle.addBuff !== 'function') return;
    const key = prefix + boon.id;
    if (hasKey(enemy, key)) return;
    const buff = { key, name: boon.name, desc: boon.desc, persist: true, visible: true };
    if (boon.kind === 'mods' && boon.mods) buff.mods = { ...boon.mods };
    battle.addBuff(enemy, buff);
  };
  battle.on('enemySpawn', ({ enemy }) => {
    if (!enemy || enemy.alive === false) return;
    const summon = isEchoSummon(enemy, summonKeys);
    if (!summon) for (const b of boons) addBoonBuff(enemy, b, BOON_PREFIX);
    if (bossBoons.length && isEchoBossEnemy(enemy)) for (const b of bossBoons) addBoonBuff(enemy, b, BOSS_BOON_PREFIX);
  }, { priority: 59, owner: 'echo:boon' });
  let groups = 1;

  // 反震：己方对带「反震」的敌人造成伤害时，按比例把真实伤害弹回攻击者（source 为 null，不会递归）。
  // 2026-12-30：干员伤害会随盟约层数 / 祝福无限长，而干员血量基本不涨；如果直接按 12% 原始伤害反弹，
  // 高层一次高伤命中就能把干员自己弹死（甚至团灭）。这里改成：
  //   ① 只按**实际扣掉的生命**（hpRemoved，不算溢出伤害）；
  //   ② 单次反弹不超过攻击者最大生命的 maxHpPct（默认 5%）；
  //   ③ 每个攻击者 icd 秒内最多触发一次（默认 1 秒），避免多段 / 群攻一次弹死。
  // 这样反震仍是持续掉血的压力，但不会因为敌方血量/干员伤害膨胀而直接秒掉满血干员。
  const thorns = [...boons, ...bossBoons].filter((b) => b.kind === 'thorns' && b.pct > 0);
  if (thorns.length && typeof battle.on === 'function' && typeof battle.dealDamage === 'function') {
    const lastThornsAt = new WeakMap();
    battle.on('damaged', (c) => {
      if (!c || !c.source || c.source.side !== 'ally') return;
      if (c.type === 'element') return; // 元素损伤不扣生命，不触发反震
      const t = c.target;
      if (!t || t.side !== 'enemy' || t.alive === false) return;
      const src = c.source;
      if (!src || src.alive === false) return;
      let pct = 0;
      let maxHpPct = 0;
      let icd = 0;
      for (const b of thorns) {
        if (!hasBoon(t, b)) continue;
        pct = Math.max(pct, b.pct);
        if (b.maxHpPct > 0) maxHpPct = Math.max(maxHpPct, b.maxHpPct);
        if (b.icd > 0) icd = icd > 0 ? Math.min(icd, b.icd) : b.icd;
      }
      if (!(pct > 0)) return;
      if (!(maxHpPct > 0)) maxHpPct = 0.05; // 向后兼容：旧规则没带上限时也按 5% 最大生命封顶
      if (!(icd > 0)) icd = 1;
      const rawAmount = Number(c.hpRemoved != null ? c.hpRemoved : c.amount) || 0;
      if (!(rawAmount > 0)) return;
      const now = Number(battle.time) || 0;
      const last = lastThornsAt.get(src);
      if (last != null && now - last < icd - 1e-9) return;
      let reflect = rawAmount * pct;
      const maxHp = Number(src.s && src.s.maxHp) || Number(src.maxHp) || 0;
      if (maxHp > 0) reflect = Math.min(reflect, maxHp * maxHpPct);
      if (!(reflect > 0)) return;
      lastThornsAt.set(src, now);
      battle.dealDamage(null, src, {
        amount: reflect, type: 'true', canDodge: false, tags: ['echo:boon:thorns'],
      });
    }, { priority: 39, owner: 'echo:boon:thorns' });
    groups++;
  }

  // 周期护盾：每 interval 秒为带该项的敌人补一层按当前血量比例计算的护盾（已存在时只升不降）。
  for (const b of [...boons, ...bossBoons].filter((x) => x.kind === 'pulse' && x.pct > 0 && x.interval > 0)) {
    if (typeof battle.every !== 'function' || typeof battle.addBuff !== 'function') continue;
    const iv = Math.max(1, b.interval);
    battle.every(iv, () => {
      for (const e of battle.enemies || []) {
        if (!e || e.alive === false || !hasBoon(e, b)) continue;
        const shield = echoShieldAmount(e, b.pct);
        if (!(shield > 0)) continue;
        battle.addBuff(e, {
          key: `echo:boon:${b.id}:shield`, name: b.name, desc: b.desc, shield,
          persist: true, visible: true, refresh: 'extend',
        });
      }
    }, { owner: `echo:boon:${b.id}` });
    groups++;
  }

  // 再生：每秒回复最大生命 pct（共享血池领袖直接回血池并同步）。
  for (const b of [...boons, ...bossBoons].filter((x) => x.kind === 'regen' && x.pct > 0)) {
    if (typeof battle.every !== 'function') continue;
    battle.every(1, () => {
      for (const e of battle.enemies || []) {
        if (!e || e.alive === false || !hasBoon(e, b)) continue;
        if (e.bossPool) {
          const pool = e.bossPool;
          if (!pool || !(Number(pool.hp) > 0) || !(Number(pool.maxHp) > 0)) continue;
          pool.hp = Math.min(pool.maxHp, Number(pool.hp) + Math.max(1, Number(pool.maxHp) * b.pct));
          if (typeof battle._bossSync === 'function') battle._bossSync();
        } else if (typeof battle.heal === 'function' && e.s && Number(e.s.maxHp) > 0) {
          battle.heal({ source: null, target: e, amount: Number(e.s.maxHp) * b.pct, mode: 'regen', silent: true });
        } else if (e.s && Number(e.s.maxHp) > 0 && Number.isFinite(e.hp)) {
          e.hp = Math.min(Number(e.s.maxHp), Number(e.hp) + Number(e.s.maxHp) * b.pct);
        }
      }
    }, { owner: `echo:boon:${b.id}` });
    groups++;
  }

  battle.__echoBoonRulesInstalled = true;
  return groups;
}

/**
 * 特殊模式后期规则（2026-12-27）：符文 + 工坊觉醒。
 *
 * 与 `installEchoRules` 分开导出，因为服务端钩子路径（`Match._echoHookBattle`，非 spec 战斗）也要装同一份规则。
 * 幂等：同一个 battle 只装一次。
 *   * `unitBuffs`: [{ defId, name, desc, mods }] —— 部署时按干员 defId 给己方单位挂永久 mods buff。
 *   * `runes`: [{ type, row, col }] —— 3×3 范围符文（frost 寒冷 / burn 真实伤害 / gold 易伤 / ground 禁空）。
 *
 * @param {import('../Battle.js').Battle} battle
 * @param {{ unitBuffs?: any[], runes?: any[] }} rules
 * @returns {number} 装上的规则组数
 */
export function installEchoLateRules(battle, rules = {}) {
  if (!battle || typeof battle.on !== 'function' || !rules || typeof rules !== 'object') return 0;
  if (battle.__echoLateRulesInstalled) return 0;
  let groups = 0;
  const unitBuffs = Array.isArray(rules.unitBuffs) ? rules.unitBuffs.filter((x) => x && x.defId && x.mods && typeof x.mods === 'object') : [];
  if (unitBuffs.length && typeof battle.addBuff === 'function') {
    // 精锐（_b）与普通（_a）是同一名干员；按基础 id 归一，避免升阶精锐后觉醒/改铸效果失效
    const baseId = (v) => String(v || '').replace(/_b$/, '_a');
    battle.on('deploy', ({ unit }) => {
      if (!unit || unit.side !== 'ally') return;
      for (let i = 0; i < unitBuffs.length; i++) {
        const u = unitBuffs[i];
        const key = `echo:late:unit:${i}`;
        const ids = [unit.defId, unit.def && unit.def.id, unit.def && unit.def.baseId].filter(Boolean);
        const baseTarget = baseId(u.defId);
        const match = ids.some((id) => id === u.defId || baseId(id) === baseTarget);
        if (!match) continue;
        if ((unit.buffs || []).some((x) => x && x.key === key)) continue;
        battle.addBuff(unit, {
          key, name: u.name || '工坊觉醒', desc: u.desc || '', mods: { ...u.mods }, persist: true, visible: true,
        });
      }
    }, { priority: 60, owner: 'echo:late' });
    groups++;
  }
  const runes = Array.isArray(rules.runes)
    ? rules.runes.filter((r) => r && typeof r.type === 'string' && Number.isFinite(Number(r.row)) && Number.isFinite(Number(r.col)))
    : [];
  if (runes.length) {
    const rawRuneMul = Number(rules.runePowerMul);
    const runeMul = Number.isFinite(rawRuneMul) && rawRuneMul > 0 ? Math.max(0.25, Math.min(1.5, rawRuneMul)) : 1;
    const rm = (v) => (runeMul === 1 ? v : v * runeMul);
    const inArea = (e, r) => !!e && e.alive !== false && !e.hidden
      && Math.abs(Math.round(Number(e.y) || 0) - Number(r.row)) <= 1
      && Math.abs(Math.round(Number(e.x) || 0) - Number(r.col)) <= 1;
    const gold = runes.filter((r) => r.type === 'gold');
    if (gold.length) {
      battle.on('hit', (c) => {
        const t = c && c.target;
        if (!t || t.side !== 'enemy' || !c.dmg) return;
        if (!gold.some((r) => inArea(t, r))) return;
        c.dmg.mul = (Number(c.dmg.mul) || 1) * (1 + rm(0.2));
      }, { priority: 45, owner: 'echo:rune:gold' });
      groups++;
    }
    const frost = runes.filter((r) => r.type === 'frost');
    if (frost.length && typeof battle.every === 'function' && typeof battle.applyStatus === 'function') {
      battle.every(1.2, () => {
        for (const e of battle.enemies || []) {
          if (!frost.some((r) => inArea(e, r))) continue;
          battle.applyStatus(e, 'cold', { duration: rm(0.9), source: null });
        }
      }, { owner: 'echo:rune:frost' });
      groups++;
    }
    const burn = runes.filter((r) => r.type === 'burn');
    if (burn.length && typeof battle.every === 'function' && typeof battle.dealDamage === 'function') {
      battle.every(1, () => {
        let atk = 0;
        for (const u of battle.units || []) {
          if (!u || u.side !== 'ally' || u.alive === false || !u.s) continue;
          if (Number.isFinite(u.s.atk)) atk = Math.max(atk, u.s.atk);
        }
        const amount = atk * rm(0.8);
        if (!(amount > 0)) return;
        for (const e of battle.enemies || []) {
          if (!burn.some((r) => inArea(e, r))) continue;
          battle.dealDamage(null, e, { amount, type: 'true', canDodge: false, tags: ['echo:rune'] });
        }
      }, { owner: 'echo:rune:burn' });
      groups++;
    }
    const ground = runes.filter((r) => r.type === 'ground');
    if (ground.length && typeof battle.every === 'function' && typeof battle.applyStatus === 'function') {
      battle.every(2, () => {
        for (const e of battle.enemies || []) {
          if (!ground.some((r) => inArea(e, r))) continue;
          const flying = typeof e.isFlying === 'boolean' ? e.isFlying : e.motion === 'FLY';
          if (!flying) continue;
          battle.applyStatus(e, 'groundbind', { duration: rm(2), source: null });
          const boss = e.tag === 'boss' || (e.def && e.def.rank === 'BOSS');
          if (!boss) battle.applyStatus(e, 'stun', { duration: rm(0.6), source: null });
        }
      }, { owner: 'echo:rune:ground' });
      groups++;
    }
  }
  battle.__echoLateRulesInstalled = groups > 0;
  return groups;
}
