// 给「有精英二立绘、但皮肤区没有精二条目」的干员补上「精英二」那一格。
//
// 起因：0.4.2 新增的三位干员（截云 / 莫菲丝 / 镜匠）只有本体立绘与精二立绘，
// `skins` 是空的，干员调配选择界面便只剩「默认」一格。补上的条目字段与现有
// 253 位干员的 e2 条目逐字段一致：
//   name: '精英二', type: 'e2', group: '',
//   portrait / portraitE2 = chars[<id>].portraitE2
//   avatar   / avatarE2   = chars[<id>].avatarE2
// 精二复用本体战斗模型，现有 e2 条目都不带 spine，这里也不写 spine。
//
// 三份清单一起补（与 tools/fetch-missing-art.mjs 的口径相同）：
//   线上 shared/data/assets.json
//   仓库 data/assets.json
//   补丁快照 patcher/features/game-core-data/files/data/assets.json
//
//   node tools/add-e2-skins.mjs            # 只体检，不写
//   node tools/add-e2-skins.mjs --apply    # 写入三份清单
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SP = process.env.SP_ROOT || path.resolve(ROOT, '..');
const APPLY = process.argv.includes('--apply');
const LIVE = path.join(SP, 'shared', 'data', 'assets.json');
const REPO = path.join(ROOT, 'data', 'assets.json');
const PATCHER = path.join(ROOT, 'patcher', 'features', 'game-core-data', 'files', 'data', 'assets.json');
const ASSETS = path.join(SP, 'shared', 'assets');

/** 这个干员是否已经有精二条目（按 type / name 判，和 ui/skins.js 的排序口径一致）。 */
const hasE2 = (ch) => Object.values(ch && ch.skins || {}).some((s) => s && (s.type === 'e2' || s.name === '精英二'));

const relOf = (u) => String(u || '').replace(/^https?:\/\/[^/]+/, '').replace(/^\/assets\//, '');
const hasFile = (u) => { const r = relOf(u); return !!r && fs.existsSync(path.join(ASSETS, r)); };

/** 需要补的干员：有精二立绘与头像、皮肤里却还没有精二条目。 */
function plan(doc) {
  const todo = [];
  for (const [cid, ch] of Object.entries(doc.chars || {})) {
    if (!ch || !ch.portraitE2 || !ch.avatarE2) continue;
    if (hasE2(ch)) continue;
    todo.push({ cid, portrait: ch.portraitE2, avatar: ch.avatarE2 });
  }
  return todo;
}

for (const file of [LIVE, REPO, PATCHER]) {
  if (!fs.existsSync(file)) { console.log(`缺清单：${file}`); continue; }
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const todo = plan(doc);
  console.log(`\n${APPLY ? '写入' : '检查'} ${path.relative(SP, file)}：待补 ${todo.length} 位`);
  for (const x of todo) {
    const ok = hasFile(x.portrait) && hasFile(x.avatar);
    console.log(`  ${ok ? '+' : '!'} ${x.cid}  ${relOf(x.portrait)}${ok ? '' : '（本地缺图，仍登记，资源站可能有）'}`);
  }
  if (!APPLY || !todo.length) continue;
  for (const x of todo) {
    const ch = doc.chars[x.cid];
    ch.skins = ch.skins && typeof ch.skins === 'object' ? ch.skins : {};
    ch.skins.e2 = {
      name: '精英二',
      type: 'e2',
      group: '',
      portrait: x.portrait,
      portraitE2: x.portrait,
      avatar: x.avatar,
      avatarE2: x.avatar,
    };
  }
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n');
}

console.log(APPLY ? '\n已补并写回三份清单。' : '\n（未加 --apply：只体检，不写清单）');
