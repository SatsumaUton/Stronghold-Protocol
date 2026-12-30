// test/ui/skin-fx.test.js —— 皮肤专属特效（data/skin-fx.json）的查表与替换。
//
// 官方机制：皮肤预制件的 `_replaceEffectPairs` 把特效名加后缀（shining_attack_01_hit →
// shining_attack_01_hit_summer#1）；干员预制件与召唤物预制件分开（op / token）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeSkinFx, skinEffectFor } from '../../public/js/render/vfx/skinfx.js';

const DOC = {
  format: 'skin-fx',
  version: 2,
  skins: {
    char_147_shining: {
      char_147_shining_summer_1: {
        op: {
          shining_attack_01_hit: 'shining_attack_01_hit_summer#1',
          shining_skill_02_start: 'shining_skill_02_start_summer#1',
        },
        token: {},
      },
      char_147_shining_sale_14: {
        op: { shining_attack_01_hit: 'shining_attack_01_hit_sale#14' },
        token: {},
      },
    },
    char_250_phatom: {
      char_250_phatom_ghost_1: {
        op: {
          phatom_attack_01_hit: 'phatom_attack_01_hit_ghost#1',
          common_char_birth_01: 'phatom_birth_01_start_ghost#1',
        },
        token: {
          phatom_attack_01_hit: 'token_phatom_attack_01_hit_ghost#1',
          token_phatom_skill_01_buff: 'token_phatom_skill_01_buff_ghost#1',
        },
      },
    },
  },
};

test('normalizeSkinFx：摊平成按皮肤 id 索引的表（op / token 两张），键全小写', () => {
  const m = normalizeSkinFx(DOC);
  assert.equal(m.size, 3);
  const summer = m.get('char_147_shining_summer_1');
  assert.equal(summer.op.get('shining_attack_01_hit'), 'shining_attack_01_hit_summer#1');
  assert.equal(summer.token.size, 0);
  const ghost = m.get('char_250_phatom_ghost_1');
  assert.equal(ghost.op.get('phatom_attack_01_hit'), 'phatom_attack_01_hit_ghost#1');
  assert.equal(ghost.token.get('phatom_attack_01_hit'), 'token_phatom_attack_01_hit_ghost#1');
});

test('skinEffectFor：穿了对的皮肤就返回皮肤特效名', () => {
  const m = normalizeSkinFx(DOC);
  assert.equal(
    skinEffectFor(m, 'char_147_shining_summer_1', 'shining_attack_01_hit'),
    'shining_attack_01_hit_summer#1',
  );
  assert.equal(
    skinEffectFor(m, 'char_147_shining_sale_14', 'shining_attack_01_hit'),
    'shining_attack_01_hit_sale#14',
  );
});

test('skinEffectFor：干员与召唤物用各自的表；召唤物可回落到干员表', () => {
  const m = normalizeSkinFx(DOC);
  assert.equal(
    skinEffectFor(m, 'char_250_phatom_ghost_1', 'phatom_attack_01_hit', 'op'),
    'phatom_attack_01_hit_ghost#1',
  );
  assert.equal(
    skinEffectFor(m, 'char_250_phatom_ghost_1', 'phatom_attack_01_hit', 'token'),
    'token_phatom_attack_01_hit_ghost#1',
  );
  assert.equal(
    skinEffectFor(m, 'char_250_phatom_ghost_1', 'token_phatom_skill_01_buff', 'token'),
    'token_phatom_skill_01_buff_ghost#1',
  );
  assert.equal(
    skinEffectFor(m, 'char_250_phatom_ghost_1', 'common_char_birth_01', 'token'),
    'phatom_birth_01_start_ghost#1',
    '召唤物表没有的键回落到干员表',
  );
  assert.equal(
    skinEffectFor(m, 'char_250_phatom_ghost_1', 'token_phatom_skill_01_buff', 'op'),
    null,
    '干员视图不查召唤物表',
  );
});

test('skinEffectFor：大小写不影响命中（客户端 library 一律 toLowerCase）', () => {
  const m = normalizeSkinFx(DOC);
  assert.equal(
    skinEffectFor(m, 'CHAR_147_SHINING_SUMMER_1', 'Shining_Attack_01_Hit'),
    'shining_attack_01_hit_summer#1',
  );
});

test('skinEffectFor：没穿皮肤 / 皮肤不认识 / 该特效应没映射 → null（回落基础特效）', () => {
  const m = normalizeSkinFx(DOC);
  assert.equal(skinEffectFor(m, null, 'shining_attack_01_hit'), null);
  assert.equal(skinEffectFor(m, '', 'shining_attack_01_hit'), null);
  assert.equal(skinEffectFor(m, 'char_147_shining_marthe_13', 'shining_attack_01_hit'), null);
  assert.equal(skinEffectFor(m, 'char_147_shining_summer_1', 'shining_attack_01_miss'), null);
  assert.equal(skinEffectFor(m, 'char_147_shining_summer_1', 'token_only'), null);
  assert.equal(skinEffectFor(null, 'char_147_shining_summer_1', 'shining_attack_01_hit'), null);
});

test('normalizeSkinFx：兼容 version 1 的扁平表，脏数据不炸', () => {
  assert.equal(normalizeSkinFx(null).size, 0);
  assert.equal(normalizeSkinFx({}).size, 0);
  const legacy = normalizeSkinFx({ skins: { c: { m: { a: 'X', b: null } } } });
  assert.equal(legacy.get('m').op.get('a'), 'x');
  assert.equal(legacy.get('m').token.size, 0);
  const dirty = normalizeSkinFx({ skins: { c: { m: { op: { a: 1, b: null, ok: 'X' }, token: null } } } });
  assert.equal(dirty.get('m').op.size, 1, '只保留字符串对');
  assert.equal(dirty.get('m').op.get('ok'), 'x', '值也小写');
});

test('data/skin-fx.json（正式表）：按官方 _replaceEffectPairs 修正，含干员 / 召唤物两张表且目标素材都在清单里', () => {
  const doc = JSON.parse(readFileSync(new URL('../../data/skin-fx.json', import.meta.url), 'utf8'));
  assert.equal(doc.format, 'skin-fx');
  assert.equal(doc.version, 2);
  assert.equal(doc.counts.skins, 278);
  assert.ok(doc.counts.opPairs > 5000 && doc.counts.tokenPairs > 500);

  const kalts = doc.skins.char_003_kalts.char_003_kalts_boc_6;
  assert.equal(kalts.op.common_char_birth_01, 'kalts_birth_01_boc#6', '官方 fromEffect 是 common_char_birth_01');
  assert.equal(kalts.op.kalts_birth_01, undefined, '旧版把皮肤名去后缀得到的错误基础名不再存在');
  assert.equal(kalts.token.token_kalts_attack_01_hit, 'token_kalts_attack_01_hit_boc#6');

  const phatom = doc.skins.char_250_phatom.char_250_phatom_ghost_1;
  assert.equal(phatom.op.phatom_attack_01_hit, 'phatom_attack_01_hit_ghost#1');
  assert.equal(phatom.token.phatom_attack_01_hit, 'token_phatom_attack_01_hit_ghost#1');

  assert.equal(doc.skins.char_103_angel.char_103_angel_sale_8.op.angle_attack_01_hit, 'angle_attack_01_hit_sale#8');
  assert.ok(doc.skins.char_188_helage.char_188_helage_snow_9.op.helage_skill_03_range);
  assert.equal(doc.skins.char_4133_logos.char_4133_logos_sale_21.op.logos_attack_hit_01, 'logos_attack_hit_01_sale#21');
  assert.equal(doc.skins.char_4132_ascln.char_4132_ascln_sale_21.op.ascln_skill_01_hit_01, 'ascln_skill_01_hit_01_sale#21');

  const list = JSON.parse(readFileSync(new URL('../../data/local-fx.json', import.meta.url), 'utf8'));
  const prefabs = new Set(Object.keys(list.groups['fx/prefabs']).map((k) => k.toLowerCase()));
  const missing = [];
  for (const byModel of Object.values(doc.skins)) {
    for (const spec of Object.values(byModel)) {
      for (const kind of ['op', 'token']) {
        for (const target of Object.values(spec[kind] || {})) {
          if (!prefabs.has(target.toLowerCase())) missing.push(target);
        }
      }
    }
  }
  assert.deepEqual(missing, [], '每个皮肤特效目标都在 data/local-fx.json 的清单里');
});
