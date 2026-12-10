# 补丁包（patcher）

这里保存**本服相对上游的全部改动**，以及一键还原/重打脚本。上游升级时靠它把功能原样装回去。

## ⚠ 2026-10-26 补齐说明

此前这份 README 写着「涉及的游戏文件只有两个」——那是补丁体系刚建立时的状态。
之后功能不断扩张，补丁没有跟着更新，一度有 **138 个功能代码文件**（5–20 人大厅、
并发草稿、悬赏计时、跳过按钮、联防分段、重连窗口、恢复对局、代号规则等）**不在任何补丁里**，
上游升级时会全部丢失。

现已全部补齐，当前覆盖 **312 个文件 / 200 个运行时改动，未覆盖 0**。

## 怎么确认没有遗漏

```bash
node patcher/check-coverage.mjs          # 有遗漏则退出码 1
node patcher/check-coverage.mjs --list   # 列出全部文件
```

它把「当前代码相对 upstream/master 的所有改动」与「patcher/features 的覆盖集合」逐文件对比。
**每次加完功能请跑一次**；上游升级前更要跑。

不纳入补丁管理的路径（脚本里已内置）：`public/vendor/`（第三方库，上游整包替换）、
`test/`、`tools/`、`schemas/`、`packs/`、`nginx/`（部署配置，见 `deploy/nginx.conf`）、
`package*.json`、图片资源、以及上游 `.gitignore` 明令禁止提交的 `matchmaker/public/admin.html`。

## 目录

```
patcher\
├─ features\                每个功能一个目录
│  └─ <feature>\
│     ├─ base\<path>        上游原版（来自 upstream/master）
│     └─ files\<path>       我们的版本
├─ features.json            功能清单与说明
├─ orig\                    早期锚点补丁的官方原版
├─ apply.mjs                锚点补丁（幂等插入）
├─ restore.mjs              还原为官方原版
└─ check-coverage.mjs       补丁完整性检查
```

### 功能分组（features/）

| feature | 内容 |
|---|---|
| `game-core-match` | 对局核心：5–20 人大厅、并发草稿、悬赏/盟约、跳过、联防分段、视图下发 |
| `game-core-server` | 服务端本体：连接/会话、重连窗口、持久化、HTTP 路由、模拟数据 |
| `game-core-shared` | 前后端共享常量与规则 |
| `game-core-client-core` | 客户端核心：启动、连接、资源、音频、状态存储 |
| `game-core-client-ui` | 客户端 UI 组件 |
| `game-core-client-screens` | 客户端界面 |
| `game-core-client-render` | 客户端渲染 |
| `game-core-client-style` | 客户端样式 |
| `game-core-data` | 数据与开关（房间 TTL、建房限制） |
| `server-idle-guard` | 挂机踢人、同 IP 建房与 AI 上限 |
| `server-snapshot-checkpoint` | **悬赏决策 insertBefore 崩溃的修复 + 怎么让它真的到玩家浏览器**（2026-11-16）<br>症状：机变/悬赏决策（`ui/choiceOverlay.js` 的 ChoiceOverlay/ChoiceView）里点一张卡、再取消或确认时报 `Failed to execute 'insertBefore' on 'Node': parameter 1 is not of type 'Node'`，整个对局界面崩成 SYSTEM FAULT。**已用真浏览器复现（Edge headless + CDP，跑的是真实组件）**：`armed` 从某张卡变回 null 那一次 diff 就会抛，真因是 `ui/components.js` 的 `html = htm.bind(hFresh)` —— `hFresh` 里的 `this[0] = 3` 会把 htm 的模板缓存改成「已渲染」，某些模板第二次构建时 htm 直接把**参数数组**（`['div', props, child, child]`）当成 vnode 交回来，Preact 于是往 DOM 里插 `undefined`。修法两层：① `public/vendor/preact.module.js` 的提交阶段加判空（`n.__e==null?0:…`，`tools/vendor.mjs` 重新生成时自动补），这一层是「整类崩溃不再致命」；② 让新文件真的到浏览器 —— `/vendor/*.js` 原来是 `public,max-age=86400` 且被 130+ 个文件用**相对路径** import（`hooks.module.js` 里写死 `./preact.module.js`），只改 index.html 的 importmap 会分裂出两个 preact 实例。所以改在 nginx（部署目录 `nginx/conf/nginx.conf`，**不入补丁**）：`map "$uri:$is_args$args" $sp_vendor_bust` 把不带查询串的三个 vendor 请求 302 到 `?v=20261116a`（节点对 `?v=` 给 immutable），再加一次性的 `Clear-Site-Data: "cache"`（按 `$time_iso8601` 只认 2026-11-16，并用 `sp_cfix` cookie 保证每个浏览器只清一次）—— 否则缓存的旧副本还新鲜时浏览器根本不发请求，看不到 302。以后换 vendor：只改 nginx 里那个版本号。 | `public/vendor/preact.module.js`（不入库，由 `tools/vendor.mjs` 生成）<br>`tools/vendor.mjs`<br>部署目录 `nginx/conf/nginx.conf`（`$sp_vendor_bust` / `$sp_cache_reset_day` / `$sp_clear_site_data`） | 不入补丁（vendor + 部署配置） | 刷新页面（nginx reload 后新访客自动生效） |
| 房间/对局快照与 Redis 检查点 |
| `server-player-capacity` | 5–20 人容量与实验选项 |
| `matching-party` | 组队匹配、跨节点转房 |
| `account-and-dashboard` | 账号登录 / 管理后台 |
| `client-*` 系列 | 公告、观战、游客建房、表情弹幕、资源缓存、商店布局、皮肤导入 |
| `deployment` | nginx、PM2、watchdog |

## 本服新增功能登记表（改代码后请对照更新）

> **这是防止「下次又忘记」的核心表。** 每加一个本服独有功能，就在下面加一行，
> 写清它动到的文件与所属补丁 —— 上游升级后按这张表逐项验收，缺哪个补哪个。
>
> 维护规则：**改了表里任何一行的文件，同一提交里把这张表对应的说明也更新掉。**
> 新增功能漏登记时，`check-coverage.mjs` 只能保证「文件进了补丁」，
> 但**不能**保证「下次升级时有人记得验收它」—— 这一步只能靠这张表。

### 深渊回响的独立性（2026-11-06）

**要求（维护者）：原版更新不许让深渊回响失效。**


> **仓库分离**：深渊回响有**自己的私有仓库**，独占文件（`echo*.js` / `echoLobby.js` / 深潜快照 / 深潜测试…）
> 只放在那边，公开仓库不许出现 —— 见 [docs/DEEPECHO-REPO.md](../docs/DEEPECHO-REPO.md)，
> 检查用 `node patcher/check-repo-split.mjs`（`--apply` 摘索引、`--strict` 接 CI）。
上游更新走 `restore → 升级 → apply.mjs`（服务端锚点）与 `merge-features.py`（功能快照三方合并）：
官方文件是**整文件覆盖**的，只有 `patcher/features/<id>/files/` 的快照能把我们的改动救回来。
所以「深潜会不会被原版更新搞坏」=「带深潜逻辑的文件有没有最新快照 + 有没有在两张表里登记」。

这条不变量由 **`node patcher/check-deepecho.mjs`** 守住，并且是 `npm test` 的一部分
（`test/patcher/deepecho-isolation.test.js`）：

| 检查 | 说明 |
|---|---|
| 文件清单不靠人记 | 扫描 `server/ public/ shared/ matchmaker/ dashboard/ data/ content/ mm/` 里所有出现 `deepecho` / `echoVariant` / `echoBlessing` / `echoPhase` / `echoCurse` / `深渊回响` / `深潜` 等标记的运行文件（当前 **97** 个） |
| 快照逐字节一致 | 每个文件都要在 `patcher/features/deepecho/files/` 里有一份**和仓库完全相同**的副本；过期 = 上游一升级就回退到旧版本 |
| `features.json` 登记 | 有 `deepecho` 项（状态 `ported`、文件清单、验收项），升级清单里才有人知道要移植 |
| `index.json` 登记 | **关键**：`merge-features.py` 只读 `patcher/features/index.json`；缺项 = 合并阶段整份功能被忽略 |
| 测试齐全 | 18 个深潜测试文件必须存在（升级后按这份清单重跑） |

```bash
node patcher/check-deepecho.mjs          # 检查（有问题退出码 1）
node patcher/check-deepecho.mjs --list   # 打印完整清单
node patcher/check-deepecho.mjs --fix    # 把漂移/缺失的文件补进快照，并同步 index.json
```

**每次改完深潜代码（哪怕只改一行）都要跑一次 `--fix` 再提交**，否则下次上游更新会把它吞掉。
负向验证过：把 `echoPhase.js` 的快照改坏一个字节，守卫立刻报「快照过期: 1」并退出码 1。

> 深潜没有 `base/` 副本，`merge-features.py` 对它走 `no-base-keep-ours`：**整份保留我们的版本**。
> 这正是「原版更新不影响深潜」想要的效果；代价是这些文件里上游的新改动不会自动合并进来 ——
> 升级后需要人工看一眼上游是否在这些文件里改了与深潜无关的东西。

### 玩法与对局

| 功能 | 涉及文件 | 所属补丁 | 生效方式 |
|---|---|---|---|
| **座位三态：在线 / 离线 / 已离场（附原因，重启后仍在）**（2026-11-29，维护者：「被踢」和「离线」不要用同一个状态显示」＋「需要保证节点重启以后被踢出的状态依然存在」）<br>症状：LCRN 那种房（一人挂机被移出、一人掉线保存中）在控制台与后台显示成两个一模一样的「离线」。<br>**根因**：`left` 从来没有离开服务端 —— `lobby.stats()` 用 `!s.left` 把离场座位 `continue` 掉、`matchmaker.roomInfo()` 的 `offline` 把 `left === true` 也算进去、`players[].connected` 丢掉 `left`；界面只认 `connected === false`。更糟的是 `lobbyState.fallbackRoom`（日志「restored by fallback」那条兜底路径）把座位写死成 `left: false`，于是重启后**被移出的座位会「复活」成普通离线座位**。<br>**现在的口径**：四种座位互不重叠 —— 在线（`connected && !left`）/ 离线（`!left && !connected`，重连窗口里）/ 已离场（`left`，附原因）/ AI。原因走 `removeMember(room, playerId, { reason })` → `seat.leftReason`（`SEAT_FIELDS` 已带它，跟着座位进 Redis；`LEFT_REASONS` = afk / kicked / left / expired / timeout / switch）→ `roomInfo().players[].leftReason` → 两处界面显示「已离场·挂机移出」。`lobby.stats()` 与 dashboard 汇总各多一项 `departed`（节点卡片「N 玩家 · M 离线 · K 已离场」）。**重启**：`roomFrom` 保留 `left` + `leftReason`（会话没回来的座位补 `expired`），`fallbackRoom` 不再抹掉 `left`；检查点里 `PLAYER_FIELDS` 本来就存 `ps.left`，所以恢复出来的对局与房间仍然都是「已离场」。<br>⚠ 老存档没有 `leftReason`：显示成不带原因的「已离场」，不猜。 | `server/lobby.js`（`removeMember` 收 `reason` + 10 个调用点、`stats()` 加 `departed`）<br>`server/persist/lobbyState.js`（`SEAT_FIELDS` 加 `leftReason`、`LEFT_REASONS`、`roomFrom` / `fallbackRoom` 保留离场状态）<br>`matchmaker/server.js`（`roomInfo()` 三档计数 + `players[].left` / `leftReason`）<br>`matchmaker/public/admin.html`（**不入库，仅部署**）<br>`dashboard/server.js`（节点行与汇总带 `departed`）<br>`dashboard/public/app.js`（房间表与节点卡片）<br>`shared/admin-ui/room-tags.css`（`.room-player.is-left`）<br>`test/health/departed-vs-offline.test.js`（**新增**）、`test/persist/departed-reason-restart.test.js`（**新增**）、`test/health/offline-not-counted.test.js`（同口径更新） | `account-and-dashboard` / `admin-ui-shared` / `game-core-server` | 刷新页面 + **重启节点** + 重启 matchmaker + 重启 dashboard |
| **踢人投票（票出掉线队友）**（2026-11-06）<br>同盟房里队友**掉线**（`connected === false`）后，队伍面板出现「投票移出」：发起 → 其余在线真人投票 → 过半通过后把该座位移除（沿用既有的 `removeMember` 踢出记录，被踢的人加不回来）。规则全在 `server/match/match/kickVote.js`（落地 + 混入 `Match.js` + `intents.js` 派发 + `views.js` 下发 `public.kickVote`），按钮在 `public/js/ui/kickVote.js`（挂到 `teamPanel.js`），协议 `g.kickVote` / `g.kickBallot`。**注意**：`shared/protocol.js` 的 `C2S` 白名单必须同时登记这两个动作，否则 `net.js` 在客户端就拦掉（与 `g.bondPlan` 同一个坑）。<br>⚠ **补归档（2026-11-06）**：这两个新文件当时漏进补丁，`check-coverage.mjs` 报「未进补丁: 2」，上游升级会直接丢失 —— 现已归档到 `patcher/features/kick-vote/` 并登记 `index.json`。 | `server/match/match/kickVote.js`（**独占新增**）<br>`public/js/ui/kickVote.js`（**独占新增**）<br>`server/match/Match.js`<br>`server/match/match/intents.js`<br>`server/match/match/views.js`<br>`shared/protocol.js`<br>`public/js/ui/teamPanel.js` | `kick-vote`（+ `game-core-match` / `game-core-shared` / `game-core-client-ui`） | 刷新页面 + **重启节点** |
| **游戏内管理员工具**（2026-10-31）<br>在对局中点击左上角「节点状态」胶囊（`📊 汐斯塔 · 正常`），打开刷干员 / 装备 / 盟约 / 策略 / 数值 / 阶段 / 商店 / 机变 / 召唤物的面板。**权限（两道门，缺一不可）**：① 身份门 `session.adminId` = 账号 `role in (owner,admin)`；② 验码门 `session.adminTool` = 持有**只在管理后台生成**的一次性验证码换来的令牌（`typ=admin`）。服务端每次 hello 重算并通过 `welcome` 下发 `adminId` / `adminCode` / `adminTools`，普通玩家三者皆 false。**退出授权**走 `POST /api/admintool/revoke` 写吊销时间点，节点比对 `iat` 拒绝旧令牌。**二次确认**：全局类（`phase`/`round`/`timers`/`shop`）与他人座位类（`teamLp`、指定别人 uid 的 `token`）必须点确认，自身类不打断；面板顶部可选「免确认」，勾上时显示橙色警示并可一键恢复。**验证码**：后台「生成游戏内验证码」出 6 位码，10 分钟有效，兑换后得 4 小时 adminToken。 | `server/net.js`（下发 `welcome.adminTools`）<br>`server/lobby.js`（`g.test` 对 `session.admin` 放行；座位映射带 `admin`）<br>`server/match/PlayerState.js`（`this.admin`）<br>`server/match/match/testCommands.js`（`ps.admin` 放行）<br>`server/match/Match.js`（管理员座位时初始化计量/审计状态）<br>`public/js/store.js`（`adminTools` 初始字段）<br>`public/js/main.js`（`onWelcome` 赋值）<br>`public/js/ui/hud.js`（延迟胶囊开面板）<br>`public/js/ui/adminTools.js`（面板本体 + 二次确认）<br>`public/css/screens/game.css`（`.admintools*`）<br>`matchmaker/account.cjs`（`tools.game` 权限、`/api/admin2/tool-code`、`/api/admintool/exchange`）<br>`matchmaker/public/admin.html`（生成按钮、权限预设、危险权限红框） | `server` / `game-core-client-ui` / `game-core-client-style` / `matchmaker` | 刷新页面 + 重启节点 + 重启 matchmaker |
| **深渊回响（无尽深潜）**（2026-11-03）<br>第三模式：`mode: 'coop'` + `variant: 'deepecho'`，不新增 mode 值。打完玩家实际到达的最后一个 boss（R15/16）不进结算，转入**无尽深潜**：只有团灭才结束（`ECHO_SAFE_ROUND=999` 只防爆），深度即成绩。数值两段：R15–R30 血×1.2/攻×1.1，**R31 起 ×1.10/×1.05 永不见顶**（原 120× 硬封顶已取消）。结构难度：词条上限 3→8 随深度、精英每 3 层（R30 后 2 只、R60 后 3 只、位置随机）。波次：1–15 层 = 原版该回合的波次形状 × `ECHO_EARLY_GROWTH`；**每一层都从模板库**（原版 1..13 回合各做一批配比变体）里随机抽一套，怪种永远取自原版某一关；**16 层以后只数由深度设计**（`echoDeepWaveShape`：110 × 1.2^轮 × 轮内爬升，硬顶 `ECHO_MAX_UNITS = 160`，时限固定成最后一关的时长），不再跟着数据回合的只数走（旧实现在深度 16 会从 112 只掉到 14 只）。boss 返场固定 R20/25/30/35…；悬赏 R18/23/28…（避开 boss 层，目标从本回合已生成波次现抽，赏金 `clamp(round(最大生命×数量/15000×(1+0.15×深度)),1,8)`）；祝福每 5 层三选一（资金+40 / `batPct:-0.1` / 金币×1.2）。玩家侧：`disableLayerCap` 默认开；限伤按 `hitLimitMul = 当前hpMul/6.687` 缩放（`sim` 仅加 2 行、缺省 1）；**层数奖励封顶**：层数放开到 1e9，但「按层发奖励」三条通道（远见 / 奇迹的资金、维多利亚每 25 层的维式重锤）按 `ctx.bondLayerCoinCap = 999` 结算，否则 5000 层会一次补发 200 件锤子（玩家 2026-11-08 反馈）。备战阶段服务端**不发明细**，只给 `m.public.echo.intel = { threat, elite, nextNodeRound, nextNodeIn }`。**管理员门禁**：`lobby.create` 只放行 `session.adminId === true`，其余 `TEST_FORBIDDEN` | `server/match/match/echo.js`<br>`server/match/match/echoPhase.js`<br>`server/match/match/echoWords.js`<br>`server/match/match/echoBlessing.js`<br>`server/match/match/echoBounty.js`<br>`server/match/match/echoWaves.js`<br>`server/match/{Match,waves,gamedata,snapshot}.js`<br>`server/match/match/{phases,bossRounds,combat,settle,views,intents}.js`<br>`server/lobby.js`、`server/persist/lobbyState.js`、`shared/protocol.js`<br>`server/sim/attack/health.js`（限伤乘数）<br>`public/js/ui/{enemyDrawer,echoBlessing,echoStatus,gameActions}.js`、`public/js/screens/game.js`<br>`test/match/echo*.test.js` | `deepecho` | 刷新页面 + **重启节点** |
| **技能特效在 0.4.1 合并后丢失**（2026-12-03，玩家：「部分干员在更新 0.4.1 后技能特效不见了，例如余的 S3」）<br>**根因（合并吃掉了 0.4.1 的渲染分支）**：① `render/vfx/skillfx.js` 的 `_bound` 少了 0.4.1 的 `bind.slots` 分支（号角 S2/S3 的过载按朝向选 `_back`/`_front`）与 `_boundHits`（流明 S1 的 `hits` 场火花），于是那几条 fx 直接 `keys` 为空 → 什么都不播；② `attackFx` 少了 `FX_BINDINGS.onAttack`（折桠 S2 被挡下的那一击）。<br>**余 S3 自己的一层**：官方火墙是 `FX_COVER`（`skchr_yu_3 → ['firewall']`）压掉 2D 火墙的前提，而官方墙由 `YuS3EffectBehaviour` 铺（`render/vfx/yuwall.js`）。只要它没铺出来（prefab/控制器没加载、没有场地矩形、还没组装），2D 火墙又被 `FX_COVER` 吞掉 → 「技能开了，什么都没有」。现在 `_covered` 要求官方墙**真的在画**（`walls` 里有该单位、`started`、至少一块 `alive`；开启那一帧给一次机会），没有再放行程序化火墙。这只对 `kind === 'firewall'` 生效，其它 `FX_COVER` 口径不变。<br>回归 `test/render/vfx-yu-s3-cover.test.js`（官方墙在 → 吞 2D；缺 prefab / 缺矩形 → 2D 照播；`onAttack` 绑定在） | `public/js/render/vfx/skillfx.js`（`_bound` 的 `slots` / `_boundHits`、`attackFx` 的 `onAttack`、`_covered` 的火墙判据）<br>`test/render/vfx-yu-s3-cover.test.js`（**新增**） | `game-core-client-render` | 刷新页面（`public/js`，无节点重启） |
| **深渊回响：主题转化祝福**（2026-11-05）<br>11 条祝福把队伍**附加盟约**的主题转成对敌压制（奥术→术蚀 / 坚守→反震 / 精准→洞穿 / 灵巧→缠足 / 迅捷→迟滞 / 助力→削壁 / 协防→压制 / 奇迹→厄运 / 调和→调律 / 突袭→袭扰 / 绝技→绝境；跳过 远见 / 投资人 / 不屈 / 独行 —— 它们的效果是钱 / 招募 / 复活 / 独狼，转成对敌减益会变成另一条机制）。**不看队伍有没有那条盟约**（维护者 2026-11-05 第二次定：直接进祝福卡池），抽到就生效；字段 bondTheme 只记录主题来源，不参与判定。生效窗口 = 每回合**开局前 N 秒**，N 按稀有度分档（普通 10 / 稀有 15 / 传说 20，`ECHO_BOND_DEBUFF_SECONDS`）。实现只用 sim 已有的异常状态（`battle.applyStatus`）与 `battle.dealDamage` 反伤，`server/sim` 一行未改、golden 未动 | `server/match/match/echoBlessing.js`<br>`server/match/match/echoPhase.js`<br>`test/match/echoBondDebuff.test.js` | `deepecho` | **重启节点** |
| **深渊回响：深潜说法（退出 / 记录）**（2026-11-06）<br>深潜不是「模拟」：退出弹窗标题与放弃按钮「离开深潜 / 放弃深潜」、AI 托管浮层「返回深潜」、协议已失效盘「离开深潜」、暂停盘「放弃深潜」——统一走 `matchChrome.js:exitWords(echo)`（流程一字未改：暂离 = AI 托管，放弃 = `g.leave → room.leave`）。对局记录：**模式**列显示「深渊回响」（纯文字薄荷色，不加框），**难度**列照旧显示真实难度名；深潜记录固定算第二期下半（`variant` 入库）。 | `public/js/ui/matchChrome.js`<br>`public/js/ui/downedPlate.js`<br>`public/js/screens/game/overlays.js`<br>`public/js/screens/stats.js`<br>`public/css/screens/stats.css`<br>`public/i18n/en.json` | `deepecho` | 刷新页面 |
| **深渊回响：房间接入控制台 / 管理后台**（2026-11-06）<br>深潜房原本**完全不上报**给匹配服务（隔离：不进跨节点公开同盟列表、不被匹配器选中、不参与按房间码跳转），代价是节点控制台与管理后台的房间列表里永远看不见它们。现在节点把深潜房单独放进 `echoCodes` 上报，匹配服务只把它用于**房间目录**（`content/rooms.json` + 后台 `/api/admin2/rooms`），不并进 `codes` —— 隔离与跳转行为一字未变（`matchmaker/roomDir.cjs:dirCodes()` 是纯函数，单测钉住）。`roomInfo()` 带出 `variant`，两个界面的**类型列**显示紫色「深渊回响」角标（与玩家端深潜界面同色 `#b79cff`），统计行分列「单人 / 同盟 / 深渊回响」，深潜房的回合 tooltip 与「结束对局」确认文案说「第 N 层」。 | `server/lobby.js`<br>`matchmaker/server.js`<br>`matchmaker/account.cjs`<br>`matchmaker/roomDir.cjs`<br>`matchmaker/public/admin.html`<br>`dashboard/public/app.js`<br>`dashboard/public/index.html`<br>`test/match/echo-room-dir.test.js` | `deepecho` / `matching-party` / `account-and-dashboard` | **重启节点** + 重启 matchmaker + 重启 dashboard |
| **深渊回响：重启断点续玩**（2026-11-06）<br>节点重启后深潜局**接着潜**，不再被丢弃（以前玩家看到「服务器重启导致对局中断，同盟已返回等待室」）。根因两层：① `lobbyState.js` 的 `roomDoc` 会写 `variant`，但读档的 `roomFrom` / `fallbackRoom` **从来不读回来** → 恢复出的房间 variant = null；② `persister.restoreLocal` 的 `startMatch(…, {restore})` 只在 `room.variant` 存在时才把 `variant` 传进 Match 的 opts，于是新 Match 不装深潜缩放（`gd.echoScaleOf`）、不强制独立卡池 → 卡池组数与检查点对不上 → `checkpoint refused (pool groups)` → `abortRestoredMatch`。修法：读档恢复 `variant` + 新增 `echoCfg`（房间级调参，一起存/一起读）；`canSnapshot` 在深潜决策面板开着时**拒绝存档**（准备倒计时被按住、剩余时长不存档，存了读回来准备 0 秒且面板丢失）。 | `server/persist/lobbyState.js`<br>`server/match/snapshot.js`<br>`test/persist/echo-resume.test.js`<br>`test/match/harness.js`（`settleEchoPanels`） | `deepecho` | **重启节点** |
| **深渊回响：匹配队列接入后台 / 控制台**（2026-11-06）<br>深潜有了**自己的匹配池**：`variant` 成为池子的第四个维度（难度 / 版本 / 人数之外），深潜队伍只会和深潜队伍成局（`formPartyMatches` 的分组键与等待筛选都带 variant；`waitingPartyPlayers` 同样）。入队的 variant 以**房间文档**为准（客户端上报只作兜底），成局结果也带 variant，房主据此 `room.create { variant:'deepecho' }`（URL `?pv=deepecho`）。`/api/stats` 每个难度多一档 `byVariant`（`null` = 普通池，`deepecho` = 深潜池），管理后台与节点控制台的「匹配队列」各显示一枚紫色「深渊回响 N 人 · M 局」标签。匹配队友的搜寻面板：深潜房把「标准规则」换成紫色「深渊回响」；房间里的「正在等人」条也显示深渊回响，提示语改成「其他博士在深潜房里点『匹配队友』就会被配到一起」。 | `matchmaker/server.js`<br>`matchmaker/public/client.js`<br>`matchmaker/public/admin.html`（不入库，仅部署）<br>`dashboard/public/app.js`<br>`dashboard/public/index.html`<br>`public/js/screens/room.js`<br>`public/css/screens/room.css`<br>`public/i18n/en.json`<br>`test/match/echo-queue.test.js` | `deepecho` / `matching-party` / `account-and-dashboard` | 刷新页面 + 重启 matchmaker + 重启 dashboard |
| **深渊回响：公开深潜 / 开始多人匹配**（2026-11-06）<br>深潜整屏（`EchoSelect`）在「开始深渊回响」下面补两个按钮，和大厅同盟模拟对齐：**公开深潜** = 建房后立刻 `room.setListed { listed:true }`（`roomOpen` / `setListed` 不再硬拒 deepecho；公开列表行带 `variant`，界面显示成「深渊回响」，跨节点 `/api/rooms/open` 也带 variant）；**开始多人匹配** = 进**深潜自己的**匹配池（`room.quickMatch` 的 `variant` 维度：候选房按 variant 过滤、排队票据池键多一维、成局时 `create({ variant })` 建深潜房）。协议 `room.quickMatch` 接受可选 `variant`。**进房仍是管理员 / 测试名单专属**（`ECHO_FORBIDDEN` 不动）。 | `server/lobby.js`<br>`shared/protocol.js`<br>`matchmaker/openRooms.cjs`<br>`public/js/screens/lobby.js`<br>`public/js/ui/roomList.js`<br>`public/css/screens/lobby.css`<br>`public/i18n/en.json`<br>`test/match/echo-public-queue.test.js` | `deepecho` / `matching-party` | 刷新页面 + **重启节点** + 重启 matchmaker |
| **深渊回响：公开深潜列表（专属）**（2026-11-06）<br>深潜有了**自己的**公开列表，和普通「公开同盟」完全分开：`room.list` 接受可选 `variant`（`deepecho` = 只列深潜房；不带 = 普通同盟，且**不再混进深潜房**），跨节点 `/mm/api/rooms/open?variant=deepecho` 同理（`collectOpenRooms(perNode, { variant })`，两份列表各自缓存）。大厅「深渊回响」整屏的**公开深潜**按钮打开这份列表（标题「公开深潜 / OPEN DEEP DIVES」、加入按钮「加入深潜」、空态「暂时没有公开的深渊回响房」），列表里可以「开一间公开的」（建房 + `setListed`）。房间设置里同一个开关在深潜房显示成「公开深潜：已公开 / 未公开」。进房仍是管理员 / 测试名单专属。 | `server/lobby.js`<br>`shared/protocol.js`<br>`matchmaker/server.js`<br>`matchmaker/openRooms.cjs`<br>`public/js/ui/roomList.js`<br>`public/js/screens/lobby.js`<br>`public/js/screens/room.js`<br>`public/i18n/en.json`<br>`test/match/echo-public-list.test.js` | `deepecho` / `matching-party` | 刷新页面 + **重启节点** + 重启 matchmaker |
| **深渊回响：跨版本战场池（四个版本全部正式战场的并集，21 张）**（2026-11-16，维护者：「其他版本中对应难度没有的地图也要增加进去」）<br>症状：深潜重开十几次永远只有那几张图，别的版本的地图一张都见不到。**根因三层**：① `echoCrossVersion.crossVersionStages` 返回的 `stages` **永远是空对象**（记录从来没并进去），只返回 id；② 它并进来的 `act1autochess_m05/m06/m07` 在本版 `data/stages.json` 里是 `active:false, weight:0`（本版只给单人险境用），`waves.js:setupMatchWaves` 的 `active !== false && Number(weight) > 0` 把它们**全部滤掉** —— 池子写进了 `gd.mode.stages`，实际一张都抽不到；③ 「规程·序列Ⅰ」的 10 张更糟：客户端 `data/stages.json` 根本没有记录（本版数据是第二期），上一版用 `if (!base[id]) continue` 整段排除。**现在的口径**：池子 = 四个版本 `stages.json` 里所有正式战场（`act<N>autochess_m<NN>`，各版本自己关掉的、「联防阵地」两张都不算，共 **21 张**）的并集，**不看难度**（险境/绝境/深渊/标准每档都是 21 张，权重统一 50）。池子与「本版没有的那 10 条记录」一起生成到 `data/echo-stages.json`（`tools/build-echo-stages.mjs`，`--check` 可校验漂移），服务端 `echoStageLib()` 懒加载它、把缺的 id 补成 `{active:true, weight:50, modes:+本难度}` 副本并进 `gd.raw.stages`；客户端 `makeLookups().stage` 兜底查它（`public/js/ui/echoStages.js`），对局页 `useData(ECHO_STAGES_FILE)` 订阅它 —— 否则抽到规程的图就是「进对局地图一片黑」。**2026-12-10 补漏（玩家：地面敌人出怪口原地不动）**：画面有兜底，战斗的 `DataSource` 没有 —— `Battle` 拿 `stageId` 查不到记录就退回空场地（网格没有可走格，地面敌人 `planLeg` 直接 `blocked`，飞行单位照旧走直线）。修复：`echoCrossVersion.withEchoStageRecords` 只把缺失的 id 补进 stages 表，深潜房的 `Match.ds`、预演工人线程（`server/workers/simulation.js`）与浏览器 `loadBrowserSim`（`public/js/battle/simLoader.js`，复用页面已加载的 store，缺失文件只是不合并）都走它；见 `MAINTENANCE.md` §9.97。**判定「本版本来就能抽」要看池子（`gd.mode.stages`），不能看记录**：战场#01 的记录是 `active:true, weight:50`，但它的 `modes` 只写了险境/标准，绝境池里根本没有它 —— 这一条让绝境少过一张图。难度按钮上的「共 N 张」也改成读这份池子（`screens/lobby.js:EchoDifficultyCard`），不再显示本版 `config.json` 的 7/8/7/1。<br>验证：`test/match/echo-cross-stages.test.js`（4 条：生成物与数据源一致 / 四档都是 21 张且每条都能抽 / 规程 10 张 300 个种子全出 / 抽到规程地图能正常走到准备阶段）、`test/ui/echo-stages-client.test.js`（3 条：生成物没漂移 / `makeLookups().stage` 兜底查得到 / `parseStage` 把规程的图解析成可玩地块而不是一整张墙）。 | `tools/build-echo-stages.mjs`（**新增**）<br>`data/echo-stages.json`（**新增，生成物**）<br>`public/js/ui/echoStages.js`（**新增**）<br>`server/match/match/echoCrossVersion.js`<br>`server/match/Match.js`（`crossVersionStages` 多传本版池子）<br>`public/js/data.js`（`DATA_FILES.echoStages`）<br>`public/js/ui/gameComponents.js`（`makeLookups().stage` 兜底）<br>`public/js/screens/lobby.js`（难度卡张数）<br>`public/js/screens/game.js`（订阅生成物）<br>`public/js/battle/simLoader.js`（战斗数据源补记录，2026-12-10）<br>`server/workers/simulation.js`（预演工人线程补记录，2026-12-10） | `deepecho` / `game-core-data` | 刷新页面 + **重启节点**（`data/echo-stages.json` 随 `data/` 分发） |
| **深渊回响：跨版本悬赏卡（其余版本有、本版没有的悬赏目标）**（2026-11-22，维护者：「赏金目标可以混合在一起。但是如果涉及装备或者盟约增加有不存在第二期下半版本的就分版本区分」）<br>审计结论：悬赏卡**不含**装备/盟约引用（`cards.bounty` 的字段只有敌人/金币/草稿归属，`effects[effectId].buffs` 也只挂三个加钱的 key，两版完全一致），所以整体混合是对的。<br>**根因**：`cards.bounty` 的 `enemyKey` 是**裸 key**，而 `crossVersionEnemies` 注入的是 `<slug>:<key>` 前缀 key，直接并进来会在 `gd.enemy(card.enemyKey)` 这一步被滤掉，一张都出不来；卡面文字走 `gd.effect(effectId)`，本版也没有这些 effectId。<br>**修法**：新增 `server/match/match/echoCrossBounty.js:crossBountyOverlay()`，在 `Match.js` 深潜建局块里把其余版本的悬赏卡并进 `gd.choices.cards.bounty`，同时 ① 把目标 `enemyKey` 换成能解析的 key（含 `adds[]`）、② 补上对应的 effects 记录。**没有可并的卡时返回 null，一个键都不动**（非深潜房与键集/随机流保持原样）。实测：第二期下半房并入 5 张规程独有卡（`enemyeffect_12_9/13_9/16_13/17_7/18_7/20_7` 里目标可解析的那些）。| `server/match/match/echoCrossBounty.js`（新）、`server/match/Match.js`（深潜建局块） | `deepecho` | **重启节点** |
| **深渊回响：我方召唤物白名单（召唤物不再被当成敌人）**（2026-11-22，玩家：莱塔尼亚与谢拉格盟约的召唤物也被录进敌对目标）<br>**症状**：深潜里会把「一个小节」「一个乐部」「不眠雪山」抽成敌人，也会成为悬赏目标。<br>**根因**：这几个召唤物在 `enemies.json` 里是**普通敌人记录**（有血、会走、非 BOSS），既不是 `token_` 前缀，也不在别人的 `summons` 数组里，`gd.token()` 也查不到 —— 所以 `echoAllPool` 的「有血 / 会走 / 非 BOSS」和 `crossVersionEnemies` 的可用性判断全部放行。而 sim 其实用 `battle.spawnToken(..., { def })` 把它们当**我方**单位召出来（`regulation.js` 的 NOTE/CHORUS/GIANT）。<br>**修法**：新增 `server/match/match/echoAllied.js` 作为唯一判定来源（炎佑 / 一个小节 / 一个乐部 / 不眠雪山），`echoCrossVersion.crossVersionEnemies` 注入时跳过、`echoWaves.echoSummonOnly` 标成「只能被召唤出来」。敌人记录本身**保留**（sim 还要拿它当友军定义），只是从可抽出的敌人池里摘掉；带版本前缀的 key 按裸 key 判定。| `server/match/match/echoAllied.js`（新）、`server/match/match/echoCrossVersion.js`、`server/match/match/echoWaves.js` | `deepecho` | **重启节点** |
| 5–20 人同盟（容量实验） | `server/match/Match.js`、`server/match/match/phases.js`、`shared/playerCapacity.js`、`shared/experimental.js`、`public/js/screens/room.js`<br>**结算显示（2026-10-27）**：`public/js/ui/stats.js`（`MAX_PLAYERS` 取 `MAX_PLAYER_CAPACITY`，原本写死 6 → 记录被截断）、`public/js/screens/settle.js`（`staggerOf`：5–20 张同盟卡片的入场步长，原本 `Math.min(i,7)` 让第 8 张之后同时出现）、`public/css/screens/settle.css`（`.tcard` 动画改用 `var(--step)`） | `server-player-capacity` / `game-core-client-ui` / `game-core-client-style` | 刷新页面 + 重启节点 |
| 并发草稿（仅 allowRepeat 时） | `server/match/Match.js:concurrentDraft()`、`server/match/match/phases.js`<br>**提示文案（2026-10-30）**：`public/js/screens/bandDraft.js:draftTip()` 按 `concurrent` 分支——并发草稿里**没有跳过**（`phases.js:298` 直接拒），超时也**不固定给华法琳**（`taken` 置空后 `autoPickBand` 优先当前高亮），旧提示两件事都写，属于说不得的承诺 | `game-core-match` / `game-core-client-screens` / `game-core-client-ui` | 刷新页面（`bandDraft.js` + i18n） |
| **容量实验跨 worker 转发**（5 人以上房在内容插件 host 下开不了局） | `server/match/host/proxy.js:wireOptions()` —— 白名单里有 `seats` 却漏了 `experimental`，worker 侧 `playerCapacity` 丢失回落到 4 座，第 5 个座位抛 `RangeError: seats exceed room capacity`（生产 2026-10-26～30 累计 481 次） | `server-player-capacity` | **重启节点** |
| 悬赏决策公共计时 | `server/match/match/spDraft.js:_concurrentSpStep()` | `game-core-match` | 重启节点 |
| 跳过按钮（仅非 allowRepeat） | `public/js/match/matchChrome.js:StepHeader`、`server/match/match/phases.js` | `game-core-match` | 刷新页面 + 重启节点 |
| **鸭爵策略可叠加**（实验开关） | `server/sim/content/bands/meta.js:duckGlobal`、`server/match/Match.js`、`server/match/gamedata.js`、`server/match/snapshot.js`、`shared/experimental.js`、`public/js/screens/room.js` | `game-core-server` / `server-snapshot-checkpoint` / `server-player-capacity` | **重启节点** |
| **叠加时「补抽」**（撞到已选敌人时改抽别的目标，而不是跳过；20 人大波次覆盖率 13.6→19.5 个） | `server/sim/content/bands/meta.js:duckPicks`（`exclude` 参数）+ `duckGlobal`（`taken` 传入） | `game-core-server` | **重启节点** |
| **build 指纹与机器无关**：30 个节点算出同一个 build，玩家跨节点不再莫名刷新 | `server/http/buildTag.js`（`LOCAL_RUNTIME_FILES` 排除各机配置 + 备份文件排除）、`deploy/sync-nodes.cjs`（复制时保留 mtime）、`deploy/sync-mtime.cjs` | `game-core-server` | **重启节点** |
| 禁用鸭爵策略（5–20 人） | `server/match/gamedata.js`、`shared/experimental.js`、`public/js/screens/bandDraft.js` | `server-player-capacity` | 刷新页面 + 重启节点 |
| **联防救援（队友复活）**：被淘汰的博士在 15 秒窗口内由**任一存活队友**支付 10 点生命救回；普通房每局每人最多被救一次，深潜不限次数<br>**2026-12-04 放宽**（维护者：深潜「放宽，任一存活队友可救」＋「普通模式下的也是任一存活队友可救」＋「需要满足大于 10 血的条件」）：救援的**施救者**不再限定「本轮实际出场且未漏怪的联防 helper」（那本是参考版口径，`_revivalHelpers`）。现在 `revivalDonorEligible` 只看四条：真人队友、还活着、没退出、**LP > 10**（`REVIVAL_MIN_DONOR_LP = 11`，支付 10 点后仍活着）。`_revivalHelpers` 保留，但只喂接力联防的记账（`_uniteRelay.eligible`），不再授权救人；`_revivalDeathReason` 的提示同步去掉 eligible 过滤。**不变的那条边界**：救援窗口仍只在**联防结算后**开（`revivalWindowOpen`，各自行动回合没有救援），`revivalDonorEligible` 刻意不看 `windowOpen` —— `settle()` 在开窗**之前**就要用它判断这一轮该不该开窗，看它就是死锁。回归 `test/match/revive-flow.test.js`（16 条：任一存活队友可救 / 漏过怪也能救 / 没上联防场也能救 / eligible 名单为空不影响 / 恰好 10 点仍被拒 / 11 点放行 / 窗口边界）。<br>**2026-12-03 修**（维护者：深潜里 12 血队友救不了人 / 救过一次的人再倒救不了）：`settle.js` 用 `!ps.revived` 判「要不要进入待救援」，而 `revivalTargetEligible` 在深潜（`revivalUnlimited`）里是接受 `revived` 的 —— 于是救过一次的队友再倒会被 `_finalizeDeath` 当场淘汰（没有 pendingDeath → 没有救援窗口），和「深潜不限次数」自相矛盾。现在 settle 与 `revivalTargetEligible` 同一条口径：`revivalUnlimited || !revived`；普通房间仍是一命一次。回归 `test/match/revive-flow.test.js`「深潜：救过的人再倒仍然进入待救援」 | `shared/protocol.js`（**`C2S` 的 `g.revive` 白名单**）、`server/match/Match.js:revive/revivalWindowOpen/revivalDonorEligible/_revivalHelpers`、`server/match/match/{settle,unitePhase,views,intents}.js`、`server/match/match/common.js`、`public/js/ui/revival.js`、`shared/experimental.js`、`test/match/revive-flow.test.js` | `server-player-capacity`（客户端 UI 在 `game-core-client-ui`；settle.js 在 `deepecho` / `game-core-match` / `game-core-server`） | **重启节点** |
| **挂机移出（消极游戏）**（2026-11-02 移植参考版）：每回合**备战结束**时数一次，连续 `afkRemoveRounds`（默认 2，`0` = 关；**深渊回响至少 3**，`common.js:AFK_REMOVE_ROUNDS_DEEPECHO`，`Match._afkLimit`）回合没有任何**实质操作**就移出。实质操作 = `shared` 无关的 `common.js:AFK_ACTIONS` 白名单 22 条（普通房 13 条：买/卖/移动/刷新/升级/冻结/装备/销毁/选择/领奖/复活/选盟约/跳过盟约；**深渊回响 9 条**：祭坛/祝福/弃选/刷新祝福/补给/投影/护盾/反制/放弃深潜 —— 2026-11-07 晚补，玩家反馈「祭坛里的操作也算挂机」）；点准备、发表情、观战都**不算**。**三条豁免**：`!ps.connected`（**掉线不算挂机** —— 原来那版没这一条，网断的人会被当挂机踢掉）、`ps.botControlled`（AI 托管）、`ps.afkActed`。移出**前一回合先警告**一次。单人模式与合作房「一真人 + 三 AI」完全不判定（判据是**建局快照** `loneHuman`）；**2 人开局、中途走掉一个仍继续判定**（参考版口径，2026-11-07 改回；早期用实时数 `_humanCount()` 会在这时停判）。我们原有的两条更严规则（「只花钱不部署」「什么都不做」）已删除，完全交给参考版的 `_checkIdle`。`_checkIdle` 必须排在 `_checkpoint('prep-end')` **之后**，否则断点续玩恢复时会重复判定。移出沿用 `onIdleKick → lobby.kickIdle → removeMember`（有踢出记录、被踢的人加不回来），不需要参考版的 `m.removed`/`m.notice afkRemoved` 消息 | `server/match/match/common.js`（`AFK_ACTIONS` / `AFK_REMOVE_ROUNDS`）<br>`server/match/match/platform.js`（`_checkIdle` / `_removeIdle`）<br>`server/match/match/prep.js`（`endPrep` 调用点）<br>`server/match/match/intents.js`（`afkActed` + 掉线豁免）<br>`server/match/Match.js`（`afkRemoveRounds`）<br>`server/match/PlayerState.js`（`afkActed` / `afkRounds`） | `server-idle-guard` | **重启节点** |
| **预约盟约（预选盟约）**（2026-11-02 移植参考版）：开局声明「这一局我打算走哪个核心盟约」，下发给 `m.public` 的 `players[].bondPlan`，队友和观战者整局都看得见。**纯沟通功能** —— 没有任何规则、AI、计时或挂机判定读它。可预约的盟约 = **所有核心盟约**（`bonds.json` 的 `isCore === true`）：第二期 8 个、第一期 6 个，**按版本切换**（`plannableBondIds()` 读的是当前 `GameData` 的盟约表，不是全局常量；客户端同样从 `gd.list('bonds')` 现算）。可选相位与服务端一致：`INFO_CHECK` / 选策略 / 战前确认，以及第 1 回合到它的战斗之前（`bondPlanOpen()`），之后 `WRONG_PHASE`。非法盟约 `BAD_TARGET`，省略/`null` 清空，重复同一个返回 `ok` 但不重新广播（不 `markPublic`）。**本局禁用的盟约仍然可选**，只标「本局禁用」—— 预约是沟通，不是规则。`bondPlan` 在 `snapshot.js` 的 `PLAYER_FIELDS.saved` 里本来就有，所以断点续玩不会丢。**注意**：`shared/protocol.js` 必须登记 `g.bondPlan`，否则 `net.js` 在客户端就拦掉（与 `room.setBotBand` 同一个坑） | `server/match/gamedata.js`（`plannableBondIds` / `bondPlannable`）<br>`server/match/PlayerState.js`（`bondPlan`）<br>`server/match/match/intents.js`（`planBond` / `bondPlanOpen`）<br>`server/match/match/views.js`（`players[].bondPlan`）<br>`shared/protocol.js`（**`C2S` 的 `g.bondPlan` 白名单**）<br>`public/js/ui/bondPlan.js`（`plannableBonds` / `BondPlanTag` / `BondPlanPicker`）<br>`public/js/screens/bandDraft.js`（席位行标记 + 「预选盟约」入口）<br>`public/css/screens/game-panels.css`（`.bplan*`） | `game-core-match` / `game-core-server` / `game-core-shared` / `game-core-client-ui` / `game-core-client-screens` / `game-core-client-style` / `client-i18n` | 刷新页面 + **重启节点** |
| **公开同盟（同盟列表）**（2026-11-02 移植参考版）：房主可以把合作房挂到大厅的「公开同盟」列表上，别的博士在大厅点「公开同盟」就能看见并直接加入。**上架判据**全在服务端 `listable()` / `roomOpen()`：合作房、非测试房、无玩法插件、容量 ≥ `ROOM_LIST_MIN_CAPACITY`（= `MAX_SEATS` 4，本服所有合作房都够）、还没开局、房主在线、房间队列空闲。`room.list` 只回真正在等人的房，答复 `{ rooms: [{ code, host, humans, filled, capacity, difficulty, version? }] }`，**不含 playerId / 地址 / 座位明细**，按空位升序（`ROOM_LIST_CACHE_MS` 内共用一次扫描）。建房后进房会问一次「要不要公开」（`sessionStorage` 带过去，`takeListPrompt` 取走自毁），房间里也有常驻开关（`room-opt-listed`）。**2026-11-02 修**：① 点「公开同盟」曾经直接跳回大厅 —— `onBrowse` 里顺手 `setAllyOpen(false)` 把同盟模拟也关了，现在列表**叠在**同盟模拟上（`browseOpen && allyOpen`）；② 「公开同盟」按钮曾**完全不渲染** —— 解释性 `//` 注释写在了 `<${AllianceSelect} … />` 标签**内部**，htm 把它当属性名，后面的 `onBrowse` 整条被吃掉且不报错（`test/ui/htm-tag-comments.test.js` 守住这一类）<br>**2026-11-02 跨节点**：以前列表只看得见本节点的房 —— 30 个节点是独立进程，`room.list` 查的是各自的 `Lobby.rooms`。现在：① `server/persist/lobbyState.js` 把 `listed` / `matchmaking` 写进 Redis 的房间文档（为 false 整条省掉，默认房间存档逐字节不变）；② 匹配服务新增 `GET /api/rooms/open`，按节点 `HGETALL sp:n<node>:lobby:rooms` 汇总「挂了公开 + 没开局 + 有空位」的房，每条带 `node`，筛选规则在 `matchmaker/openRooms.cjs`（纯函数，`test/match/open-rooms.test.js` 10 条），缓存 3 秒；③ `RoomListDialog` 并发问 `room.list` 与 `/mm/api/rooms/open`，按房间码去重（本节点优先），跨节点的行显示节点号；④ 点「加入同盟」时本节点直接 `room.join`，别的节点用 nginx 的 `?n=<node>&room=<code>` 换过去，落地由既有 `?room=` 深链自动加入；⑤ `joinKnown` 遇到 `ROOM_NOT_FOUND` 会问 `/mm/api/find-room`（已补 Redis 回退，刚建好的房也能查到）再跳一次，`sessionStorage` 防来回跳；⑥ `ui/stickyNode.js` 正式导出 `currentNode()` 读 nginx 的 `sp_node` cookie 判断「是不是别人的节点」。**注意：换节点必然是一次页面加载**，但落地即进房（`entering` 路由），不再经过大厅 | `server/lobby.js`（`listable` / `roomOpen` / `setListed` / `roomList`）<br>`server/persist/lobbyState.js`（`listed` / `matchmaking`）<br>`matchmaker/server.js`（`/api/rooms/open`、`/api/find-room` Redis 回退）<br>`matchmaker/openRooms.cjs`（筛选规则）<br>`public/js/ui/stickyNode.js`（`currentNode`）<br>`shared/protocol.js`（`room.setListed` / `room.list`）<br>`public/js/ui/roomList.js`（`RoomListDialog` / `ListPromptDialog`）<br>`public/js/screens/lobby.js`（`.ally-pill` 公开同盟 + 叠层逻辑）<br>`public/js/screens/room.js`（`room-opt-listed`）<br>`public/js/screens/entering.js`（「正在进入同盟…」整屏等待态）<br>`public/js/store.js`（`selectRoute` 的 `entering` 分支）<br>`shared/public/css/screens/lobby.css`（`.ally-links` / `.ally-pill`） | `game-core-server` / `game-core-shared` / `game-core-client-ui` / `game-core-client-screens` / `game-core-client-style` | 刷新页面 + **重启节点** |
| **多人匹配（匹配队友）**（2026-11-02 移植参考版，2026-11-02 改为整屏 + 范围）：大厅「多人匹配」入口与「同盟模拟」里的胶囊都进**同一块整屏**（`MatchmakingSelect`，标题「同盟集结 / PUBLIC MATCHMAKING」）：左边是所选难度画面，右边是难度卡（**和独立模拟同一套 `DifficultyCard` + `.proto-list`，尺寸完全一致**）、人数/规则两组开关、匹配说明、`开始多人匹配`。**范围**照参考版 `MatchScope` 移植：人数 `four`（标准 4 人同盟）/ `multi`（5–20 人，取 `PLAYER_CAPACITIES` 里第一个 > `MAX_SEATS` 的档，本服是 8，常量 `MULTI_SEAT_DEFAULT`）、规则 `standard` / `experimental`（判据必须是 `experimentalRuleChanged()`，**不能**只看 `!!room.experimental` —— 4 人房也带 `playerCapacity`，那样标准规则会永远匹配不到人）。按下去先显示「搜寻中」（`MatchQueue`），再发 `room.quickMatch`。服务端 `quickMatch(session, { difficulty, seats, rules })`：`seats` / `rules` 各取 `four|multi|both`、`standard|experimental|both`，用于**筛选候选房**；`seats: multi` 且不含 `four` 时自己开房要用 `experimentalOptions({ ...EXPERIMENTAL_DEFAULTS, playerCapacity })` 规范化（`isExperimental` 要求至少两个键）。开局由既有机制负责：匹配**超时**（`MATCHMAKING_TIMEOUT_MS`）或**人满即开**（`freeSeat() < 0` 且真人 ≥ 2；`forceStartMatchmaking` 会把真人全标 ready 再 `startMatch`，所以凑满即**无缝进对局**，不需要房主再点开始；对局结束后人仍在房间里）。⚠ **不再有房间内的「匹配队友」开关**（维护者 2026-11-02 明确不要），改为房间里显示「正在等人」提示条（`room-matchwait`：还差几人 / 难度 / 几人同盟 / 说明别人点「多人匹配」会被安排进来），小屏隐藏。<br>**2026-11-02 matchmaker**：队列按 `difficulty + capacity + rules` 分池配对；匹配成功后进入**确认入场**（`state: 'confirm'`，30 秒 `ACCEPT_MS`），全员确认才转 `matched`；超时整局作废，已确认者退回队列、未确认者视为放弃。⚠ **跨节点配对仍未接通**（前端还没调用 `/mm/api/join`）：本服 30 个独立节点进程，`quickMatch` 只在本节点匹配；参考版整套共享队列仍只有 matchmaker 里那套票据机制，接回前端是下一步 | `server/lobby.js`（`quickMatch` 的 `seats`/`rules` 筛选、`MULTI_SEAT_DEFAULT`、人满即开）<br>`matchmaker/server.js`（rules 分池 + `ACCEPT_MS` 确认入场）<br>`shared/protocol.js`（`room.quickMatch` 白名单）<br>`public/js/screens/lobby.js`（`MatchmakingSelect` / `MatchScope` / `MatchRules` / `MatchQueue` / `matchScope` / `toggleMatchScope` / `matchScopeRequest`）<br>`public/js/screens/room.js`（`room-matchwait` 提示条；`room-opt-matchmaking` 开关**已移除**）<br>`public/css/screens/lobby.css`（`.proto-scope*` / `.mm-queue*`）<br>`public/css/screens/room.css`（`.rs-matchwait`）<br>`test/match/quick-match.test.js`（16 条）<br>`test/ui/alliance-buttons.test.js`（5 条） | `game-core-server` / `game-core-shared` / `game-core-client-screens` / `game-core-client-style` / `client-i18n` | 刷新页面 + **重启节点**（matchmaker 另需重启） |
| **自选编队按版本分键 + 跨版本继承**（2026-11-16，维护者：同一槽位配一次各版本都认）<br>自选编队（`picks`）本来是**一版一份**：客户端按 `diyModel.js:diyPrefKey`（`sp.pref.diy` = 第二期下半，`sp.pref.diy.<slug>` = 其余版本）存，同步时 `room.diy { picks, version }` 带上页面版本（`loadoutSync.js:installDiySync` 的 `extra`），服务端 `session.diy` 也是一张**按 slug 分键的表**（`shared/diy.js:storeDiyFor`）。**现在读取时加一层回退**（`shared/diy.js:pickDiyFor`，`server/lobby.js` 开局那一处）：某个版本自己没配、或配了但那份是空表 `{}`，就整份回退**第二期下半（默认版本 `act2autochess`）**的 picks；两边都有时**逐槽合并**（本版本设过的槽优先，其余槽继承默认版本）。于是 `5_diy1 / 5_diy2 / 6_diy1 / 6_diy2` 这 4 个各版都有的槽**配一次各版本都认**，其余版本独占的槽（规程的 `diy3`~`diy6`，一版 12 个槽）只存在于该版本那一格里，不受默认版本影响。老存档（整张表就是 picks 的扁平格式）照旧按默认版本对待。**安全性**：各版本 `diy.slots` 的槽位集合并不相同（第二期 / 第一期 4 个、规程 12 个），但回退源只有第二期那 4 个槽、且它们出现在每一版的 `diy.slots` 里，所以合并**不会产生未知槽位**；干员池却不完全重合（第二期 75 个已持有 vs 规程 59 个，原型 5 阶 15 vs 12），因此继承来的 pick 可能在本版本不合法 —— 这种由 `shared/protocol.js:checkDiyPicks` 在开局 `setDiy` 时**逐槽丢掉**（它是宽容版：`validateDiyPicks` 的严格拒绝被它包住，只计 `dropped`），**不会整份 picks 被拒**。**已知取舍**：客户端界面仍只显示当前版本那一格（按维护者要求不动客户端），所以在规程页看到空槽、开局却继承了第二期的干员，属预期；在新版本里显式清空某个共有槽会回退成默认版本的值（没有墓碑字段），要彻底清空得把默认版本那一格也清掉。 | `shared/diy.js`（`pickDiyFor` / `storeDiyFor`）<br>`server/lobby.js`（`diy()` 写入分键、开局 `pickDiyFor`）<br>`public/js/ui/loadoutSync.js`（`installDiySync` 的 `extra: { version }`）<br>`public/js/ui/diyModel.js`（`diyPrefKey`，原就有） | `game-core-shared` / `game-core-server` / `game-core-client-ui` | **重启节点**（读 picks 在服务端；客户端那份本来就是分版本存的） |
| **悬赏决策 insertBefore 崩溃的修复 + 怎么让它真的到玩家浏览器**（2026-11-16）<br>症状：机变/悬赏决策（`ui/choiceOverlay.js` 的 ChoiceOverlay/ChoiceView）里点一张卡、再取消或确认时报 `Failed to execute 'insertBefore' on 'Node': parameter 1 is not of type 'Node'`，整个对局界面崩成 SYSTEM FAULT。**已用真浏览器复现（Edge headless + CDP，跑的是真实组件）**：`armed` 从某张卡变回 null 那一次 diff 就会抛，真因是 `ui/components.js` 的 `html = htm.bind(hFresh)` —— `hFresh` 里的 `this[0] = 3` 会把 htm 的模板缓存改成「已渲染」，某些模板第二次构建时 htm 直接把**参数数组**（`['div', props, child, child]`）当成 vnode 交回来，Preact 于是往 DOM 里插 `undefined`。修法两层：① `public/vendor/preact.module.js` 的提交阶段加判空（`n.__e==null?0:…`，`tools/vendor.mjs` 重新生成时自动补），这一层是「整类崩溃不再致命」；② 让新文件真的到浏览器 —— `/vendor/*.js` 原来是 `public,max-age=86400` 且被 130+ 个文件用**相对路径** import（`hooks.module.js` 里写死 `./preact.module.js`），只改 index.html 的 importmap 会分裂出两个 preact 实例。所以改在 nginx（部署目录 `nginx/conf/nginx.conf`，**不入补丁**）：`map "$uri:$is_args$args" $sp_vendor_bust` 把不带查询串的三个 vendor 请求 302 到 `?v=20261116a`（节点对 `?v=` 给 immutable），再加一次性的 `Clear-Site-Data: "cache"`（按 `$time_iso8601` 只认 2026-11-16，并用 `sp_cfix` cookie 保证每个浏览器只清一次）—— 否则缓存的旧副本还新鲜时浏览器根本不发请求，看不到 302。以后换 vendor：只改 nginx 里那个版本号。 | `public/vendor/preact.module.js`（不入库，由 `tools/vendor.mjs` 生成）<br>`tools/vendor.mjs`<br>部署目录 `nginx/conf/nginx.conf`（`$sp_vendor_bust` / `$sp_cache_reset_day` / `$sp_clear_site_data`） | 不入补丁（vendor + 部署配置） | 刷新页面（nginx reload 后新访客自动生效） |
| 房间/对局快照与 Redis 检查点 | `server/match/snapshot.js`、`server/persist/*` | `server-snapshot-checkpoint` | 重启节点 |
| **断点续玩真的会续上**（2026-11-02 修复）：节点重启后对局从检查点**恢复**，玩家继续打，不再「返回同盟」。原来 `persister.restore()` 在本地模式下无条件 `abortRestoredMatch()`，而 `restoreLocal()` 按 4 个参数调 `startMatch` 却只收 2 个 —— 是死代码。现在 `startMatch(room, key, keys, { restore })` 用存档的 `seats`/`seed`/`matchNo`，并走 `apply(match)` 而不是 `start()`（后者会重新发钱、重跑回合开始钩子）；恢复失败才回退 abort（保留房间退回等待室，比参考版的 `disposeRoom` 温和）。**四个字段一个都不能省**：`matchNo` 错了 `battlePrefix` 就错，`checkSnapshot` 会报 `refused (seed)`。验证看 `healthz.persistence` 的 `restoredMatches`/`droppedMatches` | `server/lobby.js:startMatch`（`restore` 参数）<br>`server/persist/persister.js:restore`（本地模式先 `restoreLocal`） | `server-snapshot-checkpoint` | 重启节点 |
| **单人深潜断点续玩 + 对局中 `room.join` 接管不改 pid**（2026-12-10，玩家：一局打到深度 56，对局宿主崩溃后回等待室，再点「开始」变成全新第 1 层；以及「对局中退出房间重进，界面一直停在正在进入深潜…」）<br>**续玩**：单人深潜（`mode:'coop'` + `variant:'deepecho'`，真人座位 ≤ 1）的异常中断（`plugin-crash|plugin-hang|plugin-start|version-crash|version-hang|version-start|host-stopped`）在 `onMatchEnd` 把 `room.match` 置空**之前**留一个检查点引用 `room.savedCheckpoint`（`{id,seed,matchNo,round,phase,reason,at,playerId,accountId}`），进 `roomKey` / `writeLobby.named` 才不会被 `flush` 当孤儿删掉；正常结算 / 管理员终止 / 玩家放弃 / 调参房 / 作弊房不留。房间下发 `savedRun`，界面写明「上一局在第 N 层中断（原因）」，按钮变「继续深潜」；点开始走 `startSavedRun()` → `persister.resumeSavedRun()`（同 seed / 同局号），窗口沿用 `soloResumeWindowMs`（24 小时），座位换人不续；恢复失败用 `dropRestored`（**不** `abortRestoredMatch`，避免重复记榜）后照常开新局。<br>**接管**：`room.join` 的同账号接管分支在对局进行中**不再改 `seat.playerId`**（对局帧以旧 pid 为键，改了之后 `sendToPlayer(旧 pid)` 找不到人，只剩 `room.state`），改为让新连接继承旧座位身份（`registry.rotateToken` / `adopt` + 下发 `account.resume` + 客户端用旧 pid 重连）；客户端 `adoptAccountSeat` 先把本页认作旧 pid，否则 `onWelcome` 会把「prevId ≠ 新 pid」当会话重置退回大厅。兜底：`game.js` 在「房间说对局在进行、手里没有对局帧」12 秒后重发一次 hello（服务端当 resync）。 | `server/lobby.js`（`_keepSavedCheckpoint` / `startSavedRun` / `join` 接管分支 / `toState` 的 `savedRun`）<br>`server/persist/persister.js`（`keepResume` / `resumeSavedRun` / `dropRestored` / `roomKey` / `named`）<br>`server/persist/lobbyState.js`（`savedCheckpointDoc` / `isSavedSoloDeepechoRoomDoc`）<br>`server/soloHold.js`（`savedRunHoldOf`）<br>`server/net.js`（`rotateToken` / `adopt`）<br>`public/js/ui/accountObserver.js`<br>`public/js/screens/room.js`<br>`public/js/screens/game.js`<br>`public/i18n/{en,ja,ko,zh-TW}.json`<br>`test/persist/echo-saved-run-resume.test.js`（**新增**）、`test/lobby-account-resume.test.js`、`test/match/lobby-rejoin-started.test.js`（口径更新） | `deepecho` / `game-core-server` / `game-core-client-ui` / `game-core-client-screens` / `client-i18n` | 刷新页面 + **重启节点** |
| **结束对局（保留房间）**：控制台/管理后台单独结束一间房当前这一局，房间、座位、玩家都留着，可立刻重新开局（与「关闭房间」并存） | `server/lobby.js:abortMatch`、`server/http/routes.js:handleAdminRoomAbort`（`POST /admin/room/abort`）、`dashboard/server.js:abortMatch/adminRoomAction`、`dashboard/public/app.js`、`matchmaker/account.cjs`（`POST /api/admin2/rooms/abort`）、`matchmaker/public/admin.html`（**不进仓库**） | `game-core-server` | **重启节点**（`dashboard`/`matchmaker` 重启即生效） |
| **被异常销毁的「深渊回响」单人保存房恢复**（2026-12-03，维护者：「让墓碑机制真的能救回被误删的保存房」＋「恢复功能单独做一个模块」）<br>**症状**：节点重启 / 更新后，正在 24 小时保存的单人深潜房被 `startGrace` 的 60 秒定时器 / `create` 的「一个账号一间房」/ `sweepOldRooms` 判空回收，房间文档与检查点真删除。<br>**根因（三条，已分别修好）**：① 重启读档给保存房座位挂 `startGrace` → 到点 `removeMember(timeout)` 把座位清成 null → 判空；② `create()` 的 `oneRoomPerAccount` / `accountRoomConflict` 早于 `savedSoloRoomOf` 守卫，建房就把旧存档收掉；③ 墓碑（`tomb:<房号>`，TTL 24h）只给人工脚本读，误删后没人跑脚本 = 存档永远不见。<br>**现在的口径**：`startGrace` / `removeMember(timeout)` 对保存房座位不再松手；`create` 的存档守卫前移；`persister.restore()` 在 `restoreLobby` 之前扫本节点墓碑，窗口内的单人深潜房**自动并回文档**（判据 `lobbyState.tombstoneRescueVerdict`，`rescueRoomFromTombstone` 只是包装）。后台另有**独立**的「保存房恢复」模块（节点 `POST /admin/room/rescue`、控制台 `/api/rooms/rescue`、管理后台 `/api/admin2/rooms/rescue` + 权限 `rooms.rescue`），列表与执行共用同一判据；`apply` 只写回房间文档 + 检查点，**需要重启该节点才生效**（与 `tools/restore-room.mjs` 一致，界面如实说明）。不救 `INTENTIONAL_DISPOSALS`（`admin-closed` / `replaced` / `switched`），同一账号已有活房也不救。<br>**2026-12-04 列表口径**（维护者：「只显示符合条件的单人深渊回响房间，不显示其他的房间」）：`rescueCandidates()` 只列 `lobbyState.isSavedSoloDeepechoRoomDoc` 为真的墓碑（单人 + 深潜 + 24 小时窗口还在 + 玩家没放弃），普通房 / 多人房 / 已过期 / 明确删除的一律不进表，只把条数回报成 `hidden`（界面写「另隐去 N 条其他墓碑」），运维看得出扫了多少。两个后台共用节点侧这一处过滤，不各写一份。 | `server/lobby.js`（`savedSeatHolds` / `startGrace` / `removeMember` / `create` 守卫）<br>`server/persist/lobbyState.js`（`INTENTIONAL_DISPOSALS` / `tombstoneRescueVerdict` / `rescueRoomFromTombstone`）<br>`server/persist/persister.js`（`restore` 里的 `rescueSavedRuns` / `rescueCandidates` / `rescueTombstone` / `liveRoomCodes` / `liveAccountIds`）<br>`server/http/routes.js`（`POST /admin/room/rescue`）<br>`dashboard/server.js`（`rescueRoomsList` / `rescueRoom` / `/api/rooms/rescue`）<br>`dashboard/public/{index.html,app.js}`（独立 section「保存房恢复」）<br>`matchmaker/account.cjs`（`admin2/rooms/rescue` + `rooms.rescue` 权限 + `rescue-room` 审计）<br>`matchmaker/public/admin.html`（独立「保存房恢复」卡片，**不进仓库**） | `deepecho` / `game-core-server` / `account-and-dashboard` / `matching-party` | **重启节点**（写回存档后还需再重启该节点才真正恢复）；`dashboard`/`matchmaker` 重启即生效 |
| **运维脚本在 PowerShell 5.1 下静默失效：空闲节点永远等不到重启**（2026-12-04，维护者「尚未重启」僵住的真正卡点）<br>**症状**：`logs/rolling-restart.log` 每 30 分钟只有一行 `pm2 json unreadable -> skip`，空闲节点一直跑旧 `server/` 代码；`logs/restart-watch.log` 5000+ 行里 `RESTART DETECTED` 一次都没有，重启计数永远是空的。<br>**根因**：三个计划任务脚本（`deploy/rolling-restart.ps1` / `env-reload.ps1` / `restart-watch.ps1`）都由 SYSTEM 用 **WindowsPowerShell 5.1** 跑。pm2 的 `jlist` 里有**只差大小写**的键（`username`/`USERNAME` 一直都有；晚近的 pm2 + Windows 更新又多了 `Path`/`PATH`），5.1 的 `ConvertFrom-Json` 遇到这种 JSON 直接拒绝，而 `-AsHashtable` 是 PowerShell **7** 的参数、5.1 没有。原来的兜底是**写死键名清单**的 `-replace`（只改写 username/USERNAME/USERPROFILE）——pm2 多出 `Path`/`PATH` 之后整段每轮抛异常，再被 `catch` 吞成「skip」。重启纪律本身没问题（三道闸门都在），是**判定的输入永远拿不到**，所以什么都不做。<br>**修法**：新增 `deploy/_pm2-probe.cjs`，用 Node 的 `JSON.parse`（接受重复键，取后者；脚本要读的字段都不是碰撞键）解析一次，只输出 `name/uptime/status/restartTime` 和**显式请求**的 env 键，避免把多 KB 的 `PATH` 搬进 JSON。三个脚本改调它；`restart-watch` 的状态文件也一并从 `-AsHashtable` 改成 5.1 可用的 `PSObject.Properties`。解析失败仍 `exit 0`（宁可跳过一轮也不在拿不到节点状态时乱动）。回归 `test/deploy/pm2-jlist-parse.test.js` 用真实形状的 jlist 跑探针，并锁住三个脚本不再回退 `-AsHashtable` / 写死键名 `-replace`，同时复核重启纪律三道闸门与一键关闭开关都还在。 | `deploy/_pm2-probe.cjs`（新）、`deploy/rolling-restart.ps1`、`deploy/env-reload.ps1`、`deploy/restart-watch.ps1` | `deployment` | 计划任务下一轮自动生效（脚本是每次运行重新读文件；无需重启 pm2） |
| **AI 指定策略（指定卡池编组）**（2026-11-02 移植）：房主可以给每个 AI 座位**预先指定**一个策略编组，该 AI 抽卡时直接拿这个编组，别人也不能再选它。服务端 `Match.botBands` 只记 AI 座位（去重 + `gd.bandAllowed` 校验），`bandTaken()` 把已指定但未抽的编组一起算作「已占用」，`views.js` 只在**非 allowRepeat** 时下发 `draft.reserved`；`lobby.js:setBotBand` 落座前会剔除本房关掉的编组（如 `band_ducklord` + `experimental.disableDuckLord` —— `dataFor()` 的 gd 不知道房间的实验项，必须显式判）。客户端房主点座位上的策略徽章弹 `BotBandPicker`；草稿阶段被指定的格子显示「AI 已指定」而不是「已被选择」。**注意**：`bandSeat` 用**座位号**做 key，不能用 playerId（AI 被移除再加回来 playerId 会变）。**2026-11-02 修**：① `shared/protocol.js` 的 `C2S` 表原来**没有 `room.setBotBand`**，客户端 `validateC2S` 直接拦下抛 `BAD_MSG`（玩家看到「无效的请求」），请求连 socket 都没上 —— 加消息时必须三处一起动（协议表 / 服务端分支 / 客户端调用）。② `allowRepeat` 原来对指定 AI 策略无效：服务端 `setBotBand` 与客户端 `BotBandPicker` 都无条件拒绝重复，与 `Match.bandTaken()`（`allowRepeat` 下恒 false）打架；现在两边都用 `roomAllowsRepeatBands()`，判据与 `Match.js` 的 `capacityExperiment = !isSolo && playerCapacity > 4` 逐字一致 | `server/lobby.js`（`setBotBand` / `roomAllowsRepeatBands` / `dropUnofferedBotBands` / 座位视图 `band` / 开局 opts）<br>`shared/protocol.js`（**`C2S` 的 `room.setBotBand` 白名单**）<br>`server/match/Match.js`（`botBands` + 从 `opts.seats[].band` 装载）<br>`server/match/match/phases.js`（`scheduleBandBot` 走指定编组 / `bandTaken` / `reservedBands` / `designatedBand`）<br>`server/match/match/views.js`（`draft.reserved`）<br>`public/js/screens/room.js`（`BotBandChip` / `BotBandPicker`）<br>`public/js/screens/bandDraft.js`（`reservedBands`）<br>`public/css/screens/room.css`（`.seat__band` / `.botband*` / `.rseat__band`） | `game-core-server` / `game-core-match` / `game-core-client-screens` / `game-core-client-style` | 刷新页面 + **重启节点** |

### 连接、恢复与账号

| 功能 | 涉及文件 | 所属补丁 | 生效方式 |
|---|---|---|---|
| **反馈板：管理员回复 → 邮件通知作者 + 大厅提示**（2026-11-16，维护者要求）<br>反馈板（`matchmaker/feedback.cjs`）原来只有「管理员回复」这一半动作：作者不刷新反馈板就永远不知道被回复了。现在：① `feedback_items` 加 `reply_seen_at`（建表时带 `information_schema` 守卫 + 老数据 `UPDATE … SET reply_seen_at = reply_at`，旧回复不算「新回复」）；② 管理员写/改回复时 `notifyAuthor()` 给作者发一封**站内邮件**（邮箱缺失/发送失败的账号只记日志，不阻塞回复）；③ 新接口 `GET /api/feedback/my-replies`（未读回复）与 `POST /api/feedback/my-replies-seen`（点开即已读）；④ 大厅渲染 `public/js/ui/feedbackNotice.js` 的提示条，读未读条数、点「去看看」跳反馈板并标已读。i18n 四语包补 `你的反馈有 {n} 条新回复`（3211/3211 = 100%）。 | `matchmaker/feedback.cjs`<br>`matchmaker/server.js`<br>`public/js/ui/feedbackNotice.js`（**新增**）<br>`public/js/screens/lobby.js`<br>`public/css/screens/lobby.css`（`.fb-notice*`）<br>`public/i18n/{en,ja,ko,zh-TW}.json` | `feedback-board`（+ `client-i18n`） | 刷新页面 + 重启 matchmaker |
| **反馈板：玩家追评（管理员回复之后，作者也能再回复）**（2026-11-17，维护者要求）<br>以前只有「玩家提 → 管理员回」一个来回：管理员答完之后，玩家想补充（「试过了还是有问题」）只能再开一条新帖。现在 `feedback_items` 加三列 —— `author_reply`（玩家追评内容）、`author_replied_at`（时间）、`authorReply_seen_at`（**管理员**的已读位，对称于玩家那边的 `reply_seen_at`）；新增 `POST /mm/api/feedback/items/:id/reply`（**只允许该条反馈的作者本人**，别人写回 403 FORBIDDEN；管理员还没回复时回 409 NO_REPLY；`text: ""` 清除追评；30 秒内连写回 429）；追评会写进搜索（`author_reply LIKE`），新增/更新时给服主发邮件，列表给服主一个 `authorReplyUnread` 标记；反馈板页面上作者本人会多一个「发送追评」框，管理员回复下面是「楼主追评」区块。| `matchmaker/feedback.cjs`<br>`matchmaker/public/feedback.js`<br>`matchmaker/public/feedback.css`<br>`matchmaker/test/feedback.test.cjs` | `feedback-board` / `matching-party` | **重启 matchmaker** |
| **安卓 APP 下载入口（「添加到桌面」→「下载安卓版」+ 首次弹窗）**（2026-11-16，维护者要求）<br>① **APP 名字带服名**：`android/res/values/strings.xml` 的 `app_name` = 「萝卜喵服 · 卫戍协议」（桌面图标/任务列表/安装器都显示它）；版本号从清单里移出，由 `build.ps1` 的 `--version-code/--version-name` 注入（以前清单写死 1/1.0，`version.json` 自增了也没用）。<br>② **安卓浏览器上把「添加到桌面」换成「下载安卓版」**：`ui/device.js:PwaInstallButton` 先判 `shouldOfferApp()`（安卓 && 不在 APP 壳里）——是就渲染一个 `<a href="/download/stronghold-android.apk" download>` 直链，否则还是原来的 PWA 安装按钮；横屏提示条里那个 `#rotate-hint-pwa` 按钮同样换文案与行为。APP 的 UA 末尾带 `StrongholdProtocolApp/<ver>`（`MainActivity.uaWithTag`），所以在壳里不会再劝装壳。<br>③ **首次弹窗**：`ui/androidApp.js:AndroidAppPrompt`（挂在大厅，`screens/lobby.js`）在安卓浏览器**第一次**打开时弹一次「安装萝卜喵服 APP」，选「下载并安装」= 开始下载 APK，选「以后再说」= 记住，之后不再弹（`localStorage: sp.android.appAsk`）。版本号读 `/download/android-version.json`，下载地址带 `?v=` 绕开旧缓存；读不到就退回不带参数的直链，不报错。<br>**部署物**：APK 不进 git（`.gitignore` 的 `*.apk`），发布时 `pwsh -File android/build.ps1 -VersionName x.y` 之后把 `dist/StrongholdProtocol-x.y.apk` 覆盖到 `public/download/stronghold-android.apk`，并同步 `public/download/android-version.json`（`{ name, code }`）。 | `public/js/ui/androidApp.js`（**新增**）<br>`public/js/ui/device.js`<br>`public/js/screens/lobby.js`<br>`public/css/screens/lobby.css`<br>`public/i18n/{en,ja,ko,zh-TW}.json`（`下载安卓版` / `安装萝卜喵服 APP` / `下载并安装` / `以后再说` / `当前版本：{v}` / 说明文案，4 包均 3217/3217 = 100%）<br>`public/download/android-version.json`<br>`android/**`（app_name / 清单版本注入） | `android-apk-download` / `android-app` / `client-i18n` | 刷新页面（客户端改动，**不用重启节点**）；换 APK 只需覆盖那两个下载文件 |
| **安卓 APK 壳（WebView，与 PC 同功能，可热更）**（2026-11-16，维护者要求）<br>纯壳：`AndroidManifest.xml`（包名 `love.luobomiao.stronghold`，minSdk 24 / target 34，`usesCleartextTraffic=false`）+ `MainActivity.java`（WebView 加载站点首页、返回键回上一页、外链走系统浏览器、文件选择与下载可用；`SiteClient` / `SiteChrome` 写成**具名静态类** —— 匿名内部类会让 `d8` NPE `Cannot invoke "String.length()" because "<parameter1>" is null`）+ `version.json`（versionName/versionCode）。**不打包任何游戏资源**，所以内容更新走服务端，玩家不用重装；只有壳本身（权限、UA、启动项）改动才需要重新出包。构建链：`aapt2 → javac(--release 8) → d8 → jar → zipalign → apksigner`（`android/build.ps1`，SDK 与 JDK 路径按机器改；`d8.bat` 缺 SDK 的 `tools/lib/find_java.bat` 时会**静默退出码 0**，构建脚本自己校验产物）。 | `android/**`（`AndroidManifest.xml` / `java/**/MainActivity.java` / `res/` / `build.ps1` / `version.json` / `README.md`） | `android-app` | 重新出包（内容更新不需要） |
| **安卓 APK 自带完整资源包**（2026-11-17，维护者「把安卓 app 做完整，然后自带完整资源包」）<br>页面仍从站点加载（站点更新照样即时生效），但美术 / 音频 / 字体 / 图标 / vendor 库打进 APK：`sp/assets`（41654 文件 2021.7 MB）、`sp/fonts`、`sp/icons`、`sp/vendor`。`AssetBridge.java` 在 `WebViewClient.shouldInterceptRequest` 里拦截这些请求、直接从 APK 读，三条口径与服务器一致：去掉内容哈希段（`~`+16 位十六进制）、`/media/` 按 `AUDIO_EXTS` 次序试扩展名（`shared/media.js`）、**命中不了返回 null 走网络**（所以 APK 里没有的图、或站点后加的新素材都不会 404）；带 `Range` 的请求与非 GET 让给网络；跨域素材补 `Access-Control-Allow-Origin`。**为什么不用 aapt2 的 `-A`**：Windows 上的 aapt2 把 assets 条目名写成反斜杠（`assets/sp\local\map\fx\[opt]merged_textures.png`），Android 的 `AssetManager` 只认正斜杠，装到手机上读不到 —— 实测确认后改成 `build.ps1` 先出 APK、再用 `android/pack-assets.mjs` 自己重写 ZIP（条目名一律 `/`，41683 个条目 0 个反斜杠；png/音频按扩展名存而不压，json/atlas/skel/js/css 走 deflate）。体积：未压缩 2025.5 MB → APK 1464 MB（ZIP 单文件 2 GB 上限内）。`-NoAssets` 出 ~1 MB 轻量壳、`-AssetDirs` 只带部分。**分发**：`dist/…apk` 覆盖到 `public/download/stronghold-android.apk` 再 `sync-nodes --apply`，复制完必须比对 sha256（并行复制被打断会留下大小相同、内容损坏的文件）。 | `android/java/love/luobomiao/stronghold/AssetBridge.java`（**新增**）<br>`android/pack-assets.mjs`（**新增**）<br>`android/java/love/luobomiao/stronghold/MainActivity.java`<br>`android/build.ps1`<br>`android/README.md` | `android-app` | 重新出包 |
| **安卓内置增量资源更新（只补缺失素材，不重下整包）**（2026-11-19，维护者「把更新内置在app里面」）<br>① **App 侧**：新增 `android/java/…/AssetUpdater.java` —— 启动后（回前台，每 12 小时最多一次）拉 `/download/android-assets.json`，逐个比对 `filesDir/overlay/sp/assets/<key>` 是否已存在且大小一致，**只下缺的**，写 `.part` 后原子改名；完成后弹一句「已补充 N 个资源」。<br>② **拦截侧**：`AssetBridge.serve` 对 `/assets/` 请求**先查 overlay 目录**（命中就从磁盘喂给 WebView），没命中照旧走 APK → 网络；响应头抽成 `assetHeaders(hashed)` 两处共用。<br>③ **清单**：`tools/build-android-assets.mjs` 读 APK 的 ZIP 中央目录，与 `public/assets` 比大小，生成 `public/download/android-assets.json`（只列 APK 里没有/变了的）。`android/build.ps1` 在打包末尾自动跑一次刷新基线。<br>④ **基线语义**：清单永远相对**当前已发布的那个 APK**；刚打完包时是 0 条（装新包的人不用补），素材再变才会出现增量。<br>坑：`d8`（R8 8.2.2）处理「内部类里的局部匿名类」会内部 NPE —— `AssetUpdater` 的 Toast 用**命名**静态内部类 `Toast2` 绕开。|
| **应用内更新（下载 + 安装都不用离开 App）**（2026-11-19，维护者「这些更新能不能也做成内置的呢？不仅只有资源内置更新」）<br>① `web.setDownloadListener(new Dl(this))` —— WebView 渲染不了 `.apk`，交给系统 `DownloadManager`；以前**没有这个监听**，点「下载」在 App 里什么都不发生。`Dl` 必须是**命名**静态内部类（d8 对匿名内部类会 NPE）。<br>② 更新对话框的「立即更新」从「打开浏览器」改成 `startDownload(APK_URL, …)`：**App 内静默下载**，通知栏看进度。<br>③ `ApkDone`（`ACTION_DOWNLOAD_COMPLETE` 广播）+ `askInstall`/`installApk`：下完弹「立即安装」，用 `DownloadManager.getUriForDownloadedFile` 拿 content:// 交给安装器（**不需要 FileProvider**）；Manifest 加 `REQUEST_INSTALL_PACKAGES`。仍不静默安装（Android 必须用户点确认）。<br>④ `AssetUpdater.metered()`：计费网络（移动数据）下**不自动补资源**，回到 Wi-Fi 再补。<br>⑤ **异形屏适配锁死修复**：`ui/screenFit.js` 的 `clampFitToViewport` 把适配框钳制到不小于min(320,55%宽) × min(240,45%高)（以前能把 `.app-root` 压到点不到「设置」）；外壳另加**长按返回键 1.2 秒复位**（清 `sp.pref.screenFit` 并刷新）作为保命出口。|
| **安卓首次提示的两个修复**（2026-11-17，维护者安卓真机反馈「没有提示是否下载」）<br>① **点「下载安卓版」链接不再等于「回答过弹窗」**：以前 `ui/device.js` 的 `<a data-testid="apk-install">` 与旋转提示里的 `#rotate-hint-pwa` 在 `onClick` 里无条件 `markAsked()`，玩家只要点过一次链接，`localStorage: sp.android.appAsk` 就被写成 1，以后**再也不会被询问**。现在只有「下载并安装」/「以后再说」才 markAsked。<br>② **提示等开场动画结束再弹**：开场动画是 `z-index: 2147483647` 的全屏 `<dialog>`（top layer），提示是 `--z-modal: 80`；而 `playEntryFilm` 是异步的（先 `data.load('assets')` 再预热 1200 ms），可能**在提示已经挂载之后**才盖上来，动画期间玩家完全看不到那一次询问。现在 `ui/androidApp.js` 先查 `window.__SP__.entryFilmState`（`entryFilm.js` 暴露的 `entryFilmPlaying`），动画在播就每 400 ms 等一次（最多 60 s）。 | `public/js/ui/androidApp.js`<br>`public/js/ui/device.js`<br>`public/js/ui/entryFilm.js` | `android-apk-download` | 刷新页面 |
| 重连窗口 15 分钟（上游 10） | `server/net.js:NET_DEFAULTS.reconnectWindowMs`、`data/room-ttl.json` | `game-core-server` | 重启节点 |
| 掉线恢复：对局中不判终态 | `matchmaker/public/client.js:joinFlow`（startedCode 分支） | `matching-party` | 刷新页面 |
| 恢复对局（仅大厅显示按钮） | `matchmaker/public/client.js:installResumeButton` | `matching-party` | 刷新页面 |
| 账号恢复失败提示（不再误导） | `public/js/ui/accountObserver.js` | `account-and-dashboard` | **重启节点** |
| 同账号同房间接管座位 | `server/lobby.js:room.join` 的 takeover 分支 | `game-core-server` | 重启节点 |
| **回自己房间时先接管、不清房间**（`room.join` 的冲突判定顺序：同房间 → 接管；别的房间 → `dropStaleAccountSeats`） | `server/lobby.js:room.join` | `game-core-server` | 重启节点 |
| **清浏览器数据不再冲掉云端设置**（2026-11-01）：① `ui/loadoutSync.js:installSkinsSync` 的 `prepare(fromEdit)` —— 本机一个皮肤选择都没有时**不推**空 map（除非是玩家自己刚改出来的，`installPrefSync` 的 `edited`），否则 `welcome` 一来就把 `{}` 推给服务端；② `mm/account-title.js:schedulePush` —— 空载荷默认不 PUT，放行 `ownership` / `diy` 这两种「玩家真的能清到一个不剩」的域。事故：2026-11-01 让维护者清缓存排查素材，重登后云端 `skins` 被覆盖成空（111 个干员的选择丢失），`loadout` / `diy` 因为当晚没有再同步才幸存 | `public/js/ui/loadoutSync.js`<br>`matchmaker/public/account-title.js` | `game-core-client-ui` / `matching-party` | 刷新页面 |
| **接管后不再误清房间**（`room.state` 早于 `welcome` 到达时，用 `net.playerIdPending` 跳过身份比对，避免卡「正在进入模拟…」） | `public/js/main.js:onRoomState`、`public/js/net.js`（`_sendHello` / `_onWelcome` / `_onHelloError`） | `account-and-dashboard` | **刷新页面** |
| **恢复对局只能手动点**（去掉全部自动跳转/自动恢复；换设备、刷新、重新打开页面都不再自己跳） | `public/js/ui/accountObserver.js`、`public/js/ui/resumeMatch.js`、`matchmaker/public/client.js`（`installAutoRejoin` / `resumeTick`） | `account-and-dashboard` / `matching-party` | **刷新页面**（client.js 需重启 matchmaker） |
| **被接管的旧标签页回大厅**（不再尝试 `room.spectate` 旁观自己的座位，杜绝「观战席不可用」） | `public/js/ui/accountObserver.js:account.detached` | `account-and-dashboard` | **刷新页面** |
| **5–20 人房不再一次性预加载全场特效**（2026-11-01）：① `render/vfx/library.js:MAX_PARALLEL` 8 → 4 —— 特效文件（prefab / mesh / texture）同时下载的上限；浏览器每域名只开 6 个连接，而 `wiring.begin()` 进战斗时会排一整场的特效（每个干员约 15 个 prefab，4 人房约 59 个、**20 人房约 294 个**），并发 8 会把 6 个连接全占满，同一时刻要下的 `.skel`（单个可达 540 KB）、贴图、语音只能排队；② `render/app.js:PRELOAD_UNITS_MAX = 8` —— 单位数超过 8 时只预加载前 8 个，其余上场时由已有的 `wiring.more()`（spawn 分支）按需补。定位依据：`nginx/logs/assets.log` 里同一秒内 5 个 prefab 一起等 2.2–3.7 s，而服务器磁盘读同样文件只要 0.15 ms、`src` 全是本机直读 | `public/js/render/app.js`<br>`public/js/render/vfx/library.js` | `game-core-client-render` | 刷新页面 |
| **管理员账号异地登录提醒**（2026-10-31）：游戏账号的 `role` 是 `owner`/`admin` 时，登录若命中「新设备」**或**「IP 与这台设备上次登录的不同」，发邮件通知所有 `owner`。普通玩家**完全不写设备表、不发信**。设备指纹与后台登录同一算法（`sha256(ua + "|" + accept-language)`）。实测四种场景：新设备发信 / 同设备同IP不发 / 同设备换IP发信 / 普通玩家不记录 | `matchmaker/account.cjs`（`/api/auth/login` 分支 + `admin_devices` 的 `last_ip`/`last_seen` 两列） | `account-and-dashboard` | **重启 matchmaker** |
| **「你有进行中的对局」提示 + 高亮恢复入口**（2026-10-30，维护者要求）：<br>① **对局中手动刷新** → 静默自动回到对局，**不弹任何提示**（原有行为，不改）<br>② **多标签页 / 换设备接管** → 被夺走的那台不再只说一句 8 秒 toast：写 `sessionStorage['sp.resumeAvailable']`、派发 `sp-resume-available` 事件，大厅里恢复按钮变 `.verchip--urgent` 高亮并显示 `.resume-banner` 常驻引导条<br>③ **标题页** → 登录框上方显示 `.title-resume` 蓝色引导条（标题页已有 `ResumeMatchButton`，故不再显示大厅那条横幅，避免同一件事说两遍）<br>恢复成功（`resume` / `resumeAccount`）后清除标记 | `public/js/ui/accountObserver.js`（`account.detached`）、`public/js/ui/resumeMatch.js`（`urgent` 状态 + `showBanner` + `clearUrgent`）、`public/js/screens/title.js`（`.title-resume` 引导条）、`public/css/components.css`（`.verchip--urgent` / `.resume-banner`）、`public/css/screens/title.css`（`.title-resume`）、`public/i18n/*.json` | `account-and-dashboard` | **刷新页面** |
| **DOCTOR # 显示真实账号 tag** | `server/lobby.js`（`room.state seats[].tag`）、`public/js/screens/room.js:seatNo()` | `game-core-server` / `server-player-capacity` | **重启节点**（前端回退到哈希） |
| **名片立绘跟随账号** | `matchmaker/account.cjs`（DOMAINS + validatePrefPayload + decodePrefPayload）、`matchmaker/public/account-title.js:PREF_MAP.card`、`public/js/ui/seatArt.js` | `account-and-dashboard` / `matching-party` | 重启 matchmaker |
| 账号登录 / 管理后台 | `matchmaker/account.cjs`、`matchmaker/public/admin.html` | `account-and-dashboard` | 重启 matchmaker |
| **反馈板**（玩家提反馈、管理员回复）：页面 `/mm/feedback.html`，后端 `/api/feedback/*` 挂在 **matchmaker**（不是游戏节点）。**两个必须遵守的点**：① 前端所有请求都要写成 `fetch('/mm' + path)` —— nginx 的 `location ^?~ /mm/` 才会转给 `:3090`，少了前缀就打到游戏节点变 404（页面表现是「加载失败，请稍后重试。」）；② 除 Cookie 外还要带 `Authorization: Bearer <localStorage['mm.sid']>`，`account.cjs:currentUser()` 是「Cookie 优先、退回 Bearer」，只发 Cookie 时隐私模式/被拦截就一律 401（页面表现是「未登录」，但游戏里明明登录着）。这两条 2026-11-02 各踩过一次。**③ 新消息提醒（2026-11-02 加）**：`feedback_seen` 表记 `last_seen_id` 水位线；`GET /mm/api/feedback/unread` + `POST /mm/api/feedback/seen` 只有 `role` 为 `owner`/`admin` 能调，普通玩家一律 403；发帖时 `notifyAdmins()` 以 fire-and-forget 发邮件（收件人取 `SP_FEEDBACK_NOTIFY` 或库里所有 owner/admin，失败不影响发帖）。前端 `client.js` 的 `installFeedbackNotify()` 60 秒轮询、红点数字 + 提示条，只在数量从少变多时弹。**④ 入口按钮**在大厅左下角（`installFeedbackEntry()` 注入，标题页/对局中/房间内都不显示），样式照抄游戏本体主按钮 `.btn--primary`（绿实底 + 深字 + 右侧斜纹条），改它**不用重启**（`no-store`，刷新即生效）。详见 `MAINTENANCE.md` §9.11e / §9.11f | `matchmaker/feedback.cjs`<br>`matchmaker/public/feedback.js`<br>`matchmaker/public/feedback.css`<br>`matchmaker/public/feedback.html`<br>`matchmaker/server.js`（`/api/feedback` 挂载）<br>`matchmaker/public/client.js`（入口按钮 + 未读轮询）<br>`matchmaker/account.cjs`（导出 `mail`/`MAIL`） | `matching-party`（`matchmaker/**` 已覆盖） | **重启 matchmaker**（`feedback.cjs`/`account.cjs` 是服务端；`client.js`/`feedback.js` 这类静态文件 `no-store`，刷新即拿新版） |
| **刷新不掉出房间：`onDisconnect` 漏查隐身观战席位**（`roomOf()` 认座位/普通观战/隐身观战三种身份，取 seat 却只查前两种 → 隐身观战者断线时 `seat.connected` 抛 TypeError，`startGrace`/`broadcastState`/`leftHumanLeftAt` 全被跳过，房间状态与真实情况脱节。线上 2026-10-26～30 共 12 节点 31 次）。`startGrace` 定时器里同样的取席方式也一并改（不崩，但隐身观战者过期后永不移除） | `server/lobby.js`（`onDisconnect` 用 `seatOf \|\| watcherOf`、`startGrace` 定时器同） | `game-core-server` / `server-idle-guard` / `client-room-spectator` | **重启节点** |
| **无在线玩家的房间怎么回收**（2026-11-02 改用参考版机制）：`refreshMatchWindows(room)` + `Session.matchHeld`。对局进行中**只要还有一个真人在线**，掉线队友的 `resumeWindowMs` 就拉到 solo 那档（24h）并由 AI 代打；**一旦全员掉线**，窗口退回普通重连窗口（15 min）且**从此刻重新起算**（`matchHeld` 保证只重算一次），到期 `onExpire` → 释放座位 → 对局 `'abandoned'`。调用点只有 3 处：`onDisconnect`、`onHello` 重连、`removeMember`。`sweepOldRooms` 降级为**兜底**，对局房只兜「一个 session 都没有」（重启后从存档恢复）的情况，**且不受 `data/room-ttl.json` 的 `enabled` 影响** —— 以前 `if (forever \|\| ttlOff) continue;` 把对局房的回收一起关了，而线上开关就是 `enabled:false`，导致全员掉线的房间永不回收（node-19 的 DTTW 卡 5.5 小时）。**坑**：时间戳兜底不能写 `Number(room.createdAt) \|\| now`（`now - since` 恒为 0，永不回收）。详见 `MAINTENANCE.md` §9.11c | `server/lobby.js`（`refreshMatchWindows` / `sweepOldRooms`）<br>`server/net.js`（`Session.matchHeld`）<br>`data/room-ttl.json` | `game-core-server` / `game-core-data` | **重启节点** |
| **素材地址改写正则取太早 → 大量图片走外站**（2026-10-30，**立绘/头像「半天不出来」的根因**）：`const REMOTE_ASSET_RE = __spRemoteAssetRe()` 是模块级常量，在模块求值时就算死；而模块常在 `window.__SP__.data`（manifest）就绪**之前**求值（实测 DOMContentLoaded 224ms、data 388ms），那一刻 `assetOrigin` 读不到 → host 为空 → 正则退化成 `^https?:\/\/\/assets\/` → **永远匹配不上**，`localAssetSrc()` 原样返回资源站地址，所有图片走外站（单文件最慢 3.4s）。且不 404、不报错，日志里完全看不出来。改成**每次调用时现算** | `public/js/ui/gameComponents.js`（`localAssetSrc`）、`public/js/assets.js`（`localizeOne`）、`public/js/audio.js`（`externalToProxy`） | `game-core-client-ui` / `game-core-client-core` | **刷新页面** |
| **素材日志带 IP**（排查「小文件也要 3 秒」需要知道是哪些玩家在卡）：`log_format sp_asset` 加 `ip=$remote_addr req=${request_length}B`，插在 `uri=` 之前，行尾格式不变 | `nginx/conf/nginx.conf` | 部署配置（`deploy/nginx.conf`） | `restart-nginx.mjs --apply` |
| **登录 / 注册前置第一屏**（2026-11-16，维护者：按 docs-plan/login-design 的设计稿做成「点击进入」之前的一屏）<br>流程 `[登录 / 注册] → [点击进入] → [开场动画] → [原标题页：代号 + 开始] → [大厅]`。新增 `screens/authGate.js`（设计稿的 `sp-lg-` 视觉，样式原样搬进 `css/screens/authGate.css`）与 `screens/authSession.js`（`/mm/api/auth/{me,login,register,send-code,captcha}` 的薄封装 + `adoptAuth`），`ui/authGateHost.js` 负责「未登录就挂出来、登录成功就收掉」。**已登录直接跳过**（`/api/auth/me` 200）、**游客访问**写 sessionStorage（本标签页刷新不再问）、`/me` 不可达时状态行显示「无法连接服务器」。`matchmaker/public/account-title.js` 里的登录/注册表单**摘掉**（tab、输入框、游客入口），只留一个「登录 / 注册 ›」按钮（登出后再登录用，调 `window.__SP_OPEN_AUTH_GATE`），并新增 `sp-account-token` 监听把账号态补回来（否则第一屏登录成功这一页仍是未登录）。新增 40 条 i18n（五语言 100%）。 | `public/js/screens/authGate.js`<br>`public/js/screens/authSession.js`<br>`public/js/ui/authGateHost.js`<br>`public/css/screens/authGate.css`<br>`public/index.html`<br>`public/js/main.js`<br>`matchmaker/public/account-title.js`<br>`public/i18n/*.json` | `login-gate` / `game-core-client-screens` / `game-core-client-style` / `game-core-client-core` / `matching-party` / `client-i18n` | 刷新页面 + 重启 matchmaker |

### 网络与性能

| 功能 | 涉及文件 | 所属补丁 | 生效方式 |
|---|---|---|---|
| **合并轮询 `/api/pulse`** | `matchmaker/server.js`（新端点）、`matchmaker/public/client.js`（refreshPulse / onPulse / getPulse） | `matching-party` / `client-announcement` | **重启 matchmaker**（前端刷新即可） |
| **client.js 版本自检**（matchmaker 改动自动下发） | `matchmaker/server.js:clientBuildTag()`、`matchmaker/public/client.js:checkClientBuild()` | `matching-party` / `client-announcement` | **重启 matchmaker** |
| **nginx 缓存键归一化**（`~hash` 剥离） | `nginx/conf/nginx.conf`（`map $uri $sp_asset_cache_uri` + `proxy_cache_key`） | 部署配置（`deploy/nginx.conf`） | `nginx -s reload` |
| 缓存预热工具 | `tools/warm-cache.mjs` | 不入补丁（运维工具） | 手动运行 |
| 缓存体检/调优工具 | `tools/augment-cdn.mjs` | 不入补丁（运维工具） | 手动运行 |
| 资源本机优先 + 缺失回源 | `nginx/conf/nginx.conf`（`/assets/` + `@assets_origin`）、`public/js/assets.js`、`public/js/assetPack.js` | 部署配置（见 `deploy/nginx.conf`） | `nginx -s reload` |
| `sw.js` 永久 no-cache | `server/http/files.js:cacheControlFor()` | `game-core-server` | **重启节点** |
| 资源站进 nginx 缓存 | `nginx/conf/nginx.conf`（`proxy_cache sp_assets`） | 部署配置 | `nginx -s reload` |

### 界面

| 功能 | 涉及文件 | 所属补丁 | 生效方式 |
|---|---|---|---|
| 公告条 | `matchmaker/public/client.js` | `client-announcement` | 刷新页面 |
| 观战 / 房间旁观 | `public/js/screens/*`、`matchmaker/public/client.js` | `client-room-spectator` / `client-watch` | 刷新页面 |
| **战斗中切换观战队友**（2026-11-07）<br>自己的作战进行中也能点队友头像 →「前往查看」切到他的战场：自己的那场战斗在浏览器里继续模拟（`battle/runner.js` 对每场权威战斗都推进，渲染与否不影响结果），HUD 提示「你的作战仍在后台进行」，「返回战场」回到同一场战斗（不重开）。另一组队友的首领战场仍不可查看；被淘汰玩家 / 观战席规则不变。服务端 `Match._watchClient` 不再回 `WRONG_PHASE 'own battle running'`。 | `public/js/battle/observe.js`、`public/js/ui/combatHud.js`、`server/match/match/watch.js`、`public/js/screens/game.js`、`public/css/screens/game.css`、`public/i18n/*.json` | `client-observe-in-combat`（其余文件已在 `game-core-match` / `game-core-client-screens` / `game-core-client-style` / `client-i18n` 里） | `server/**` 需重启节点，`public/**` 刷新页面 |
| 游客建房 | `public/js/screens/lobby.js`、`matchmaker/public/client.js` | `client-guest-create` | 刷新页面 |
| 表情弹幕 | `public/js/ui/*` | `client-emote-danmaku` | 刷新页面 |
| 资源缓存（资源包） | `public/js/assetPack.js`、`public/js/assets.js` | `client-asset-cache` | 刷新页面 |
| 商店布局 | `public/js/screens/shop.js` | `client-shop-layout` | 刷新页面 |
| 皮肤导入/导出 | `public/js/ui/skinIO.js` | `client-skin-io` | 刷新页面 |
| 标题界面 Q群按钮定位 | `matchmaker/public/client.js:2022`、`shared/public/css/screens/title.css` | `matching-party` / `game-core-client-style` | 刷新页面 |
| 版本号右下角对齐 | `shared/public/css/screens/title.css`（`.title-foot__meta`） | `game-core-client-style` | 刷新页面 |
| **房间玩家标签唯一样式源**（控制台 `:3080` 与管理后台 `:3090` 共用，避免各写一份改一边忘一边） | `shared/admin-ui/room-tags.css`（经 `/__admin-ui/room-tags.css` 由两侧 Node 提供；nginx 需有对应转发，见手册 §9.22）、`dashboard/public/index.html`、`matchmaker/public/admin.html`（**不进仓库**） | `admin-ui-shared` | 刷新页面（两侧 Node 都在跑时即可） |

### 部署与运维

| 功能 | 涉及文件 | 所属补丁 | 生效方式 |
|---|---|---|---|
| 多节点同步（**含 `server/`**） | `deploy/sync-nodes.cjs` | 不入补丁（`deploy/` 已进 IGNORE） | 手动运行 |
| 重启旧代码节点 | `tools/_restart-stale.ps1` | 不入补丁 | 手动运行 |
| 重建 nginx 开放列表 | `tools/_set-open-nodes.ps1` | 不入补丁 | 手动运行 |
| **按代码新旧维护开放列表**（每 5 分钟，SP-Open-Nodes） | `tools/sync-open-nodes.ps1`、`nginx/conf/open-nodes.conf`、`nginx/conf/nginx.conf`（`include` 与 `X-SP-Accepts-New`） | 入仓库 | 计划任务自动 reload |
| **结算页「刷新换新版本」提示** | `public/js/ui/nodeCodeHint.js`、`public/js/screens/result.js`、`public/css/screens/result.css`、`public/i18n/*.json` | 入补丁 | 玩家刷新页面 |
| 按节点号手工设开放列表 | `tools/_set-open-nodes.mjs` | 入仓库 | 写 `open-nodes.conf` + reload |
| nginx 配置备份 | `deploy/nginx.conf` | 入仓库 | `nginx -s reload` |
| **一键重启全部节点**（2026-11-02，控制台运维区）<br>`POST /api/ops/restart-all { confirm:true, includeBusy?, dryRun? }`：**默认只重启 `matches = 0` 的节点**，有对局的跳过并在结果里逐台列出；勾「也重启正在对局的节点」才传 `includeBusy:true`，界面会先报出受影响节点与玩家数、再连确认两次。`dryRun:true` 只回报会动谁、绝不重启（界面就是先拿它写确认框，避免用几秒前的状态漏掉刚开局的节点）。真正动手前**逐个再探一次 `matches`**，全部复查通过才 `pm2 startOrReload --only …`；**成功才 `save`**（失败时 save 会固化一个可能不对的进程表），6 秒后再复查一次有没有没起来的。 | `dashboard/server.js:opsRestartAll`、`dashboard/public/app.js`、`dashboard/public/index.html` | `account-and-dashboard` | 重启 dashboard |
| **只有「正开着对局」的人才被 cookie 粘在旧代码节点上**（2026-10-31）<br>`sp_route` 有效期 30 天，老 cookie 会把根本没在对局的人永久锁在跑旧代码的节点上（实测 node-6 早上 5 个新房全是这样进来的）。现在 nginx 多一层判断：cookie 指向的节点 `X-SP-Accepts-New=0`（跑旧代码）时，**只有同时带 `sp_sticky` cookie 且值等于 `sp_route` 的人才准粘住**，其余人改派到随机新代码节点。`sp_sticky` 由前端在对局中写入（`selectRoute === 'game'`）、离开对局立即删除。**只对 HTML 文档生效**，`/healthz`、`/data`、`/js`、WebSocket 一律留在页面那台。 | `public/js/ui/stickyNode.js`（写入/清除 cookie）、`public/js/main.js`（`startStickyNode`）<br>配置侧（不入补丁，部署目录）：`nginx/conf/nginx.conf`（`location /` 里的 `$sp_sticky`/`$sp_final_open`/`$sp_dispatch`）、`deploy/sync-open-nodes.ps1` 生成的 `map $cookie_sp_route $sp_cookie_accepts_new` | `client-watch` | 刷新页面 + reload nginx |
| **深渊回响单人房「24 小时保存」标记**（2026-11-08）<br>单人深潜房在玩家关掉页面 / 掉线后，座位和整局替他保留 24 小时（`lobby.soloLikeRun` + `soloResumeWindowMs`）。以前控制台 / 后台只能看到「对局中 · 1 人」，看不出这间房其实没人玩。现在 `server/persist/lobbyState.js` 的 `soloHoldDoc(room, sessionOf)` 在**深潜房 + 只有 1 个真人 + 他不在线**时往房间文档写 `soloHold = { since, until, windowMs, name }`；`persister.js` 的 `roomKey` 把它算进 key（否则玩家关页面时房间文档根本不会重写，标记永远不出现）；matchmaker 的 `roomInfo()` 清洗后透传；两个界面据此把状态显示成紫色「保存中」，并在房间号后挂「已保存 · 剩 N 小时」（小时向上取整，过期标红）。统计行也加「保存中 N」。 | `server/persist/lobbyState.js`（`soloHoldDoc`）<br>`server/persist/persister.js`（`roomKey`）<br>`matchmaker/server.js`（`roomInfo` / `soloHoldView`）<br>`dashboard/public/app.js`、`dashboard/public/index.html`<br>`matchmaker/public/admin.html` | `deepecho` / `matching-party` / `account-and-dashboard` | 刷新页面 + **重启节点**（写文档的那一端）+ 重启 matchmaker + 重启 dashboard |
| **恢复对局的提示语说节点名，不说节点编号**（2026-11-08）<br>玩家根本不认识「第 26 台节点」，只认得顶栏那颗节点状态胶囊上的名字（「维多利亚 · 正常」）。因此 `GET /mm/api/account/room` 除了 `node`（给程序拼 `?room=CODE&n=N`）再加一个 `nodeName`；名字表抽成 `matchmaker/nodeNames.cjs`（`server.js` 与 `account.cjs` 共用一份）。客户端提示改成「对局还在：房间 PBJH 在「多索雷斯」节点上…」；老 matchmaker 没给名字时降级成「它不在当前节点上」，**任何情况下都不把编号说给玩家**。 | `matchmaker/nodeNames.cjs`（**独占新增**）<br>`matchmaker/account.cjs`<br>`matchmaker/server.js`<br>`public/js/ui/accountRoom.js`（`roomNodeLabel`）<br>`public/js/ui/accountObserver.js`<br>`public/js/ui/resumeMatch.js`<br>`public/i18n/*.json` | `matching-party` / `account-and-dashboard` | 刷新页面 + **重启 matchmaker** |

> ⚠ **`sp_sticky` 只能前端写。** nginx 是「看 cookie 做决定」的那一端，它没法自己判断
> 「这个人是不是在打对局」。所以 `ui/stickyNode.js` 的写入时机必须准：**宁可多删不可多留**。
> 另外 `add_header` 的值不能是空串 —— nginx 照样会输出 `Set-Cookie: sp_route=;`，
> 那会把玩家的 cookie 清掉（每打一次 `/healthz` 就把人踢下节点）。

> ⚠ **开放列表的口径：`split_clients` 按「代码新旧」，`map $cookie_sp_route` 按「是否存活」。**
> 两者的范围**故意不同**，不要为了整齐改成一样：
> 把旧代码节点从 `map` 里摘掉 → 那台上的玩家一刷新就掉大厅（2026-10-31 事故，详见 `MAINTENANCE.md` §9.34）。
>
> 升级上游后若 `nginx.conf` 被整体替换，务必确认这两样还在：
> `include open-nodes.conf;` 和 `add_header X-SP-Accepts-New $sp_node_accepts_new always;`。
> 丢了 `include`，所有块都不生效（`_set-open-nodes.mjs` 会主动报错退出）；
> 丢了响应头，结算页提示只是不出现，不影响游玩。

### ⚠ 已知陷阱（踩过一次，别再踩）

1. **`deploy/sync-nodes.cjs` 曾经不同步 `server/`** —— 导致 29 个节点一直跑 10-25 的旧服务端代码，
   重启也拿不到新功能（2026-10-27 修复，提交 `bf9a7c58`）。
   **凡是改 `server/`，同步后再确认一次各节点内容一致**（`node deploy/sync-nodes.cjs` 应输出 `0 处差异`）。
2. **`healthz` 的 `build` 字段不覆盖 `server/net.js`、`server/lobby.js`、`server/match/**`** ——
   不能靠 build 相同判断服务端已更新，要用「进程启动时间 vs 文件 mtime」。
3. **`Copy-Item` 会保留源文件 mtime** —— 复制到各节点后 mtime 看起来还是旧的，
   用内容哈希或 `deploy/sync-nodes.cjs` 的差异报告核对，不要只看时间戳。
4. **前端/服务端两层的改动要分别验收** —— 例如 DOCTOR # 需要服务端下发 tag，
   旧节点上前端会自动回退到哈希，看起来"没坏"但功能没生效。
5. **静态文件"部署完成"不等于"玩家已生效"** —— 页面加载后模块留在内存里，服务器更新送不到
   已打开的标签页。节点侧靠 `ui/buildGuard.js` 盯 `/healthz.build` 自动刷新，但那个
   `buildTag` **不含 `matchmaker/`**。所以改 `matchmaker/public/client.js` 后，要么等玩家
   自己刷新，要么靠 `/api/pulse` 带回来的 `clientBuild` 自检（本服新增，见上表）。
   验证方式：看 access.log 里新端点是否开始被大量调用，而不是只看文件已部署。
6. **改 `server/` 后不能只跑 `deploy/sync-nodes.cjs --apply`** —— 它把 **node-1 当母版**，
   只保证 node-2…30 和 node-1 一致；如果改动是在 `repo-sync/server/` 里做的、还没进 node-1，
   脚本会诚实地报 `0 处差异`（因为大家一样旧），**改动等于没发**。
   正确的判断方式：拿 `repo-sync/server/<file>` 的哈希和节点上的比（参考第 3 条）。
   2026-10-27 的 `room.join` 修复就差点在这上面漏掉（见第 7 条）。
7. **`room.join` 的冲突判定顺序必须"同房间 → 接管"在前** —— 先无条件
   `dropStaleAccountSeats()` 会把**同一账号在目标房间自己的座位**当成遗留座位删掉；
   若那是房间唯一的人类座位，房间会直接 `disposed (empty)`，玩家开新标签页回来时
   报「未找到该同盟密钥对应的房间」。回归测试：`node test/join-takeover-order.mjs`。
8. **接管后的三条前端提示要一起看** —— 玩家实测同时看到「该身份已在其他页面登录」
   「正在进入模拟…（卡住）」「对局已转移，但观战席不可用」，这是**一条链上的三个坑**，
   只修其中一个仍然不可用：
   - `room.state` 可能早于 `welcome` 到达，这期间 `store.me.playerId` 还是旧会话的，
     `onRoomState` 会误判「座位里没有我」而清空房间 → 卡「正在进入模拟…」；
     用 `net.playerIdPending` 跳过这段时间的身份比对。
   - 旧标签页被接管后**不要**再去 `room.spectate`：那座位现在的 `accountId` 还是自己，
     `accountRoomConflict` 必然判 `SESSION_IN_USE` →「观战席不可用」。直接回大厅。
   回归测试：`node test/takeover-full-chain.mjs`；真实链路：`node tools/_verify-join-takeover-live.mjs 1`。
9. **恢复对局一律不许自动跳转**（维护者 2026-10-27 要求）—— 曾经有 6 条自动路径，
   玩家打开页面 / 刷新 / 换设备就被页面自己跳走，换设备那次还会把原来那台顶下线。
   现在唯一入口是大厅「恢复对局」按钮；跨节点的跳转也必须是玩家**再点一次**
   （`resumeMatch.js` 的 `goToRoom`），并且靠**一次性**的 `sp.accountResume` 标记
   （读完即删，所以刷新不会再触发）。
   **改这块之前先跑 `node test/manual-resume-only.mjs`**，它会扫全站确认没有任何
   「不由点击触发」的 `accountResume` 跳转。
10. **换设备点「恢复对局」卡在「正在进入模拟…」的真凶是 `identity.adopt` 不存在** ——
    `adoptAccountSeat` 里写了 `identity.adopt(msg.token)`，但 `net.js` 的 `createIdentity()`
    只暴露 `saveToken / rejectToken / getToken …`，**没有 `adopt`**。于是每次接管都抛
    `TypeError`：token 从未被采用 → 不重连 → 服务端不再推 `room.state`/`m.public` →
    页面永远停在「正在进入模拟…」。异常从 net 事件回调里抛出，`done()` 不会执行，
    所以还要干等 8 秒超时，看起来像"转圈然后卡死"。
    **正确写法：`identity.saveToken(msg.token)` 然后用新 token 重连。**
    这类"调用不存在的成员"语法检查发现不了（合法 JS），所以专门加了守卫：
    `node test/identity-members-exist.mjs`（把全仓 `identity.xxx` 和 net.js 实际成员比对）。
    真实链路验证：`node tools/_verify-crossdevice-resume.mjs 4 --start`
    （注意必须模拟前端「拿 token 后断开重连」那一步，否则是假阴性）。
11. **重启节点前要先清 Redis 里的死房间，否则重启后房间又被恢复** ——
    房间状态会持久化到 Redis（`sp:nN:lobby:rooms` 是 **hash**，`type` 是 hash，
    用 `get` 会报 WRONGTYPE，要用 `hkeys` / `hdel`）。只重启进程的话，
    服务端启动时会把 Redis 里的房间读回内存，`rooms` 数不变 ——
    表现为"重启了什么都没变"。清理顺序：`hdel sp:nN:lobby:rooms <CODE>` → 再重启节点。
    **删之前先确认 `matches=0` 且 `sockets=0`**（无人连接），别误删活房间。
12. **判断"能否重启"只看 `matches`，不要看 `rooms`** ——
    维护者明确的口径：**有对局（`matches>0`）就不动；`matches=0` 就可以重启**，
    哪怕是开着未开局的房间、有待机连接、有旁观者。
    `rooms>0 && matches=0` 的节点（空壳房、等待室）都能安全重启。
    现成的工具：`tools/_restart-when-idle.ps1`（默认只报告，`-Apply` 才重启；
    重启前会自己复查一次 `matches`）。
13. **`sp.matchInterrupted` 是 localStorage（跨标签页共享、30 分钟），不能当作「本页状态」** ——
    它记录的是「最近一次正在打的那一局」。踩过两个坑：
    - **任何新标签页都弹「本局模拟已结束」**：因为 `resumeTick` 里原本「只要没房间就弹面板」。
      现在要求 `s.room.code === rec.code` 才弹（本页确实进过那间房）。
    - **点「返回同盟」回到的是新开的对局**：按钮里先读标记拿到旧房号，紧接着
      `if (inRoom) code = s.room.code` 用**当前房间**把它覆盖掉，然后只 `location.reload()`。
      在新标签页点就等于原地刷新新房。现在以标记里的房间码为准，不一致就显式跳过去。
    回归测试：`node test/restart-panel-scope.mjs`。
14. **实验性选项弹窗的下拉：不要"预留空间"，也不要移动元素躲菜单** ——
    维护者 2026-10-27 的原话：「不要预留下拉框的空间」「窗口整体拉大、不要出现滑动条」
    「下拉框可以遮挡下面的按钮的」「这个界面一直弹来弹去的好看吗」。
    结论：**弹窗尺寸恒定 + 元素零位移 + 菜单正常遮挡下方内容**（点外面收起），
    这才是要的效果。踩过的三个坑：
    - 给 `.exp-modal__body` 加 `padding-bottom` 预留 → 内容区被撑高，
      `.modal` 是 `place-items:center`，弹窗一变高就整体上移，所有元素位移 20px。
    - 写 `align-self: start` 想让布局稳定 → 弹窗被钉到屏幕最上方。
    - 展开时把开关推下去 → 弹窗跳一下，比遮挡更难看。
    另一个隐性问题：`overflow-y: visible` 单独写**无效**。基础规则是
    `overflow: hidden auto`，CSS 规定一边 visible、另一边不是时 visible 会被计算成 auto，
    必须用 `overflow` 简写把两个方向都设成 visible。
    回归测试：`node test/exp-modal-dropdown.mjs`（四档尺寸，检查位移/滚动条/可点击）。
15. **🚫 红线：绝不能在 AI 助手 / 终端 / 任何交互式 shell 里启动 PM2**（2026-10-27 全体玩家断线）——
    pm2 会挂在那个会话的进程树下面，**那个应用一重启，pm2 跟着死，30 个节点全没**。
    当天维护者重启 AI 助手，玩家看到「与服务器的连接已中断，正在重连（第 7 次）」。
    而当时的看门狗只写 `ALERT` 从不修复，所以断了 3 分钟没人救。
    **正确做法**：双击 `启动服务器.bat`（内部走 `schtasks /Run /TN "SP-PM2-Resurrect"`，
    SYSTEM 身份 + Session 0，与任何登录会话无关）。
    **每次动过运维配置都要做冷杀测试**：杀掉 pm2 → 60 秒内必须自己回来。
    完整经过、验证命令、排查表见 [MAINTENANCE.md](../MAINTENANCE.md) **§9.9**。
    同一条红线也在 [AGENTS.md](../AGENTS.md) 的「更新 GitHub 前必查清单」里。
16. **验证 nginx 配置改动必须「绕过缓存」**（2026-10-27 踩过）——
    `/assets-cdn/` 的语义是 `proxy_pass .../assets/`：请求 `/assets-cdn/spine/x` → 源站
    `/assets/spine/x`。有人（包括我）会以为 `/assets-cdn/assets/spine/x` 才是对的，
    改成 `proxy_pass https://assets.luobomiao.love/;` —— **这是错的，会把原本正常的
    路径也弄坏**，因为源站只有 `/assets/...` 一种路径（`/spine/...` 直接 404）。

    最坑的是：改完测试**全部 200**，看起来修好了 —— 实际是**命中了旧缓存**
    （`X-SP-Asset-Cache: HIT`），根本没回源。

    **正确验证方式**：
    - 换一个**从未请求过**的文件（`Get-ChildItem shared/assets -Recurse | Select -Skip N`）；
    - 或看响应头 `X-SP-Asset-Cache`：`MISS`/`BYPASS` 才是真的走了新逻辑，`HIT` 什么都不算；
    - 注意 `proxy_cache_key "$sp_asset_cache_uri"` **不受 proxy_pass 影响**，
      改回源路径不会让旧缓存失效，所以你测到的可能是几天前的条目。

    `deploy/nginx.conf` 是这份配置的备份（`nginx/conf/nginx.conf` 不进仓库）。

17. **看门狗绝不能把「读不到」当成「全都没了」**（2026-10-28 连环事故）——
    `_stack-watchdog.ps1` 原来这样写：

    ```powershell
    cmd /c "pm2 jlist > tmp 2>nul"      # 失败静默返回空
    $online = @($r.out -split ',')      # → 空数组
    $missing = <全部 32 个应用>          # 全被判成"缺失"
    pm2 resurrect                        # ← 重启整张进程表
    ```

    `pm2 jlist` 在 pm2 忙时会**间歇性失败**，一次抖动就让看门狗以为「所有应用都丢了」，
    然后 `resurrect` 把全服重启一遍。**实测一次误判中断了 10 局对局**，玩家体感
    「一直在重启」。

    同一天这条链的上游还有一环：`nginx-gateway`（pm2 里托管 nginx 的 wrapper）与
    计划任务 `SP-Nginx-Start` 抢 443，前者崩溃循环 **4321 次**。

    **三条通用规则**（写任何「检测→修复」脚本都适用）：
    - **先区分「真的坏了」和「我读不到」**。读取失败 / 结果为空 / 明显不完整 → 这一轮
      **什么都不做**，只记日志；
    - **`pm2 resurrect` 是高危操作**，只用于「pm2 守护进程整个挂了」（那时所有应用本来就
      都没了）。补缺失应用一律 `pm2 start <eco> --only <name>`；
    - 换托管方（例如 nginx 从 pm2 挪到计划任务）必须**先停旧的再起新的**，只做一半会让
      两者抢同一个端口。

    排查入口：`pm2 jlist` 看 `restart_time`（几百上千次 = 崩溃循环），
    巡检日志 `logs\restart-watch.log`。完整经过见 [MAINTENANCE.md](../MAINTENANCE.md) **§9.12**。
18. **新增 `g.*` / `room.*` 消息类型，必须同时加进 `shared/protocol.js` 的 `C2S` 白名单**（2026-10-28 踩过）——
    `server/net.js` 在把请求交给对局之前先查白名单，缺了就直接回 `ERR.BAD_MSG`（「无效的请求」），
    **请求根本到不了业务逻辑**。复活（`g.revive`）就是这样丢的：客户端按钮、`Match.revive()`、
    `intents.js` 的路由全都在，唯独白名单那一行在上游同步时被抹平了，玩家点了只看到「无效的请求」。
    症状的迷惑之处：玩家说「我没漏怪、血也够」，但这些条件属于业务层的判断，**从来没被读到过**。
    日志里也看不出来 —— `unknown type` 只回给客户端，不写服务端日志。
    验证：`node tools/verify-revive.mjs <节点号> <userToken>`，看回复是 `BAD_MSG`（没修好）
    还是 `WRONG_PHASE / no running match`（已放行到业务层）。详见 [MAINTENANCE.md](../MAINTENANCE.md) **§9.14**。

### 回归测试清单（改相关代码后要跑）

| 测试 | 守住什么 |
|---|---|
| `node test/join-takeover-order.mjs` | `room.join` 必须「同房间 → 接管」在「清理遗留座位」之前 |
| `node test/takeover-full-chain.mjs` | 接管后的完整链路：`net.playerIdPending` 竞态、旧标签页回大厅 |
| `node test/manual-resume-only.mjs` | 全站不得有「不由点击触发」的恢复跳转 |
| `node test/identity-members-exist.mjs` | 所有 `identity.xxx` 调用都必须是 `net.js` 真实存在的成员 |
| `node test/restart-panel-scope.mjs` | 「本局模拟已结束」只对进过那间房的页面显示；返回同盟跳对房间 |

真实链路工具（要连线上节点，会真的建房，用完注意清理）：

| 工具 | 验证什么 |
|---|---|
| `node tools/_verify-join-takeover-live.mjs 1` | 开新标签页回自己房间，房间不被解散 |
| `node tools/_verify-crossdevice-resume.mjs 4 --start` | 换设备恢复：`account.resume` → 重连 → 收到 `room.state` / `m.public` |

> 注意第 2 个工具**必须模拟前端「拿 token 后断开重连」那一步**，否则服务端不会推状态，
> 得到的是假阴性（我第一版就漏了这一步）。
> 这两个工具会在节点上留下房间；`matches=0 sockets=0` 时可重启节点 +
> `hdel sp:nN:lobby:rooms <CODE>` 清掉（见第 11 条）。

## 两个一键脚本（在仓库根目录）| 脚本 | 作用 |
|---|---|
| `apply-patch.bat` | 打补丁 → 同步到 node-1…node-30 → 重启 PM2 |
| `restore-patch.bat` | 还原官方文件 → 重启 PM2 |

## 官方更新时的标准流程

1. **先跑 `node patcher/check-coverage.mjs`**，确认当前没有未覆盖的改动；
2. 双击 **`restore-patch.bat`** —— 恢复官方版本；
3. 按官方方式应用更新包（服务器能正常启动）；
4. 双击 **`apply-patch.bat`** —— 在新版本源码上重新打上补丁并重启；
5. **再跑一次 `node patcher/check-coverage.mjs`**，确认功能都回来了。

> 补丁是**按锚点插入**的，不覆盖整份文件，所以新版本里的其它改动都会保留。
> 如果新版本改动了锚点，`apply-patch.bat` 会在写文件**之前**中止，并打印是哪一条找不到锚点。

## 单独使用（命令行）

```powershell
node patcher\apply.mjs             # 打补丁
node patcher\apply.mjs --check     # 检查是否已全部打好（不改文件）
node patcher\restore.mjs           # 还原
node patcher\restore.mjs --check   # 检查是否已是官方原版
node patcher\check-coverage.mjs    # 补丁完整性
```

## 断点快照（服务器重启 / 意外关闭）

`server/lobby.js` 里还加了快照逻辑：

- 每 10 秒把「房间 + 座位 + 重连 token」写到 `node-N\state\snapshot.json`；
- 正常关机（PM2 stop/restart、SIGTERM）时再写一次；
- 进程重新起来时自动读回：房间码不变、座位不变，玩家浏览器用原来的 token 重连会**回到同一个房间**；
- 开服后 **30 分钟内没有任何真人回来的房间自动作废**（不会把很久以前的空房间一直挂着）；
- 对局**本身**不能续跑（引擎状态在内存里），重连时会提示「服务器重启，上一局模拟已中断，可重新开始」，然后原地重新开局。

关闭方式：节点的环境变量 `SP_SNAPSHOT=0`（默认开启）。

## 对局检查点（Redis 检查点的第一步）

- 每 10 秒把进行中的对局写入 `node-N\state\matches\<房间码>.json`（回合、阶段、玩家资金/棋盘/商店等）；
- 重启后玩家重连时自动把对局挂回去（同一回合/阶段），见 `server/match/checkpoint.js`；
- 对局同时双写到 Redis（`SP_REDIS_URL`，默认 `redis://127.0.0.1:6379/0`），启动时本地文件缺失会用 Redis 的存档补齐；
- 已验证：第 0 回合与第 2 回合恢复、删除本地文件后从 Redis 恢复。

## 环境变量（防护参数）

在 `ecosystem.config.cjs` 每个节点的 `env` 里：

```js
SP_MAX_ROOMS_PER_ADDR: '1',      // 同一 IP 同时存在的房间数（0 = 关闭）
SP_MAX_BOTS_PER_ADDR: '6',       // 同一 IP 跨房间累计的 AI 队友数（0 = 关闭）
SP_IDLE_KICK_MS: '240000',       // 多久没有操作就踢出房间（0 = 关闭）
```

改完需要让 PM2 重新读取环境：`pm2 start ecosystem.config.cjs --update-env`（两个 bat 已经这么做了）。

### 前端 vendor 文件名统一（`client-vendor-v2-paths`，2026-12-02）

**要求：`public/js` 里对 vendor 的导入只能用一套文件名。**

本仓 vendor 有两套名字（`preact.module.js` / `preact.module.v2.js`，`.v2` 是当年为绕开
浏览器缓存改的，**应用入口用 `.v2`**）。合并上游时，上游文件按上游写法导入非 `.v2` 的
文件，页面里就会出现两份 hooks，各有各的 `currentComponent`：

```
TypeError: Cannot read properties of undefined (reading '__H')
```

任何用 `useState`/`useEffect` 的组件一渲染就崩（0.4.1 时是 `ReadyCards`）。

- 涉及文件：`public/js/screens/{deckScroll,diyDeck,protocolDb,themeScreen}.js`、
  `public/js/ui/{readyCards,regulationBoot,regulationLobby,settingsBrowser}.js`、
  `public/js/ui/shop/ShopCanvas.js`
- 所属补丁：`client-vendor-v2-paths`
- 生效方式：**玩家刷新页面**（前端文件）
- 验收：`node tools/check-vendor-singleton.mjs --strict` 必须通过
  （每个 vendor 模块只有一套实例，且导入的文件确实存在）