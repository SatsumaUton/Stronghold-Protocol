// test/ui/local-features-wiring.test.js —— 本服自有功能「接线」守卫
//
// 起因（2026-12-03，维护者两次反馈）：
//   ① 「新增『同盟盟约速查』…这个功能我没有看到啊。你确定你做了吗」——
//      BondsFlyout 函数写得好好的（三个格子、行高镜像、拖动翻页全都有），
//      但 TeamPanel 的 JSX 里**从来没有调用它**，game.js 也没传 onFlyToggle / flyOps /
//      seatBonds / onBond / onOp。两道断点叠在一起，功能等于不存在。
//   ② 「当玩家离开房间可以投票踢出的功能是不是没有了」「默认由 AI 接管，也没有看到」——
//      服务端与服务端测试都正常，但队伍栏上看不出哪个座位被接管了
//      （`p.isBot` 是 false —— 座位是人，只是 AI 代打）。
//
// 这类事故的共同点：代码在、测试绿、但**玩家看不到**。它们不会让任何测试变红，
// 所以需要一条专门盯「渲染点 / prop 接线」的守卫。
//
// 这份测试读源码文本做断言（渲染点没法在 node 里跑 DOM），锁住三件事：
//   ① TeamPanel 必须真的渲染 <BondsFlyout>，并连同 .team__fly-bg 底板；
//   ② game.js 必须把五个速查 prop 传给 TeamPanel（缺 onFlyToggle 浮窗根本不渲染）；
//   ③ 队伍栏必须显示「托管」徽章，且读的是 offlineTakeover（不是 isBot）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const TEAM = read('public/js/ui/teamPanel.js');
const GAME = read('public/js/screens/game.js');
const CSS = read('public/css/screens/game.css');
const KICK = read('public/js/ui/kickVote.js');

/** 取一个渲染点（`<${Name} … />`）的完整属性文本。 */
function renderAttrs(src, name) {
  const at = src.indexOf(`<\${${name}}`);
  if (at < 0) return null;
  const rest = src.slice(at);
  const end = rest.indexOf('/>');
  return end < 0 ? null : rest.slice(0, end);
}

test('TeamPanel 真的渲染「同盟盟约速查」浮窗（PR #922 / §37.380、§37.384）', () => {
  const attrs = renderAttrs(TEAM, 'BondsFlyout');
  assert.ok(attrs, 'TeamPanel 必须调用 <${BondsFlyout}> —— 没有渲染点，浮窗永远不出现（2026-12-03 的事故）');
  for (const prop of ['players=', 'myId=', 'open=', 'onBond=', 'flyOps=', 'seatBonds=', 'onOp=', 'rowH=', 'layersDisabled=']) {
    assert.ok(attrs.includes(prop), `BondsFlyout 的渲染点缺 ${prop}（浮窗会缺一整格）`);
  }
});

test('浮窗的深色底板跟着一起渲染（从屏幕左边连到队伍栏后面）', () => {
  assert.ok(/bondsOpen \? html`<div class="team__fly-bg"/.test(TEAM),
    '.team__fly-bg 是官方那块整幅深色底板的元素，必须和浮窗同条件渲染');
  assert.ok(CSS.includes('.team__fly-bg'), 'game.css 里要有 .team__fly-bg 的样式');
});

test('game.js 把五个速查 prop 都传给 TeamPanel（缺 onFlyToggle 浮窗根本不渲染）', () => {
  const attrs = renderAttrs(GAME, 'TeamPanel');
  assert.ok(attrs, 'game.js 必须渲染 <${TeamPanel}>');
  // onFlyToggle 是硬开关：teamPanel 的 `if (!onFlyToggle || …) return` 直接短路
  assert.match(attrs, /onFlyToggle=\$\{/, '缺 onFlyToggle —— 浮窗连渲染都不会开始');
  for (const prop of ['flyOps=', 'seatBonds=', 'onBond=', 'onOp=']) {
    assert.ok(attrs.includes(prop), `TeamPanel 渲染点缺 ${prop}（对应的那一格是空的）`);
  }
  // 观战席不订阅：服务端拒绝观战者的 g.peek
  assert.ok(/onFlyToggle=\$\{spectator \? null : actions\.peek\}/.test(attrs),
    '观战席不能订阅 peek（服务端会拒绝），必须是 `spectator ? null : actions.peek`');
});

test('队伍栏显示「托管」徽章，并且读 offlineTakeover 而不是 isBot', () => {
  // 掉线接管的座位 `isBot` 仍是 false（座位是人的，只是 AI 代打），
  // 所以只看 isBot 的话队伍栏完全看不出谁被接管了（维护者 2026-12-03「也没有看到」）。
  assert.match(TEAM, /p\.offlineTakeover === true \? html`<span class="team__ai team__ai--offline"/,
    'TeamPanel 必须在 offlineTakeover 的座位上渲染托管徽章');
  assert.ok(TEAM.includes("t('该博士已掉线，由 AI 托管其席位')"), '徽章要有 title 说明（掉线 + AI 托管）');
  assert.ok(CSS.includes('.team__ai--offline'), 'game.css 要有 .team__ai--offline 的样式（与 AI 座位区分）');
});

test('投票移出：按钮与投票条的渲染点都在，且资格口径与 offlineTakeover 一致', () => {
  const attrs = renderAttrs(TEAM, 'KickAction');
  assert.ok(attrs, 'TeamPanel 必须渲染 <${KickAction}>（每行的「投票移出」按钮）');
  assert.match(TEAM, /<\$\{KickVoteNotice\} pub=\$\{pub\} \/>/, '队伍栏顶部要能看到进行中的投票（同意 / 反对 / 撤回）');
  // 资格判定必须读 offlineTakeover（与 server 的 kickTargetEligible 同一口径）
  assert.match(KICK, /target\.offlineTakeover === true/, 'kickable 必须要求 offlineTakeover，不能只看 connected');
  assert.match(KICK, /PHASE\.SP_DRAFT/, '只在 SP_DRAFT / PREP 允许发起');
  assert.match(KICK, /PHASE\.PREP/, '只在 SP_DRAFT / PREP 允许发起');
});
