// test/assets/halo2-striker4-skin.test.js —— 溯光星源「暗能质子」(char_1047_halo2_striker_4) 的战斗模型
//
// 来历（2026-12-04，维护者：「溯光星源的新皮肤的战斗模型有找到吗，没有的话从镜像网站找一下然后添加进来」）：
//   data/assets.json 里这条皮肤原本只有 name/portrait/avatar（立绘与头像），**没有 `spine`** ——
//   客户端 `assets.js validSpine()` 要求 `anims`，于是战斗里退回干员本体模型（换了立绘、小人不变）。
//   CDN（assets.luobomiao.love）不提供这个模型（404），只有 fexli 镜像的
//   `spine/<charId>/<skinId>/Front|Back/` 有完整三件套。
//
// 这道闸锁住三件事，任何一件坏了都会让皮肤静默退回本体模型：
//   1. 清单里有这套皮肤，且 front/back 都有完整 spine（skel/atlas/textures/anims）；
//   2. anims 带 `skills`（0/1/2 三个技能槽）—— 否则 S2/S3 会播成 S1 的动作；
//   3. 素材文件真的在 shared/assets 下（有素材目录时才查；纯代码检出跳过）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHAR = 'char_1047_halo2';
const SKIN = 'char_1047_halo2_striker_4';

const assets = JSON.parse(readFileSync(join(ROOT, 'data', 'assets.json'), 'utf8'));
const skin = assets.chars?.[CHAR]?.skins?.[SKIN];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const relOf = (u) => String(u || '').replace(/^https:\/\/[^/]+/, '').replace(/^\/assets\//, '');
const artDirs = [join(ROOT, 'public', 'assets'), join(ROOT, '..', 'shared', 'assets')];
const assetsDir = artDirs.find((p) => existsSync(p));

test('溯光星源「暗能质子」在清单里，且 front/back 都是完整模型（不是只换立绘）', () => {
  assert.ok(skin, `${CHAR}.skins.${SKIN} 必须存在（否则选择器里没有这套外观）`);
  assert.equal(skin.type, 'outfit');
  for (const side of ['front', 'back']) {
    const sp = skin.spine?.[side];
    assert.ok(isObj(sp), `${side}: 缺 spine（客户端会退回干员本体模型）`);
    assert.match(sp.skel, /\.skel$/, `${side}.skel`);
    assert.match(sp.atlas, /\.atlas$/, `${side}.atlas`);
    assert.ok(Array.isArray(sp.textures) && sp.textures.length > 0, `${side}.textures`);
    // assets.js validSpine：anims 必须是对象且带 idle，否则判定模型不可用
    assert.ok(isObj(sp.anims), `${side}.anims 必须是对象（validSpine 的硬条件）`);
    assert.equal(typeof sp.anims.idle, 'string');
    assert.ok(sp.anims.idle, `${side}.anims.idle`);
    assert.equal(sp.anims.attack?.loop, 'Attack', `${side} 的攻击循环`);
  }
});

test('模型的技能槽与本体一致（0/1/2），否则 S2/S3 会播成 S1 的动作', () => {
  const skins = skin.spine.front.anims.skills;
  assert.ok(isObj(skins), 'anims.skills 缺失 —— units.js 会退回 anims.skill（只有 S1）');
  for (const i of ['0', '1', '2']) {
    const clip = skins[i];
    assert.ok(isObj(clip), `技能槽 ${i} 缺失`);
    assert.equal(clip.index, Number(i), `技能槽 ${i}.index`);
    assert.equal(typeof clip.loop, 'string');
    assert.ok(clip.loop, `技能槽 ${i}.loop`);
  }
  // 与本体同一套槽位（本体 halo2 是 0/1/2）
  const base = assets.chars[CHAR].spine.front.anims.skills;
  assert.deepEqual(Object.keys(skins).sort(), Object.keys(base).sort(), '皮肤与本体技能槽必须一一对应');
});

test('模型文件真的在素材目录里（有素材时才校验）', () => {
  if (!assetsDir) return; // 纯代码检出：没有 public/assets，跳过
  for (const side of ['front', 'back']) {
    const sp = skin.spine[side];
    for (const url of [sp.skel, sp.atlas, ...sp.textures]) {
      const rel = relOf(url);
      assert.ok(existsSync(join(assetsDir, rel)), `${side}: 缺文件 ${rel}`);
    }
  }
});

test('模型的 URL 沿用清单自身的写法（相对 /assets 路径）', () => {
  // 线上/仓库清单的皮肤模型都用 `/assets/spine/...` 相对路径（assetViews 再按内容哈希成 /assets/~hash/…）。
  // 写成 CDN 绝对地址会指到资源站的 404（这套模型只在 fexli 镜像有），战斗里必然退回本体。
  assert.match(skin.spine.front.skel, /^\/assets\/spine\//, 'front.skel 必须是 /assets 相对路径');
  assert.match(skin.spine.back.skel, /^\/assets\/spine\//, 'back.skel 必须是 /assets 相对路径');
});
