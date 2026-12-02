// server/match/match/echoAllied.js —— 「用敌人记录做出来的**我方**单位」清单（维护者 2026-11-22）。
//
// 为什么需要：有几个盟约召唤物在数据里是 **enemies.json 里的普通敌人记录**（不是 token_ 前缀，
// 也不在别人的 `summons` 数组里），sim 用 `battle.spawnToken(..., { def })` 把它们当**我方**单位召出来。
// 深潜的随机出怪池只看「有血、会走、非 BOSS」，于是会把它们当成敌人抽出来 ——
// 玩家反馈：**莱塔尼亚「一个小节 / 一个乐部」与谢拉格「不眠雪山」被录进了敌对目标**。
//
// 这份清单是唯一的判定来源：
//   · echoCrossVersion 注入跨版本敌人时跳过它们（否则会以 `<slug>:<key>` 形式进池子）；
//   · echoWaves.echoSummonOnly 把它们标成「只能被召唤出来」，永不被抽作出怪；
//   · 前缀 key（`act3autochess-v3_1:enemy_9025_aclts`）按裸 key 判定。
//
// 炎佑（enemy_9012_acloon）本来就能被 gd.token() 查到、已经被正确判成召唤物，
// 这里一并列上，免得哪天 token 表里那条没了又漏出来。

/** 用敌人记录生成的我方单位（裸 key）。 */
export const ECHO_ALLIED_ENEMY_KEYS = Object.freeze([
  'enemy_9012_acloon',   // 炎佑（炎盟约，`sim/content/tokens.js TOKEN_IDS.yanyou`）
  'enemy_9025_aclts',    // 「一个小节」（莱塔尼亚，`sim/content/bonds/regulation.js NOTE`）
  'enemy_9026_acltm',    // 「一个乐部」（莱塔尼亚，`regulation.js CHORUS`）
  'enemy_9024_acsgnt',   // 「不眠雪山」/ 雪山巨人（谢拉格，`regulation.js GIANT`）
]);

/** 去掉跨版本前缀（`act3autochess-v3_1:enemy_x` → `enemy_x`）。 */
const bareKey = (key) => {
  if (typeof key !== 'string') return '';
  const at = key.indexOf(':');
  return at >= 0 ? key.slice(at + 1) : key;
};

/** 这个 key（带不带版本前缀都行）是不是「我方召唤物」。 */
export function isEchoAlliedKey(key) {
  const bare = bareKey(key);
  return !!bare && ECHO_ALLIED_ENEMY_KEYS.includes(bare);
}
