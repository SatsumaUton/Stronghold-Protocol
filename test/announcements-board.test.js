// 公告板：置顶 / 分类 / 列表 + 详情（2026-12-28）
// 玩家端注入脚本在 matchmaker/public/client.js；管理端在 dashboard 与 matchmaker/public/admin.html。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('公告板数据：新深渊回响公告已加入且带置顶/分类，字段完整', () => {
  const list = JSON.parse(read('content/announcements.json'));
  assert.ok(Array.isArray(list) && list.length >= 18);
  for (const en of list) {
    assert.equal(typeof en.title, 'string');
    assert.ok(en.title.trim(), '公告要有标题');
    assert.ok(Array.isArray(en.paragraphs) && en.paragraphs.length, `${en.title} 要有正文`);
  }
  const echo = list.find((en) => /深渊回响.*全版本适配/.test(en.title));
  assert.ok(echo, '要有一条深渊回响全版本适配公告');
  assert.ok(list.some((en) => en.pinned === true), '公告板支持置顶公告（至少一条置顶）');
  assert.equal(echo.category, '更新');
  const text = echo.paragraphs.join('\n');
  for (const kw of ['第一期上半', '第三期下半', '深渊抉择', '祭坛 2.0', '深渊交易所', '深渊工坊', '祝福融合', '深渊符文', '悬赏合同', '排行榜']) {
    assert.ok(text.includes(kw), `公告要提到 ${kw}`);
  }
  const event = list.find((en) => /最强卫戍争霸赛/.test(en.title));
  assert.ok(event, '要有一条元旦跨年赛公告');
  assert.equal(event.category, '活动');
  const eventText = event.paragraphs.join('\n');
  for (const kw of ['1 月 1 日（元旦）21:00', '312990596', 'https://docs.qq.com/form/page/DRHFpaFFTT2NXU0JM', '第三期下半版本', '终极模拟', '未进入联防 +4 分', '队友兜住了 +2 分', '50 层盟约 +1 分', '普通 BOSS 关 +5 分', '隐藏关 +15 分', '一等奖', '二等奖', '三等奖', '4 人小队一人一个', '15 个工作日', '每队需至少有一位代表在群内']) {
    assert.ok(eventText.includes(kw), `元旦赛事公告要提到 ${kw}`);
  }
});

test('玩家端公告板：列表 + 详情、置顶、分类、未读提示与移动端返回列表', () => {
  const src = read('matchmaker/public/client.js');
  const i = src.indexOf('function installAnnouncement()');
  assert.ok(i > 0);
  const fn = src.slice(i, src.indexOf('// ---------------------------------------------------------------- 「恢复对局」按钮', i));
  assert.match(fn, /const sortList = \(list\) =>/, '置顶排序函数');
  assert.match(fn, /en\.pinned === true \? 1 : 0/, '置顶排在最前');
  assert.match(fn, /const categoryOf = \(en\) =>/, '分类（显式 category 或自动归类）');
  assert.match(fn, /KNOWN_CATS = \['更新', '活动', '系统'\]/);
  assert.match(fn, /ann-shell/, '列表 + 详情两栏');
  assert.match(fn, /ann-badge--pin/, '置顶徽标');
  assert.match(fn, /ann-badge--new/, '未读（新）徽标');
  assert.match(fn, /mm\.annReadIds/, '逐条已读记录');
  assert.match(fn, /返回公告列表/, '移动端详情可返回列表');
  assert.match(fn, /aria-label="公告分类"/);
  assert.match(fn, /is-detail/);
});

test('公告已读跟着账号云同步（换设备仍保持已读）', () => {
  const title = read('matchmaker/public/account-title.js');
  assert.match(title, /annSeen:\s*'mm\.annReadIds'/, '账号同步域 annSeen 要对应客户端真正读写的逐条已读键');
  assert.match(title, /function unionAnnReadIds\(/, '已读合并要用并集，不能把一端已读覆盖回未读');
  assert.match(title, /domain === 'annSeen'[\s\S]{0,160}normalizeAnnReadIds/, 'pullPrefs 要处理 annSeen');

  const client = read('matchmaker/public/client.js');
  const i = client.indexOf('function installAnnouncement()');
  const fn = client.slice(i, client.indexOf('// ---------------------------------------------------------------- 赛事招募入口', i));
  assert.match(fn, /addEventListener\('sp-prefs-pulled'/, '云端已读拉回后要重新计算未读红点');
  assert.match(fn, /const refreshUnreadDot = \(\) =>/, '要有统一的未读红点重算函数');
  assert.match(fn, /const seen = new Set\(readIds\(\)\)/, '未读按 mm.annReadIds 逐条判断');
});

test('管理端：置顶 / 分类字段在 dashboard 与 matchmaker admin 中可编辑并保留', () => {
  const dashHtml = read('dashboard/public/index.html');
  assert.match(dashHtml, /id="ann-edit-category"/);
  assert.match(dashHtml, /id="ann-edit-pinned"/);
  const dashApp = read('dashboard/public/app.js');
  assert.match(dashApp, /取消置顶/, 'dashboard 列表可快速切换置顶');
  assert.match(dashApp, /ann-edit-category/);
  assert.match(dashApp, /ann-edit-pinned/);
  assert.match(dashApp, /if \(pinned\) entry\.pinned = true; else delete entry\.pinned;/, '保存时写入/清除 pinned');
  assert.match(dashApp, /if \(category\) entry\.category = category; else delete entry\.category;/, '保存时写入/清除 category');

  const admin = read('matchmaker/public/admin.html');
  assert.match(admin, /\.\.\.x,/, '读取公告时保留 pinned/category 等扩展字段');
  assert.match(admin, /x\.pinned === true \? \{ pinned: true \}/);
  assert.match(admin, /data-pin/, '管理后台可切换置顶');
  assert.match(admin, /ann-cat-sel/, '管理后台可选分类');
  assert.match(admin, /ann-pinned/, '管理后台可勾选置顶');
  assert.match(admin, /annBoardItems\.unshift/, '新增公告插到最前，便于立刻看到');
});
