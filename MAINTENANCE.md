# 卫戍协议 · 运维维护手册（2026-10-26）

> 新会话接手必读。本文件覆盖：整体架构、30 节点、管理后台、数据库、控制台、日常运维、故障排查，
> 以及**更新 GitHub 前的必查清单**（第九章）。
> 配套文档：[AGENTS.md](AGENTS.md)（AI 助手入口 + 硬性规则）、[patcher/README.md](patcher/README.md)（补丁体系）、
> [patcher/REPO-SYNC.md](patcher/REPO-SYNC.md)（仓库与运行目录的同步关系）、
> [PENDING-RESTART.md](PENDING-RESTART.md)（待重启记录）。

---

## 一、整体架构

```
玩家浏览器
   │  HTTPS
   ▼
nginx 1.31.7（D:\Stronghold-Protocol\nginx，443）
   ├── /              → 游戏静态页 + 注入脚本（/mm/client.js、/mm/account-title.js）
   ├── /js/**         → 按 sp_route cookie 路由到 node-1..30（首次访问随机分配）
   ├── /assets/**     → 已改为外部素材服务器（assets.luobomiao.love）
   ├── /mm/**         → matchmaker 127.0.0.1:3090（账号、同步、后台、公告、日志）
   ├── /mm/admin.html → 管理后台（需游戏登录态 + 邮箱验证码）
   └── /ws            → 按 sp_route cookie 转发到 30 个游戏节点之一
                          │
                          ▼
              node-1 … node-30（端口 3001–3030）
              每个节点：房间、对局、WS、持久化
                          ▲
                          │ 注册/负载/分配
                    matchmaker 3090
                          ▲
                          │ 读状态、重启
                    dashboard 3080（运维控制台）
```

### 核心进程（PM2）

| 进程名 | 端口 | 作用 |
|---|---|---|
| `matchmaker` | 3090 | 账号、云端存档、管理后台 API、公告、匹配服务、节点状态聚合 |
| `dashboard` | 3080 | 运维控制台（节点卡片、指标趋势、公告板、建房开关、房间时长） |
| `node-1` … `node-30` | 3001–3030 | 游戏节点：WS、房间、对局、持久化 |

启动方式：`pm2 start ecosystem.config.cjs`；保存：`pm2 save`。

---

## 二、30 个节点

| 项目 | 说明 |
|---|---|
| 数量 | 30，PM2 名 `node-N` |
| 端口 | `3000 + N`（node-1=3001 … node-30=3030） |
| 目录 | `D:\Stronghold-Protocol\node-N`（`node-1` 是基线，其余内容一致） |
| 健康检查 | `GET http://127.0.0.1:300N/healthz` → `{ sockets, sessions, rooms, matches, humans, bots, spectators }` |
| 持久化 | 每个节点用独立 Redis 前缀 `sp:n<N>:` 保存房间/会话/对局检查点，每 10 秒一次；建房（`room.create`）与开局（`startMatch`）时立即 flush 一次，重启后恢复（日志 `[persist] restored N session(s), M room(s)`） |
| 检查点 | 每 10 秒 |
| 单节点容量 | 房间上限与每 IP 限制写在 `server/http/config.js` 的 `LOBBY_OPTION_KEYS` |
| 节点分配 | 三条入口：①新玩家首次访问由 nginx 的 `split_clients $sp_rand_node` 随机分配；②匹配服务按负载选择节点；③之后都靠 `sp_route` cookie 粘住（`sp_node` 供前端读取，pin 时两个 cookie 一起写）。维护期要**同时**限制 ① 和 ②，见「重启窗口期」一节 |
| 重启影响 | 该节点上玩家掉线 1~2 秒自动重连，房间与对局由持久化恢复 |

### 节点常用命令

```powershell
pm2 list                          # 全部进程状态
pm2 logs node-1 --lines 50        # 看某节点日志
pm2 restart node-7 --update-env   # 重启单个节点
pm2 restart node-1; 1..30 | % { pm2 restart "node-$_" }   # 全量（慎用）
curl http://127.0.0.1:3007/healthz
```

### 节点配置项（环境变量）

| 变量 | 作用 |
|---|---|
| `SP_NODE_DIR` | 节点目录（用于识别 node-N） |
| `PORT` | 监听端口 |
| `SP_MAX_BOTS_PER_ADDR` | 单 IP 最多 AI 数 |
| `SP_IDLE_KICK_MS` | **已废弃**（挂机踢人已从代码移除，设置无效） |

### 匹配器配置项（`matchmaker`，在 `ecosystem.config.cjs` 的 `matchmaker.env`）

| 变量 | 作用 |
|---|---|
| `MM_PORT` / `MM_HOST` | 匹配服务监听地址（3090 / 127.0.0.1） |
| `MM_EXPERIMENTAL_NODE` | 5–20 人大厅专用节点，默认 `4`。**这个节点必须在 nginx 的开放列表里**，否则多人大厅开不出来 |
| `MM_DISABLED_NODES` | **通常不设**。哪些节点对外开放统一由 nginx 决定，见下节 |

### 对外开放哪些节点：只改 nginx

**规则：节点开放与否，只由 `nginx/conf/nginx.conf` 决定，不要动 `MM_DISABLED_NODES`。**

理由：能进来的玩家本来就只会落在 nginx 放行的节点上，匹配器即使把新对局分到
别的节点，也没有玩家能到那里。少一处要同步的配置，就少一次「改了 A 忘了 B」。

nginx 里要改的只有三处（都在 `http` 块和 `location /` 里）：

| 位置 | 作用 |
|---|---|
| `split_clients "$request_id" $sp_rand_node { … }` | 新玩家首次访问被随机分到这些节点，权重按数量等分 |
| `map $cookie_sp_route $sp_cookie_open { … }` | cookie 指向的节点是否开放：开放记 `1`，受限记 `0` |
| `location /` 里的四条 `if` | 真正决定落到哪台（见下） |

`tools\_set-open-nodes.mjs` 会**同时**改前两处，两份列表不会不同步 —— 不要手动只改一处。

#### `location /` 的分流规则（2026-10-28 定稿，照这个思路操作）

维护者原话：「虽然玩家可以通过观战代码和房间码进入到这些节点，但是新玩家的登录默认
不往这些已经关闭对外的节点发。」

```
if ($sp_cookie_open = 0) { set $sp_node $sp_rand_node; }   # ① cookie 指向受限节点 → 改派
if ($sp_cookie_open = 1) { set $sp_node $cookie_sp_route; } # ② 只粘「开放」节点的 cookie
if ($arg_room ~ "^[A-Za-z0-9]{4,6}$") { … }                 # ③ 房间码 → 回原节点
if ($sp_room_node) { … }                                    # ③ ?n=
if ($arg_adminWatch = 1) { … }                              # ③ 观战
```

nginx 的 `if` **按书写顺序执行，后面的覆盖前面的**，所以顺序不能改：

| 场景 | 落点 | 结果 |
|---|---|---|
| 新玩家，没有 cookie | `$sp_rand_node` | 随机到开放节点 |
| 老玩家，cookie 指向**开放**节点，打开首页 | cookie 的节点 | 粘住（体验不变） |
| 老玩家，cookie 指向**受限**节点，打开首页 | `$sp_rand_node` | **改派到开放节点**（2026-10-28 新增） |
| cookie 指向受限节点 + `?room=CODE` | cookie 的节点 | **回原节点**，正在玩的对局不受影响 |
| cookie 指向受限节点 + `?n=N` / 观战码 | 指定节点 | **能进受限节点** |
| 已连着受限节点的玩家 | — | 本次请求不走这里，**不断线** |

**踩过的坑（两次，都记下来免得再来一次）**：

1. **2026-10-20 之前**：这里曾是无条件的 `if ($sp_cookie_open = 0) { set $sp_node $sp_rand_node; }`。
   它把「正在旧节点上打对局、只是刷新了页面」的人也一起改派走，
   服务端找不到房间 →「**回不到对局**」。整个改派因此被移除。
2. **2026-10-28 第一次修复没生效**：写成

   ```nginx
   if ($sp_cookie_open = 0) { set $sp_node $sp_rand_node; }
   if ($cookie_sp_route ~ "^([1-9]|[12][0-9]|30)$") { set $sp_node $cookie_sp_route; }   # ← 又改回去了
   ```

   第二条对**任何**合法 cookie 都成立，把刚做的改派覆盖掉。
   正确写法是给「粘住」加条件：`if ($sp_cookie_open = 1) { … }`。

**改完的验证**（必须两个方向都测，只测一个会漏掉上面第 2 个坑）：

```powershell
$env:NODE_TLS_REJECT_UNAUTHORIZED='0'
# A) 受限节点的 cookie + 首页 → 必须被改派（连做 10 次，一次都不该落到受限节点）
1..10 | ForEach-Object {
  (Invoke-WebRequest 'https://127.0.0.1/' -UseBasicParsing -SkipCertificateCheck `
    -Headers @{cookie='sp_route=1'}).Headers['X-SP-Node']
}
# B) 同一个 cookie + ?room= → 必须回到原节点（老玩家回房间）
(Invoke-WebRequest 'https://127.0.0.1/?room=ABCD' -UseBasicParsing -SkipCertificateCheck `
  -Headers @{cookie='sp_route=1'}).Headers['X-SP-Node']
```

**改完必须 `nginx -t` 校验 + 重启生效**。⚠ 以 SYSTEM 身份运行的 nginx **不接受**普通管理员的
`-s reload`（`OpenEvent ... Access is denied`），要用 `node tools\restart-nginx.mjs --apply`
（它会先清干净再经计划任务重启）；**不要**直接在终端 `-s quit`/`-s reload`，
今天就是这么把 worker 越堆越多的。

**为什么受限节点上还有房间是正常的**：`sp_route` 的作用是让浏览器粘住它所属的节点。
节点被摘出开放列表**不代表**上面的人要立刻走 —— 他们的对局还在，重连必须回得去。
摘列表只影响「打开首页」这一步。2026-10-28 看到 node-1 已关闭却仍有 7 间房，
原因就是这些玩家的 cookie 还指向 node-1；新规则生效后他们**这局还能打完**，
但关掉页面重新打开会落到开放节点。

> `MM_DISABLED_NODES` 只在临时需要「不让匹配器往某节点分发」时才用
> （比如该节点磁盘满了），用完记得清空；清空后要 `pm2 delete matchmaker`
> 再 `pm2 start ecosystem.config.cjs --only matchmaker`，因为
> `pm2 restart --update-env` 不会清掉已存在的环境变量。

### 重启窗口期：节点分批维护的标准做法

节点上有人在对局时**不能重启**。要更新服务端代码又不想打断玩家，按这个顺序做：

**第一步：判断哪些节点能重启**

```powershell
foreach ($n in 1..30) {
  $j = Invoke-RestMethod "http://127.0.0.1:$((3000+$n))/healthz" -TimeoutSec 2
  if ($j.rooms -eq 0 -and $j.matches -eq 0 -and $j.humans -eq 0) { "node-$n 空闲" }
}
```

判断标准是 `rooms / matches / humans` **全为 0**，不能只看 `uptimeSec`。
`sockets > 0` 但 `humans = 0` 通常是节点自己到 127.0.0.1 的内部连接，不算玩家。
重启前**再查一次**（两次采样），避免刚好有人进来。

**第二步：重启空闲节点，并把它设为开放**

```powershell
pm2 startOrReload ecosystem.config.cjs --only node-7 --update-env
pm2 save
```

> 必须用 `startOrReload ... --update-env` 才会重读 `ecosystem.config.cjs`；
> 普通 `pm2 restart` 不会重读，环境变量还是旧的。

**第三步：把有玩家的节点从 nginx 的开放列表里摘掉**

只改 `nginx/conf/nginx.conf`（三处，见上一节「对外开放哪些节点：只改 nginx」）：

| 位置 | 改什么 |
|---|---|
| `split_clients $sp_rand_node` | 只保留开放节点，权重按数量等分 |
| `map $cookie_sp_route $sp_cookie_open` | 受限节点记 `0`，开放节点记 `1` |

```powershell
.\nginx\nginx.exe -t -c "$PWD\nginx\conf\nginx.conf" -p "$PWD\nginx"
.\nginx\nginx.exe -s reload -c "$PWD\nginx\conf\nginx.conf" -p "$PWD\nginx"
```

> **不需要改 `MM_DISABLED_NODES`。** 匹配器分到哪台机器，玩家也到不了没开放的节点。

**这些限制拦的是什么、不拦什么**

| 场景 | 受限节点 |
|---|---|
| 新玩家首次访问被 nginx 随机分配进来 | ❌ 不会（`split_clients` 里没有它） |
| 匹配系统把新玩家分进来 | ❌ 不会（`DISABLED_NODES` 排除） |
| 旧 `sp_route` cookie 指向它，**打开首页** | ❌ 会被改派到开放节点（2026-10-28 起） |
| 旧 `sp_route` cookie + **`?room=CODE` 回房间** | ✅ **回原节点**，正在玩的对局不受影响 |
| **房间里已有的玩家继续游玩** | ✅ **完全不受影响** |
| **房间直连**（`?room=CODE`、`n=`、`adminWatch=1`） | ✅ **强制回原节点，绝不切走** |
| 打完后在房间里再开一局 | ✅ 可以 |

**第四步：等对局自然结束后，重复第一步**，把空出来的节点重启、加回开放列表。

**验证是否真的生效**

```powershell
# 匹配器启动日志应打印
Get-Content logs\matchmaker.out-*.log -Tail 5 | Select-String "暂停接收新玩家"

# A) 带受限节点 cookie 打开首页 → 必须被改派（多试几次，一次都不该落到 20）
$env:NODE_TLS_REJECT_UNAUTHORIZED='0'
1..10 | ForEach-Object {
  (Invoke-WebRequest "https://127.0.0.1/" -UseBasicParsing -SkipCertificateCheck `
    -Headers @{ Cookie = "sp_route=20" }).Headers['X-SP-Node']      # 不应出现 20
}

# B) 房间直连必须仍回原节点（老玩家回房间）
(Invoke-WebRequest "https://127.0.0.1/?n=20" -UseBasicParsing -SkipCertificateCheck `
  -Headers @{ Cookie = "sp_route=2" }).Headers['X-SP-Node']          # 必须是 20
```

> 两条都要测。只测 B 会漏掉「改派被下一条 `if` 覆盖」的坑（§9.x `location /` 分流规则）。

**第五步：全部节点更新完**，把 nginx 的 `split_clients` 恢复成 30 个节点各 3.33%、`$sp_cookie_open` 全部记 `1`，
再 `nginx -t` 校验 + **`node tools\restart-nginx.mjs --apply`** 生效。

> ⚠ 不要用 `nginx.exe -s reload`：以 SYSTEM 身份运行的 nginx 不接受普通管理员的信号
> （`OpenEvent ... Access is denied`），而且 reload 会留下不退出旧 worker，越堆越多。

> 当前进度与每次的节点清单记录在仓库根目录 `PENDING-RESTART.md`。

## 多人匹配：整屏、人数/规则范围、以及「无缝进对局」为什么是免费的（2026-11-02）

维护者这一轮的要求（逐条对上了，别改回去）：

1. 大厅点「多人匹配」、以及「同盟模拟」里的「多人匹配」胶囊，**进的是同一块整屏**；
2. 那块屏**下方要有参考版那样的设置项**（人数 / 规则 / 匹配说明）；
3. 多人匹配屏的**难度按钮要和独立模拟一样大**；
4. 房间设置里**不要**「匹配队友」开关；
5. 匹配成功要**弹窗确认**（超时自动取消），确认后**直接进对局**；
6. 对局结束后玩家**仍在房间里**。

### 3 是最容易改坏的一条

两屏用的是**同一个** `DifficultyCard`、**同一个** `.proto-list` 容器，所以尺寸天然一致。
CSS 里**故意没有**任何 `.proto--match` 的尺寸规则 —— 多人匹配屏只多了一个
`.proto-foot--match`，它干的事是「小屏上把提示行藏起来，把高度让给难度卡」。
以后谁想让卡片「稍微小一点」，先想想这条。

### 5 和 6 不需要新代码，靠既有的「人满即开」

`Lobby` 的扫描里有一条：匹配中的房间一旦 `freeSeat() < 0` 且真人 ≥ 2，就走
`forceStartMatchmaking()`，而它会**把真人全部标成 ready 再 `startMatch()`** ——
也就是说「凑满 → 开局」之间没有「等房主点开始」这一步。所以「确认后直接进对局」
只需要让确认过的玩家进同一间房；房间一满，对局自己就开始了。

对局结束后房间照旧存在（`startMatch` 不清房间），玩家仍在房间里 —— 这是既有行为，不用做。

### 2 的语义坑：`!!room.experimental` 不能当「改过规则」

4 人房也会带一个 `experimental` 对象（`playerCapacity: 4` 恒在）。按
`!!room.experimental` 判断「实验房」，会让**所有普通房**都被算成改过规则，
于是 `rules: 'standard'` 永远匹配不到人。必须用 `shared/experimental.js` 的
`experimentalRuleChanged()`：它忽略 `playerCapacity`，只看真正动过的规则。
`test/match/quick-match.test.js` 里「规则默认只找标准房」那条就是守这个的。

### 自己开多人房要用 `experimentalOptions()` 规范化

`isExperimental()` 要求**至少两个键**（`EXPERIMENTAL_DEFAULTS` 那两个布尔项恒在）。
只给 `{ playerCapacity: 8 }` 会被 `create()` 拒掉，房间根本建不出来。
正确写法：`experimentalOptions({ ...EXPERIMENTAL_DEFAULTS, playerCapacity })`。

### 还没做完的：跨节点配对

`quickMatch` **仍然只在本节点匹配**。matchmaker 里那套票据队列（`/api/join` →
`/api/state` → `queued` / `confirm` / `matched` 三态 → 30 秒确认 → host 建房上报房间码）
已经按其要求改好（规则分池 + 确认入场），但**前端还没接**。
接上以后才是真正的跨节点匹配；在那之前，两个人不在同一节点仍然配不到一起，
只能靠「公开同盟」手动进同一间房。

---

### 房间只在节点内：公开同盟 / 多人匹配的跨节点边界（2026-11-02）

**每个节点的 `Lobby` 是独立的。** 30 个进程各有自己的 `this.rooms`，房间码只在**本节点**有效。
这一条决定了三个功能的实际行为，排障时必须先想到：

| 能力 | 范围 | 怎么跨过去 |
|---|---|---|
| `room.join` / `room.spectate`（按房间码） | **仅本节点** | `?n=<节点>&room=<码>` 或 `/mm/api/find-room` 查到节点再跳 |
| 公开同盟列表（`room.list`） | 本节点内存 | 叠加匹配服务 `/mm/api/rooms/open`（Redis 汇总，带 `node`） |
| 多人匹配（`room.quickMatch`） | **仅本节点** | **不跨节点**：只配本节点上正在等人的房 |

**多人匹配为什么不跨节点**：参考版那套是 `server/matchmaking.js`（641 行）+ `server/cluster/lobby.js`
的共享队列，本服没有移植。真要跨节点配对，得先有共享队列（谁和谁配、配到哪台机器上开局），
不是加一个按钮能解决的。目前两个人在**不同节点**上点「多人匹配」不会配到一起 ——
要么等以后接共享队列，要么用「公开同盟」手动进同一间房。

**公开同盟的跨节点怎么走的**（四段，缺一段都会退化成「只看得见本节点」）：

1. `server/persist/lobbyState.js` 把 `listed` / `matchmaking` 写进 Redis 房间文档。
   **这两个字段是为跨节点加的** —— 不写，匹配服务读到房间也不知道哪间是公开的。
   为 false 时整条省掉，默认房间的存档与以前逐字节一致。
2. 匹配服务 `GET /api/rooms/open`：按节点 `HGETALL sp:n<node>:lobby:rooms`，筛「公开 + 没开局 + 有空位」，
   每条带 `node`，缓存 3 秒。筛选规则在 `matchmaker/openRooms.cjs`（纯函数，10 条单测）。
3. 客户端 `RoomListDialog` 并发问 `room.list`（本节点，快）与 `/mm/api/rooms/open`（跨节点），
   按房间码去重、本节点优先；跨节点的行显示节点号。
4. 点「加入同盟」：本节点直接发 `room.join`；别的节点用 `?n=<node>&room=<code>` 换页，
   落地后由既有 `?room=` 深链自动加入。

**排查「看不到别人的公开房」按这个顺序**：

```powershell
# 1) 匹配服务汇总到几条（rooms 为空 = 真的没人挂，不是 bug）
$open = Invoke-RestMethod http://127.0.0.1:3090/api/rooms/open
"$($open.rooms.Count) 间"
$open.rooms | Format-Table code, node, host, humans, filled, capacity, difficulty, matchmaking

# 2) 某间房在哪个节点（同时验证 find-room 的 Redis 回退有没有生效）
$r = Invoke-RestMethod 'http://127.0.0.1:3090/api/find-room?code=ABCD'
"code=$($r.code) node=$($r.node) started=$($r.started) humans=$($r.humans)"
```

判断「这间房为什么不在列表里」：
`node` 为 `null` → 房间不存在（或已解散）；`started=true` → 已开局；`full=true` → 满员；
`node` 有值但 `/api/rooms/open` 里没有它 → **那台节点还没重启过**（没写 `listed` 字段）。

**⚠ 没重启过的节点仍然只写旧字段**：`lobbyState.js` 是服务端代码，改动要重启节点才生效。
所以「公开同盟跨节点」是**分批生效**的 —— 已重启的节点挂出来的房能被别的节点看见，
没重启的不能。这跟其它服务端改动一样，按上面的「重启窗口期」流程走。
#### ⚠ 「哪些节点已更新」不能只看 `lobby.js`（2026-10-27 踩过）

`tools\_restart-when-idle.ps1` 判断「进程是否跑着新代码」用的是
**`node-N/server/lobby.js` 的 mtime**。这只在改动正好落在 `lobby.js` 时成立。

那天改的是 `server/sim/content/bands/meta.js`（鸭爵补抽），结果脚本报
「已载入新代码: 30 / 30」，**实际 30 个节点全是旧的**（进程 15:36 启动，
`meta.js` 16:30 才改）。差点据此以为不用重启。

**正确做法：拿本次真正改过的文件的 mtime 去比**，而不是固定某一个文件：

```powershell
# 改成你这次动过的那个文件
$mt = (Get-Item 'repo-sync\server\sim\content\bands\meta.js').LastWriteTime
$now = Get-Date
foreach ($n in 1..30) {
  $h = Invoke-RestMethod "http://127.0.0.1:$((3000+$n))/healthz" -TimeoutSec 3
  $started = $now.AddSeconds(-[double]$h.uptimeSec)
  if ($started -lt $mt) { "node-$n 还没加载新代码  matches=$($h.matches)" }
}
```

更稳的做法是直接比 **`server/` 目录下最新的 mtime**（`_restart-stale.ps1` 就是这么做）：

```powershell
$mt = (Get-ChildItem node-1\server -Recurse -File -Include *.js | Measure-Object LastWriteTime -Maximum).Maximum
```

#### ⚠ 重启后必须同步改开放列表，否则新玩家仍然会进旧代码节点

`matches = 0` 只说明「这个节点现在可以安全重启」，不代表它「已经更新」。
重启完要把**还没重启的节点从 nginx 开放列表里摘掉**，否则 `split_clients`
仍会把新玩家随机分到那些跑着旧代码的节点上，表现为「改了但玩家没看到效果」。

| 状态 | nginx `split_clients` | `$sp_cookie_open` |
|---|---|---|
| 已重启、跑新代码 | 保留 | `1` |
| 有对局、还没重启 | **移除** | `0` |

**正在对局的玩家不受影响**：`sp_route` cookie 对开放列表是无关的，
带房间上下文的请求（`?room=` / `n=` / `adminWatch=1`）也强制回原节点。
受限只影响「新来的玩家首次落点」。

工具：`tools\_set-open-nodes.ps1`（只改 nginx，自动校验百分比合计 = 100%），
改完 `nginx -t` + `-s reload`。

#### ⚠ 改 nginx.conf 的编码陷阱：加 BOM 会让 nginx 直接起不来（2026-10-27 踩过）

`tools\_set-open-nodes.ps1` 用 `Set-Content -Encoding UTF8` 写文件 —— 在 **Windows PowerShell 5.1**
下这个参数会**加 BOM**，nginx 把第一行读成 `\ufeffworker_processes`，报：

```
nginx: [emerg] unknown directive "﻿worker_processes" ... :1
```

同时它读原文件的编码也不稳，实测把中文注释读成乱码（`鍏朵綰`）再写回去。

**服务当时没断**，因为 nginx 跑的是内存里的旧配置 —— **但下次 reload 一定炸**。这是最危险的那种坏：
文件坏了、服务看着好、直到下次重启。

**正确做法：用 `tools\_set-open-nodes.mjs`**（Node 读写，天然 UTF-8 无 BOM，写前校验、写后 `nginx -t`、
失败自动还原）：

```powershell
node tools\_set-open-nodes.mjs 2,4,7,12,13,14,16,18,20,21,24,25,27,30
```

它输出的最后两行必须是这样：

```
BOM: 无 ✓   中文完好: ✓
nginx 已 reload
```

（`tools\_set-open-nodes.ps1` 保留作参考，但在 PowerShell 5.1 下不要用。）

**任何脚本改完 nginx.conf 后都检查这三个**：

```powershell
$b = [System.IO.File]::ReadAllBytes('nginx\conf\nginx.conf')
"BOM: $(if($b[0] -eq 0xEF){'有 ✗'}else{'无 ✓'})"
(Get-Content nginx\conf\nginx.conf -TotalCount 1)      # 中文不能是乱码
.\nginx\nginx.exe -p "$PWD\nginx" -c conf/nginx.conf -t # 必须 successful
```

**改前一定要备份**（`_set-open-nodes.mjs` 失败会自己还原，手工改的时候就得靠自己）：

```powershell
Copy-Item nginx\conf\nginx.conf "nginx\conf\nginx.conf.bak-$(Get-Date -Format 'MMdd-HHmmss')"
```

#### 🔍 玩家说「素材/地图没加载出来」怎么查（2026-10-27 新增）

`/assets/` 由 nginx **直接读磁盘**（`root shared/`），**不经过游戏节点** —— 所以
「某个节点重启过」和「地图加载不出来」没有因果关系，别往那个方向查。

以前这两个 location 都是 `access_log off`，资源请求完全不进日志，**根本无从判断**
是哪个文件失败。2026-10-27 起新增独立日志：

```
nginx/logs/assets.log
```

格式（**304 已被过滤掉**，只留真实传输和失败）：

```
2026-10-27T17:09:58+08:00 200 6544564B 0.000s src=-    uri=/assets/local/scene/act2autochess_m01/scene.bin
2026-10-27T17:09:58+08:00 404 0B       0.086s src=MISS uri=/assets/xxx.png
```

| 字段 | 含义 |
|---|---|
| `src=` 空 | 直接读本地磁盘（正常，最快） |
| `src=MISS` | 本地没有，回源取到并缓存（正常，略慢） |
| `src=HIT` | 命中 nginx 缓存（正常） |
| `status 4xx/5xx` | **失败**，重点看 |

**常用查法**：

```powershell
# 只看失败的
Get-Content nginx\logs\assets.log | Select-String ' (4\d\d|5\d\d) '

# 只看地图/场景资源
Get-Content nginx\logs\assets.log | Select-String 'local/scene'

# 看最慢的资源
Get-Content nginx\logs\assets.log | ForEach-Object { if ($_ -match ' (\d+\.\d+)s ') { [pscustomobject]@{ t=[double]$matches[1]; l=$_ } } } |
  Sort-Object t -Descending | Select-Object -First 20 -ExpandProperty l
```

⚠ **这是临时排查工具，高峰期约 300–400 MB/天**（一个玩家进一局要拉几百个素材，
其中 `assets/local`（场景）占约 70%）。排查完记得关掉：

```powershell
# 改成 access_log off;（两处：location /assets/ 和 location @assets_origin）
```

也可以随时清空：`Clear-Content nginx\logs\assets.log`

#### 🚫 nginx 也绝不能挂在你的进程/会话上（2026-10-27 维护者要求）

> 维护者原话：「确保你要是操作 Nginx 不会让他的进程挂载在你的进程上」

**nginx 和 pm2 是同一个道理**：进程的父进程链如果挂在某个交互式会话（终端 / AI 助手 / 桌面 shell）下，
那个应用一重启，nginx 就可能被一起带走 —— 全站立刻 502。

**实测发现的历史问题**（2026-10-27）：

```
pid=16740  session=2   master（10-25 14:59 启动）  ⚠ 不在 Session 0
pid=9024   session=2   worker（10-27 04:05 启动）  ⚠ 不在 Session 0
... 全部 8 个进程 session 都是 2（桌面会话）
```

对比 pm2（由 `SP-PM2-Resurrect` 以 SYSTEM 启动）：`SessionId = 0` ✓。

说明 nginx 当初**是从交互式会话启动的**，不是计划任务。虽然父进程已退出（暂时还活着），
但这属于随时可能出事的定时炸弹。

**正确做法**：

| 操作 | 必须这样做 |
|---|---|
| 启动 nginx | `schtasks /Run /TN "SP-Nginx-Start"`（SYSTEM + ServiceAccount） |
| 重启 nginx | `node tools/restart-nginx.mjs --apply`（内部也走计划任务） |
| **禁止** | 在终端 / AI 助手 shell 里直接 `nginx.exe` 或 `Start-Process nginx.exe` |

`tools/restart-nginx.mjs` 做的事（**2026-10-27 重写，顺序不能改**）：
1. 列出所有 nginx 进程及其 `SessionId`，标出不在 Session 0 的、标出超出 `worker_processes+1` 的残留
2. 统计当前对局数（提醒会影响多少玩家）
3. `-s quit` 优雅停止（给正在传输的请求收尾的机会）
4. **确认进程归零；没退的强制 `Kill()`** —— 不归零就中止，**绝不带着残留去启动**
5. **确认 443 已释放**
6. 用 `schtasks /Run /TN "SP-Nginx-Start"` 启动 → 新进程必然在 Session 0
7. 校验：进程数 ≤ 3、全部 `session=0`、HTTPS 200、**素材加载速度**

#### ✅ 2026-10-29 实测：正常重启是「零中断」的

这次是维护者自己在控制台点的重启（改了 `client.js?v=`，不重启不生效）。我做了一次
**每 3 秒探测一次**的监控，结果值得记下来当作「正常长什么样」的基线：

```
20:51:26  进程=3  HTTP=200  版本=20261026-107     ← 重启前
20:51:29  进程=5  HTTP=200  版本=20261029-1       ← 新 worker 起好，版本切换
```

**全程没有一次 HTTP 失败。**

关键就在于新旧 worker 的重叠：新 worker 起来（3→5）→ 旧 worker 退场（5→3）。
中间那 5 个进程是**正常现象**，不是残留；配合 `worker_shutdown_timeout 5m`（§9.17），
旧 worker 会在 5 分钟内自己退干净。

**玩家侧的真实影响**（对照表）：

| 指标 | 重启前 | 重启后 | 说明 |
|---|---|---|---|
| 对局 | 24 场 | **26 场** | 一场没断，期间还在涨 |
| 在线 | 77 人 | **85 人** | 同上 |
| 节点 | 30/30 | 30/30 | 节点进程完全没被碰 |

所以「重启 nginx 会中断 5–20 秒」这个说法**偏保守** —— 那是 `restart-nginx.mjs`
（先 quit 再 start，中间真有一段空窗）的情形；控制台/维护者手动重启走的是
新旧 worker 重叠的路子，玩家基本无感。

**判断重启是否真的成功，看这两条**：

```powershell
# 1) 版本号变了（改了 sub_filter 里的 ?v= 就必须确认这条）
(Invoke-WebRequest 'https://<站点>/' -UseBasicParsing).Content -match 'client\.js\?v=(\d+-\d+)'

# 2) 进程数回到 3（5 个是正在重叠，5 分钟后还是 5 个才叫残留）
(Get-Process nginx).Count
```

#### ⚠ 2026-10-27 第二次事故：`quit` 清不掉卡住的 worker

维护者要求「现在就重启」，`restart-nginx.mjs --apply` 跑完的结果却是**进程从 14 变成 17、HTTPS 一度 FAIL**。

两个原因，都是这次重写修掉的：

| 坑 | 现象 | 现在怎么做 |
|---|---|---|
| `nginx -s quit` **只让 master 退出**，卡住的 worker 不响应 | 16 个进程只退了 1 个 | 等 10 秒仍不归零 → **强制 `Kill()`**，归零才继续 |
| `_start-nginx.ps1` 开头有「已经在跑就直接退出」的保护 | 看到残留进程 → 什么都不做 → 旧 worker + 新进程混在一起 | 先保证归零、443 释放，**再**触发计划任务 |

还有一条容易忽略的：**`schtasks /Run` 会继承触发者的会话**。若在 nginx 仍在运行时触发，
新任务可能落在桌面会话。所以「先杀干净再启动」同时也是保证 `Session 0` 的前提。

清理后的正常状态（实测）：

```
pid=8744   session=0   ← master，父进程已退出，由内核接管
pid=26956  session=0   ← worker
pid=28708  session=0   ← worker
素材 6.4 MB scene.bin：60–81 秒 → 0.245 秒
```

#### ⚠ 2026-11-06：`--apply` 报「HTTPS 首页 FAIL」，其实站点是好的

跑完 `restart-nginx.mjs --apply` 后输出里出现 **进程数 ✓ / 全部 Session 0 ✓ / HTTPS 首页 FAIL**，
看着像重启失败。实测：**站点正常**（首页 200、素材 0.16 秒），FAIL 是**校验收样时机的假象**：

| 时间 | 事件 |
|---|---|
| 16:16:4x | 脚本 quit → 强杀卡住的 worker，玩家 WS 断开（浏览器自动重连，对局不丢） |
| 16:18:33 | `SP-Nginx-Start` 起了一套新 master |
| 16:19:02 | 常驻的 `SP-Nginx-AutoBan` 触发 `SP-Nginx-Reload`，又 reload 了一次 |

脚本 25 秒内的**单次**取样正好落在两次替换之间 → 那一刻 HTTP 还没通 → 记 FAIL；它打印的 pid
随后也被 reload 换掉了。等进程集合稳定后是 **master + 4 worker = 5 个**，多出来的旧 worker
在 WebSocket 连接排空后自行退出（实测约 2 分钟后消失）。

已改（同一次提交）：等待条件改为「**连续两次采样进程集合一致 且 HTTPS 返回 200**」（上限 90 秒，
再兜底轮询 30 秒）；进程数校验允许 **+1** 个「reload 后仍在排空的旧 worker」。

> 结论：看到这类 FAIL **先手工 `curl -k https://127.0.0.1/` 确认一次**，不要急着重启第二遍 ——
> 二次重启会把刚连回来的玩家再踢一次。

**判断「有没有挂在你的进程下」的方法**（维护者最关心这一点）：

```powershell
# 1) nginx 的父进程链里【不能】出现当前 shell
Get-CimInstance Win32_Process -Filter "Name='nginx.exe'" |
  ForEach-Object { "$($_.ProcessId) session=$($_.SessionId) 父=$($_.ParentProcessId)" }
"我的 shell = $PID"
# 正常情况下 master 的父进程「已退出」—— 它是孤儿进程，由内核接管
```

父进程断链 + 全部 `session=0` 才算达标。**只有父进程断链、但 session 还是 2，不算达标**
（2026-10-27 中间态就是这样：不会因会话退出而死，但仍挂在桌面会话里）。

**随时自查**：

```powershell
Get-CimInstance Win32_Process -Filter "Name='nginx.exe'" |
  Sort-Object CreationDate |
  Select-Object ProcessId, SessionId, CreationDate
# SessionId 必须全是 0，进程数必须是 3
```

**为什么用计划任务就能保证 Session 0**：
`SP-Nginx-Start` 的 Principal 是 `SYSTEM` + `LogonType: ServiceAccount`，任务由任务计划程序
（svchost）拉起，父进程是系统服务，与任何登录会话无关 —— 它 fork 出来的 nginx 必然在 Session 0。

**还有一个陷阱**：`deploy/_start-nginx.ps1` 老版本用 `cmd /c start "" /b nginx.exe` 启动，
这会**继承调用者的会话**。由计划任务调用时没问题（继承 SYSTEM 的 Session 0），
但**在桌面终端里直接运行这个脚本，nginx 就会挂到你的会话上** —— 2026-10-27 发现的
8 个 Session 2 进程就是这么来的。现在脚本已改为用 `ProcessStartInfo` 启动并会在日志里
警告「nginx is NOT in session 0」。**永远通过 `schtasks /Run` 或 `tools/restart-nginx.mjs` 启动。**

#### 这一轮的标准流程（照做即可）

```powershell
# 1) 找出空闲节点（matches=0）
& tools\_restart-when-idle.ps1

# 2) 重启（它自己会再复查一次 matches）
& tools\_restart-when-idle.ps1 -Apply

# 3) 重建开放列表（只改 nginx）
node tools\_set-open-nodes.mjs <已重启的节点号，逗号分隔>
```

> ⚠ 第 1、2 步的脚本按 **`lobby.js`** 的 mtime 判断「是否已更新」。
> **如果你这次改的不是 `lobby.js`（比如 `meta.js`、`match.js`），它会误报「30 个都已载入新代码」
> 然后什么都不做。** 这种情况要自己按上面「不能只看 `lobby.js`」那节的办法列出待重启节点，
> 再用 `pm2 startOrReload ecosystem.config.cjs --only node-a,node-b --update-env` 手动重启。

> `_set-open-nodes.mjs` 要传**已重启的节点号**（不是全部节点）。传错会把没更新的节点也开放出去。

`_set-open-nodes.ps1` **不需要传参数**：它自己计算 `node-1/server` + `node-1/shared`
下最新的文件 mtime，凡是「进程启动时间晚于它」的节点算已更新 → 开放，其余关闭。
所以**必须先重启、再跑它**，顺序反了会把所有节点都关掉（脚本检测到空列表会拒绝写入并退出，
不会把站点搞挂）。

> 它只改 `split_clients` 与 `$sp_cookie_open`，不动 `MM_DISABLED_NODES`（见「对外开放哪些节点」一节）。
> 写完会跑 `nginx -t`：**通过才 reload**；不通过则把配置还原成写之前的样子并退出
> （脚本自己备份/回滚，失败不会留下坏配置，也不会中途 reload 出错）。


---

## 实验性规则与「战斗 2 倍速」：全部开关的语义、数据形状与坑（2026-11-02）

这一节把房间里那些**实验性开关**和战斗中的**2 倍速投票**一次讲清。它们分布在
`shared/experimental.js`、`shared/playerCapacity.js`、`shared/poolPlan.js`、
`server/match/match/speedVote.js`，界面在 `public/js/screens/room.js`（房间设置里的
「实验性功能」弹窗）与 `public/js/ui/hud.js`（对局内的 2 倍速开关）。

### 1. 房间实验性开关全表

界面上的按钮文案就是下面「界面文案」那一列，改文案时两边一起改。
生效条件那一列是**硬约束**：不满足时前端根本不显示这个开关，服务端也会把它归一化掉。

| 键 | 界面文案 | 悬停提示 | 生效条件 | 语义 |
|---|---|---|---|---|
| `revivalEnabled` | 队友复活 | 没漏怪的队友可用 10 点生命救回队友 | 任何人数 | 队友被击倒后可以花 10 点生命救回 |
| `disableSharedPool` | 独立卡池 | 每名博士使用自己的卡池，不与他人共享 | 任何人数；**有 `poolPlan` 时被顶掉** | 每人一个独立卡池 |
| `playerCapacity` | 每队人数上限 | — | — | 见下节「人数」 |
| `disableDuckLord` | 禁用鸭爵策略 | 多人大厅里不出现鸭爵策略 | **仅 >4 人** | 多人大厅的盟约池里去掉鸭爵 |
| `allowRepeat` | 允许重复选择策略 | 允许同一队伍中重复出现同一种策略 | **仅 >4 人** | 同一队伍可重复选同一种策略 |
| `stackDuckLord` | 鸭爵策略可叠加 | 多名队友同时选择鸭爵策略时，各自替换一部分敌人 | **仅 >4 人且开了 `allowRepeat`** | 多个鸭爵各自替换一部分敌人 |
| `disableLayerCap` | 禁用层数上限 | 盟约层数不再停在 999，可以一直叠加（上限 1e9） | 任何人数 | `BOND_LAYER_CAP` 999 → `BOND_LAYER_SAFE_MAX` 1e9 |
| `disableHitLimit` | 禁用单次伤害上限 | 对敌方领袖的单次 30 万以上伤害不再被取消 | 任何人数 | 取消 `BOSS_HIT_LIMIT`（300000）的单次伤害作废规则 |
| `enemyHpMul` | 敌人生命 | — | 任何人数 | ×1 / 1.25 / 1.5 / 2 / 3 / 5，省略即 ×1 |
| `enemyAtkMul` | 敌人攻击 | — | 任何人数 | 同上 |
| `poolPlan` | 卡池编组 | — | 任何人数 | 每个座位一个卡池号，长度必须等于容量；**取代** `disableSharedPool` |

相关常量（`shared/constants.js`）：`BOND_LAYER_CAP = 999`、`BOND_LAYER_SAFE_MAX = 1e9`、
`BOSS_HIT_LIMIT = 300000`、`SPEED_VOTE_MULT = 2`。

> 「限伤」的官方规则是**单次伤害达到 30 万（含）时整次作废、伤害归零**，不是削到 30 万。
> 只对最终攻势 / 隐秘核心里的敌方领袖生效，普通回合、联防、训练模式以及部件、护卫、
> 无人机都不受影响；判的是算完防御与抗性之后实际打到身上的伤害。`disableHitLimit`
> 打开后这条规则整条失效。2026-10-30 的公告里解释过一次，玩家问得最多的是这条。

### 2. 人数（`playerCapacity`）：4~20 的**任意整数**，不是只有 5 档

```js
// shared/playerCapacity.js
export const PLAYER_CAPACITIES = Object.freeze([MAX_SEATS, 8, 12, 16, 20]); // 只是「预设档」
export const isPlayerCapacity = (v) => Number.isInteger(v) && v >= 4 && v <= 20; // 真正的校验
```

- 房间设置里那个人数菜单是 **4、5、6 … 20 共 17 档**（`room.js` 里 `length: 17, i + 4`），
  不是 `PLAYER_CAPACITIES` 那 5 个值。
- `PLAYER_CAPACITIES` 只用在**多人匹配的默认档位**（`MULTI_SEAT_DEFAULT` = 第一个大于 4 的值 = 8）
  之类的地方。写新功能时别拿它当「合法值全集」。
- 4 人房**不写** `playerCapacity`（普通房的形状保持不变），所以 `playerCapacity` 存在 ⟺ 扩容房。

### 3. 数据形状：永远用 `experimentalOptions()` 生成，别手写对象

`EXPERIMENTAL_DEFAULTS = { revivalEnabled: false, disableSharedPool: false }` —— 这两个键
**永远在、永远是 boolean**。`isExperimental()` 还要求**至少 2 个键**（就是这两个默认值），
所以 `{}` 或 `{ playerCapacity: 8 }` 都会被判为非法。

```js
// 对
import { experimentalOptions, EXPERIMENTAL_DEFAULTS } from '../../shared/experimental.js';
const exp = experimentalOptions({ ...EXPERIMENTAL_DEFAULTS, playerCapacity: 8 });
// 错：isExperimental 只看到 1 个键 → 抛 TypeError 'invalid experimental options'
const bad = { revivalEnabled: false, playerCapacity: 8 };
```

`experimentalOptions()` 会做这些归一化（**这些是「为什么房间文档里没有某个键」的标准答案**）：

| 情况 | 结果 |
|---|---|
| 容量 = 4 | 不写 `playerCapacity` |
| 容量 ≤ 4 | `disableDuckLord` / `allowRepeat` / `stackDuckLord` 全部不写 |
| 容量 > 4 | `allowRepeat` **总是写**（false 也写），好让前端区分「支持但关着」和「老节点没这功能」 |
| `stackDuckLord` 但没开 `allowRepeat` | 不写（去重时一队最多一个鸭爵，叠加无从谈起） |
| 有 `poolPlan` | `disableSharedPool` 强制为 false（编组已经说清谁跟谁共享） |
| 倍率 = 1 | 不写该倍率键 |

### 4. 三个语义坑（都实际踩过）

**坑 1：`!!room.experimental` 不能当「改过规则」。**
每个扩容房都带 `playerCapacity`，所以 `!!experimental` 恒为真。判断「规则是否被改过」
要用 `experimentalRuleChanged(value)`（`shared/experimental.js:106`），它跳过 `playerCapacity`。
多人匹配的 `rules` 范围（标准 / 实验性）就靠它区分，写成 `!!room.experimental` 会让
**所有扩容房都被当成实验性房**，标准局的匹配范围直接错掉。

**坑 2：比较两个房间的规则用 `sameExperimental`，不要手写 `===` 或 JSON 对比。**
`sameExperimental` 把「键不存在」和「值为 false」视为相同，并归一化倍率（`undefined` ≡ `1`）。
手写比较会把 `{...}` 和 `{...}` 判成不同，导致同一套规则被拆成两个匹配池。

**坑 3：`experimentalKey()` 是匹配队列的分池键。**
顺序无关、`poolPlan` 会规范化（同一套布局不论编号得同一个串）。改它的拼接方式等于
**把线上所有正在排队的票据作废**（他们拿着旧键，跟新键对不上），改之前想清楚。

### 5. 战斗 2 倍速（`g.speedVote`）：常设投票，不是房间开关

这是**对局内**的功能，跟上面的房间开关无关，也**不是官方规则**（代码里标了 `[ASSUMED]`，
移植自另一 fork 的 2026-11-01 规则）。

| 项目 | 规则 |
|---|---|
| 本质 | 每个在座真人持有的**常设投票**（`g.speedVote { agree }`），随时可改 |
| 谁有票 | 在座**真人**；观战席与 AI 席位没有；被淘汰的真人**保留** |
| 分母 `voters` | 当前**在线且未离开**的真人，每次读取重算 |
| 通过线 `need` | `rerollNeed(voters)` = `ceil(0.75 × voters)`，与「重刷本局」同一道 3/4 门槛 |
| 单人 | 一个真人自己一票就通过 |
| 掉线的人 | **不算也不挡**；他回来后重新计入 |
| 何时生效 | **只在开战那一刻**（`_applySpeedVote` 在构建战场之前跑，写入 `m.gameSpeed`） |
| 正在打的仗 | **绝不中途变速**，一场仗全程同一个速度 |
| 票数掉回线下 | 下一场回到基础速度 |
| 缩放范围 | **只缩放时钟**：游戏秒、tick、所有结果都不变；`data` 里的时限与 `combatTimeScale` 不受影响 |
| 持久化 | **全是一次性的**：从存档恢复会丢掉所有投票并回到基础速度（`snapshot.js` 的 `MATCH_FIELDS`） |
| 频率限制 | 每人每次改动间隔 300 ms（`ERR.RATE`） |
| 上限 | `MAX_GAME_SPEED = 200`（`server/match/fields.js`） |

数值例子：官方战斗本身是 2×，`SPEED_VOTE_MULT` 再乘 2 → **默认 4 游戏秒 / 真实秒**。

客户端看到的是 `m.public.speedVote = { agreed, voters, need, next, on, speed }`（`views.js:97`），
HUD 上的文案按状态是「2 倍速」/「下一场起 2 倍速」/「本场 2 倍速」（`hud.js:474`）。

**为什么要那条提示条**：以前别人发起 2 倍速投票，其他人**完全没有任何感觉** —— 开关只在自己那边
变了个样子，谁也不去点，就永远过不了 3/4。所以第一票投进来时会广播一条 ticker
（`speedVote.js:38-48`），说明是谁发起的、现在几票、还差几票。

### 6. 排查清单

| 现象 | 先查什么 |
|---|---|
| 房间设置里看不到某个开关 | 生效条件：`disableDuckLord`/`allowRepeat` 要 >4 人；`stackDuckLord` 还要开 `allowRepeat` |
| 「独立卡池」灰着点不动 | 有手动卡池编组（`poolPlan`）时它会被禁用并提示「已由手动编组决定」 |
| 建扩容房报 `BAD_MSG` | `experimentalOptions` 抛了 `TypeError`：检查是不是手写了对象、键数是否 ≥2 |
| 标准局被匹配到实验性局（或反之） | 是不是用 `!!room.experimental` 判断「改过规则」，应换成 `experimentalRuleChanged` |
| 2 倍速投票点了没反应 | 观战席 / AI 席位没有票；被淘汰的真人仍有票。看 `m.public.speedVote.agreed` 有没有涨 |
| 2 倍速通过了但这一场没变快 | 正常：只对**下一场开战**生效，正在打的仗不变速 |
| 恢复存档后 2 倍速没了 | 正常：投票是瞬态的，恢复即回基础速度 |

## 三、管理后台

**入口**：大厅「公告」左侧的「管理后台」按钮（仅管理员可见），或直接访问 `https://stronghold.luobomiao.love/mm/admin.html`。

**登录流程**

```
1. 必须先在游戏里登录管理员账号（Cookie sp_sid 有效）
2. 打开后台 → 显示当前账号
3. 点「获取验证码」→ 发到该账号绑定邮箱（10 分钟有效）
4. 输入 6 位码 → 「进入后台」
5. 后台会话绑定 sp_sid，刷新/换浏览器需重新验证
```

**权限等级**

| 角色 | 等级 | 能力 |
|---|---|---|
| `player` | 0 | 无后台权限 |
| `admin` | 2 | 查看账号、封禁/解封、重置密码、改昵称、看详情、看审计（只读） |
| `owner` | 3 | 全部权限：改权限、删除/恢复账号、节点状态与重启、服务器设置、数据占用、审计导出 |

规则：只能操作**严格低于**自己的账号；不能把自己的等级授出。

**页签与功能**

| 页签 | 功能 |
|---|---|
| 玩家账号 | 搜索（邮箱/昵称/代码）、封禁、改名、重置密码、删除、详情 |
| 已删除账号 | 软删除列表，owner 可恢复 |
| 审计日志 | 搜索、动作筛选、导出 CSV（最多 500 条） |
| 节点状态 | 30 节点在线/人数/对局、AI 队友总数、指标趋势图、单节点重启 |
| 数据占用 | 账号云端数据大小排行（Top 20） |
| 服务器设置 | 公告板、创建房间开关（含独立模拟）、房间解散时长、建房状态提示 |

**账号详情**包含：注册时间、最后登录、云端域数量与大小、活跃会话数、最近 10 条审计。

---

## 四、数据库（MySQL 8）

库名 `stronghold`。应用账号 `sp_app`（非 root，仅有 `stronghold.*` 的增删改查/建表权限）；连接参数由 `matchmaker/account.cjs` 读取 `.secrets/secrets.json` 的 `dbHost` / `dbPort` / `dbUser` / `dbPassword` / `dbName`。root 口令只存在于 `dbRootPassword` 与 `.secrets/mysql-root.txt`（备份脚本用）。

| 表 | 当前行数 | 作用 |
|---|---|---|
| `accounts` | 15 | 账号：邮箱、昵称、四位代码、密码 hash、角色、封禁、软删除时间 |
| `user_sessions` | 139 | 游戏登录会话（`sp_sid`），30 天有效 |
| `user_prefs` | 16 | 云端存档，按 `(user_id, domain)` 唯一，`payload` + `version` |
| `admin_sessions` | 17 | 后台会话，`token` + 绑定 `sid` |
| `admin_codes` | 0 | 后台邮箱验证码（一次性，10 分钟） |
| `email_codes` | 1 | 注册邮箱验证码 |
| `reset_codes` | 0 | 忘记密码验证码 |
| `admin_audit` | 22 | 审计日志：操作人、动作、目标、详情、IP、时间 |
| `admin_devices` | 1 | 管理员新设备记录（用于新设备提醒） |
| `admin_users` | 2 | 历史遗留表（当前权限以 `accounts.role` 为准） |

### 常用 SQL

```sql
-- 某账号云端数据
SELECT domain, version, LENGTH(payload) FROM user_prefs WHERE user_id = ?;

-- 最近审计
SELECT actor_email, action, target_id, detail, ip, at
FROM admin_audit ORDER BY id DESC LIMIT 20;

-- 清理过期会话
DELETE FROM user_sessions WHERE expires_at < NOW();

-- 软删除恢复
UPDATE accounts SET deleted_at = NULL WHERE id = ?;
```

### 备份

- 计划任务 `SP-DB-Backup`，每天 **04:00**，保留 **14 天**；
- 脚本：`backups/backup-stronghold.ps1`；
- 恢复：解压对应日期 SQL 后 `mysql stronghold < backup.sql`（操作前先停写：停 matchmaker）。

---

## 五、控制台（dashboard :3080）

| 功能 | 说明 |
|---|---|
| 节点卡片 | 30 个节点在线/离线、人数、对局、内存、重启/停止/启动 |
| 汇总指标 | 在线节点、玩家、房间、AI 队友、内存、匹配服务状态 |
| 指标趋势 | 玩家 / AI / 房间 三条点线图，30 秒采样，保留 24 小时，鼠标悬停看具体时刻 |
| 公告板 | 标题、临时公告、公告列表（写入 `content/`） |
| 建房开关 | 关闭后**包含独立模拟**在内都无法新建房间，5 秒内生效 |
| 房间解散时长 | 1~1440 分钟，写入 `shared/data/room-ttl.json` |
| 日志 | 查看 matchmaker/节点最近日志 |

与管理后台的关系：后台的「服务器设置」是**代理** 3080 的同一套接口（仅 owner）。

---

## 六、日常运维手册

### 改代码后怎么生效

| 改动位置 | 生效方式 |
|---|---|
| `matchmaker/public/*.js`、`node-*/public/js/*`、`mm-mobile.css` | 静态文件，**刷新即可** |
| `matchmaker/account.cjs`、`matchmaker/server.js` | `pm2 restart matchmaker` |
| `node-*/server/*.js` | `pm2 restart node-1 … node-30` |
| `nginx/conf/nginx.conf` | `nginx -t` → `nginx -s reload`（平滑） |
| `shared/data/*.json` | 多数 5 秒内自动重读；房间时长/建房开关无需重启 |

### 发布流程

```powershell
# 1. 备份
.\backups\backup-stronghold.ps1

# 2. 改代码 + 语法检查
node --check matchmaker\account.cjs
node --check node-1\server\lobby.js

# 3. 重启对应进程
pm2 restart matchmaker --update-env

# 4. 验证
curl -o NUL -s -w "%{http_code}" http://127.0.0.1:3090/api/health
curl -o NUL -s -w "%{http_code}" http://127.0.0.1:3080/
# 站点（本机解析）
curl --resolve stronghold.luobomiao.love:443:127.0.0.1 -o NUL -s -w "%{http_code}" https://stronghold.luobomiao.love/
```

### 常见维护动作

| 需求 | 操作 |
|---|---|
| 暂停建房（维护） | 后台 → 服务器设置 → 取消「允许创建房间」 |
| **更新代码但不打断玩家** | 见「重启窗口期：节点分批维护的标准做法」 |
| **某节点要重启但还有人在玩** | 从 nginx 的 `split_clients` 和 `sp_cookie_open` 里移除它（只改 nginx），等它空下来再重启 |
| **放开一个节点** | 加回 nginx 的 `split_clients` 和 `sp_cookie_open`，`nginx -t` + `-s reload` |
| 踢掉某玩家 | 房间内房主踢人；或封禁账号 |
| 重置玩家密码 | 后台 → 玩家账号 → 重置密码（玩家也可自助找回） |
| 解除误封 | 后台 → 封禁按钮切换 |
| 恢复误删账号 | 后台 → 已删除账号 → 恢复 |
| 修改玩家昵称 | 后台 → 改名（最多 8 汉字 / 16 字母数字；**改名会换新的四位代码**） |
| 查看某人是否在线 | 控制台节点卡片或后台账号详情（活跃会话数） |
| 关闭匹配 | 停 matchmaker 会影响账号与后台，**不要随便停**；应通过公告引导 |

---

## 七、故障排查速查

### 7.0 铁律：先看日志，再动代码（2026-10-30 立的规矩）

> **任何排查，第一步永远是「找到这次的日志并读它」，不是「往代码里插探针」，更不是「凭现象猜原因」。**

这条是被反复违反后才写下来的。典型的错误顺序是：
看到「刷新后掉回大厅」→ 开始推理 `onWelcome` 里的 `prevId !== msg.playerId` → 改代码 → 重启节点 →
没有解决 → 再推理 → 再改 …… 每一轮都消耗真实的线上重启和玩家的等待，
而**日志里早就写明了答案**（`resumed=false`、token 前 8 位、已知会话数）。

正确的顺序：

| 步 | 做什么 | 具体命令 |
|---|---|---|
| 1 | **读这次的日志** | `pm2 logs node-N --lines 200` 或直接读 `logs/node-N.out-N.log` |
| 2 | 日志不够 → **先确认日志级别/开关** | 是否需要 `SP_LOG_LEVEL`；`[persist]` / `[net]` / `[mm-debug]` 等前缀 |
| 3 | 还是不够 → **加最少量的日志**（不是探针） | 一行 `this.log.warn('[x] ...')`，带**能定位问题的字段** |
| 4 | 重启/刷新一次，**再读日志** | |
| 5 | 拿到事实后**才**改逻辑 | |

**为什么不能先猜**：
- 猜错一次就要多一次线上重启；重启会踢掉所有 WebSocket（`WSRecv failed 10054` 见 §9.9），玩家在打对局会被打断。
- 猜出来的「修复」没有日志佐证，**无法证明修好了**，只能靠玩家再试一次 —— 等于把验证成本转嫁给用户。
- 同一个现象往往有 3~5 个可能原因，只有日志能一次排除掉其中 4 个。

#### 7.0.1 数据已经给出方向时，**立刻停止猜测**（2026-10-30 再次违反后的追加）

同一天我违反了两次，第二次和第一次不是同一个错：

| 第几次 | 我错在哪 |
|---|---|
| 第一次 | **根本没去看日志**，直接推理 `onWelcome`，改代码、重启节点 |
| 第二次 | **看到了数据却没读懂**，数据已经排除了一条路，我还在按自己的假设往下推 |

第二次的具体经过（必须记住，这是最容易重犯的）：

- 实测 `warm-cache.mjs` 预热的是 `/assets-cdn/`，而前端 `assets.js` 早就改成统一用 `/assets/`。
  **预热对象和实际链路不是同一条** —— 这时候就该停下来说「预热对当前链路无效」，
  而不是继续推「是不是资源站需要预热」。
- 更严重的一次：测出 `可见 <img> 1117 张，空白 598 张，失败请求 0 个`。
  **「空白 962 张 + 请求 0 个」的唯一含义就是「请求根本没发出去」**，
  这条数据已经把「文件缺失」「加载慢」「404」全部排除掉了。
  我却继续去查 `skin_avatar` 目录、去查 manifest、去查 `assetOrigin` —— 全是无效动作。

**判据（照这个做，不要临场发挥）**：

| 数据形态 | 含义 | 下一步 |
|---|---|---|
| 空白图很多 + **失败请求 0** | 请求没发出（懒加载 / 元素不可见 / `naturalWidth` 探测方式错） | 查**为什么没发**，不要查文件 |
| 空白图很多 + 失败请求也很多 | 真的 404 / 5xx | 查文件是否存在、路径是否对 |
| 空白图很少 + 少量慢请求 | 网络/链路 | 查耗时构成（等待 vs 下载） |

**一条硬规则**：当一条数据已经把某个假设否掉了，**必须在回复里明确写出「这条数据否掉了什么」**，
写完再决定下一步。不允许跳过这一步直接进入下一个假设 —— 那等于把数据当摆设。

**日志文件在哪**（本机，2026-10-30 实测）：

| 文件 | 内容 |
|---|---|
| `logs/node-N.out-N.log` | 该节点当前 stdout（`[diag-*]`、`[persist]`、`[net]` 等） |
| `logs/node-N.error-N.log` | 该节点 stderr（未捕获异常、崩溃栈） |
| `logs/node-N.out-N__YYYY-MM-DD_00-00-00.log` | 同上的按天归档 |
| `C:\Users\<用户>\AppData\Roaming\pm2\logs\` | pm2 自己保留的副本（`pm2 logs` 读这里） |
| `logs/restart-watch.log` | 自动重启巡检记录（「玩家说一直在重启」先看它） |
| `logs\pm2-resurrect.log` | `_start-pm2.ps1` 的日志 |
| `deploy\find-process.ps1` | 进程创建取证：`-Pattern` 查实时日志，`-File` 查 D 盘的 .evtx 归档（§9.9c/§9.9d） |
| `deploy\archive-security-audit.ps1` | 把 Security 日志快照成 .evtx 到 `D:\Stronghold-Protocol\logs\security\`，保留 180 天（任务 `SP-Audit-Archive`，§9.9d） |
| `deploy\collect-process-audit.ps1` | **把 4688 增量采集到 D 盘的 `process-audit-*.log`（正式日志落点）**，每 5 分钟（任务 `SP-Audit-Collect`，§9.9e） |

**读日志的两个注意点**：
1. `pm2 jlist` 输出的 JSON 里**同名但大小写不同的键**会让 PowerShell 的 `ConvertFrom-Json` 直接失败。
   先用正则把全大写键改名（`"USERNAME"` → `"username_uc"`）再解析。
2. `out` 和 `error` 是两个文件，别只读一个。Node 的未捕获异常在 `error` 里。

---

| 现象 | 先查什么 | 处理 |
|---|---|---|
| 站点 502 | `pm2 list` 节点是否全在线；nginx 是否启动 | 启动节点/nginx；`pm2 start ecosystem.config.cjs` |
| 建房弹「服务器内部错误」 | `pm2 logs node-N --err` 看异常方法名 | 补回被误删的方法/初始化，重启该节点 |
| 全员卡「匹配成功」 | 浏览器控制台 `[mm-debug]`；`/mm/api/party/state` 返回 | 见 HANDOFF 第四节（转场补偿） |
| 图片/立绘全空 | `/assets/~hash/...` 是否 200；素材机是否可访问 | 检查 nginx rewrite 与素材服务器 |
| 云端数据「丢失」 | `SELECT version,LENGTH(payload) FROM user_prefs` | 若被空数据覆盖：本地 localStorage 恢复或备份还原；已有 `mass_removal_guard` 防护；`/api/prefs/merge` 路由与「云端空、本地有」回填已修 |
| 换设备/清缓存后调配、皮肤空白 | 本地是否还有 `sp.pref.loadout` / `sp.pref.skins` | 打开站点登录后会自动回填云端（2026-10-20 已修 merge 路由） |
| 节点重启后房间没恢复 | 是否在 2026-10-20 之前的节点代码上 | 已加建房/开局立即 flush（`lobby.persistFlush`）；若仍丢失，查 `SP_REDIS_PREFIX` 与 `[persist]` 日志 |
| 后台收不到验证码 | 邮箱授权码是否过期；`admin_codes` 是否有行 | 更新 `.secrets`、重启 matchmaker；检查 IP 限流 |
| 玩家刷新回旧房间 | 会话残留 `roomCode` | 已修：`onHello` 校验座位，无座位则清空 |
| 登录 500 | matchmaker 日志 `Max call stack`（ipOf 递归）等 | 修复后重启 matchmaker |
| 节点启动崩溃 `xxx is not a function` | 近期是否批量删过代码 | 从 `deploy/server-patches` 基线恢复该方法 |
| 新玩家还进维护中的节点 | `split_clients` 与 `$sp_cookie_open` 是否都改了 | 两个 map 都要改（见「对外开放哪些节点」），改完 `nginx -t` + `-s reload` |
| 改了 nginx 但没生效 | 是否只 `-t` 没 `-s reload` | 补 `-s reload`；用 `sp_route=<受限节点>` 访问，看 `X-SP-Node` 是否被改派 |
| 5–20 人大厅开不出来 | `MM_EXPERIMENTAL_NODE`（默认 4）是否被限制/离线 | 放开该节点或改指向别的开放节点 |
| 玩家被切到别的节点、对局丢失 | `?room=` / `n=` 分支是否被改动 | 房间上下文优先级必须最高，见「重启窗口期」 |

---

## 八、关键文件索引

| 文件 | 作用 |
|---|---|
| `matchmaker/account.cjs` | 账号、会话、云端存档、管理后台接口、邮件 |
| `matchmaker/server.js` | 匹配服务、节点状态、房间目录、代理后台设置 |
| `matchmaker/public/admin.html` | 管理后台前端（**不上传 GitHub**） |
| `matchmaker/public/account-title.js` | 标题页登录/注册 UI、云同步、代号显示 |
| `matchmaker/public/client.js` | 公告、管理入口、匹配 UI、自动建房流程 |
| `matchmaker/public/mm-mobile.css` | 标题页响应式样式 |
| `node-N/server/lobby.js` | 房间、房主迁移、消极判定、过期解散 |
| `node-N/server/net.js` | WS 握手、hello、tag 同步 |
| `node-N/server/match/*` | 对局逻辑、快照、结算 |
| `node-N/public/js/*` | 前端：大厅、房间、对局、皮肤、商店 |
| `node-N/public/js/boot.js` | 启动诊断 + 脚本加载自动重试 |
| `docs-plan/开场动画与登录前置-预案.md` | **未实施的设计**：登录注册前置 + 点击进入 + 开场动画（2026-10-30 记录） |
| `nginx/conf/nginx.conf` | 反代、注入、缓存、HTTP/2 |
| `ecosystem.config.cjs` | PM2 30 节点配置 |
| `.secrets/secrets.json` | 数据库密码、邮箱授权码（**绝不外传**） |

---

## 九、更新 GitHub 前必查（每次提交/推送都要走一遍）

> 这个仓库是**公开**的，同时是**生产代码库**。下面每一条都是踩过的坑。

### 9.1 补丁完整性：最容易出事的一条

本服相对上游的每一处改动，都必须进 `patcher/features/`，否则上游发新版本时按
`restore-patch.bat → 升级 → apply-patch.bat` 走会**全部丢失**。

```powershell
cd D:\Stronghold-Protocol\repo-sync
node patcher/check-coverage.mjs
```

**必须输出 `未进补丁: 0`**，否则先补补丁再提交。

**什么时候必须跑**：改了 `server/`、`public/`、`shared/`、`data/`、`matchmaker/`、`mm/` 下任何文件之后。

**背景（2026-10-26 的事故）**：`patcher/README.md` 一直写着「涉及的游戏文件只有两个」，
是体系初建时的状态。之后功能不断扩张而补丁没跟着加，一度有 **138 个功能代码文件**
不在任何补丁里——5–20 人大厅、并发草稿、悬赏计时、跳过按钮、联防分段、重连窗口、
恢复对局、代号规则全都在内。上游一升级就会全丢。现已补齐并加了自动检查。

补丁覆盖策略见 `patcher/README.md`；哪些路径不纳入补丁也在那里的忽略规则里
（`public/vendor/`、`test/`、`tools/`、`schemas/`、`packs/`、`nginx/`、`package*.json`、
图片、以及上游 gitignore 禁止提交的 `matchmaker/public/admin.html`）。

### 9.11 5–20 人局的结算显示（2026-10-27 修复）

本服有 5–20 人实验房，但结算界面是从官方 4 人模式继承来的，有两处按 4/6 人写死，
多人局会**看不到人**。两处都已修，但**务必记住它们是两件不同的事**：

| 位置 | 原来的问题 | 现在 |
|---|---|---|
| `public/js/ui/stats.js` `MAX_PLAYERS` | 写死 `6`（注释还写着「the game seats 4」），`normalizeRecord` 读**和写**都截断 | 取 `shared/playerCapacity.js` 的 `MAX_PLAYER_CAPACITY`（20） |
| `public/js/screens/settle.js` `TeamPage` | `Math.min(i, 7)` 把第 8 张之后的入场索引全压成 7，20 人时后 12 张同时冒出来 | `staggerOf(i, n)`：索引唯一，步长按人数自适应（8 人内 120ms，20 人 47ms），整排约 1 秒入完 |

**最关键的一条：`public/js` 不是 junction。** 它是每个节点各自的副本，改完必须
`node deploy/sync-nodes.cjs --apply` 分发，否则只有 node-1 是新代码，玩家连到别的节点
看到的还是旧行为（2026-10-27 就因此白查了一轮：改完 node-1 刷新仍是 6 个）。

```powershell
$env:SP_ROOT = 'D:\Stronghold-Protocol'
node repo-sync\deploy\check-node1-drift.mjs    # ★ 先确认「repo-sync → node-1」没漏
node repo-sync\deploy\sync-nodes.cjs          # 先看差异
node repo-sync\deploy\sync-nodes.cjs --apply  # 再复制
node repo-sync\deploy\sync-nodes.cjs          # 复检，必须「0 处差异」
```

#### ★ `sync-nodes` 的参照物是 node-1，不是 repo-sync（2026-11-18 踩到）

`deploy/sync-nodes.cjs` 里是

```js
for (const d of DIRS) ref[d] = walk(path.join(ROOT, 'node-1', d));   // ← node-1
```

所以它保证的是「node-1 和 node-2…30 一致」，**不保证「repo-sync 和 node-1 一致」**。
改了 `repo-sync` 却忘了拷到 `node-1` 的文件，`sync-nodes` 会照报「0 处差异」，
而线上跑的全是旧代码 —— 看起来部署成功，其实没生效。

**最容易漏的是被 `.gitignore` 排除的运行时文件**：`git show --name-only <commit>`
不会列出它们，照提交清单拷文件就会漏。

| 被 gitignore 的运行时文件 | 内容 |
|---|---|
| `server/match/match/echo*.js` | 深渊回响的全部服务端逻辑 |
| `public/js/ui/echo*.js` | 深渊回响的界面 |
| `data/echo-stages.json` | 跨版本战场池 + 随包场地记录 |
| `data/local-fx.json`、`data/local-assets.json` | 本地素材清单 |

2026-11-18 就是这么漏的：`echoPhase.js` 里「盟约投影跨回合丢失」的修复在**所有 30 台**上
都没生效（`node-1` 里连 `_echoOpenProjectionAt` 都没有），而 `sync-nodes` 一直报「0 处差异」，
直到逐个比对 md5 才发现 30/30 都是旧的。

所以改完先跑 `check-node1-drift.mjs`（退出码 1 = 有文件没同步到 node-1）：

```powershell
node repo-sync\deploy\check-node1-drift.mjs        # 报告；有意外差异时退出码 1
node repo-sync\deploy\check-node1-drift.mjs --list # 只列，不判失败（排查用）
```

它忽略行尾差异（CRLF/LF 不算改动），并把**故意不同**的几项列成放行项（生产开房开关、
公告、素材摘要各自生成）；新增放行项必须写理由。

生效方式：**`public/js` 和 `public/css` 只需玩家刷新页面，不用重启节点**。

#### 第 9.9h 部署闸门的另一半：`SP-Rolling-Restart` 的 baseline 也可能算错（2026-11-29，已修）

> 维护者：「可以修吗现在」—— 症状是滚动重启**每 30 分钟重启一批节点**（07:02 起一直循环到 11:32），
> 玩家反复「连接已中断」。

**判据（`deploy/rolling-restart.ps1`）**：进程启动时间 ≥ `server/` 的 mtime（覆盖 `server/*.js`）
**且** `/healthz` 的 `build` 等于「磁盘实算的 baseline build」（覆盖 `public/`、`shared/`、`data/`、`server/sim`）。

**根因**：baseline 是脚本用 `computeBuildTag(root, { servedVersionDirs })` 自己算的，而它推
`servedVersionDirs` 的逻辑错了 —— 原来写的是「取 `/healthz` 的 `versions.enabled`，**排除 `default`** 之后剩下的」。
但 `server/versions.js` 的 `others` 收的是「所有**非 `DEFAULT_VERSION`** 的启用版本」，
**与「这台机器的默认版本」无关**。本服 `DEFAULT_VERSION` 常量是 `act2autochess`，
而 `LOBBY_DEFAULT_VERSION` 是 `act3autochess@V3_1` —— 「排除 default」把**规程的目录漏掉了**。

实测三种口径（30 台逐节点核对，结果一致）：

| 口径 | build |
|---|---|
| 节点运行时（`servedDirs()`，4 个目录全算） | `c3df9e4c8792` |
| 脚本旧逻辑（漏规程，3 个目录） | `f48683e97184` ← 永远对不上 |
| 修好后（只排除 `act2autochess`，4 个目录） | `c3df9e4c8792` ✅ |

两个值永远对不上 → 每轮都把一大片节点判成「旧代码」→ 每 30 分钟重启一批。

**修法**：只排除 `DEFAULT_VERSION`（`act2autochess` 的目录就是机器自己的 `data/`，不在 `data/versions/` 下）。
修完实跑一轮：candidates 从 **21 台降到 2 台**，判据从 `mtime+build` 变成纯 `mtime`，baseline 与运行时一致。

**两个配套操作**：

- 排查这类问题先**冻结**脚本而不改判据：建 `data/rolling-restart-observe` 空文件，
  它每轮只写 `OBSERVE ONLY (no restart): would restart N/M -> ...`，日志里保留「本会重启谁」。
  这比把 `maxBatch` 改成 0 安全（不会静默失效）。查到根因、改完再删掉这个文件。
- **该脚本由计划任务以 PowerShell 5.1 运行**（`powershell.exe -File`），5.1 对无 BOM 的 `.ps1`
  **按 GBK 解析**。新增中文注释时必须补 UTF-8 BOM，否则中文会毁掉整个文件（见 §9.18 的教训）。
  改完用 `[System.Management.Automation.PSParser]::Tokenize($raw, [ref]$errs)` 确认 `errors=0`。

#### 已经存下的旧记录救不回来

截断发生在 `normalizeRecord`，而它对**写入**也生效 —— 也就是第 7 名以后的玩家
**从来没进过 localStorage**。修复只对**之后新打的局**有效；已经存成 6 条的记录，
无论怎么改显示层都补不出数据。遇到玩家反馈「以前的记录也缺人」，要如实说明。

#### 结算开场动画（`SettleIntro`）保持官方原样 —— 已确认的决定

> 维护者原话：「结算开场动画还是按照原来的就行了。」

那个「01 02 03 04」的过场是**官方素材驱动的固定演出**：`SEAT_BOX` 只有 4 个坐标，
素材只有 `settle/before_middle_{s,f}_01~04` 四套。它**不是数据界面**，几秒就过、可点击跳过。
按「作者没有做区分就按照作者的设计保存」的原则保持原样，**不要**为了多人局去改它。

真正的数据显示在三个地方，都支持 5–20 人（每个都用 4/5/6/8/10/12/16/20 实测过）：

1. 当场结算 →「数据详情」（`screens/result.js` `ResultView`，纵向滚动）
2. 当场结算 →「同盟战报」（`screens/settle.js` `TeamPage`，横向滚动，自动定位到自己那张）
3. 统计 → 对局记录 → 点一行回看（`recordToResult` → `ResultView`）

### 9.11b 5–20 人房：选人是「同时」还是「轮流」——移植/改造前必读

> 维护者 2026-11-02：「移植参考版任何跟扩容房有关的逻辑时都要先想清楚它假设的是哪一种。」
> 本节就是那句话的展开版。**动 5–20 人房相关代码之前，先读完这一节。**

#### 两种模式，由 `Match.concurrentDraft()` 决定

```js
// node-1/server/match/Match.js
concurrentDraft() { return !!this.capacityExperiment && !this.isSolo && this.allowRepeat; }
```

| 返回值 | 选人流程 | 界面上有「跳过」按钮吗 |
|---|---|---|
| `true`（同时） | 所有座位**同一批**各选一个，倒计时同时走 | 没有 |
| `false`（轮流） | 按座位顺序**一个人选完下一个**，继承「跳过」流程 | 有 |

#### 本服与参考版的唯一分歧

- **参考版**：`return !!this.capacityExperiment && !this.isSolo;` —— 只要房间扩容了就同时选。
- **本服**：多一个 `&& this.allowRepeat` —— 扩容 **并且** 勾了「允许重复选择策略」才同时选；
  否则仍是轮流选。这是维护者 2026-10-31 的决定，**不要为了迁就参考版的测试或代码把它删掉**。

后果：同样一个 8 人房，参考版是「8 个人同时各选一个」，本服默认是「排队轮流选」。
**两边对同一个房间的默认行为不一样。**

#### 移植时的检查清单

从参考版搬任何碰 5–20 人房的代码（选秀界面、备战倒计时、卡池编组、AI 策略、预约盟约、
地图预览……），落地前逐条确认：

1. **那段代码假设的是同时选还是轮流选？**
   凡是「一次算完所有人的倒计时 / 一次性分配所有座位的选择 / 假设 `picks.length === seats`」
   的写法，都是**同时选**的假设。本服轮流选时它会算错（倒计时按全员算完、进度条跳变、
   `picks` 长度对不上）。
2. **有没有依赖「跳过」按钮的存在或不存在？**
   轮流选有「跳过」，同时选没有。参考版里找不到跳过流程，不要因此判定本服的跳过是死代码。
3. **人数上限从哪读？** 一律走 `shared/playerCapacity.js`，不要写死 4/6/20。
4. **测试怎么改？** 参考版的扩容房测试大概率只传 `{ capacity: 20 }`。本服要连同
   `allowRepeat: true` 一起传，否则房间停在轮流选、测试驱动条件永远不满足
   （`test/match/snapshot.test.js` 的 `twenty` 配置就是这么改的，改之前那个测试要跑 50 秒才超时失败）。
5. **房人数不等于座位数。** `MAX_SEATS = 4` 是常规上限，`MAX_SEATS_HARD = 20` 是硬上限；
   扩容房走的是实验开关，不是改常量。

#### 相关代码位置

| 文件 | 作用 |
|---|---|
| `server/match/Match.js` `concurrentDraft()` | 唯一的模式判定，改这里等于改全服行为 |
| `server/match/match/spDraft.js` | 选人（SP）阶段的推进，两种模式都在这里分支 |
| `shared/experimental.js` | 实验项校验（形如 `{ revivalEnabled, disableSharedPool, playerCapacity }`，传错会抛 `invalid experimental options`） |
| `test/match/snapshot.test.js` `twenty` | 扩容房测试的配置样板 |

### 9.11c 「无在线玩家的房间」怎么回收（2026-11-02 改造，维护前必读）

**结论先说：房间的寿命由「玩家还能不能回来」决定，不再由另一套独立 TTL 猜。**

#### 机制一（主）：`refreshMatchWindows` —— 参考版移植，事件驱动

代码：`server/lobby.js` `refreshMatchWindows(room)`，字段 `Session.matchHeld`（`server/net.js`）。

| 情形 | 行为 |
|---|---|
| 对局进行中，**还有真人在线** | 每个掉线的人的 `resumeWindowMs` 拉到 solo 那档（24h，实际没有对局撑得到），并打 `matchHeld=true`。座位由 AI 代打，人回来交还。 |
| 对局进行中，**全员掉线** | 窗口退回普通重连窗口（10 min），从**此刻**重新起算，`matchHeld=false`。只重算一次，之后的调用不再往后推。 |
| 窗口到期 | registry 清掉 session → `onExpire` → 座位释放、对局以 `'abandoned'` 结束。 |
| solo 对局 | 完全不动（solo 有自己的 24h 规则）。 |
| 没有对局的房间 | 不动（等人中的房间走 `lobbyGraceMs` 60s + 零真人即解散）。 |

调用点只有 3 处（都是参考版的同一批位置）：
`onDisconnect`（`if (room.match)` 分支内）、`onHello` 重连（`changed && room.match && seatOf`）、
`removeMember`（`migrateHost` 之前）。

> **为什么它比 TTL 好**：① 事件驱动，没有 20 秒轮询的延迟；② 与重连窗口**同源**，
> 不会出现两套计时器互相打架；③ 没有任何全局开关能让它静默失效；
> ④ 与「掉线由 AI 接管」天然配套 —— 有人在线时对局继续打，而不是把整局扔掉。

#### 掉线时到底谁接管：AI 代打、24 小时窗口、`onExpire` 是**先后**不是二选一

这条被误解过两次（2026-11-29 维护者问「掉线玩家不是默认会有 ai 接管吗」），记清楚：

> **AI 接管先发生。`onExpire` 不是「掉线后立刻过期」，它是窗口真正走完之后的最后出口。**
> 把两者当成互斥的两件事来描述，是错的。

时间线（多人同盟房）：

| 阶段 | 发生什么 | 谁负责 |
|---|---|---|
| ① 刚掉线，**局内还有别人在线** | 座位由 AI 代打（对局继续打，不扔局）；`resumeWindowMs` 拉到 24h、`matchHeld=true` | `refreshMatchWindows` |
| ② 局内**一个真人都不在了** | 窗口退回普通重连窗口（10 min），从**此刻**重算，`matchHeld=false`。AI 照样代打，但不再挂 24h | 同上 |
| ③ 窗口真正走完 | registry 清 session → `onExpire` → 释放座位、对局以 `'abandoned'` 结束 | `net.js` 窗口 + `lobby.onExpire` |

所以「默认有 AI 接管」**是对的**：只要还有活人，局就一直打下去，掉线的人回来就交还座位。
② 收的只是**等待时长**，不是取消接管。

#### 机制二（兜底）：`sweepOldRooms`

每 20 秒扫一次。对**对局中**的房间，2026-11-02 之后只兜一种情况：

- 没有真人在线 **且** registry 里**一个 session 都没有**（= 重启后从存档恢复的房间，
  registry 是内存的，没人能走完重连窗口）；
- 有 session 在走重连窗口 → **交给机制一，这里不抢**；
- 有真人在线 → 绝不碰。

**★ 这条兜底不受 `shared/data/room-ttl.json` 的 `enabled` 影响。**
以前是 `if (forever || ttlOff) continue;`，把对局房的回收一起关掉了，
而线上开关当前就是 `enabled:false` —— 于是「全员掉线的对局」永远不回收
（node-19 的 DTTW 卡 5.5 小时就是这么来的）。开关的语义只是
「不因超时解散**等人中**的房间」，不该管僵尸对局。

**踩过的坑**：时间戳兜底不能写 `Number(room.createdAt) || now` ——
那样 `now - since` 恒为 0，`now - since < ttl` 永远成立，房间永不回收。
时间戳全缺失时按 0 处理（= 很老，直接回收）。

#### 相关代码

| 文件 | 作用 |
|---|---|
| `server/lobby.js` `refreshMatchWindows()` | 机制一，改这里等于改全服的掉线宽限策略 |
| `server/net.js` `Session.matchHeld` | 「被对局持有」标记；只有它为 `true` 时退回窗口才会重算 |
| `server/net.js` `resumeWindowMs` / `windowOf()` | 重连窗口**只能延长不能缩短**（`own > reconnectWindowMs ? own : reconnectWindowMs`）—— 机制一靠「改起点」而不是「缩短窗口」 |
| `server/lobby.js` `sweepOldRooms()` | 机制二兜底 |
| `server/lobby.js` `roomTtlEnabled()` / `roomTtlMs()` | 读 `shared/data/room-ttl.json`（缓存 5s），**只影响等人中的房间** |
| `server/soloHold.js` `soloHoldOf()` / `seatAbandoned()` | 单人深潜的 24 小时保存判据（**不经过** `refreshMatchWindows`）；`seatAbandoned` 区分「自己走了」和「被系统移出」 |
| `test/lobby-room-window.test.js` | 8 个用例覆盖两条机制；改完必须绿 |
| `test/persist/echo-hold-vs-abandon.test.js` | 深潜保存 vs 主动放弃的 8 个用例（含「普通同盟房不受影响」） |

#### 排查「房间不消失」的顺序

1. `curl /healthz?traffic=1` 看 `rooms` / `matches` —— 有 `matches` 就说明对局还挂着。
2. 看日志有没有 `回收僵尸房间` / `expired`。
3. 房间还有人连着就是**不该回收**（红线：不能因为计时器解散正在对局）。
4. 人全掉线但一直不消失 → 查 `refreshMatchWindows` 有没有被调用（3 个调用点在不在），
   以及该房间的 session 是否还在 registry（重启过就会没有，那时走机制二）。

#### 和「断点续玩」会不会打架？——不会，两边都认 `restoredAt`

这是被专门问过的点，记清楚：

- 重启恢复房间时，`server/persist/lobbyState.js:182` 会写 `room.restoredAt = now`。
- 上面机制二的兜底取 `since = max(lastHumanLeftAt, restoredAt, createdAt)`，
  所以刚恢复的房间天然拿到「一整个 TTL」的宽限，不会被当成僵尸立刻收掉。
- 等人中的房间那条分支另有 `if (restoredAt && now - restoredAt < ttl) continue;`（`lobby.js` L1068），
  也是同一个意思。

**2026-11-02 实测断点续玩本身是好的**，不是坏在半路：

> ⚠ **这句话后来被证明只对了一半，已在下节 §9.11c-2 更正**：
> 下面测的是**检查点（存档）机制**，而「重启后真的把对局恢复回来」那条路当时根本没接线
> （`persister.restore()` 在本地模式下无条件 `abortRestoredMatch`，`restoreLocal()` 是死代码）。
> 看这张表之前请先读 §9.11c-2。

| 证据 | 数值 |
|---|---|
| `node --test test/match/snapshot.test.js test/match/feedback1-dispatch-snapshot.test.js` | **16 / 16 通过** |
| Redis 里的活跃检查点键 | `sp:n7:cp:L.TFYK.1.122k7iw`、`sp:n2:cp:L.NSFY.1.1b36owc` 等共 **5 个** |
| 单个检查点大小 | 3,659 B / 4,669 B（压缩过，不是明文 JSON） |
| `TTL` | **89,993 s ≈ 25 h**，与 `STORE_TTL_MS` 一致 |
| 每个节点的大厅键 | `sp:n<N>:lobby`、`sp:n<N>:lobby:rooms`、`sp:n<N>:lobby:sessions` |
| `redis-server` 进程 | pid 5016，常驻约 35 MB |

排查断点续玩时用这几条命令：

```powershell
& D:\Redis\redis-cli.exe KEYS 'sp:*'        # 有 sp:nN:cp:* 就说明有对局在存检查点
& D:\Redis\redis-cli.exe STRLEN <那个键>     # 0 字节 = 存了个空的，不正常
& D:\Redis\redis-cli.exe TTL <那个键>        # 应该是 8 万多秒；-2 = 键没了，-1 = 没设过期
```

### 9.11c-2 断点续玩曾经**根本没接线**（2026-11-02 修复，必读）

上一节写着「断点续玩本身是好的」—— 那句话只对了一半，必须更正：

> **检查点（存档）机制是好的；但「重启后把对局恢复回来」这条路从来没接通。**
> 上面那张表的 16/16 测的是 `server/match/snapshot.js` 的编解码与 `restoreMatch()`，
> **没有一个测试覆盖 persister 的恢复分支**，所以这个洞一直没被发现。

#### 现象（维护者实测，node-1）

重启节点后，正在打的玩家看到的不是「继续玩」，而是：

```
本局模拟已结束
服务器重启导致对局中断，同盟已返回等待室
[ 返回同盟 ]
```

点那个按钮只会 `store.set({ match: emptyMatch() })` —— 对局被**丢掉**，检查点白存。

#### 两层根因（缺一不可，只修一层都没用）

**第一层 —— `server/persist/persister.js` 的 `restore()` 在本地模式下无条件丢弃对局：**

```js
// 修之前
for (const { room, ref, departed } of result.matches) {
  if (!this.cluster) {
    // A process restart must not silently resume a match: keep the alliance room, but
    // return it to its waiting state so clients show 返回同盟 instead of continuing.
    this.abortRestoredMatch(room);
    this.counts.droppedMatches++;
    continue;                       // ← 根本没尝试恢复
  }
  ...
}
```

注意：**参考版没有这段**。参考版 `persister.js:289` 是

```js
ok = this.cluster ? this.lobby.restoreRemoteMatch(room, ref, departed)
                  : await this.restoreLocal(room, ref, departed);
```

—— 本地模式**总是**走 `restoreLocal`，压根没有 `abortRestoredMatch` 这个方法。
`git log -S 'must not silently resume'` 只能追到一次「同步 node-1 游戏本体」的批量提交，
没有留下任何决策记录，所以这不是维护者的有意设计，是移植时被改坏/漏合并的。

**第二层 —— `restoreLocal()` 是死代码：**

它按 **4 个参数**调用 `this.lobby.startMatch(room, room.matchKey, room.matchKeys, { restore: {...} })`，
而我们的 `startMatch` 当时签名是 `startMatch(room, key = null)` —— 只收 2 个。
即使第一层放行，`restore` 也传不进去，恢复必然失败。

`restoreLocal` 本身与参考版**逐字一致**（`ref.kind`/`cp.room`/`cp.seed`/`cp.matchNo` 四道校验、
`restoreMatch()` 灌档、`departed` 座位补 `onLeave`），所以**不要重写它**，只要把它接通。

#### 修法（两处，必须一起）

**1. `server/lobby.js` 的 `startMatch` 支持 `restore`：**

```js
startMatch(room, key = null, keys = null, { restore = null } = {}) {
  ...
  const seats = restore ? restore.seats : room.seats.filter(Boolean).map((s) => { ... });
  try { seed = restore ? restore.seed >>> 0 : this.seedFn() >>> 0; } catch { ... }
  const opts = { ..., matchNo: restore ? restore.matchNo : room.matchCount + 1, ... };
  ...
  room.matchKeys = keys;
  room.matchCount = restore ? restore.matchNo : room.matchCount + 1;
  this.broadcastState(room);
  if (restore) restore.apply(match); else match.start();
}
```

四个字段都不能省，每个都有具体后果：

| 字段 | 不这么写会怎样 |
|---|---|
| `seats` | 用房间当前座位重算 → 卡池/练度/皮肤和玩家记忆对不上 |
| `seed` | 换 seed → 整局 RNG 变了，**不是同一局**（`checkSnapshot` 直接拒） |
| `matchNo` | `battlePrefix` 由它派生，错了 `checkSnapshot` 报 `refused (seed)`，battleId 还会重号 |
| `matchCount` | 写成 `++` 的话这一局被记成「下一局」，回放/战报全错 |
| `apply` 而非 `start` | 走 `start()` 会重新发钱、重跑回合开始钩子 —— 存档里那些已经跑过了 |

**2. `server/persist/persister.js` 的 `restore()` 先恢复、失败才回退：**

```js
let ok = false;
try {
  ok = this.cluster ? this.lobby.restoreRemoteMatch(room, ref, departed)
    : await this.restoreLocal(room, ref, departed);
} catch (e) { this.log.warn?.(`[persist] ${room.code}: match not restored (${e.message})`); ok = false; }
if (ok) { matches++; continue; }
this.counts.droppedMatches++;
if (this.cluster) { if (!room.disposed) this.lobby.disposeRoom(room, 'node-restarted'); }
else { this.abortRestoredMatch(room); }        // 房间保留、退回等待室（= 旧的「返回同盟」）
```

和参考版有一处**有意的差别**：恢复失败时参考版直接 `disposeRoom()`（房间连同座位全没），
我们保留房间并退回等待室 —— 玩家还能在同盟里重开，不至于被踢出。这也保持了原有
`droppedMatches` 统计口径和客户端「返回同盟」那条兜底路径。

#### 怎么验证真的修好了

看运行时的 `droppedMatches` / `restoredMatches`（`/healthz` 的 `persistence` 段）：

```powershell
(Invoke-RestMethod 'http://127.0.0.1:3001/healthz').persistence
```

- 修之前重启一次：`"restoredMatches":0,"droppedMatches":1`
- 修之后重启一次：应该是 `"restoredMatches":1,"droppedMatches":0`

回归测试（新增，4 条）：

```powershell
node --test test/persist/resume-match.test.js
```

其中「恢复成功」那条是**真 Match + 真检查点**的完整链路：
`lobby.startMatch → snapshotMatch → 新进程 restore() → restoreLocal → restoreMatch`，
断言 `res.matches === 1`、`back.match` 存在、`back.match.seed` 与 `back.matchCount` 都与存档一致。

#### 排查这类问题时的顺序

1. 先看 `healthz` 的 `restoredMatches` / `droppedMatches` —— 一眼看出是「没找到」还是「找到了又丢」。
2. `droppedMatches>0` 且 `restoredMatches==0` → 恢复分支在丢，查 `persister.restore()`。
3. 日志里出现 `[snapshot] <房间>: checkpoint refused (seed)` → **不是** seed 真的不对，
   八成是 `matchNo` 没从存档带过来（`battlePrefix` 由它派生）。
4. 日志里出现 `checkpoint missing or foreign` → `ref.id` 与检查点键不一致，或检查点已过期（TTL 25 h）。

### 9.11d 选策略阶段的「战场小地图」（2026-11-02 移植自参考版 #65）

**是什么**：选策略（band draft）阶段，左栏最上面画一张本局战场的小地图，
让玩家在选策略时就知道要打什么地形。不用任何美术资源 —— 直接拿 `data/stages.json`
里关卡自己的 tile 现画。

| 文件 | 作用 |
|---|---|
| `public/js/ui/stagePreview.js` | **新文件**。导出 `miniTile()` / `stagePreview()` / `StageMiniMap()` |
| `public/js/ui/matchEnemies.js` | 新增 `stagePoolLine(mode)`：`战场随机（共N张）` / `战场固定` / 空 |
| `public/js/screens/bandDraft.js` | 左栏 `.draft-order` 里渲染 `.draft-map`（取 `pub.stageId` → `gd.stage()`） |
| `public/css/screens/draft.css` | `.draft-map*` 与 `.stagemap*`（在 `.draft-order__rows` 之后） |

**取景范围**写死在 `stagePreview.js` 的 `RECT = { r0: 9, r1: 12, c0: 2, c1: 12 }`：
只画 `GEO.FIELD` 的那 4 行、11 列，所以图是 11×4 的小块，不是整张战场。
行号自下而上（`y = r1 - r`），敌人的门在上、保护点在下，跟棋盘方向一致。

**格子颜色**由 `fallbackTileClass()`（`ui/fallbackField.js`）决定，语义与简化棋盘完全相同：

| class | 含义 | 颜色 |
|---|---|---|
| `gate` | 敌人出怪的门 | 红 `#ff4a2e` |
| `goal` | 要守的保护点 | 蓝 `#4ab0ff` |
| `road` | 敌人能走的路 | 灰白 `#8e9e98` |
| `fence` | 低地，走不了 | 深灰 `#38423e` |
| `high` | 远程高台 | 薄荷 `#4fbf9f` |
| `mire` / `smog` / `deep` / `infect` | 特殊地面 | 各自配色 |
| `void` | 不可通行，**不画** | — |

**验证方法**（不需要进对局，`node-1` 目录下直接跑）：

```powershell
node --input-type=module -e "const m=await import('./public/js/ui/stagePreview.js'); console.log(Object.keys(m))"
```

2026-11-02 实测：13 张关卡**全部**能画（`能画 13 / 不能画 0`），
格子统计 `goal 13 / gate 26 / road 302 / fence 80 / high 10 / deep 23 / mire 3 / smog 2 / infect 2`。
样例 `act1autochess_m01` 画出来是 11×4：

```
 #......S#.
 #.###.. #.
 #.###.. #.
E..   ..S..
```

（`E` 保护点在左下、两个 `S` 是敌人门、`.` 通路、`#` 低地 —— 与参考版语义一致。）

**注意**：`.stagemap` 的宽高是固定 `2.42rem × .88rem`（跟参考版一样），
SVG 用 `viewBox="0 0 11 4"` 自适应，所以改 `RECT` 之后不用改 CSS。

### 9.11e 反馈板入口：位置、样式、为什么在那儿（2026-11-02 调整）

**入口不在游戏本体里**，是 `matchmaker/public/client.js` 的 `installFeedbackEntry()`
用 JS 注入的一个 `<a id="mm-feedback">`。所以**改它不用重启任何节点**
（matchmaker 以 `Cache-Control: no-store` 发这个文件，玩家刷新就生效）。

**位置：大厅界面左下角**（维护者 2026-10-27 指定）。判据是「有 `.lobby-screen`，
且没有 `.title-screen` / `.room-screen`」—— 也就是说**标题页、对局中、房间内都不显示**。
这是有意的：那几个界面各有自己的底栏，角落再叠一个按钮只会挡东西。**不要"顺手"给它加回来。**

用 `<a target="_blank">` 而不是 `<button>`：新标签页打开，玩家的座位不会被顶掉，中键也能用。

**2026-11-02 样式调整**：维护者要求「做大一点、明显一点」→「样式要跟界面适配」→「绿色、抢眼一些」。
中间被否过一版（薄荷实底 + 外发光 + 6px 圆角，像贴上去的外来物）。
**最终版直接照抄游戏本体的主按钮 `.btn--primary`**（`shared/public/css/components.css` L98）：

| 属性 | 调整前 | 最终版 | 对齐的是 |
|---|---|---|---|
| 高度 | 32px | **44px**（手机 40px） | 放大 |
| 字号 / 字重 | 13px / 600 | **15px / 700** | `.btn` 的 700 |
| 内边距 | 0 14px | **0 20px** | 放大 |
| 图标 | 15px | **20px** | 放大 |
| 圆角 | 0 | **0** | 界面全是直角 |
| 底色 | `rgba(8,20,17,.82)` | **`--mint-500` #4ed8af（绿实底）** | `.btn--primary` |
| 文字色 | `--text-md` #c3cbc7 | **`--text-on-mint` #06110d（深字）** | `.btn--primary` |
| 边框 | `--line-2` + 左侧 2px 薄荷 | **1px `#6fe8c4`（四边）** | `.btn--primary` 的 `--btn-bd` |
| 斜纹条 | 无 | **右侧 .34rem `repeating-linear-gradient(-55deg)`** | `.btn--primary` 的「准备就绪」质感 |
| hover | 换底色 | **`--mint-400` + 边 `#9dffe2` + 光 `rgba(23,249,183,.45)`** | `.btn--primary` 的 `--btn-glow` |
| 字距 | .04em | **.06em** | `.btn` 的 `letter-spacing` |

关键点：**绿色抢眼在这个界面里不是"加戏"，是原生语言** —— 主按钮本来就是绿实底深字。
所以想要醒目就直接用主按钮配方，不要再自创配色。

浏览器实测（Edge headless，1280×800，`getComputedStyle`）：

```
静止 : w=113 h=44 font=15px weight=700 radius=0px
       bg=rgb(78,216,175)=--mint-500   color=rgb(6,17,13)=--text-on-mint
       border=rgb(111,232,196)=#6fe8c4  bgImage=有斜纹条  icon=20px
       left=18  bottomGap=22
hover: bg=rgb(89,244,202)=--mint-400  border=rgb(157,255,226)=#9dffe2
       shadow=rgba(23,249,183,0.45) 0 0 14px = --btn-glow
手机 390px: h=40 font=14px
```

**还没在真大厅里看过**：按钮只在 `.lobby-screen` 出现，而进大厅要登录（游客被
`server/lobby.js` 的 guest gate 挡住），所以目前只做了「注入同样 CSS 后量计算值」这一层验证。
**下次有人能进大厅时，请确认它没有压住左下角原有的东西**（高度多了 12px、宽度多了约 33px）。

### 9.11f 反馈板「有新消息」怎么提醒服主/管理员（2026-11-02 新增）

维护者要求：**新反馈要在服主和管理员上线后提示他，或者通过邮件提醒；普通玩家不需要。**
所以做成两条腿：邮件（发帖时立刻发）+ 站内（上线后轮询未读）。

#### 数据结构

新增一张表（`feedback.cjs` 的 `ensureSchema()` 自动建，不用手动迁移）：

```sql
CREATE TABLE feedback_seen (
  account_id   BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  last_seen_id BIGINT UNSIGNED NOT NULL DEFAULT 0,   -- 已经看到哪个 id 了
  seen_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
```

**为什么记 `last_seen_id` 而不是时间戳**：同一秒里进来两条，用时间戳会漏掉一条；
用 id 水位线不会有这个问题。

#### 接口

| 方法 | 路径 | 谁能调 | 作用 |
|---|---|---|---|
| GET | `/mm/api/feedback/unread` | 只有 `role` 是 `owner`/`admin` | 返回 `{count, seen, latest:[{id,category,title,author,createdAt}]}` |
| POST | `/mm/api/feedback/seen` | 同上 | 把 `last_seen_id` 推到当前最大 id |

**普通玩家调这两个一律 403 `OWNER`**（`isAdmin()` 判据：`role === 'admin' || role === 'owner'`）。
前端也先判角色（`client.js` 的 `currentRole()`），普通玩家根本不发这个请求。

「未读」的完整判据（`unreadFor()`）：

```sql
WHERE hidden = 0 AND id > <last_seen_id> AND (account_id IS NULL OR account_id <> <自己>)
```

- `hidden = 0`：被服主隐藏的不算；
- `account_id <> 自己`：**自己发的不提醒自己**。

#### 邮件

`notifyAdmins(item)`，在 `createItem()` 里 **fire-and-forget**（不 `await`）——
邮件发不出去绝不能让玩家发帖失败，所以整个函数包在 try/catch 里，失败只记一行日志。

收件人优先级：
1. 环境变量 `SP_FEEDBACK_NOTIFY`（逗号分隔的邮箱列表）；
2. 否则查 `accounts` 表里 `role IN ('owner','admin')` 且没停用、有邮箱的账号。

复用 `account.cjs` 里已有的 nodemailer 配置（`MAIL` 常量 + `mail()`），
为此把 `mail` 和 `MAIL` 加进了 `account.cjs` 的 `module.exports`。
**改这两个文件（`account.cjs` / `feedback.cjs`）要重启 matchmaker 才生效。**

#### 前端提示

`matchmaker/public/client.js` 的 `installFeedbackNotify()`：

- 60 秒轮询一次 `/mm/api/feedback/unread`；
- 有未读 → 在左下角反馈板按钮上挂一个红点数字（`#mm-feedback-badge`，>99 显示 `99+`），
  并弹一条可关闭的提示条（`#mm-feedback-toast`，列出最近 3 条的 id + 标题，12 秒自动消失）；
- **只在数量「从少变多」时弹**（`lastCount`），否则每分钟都会重弹同一条；
- 点按钮或提示条里的「去查看」→ POST `/seen` 并清掉红点；
- 标题页不显示（判据与 `installFeedbackEntry` 一致）。

> ⚠ **一个坑（2026-11-02 踩过）**：`escapeHtml` 必须定义在 `toast` **之前**。
> 两者都是同一函数作用域里的 `const`，写在后面虽然在运行时能跑（`toast` 只被更晚的
> `poll()` 调用），但属于 TDZ 边缘，改代码时容易踩。现在已按正确顺序排好。

#### 怎么验证

```powershell
# 运行目录（有 node_modules，能连库）
cd D:\Stronghold-Protocol\matchmaker
$env:SP_FEEDBACK_NOTIFY = 'none@example.invalid'   # 测试时别真发邮件
node --test test\feedback.test.cjs
```

**2026-11-02 实测：15 / 15 通过，1.5 秒正常退出。**
（其中 3 个新用例专门测未读：别人发→算 1、自己发→不算、隐藏后→归零。）

### 9.11g 两个顺手修掉的老 bug（2026-11-02）

#### ① `cleanLine()` 把 tab / 换行删掉，而不是变成空格

`feedback.cjs` 的 `stripControls(s, keep)` 会删掉所有 `< 0x20` 且不在 `keep` 里的字符。
`cleanLine` 原来只传 `keep = ' '`，于是 `a\tb` 变成 `ab`（两个词粘一起），
而测试 `test/feedback.test.cjs` 一直期望 `a b`。

修法：把空白类都放进 `keep`，让下面那句 `\s+ → ' '` 统一压成一个空格：

```js
stripControls(String(v).normalize('NFC'), ' \t\n\r\f\v')
  .replace(/[\s\u00a0\u3000]+/g, ' ')   // 空白统一压成一个空格
  .trim();
```

**这个 bug 从测试写下的那天起就一直红着**（不是这次改坏的），只是没人跑这个文件。

#### ② `node --test matchmaker/test/feedback.test.cjs` 跑完不退出

所有用例都过了，进程却一直挂着，要人工超时强杀。原因是 `account.cjs` 的
mysql2 连接池（`pool`）不关闭，事件循环一直有活句柄。

修法：测试文件末尾加一个顶层 `test.after()`：

```js
test.after(async () => {
  try {
    const { db } = require(path.join(__dirname, '..', 'account.cjs'));
    await db().end();
  } catch { /* 池没建过 / 已经关了 */ }
});
```

修完从「>120 秒不退出」变成「**1.5 秒退出码 0**」。

### 9.11h 「指定 AI 策略」点下去报「无效的请求」（2026-11-02 修复）

#### 现象

房主在房间里点某个 AI 队友的「策略」按钮、在弹出的框里选一个盟约 →
界面直接弹 **「无效的请求」**，策略没变。

#### 根因：协议表里**没有这条消息**（不是服务端拒绝）

服务端 `lobby.setBotBand()` 一直都在，写得也对。问题是客户端**根本没把消息发出去**：

```js
// public/js/net.js 的 request()
const bad = validateC2S(msg);
if (bad) { console.warn(`[net] refusing invalid ${t}: ${bad}`); reject(new NetError('BAD_MSG', bad)); return; }
```

`shared/protocol.js` 的 C2S 表里从来没有 `room.setBotBand` 这一条，
于是 `validateC2S` 返回 `bad field` → 客户端抛 `BAD_MSG` = 「无效的请求」（`shared/constants.js:228`）。
**请求连 socket 都没上**，服务端日志里也不会留下任何痕迹 —— 这就是为什么按「服务端为什么拒」去查会一无所获。

修法（`shared/protocol.js`，紧挨 `room.removeBot`）：

```js
'room.setBotBand': { seat: (v) => isInt(v, 0, MAX_PLAYER_CAPACITY - 1), bandId: nullable(isId) },
```

`bandId` 必须用 `nullable(isId)` —— `null` 是「自动选择」这个合法取值，用 `isId` 会把「自动选择」也拒掉。

> **教训（这条适用于所有移植功能）**：加一条 C2S 消息 = **三处**都要动：
> ① `shared/protocol.js` 的 C2S 表；② 服务端 `lobby.js` 的 `switch (msg.t)` 分支；
> ③ 客户端调用。只做 ②③ 会得到「无效的请求」，而且客户端和服务端**都不会报错日志**。
> 排查时先在浏览器 console 找 `[net] refusing invalid …`，那是唯一的线索。

#### 第二件事：`allowRepeat` 没作用到「指定 AI 策略」

维护者同时要求确认「允许重复选择策略」时，两个 AI 能拿同一个盟约。
原来**不行**，客户端和服务端各有一道无条件的重复拦截：

```js
// 服务端 lobby.setBotBand —— 无条件拒绝
if (room.seats.some((s) => s && s !== target && s.isBot && s.band === bandId)) return fail(...);
// 客户端 BotBandPicker —— 无条件置灰
for (const s of seats) if (s && s.isBot && s.seat !== seat.seat && typeof s.band === 'string') usedBy.set(s.band, s.name);
//   ... disabled=${busy || !!other}
```

这与 `Match` 的判据**打架**：`server/match/match/phases.js:223` 的 `bandTaken()` 在
`allowRepeat` 下**恒为 false**，`views.js:180` 在 `allowRepeat` 下**不再下发 `reserved`**。
即「房间说允许重复，房主却被拒」。

修法：两边都改成同一个判据，且**与 `Match.js:342-345` 逐字一致**（这点很重要，否则又会不一致）：

```js
// server/lobby.js —— 新增
roomAllowsRepeatBands(room) {
  if (!room || room.mode === 'solo') return false;
  if (!(Number(room.capacity) > MAX_SEATS)) return false;      // 非扩容房没有这个实验项
  return room.experimental?.allowRepeat === true;
}
// 对应 Match.js：
//   this.capacityExperiment = !this.isSolo && this.playerCapacity > 4;
//   this.allowRepeat       = this.capacityExperiment && this.experimental.allowRepeat === true;
```

客户端 `BotBandPicker` 同口径（`seats.length > MAX_SEATS && room.experimental?.allowRepeat === true`），
允许重复时**既不置灰也不标占用**，提示文案也换成「本房允许重复选择策略，多个 AI 可以选同一个」。

AI 自己挑策略那一侧**不用改** —— `server/match/bot.js:197-201` 早就处理了：

```js
// 5–20 人房的「允许重复选择策略」(allowRepeat) 同样作用于 AI：
const reserve = m.allowRepeat === true ? 1 : SOFT_BAND_RESERVE;
```

#### 顺手补的 i18n

移植 AI 指定策略时，整块文案**一个都没进语言包**（en/ja/ko/zh-TW 全缺 9 条），
于是英文/日文/韩文/繁中界面会直接回落成简体中文。这次一起补了这 9 条：

`指定 AI 策略：{name}`、`指定该 AI 队友选择的策略`、`已指定给 {name}`、`自动选择`、
`禁用鸭爵策略`、`允许重复选择策略`、`鸭爵策略可叠加`、以及两条 botband 提示。

> 补 i18n 的做法：msgid 就是中文原串，直接在 `public/i18n/<lang>.json` 里加键。
> 用 `node tools/i18n.mjs check --all` 复查；`missing` 行是既有缺口（当前 zh-TW 还缺 159 条，
> 与本次无关，别以为是新加的）。

#### 回归测试

```powershell
node --test test/ui/bot-band-protocol.test.js    # 3 条：协议放行 / 非法参数仍拒 / allowRepeat 判据
```

第二条特意测「非法参数仍然被拒」，防止把校验写成永远放行。


> 注意：这个测试**在 `repo-sync` 里跑不了** —— 仓库不提交 `node_modules`，
> `require('nodemailer')` 会 `MODULE_NOT_FOUND`。要在运行目录跑，或先 `npm ci`。
> `matchmaker/node_modules/` 已在 `.gitignore` L82 里，不会被提交。

#### ③ 测试用例自己写错的两处（记下来免得再犯）

- **`admin` 和 `user` 用了同一个账号 id**（都是 990001）→ `unreadFor` 的
  「排除自己发的」把发帖人也排除了，未读永远是 0。→ 改用独立的 `TEST_ADMIN = 990002`。
- **未读用例复用被限流的账号发帖** → 前面「限流」用例故意把 990001 的配额用光
  （10 分钟 3 条，存在 `feedback.cjs` 的**内存 Map** 里，测试清不掉），
  于是后面发帖只拿到 `RATE_LIMITED`。→ 发帖改用 `TEST_POSTER = 990003`。

### 9.11i 挂机（消极游戏）判定：参考版那套更好，已经换掉（2026-11-02 移植）

维护者问「有没有把参考版更好的挂机检测移植过来」。答案：**参考版确实有，而且确实更好，现在已移植**。

#### 我们原来的做法，以及它的问题

原来只有 `server/match/match/intents.js` 的 `_trackActivity`，两条规则：

- 连续 2 回合「花钱了（买/刷新/升级）但一次都没部署干员」→ 踢
- 连续 2 回合「既没买也没部署」→ 踢

而且它挂在 `_handle` 里，**每收到一条 `g.*` 消息**才判一次，第 4 回合以后不再判。

**最要命的缺陷：没有「掉线」这个维度。**
掉线的玩家发不出任何指令，两条规则都会把「什么都没做」算成消极游戏 ——
他其实只是网断了，回来座位已经没了。这不是理论风险，是这条规则的必然结果。

#### 参考版的做法（`_ref/.../server/match/match/platform.js` 的 `_checkIdle`）

1. **按回合判，不按消息判**：每回合**备战结束**时数一次（`prep.js` 的 `endPrep`）。
2. **判据是「有没有实质操作」**：`common.js` 的 `AFK_ACTIONS` 白名单 22 条
   （普通房 13 条：买/卖/移动/刷新/升级/冻结/装备/销毁/选择/领奖/复活/选盟约/跳过盟约；
   **深渊回响 9 条**：祭坛/祝福/弃选/刷新祝福/补给/投影/护盾/反制/放弃深潜 —— 2026-11-07 晚补，玩家反馈「祭坛里的操作也算挂机」）。
   点准备、发表情、观战都**不算**。
3. **三条豁免，任一命中就归零**：
   - `!ps.connected` —— **掉线不算挂机**（这是关键修复）
   - `ps.botControlled` —— AI 托管中是主动交出去的，不算消极
   - `ps.afkActed` —— 这回合动过
4. **移出前一回合先警告一次**（`toast` + 私有视图），不是突然踢人。
5. `afkRemoveRounds` 可配，`0` = 关闭，默认 2；**「深渊回响」的生效回合数至少
   `AFK_REMOVE_ROUNDS_DEEPECHO`（3）**（`Match._afkLimit`）—— 深潜准备期更长、深层可做的事更少，
   普通房的 2 回合对深潜太严格（维护者 2026-11-07 晚）。判定与警告（`player/views.js afkWarned`）共用这个口径。

#### 这次怎么接的

| 位置 | 改动 |
|---|---|
| `server/match/match/common.js` | 新增 `AFK_ACTIONS`（普通房 13 条 + 深渊回响 9 条）、`AFK_REMOVE_ROUNDS = 2` 与 `AFK_REMOVE_ROUNDS_DEEPECHO = 3` |
| `server/match/PlayerState.js` | 新增 `afkActed` / `afkRounds`（两个字段 `snapshot.js` 本来就列了，只是从来没人写） |
| `server/match/Match.js` | 新增 `this.afkRemoveRounds`（`opts` 覆盖，非整数回落默认，上限 100） |
| `server/match/match/platform.js` | 新增 `_checkIdle()` / `_removeIdle()` |
| `server/match/match/prep.js` | `endPrep()` 在 `_checkpoint('prep-end')` **之后**调 `_checkIdle()` |
| `server/match/match/intents.js` | `_trackActivity` 置位 `afkActed`；**`!ps.connected` 直接 return** |

**两套规则并存**：参考版抓「什么都没干」，我们原来那两条抓「只花钱不部署」——
后者参考版抓不到（`g.buy` 本身就在白名单里）。两条旧规则保留，只是都加了掉线豁免。

`_checkpoint` 必须排在 `_checkIdle` **前面**：断点续玩恢复的是「备战已完成」那一刻，
恢复时如果再过一遍 `_checkIdle`，同一个人会被判两次。

#### 与参考版的一处有意差别

参考版自己发 `m.removed`（给本人）+ `m.notice {kind:'afkRemoved'}`（给其他人），
再调 `opts.onRemove` 让平台摘座位。我们**没有那两条消息的客户端实现**，
而 `onIdleKick → lobby.kickIdle → removeMember` 这条路已经在用
（提示 + `room.closed` + 踢出记录，被踢的人不能自己加回来）。
所以这里复用它，客户端不需要新消息类型。

#### 测试

```powershell
node --test test/match/afk.test.js      # 15 条
```

关键那条是 **「掉线中不算挂机」**：断言掉线的 `p_0` 连数 3 回合 `afkRounds` 恒为 0 且不被移出，
而同时在线的 `p_1` 什么都不做就被移出。这一条就是这次移植要修的东西。

其余覆盖：默认值/关闭/非法值回落、有操作归零、AI 托管归零、
单人模式 / 一真人 + AI 根本不判定、**2 人开局中途走掉一个仍继续判定**、移出前一回合先警告、幂等不重复踢。

⚠ `test/match/harness.js` 里 `afkRemoveRounds` **默认传 0（关）**。
原因是它按回合计时，而绝大多数测试根本不发备战指令 ——
默认开着会把 `humans: 2` 的测试里的玩家在两回合后移出，与它们要测的东西无关。
要测这条规则就显式传值。

#### 什么时候它不会踢人（避免误判投诉）

- 单人模式（`mode: 'solo'`）、合作房「一个真人 + 若干 AI」→ 完全不判定（判据是**建局快照** `loneHuman`）
- 开局 2 人、中途走掉一个 → **仍然继续判定**（快照不变；参考版也这么做，剩下那个人挂机照样会被移出）
- 掉线、AI 托管 → 归零
- 「深渊回响」至少 3 个备战（`AFK_REMOVE_ROUNDS_DEEPECHO`；祭坛/祝福等操作也算实质操作）
- `afkRemoveRounds = 0` → 整体关闭


| 禁止 | 原因 |
|---|---|
| `public/vendor/`、`public/fonts/`、`public/assets/` | AGENTS.md「No game art in git」；上游整包替换 |
| `.secrets/`（GitHub 令牌、测试账号、数据库口令、watch-secret） | 凭据 |
| `*.key`、`privkey.pem`、`*.pem`、`*.pfx`（含 `nginx/conf/ssl/`） | 私钥 |
| `node_modules/`、`logs/`、`.cache/`、`backups/`、`dist/` | 依赖与产物 |
| 明文 GitHub PAT / 数据库密码 | 一律走 `.secrets/` 或环境变量 |
| 本机绝对路径、Windows 用户名 | 仓库公开 |

**事故回顾**：

- `public/vendor/`（9 个）、`public/fonts/`（7 个）、`data/local-fx.json`、`packs/index.json`
  在 `733982fe`「同步 node-1 游戏本体」时被 `git add -f` **强制**加进了仓库，
  绕过了 `.gitignore`，共 4.9 MB。已于 2026-10-26 用 `git rm --cached` 移除
  （本地文件保留）。`check-coverage.mjs` 现在会自动检查这类「被忽略却仍被跟踪」的文件。
- `deploy/_push-maintenance.ps1` 里曾**硬编码 GitHub PAT 明文**（未提交，但留在磁盘就有风险）。
  已改为从 `.secrets/github-token.txt` 读取。

**提交前的自检**：

```powershell
git add -A
git diff --cached --name-only | Select-String '\.key$|privkey|\.pem$|\.pfx$|\.secrets|public/(vendor|fonts|assets)/'
# 必须为空
```

### 9.3 敏感信息不能写死在代码里

仓库公开，所以路径和域名都要可配置：

| 项目 | 正确写法 | 参考文件 |
|---|---|---|
| 部署根目录 | `process.env.SP_ROOT \|\| __dirname` | `ecosystem.config.cjs` |
| dashboard 根目录 | `process.env.SP_ROOT \|\| path.resolve(__dirname, '..')` | `dashboard/server.js` |
| pm2 可执行文件 | `process.env.SP_PM2 \|\| path.join($env:APPDATA, 'npm\pm2.cmd')` | `deploy/server-watchdog.ps1` |
| PM2_HOME | `process.env.PM2_HOME \|\| Join-Path $env:USERPROFILE '.pm2'` | `deploy/_stack-watchdog.ps1` |
| PM2 CLI JS | `process.env.SP_PM2_JS \|\| path.join(APPDATA,'npm/node_modules/pm2/bin/pm2')` | `dashboard/server.js` |
| nginx 目录 | `process.env.SP_NGINX_ROOT \|\| import.meta.dirname` | `nginx/run-nginx.mjs` |
| 资源站域名（前端） | `data/config.json` 的 `assetOrigin`，经 `__spRemoteAssetRe()` 读取 | `public/js/assets.js` 等 6 个文件 |
| 资源站域名（服务端） | `process.env.SP_ASSET_ORIGIN \|\| config.assetOrigin` | `server/http/csp.js` |

**不要**写 `D:\Stronghold-Protocol`、`C:\Users\<用户名>\...`、`https://<你的域名>` 到代码里。

### 9.4 「刷新生效」还是「重启生效」

| 改动位置 | 生效方式 |
|---|---|
| `public/js`、`public/css`、`shared/`、`data/`、`mm/client.js`、`matchmaker/public/` | 玩家**刷新页面**即可 |
| `server/**`（含 `server/net.js`、`server/lobby.js`、`server/match/**`） | **必须重启节点** |
| `dashboard/server.js`、`ecosystem.config.cjs`、`nginx/conf/nginx.conf` | 重启对应进程 / `nginx -s reload` |

> 🚫 **`data/assets.json` 不能用仓库里的那份覆盖线上！**（2026-11-07 事故）
>
> 线上那份是**各机自己生成**的资源清单：带 `chars[].skins`（皮肤）、语音、以及
> `https://<资源站>/assets/…` 绝对地址，约 **3.7 MB**；仓库里 `data/assets.json` 是
> vanilla 生成物（**1.98 MB，没有 skins**）。直接 `Copy-Item` 过去 = 全服玩家的皮肤消失。
>
> 新增干员 / 素材时，正确做法是**以线上那份为底做合并**（只追加新条目，并同步
> `stats.chars / skills / files / spineModels / bytes` 与 `hash`），再把同一份并进
> `patcher/features/game-core-data/files/data/assets.json`（升级时不丢）。
>
> 同理**不要覆盖**：`data/create-room.json`（建房开关）、`data/room-ttl.json`、
> `data/config.json`、`data/local-assets.json`、`data/local-fx.json` —— 都是各机运行时配置。
> `data/backups.json` 不是各机的（全站一致），可以按仓库覆盖。

**关键陷阱**：`healthz` 的 `build` 字段只覆盖
`public/index.html`、`public/js`、`public/css`、`server/sim`、`shared`、`data`，
**不包含 `server/net.js`、`server/lobby.js`、`server/match/**`**。
所以「所有节点 build 相同」**不能**证明服务端代码已更新。

判断节点是否跑着最新服务端代码，要用**进程启动时间对比 `server/` 目录文件 mtime**：

```powershell
# 进程启动时间
$h = Invoke-RestMethod http://127.0.0.1:3001/healthz
(Get-Date).AddSeconds(-$h.uptimeSec)
# 对照
(Get-ChildItem D:\Stronghold-Protocol\node-1\server -Recurse -Include *.js | Measure-Object LastWriteTime -Maximum).Maximum
```

现成脚本：`tools\_restart-stale.ps1`（只重启 `matches=0` 的旧代码节点）。

### 9.5 改完 `server/` 要分发到 30 个节点（2026-10-27 踩过一次）

`public/css|vendor|assets|i18n|icons`、`data` 是 **junction → `shared/`**，改一处全 30 个节点生效。
但 **`server/`、`public/js/`、`public/dev/`、`public/studio/`、`tools/` 是每个节点各一份，不是 junction**。

```powershell
cd D:\Stronghold-Protocol
node deploy\sync-nodes.cjs --apply   # 分发到 node-2…node-30
node deploy\sync-nodes.cjs           # 复检，必须输出「0 处差异」
```

> **事故经过**：`deploy/_sync-nodes.cjs` 的 `DIRS` 曾刻意排除 `server/`，注释理由是
> 「server 改动要重启节点，不在这里做」。但它其实是唯一的多节点分发手段，于是形成一个陷阱：
> **`server/` 代码永远不会被复制到 2–30 号节点**，那些节点一直跑建服当天（10-25）的版本，
> 重启也拿不到新功能。鸭爵叠加上线时才暴露：node-1 已更新并验证通过，其余 29 个节点
> 连 `meta.js` 都是旧版。已修复（`bf9a7c58`，`DIRS` 加入 `'server'`），脚本入库为
> `deploy/sync-nodes.cjs`，部署根目录改读 `SP_ROOT`。

**注意两个坑**：

1. **`Copy-Item` 会保留源文件的 mtime**。手动复制到各节点后，时间戳看起来还是旧的，
   用「进程启动时间 vs 文件 mtime」判断会误判。用 `deploy/sync-nodes.cjs` 的差异报告
   或内容哈希核对，不要只看时间戳。
2. **`healthz.build` 不能证明服务端已更新**（见 9.4）。前端 `room.js` 之类的改动会立刻下发，
   但服务端逻辑要重启，两层要**分别验收**。

**第三个坑（2026-11-02 修）：备份文件会被当成代码分发到 29 个节点。**

`node-1` 里留着一个 `public/js/assets.js.bak-modified-22h29`（11-01 的备份），
于是每个节点都报「1 处差异」，`--apply` 会把这个 `.bak` 复制到 29 个节点上去。
现在 `_sync-nodes.cjs` 加了排除规则：

```js
const SKIP_REL = /(^|\/)\.|\.bak($|-)|\.bak-|\.orig$|\.swp$|~$|\.log$/i;
// walk() 里：else if (e.isFile() && !SKIP_REL.test(rel)) out.set(rel, full);
```

排除：隐藏文件/目录（`.` 开头）、`*.bak`、`*.bak-*`、`*.orig`、`*.swp`、`*~`、`*.log`。
加完差异从 406 处降到 377 处（正好是本轮真正改的 13 个文件 × 29）。

> **`--apply` 只复制文件，不重启**（脚本注释里写着「复制 ≠ 生效」）。
> 所以它可以在「不重启任何节点」的前提下安全执行 —— 新代码躺在磁盘上，
> 等下次按重启纪律重启时才生效。

### 9.6 新增功能要登记（不要让功能"半丢"）

每加一个本服独有功能，**同一个提交里**必须做两件事：

1. 改动文件归档进 `patcher/features/<feature>/files/` —— `node patcher/check-coverage.mjs` 会检查
2. **在 [patcher/README.md](patcher/README.md) 的「本服新增功能登记表」加一行**：
   功能名、涉及文件、所属补丁、生效方式

**第 2 条没有任何脚本能自动检查。** `check-coverage.mjs` 只能保证「文件进了补丁」，
不能保证「升级时有人记得验收它」。漏登记的功能在升级后变成「代码还在，但没人知道它存在、
也没人验收」——等于半丢。

补丁 README 里还维护着一份「⚠ 已知陷阱」清单（同步漏 `server/`、`build` 字段不覆盖
`server/`、`Copy-Item` 保留 mtime、前后端两层要分别验收），改动相关代码时一并更新。

### 9.7 重启纪律（线上 30 节点）

**硬约束：正在对局的节点一律不动。**

| 判定 | 动作 |
|---|---|
| `matches > 0` | **禁止重启**，等对局结束 |
| `matches = 0`（含开着房间未开局、只有停留页面连接） | 可以重启 |
| 单人局在跑 | 视同有对局，不动 |

重启后要校验 `healthz.ok === true` 且 `uptimeSec` 很小。

**现成工具**：

```powershell
# 只报告：已载入新代码 / 空闲待重启 / 有对局不动
pwsh -File tools\_restart-when-idle.ps1
# 真的重启（会自己再复查一次 matches）
pwsh -File tools\_restart-when-idle.ps1 -Apply
```

#### ⚠ 重启后房间又回来了？那不是没重启成功

房间状态持久化在 Redis 的 `sp:nN:lobby:rooms`（**hash 类型**，`get` 会报 WRONGTYPE，
要用 `hkeys` / `hdel`）。只重启进程的话，服务端启动时会把房间读回内存，`rooms` 数不变，
看起来像「重启了什么都没变」。

```powershell
# 先确认是死房间（无人连接）再删
D:\Redis\redis-cli.exe hkeys sp:n2:lobby:rooms
D:\Redis\redis-cli.exe hdel  sp:n2:lobby:rooms <CODE>
# 然后再重启节点
```

`state/snapshot.json` 通常已经是空的（`{"v":1,...,"rooms":[],"sessions":[]}`），
真正留住房间的是 Redis 那一份。

#### 卡死对局会挡住重启

判据 `sockets === 0 && matches > 0`（有对局但没有任何连接）。
排查：`node tools/find-zombie-rooms.mjs`。真人都断线的房间会在 TTL 后自动回收
（`sweepOldRooms`），但**那需要节点跑着含该修复的代码**，旧代码会一直挂着。

**开放列表**由 nginx 的 `split_clients` / `$sp_cookie_open` 决定：只开放「已重启到最新代码」的节点，
其余关闭。用 `tools\_set-open-nodes.ps1` 重建（会自动校验百分比合计 = 100%）。

### 9.9 服务器必须自启动，**绝不能依赖任何登录会话**（2026-10-27 事故）

> 维护者原话：「不要让我必须启动你我才能启动服务器」
> 以及事后：「把这些记在维护手册上，以后不要出现了」

**这是本手册里优先级最高的一条红线。** 违反它的后果是全体玩家断线，而且当时没有任何自动恢复。

#### 事故经过（完整时间线）

| 时间 | 发生了什么 |
|---|---|
| 某时 | 某个 AI 助手会话里执行了 `pm2 start` 之类的命令 —— 服务器从此**挂在了那个会话下面** |
| 15:13 | 维护者重启那个桌面应用（AI 助手 DSH） |
| 15:13:20 | 那个应用的 shell 被杀 → **pm2 收到退出信号跟着死** → 30 个节点全部消失 |
| 15:13–15:16 | 全体玩家看到「**与服务器的连接已中断，正在重连**」（第 7 次重试） |
| 15:16 | 2 分钟一次的看门狗写了条 `ALERT missing PM2 apps`，然后**什么都不做**（见下） |
| 之后 | 直到有人手动恢复才回来 |

根因两步：

1. **`pm2 Daemon.js` 的父进程 = DSH 的 pwsh shell**。父进程链挂在那个应用下，
   应用一重启，pm2 就跟着死。
2. **当时的看门狗只报警不修复**。`deploy\_stack-watchdog.ps1` 的注释白纸黑字写着：

   ```
   Alert only: this watchdog never starts or restarts nginx / PM2 / game nodes.
   ```

   于是「有监控」= 「有日志」，等于没有。

#### 现在的机制（三层，全部与登录会话无关）

| 层 | 机制 | 作用 |
|---|---|---|
| 1 | 计划任务 `SP-PM2-Resurrect`（SYSTEM，`PT1M`） | **开机触发（延迟 30s）+ 每 1 分钟**运行 `deploy\_start-pm2.ps1`；pm2 守护进程不在就 resurrect |
| 2 | 计划任务 `SP-Stack-Watchdog`（SYSTEM，每 2 分钟） | `deploy\_stack-watchdog.ps1` 现在会**真的修复**：pm2 不在 → 拉起；应用缺失 → 逐个 start；最后 `pm2 save` |
| 3 | `pm2 save` 的进程表 | 任何时刻 resurrect 都能复原 32 个应用 |

角色分工（这是关键）：

```
任务计划程序 (SYSTEM, Session 0)
        │
        └─→ pm2 Daemon → 30 个游戏节点 + matchmaker + dashboard
                ▲
                └── 每 60 秒被 SP-PM2-Resurrect 检查一次

DSH / 终端 / 任何交互式程序  ←  与上面这条链【毫无关系】
```

#### 怎么验证它真的独立（每次改动后都要做）

```powershell
# 1) pm2 必须跑在 Session 0（系统服务会话），而不是 2（桌面会话）
$g = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'pm2[\\/]lib[\\/]Daemon\.js' } | Select-Object -First 1
"SessionId = $($g.SessionId)"     # 必须是 0
# 对比你自己的 shell：应该是 2
"我的 shell SessionId = $((Get-Process -Id $PID).SessionId)"

# 2) 冷杀测试：杀掉 pm2，90 秒内必须自己回来
Stop-Process -Id $g.ProcessId -Force
# 等 60–90 秒后
pm2 list                          # 应该恢复
```

2026-10-27 实测：杀掉 pm2 后 **6 秒**被计划任务拉起，33 个应用全部恢复，30/30 节点响应。

#### ⚠ 脚本以 SYSTEM 运行时特有的两个坑（都踩过，会让自启动"看起来生效其实没有"）

**1. `$env:APPDATA` / `$env:USERPROFILE` 指向 SYSTEM 的目录，不是管理员的**

```
$env:APPDATA = C:\WINDOWS\system32\config\systemprofile\AppData\Roaming
```

npm 全局包不在那里 → 脚本报 `PM2 not found at ...systemprofile...`，任务结果码非 0。
`PM2_HOME` 同理：指错了 `resurrect` 会「成功但什么都没恢复」，比直接失败更难查。

正确做法：**按候选顺序探测**（见 `deploy\_start-pm2.ps1` 顶部的 `$pm2Cmd` / `$env:PM2_HOME` 推导），
或用环境变量 `SP_PM2` / `PM2_HOME` 显式指定。

**2. 先 `ReadToEnd()` 后 `WaitForExit()` 会永久阻塞**

```powershell
# ❌ 错误：子进程不关 stdout 时 ReadToEnd 永不返回，WaitForExit 的超时形同虚设
$out = $p.StandardOutput.ReadToEnd()
$p.WaitForExit(30000)

# ✅ 正确：先等退出（带超时），确认已退出再读流
if ($p.WaitForExit(20000)) { $out = $p.StandardOutput.ReadToEnd() }
else { $p.Kill() }
```

实测后果：计划任务实例卡了 63 秒以上不结束，下一次触发被 `IgnoreNew` 跳过，
**看起来完全像"自启动没生效"**，实际是脚本自己噎死了。

**3. 结果码怎么看**

| 码 | 含义 | 要不要管 |
|---|---|---|
| `0` | 正常结束 | — |
| `267009` / `0x00041301` | 任务正在运行中 | 不用管 |
| `2147946720` / `0x800710E0` | 上一次还没跑完，本次被跳过 | 不用管；**但若每次都这样**，说明脚本卡死了（见第 2 条） |

#### 🚫 绝对不要做的事（红线）

| 禁止 | 原因 | 后果 |
|---|---|---|
| **在 AI 助手 / 终端 / 任何交互式 shell 里跑 `pm2 start` / `pm2 resurrect` / `pm2 reload`** | pm2 会挂在那个会话的进程树下面 | 该应用一重启，**服务器全断** |
| 关掉或删除 `SP-PM2-Resurrect` / `SP-Stack-Watchdog` 计划任务 | 失去自愈能力 | 下次崩溃需人工恢复 |
| 把看门狗改回「只报警、不修复」 | 事故就是这么发生的 | 有监控等于没监控 |
| 让服务器「先手动起一下、以后再做成自启动」 | 临时方案会变成永久 | 迟早再断一次 |
| 用 `pm2 start ecosystem.config.cjs` 做「检查/恢复」 | 它会对**已在跑**的应用逐个 `restartProcessId` | **打断正在进行的对局** |
| 依赖「我手动 resurrect 一下就好」 | 凌晨崩溃时没人在 | 玩家长时间无法游戏 |

#### ✅ 唯一正确的启动方式（三种，任选）

| 方式 | 操作 |
|---|---|
| **双击**（推荐，不用记命令） | 双击部署根目录的 **`启动服务器.bat`** |
| 命令行 | `schtasks /Run /TN "SP-PM2-Resurrect"` |
| 等价脚本 | `powershell -File deploy\start-server.ps1` |

三者都走「计划任务 → SYSTEM → Session 0」这条链，**关掉窗口 / 注销 / 重启桌面应用都不影响**。

`启动服务器.bat` 做的事：调计划任务 → 等 25 秒 → 打印 `pm2 list` 与 30 个节点 + 3080/3090 端口的检查结果。
它只是**触发器**，不是服务器的宿主 —— 这正是它能安全关闭的原因。

#### 🔍 「以后不要出现了」——每次动过运维配置就跑这三条

**第 1 条：确认 pm2 不在任何交互式会话里**

```powershell
$g = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'pm2[\\/]lib[\\/]Daemon\.js' } | Select-Object -First 1

"SessionId = $($g.SessionId)"                 # 必须是 0
"我的 shell = $((Get-Process -Id $PID).SessionId)"   # 应该是 2

# 往上追父进程：必须【不在】任何 Harness / pwsh / explorer 的树里
$cur = Get-CimInstance Win32_Process -Filter "ProcessId=$($g.ParentProcessId)" -ErrorAction SilentlyContinue
for ($i=0; $i -lt 6 -and $cur; $i++) {
  "$($cur.Name) (pid $($cur.ProcessId))"
  $cur = Get-CimInstance Win32_Process -Filter "ProcessId=$($cur.ParentProcessId)" -ErrorAction SilentlyContinue
}
```

**第 2 条：冷杀测试（这是唯一能证明它独立的证据）**

```powershell
Stop-Process -Id $g.ProcessId -Force
# 等 60–90 秒
pm2 list        # 应该自己回来了
```

**第 3 条：确认计划任务还在、还在跑**

```powershell
Get-ScheduledTaskInfo -TaskName 'SP-PM2-Resurrect'   # NextRunTime 要一直更新
Get-ScheduledTaskInfo -TaskName 'SP-Stack-Watchdog'
```

#### 🆘 再出问题时：两分钟定位

按顺序看，第一处「否」就是问题所在：

| 检查 | 命令 | 正常 |
|---|---|---|
| 计划任务存在吗 | `schtasks /Query /TN "SP-PM2-Resurrect"` | 存在 |
| 它最近跑过吗 | `Get-ScheduledTaskInfo -TaskName 'SP-PM2-Resurrect'` | `NextRunTime` 持续更新 |
| 跑了但没效果？ | `Get-Content logs\pm2-resurrect.log -Tail 10` | 有 `start-pm2 done` |
| 日志报 `PM2 not found`？ | 见上面「SYSTEM 路径坑」 | — |
| 任务实例堆积？ | `Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" \| ? CommandLine -match '_start-pm2'` | 0 个（有则说明卡死，见 `ReadToEnd` 坑） |
| 看门狗有动手吗 | `Get-Content logs\stack-watchdog.log -Tail 10` | 有 `PM2 daemon is down -> resurrect`，不是只有 `ALERT` |

#### ✅ 「重启节点」这个动作本身是安全的（2026-10-27 实测确认）

维护者问过：「你确认重启的进程不是在你的进程中的。」**确认，实测数据如下。**

**关键区别**（这是整件事的核心）：

| 动作 | 谁 fork 新进程 | 结果 |
|---|---|---|
| 在交互式 shell 里 `pm2 start` / `pm2 resurrect` | **shell** 拉起 pm2 守护进程 | pm2 挂在该会话下 → **会话死 = 服务器死**（事故就是这么来的） |
| `pm2 restart node-N` / `pm2 startOrReload` | **pm2 守护进程自己** | 新进程父进程永远是 pm2 → **与会话无关** |

`pm2 restart` 的命令行客户端只是个**临时进程，发完指令就退出**，它不持有任何应用。

**实测（2026-10-27）**：

```
重启前  node-2 pid=30196  父=33768(pm2)  SessionId=0
执行    pm2 restart node-2 --update-env      ← 由 AI 助手会话发起
重启后  node-2 pid=30384  父=33768(pm2)  SessionId=0   ← 父进程没变
对比    我的 shell pid=31876  SessionId=2
```

新进程的父进程仍然是 pm2，**不是发起命令的会话**。

**完整进程树**：

```
任务计划程序 (SYSTEM, Session 0)
   └─ pm2 Daemon (33768, Session 0)   ← 父进程已退出，完全脱离启动者
        ├─ node-1 … node-30  (33 个应用, Session 0)
        ├─ matchmaker
        └─ dashboard

executive shell / AI 助手 (Session 2)  ← 只是「发命令的手」，不持有任何进程
```

**随时可以自查**（三条命令）：

```powershell
# 1) pm2 是否在 Session 0
$g = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'pm2[\\/]lib[\\/]Daemon\.js' } | Select-Object -First 1
"pm2 SessionId = $($g.SessionId)"        # 必须是 0

# 2) 有没有游离的 node 进程（不挂在 pm2 下）
$all = Get-CimInstance Win32_Process -Filter "Name='node.exe'"
$all | Where-Object { $_.ParentProcessId -ne $g.ProcessId -and $_.ProcessId -ne $g.ProcessId } |
  ForEach-Object { "⚠ 游离: pid=$($_.ProcessId) parent=$($_.ParentProcessId)" }
# 应该没有任何输出

# 3) 重启后复查：新进程的父进程必须还是 pm2
pm2 restart node-N --update-env
$c = Get-NetTCPConnection -LocalPort (3000+N) -State Listen
(Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)").ParentProcessId   # 必须 = $g.ProcessId
```

**结论**：AI 助手 / 终端里执行 `pm2 restart` **完全安全**；危险的是 `pm2 start` / `pm2 resurrect`
（首次拉起守护进程）。这就是为什么本手册要求启动一律走「双击 `启动服务器.bat`」或计划任务。

#### 9.9b 2026-11-22：`pm2 update` 把进程表清空，30 节点下线 53 分钟（玩家「网页进不去」）

**症状**：全站打不开。`netstat` 里 3001–3030 全部没有监听，`pm2 list` 只剩 `pm2-logrotate` 一个模块。

**时间线**：

| 时间 | 发生了什么 |
|---|---|
| 20:40:04 | 有人执行了 `pm2 update`（父进程启动后立即退出；PSReadLine 历史里**没有**这条命令 → 不是那个控制台敲的） |
| 20:40:08 | `dump.pm2` 被重写成 **0 个应用**（实测 `dump.pm2 应用数: 0`） |
| 20:40:12 | 新守护进程起来，只有 `pm2-logrotate`；30 节点 + matchmaker + dashboard 全部不存在 |
| 20:40–21:33 | 看门狗**每分钟**都跑，每分钟都写 `ALERT only 1/32 apps visible -> treated as a read problem, skip` —— **什么都不做** |
| 21:33 | 玩家反馈「网页进不去」 |
| ~21:40 | 手工恢复：kill 卡住的 `pm2 update` → `pm2 start ecosystem.config.cjs --update-env` → `pm2 save`（dump 重建为 396 KB） |
| 21:41 | 30 个节点 + matchmaker + dashboard 全部 online；站点 HTTP 200 |

**两层根因**：

1. **`pm2 update` 会重写 `dump.pm2`**。它先杀守护进程、再从 dump 重建；这次 dump 被写成空的，
   于是「恢复」等于「什么都不恢复」。危险级别与 `pm2 start` / `pm2 resurrect` 相同，
   但旧版 AGENTS.md 只写了后两个。
2. **看门狗把「应用真的没了」误判成「读取抖动」**。旧保护是 `if ($online.Count -lt expected/2) { 跳过 }`
   —— 本意是防止 `pm2 jlist` 间歇性失败时全量重启，但它对「真的只剩 1 个应用」和「读失败」给出同一个结论，
   于是 53 分钟无人修复。

**修法**（提交 `52e1ccb5` 及后续）：`deploy/_start-pm2.ps1` 连续读 3 次 jlist ——
稳定地少（3 次都是 1/32）= 应用真的没了 → 补启动 + `pm2 save` 重建 dump；
两次读数之间变化 = 抖动 → 跳过（保留原保护）。补启动前再用 `pm2 describe <name>` 逐个确认，
避免把正在跑的应用重启掉（那会打断玩家对局）。

干跑验证（把 `$pm2Cmd` 换成 stub、强制 `$online` 只剩 1 个）：日志出现
`APPS GONE: only 0/32 visible on 3 stable reads -> starting the missing ones (NOT a read problem)`，
不再走 skip；正常情况（32 个都在）仍是 `all 32 apps online, nothing to do`。

**以后怎么避免**：

| 想做的事 | 正确做法 |
|---|---|
| 升级 pm2 本体 | `npm i -g pm2`，再逐台 `pm2 restart node-N --update-env`。**不要** `pm2 update` |
| 备份进程表 | `pm2 save`（确认 `dump.pm2` 非空）；它同时留 `dump.pm2.bak` |
| 全站打不开 | 先 `pm2 list` 看是不是只剩 logrotate → 是的话按上面「手工恢复」三步走，先别急着查 nginx |

**证据留存**：`dump.pm2 应用数: 0 / 修改时间 20:40:08` 是这次事故的硬证据；恢复后 dump 为 396 827 字节、
含 `matchmaker`。维护前建议先 `Copy-Item dump.pm2 dump.pm2.$(Get-Date -f yyyyMMdd-HHmm)`。

#### 9.9c 进程创建审计：以后能查到「是谁执行了这条命令」（2026-11-22 开启）

§9.9b 那次事故里有个更糟的副作用：**查不到是谁执行的 `pm2 update`**。
安全日志的 4688（进程创建）一条都没有 —— Windows 默认**关闭**这个子类别的审计。

当天开启了三项（维护者同意，属系统策略变更）：

| 项 | 设置 | 为什么 |
|---|---|---|
| 审核进程创建 | `auditpol /set /subcategory:"{0CCE922B-69AE-11D9-BED3-505054503030}" /success:enable` | 产生 4688 事件（账户 + 新进程 + **父进程** + 命令行） |
| 记录命令行 | `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System\Audit` 的 `ProcessCreationIncludeCmdLine_Enabled = 1`（DWORD） | 不开这一项的话，4688 里**只有进程名，没有参数** —— 也就分不出 `pm2 update` 和 `pm2 list` |
| 安全日志容量 | 20 MB → **512 MB**（`Get-WinEvent -ListLog Security` 设 `MaximumSizeInBytes`） | 原来是 Circular，20 MB 在开启审计后**几小时就会被冲掉**，等于白开 |

验证过（22:11）：跑一个带唯一参数的进程，4688 里能读到
账户 `Administrator\LUOBOMIAO`、新进程 `D:\nodejs\node.exe`、父进程 `pwsh.exe`、
命令行原文 `"D:\nodejs\node.exe" -e process.exit(0) SPAUDIT2-MARKER-9F3`。

**取证怎么用**（新增脚本 `deploy\find-process.ps1`）：

```powershell
powershell -File deploy\find-process.ps1 -Pattern "pm2"              # 最近 12 小时
powershell -File deploy\find-process.ps1 -Pattern "pm2 update" -Hours 24
powershell -File deploy\find-process.ps1 -Pattern "node.exe" -Hours 1 -Limit 40
```

输出每条：时间、账户、新进程、**父进程**、命令行。审计没开时脚本会先警告
（「查不到」≠「没发生」）。

注意两点：

1. **审计策略会持久**（auditpol 写注册表，重启仍在）；但如果以后有组策略覆盖「审核进程创建」，
   要在策略刷新后用 `auditpol /get /subcategory:"{0CCE922B-69AE-11D9-BED3-505054503030}"` 复查一次。
2. **代价**：每个进程一次事件。512 MB ≈ 十几万条，按本机日常量能留几天；要更久就把容量再调大
   （现在 C: 还有 59 GB 空闲），或改成 `AutoBackup` 归档。

#### 9.9d 为什么 Security 日志不能放 D 盘，以及我们怎么把证据放到 D 盘（2026-11-22）

维护者问：「可以移到 D 盘吗？」—— **日志文件本体不能移。**

`Security.evtx` 的路径是 Windows 写死的：`%SystemRoot%\System32\Winevt\Logs\Security.evtx`，
由 LSA 持有；`wevtutil sl Security /lfn:D:\...` 会被拒绝。
**只有自己新建的日志**（`New-WinEvent` 那个 `New-EventLog`/`wevtutil im` 机制）才能指定到别的盘。
实测本机 `Get-WinEvent -ListLog Security` 的 `LogFilePath` 就是那个固定路径。

所以采用等价方案：**活日志留 C: 当滚动缓冲，定期快照到 D: 归档**。

| 环节 | 设置 |
|---|---|
| 活日志 | `C:\Windows\System32\Winevt\Logs\Security.evtx`，上限 512 MB / Circular（实测占用 31 MB） |
| 归档 | `deploy\archive-security-audit.ps1` → `D:\Stronghold-Protocol\logs\security\Security-<yyyyMMdd-HHmmss>.evtx` |
| 保留 | 默认 **180 天**（`-KeepDays`；维护者 2026-11-23 从 30 天调上来），超期自动删；每次运行追加 `archive.log` |
| 计划任务 | `SP-Audit-Archive`（SYSTEM，每天 03:00，隐藏窗口） |

快照是**完整的 .evtx 事件日志**，可以直接查：

```powershell
# 查某天的归档里 4688 都跑了什么
powershell -File deploy\find-process.ps1 -File "D:\Stronghold-Protocol\logs\security\Security-20261122-2329.evtx" -Pattern "pm2"

# 或者直接用 Windows 自带命令
Get-WinEvent -Path "...\Security-20261122-2329.evtx" -FilterXPath "*[System[(EventID=4688)]]" -MaxEvents 20
```

实测（23:29）：快照 31.07 MB，`Get-WinEvent -Path` 能查到 4688 且带命令行；
`find-process.ps1 -File ... -Pattern SPAUDIT2-MARKER` 正确打印了「新进程 / 父进程 / 命令行」。

**空间估算**：单份 ~31–36 MB，每天 1 份 → 180 天约 **5–6 GB**（D 盘 671 GB 空闲，足够）。

**如果以后 D 盘也想省空间**：把 `-KeepDays` 调小、或给任务加 `-WhatIf` 只算不写；
但注意**归档是唯一的长期证据**（C: 的活日志是 Circular，写满就覆盖）。

#### 9.9e 进程审计日志**落在 D 盘**（2026-11-23，维护者：「我要把日志放在 D 盘中，而不是调整它的上限」）

维护者要的是「日志文件在 D 盘」，不是「把 C: 的日志上限调小」。`Security.evtx` 本体移不了（§9.9d），
所以这里让 **D 盘成为正式日志落点**：把 4688 增量采集到一个**纯文本、可 grep** 的日志里。

| 角色 | 位置 | 说明 |
|---|---|---|
| 滚动缓冲（Windows 管） | `C:\Windows\System32\Winevt\Logs\Security.evtx`，512 MB / Circular | 不调整上限，维持原样 |
| **正式日志（我们的）** | **`D:\Stronghold-Protocol\logs\security\process-audit-<yyyyMMdd>.log`** | 一行一条 JSON，可 grep |
| 全量快照 | 同目录 `Security-<yyyyMMdd-HHmmss>.evtx` | 保留原始 .evtx，便于 `Get-WinEvent -Path` |

两条计划任务（都是 SYSTEM + 隐藏窗口）：

| 任务 | 频率 | 作用 |
|---|---|---|
| **`SP-Audit-Collect`** | **每 5 分钟** | `deploy\collect-process-audit.ps1`：把新的 4688 追加进 D 盘的 `process-audit-*.log` |
| `SP-Audit-Archive` | 每天 03:00 | `deploy\archive-security-audit.ps1`：整份 Security 快照成 .evtx（保留 180 天） |

**日志格式**（一行一条，JSONL）：

```json
{"t":"2026-11-23 00:15:26","rid":1233724,"user":"LUOBOMIAO\\Administrator","pid":"13404","proc":"D:\\nodejs\\node.exe","ppid":"134096","parent":"C:\\Program Files\\PowerShell\\7\\pwsh.exe","cmd":"\"D:\\nodejs\\node.exe\" .cache\\make-collector.mjs"}
```

字段：`t` 时间、`rid` 事件 RecordId、`user` 账户、`pid`/`proc` 新进程、`ppid`/`parent` **父进程**、`cmd` 命令行。

**怎么查**：

```powershell
# 谁跑过 pm2（D 盘的正式日志，直接 grep）
Select-String -Path D:\Stronghold-Protocol\logs\security\process-audit-*.log -Pattern "pm2 update"

# 用现成脚本（自动解析 JSONL，打印新进程/父进程/命令行）
powershell -File deploy\find-process.ps1 -Pattern "pm2"
```

**可靠性设计**：

- **增量不重复**：状态文件 `.last-collected.json` 记 `lastId`（RecordId），每次只取更大的；实测 2608 行 / 2608 个唯一 rid / 0 重复。
- **不丢**：采集间隔 5 分钟，C: 缓冲 512 MB（按实测 4688 约 150 MB/天 ≈ 3 天）—— 缓冲远大于间隔。
- **首次回填**：`-BackfillHours N` 可以补采（第一次跑时补了 1 小时 = 7369 条）。
- **保留**：D 盘 `process-audit-*.log` 默认 180 天，按日期分文件，删旧文件不影响当天。
- **失败不阻断**：脚本不写 pm2，纯文件操作；任务每 5 分钟重试一次。

实测（2026-11-23 00:16 起）：`collected 7369 event(s)` → 5 分钟后 `collected 626 event(s)`，
D 盘 `process-audit-20261122.log` 2.44 MB / `process-audit-20261123.log` 0.89 MB。

#### 9.9f 手工改 Redis 里的中文**会乱码**：用 RESP，别走 redis-cli 参数（2026-11-23 踩到）

背景：修深潜排行榜的旧记录（去掉 AI 行 + 把 `ursusShip` 换成「乌萨斯」）时，第一版脚本用
`execFileSync('redis-cli', ['HSET', key, member, json])` 写回，结果**所有中文变成乱码**：

```
叶   → Ҷ        乌萨斯 → ����˹
```

**原因**：Windows 上 Node 把参数按 UTF-16 交给子进程，而 `redis-cli.exe` 是 C 程序，
用 **ANSI 代码页（本机 GBK）** 取 `argv` —— UTF-8 中文在那一层就被转坏了。
（服务端自己写 Redis 不受影响：`server/persist/valkey.js` 是 Node 直连发 RESP，全程 UTF-8。）

**正确做法**（脚本见当时的 `.cache/rewrite-board-resp.mjs`，要点）：

```js
// 自己拼 RESP，值走原始 UTF-8 字节
const parts = [`*${args.length}\r\n`];
for (const a of args) { const b = Buffer.from(String(a), "utf8"); parts.push(`$${b.length}\r\n`, b, "\r\n"); }
sock.write(Buffer.concat(parts.map(p => typeof p === "string" ? Buffer.from(p, "utf8") : p)));
```

或者用 `redis-cli -x HSET key field`（值从 **stdin** 读，stdin 是二进制安全的 UTF-8）。

**还有第二个坑（同一次踩到）**：`redis-cli ZREVRANGE ... WITHSCORES` 的输出在 Windows 是
`\r\n`，按 `\n` 切分后 member 末尾带 `\r` → `HGET` 全部查不到（当时表现为「51 条全部无明细」）。
读的时候要 `split(/\r?\n/)` 并 `.trim()`。

**规律**：手工脚本读写 Redis 时，**读**要处理 CRLF，**写**要绕开 ANSI 参数转换。
改完一定用**接口**复核（`/api/dive/board?version=…`）而不是只看 redis-cli 的回显。

#### 9.9g 30 台节点全部「等待重启」：`shared/node_modules` 被 `npm install` 清空（2026-11-26）

**症状**：维护者跑了 `启动服务器.bat`，控制台**所有节点都不在线**。

**真相**（不是启动脚本的问题、也不用一直开着窗口）：

```
pm2: node-1 waiting restart（重启 311 次）、node-2 waiting restart（348 次）…
端口 3001–3030 一个都没监听；dashboard(3080)/matchmaker(3090) 正常
pm2 logs node-1 → ERR_MODULE_NOT_FOUND: Cannot find package 'ws'
                    imported from node-1serverhttpwebsocket.js
```

**根因**：30 台节点的 `node-N\node_modules` **全部是 junction → `shared\node_modules`**（实测 30/30），
而 `shared\package.json` 当时**只声明了 mysql2**。npm 会把「package.json 里没声明、但 node_modules 里存在」
的包当作 extraneous **删除** —— 于是任何一次在 `shared\` 里执行 `npm install`（哪怕只是想装一个包），
都会把 `ws` / `preact` / `pixi` / `three` / `htm` / `acorn` / `ses` 一起清掉，
30 台节点随即在同一秒集体崩溃重启，控制台全红。

**证据**：`shared\node_modules` 的修改时间是 `2026-11-26 10:09:45`（启动前后），
内容为 **0 个顶层包**；`node-1\package.json` 明确依赖 `ws@^8.22.0` 等 8 个包。

**修复**：

| 步骤 | 内容 |
|---|---|
| ① 装回依赖 | `cd shared && npm install --no-save --no-audit --no-fund htm pixi-spine pixi.js preact ses three ws acorn mysql2`（实测 94 个包、约 1 分钟） |
| ② 补全声明 | `shared\package.json` 的 `dependencies` 里补齐**全部** 9 个包（原来只有 mysql2）—— 否则下次 `npm install` 又会被删 |
| ③ 启动前自检 | `deploy\_start-pm2.ps1` 现在先看 `shared\node_modules\ws` 在不在；不在就 `ALERT` + 自动 `npm install`（30 分钟内只试一次） |

修好后：`node-1..30` 全部 online，`pm2 list` 显示 `all 32 apps online, nothing to do`，控制台 `30/30`。

**为什么 `启动服务器.bat` 的窗口不用一直开着**：它调用计划任务 `SP-PM2-Resurrect`（SYSTEM + Session 0），
pm2 守护进程与窗口无关 —— §3.5。窗口关掉不影响服务器；反过来，**窗口开着也不会让崩溃循环的节点起来**。

**以后要记住**：`shared/` 不是普通目录，它是 30 台节点共用的依赖根。在 `shared/` 里跑 npm 命令前，
先确认 `shared\package.json` 声明的依赖 ≥ `node-N\package.json` 的依赖集。

#### 9.9h 部署闸门：`sync-nodes --apply` 之前先比对 repo-sync 与 node-1（2026-11-28）

**为什么要有这道闸门**：`deploy/sync-nodes.cjs` 的参照物是 **node-1**，不是 `repo-sync`：

```js
const ref = {};
for (const d of DIRS) ref[d] = walk(path.join(ROOT, 'node-1', d));   // ← 拿 node-1 当模板
```

所以「改了 `repo-sync`、忘了拷到 `node-1`」时，它会**照报「0 处差异」**，而 30 台跑的全是旧代码。
这个坑已经踩过三次：

| 时间 | 漏掉的改动 | 后果 |
|---|---|---|
| 2026-11-18 | `server/match/match/echoPhase.js` 的盟约投影修复 | 30 台全没生效，`sync-nodes` 一直报 0 差异 |
| 2026-11-28 | `matchmaker/server.js` 的 humans 口径 | 只改了部署根，后来被仓库版本覆盖回去 |
| 2026-11-28 | `settle.js`（少 13 行回退）、`screenFit.js`（少 28 行钳制修复） | **node-1 一直在跑旧代码**，闸门接上当天就查出来了 |

**现在的行为**：

```powershell
node deploy/sync-nodes.cjs                        # 只读报告（不拦，行为同以前）
node deploy/sync-nodes.cjs --apply                # ← 先跑闸门，不一致就中止
node deploy/sync-nodes.cjs --apply --skip-drift   # 显式跳过（输出里留痕）
```

不一致时的输出（实测）：

```text
✗ repo-sync 与 node-1 不一致 —— 拒绝分发（否则 2–30 台会继续跑旧代码）。
  修法：把上面列出的文件拷到 node-1，然后再跑本脚本。
  确实要先分发（node-1 故意不同时）可加 --skip-drift，但请说明原因。
已中止，没有复制任何文件。
```

**放行项**（`deploy/check-node1-drift.mjs` 的 `INTENTIONAL`，两处刻意不同，不是漏洞）：

| 文件 | 为什么不同 |
|---|---|
| `data/assets.json` | 生成本地素材清单的摘要文件，两地各自生成 |
| `data/create-room.json` | 公开仓库默认**关闭建房**（`{"enabled":false}`），生产是开放的（`true`） |

> ⚠ 加放行项必须写明理由，否则下次它会被当成噪音，闸门就白做了。

**闸门接上当天就抓到的两处真实漂移**（已修，node-1 现与仓库一致）：

| 文件 | 差异 | 判定依据 |
|---|---|---|
| `server/match/match/settle.js` | node-1 多 13 行（乌萨斯临时层自动并入永久层） | 仓库有 `1f47b318 回退临时层自动并入` → 仓库是新的 |
| `public/js/ui/screenFit.js` | node-1 少 28 行（`clampFitToViewport` 异形屏钳制） | 仓库有 `db65f46d 异形屏适配锁死修复` → 仓库是新的 |

判定方向的方法：`git log --oneline -1 -- <file>` 看仓库那份的最后一次改动，再对照 node-1 的 mtime / 行数。

**正确的部署顺序**（三步，一步都不能省）：

```powershell
# ① 在仓库里改：D:\Stronghold-Protocol\repo-sync
# ② 拷到 node-1（闸门会检查这一步）
Copy-Item repo-sync\server\lobby.js node-1\server\lobby.js -Force
# ③ 分发 + 确认 0 差异
$env:SP_ROOT='D:\Stronghold-Protocol'
node deploy/sync-nodes.cjs --apply
node deploy/sync-nodes.cjs          # 必须看到「完成：共 0 处差异」
```

> 复制 ≠ 生效：`server/**` 的改动要 `pm2 restart node-N --update-env` 才载入；
> `public/**` 刷新页面即生效。**有玩家在局里的节点不能重启**，等空闲再动。

**踩过的额外教训**：测试 `--skip-drift` 时我往 `node-1\server\http\config.js` 里加了一行测试标记，
紧接着的两次 `--apply` 把它分发到了全部 30 台。事后逐台覆盖恢复并核对。
→ **不要在 node-1 里留任何测试痕迹**；要测闸门就用一个临时文件，测完立刻删。

#### 相关文件

| 文件 | 作用 |
|---|---|
| `deploy\_start-pm2.ps1` | 以 SYSTEM 身份启动/恢复 pm2，幂等（已在跑就不重复启动）。**连续 3 次稳定地少才动手**（§9.9b），补启动前用 `pm2 describe` 逐个确认 |
| `deploy\_stack-watchdog.ps1` | 每 2 分钟的看门狗，会自动修复；**永不 `resurrect` 去补缺失应用**（详见 §9.12） |
| `deploy\restart-watch.ps1` | 每 10 分钟的重启巡检，比对运行时长，只要变小就记 `RESTART DETECTED`（§9.12） |
| `deploy\server-watchdog.ps1` | 旧看门狗脚本；对应任务 `Stronghold-Server-Watchdog` 已 **Disabled** |
| `logs\stack-watchdog.log` | 看门狗的处置记录（`PM2 daemon is down -> resurrect` 等） |
| `logs\pm2-resurrect.log` | `_start-pm2.ps1` 的日志 |
| `logs\restart-watch.log` | 重启巡检记录；排查「玩家说一直在重启」先看这个 |

> ⚠ 计划任务 `Stronghold-Server-Watchdog` 已禁用（它曾以 `Interactive` 身份每分钟在你的
> 桌面会话启动 PowerShell，窗口会闪）。它的 nginx 抢救职责已并入 `_stack-watchdog.ps1`。

**绝不能**因为节点不在开放列表就把 `sp_route` cookie 改派走——那会让正在对局的玩家断线重连后
回不到原节点，表现为「回不到对局」。`sp_route` 必须无条件尊重，开放列表只管没有 cookie 的新访客。

### 9.10 日常运维：双击 `运维.bat`，不用记命令（2026-10-27 新增）

> 维护者原话：「能不能都写成脚本让我操作呢」「不能我直接点击某个脚本就开启吗一定要输入命令吗」

部署根目录的 **`运维.bat`** 打开一个菜单，把日常动作都收敛成「选数字」：

| 菜单 | 做什么 | 有副作用吗 |
|---|---|---|
| 1 | 服务器总览：30 节点响应 / 房间 / 对局 / 在线人数，每节点标 `新`(已载新代码) 或 `旧`，外加 nginx、pm2、网站状态 | 无（只读） |
| 2 | 列出「跑旧代码 + `matches = 0`」的节点，即**现在就能重启**的那些；标出有对局不能动的 | 无（只读） |
| 3 | 重启上面那些空闲节点（`pm2 startOrReload --only …`，逐个复查 `matches` 后再动） | 会断线 1–2 秒 |
| 4 | 把 nginx 开放列表改成「所有已跑新代码的节点」（调 `tools\_set-open-nodes.mjs`，自动备份 + `nginx -t` + 失败回滚） | 只影响新访客 |
| 5 | 重启 nginx（走计划任务 → SYSTEM → Session 0，清理残留 worker） | 断线 1–2 秒 |
| 6 | PM2：经计划任务启动/恢复（**绝不**在菜单里直接 `pm2 start`）、查看列表 | 见 9.9 红线 |
| 7 | 日志：素材加载失败、最慢的素材、nginx 启动日志、看门狗日志、单节点错误日志 | 无（只读） |

**菜单只会「先报范围、再确认」**：3/4/5 都先打印将被影响的节点与对局数，输入 `y` 才执行。
只读项（1/2/7）随便点，任何情况下不会改东西。

#### 两个必须记住的实现细节（都踩过）

**1. `pm2` 必须用 `pm2.cmd`，不能用 `pm2.ps1`**

`pm2.ps1` 会重新切分参数，`--only node-5,node-29` 传不进去，`startOrReload` 退化成
**无参数调用 = 重启全部 30 个节点**。菜单里用 `Get-Pm2` 固定取 `%APPDATA%\npm\pm2.cmd`。
手动敲命令同理：**在 PowerShell 里写 `pm2.cmd`**，或用 `cmd /c pm2 …`。

**2. 双击 `.bat` 跑的是 Windows PowerShell **5.1**，不是 pwsh 7**

5.1 没有 `??`（空合并）运算符。第一次写完就因为这个**整个脚本解析失败、菜单根本打不开**，
但在 pwsh 7 里 `Parser::ParseFile` 是通过的——**所以不能用 pwsh 7 验证**。

```powershell
# 验证 .ps1 能在 5.1 下解析（改过 deploy\*.ps1 后必须跑这条）
& "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -Command `
  "`$e=`$null; [void][System.Management.Automation.Language.Parser]::ParseFile('<路径>',[ref]`$null,[ref]`$e); `$e"
# 无输出 = 通过
```

同理不要用 `-Parallel`、`??`、`?:`、`Get-Content -AsByteStream` 等 7 才有的语法。
所有 `deploy\*.ps1` 还必须存成 **UTF-8 with BOM**，否则 5.1 会把中文读成乱码。

#### 新增节点的标准动作（照着做就不会漏）

```
菜单 2 看谁能动  →  菜单 3 重启它们  →  菜单 4 更新开放列表  →  菜单 1 复查（代码列全变「新」）
```

**顺序不能反**：先重启、后开放。反过来会把新玩家导到还在跑旧代码的节点上（维护者的红线：
「把可以更新重启的节点对外开放，不能重启更新的节点不对外开放」）。

#### 相关文件

| 文件 | 作用 |
|---|---|
| `运维.bat` | 双击入口（ASCII 文件名 + 调 `deploy\ops-menu.ps1`） |
| `deploy\ops-menu.ps1` | 菜单本体，UTF-8 BOM，兼容 PowerShell 5.1 |
| `tools\_set-open-nodes.mjs` | 安全改写 nginx 开放列表（Node 写，不产生 BOM；备份 + `nginx -t` + 失败自动还原） |
| `tools\restart-nginx.mjs` | 报告 / `--apply` 重启 nginx，重启后校验所有进程 SessionId = 0 且 HTTPS 200 |
| `tools\_restart-when-idle.ps1` | 命令行版「重启空闲节点」，但**判断新旧只看 `lobby.js` mtime**，改过别的文件会误报「已载入新代码」 |

> ⚠ `tools\_set-open-nodes.ps1` 是**废弃**的旧版：`Set-Content -Encoding UTF8` 会给 `nginx.conf`
> 加 BOM，导致 `nginx: [emerg] unknown directive "﻿worker_processes"`。只留作参考，不要用。

#### 同样的功能也在节点控制台里（网页版，2026-10-27 整合）

> 维护者原话：「那你把他整合进节点控制台吧」

打开 **`http://127.0.0.1:3080/#ops`**（节点控制台 →「防护与日志」标签页最下面的「运维」块），
不用开终端就能做同样的事：

| 界面 | 对应菜单 | 说明 |
|---|---|---|
| `19 / 30 个节点已跑最新代码` + 代码时间 | 菜单 1 | 口径与脚本一致：**进程启动时间 ≥ `server/` 下最新 .js 的 mtime** 才算新代码 |
| 「可以重启的节点」绿色标签 | 菜单 2 | 逐节点显示房间数/连接数；下面黄色一行列出「跑旧代码但正在对局，不能动」的节点及局数 |
| 「重启这 N 个空闲节点」 | 菜单 3 | 弹窗列出节点名 + 影响，确认后执行 |
| 「更新 nginx 开放列表」 | 菜单 4 | 弹窗确认；调同一个 `tools\_set-open-nodes.mjs`（备份 / `nginx -t` / 失败回滚） |
| 「当前开放 N 个；已跑新代码 M 个」 | — | 若出现 `⚠ 有旧代码节点还开着` 就是违反了红线，要立刻处理 |

后端是 `dashboard/server.js` 的三个接口：`GET /api/ops/state`、`POST /api/ops/restart-idle`、
`POST /api/ops/open-list`（两个 POST 都**必须**带 `confirm: true`，否则 400）。

**三道防误伤的闸**（网页版比命令行更需要，点错一下就可能打断对局）：

1. 前端弹窗确认，列出具体节点名和影响；
2. 后端要求 `confirm: true`；
3. 执行前**再逐个 `probe()` 复查 `matches === 0`**，有变化就剔除并在结果里报 `skipped`。

> 控制台标签页支持 hash 直达：`#overview` / `#match` / `#settings` / `#ops`。

**改了 `dashboard/` 之后必须同步并重启 dashboard**：

```powershell
Copy-Item dashboard\server.js, dashboard\public\app.js, dashboard\public\index.html repo-sync\dashboard\ -Force
pm2.cmd restart dashboard --update-env     # 注意是 pm2.cmd，不是 pm2.ps1
```

`dashboard/` 在仓库里也是**独立一份**（不是 junction），漏同步就会「线上改了、仓库没改」。
dashboard 重启不影响任何对局（它只读 `pm2 jlist` 和各节点 `/healthz`）。

#### ⚠ 踩过的坑：pm2 的 ecosystem 路径必须写绝对路径

整合当天，面板点「重启空闲节点」后显示：

```
已重启 1 个: 8
[PM2][ERROR] File ecosystem.config.cjs not found
```

**一行字两个错**：

1. **`ecosystem.config.cjs` 是相对路径** —— pm2 相对**调用进程的 cwd** 找文件。
   dashboard 被 pm2 从别的目录拉起，cwd 不是部署根，于是根本找不到。
   后果是 `startOrReload` 什么都没做，**节点重启失败**。
2. **失败却报「已重启」** —— 结果里 `notify` 那行是硬编码的成功文案，
   没看 pm2 的退出码/输出。维护者以为自己点成功了，实际一个节点都没动。

正确写法（`dashboard/server.js` 与 `deploy/ops-menu.ps1` 都已改）：

```js
const eco = path.join(BASE, 'ecosystem.config.cjs');          // 绝对路径
execFile(process.execPath, [PM2_JS, 'startOrReload', eco, '--only', names, '--update-env'],
  { cwd: BASE }, (err, out, errOut) => {
    if (err || /\[PM2\]\[ERROR\]/.test(out)) { /* 报失败，且【不要】pm2 save */ }
  });
```

**三条通用规则**（以后再写运维脚本都适用）：

- 调 pm2 一律：**绝对路径的 ecosystem + 显式 `cwd` + 检查退出码/`[PM2][ERROR]`**；
- **失败时不要 `pm2 save`** —— 那会把一个可能不对的进程表固化下来；
- 重启后要**复查**：节点响应了吗？`fresh` 变 true 了吗？没起来就必须报出来，
  不能只说「已重启」。

> 当天实测：点出这个错误的是一次针对 node-8 的误点，但 node-8 **实际没有重启**
> （`uptime` 仍是 8000+ 秒、`matches` 也没断），所以没有玩家受影响 —— 因为
> `startOrReload` 在报错前就退出了。这也说明「报错时绝不能显示成功」有多重要。

### 9.12 玩家反馈「一直在重启」——2026-10-28 连环事故

> 维护者原话：「玩家反馈一直在重启，你看看你改了什么」

当天下午连续修了三轮，每一轮都以为找到根因了，下一轮又冒出来。
**根因是一条链：两个服务抢同一个端口 → 一个无限崩溃循环 → 看门狗读不到状态就全量重启。**

#### 症状与定位方法（下次照着走）

| 要确认的事 | 怎么看 | 判据 |
|---|---|---|
| 服务端到底有没有重启 | `healthz` 的 `uptimeSec`；或 `logs\restart-watch.log` | 运行时长**变小** = 重启过 |
| pm2 有没有重启过某个应用 | `pm2 jlist` 的 `restart_time` | 计数字段只增不减，看它有没有涨 |
| PM2 里有没有崩溃循环的应用 | `pm2 jlist` 里 `status` 不是 `online` 的 | `errbackoff`/`waiting restart` = 崩溃循环 |
| 谁在动进程 | `logs\pm2-resurrect.log`、`logs\stack-watchdog.log` | 出现 `start node-XX` / `resurrect` 就是它 |

**最有用的一条**：`restart_time` 几百上千次 = 有个应用在崩溃循环，别去别处找。

#### 第 1 环：`nginx-gateway` 崩溃循环 4321 次

为了满足「nginx 不能挂在用户会话下」，2026-10-27 把 nginx 改成由计划任务
`SP-Nginx-Start` 以 SYSTEM 身份启动，**但没有停掉 pm2 里的 `nginx-gateway`**
（它本是原作者设计用来托管 nginx 的 wrapper，跑 `nginx\run-nginx.mjs`）。

结果两个都想占 443：

```
SP-Nginx-Start (SYSTEM) → 占用 443 ✅
nginx-gateway (pm2)     → bind 失败 → autorestart 重试 → 失败 → …
                          实测崩溃 4321 次
```

**修法**：`pm2 delete nginx-gateway`，并从 `ecosystem.config.cjs` 删掉定义
（只停进程不够 —— `resurrect` 会把它拉回来）。代码里留了注释说明**不要加回去**。

#### 第 2 环：看门狗读不到 pm2 状态 → `resurrect` 全量重启

`deploy\_stack-watchdog.ps1` 原来的逻辑：

```powershell
cmd /c "pm2 jlist > tmp 2>nul"     # 失败静默返回空
$online = @($r.out -split ',')     # 空
$missing = $expected 里不在 $online 的  # → 全部 32 个都"缺失"
pm2 resurrect                       # ← 重启整张进程表
```

`pm2 jlist` 在 pm2 忙时会**间歇性失败**。一次读取抖动 → 判定「所有应用都丢了」→
`resurrect` → 全服重启。日志里 `ALERT cannot read PM2 status` 从 11:52 刷到 13:40
就是这个过程。**实测一次这样的误判中断了 10 局对局。**

`_start-pm2.ps1` 有同样的形状（`$online` 空 → 全部缺失 → 逐个 `start --only`），
只是没那么狠。

**修法（两条脚本都改了）**：

1. 读不到 / 明显过短 → **这一轮什么都不做**，只记日志
2. `_stack-watchdog` **连读两次且必须一致**才采信（正在变动时不猜）
3. 缺失过半 → 认定是读数问题，不动进程
4. **永不 `resurrect`** 去补缺失的应用，只对确实缺的逐个 `--only` 启动
   （`resurrect` 只保留给「pm2 守护进程整个挂了」，那时所有应用本来就都没了）

#### 第 3 环：我自己那次 `pm2 delete` 也触发了全量重启

13:12 执行 `pm2 delete nginx-gateway` 时，30 个节点在 2 分钟内挨个重启，中断 10 局。

**教训**：`pm2 delete` 会重排进程表。要摘掉一个应用，**低峰期做**，
并且事前先用 `restart-watch` 或手动采样确认在线的对局数。

#### 这次的深层教训

| 教训 | 说明 |
|---|---|
| **改启动方式 ≠ 只改启动方式** | 把 nginx 从 pm2 挪到计划任务，只做了一半（改了新的，没停旧的）。凡涉及「谁托管这个进程」，必须**先停旧的再起新的**，或两者互斥 |
| **看门狗的「读不到」绝不能被当成「都没有了」** | 这是本事故最危险的一条。任何「检测 → 修复」型脚本，第一件事都是**区分「真的坏了」和「我读不到」** |
| **`resurrect` 是高危操作** | 它按保存的进程表重启**全部**应用。只应在「整栈都没了」时用，绝不能当作「补几个缺失应用」的手段 |
| **修复要能自证** | 每轮改完都要用运行时长/`restart_time` 验证，而不是看日志里没有报错就收工 |

#### 现在的状态（2026-10-28 14:00）

- nginx：计划任务 `SP-Nginx-Start` 启动，3 进程全部 Session 0
- pm2：32 个应用，`nginx-gateway` 已移除
- 崩溃恢复：`_stack-watchdog.ps1` 每 2 分钟，只补确实缺的；nginx 没了会经计划任务拉起
- **巡检**：计划任务 `SP-Restart-Watch` 每 10 分钟跑 `deploy\restart-watch.ps1`，
  比对运行时长，发现变小就写 `logs\restart-watch.log` 的 `RESTART DETECTED`
  （后续再排查直接看这个日志，不必靠人盯着）

```powershell
# 手动看一眼巡检结果
Get-Content D:\Stronghold-Protocol\logs\restart-watch.log -Tail 20
# 正常是连续的 ok，形如：
# 2026-10-28 13:57:58 ok alive=30/30 avg_uptime=784s
```

### 9.21 「恢复对局」按钮只在大厅、且挨着「公告」（2026-10-29 修正）

玩家反馈：恢复对局按钮的位置不对，希望它在大厅「公告」按钮旁边；
维护者进一步明确：**其他界面均不要出现恢复对局按钮**。

#### 原来的位置没写错，但按钮会跑到别处去

代码里的插入是 `insertBefore(btn, anchor)`，锚点就是「公告」按钮 ——
所以**只要锚点找得到，位置本来就在公告左边**（维护者 2026-10-29 确认要左边）。

问题出在**锚点找不到时的降级链**：

```js
const anchor = notice
  || document.querySelector('.verchip-wrap, button.verchip[data-testid="version-switch"]')
  || [...document.querySelectorAll('button')].find((b) => /S\.W\.E\.E\.P/i.test(...));
if (!anchor || !anchor.parentElement) {
  // 造一个 position:fixed 的按钮挂在 body 上
}
```

三种情况会把按钮放到不是「公告旁边」的地方：

| 情况 | 结果 |
|---|---|
| 大厅里公告按钮还没渲染出来 | 退到**版本按钮**旁边（位置变了） |
| 版本按钮也没有 | 退到 **S.W.E.E.P. 文字按钮**旁边 |
| 三个都没有 | **右下角浮动按钮**，任何界面都挂着 |

第三条最糟：玩家在对局中、结算页、设置页都能看到右下角冒出来一个「恢复对局」，
而那根本不是大厅。

#### 修复：只认公告按钮，拿不到就不显示

```js
/** 大厅的「公告」按钮此刻是否真的可见 */
const lobbyNotice = () => {
  const n = document.getElementById('mm-notice-btn');
  if (!n || !n.isConnected) return null;
  if (n.style.display === 'none') return null;                       // 非大厅被 ensureTopButton 隐藏
  if (n.getClientRects().length === 0) return null;                  // 不可见（display/尺寸为 0）
  return n;
};

if (!lobbyNotice()) { removeBtn(); return; }        // 不在大厅 → 直接没有任何按钮
const anchor = lobbyNotice();                        // 锚点只认公告
```

**为什么用「公告按钮是否可见」当作「是否在大厅」的判据**：
`ensureTopButton`（公告按钮的维护函数）在非大厅界面会把它 `display:none` 并返回 null，
所以不管界面怎么改版、路由怎么变，**只要玩家不在大厅，公告按钮就不在**，
恢复对局自然也不会冒出来。这比判断屏幕类名/路由更抗改版。

同时**删掉了整段浮动按钮降级**（`mm-resume-fallback`）—— 它正是「其他界面也出现
恢复对局」的源头。

#### 生效方式

`client.js` 由 nginx 的 `sub_filter` 注入，**改完必须改版本号**：

```
client.js?v=20261029-1  →  client.js?v=20261029-2
```

**需重启 nginx**（`node tools/restart-nginx.mjs --apply`）。

#### 补丁副本怎么改的（吸取上次教训）

两个补丁（`client-announcement` / `matching-party`）的 `client.js` 内容各不相同，
**不能整份覆盖** —— 上次整份覆盖就把 `server/lobby.js` 误写进了前端文件（§9.19 末尾）。
这次用脚本按**精确字符串**分三段替换，替换后逐段校验命中数（3/3）：

1. 抽出 `lobbyNotice()` / `recentlyLeft()` 两个辅助函数
2. 删掉浮动按钮降级段
3. 锚点链改成只认公告按钮

### 9.36 改 `client.js` 的铁律：精确替换 + 校验命中数，**禁止整份覆盖**（2026-10-31 事故）

> 这一条是 2026-10-31 凌晨踩出来的，代价是**一个已经修好的 bug 又被放回去了**。
> 把它放在 §9.21 旁边不是巧合 —— 被冲掉的正是 §9.21 的修复。

#### 事故经过

§9.21（2026-10-29）修过「恢复对局按钮跑到大厅以外的地方」，方案是：

1. 加 `lobbyNotice()` 辅助函数（用「公告按钮是否可见」判断「是否在大厅」）
2. **删掉浮动按钮降级段（`mm-resume-fallback`）**——它是一切「其他界面也出现恢复对局」的源头
3. 锚点链只认公告按钮

2026-10-31 检查线上 `client.js` 发现：`lobbyNotice` **不存在**、`mm-resume-fallback` **还在**。
也就是说第 1、2 步的成果已经没了 —— 而当天为了修游戏内管理员工具，**整份 `Copy-Item` 覆盖过 `client.js`**。
重做时又用 `indexOf` 找「结束标记」删段，匹配到了后面更远的位置，**一次砍掉 58844 字节**
（本该只少约 1.5 KB）。幸好删前做了备份才救回来。

#### 为什么 `client.js` 特别危险

| 特性 | 后果 |
|---|---|
| **四份副本**：`mm/client.js`、`matchmaker/public/client.js`、`patcher/features/*/files/` 下两份 | 覆盖任意一份都会让副本间不一致，下次升级时「谁才是对的」无从判断 |
| 近 **20 万字节**单文件 | 肉眼 diff 不可行，出错也看不出来 |
| 由 nginx `sub_filter` 注入到每个页面 | 改坏了是**全站**，不只是某个界面 |
| 多人在不同时间往里加功能（Q群、公告、恢复对局、节点状态、管理员工具…） | 每段都「看起来可以独立整份覆盖」，实际一覆盖就冲掉别人 |

#### 铁律

1. **禁止整份覆盖**。永远不要用 `Copy-Item` / `cp` 把某个副本整体盖到另一个副本上。
2. **用精确字符串替换**，一次改一段，每段改完打印**命中数**，命中数不等于 1 立刻中止，不写盘。
3. **删代码段时不要用 `indexOf` 找结尾**。改用下面的方式之一：
   - 按**行号**删除（先打印那几行确认内容，再按行删）；
   - 用**包含独特标记的完整字符串**（把整段代码原文写进脚本，`split().length - 1 === 1` 才替换）。
4. **写完必须做三件事**，缺一不可：
   - `node --check <文件>` 语法通过；
   - **字节数变化合理**（删 27 行大约 -1.5 KB；如果少了 5 万字节，说明找错了范围）；
   - 用关键标记**双向验证**（该没的没了：搜 `mm-resume-fallback` 为空；该有的有了：搜 `lobbyNotice` 命中）。
5. **改前先备份**：`Copy-Item client.js "$env:TEMP\client.bak.js"`。今天就是靠它救回来的。
6. **四份副本逐一同步并校验哈希**，不要假设「改一份就够了」。

#### 生效方式

`client.js` 由 nginx `sub_filter` 注入，**改完必须改版本号**（`nginx.conf` 里 `client.js?v=YYYYMMDD-N`），
并重启 nginx：`node tools/restart-nginx.mjs --apply`。只改文件不改版本号，浏览器会继续用缓存。

#### 顺带一提：线上 `/mm/client.js` 究竟是哪一份

`nginx.conf` 里有：

```
location = /mm/client.js { proxy_pass http://127.0.0.1:3090/client.js; }
```

所以**线上真正的 `/mm/client.js` 来自 `matchmaker/public/client.js`**，不是 `mm/client.js`。
改完要确认改的是这一份（本机实测：`Invoke-WebRequest http://127.0.0.1:3090/client.js`）。

### 9.37 游戏内管理员工具：两道门 + 一次性验证码 + 退出授权（2026-10-31 新增）

对局中点击左上角「节点状态」胶囊（`📊 汐斯塔 · 正常` 那个）打开的面板，
可以刷干员 / 装备 / 盟约 / 策略 / 数值 / 阶段 / 商店 / 机变 / 召唤物。

#### 两道门，缺一不可

| 门 | 服务端字段 | 判据 | 不过会怎样 |
|---|---|---|---|
| ① 身份门 | `session.adminId` | 账号 `role in (owner, admin)` | 面板提示「本账号不是管理员」 |
| ② 验码门 | `session.adminTool` | 手里有**未过期**的验码令牌（`typ='admin'`） | 只显示取码框，功能一律不渲染 |
| 放行 | `session.admin` | `adminId && adminTool` | — |

服务端在 `net.js` 每次 hello 时重算这三个字段，并通过 `welcome` 下发
`adminId` / `adminCode` / `adminTools` 三个键；前端 `store.js` 存它们，**不靠 localStorage 猜**。

#### 验证码是一次性的

```
后台「生成验证码」→ POST /api/admin2/tool-code
  → 服务端存 { h: sha256(email:code), exp: now+10min }，只存哈希不存明文
  → 后台每 3 秒轮询 /api/admin2/tool-code-status，用掉/过期立刻显示「已使用」并停止轮询

游戏内输码 → POST /api/admintool/exchange
  → 校验哈希 + 过期 + 账号角色（**再查一次库**，防止权限被吊销后旧码还能用）
  → DELETE 这条记录（一次性，用掉即失效）
  → 签发 4 小时的 adminToken：{ v:1, typ:'admin', uid, role, iat, exp }
```

#### ★ 令牌类型必须区分（这是修过的一个安全漏洞）

`adminToken` 与登录身份令牌 `accountToken` **同一把密钥、同样的 payload 结构**。
如果验证时不看类型，owner 的 `accountToken`（`role=owner`、有效期 7 天）可以直接冒充验码令牌，
**「必须有验证码」这道门就形同虚设**。所以：

| 令牌 | `typ` | 能否当验码令牌 |
|---|---|---|
| 登录身份 `accountToken`（`userTokenFor`） | `'user'` | ❌ |
| 后台下发 `adminTokenFor` / 兑换得到的 | `'admin'` | ✅ |

`server/adminAuth.js` 的 `readAdminToken()` **必须**检查 `data.typ === 'admin'`；
`readUserToken()` 反过来拒绝 `typ === 'admin'`。

#### 退出授权 = 服务端吊销（前端删不干净）

验码令牌是**无状态 HMAC**，服务端无法单独作废某一枚。所以用「吊销时间点」：

```
点「退出授权」→ POST /api/admintool/revoke
  → matchmaker 写时间戳：数据库 admin_settings['tool_revoke_at'] + 文件 .secrets/admin-revoke-at
  → 节点 verifyAdminToken() 比对：token.iat < 吊销点 → 令牌作废
```

`adminAuth.js` 读 `.secrets/admin-revoke-at`（按 mtime 缓存，文件变了才重读）。
**文件不存在时返回 0 = 不吊销**（fail-open，保证缺文件不会锁死管理员）。

#### ★ 普通玩家连「界面」都不该看到（2026-10-31 维护者要求）

第一版在 `adminTools.js` 里给非管理员渲染了一个「本账号不是管理员」的提示面板。
**这属于信息泄露** —— 等于告诉普通玩家「这里有个管理员工具」，
按 F12 一看就知道有 `admin-tools` 这个 testid 和 `/js/ui/adminTools.js` 这个文件。

现在三层防线全部用 **`adminId`（身份门）** 判断，非管理员**什么都不渲染**：

| 层 | 位置 | 判定 |
|---|---|---|
| ① | `mm/client.js` 点击胶囊 | `st.adminId === true` 才派发 `sp-open-admin-tools` |
| ② | `hud.js` 创建组件 | `adminId && adminOpen` 才创建 `<AdminTools />` |
| ③ | `adminTools.js` 内部 | `if (!adminId) return null`（**不渲染任何东西**） |

实测（headless Edge 真实 render，注入 store）：

```
A 普通玩家     → DOM 长度 0        ← 完全看不到
B 管理员未授权 → 678 字节（取码框）
C 管理员已授权 → 14485 字节（16 个页签）
D 退出授权后   → 678 字节（取码框）
```

#### ★ 为什么「能用 adminId」而「不能用 adminTools」判面板

- `adminTools` = 身份门 **&&** 验码门。用它判「能不能打开面板」→ **退出授权后打不开 → 死锁**
- `adminId` = 只有身份门。用它判「能不能打开面板」→ 普通玩家仍被挡住，管理员退权后还能进去输码

**一句话：`adminId` 管「能不能看界面」，`adminTools` 管「能不能用功能」。**
#### ★ 死锁教训：判「能不能开面板」要用 `adminId`，不是 `adminTools`

第一版 `mm/client.js` 用 `store.adminTools === true` 决定点胶囊要不要开面板。
退出授权后 `adminTools` 变 `false` → **面板打不开 → 没有地方重新输码 → 永远进不去**。

正确做法：

```js
// 能不能「打开面板」→ 看身份门 adminId（普通玩家也是 false，权限没放宽）
if (st && st.adminId === true) { /* 派发 sp-open-admin-tools 事件 */ }
// 能不能「使用功能」→ 由 adminTools.js 内部两道门把关
```

#### 管理员与普通玩家看到的必须完全一致

维护者要求：**有没有这个面板，节点状态胶囊的位置、图标、外观都不能有任何差别。**

- 延迟胶囊（`16 ms`）上**不能**挂 `role` / `tabindex` / `title` / `onClick` —— 那是管理员专属特征，普通玩家按 F12 就能看出来
- 节点胶囊**不设** `title`、**不变色**，两边只差一个 `cursor: pointer`（只有管理员自己看得见）
- 两个胶囊盒子高度统一到同一个 `.32rem`（`game.css` 里 `.gtop .gtop__net > .ping` 与 `> #mm-nodes > .chip` 共用），否则带鱼屏上差几十像素

#### 相关文件

| 文件 | 作用 |
|---|---|
| `server/net.js` | 重算 `adminId` / `adminTool` / `admin`；下发三个 welcome 键 |
| `server/adminAuth.js` | 令牌验签 + `typ` 检查 + 吊销时间点比对 |
| `server/lobby.js` | `g.test` 对 `session.admin` 放行；`startMatch` 用**会话**重算座位 admin |
| `server/match/match/testCommands.js` | `ps.admin` 放行 |
| `server/persist/lobbyState.js` | `fallbackRoom` 补回 `admin` / `accountId` / `tag` / `guest` |
| `matchmaker/account.cjs` | 生成码 / 兑换 / 状态查询 / 吊销四个接口；`tools.game` 权限 |
| `matchmaker/public/admin.html` | 生成按钮 + 轮询 + 权限面板（快捷预设 / 高风险红框） |
| `public/js/ui/adminTools.js` | 面板本体、两道门、二次确认、退出授权 |
| `public/js/store.js` / `main.js` | `adminTools` / `adminId` / `adminCode` 三个字段 |
| `mm/client.js` | 节点胶囊点击 → 派发 `sp-open-admin-tools`（判据 `adminId`） |
| `public/js/ui/hud.js` | 监听事件、渲染面板 |
| `public/css/screens/game.css` | `.admintools*` 样式、两胶囊等高 |

#### 生效方式

| 改动 | 生效 |
|---|---|
| `server/**` | **重启节点** |
| `matchmaker/account.cjs` | **重启 matchmaker** |
| `public/js`、`public/css` | 玩家刷新页面 |
| `mm/client.js` | 刷新（nginx `sub_filter` 注入，**改完要改版本号**，见 §9.36） |

#### 实测记录（2026-10-31，node-20）

```
业务闭环 12/12：身份识别 → 授权 → 退出授权 → 重新授权 → 玩家隔离
令牌安全  8/8 ：含「owner accountToken 不能冒充验码令牌」「吊销后旧令牌失效」
接口鉴权  4/4 ：四个接口未登录一律 401
```

2026-10-31 自测脚本（可复跑，不碰玩家房间）：

```js
// 用真实 WebSocket 连节点，带不同令牌发 hello，读 welcome 的 adminId/adminCode/adminTools
```


### 已规划、尚未实现的功能（不要当成现有功能）

| 文档 | 内容 | 状态 |
|---|---|---|
| `../docs-plan/开场动画与登录前置-预案.md` | 登录注册单独成屏 → 点击进入 → 开场动画 → 原标题页（代号框留在原位）→ 大厅。含参考实现 PR #878 的完整代码拆解 | **等待上游 PR #878 合并后接入**；维护者 2026-10-30 明确「不需要你现在接入」 |
| `../docs-plan/login-design/` | **第一屏（登录 / 注册）的设计稿**：`login-screen.css` + `login-screen.html`（**三状态**：登录 / 注册 / 横屏手机，双击可开）+ `phone-preview.html` + `README.md`（视觉参数表、接入步骤、待确认项）。**「已登录」不在设计范围内** —— 它本来就存在于 `account-title.js` 的 `render()` 里，按作者原样保留 | **设计稿完成，未接入任何代码**；2026-10-30 维护者叫停「先暂停吧。我晚点再跟你做」，并明确「再让你加的登录注册界面中也不要出现这个界面」 |

> ⚠ 当前代码里**没有**「点击进入」屏，也没有开场动画（`allianceScene.js` / `entryFilm.js` 都还不存在）。
> 搜 `点击进入` 在 `public/` 下零命中。`public/js/ui/protocolBoot.js` 是**对局内**的「协议启动！」，
> 与启动流程无关，别搞混。

---

## 九、更新 GitHub 前必查（每次提交/推送都要走一遍）

> 这个仓库是**公开**的，同时是**生产代码库**。下面每一条都是踩过的坑。


### 9.35 含中文的 `.ps1` 必须带 UTF-8 BOM（2026-10-31 踩到）

PowerShell 5.1 **无 BOM 时按 GBK 解析脚本**，含中文的脚本会直接解析失败：

```
Missing closing '}' in statement block or type definition.
Unexpected token ')' in expression or statement.
└─ 提示的行号还指向别的地方，看不出来是编码问题
```

当天 `tools/sync-open-nodes.ps1` 在给输出加注释后变成无 BOM，**每 5 分钟的自动同步整条挂掉**，
而且计划任务只报 `Last Result: 1`，不看脚本输出根本不知道原因。

写入时显式带 BOM：

```powershell
$enc = New-Object System.Text.UTF8Encoding($true)   # $true = 带 BOM
[System.IO.File]::WriteAllText($path, $content, $enc)
```

检查：

```powershell
$b = [System.IO.File]::ReadAllBytes($path)[0..2]
if ($b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF) { '✓ 有 BOM' } else { '✗ 无 BOM' }
```

> 用 `Out-File -Encoding UTF8` / `Set-Content -Encoding UTF8` 在 **PowerShell 7** 下**不加** BOM，
> 在 5.1 下会加。两种都可能踩到，所以不要依赖 cmdlet 的默认行为，一律显式写字节。

#### 连带问题：被 dashboard 调用时中文变乱码

`powershell.exe` 作为子进程时 stdout 是管道，默认按控制台代码页（中文系统 = GBK/936）输出，
而 `<GBK 乱码>` 按 UTF-8 读 → 面板上显示成 `<GBK 乱码>`。

修法是在脚本开头强制管道输出用 UTF-8（已加进 `sync-open-nodes.ps1`）：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = New-Object System.Text.UTF8Encoding($false)
```

注意日志文件本身一直是正确的 UTF-8——**只有管道那段错了**，
所以别因为面板显示乱码就去改 `Out-File -Encoding UTF8`。


#### ⚠ 踩过的坑：pm2 的 ecosystem 路径必须写绝对路径

整合当天，面板点「重启空闲节点」后显示：

```
已重启 1 个: 8
[PM2][ERROR] File ecosystem.config.cjs not found
```

**一行字两个错**：

1. **`ecosystem.config.cjs` 是相对路径** —— pm2 相对**调用进程的 cwd** 找文件。
   dashboard 被 pm2 从别的目录拉起，cwd 不是部署根，于是根本找不到。
   后果是 `startOrReload` 什么都没做，**节点重启失败**。
2. **失败却报「已重启」** —— 结果里 `notify` 那行是硬编码的成功文案，
   没看 pm2 的退出码/输出。维护者以为自己点成功了，实际一个节点都没动。

正确写法（`dashboard/server.js` 与 `deploy/ops-menu.ps1` 都已改）：

```js
const eco = path.join(BASE, 'ecosystem.config.cjs');          // 绝对路径
execFile(process.execPath, [PM2_JS, 'startOrReload', eco, '--only', names, '--update-env'],
  { cwd: BASE }, (err, out, errOut) => {
    if (err || /\[PM2\]\[ERROR\]/.test(out)) { /* 报失败，且【不要】pm2 save */ }
  });
```

**三条通用规则**（以后再写运维脚本都适用）：

- 调 pm2 一律：**绝对路径的 ecosystem + 显式 `cwd` + 检查退出码/`[PM2][ERROR]`**；
- **失败时不要 `pm2 save`** —— 那会把一个可能不对的进程表固化下来；
- 重启后要**复查**：节点响应了吗？`fresh` 变 true 了吗？没起来就必须报出来，
  不能只说「已重启」。

> 当天实测：点出这个错误的是一次针对 node-8 的误点，但 node-8 **实际没有重启**
> （`uptime` 仍是 8000+ 秒、`matches` 也没断），所以没有玩家受影响 —— 因为
> `startOrReload` 在报错前就退出了。这也说明「报错时绝不能显示成功」有多重要。


### 9.20 观战「席位已满（2/2）」——前端写死了 2（2026-10-29 修复）

玩家反馈：**房间 PCPJ 观战进不来，提示「观战席位已满（2/2）」**。

#### 服务端没问题，是前端把上限写死了

服务端的观战上限是 `server/lobby.js` 的 `spectatorLimit()`：

```js
spectatorLimit() {
  if (this.mode !== 'coop') return 0;
  return Math.max(MAX_SPECTATORS, Math.ceil(this.activeHumans().length / 2));
}
```

**取 `max(2, 玩家数 / 2)`**，“2”只是下限：

| 玩家数 | 观战上限 |
|---|---|
| 1–4 | 2 |
| 5–6 | 3 |
| 8 | 4 |
| **14（PCPJ）** | **7** |
| 20 | 10 |

但 `matchmaker/public/client.js` 的大厅跳转预检把上限**写死成 2**：

```js
if (spec && Number(d.spectators) >= 2) { showStyledToast('观战席位已满（2/2），请稍后再试'); return; }
```

于是**任何房间第 3 个想观战的人都会被前端拦下**，根本不会走到服务端。

#### 实测对照（PCPJ，2026-10-29）

```
find-room 返回: node=8 humans=11 spectators=2 maxSpectators=6 started=False
旧逻辑 (>=2 就拦):            拦下 ✗   ← 玩家看到的就是这个
新逻辑 (>=maxSpectators 才拦): 放行 ✓
```

另外直接用测试账号 `room.spectate PCPJ` 实测，**第 3 个观战者成功进入**：

```
room.state: spec=["逸天","记念","观战测试"]  maxSpectators=7
```

#### 修复

`find-room` 早就已经把权威的 `maxSpectators` 带回来了（`matchmaker/server.js` 的
`roomInfo()`，算法与服务端一致），前端直接用它：

```js
if (spec) {
  const cap = Number.isInteger(d.maxSpectators) ? d.maxSpectators
    : (d.mode === 'coop' ? Math.max(2, Math.ceil((Number(d.humans) || 0) / 2)) : 0);
  const used = Number(d.spectators) || 0;
  if (used >= cap) { showStyledToast(`观战席位已满（${used}/${cap}），请稍后再试`); return; }
}
```

提示里的数字也改成实际值（`已用/上限`），不再永远显示 `2/2`。

#### ⚠ 改 `client.js` 必须同时改 nginx 的版本号

`client.js` 是通过 nginx 的 `sub_filter` 注入的，带版本号：

```nginx
sub_filter '</body>' '<script src="/mm/client.js?v=20261026-107" defer></script>…';
```

**不改这个 `?v=`，浏览器会继续用缓存的旧文件** —— 改了等于没改（§9.x 踩过同样的坑，
当时 `account-title.js` 就是版本号没动导致修复不生效）。

本次已由 `20261026-107` 改为 **`20261029-1`**。

#### ✅ 已生效（2026-10-29 20:51，维护者亲自重启 nginx）

重启过程**零中断**（细节见「重启 nginx」一节 §9 的 2026-10-29 实测）：

```
20:51:26  进程=3  HTTP=200  版本=20261026-107
20:51:29  进程=5  HTTP=200  版本=20261029-1   ← 切换
```

生效后验证：

| 检查 | 结果 |
|---|---|
| 首页注入的版本号 | `client.js?v=20261029-1` ✓ |
| `/mm/client.js?v=20261029-1` | HTTP 200，**含 `d.maxSpectators` 新逻辑** ✓ |
| 残留 `>= 2` 硬编码 | 只剩第 924 行的**注释**（说明改了什么都），代码里已无 ✓ |
| nginx 进程 | 3 个 ✓ |
| 对局 | 重启前 24 场 → 重启后 **26 场**，一场没断 ✓ |

**玩家侧**：刷新页面即可（版本号变了会强制重新下载 `client.js`）。
若玩家仍看到「2/2」，让他 `Ctrl + F5` 一次。


#### 教训

**同一个规则在服务端和前端各写一遍，迟早会不一致。** 遇到「明明没满却提示已满」，
先看前端有没有自己算一遍 —— 这个例子里服务端完全正确，是前端把它盖掉了。

### 9.19 「结束对局」按钮 —— 只结束这一局，房间留着（2026-10-29 新增）

维护者要求：房间表能**单独结束某一局**，但**不销毁房间**。

#### 和「关闭房间」的区别（两个按钮并存，别搞混）

| 按钮 | 走的方法 | 结果 |
|---|---|---|
| **关闭**（原有） | `disposeRoom(room, 'admin-closed')` | 房间整个没了，所有座位/观战者收到 `room.closed`，玩家被移出同盟、回到大厅 |
| **结束对局**（新增） | `abortMatch(room)` | 只这一局结束，**房间、座位、玩家都留着**，可以立刻重新开局 |

两个按钮都只在**房间表里那间房正在对局时**才显示「结束对局」（没有对局时这个按钮没有意义）。

#### 实现要点

`abortMatch` 走的是和对局**自然结束完全一样**的收尾路径 `onMatchEnd`：

```js
abortMatch(room, { reason = 'admin-aborted' } = {}) {
  const ctx = room.matchCtx;
  if (!ctx || !room.match) return { ok: false, reason: 'no_match' };  // 没对局：如实说，不算失败
  this.onMatchEnd(room, ctx, { reason, detail: 'admin', adminAborted: true });
  if (!room.disposed) this.broadcastState(room);
  return { ok: true, code: room.code, wasRunning: true };
}
```

**为什么必须走 `onMatchEnd` 而不是自己清字段**：它会一并处理这些收尾 ——
房间退回大厅（`match/matchCtx/matchKey` 置空）、座位 `ready` 重置、房主迁移、
以及**把「15 分钟未开始对局就解散」的计时推到现在**（`lastMatchEndAt`）。
少做任何一步，都可能出现「结束对局后房间立刻被解散」这类问题（§9.x 踩过一次）。

没有对局时返回 `409 no_match`，前端的文案是「这个房间当前没有进行中的对局」
—— 是**如实说明**，不是报错。

#### 三处改动

| 位置 | 内容 |
|---|---|
| `server/lobby.js` | 新增 `abortMatch(room)` |
| `server/http/routes.js` | 新增 `POST /admin/room/abort`（鉴权与 `/admin/room/close` 完全一致：loopback/内网 + HMAC + 60 秒时限） |
| `dashboard/server.js` | 新增 `POST /api/rooms/abort`；`closeRoom` 与 `abortMatch` 合并到 `adminRoomAction(action, ...)`，只差路径、失败话术、成功字段 |
| `dashboard/public/app.js` | 房间表加「结束对局」按钮 + `abortMatch()` + 确认框 |
| `matchmaker/account.cjs` | 新增 `POST /api/admin2/rooms/abort`（权限复用 `rooms.close`，审计动作 `abort-match`） |
| `matchmaker/public/admin.html` | 房间表加「结束对局」按钮 + 事件委托处理 |

> ⚠ `admin.html` 被 `.gitignore` 排除（仓库不公开管理后台），这是**既定设计**。
> 所以它只改本机，不进仓库；`repo-sync/matchmaker/public/admin.html` 那份只是本地副本。

#### 生效方式

- **`server/` 改动必须重启节点** —— 该节点上没重启就用，「结束对局」会返回 405
  （控制台会翻译成「node-N 还没重启到最新代码」）
- `dashboard` / `matchmaker` 重启即生效
- `admin.html` 刷新页面即生效

#### 端到端验证（2026-10-29 实测，node-9）

用测试账号在**空闲节点**上自建房跑一局，然后调接口（不碰玩家房间）：

```
abort 接口: 200 {"ok":true,"code":"EABB","humans":1,"roomKept":true}
房间还在: 是 ✓
已退回大厅: 是 ✓        （room.state.inMatch 由 true 变 false）
座位保留: 是 ✓
```

**注意**：`/admin/room/abort` 第一次测返回 **405**，原因是那台节点还没重启到新代码 ——
这正是 §9.13 那个坑的同类表现，不是接口本身的问题。

### 9.22 房间玩家标签两个后台各写一份，改一边忘一边（2026-10-29 重构）

**现象**：同一批玩家，「管理员」标签在节点控制台和 matchmaker 管理后台长得不一样。
维护者反馈后改了**三轮**才对上，每次都只改到一处：

1. 后台是紫色药丸（`#d9c2ff` / `rgba(160,120,255,…)`），控制台是红色。
2. 换成琥珀色 —— 但维护者要的是**照抄控制台**，不该自己配色。
3. 把内层徽章改对红色后，**外框还是红的**：因为后台多了一条
   `.room-player.is-admin{border-color:rgba(217,83,79,.42)}`，而控制台
   **从来没有这条规则**（管理员只由内层 `.room-kind.is-admin` 着红，外框保持基础灰）。
4. 最后发现尺寸也不一样（后台 11px / `3px 6px` / `gap:3px` / `line-height:1.4`，
   控制台 12px / `3px 7px` / `gap:4px` / `line-height:1.5`）。

**根因**：同一样式在两处各维护一份。这两处后台（`dashboard/`、`matchmaker/public/admin.html`）
都是本机自写的代码，不是上游产物，所以没有「按作者设计保存」的约束 —— 不一致纯属疏漏。

**修法（单一来源）**：

```
shared/admin-ui/room-tags.css     ← 唯一权威定义（数值就是控制台原值）
```

两个服务各自把该目录映射成 `/__admin-ui/*` 挂出去（因为两边各有自己的 `public/`，
互相读不到对方目录）：

- `dashboard/server.js` → `serveStatic()` 里 `pathname.startsWith('/__admin-ui/')`
- `matchmaker/server.js` → 同样处理，基准目录用 `SP_ROOT` 或 `../`

页面里都是 `<link rel="stylesheet" href="/__admin-ui/room-tags.css">`。
**本地只保留容器特有的约束**（控制台 `max-width:360px`、后台 `max-height:4.6rem` 滚动区），
玩家/观战者标签本身一行都不留。

**以后要改玩家标签样式，只改 `shared/admin-ui/room-tags.css` 一处，两个后台同时生效。**

**验证方法**（两条都必须做）：

```
# 1. 两个服务都能吐出同一个文件
curl http://127.0.0.1:3080/__admin-ui/room-tags.css   → 200, text/css
curl http://127.0.0.1:3090/__admin-ui/room-tags.css   → 200, text/css（字节数相同）

# 2. 本地不再残留重复规则（应为 0）
grep -c '#rooms-bar \.room-kind\.'  dashboard/public/index.html   → 0
grep -c '#roomBody \.room-kind\.'   matchmaker/public/admin.html  → 0
```

路径穿越防护已测：`/__admin-ui/../server.js` → 404，`/__admin-ui/` → 403。

**教训**：

- 用户说「跟 X 一样」就是**字面一致**，不要自作主张换配色（「暖色更顺眼」不是理由）。
- 抄样式时**先确认目标有没有那条规则**。控制台没有 `.room-player.is-admin`，
  后台就不该有 —— 多写一条就是多一处漂移点。
- 两处都自写的 UI，出现不一致时优先**合并成一份**，而不是反复对齐数值。

**后续事故（2026-10-29，同一天发现）**：合并成共享文件后，**管理后台的玩家标签一度完全没有样式**
（玩家名变成纯文字、没有胶囊边框）。原因是：

- Node 服务侧已经能吐 `/__admin-ui/room-tags.css`（本机 `:3090` 直连 → 200 ✓）
- 但 **nginx 里没有加转发规则**，经域名访问 `/__admin-ui/room-tags.css` 被 `location /`
  打到游戏节点上 → **404**

维护者是通过 `https://stronghold.luobomiao.love/mm/admin.html` 访问后台的，
所以 CSS 拿不到，标签退化成纯文字。节点控制台那边是本地访问，因此看起来正常 ——
这种「一边正常一边不正常」最容易误判成样式写错。

**已在 nginx 补上**：

```nginx
location ^~ /__admin-ui/ {
  proxy_pass http://127.0.0.1:3090;    # 原样转发，matchmaker 的 serveStatic 认 /__admin-ui/
  proxy_hide_header Cache-Control;
  add_header Cache-Control "no-store" always;
}
```

**验证（必须两边都测，只测本机会漏掉这类问题）**：

```
直连: :3090/__admin-ui/room-tags.css                      → 200, 3302 B
域名: https://stronghold.luobomiao.love/__admin-ui/room-tags.css → 200, 3302 B
```

**教训**：新增一个静态资源路径时，**Node 服务能返回 ≠ 浏览器能拿到**。
只要页面实际是通过 nginx 域名访问的，就必须同时在 `nginx.conf` 里加对应的
`location` 转发。以前 `/mm/*`、`/css/`、`/js/` 都是这么处理的，这次漏了。

**排查这类「样式突然没了」的最快顺序**：

1. 浏览器 F12 → Network，看那个 CSS 是不是 404（本例就是）
2. 直连 Node 端口试同一个路径（200 说明服务端没问题，问题在 nginx）
3. 搜 `nginx.conf` 有没有对应的 `location`


### 9.23b 脚本正常工作时的副作用：玩家会看到「连接已中断」一闪（2026-10-31）

**现象**：维护者反馈「为什么我这里还是会有出现网络连接中断的提示呢？但是很快就好了」。

**不是网络问题。** 是 `rolling-restart.ps1` 在**正常履职**：每 10 分钟重启一批「空闲 + 旧代码」的节点。

当天因为 `server/` 被改了五六次（管理员判据、徽章、挂机检测…），每改一次 30 个节点全变成「旧代码」，
脚本就一直追着重启。日志实测：

```
23:02:15  restarted 2/2 (12,26)
23:42:14  restarted 1/1 (1)
```

**60 分钟内有 21 个节点被重启过。** 玩家连的那个节点一旦被重启，就会看到
「与服务器的连接已中断，正在重连」，1–3 秒后自动恢复 —— 这正是「一闪就好」的来源。

#### 关键结论：**脚本不会被动触发，只有 `server/` 内容变了才会重启**

```powershell
# 内容指纹：server/ 树内容没变就把 codeAt 压回部署时刻，避免无意义重启
$newest = Get-ChildItem $serverDir -Recurse -File -Filter '*.js' | Measure-Object LastWriteTime -Maximum
```

指纹**只覆盖 `node-1\server` 下的 `.js`**。所以：

| 改了什么 | 会触发重启吗 |
|---|---|
| `server/**/*.js` | ✅ 会（这是设计意图） |
| `public/js`、`public/css` | ❌ 不会（刷新页面即可） |
| `MAINTENANCE.md`、`deploy/*.ps1`、`nginx/conf` | ❌ 不会 |
| `matchmaker/**` | ❌ 不会（那是 `pm2 restart matchmaker` 的事） |

> **推论：改完 `server/` 之后的一两小时内，玩家可能会感觉到几次闪断。**
> 这是「让所有人尽快拿到修复」的代价，不是故障。要避免就在人少的时候改 `server/`。

#### 观察与操作

```powershell
# 还有多少节点在跑旧代码（build 不一致即旧代码）
# 打开任意一页看左上角节点号 → /healthz 的 build 对比多数派

# 最近的重启记录
Get-Content D:\Stronghold-Protocol\logs\rolling-restart.log -Tail 20

# 计划任务是否存在 / 是否在跑
schtasks /Query /TN "SP-Rolling-Restart" /FO LIST
```

**要不要临时停掉？** 一般**不用**：

- 它只动完全空闲的节点（`matches=0 && rooms=0`），不会打断对局；
- 代码稳定后它自然就闲下来了（内容指纹没变 → 不重启任何东西）；
- 停掉反而会让剩下的旧代码节点一直跑旧版本。

只有当「故意让某台机器停在旧代码做对比测试」时，才需要临时禁用。

#### 当天收尾时的状态（供对照）

```
db206a112ca2 → 28 个节点 ✅
606fdcd17256 →  1 个（node-17，有对局）
bb91f23812e1 →  1 个（node-13，有对局）
```

剩下 2 个等它们空下来会被自动处理。**不需要人工干预。**

- 判断「代码是否更新」用**内容指纹**，永远不要用 mtime。


### 9.34 「刷新掉回大厅」的真正根因：nginx 的开放节点名单（2026-10-31）

**现象**：玩家在房间里按 F5（普通刷新），画面直接变大厅，**什么都不弹**；
必须手动点「恢复对局」才回得去。服务端日志里只有一条
`server takeover from ... (disconnect)`，**没有任何新连接**。

**根因**：`nginx/conf/nginx.conf` 里两个 map 各硬编码了一份「开放节点」名单：

```nginx
split_clients "$request_id" $sp_rand_node {
  ... 只有 2,5,6,8,12,14,17,21,26,28,29 这 11 个
}
map $cookie_sp_route $sp_cookie_open {
  default 0;
  2 1; 5 1; 6 1; 8 1; 12 1; 14 1; 17 1; 21 1; 26 1; 28 1; 29 1;   ← 同样 11 个
}
```

这两份名单是 2026-10-26「只有已重启的节点对外开放」时手动维护的，**早就没人更新**
（上面那行注释写的 `1, 11, 14, 15, 16, 17, 18, 22, 24, 25` 和实际列表完全对不上）。

后果链条：

```
玩家在 node-1 打对局（PSTM 房）
  → 浏览器带 cookie sp_route=1
  → map 判 node-1「不在开放名单」→ $sp_cookie_open = 0
  → location / 里的 `if ($sp_cookie_open = 0) { set $sp_node $sp_rand_node; }` 把他改派走
  → 新连接落到别的节点，那台机器没有他的会话
  → 前端 main.js onRoomState 判定「座位里没有我」→ 清空房间回大厅（这条路径**不弹 toast**）
  → 只能手动点「恢复对局」
```

**为什么这么难查**：所有环节看起来都正常 —— 会话没丢、服务端记录还在、token 也对，
只是**连接落到了另一台机器**。日志里连错误都没有。

#### 修法：名单不再硬编码，改成自动生成

1. 新增 `nginx/conf/open-nodes.conf`，里面**同时**放 `split_clients` 和
   `map $cookie_sp_route $sp_cookie_open` 两份定义；主配置用 `include open-nodes.conf;` 引入。
2. 新增 `tools/sync-open-nodes.ps1`：探测 30 个节点的 `/healthz`，把**存活的**写成上面那个文件，
   `nginx -t` 验证通过才 reload。**挂掉的节点自动摘掉，回来的自动加回。**
3. 计划任务 `SP-Open-Nodes`（SYSTEM，**每 5 分钟**）跑它。

```powershell
powershell -NoProfile -File tools\sync-open-nodes.ps1            # 只报告
powershell -NoProfile -File tools\sync-open-nodes.ps1 -Apply     # 写文件 + reload
```

#### 实测验证（2026-10-31，停掉 node-7 模拟节点关闭）

```
停 node-7 → 脚本摘除 → 开放节点变成 29 个
  cookie=sp_route=7  → 改派到 node-19     ← 关闭的节点不再粘
  cookie=sp_route=1  → 粘住
  cookie=sp_route=8  → 粘住
  30 次随机请求，落到 node-7 的次数: 0     ← 新玩家不会被分到关闭节点
恢复 node-7 → 脚本自动加回 → 开放节点回到 30 个
```

#### ★ 已知副作用：不在对局的玩家也会被 cookie 粘回旧代码节点（2026-10-31 观察）

`map $cookie_sp_route $sp_cookie_open` 故意写成「**全部存活节点**」，理由见上面
（旧代码节点上正在对局的玩家刷新必须能回去）。

**但 cookie 是 30 天有效**（`Set-Cookie: sp_route=...; Max-Age=2592000`），
于是出现了一个没预料到的情况：

```
玩家昨晚在 node-6 玩过（那时 6 还在开放名单）
  → 浏览器存下 sp_route=6，30 天有效
  → 今早再打开游戏
  → split_clients 确实不含 6（新访客不会来）
  → 但 map 判「6 存活」→ 允许粘住 → 又回到旧代码的 node-6
```

2026-10-31 11:20 实测：node-6 上 5 个房间（10:09~11:15 陆续创建）全是这样进来的，
**他们并不在对局中**，只是 cookie 指向旧节点。

**这不是 bug，是当时为了「刷新不掉线」做的取舍的必要代价。** 维护者当天决定
**按 A 处理：等这些局打完**。玩家打完会看到结算页的提示（`nodeCodeHint.js`）：

> 这台服务器还在使用旧版本。本局已结束，刷新页面即可换到新版本（不会影响你的账号和对局记录）。

那行提示依赖 `X-SP-Accepts-New: 0`，实测正常（带 `sp_route=6` 的请求确实返回 `0`）。

> ⚠ **提示只在结算页出现**（`nodeCodeHint.js` 注释：只在结算页出现，这时对局已经结束，
> 刷新不会打断任何人）。**对局进行中不会有任何提示**，别指望中途看到。

**如果这个副作用变得难以接受**，可行的改法是给 `map` 加一个条件：
只有「该节点上确实有你的房间」时才允许 cookie 粘住。需要 nginx 能判断房间归属
（房间码 cookie + 节点房间表），实现复杂度明显上升，当时没有做。

#### ★ 踩坑：普通 shell 不能 reload nginx


```
nginx: [error] OpenEvent("Global\ngx_reload_<pid>") failed (5: Access is denied)
```

nginx 主进程是 SYSTEM，普通用户发 reload 信号会被拒。**但脚本不会报错**，
于是「配置改了却没生效」，而且容易误报成功（这次就误报过一次）。

正确做法：新增 `tools/nginx-reload.ps1` + 计划任务 **`SP-Nginx-Reload`**（SYSTEM），
`sync-open-nodes.ps1` 里用 `schtasks /Run /TN "SP-Nginx-Reload"` 触发，再读
`logs/nginx-reload.log` 校验 `HTTPS 首页: 200` 才算成功。

`nginx-reload.ps1` 里 `Invoke-WebRequest` 必须带 **`-UseBasicParsing`**：
SYSTEM 环境下没有 IE 引擎，否则报「Internet Explorer 引擎不可用」。

#### 与「重启纪律」的关系

- `sync-open-nodes.ps1` **只读 `/healthz`，绝不重启任何节点**
- reload 会踢掉所有 WebSocket（玩家断线重连 5–20 秒），但**不重启进程**，
  比 `restart-nginx.mjs`（quit + 重新拉起，全站约 25 秒不可用）温和得多
- 因此每 5 分钟跑一次是安全的；但如果节点列表长期不变，脚本不会 reload
  （文件内容一致时直接退出）

#### 关掉一个节点的正确姿势

```powershell
pm2 stop node-7
# 最多等 5 分钟（或立刻手动跑一次），SP-Open-Nodes 会把它从名单里摘掉并 reload
powershell -NoProfile -File tools\sync-open-nodes.ps1 -Apply
```

**注意**：摘掉只是「不再往这台分新玩家」。已经在这台节点上的玩家不受影响，
他们的 `sp_route` cookie 仍指向它（map 里没了它 → `$sp_cookie_open=0` → 会被改派，
但那是下次刷新才发生）。要让全部人平滑离开，还要等他们自己离开或打完后重启节点。

---


### 9.34a 开放列表的口径：**谁活着谁就开放**，绝不能「谁代码新就开放」（2026-10-31）

#### 结论（先记住这一条）

`nginx/conf/open-nodes.conf` 里的两个块，语义完全不同，别搞混：

| 块 | 决定什么 | 节点少了会怎样 |
|---|---|---|
| `split_clients` | **新访客**（没有 cookie）随机分到哪 | 少了无所谓，只是不往那分 |
| `map $cookie_sp_route` | **老玩家的 cookie 还算不算有效** | ⚠ **少了就是事故**——那台节点上的玩家一刷新就掉回大厅 |

所以这两个块**永远只能按「节点是否活着」来写**，不能按「节点是否跑了新代码」来写。

#### 事故经过（当天犯了两次，第二次是自己造成的）

上午刚修完「刷新掉回大厅」，根因是 nginx 的开放白名单只有 11 个节点、**node-1 不在里面**：

```
玩家在 node-1 对局中刷新 → 带 sp_route=1 → map 里没有 1 → $sp_cookie_open=0
→ 判定 cookie 失效 → 重新随机分到别的节点 → 新节点没有他的会话 → 掉回大厅
```

修法是把 30 个节点全放开（并加 `sync-open-nodes.ps1` 按存活自动维护）。
但**控制台那个「更新 nginx 开放列表」按钮还留着旧逻辑**：把列表写成「所有已跑新代码的节点」。
当天有 12 台节点因为上面在对局、没法重启，仍是旧代码 → 点一次按钮就把它们从 `map` 里摘掉 →
**那 12 台节点上的玩家刷新即掉大厅**，等于把一个刚修好的 Bug 原样重新引爆。

它还会更糟：`_set-open-nodes.mjs` 去 `nginx.conf` 里找 `split_clients`，
而那个块当天已移进 `open-nodes.conf`，于是按钮直接报 `找不到 split_clients 块` 而失败。
**失败反而是好事**（脚本有回滚），真正危险的是它成功的时候。

#### 现在的口径（维护者 2026-10-31 定稿）

> **「根据代码判断，不想手动控制每个节点」** ——
> 跑旧代码的节点自动不接新玩家；那台上**已经在玩的人完全不受影响**。

`nginx/conf/open-nodes.conf` 里三个块的语义**故意不同**，各写各的：

| 块 | 决定什么 | 写哪些节点 |
|---|---|---|
| `split_clients` | 新访客（无 cookie）随机分到哪 | **存活 且 已跑新代码** |
| `map $cookie_sp_route` | 老玩家的 cookie 还算不算有效 | **全部存活节点**（含旧代码） |
| `map $sp_node $sp_node_accepts_new` | 通知前端「本节点还接不接新玩家」 | 新代码 = `1`，其余 `0` |

第二块**必须含旧代码节点**，否则那台上的人刷新就掉回大厅（就是 §9.34 的事故）。
第三块只用于结算页的一句提示，不参与路由。

**为什么这样就能两头兼顾**：刷新时地址栏带着 `?room=CODE`（进房时写进 URL 的），
nginx 的 `if ($arg_room ~ "^[A-Za-z0-9]{4,6}$") { set $sp_node $cookie_sp_route; }`
会强制回原节点，不受 `split_clients` 影响。所以：

- 新访客 → 不进旧代码节点（`split_clients` 里没有它们）
- 旧代码节点上的玩家 → 刷新、重连、继续玩全部正常（走 `map` + `?room=`）

**已实测验证**（`tools/e2e-refresh-on-stale.mjs`，2026-10-31）：

```
✓ 首页落在 node-1（旧代码节点）
✓ 建房 → 房间 JRHX
✓ 刷新后仍落在 node-1（未被改派）
✓ 刷新后仍在房间 JRHX
✓ playerId 未变（p_736aa34c08）
```

另一侧也验证过：40 次无 cookie 请求，**0 次**落到旧代码节点。

#### 唯一会改这份文件的东西

`tools/sync-open-nodes.ps1`（计划任务 `SP-Open-Nodes`，每 5 分钟）。
它的代码新旧判断来自 `GET /api/ops/state` 的 `stale`（dashboard 按 pm2 进程启动时间算的，
**不用 `/healthz.build`**——那个字段不含 `server/net.js`、`server/lobby.js`）。

- 拿不到 `/api/ops/state` 时**不下判断**，按「全部算新代码」放行：宁可让新玩家进旧代码节点，
  也不能反过来误伤 `map`（那才会掉大厅）。
- 万一所有存活节点都是旧代码，`accept` 会退化为「全部存活」，否则新玩家无处可去。

#### 玩家怎么换到新节点

旧代码节点上的人打完一局后，结算页会出现一行提示（`public/js/ui/nodeCodeHint.js`）：
「这台服务器还在使用旧版本。本局已结束，刷新页面即可换到新版本。」
刷新后 `split_clients` 之外的 `map` 分支已经不含该节点，浏览器自然被分到新代码节点。

`X-SP-Accepts-New` 响应头就是给它用的（`1` 接新 / `0` 不接），
主要在结算页读，**不在对局中打扰**——对局中刷新有风险，而提示的意义只是「什么时候方便就刷新」。
大厅和房间准备阶段也会读（走 `connBanner.js` 的横幅），但**对局中一律不显示**，
规则见下一节的「提示出现在哪几个地方」。

##### ★ 提示出现在哪几个地方（2026-10-31 扩全 + 限定）

**维护者最终确定的规则（2026-10-31 晚）：只在大厅、房间准备阶段、结算界面提示；
对局中（从 `INFO_CHECK` 选人到 `SETTLE` 休整）一律不弹。**

界线由 `public/js/ui/buildGuard.js` 的 `updateHintAllowed(route, phase)` 一处决定，
`connBanner.js` 用它把横幅整个挡掉（连 `html.sp-conn` 也不加，否则 toast 会被无谓地下压）：

| 界面 | `selectRoute` | `m.public.phase` | 提示 |
|---|---|---|---|
| 大厅 | `lobby` | — | ✅ |
| 房间准备阶段 | `room` | — | ✅ |
| 标题页 | `title` | — | ✅ |
| **结算界面** | `game` | `RESULT` | ✅ |
| 对局中（选人/选角/备战/战斗/休整） | `game` | 其余全部 | ❌ |
| 开局瞬间（`m.public` 还没到） | `game` | `undefined` / `LOBBY` | ❌ |

⚠ **结算界面的 `selectRoute` 仍然是 `game`** —— 只看路由会把结算也一并挡掉。
所以必须同时看 `phase`：`route !== 'game'` 或 `phase === PHASE.RESULT` 才放行。

| 位置 | 组件 | 判据 |
|---|---|---|
| 单人结算页 | `result.js` 的 `ResultView` → `NodeCodeHint` | `X-SP-Accepts-New: 0` |
| **同盟结算页** | `settle.js` 的 `TeamPage` → `NodeCodeHint` | 同上 |
| **大厅 / 房间准备 / 结算** | `connBanner.js` 的横幅（顶部居中） | ① `buildStale`（本节点 build 变了）**或** ② `X-SP-Accepts-New: 0`（在跑旧代码），且 `updateHintAllowed` 放行 |
| 对局中 | 同上，但**被 `updateHintAllowed` 挡掉，不显示** | — |

这里有两个**完全不同**的判据，别混：

- **`buildStale`** —— 这一页加载之后，**同一节点**的 `/healthz.build` 变了（节点重启换版）。
  `ui/buildGuard.js` 负责，60 秒查一次。
- **`X-SP-Accepts-New: 0`** —— nginx 说这台节点不接新玩家了，也就是它**在跑旧代码**。
  这台节点可能从开机起就没变过 build（`buildGuard` 永远不会报），
  但玩家该刷新换节点。**这是维护者在 node-7 上等不到提示的原因。**

##### 四个曾经踩过的坑

1. **离开房间就 `buildGuard.stop()`** → 之后再也不检查版本，大厅里永远收不到提示。
   改成 `buildGuard.resume()`：只保证表没停，**不动「已判定为旧版本」这个结论**。
   ⚠ 别再改回 `reset()`：`reset()` 会把 `stale` 清成 false，而 `known` 还停在旧 build，
   要再攒 2 次确认（约 2 分钟）才会重新触发 —— 中间那段时间玩家在大厅/结算页什么也看不到。
   也**不能**把 `known` 清成 null —— 页面没刷新，`known` 没变；清掉之后下一轮当 first 处理，
   会把服务器当前 build 记成基准，**「服务器确实换版了」这件事就再也发现不了**。
2. **同盟结算页没挂 `NodeCodeHint`** → 单人打完有提示，同盟打完什么都没有。
3. **同盟结算页挂了但看不见** → `.settle__stage` 是
   `position:absolute; 19.2rem×10.8rem`，里面 `steam__outcome` / `steam__rounds` / `steam__when`
   **全是 absolute 固定坐标**。普通流内元素夹在中间会被盖住。
   现在 `.steam__nodehint` 自己绝对定位到**舞台顶部居中**，`z-index:3`、`pointer-events:none`。
   实测：439×24、`top=16px`、与底部元素**无重叠**。
4. **对局中照样弹**（维护者 2026-10-31 报的「打一半跳出来一条刷新提示」）→
   `connBanner.js` 原来**没有任何「对局中不显示」的判断**，注释写着有、代码里没有。
   现在统一由 `updateHintAllowed` 把关，规则见上表。

##### ⚠ `inMatch` 与「提示显示」是两件事，别混

| 问题 | 由谁回答 | 现在的行为 |
|---|---|---|
| 要不要**自动刷新**页面 | `buildGuard` 的 `inMatch`（`selectRoute === 'game'`） | 对局中 `true` → 绝不自动刷新；变成 `RESULT` 后路由不再是 `game` → 自动刷新一次 |
| 要不要**显示**刷新提示 | `updateHintAllowed(route, phase)` | 大厅 / 房间 / `RESULT` 显示；其余对局阶段不显示 |

维护者要的只是「别在中途弹提示」，**不是**「别在中途换版本」——
所以本次改动没有动 `inMatch` 那套自动刷新逻辑。

##### 横幅位置：所有界面统一在**顶部居中**

`.conn-banner` 原来是 `bottom: .24rem`（大厅在底部），对局中由 `.sp-in-match` 覆写成顶部。
2026-10-31 统一成 `top: calc(1.34rem + var(--sa-t))`、`bottom: auto`。

选顶部而不是底部：对局底部被「战斗视图切换器 + 商店栏」占着，大厅底部可能压到页脚。
实测大厅 / 房间 / 对局三者 `top` 都是 94px、水平中心都在视口中心。

顺带：`.sp-conn .toast-host` 让 toast 在横幅可见时下移，避免常驻横幅与多行 toast 叠在一起。

#### 自查命令

```powershell
# 1) 逐节点 cookie 粘性：30 个必须全部落回自己（任何一个不对 = 那台会掉大厅）
1..30 | ForEach-Object {
  $n = $_
  $h = curl.exe -k -s -o NUL -D - -H "Cookie: sp_route=$n" https://127.0.0.1/ 2>&1
  $got = ($h | Select-String '^X-SP-Node:\s*(\d+)').Matches.Groups[1].Value
  if ($got -ne "$n") { "✗ node-$n 变成了 $got" }
}

# 2) 新访客不能落到旧代码节点（旧代码节点号看 /api/ops/state 的 stale）
# 3) 完整验证（需 Chrome/Edge）：
cd repo-sync
$env:SP_E2E_BASE='https://127.0.0.1'; $env:SP_ROOT='D:\Stronghold-Protocol'
node tools\e2e-refresh-on-stale.mjs     # 旧代码节点上刷新仍在房间
node tools\e2e-node-code-hint.mjs       # 结算页提示只在旧代码节点出现
```

> ⚠ 建 e2e 脚本时注意：登录验证码是**每个字符一个 `<text>` 元素**（实测 4 个），
> 用 `/<text[^>]*>([^<]+)<\/text>/` 的 `exec` 只会拿到第一个字符，登录必然 `captcha_wrong`。
> 要用 `matchAll` 拼起来。`tools/e2e-refresh-room.mjs` 里就有这个 bug（偶尔碰巧能过）。

### 9.34b 只有「正开着对局」的人才被 cookie 粘在旧代码节点上（2026-10-31）

#### 要解决的问题

`sp_route` cookie 的有效期是 **30 天**（`Max-Age=2592000`）。一个节点重启到新代码后不再接新玩家，
可是**手上留着老 cookie 的人**会被一直钉在那台上 —— 哪怕他根本不在对局里。

实测证据：node-6 在 10-31 凌晨还是旧代码，当天早上进它的 **5 个新房全部是 10:09–11:15 之间**
由老 cookie 进来的，没有一个是新分配。这些人以为自己「换了个服务器」，其实只是被 30 天前
的一次分配锁住了。

维护者的要求（2026-10-31 原话）：
> 确认可以改成只有在**玩**的玩家可以被 cookie 粘住，其他的旧玩家不能被关闭的节点粘住 cookie。

#### 现在的规则

`nginx/conf/nginx.conf` 的 `location /` 里，判断顺序是：

```nginx
set $sp_sticky 0;
if ($cookie_sp_sticky = $cookie_sp_route) { set $sp_sticky 1; }   # 值必须与 sp_route 一致
if ($cookie_sp_sticky !~ "^([1-9]|[12][0-9]|30)$") { set $sp_sticky 0; }
set $sp_old 0;
if ($sp_cookie_accepts_new = 0) { set $sp_old 1; }                # cookie 指向旧代码节点
set $sp_final_open $sp_cookie_open;
if ($sp_old = 1) { set $sp_final_open $sp_sticky; }
set $sp_dispatch 1;
if ($sp_is_document = 1) { set $sp_dispatch $sp_final_open; }     # 只对 HTML 文档改派
if ($sp_dispatch = 0) { set $sp_node $sp_rand_node; }
if ($sp_final_open = 1) { set $sp_node $cookie_sp_route; }
```

| cookie 情况 | 落点 |
|---|---|
| `sp_route=6`（node-6 旧代码），**无** `sp_sticky` | 改派到随机新代码节点 ✓ |
| `sp_route=6` + `sp_sticky=6`（真在对局） | 留在 node-6 ✓ |
| `sp_route=6` + `?room=CODE`（带房间码回对局） | 留在 node-6 ✓ |
| `sp_route=6` + `sp_sticky=27`（不一致） | 改派 ✓（实测过，早期版本会误粘） |
| `sp_route=7`（新代码） | 留在 node-7，`sp_sticky` 无关 |
| `/healthz`、`/js`、`/data`、WebSocket | **一律留在页面那台**，不受改派影响 |

#### 维护者的问题：已关闭对外（跑旧代码）的节点上，玩家刷新会不会掉出对局？

**不会**，前提是 `sp_sticky` 还在。三条路任一条成立就留住：

1. 对局中刷新首屏 → 有 `sp_sticky` → 留在原节点；
2. 带 `?room=CODE` 回房间 → **房间码本身就证明在回对局**，比 `sp_sticky` 优先；
3. WebSocket 重连 / `/healthz` / `/data` → 本来就不参与改派。

实测（node-6 当时是唯一旧代码节点，每种连续 10 次）：

```
带 ?room=ABCD         → 6 6 6 6 6 6 6 6 6 6   10/10 回 node-6
不带（不在对局）      → 30 26 19 26 12 22 …    10/10 改派走
对局中（sticky=6）    → 6 6 6 6 6 6 6 6 6 6   10/10 留在 node-6
```

真机验证：在旧代码节点上建房开打，**对局中连续刷新 3 次**，每次 `node`、`room`、`route`
三者都不变（仍在原节点、原房间、仍在对局）。

> ⚠ **`?room=` 那条曾经被我改坏过。** 第一版把改派判断放在 `?room=` 赋值之前，
> 于是带房间码刷新会被赶走。现在的顺序是：
> `$sp_is_document` 先算 → **后面再判一次 `$arg_room` 覆盖回 1** → 才改派。
> 改这段时务必保持「`?room=` 的判断在 `$sp_is_document` 之后」。

#### 为什么 `sp_sticky` 要 30 秒续期一次

`sp_sticky` 一旦消失（浏览器清理、长时间挂机、某些隐私设置），下一次刷新就会被改派走。
所以 `ui/stickyNode.js` 在对局期间每 30 秒重写一次 cookie（`Max-Age` 7 天）。
代价是每分钟一次 `document.cookie` 写入，可以忽略；换来的是「对局期间绝不掉线」。
离开对局立刻停表并删除 cookie。

#### `sp_sticky` 由谁写

只能由**前端**写 —— nginx 是「看 cookie 做决定」的一端，它没法自己知道这个人是不是在打对局。

`public/js/ui/stickyNode.js`：

- `selectRoute(store.get()) === 'game'`（即 `match.public.phase ≠ LOBBY` 或 `room.inMatch`）
  → 写入 `sp_sticky=<sp_node cookie 的值>`，`Max-Age` 7 天
- 离开对局 / 回到大厅 → **立刻删掉**
- 页面刚打开时如果不在对局 → 也删掉（清掉上一次会话的残留）
- 拿不到 `sp_node` 就**不写**：猜一个节点写进去比不写更糟（会把人在错误的节点上钉死）
- 对局期间**每 30 秒续期一次**（见上一节），离开对局即停表 + 删除

已在 `public/js/main.js` 里 `startStickyNode(store, { selectRoute })` 启动；
admin 观战页不启动（观战者本来就不在对局里，写了反而把观战页钉在旧节点上）。

#### 踩过的坑（都实测确认过）

1. **`map` 出来的变量是只读的。** `$sp_cookie_open` 来自 `map`，对它 `set` 会**被静默忽略** ——
   不报错、`nginx -t` 也通过。第一版就是直接 `set $sp_cookie_open $sp_sticky;`，
   看起来改派了，实测一个都没生效，白测半天。必须另开可写变量（这里是 `$sp_final_open`）。
2. **`add_header` 的值是空串时，nginx 照样输出这个头。** 第一版把 `Set-Cookie` 的默认值给了空串，
   于是 `/healthz` 返回 `Set-Cookie: sp_route=; Max-Age=2592000` —— 浏览器把玩家的 `sp_route`
   清空，**每打一次健康检查就把人踢下节点**。默认值必须是 `$sp_node`（幂等写回当前节点）。
3. **`if` 块里的 `add_header` 会让外层所有 `add_header` 失效**（nginx 的按块继承规则）。
   `/healthz` 的 `X-SP-Node`、`X-SP-Accepts-New` 因此**一直是缺失的**，直到这次才修。
   解法：`if` 块里只 `set` 变量，`add_header` 全部留在外层。
4. **`if` 按书写顺序执行。** 先算完 `$sp_final_open` 才能拿它改派，顺序错了就是静默无效。
5. **没初始化的变量读出来是空串，空串不等于 0。** `$sp_dispatch` 必须先 `set 1`，
   否则「不改派」这个行为是靠巧合成立的。
6. **`tools/sync-open-nodes.ps1 -Apply` 会因「配置无变化」短路，即使改的是 `nginx.conf` 本身。**
   加 `-Force` 强制 reload（已修：`-Force` 现在真的能绕过短路）。

#### 自查命令

```powershell
# 核心矩阵（node-6 / node-30 是当前旧代码节点，实际节点号看 sync-open-nodes.ps1 输出）
1..30 | ForEach-Object {
  $n = $_
  # (a) 无 sticky → 必须不在旧代码节点上
  $h1 = curl.exe -k -s -o NUL -D - -H "Cookie: sp_route=$n" -H "Accept: text/html" https://127.0.0.1/
  $a1 = ($h1 | Select-String '^X-SP-Node:\s*(\d+)').Matches.Groups[1].Value
  # (b) 有对应的 sticky → 必须落回自己
  $h2 = curl.exe -k -s -o NUL -D - -H "Cookie: sp_route=$n; sp_sticky=$n" -H "Accept: text/html" https://127.0.0.1/
  $a2 = ($h2 | Select-String '^X-SP-Node:\s*(\d+)').Matches.Groups[1].Value
  if ($a2 -ne "$n") { "✗ node-$n sticky 没粘住，变成 $a2" }
}

# /healthz 绝不能清 cookie（看有没有 Set-Cookie: sp_route=;）
curl.exe -k -s -o NUL -D - -H "Cookie: sp_route=6" https://127.0.0.1/healthz | Select-String 'Set-Cookie'
```

单元测试：`cd repo-sync && node --test test/ui/stickyNode.test.js`（8 项）。

---

### 9.34c 管理员工具只能在自己参与的对局里打开（2026-10-31）

维护者的规则：
> 设置成观战和隐身观战时不能打开管理员工具。只有在自己游玩对局中才可以。

#### 判据（唯一一处实现：`public/js/ui/adminGate.js`）

`canOpenAdminTools(store.get())` 必须**全部满足**才返回 true：

| # | 条件 | 不满足的例子 |
|---|---|---|
| ① | `adminId === true` | 普通玩家、以及「登录了但不是 owner/admin」 |
| ② | `match.public` 存在 | 大厅、房间等待室里（还没开局） |
| ③ | 有 `room` 且知道自己的 `playerId` | 状态未就绪 |
| ④ | `room.spectators` 里**没有**自己 | **普通观战、隐身观战** |
| ⑤ | `room.seats` 里**有**自己 | 没席位却在对局里 = 在看别人打 |

④ 是最关键的一条：隐身观战（`?adminWatch=1&adminNode=N`）会把管理员加进 `room.spectators`，
所以它和普通观战走同一个判据，不需要单独识别。

#### 两道拦截，缺一不可

1. **点击层**：`mm/client.js` 的节点状态胶囊 click 里判 `canOpenAdminTools` 才派发事件。
   ⚠ `mm/client.js` 是注入的 IIFE，**import 不了 ES 模块**，又要同步判断，
   所以那里有一份**等价副本**。改判据时两边都要改 ——
   `test/ui/adminGate.test.js` 的最后一条测试会去源码里核对四条条件是否还在。
2. **事件层**：`public/js/ui/hud.js` 监听 `sp-open-admin-tools` 时**再判一次**。
   派发方已经挡了一层，但如果被绕过（或有人手动 `dispatchEvent`），这是唯一防线。

#### 为什么不用「观战者在 seats 里」来放行

换座位的瞬间可能出现「既在 seats 又在 spectators」的状态。
这时**按观战处理**（拒绝）—— 保守一侧永远不会让不该改场子的人改到别人的局。

#### 已验证（真实浏览器 + 真实模块）

| 场景 | 判据 | 面板 |
|---|---|---|
| 管理员在大厅 | false | 不出现 |
| 管理员在房间里（未开局） | false | 不出现 |
| **管理员在自己参与的对局中** | **true** | **出现**（`.admintools-host` innerHTML 708 字节） |
| 同一局里被标记成观战者 | false | 不出现（len 0） |

单元测试：`cd repo-sync && node --test test/ui/adminGate.test.js`（12 项）。

#### ★ 三道门：身份 / 权限 / 验码（2026-10-31 定稿）

上面 ①–⑤ 是「**在哪能点开**」。真正能不能用工具，还要过三道门，缺一不可：

| 门 | 字段（`welcome` 下发） | 判据 | 谁能过 |
|---|---|---|---|
| ① 身份门 | `adminId` | 账号 `role in (owner, admin)` | 管理员账号 |
| ② **权限门** | `gameTool` | 后台 `admin_perms` 里有 `tools.game` | owner 恒真；普通 admin 看权限表 |
| ③ 验码门 | `adminCode` | 手里有未过期、未被吊销的验码令牌 | 兑换过授权码的人 |

前端在 `adminGate.js` 里判 `adminId && gameTool`（**身份+权限**），
`adminTools.js` 组件内再判一次 `if (!adminId || !gameTool) return null`。
**没有权限的 admin 连取码框都看不到** —— 维护者明确要求「没权限不能打开授权界面」。

`gameTool` 是怎么到节点的：matchmaker 查库判定（`gameToolAllowed()`），
写进 `userToken` 的 `gameTool` 字段，节点 `readUserToken()` 读出来 → `session.gameTool` → `welcome.gameTool`。
节点只验签、不查库，所以必须这样带过去。

> ⚠ **旧令牌没有 `gameTool` 字段，一律按 `false` 处理**（保守）。
> 改了权限逻辑或升级后，管理员需要**退出账号重新登录一次**才有这个字段。
> 现场表现：管理员工具入口完全不出现，刷新也没用 —— 先查 `welcome.gameTool` 在不在。

##### 验码门的三条硬规则

1. **授权码只能被生成它的管理员本人兑换。**
   兑换身份**只取自登录会话**（`currentUser(req)`），请求体里的 `email` 一律不采信；
   另外再比对一次 `rec.uid === me.id`。
   篡改请求体塞别人的邮箱 → `403 not_your_code`；未登录 → `401 login_required`。
2. **有效期 4 小时，到点自动退回取码界面。**
   有效期由服务端 `adminToolTtlMs()` 决定，随兑换响应回 `ttlMs`，前端不再写死 4 小时。
   到点时前端会**清掉 `window.__SP_ADMIN_TOKEN` / `sessionStorage` / `sp.adminCodeExp` 并重连** ——
   只改一个布尔值是不够的，那样「面板退回了但手里还攥着旧令牌」。
   模块加载时也会先判过期，过期就不恢复令牌。
3. **兑换 / 退出授权都**不刷新页面**。**
   `net.rehandshake()` 在同一条连接上重发 hello，服务端重算后通过 `welcome` 把
   `adminCode` / `adminTools` 推下来，界面自己就切了。
   实测：兑换前 false/false → 兑换后 true/true → 退出后 false/false，
   `Page.frameNavigated` 计数全程 1（零刷新）。

##### 测试有效期用的开关

```powershell
$env:SP_ADMIN_TOOL_TTL_MS='60000'      # 1 分钟
pm2 restart matchmaker --update-env
# 验证完务必改回来（不设 = 4 小时），并确认 pm2 env 里已经没有这个变量：
pm2 env <matchmaker-id> | Select-String SP_ADMIN_TOOL_TTL_MS
```

> ⚠ pm2 会记住这个变量，`pm2 restart` 清不掉；要显式 `Remove-Item Env:\SP_ADMIN_TOOL_TTL_MS`
> 再 `pm2 restart matchmaker --update-env`。确认兑换响应里 `ttlMs: 14400000` 才算恢复。

##### 曾经踩过的坑

| 坑 | 后果 |
|---|---|
| `adminTokenFor()` 签的令牌没有 `iat` | 点过一次「退出授权」后，账号登录带来的令牌**永久**失效（`verifyAdminToken` 把无 `iat` 的令牌全废）。刷新也没用 |
| `/api/auth/me`、登录、改名都顺手发 `adminToken` | 「登录管理员账号」= 「工具直接可用」，验码门形同虚设 |
| 兑换后 `location.reload()`，令牌只在内存 | 一刷新就丢，而码 10 分钟就过期 —— 等于白换 |
| `verifyAdminToken` 不比对 uid | 普通玩家塞进别人的 owner 令牌会得到 `adminCode=true`（功能仍被拒，但界面显示错状态） |
| `seat.admin` 直接读 `session.admin`（三道门全过） | 没兑换码的 owner 在控制台被显示成「玩家」。**徽章 = 身份+权限**，不是「此刻能不能改数据」 |
| 只有 `startMatch` 算 `ps.admin` | 对局中才兑换授权码的人，`g.test` 一直被拒、甚至崩（`_testRate` 没初始化）。已在 `onHello` 同步 |
| `g.test` 只认房主（上游 `58fe3d50` 的 host-only） | **管理员不是房主时，点任何工具都回「只有房主能执行这条指令」**。见下面 9.34c-2 |

##### 9.34c-2 管理员不必是房主（2026-10-31 晚）

维护者实测：单人和别人开的房间，自己是管理员但不是房主 → 管理员工具能打开、
能选指令，**一点就报「只有房主能执行这条指令」**。

原因：`server/match/match/testCommands.js` 里 `TEST_FORBIDDEN` 那道门已经放行了
`ps.admin`（本服加的），但紧接着还有一道上游的判断：

```js
if (ps.playerId !== this.hostId) return fail(ERR.NOT_HOST);   // ← 上游 host-only
```

上游这么写是对的：测试模式开关挂在房间上，命令改的也是房主的座位，别人下没意义。
但本服的「游戏内管理员工具」是另一回事。

现在放行条件改成二选一（都先过 `TEST_FORBIDDEN`）：

| 条件 | 含义 |
|---|---|
| `ps.admin === true` | 三道门全过的管理员（身份 + `tools.game` 权限 + 验证码） |
| `ps.playerId === this.hostId` | 上游原有的房主（测试模式下房主仍可下命令） |

`ps.admin` 只由 `lobby.onHello` 从**已校验的** `session.admin` 写入，客户端改不了
（`msg.admin` 之类的伪造字段无效，有测试守着）。

> 命令仍然**只改执行者自己的座位**（`_applyTest` 全走 `ps.*`），
> 所以管理员改的是自己那一队的数据，不会动房主或别的玩家。

客户端 `adminTools.js` 的 `NOT_HOST` 文案也跟着改了：
「这条指令需要管理员身份或房主身份。若你刚兑换了验证码，刷新一次页面再试。」

**生效方式**：`server/` 改动 → **必须重启节点**（刷新页面不够）。

#### ★★★ 管理员相关的总索引（2026-10-31 一天里连出 6 个问题，先读这里）

这一天维护者陆续报了 6 个「管理员功能不对」的问题，**根因只有 3 类**。
以后碰到「管理员 XX 不生效」，先按下表对号入座，不要重新发明判据。

**根因 A：把「身份」和「能力」混成一个判据**（出现 3 次）

| 编号 | 现象 | 错误判据 | 正确判据 | 详见 |
|---|---|---|---|---|
| A1 | 后台把我显示成「玩家」 | `session.admin`（三道门） | `seat.admin = adminId` | 9.34c-1b |
| A2 | 没勾 `tools.game` 的 admin 显示成「玩家」 | `adminId && gameTool` | `seat.admin = adminId` | 9.34c-1b |
| A3 | **管理员建的房还在 15 分钟倒计时** | `session.admin`（三道门） | `adminId` | 9.34c-1c |

> 口诀：**保护别人的对局数据 → 三道门；只影响管理员自己 → 只看 `adminId`。**

**根因 B：权限判据卡住了非房主**

| 编号 | 现象 | 原因 | 详见 |
|---|---|---|---|
| B1 | 管理员不是房主 → 点工具回「只有房主能执行这条指令」 | 上游 `g.test` 是 host-only | 9.34c-2 |

**根因 C：担心「管理员操作被别的玩家看见」**

| 编号 | 结论 | 详见 |
|---|---|---|
| C1 | 其他玩家看不到任何痕迹（`m.public` 里没有 `test*` 字段、无推送、无客户端标记） | 9.34c-3 |

**另外 4 个不在「判据」范畴、但同期出现的问题**：

| 现象 | 根因 | 详见 |
|---|---|---|
| 玩着玩着「突然刷一下」 | 30 个节点 `build` 指纹不一致（`fs.copyFileSync` 不带 mtime + `data/` 里的各机配置被算进指纹） | §9.34e「跨节点突然刷一下」 |
| 玩着玩着「连接已中断，一闪就好」 | `rolling-restart` 每 10 分钟重启一批「空闲 + 旧代码」节点。当天 `server/` 被改多次 → 一直追着重启 | **§9.23b** |
| 管理后台管理员标签颜色和节点控制台不一样 | `admin.html` 没引 `/__admin-ui/room-tags.css`，自己有一份本地副本 | 「房间玩家标签」那一节 |
| 后台叫「最高管理员」不好听 | — | 维护者定为「服主」，见「权限等级」一节 |

**改动后的固定验证动作**（别跳）：

```powershell
# 1. 判据类改动：跑这两组测试（都有反向验证过）
node --test test/lobby.test.js          # seat.admin badge is about IDENTITY
node --test test/test-mode.test.js      # 管理员的「待遇」只看身份

# 2. 改完 server/ 必须重启节点，且只能重启 matches=0 && rooms=0 的
#    （rolling-restart.ps1 每 10 分钟自动处理空闲节点）

# 3. 改了共享样式：两个后台都能吐同一个文件，且本地无重复规则
curl http://127.0.0.1:3080/__admin-ui/room-tags.css
curl http://127.0.0.1:3090/__admin-ui/room-tags.css
```

##### ★ 9.34c-1b 「管理员」徽章只看身份，不看权限（2026-10-31 踩了两次）

这一条被写错过**两次**，都被维护者发现：

| 写法 | 后果 |
|---|---|
| `seat.admin = session.admin`（三道门：身份+权限+验证码） | 没兑换验证码的 owner 在后台显示成「玩家」 |
| `seat.admin = adminId && gameTool`（身份+权限） | **没勾 `tools.game` 的 admin 显示成「玩家」** |

**正确判据只有一个：`seat.admin = adminId === true`。**

三件事必须分清，别再来回搅：

| 字段 | 含义 | 判据 |
|---|---|---|
| `seat.admin` | **身份**：这个账号是不是 owner/admin。后台那个「管理员 / 玩家」标签读它 | 只看 `adminId` |
| `session.gameTool` | **能力**：有没有 `tools.game` 权限。决定了工具界面能不能打开 | 权限表 `tools.game` |
| `ps.admin`（Match 里） | **此刻能不能改这局数据**。`g.test` 放行用它 | `adminId && gameTool && adminCode` 三道门全过 |

> 一句话：**身份是身份，权限是权限。** 一个人是管理员，不代表他能改数据；
> 但没有权限也不该让他看起来像普通玩家。

改动位置有两处，**必须同时改**（否则实时同步和下发会不一致）：

- `Lobby.humanSeat()` 里的 `admin:` 字段（下发给客户端）
- `lobby.onHello()` 里的 `wantBadge`（重连/换码时实时同步座位标记）

测试：`test/lobby.test.js` 的「seat.admin badge is about IDENTITY」，
反向验证过 —— 把判据退回 `adminId && gameTool` 会 FAIL。

##### ★★ 9.34c-1c 「身份待遇」全部只看 `adminId`（2026-10-31，维护者：「这些功能都不需三道门」）

维护者发现**管理员建的房间居然在 15 分钟倒计时**（截图里「后同盟将自动销毁」）。
根因和上面一模一样：`room.adminCreated` / `room.noExpire` 用的是 `session.admin`（三道门），
他还没兑换 6 位验证码 → `adminCreated = false` → 房间失去免销毁资格。

**判据总表**（以后动任何 admin 相关分支，先对这张表）：

| 分支 | 属于 | 判据 | 位置 |
|---|---|---|---|
| `seat.admin`（后台徽章、控制台标签） | 身份 | `adminId` | `Lobby.humanSeat` / `onHello` |
| **管理员房免销毁** `room.adminCreated` / `noExpire` | 身份 | `adminId` | `create` / `syncNoExpire` |
| **免销毁生效** `adminOwnerOnline()` | 身份 | `adminId` + 在线 | 同上（调用点 `forever`） |
| 维护开关豁免：建房 | 身份 | `adminId` | `create` |
| 维护开关豁免：匹配队友 | 身份 | `adminId` | `room.matchmaking` |
| 维护开关豁免：开始游戏 | 身份 | `adminId` | `room.start` |
| 限流豁免：同网段建房数 | 身份 | `adminId` | `create` |
| 限流豁免：同网段 AI 数 | 身份 | `adminId` | `room.addBot` |
| 限流豁免：同网段对局数 | 身份 | `adminId` | `room.start` |
| 限流豁免：版本提议频率 | 身份 | `adminId` | `room.proposeVersion` |
| **`g.test` 放行**（改对局数据） | 能力 | 三道门 | `routeGameNow` + `Match.applyTestCommand` |
| **工具面板能不能打开** `welcome.adminTools` | 能力 | 三道门 | `net.js` |
| **重负载限流**（`HEAVY_TYPES`） | 能力 | 三道门 | `net.js:692` |

> **一句话判据**：这条规则保护的是**别人的对局数据**吗？
> 是 → 三道门（`session.admin` / `ps.admin`）。
> 不是（只是这个管理员自己建房、开匹配、建房间、免销毁、绕限流）→ 只看身份 `adminId`。

**为什么维护开关和限流也算身份待遇**：它们的注释本来就写着「便于维护期间自测」，
而维护者本人就是管理员。要求他先换码才能自测，等于把维护工具锁在了维护场景之外。

测试：`test/test-mode.test.js` 的「管理员的「待遇」只看身份，不要求兑换验证码」——
构造一个 `adminId=true, adminTool=false`（三道门不成立）的 owner，断言
`adminCreated === true`、`noExpire === true`、`adminOwnerOnline === true`。
反向验证：把判据退回 `session.admin` 会 FAIL（`管理员建的房 = 管理员房` 断言失败）。

**生效方式**：`server/` 改动 → **必须重启节点**。


> ⚠ **旧令牌没有 `gameTool` 字段，一律按 `false` 处理。**
> 所以改过权限或升级过节点之后，管理员必须**退出账号重新登录一次**，
> 否则 `gameTool` 一直是 false，工具面板打不开。徽章不受影响（只看 `adminId`）。

##### 9.34c-3 其他玩家看不到任何「管理员在用工具」的痕迹（2026-10-31）
维护者要求：管理员用工具时，**其他玩家那边不能有任何提示**，只有管理员自己看得到。

三层保证，都已有测试守着（`test/test-mode.test.js`）：

| 层面 | 为什么看不见 |
|---|---|
| **审计日志** `testLog` / `testActions` / `test` / `testTimers` | 只由 `views.js` 在 `this.test === true`（**测试房间**）时写进 `m.public`。管理员工具跑的是**普通房间**（`test=false`），这整块根本不会输出 |
| **推送消息** | `testCommands.js` 里**一次都没有** `broadcast` / `tickerText` / `sendTo` —— 管理员执行命令不产生任何聊天栏、飘字、提示 |
| **客户端界面** | `ui/testConsole.js`（测试控制台）、`screens/result.js`、`screens/settle.js`、`ui/hud.js`、`ui/matchChrome.js` 里所有「测试对局」标记，都要求 `pub.test === true`，普通房间不成立 |

> ⚠ **公开游戏数据是例外，但那不是「提示」**：
> `m.public` 里本来就有 `lp` / `shopLevel` / `boardCount` / `bonds` / `skins`，
> 管理员改等级、加棋子、改 LP 之后，队友的界面上**能看到数字变了**。
> 这些是上游设计里对队友公开的对局信息，隐藏它们反而会让队友看到不一致的状态。
> 管理员改的是**自己那一队**（`_applyTest` 全走 `ps.*`），房主和队友的**私有**数据
> （资金 `funds`、手牌）不受影响 —— 有测试断言这一点。

---

### 9.34d 防消极游戏（2026-10-31）

维护者的规则（分**五次**修订，最终是这个样子）：

> 消极游戏自动踢出；被踢的人本局不能自己加回来；
> **单人（不足 2 个真人）不判定**；
> **~~挂机 4 分钟也踢~~ → 已取消（2026-10-31 晚）：只要「操作挂机检测」，不要「时间挂机检测」。**

#### ★ 先说最重要的一课：这套机制原本就有，但**从来没生效过**

`MatchIntents._trackActivity()` 里早就写了两条规则，`server/lobby.js` 也写了 `kickIdle()`。
但创建 Match 时**没传 `onIdleKick` 回调**，于是：

```js
this.onIdleKick?.(ps.playerId, 'idle');   // 可选链吞掉，永远不执行
```

结果：**只弹一个 toast，人照样留在局里**。而且这个 bug 静默了不知道多久 ——
没有报错、没有日志，界面还"正常提示"了，只有去读 `ps.admin` / 查代码才发现。

> **教训：写「回调式」扩展点时，一定要检查调用方是否真的接线。**
> `?.` 会把漏接线变成静默失败。
> `patcher/new/server/lobby.js:1480` 里本来有这行接线，升级时漏合并到了
> `server/lobby.js` —— 这也是「补丁完整性」检查之外，需要人工复检的一类漂移。

#### ★★ 时间挂机检测已停用（2026-10-31 最终决定）

维护者原话：**「你把时间挂机检测取消吧，我只要操作挂机检测的。」**

| 检测方式 | 现在 | 说明 |
|---|---|---|
| **时间**：坐在房间里 N 分钟没消息 → 踢 | ❌ **已停用** | 等人、去趟厕所、切出去看攻略都是正常行为，等待阶段没有任何人因此受损。维护者被踢过一次 |
| **操作**：对局中连续 2 回合「只花钱不部署」或「什么都不做」→ 踢 | ✅ 保留 | 这才是真正要的「消极游戏」判定 |

实现上的三处改动：

1. `LOBBY_DEFAULTS.idleKickMs` 默认值 `4 * 60_000` → **`0`**
2. 构造函数里启动 `idleTimer` 的那段**整段注释掉**（要恢复时一起放开）
3. `sweepIdle()` 第一行直接 `return`，原实现保留在下面的块注释里供参考

> ⚠ **「操作挂机检测」完全不受影响**：它走的是
> `MatchIntents._trackActivity` → `onIdleKick` → `lobby.kickIdle(...)`，
> 与 `sweepIdle` / `idleKickMs` 没有任何关系。

#### 现在的完整规则

**对局中**（`_trackActivity`，只在第 1–4 回合判定）：

| 规则 | 条件 | 动作 |
|---|---|---|
| 一 | 连续 2 回合**花钱**（买/刷新/升级）却**一次没部署** | 踢出 |
| 二 | 连续 2 回合**既不购买也不部署** | 踢出 |

不判定的情况（**全都必须满足才判**）：

- **真人数量 < 2** —— 单人局（一真人 + 任意 AI 都算单人）
- 第 4 回合之后（中后期踢人会让整局失衡）
- AI 座位
- 已经被踢过的（`ps._idleKicked` 标记）

**房间里**（`sweepIdle` + `idleKickMs`）：

- **已停用**。坐着多久都不会因为「时间」被踢。
- 要恢复：`idleKickMs` 设正数 + 放开构造函数里的 `idleTimer` + 去掉 `sweepIdle` 开头的 `return`。
- 恢复后行为：坐着、没点准备、连接着、超过阈值没消息 → 移出；
  已点准备的 / AI / 断线的**不算**（断线另有 15 分钟重连窗口）。

#### ⚠ 写这类测试的坑（踩了两次）

`test/match/idle-no-rejoin.test.js` 的 `make()` 里，`sess` 是**普通对象**、没注册到 `registry`。
而 `sweepIdle` 内部第一步就是 `this.registry.byId(seat.playerId)` —— 拿到 `null` 就 `continue`。
**用那种 sess 写的「不会踢」测试会假通过**（不管实现对不对都绿）。

正确写法：自己用 `registry.create(name)` 造真实 session，并加一条前提自检
`assert.equal(reg.byId(guest.playerId), guest)`。

#### 两个容易写错的细节

1. **判据是建局快照 `loneHuman`（参考版口径，2026-11-07 改回）。**
   合作房「开局只有一个真人」（一真人 + 若干 AI）→ `loneHuman === true` → 完全不判定；
   单人模式（`mode: 'solo'`）同样不判定。
   注意**不要**改成「实时数真人」：`_humanCount()` 那种写法在「2 人开局、中途走掉一个」之后
   会把这局当成单人局而停止判定，等于给中途退出的房间开后门 —— 参考版在这种情况下**照样**
   把剩下那个挂机的人移出。快照跟着存档走（`snapshot.js` 的 `loneHuman`），读档后不会变。
2. **被踢后要留记录，否则他立刻能加回来。**
   记录放在 `room.idleKicked`（`Map<accountId, {...}>`），
   `join()` 一开始就查，命中回 `ERR.IDLE_KICKED`（「你因消极游戏被移出本局，本局不能自己加回来」）。

   - 按 **`accountId`** 记，不按 `playerId` —— 重连会换 `playerId`，按它记等于没记。
   - 记录**挂在房间上**：房间散了就一起没，不会「被踢一次、以后永远进不了这个房」。
     换新房间（新开局）也不受影响。
   - 没有 `accountId` 的游客无法追踪，只照常移除、不记录（不崩）。

#### 相关文件

| 文件 | 职责 |
|---|---|
| `server/match/match/intents.js` | `_trackActivity`（只记 `afkActed`）、`ps._idleKicked` |
| `server/lobby.js` | `kickIdle()`、`sweepIdle()`（**已停用**）、`idleKickMs`（**0**）、`onIdleKick` 接线、`room.idleKicked` 与 `join()` 的拦截 |
| `shared/constants.js` | `ERR.IDLE_KICKED` + 文案 |
| `server/match/Match.js` | `_testRate` / `testLog` / `testTimers` 的初始化（原来只在建局有管理员座位时建，对局中兑换授权码会崩，已在 `applyTestCommand` 里按需补齐） |

#### 自查命令

```powershell
cd repo-sync
node --test test/match/idle-guard.test.js       # 10 项：两条规则/单人豁免/退到1人/不重复踢/AI
node --test test/match/idle-no-rejoin.test.js   # 9 项：按账号拦/换 playerId 拦不住/别人不受影响/换房能进
                                                #       + 时间挂机已停用（2 项）/ idleKickMs=0
                                                #       + 操作挂机检测仍在（2 项）
```

> ⚠ 测试环境 `data/create-room.json` 是 `{"enabled":false}`（建房维护开关），
> `lobby.create` 会回 `CREATE_DISABLED`。测试里给 session 加 `admin: true` 借道建房
> （代码里管理员无视维护开关），这与被踢判定无关。
> 另外 `fail()` 返回的是 `{ error }`，**没有 `ok` 字段** —— 断言要用 `error`，别写 `ok === false`。

---

### 9.34e 今天顺手修的几处小的（2026-10-31）

#### 后台「生成验证码」的字太小

`matchmaker/public/admin.html` 里这一行写了**两个 `style` 属性**：

```html
<code id="toolCodeOut" style="font-family:monospace;..." style="font-size:20px;color:#9ff0d8"></code>
```

HTML 同一标签的重复属性，浏览器**只认第一个**，第二个整个丢弃 ——
于是 6 位码一直是默认 12px + 全局 `code{color:#f0c674}` 的黄色。
改成在 `<style>` 里用 `#toolCodeOut{...}`（28px、薄荷绿、加粗、带字距），
另外加了 `:empty{display:none}`（没生成码时不占空框）和 `[data-state="used"]` 变灰。

> **教训：HTML 里重复属性是静默失败的**，不报错、不警告，只有肉眼看样式才发现。
> 改这类单行内联样式时，先 `Select-String 'style="'` 数一下同一行有没有两个。

#### 有观战按钮时，节点状态胶囊会左右位移

对局顶栏容器是 `topbar__left`（flex + `gap:10px`）。节点状态胶囊插在**延迟胶囊后面**，
而游戏本体的观战胶囊（`SpectatorPill`）**也渲染在延迟胶囊后面** —— 两者抢位置，
观战者一出现节点状态被推右 34px（实测 `left 199 → 233`），归零又弹回来。

修法（`mm/client.js` 的 `place()`）：

1. 每次把观战胶囊挪到**节点状态之后**，节点状态的位置就只由延迟胶囊宽度决定；
2. 节点状态自身 `margin-left` 清零（间距交给容器 `gap`）——
   原来 `margin:10px` 叠加 `gap:10px`，会让 `left` 在 165/167 之间跳 2px；
3. 补 `flex: 0 0 auto`，避免被 flex 伸缩带着走。

实测：反复插拔观战胶囊 6 次，`delta` 全部为 0。
（`before` 值在 165~175 之间浮动是延迟数字宽度变化，与观战无关。）

#### `tools/sync-open-nodes.ps1` 的 `-Force` 曾经是假的

脚本里声明了 `[switch]$Force`，但「配置无变化」的短路判断在它之前就 `exit 0` 了 ——
于是**改了 `nginx.conf` 本身**（`open-nodes.conf` 没变）跑 `-Apply`，会被当成"没变化"跳过，
新配置**一直不上线**。已改成 `if ($oldContent -eq $newContent -and -not $Force)`。

另外仓库里的这份脚本一度落后于部署目录（缺 `$EXCLUDE` 保留名单），已同步。

#### 部署脚本的分发范围

`deploy/sync-nodes.cjs` 的 `DIRS = ['public','shared','server','plugins','packs','schemas']` ——
**`public/` 在里面**，所以 `public/js`、`public/css` 的改动要跑一次 `--apply` 分发到 30 台。
（但改完不用重启节点：静态文件玩家刷新即可。）

#### ★ 跨节点「突然刷一下」：build 指纹必须与内容一致（2026-10-31）

维护者反馈：玩着玩着会**突然刷一下**，问是不是网络不好。

**不是网络问题。** 查下来 30 个节点的 `/healthz.build` 分成 **4 种**：

```
bb91f23812e1  →  20 个
606fdcd17256  →   8 个
30ef69bcf64e  →   1 个（node-1）
5cf406bb8a38  →   1 个（node-30）
```

代码内容其实**完全一样**，差别全在文件 mtime/size 上。指纹一变，`ui/buildGuard.js`
就当「服务器更新了」→ 触发刷新。玩家在两个节点之间跳转时就会莫名其妙刷一下。

两个独立的根因：

| 根因 | 为什么发生 | 修法 |
|---|---|---|
| `fs.copyFileSync` 不给目标写源文件的时间戳 | 每个节点在**不同的时刻**被分发，mtime 各不相同 | `deploy/sync-nodes.cjs` 复制完补 `fs.utimesSync` |
| `buildTag.js` 把 `data/` **整个**算进指纹 | `data/` 混了两类东西：浏览器要下载的数据，和**每台机器各自的运行时配置** | 加了 `LOCAL_RUNTIME_FILES` 排除表 |

被排除的三个文件（**它们本来就该各机不同**）：

- `data/create-room.json` —— 建房开关
- `data/room-ttl.json` —— 房间 TTL
- `data/assets.json` —— 资源清单（各机素材挂载点/重建时间不同）

另外 `*.bak-xxx` / `*.old` / `*.orig` 这些维护者手工副本也一并排除
（node-1 上就躺着一堆 `data/assets.json.bak-*`）。

改完实测：**30 个节点算出同一种指纹**（构造测试里也钉死了这一点，
见 `test/build.test.js` 的「每台机器各自的运行时配置不参与指纹」）。

```powershell
# 一次性把现存节点的 mtime 对齐到 repo-sync 源文件（以后 sync-nodes 会自己带）
node deploy/sync-mtime.cjs            # 预演
node deploy/sync-mtime.cjs --apply    # 执行
```

> ⚠ **`buildTag.js` 是 `server/` 代码，必须重启节点才生效。**
> 重启前各节点仍然算出旧指纹 —— 这就是为什么改完之后还会「刷一下」，直到全部重启完。
> 现在的做法：只重启 `matches=0 && rooms=0` 的节点，有对局的等它空下来
> （`deploy/rolling-restart.ps1` 每 10 分钟会自动处理空闲节点）。

---


---

### 9.34f 官方特效的挂点数据：`skins` 段缺一条，特效就「贴在脚下」（2026-11-01 排查，**未修，等上游**）

**现象**：维护者截图反馈「史尔特尔 S3 的技能特效位置不太对」——一个火焰大圆环套在
身体下半截，位置明显偏低，不是原版挂在手/武器上的样子。

**查下来是数据缺失，不是代码 bug，也不是本服改的。**

#### 三个数据文件，各管一件事

| 文件 | 客户端读它做什么 | 缓存 |
|---|---|---|
| `/data/local-fx.json` | **哪些特效文件存在**（prefabs / tex / mesh 清单） | `no-cache` |
| `/assets/local/fx/index.json` | **哪个干员的哪个技能用哪些特效 + 挂点坐标** | 30 天 immutable（带内容 hash） |
| `/assets/local/fx/textures.json` | 贴图尺寸表 | 同上 |

`index.json` 有六段，**本服曾经比补丁包少四段里的条目**（2026-11-01 已用补丁包整份覆盖）：

| 段 | 补丁包 | 本服（修前） | 差 |
|---|---|---|---|
| `units` | 541 | 541 | 0（内容逐条一致） |
| **`skins`** | **535** | **510** | **-25** |
| `skills` | 630 | 596 | -34 |
| `projectiles` | 562 | 541 | -21 |
| `prefabs` | 4671 | 4518 | -153 |
| `generic` | 5 | 5 | 0 |

**`skins` 段就是挂点坐标表。** 没有它，`mounts.js` 的 `skinPoint()` 返回 `null`，
走 `unitPoint()` 的兜底：

```js
// mounts.js：no such point: a plausible fallback over the feet
const h = kind === 'head' ? 0.75 : kind === 'muzzle' ? 0.4 : 0.3;
out[1] += h * 0.866 * k;   // 向上约 0.26 格
out[2] -= h * 0.5 * k;
```

**特效就落在「脚下往上 1/4 格」**，而不在挂点上 —— 这就是那个位置偏低的大圆环。

史尔特尔 S3 的两个主打特效都用 `MP_SPECIAL_1`（`spawn=9`）：

```
surtr_skill_03_start   spawn=9 (MP_SPECIAL_1)  follow=6 (SPECIAL_0)
surtr_skill_03_buff    spawn=9 (MP_SPECIAL_1)  follow=6 (SPECIAL_0)
surtr_skill_03_range   spawn=5 (GROUND_CENTER)  ← 这个是格子坐标，本来就对
```

补上 `skins.char_350_surtr` 之后：

```
SpecialPoint1.front = { pos:[0.631634,0.473811,-0.389025], bone:"F_Rb_Weapon2", followRot:true }
```

**注意 `bone` 只是「跟随哪根骨骼」，实际位置由 `units.js boneOffset()` 实时从骨架读**，
所以只要骨架里有 `F_Rb_Weapon2`，位置就是准的（默认和时装的骨架里都有）。

#### ★ 仍然没解决的：穿皮肤时挂点一律失效（**上游行为，等作者修**）

`wiring.js`：

```js
skinOf(u) { return u && u.skin && this.idx ? this.idx.skins[u.skin] || null : null; }
```

`u.skin` 是玩家**当前穿的**那套。而 `index.json` 的 `skins` 段**只有 `defaultskin` 一份**
（`source: "chararts/char_350_surtr.ab defaultskin"`，补丁包 535 条全是这么来的）。所以：

| 玩家选的 | `skinOf()` | 特效位置 |
|---|---|---|
| 默认 | 有数据 | ✅ 正确 |
| **精英二**（`char_350_surtr_2`） | `null` | ❌ 兜底，偏低 |
| **任何时装**（`char_350_surtr_it_1` …） | `null` | ❌ 兜底，偏低 |

**这是上游设计，不是本服引入的**（补丁包里一条时装挂点都没有）。

可能的修法（**2026-11-01 维护者决定先不做，避免和上游撞车**）：

```js
// 时装查不到时回退到干员本体的挂点
skinOf(u) {
  const s = u?.skin ? this.idx?.skins[u.skin] : null;
  return s || (u?.charId ? this.idx?.skins[u.charId] : null) || null;
}
```

改这里要动 `public/js/render/vfx/wiring.js`（上游文件），
**必须归档进 `patcher/features/game-core-client-render/files/` 并在 `patcher/README.md` 登记**，
否则上游升级会丢。先观察上游有没有修这个。

#### 怎么复查（将来上游修了，或想自己动）

```powershell
# 1) 本服 index.json 的六段够不够
node -e "const d=require('D:/Stronghold-Protocol/shared/assets/local/fx/index.json');for(const k of ['units','skins','skills','projectiles','prefabs'])console.log(k,Object.keys(d[k]).length)"

# 2) 穿皮肤时挂点是否失效能直接看出来
node -e "const d=require('D:/Stronghold-Protocol/shared/assets/local/fx/index.json');for(const s of ['char_350_surtr','char_350_surtr_2','char_350_surtr_it_1'])console.log(s,!!d.skins[s])"
```

第 2 条如果时装那一行是 `false`，说明这个坑还在。

#### 教训

**改 `index.json` 这类多段索引时，必须逐段比对，不能只看自己关心的那一段。**
2026-11-01 第一次合并只看了 `units`（发现缺 25 个干员），
**漏掉了 `skins` / `skills` / `projectiles` 三段各缺 20–34 条**，第二天才发现，
白让人以为是代码 bug 查了一轮。补丁包本来就是超集（本服独有 0 条），
最省事的做法是**整份采用补丁包的 index.json**，而不是手工合并。


### 9.33 每小时节点巡检（`SP-Node-Check`，2026-10-30 新增）

**为什么有它**：游戏节点的 `server/` 代码改了必须重启进程才生效，而**重启会踢掉该节点上
所有玩家的 WebSocket**，正在打的对局会中断。所以「改完代码 → 什么时候重启 30 个节点」
一直是个反复要判断的事：既要确认哪些节点落后，又要确认哪些节点此刻是空的。

**它做什么**（`tools/check-nodes.ps1`，计划任务每小时跑一次，SYSTEM 身份）：

1. 拉 30 个节点的 `/healthz`，收集 `rooms` / `matches` / `sockets` / `humans`
2. **逐个节点检查服务端源码里有没有每一项修复的标志串**（见下面「按修复内容判断」）
3. 列出缺修复的节点，并逐个标出**能不能安全重启**
4. 结果同时打到控制台和 `logs/node-check.log`（追加、带时间戳，可回看趋势）

**它不做什么**：**绝不重启任何东西**。`★ 可以重启` 只是一个建议，真正重启由人拍板。

#### ★ 判据一：按「缺哪个修复」判断，**不要按 build 哈希判断**（2026-10-31 改）

第一版脚本是按 `/healthz` 的 `build` 值判断的，**方向错了**。

`build` 是节点启动时对 `BUILD_INPUTS`（`public/index.html`、`public/js`、`public/css`、
`server/sim`、`shared`、`data`）整棵树求的哈希，**进程里只算一次**（`buildTag.js` 的
`buildCache`）。所以只要 `public/js` 改过一个字节，不同时间重启的节点就各自拿到不同的
`build` —— 哪怕它们跑的功能代码**完全一样**。

2026-10-30 实测到的假警报：30 个节点出现 **6 种** `build`，被报成「23 个节点跑旧代码」。
逐个核对后：

```
所有节点的 server/lobby.js         哈希完全相同  F7AEDA9D6BC7
所有节点的 ui/gameComponents.js    哈希完全相同  0D70C52C
data、server/sim                   文件数与总字节完全相同，mtime 也相同
真正缺修复的只有 3 个节点
```

**也就是说按 build 判，20 个是噪音**，还会误导人去重启本来不需要重启的节点。

正确的做法是区分两类改动：

| 改动位置 | 生效方式 | 巡检要不要管 |
|---|---|---|
| `public/js`、`public/css`、`shared/`、`data/` | 静态文件，**玩家刷新即生效** | ❌ 不用管 |
| `server/**`（`lobby.js`、`net.js` …） | 进程内代码，**必须重启** | ✅ 只查这些 |

所以脚本里维护了一张 `$SERVER_FIXES` 表，每项是一个「必须重启才生效」的修复，
用**源码里的标志串**判定节点是否已含它。加新修复时往表里加一行即可：

```powershell
@{ Id='onDisconnect-watcher'; Name='…'; Date='2026-10-30 21:37';
   File='server/lobby.js'; Pattern='const seat = player \|\| room\.watcherOf\(session\.playerId\);' }
```

⚠ `Pattern` 必须选「**只有修复后才会出现**」的字符串，且不能太泛，否则永远为真、
巡检就失去意义。**改完表一定要验证它真的能报错**（见下面「自检」）。

#### ★ 判据二：「能重启」= `matches=0` **且** `rooms=0` **且** `sockets=0`

只看 `matches` 不够：`sockets` 有残留（玩家还连着大厅、或断线后没清干净）时重启
同样会踢人；`rooms>0` 时房间会被销毁。三个都为 0 才算真空。

#### ★ 判据三：Redis 房间文档里有没有 `connected` 字段

巡检最后一段会跑 `tools/check-redis-connected.cjs`，报告「多少节点的房间文档已带
`connected`」。它回答一个具体问题：**现在能不能把 matchmaker 的在线判断改成严格模式。**

背景（2026-10-31）：控制台的「观战席」永远显示在线，哪怕玩家在游戏界面里已是灰的
（那里读 `room.state` 的真实值）。根因是 `lobbyState.js` 序列化时**没存 `connected`**：

```js
spectators: room.spectators.map((s) => ({ playerId: s.playerId, name: s.name, ... }))
```

而 matchmaker 用 `s.connected !== false` 判在线 —— `undefined !== false` 恒为 true。

**修法分两半，且必须按顺序**：

1. **让节点写出这个字段**：`SEAT_FIELDS` 加 `'connected'`、观战席序列化加 `connected: s.connected !== false`。
   已分发到 30 个节点，但**只有重启过的节点才会真正写**——Redis 里已有的旧文档不会自己补。
2. **改 matchmaker 的判断**：把 `!== false` 改成 `=== true`。

⚠ **第 2 步不能急**。2026-10-31 实测：在节点还没重启时就改了，结果
**83 个座位全部显示离线**（缺字段 = 全部判成 false），比原来「全部显示在线」
更误导，**当场回滚**。

所以顺序是：先重启节点 → 确认本脚本报「30/30 已带 connected」→ 才改 matchmaker。
巡检每小时的这一段就是在等这个信号。

```powershell
node tools/check-redis-connected.cjs --sample 2
#   已带 connected 字段的节点: 26 / 30 ✓
#   待重启: 1,3,4,...
#   无房间（未验证）: 2,5,6,...
#   ★ 可以把 matchmaker 的 !== false 改成 === true 了
```

用 Node 而不是 PowerShell：房间文档动辄几十 MB，PowerShell 的 TCP 读取 + JSON 解析
实测会卡到几分钟超时，Node 处理同样的数据是秒级。

#### 巡检脚本的自检方法（重要）

一个「永远报全通过」的巡检等于没有巡检。**每次改 `$SERVER_FIXES` 或判定逻辑后，
演练一次反例**：

```powershell
# 临时把某个节点的修复标志改回旧写法
$f = 'node-30\server\lobby.js'; Copy-Item $f "$f.bak" -Force
$c = [IO.File]::ReadAllText($f); $c = $c.Replace('watcherOf(session.playerId)', 'spectatorOf(session.playerId)')
[IO.File]::WriteAllText($f, $c)
# 跑巡检 → 必须报「缺 1，节点 30，★ 可以重启」
# 然后把 .bak 覆盖回去
```

2026-10-31 这样演练过一次，确认脚本能准确报出缺失节点。

#### 历史：SYSTEM 计划任务找不到 pm2（按 build 判断时期的问题，已随判据一失效）

原脚本需要 pm2 的 `pm_uptime` 推算「最新 build」。但**计划任务以 SYSTEM 运行**：

```
APPDATA     = C:\WINDOWS\system32\config\systemprofile\AppData\Roaming   ← 这里没有 pm2
PATH has npm = False
```

所以既不能写 `pm2`，也不能按 `$env:APPDATA` 拼路径。最终做法是
**从正在运行的 pm2 守护进程反推**：

```powershell
$daemon = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'pm2\\lib\\Daemon\.js' } | Select-Object -First 1
```

⚠️ 这里还有个坑：命令行形状是 `<node.exe 完整路径> <Daemon.js 完整路径>`，
两段之间**只有空格、没有引号**。用 `([A-Za-z]:\\[^"]*?Daemon\.js)` 会连 node.exe
的路径一起吞进去，`npmDir` 变成 `D:\nodejs\node.exe C:\Users\...\npm`，永远找不到。
必须用 `[regex]::Matches(...)` 取**最后一个**盘符路径：

```powershell
$ms = [regex]::Matches($daemon.CommandLine, '[A-Za-z]:\\[^\s"]*?Daemon\.js')
$daemonJs = $ms[$ms.Count - 1].Value
```

**排查这类「SYSTEM 下脚本行为不对」的通用方法**：不要在普通 shell 里试（那总是好的），
写一个临时脚本由 SYSTEM 计划任务执行、把诊断写到文件里，再读那个文件。
本次就是这样一眼看出 `npmDir` 拼错的（`tools/check-nodes.ps1` 里也保留了这个说明）。

---

### 9.32 素材改写正则取太早 → 大量图片走外站（2026-10-30，**根因已定位**）

**现象**：立绘/头像/技能图标大量不出来（维护者原话「基本上每个都有，不只是助力」），
资源加载慢、商店池立绘出不来、悬赏决策要等。

**根因**：`public/js/ui/gameComponents.js` 第 28 行

```js
const REMOTE_ASSET_RE = __spRemoteAssetRe();   // ← 模块级常量，加载时算一次
```

`__spRemoteAssetRe()` 靠 `window.__SP__.data.get('config').assetOrigin` 拼正则。实测时序：

```
t= 224ms  DOMContentLoaded   SP=n data=n origin=(空)
t= 388ms  data 才就绪        SP=Y data=Y origin=https://assets.luobomiao.love
```

**模块在 data 就绪之前就被求值了**，于是 `host` 为空，正则变成
`^https?:\/\/\/assets\/` —— 永远匹配不上任何真实 URL，`localAssetSrc()` 原样返回外站地址。

**实测证据（同一文件被请求两次）**：

```
图片请求总数: 5   本机域名: 3   资源站: 2
  https://assets.luobomiao.love/assets/~d4a90301d39bf6da/ui/entry/bkg_01.png   ← 没改写
  https://stronghold.luobomiao.love/assets/~d4a90301d39bf6da/ui/entry/bkg_01.png ← 改写成功
```

同一个文件，`assets.js` 改写成功了（它用的是能延迟求值的写法），
`gameComponents.js` 没改写 —— **说明问题就出在那个模块级常量上**。

**为什么之前一直没定位到**：这条链路不会产生 404、也不会报错，只是走外站，
所以日志里看不到任何异常；而外站单个文件可达 3.4 秒（`assets.js` 注释实测）。
表现成「慢」，不表现成「坏」。

**这条也是 7.0.1 的教训来源**：数据早就说了「空白 962 张 + 失败请求 0」，
即「请求根本没发出去」，我却一路去查 `skin_avatar` 目录、manifest、`assetOrigin` 配置，
全是无效动作，浪费了维护者好几轮时间。

---

### 9.31 nginx 性能调优 + 日志轮转（2026-10-30）

**由头**：维护者反馈「加载资源很卡顿，商店池立绘出来很慢，悬赏决策立绘也要加载一会」。

#### 先做的诊断（结论很重要，别重复走一遍）

| 查什么 | 实测 | 结论 |
|---|---|---|
| CPU / 内存 | 1% / 24 GB 可用 | 空闲 |
| 磁盘队列 | 0，读 0.004 s | 非瓶颈 |
| 上传带宽 | 22–47 Mbps 波动 | **未跑满** |
| 素材请求量 | ~5900 次/分钟（峰值 195/秒），~1 GB/分钟 | 偏高但服务端扛得住 |
| nginx 缓存 | 11.4 万文件 / 4.7 GB，命中正常 | 无问题 |
| 回源 | **0 次**（全部 `src=-` 本地直读） | 无问题 |
| Node 处理 `/media` | **3 ms**（连续 20 次平均，最慢 25 ms） | **Node 不慢** |
| 单次 404 往返 | 99 ms | 正常 |

**唯一异常**：`nginx/logs/assets.log` 里有一批 **`0KB` 传输 + 整整 60 秒**的请求，且**成批出现**
（22:22:50 有 9 条 `char`、22:23:13 有 8 条 `spine` + 8 条 `local`）。60 秒是**客户端超时**的
典型值 —— 服务器一个字节都没返回，浏览器放弃。特征：`char`（立绘）平均 778 ms / 最慢 60 s，
`avatar`（头像）平均 862 ms / **最慢 82 s**，而同样走 nginx 的 `band`（盟约图标）只要 **0.5 ms**。

**这批慢请求的成因没有最终定位**：服务器本机测不出任何瓶颈，怀疑是「服务器 → 玩家」那段链路或
玩家本地带宽。**不要**因此去改 nginx 架构（见下面「评估过但没做」）。

#### 做了什么（两项，均已验证）

**1. `worker_processes` 2 → 4**

```nginx
# 本机是 1 物理核 / 32 逻辑处理器；nginx 大部分时间在等 I/O，不是算力瓶颈。
# 2 个 worker 扛 ~125 请求/秒 偏少，一个 worker 一忙整批请求就排队。
# 不用 `auto`：那会按 32 个逻辑处理器起 32 个 worker，对 1 物理核只会增加
# 上下文切换，并把缓存键分散到 32 份。
worker_processes  4;
```

应用方式：`node repo-sync/tools/restart-nginx.mjs --apply`
（**普通用户 shell 发 `nginx -s reload` 会被拒**：`OpenEvent("Global\ngx_reload_<pid>") failed
(5: Access is denied)` —— nginx 主进程是 SYSTEM，必须走 SYSTEM 计划任务。
`restart-nginx.mjs` 内部 `schtasks /Run /TN "SP-Nginx-Start"` 就是干这个的。）

⚠ **应用前后对比**：进程数从 3（1 master + 2 worker）变成 5（1 + 4），
**脚本自己的「进程数 ≤ 3」校验会误报 ✗**，看到这个不用管，只要 `Get-CimInstance Win32_Process`
里是 1 个 parent + 4 个 child 就对了。同理它启动后立刻检查 HTTPS 会报 `HTTPS 首页: FAIL`，
因为进程还没就绪 —— 等 30 秒再手动访问一次确认 200 即可。

**2. 日志轮转（`SP-Nginx-LogRotate`，每日 04:00，SYSTEM）**

脚本：`tools/rotate-nginx-logs.ps1`（**必须带 UTF-8 BOM**，否则 PowerShell 5.1 按 GBK 解析，
中文注释会报 `The string is missing the terminator`）。

做三件事：改名 → `nginx -s reopen` → 各保留 7 份归档。
**轮转和 reopen 必须在同一个 SYSTEM 进程里**，因为普通用户发 reopen 会 `Access is denied`，
结果就是「文件改名了、nginx 还在往改名后的旧文件写、新 access.log 永远是空的」。

首次执行效果：`access.log` **9.67 GB** + `assets.log` 580 MB + `error.log` 5.3 MB → 全部归档，
新建的 `access.log` 从 0 开始。

#### 评估过但**没做**（重要，别重新想一遍）

- **给 `/media` 加独立 nginx location 直读磁盘**：不可行。
  `/media/bgm/act1` 这类 URL **没有扩展名**，`server/http/media.js` 要按
  `['.mp3','.m4a','.aac','.ogg','.oga','.opus','.wav']` 的**顺序逐个 `fsp.stat`** 才能找到文件
  （`shared/media.js` 的 `AUDIO_EXTS`）。nginx 里要穷举 7 个 `try_files` 分支，行为容易和 Node 不一致。
  **而且收益被高估了**：`/media` 请求数是多（~125 请求/秒里的大头），但**每个只花 3 ms**，
  流量也只有 113 MB；真正的大头是 `/assets` 的 Spine 立绘（~1 GB/分钟）。
- **关掉 `assets.log`**：不需要。它现在只有 ~17 请求/秒，量很小，而且是排查素材问题的唯一入口。

#### 改完之后的验证（**以后改 nginx 都要走一遍**）

| 验证项 | 命令 | 结果 |
|---|---|---|
| HTTPS 首页 | `Invoke-WebRequest https://stronghold.luobomiao.love/` | 200 |
| 关键接口 | `/healthz`、`/maintenance.json`、`/data/assets.json` | 200 / 200 / 200 |
| `/mm/api/account/room` 未登录 | 同上 | 401（预期） |
| 玩家回得来 | 合计 30 个节点的 `healthz.humans` | 129 → 129（一个不少） |
| 同盟模拟全流程 | `SP_E2E_NODE=5 SP_E2E_ACCOUNT=3 node repo-sync/tools/e2e-full-play.mjs` | 全通过 |
| 独立模拟刷新 | `SP_E2E_NODE=9 SP_E2E_ACCOUNT=2 node repo-sync/tools/e2e-solo-play.mjs` | 全通过 |
| 恢复对局 UI | `node repo-sync/tools/e2e-resume-hint.mjs` | 全通过 |
| 可恢复的对局数 | `/api/status` 里有 `accountId` 的 started 房间 | 115 位 |

**教训**：`restart-nginx.mjs` 报 ✗ 不等于操作失败，要自己核对进程结构和端口。
反过来，它报 ✓ 也不等于玩家没事 —— 必须查 `healthz.humans` 有没有回来。

---

### 9.30 `onDisconnect` 漏查隐身观战席位 → 抛异常 → **刷新掉出房间**（2026-10-30 修复）

**现象**：玩家在同盟模拟 / 独立模拟房间里刷新，掉回大厅；观战者刷新后也回不到自己的位置。

**根因**（`server/lobby.js` `onDisconnect`，**上游原版就有这个 bug**）：

```js
const room = this.roomOf(session);            // roomOf 认三种身份：座位 / 普通观战 / 隐身观战
if (!room) return;
const player = room.seatOf(session.playerId);
const seat = player || room.spectatorOf(session.playerId);   // ← 漏了 hiddenSpectatorOf
seat.connected = false;                                      // ← seat 为 null → TypeError
```

`roomOf()` 第 2950 行明确把**隐身观战**（`hiddenSpectators`，`g.watch` / `adminWatch`）也认成
「在这个房间里」，但取 `seat` 只查了 `seatOf` 和 `spectatorOf`。于是隐身观战的 socket 一断：

1. `net.js` 里 `session.connected = false` **已经执行**
2. `onDisconnect` 余下的 `startGrace` / `broadcastState` / `lastHumanLeftAt` /
   `callMatch('onDisconnect')` **全部没跑**

房间状态与真实情况脱节 —— 座位上的 `connected` 还是 `true`、宽限计时没启动、
房间不会因为人走光而回收。玩家刷新回来时看到的是一致性被破坏的房间，
表现就是「回不到自己的座位 / 掉回大厅」。

**证据（这次是日志给出的答案，不是推理）**：

```
$ Select-String -Path logs\*.log -Pattern 'onDisconnect crashed'
node-1.error-35__2026-10-27_00-00-00.log:5:  2026-10-26T15:05:47: [net] onDisconnect crashed TypeError: Cannot set properties of null (setting 'connected')
...
合计 12 个节点、31 次，时间跨度 2026-10-26 ~ 2026-10-30
```

**修复**（`server/lobby.js` `onDisconnect`）：

```js
const player = room.seatOf(session.playerId);
// roomOf() 认三种身份（座位 / 普通观战 / 隐身观战），这里必须同样认全。
// watcherOf = spectatorOf || hiddenSpectatorOf
const seat = player || room.watcherOf(session.playerId);
if (!seat) return;   // 已不在这个房间（被踢/已移除），没有要标记的席位
seat.connected = false;
```

注意 `watcherOf` **只查观战者，不查座位**，所以必须写成 `seatOf(id) || watcherOf(id)`，
不能单独用 `watcherOf`。

**回归测试**：`test/match/on-disconnect-seat.test.js`（4 个用例，含「旧表达式返回 null」
这一条直接锁死崩溃点）。

**教训 —— 先看日志**：

这个 bug 在 `.error` 日志里躺了 5 天、31 条记录，而我一开始**没有去读日志**，
先猜是 `onWelcome` 里 `prevId !== msg.playerId` 导致 `backToLobby()`，往 `net.js` 插了一堆
`[diag-*]` 探针、重启节点做实验——全部白费。**一条 `Select-String 'crashed'` 就找到了。**
见第七节 §7.0 的铁律。

**同类隐患（都查过一遍，结论如下）**：凡是「先判定在房间里，再自己取席位」的地方，都要 `seatOf || watcherOf`。
`Select-String -Path server\lobby.js -Pattern 'spectatorOf\('` 一共 20 处，逐个看过：

| 位置 | 是否要改 | 理由 |
|---|---|---|
| `onDisconnect`（1133） | ✅ 已改 | 会崩，本节的 bug |
| `startGrace` 定时器（3349） | ✅ 已改 | 不崩，但 `if (!s \|\| s.connected) return` 让**隐身观战者过期后永不移除**，席位永久残留 |
| `seatGen`（1022） | ❌ 不用改 | 有 `seat ?` 判空；观战者本来就没有 contentGen 语义 |
| `settingsCs`（2433） | ❌ 不用改 | 有 `seat &&` 判空；隐身观战者不改设置 |
| 其余 `if (room.spectatorOf(...)) return fail(ERR.SPECTATOR)` | ❌ 不用改 | 是**权限判断**：隐身观战者本来就不该走玩家操作路径，判不到反而是对的 |

`seatGen` / `settingsCs` 这两处保留 `spectatorOf` 是**故意的**：它们要的是「普通观战席」，
不是「任何观战者」。不要为了统一而全部换成 `watcherOf`。

---

### 9.27 `SP_REDIS_URL` 断点持久化 —— **0.3.1 遗留代码，官方已移除（重要）**

> ⚠ **2026-10-30 二次核实推翻了本节原结论。** 原来写的是「sganggs 上游原生功能」——
> **这是错的**。官方 0.3.3 完整包（`安装包/Stronghold-Protocol-master-sganggs.zip`）里
> **完全没有**这套代码。详见下面「官方溯源」。
>
> **它现在能用，但属于「上游已删除、本服还在用」的遗留能力。升级时必须主动保留，
> 否则房间恢复与断线重连会突然失效。**

#### 官方溯源（2026-10-30，用官方完整包逐文件核对）

| 来源 | 版本 | `server/persist/` | `server/cluster/` |
|---|---|---|---|
| 官方完整包 `Stronghold-Protocol-master-sganggs.zip` | **0.3.3** | ❌ **没有** | ❌ **没有** |
| `_ref-ann1/Stronghold-Protocol-master` | 0.3.1 | ✅ 有 | ✅ 有 |
| `_ref/Stronghold-Protocol-master` | 0.3.0 | ✅ 有 | ✅ 有 |
| 本服 `node-1` | 0.3.3 | ✅ **有**（0.3.1 遗留） | ❌ 没有 |

在官方 0.3.3 包里精确搜索的结果：

```
"server/persist"   → 0 处
"SP_REDIS"         → 0 处
"valkey.js"        → 0 处
```

（搜 `checkpoint` 有 92 个匹配，但那是游戏语义里的「关卡检查点」，与持久化无关。）

**结论**：作者在 0.3.2 之后把 `cluster/` 与 `persist/` 整套删掉了，连 `DEPLOY.md`
里的「断点续玩」章节也一并移除。本服的 `server/persist/` 是 0.3.1 留下的残存代码。

#### 为什么本服还能用

本服的更新是 `update.js` 应用更新包（只增改、不清理已删文件），0.3.1 带的
`server/persist/` 就一直留在磁盘上，`server/index.js` 里对它的调用也还在，
所以 `SP_REDIS_URL` 至今有效。

#### 用到的能力（**必须保住**）

| 能力 | 状态 |
|---|---|
| **房间恢复**（重启后房号/房主/成员还在） | ✅ 需要 |
| **断线重连**（座位、阵容、回合、经济原样回来） | ✅ 需要 |
| 节点重启保住对局 | ❌ 做不到（见下） |

#### 升级上游时的保护清单

**升级前必须确认以下几点，否则持久化会失效：**

**① 保留整个目录**

```
node-1/server/persist/          ← 6 个文件，一个都不能少
  index.js        2.7KB
  lobbyState.js   16.6KB   ← 本服改过（+1.1KB：version 隔离 + 扩展人数字段）
  node.js         7.8KB
  persister.js    20.3KB
  store.js        9.2KB
  valkey.js       13.4KB
```

**② 保留三处调用代码**

| 文件 | 位置 | 内容 |
|---|---|---|
| `server/index.js` | L47 | `import { createPersistence } from './persist/index.js';` |
| `server/index.js` | L171 | `persistence = await createPersistence({ registry, lobby, log });` |
| `server/lobby.js` | L1328 | `try { this.persistFlush?.('room-create'); } catch { /* ignore */ }` |

外加 `server/match/snapshot.js:98` 的 `'onCheckpoint'` 字段登记（Match 字段分类表）。

**③ 升级后验证**

```bash
# 启动日志里应该有这一行
[persist] checkpoints on (every 10 s)

# Redis 里应该有钥匙
# sp:nN:lobby / sp:nN:lobby:rooms / sp:nN:lobby:sessions
```

**④ 如果上游某天真把功能加回来**

关注官方是否重新出现 `server/persist/` 目录或 `SP_REDIS_URL` 变量。
一旦出现，本服直接跟进即可（配置已经就位，不需要额外改造）。

#### 本服唯一的改动：`lobbyState.js` +1.1KB

来自：
- `998fc0d2` 房间持久化补存 `version` 以恢复版本隔离
- 5–20 人房扩展（房间存档字段）

**其余 5 个文件与 `_ref-ann1`（0.3.1）逐字节一致。**

#### 配置项

| 变量 | 含义 | 本服当前值 |
|---|---|---|
| `SP_REDIS_URL` | `redis://[user:pass@]host[:port][/db]`，不设 = 关闭 | `redis://127.0.0.1:6379/0` |
| `SP_REDIS_PREFIX` | 键前缀，多套服务器共用一个 Redis 时各用各的 | 每节点独立，如 `sp:n1:`、`sp:n5:` |
| `SP_PERSIST_SAVE_MS` | 定时存档间隔，默认 10000 | 未设（默认 10 秒） |
| `SP_REDIS_PASSWORD_FILE` | 从文件读密码，不必写进环境变量 | 未用 |

#### 节点重启保住对局：做不到

`server/persist/persister.js` 的单机分支（`if (!this.cluster)`）直接 `abortRestoredMatch(room)` ——
只保留房间、中断对局。`restoreLocal()` 虽然写了，但它调用的

```js
this.lobby.startMatch(room, room.matchKey, room.matchKeys, { restore: {...} });
```

在 `lobby.js` 里是 `startMatch(room, key = null)` —— **第 3、4 个参数被静默丢弃**，
`restoreMatch()` 从未被调用。实测日志报 `restored 1 match(es)` 但实际是新开了一局
（种子/地图/回合/matchNo 全变）。详见 §9.26。

#### 快速检查命令

```powershell
# Redis 是否在跑
Get-NetTCPConnection -State Listen -LocalPort 6379

# 有没有在写检查点
#   node 直连：SCAN 0 COUNT 500，看 sp:n*:cp:* 的 savedAt
```


### 9.28 部署静态文件：先写 `node-1`，`shared` 里的走 junction（2026-10-30）

**分发脚本的源是 `node-1`，不是 `repo-sync`。** `deploy/sync-nodes.cjs` 第 33 行：

```js
for (const d of DIRS) ref[d] = walk(path.join(ROOT, 'node-1', d));
```

所以「改仓库 → 跑 `--apply`」**什么都不发生**（会输出「完成：共复制 0 个文件」），
因为 `node-1` 自己还是旧版，30 个节点跟它一致。正确顺序是：

```
repo-sync/<file>  →  node-1/<file>  →  node-2…30
                       ↑ 先手动覆盖这一份
```

**这一条以前没写清楚，2026-10-30 踩到过一次。**

#### 哪些目录是 junction（写了就等于写 30 个节点）

| 路径 | 类型 | 指向 |
|---|---|---|
| `node-N/public/i18n` | **Junction** | `shared/public/i18n` |
| `shared/` 其余部分 | Junction | 由部署脚本建立 |
| `node-N/public/js/` | **真实目录**（逐节点副本） | — |
| `node-N/server/` | **真实目录**（逐节点副本） | — |

推论：

- **改 i18n 文案**：写一次 `shared/public/i18n/`（或经 `node-1/public/i18n/`，
  它指向同一个地方），30 个节点**立刻全部生效**，`sync-nodes` 会报「0 处差异」——
  **这是正常的，不是没同步**。
- **改 `public/js/`、`server/`**：必须走上面的「先 node-1 再分发」两步。

#### 生效条件

| 改动 | 生效方式 |
|---|---|
| `public/js/**`、`public/i18n/**`、`public/css/**` | **玩家刷新即可**，不需要重启节点 |
| `server/**` | 必须重启节点（按重启纪律，只动 `matches=0` 的） |

`/js/**` 线上返回 `Cache-Control: no-cache`，所以刷新一定能拿到新版，不会卡在旧缓存。

#### 验证命令

```powershell
# 1. 一致性（必须 0 处差异）
$env:SP_ROOT='D:\Stronghold-Protocol'; node repo-sync\deploy\sync-nodes.cjs

# 2. 线上真的返回新内容（挑几个节点直连 port，再走一次 nginx）
(Invoke-WebRequest "http://127.0.0.1:3001/js/screens/<file>.js" -UseBasicParsing).Content.Contains('<新代码里的唯一字符串>')
```


### 9.26 「节点重启保住对局」做不到 —— 实验记录与结论（2026-10-30）

**背景**：`SP_REDIS_URL` 检查点已启用，能保住**房间**、**会话**、**断线重连**。
维护者问：能不能连**进行中的对局**也保住（重启节点后接着打）？

**结论：在当前架构下做不到。已实验验证并回滚。**

#### 上游的设计

`server/persist/persister.js` 的 `restore()` 里：

```js
if (!this.cluster) {
  // A process restart must not silently resume a match: keep the alliance room, but
  // return it to its waiting state so clients show 返回同盟 instead of continuing.
  this.abortRestoredMatch(room);      // 单机：强制中断对局
  this.counts.droppedMatches++;
  continue;                            // 根本不尝试恢复
}
```

**单机模式（本服的架构）重启必中断对局**，这是上游明确的设计，注释理由也写清了：
重启后玩家 socket 全断，静默恢复一局「正在进行」的对局会让人不知道发生了什么。

#### 为什么集群模式也走不通

`this.cluster = typeof lobby.remoteMatchRef === 'function'`（persister.js:59）

**2026-10-30 二次核实（修正了第一版结论）**：

| 来源 | `server/cluster/` | `lobby.remoteMatchRef` |
|---|---|---|
| 本服 | ❌ | ❌ |
| **sganggs 上游 0.3.2** | ❌ | ❌ |
| **sganggs 上游 0.3.3** | ❌ | ❌ |
| sganggs 上游 0.3.3-clean | ❌ | ❌ |
| **`_ref/Stronghold-Protocol-master`（0.3.0 fork）** | ✅ **有 18 个文件** | ❌ |

**准确的说法**：sganggs 上游（0.3.2、0.3.3）**从来没有 cluster 架构**，
`server/cluster/` 只存在于 `_ref/Stronghold-Protocol-master` 这个 **0.3.0 时期的 fork**里。
（第一版写的「上游 0.3.3 已移除 cluster」不准确 —— 不是移除，是上游本来就没有。）

佐证：sganggs 0.3.3 的 `DEPLOY.md` 全文搜索「集群 / cluster / 协调器 / coordinator」
**零命中**；而 0.3.0 fork 的 `DEPLOY.md` 有完整的集群章节。

而 `remoteMatchRef` 这个决定 `cluster` 的函数，**在所有来源里都不存在** ——
包括有 cluster 目录的 0.3.0 fork。所以 `this.cluster` 永远为 `false`，
集群分支（`restoreRemoteMatch`）在任何一个版本里都是**死代码**。

#### ⚠ 文档缺口：`DEPLOY.md「断点续玩」章节在上游 0.3.3 里不存在

`sganggs 0.3.3` 的 `server/persist/index.js` 开头写着：

```
// server/persist/index.js — the server's side of the checkpoints (docs/DEPLOY.md「断点续玩」):
// off unless SP_REDIS_URL names a Valkey / Redis compatible store
```

**但上游 0.3.3 的 `DEPLOY.md` 里没有「断点续玩」这一章。** 搜遍上游全部文档
（DEPLOY / PLAYING / PLUGIN-API / PLUGIN-DSL / PLUGIN-GUIDE / PLUGINS / SKINS），
`SP_REDIS_URL`、`SP_REDIS_PREFIX`、`Valkey`、`断点续玩` **全部零命中**。

同样的注释也提到 `server/cluster/game-runtime.js` —— 那个文件在上游也不存在。

**结论**：`persist` 的代码是上游 0.3.3 原生的（6 个文件齐全，`SP_REDIS_URL` / `SP_REDIS_PREFIX`
在 `store.js:54-57` 真实读取），但**配套文档没有跟随**。代码注释指向了两个上游没有的东西
（文档章节、cluster 目录），说明这块代码在上下游之间文档脱节。

**对本服的影响**：`SP_REDIS_URL` 功能本身完全可用（房间/会话/断线重连，实测正常），
只是上游没有文档说明。配置项见 §9.27。

#### 试过什么（失败记录）

把单机分支改成先尝试 `restoreLocal()`：

```js
let restored = false;
if (ref && ref.kind === 'local' && typeof ref.id === 'string') {
  try { restored = await this.restoreLocal(room, ref, departed); } catch { restored = false; }
}
if (!restored) { this.abortRestoredMatch(room); this.counts.droppedMatches++; }
else matches++;
```

**结果：日志报 `restored 1 match(es)`，但实际是新开了一局。**

**根因**：`restoreLocal()` 调用的是

```js
this.lobby.startMatch(room, room.matchKey, room.matchKeys, { restore: {...} });
```

而 `lobby.js` 里是

```js
startMatch(room, key = null) {    // ← 只接受 2 个参数
```

**第 3、4 个参数被 JavaScript 静默丢弃**，`restoreMatch()` 从未被调用。
`restoreLocal()` 返回 `true` 只是因为 `startMatch()` 没报错（它开了一局新的）。

实测数据（房间 ULRY，node-5）：

| | 种子 | 地图 | 回合 | matchNo |
|---|---|---|---|---|
| 重启前 | `1727835050` | `act2autochess_m04` | **3** | 2 |
| 重启后 | `1581560527` | `act1autochess_m04` | **1** | **3** |

种子、地图、回合、matchNo **全部变了** —— 铁证是新开局，不是恢复。

**这个改动比上游原版更危险**：上游是「中断对局 + 提示返回同盟」（诚实），
改后变成「静默开新局」（玩家以为进度还在，实际全丢）。**已回滚。**

#### 复盘教训

1. **`restored 1 match(es)` 这个日志不可信** —— 它只代表 `restoreLocal()` 返回了 true。
   验证恢复是否成功，必须核对 **`matchNo` 是否不变、`round` 是否接上、`seed` 是否一致**。
   这些数据当时就在手上，我没有横向对比就宣布成功。
2. **`restoreLocal()` 是上游的未完成代码** —— 留下了函数但 `startMatch` 不支持它的
   `{ restore }` 选项。上游自己都没接通，不是「我们没配好」。
3. **改配置 vs 改架构** —— 维护者问「换成集群模式行不行」时，
   看起来像配置调整，实际需要重新引入整个 `server/cluster/` 并重构部署。

#### 要做到的话需要什么

改 `lobby.js`（181KB 核心文件）的 `startMatch()` 支持 `{ restore }` 选项，
涉及对局初始化完整流程：创建 Match 实例、注入存档、绑定座位、处理已离开玩家、
重建 RNG 状态、恢复计时器。**工程量和风险都是另一个量级，且偏离上游。**

#### 如果上游后续更新了这块

关注这几个文件的变化：
- `server/persist/persister.js` 的 `restore()`
- `server/persist/node.js`
- `lobby.js` 的 `startMatch()` 是否新增 `restore` 参数
- 是否重新出现 `server/cluster/` 目录或 `lobby.remoteMatchRef`

一旦上游让单机也支持恢复，本服可以直接跟进（`SP_REDIS_URL` 已经配好，无需额外改造）。

#### 当前状态（已回滚）

- `persister.js` 在 30 个节点上**全部与上游 0.3.3 逐字节一致**
- 备份保留在 `backups/persist-local-restore-20261030-011619/`
- node-5 的 3 个测试检查点已从 Redis 清理
- 房间 / 会话 / 断线重连的持久化**不受影响，正常运行**


### 9.26b 维护者说「设计稿」时，不要碰生产（2026-10-30，重复犯错）

**事故**：维护者在讨论 `docs-plan/login-design/` 里的登录界面设计稿，几次要求微调
（改示例邮箱、改提示文案、调手机上的疏密）。我**两次**把改动直接落到生产环境：

1. 改了 `matchmaker/public/account-title.js` 的占位符 + 升 nginx `sub_filter` 的 `?v=`
   + 重启 nginx；
2. 第二次同样改了 `account-title.js` 并升版本号，**改完还没及时回滚**，被追问才撤回。

维护者原话：「你给我看的新界面。没让你改现在线上的版本」「我是说设计稿的。
不要跟我扯到线上版本」。

#### 根因

设计稿里出现过的字符串（`123456@qq.com`、`QQ 邮箱（如 …）`）**和线上代码里的完全一样**
—— 因为设计稿本来就是仿照线上界面画的。于是「改设计稿里的这句」和「改线上那句」
指的东西看起来是同一个，我按线上的位置去找，就改到生产上了。

#### 规则

| 维护者说的是 | 只许动 | 绝对不动 |
|---|---|---|
| **「设计稿」/「预案」/指向 `docs-plan/`** | `docs-plan/` 下的文件 | `matchmaker/`、`nginx/`、`node-*/`、`dashboard/`、`shared/` |
| 「线上」「现在玩家看到的」 | 生产环境 | 先走重启纪律，并说明会碰哪些进程 |

**判断方法**：先看维护者这句话的上下文里有没有 `docs-plan/` 的路径、或者引用的是
「设计稿」这个词本身。有 → 只改文档目录。

**要碰生产时，先一句话问清楚**，不要顺手改。改错了要**立刻**回滚并说明，
不要等到被追问。

#### 同类错误（同一模式：一句话做了三件事）

| 维护者说 | 我做的 | 该做的 |
|---|---|---|
| 改 `(如 123456@qq.com)` | 改线上代码 + 升 nginx 版本 + 重启 nginx | 只改设计稿那一处 |
| 「不是让你这么写」 | 把整行说明都删了 | 只改括号里的数字 |
| 设计稿的登录界面 | 改 `account-title.js` | 改 `docs-plan/login-design/` |

**一句话原则：按最小改动做；不确定就先用一句话问，不要顺手「优化」别的。**

#### 顺带发现（与本节相关）

`matchmaker/public/account-title.js` 里有一段 **9 行生产环境本地改动从未提交进 git**
（2026-10-28 的「只在标题页拦截开始按钮」修复，`if (!titleScreen()) return;`）。
`repo-sync` 里的那份有这 9 行，`git show HEAD:` 里没有 —— 即生产上有一个游离于版本库
之外的补丁。**重新部署 `repo-sync` 版本会把它覆盖掉。** 尚未提交，需要维护者决定。


### 9.25 救援提示「本轮合格联防队友的生命值都不足 11」与实际不符（2026-10-29）

**现象**：维护者截图显示提示「本轮合格联防队友的生命值都不足 11，无法支付救援」，
但界面上明明有队友的血量够 11。

**代码位置**：`server/match/Match.js` 的 `_revivalDeathReason()`。

**旧逻辑**：

```js
const helpers = this.order.filter((p) => ... && p.alive && this._revival.eligible.has(p.playerId));
if (!helpers.length) return 'no-helper';
return helpers.every((p) => Number.isFinite(p.lp) && p.lp < REVIVAL_MIN_DONOR_LP) ? 'donor-lp' : 'window-closed';
```

**根因**：`helpers` 里**包含正要结算的这个死者自己**。

`_finalizeDeath(ps)` 通过默认参数 `reason = this._revivalDeathReason(ps)` 调用它，此刻：

- `ps.alive` 仍是 `true`（`_deferDeath` 还没把它标成死亡）
- `ps.lp` **已经被扣到 ≤ 0**（`settle.js:48` 先扣血，`settle.js:84` 才判 canRescue）

于是那个「结算前够 11、扣完本轮损失后不够 11」的队友**就是死者自己**，
`every(lp < 11)` 因为他自己成立 → 返回 `donor-lp` → 提示「都不足 11」。

玩家在界面上看到的是**别人的**血量（还够），自然觉得提示是错的。

**修法**：判断「有没有人付得起」时**排除死者本人**，并且直接按 `lp >= 11` 筛：

```js
const helpers = this.order.filter((p) => p !== ps && ... && p.alive && helperIds.has(p.playerId));
if (!helpers.length) return 'no-helper';
const canPay = helpers.some((p) => Number.isFinite(p.lp) && p.lp >= REVIVAL_MIN_DONOR_LP);
return canPay ? 'window-closed' : 'donor-lp';
```

**注意口径一致性**：`views.js:117` 发给客户端的 `eligible` 用的是
`revivalDonorEligible()`（含 `lp >= 11`），而旧的 `_revivalDeathReason` 用的是
**不含 lp 过滤**的集合 —— 两处口径不一样，是这类「提示和界面打架」的常见成因。
以后改这块务必让两边用同一组条件。

**验证**：

```
test/content/feedback5-revive-redeploy.test.js      pass 4 / fail 0
test/content/feedback5-swire2-revive-cost.test.js   pass 2 / fail 0
```

**顺带确认的既有失败（与本次无关）**：`test/match/` 下 4 个文件共 38 个用例失败
（abyss-advisor 1、advisor-economy 12、advisor-execution 24、ai-playbook 1）。
用 `git show HEAD:server/match/Match.js` 跑同样 38 个，数量完全一致。

### 9.24 同一玩家在房间里出现两次 + 资源加载慢（2026-10-29）

#### A) 玩家占两个座位（房间 DVWE，玩家「山雎」）

**现象**：房主踢人时日志出现两条 `DVWE 山雎 removed by the host`，相隔 4 秒 ——
说明座位表里有**两份**同一个玩家，踢一次只清掉一个。

**根因**（两个漏洞叠加）：

1. `accountRoomConflict()` 遍历房间时**找到第一个匹配座位就 return**，房间里的第二个
   同账号座位它永远看不到；`removeMember()` 用 `room.seatOf(playerId)` 也只删第一个。
2. 更关键：`humanSeat()` 只在**落座那一刻**写一次 `accountId`，而玩家落座时 hello
   还没带账号令牌（令牌是异步补发的）。这种座位的 `accountId` 是 `null`：
   - `accountRoomConflict` 的账号比对认不出它（兜底反查会话在断线后也拿不到 accountId）
   - `dropStaleAccountSeats` 要求 `seat.accountId === accountId` 才清，同样跳过它

   于是旧座位成了**永久孤儿**。玩家再进来拿到新 `playerId`（`net.js:185` 每个 WS
   连接都生成新的），又占一个座位 → 一个人两个座位。

**修法**：新增 `Room` 外的 `Lobby.dedupeSeats(room, session)`，并在三处调用：

| 调用点 | 时机 |
|---|---|
| `join()` 接管分支（座位换成当前会话之后） | 同房间重连/换设备 |
| `join()` 新占座位之后 | 新标签页/新设备另占一个座位 |

**安全边界（都有单元测试覆盖，`node-1/test/match/dedupe-seats.test.mjs`）**：

- **只有已登录账号（`accountId` 非空）才去重** —— 游客和测试里没带账号的会话一律不动。
  这条是必须的：第一版没加，把测试里的队友当成「同账号」清掉了
  （`lobby-integration.test.js` 从 5 红变成……其实它本来就是红的，见下）。
- **当前会话自己的座位永远保留**（`seat.playerId === session.playerId` 直接跳过）。
- **对局进行中直接 return 0**，绝不动座位（与 `dropStaleAccountSeats` 的保护一致）。
- 座位 `accountId` 为空时反查会话，但**要求查到的会话 accountId 一致**，不靠空值兜底。
- 清完如果房主座位没了会 `migrateHost`；房间空了照常解散。

**注意**：`lobby-integration.test.js` 的 5 个用例在本项目里**本来就全红**，原因是
本服自加的规则「游客不能创建房间」（`lobby.js:1237`），而用例还在用游客身份建房。
用 `git show HEAD:server/lobby.js` 跑同样 5 红，与本次改动无关。
排查时别被它误导（`_ref/pristine/` 是 1884 行的早期版本，**不能**当对照）。

#### B) 资源加载慢

**两个独立原因。**

**B1. `assets.json` 每次打开页面都要重下（3.9 MB）**

`/data/assets.json` 在 nginx 里是独立 location，**没写 Cache-Control**，
于是沿用了节点服务返回的 `no-cache`。实测：

| 情况 | 传输量 | 耗时 |
|---|---|---|
| 不压缩 | 4,060,993 B | 264 ms |
| gzip | 400,679 B | 38 ms |

修法：换成 `public, max-age=86400`（1 天）+ 保留 ETag（`proxy_hide_header Cache-Control`）。
**没有用 30 天 immutable**：这几个文件是固定 URL（无 `?v=`、无内容哈希文件名），
30 天 immutable 会让浏览器完全不发请求、ETag 没机会生效，换资源包后玩家卡在旧清单上。
1 天后再来只回 304（几百字节）。

**B2. 素材 404 被缓存 30 天（这个更致命）**

源站 `assets.luobomiao.love` 对 **404 也返回** `Cache-Control: public, max-age=2592000, immutable`。
`@assets_origin` 里虽然有 `proxy_ignore_headers Cache-Control`，但那**只影响 nginx 自己的
缓存判断，不会阻止上游响应头转发给浏览器**。于是响应里出现两个 Cache-Control：

```
Cache-Control: public, max-age=2592000, immutable   ← 源站的 404
Cache-Control: no-store                             ← 我们自己的 add_header
```

浏览器通常采纳第一个 → **一次 404 被缓存 30 天，刷新也拿不到**。
玩家看到的正是「某个素材永远加载不出来 / 加载慢」。

`/assets-cdn/` 早就补了 `proxy_hide_header Cache-Control` + `proxy_hide_header Expires`，
**`@assets_origin` 一直漏着**。已补上。

验证（修复后）：

```
/assets/char/__nonexistent__.png  →  Cache-Control: no-store        （只有一个头）✓
/data/assets.json                 →  Cache-Control: public, max-age=86400  ✓
/                                 →  200
```

**排查时记住**：看到两个同名响应头，就是「上游带头 + `add_header` 再带一个」，
必须用 `proxy_hide_header` 把上游那个丢掉，`proxy_ignore_headers` 不够。

### 9.23 自动重启脚本长期空转，节点一直跑旧代码（2026-10-29 修复）

**现象**：`node-8`、`node-10`、`node-30` 的 PM2 uptime 挂了 **23 小时**，`/admin/room/abort`
一直返回 405（旧代码）。但 `sync-nodes --apply` 显示「0 处差异」—— 文件早就到位了，
只是进程没重启。

**三层原因，一层比一层深**：

1. **mtime 误判**：脚本用「`node-1/server` 下最新 mtime」当 `codeAt`，而每次
   `sync-nodes --apply` 都会刷新 mtime（即使内容一模一样）。于是 `codeAt` 不断前移，
   进程启动时间不动，节点永远被判「旧代码」。
   → 改为内容指纹 `content/rolling-code-stamp.json`，内容没变就沿用上次部署时刻。

2. **脚本语法整体崩掉（真正的元凶）**：`deploy/rolling-restart.ps1` 是 **UTF-8 无 BOM**，
   计划任务用 `powershell.exe`（5.1）跑，**5.1 对无 BOM 的 .ps1 按 GBK 解析**。文件里的
   中文注释/字符串导致引号和括号配对错乱，5.1 报：

   ```
   Unexpected token 'UTF8Encoding.GetBytes' in expression or statement.
   The string is missing the terminator: '.
   The Try statement is missing its Catch or Finally block.
   ```

   而脚本开头有 `$ErrorActionPreference = 'SilentlyContinue'`，**把解析/运行错误全吞掉**，
   表现成「找不到进程 → 静默 exit 0」。日志里长期只是：
   ```
   no node processes visible -> skip
   ```
   → **已给 .ps1 加 UTF-8 BOM**，`throw` 消息全部改 ASCII。

3. **`Get-FileHash` 不可用**：这个 cmdlet 来自 `Microsoft.PowerShell.Utility` 模块，
   在计划任务的精简环境里可能整个模块都没加载，报 `not recognized`。
   → 改用 `[System.Security.Cryptography.SHA256]::Create()` 直接算字节哈希。

**顺带踩到的 5.1 坑**（都写进脚本注释了）：

| 写法 | 结果 |
|---|---|
| `$a.B |` 换行接 `Measure-Object` | 跨行管道可能算出 null |
| `New-Object System.Text.UTF8Encoding $false` | 位置参数 `$false` 被吞，静默返回 **null** |
| `[System.Text.Encoding]::UTF8.GetBytes()` | 某些宿主下静态属性为 null |
| 无 BOM 的 .ps1 含中文 | 5.1 按 GBK 解析 → 语法崩 |

**排查方法（关键）**：不要只看日志。脚本里的 `SilentlyContinue` 会吞掉一切，
必须直接看 5.1 的 stderr：

```powershell
cmd /c 'powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "D:\Stronghold-Protocol\deploy\rolling-restart.ps1" 2>&1'
```

**验证（修复后实测）**：

```
第一次运行：1.9 秒，server/ content changed -> new stamp a26428824d44
第二次运行：16.4 秒，idle + old code: 7,9,10,12,14,15 -> startOrReload
                    restarted 6/6 (7,9,10,12,14,15)
```

第二次运行正确复用戳（未重写），并真实重启了 6 个空闲节点。
**逐个核对过日志：这 6 个节点重启前的最后一条对局记录都是 `match ended` + `disposed (empty)`，
没有打断任何玩家。**

**重启纪律不变**：脚本只动 `matches=0 且 sockets=0 且 rooms=0` 的节点。

**教训**：

- 定时任务里的 PowerShell 脚本**必须带 BOM**，否则中文会毁掉整个文件。
- `$ErrorActionPreference = 'SilentlyContinue'` 在运维脚本里是双刃剑：
  它能避免噪音，但也会让「脚本根本没跑起来」伪装成「没有可做的事」。
- 判断「代码是否更新」用**内容指纹**，永远不要用 mtime。

### 9.18 HTTPS 证书续期一直失败（2026-10-29 修复）

**症状**：计划任务 `SP-LetsEncrypt-Renew`（每天 03:30）**天天失败**，结果码
`4294967295`（= `-1`）。证书本身暂时没事（当时还剩 80 天），但再没人管就会到期。

#### 两个路径都是旧的

| 位置 | 原来写的 | 实际 |
|---|---|---|
| `tools/acme/renew.bat` | `D:\Program Files\nodejs\node.exe` | **`D:\nodejs\node.exe`** |
| `tools/acme/renew.cjs` | `D:/sp-nginx/nginx.exe` + `-p D:/sp-nginx/` | `D:/Stronghold-Protocol/nginx/` |

第一个让整个脚本**根本没启动**：`renew.log` 里只有一行「系统找不到指定的路径。」
第二个更隐蔽：即使续期成功，`nginx -s reload` 也**永远静默失败**（旧路径不存在），
新证书写到磁盘、nginx 还在用旧的 —— 表现是「证书明明续了，浏览器还报过期」。

> 这和控制台那个「nginx 按钮指向 `D:\sp-nginx`」是同一个历史遗留：
> 服务器从 `D:\sp-nginx` 迁到 `D:\Stronghold-Protocol\nginx` 时，有些地方没跟着改。
> **凡是看到 `sp-nginx` 的地方，基本都是迁移漏网之鱼。**

#### 修复

**`renew.bat`**：不再写死路径，先找 PATH 里的 node，再退回已知位置：

```bat
set "NODE_EXE="
for %%I in (node.exe) do if not "%%~$PATH:I"=="" set "NODE_EXE=%%~$PATH:I"
if not defined NODE_EXE if exist "D:\nodejs\node.exe" set "NODE_EXE=D:\nodejs\node.exe"
```

**`renew.cjs`**：`NGINX_PREFIX = 'D:/Stronghold-Protocol/nginx/'`；
reload 失败时打印 `WARN ...` 而不是无声吞掉。

**⚠ `.bat` 文件必须保持纯 ASCII。** cmd.exe 按 OEM 代码页解析 `.bat`，
UTF-8 的中文注释或中文引号会被当成命令执行（无害但满屏报错）。
第一次改的时候我写了中文 REM，立刻炸出一堆「不是内部或外部命令」，
所以最终版的注释全是英文。

#### 验证方式

**1. 手动跑一次**（证书还有 80 天时会直接跳过，不当真续）：

```powershell
cmd /c "D:\Stronghold-Protocol\tools\acme\renew.bat"
Get-Content D:\Stronghold-Protocol\tools\acme\renew.log
# 正常输出：
#   using "D:\nodejs\node.exe"
#   certificate days left: 80
#   no renewal needed
```

**2. 触发计划任务，看返回码**：

```powershell
schtasks /Run /TN "SP-LetsEncrypt-Renew"
Start-Sleep 20
(Get-ScheduledTaskInfo -TaskName 'SP-LetsEncrypt-Renew').LastTaskResult   # 必须是 0
```

**3. 验证 ACME 挑战路径可从公网读到**（续期成败的关键，**必须走 HTTP/80**）：

```powershell
# 建一个临时文件，然后用 http:// 访问（不是 https）
#   http://stronghold.luobomiao.love/.well-known/acme-challenge/<文件名>
# 能读回同样内容 = Let's Encrypt 也能读到
```

nginx 的配置是 `listen 80` 的 server 里：

```nginx
location /.well-known/acme-challenge/ { root D:/Stronghold-Protocol/acme; try_files $uri =404; }
```

**别用 https 测**——443 的 server 块里没有这条 location，会 404，但那不代表续期会失败
（http-01 挑战只走 80 端口）。我第一次就是这么误判的。

#### 当前状态（2026-10-29 12:43）

- 证书：`CN=stronghold.luobomiao.love`，到期 **2027-01-18**，剩 80 天
- 计划任务：手动触发返回 **0（成功）**
- 续期脚本：实跑输出正常
- ACME 挑战路径：实测可达
- `acme-client` 依赖：5.4.0 正常

**注意：nginx 以 SYSTEM 运行，`-s reload` 可能被拒（Access denied）。**
真到续期那天，如果 reload 失败，新证书已经在磁盘上，**下次 nginx 重启就会用上**；
脚本会打印 `WARN nginx reload failed (...)`，看到它就在方便时重启一次 nginx。

### 9.17 nginx 进程越积越多（1 master + 十几个 worker）（2026-10-29 修复）

**症状**：`Get-Process nginx` 越跑越多，实测累积到 **11 个**。正常应当是
`worker_processes 2` → **1 master + 2 worker = 3 个**。

**原因**：`reload` 之后旧 worker 会「优雅退出」—— 不再接新连接，但**要等已建立的连接
自己结束**才真正退出。本服大量是 WebSocket 长连接（对局、大厅、管理台），一个能挂几十分钟。
实测每个旧 worker 上还挂着 2 / 6 / 12 / 32 / 60 个连接，所以它们一直不退出。

**永久修复**（`nginx/conf/nginx.conf`，`events` 同级、`http` 之前）：

```nginx
worker_shutdown_timeout 5m;
```

**作用范围 —— 只碰旧 worker，不碰当前进程**（维护者 2026-10-29 特意确认过）：

nginx 源码 `ngx_process_cycle.c` 里，reload 时只对**旧 worker** 做两件事：
`ngx_close_listening_sockets()`（关监听，不再接新连接）+ `ngx_set_shutdown_timer()`
（起计时器，到点强制关掉剩余连接并退出）。**新 worker 根本不走这段代码。**

| 进程 | 受影响？ |
|---|---|
| 当前正在工作的 worker | ❌ 完全不受影响，一个字节都不会断 |
| 已退场、挂着长连接的旧 worker | ✅ 到点强制关闭它的连接 |

所以玩家刷新页面、打对局，只要连接在当前 worker 上就无感。

为什么取 **5m**（维护者决定）：先把时间给足让连接自己结束 —— 一局通常几分钟内
会有结果或进结算，关页面时浏览器会主动断开，5 分钟能覆盖绝大多数自然退出，
把「被强制切断」的概率压得很低。代价只是旧 worker 多驻留一会儿（内存）。

#### 怎么确认生效

```powershell
# 正常应当是 3 个（1 master + 2 worker）
(Get-Process nginx).Count

# 看每个 worker 挂着多少连接（旧 worker 应该很快归零并消失）
Get-CimInstance Win32_Process -Filter "Name='nginx.exe'" | ForEach-Object {
  $c = @(Get-NetTCPConnection -OwningProcess $_.ProcessId -ErrorAction SilentlyContinue |
         Where-Object State -eq 'Established').Count
  "PID $($_.ProcessId)  已建立=$c"
}
```

重启 nginx 之后进程会立刻清到 3 个；之后每次 reload 也会在 30 秒内自然收敛。

### 9.16 隐身观战未开放节点上的房间 →「版本数据未能通过校验」（2026-10-29 修复 nginx）

维护者反馈：隐身观战 **CDYX（node-1）** 看了很久，切到 **AHHP（node-29，`act1autochess` 第 15 轮）**
时提示 **「版本数据未能通过校验，请刷新页面重试」**，页面卡在 `LOADING DATA`。

#### 不是版本的问题，先排除

我一开始怀疑「第一期下半」有问题，实测四个版本在故障节点上：

| 版本 | node-1 | node-20 |
|---|---|---|
| `act2autochess`（第二期下半，默认） | 200 | 404 |
| `act2autochess@V2_1` | 200 | 404 |
| `act1autochess`（第一期下半） | 200 | 404 |
| `act1autochess@V1_1` | 200 | 404 |

**连默认版本都 404**，和版本无关。

#### 真正的原因：资源请求被改派到了另一组节点

「内容指纹 `cs`」是**每台节点各自算出来的**（由 `server/sim` + `shared` + `data` 哈希而成）。
跑不同代码的节点会算出**不同的 `cs`**。2026-10-29 当时的分组：

| 组 | 节点 | `act2autochess` 的 cs |
|---|---|---|
| A 组 | **node-1、node-29** | `1cb523147acf2bef…` |
| B 组 | 其余 28 台 | `8bc7a0a3bc49d88c…` |

**每组都自洽**（用自己的 cs 请求自己 → 四个版本全部 200）。故障只发生在**跨组**。

故障链：

1. 页面通过 `?adminWatch=1&adminNode=N` 打开，**页面本身**落在 N（即使是未开放节点）
2. 页面随后自己发请求：`/cs/<cs16>/index.json`、`/data/versions/<slug>/*.json` —— 这些**不带参数**
3. 它们走 `location /` 的第 0 条规则：
   ```nginx
   if ($sp_cookie_open = 0) { set $sp_node $sp_rand_node; }
   ```
   node-1 / node-29 **不在开放列表** → `$sp_cookie_open = 0` → **被改派到随机开放节点（B 组）**
4. 页面拿着 A 组的 `cs` 去问 B 组要清单 → **404** → 「版本数据未能通过校验」

**为什么 CDYX 能看很久**：它是默认版本 `act2autochess`，数据由页面直接加载，不走 `/cs/` 清单；
**AHHP 是非默认版本**，切换必须走清单 + 16 个数据文件，正好踩中。

#### 修复：版本数据无条件跟随页面所在节点

`location /` 里新增（`nginx/conf/nginx.conf`，`$sp_is_version_data` 由新 map 定义）：

```nginx
map $uri $sp_is_version_data {
  default 0;
  ~^/cs/                 1;   # 内容集清单与 bounds
  ~^/data/versions/      1;   # 各官方版本的数据文件
  ~^/vs/                 1;   # 视觉插件集的 overlay
  ~^/p/                  1;   # 插件文件（内容寻址）
  =/healthz              1;   # ★ 见下面的「buildGuard 误刷新」
}
```

**`/healthz` 也必须钉住**（2026-10-29 补充）：它的 `build` 同样是每台各算各的
（`buildTag` 覆盖 `index.html` / `js` / `css` / `sim` / `shared` / `data`）。
`public/js/ui/buildGuard.js` 每 60 秒读一次它，判断「服务器是不是换了」：

> 连续两次读到**同一个新** build → 对局外页面自己 reload 一次。

若 `/healthz` 被随机分流到另一台节点，读到不同的 build，页面就会**莫名自动刷新**。
钉住它之后读到的永远是页面自己那台的 build，不会误判。

在 if 链的最后再加一次：

```nginx
if ($sp_is_version_data = 1) { set $sp_node $cookie_sp_route; }
```

**放在最后是关键**：这样它是无条件的，不受第 0 条「未开放 → 随机改派」影响。

只钉这四个前缀，是因为**其余静态资源 30 台完全相同**（`/assets/`、`/js/`、`/css/`、`/mm/` 都是
junction 或共享副本，跨节点取到的是同一份），只有 `/cs/`、`/data/versions/` 这类
**由代码算出来的内容**才会逐节点不同。

维护者的规则没变：**新访客仍然只分到开放节点**；只有「已经在某台节点上的人」，
他的版本数据请求会留在那台。

#### 验证

```powershell
# 修复前：不带参数 → 404
#   https://<站点>/cs/837130125426e9ad/index.json           → 404
# 修复后应为 200（跟随页面那台）
```

语法检查（**不会影响运行中的 nginx**）：

```powershell
D:\Stronghold-Protocol\nginx\nginx.exe -p D:\Stronghold-Protocol\nginx\ -c conf/nginx.conf -t
```

**⚠ 生效必须重启 nginx**（`node tools/restart-nginx.mjs --apply`），`-s reload` 会被拒绝
（nginx 以 SYSTEM 运行，`OpenEvent` Access denied）且会留下 worker。

**✅ 已生效（2026-10-29 20:51，维护者亲自重启）。** 实测：

```
cookie=20 + node-20 的 cs → HTTP 200（3 次全成功）   ← 跟随 cookie，不再被改派
```

对照组也符合预期：`cookie=20` 拿 **node-29 的** cs 仍然 404 ——
因为那确实是跨组，该失败就失败，说明规则是「跟随 cookie」而不是「什么都不拦」。


#### 顺带说明：`cs` 分组本身会随重启消失

两组 `cs` 不同，根因是**节点跑的代码版本不同**（A 组是当时最近重启过的两台）。
等 30 台都重启到同一版代码，`cs` 自然统一。**这条 nginx 修复不依赖它** ——
即使 `cs` 再次分裂，只要请求不跨组，就不会 404。

**2026-10-29 实测已经统一**：30 台的 `content.vanilla` 全部是 `8bc7a0a3bc49d88c`，
`cs` 分裂已消失（node-1 / node-29 都追上了）。

> 但要注意 `build` 字段**不一定**跟着统一 —— `buildTag.js` 用的是
> `[rel, size, mtimeMs]`，内容相同、mtime 不同的节点算出的 build 不同。
> 这不影响玩家（`/healthz` 已跟随页面节点，同一页面的 build 恒定），
> 所以不用为它做任何事。


### 9.15 「已跑最新代码」到底怎么判断（2026-10-28 修正）

控制台那句 **「N / 30 个节点已跑最新代码」** 的判断口径，改过两次，记录在这里免得再走回头路。

#### 参与判定的目录：`server/` **和** `shared/`

这两个目录都是「每个节点各自一份副本，改完必须分发 + 重启才生效」：

| 目录 | 里面是什么 |
|---|---|
| `server/` | 连接、会话、对局逻辑、HTTP 路由 |
| `shared/` | 协议白名单（`protocol.js` 的 `C2S`）、常量、玩法规则 |

`public/` **不算**：那些是浏览器加载的，玩家刷新页面即可，不用重启节点。

> **原来只扫 `server/`。** 后果是：改完 `shared/` 之后控制台照样显示「已跑最新代码」，
> 而节点内存里还是旧的。§9.14 的复活（`g.revive`）就是被这么漏掉的 ——
> 控制台说 24 台最新，逐台实测真正能用的只有 7 台。

#### 判定依据：内容指纹，**不是**文件 mtime

这是第二个坑。**文件 mtime 会被「重新分发同样的内容」刷新**（`Copy-Item` 或手工再复制一遍都会），
于是刚重启、明明已经加载新代码的节点，会因为文件时间变新而被判成「旧代码」。

2026-10-28 实测踩到：node-9/14/22/25 启动于 22:44，复活实测可用，
但 22:47 把同一份文件重新分发了一次，mtime 刷成 22:47，它们立刻被判成旧代码 —— **误报**。

现在的做法（`dashboard/server.js`）：

1. 把 `node-1`（母版）下 `server/` + `shared/` 所有 `.js` 的哈希合成一个**内容指纹**；
2. 只在指纹**真的变了**时才更新标记文件 `content/ops-code-stamp.json`；
3. 判定用标记文件里记的**时刻**，而不是文件系统时间。

重复分发同样的内容不会动这个标记，所以不会再误报。

> 标记文件第一次生成时，会把「现在」记成生效时刻，导致所有节点都被判成旧代码。
> 这时的正确做法是**手工校正** `at` / `kindAt` 为真实生效时刻（本项目 2026-10-28 校正为
> `shared=22:40`（首次分发）、`server=21:18:57`（`lobby.js` 最后变更））。
> 校正完必须**逐台实测验证**，见下。

#### 必须分目录比对，不能取两者的最小值

`server` 是 21:18、`shared` 是 22:40。若统一拿「两者里最旧的那个」去比，
一个 21:30 启动、只加载了旧 `shared` 的节点会被误判成最新（实测 17 台误报）。

规则：**任一目录落后，就算落后**。控制台会把落后的是哪一块写出来：

- 节点卡片上标「差服务端」「差共享代码」「差服务端+共享代码」
- 顶部「代码时间」分开显示两块的时间

#### 验收：必须和逐台实测对得上

推断出来的数字**不算数**。改完判定逻辑后，跑一次全量实测：

```powershell
# 逐台跑，看回复是 unknown type（旧）还是 no running match（新）
node tools\verify-revive.mjs <节点号> <userToken>
```

2026-10-28 全量实测结果与控制台判定**完全一致**：8 台最新（8、9、14、15、22、25、26、30），
22 台落后。其中 6 台落后 `server+shared`（1、2、11、19、21、24），16 台只落后 `shared`。

### 9.14 复活（联防救援）点了没用，提示「无效的请求」（2026-10-28 修复）

玩家反馈（房间 KYEV / 245861980@qq.com）：**没漏怪、生命值也大于 10，点复活却提示「无效的请求」**。

#### 根因：`shared/protocol.js` 的 `C2S` 白名单缺了 `g.revive`

复活的整条链路其实都在，唯独协议白名单漏了一行：

| 环节 | 状态 |
|---|---|
| 客户端按钮 `public/js/ui/revival.js` | 有，发 `g.revive {playerId, round, matchId}` |
| `Match.revive()` 资格复核（`server/match/Match.js`） | 有，逻辑完整 |
| `intents.js` 里的 `case 'g.revive'` | 有 |
| **`shared/protocol.js` 的 `C2S` 白名单** | **缺 —— 这就是 bug** |

`server/net.js` 在把请求交给对局之前，先查白名单：

```js
if (!Object.hasOwn(C2S, msg.t)) { ... errorMsg(ERR.BAD_MSG, rid, `unknown type ${t}`); return; }
const reason = validateC2S(msg);
if (reason) { this.reply(conn, errorMsg(ERR.BAD_MSG, rid, reason)); return; }
```

请求在**门口**就被打回去了，**根本走不到 `Match.revive`**，所以：
`ERR_TEXT.BAD_MSG = 无效的请求`。

**这解释了反馈里那个「奇怪」的地方**：不管玩家有没有漏怪、生命值是不是 11 以上，
结果永远是「无效的请求」—— 因为那两个条件属于 `Match.revive` 内部的判断，
请求压根没到那里。玩家说的「没漏怪」「大于 10 血」都是真话，只是这些资格判断从来没被读到。
（顺带：`REVIVAL_MIN_DONOR_LP = 11`，付 10 点所以至少 11，玩家说的「大于 10」对得上。）

#### 这行是怎么丢的

git 历史：`d4711139`「同步 node-1 游戏本体」**加过**这一行，之后上游同步时被抹平了。
补丁体系里 `patcher/features/server-player-capacity/` 下有两份 `protocol.js`：

- `base/shared/protocol.js` —— **有** `g.revive`，但那是旧快照，不是实际应用的
- `files/shared/protocol.js` —— **没有**，这份才是真正被应用的

上游 0.3.3 本身没有联防救援，同步时就把这一行当成「差异」清掉了。

#### 修复

`files/shared/protocol.js` 与 `shared/protocol.js` 都补上（位置与 `base/` 一致，在 `g.ready` 之后）：

```js
'g.revive': { playerId: isId, round: (v) => isInt(v, 1, 1000), matchId: isId },
```

**⚠ 改完必须重启节点才生效**（`shared/` 属于「重启生效」那一类，玩家刷新页面不够）。

#### 怎么验证修好了

`tools/verify-revive.mjs`（传入节点号与 accountToken）：

```powershell
node tools\verify-revive.mjs 9 <userToken>
```

判定看**回复的错误码**，不用真打完一局：

| 回复 | 含义 |
|---|---|
| `BAD_MSG` / `unknown type g.revive` | **没修好**，还堵在协议层 |
| `WRONG_PHASE` + `detail: "no running match"` | **修好了**，已穿过协议层进到对局逻辑（空房间没开局，返回这个是正常的） |

2026-10-28 实测：node-9 上修复后返回 `WRONG_PHASE / no running match`，判定通过。

#### 教训：新增协议消息必须过两道关

本服每加一个 `g.*` / `room.*` 消息类型，**除了写客户端和对局逻辑，还必须加进 `C2S` 白名单**。
只加两头不加中间，表现就是「按钮点了没反应 / 提示无效的请求」，而且日志里看不出是白名单的问题
（detail 里的 `unknown type` 只发回客户端，不写服务端日志）。

### 9.13 控制台「关闭房间」——讲清楚为什么关不掉（2026-10-28 新增）

控制台（`dashboard :3080`）的房间表里加了「关闭」按钮，走的是节点侧的
`POST /admin/room/close`（`server/http/routes.js`）。这条路**踩过一次坑**：

> 节点还没重启到带这条路由的代码时，`POST /admin/room/close` 会掉进静态文件兜底，
> 返回 `405` + 一张 HTML 错误页。控制台只显示一句「关闭失败」，完全猜不到原因，
> 会让人误以为是权限或房间号的问题。

现在的处理分两层：

| 层 | 做法 |
|---|---|
| 先判断能不能关 | `dashboard/server.js` 的 `roomCloseCapable(n)`：比对 pm2 的 `pm_uptime` 与 `node-N/server/http/routes.js` 的 mtime，旧代码直接返回 `409 node_not_ready` + 中文说明，**不发无效请求** |
| 万一还是 405 | `explainCloseError(status, body, nodeN)` 统一翻译成「node-N 还没重启到最新代码…需要重启一次」 |

**口径与运维区一致**：`/api/ops/state` 的 `fresh` 字段也是「进程启动时间 ≥ 最新代码 mtime」，
不存在两套判断。**读不到启动时间时一律放行**（`ok:true`）—— 宁可让它自然报 405，
也不能因为查不到就凭空拦住维护者。

前端 `dashboard/public/app.js` 优先显示服务端给的 `hint`，并把 toast 延长到 6 秒。

**这说明的是一个总规律：`server/` 下的改动没在节点上重启，就等于没改。**
刚部署完新功能那一段时间，控制台会如实告诉你哪些节点还没跟上：

```powershell
# 哪些节点的 server/ 代码比进程新（需要等它空闲后重启一次）
(Invoke-RestMethod http://127.0.0.1:3080/api/ops/state).nodes |
  Where-Object { -not $_.fresh } | ForEach-Object { "node-$($_.n) matches=$($_.matches)" }
```

`matches > 0` 的节点**绝对不能重启**，交给计划任务 `SP-Rolling-Restart`（每 10 分钟）
在对局结束、节点空闲时自己补上。

### 9.40 皮肤模型不生效：`assets.json` 缺 `anims` → `validSpine()` 回退本体（2026-11-01 修复）

> **排查绕了很多弯路，先把结论放前面。**
> 皮肤模型不显示**不是** CDN 的问题，**不是** nginx 的问题，**也不是**代码问题。
> 是 `assets.json` 里那条皮肤记录**少了一个 `anims` 字段**，导致 `validSpine()` 返回 `false`，
> `spineEntry()` 走了兜底分支，画了干员本体。

#### 故障表现

给「凛御银灰」（`char_1045_svash2`）戴上「雪覆伦城」（`char_1045_svash2_sale_20`）后：

- **立绘变了**（说明皮肤选择、`room.skins` 推送都正常）
- **战场上的 Q 版小人还是本体**

#### 根因

`public/js/assets.js:320`：

```js
export function validSpine(sp) {
  return isObj(sp) && typeof sp.skel === 'string' && /\.skel$/.test(sp.skel)
      && typeof sp.atlas === 'string'
      && isObj(sp.anims);        // ← 必须有 anims
}
```

`spineEntry()`（`assets.js:229`）拿到皮肤后先过 `validSpine`：

```js
if (skinHasModel(skin)) {
  const sp = ...skin.spine.front;
  if (validSpine(sp)) return sp;    // ← anims 缺失 → 这里失败
}
// 兜底：干员本体
if (isObj(ch.spine)) return ch.spine.front;
```

手工加「雪覆伦城」那次只写了 `skel` / `atlas` / `textures` / `pma`，**漏了 `anims`**。

#### 怎么一眼看出是这个问题

```js
// Console
fetch('/data/assets.json').then(r => r.json()).then(m => {
  const s = m.chars['char_1045_svash2'].skins['char_1045_svash2_sale_20'].spine.front;
  console.log('keys:', Object.keys(s));      // 缺 anims 时这里只有 skel,atlas,textures,pma
  console.log('anims:', s.anims);            // undefined
});
```

或直接查全服：

```powershell
node -e "const a=require('./shared/data/assets.json');let bad=[];for(const[c,ch]of Object.entries(a.chars))for(const[s,v]of Object.entries(ch.skins||{})){const f=v.spine&&v.spine.front;if(f&&!(f.anims&&typeof f.anims==='object'))bad.push(c+'/'+s)}console.log('缺 anims:',bad.length,bad.slice(0,10))"
```

#### 修法

从**干员本体**复制 `anims`（连同 `animations` / `events` / `hits` / `bounds`）。
皮肤和本体是同一套骨骼，动画名一致，安全。先验证：

```powershell
node -e "const fs=require('fs');const t=fs.readFileSync('./shared/assets/spine/op/<干员>/<皮肤>/front/<皮肤>.skel').toString('latin1');for(const n of ['Idle','Attack_A','Skill_2','Die']){process.stdout.write(n+':'+(t.includes(n)?'Y':'N')+' ')}"
```

4 个以上命中即可复制。

#### 血的教训：**浏览器缓存让「改好了但看不到」**

修好 `assets.json` 后**反复刷新仍是本体**，因为 `/data/assets.json` 被 nginx 设成
`Cache-Control: public, max-age=86400`（24 小时）——**浏览器在 24 小时内根本不发请求**。
只有 `Ctrl+F5` 能绕过。见 §9.42。

#### 排查中被推翻的几个错误结论（记下来，别再犯）

| 当时的判断 | 实际情况 |
|---|---|
| 「资源站 404 导致模型回退」 | ❌ nginx `try_files $uri @assets_origin` **磁盘优先**，本地有就直接给，实测 200 + 字节数完全一致 |
| 「王冠是雪覆伦城的特征，所以已经是皮肤」 | ❌ 用**贴图颜色分布**才是硬证据：本体蓝色 26.8% / 白色 22.9% / 金色 0.2%；雪覆伦城蓝色 5.5% / 白色 36.5% / 金色 1.9% |
| 「列全部部件，独有部件多就是皮肤」 | ❌ 论证方式无效，部件表不能证明画的是哪套 |

**判断「画的到底是哪套模型」，最快的办法是比贴图颜色分布：**

```python
from PIL import Image
for label,p in [("BODY",body_png),("SKIN",skin_png)]:
    img = Image.open(p).convert("RGBA")
    px = [q for q in img.getdata() if q[3] > 200]
    n = len(px)
    blue  = sum(1 for r,g,b,a in px if b > r+30 and b > g+10)
    white = sum(1 for r,g,b,a in px if r>200 and g>200 and b>200)
    gold  = sum(1 for r,g,b,a in px if r>150 and g>110 and b<110 and r>b+60)
    print(f"{label}: 蓝{blue/n*100:.1f}% 白{white/n*100:.1f}% 金{gold/n*100:.1f}%")
```

---

### 9.41 26 套皮肤立绘：只在 `skin-upload/` 中转，**没进生产目录也没登记**（2026-11-01 补齐）

#### 故障表现

26 套皮肤的**立绘和头像不显示**（模型正常）。affected: 远山「未知的旅行」、梅「夏卉 FA054」、
星源「所愿」、讯使「无言狂响」「新航线」、狮蝎「面纱之下」「无形悼挽」、安哲拉「暗矢」、
暴行「地底三百米」「家传秘方」「又一年秋季」、诗怀雅「街道狂花」、芳汀「危险邀约」「随性」、
暴雨「幽苔」、亚叶「残葛」、锡兰「悠然假日 HD49」、伊桑「渗透」、布丁「火树灵」、
海蒂「书信零落」、万顷「万顷阳光」、极光「极昼捕手」、蜜莓「荒野之后」「洇灵雨」、
桑葚「植药」「照冰轮」。

#### 根因：三个地方都缺

| 位置 | 修前 | 修后 |
|---|---|---|
| `skin-upload/batch2/skin/`（中转） | ✅ 26 | ✅ 26 |
| **`shared/assets/char/skin/`（生产）** | ❌ **0** | ✅ **295**（269+26） |
| **`shared/assets/char/skin_avatar/`（生产）** | ❌ **0** | ✅ **295** |
| `assets.json` 的 `portrait` / `avatar` | ❌ **26/26 未登记** | ✅ 26/26 |
| 资源站 | ❌ 404 | ✅ 26/26（维护者同步） |

> **踩坑**：曾一度以为“本地有、只是 CDN 缺”，因为只查了中转目录 `skin-upload/batch2/`。
> **必须查生产目录** `shared/assets/char/skin/`。

#### 修法

```powershell
# 1) 备份
Copy-Item shared\data\assets.json "shared\data\assets.json.bak-before-26-skins-$(Get-Date -Format yyyyMMdd-HHmmss)"

# 2) 复制到生产目录（junction，30 节点即时可见）
$src = 'D:\Stronghold-Protocol\skin-upload\batch2'
$dst = 'D:\Stronghold-Protocol\shared\assets\char'
Copy-Item "$src\skin\*.png"        "$dst\skin\"        -Force
Copy-Item "$src\skin_avatar\*.png" "$dst\skin_avatar\" -Force

# 3) 补 assets.json（portrait / avatar），字段顺序对齐已生效的皮肤：
#    name, portrait, avatar, type, spine
```

`portrait` = `https://assets.luobomiao.love/assets/char/skin/<skinId>.png`
`avatar`   = `https://assets.luobomiao.love/assets/char/skin_avatar/<skinId>.png`

#### 验证

```powershell
# A. 全服皮肤字段完整性（应为 532/532 全有）
node -e "const a=require('./shared/data/assets.json');let t=0,p=0,v=0,s=0;for(const ch of Object.values(a.chars))for(const r of Object.values(ch.skins||{})){t++;if(r.portrait)p++;if(r.avatar)v++;const f=r.spine&&r.spine.front;if(f&&f.anims)s++}console.log('皮肤',t,'portrait',p,'avatar',v,'spine',s)"

# B. 经 nginx（磁盘优先）
curl.exe -sI https://127.0.0.1/assets/char/skin/char_109_fmout_epoque_2.png
```

#### 立绘尺寸规范

| 类型 | 尺寸 |
|---|---|
| `char/skin/*.png`（立绘） | **180×360** |
| `char/skin_avatar/*.png`（头像） | **180×180** |

#### 资源站同步后为什么“字节不同但没问题”

资源站 52 个文件与本地**字节数都不同**（如 129108 B → 64013 B），但：

- IHDR 完全一致（180×360、8-bit RGBA、无隔行）
- **解码后像素 52/52 完全一致**

资源站只是用了更高的 PNG 压缩（本地 16 个 IDAT 块 → 资源站 1 个）。
**这是正常的，别当成“传错了”。** 想确认就跑一次 PIL 逐像素比对。

---

### 9.42 nginx 缓存策略：`max-age=86400` 是「改完看不到」的元凶（2026-11-01 修复）

> 这条是 §9.40 排查时**真正的绊脚石**：修好了，但玩家看不到。

#### 修前的实际行为（实测）

| 请求 | 上游节点返回 | nginx 覆盖成 |
|---|---|---|
| `/data/assets.json` | `no-cache`（带 ETag） | **`public, max-age=86400`** |
| `/data/local-assets.json` | `no-cache` | **`public, max-age=86400`** |
| `/data/local-fx.json` | `no-cache` | `no-cache`（没覆盖） |
| `/js/main.js`（无参数） | `no-cache` | 透传 → `no-cache` ✅ |
| **`/js/main.js?v=1`** | **`public, max-age=31536000, immutable`** | **透传 → 缓存 30 天** ❌ |
| `/css/*.css` | — | `no-cache, must-revalidate` ✅ |

两个问题：

1. **清单 24 小时不校验** → 改完 `assets.json`，玩家当天看不到（只有 `Ctrl+F5` 能绕过）
2. **`/js/` 规则漏了 `proxy_hide_header`** → 一旦有人用 `/js/x.js?v=版本` 引用脚本，
   浏览器就把它缓存 **30 天**，部署后刷新也拿不到新代码（`/css/` 早就处理了，`/js/` 漏了）

#### 修法（`nginx/conf/nginx.conf`）

**1）`/js/` 对齐 `/css/`**（原 L325 附近）：

```nginx
location ~* ^/js/.*\.js$ {
  proxy_pass http://127.0.0.1:$sp_port;
  proxy_http_version 1.1;
  proxy_set_header Connection "";
  proxy_set_header Host $host;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_hide_header Cache-Control;                                   # ← 新增
  add_header Cache-Control "no-cache, must-revalidate" always;       # ← 新增
}
```

**2）三个清单 `86400` → `1800`**（30 分钟）：

```nginx
location = /data/assets.json {
  ...
  proxy_hide_header Cache-Control;
  add_header Cache-Control "public, max-age=1800" always;
}
location = /data/local-assets.json {  ...  同上 ... }
location = /data/local-fx.json {
  ...
  proxy_hide_header Cache-Control;                             # ← 新增（原先没写）
  add_header Cache-Control "public, max-age=1800" always;      # ← 新增
}
```

#### 为什么是 1800 秒

| 值 | 改完多久全员看到 | 每天校验次数（100 玩家） | 评价 |
|---|---|---|---|
| `86400`（原） | **24 小时** | 0 | 盲区太大，排查时被绕死 |
| **`1800`（现）** | **30 分钟** | ~4,800 次 304 ≈ 几 MB | **均衡，清单不常改** |
| `300` | 5 分钟 | ~28,800 次 ≈ 十几 MB | 太勤，没必要 |

**关键点**：浏览器到时带 `If-None-Match` 来问，**内容没变只回 304（几百字节）**，
不是重新拉 3.9 MB。所以缩短 `max-age` 的代价很小。

#### 验证（重启 nginx 后）

```powershell
foreach ($p in '/data/assets.json','/data/local-assets.json','/data/local-fx.json','/js/main.js?v=1') {
  $r = Invoke-WebRequest "https://127.0.0.1$p" -Method Head -SkipCertificateCheck -UseBasicParsing
  "$p  ->  $($r.Headers['Cache-Control'])"
}
# 期望：
#   /data/assets.json         ->  public, max-age=1800
#   /data/local-assets.json   ->  public, max-age=1800
#   /data/local-fx.json       ->  public, max-age=1800
#   /js/main.js?v=1           ->  no-cache, must-revalidate
```

#### 不影响资源包玩家

资源包走**完全独立**的通道，全部 `no-store`，跟 `/data/*.json` 无关：

```nginx
location = /__bundle/current/assets.tar.gz   { add_header Cache-Control "no-store"; }
location = /__bundle/current/manifest.json   { add_header Cache-Control "no-store"; }
location = /__bundle/current/version         { add_header Cache-Control "no-store"; }
```

改 `max-age` 对下载资源包的人**零影响**。

#### 状态

**已重启并验证生效（2026-11-02 00:38）。** 备份：
`nginx/conf/nginx.conf.bak-before-js-cachehdr-20261101-234326`。

实测响应头（`https://127.0.0.1`，HEAD）：

| 请求 | 实测 Cache-Control | 判定 |
|---|---|---|
| `/data/assets.json` | `public, max-age=1800` | ✅ 原 86400 |
| `/data/local-assets.json` | `public, max-age=1800` | ✅ 原 86400 |
| `/data/local-fx.json` | `public, max-age=1800` | ✅ 原无覆盖 |
| `/js/main.js?v=1` | `no-cache, must-revalidate` | ✅ 原 31536000 immutable |
| `/js/render/units.js?v=1` | `no-cache, must-revalidate` | ✅ 子目录同样覆盖 |
| `/js/main.js`（无参数） | `no-cache, must-revalidate` | ✅ 未被改坏 |
| `/css/theme.css` | `no-cache, must-revalidate` | ✅ 未受影响 |

**两个验证坑**：

1. `/js/main.js?v=1` 实际返回的字符串顺序是 **`must-revalidate, no-cache`**，和本文档
   上面期望值写的 `no-cache, must-revalidate` **字面不同、语义相同** —— nginx 会重排
   `add_header` 的值。**按字符串相等比对会误判成失败**，应按指令集合比对。
2. `proxy_hide_header` 生效的标志是「只有一条」：若漏了 hid，`add_header` 会与上游的
   值**叠加成两行**。实测只有一条，说明 `proxy_hide_header` 确实起作用了。

---

### 9.43 nginx 重启脚本会**误报「中止」**：它把 `worker_processes` 读成 2，实际是 4（2026-11-01）

> 看到「✗ 仍有 1 个 nginx 进程无法结束，已中止」**先别慌**，很可能服务是好的。

#### 现象

`node tools/restart-nginx.mjs --apply` 输出：

```
=== 当前 nginx 状态 ===
  pid=... 共 5 个进程（配置 worker_processes 2，正常应为 master + 2 worker = 3）
  ⚠ 有 2 个残留 worker —— 这正是素材加载变慢的原因
...
✗ 仍有 1 个 nginx 进程无法结束，**已中止**，没有启动新的
Command failed: ...
```

#### 实际情况

`nginx.conf` 里写的是 **`worker_processes 4;`**，正常结构就是 **1 master + 4 worker = 5 个**。

脚本读错了配置（以为是 2），于是：

1. 把 3 个**正常 worker** 当成「残留」
2. 等归零永远等不到 → 强杀
3. 强杀后检查 → 进程句柄还没被 Windows 完全回收 → **误报「还有 1 个无法结束」**
4. 报「中止」，但服务其实已经起来了

#### 怎么确认服务到底好不好

```powershell
# 1) 端口与 HTTP
Test-NetConnection 127.0.0.1 -Port 443 -InformationLevel Quiet     # True
Invoke-WebRequest https://127.0.0.1/ -SkipCertificateCheck -UseBasicParsing | % StatusCode   # 200

# 2) 进程结构（关键：看 ppid）
Get-CimInstance Win32_Process -Filter "Name='nginx.exe'" |
  Select-Object ProcessId,ParentProcessId,CommandLine
```

**判据：**
- 有 **1 个 master**：它的 `ParentProcessId` **不是** nginx 自己（是 shell / 计划任务）
- 其余 **4 个 worker**：`ParentProcessId` **都指向那个 master**
- 全部 `StartTime` 是同一时刻 → 干净

```powershell
# 3) pid 文件指向 master
Get-Content D:\Stronghold-Protocol\nginx\logs\nginx.pid
```

#### 结论

**脚本的「中止」是误报，不代表重启失败。** 每次重启后都按上面三条自己确认一遍，
不要只看脚本退出码。

#### ✅ 已修复（2026-11-02 01:10）

脚本不再写死数字，改成**从 `nginx.conf` 现读 `worker_processes`**：

```javascript
import { readFileSync } from 'node:fs';

function readWorkerProcesses() {
  try {
    const conf = readFileSync(NGX_DIR + '\\conf\\nginx.conf', 'utf8');
    // 只认行首指令；被 # 注释掉的会先被排除
    const m = conf.match(/^\s*worker_processes\s+([^;]+);/m);
    if (!m) return null;
    const v = m[1].trim();
    return /^\d+$/.test(v) ? Number(v) : null;   // auto 等算不出来 → null
  } catch { return null; }
}
const WORKERS = readWorkerProcesses();
/** master + worker；读不到配置时 null = 不做上限判断（避免用错数字误杀） */
const EXPECTED_MAX = WORKERS == null ? null : WORKERS + 1;
```

三处输出同步改成读变量，`null` 时不做上限判断（不误报）：
第 0 步的「正常应为 master + N worker」、残留 worker 告警、第 5 步的「进程数 ≤ N」。

**改动文件（两份，内容必须一致）：**
`D:\Stronghold-Protocol\tools\restart-nginx.mjs` 与 `D:\Stronghold-Protocol\repo-sync\tools\restart-nginx.mjs`

**验证（2026-11-02 01:13 实测）：**

| 场景 | 输出 | 判定 |
|---|---|---|
| `worker_processes 4;`（当前） | `共 5 个进程（配置 worker_processes 4，正常应为 master + 4 worker = 5）` | ✅ 不再报残留 |
| `worker_processes 2;` | `…master + 2 worker = 3` | ✅ 跟随配置 |
| `worker_processes 8;` | `…master + 8 worker = 9` | ✅ 跟随配置 |
| 该行被 `#` 注释 | `读不出数字（可能是 auto），不做上限判断` | ✅ 不误报 |
| `worker_processes auto;` | 同上 | ✅ 不误报 |

两份文件 `SHA256` 一致（`A0CDED54CF4D7827…`），`node --check` 均通过，`nginx -t` 仍 successful。
**本次只改文件、未重启 nginx**，服务全程 HTTP 200、33 个 pm2 在线。

备份：`tools/restart-nginx.mjs.bak-before-expectedmax-20261102-011038`（repo-sync 同款）。

#### 仍需注意

上面「真正的判据」那条**依然有效**——脚本现在数字对了，但重启后仍应按
账户 / `SessionId` / 父进程断链自查，不要只看脚本退出码。

---

#### ⚠ 这个 ✗ 是**必然**的，不是偶发（2026-11-02 补）

`nginx.conf` 第 6 行是 **`worker_processes  4;`**，所以正常结构**恒为 1 master + 4 worker = 5 个**。
而 `tools/restart-nginx.mjs` 里硬编码的是「正常应为 master + 2 worker = 3」，第 7 步校验写的是
**「进程数 ≤ 3」**。

**只要脚本不改，每次重启都必然打印这套 ✗：**

```
  共 5 个进程（配置 worker_processes 2，正常应为 master + 2 worker = 3）
  ⚠ 有 2 个残留 worker —— 这正是素材加载变慢的原因
...
  进程数: 5  ✗ 期望 ≤ 3（还有残留）
⚠ 未达预期，请按上面的 ✗ 逐项检查
```

**看到这段不必再排查「是不是真有残留」，直接按下面三条判据自查。**
`5 个进程` 在 `worker_processes 4` 下就是**正确值**。

#### 真正的判据：账户 + `SessionId` + 父进程断链（不是进程数）

2026-11-02 00:38 那次重启的实测：

| 项 | 值 | 判定 |
|---|---|---|
| master（35700） | `NT AUTHORITY\SYSTEM` / Session **0** | ✓ |
| 4 个 worker | `NT AUTHORITY\SYSTEM` / Session **0** | ✓ |
| master 的 `ParentProcessId` = 37412 | 该进程**已退出**（`schtasks.exe` 退场后孤儿化） | ✓ 手册第 498–509 行规定的**正常态** |
| 我的 shell | `LUOBOMIAO\Administrator` / Session **2** | 与 nginx 无交集 ✓ |

**一个真实踩过的误判**：看到 `ParentProcessId` 指向的进程已消失，就以为「master 脱离了
监督、是定时炸弹」—— **这是错的**。手册第 504–505 行早就写明：

> 正常情况下 master 的父进程「已退出」—— 它是孤儿进程，由内核接管。

判断「有没有挂在你的会话上」，看的是 **`SessionId` 是不是 0**，不是父进程在不在。
父进程断链 **+** 全部 `session=0` 才算达标；只有断链、`session` 还是 2 不算达标。

---

### 9.44 `assets.js` 的「资源站失败回落本地」改动 —— **已还原，不要重加**（2026-11-01）

#### 背景

曾经有一个会话基于**错误的前提**（“资源站是主、本地只是图片兜底”）给
`public/js/assets.js` 加了一层 `assetFetch()`：资源站地址失败时回落到同路径的本地 `/assets/`。

#### 为什么前提是错的

| 事实 | 证据 |
|---|---|
| **本地优先，资源站兜底** | `nginx.conf` `location ^~ /assets/ { root D:/Stronghold-Protocol/shared; try_files $uri @assets_origin; }` |
| 客户端本来就把 URL 改成本地 | `assets.js localizeOne()` 把 `https://assets.luobomiao.love/assets/X` 改写成 `/assets/X` |
| 实测 | 取雪覆伦城 skel：本地 200、`Content-Length` 与磁盘完全一致、**无 `X-Cache-Status`**（没走回源） |

#### 处理

**已还原**到 `repo-sync/public/js/assets.js`（30 个节点哈希一致）。
备份在 `node-N/public/js/assets.js.bak-before-revert-*`。

#### 如果将来真要加

必须先归档：写进 `repo-sync`、进 `patcher/`、在本文档记录。
**否则下次上游升级会被静默冲掉，且没人知道曾经加过。**

---

### 9.45 官方音效缺失：51 个文件 / 21 干员 + 4 敌人（2026-11-01 已补齐）

#### 正确的审计口径

唯一权威来源是 `shared/data/assets.json` → `audio.sfx.pools[*].sounds` 的**键**：

```js
const a = require('./shared/data/assets.json');
const ROOT = 'D:/Stronghold-Protocol/shared/assets/audio/sfx/';
const refs = new Set();
for (const pv of Object.values(a.audio.sfx.pools || {}))
  for (const k of Object.keys(pv.sounds || {})) refs.add(k);
console.log('引用', refs.size, '缺失', [...refs].filter(r => !fs.existsSync(ROOT + r)).length);
```

**注意**：`pools` 里的键**不带** `sfx/` 前缀，形如 `player/p_atk/p_atk_berryheal_n.mp3`。

> **踩坑**：早期审计只查了 `audio.sfx.units[<id>].attack` 一条，报「17 个 / 14 干员」，
> **漏了 34 个**（`_2`/`_3` 变体、`metalshield`、`magclose`、`yoyo` 等）。
> 正确口径下是 **51 个 / 21 干员 + 4 敌人**。

#### 官方音效从哪下

- 仓库 <https://github.com/ArknightsAssets/ArknightsAssets2>，分支 **`voice`**
- 前缀 `assets/dyn/audio/sound_beta_2/`
- **唯一稳定镜像：`ghfast.top`**

```
https://ghfast.top/https://raw.githubusercontent.com/ArknightsAssets/ArknightsAssets2/voice/assets/dyn/audio/sound_beta_2/<相对路径>
```

镜像可用性（2026-11-01 实测）：

| 镜像 | 状态 |
|---|---|
| **ghfast.top** | ✅ 唯一稳定（51/51） |
| ghproxy.net | ⚠️ 15 s 超时 |
| jsDelivr `cdn.jsdelivr.net/gh/...@voice/...` | ⚠️ 大仓库部分 404 |
| gitmirror 系列 | ❌ DNS 不解析 |
| `raw.githubusercontent.com` 直连 | ❌ 国内连不上 |
| **`api.github.com`（列目录）** | ❌ 经代理 **403** |

列目录**不要用 GitHub API**，用：

```powershell
git ls-remote --heads https://ghfast.top/https://github.com/ArknightsAssets/ArknightsAssets2.git
git clone --filter=blob:none --no-checkout --depth 1 --branch voice `
  https://ghfast.top/https://github.com/ArknightsAssets/ArknightsAssets2.git .cache/aa2-probe
git -C .cache/aa2-probe ls-tree -r --name-only HEAD
```

#### 安装位置与验证

装到 `shared/assets/audio/sfx/{player,enemy}/...`（junction，**30 节点即时可见，不需要同步/重启**）。

```powershell
# 验证：应为 0 缺失
node -e "const a=require('./shared/data/assets.json'),fs=require('fs');const R='D:/Stronghold-Protocol/shared/assets/audio/sfx/';const r=new Set();for(const pv of Object.values(a.audio.sfx.pools||{}))for(const k of Object.keys(pv.sounds||{}))r.add(k);console.log('引用',r.size,'缺失',[...r].filter(x=>!fs.existsSync(R+x)).length)"
```

**音频不经过 assetIndex**：`localizeOne()` 只改写 URL、**不注入 `~hash`**，nginx 直接命中磁盘。

#### 现状

51 个已装（`player/p_atk` +30、`player/p_imp` +16、`player/p_aoe` +1、`enemy/e_atk` +4），
**838 个引用 0 缺失**。安装包与说明见 `skin-upload/audio-all/`、`skin-upload/official-audio-51.zip`。

---

### 9.46 皮肤是否会改变技能特效？**不会**（2026-11-01 结论）

#### 结论

**官方从头到尾没做过「换皮肤换技能特效」。** 皮肤只影响两件事：

1. **挂点坐标** —— `idx.skins[skinId]` 里每个皮肤一套 `HitPoint` / `MuzzlePoint`，绑到对应骨骼
2. **模型资源** —— `assets.json` 里每个皮肤的 `spine`

#### 证据

| 检查 | 结果 |
|---|---|
| 特效 prefab 名带皮肤季后缀（`_sale` / `_summer` / `_snow`） | **0 个** |
| `skin_table.json` 里 `effect` / `particle` 字段 | **0 次** |
| `battleSkin.overwritePrefab` | **2410 条全是 `false`** |
| `battleSkin.skinOrPrefabId` 指向的 | **`charpack` 战斗模型**，不是特效（我们已全部实现） |
| 渲染器 `render/vfx/*.js` 里 `replace_skin` / `skinVariant` | **0 处** |

唯一名字带 skin 的 prefab `common_hit_01_replace_skin_effect`：
与普通版 `common_hit_01` **去掉 key/名字后参数完全相同（差异 0 处）**，是官方包里的空壳。

#### 别被误导的东西

prefab 里那些 `xingdian` / `andi` / `baoshan` / `huoguangyun` / `lizi` 子节点，
是**美术给特效层起的中文小名**（星点/暗地/爆闪/火光云/粒子），**不是皮肤代号**。

#### 如果真要做（工作量参考）

- **引擎侧**：改动点集中在 `wiring.js:516`（`_variant` 分支），约 50–150 行，半天到一天
- **内容侧**：**277 套 outfit 皮肤 × 平均 2–3 技能**，需要为每个点指定/制作特效
- **但官方没有现成的皮肤版特效资源可复用**，等于从零造美术

**结论：不是"改几行代码"，是要建一条特效制作流水线。** 建议先做 1 个干员的技术验证再决定。

---

### 9.47 资源包（`ArknightsResource-main.zip`）里到底有什么、我们还缺什么（2026-11-01 审计）

#### 包内容（18 GB / 61260 条目）

| 目录 | 数量 | 是特效吗 |
|---|---|---|
| `spine/` | 14854 | 战斗模型骨架 |
| `gamedata/` | 14667 | 游戏数据表 / Lua / 剧情 |
| `avgs/` | 12150 | 剧情背景图 |
| `mapreview/` | 3196 | 地图预览图 |
| `avatar/` `charpack/` `enemy/` `skills/` … | ~10000 | 头像 / 战斗模型 / 敌人图 / 技能图标 |
| **`fx` / `prefab` / `effect` / `bundle`** | **0** | **没有** |

**特效资源（`.ab` 粒子包）完全不在这个包里。**

#### 我们的完整性（实测）

| 项 | 结果 |
|---|---|
| `assets.json` 全部 21790 个 URL → 磁盘 | **0 缺失** |
| 干员本体模型（front+back） | 454 齐全 / **0 缺失** |
| 皮肤模型（1031 组） | **1031 / 0 缺失** |
| 敌人模型 | 251 / **0 缺失** |
| 召唤物模型 | 13 / **0 缺失** |

#### 一个容易踩的坑

`spine/` 在 zip 里是 `spine/<owner>/build_<组名>/Spine/<文件>`，
而我们的皮肤模型放在 `assets/skins/<skinId>/front/`。
**目录不同、文件名对得上** —— 用目录结构对比会误报 459 个"缺失"，改用
`assets.json` 里的真实路径逐个查才是 **0**。

---

### 9.48 `assets.json` / `node-N/data` / `public/assets` 的同步关系（常被误解）

| 路径 | 类型 | 改了要做什么 |
|---|---|---|
| `node-N/data` | **Junction → `shared/data`** | 改 `shared/data/*.json` **立即全节点生效**，不用同步、不用重启 |
| `node-N/public/assets` | **Junction → `shared/assets`** | 同上 |
| `node-N/public/{css,i18n,icons,vendor,fonts}` | Junction → `shared/public/*` | 同上 |
| **`node-N/public/js`** | **实体副本（每节点一份）** | ⚠️ **必须逐节点同步** |
| **`node-N/server`** | **实体副本** | ⚠️ **必须同步 + 重启节点** |

**所以：**

- 加立绘/音效/改 `assets.json` → **只改 `shared/`，立刻生效**
- 改 `public/js/**` → **30 份都要改**（`deploy/sync-nodes.cjs` 或逐节点 `Copy-Item`）
- 改 `server/**` → 同步后**还要重启对应节点**

---

### 9.49 本轮（2026-11-01 夜）改动清单与待办

#### 已完成并生效

| 事项 | 位置 | 状态 |
|---|---|---|
| 雪覆伦城补 `anims` 等字段 | `shared/data/assets.json` | ✅ 全服 532/532 皮肤 `validSpine` 通过 |
| 26 套皮肤立绘 + 头像进生产目录 | `shared/assets/char/{skin,skin_avatar}/` | ✅ 269 → 295 |
| 26 套 `portrait`/`avatar` 登记 | `shared/data/assets.json` | ✅ 26/26 |
| 26 套资源站同步 | `assets.luobomiao.love` | ✅ 26/26，像素一致 |
| 51 个官方音效 | `shared/assets/audio/sfx/` | ✅ 838 引用 0 缺失 |
| `assets.js` fetch 回落改动 | `node-N/public/js/assets.js` | ✅ 已还原（30 节点哈希一致） |
| 诊断代码清理 | `node-N/public/js/render/units.js` | ✅ 已删，与 `repo-sync` 一致 |
| 5–20 人优化（`MAX_PARALLEL=4` / `PRELOAD_UNITS_MAX=8`） | `render/vfx/library.js` / `render/app.js` | ✅ 30/30 节点都在 |
| 观战席位修复 | `mm/client.js?v=20261101-1` | ✅ nginx 已重启，生效 |
| `/js/` 加 `proxy_hide_header` + `no-cache`（§9.42） | `nginx/conf/nginx.conf` | ✅ 2026-11-02 00:38 重启后生效 |
| 三个清单 `86400` → `1800`（§9.42） | 同上 | ✅ 2026-11-02 00:38 重启后生效 |

#### 2026-11-02 00:38 重启：原「已改好但未生效」两项已生效

上一版这里挂着两行「等重启」。已于 **2026-11-02 00:38** 通过
`node tools\restart-nginx.mjs --apply` 重启并验证完毕，两行**全部生效**：

| 事项 | 备份 | 验证结果 |
|---|---|---|
| `/js/` 加 `proxy_hide_header` + `no-cache`（§9.42） | `nginx.conf.bak-before-js-cachehdr-20261101-234326` | ✅ `/js/main.js?v=1`、`/js/render/units.js?v=1` 均为 `no-cache, must-revalidate`，且未与上游值叠加 |
| 三个清单 `86400` → `1800`（§9.42） | 同上 | ✅ `assets.json` / `local-assets.json` / `local-fx.json` 均为 `public, max-age=1800` |

**本次重启的过程数据（留作基线，下次重启拿来对比）：**

| 项 | 实测 |
|---|---|
| 停止方式 | `restart-nginx.mjs --apply`：`-s quit` 被拒（SYSTEM 权限）→ 强制结束 → 确认 443 释放 |
| 进程结构 | 1 master + 4 worker，全部 `SYSTEM` / Session 0，父进程断链（符合 §9.43） |
| 用户可见空窗 | **00:38:08 → 00:38:15，约 9 秒**（`access.log` 该段无任何请求） |
| 空窗内 5xx / 499 | **0 / 0** |
| 恢复后 | 00:38:16 起 `388 req/s`（约 40 名玩家自动重连），首条为 `/healthz 200` |
| `error.log` | 00:37:52 之后**无任何记录**（那两条是本次 `quit` 被拒，属预期） |
| `assets.log` | 窗口内 6795 条，**全部 200/304**，无失败 |
| 脚本自身结论 | 退出码 1、报 ✗ —— **已知必然误报，见 §9.43** |

**两条结论：**

1. **这个脚本路径必然有约 10 秒空窗**（先 `quit` 再 `start`，中间真没有 worker 在听）。
   实测 9 秒，落在手册「5–20 秒」的预期内，**不是故障**。
2. **要做到玩家无感，不能走这个脚本**，要走控制台/维护者的新旧 worker 重叠重启
   （5 个进程是正常的重叠态，5 分钟后回落到 3 个才算完）—— 见上一章
   「✅ 2026-10-29 实测：正常重启是『零中断』的」。


#### 仍未做

| 事项 | 说明 |
|---|---|
| ~~蒂比 / 多萝西的技能特效绑定~~ | **已核实：不是缺陷（2026-11-02），见 §9.50** |
| 皮肤专属技能特效 | 见 §9.46，工作量是「建流水线」级别 |

---

### 9.50 「蒂比 / 多萝西技能特效未绑定」是**误判** —— 特效绑在 mode/token 层（2026-11-02 核实）

> 这条是 §9.49「仍未做」里挂着的待办。核实后**不成立，不要再去补 `index.json`**。

#### 误判是怎么来的

只查了 `units.<干员>.skills.<技能>.effects` 一层，看到是 `[]` 就判定「未绑定」。
**但 `fx/index.json` 的特效分三层挂载，技能层为空是常态。**

#### 三层挂载（全库 541 个 unit 实测）

| 层级 | 字段 | unit 数 |
|---|---|---|
| 技能层 | `units.<k>.skills.<sk>.effects` / `.uses` | 303 |
| **仅 mode 层** | `units.<k>.modes[].attack.cast[].effects` | **57** |
| **仅 refs/token 层** | `units.<k>.refs[]`，或特效在 token 的 `skills` 上 | **173** |

**230 / 541 的干员技能层为空，但特效是有的** —— 只查一层必然大面积误判。

#### 两个干员的实际绑定位置

**蒂比 `char_4191_tippi`** —— 绑在技能 `mode` 指向的 mode 里：

| 技能 | `mode` | mode 名 | `attack.cast[].effects` |
|---|---|---|---|
| `skchr_tippi_1` | 2 | S1 | `tippi_skill_01_attack_01_start` |
| `skchr_tippi_2` | 5 | S2 | `tippi_skill_02_attack_01_start` |

（`modes` 索引核对过：`[2]=S1`、`[5]=S2`，映射正确。）

**多萝西 `char_4048_doroth`** —— 3 个技能 `mode: null`，特效在 **token** 上：
`token_10025_doroth_recttp` → `skills.sktok_doroth_1/2/3`，`effects` 齐全
（`doroth_bomb_01_activited`、`doroth_skill_01_debuff` 等），`uses` 也有完整 role/keys。

#### 顺带纠正的数字

原记录「prefab 在磁盘上，分别 13 / 2 个」**与磁盘不符**：

| | 原记录 | 实测 |
|---|---|---|
| tippi | 13 | **22** 个 `tippi_*.json` |
| doroth | 2 | **24** 个 `doroth_*.json` |

且这些 prefab **都已在 `index.json` 的 `prefabs` 表登记**（4671 条中 tippi 22 / doroth 24），
`refs` 也列了对应键。资源侧没有缺失。

#### 判据（以后查「特效有没有绑」）

**不要只看 `skills[].effects`**，按顺序查三层：

```js
const u = require('./shared/assets/local/fx/index.json').units;
const k = 'char_4191_tippi';
const v = u[k];
const skill = Object.values(v.skills || {}).some(s => (s.effects || []).length);
const mode  = (v.modes || []).some(m => ((m.attack && m.attack.cast) || []).some(c => (c.effects || []).length));
const refs  = (v.refs || []).length;
console.log({ skill, mode, refs });   // 任一为真即「有特效」
```

token 类干员（多萝西、召唤物）还要再看 token 的 `skills`。

#### 教训

**「某字段为空」不等于「功能缺失」** —— 先确认这个字段是不是唯一的承载点。
和 §7.0.1 同一条：数据已经把「未绑定」否掉了（581/905 条 `attack.hit` 为空是普遍现象），
就该换口径，而不是继续按原假设找补。

---

### 9.51 节点每 10 分钟被重启一次：`rolling-restart` 的**重启死循环**（2026-11-02 修复）

> 症状：`node-10/13/25` 反复断线，玩家看到「连接已中断」，但**节点根本没崩**。

#### 误判的起点（别再走一遍）

第一反应会去查崩溃，**但数据全部否掉了崩溃**：

| 观察 | 结论 |
|---|---|
| `logs/node-25.error-25.log` = **0 字节** | 没有栈、没有异常 |
| `logs/restart-watch.log` 全程 `ok alive=30/30` | 监控认为一切正常 |
| `pm2` 显示 `online`、`unstable restarts 0` | 进程健康 |
| `out-25.log` 每次都是**完整冷启动**（`[content]`/`[packs]`/`[listen]`） | 是「被重启」，不是「崩溃重启」 |

**重启的源头在 `logs/rolling-restart.log`**：每 10 分钟一行 `stale node-N (build) -> startOrReload`。
来源是计划任务 `SP-Rolling-Restart`（SYSTEM，每 10 分钟，跑 `deploy/rolling-restart.ps1`）。

#### 根因：拿**陈旧缓存**当多数派

`buildTag.js` 的 build 是**进程启动时算一次就缓存**的
（注释原话：*files changing on disk do not advertise a new build before restart*）。
而脚本用 `/healthz` 的 build 取众数当「多数派」：

```
26 个节点 24 小时前启动 → 缓存 db206a112ca2
磁盘这 24 小时一直在改   → 当前实算 00c10f37d21e
任何节点重启 → 用当前磁盘重算 → 得到 00c10f37d21e
00c10f37d21e ≠ db206a112ca2（陈旧多数派）→ 下一轮又判 stale → 再重启
```

**越重启越偏离多数派，越偏离越被判旧** —— 自我维持的死循环。
这个多数派永远追不上磁盘，除非把 26 个节点全部重启一遍。

#### 修法：基准改用**磁盘实算**

`rolling-restart.ps1` 不再取运行时众数，改为调用节点自己的 `computeBuildTag`
算磁盘当前值（口径与 `/healthz` 逐字节一致）。基准描述「这批文件现在是什么版本」，
与进程何时启动无关，**重启不会让节点偏离它**，循环自然终止。

#### 四个必须记住的坑（都踩过）

**① 必须传 `servedVersionDirs`**（`index.js:203` 就是这么调的）

`buildTag.js:83` 只把「本进程实际服务的」`data/versions/<slug>/` 计入指纹。
漏传会把三个版本目录**全排除**，算出一个**根本没有节点在跑**的值：

| 调用方式 | 结果 | 有节点在跑吗 |
|---|---|---|
| `computeBuildTag(root)` | `e00a8dc6b16b` | ❌ 无人使用 |
| `computeBuildTag(root, {servedVersionDirs})` | `00c10f37d21e` | ✅ 正确 |

目录名映射（实测）：`act2autochess@V2_1` → `act2autochess-v2_1`（后缀小写）；
**排除 default 版本**，因为 `servedDirs()` 取的是 `[...others.values()]`。

**② 探测脚本在 `%TEMP%` 里，必须用绝对路径**

相对路径 `./node-1/...` 会按 **TEMP** 解析 → `ERR_MODULE_NOT_FOUND`。
`import` 和 root 都要绝对路径。

**③ edit 工具会丢失 UTF-8 BOM，5.1 直接语法崩**

改完脚本后计划任务返回 `Last Result = 1`，日志一行没写；5.1 报
`Missing closing '}' ... at line 165 char:30`，而 165 行是**中文注释**。

原因：原文件有 UTF-8 BOM，编辑写入后 BOM 没了，5.1 按 GBK 解析中文注释，
引号/括号配对错乱（§2989 记过同一类坑）。**改完 .ps1 必须补 BOM 并用 5.1 复检**：

```powershell
$p = 'D:\Stronghold-Protocol\deploy\rolling-restart.ps1'
$b = [System.IO.File]::ReadAllBytes($p)
if (-not ($b[0] -eq 239 -and $b[1] -eq 187 -and $b[2] -eq 191)) {
  $t = [System.IO.File]::ReadAllText($p, [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText($p, $t, [System.Text.UTF8Encoding]::new($true))
}
```

**必须用 5.1 复检**，7.x 的 parser 会放过 5.1 报错的写法（这次就是这么漏过去的）。

**④ 单点异类：mtime 差 1 毫秒也会自成一种 build**

`buildTag.js:107` 用 `Math.floor(mtimeMs)` 参与哈希，**差 1 毫秒就是两个 build**。
`node-1` 是改动源头（保留 NTFS 亚毫秒精度 `...8237684`），其余 29 个是
`Copy-Item` 分发的（取整为 `...8240000`），于是 node-1 单独算成 `620b1032bc3c`，
重启多少次都收敛不了。

**修法：只对齐 mtime，不动内容**（已核对 4 个文件 sha256 全部未变）：

```powershell
node -e "const fs=require('fs');const s=fs.statSync('node-6/'+f);fs.utimesSync('node-1/'+f,s.atime,s.mtime)"
```

对齐后 **30 个节点磁盘 build 全部 = `00c10f37d21e`**。

#### 观察开关（上线新判据前先核对一轮）

`data\rolling-restart-observe` 存在时**只判定不重启**，把「本会重启谁」写进日志：

```
OBSERVE ONLY (no restart): would restart 6/12 -> node-1,node-4,... [all candidates: ...]
```

比「把 6 改成 0」安全：日志会明确写出 observe 状态，不会静默失效。

#### 两个开关的区别（**别搞混**）

| 标记文件 | 行为 | 日志 | 什么时候用 |
|---|---|---|---|
| `data\rolling-restart-observe` | **只判定不重启** | 每轮写 `OBSERVE ONLY …` | 刚改过判据，想先核对一轮「它会重启谁」 |
| `data\rolling-restart-disabled` | **直接 exit 0，什么都不做** | **不写任何日志** | 维护者要求「先不重启，只改代码」时 |

```powershell
# 暂停（立即生效，下一次计划任务触发就跳过）
Set-Content -Path 'D:\Stronghold-Protocol\data\rolling-restart-disabled' -Value 'paused' -Encoding UTF8

# 恢复
Remove-Item 'D:\Stronghold-Protocol\data\rolling-restart-disabled'
```

**验证暂停是否真的生效**（不要只看文件在不在）：

```powershell
$before = Get-Content 'D:\Stronghold-Protocol\logs\rolling-restart.log' -Tail 1
& powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File 'D:\Stronghold-Protocol\deploy\rolling-restart.ps1'
$after  = Get-Content 'D:\Stronghold-Protocol\logs\rolling-restart.log' -Tail 1
$before -eq $after      # True = 脚本什么都没做（连日志都没写）
```

> ⚠ **`disabled` 是「静默」的**：它不写日志。所以排查「为什么节点一直不更新」时，
> **第一件事就是看这个文件在不在** —— 否则会以为是判据坏了。

#### ★ 一个容易踩的连带效应：**分发文件会触发一波重启**（2026-11-02 实测）

`deploy\_sync-nodes.cjs --apply` 会把 `public/js`、`public/css`、`shared`、`data`
也复制过去，而这几棵树**都在 build 指纹里**（`BUILD_INPUTS`）。于是：

```
分发 87 个文件 → 磁盘 build 变成 e8bb5edb498d
             → rolling-restart 的基准（取磁盘实算）跟着变成 e8bb5edb498d
             → 所有还在跑旧 build 的空闲节点被判 stale → 开始一波 6 个/10 分钟的重启
```

**所以「只分发不重启」这个说法只对了一半**：文件确实只是躺在磁盘上，
但**滚动重启任务会自己去把它们重启**。真要「只改代码」，必须同时写 `disabled` 标记。

反过来，想**让新代码上线**时，正确的做法就是「分发 + 什么都不做」——
等它自己按空闲窗口铺开，不用手动重启任何节点。

#### 实测收敛过程（2026-11-02）

| 时刻 | 动作 | 新代码节点数 |
|---|---|---|
| 01:33 | 观察模式验证（零重启） | 3（10/13/25） |
| 01:42 | 重启 1,6,8,9,11,12 | 8 |
| 01:44 | 对齐 node-1 的 mtime | — |
| 01:52 | 重启 1,2,4,23,24,26 | **14** |
| 之后 | 按空闲窗口继续推进，**已重启的不再复现** | → 30 |

**关键验证**：01:42 重启的 6/8/9/11/12 在 01:52 轮**全部未被再判**（uptime 655s 未变）
—— 修复前它们会每轮被反复重启。

#### ★ 2026-11-02 05:5x 现场：**已暂停在 6/30**（交接必读）

维护者这轮要求「先不重启，只改代码」，但分发 87 个文件后滚动重启自己开始铺新 build。
**发现后立即暂停，当前现场如下：**

| build | 节点 | 说明 |
|---|---|---|
| `e8bb5edb498d` | 2,4,5,9,10,11（6 个） | **最新**（含本轮新功能：战场小地图、反馈板改动） |
| `ad04693cc403` | 3,6,7,18…30（16 个） | 旧 |
| `6e1eb8e6c1bf` | 12,13,14,15,16,17（6 个） | 旧 |
| `5567df934f29` | 8 | 旧 |
| `53af5aea539a` | 1 | 旧 |

已做：写入 `data\rolling-restart-disabled` 并**实测验证**脚本不再动作（日志最后一行未变）。

**恢复办法**（维护者确认窗口后）：删掉 `data\rolling-restart-disabled`，
剩下的 24 个节点会按「每 10 分钟 6 个、只挑空闲」自己铺完，约 4 轮 / 40 分钟。
**不需要手动重启任何节点**；有对局的 4 个节点（当时是 1/3/7/8）会被自动跳过，等空闲再切。

**当时的安全性证据**：30 个节点 `error.log` 全部 0 字节无近期写入；
10 个在线连接（node-1=2、node-3=3、node-6=1、node-7=2、node-8=2）未受影响；
4 个有对局的节点全部被正确跳过。

#### 排查纪律

看到「节点反复重启」**先读 `logs/rolling-restart.log`**，再看 `error.log`。
前者有明确的重启理由（`stale node-N (build)`），后者是空的 ——
**0 字节的 error.log 本身就是「不是崩溃」的证据**（§7.0.1：数据已否掉某假设就换方向）。

---

### 9.52 要不要做成「集群」？——评估结论：**不上容器，先改 build 哈希**（2026-11-02 评估）

> 起因：§9.51 修完死循环后，维护者问「做成集群是不是更方便一些」。
> 这里记下评估过程，免得以后重复讨论。

#### 先把「集群」拆成两个独立问题

| 问题 | 现状 | 判断 |
|---|---|---|
| 为什么是 30 个**进程**？ | 机器 16 核 32 线程，Node 单线程，要并行只能 N 进程 | ✅ **合理，保留** |
| 为什么是 30 份**代码副本**？ | `public/js` 4.2 MB + `server` 6.4 MB，×30 ≈ 320 MB | ⚠️ **痛点在这** |

本机实测：AMD Ryzen 9 9950X（16 物理核 / 32 逻辑核）、61.6 GB 内存、
单节点目录仅约 70 MB（大头 `data`/`assets` 已 junction 到 `shared/`，1.67 GB）。

**所以 30 份副本不是为了省磁盘** —— 10.6 MB 的代码复制 30 份毫无意义。

#### 集群**能**解决的

1. **单一制品天然消除 build tag 漂移**：同一镜像内所有文件 mtime 一致，
   30 个副本算出的 tag 必然相同。§9.51 那个死循环的**土壤**会结构性消失，
   而不是靠打补丁（多数派 / 观察开关）。
2. **滚动发布是内置的**：不用自己写 `rolling-restart.ps1`，也不用维护它的判据。
3. **健康检查与自愈内置**。

#### 集群**反而更麻烦**的

1. **junction 体系和容器直接冲突**：`node-N/data`、`public/assets`、
   `public/{css,i18n,icons,vendor,fonts}` 都是 junction → `shared/`（§9.48）。
   容器里得改成 volume 挂载，还要重新考虑并发写。这是**推倒重来**，不是升级。
2. **单机调度价值为零**：30 个进程已经吃满 32 线程，没有第二台机器可调度。
3. **K8s 自己就是个要人养的系统**。

#### 关键发现：那 30 份副本**不是纯粹的负担**

`public/js` 是静态文件，由 nginx / 节点直接从磁盘读。**如果改成 junction**，
改完文件的瞬间 30 个节点**全部**换新代码 —— 失去控制节奏的能力。

现在 30 份副本实际扮演**逐节点版本快照**：

- 能按「空闲 + 无对局」逐个更新，玩家感知降到最低（这正是 §9.51 的收敛过程）
- 出问题能单节点回退

**这是 `rolling-restart` 能存在的前提。** 做成单副本会顺手丢掉它 ——
集群的「不可变镜像 + 滚动更新」能更严格地重建这个能力，但代价是整套容器化。

#### 结论与优先级

| 方案 | 收益 | 代价 | 建议 |
|---|---|---|---|
| ① §9.51 已做（基准改磁盘实算） | 死循环已破 | 0 | ✅ 已完成 |
| ② **`buildTag` 不用 mtime，改用内容哈希** | 根治「1 毫秒差 = 两个 build」 | 改 `buildTag.js` + 同步 30 份 + 重启 | ⭐ **下一步该做这个** |
| ③ 上容器集群 | 结构性消除漂移、发布自动化 | 重构 junction 体系、运维成本 | ❌ 现在不值得 |

**② 才是真正的根因修复**：`buildTag.js:107` 用 `Math.floor(mtimeMs)` 参与哈希，
同一份内容只要复制方式不同（`Copy-Item` 会把亚毫秒取整）就会算出不同 build ——
§9.51 的 node-1 单点死循环就是这么来的。改成内容哈希（或 `size + sha1`）后，
**内容相同就必然同 build**，与复制方式、时间戳精度全部无关。

**什么时候才真该上集群**：需要跨机器扩容、需要零停机发布、需要多环境隔离
（测试/生产）。当前是单机 61.6 GB / 32 线程，这三个需求都还不存在。

#### 纪律

评估这类「要不要换架构」的问题，**先量清楚痛点是哪一层**：
这次痛点是「30 份副本 + mtime 参与哈希」，不是「没有编排系统」。
换架构能顺手盖住症状，但②那样的小改动能直接消掉病因，代价低两个数量级。

---

### 9.8 提交前最终检查

```powershell
cd D:\Stronghold-Protocol\repo-sync
git rev-list --left-right --count origin/custom/production...HEAD   # 必须是 0  0
node patcher/check-coverage.mjs                                     # 未进补丁: 0
git status --short                                                  # 无意外文件
```

推送后必须**重新 fetch**，否则本地跟踪引用会过期：

```powershell
$tok = (Get-Content D:\Stronghold-Protocol\.secrets\github-token.txt -Raw).Trim()
$url = "https://x-access-token:$tok@ghfast.top/https://github.com/SatsumaUton/Stronghold-Protocol.git"
git push   $url refs/heads/custom/production:refs/heads/custom/production --force
git fetch  $url refs/heads/custom/production:refs/remotes/origin/custom/production --force
git rev-list --left-right --count origin/custom/production...HEAD   # 再确认一次 0  0
```

#### 仓库地址已改（2026-11-02）

原 `Jackcharled/Stronghold-Protocol` → **`SatsumaUton/Stronghold-Protocol`**。旧地址会重定向，
推送时会打一行 `remote: This repository moved. Please use the new location:`。`repo-sync` 的
`origin` 已更新到新地址，**文档和脚本里新写的地址一律用 `SatsumaUton`**。

#### ⚠ `ghfast.top` 推送会误报 `fetch first`——改直连（2026-11-02 实测）

**症状**：明明可以快进，经代理推送却一直失败：

```
 ! [rejected]          HEAD -> custom/production (fetch first)
error: failed to push some refs
hint: Updates were rejected because the remote contains work that you do
hint: not have locally. ...
```

**先确认是不是真的落后**（不依赖本地过期引用）：

```powershell
git -c http.version=HTTP/1.1 ls-remote $url refs/heads/custom/production   # 远程真实 SHA
git rev-parse HEAD                                                        # 本地 SHA
git merge-base --is-ancestor <远程SHA> HEAD; echo $LASTEXITCODE            # 0 = 可快进
```

若 `merge-base` 返回 `0`（远程确实是本地 HEAD 的祖先），**这就是代理的问题，不是冲突**。
换成**直连**再推一次即可：

```powershell
$urlDirect = "https://x-access-token:$tok@github.com/SatsumaUton/Stronghold-Protocol.git"
git -c http.version=HTTP/1.1 -c credential.helper= push $urlDirect HEAD:custom/production
```

2026-11-02 实测：经 `ghfast.top` 连拒两次，改直连一次成功（`17562391..2230cebb`）。
**fetch 用代理没问题，只有 push 受影响。** 不要在没确认祖先关系前就 `--force` 覆盖远程。

##### 补充实测（2026-11-02 02:03）：真正的原因常常是**本地跟踪 ref 残留**，不是代理

同一晚再推时，报错换了形状：

```
! [remote rejected] custom/production -> custom/production
  (cannot lock ref 'refs/heads/custom/production':
   is at b8728e11... but expected 67fbde34...)
```

`b8728e11` 是远端**真实**值，`67fbde34` 是它的**父提交** —— git 拿着一个过期的期望值去锁 ref。

关键判据：**`ls-remote` 读到的值是对的，但 push 用的不是它**。

```powershell
git ls-remote --heads $url custom/production        # 远端真实值（正确）
git rev-parse origin/custom/production              # 本地跟踪 ref
git log --oneline -1 <期望值>                        # 期望值是不是远端真实值的祖先？
```

这次 `ls-remote` 和 `origin/custom/production` **都显示 `b8728e11`**，但 push 仍报
`expected 67fbde34` —— 说明是 git 内部缓存的陈旧信息，**改 `remote.origin.fetch`
refspec、加 `--force-with-lease=<ref>:<正确SHA>` 都没用**（后者会报 `stale info`）。

**有效解法：删掉跟踪 ref，让 git 重新协商**：

```powershell
git update-ref -d refs/remotes/origin/custom/production
git push $url refs/heads/custom/production:refs/heads/custom/production   # 成功
git fetch $url refs/heads/custom/production:refs/remotes/origin/custom/production --force  # 重建
```

**另：本机直连 `github.com` 不可用**。2026-11-02 02:03 实测
`ls-remote https://github.com/...` → `Failed to connect to github.com:443 after 21103 ms`。
所以**拉取/推送**只能走代理。

> ⚠ 2026-11-02 05:1x 复测：**`api.github.com` 是通的**
> （`Invoke-WebRequest https://api.github.com/rate_limit` → HTTP 200）。
> 只有 `github.com:443` 直连不通，API 域名不受影响 —— 下面那条 API 解法就靠它，
> 别因为「直连不通」这句话放弃这条路。

##### ★ 真正管用的解法：**用 GitHub API 直接改 ref**（2026-11-02 05:1x 实测）

先说结论：**`.git` 后缀和本地跟踪 ref 都不是原因，别在这上面浪费时间。**
下面是一轮完整的实测记录，四条否定 + 一条肯定：

| 实验 | 结果 |
|---|---|
| `git ls-remote`（带 `.git`） | `f4fb4e8f` ✅ 正确 |
| `git ls-remote`（**不带** `.git`） | `f4fb4e8f` ✅ **同样正确** → 「URL 缓存」说被推翻 |
| `git update-ref -d` 删掉本地跟踪 ref 再推 | ❌ 仍报 `expected b1ba57aa` |
| `--force` / `--force-with-lease=<ref>:<正确SHA>` | ❌ 前者同样报错，后者报 `stale info` |
| `git push origin --delete <分支>` | ❌ 报 `reference already exists`（删除请求被代理当成创建） |
| **推到全新分支名** `tmp-verify-1102` | ✅ **成功** → 代码、提交、令牌都没问题 |
| **`PATCH /repos/{owner}/{repo}/git/refs/heads/<branch>`** | ✅ **成功**，远端立刻变成目标 SHA |

三个关键判据：
1. `ls-remote` 读到的是**对的**，但 push 报的 `expected` 是**旧值** —— 说明错的是
   push 那条链路上的状态，不是仓库。
2. `expected` 的值**不是父提交**（那次真实 `f4fb4e8f`，期望却是 `b1ba57aa`，
   差了 2 次推送 / 6 代），所以以前记的「永远是父提交」也不准。
3. 新分支名能推、旧分支名推不动 —— 卡的是**「目标分支名」这层状态**，
   跟 URL 形态无关。（`ghfast.top` 是会话代理，它对已推送过的 ref 名留了旧 `old_oid`。）

**解法 A（推荐，最省事）：用 API 改 ref**

```powershell
$tok = (Get-Content '<部署根>\.secrets\github-token.txt' -Raw).Trim()
$sha = (git rev-parse HEAD).Trim()
$h = @{ Authorization = "Bearer $tok"; Accept = 'application/vnd.github+json'
        'X-GitHub-Api-Version' = '2022-11-28' }
Invoke-RestMethod -Method Patch `
  -Uri 'https://api.github.com/repos/SatsumaUton/Stronghold-Protocol/git/refs/heads/custom/production' `
  -Headers $h -Body (@{ sha = $sha; force = $false } | ConvertTo-Json) -ContentType 'application/json'
```

之后把本地跟踪 ref 拉正、确认差距：

```powershell
git fetch origin custom/production --force
git rev-list --left-right --count origin/custom/production...HEAD   # 必须是 0 0
```

**解法 B（兜底）：换个分支名走 PR**
推到 `tmp-verify-<日期>` 一定能成（实测），然后在 GitHub 上开 PR 合进
`custom/production`。**注意**：本仓 `custom/production` 是长期分支，PR 合并要确认
是快进或普通合并，不要制造假合并（见 `patcher/REPO-SYNC.md` 硬规则 12）。

**临时分支记得删**（API DELETE 同一个 ref 路径，或 `git push origin --delete` 成功后确认）。

##### ★★ 补一条规律（2026-11-02 05:4x 再实测）：`expected` 是**冻结**的旧值，不会随推送更新

上一节把原因归到「代理对已推送过的分支名留了旧 `old_oid`」，方向对，但还差一层：
那个 `old_oid` **到底会不会更新**。连着推三次之后，答案很清楚了：**不会，它是冻结的。**

完整时序（同一个会话内，远端依次是）：

```
起点                     远端 bfa9c499   （上一轮用 API PATCH 推上去的）
第 1 次 push（3 条提交） → ✅ 成功       远端变成 bcb98feb
第 2 次 push（1 条提交） → ❌ is at bcb98feb  but expected bfa9c499
第 3 次 push（1 条提交） → ❌ is at f4eeb269  but expected bfa9c499   ← 还是 bfa9c499
```

关键在第 3 次：远端已经走了两格（`bcb98feb` → `f4eeb269`），`expected` **仍然是
`bfa9c499`** —— 它一次都没跟着更新。

> ⚠ **别被第 2 次误导**：那一次 `expected` 看起来「正好是上一次推送前的值」，
> 很容易得出「落后一次」的结论。第 3 次就推翻了 —— 它只是**一直停在**
> 上次刷新时的那个值上。第一次成功纯属巧合：当时远端真实值恰好等于这个冻结值。

**所以正确的模型是**：代理把某个 ref 的 `old_oid` 缓存住之后就不再刷新，
只有**换成它没见过的分支名**或**绕开代理**才会重新协商。

于是有两个可以直接用的判据：

| 报错里的字段 | 可信吗 | 含义 |
|---|---|---|
| `is at <X>` | ✅ 可信 | 远端**真实**当前值 |
| `expected <Y>` | ❌ 不可信 | 代理**冻结**的旧值，可能落后任意多次 |

**所以：不要在这上面调 `--force` / `--force-with-lease` / 删跟踪 ref，全是白费。**
（`expected` 根本不受本地控制。）连续推多条时的标准姿势是——

```powershell
git push origin custom/production        # 第 1 次：远端真实值 == 冻结值时能成
# 之后一律改用 API PATCH（见上面「解法 A」），别再浪费时间去试 git push
```

> **token 路径易错**：GitHub PAT 在 `.secrets/github-token.txt`（93 字节），
> **不在** `.secrets/secrets.json` 里 —— 后者只有 `db*` / `mail*` 字段。
> 用 `Authorization: token <pat>` 或 `Bearer <pat>` 都行（本轮两种都试过，均可用）。

PATCH 成功后**必须 `git fetch`**，否则本地 `origin/custom/production` 还是旧的，
`git rev-list --left-right --count` 会显示 `0 1` 让你误以为没推上去：

```powershell
git fetch origin custom/production        # 输出 bcb98feb..f4eeb269 才是对的
git rev-list --left-right --count origin/custom/production...HEAD   # 0  0
```

#### ✅ 推送失败的正确姿势：记待办，别连着重试（2026-11-02 维护者定）

**一次推送不上去，就记进部署根目录的 `PENDING-PUSH.md`，攒着一起推。不要连着试。**

理由：上面那套分析说明 `expected` 是代理冻结的值，**重试不会让它刷新** ——
连试 5 次和试 1 次的结果一样，只是白等。等一段时间（或代理缓存自然过期）再推一次就过了。

`PENDING-PUSH.md` 的格式（部署根目录，**不在仓库里**）：

```markdown
# 待推送到 GitHub 的提交

状态：**N 条待推送**

## 待推送
| 提交 | 说明 |
|---|---|
| `0ac14eef` | 一句话说明 |

本地 `0ac14eef`，远端已知 `5bd898a7` —— 快进 N 条，无分叉。

## 已推送成功的（不用重推）
| 提交 | 说明 |
```

**做完一批活再推**，走这三步：

```powershell
cd D:\Stronghold-Protocol\repo-sync
git rev-list --left-right --count origin/custom/production...HEAD   # 右列 = 待推条数
git push origin HEAD:custom/production                              # 一次推完
git fetch origin custom/production                                  # 成功后核对，必须 0  0
```

推成功后**删掉 `PENDING-PUSH.md`**（它是一次性的，不是长期账本）。

> ⚠ 别换镜像：`gh-proxy.com` / `ghproxy.net` **不带凭据**，只会报
> `No anonymous write access` / `Invalid username or token`。
> 直连 `github.com` 在这个网络下通常 `Connection timed out`，也不用反复试。

**这条同样适用于节点重启**：待重启的节点记在 `PENDING-RESTART.md`，
等空闲了集中做，不要为了一台节点反复轮询。

#### 本地备份文件不入库

`.gitignore` 已加 `*.bak` 和 `*.bak-*`。改文件时随手留在仓库里的
`xxx.js.bak-before-<时间戳>` 不会再出现在 `git status` 里。


### 9.x 皮肤登记的地板（2026-11-07 事故之后新增）

**事故**：一次 `data/assets.json` 的重写（回滚 + 重新生成时顺序写回）把已登记的 296 套皮肤全部冲掉，界面回退成「只有默认」，
而且**没有任何测试会红** —— 因为皮肤是可选数据，测试当时只校验「引用的文件存在」。

**现在的防线**（两道，都在仓库里）：

| 文件 | 作用 |
|---|---|
| `data/assets.skins-floor.json` | 记录地板：`{ owners, entries }`（当前 194 / 299） |
| `test/assets-skins.test.js` | 断言 `chars[*].skins` 的干员数与条目数**不得低于地板**；并逐条校验 `name / portrait / avatar`（有 `spine` 时三段齐全） |
| `tools/skins-floor.mjs` | 查看/抬高地板：`node tools/skins-floor.mjs` 打印现状，`--update` 抬到当前规模（**只升不降**） |

**什么时候会红**：任何把 `chars[*].skins` 清空、删条目、或让某条缺 `name/portrait/avatar` 的改动，都会让
`node --test test/assets-skins.test.js` 失败 —— 这正是上次事故缺失的那道闸。

**规则**：
1. 加皮肤 → 跑 `node tools/skins-floor.mjs --update` 把地板抬高，和皮肤一起提交；
2. 地板**严禁调低**；确需调低（例如官方撤掉某套时装）必须在提交信息里写明原因和范围；
3. 这个测试属于默认套件，`npm run ci` 会跑到，不需要额外配置。

**教训**：`data/assets.json` 是**生成物 + 手工登记混合**的文件（皮肤靠外观插件 overlay 或手工登记，不由 build-data 产生）。
改写它时必须**读进来改、不要重新构造对象**；任何「整体重写」都要先跑 `test/assets-skins.test.js`。
## 十、安全与红线

1. `.secrets/`、`matchmaker/public/admin.html` 不上传 GitHub（`admin.html` 已被上游 `.gitignore` 排除）；
2. 代码与文档不写明文密码、不写明文 GitHub PAT；
3. 管理后台必须走邮箱二次验证，不要绕过；
4. 审计日志只追加不修改；
5. 重启节点前先确认 `matches = 0`，避免影响对局；
6. 改 `lobby.js` 前先备份（历史上批量删除曾误伤 5 处）；
7. **仓库是公开的**：提交前确认没有本机绝对路径、Windows 用户名、真实凭据；
8. 发现凭据曾进入过 Git 历史时，先撤销该凭据再谈清理历史（重写历史会改变 commit 哈希）。

---

### 9.51 上游 0.4.1 同步（2026-12-01）

**结论：合并完成，新增测试失败 0 个。** 生产 `merge-040` 基线 2379 通过 / 159 失败；合并后 **2464 / 156**（失败更少，通过多 85 个）。

#### 关键前提：本服 0.4.0 与上游 0.4.0 树内容完全相同，但提交链不同

`git diff 6d2aee231 a610f6335` = **0 个文件差异**，可两个提交的父提交不一样（`4b9a64be5` vs `b926eef03`），
所以 `git merge-base --is-ancestor a610f6335 HEAD` 返回假。直接合 0.4.1 会产生 **722 个伪冲突**。

**做法**：先 `git merge -X ours a610f6335` 做一次「历史对齐」（冲突 430 → 1，本服改动零丢失），
再合 `upstream/master`，冲突降到 **84 个**再逐个处理。

#### 合并后修掉的真实回归（都是「上游改了、合并取 ours 丢了」）

| 文件 | 症状 |
|---|---|
| `server/match/match/settle.js` | 上游把 import 换成 `{ PHASE }`，本服代码仍调 `layerGainRoom()` → **每回合结算抛 ReferenceError 被吞、对局卡在 SETTLE 不推进**（bosshp / playtest6 等 4 个文件全红） |
| `server/match/Match.js` | 上游新增 `peek.js`（同盟盟约速查）但混入列表漏了 `MatchPeek` → `_flushPeek` 未定义，**所有对局开局报错** |
| `server/match/match/platform.js` | 丢了上游的 `_peekForget(playerId)`（速查订阅不跨连接） |
| `server/match/bondsMeta.js` | 上游新增的「无装备提前 return」在盟约投影追加**之前** → 投影对无装备干员全失效（9 条投影测试全红） |
| `server/match/bondsMeta.js` | `membership` 里上游删了 `goldenOnBoard` 声明但 return 仍在引用 |
| `server/match/bondsMeta.js` + `player/round.js` | `bondsWithGains` 第 3 参：上游传 GameData（查 noStack）、本服传 layerCapOff 布尔 → 现按 `typeof` 分流 |
| `server/match/player/acquire.js` | 守卫从 `bondChoice?.picked === null` 改成上游的 `bondChoiceOpen?.()` |
| `server/match/player/views.js` | shop 视图缺 `refreshSeq` / `specialRefresh` / `specialRefreshArmed`；`canReady` 从 `tempEmpty` 改成 `!tempBlocksReady` |
| `server/match/match/intents.js` | 缺 `bossLayerGainsEnabled`（规程 boss 回合也保留叠层） |
| `server/match/match/watch.js` | 上游 0.4.1 **放开了「另一组 boss 战场不给看」**；本服的「隐藏观战」保留 |
| `public/js/battle/observe.js` | 整份采用上游版（新增 `liveWatch` 设置「作战中查看队友」，默认关） |
| `server/lobby.js` | `this.seats` 被赋值两次：上游 `new Array(MAX_SEATS)` 覆盖了本服按容量分配的数组 → **8–20 人房只能坐 4 个人** |
| `public/js/ui/settings.js` / `uiTheme.js` | 合并把两个文件都写坏了（重复声明 / 丢上游 `importedDocBlobs`），前者取 HEAD、后者整份采用上游 |
| `public/js/main.js` | 用了 `acceptedSpectatorSeats` 没导入 |
| `public/js/ui/matchChrome.js`「离开房间」 | 本服新按钮缺四语翻译（已补 en/ja/ko/zh-TW） |

#### 补丁体系同步

| 项 | 处理 |
|---|---|
| `patcher/orig/` | 换成 **0.4.1 官方原版**（lobby.js `FA695575…`、config.js `534AC3C0…`），否则 `restore.mjs` 会把 0.4.0 的文件盖到 0.4.1 上 |
| `patcher/features/*/files/` | **未重新生成**：`snapshot-features.mjs` 会一次改 1557 个文件、把补丁文件从 1235 删到 1214（破坏性），已回滚。目前 `check-coverage` 的 membership 通过（未进补丁 0），但**快照内容仍是 0.4.0 的**；下次上游升级前必须按 feature 逐个重快照 |
| `check-features.mjs` | 「只配过一个版本时用它」规则过时（代码已改成 `strip(map[keys[0]])`），生产上本来就红，已更新；现在 24/24 全通过 |
| 深潜分仓 | `check-repo-split` 干净；深潜 `echo*.js` 是 gitignored，**部署时必须单独拷到每个节点** |

#### 发布门槛（本次全部通过）

```bash
git merge-base --is-ancestor upstream/master HEAD   # 0（已包含上游）
node patcher/check-coverage.mjs                     # 未进补丁: 0
node patcher/check-features.mjs                     # 24/24
node patcher/check-repo-split.mjs                   # 公开仓库干净
node tools/i18n.mjs check --all --strict            # 四语 3487/3487 = 100%
node --test test/docs-consistency.test.js test/docs-paths.test.js   # 32/32
```

### 9.54 0.4.1 正式上线（2026-12-01 23:52）

维护者确认「断点续玩生效就可以操作」，当晚完成升级。

#### 上线前的验证（维护者要求的条件）

| 项 | 结果 |
|---|---|
| `test/persist`（19 个文件） | **119 通过 / 0 失败** |
| 深潜 + 持久化联合 | **683 通过 / 0 失败** |
| 连续重启核心 4 个文件 | **35 通过 / 0 失败** |
| 实机启动（真 Redis） | `[persist] checkpoints on (every 10 s)`、`persist=True store=True` |

#### 执行顺序（data 与代码必须一起切）

`data/` 是所有节点共用的 junction，所以**无法滚动升级** —— 一改 data，30 台的旧代码立刻读新数据。做法：

1. 备份 `shared/data`（126 文件 / 148 MB）→ `backups/pre-deploy-041-<ts>/data`
2. 镜像 repo-sync(merge-041) 的代码到 node-1（`public/shared/server/plugins/packs/schemas`，
   遇到 junction 就写穿 → CSS/i18n/assets 一次写入全节点生效）：**328 个文件**
3. `sync-nodes.cjs --apply --skip-drift` 分发到 node-2…30：**8671 个文件**，复检 0 处差异
   （`--skip-drift` 的理由：data 还没切，属于计划内）
4. 切换 14 个 data 文件（2 新增 / 12 变更），**排除** `assets.json`、`create-room.json`、`*.bak`
5. 重启全部 30 个节点，逐个等 `app === '0.4.1'`：**30/30 成功**

#### 上线后的实测（node-1 的 pm2 日志）

```
23:52:19 [http] limits: rooms 1000 (3/network), matches 24/network, sockets 2000 (256/network)
23:52:19 [persist] saved lobby read: 1 room(s), 2 session(s) in 0.0 s
23:52:19 [persist] room RZYN restored by fallback
23:52:19 [persist] restored 2 session(s) (0 expired), 1 room(s), 1 match(es)
23:52:19 [persist] checkpoints on (every 10 s)
```

**断点续玩在 0.4.1 上真实生效**（重启读回了会话、房间与对局）。30 节点版本一致 `0.4.1 x30`，
新皮肤 `char_1047_halo2_striker_4`、`game.css`、`data/assets.json`、`data/card-roster.json` 全部 HTTP 200。

#### 排查记录（避免下次误判）

- `node-1/…` 那份 `logs/node-1.out-1.log` 自 11-25 后就没写了；**当前进程写的是 pm2 的
  `logs/node-1.out-0.log`**（后缀会随重启递增）。查日志要用 `pm2 describe node-1` 里的
  `pm_out_log_path`，不要看旧后缀的文件。
- `/mm/admin.html` 返回 **404 是设计如此**：`matchmaker/server.js` 的 `account.adminGate(req)`
  没过就故意回 404 隐藏后台，不是坏链。
### 9.55 升级上游时最容易踩的坑（2026-12-01/02 0.4.1 实战总结）

这一节是按**事故现象**编排的排查手册：下次升级（比如 0.4.2）出问题时，先在这里找症状。

#### 0. 升级后必须按顺序跑这 7 条

```powershell
cd D:\Stronghold-Protocol\repo-sync
node patcher/check-coverage.mjs            # 未进补丁: 0      —— 文件是否都进了补丁
node patcher/check-features.mjs            # 24/24            —— 本服功能的关键代码还在不在
node patcher/check-repo-split.mjs          # 公开仓库干净      —— 深潜文件没进公开仓库
node tools/check-imports.mjs               # 只有 nodeData.js 那 3 条既有违规
node tools/check-named-imports.mjs         # 0 处             —— 具名导入必须真实存在
node tools/check-vendor-singleton.mjs --strict   # 每个 vendor 只有一套
node tools/audit-css-gaps.mjs --strict     # 0 个文件缺上游 class
node tools/i18n.mjs check --all --strict   # 四语 100%
node --test test/docs-consistency.test.js test/docs-paths.test.js
```

前 4 条是原有的；**后 4 条是 0.4.1 升级事故之后新加的**（对应下面 §2/§3/§4 的坑）。
一次跑完用 `npm run check:upstream`（前三条串起来）。

---

#### 1. 「历史对不齐」→ 700 多个伪冲突

**现象**：`git merge upstream/master` 报几百个冲突，可两边内容明明一样。

**根因**：本服的 0.4.0 与上游的 0.4.0 **树内容完全相同**（`git diff` = 0 个文件），
但两个提交的父提交不同（`4b9a64be5` vs `b926eef03`）。git 因此认为历史无关。

**修法**：先做一次「历史对齐」，再合新版本。

```powershell
git merge --no-commit --no-ff -X ours <上游当前版本对应的提交>
git commit -m "历史对齐：合并上游 <版本>（内容与本服相同，冲突一律取本服）"
git merge upstream/master          # 冲突从 722 降到 84
```

验证对齐成功：`git merge-base --is-ancestor upstream/master HEAD` 返回 0。

---

#### 2. 客户端成片 `ReferenceError: xxx is not defined`

**现象**（0.4.1 实录）：

```
pluginTag.js:150  ReferenceError: useEffect is not defined
lobby.js:1672     ReferenceError: lobbyPreview is not defined
```

**根因**：冲突解决后文件变成「**函数体是上游的，函数签名 / `const` 声明 / `import` 是本服的**」。
表现为三类，都必须补回来（**只加不删**）：

| 类型 | 例子 | 补什么 |
|---|---|---|
| 缺 import | `useEffect`、`lobbyPreview`、`alertDialog` | 从上游同文件/同模块的 import 行搬 |
| 缺声明 | `const [bondsOpen, setBondsOpen] = useState(false)`、`const officialProto = …` | 从上游同名函数体开头搬 |
| 缺函数参数 | `CardPicker` 少了 `others/byChar/pending/rosterState/roomVersion` | 用上游的签名，本服额外参数保留 |

**发现方法**（这是关键，靠肉眼找不完）：

```powershell
npx eslint public/js --config test/ui/eslint-no-undef.config.mjs -f json
```

**防回归**：`test/ui/client-undefined-symbols.test.js` 把这条做成测试（出现一个就红）。
已验证它真会拦：临时撤掉一个导入即报 `ui/bondStrip.js:356 tc is not defined`。

> ⚠ 单元测试**抓不到**这类问题：它们只测纯逻辑，不加载这些 UI 模块。

---

#### 3. `TypeError: Cannot read properties of undefined (reading '__H')`

**现象**：任何用 `useState`/`useEffect` 的组件一渲染就崩，堆栈里能看到
`hooks.module.js`（**没有 `.v2`**）。

**根因**：本仓 vendor 有两套文件名（`preact.module.js` / `preact.module.v2.js`，
`.v2` 是当年为绕开浏览器缓存改的名，应用入口用 `.v2`）。合并进来的上游文件按上游写法
导入 `hooks.module.js` → 页面里两份 hooks，各有各的 `currentComponent`。

**修法**：把导入统一成 `.v2`，然后 `node tools/check-vendor-singleton.mjs --strict` 必须通过。

```powershell
# 找出来
Get-ChildItem public/js -Recurse -Filter *.js |
  Select-String "vendor/(hooks|preact|htm)\.module\.js'"
```

0.4.1 时一共 9 个文件中招：`deckScroll / diyDeck / protocolDb / themeScreen /
readyCards / regulationBoot / regulationLobby / settingsBrowser / shop/ShopCanvas`。

---

#### 4. 按钮「没有样式」但不报错

**现象**：规程大厅的按钮变成白板、潜能徽章不见了、方形头像没有边框。

**根因**：样式文件里**整块新规则没进来**（它们追加在文件末尾，冲突解决取了本服那份）。
0.4.1 时 `lobby.css` 有 75 处 `reg-*`，本服只有 21 处 —— 开关、两块牌子、
「请选择模拟难度」整屏全缺。

**发现方法**：

```powershell
node tools/audit-css-gaps.mjs        # 列出每个 CSS 缺的上游 class
```

**修法**：**三方合并，不要覆盖**（覆盖会丢掉本服自有的样式，比如深渊回响的 275 处 `echo*`）：

```powershell
git show <上次升级的官方提交>:<file> > base.css
git show upstream/master:<file>       > theirs.css
git merge-file -p --diff3 ours.css base.css theirs.css > merged.css
```

冲突的处理原则：

| 冲突形态 | 取谁 |
|---|---|
| 上游**整块重写**了这个组件（卡片、大厅入口、背景） | **取上游**（两边都留会括号不平衡） |
| 本服在旧规则上**加了东西**（新增变量、新增选择器） | **两边都留**（本服在前、上游在后） |

合并后必须自检花括号平衡（`{` 数 == `}` 数）——0.4.1 时 `loadout.css` 就因为
「两边都留」而不平衡，那里其实该取上游。

---

#### 5. 本服的入口/功能被上游改版挤掉

**现象**：深渊回响的按钮在大厅里不见了（0.4.1 实录）。

**根因**：上游把规程大厅改成了 `RegulationEntries`（个人模拟 | 联合模拟 两块牌子），
而本服的功能卡片在**经典入口列表** `MODE_CARDS` 里，`official ? … : …` 分支根本不渲染它。

**修法**：在新分支里**补渲染**，别去改上游那两块牌子。

```js
${official ? html`<${RegulationEntries} … />
  ${echoCard ? html`<section class="hub-entries hub-entries--echo">
    <${HubEntry} card=${echoCard} onOpen=${openMode} />
  </section>` : null}` : html`<section class="hub-entries">…`}
```

**升级后人工过一遍的清单**（自动化查不到）：大厅（规程/盟约两个版本各看一次）、
房间准备、对局内（盟约栏、商店、队伍面板）、结算、设置、主题、深潜大厅。

---

#### 6. 数据与代码必须同时切换（`data/` 是全节点共用的 junction）

**现象**：`data/` 一改，30 个节点的**旧代码立刻读新数据**——没法滚动升级。

**0.4.1 用的顺序**（已验证）：

```
1. 备份 shared/data  → backups/pre-deploy-<版本>-<时间>/data
2. repo-sync 的代码镜像到 node-1（public/shared/server/plugins/packs/schemas）
   · 遇到 node-1 的 junction（public/css、i18n、assets、vendor、fonts、data）就写穿
     → 一次写入全节点生效
3. check-node1-drift.mjs 通过 → sync-nodes.cjs --apply（data 还没切时可加 --skip-drift）
4. 切换 data 文件（**排除** assets.json / create-room.json / *.bak，那是本机自有状态）
5. 重启全部节点，逐个等 app 版本号对上
```

**切换 data 前**先确认差异清单：只要 6 个新增 + 12 个变更就够，不要整个目录覆盖
（`assets.json` 是生产生成的 4.5 MB 清单，覆盖回去等于把玩家皮肤清单清空）。

---

#### 7. 补丁体系的两件事（每次升级都要做）

| 项 | 做什么 | 漏了会怎样 |
|---|---|---|
| `patcher/orig/` | 换成**新版本的官方原版**（`git show upstream/master:<file>`） | `restore.mjs` 会把旧版文件盖到新版上 |
| `patcher/features/*/files/` | **没有**自动重快照的可靠办法；`snapshot-features.mjs` 会一次改 1500+ 文件、删掉 20 多个补丁文件，**破坏性**，别盲跑 | 下次升级用旧快照，把本服改动回退成旧版本的样子 |

`check-coverage.mjs` 只查「文件是否被某个 feature 声明」，**不查快照内容是否过期**。
快照过期只能在下次升级时暴露，所以每次升级都要**记住这一点**。

> 0.4.1 这次 `patcher/features/*/files/` 的快照仍是 0.4.0 的，已记在 §9.51。

---

#### 8. 文档与翻译也要跟上

- `docs/*.md`：本服那份如果**是上游的严格子集**（自己独有的行数 = 0），直接采用上游版本。
  判断方法：`Compare-Object` 两边，只看「本服独有」是不是 0。
- `public/i18n/*.json`：四语按「**本服优先、缺的补上游**」做并集：
  `{ ...upstream, ...ours }`。0.4.1 每语补进 187–198 条。
- 本服新按钮要记得补翻译（0.4.1 漏了「离开房间」）。

---

#### 9. 推送与日志的两个坑

| 坑 | 现象 | 处理 |
|---|---|---|
| `ghfast.top` 镜像的 ref 缓存 | `git push` 报 `cannot lock ref 'refs/heads/X': is at A but expected B`，**`--force` 也不行** | 用 GitHub API 直接改 ref：`PATCH /repos/<owner>/<repo>/git/refs/heads/<branch>`，body `{sha, force:true}`，token 在 `.secrets/github-token.txt`。⚠ 该 commit **必须先 push 成功**，否则 API 报 422 `Object does not exist` |
| 日志文件「不更新了」 | `logs/node-1.out-1.log` 的最后一行是很久以前 | pm2 的 out 日志**后缀会随重启递增**（`out-0`、`out-1`…）。要查当前进程的日志：`pm2 describe node-1` 里的 `pm_out_log_path` |

另外：`/mm/admin.html` 返回 **404 是设计如此** —— `matchmaker/server.js` 的
`account.adminGate(req)` 没过就故意回 404 隐藏后台，不是坏链。

---

#### 10. 升级后的验收（这次实际做的）

```
30 节点 /healthz：app 字段全部等于新版本号，offline 0
node-1 的 pm2 日志： [persist] checkpoints on (every 10 s)
                     [persist] restored N session(s) … —— 断点续玩在重启后真的生效
资源：/assets/char/skin/<新皮肤>.png、/data/assets.json、/data/<新数据>.json 全部 200
后台：/api/status → 30 节点、error 为空
```

#### 附：vendor 的 `.v2` 文件必须是「薄转出口」（2026-12-02）

`.v2` 这个后缀是当年为绕开浏览器缓存加的，应用模块一直 import `.v2`；而上游 0.4.1 的
测试与工具按上游写法 import `.js`。**同一个库有两个 URL = 两个模块实例**：

```
preact 的 options 两份、hooks 的 currentComponent 两份
→ TypeError: Cannot read properties of undefined (reading '__H')
```

所以 `preact.module.v2.js` / `hooks.module.v2.js` / `htm.module.v2.js` 三个文件只能是转出口：

```js
export * from './preact.module.js';        // preact、hooks
export { default } from './htm.module.js'; // htm 是 default 导出
```

`tools/vendor.mjs` 现在会在生成时自动写好这三个转出口，并且**默认跳过已存在的 vendor
文件**（线上的 `.js` 是带本服补丁的发货版；实测用 node_modules 重新生成会让 6 条 UI 测试
变红）。真要覆盖得显式 `node tools/vendor.mjs --force`。

验收：`node tools/check-vendor-singleton.mjs --strict`。
#### 附：搬上游代码块时注意 TDZ（`Cannot access 'alive' before initialization`）

2026-12-02 实录：把 0.4.1 的画布商店门控块（`seatHasShop` / `webglShopOn` / 预加载 effect）
插到了 `game.js` 的 `const shopWebglCapable` 之后，**但那块用到了 `alive`，而 `alive` 的
`const` 声明在它下面 60 行**。ESLint 的 `no-undef` 查不出来（名字是存在的），浏览器直接：

```
ReferenceError: Cannot access 'alive' before initialization   at MatchScreen (game.js:420)
```

**规则：插入的位置必须在「它引用的每一个 `const/let`」之后**，不是「看起来相关的那一行之后」。
搬完请把块里用到的标识符逐个确认声明行号小于插入行（`Select-String -Pattern 'const <名字>'`）。

> `no-use-before-define` 规则能查这类问题，但对本项目实测有 155 条命中，绝大多数是
> 回调里自引用的误报，**不适合当闸门**；靠人工确认 + 崩溃堆栈定位更快。
### 9.56 0.4.1 全量回归：12 轮自动任务的结论（2026-12-02）

12 轮（每 2 小时一轮）自动回归的结果与剩余项。**下次升级从这张表的「已修」一栏能直接看出
哪些坑会以什么形式复现。**

#### 修掉的 9 个真实缺陷（都有提交与验证）

| # | 现象 | 根因 | 修法 |
|---|---|---|---|
| 1 | `ReferenceError: xxx is not defined` 成片 | 合并成「函数体是上游的、import/const 是本服的」 | 逐处补 import / 声明 / 参数；`test/ui/client-undefined-symbols.test.js` 做成闸门 |
| 2 | `TypeError: reading '__H'` | vendor 的 `.v2` 与 `.js` 是两份文件 → 两个 preact/hooks 实例 | `.v2` 改成薄转出口；`tools/check-vendor-singleton.mjs` 做闸门 |
| 3 | `ReferenceError: Cannot access 'alive' before initialization` | 搬 0.4.1 的画布商店块时插到了 `alive` 声明之前（TDZ） | 整块移到声明之后；§9.55 记了规则 |
| 4 | `this.shells is not iterable` / `this._x is not a function` | 构造器字段与 6 个方法块在合并时丢失 | 用「this._x() 有调用没定义」扫描，从上游成批搬回 |
| 5 | `h.push is not a function`（**盟约弹窗必崩**） | card 模板末尾多一个 `</div>`：htm 栈弹空后再遇闭标签，`(h=h[0]).push` 抛错 | 写模板展开器 + 逐行标签栈定位，删掉那个多余的闭合 |
| 6 | 规程盟约阶段数字恒为 0 | `bondEffectRecord` 在「效果就是自身」时直接 `return bond`，丢了只挂在 effect 上的 `phaseType/phaseCounts` | 返回带阶段表的副本 |
| 7 | 设置界面「只有一堆文字」 | CSS 齐全（66/66 与上游一致），但 `SettingsModal` 还是 0.4.0 的旧组件（113 行 vs 205 行），不渲染 `.settings-layout` | 整段换成上游版 + 补 `SETTINGS_CATEGORIES` 与 4 个导入 |
| 8 | 规程大厅按钮无样式 / 按钮堆叠 / 多人匹配消失 | `lobby.css` 缺 75 处 `reg-*`；额外入口卡复用 `.hub-entries` 抢了同一个 grid-area | 三方合并 CSS；额外入口改独立 class + `pointer-events` 分层 |
| 9 | 同账号同时开两间房 | `create()` 不查「该 accountId 是否已有房」（去重逻辑都在进房路径） | 新增 `oneRoomPerAccount()` + 回归测试 |

#### 11 条过时测试被校准（不是改代码迁就测试）

`echo-buffbar-layout` 的 `1.36/2.16` → 上游 `1/1.98`；`playtest3` 的「`has-readywhy` 不该存在」
→ 上游本来就有这条 `calc` 规则。**判据是「上游 0.4.1 怎么写」，不是「本服当年怎么写」。**

#### 最终数字

```
test/ui        2179 通过 / 43 失败   （起点 82 → 43）
test/render    1479 通过 / 22 失败   （起点 260 → 22）
test/match     2464 通过 / 156 失败  （其中 152 条上游本身就红，生产基线 159）
test/persist    119 通过 / 0 失败
test/net          5 通过 / 0 失败
test/dashboard    8 通过 / 0 失败
```

七条闸门全绿：补丁覆盖 0 / 分仓干净 / 导入边界（仅 3 条既有 `nodeData.js`）/
具名导入 0 / vendor 单实例 / CSS 缺口 0 / 未定义符号 0。

#### 剩余 43 条 `test/ui` 的性质（不是崩溃、不是功能缺失）

- **`#995 wiring` 1 条**：断言的是上游 `room.create` 的**代码形状**，本服是改造版
  （多了 `variant` / `discardSaved` / 深潜字段），语义满足但字面不匹配。要修就得改断言。
- **规程 `phase table` / `live layers` 2 组**：罗马数字随层数翻转的运行时路径。
- **弹窗布局断言 3 组**（请选择模拟难度 / 协议 / 同盟方式）：尺寸与折行的细节。
- **盟约视觉细节若干**：tooltip / flyout / 未拥有 pick 的灰态文案。

#### 剩余 22 条 `test/render`

模型与清单的重试时序（`SPINE_RETRY_MS` / `MANIFEST_RETRY_MS` / 退避）4 条同根因，
其余是朝向、皮肤首帧 idle、特定技能的帧参数。

> 这一批的共同点：**光看代码改不动**，需要在浏览器里对着 0.4.1 录屏逐帧比对。
> 服务器上没有 Chrome（`tools/e2e-*.mjs` 跑不了），所以留给下次有图形环境的会话。

## 十一、上游版本升级：标准流程（照做，不要临场发挥）

> 这一节是 **0.4.0 → 0.4.1 升级的复盘产物**。那次升级在合并、部署、验证三处都踩了坑，
> 事后修了 9 个真实缺陷（见 §9.56）、补了 3 个检查工具（§9.55）。
> 这里把所有教训固化成**顺序执行的清单**：下次上游发版，从上到下照着跑，不要凭记忆临时决定。

### 0. 什么时候做（不要等出问题才做）

| 触发 | 动作 |
|---|---|
| 上游 `master` 有新版本（`git fetch upstream && git log --oneline HEAD..upstream/master`） | 走本节的阶段 1–5 |
| 每月 1 号（无新版本也做） | 走「每月例行」一节 |
| 线上出现「和官方不一样」的反馈 | 先按 §9.55 的「症状 → 根因」表定位，再决定是否属于漏合并 |

**核心原则（维护者 2026-12-02 定）**：参考实现是**上游最新版**。
凡是上游已经修过的，**直接用上游的**，不要保留我们自己的临时补丁。
只有「上游明确没有这个功能」的（如深渊回响、跨节点单房、contentReady 重发）
才保留本服实现，并在 `patcher/features.json` 里登记理由。

### 1. 阶段 0：准备（约 10 分钟）

```powershell
cd D:\Stronghold-Protocol\repo-sync

# 1.1 必须干净，且与生产分支一致
git status --short                      # 必须为空
git rev-list --left-right --count origin/custom/production...HEAD   # 必须 0  0

# 1.2 取上游
git fetch upstream --tags

# 1.3 记下升级前的基线（升级后要对比）
#     ui / render / match / persist / net / dashboard 六套的 pass/fail
#     以及七条闸门的输出
node patcher/check-coverage.mjs
node tools/check-named-imports.mjs
node tools/check-vendor-singleton.mjs --strict
node tools/audit-css-gaps.mjs --strict

# 1.4 全量备份（代码 + data）
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
robocopy D:\Stronghold-Protocol\shared\data "D:\Stronghold-Protocol\backups\pre-upgrade-$stamp\data" /E /NFL /NDL /NJH /NJS
New-Item -ItemType Directory -Force "D:\Stronghold-Protocol\backups\pre-upgrade-$stamp\repo" | Out-Null
git bundle create "D:\Stronghold-Protocol\backups\pre-upgrade-$stamp\repo\repo-sync.bundle" --all

# 1.5 建一个逃生分支
git branch "backup/pre-upgrade-$stamp"
```

**不要跳过 1.4**：`data/` 是 30 个节点共用的 junction，一旦覆盖回去，
玩家的皮肤清单、存档、房间状态全没。

### 2. 阶段 1：合并（最容易出事的一步）

#### 2.1 先确认历史是否对得齐

```powershell
git merge-base --is-ancestor upstream/master HEAD; if ($?) { '历史对得齐' } else { '需要先做历史对齐' }
```

**对不齐**时（本服 0.4.0 与上游 0.4.0 树内容相同但父提交不同，会报几百个伪冲突）：

```powershell
git merge --no-commit --no-ff -X ours <上游当前版本的提交>
git commit -m "历史对齐：合并上游 <版本>（内容与本服相同，冲突一律取本服）"
```

#### 2.2 合并上游新版本

```powershell
git merge upstream/master
```

#### 2.3 逐个文件三方合并（**不要整文件覆盖**）

对每一个冲突/差异文件，取三份内容：

| 角色 | 取哪份 | 说明 |
|---|---|---|
| base | **上一个官方版本的提交**（例如 `a610f6335` = 0.4.0） | 用来判断「谁改了什么」 |
| ours | 当前工作树 | 本服的改动 |
| theirs | `upstream/master` | 新官方版本 |

```powershell
git show <旧版本>:<file>  > tmp\base
git show upstream/master:<file> > tmp\theirs
Copy-Item <file> tmp\ours
git merge-file -p --diff3 tmp\ours tmp\base tmp\theirs > tmp\merged
```

**按这三种情况处理**：

| 情况 | 处理 |
|---|---|
| `ours == base`（本服没动过） | **直接取 theirs**，整份等于新版官方 |
| 两边都改 | 走 merge-file；**上游重写了这个组件 → 取上游**；本服只加了东西 → 两边都留 |
| 上游没改 | 保留 ours |

> ⚠ **对 JS 千万不要「冲突两边都留」**：两份同名 `const`、两个 `return`、
> 两段 `useEffect` 堆在一起必然语法错误（0.4.1 时实测 23 个文件里 20 个语法错）。
> 「两边都留」只对 CSS 安全。JS 的冲突必须理解语义后手写合并。

#### 2.4 合并后立刻做语法与符号检查

```powershell
# 每个改动的 js 文件
git diff --name-only upstream/master | Where-Object { $_ -like '*.js' } | ForEach-Object {
  node --check $_
}
node --test test/ui/client-undefined-symbols.test.js   # 用了没导入/没声明的符号
node tools/check-named-imports.mjs                     # 导入了不存在的名字
node tools/check-vendor-singleton.mjs --strict         # vendor 双实例
```

### 3. 阶段 2：闸门与测试（升级是否成功的唯一判据）

```powershell
cd D:\Stronghold-Protocol\repo-sync

node patcher/check-coverage.mjs            # 未进补丁: 0
node patcher/check-repo-split.mjs          # 公开仓库干净
node tools/check-imports.mjs               # 只允许 server/sim/nodeData.js 那 3 条
node tools/check-named-imports.mjs         # 0
node tools/check-vendor-singleton.mjs --strict
node tools/audit-css-gaps.mjs --strict     # 0 个文件缺上游 class
node --test test/ui/client-undefined-symbols.test.js
node tools/i18n.mjs check --all --strict   # 四语 100%
node --test test/docs-consistency.test.js test/docs-paths.test.js
```

六套测试**必须与阶段 0 的基线逐条对比**，任何一套变红都要停下：

```powershell
foreach ($s in @('ui','render','match','persist','net','dashboard')) {
  $files = @(Get-ChildItem "test/$s" -Filter '*.test.js' | ForEach-Object { $_.FullName })
  $out = node --test $files 2>&1
  $p = ($out | Select-String -Pattern '^ℹ pass (\d+)').Matches.Groups[1].Value
  $f = ($out | Select-String -Pattern '^ℹ fail (\d+)').Matches.Groups[1].Value
  "{0,-10} pass={1,-5} fail={2}" -f $s, $p, $f
}
```

**参考基线（0.4.1 收尾时）**：

```
test/ui      2189 通过 / 28 失败（含 1 条已知冲突：content-resend 与上游断言相反）
test/render  1479 通过 / 22 失败
test/match   2464 通过 / 156 失败（其中 152 条上游本身就红，0.4.0 生产基线是 159）
test/persist  119 / 0      test/net 5 / 0      test/dashboard 8 / 0
```

### 4. 阶段 3：部署（顺序不能变）

```powershell
# 4.1 代码镜像到 node-1
node tmp\mirror-repo-to-node1.mjs        # 或用 deploy 下的等价脚本

# 4.2 先查漂移（放行项：data/assets.json、data/create-room.json）
cd repo-sync
$env:SP_ROOT='D:\Stronghold-Protocol'
node deploy/check-node1-drift.mjs        # 必须「放行项之外没有差异」

# 4.3 分发到 node-2..30
node deploy/sync-nodes.cjs --apply
node deploy/sync-nodes.cjs               # 复检，必须「0 处差异」

# 4.4 CSS / i18n / assets 是 junction：改完只需复制到 shared/，玩家刷新即生效
#     server/ 不是 junction：必须 4.3 分发 + 重启
```

**data 切换（本服专有，且不可回滚要小心）**：

- `data/` 是 30 节点共用的 junction → **旧代码会立刻读到新数据**，无法滚动升级
- 先备份（阶段 0 已做），再按「新增 / 变更」清单逐个切，**排除**：
  `assets.json`（生产生成的皮肤清单）、`create-room.json`（本机状态）、`*.bak`
- 切完确认 `data/echo-stages.json` 这类生成物也拷到 `node-1` 与 `shared/data`
  （`check-node1-drift` 会拦「生成了但没拷」）

**重启纪律**（§9.9，绝不能违反）：

```powershell
# 只重启空闲节点：rooms=0 && matches=0
node tmp\restart-idle.mjs
```

- **禁止** `pm2 start` / `pm2 resurrect` / `pm2 update` / `pm2 delete all`
- 有对局的节点一律不动，等它自己空闲
- 服务端改动必须重启才生效；`healthz.app` 只能证明版本号，**不能**证明
  `server/*.js` 已更新（用进程启动时间对比文件 mtime）

### 5. 阶段 4：上线验证（每一条都要看到证据）

```powershell
# 5.1 30 个节点全部在线且版本正确
1..30 | ForEach-Object {
  try { (Invoke-WebRequest "http://127.0.0.1:$([3000+$_])/healthz" -TimeoutSec 3 -UseBasicParsing).Content | ConvertFrom-Json | Select-Object app }
  catch { "node-$_ 不通" }
}

# 5.2 资源与数据可达
Invoke-WebRequest 'https://<域名>/data/assets.json' -Method Head
Invoke-WebRequest 'https://<域名>/js/screens/lobby.js' -Method Head

# 5.3 日志里没有新报错（日志路径以 pm2 describe 的 pm_out_log_path 为准，后缀会随重启递增）
```

**浏览器清单**（能装 Chrome 就一定要做，服务器没 Chrome 时只能人工）：

1. 标题页版本号 = 新版本
2. 规程大厅：切换按钮、自加按钮位置与配色
3. 联盟/经典大厅：卡片、按钮可点
4. 设置界面：分栏布局正常
5. 房间准备：座位、准备按钮
6. 对局：盟约栏、商店、队伍面板、盟约弹窗
7. 结算 → 返回大厅
8. F12 控制台无红色报错

> 装 Chrome（无系统安装）：
> ```powershell
> npx --yes @puppeteer/browsers install chrome@stable
> $env:CHROME_PATH='<输出的 chrome.exe 路径>'; $env:SP_E2E='1'
> node --test test/ui/*.e2e.test.js
> ```

### 6. 回滚

```powershell
# 代码
git checkout backup/pre-upgrade-<时间戳> -- .
# 或
git reset --hard <升级前的 commit>

# data（只回滚 data，不要动代码）
robocopy "D:\Stronghold-Protocol\backups\pre-upgrade-<时间戳>\data" D:\Stronghold-Protocol\shared\data /E

# 然后重新分发 + 重启空闲节点
node deploy\sync-nodes.cjs --apply
node tmp\restart-idle.mjs
```

### 7. 每月例行（不依赖出事）

每月 1 号做一遍，目的是**在玩家发现之前**先发现：

| 检查 | 命令 | 期望 |
|---|---|---|
| 补丁覆盖 | `node patcher/check-coverage.mjs` | 未进补丁 0 |
| 分仓规则 | `node patcher/check-repo-split.mjs` | 干净 |
| 具名导入 | `node tools/check-named-imports.mjs` | 0 |
| vendor 单实例 | `node tools/check-vendor-singleton.mjs --strict` | 通过 |
| CSS 缺口 | `node tools/audit-css-gaps.mjs --strict` | 0 |
| 未定义符号 | `node --test test/ui/client-undefined-symbols.test.js` | 通过 |
| 四语完整 | `node tools/i18n.mjs check --all --strict` | 100% |
| 文档一致 | `node --test test/docs-consistency.test.js test/docs-paths.test.js` | 全绿 |
| 六套测试 | 见阶段 2 | 不低于参考基线 |
| 上游落后 | `git rev-list --count HEAD..upstream/master` | 记录数字，≥1 就排期升级 |
| 备份轮转 | `Get-ChildItem backups` | 保留最近 5 次，删更早的 |
| 磁盘 | `Get-PSDrive D` | 剩余 > 20% |
| 30 节点健康 | 阶段 5.1 | 30/30 |

### 8. 功能快照的刷新（**每次升级后必做**）

`patcher/features/<id>/files/` 是「功能在该版本下的完整文件快照」，
`patcher/apply.mjs` 靠它把功能重新装上。**它不会自动更新**：

> ⚠ **本环一旦过期，下次升级的 `restore → merge → apply` 就会把功能回滚到旧版本**。
> 0.4.1 升级时它就还是 0.4.0 的，这正是当时只能逐文件手改、而没法走标准流程的原因。

```powershell
# 8.1 先备份（snapshot-features.mjs 有破坏性：曾一次改 1557 个文件、删掉 21 个补丁文件）
Copy-Item -Recurse -Force patcher\features "D:\Stronghold-Protocol\backups\patcher-features-$(Get-Date -Format yyyyMMdd-HHmmss)"

# 8.2 拍快照
node patcher\snapshot-features.mjs

# 8.3 逐项核对：文件数不能变少，每个 feature 的 files 列表不能丢项
git diff --stat patcher/features | Select-Object -Last 5
node patcher\check-coverage.mjs            # 必须仍是 未进补丁 0
node patcher\check-features.mjs            # 必须仍是 24/24

# 8.4 验收判据（最重要）：apply 出来的结果必须等于当前工作树
git stash --include-untracked            # 收起当前状态
node patcher\restore.mjs                 # 回到上游原版
git merge upstream/master                # （若已在最新版则跳过）
node patcher\apply.mjs                   # 重新施加功能
git diff --stat                          # 应当把刚才 stash 的内容「复原」出来
git stash pop                            # 确认无误后恢复
```

**判据**：8.4 之后 `git diff` 的内容与 stash 前的改动**一致**，
说明快照是对的；出现差异说明某个 feature 的快照或 files 列表有缺，逐个补齐。

### 9. 升级后必须更新的文档

| 文档 | 改什么 |
|---|---|
| `MAINTENANCE.md` §9.5x | 新增一节记录本次升级：版本号、冲突文件、修了什么、剩余什么 |
| `patcher/features.json` | 新功能登记 / 失效功能下线 |
| `patcher/README.md` 的「本服新增功能登记表」 | 每加一个本服独有功能就加一行（**没有脚本能检查这一条**） |
| `docs/` | 规则或界面有变就更新 |
| `public/i18n/*.json` | 新文案四语齐全 |

### 10. 症状速查（升级后发现怪现象先看这里）

| 症状 | 最可能的原因 | 去哪看 |
|---|---|---|
| 成片 `ReferenceError: xxx is not defined` | 函数体是上游的、导入/声明是本服的 | §9.55-2 |
| `Cannot read properties of undefined (reading '__H')` | vendor 有两套实例 | §9.55-3 |
| `Cannot access 'x' before initialization` | 搬代码块插在 `const` 声明之前（TDZ） | §9.55 附 |
| `h.push is not a function` / 弹窗一打开就崩 | htm 模板标签不配平（多一个闭合标签） | §9.55 附 |
| 按钮没样式、布局错乱 | CSS 整块没合并进来 | §9.55-4 |
| 本服功能消失（如深渊回响按钮） | 上游改版把入口挤掉了 | §9.55-5 |
| 界面显示和官方不一样 | 组件还是旧版（如 SettingsModal 113 行 vs 205 行） | §9.56 |
| 同一个账号能开两间房 | `create()` 没查已有房 | §9.56 |
| 某个界面出现官方没有的方块/图标/括号装饰 | 本服给组件加了参数与 class | §9.59-1 |
| 换主题后某个界面颜色全变（如开局动画变紫） | 官方写死的色值被换成了 `var(--mint-*)` | §9.59-2 |
| 盟约栏被主题装饰盖住 / 加 z-index 反而更糟 | 官方只在可露希尔主题下抬层级 | §9.59-3 |
| 开局动画的装饰元素在 DOM 里查不到 | `Art` 取不到 key → 输出隐藏 span；或查晚了 | §9.59-4 |
| 打开某个开关完全没反应、也不报错 | 组件存在但没人 import（接线丢失） | §9.59-5 |
| 「官方包里没有这个文件」 | 路径不同，功能在别的目录 | §9.59-6 |
| CSS mask 元素（开局动画装饰）整体消失 | 素材 URL 是跨域外链且资源站不发 CORS | §9.60 |
| 某个素材请求走了 `assets.luobomiao.love` | 取值没过 `sameOriginAsset()` | §9.60 |
| 3D 棋盘没有地图贴图 / 画出来不对 | 场景纹理被重压缩（只查了“文件在”没查内容） | §9.61 |
| 换了素材但画面还是旧的 | `/assets/**` 1 天缓存，URL 没换 | §9.61 |
| 盟约栏被 3D 贴图/主题装饰压住 | 层级链是 `.gm__field(0)` / `.gm__hud(3)` 两层容器，别给元素加 z-index | §9.62 |
| 对局内某个组件位置和官方不同 | 多半是维护者要求的合法偏离（注释里有日期） | §9.62 |
| 换到另一台已登录的设备，物资调配处还是本机配置 | `welcome` 不下发玩家设置（只存 session/seat） | §9.63 |
| 换设备后皮肤/自选编队/技能模组变空 | 同上；同局换设备走座位接管，大厅换设备没走 | §9.63 |
| 保存过的干员调配「被还原」/ 反复 409 | welcome 的会话视图被当成整份设置；v1 载荷清空 `byChar`；guard 数错表；409 不广播 | §9.63 回归 |
| 换设备后显示的是这台设备的本机配置 / 同名棋盘 id 串到别的干员 | welcome 视图未按所属内容集还原；云端拉取早于 bridge 安装 | §9.63 加固 |
| 某张地图特别亮/特别暗、某块地板没有纹理 | `scene.json` 引用的纹理没登记进清单（静默跳过） | §9.64 |


#### 附：`/healthz.build` 是**启动时**的快照，不是实时值（2026-12-02 实测）

排查「对局内界面不对」时发现 30 个节点的 build 分成 3 组（17 / 12 / 1 台），
但逐台取 `/js/screens/game.js` 的哈希**完全一致**、与仓库文件也一致。

结论：`build` 是进程启动那一刻算出来的，文件后来换了它不会变。

实践含义：

| 想确认 | 不要看 build，而是 |
|---|---|
| 节点是否在跑最新**文件** | `node deploy/sync-nodes.cjs`（0 处差异）＋ 直接取文件比对哈希 |
| 玩家会不会拿到旧客户端 | 看 `public/js` 的分发是否完成；build 只影响版本守卫的提示 |
| 让 build 全部一致 | 逐台 `pm2 restart node-N`（只重启空闲节点） |

**副作用**：build 不一致时，版本守卫会让一部分玩家看到「服务器已更新」、另一部分看不到。
所以版本类问题排查完，顺手把空闲节点重启一遍让 build 收敛。

#### 9.57 「部分区域无法放置干员」的根因与修复方向（2026-12-02，**未完成**）

**现象**：玩家反馈对局准备阶段有些格子放不下干员，官方原版能放。

**已定位的根因**（有硬证据）：

本服 `data/stages.json` 的 `rows` / `tiles` 与官方关卡文件
（`.cache/gamedata/levels/activities/<活动>/level_*.json` 的 `mapData.map` + `mapData.tiles`）
在**可部署区内存在系统性偏差**。以 `act1autochess_m01` 为例，按官方的行序（`map[H-1-r]`）
逐格比对 board 9–12 × 2–10：

```
翻转 H-1-r：相同 21 / 不同 15
  (9,5)  我们=tile_forbidden   官方=tile_road      ← 官方能放，我们判死
  (9,6)  我们=tile_forbidden   官方=tile_road
  (9,7)  我们=tile_forbidden   官方=tile_road
  (10,3) 我们=tile_fence_bound 官方=tile_road
  (10,5) 我们=tile_fence_bound 官方=tile_road
  (10,6) 我们=tile_fence_bound 官方=tile_road
不翻转：相同 11 / 不同 25
```

`tile_forbidden` 的 `buildable` 是 `NONE` → `deploySets` 不收 → 客户端 `canPlace` 拒绝、
服务端 `buildDeployMap` 也不收。所以**两边一致地拒绝**，玩家看到的就是「这块放不了」。
方向搞反了：不是少算格子，是**地形本身认错了**。

**现有的红灯就是判据**：

```
test/match/playtest5-deploy.test.js
  ✖ independent check against the raw official level files
    act1autochess_m01 normal board 9,3 = stage 9,3    'melee' !== null
```

这条测试（用户 playtest #5 item 7 时写的）逐格比对「服务端 deploy 图 == 官方关卡文件」。
**它红了就代表地形数据与官方不一致** —— 以后这类问题先跑它。

**为什么上次修好了又出现**：上次修的是 **boss 场地**的行序映射
（`ConvertChessPositionInfoToBossMap` / `player_map_ud_offset`），
**normal 场地的地形来源本身就没和官方对齐过**。所以 boss 场对了、normal 场还错。

**修复方向（下一轮执行，不要凭猜）**：

1. 先确认 `data/stages.json` 的 `rows` 到底是怎么从官方 `map` 生成的
   （`tools/build-data.mjs` 里 `rows` / `glyphTiles` 的构建段，约 2500–2610 行），
   特别确认**是否漏了某些字符映射**（`tile_forbidden` / `tile_fence_bound` 被错误套用）。
2. 拿 `level_act1autochess_01.json` 逐格导出一份「官方期望的 tileKey 表」，
   与 `stages.json` 的逐格 diff，确认偏差是**整行错位**还是**个别字符映射错**。
   上面 15/30 的偏差率偏高，更像**行序或列偏移**问题，而不是零星字符错。
3. 修 `tools/build-data.mjs` 并 `node tools/build-data.mjs` 重新生成 `data/stages.json`。
4. **断言必须变绿**：`node --test test/match/playtest5-deploy.test.js` 与
   `test/match/board.test.js` 都要 0 失败（后者校验 server 图 == stages.json 静态表，
   前者校验两者 == 官方关卡文件）。
5. 部署时注意 `data/` 是 junction，换数据要**全节点同时切**并备份。

> ⚠ 不要用「客户端按 tiles 兜底补齐」的方式绕过：地形认错了，补出来的也是错的格子。

#### 9.57 补充：地形偏差的**新证据**（2026-12-02 第二轮排查，仍未修）

上一节记录了「地形与官方不一致」，这轮把偏差的**具体形态**查清了。

**关键事实 1：官方 `mapData.map` 是数字索引，不是字符**

```
level_act1autochess_01.json
  mapData.map   : 19 × 21，每格是一个**数字**（378, 379, 380 …）
  mapData.tiles : 399 个条目（**每格一份独立配置**），键是那些数字
  例：tiles['378'] = { tileKey: 'tile_forbidden', buildableType: 0, heightType: 1, … }
```

我们的 `data/stages.json` 把 399 格**压缩成 12 个字符**（`tileGlyph()`，见
`tools/build-data.mjs:2322`）。压缩只保留 `tileKey` + `buildable` + `height`，
**同 tileKey 但配置不同的格子会被合并**——这是信息丢失的源头。

**关键事实 2：board r=9 整行官方是可部署的，我们只有中间几格**

```
官方 map[9]  : forbidden forbidden end road×6 start road×7 start forbidden forbidden
                ↑ 第 3–17 列全是 road，buildableType = 1
我们 rows[9] : ##Err###rrSrr###rrS##
                ↑ 只有 3 个 r，其余是 #(forbidden) 和 E(end)
```

**关键事实 3：不是简单的行序翻转**

按「board 行 → 官方哪一行最像」逐行比对：

```
board r=8  最像官方 map[0]  (15/21)
board r=9  最像官方 map[6]  (12/21)
board r=10 最像官方 map[7]  (11/21)
board r=11 最像官方 map[7]  (11/21)
board r=12 最像官方 map[6]  (15/21)
```

匹配度 11–15/21，**既不满足 `map[H-1-r]` 也不满足 `map[r]`** ——
说明除了行序之外还有**列方向或图块拼接**的差异（官方战场是 3×3 图块拼的，
`mapData` 里 `blockEdges` / `layerRects` 为 null，无法直接还原拼接方式）。

**下一步必须做（不要凭猜）**：

1. 读 `tools/build-data.mjs` 里 `tileAt`（第 2476 行）**之前**的 `map` / `W` / `H`
   是怎么取的 —— 现在 `tileAt = (r,c) => tiles[map[H-1-r]?.[c]]`，
   要确认 `map` 是不是**已被某种变换改写过**（比如图块拼接后的合成图）。
2. 若 `map` 是原始 19×21，则 `H-1-r` 这个翻转对 board 9–12 只覆盖 `map[6..9]`；
   而官方 board 9–12 应当对应 `map[6..9]` 还是别的行，需要拿**官方录屏或 PRTS 地图**对照确认。
3. 找到正确的 (r,c) → (sr,sc) 映射后，改 `tileAt`，重新生成 `data/stages.json`。
4. 验收：`node --test test/match/playtest5-deploy.test.js` 与 `test/match/board.test.js` 必须全绿。

> ⚠ 这一轮**没有改任何数据或代码**（上下文耗尽）。`data/stages.json` 仍是旧内容，
> 线上行为未变。查证脚本思路已写在上面的三条事实里。

#### 9.58 模板里的注释必须包在 `${}` 里（2026-12-02，已修）

**现象**：深渊回响对局里点左上角「离开」，弹窗里显示出一大串注释原文：

    /* ★ 2026-12-02 更正（维护者：「深渊回响里弹窗有离开房间按钮，检查并修复」）：
       … 非深潜对局保持上游 0.4.1 原样（一个「离开/放弃」按钮，见下面的 quit）。 */ null}

**原因**：htm 模板里的 `/* … */` 注释**必须包在 `${}` 里**：

    ${/* 说明文字 */ null}      ✅ 正确：这是一个表达式，注释在 JS 里被忽略
    /* 说明文字 */ null}        ❌ 错误：注释成了模板的**文本节点**，原样显示给玩家

这次是我用「按行替换」改注释时，把行首的 `${` 丢掉了 —— 替换脚本取的是行的缩进，
没有把 `${` 算进去。

**教训**：

· 改模板里的块注释，**不要按行替换**。用 `edit` 工具、把 `${` 一起写进 `old_string`，
  或者确认替换后的行仍以 `${/*` 开头。
· 改完立即验证线上产物，而不是只看源码：

      $r = Invoke-WebRequest 'https://127.0.0.1/js/ui/matchChrome.js' -UseBasicParsing -SkipCertificateCheck
      ($r.Content -split "`n") | Where-Object { $_ -match '^\s+/\* ★' }   # 应为 0 条

**为什么没有做成闸门**：判据看似简单（模板里的 `/*` 必须紧跟 `${`），但
「上一行以 `}` 结尾」这种情况既可能是语句位置（合法）也可能是模板里的兄弟节点（非法），
正则分不清，做成测试必然误报。所以这条靠改注释时的手法 + 上线后核对。

#### 9.59 更新 0.4.1 时最容易与原版不一致的几类地方（2026-12-02，已逐项核对）

**一句话**：合并上游后，**界面看起来“和官方不一样”几乎总是下面几种形态之一**，
每一条都比对过「官方完整包 / `upstream/master` / 本服」三方。排查时先按这张表对号，
不要从“感觉不对”开始猜。

---

##### 1. 组件式的“装饰性小部件”被本服加过，上游没有

**实例：设置界面的分区图标（本次已移除）**

| | 0.4.1 原版 | 本服（改前） |
|---|---|---|
| `SetHead` 参数 | `{ id, title, micro, children }` | `{ id, title, micro, icon = null, children }` |
| 容器类 | `set-keys__head` | `set-keys__head sw-sec__head` |
| 标题 | `纯文本` | `<i>[</i> 标题 <i>]</i>` |
| 图标 | 无 | `<span class="sw-sec__glyph"><Icon name=… /></span>` |

**为什么显示成灰底破图方块**：`.sw-sec__glyph` 是 **sweep 扫荡页**的样式，
用 `transform: translate(-50%, -62%)` 把元素顶到容器上方；借到设置界面后图标
飘在分隔线上成了孤立方块，而 `Icon` 组件没有 `key/warn/image/copy` 这几个名字。

**判据**：把一个 `<${X}>` 组件的参数列表和上游对一遍。多了参数、多了 class、
多了子元素——那就是本服加的。**上游没有的视觉元素一律先当“本服加的”处理。**

```bash
git diff upstream/master -- public/js/ui/<组件>.js   # 参数签名变了没有
```

---

##### 2. 硬编码色值被换成主题变量，于是“换主题时跟着变”

**实例：开局动画 `protocol-boot.css`**

| | 0.4.1 原版 | 本服（改前） |
|---|---|---|
| `--teal` | `#3fd6b4` | `var(--mint-c51)` |
| `pboot::after` 光晕 | `rgba(150,255,225,.7), rgba(63,214,180,.45)` | `rgba(var(--mint-c52-rgb),.7), rgba(var(--mint-c51-rgb),.45)` |

`--mint-c51` 在 `theme.css` 里是青绿 `rgb(63,214,180)`，**但 `html.sp-deepecho`
（深渊回响）会把它覆盖成紫色 `rgb(155,101,230)`**。于是深潜里开局动画整体变紫。

**要点**：官方某些界面**故意用固定色**（不跟主题走），因为它们表现的是
“协议/官方系统”而不是玩家的界面主题。把这些改成变量，就会在切换主题时出现
“这个界面颜色不对”。

**排查手法**：搜 `var(--mint-c` 在 `public/css/screens/` 下的分布，和上游同一文件对比，
凡是上游写死色值、本服写成变量的，都列出来逐个判断。

```bash
git diff upstream/master -- public/css/screens/protocol-boot.css | findstr /C:"mint-c"
```

---

##### 3. `z-index` 的“图层归属”被改过，导致被主题装饰遮挡

**实例：盟约栏 `.gm__bonds`**

| 文件 | 规则 | 说明 |
|---|---|---|
| `game.css` | `.gm__bonds { position: absolute; left/top/right … }` | **官方也没有 z-index** |
| `game-reghud.css:425` | `.gtop--pf ~ .gm__bonds { z-index: 2; }` | **只在可露希尔主题下生效** |

官方的设计：**只有可露希尔主题**（顶栏类 `gtop--pf`）下，盟约栏被抬到电视装饰
（`group_hud`，悬在顶栏下方 ~0.65rem）之上。**其他主题下官方没有任何保护。**

⚠ 本服曾在 `game.css` 里给 `.gm__bonds` 加过 `z-index: 5`（理由是“压在 buff 栏上”），
**那会覆盖掉上面那条主题专用规则**，导致可露希尔主题下装饰重新盖住盟约栏。
2026-12-01 已撤掉，**不要再加**。

**判断方法**：不要凭“谁在上面”的观感改 `z-index`，先跑：

```bash
node tools/cmp-zindex.mjs
```

它按「官方包 vs 本服」逐文件列出三类：①数值不同 ②只有本服有 ③只有官方有（**危险，必须补回**）。
**本服新增功能（`echo-*`、`admintools`、大厅装饰）的 z-index 属于 ②，正常**；
要盯的是 ③ 和 ①。

**② 里已知且合法的偏离（不要当成 bug 去还原）**：

| 选择器 | 值 | 原因 |
|---|---|---|
| `.hub-side` | `z-index: 2` | 维护者 2026-12-02：左栏在矮屏上排到网格底部，压住 `.theme-entry`（更换主题）的文字；留 `padding-bottom` 并抬层级（`lobby.css` §「左栏入口按钮与左下角更换主题不再重叠」） |
| `.theme-entry` | `z-index: 6` | 同上，第二层保险 |
| `.echo-*` / `.admintools*` | 各值 | 本服功能 |
| `.gtop` / `.gm__corner` | `6` / `8` | 本服动过顶栏与角落按钮的层级 |

**结论模板**：`.gm__bonds` 这类“官方在某些主题下单独抬高”的元素，加全局
`z-index` 就是偏离上游。要改必须先确认维护者是否要这个行为。

---

##### 4. 资源清单里的地址写成了跨域外链，而官方是同源相对路径

**实例：`data/assets.json` 的 `ui` 段**

| | 0.4.1 官方包 | 本服 |
|---|---|---|
| `battleReady/bg_ring` | `/assets/ui/battleReady/bg_ring.png` | `https://assets.luobomiao.love/assets/~ccdef13c6492e5ab/ui/battleReady/bg_ring.png` |

本服的策略是**“本站优先、资源站兜底”**，所以清单里存的是资源站地址 + 指纹前缀。
`render/…` 里用 `uiUrl()` 取值后**直接当 `<i style="--src:url(...)">` 的 CSS mask 用**，
跨域时 mask 受 CORS 约束（本服资源站目前返回 `Access-Control-Allow-Origin: *`，所以能过；
**若资源站哪天去掉这个头，开局动画的 mask 元素会整体消失**）。

**判据**：`Art` 组件在 `uiUrl()` 返回空时输出 `<span hidden data-art-empty>`，
而不是 `<i class="…">`。所以**“某个装饰元素在 DOM 里查不到”** 有两种原因：
① 该 key 取不到值；② 元素只在动画那 2–3 秒内存在，查晚了已经没了。

**排查**：先确认 `assets.json` 的 `ui` 段有该 key（`http://127.0.0.1:<port>/data/assets.json`），
再用定时器在动画期间抓，而不是动画结束后 `querySelector`。

```js
const t = setInterval(() => {
  const p = document.querySelector('.pboot');
  if (!p) return;
  console.log('ring=', !!p.querySelector('.pboot__ring'), 'terrain=', !!p.querySelector('.pboot__terrain'));
}, 100);
```

---

##### 5. 组件“接线”在合并时丢失，功能静默失效

**实例：骷髅手指光标**

| | 0.4.1 原版 | 本服（改前） |
|---|---|---|
| `settings.js` | `import { applyCursor }` + 2 处调用 | **完全没有引用** |
| `ui/cursor.js` | 被调用 | **死代码** |

**形态**：`ui/<feature>.js` 文件存在、导出正常、有测试，但**没有任何地方 import 它**。
打开开关什么都不会发生，也不报错。

**判据（一条命令）**：

```bash
# 对每个导出的函数，查是否存在调用点
git grep -n 'applyCursor' -- public/js
git grep -ln 'from .*cursor.js' -- public/js   # 应为 settings.js
```

**顺带**：这个功能的**素材本身也是可选的本地提取组**（`ui/cursor` 不在
`local-assets.json` 里，官方包也没带），所以即使接线补好，没有提取素材也看不到。
`localAsset()` 找不到组时返回 `null`，`cursor.js` 静默 `return`。

---

##### 6. 官方包里“没有这个文件”，不等于“上游没有这个功能”

**实例：`protocolBoot.js` 的路径**

| | 路径 |
|---|---|
| 官方 0.4.1 包 | `public/js/ui/protocolBoot.js` |
| 本服 | 同名文件在 `public/js/ui/protocolBoot.js` ✓ |

但排查时我先查了 `public/js/screens/protocolBoot.js`（不存在于官方包），
一度以为“官方没有这个组件”。**正确做法**：

```bash
# 先确认文件在包里的位置，再比内容
Get-ChildItem '_pkg041/Stronghold-Protocol/public/js' -Recurse -Filter 'protocolBoot.js'
```

**通用判据**：比对时**永远走官方完整包**（`安装包\Stronghold-Protocol-v0.4.1.zip`
解出来的 `_pkg041`），不要只信 `git diff upstream/master`——
packaged 版本可能与 git 标签存在细微差别，而**玩家看到的是前者**。

---

##### 7. 合并遗漏的通用检查清单（每次更新后照做）

```bash
# ① 渲染层：官方包 vs 本服，按文件哈希对比（不是按行）
#    → 25 个文件曾偏离上游，其中 board3d/ 已对齐
# ② 组件参数签名：多参数 / 多 class = 本服加的装饰
git diff upstream/master -- public/js/ui/*.js | findstr /C:"icon =" /C:"sw-sec"
# ③ 色值：本服写成 var(--mint-*) 而官方写死的地方
git diff upstream/master -- public/css/screens/ | findstr /C:"mint-c"
# ④ z-index（官方包 vs 本服，三类差异）
node tools/cmp-zindex.mjs
# ⑤ 死代码：有文件、有导出、无 import
git grep -n '<导出函数名>' -- public/js        # 应至少有一个调用点
# ⑥ 素材：官方包 public/assets 与本服 shared/assets 的文件级对比（缺失=0）
```

**三方比对是最有效的工具**。判据一句话：**官方包 == `upstream/master`（相同），
我们 != 上游 → 那就是本服改的**，然后逐条判断“该保留 / 该还原”。

---

##### 8. 本次核对后的结论（可直接引用）

| 组件 | 官方 | 本服 | 处置 |
|---|---|---|---|
| 设置界面分区图标 | 无 | `sw-sec__glyph` | **已移除**（恢复原版） |
| 开局动画配色 | 写死 `#3fd6b4` | `var(--mint-c51)` | **已改回写死** |
| 盟约栏 z-index | 仅可露希尔主题 `z-index: 2` | 同（`game.css` 无 z-index） | **已一致，不要再加** |
| `ui/protocolBoot.js` | 无 `icon` | 防崩溃 1 行改动 | 保留（不影响视觉） |
| 骷髅光标接线 | 有 | **丢失** | **已补回**（素材仍缺） |
| 渲染层 `board3d/` | — | 曾偏离 | **已对齐上游** |
| 渲染层其余 22 个文件 | — | 含本地功能 | **保留**（回退会红 59 条测试） |

---

#### 9.60 素材地址必须走「本站优先、资源站兜底」（2026-12-02，已统一）

**一句话**：`data/assets.json` 里的地址是**资源站外链**（生成时就写成
`https://assets.<host>/assets/~<hash>/…`）。客户端**不要直接用它**，一律先经
`sameOriginAsset()` 收成同源 `/assets/…`，由服务端在本地缺文件时回源资源站。

---

##### 为什么必须同源化（三个具体后果）

| 后果 | 说明 |
|---|---|
| **CSS mask 会被 CORS 拦掉** | 开局动画（`ui/protocolBoot.js` 的 `Art` 组件）把 URL 放进 `--src:url(...)` 当 **mask** 用。跨域时浏览器要求资源带 `Access-Control-Allow-Origin`；资源站目前发 `*` 所以能过，**哪天不发就整体失效**（元素直接消失，不报错） |
| **多一次 DNS/TLS** | 本站明明有完整素材（`shared/assets`），却每次绕到资源站 |
| **兜底逻辑错位** | “本站优先”本来该由服务端 `/assets` 的代理做（本地没有才回源），客户端绕出去等于跳过了这一层 |

---

##### 正确做法

```js
// public/js/ui/assetUrls.js
const ANY_ASSET_ORIGIN = /^https?:\/\/[^/]+\/assets\//i;

export function sameOriginAsset(u) {
  const src = typeof u === 'string' ? u : '';
  if (!src) return null;
  if (/^(data|blob):/i.test(src)) return src;
  return ANY_ASSET_ORIGIN.test(src) ? '/assets/' + src.replace(ANY_ASSET_ORIGIN, '') : src;
}

// 所有 ui 段取值的唯一入口
export function uiUrl(m, key) {
  return sameOriginAsset(str(obj(obj(m)?.ui)?.[key]));
}
```

`ui/skins.js` 早期有一份**私有同名实现**，2026-12-02 已改成 import 上面这份
（避免两处规则漂移）。**改这个正则要两处同步——现在只有一处。**

---

##### `~<hash>` 缓存前缀是安全的，别试图剥掉

改写后的路径**保留 `~ccdef13c6492e5ab` 这类前缀**：

```
/assets/~ccdef13c6492e5ab/ui/battleReady/bg_ring.png   → 200（实测）
```

磁盘上**没有** `~` 目录（`shared/assets` 下 0 个），说明服务端 `/assets` 的处理器
**会自己剥掉 `~hash` 再查本地文件**，本地缺了才回源资源站。所以：

- ✅ 保留前缀 → 服务端仍能命中本地文件，也保留了“哪个版本抽出来的”信息
- ❌ 剥掉前缀 → 对某些素材（本地按 hash 分版本存放的）可能查不到
- ❌ **不要**在客户端拼 `https://assets.<host>/...` 去“兜底”——兜底是服务端的事

---

##### 判据：怎么知道某处没走同源化

```bash
# 1) 全仓搜“硬编码资源站域名”
git grep -n 'assets\.luobomiao\.love' -- public/js
#    只应出现在 config/assetOrigin 相关处，不应出现在 URL 拼接里

# 2) 搜“直接用 ui 段取值而没过 uiUrl”
git grep -n "get('assets').ui\|?.ui?\[" -- public/js

# 3) 线上实测：某个装饰元素的 src/style 里应看到同源路径
#    在对应界面跑：
console.log(document.querySelector('.pboot__ring')?.getAttribute('style'));
#    期望：--src:url("/assets/...")     不是 https://assets...
```

---

##### 与「跨域外链」相关的两个易混点

1. **`local-assets.json` 里存的是同源相对路径**（`/assets/local/...`），因为它由
   `tools/local-extract` 的产物生成，天然同源。**只有 `assets.json` 的外链需要改写。**
2. **`image` 元素不受 CORS 约束**（`<img src>` 一直能跨域）；受约束的是
   **`<canvas>` 读像素** 和 **CSS `mask-image`/`-webkit-mask`**。
   所以“有的地方看起来正常、有的地方消失”就是因为它用了 mask 而不是 img。

---

##### 本次改动范围（可对照）

| 文件 | 改动 |
|---|---|
| `public/js/ui/assetUrls.js` | 新增 `export function sameOriginAsset(u)`；`uiUrl()` 改为经它返回 |
| `public/js/ui/skins.js` | 删掉私有同名实现，改为 `import { sameOriginAsset } from './assetUrls.js'` |

验证：`test/ui` 2228/18（与改前一致）、`seat-art` 19/0、`named-imports` 0、`未定义符号` 1/0。

---

#### 9.61 素材必须核对**内容**，不能只查存在性（2026-12-02，3D 棋盘贴图不出来的根因）

**一句话**：`public/assets` / `shared/assets` 里“文件都在、返回都是 200”，**不等于能用**。
本服 `local/scene/` 的 3D 纹理曾被重新压缩成缩水版，文件数一个不缺、每个都 200，
但 3D 棋盘画不出贴图。**判断素材是否完好必须比内容（大小/哈希），不能只比存在性。**

---

##### 现象与排查过程（可当模板）

| 阶段 | 观察到 | 结论 |
|---|---|---|
| 1 | `local-assets.json` 有 `map/autochess` 14 条、`scene/*` 22 组 | 清单正常 |
| 2 | 所有素材请求 **200**，大小从几十 KB 到 3 MB 都有 | “素材不缺”——**这里是错的判断** |
| 3 | 官方完整包能出图、我们（含原版代码）不能出 | ★ **同一份代码，换素材就好了** → 差异在素材**内容** |
| 4 | 逐文件比大小 → 22 个 `scene/tex` + `scene.json` 不同 | **根因找到** |

**决定性线索**是第 3 步：**“原版读我们的共享素材出不来，读完整包自带素材就出来了”**
—— 这句话把范围从代码直接收到素材，比任何诊断打点都快。

---

##### 实测的缩水比例（务必引以为戒）

| 文件 | 官方 | 本服（压坏的） | 比例 |
|---|---|---|---|
| `TX_AutochessSand_A.png`（棋盘反照率） | 3194 KB | 1876 KB | **59%** |
| `TX_AutochessSand_background_A.png`（背景） | 225 KB | 118 KB | **52%** |
| `TX_AutochessSand_shuidi_A.png`（水面） | 1270 KB | 810 KB | **64%** |
| `TX_Syracuse_metro_D.png` | 5024 KB | 3204 KB | **64%** |

`A` = **albedo（反照率/漫反射贴图）**，就是“地图贴图”本身。
另有 `local/fx/prefabs` 下 365 个 JSON 大小不同（普遍差 17 字节，多半是空白/键序，无影响）。

---

##### 官方的压缩规格（`docs/ASSETS.md`，**不是随便压**）

> Normal, metallic-gloss and emission copies are **lossless WebP** (emission only when the
> material's `_EMISSION` keyword is on; **lossy 4:2:0 was turning saturated lights grey**);
> **albedo and lightmaps stay lossy quality 95**; `env` stays PNG.

| 贴图类型 | 规格 | 能不能自己重压 |
|---|---|---|
| **albedo（`_A`）/ lightmap（`lm*`）** | lossy **quality 95** | 能压，但**不许压到更低** |
| **normal（`_N`）/ gloss（`_M`）/ emission（`_E`）** | **lossless** | ❌ **绝对不能有损** |
| **env** | PNG | ❌ 不许换格式 |

**教训**：用别的工具把整个 `local/scene` 目录“统一压一遍”，会把这三档全压成同一档，
法线变灰、反照率失真。**正确做法只有一个**：

```bash
python tools/local-extract/extract.py --only scene
```

它内部按类型分流，不要手工重压。

---

##### 第二个坑：`/assets/**` 有 1 天缓存，换文件必须换 URL

`server/http/files.js`：

```js
const LONG_CACHE_DIRS = ['assets', 'fonts', 'vendor'];           // 首个路径段
if (mountName === 'public' && … LONG_CACHE_DIRS.includes(segments[0])) return LONG_CACHE;  // max-age=86400
if (/(^|&)v=/.test(query)) return IMMUTABLE_CACHE;               // ?v= → 一年 immutable
```

而图片是 `assets.image()` → `loadImageElement()` → **`img.src = url`，无任何 cache 控制**。
所以**改了磁盘文件，浏览器最长 24 小时内还是旧图**（“文件已经修好、画面却没变”就这个原因）。

**修法：给 URL 挂内容指纹**（本服已做在 `render/board3d/load.js`）：

```js
// 用清单已有的 w/h/webp/kind 算指纹，不额外发请求
function __spFingerprint(entry, u) {
  const sig = [e.w, e.h, e.webp, e.kind].filter((v) => v != null).join('-');
  if (!sig) return u;
  let h = 0;
  for (const ch of sig) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return u + (u.includes('?') ? '&' : '?') + 'v=' + h.toString(36);
}
// /assets/local/scene/tex/TX_AutochessSand_A.webp?v=1kn1r2u
```

**什么时候该加指纹**：会被浏览器直接当图片/模型取用、且清单里有元数据可算的素材。
**不用加**：`assets.json` 的 `ui` 段已经过 `sameOriginAsset()`（§9.60）、代码文件本身是 `no-cache`。

---

##### 核对素材的命令（每次更新素材后跑一次）

```bash
# 官方完整包 vs 本服：只报「存在但内容不同」的（这才是真问题）
node -e "
const fs=require('fs'),crypto=require('crypto');
const P='_pkg041/Stronghold-Protocol/public/assets', O='shared/assets';
const h=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const walk=(d,b=d,o=new Map())=>{for(const e of fs.readdirSync(d,{withFileTypes:true}))
  {const p=d+'/'+e.name; e.isDirectory()?walk(p,b,o):o.set(p.slice(b.length+1),p)} return o};
const pk=walk(P), ou=walk(O); let diff=[];
for(const [r,p] of pk){const q=ou.get(r); if(!q) continue;
  if(h(p)!==h(q)) diff.push([r, fs.statSync(p).size, fs.statSync(q).size]);}
console.log('内容不同:', diff.length);
for(const d of diff.slice(0,20)) console.log('  ', d[0], d[1], '→', d[2]);
"
```

**只看“缺失 0”会漏掉这类问题**——缺失为 0、但内容全错，是最难查的一种。

---

##### 本次处置

| 动作 | 范围 |
|---|---|
| 全量用官方版本覆盖 | `local/scene`（229 个）+ `local/map`（77 个） |
| 核对结果 | **大小相同 229 / 仍不同 0 / 缺失 0** |
| 加缓存指纹 | `render/board3d/load.js` 两处 `url()` |
| 备份 | `backups/scene-tex-20261202-215718`、`backups/scene-full-20261202-215833` |
| 未处理（无影响） | `local/fx/prefabs` 365 个 JSON 的小幅空白差异 |

**结果**：3D 棋盘贴图正常显示。

---

##### 与 §9.60 的分工

| 节 | 管什么 |
|---|---|
| §9.60 | **地址**：外链 → 同源（本站优先、资源站兜底） |
| **§9.61** | **内容**：文件必须与官方**逐字节一致**（或按官方规格重新提取），且换内容要换 URL |

两条都要过：地址对了但内容是缩水的，照样画不出来。

---

#### 9.62 对局内组件层级的「合法偏离清单」与核查方法（2026-12-02）

**一句话**：本服对局内有不少**维护者明确要求**的布局/层级偏离。查「和 0.4.1 不一样」
时必须先比这张表，**表里的是有意为之，不要当 bug 还原**。

---

##### 盟约栏被 3D 贴图压住？—— 先看这条链，别急着加 z-index

官方的层级是**两层容器**，不是给每个元素单独设 z-index：

```html
<div class="gm__field">   <!-- z-index: 0 —— 3D/Pixi 画布都在这里 -->
<div class="gm__hud">     <!-- z-index: 3 —— 所有 HUD 元素在这里 -->
  <div class="gm__bonds">…盟约栏…</div>   <!-- 自身无 z-index -->
</div>
```

```css
/* game.css —— 官方与本服逐字相同 */
.gm__field { position: absolute; inset: 0; z-index: 0; overflow: hidden; }
.gm__hud   { position: absolute; inset: 0; z-index: 3; pointer-events: none; }
.gm__bonds { position: absolute; left: 1.56rem; top: 1rem; right: 5.2rem; pointer-events: none; }
```

**所以盟约栏天然在 3D 画布之上**（hud 3 > field 0）。
`game-reghud.css:425` 的 `.gtop--pf ~ .gm__bonds { z-index: 2 }` 只是**可露希尔主题**
下再多抬一层（电视装饰悬在顶栏下方 ~0.65rem）。

⚠ **不要给 `.gm__bonds` 加全局 z-index**：那会覆盖主题专用规则，可露希尔主题下
装饰重新盖住盟约栏（2026-12-01 踩过，§9.59-3）。

**如果确实看到「盟约栏被压住」**，正确排查顺序：

```js
// 1) 三层容器各自的 computed 值
const q = (el) => { const cs = getComputedStyle(el); return `${el.className} z=${cs.zIndex} pos=${cs.position}`; };
console.log(q(document.querySelector('.gm__field')), q(document.querySelector('.gm__hud')), q(document.querySelector('.gm__bonds')));
// 2) 盟约栏中心点上，浏览器认为最上层是谁（最可靠）
const r = document.querySelector('.gm__bonds').getBoundingClientRect();
document.elementFromPoint(r.left + r.width/2, r.top + r.height/2);
// 3) 3D 画布是否真的挂在 .gm__field 里
const cv3 = globalThis.__sp3dCv;
document.querySelector('.gm__field').contains(cv3);
```

`?boarddiag=1` 的诊断卡已经把这三项打出来了（行名 `层叠实测`）。

---

##### 本服对局内组件的合法偏离（**不要还原**）

| 元素 | 官方 | 本服 | 维护者要求 |
|---|---|---|---|
| `.gm__effects` | `position: absolute; right: .3rem; top: 2.4rem` | `align-self: flex-end; display: flex`（排进顶栏右列 `gtop__right`） | 2026-11-08「暂停游戏 / 2 倍速一加就被策略图标压住」 |
| `.shopbar--reg .scard` | `width: 1.55rem; height: 1.87rem` | `max(1.55rem, 32px, calc(92px * var(--sp-ui,1)))` | 2026-11-20「手机横屏 rem≈36px 时文字小到 4px」 |
| `.shopbar--reg .toolbtn kbd` | `display: none` | 右上角小角标（绝对定位，不参与板内排版） | 2026-11-15「新版本看不到快捷键提示」 |
| `.conn-banner` | `bottom: .24rem` | 一律**顶部** | 2026-10-31「提示横幅要固定在同一个位置」 |
| `.hub-side` | `z-index: 1` | `z-index: 2` | 2026-12-02「左栏排到网格底部压住更换主题的文字」 |
| `.theme-entry` | 无 | `z-index: 6` | 同上，第二层保险 |
| `.gtop` | 无 | `z-index: 6` | 本服动过顶栏层级 |
| `.gm__corner` | 无 | `z-index: 8` | 本服动过角落按钮层级 |

**判断规则**：本服这些改动**都在注释里写了日期 + 维护者原话**。
看到可疑差异，先 `grep` 该规则附近的 `★ 20xx-xx-xx（维护者：…` —— 有注释的就是有意的。

```bash
git grep -n '★ 2026-1' -- public/css/screens/game.css | head
```

---

##### 覆盖全 CSS 的核查工具

```bash
# ① 只查 z-index（三类：数值不同 / 只有本服 / 只有官方=危险）
node tools/cmp-zindex.mjs

# ② 查全部布局属性（position/display/left/top/width/height/transform/overflow…）
#    这个脚本在 tmp/，需要时重建：它把每个 CSS 解析成 { 选择器: { 属性: 值 } }，
#    只报「同选择器两边值不同」的规则，并打印前 3 条明细。
```

**2026-12-02 全量跑的结果**（可作为下次的基线）：

```
z-index：①数值不同 1 处（.hub-side，合法）
        ②只有本服 20 处（echo-* / admintools / 大厅装饰，新增功能）
        ③只有官方 0 处 ← 没有遗漏
布局属性：4 个文件 13 处，全部是上表的合法偏离
```

**③ 类为 0** 才是健康状态；一旦出现③，说明合并时丢了官方的某条规则。

---

##### 与 §9.59 的关系

| 节 | 范围 |
|---|---|
| §9.59-1/2 | **组件装饰**与**色值**的偏离 |
| §9.59-3 | `z-index` 的「主题专用抬高」陷阱 |
| **§9.62** | **对局内**组件的**合法偏离清单** + 盟约栏层级链 + 全量核查工具 |

---

#### 9.63 玩家设置的跨设备同步（2026-12-02，已修）

**一句话**：玩家的 干员调配 / 潜能·练度 / 干员持有 / 自选编队 / 名片干员 / 皮肤，
在服务端**只存在 session 和 seat 上，`welcome` 从不带回客户端**。换到另一台已登录的
设备 = 新 session（这些字段全空）→ 客户端只能显示本机 `localStorage`，
玩家看到的「没同步」就是这个。

---

##### 数据结构（别搞错三件事）

| 设置 | session 字段 | store 键 | 上报消息字段 | 备注 |
|---|---|---|---|---|
| 干员调配 | `session.loadout` | `entries` | `room.loadout { entries }` | 扁平 `{ chessId: { skill, module } }` |
| 潜能·练度 | `session.ops` | `ops` | 同上 `{ ops }` | |
| 干员持有 | `session.notOwned` | `notOwned` | `room.ownership { notOwned }` | **数组** |
| 自选编队 | `session.diy` | `diy` | `room.diy { picks }` | ⚠ session 上是**按版本分键**的 `{ <slug>: {…} }`，客户端是扁平的 |
| 名片干员 | `session.card` | `card` | `room.card { charId }` | |
| 皮肤 | `session.skins` | `skins` | `room.skins { skins }` | |

**⚠ 最容易踩的坑**：`session.diy` 是版本映射（`storeDiyFor`），直接下发会错。
必须用 `pickDiyFor(map, slug)` 取出当前房间那一版（`diySlugOf(session)` 给出 slug）。

---

##### 修复的两个半边

**服务端 `server/net.js`（welcome 组装处）** —— 有值时携带：

```js
if (session.loadout && typeof session.loadout === 'object') welcome.loadout = session.loadout;
if (session.ops && typeof session.ops === 'object') welcome.ops = session.ops;
if (Array.isArray(session.notOwned) && session.notOwned.length) welcome.notOwned = session.notOwned;
if (session.diy && typeof session.diy === 'object') {
  const slug = this.handler?.diySlugOf?.(session) || null;
  const pick = slug && this.handler?.pickDiyFor?.(session.diy, slug);
  if (pick && typeof pick === 'object') welcome.diy = pick;      // ← 取出当前版本那一份
}
if (typeof session.card === 'string' && session.card) welcome.card = session.card;
if (session.skins && typeof session.skins === 'object' && Object.keys(session.skins).length) welcome.skins = session.skins;
```

**只在有值时才带** —— 从未改过设置的玩家，welcome 与上游逐字相同。

**`server/lobby.js`** 新增两个方法（`welcomeInfo` 之后）：

```js
diySlugOf(session) { /* 房间版本 → slug，无房间用 DEFAULT_VERSION */ }
pickDiyFor(map, slug) { return pickDiyFor(map, slug); }   // 转出 shared/diy.js 的实现
```

**客户端 `public/js/ui/loadoutSync.js`（`installPrefSync`）** —— 补上「拉取」：

```js
// msgType → [welcome 字段, store 键, 规整]
const MAP = {
  'room.loadout':   [['loadout','entries',…], ['ops','ops',…]],
  'room.ownership': [['notOwned','notOwned',…]],
  'room.diy':       [['picks','diy',…]],          // ← 字段名是 picks，store 键是 diy
  'room.card':      [['card',null,…]],
  'room.skins':     [['skins','skins',…]],
};
const offWelcome = net.on('welcome', (msg) => {
  const adopted = __spAdoptFromWelcome(msg);
  revision++; lastSent = null; pendingJson = null; seq++;
  if (adopted) { edited = false; setState('synced'); return; }   // ← 采用后不反推
  schedule(50);
});
```

**`adopted` 时不留 `pendingJson`、直接 `synced`**：否则刚拉下来的值会被
「编辑 → 推送」逻辑立刻推回去，白白多一次往返。

---

##### 为什么换设备在同一局里是好的、在大厅里是坏的

`lobby.js` 的**座位接管**流程（§「更换设备后保存的甄选干员…」）已经把
`SEAT_SETTING_FIELDS`（`loadout/ops/notOwned/diy/card` + `skins`）从旧座位灌进新 session，
所以**同一局换设备**是对的。

但那个流程只在「接管同一个座位」时跑。**新设备登录进大厅、还没坐进座位**时，
`session` 是全新的空对象 → welcome 什么都不带 → 客户端显示本机配置。
这才是玩家报的「物资调配处还是本设备的配置」。

---

##### 检查这套东西有没有坏

```bash
# 服务端是否真的下发（G 门）
grep -n 'welcome.loadout' server/net.js
grep -n 'diySlugOf' server/net.js server/lobby.js
# 客户端是否真的采用
grep -n '__spAdoptFromWelcome' public/js/ui/loadoutSync.js
```

线上验证（浏览器 Console，登录后看一次 welcome）：

```js
// 在 net.on('welcome') 收到的那一帧上，这些键应出现在服务端确有设置时
// loadout / ops / notOwned / diy / card / skins
```

**这次改动 `server/**` 必须重启节点**（2026-12-02 已重启全部 30 个，
`app=0.4.1`，`net.js` / `lobby.js` 的新代码在 node-1/5/15/30 均已确认。

---

##### ⚠ 回归：welcome 的会话视图把「按干员的设置」覆盖成子集（2026-12-03，已修）

玩家「12」反馈**保存的干员调配被还原**。根因是 §9.63 的「采用」这一半写得太宽：

1. `welcome.loadout` 是 **session 上那一局 / 那个内容版本的视图**（按棋盘 id），
   **不是**账号按干员保存的 `byChar`。
2. `__spAdoptFromWelcome` 旧代码无条件 `byChar = null`。下一次 `prepare → migrateSettings`
   就把这份子集当成整份设置、用 **`DEFAULT_VERSION`（第二期下半 / act2）** 的映射重建。
   act3 的棋盘 id 经 act2 映射会缩水 / 串到别的干员 —— 条目数掉到阈值以下。
3. `PUT /api/prefs/loadout` 的 `mass_removal_guard` 于是回 **409**。旧客户端把服务端那份
   （完整旧值）写回 `localStorage` 却**不广播** `sp-prefs-pulled`，游戏页 store 仍是内存里的
   新值 → 界面看着被还原、云端被旧值保护，下一次改动继续推子集、继续 409。

三处一起修（都是**刷新生效**，`matchmaker/**` 还需重启 matchmaker）：

| 位置 | 修法 |
|---|---|
| `public/js/ui/loadoutSync.js` `__spAdoptFromWelcome` | 已有非空 `byChar`（本地 v2 或云端 pullPrefs 已到）时**不采用** welcome 的会话视图；`entries` 由 `refreshViews` 从 `byChar` 重算 |
| `public/js/ui/accountSettingsBridge.js` `adoptCloudSettings` | 只有 `loadout.v === 2` 才用 `byChar`；v1 载荷（只有 `entries`）**绝不**把已有 `byChar` 清成 `{}` |
| `matchmaker/account.cjs` `mass_removal_guard` | 按**载荷形态**计数：v2 数 `byChar`（`entries` 只是旧版本客户端的视图），v1 才数 `entries` |
| `matchmaker/public/account-title.js` `schedulePush` 409 分支 | 写回服务端那份后**广播** `sp-prefs-pulled`，让 store 从 `localStorage` 重读（否则界面与云端分叉、一直重推被拒绝的数据） |

**为什么 409 一定是 `mass_removal_guard` 而不是 `version_conflict`**：409 紧跟在一次
`GET /api/prefs`（版本已重新同步）之后，`baseVersion` 是对的。线上取证：1527 在
`2026-12-03 06:19:44` 保存 v111（200），随后 4 次 409，响应 1773 字节 = 完整旧 loadout 回显。

**验证**：

```bash
node --test test/ui/loadout-welcome-canonical.test.js test/ui/account-settings-sync.test.js
```

`test/ui/loadout-welcome-canonical.test.js` 复现「welcome 带子集 → 不得覆盖已有 byChar；
全新设备仍要采用」；`account-settings-sync.test.js` 锁住 v1 不清 `byChar`、409 要广播、
guard 按形态计数。

> 仍有遗留（未在本次修）：`migrateSettings` 始终用 `DEFAULT_VERSION` 的 map 迁移。
> 全新设备在 act3 下没有云端 `byChar`、只能采用 welcome 时，仍会走 act2 映射。
> 已有云端 `byChar` 的玩家不受影响（第 1 条会跳过采用，`migrateSettings` 也提前返回）。

---

##### 全量排查：不止玩家 12；已受损账号的恢复（2026-12-04）

上面这条修复只**止住新增损坏**，不会把已经写坏的云端 `byChar` 变回来。维护者要求
「检查是不是所有玩家都修复了」，于是用每日整库备份（`backups/stronghold-2026120{2,3,4}-0400.sql`）
对比线上 `user_prefs(domain='loadout')`，按下面的**指纹**找出同一次损坏：

- `payload.entries` 仍是 **act3 的棋盘 id**（用 act3 映射能还原出玩家原来的干员集合）；
- `payload.byChar` 却等于这些棋盘 id 经 **act2 映射**得到的另一批干员（串位）；
- 与损坏前的 `byChar` 交集很小（不是正常的增删）。

**第一轮（每日快照指纹）**：找到 **22 个账号**。其中 `#2628` 当时因条目数已自行长回
（78 > 损坏前 73）被误判为「玩家自己改的」而暂缓，其余 21 个从**最后一份损坏前快照**恢复。

**第二轮（更锐利的指纹，必须补做）**：第一轮的指纹要求
`byChar == 恰好 act2map(entries)`，遇到两种损坏形态会漏：

- `byChar` 是 `act2map(entries)` 的**超集**（玩家发现串位后又手动补了一部分正确干员，如 `#2628`）；
- 条目数对不上、但 `entries` 仍是 act3 视图、`byChar` 仍是串位干员。

改用**模块归属**判定，不依赖条目数：`entries` 里某条的 `module`（如 `uniequip_002_ghost`）
在 act3 数据里属于**另一个干员**；若 `byChar` 里是该棋盘 id 的 **act2** 干员、且没有这个
**act3** 干员，就是损坏。这个判据对正常 act2 行不会误报（正常行里 `module` 属于 act2 干员）。
据此又补出 **`#1849` `#2510` `#1756` `#1961`**，并重新确认 `#2628` 也是损坏。

**恢复口径（第二轮修正了第一轮）**：损坏行的 `entries` 是**玩家当前真实的 act3 视图**
（`prepare` 发的是 `sanitizeEntries(entriesView(byChar, 当前版本 map))`），比多天前的
每日快照更接近玩家现状。因此以 `entries` 为准重建：

```text
newBy = { 最后一份健康快照里「不属于 act3 映射」的干员（跨版本保留） }
      ∪ entriesToChar(损坏行的 entries, act3 映射)
```

第一轮只用了旧快照的 `byChar`，18 个账号各缺 1–5 个真实 act3 干员，已按上式补正。
每行写回时 `version = 当前 + 1`（`pollPrefVersions` / 下次 `pullPrefs` 自动拉回），
且用 `UPDATE ... WHERE version=?` 乐观锁，命中后才算成功。最终 **27 个账号**全部恢复：

```text
#41 #227 #254 #388 #492 #1220 #1271 #1358 #1516 #1527 #2095 #2102 #2231
#2518 #2576 #2613 #2614 #2615 #2668 #2703 #2761 #2662
#1849 #2510 #2628 #1756 #1961
```

- `#2662`：快照前的状态已过期，按它自己的损坏行 `entries` 还原（4 个真实干员），并保留 `ops`；
- `#2628`：当前 `byChar` 78 = 48 个 act2 串位干员 + 30 个正确 act3 干员，还原为 48 个真实 act3 干员；
- `#1756`：12-03 快照本身已在损坏窗口内（`2026-12-02T15:15Z`），改用**最后一份健康快照**（12-02，11-06）；
- `#1961`：三份快照都健康（`v123`），但窗口内写成了 `v143` 损坏行，按健康快照恢复；
- 恢复前逐行备份现值（含旧 `version`）到
  `backups/loadout-repair-<UTC>.json`（第一轮）、`loadout-repair-refine-<UTC>.json`（补正）、
  `loadout-repair-2662-<UTC>.json`、`loadout-repair-extra-<UTC>.json`（`#1849/#2510`）、
  `loadout-repair-2628-<UTC>.json`、`loadout-repair-1756-1961-<UTC>.json`。

**最终复核**：恢复后的 27 行逐行回读 —— `entries` 经 act3 还原的每个干员都在 `byChar` 里、
choices 一致、且不再满足 `byChar == act2map(entries)`，**27/27 通过**；全库重新跑模块归属扫描，
**损坏命中 0**。窗口内还有 3 行带 `byChar == act2map(entries)`（`#2712 #2766 #2767`），
但它们的 `module` 全部属于 **act2** 干员（`act3Owned=0`），是**正常 act2 玩家**，未动。

> 无法与「玩家主动清空」区分的少数账号（如 `#1` 23→1、`#2669` 3→0）**没有自动改**；
> 若玩家再反馈，先看 `backups/` 里损坏前那份再人工确认。

**修复是否覆盖到全部玩家**：这次是客户端文件，30 台节点逐台取 `/js/ui/loadoutSync.js`
与 `/js/ui/accountSettingsBridge.js` 的 SHA-1 都是同一份（`3cb01b9fb204` / `33b4c6b0b3dc`）。
有 4 台 `/healthz.build` 与其余 26 台不同，是 `computeBuildTag` 把**本进程实际服务的
`data/versions/<slug>`**（`servedVersionDirs`）算进指纹造成的，不是客户端文件旧了 ——
上面两个文件的哈希 30/30 一致即为证据（另见本节附「`/healthz.build` 是启动快照」）。

> 遗留未修：全新设备 / 清了 `localStorage`、云端有 v2 而 welcome 先到的那一小段竞态里，
> `byChar` 仍可能先被会话视图按 act2 映射出来再推送。它依赖「welcome 先于 pullPrefs」，
> 本次没有改（避免动到「新设备从 welcome 取设置」的功能）；以后再出同类反馈先查这条。

---

##### 加固：会话视图只能按它自己那个内容集还原（2026-12-04）

上一版留下的两条竞态已收口（都是**刷新生效**，不涉及服务端 / matchmaker）：

1. welcome 的 act3 会话视图仍可能经 `migrateSettings` 的 `DEFAULT_VERSION`（act2）映射变成 `byChar`；
2. `pullPrefs` 若在 `installAccountSettingsBridge()` **之前**就落盘并广播完，那一次事件没人听，
   store 会一直显示**这台设备**的本机配置。

| 位置 | 加固 |
|---|---|
| `public/js/ui/loadoutSync.js` `adoptedViews` | welcome 采用的 `entries` / `notOwned` 按**引用**记住它来自哪个内容集（`welcome.loadoutCs` / `notOwnedCs`） |
| `migrateSettings` | 只在这份视图所属内容集 == 屏幕上数据的内容集（`shownContentCs()`）时，用**那个内容集自己的映射**还原；对不上就保留视图、不落盘，**绝不**使用 `DEFAULT_VERSION` 的映射 |
| `setEntries` / `setNotOwned` | 编辑同样按视图所属内容集映射；对不上时保留视图、不写 v1；`persistLoadout` 也不把 welcome 视图写成 v1 |
| `installPrefSync` `hold` | 内容集对不上的 welcome 视图**不推送**（避免拿别的版本的棋盘 id 去当前数据里 sanitise / 落库） |
| `public/js/ui/accountSettingsBridge.js` | 装上监听后**立刻** `adoptCloudSettings()` 一次：云端拉取早于安装也不会停在本机旧配置 |

**为什么这样能杜绝串号**：act2 / act3 的 chess id 有复用（`chess_char_1_02_a` 在两个版里
是不同干员）。只有「这份视图生成时用的内容集」与「现在屏幕上这份数据」是同一个时，
`shownCharMap()` 才是它的映射；其余情况一律不用来重建 `byChar`，宁可等它自己的数据到了再还原。

**验证**：

```bash
node --test test/ui/loadout-welcome-canonical.test.js test/ui/loadout-charid.test.js test/ui/account-settings-sync.test.js
```

`loadout-welcome-canonical.test.js` 新增：匹配内容集时按**它自己的映射**还原（不串位）；
不匹配时 `byChar` 保持 null、不落 v1、不推送；bridge 安装即重读 localStorage。

---

##### 与 §9.61 / §9.62 的区别

| 节 | 内容 |
|---|---|
| §9.60 | 素材**地址**同源化 |
| §9.61 | 素材**内容**必须与官方一致（+ 缓存指纹） |
| §9.62 | 对局内**层级**的合法偏离清单 |
| **§9.63** | 玩家**设置**的跨设备同步（welcome 缺「拉取」半边） |

---

#### 9.64 场景纹理「引用了但没登记」→ 贴图静默消失（2026-12-02，已修 + 已加闸门）

**一句话**：`render/board3d/load.js` 从 `scene.json` 的 `materials` 里收集纹理名，
再用 `assets.localUrl(group, name)` 换 URL。**`localAssetUrl` 查不到清单条目就返回
`null`，图片不加载，那一层贴图直接消失** —— 不报错、不 404，画面只是「看起来不对」。

---

##### 现象（玩家 2026-12-02）

「两张雪地图（`act3autochess_m09` / `m11`）特别亮，原版没有这个问题」，截图里地板
**白得刺眼**、几乎没有纹理。

---

##### 排查路径（靠运行时数据定位，不要猜）

```js
// 场景包在 board3d.scenePacks（不是 board3d.pack —— 那是棋盘图集）
const b = globalThis.__SP_VIEW__.raw.debug.board3d;
const pack = [...b.scenePacks.values()][0];
console.log('images keys =', Object.keys(pack.images));   // ['tex','data','lm','env']
console.log('tex  =', Object.keys(pack.images.tex));      // 反照率 + emission
console.log('data =', Object.keys(pack.images.data));     // normal + gloss
console.log('lm   =', pack.images.lm.map(x => x ? `${x.width}x${x.height}` : null));
```

实测输出：

```
lm   = ['2048x2048']                              ← 光照图正常
tex  = [TX_icewild_E, TX_wild_common_A, TX_icewild_common_E]
        ↑ 没有 TX_icewild_A_opaque_rgb —— 而 scene.json 里两个材质的 `map` 都是它
```

**`lm` 正常、`tex` 缺主反照率** ⇒ 地板没有颜色，只剩 `uAmbient = 0.5` 照亮 ⇒ 全白。

再查清单：

```
TX_icewild_A_opaque_rgb   local-assets.json 里 (无)     ← 没登记
文件本身 /assets/local/scene/tex/…webp → 200, 1847 KB   ← 文件在
```

**文件在、清单没登记、代码取不到 —— 静默跳过。**

---

##### 根因

```js
// render/board3d/load.js
const namesOf = (...keys) => [...new Set(Object.values(mats).flatMap((m) => keys.map((k) => m[k])))];
const names = namesOf('map', 'emissionMap');          // scene.json 引用的纹理名
Promise.all(names.map((n) => img(url(SCENE_TEX_GROUP, n))));
...
names.forEach((n, i) => { if (texList[i]) tex[n] = texList[i]; });   // 取不到就跳过
```

它**默认「`scene.json` 提到的每个纹理都在清单里」**。2026-12-02 批量替换
`local/scene`（§9.61）时只更新了清单里**已有的**条目，没检查 `scene.json` 引用了哪些。

`TX_icewild_A_opaque_rgb` 是官方较新加的**兼容贴图**：`TX_icewild_A` 的 alpha 通道
是 0（雪地地板反照率），官方给了一份「零 alpha → RGB」的补丁版本，`scene.json` 的
`map` 改为指向它。我们的清单是旧版生成的，没有这个 key。

**同批共缺 4 个**：

| key | 影响 |
|---|---|
| `TX_icewild_A_opaque_rgb` | 雪地（m09 / m11）反照率 → 整片发白 |
| `TX_trap_196_cnnon_D/M/N` | 攻城炮陷阱（m10 / m12） |

---

##### 修复与闸门

**修复**：把 4 条补进 `data/local-assets.json` 的 `scene/tex` 组（`count` 3403 → 3407），
`path` 用 `.webp`（体积小），`w/h` 从对应的 `.png` 的 IHDR 读出。

**闸门**（新工具）：

```bash
node tools/check-scene-refs.mjs        # SP_ROOT 或仓库自身
# 退出码 0 = 一致；1 = 有缺失；2 = 找不到素材/清单
# --json 输出机器可读结果；--root <部署根> 指定根目录
```

它检查三件事：

1. 每个 `local/scene/<stage>/scene.json` 里 `map` / `emissionMap` / `normalMap` /
   `glossMap` 引用的纹理，是否都在 `scene/tex` 组里登记、且文件存在；
2. 每个 stage 自己的 `scene` / `bin` / `lm{i}` / `env` 是否登记且存在；
3. `map/*` 棋盘图集组的每条登记，文件是否真的在磁盘上。

**当前结果**：`检查了 391 个引用` → `✓ 场景与棋盘的素材引用全部已登记且文件存在`。

---

##### 什么时候要跑

- **换过/重新提取 `local/scene`、`local/map` 之后**（这是本次的触发条件）
- 升级上游后（它的 `scene.json` 引用的纹理名可能变）
- 玩家报「某张地图看起来不对 / 某块地板没有纹理 / 特别亮或特别暗」时

**顺带**：`local/fx` 有自己的清单（`data/local-fx.json`，§9.61-三），
这个工具不覆盖它；两边的「引用 vs 登记」规则相同。

---

##### 与 §9.60 / §9.61 的分工

| 节 | 管什么 |
|---|---|
| §9.60 | 素材**地址**同源化（外链 → 本站优先） |
| §9.61 | 素材**内容**与官方逐字节一致 + `assets/**` 的缓存指纹 |
| **§9.64** | 素材**引用关系**：`scene.json` 提到的纹理必须在清单里登记，否则静默消失 |

三条都要过：地址对、内容对、引用对。**缺任何一条，画面都不对，而且都不报错。**

---


---

### 9.65 关停对外服务与测试实例（2026-12-03）

维护者要求「测试版可以关闭了，然后关闭对外公开」。本次做了两件事，**都是可逆的**。

#### 1. 关闭官方 0.4.1 测试实例（3102）

那是 `_pkg041\Stronghold-Protocol` 用**裸 node** 起的对比实例（`node server/index.js`），
**不在 pm2 里**，关掉不影响 30 个节点：

```powershell
# 先确认 PID 归属，别误杀节点
Get-NetTCPConnection -State Listen -LocalPort 3102 | ForEach-Object {
  Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)" | Select-Object ProcessId, CommandLine
}
Stop-Process -Id <PID> -Force
```

#### 2. 关闭对外公开（停 nginx）

**只杀 nginx 进程是不够的**：`SP-Stack-Watchdog` 每 **2 分钟**跑一次，
发现 nginx 不在就 `schtasks /Run /TN "SP-Nginx-Start"` 把它拉回来
（`deploy\_stack-watchdog.ps1` 第 44–65 行）。`SP-Nginx-Start` 本身又是**开机自启**（SYSTEM）。
所以必须按顺序做三步：

```powershell
# ① 禁用开机自启
schtasks /change /tn "SP-Nginx-Start" /disable
# ② 停掉并禁用看门狗（否则 2 分钟内 nginx 复活）
schtasks /end    /tn "SP-Stack-Watchdog"
schtasks /change /tn "SP-Stack-Watchdog" /disable
# ③ 停 nginx（SESSION 0 的进程用 -s quit 会 Access denied，直接强杀）
Get-Process nginx -ErrorAction SilentlyContinue | Stop-Process -Force
```

验证（**必须等过 2 分钟**，否则看不出看门狗是否还在拉）：

```powershell
Start-Sleep -Seconds 150
Get-Process nginx -ErrorAction SilentlyContinue          # 应为空
Get-NetTCPConnection -State Listen -LocalPort 80,443     # 应无输出
```

实测：等 150 秒后 nginx 仍为 0 个、80/443 未监听、`SP-Stack-Watchdog` 状态 `Disabled`。

#### 影响范围

| 项目 | 状态 |
|---|---|
| 公网 `stronghold.luobomiao.love`（80/443） | **不可访问** |
| 30 个节点（3001–3030）的 `healthz` | 正常，`30/30` |
| matchmaker（3090） | 正常 |
| 官方 0.4.1 测试实例（3102） | 已关闭 |

本机与内网仍可直接访问节点端口；只是没有公网入口。

#### 恢复对外

```powershell
schtasks /change /tn "SP-Nginx-Start" /enable
schtasks /change /tn "SP-Stack-Watchdog" /enable
schtasks /run    /tn "SP-Nginx-Start"
```

`SP-Stack-Watchdog` 恢复后会在 2 分钟内自愈；也可以手动 `/Run` 立即拉起。

#### 注意

- 看门狗注释里提到的 `data\watchdog-disabled` 标记**脚本里并没有真的读**（只写在注释第 51 行），
  不要以为放那个文件就能停掉看门狗 —— 本次是用**禁用计划任务**做到的。
- `nginx-autoban.ps1`、`nginx-reload.ps1`、`restart-watch.ps1` **都不会启动 nginx**
  （只读日志 / 只 reload / 只管节点），所以不需要动它们。
- 关站期间 `SP-LetsEncrypt-Renew` 会失败（证书续期要过 80 端口校验），
  长期关站前需要留意证书到期时间；短期关停无影响。

---

### 9.66 只允许域名访问，禁止 IP 直连（2026-12-03）

维护者要求「https://103.40.13.71/ 不能访问，只开放域名访问」。

#### 为什么会漏

用 IP 直连时 `Host` 是 IP，不匹配任何 `server_name`，nginx 会把该端口的
**default_server** 拿去服务它。改造前 443 没有 default_server，于是
「唯一那个配了域名的 server 块」被当成了默认 —— 用 IP 也能拿到 200 和整个站点。
80 端口同理（它的 default_server 就是域名块）。

#### 改法

给 80 / 443 **各补一个 `server_name _` 的 default_server**，非本站域名一律 `return 421`；
原来的域名块去掉 `default_server` 变成普通监听。

```nginx
server {
  listen 80 default_server;
  server_name _;
  # root 指向部署根的 acme 目录（本机即 D:/Stronghold-Protocol/acme，见 tools/acme/renew.cjs）
  location /.well-known/acme-challenge/ { root <部署根>/acme; try_files $uri =404; }
  location / { return 421; }
}
server {
  listen 443 ssl default_server;
  http2 on;
  server_name _;
  ssl_certificate     ...fullchain.pem;
  ssl_certificate_key ...privkey.pem;
  ssl_protocols TLSv1.2 TLSv1.3;
  location / { return 421; }
}

# 原来的块只去掉 default_server：
server { listen 80;  server_name stronghold.luobomiao.love; ... }
server { listen 443 ssl; server_name stronghold.luobomiao.love; ... }
```

为什么用 **421** 而不是 444 / 403：421 `Misdirected Request` 的语义正是
「这个请求被送到了不该处理它的服务器」，排查时最清楚；它也是正常 HTTP 响应，
不会被客户端当成网络故障反复重试。

#### ⚠ 证书续期没有被误伤

`tools/acme/renew.cjs` 走 **http-01**，token 写到部署根的 `acme/` 目录。
校验请求的 `Host` 是**域名**，仍落到域名块，`/.well-known/acme-challenge/` 照常可用。
IP 的 default_server 里也保留了这个 location，作为将来 (Host 被改写成 IP) 的兜底。

#### 生效方式：必须走计划任务，不能直接 `-s reload`

nginx 由 **SYSTEM（Session 0）** 持有，当前登录用户发信号会失败：

```
nginx: [error] OpenEvent("Global\ngx_reload_xxxx") failed (5: Access denied)
```

正确做法（走 SYSTEM 的计划任务）：

```powershell
# 在部署根执行（%SP_ROOT% 即 D:\Stronghold-Protocol）
nginx\nginx.exe -p nginx -c conf/nginx.conf -t      # 先验语法
schtasks /run /tn "SP-Nginx-Reload"                 # SYSTEM 权限 reload
```

`tools/nginx-reload.ps1` 会顺便输出「nginx 进程数」和「HTTPS 首页」两行校验。

#### 验证

| 请求 | 结果 |
|---|---|
| `https://103.40.13.71/`（IP） | **421** ✓ |
| `https://stronghold.luobomiao.love/`（域名） | **200** ✓ |
| `/mm/api/auth/captcha`、`/mm/api/announcements` | 200 ✓ |
| `/.well-known/acme-challenge/` | 404（location 命中，续期可用） ✓ |
| 30 个节点 `healthz` | 30/30 ✓ |

改动前的配置备份在 `nginx/conf/nginx.conf.bak-nodirectip-20261203-012200`。

---

### 9.67 上游 0.4.2 合并（2026-12-04/05）

**结论：合并完成，功能零丢失；六套测试 0 个新增失败，闸门全绿。** 基线（合并前）ui 2246/14 · render 1492/17 · match 2471/154 · persist 146/0 · net 5/0 · dashboard 8/0 → 合并后 ui 2312/13（还修好了 versions 那条）、render 1521/17、match 2477/154（数字比基线更好），persist/net/dashboard 不变。golden 快集 9/9（roster-009 按 0.4.2 规则重录）。

#### 合并方式（网络不可用时的可靠做法，记下来）

`ghfast.top` 与直连 `github.com` 全部连接重置，`git fetch` 无法使用。做法：

1. 用维护者提供的官方包 `安装包\Stronghold-Protocol-0.4.2.tar.gz`（GitHub tag 归档，根树 sha 校验一致）。
2. `git worktree add tmp\up042wt --detach 3af8a386d`（0.4.1 官方树）→ tar 覆盖 → `git add -A` → 提交。
3. **`git rev-parse HEAD^{tree}` 必须等于上游 0.4.2 根树 `31c12aa6a3eb7ecea7e8480e8930fb82c2a70526`**——这是「合成树=官方树」的一锤定音判据（本地 commit `3180640e3`，真实上游提交 `41776f6cc7b644a809ea5133502fdd92b9baf5cc` 记录在案）。
4. `refs/remotes/upstream/master` 更新到合成提交（否则 audit-css-gaps 这类按 upstream/master 对比的闸门全是假警报）。
5. `git merge --no-ff synth-upstream-042`：冲突候选 114（双方都改）→ **真实冲突 34 个**，逐文件手解（见下）。
6. ⚠ GitHub compare API 的 files 数组**分页上限 300**——0.4.1→0.4.2 实际是 **329** 个文件；以本地 `git diff 3af8a386d <synth>` 为准。

#### 34 个冲突的处置（速查）

| 文件 | 处置 |
|---|---|
| CSS 配色行（components/emotes/briefing/draft/guide/result） | **全部取上游**（0.4.2 是「字面量+同属性 color-mix 兜底」的主题跟随模式；本服早年 var(--mint-500-rgb) 形式弃用，§9.59-2 正好说过） |
| title.css | 两边都留（本服备案号块 + 上游新行） |
| game.css `.team__ai` | 上游 z-index:3 + 本服 `.team__ai--offline` 掉线接管徽章（两边合并） |
| game.css `.gm__effects` | **整块取上游**（0.4.2 的 --gm-cd-foot 方案），本服 2026-11-08 flex 方案废弃、.effects 手机滚动上限保留（见下「效果栏」） |
| game-reghud.css 手机媒体查询 | 本服块保留（维护者 2026-11-20 手机商店贴右/大卡片），上游 #1025 的 toolbtn 尺寸帽插在共享 44px 组之前 |
| game.js（hud 根） | 本服深潜五件套 + Danmaku 保留，hud div 加上游 `style=${cdFootStyle}` |
| lobby.js | 本服已把 ProtocolSelect/ClassicProtocol/regRows 挪走 → 冲突位**保持空**；`cover="full"` 补到本服自己的副本上（三处），`data-covered` 属性按上游删除 |
| gameLogic/settings | 本服 confirmDestroy + 上游 themeOwnUi（默认 true）都保留 |
| ShopCanvas/stagePreview/diyCheck 的 import | hooks 一律 `.v2`；上游新命名的 useMemo/Fragment/Img/profMarkUrl 补进导入 |
| bondStrip | BondPopup 签名 = 本服 echo/echoBanned/meId + 上游 dimUnowned；成员卡 dim=上游式 + 红色 ✕（禁用盟约成员重新列出） |
| bandDraft | allowedBands 签名 `(bands,modeType,disableDuckLord=false,modeId=null)` + 第三参字符串视为 modeId 的兼容（上游测试按三参调用） |
| main.js | 本服 AutoRemount 保留；app-bg 移到 Screen 后（上游层级，cover.test 断言） |
| server/lobby.js | 本服观战重做整块保留；上游「离开本房对局不能观战本房」守卫**撤下**（与本服深潜公开房语义相反）；**顺带删掉 0.4.1 合并残留的旧流程尾巴**（见下） |
| server/match/gamedata.js | timeoutBandId = 上游 #1048 的 bandAllowed 链 + 本服鸭爵禁令（[…].find → bandAllowed && 非 band_ducklord） |
| op-haruka.js | 上游 lifesteal 排除 + 本服 heal↔damaged 重入守卫 |
| data/assets.json | 取本服（生产生成），随后**并进上游新增的 52 个叶子键**（见下） |
| test/、golden、README | 测试判据=上游；golden diy.json 取上游后重录 |

#### 合并复核时抓到并修掉的 0.4.1 遗留 bug（生产一直在跑的问题）

1. **`spectate()` 拼接残留**：0.4.1 合并时本服观战重做流程后面还挂着 base 的旧尾巴（solo 判定、`(room.maxSpectators ?? MAX_SPECTATORS)` 满员判定、`removeMember`、二次 `spectators.push`）→ 普通观战把自己 push 两遍。本次删掉旧尾巴；上游新守卫与之冲突一并撤下（有 `echo-public-queue` 测试锁语义）。
2. **main.js app-bg 次序**：0.4.2 要求 Screen 在前、app-bg 在后（层级：全屏 cover 盖住 screen）。

#### 0.4.2 带来的结构变化（本服已跟随）

- **效果栏方案变更（维护者注意）**：0.4.2 上游把 .gm__effects 改为绝对定位 + `--gm-cd-foot`（官方主题的倒计时/就绪脸抬高列下沿，ui/prefab/hud.js countdownFoot）。本服 2026-11-08「排进顶栏右列」方案**已废弃**，改用上游方案；.effects 的 `max-height: min(26vh,3.6rem)` 手机滚动上限（2026-12-01 诉求）保留。game.js 的 effects div 在 .gm__hud 根、**不再有 effectsSlot**；本服 .gtop__right 里的暂停/就绪不受影响。§9.62 的效果栏偏离条目以此替代。
- 自制界面跟随主题（themeOwnUi，默认开）：本服新增样式里残留的旧调色板字面量（深潜/接管徽章/队伍面板等 12 处）逐条补了同属性 color-mix 兜底；own-ui-theme 测试的 components.css 白名单改为**按声明片段匹配**（本服行号必然漂移）。
- 奖励牌头 `.rwtag` 宽度必须与卡同式（否则奖励行比普通行宽，上游 shop-reward-row 几何不变式）。
- Modal 新 `cover="full"`（全屏 cover 机制，ui/cover.js 新文件已 .v2 化并登记进 client-vendor-v2-paths）。
- 新版本 v3_1_1「第三期下半」随 data/ 整包进来；大厅默认版本切换由上游 versions.js 处理。

#### 数据与生成物

| 项 | 处理 |
|---|---|
| `data/assets.json`（repo 与 shared/data 同步） | 并进上游新增 52 叶子键：镜匠/截云/莫菲丝的 chars、skills、audio（cn/jp/en/kr/sfx/pools）、强化敌人 enemy_1405/1409 与 token_10073_morphs_ghost、mod alc-y；`hash` 用 `tools/assets/manifest.mjs contentHash` 重算（客户端以此做缓存版本） |
| `data/char-names.json` | `node tools/build-char-names.mjs` 重生成（370 条）；**生成器加了兜底**：.cache 官方数据表（随提取时点固定）没有的 id 从 `data/versions/*/backups.json` 的 `units[].name` 取名（莫菲丝即此路径）。voice-roster-names 测试恢复绿 |
| `test/golden/roster.json` | roster-009 snaps 按 0.4.2 规则重录：`node tools/golden.mjs --update --only roster-009`；package.json 补上上游的 `golden` / `golden:update` script |
| `public/assets/local/themes/<id>/theme.json`、`public/assets/local/fx/index.json` | **仍是 0.4.1 客户端提取物**：bond-tint（无 skinLightColor）与 vfx-bdhkgt（无 bdhkgt 条目）对它们跳过；用 0.4.2 客户端重新提取（`local-extract`）后这些覆盖自然恢复 |

#### 数据侧注意（部署时）

- `data/` 是 30 节点共用 junction：assets.json/char-names.json 的更新**改 shared/data 即全节点生效**（本次两文件已按「本站优先」原则并集，hash 已重算）。
- `MANIFEST` 无变化；`UPDATE.json` 是打包专用文件，不进 git。

#### 测试与闸门（最终）

```
七条闸门：未进补丁 0 · 24/24 功能 · 分仓干净 · check-imports 3 条既有注记 · 具名导入 0 · vendor 单实例 · CSS 缺口 0
i18n 四语 3595/3595 = 100%（本服 ko 并集 3818 键）
client-undefined-symbols：过（CSSAnimation 加入 eslint-no-undef 白名单）
golden（快集）9/9
六套：ui 2312/13 · render 1521/17 · match 2477/154 · persist 146/0 · net 5/0 · dashboard 8/0
      —— 13/17/154 条全是升级前就红的存量项（对照基线逐名核对，0 个新增），ui 还比基线少 1 条
docs-consistency + docs-paths 32/32
```

#### 症状速查增补

| 症状 | 最可能的原因 | 去哪看 |
|---|---|---|
| compare API 只有 300 个文件 | 分页上限（实际 329） | §9.67 合并方式 |
| audit-css-gaps 全线假警报 | refs/remotes/upstream/master 还指着旧版本 | §9.67 第 4 步 |
| official 主题素材类测试红了 | 本地提取物还是 0.4.1 客户端的（theme.json 无 skinLightColor / fx index 无新条目） | §9.67 数据侧 |
| 观战席出现两条同账号记录 | 0.4.1 遗留 spectate 旧流程尾巴（已修） | §9.67 遗留 bug 1 |
| 对局内效果栏/暂停按钮压住 | 效果栏方案换成上游 --gm-cd-foot 了 | §9.67 效果栏 |

#### 0.4.2 上线结果（2026-12-05 00:30 前后）

| 步骤 | 结果 |
|---|---|
| 镜像 node-1（server/shared/public/js… + css/i18n 穿透 shared） | 完成；`deploy/check-node1-drift.mjs` 放行项之外 0 差异；server 全树 621 文件 hash 抽验 0 漂移 |
| sync-nodes --apply（node-2..30） | 复制 3103 个文件，复检 **共 0 处差异** |
| data 切换 | `shared/data`：assets.json（+52 键、voiceChars/voiceJpChars=248、hash 重算）、char-names.json（370 条）、v3_1_1/ 16 文件、v3_1 config/waves、card-roster——全部 additive，旧代码兼容，即时生效 |
| 滚动重启（§9.9 纪律） | rolling-restart（手动 3 轮 + 每 30 分钟计划任务）：空房节点全部转 0.4.2；**node-1 带对局（rooms=1 matches=1）按纪律暂缓**，计划任务等它空闲后自动转 |
| 健康抽查 | node-2..30 `healthz app=0.4.2`；日志：`[versions] act3autochess@V3_1_1 (第三期下半, default)`、`v3_1_1 data loaded (16 files)`、`[persist] checkpoints on`；**重启后 error 日志无新条目**（文件尾全是升级前时间戳的旧条目） |
| HTTP 抽查 | /data/assets.json、/data/char-names.json、/data/versions/act3autochess-v3_1_1/config.json、/js/ui/cover.js、/js/screens/game.js、/i18n/{en,ja,ko,zh-TW}.json 全 200（cover.js 已是 .v2 引用版） |


#### 0.4.2 资源补齐与精二立绘（2026-12-05）

| 项 | 结果 |
|---|---|
| 更新包资源 | `Stronghold-Protocol-v0.4.2-update.zip` 的 `public/assets` 共 1165 文件 / 206MB；与 `shared/assets` 比对缺 318 个（新干员语音/立绘/spine、5 首 BGM、新特效与官方 fx 索引），全部拷入后复检 **1165/1165 一致，缺 0、不同 0**（复制 320 个 / 28MB，其中 2 个 `local/fx/{index,textures}.json` 用官方 0.4.2 版替换，旧版备份在 `backups/pre-upgrade-20261204/fx-index-before-042`） |
| 新干员精二立绘 | 镜匠 `char_4169_caledo` / 截云 `char_4078_bdhkgt` / 莫菲丝 `char_4152_morphs` 的 `portrait_2`、`avatar_2` 随更新包已就位；另从官方资源镜像（yuanyan3060 / fexli，经 gh-proxy 与 raw）下载同名精二立绘与头像比对，**6/6 与更新包 sha256 完全一致**；副本与待上传清单在 `skin-upload/missing-e2-042/`（`upload-list.txt`） |
| 资源站兜底 | 资源站 `assets.luobomiao.love` 对上述 3 位新干员的精二图仍返回 404（旧干员 200）——本服改为本地优先，`/assets/char/(portrait|avatar)/…_2.png` 实测 200；把 `skin-upload/missing-e2-042/` 上传到资源站后回源同样可用 |
| 测试 | `test/assets-season-music` 的「计划化赛季音乐」用例对 `.cache` 官方 gamedata 增加了「无 act3autochess_boss bank（0.4.1 客户端）则跳过」的条件（同 fx/主题的缓存代差口径）；资源/语音/fx 相关测试 18 过 1 跳过 0 失败 |


#### 公告板：0.4.2 公告与「真实来源」坑（2026-12-05）

- **公告板的真实数据源是服务器根目录的 `content/announcements.json`**：`matchmaker`（`/mm/api/announcements`，默认 127.0.0.1:3090）每次请求直接读 `SP_ROOT/content/announcements.json`（`server.js` 里 `readFileSync(ROOT_DIR/content/announcements.json)`），客户端 `cache: no-store`。改完立刻生效，不需要重启 matchmaker。
- `repo-sync/content/announcements.json`、`node-1/content/...` 与 patcher 快照只是**源/备份**：只改仓库不会出现在玩家公告板上（本次就踩了这一步——仓库里 0.4.2 公告早已写好，线上根文件还是 0.4.1 那条）。
- 本次处理：把仓库版本（16 条、`服务器已同步至 0.4.2 版本` date 2026-12-05 置顶，旧 0.4.1 公告保留为历史）同步到 `D:\Stronghold-Protocol\content\announcements.json`；`/api/announcements` 本地 3090 与公网 `https://stronghold.luobomiao.love/mm/api/announcements` 均验证为 16 条、0.4.2 在首条。
- 登录横幅是另一个文件 `guard/announcement.json`（单条，enabled=false 时整条关闭）；本次未启用。


### 9.68 观战出现「两个自己」与一人多席位（2026-12-05）

**现象**（维护者观战 HTMN）：进去看到两个「自己」，退出后还剩一个；担心同一账号两条记录会堵住开始。

#### 根因（两层，先后都命中了）

1. **0.4.1 的 spectate 双 push（旧代码，node-1 当时还在跑）**：0.4.1 合并时本服观战重做流程后面残留了 base 的旧尾巴（`solo`/满员判定、`removeMember`、第二次 `spectators.push`）。普通观战会把同一人 push 两次；退出时 `removeMember` 只清一条，于是「还剩一个」。已在 0.4.2 合并提交 `cf65eeecd` 删除旧尾巴。**HTMN 在 node-1，重启后自动生效**（node-1 当时带对局，按 §9.9 暂缓）。
2. **0.4.2 新代码里还有一条「座位 + 观战」路径**：玩家在对局中离开后，座位以 `left=true` 留在 `seats` 里（给重连/结算）；此时再去观战**同一间房**，旧逻辑会**再挂一条观战席** → 界面两个自己；退出后座位那条留下。上游 0.4.2 的守卫能挡（`room.seatOf || room.spectatorOf`），但它被放在了我们重做流程的 push **之后**，会先看到刚插入的观战席而误拒（并把那一条留下）——所以当初只能撤下。现在把等价守卫放在**去重/push 之前**，并按「身份」判定。

#### 修复（`server/lobby.js`）

| 项 | 做法 |
|---|---|
| 统一身份判定 | 新增 `_sameIdentity(session, entry)`：**accountId → 会话反查 accountId → 游客 reconnect token**，绝不按名字（重名玩家必须都能进）。`accountRoomConflict` 对无账号身份（游客/令牌在途）也补上 token 匹配 |
| 观战前拦座位 | `spectate` 在去重前检查：这间房里已有**同一身份的玩家座位**（含对局中离开留下的 `left` 座位）→ `ROOM_STARTED` 拒绝，**不插入任何观战行**；要回房请走 `room.join` / `account.resume` 接管 |
| 观战席可接管 | 同账号在这间房已有观战席（刷新/换设备/旧会话遗留）→ 撤掉旧行、按当前会话重新落座（以前直接 `SESSION_IN_USE`，旧席既进不去也撤不掉） |
| 清理断线观战席 | 新增 `dropStaleSpectators()`：与 `dropStaleAccountSeats` 同口径清掉同一身份在任意房间的断线观战席（旧会话仍在线绝不动） |
| 观战转玩家 | `join` 落座前 `_purgeIdentitySpectators`；同账号「座位/观战」冲突分别按接管/撤离处理；`becomeSpectator` 转观战前也清重复行 |
| 离房/被踢 | `removeMember` 无论离开的是座位还是观战席，都清掉同身份的其它遗留观战行（直接针对「退出后还有一个我」） |

#### 回归测试（`test/match/spectate-identity.test.js`，8 条全绿）

同会话重复观战 1 条；同账号新会话接管观战席 1 条；游客同 token 刷新 1 条；座位（含 left）在场时拒绝观战且不新增行；观战转玩家只留座位；同账号先观战后加入仍 1 条、两人准备 → `start` 正常；游客从 A 房座位切去 B 房观战会离开 A 座位；离开观战后无残留。

同一批回归：`spectator` / `spectator-dedupe` / `room-hidden-watch` / `lobby-rejoin-started` / `echo-public-queue` / `echo-version-lock` / `prep-watch` / `boss-cross-watch` / `feedback5-watch-follow` / `watch-bonds` 全绿（69 通过）。`lobby-integration` 的 5 条是**既有**的「游客不能建房」与上游测试冲突（本服 client-guest-create 功能），与本次无关。

> 部署：`server/lobby.js` 属节点独立副本，需 sync-nodes 分发并**重启空闲节点**；带对局的节点（如当时的 node-1/HTMN）等空闲后由滚动重启生效。重复的观战行随节点重启/房间结束消失，不会写进存档。


### 9.69 0.4.2 新干员只有基础立绘（2026-12-05）

**现象**（维护者）：0.4.2 新增的干员里，只看到基础（E1）立绘，看不到精二（E2）立绘。

#### 根因

- 三个新干员里，镜匠 `char_4169_caledo`、截云 `char_4078_bdhkgt` 在 chess 表里有记录（含 `_b` 精锐），显示正常；莫菲丝 `char_4152_morphs` 只作为**自选编队持有干员**（`backups.diy.ownedPool`）存在，**没有 chess 记录**。
- 名片候选 `ui/seatArt.js cardOperators()` 给自选池干员现造记录时只带名字 / 稀有度 / 代号，不带 `assets`；自选编队卡片 `screens/diyDeck.js` 的 `DeckCard` 直接用 `backups.units[].assets.portrait` / `avatar`（基础图）。两处都绕过了 `composeUnitRecord`（`shared/standIn.js`，它本来就会对精锐记录取 `*Golden`）。
- 资源本身齐全：`shared/assets/char/{portrait,avatar}/*_2.png` 6 个文件都在（约 130 KB 立绘 / 68 KB 头像），`shared/data/assets.json` 的 `avatarE2` / `portraitE2` 已登记，不是 404，也不是资源站缺文件。

#### 修复

| 位置 | 做法 |
|---|---|
| `ui/seatArt.js cardOperators` | 自选池干员的单元带 `assets.portraitGolden` / `avatarGolden` 时，按精锐记录形状返回 `isGolden: true` + `assets`（`_2` 立绘 / 头像）；没有精二图就保持基础图，**绝不凭空拼不存在的 `_2` 路径** |
| `screens/diyDeck.js DeckCard` | 官方自选编队卡片用同一规则（`uArt`），不再固定基础图 |
| `screens/diy.js` | `avatarRecord(unit, elite)` 优先 `avatarGolden`；经典自选列表行改用精锐头像 |
| `data/card-roster.json` | 不改：roster 的 `golden` 语义仍是「任一时期有可见精锐 chess 记录」，自选-only 行保持 E1；房间自己的 `cardOperators` 列表优先，所以新干员在本服房间 / 名片 / 自选里都画精二 |

#### 回归

`test/ui/seat-art.test.js` 20/20（新增莫菲丝 E2 用例；自选池记录的断言改为「有精二图才带 assets」）。同一批 `diy-ui` / `diy-check` / `diy-slot-shown` / `diy-kitted-fallback` / `bandDraft` / `loadout*` / `shop-diy` / `standin-ui` / `card-sync` / `skin-picker` / `assetUrls` 全绿。

### 9.70 合并遗漏：package.json 脚本与 CI 工作流（2026-12-05）

- **0.4.1 合并**把本服的 `package.json` 换成了上游版本，丢了 `test` / `test:guards` / `golden` / `golden:update` / `build-data` / `build:roster`；0.4.2 合并只补回 `golden*`。现在按本服此前最后一版（`b0e941dca`）的顺序补齐六个。`test/card-roster.test.js` 与 `test/package-player.test.js` 由此恢复通过。
- **`.github/workflows/ci.yml`** 在 0.4.2 合并里漏掉了上游改动（20 分钟超时、node 24 guards 车道、独立 golden job、`npm run test` 的 shard 注释）。取上游 0.4.2 版本（与合成树 `3180640e3` 逐字节一致），`test/ci.test.js` 15/15。
- 仍未对齐的既有项：`data/ci-shards.json` 里 `test/content/echo-counter-023.test.js` 是私有仓库 / 已删除的测试，公开树里报「weighs files that are not test files」（`test/ci-shards.test.js`）；需在私有测量环境重测后再更新，本次不动。


### 9.72 本服功能的第三期下半核对：AI 协作（2026-12-05）

按「本服自己加的功能」逐项核对版本适配时发现的一处：**AI 协作（观战者申请接替 AI 席位）**。

- 服务端 `server/aiTakeover.js` 早已支持官方版本房：`hostView()` 为版本宿主时走 `aiHandoverView` / `acceptAiHandover`（`server/match/host/proxy.js`），`test/ai-takeover-version.test.js` 覆盖了非默认版本房；`public/js/screens/room.js` 的 `aiTakeoverOption` 也写着 any official version。
- 但前端 `public/js/ui/aiTakeover.js` 仍然按 `roomVersion(room) !== DEFAULT_VERSION` 把整个「AI 协作」入口藏掉：V3_1 / V3_1_1 房里的观战者看不到申请按钮，服务端能力一直用不上。
- 修复：去掉客户端的版本门；`room.content?.vanilla === false`（插件内容集）与单人房仍不显示（服务端同样拒绝）。服务端的权限、投票、阶段、托管校验不变。

**其余本服功能核对**：自选编队（按版本 slug 存）、名片干员 / 跨周期名片、皮肤与语音、账号 / 恢复对局、公开同盟、匹配池、24 小时单人深潜保存、统计 / 回放、管理员工具、5–20 人实验房、鸭爵叠加、观战 / 隐身观战、房间码跳节点、维护开关、公告 / 称号、安卓与资源站入口都以版本 id / 房间版本 / 数据驱动；`DEFAULT_VERSION` 只保留「默认数据目录」这一语义。老玩家的一次性大厅版本迁移 `migrateLobbyVersionOnce` 用的是 `LOBBY_DEFAULT_VERSION`（现为 V3_1_1），不需要另改。

**测试**：`test/ai-takeover-version.test.js` 增加源码断言（无客户端版本门、插件房仍拒绝）。该文件的服务端版本宿主用例与 `lobby-integration` 一样需要账号身份（本服「游客不能建房」），在当前测试环境会以 `游客不能创建同盟模拟房间` 失败，非本次逻辑回归。

### 9.73 跨周期名片与房间自选池的精二口径统一（莫菲丝）（2026-12-05）

§9.69 修好了「房间自己的名片列表」（`ui/seatArt.js cardOperators`）对自选池干员取 `*_Golden` 的能力，但**跨周期名册** `data/card-roster.json` 的 `golden` 仍按生成时的旧规则写入：`shared/cardRoster.js cardEntries()` 对「自选编队池专用」干员**硬编码 `golden: false`**。

结果是一条干员在两种界面里画不同的图：

| 界面 | 取图路径 | 莫菲丝（`char_4152_morphs`） |
|---|---|---|
| 第三期下半（**生产大厅默认版本**）房间 | `cardOperators`（§9.69 已读单元 `*_Golden`） | 精二 |
| 其他时期房间 / 跨周期名片选择器 | `rosterOperators` ← `card-roster.json` 的 `golden` | **精一** |

两点已核实，所以这不是「缺图」：① 三个新干员（镜匠 / 截云 / 莫菲丝）在 `shared/data/assets.json` 都有 `avatarE2` / `portraitE2`，`shared/assets` 6 个 E2 文件在本地、30 台节点、公网 `stronghold.luobomiao.love` 的 md5 全一致，镜像站也有同一张图（重编码）；② 34 个 `golden:false` 全是「自选池专用、无 chess 记录」的老干员，逐个检查**每一个**单元都带 `*_Golden`、`assets.json` 也都有 E2 对，没有一个会因翻转而指向不存在的 `_2`。

**修复**：`shared/cardRoster.js cardEntries()` 改为和 `cardOperators` 同一口径——自选池单元带 `portraitGolden` / `avatarGolden` 时 `golden: true`，否则 `false`（绝不凭空拼 `_2`）。`npm run build:roster` 后 253 行全 golden（原 219 + 34）。

- `data/card-roster.json`、`shared/data/card-roster.json`（节点 junction 目标）与 `patcher/features/game-core-data/files/data/card-roster.json` 三份同步重建。
- `shared/cardRoster.js` 同步进 `patcher/features/game-core-shared/files/shared/cardRoster.js`。
- 文档：`docs/DATA.md` 的「Cross-period 名片干员 roster」段（`golden` 语义 + Counts 253 / 50 022 bytes / 6 423 gzip）与「Source」段改为「单元带 golden 贴图即 golden，与 `cardOperators` 同一规则」。
- 回归：`test/card-roster.test.js`（counts 253/0，`cardEntries` 增「有 golden 贴图→golden、无→false」两例）、`test/ui/seat-art.test.js`（莫菲丝 `isGolden: true`，其余按 roster 逐行）。**32 + 121 全绿**。

**下次判断「新干员没有精二」先看两处**：① 生产默认版本是 `act3autochess@V3_1_1`（`shared/versions.js LOBBY_DEFAULT_VERSION`），该房里三人都在房间自己的列表里，走 `cardOperators` 已是精二；② 若玩家在**其他时期**的房间看到精一，那就是本条修复前的 `card-roster.json`（浏览器缓存或旧节点），刷新 / 重新分发即可。

### 9.76 0.4.2 新增干员缺「精英二」皮肤格（2026-12-05）

维护者反馈：干员调配选择界面里，0.4.2 新增的三位干员——截云 `char_4078_bdhkgt`、莫菲丝 `char_4152_morphs`、镜匠 `char_4169_caledo`——皮肤只有「默认」一格，没有其它干员都有的「精英二」。

根因在**数据缺格**，不是前端：这三位的 `chars[<id>].portraitE2` / `avatarE2` 都在（`/assets/char/{portrait,avatar}/<id>_2.png`，本地与资源站都 200），但 `skins` 是空的。`public/js/ui/skins.js availableSkins()` 先从 `chars[<id>].skins` 取候选、再补「默认」，所以没有 `skins` 就只剩默认；它按 `type === 'e2' || name === '精英二'` 把「精英二」排在默认之后。

**修复（数据）**：给三人补 `skins.e2`，字段与现有 253 位干员的 e2 条目逐字段一致（`name,type,group,portrait,portraitE2,avatar,avatarE2`，其中 `group` 为 `''`、`portrait/portraitE2` 用 `portraitE2`、`avatar/avatarE2` 用 `avatarE2`，不带 `spine`——精二复用本体战斗模型）。三份清单一起改：

- 线上 `shared/data/assets.json`（30 台节点的 `data` 都是指向它的 junction，改完刷新即生效）
- 仓库 `data/assets.json`
- 补丁快照 `patcher/features/game-core-data/files/data/assets.json`

`tools/add-e2-skins.mjs` 已重写成这次的口径：读三份清单，对「有精二立绘/头像、却没有 e2 条目」的干员补格；旧版写的是 `skins[<id>_2]` + `group:'精英二'` + 带 `spine`，与线上 253 条的实际形状不符，已废弃。`data/assets.skins-floor.json` 的地板随之从 216/519 抬到 256/600。

**回归**：`test/assets-skins.test.js` 新增「有精英二立绘的干员都有『精英二』皮肤，且用精二立绘/头像」（路径按相对/绝对统一后比较）；`test/e2-skin-entries.mjs` 去掉「必须带 spine」这条与线上数据矛盾的旧断言，覆盖分母改为「有精二立绘的干员」。

**生效**：只改数据，玩家刷新即可；`data` 是 junction，无需 `sync-nodes`、无需重启。新增干员只要带了 `portraitE2`/`avatarE2`，重新跑一次 `node tools/add-e2-skins.mjs --apply` 即可补格。

### 9.77 截云缺官方时装「伴青鲤」（2026-12-05）

维护者反馈：截云 `char_4078_bdhkgt` 在干员调配里除了「默认」「精英二」，还应该有官方时装。

官方皮肤表 `.cache/gamedata/excel/skin_table.json` 里确实有：`char_4078_bdhkgt@yun#2`，名字「伴青鲤」，系列「0011/韵系列 II」。模型 id 按官方的 `@`/`#` → `_` 规则是 `char_4078_bdhkgt_yun_2`。之前没收录，是因为资源站/CDN 上没有这套的立绘与头像（`/assets/char/skin/<model>.png`、`/assets/char/skin_avatar/<model>.png` 都是 404），而 `tools/fetch-missing-art.mjs` 只按清单里已有的皮肤补图，压根没有这条记录。

**修复（数据 + 美术）**：从作者源补齐整套：

- 立绘 180×360：`yuanyan3060/ArknightsGameResource` 的 `portrait/char_4078_bdhkgt_yun#2.png`
- 头像 180×180：`fexli/ArknightsResource` 的 `avatar/ASSISTANT/char_4078_bdhkgt_yun_2.png`
- 战斗模型前/后两套（skel/atlas/png）：`fexli/ArknightsResource` 的 `spine/char_4078_bdhkgt/char_4078_bdhkgt_yun_2/{Front,Back}/`

落盘位置与现有皮肤一致：`shared/assets/char/skin/<model>.png`、`shared/assets/char/skin_avatar/<model>.png`、`shared/assets/spine/op/<charId>/<model>/{front,back}/<model>.*`。清单条目字段与现有 `type:'outfit'` 皮肤一致（`name,type,group,portrait,portraitE2,avatar,spine`）；骨骼的 `anims/animations/events/hits/bounds` 用 `tools/assets/skel.mjs` + `tools/assets/anim-roles.mjs` 从 skel 解析（沿用本体技能槽），**不带 `anims` 会在战斗里退回本体模型**。

三份清单一起改：线上 `shared/data/assets.json`、仓库 `data/assets.json`、补丁快照 `patcher/features/game-core-data/files/data/assets.json`。`data/assets.skins-floor.json` 地板从 256/600 抬到 256/601。

**两个坑**：上游资源目录是 `Front`/`Back`（大写），本地落盘是 `front`/`back`（小写），下载脚本别照抄本地路径去访问上游，否则全部 404；GitHub 直连不稳时走 `https://gh-proxy.com/https://raw.githubusercontent.com/...`。

**生效**：只改数据与 `data` 目录里的素材，30 台节点的 `public/assets` 都是指向 `shared/assets` 的 junction，刷新即可；新增素材由 `assetIndex` 自动哈希成 `~hash` 路径，无需 `sync-nodes`、无需重启。

### 9.78 安卓 App 升级后资源增量清单没重新生成（2026-12-05）

维护者反馈：玩家说安卓版加载不出 / 资源不对。

根因：App 的增量资源清单 `public/download/android-assets.json` 停在 **2026-11-19**（APK 1.6 构建那天），`counts.total = 0`。0.4.2 升级重导了资源，磁盘上的 `shared/assets` 与 APK 内置的 `sp/assets` 已经漂移：**新增 523 个、变化 421 个（199.8 MB）**，其中 `local/scene` 54 个（149 MB，`scene.json` / `scene.bin` / 贴图）、`local/fx` 367 个。`AssetBridge` 对「APK 里有这个路径」的请求直接回 APK 里的旧文件（`?v=` 内容指纹会被忽略，见 `render/board3d/load.js` 2026-12-02 的注释），清单又是 0，`AssetUpdater` 也不会补——于是 App 一直用旧的场景/特效，升级后的新画面进不来。

修复：重新生成清单：

```bash
cd repo-sync
node tools/build-android-assets.mjs --assets ../shared/assets
```

结果为 `added 523 + changed 421 = 944`、199.8 MB。App 下次启动（Wi-Fi，`AssetUpdater` 12 小时窗口）按清单增量补到 `filesDir/overlay/sp/assets`，`AssetBridge` 优先读 overlay。**资源站 `assets.luobomiao.love` 上这些 `local/scene` / `local/fx` 已是新版本**（实测 HEAD 字节数与磁盘一致），所以增量主要走资源站；截云时装的立绘/头像/骨骼只在主站（资源站 404），会走清单的 `stronghold.luobomiao.love` 兜底。APK 里没有的新资源本来就会回退网络，不会 404。

注意：`build-android-assets.mjs` 只比较**文件大小**；每次上游升级/重导资源、或发布新 APK 之后，都要重跑一次，否则清单会再次过期。

### 9.84 余 S3 火墙在皮肤下整面消失（2026-12-07）

玩家：余 S3「灶里乾坤」看不到火墙。**确认是皮肤路径，不是原版皮肤**。

- 默认皮肤：`playOn('yu_skill3_range_01_source')` 在皮肤映射之后仍等于基础 key，命中 `k === YU_WALL_SOURCE`，建出 `YuWall`，官方墙正常。
- 皮肤 `char_2026_yu_nian_12`：`data/skin-fx.json` 把 `yu_skill3_range_01_source` 映射成 `yu_skill3_range_01_source_nian#12`；旧代码先换皮肤名再判断，于是 `k !== YU_WALL_SOURCE`，**永远不建 YuWall**。源/根是控制器预制件，不是一次性的可见特效，结果就是“技能开了、什么也没有”。
- 同时 `firewall` fx 只在技能开启时发一次；`_covered` 在开启帧还给官方墙“让一帧”，墙没建出来时这一帧也把 2D 兜底火墙吞掉，整场就空了。

修法：
- `wiring.js` 先按**基础 key** `YU_WALL_SOURCE` 认出控制器（在皮肤映射之前），把 `skinKey` 交给 `YuWall`。
- `yuwall.js` 内部用 `skinEffectFor` 把 source / root 解析成皮肤变体；皮肤变体没加载就回退基础墙。
- `skillfx.js`：官方墙没有 live part 时不再吞掉 `firewall`，保证 2D 薄条至少能画出来（宁可和官方幕布重叠一帧，不能全空）。

回归：`test/render/vfx-yu-s3-cover.test.js` 新增「nian 皮肤仍建 YuWall」「皮肤变体缺失回退基础墙」；既有 3 条 + `fxwall` 全过。

生效：`public/js/render/vfx/{wiring,yuwall,skillfx}.js`，刷新页面；已分发 30 台节点。

### 9.88 管理员工具悬赏点击报「指令参数不对」（2026-12-08）

维护者：观战管理员在管理员工具里点悬赏、选目标后提示「指令参数不对，检查填的数值或 ID」；正常座位管理员对自己使用也是一样。

- **根因**：管理面板发悬赏时实际参数是 `{ id, enemyKey, count }`（`public/js/ui/adminTools.js` 的 `argsForRow`），但 `shared/testMode.js` 的 `parseTestArgs()` 对 `bounty` 只放行 `enemyKey`，`id`/`count` 被当成未知字段直接 `BAD_MSG`，请求到不了 `_applyTest` / `_testBounty`。2026-11-18 那次只补了服务端分支，漏了这一层严格解析，所以和“观战/改别人/改自己”都无关——**只要走面板发悬赏就会被拒**。
- **修法**：`parseTestArgs()` 的 `bounty` 分支改为同时放行 `enemyKey`、`id`、`count`（1..99）、`targetId`；目标 key 取 `enemyKey ?? id`（兼容旧客户端），count 按原规则校验后透传。

回归：`test/test-mode.test.js` 新增悬赏参数形状用例；`test/match/admin-bounty-count.test.js` 补解析层与真实对局（观战管理员改别人、座位管理员改自己）。

生效：`shared/` 被 `server/match/match/testCommands.js` 在服务端 import，**需要重启节点**才能生效（刷新页面不够）；已分发 30 台节点（复检 0 处差异），按重启纪律等空闲节点再重启。

### 9.92 管理员工具的盟约层数只能增加不能减少（2026-12-10）

维护者报告：游戏内管理员工具的「盟约」页签里，层数只能往上加，填一个比当前低的数也加不上去。

- **根因（两层，缺一不可）**：
  1. 服务端 `server/match/match/testCommands.js` 的 `_testBond` 对 `want < cur` 直接
     `BAD_TARGET`（detail `layers`），因为底层的 `PlayerState.addLayers` 只会加层；
  2. 管理面板 `public/js/ui/adminTools.js` 的 `argsForRow` 用 `Number(bondLayers) > 0` 判断，
     输入「0」既不按绝对值发，又被当成空输入 → 反而走「加一层」；输入更低的数则被服务端拒绝。
- **修法**：
  - `_testBond`：`want < cur` 走绝对值下调分支 —— 直接写 `ps.layers[id]` 后 `recompute()`，
    **不**走 `addLayers`，因此不会触发 `onLayers`（远见/奇迹/维多利亚这类按层发奖不会为一次
    调试回调），也不退还以前已经发过的奖励；`0` 删除该键。上调路径与 999 / 深潜不封顶的上限逻辑不变。
  - 面板：输入框非空就发绝对层数（含 0），空着仍是「加一层」；盟约列表每行显示**目标当前层数**
    （来自 `m.public.players[].bonds`），减层不用盲填。
- **文档**：`docs/design/network.md` 的 `g.test bond` 协议说明、`docs/PLAYING.md` 第 14 节
  （测试面板与管理员工具的层数语义）同步改成「可上调/下调、0 清空、不退款」。
- **回归**：`test/match/admin-bond-decrease.test.js`（解析层、服务端下调分支、面板源码、真实对局
  里自己 7→2→0 与观战管理员改别人 9→3）；`test/test-mode.test.js` 里原有的层数用例改成
  断言下调成功并更新视图。

生效：`server/**` 必须分发并重启空闲节点（有对局 / 连接的节点不动，见 §9.9）；
`public/js` 刷新页面即可。`check-coverage` 必须仍是「未进补丁: 0」。

### 9.93 干员卡的「盟约投影」说明收掉效果原文（2026-12-10）

维护者决定（同日）：「只收掉效果原文」—— 干员卡里保留「盟约投影：视为【X】盟约成员」+ 生效标签，
不再在卡面附上这条盟约的效果正文。

- **改动**：`public/js/ui/detailPanel.js` 的 `ProjectionLine` 不再用 `bondEffectRecord` 解析
  策略替换后的效果、也不退回 `projection.desc` / 盟约原文；随之去掉对 `./bondEffect.js` 的导入。
- **不变**：服务端 `_echoProjectionInfo` 仍照旧给 `desc` / `effectId` —— buff 栏、已获祝福、
  战斗判定都还在用；`test/content/projection-band-swap.test.js` 校验的是这份服务端数据，不受影响。
  投影只对**场上**己方干员显示（2026-11-30 的口径）不变。
- **回归**：`test/ui/detail-projection-no-effect-text.test.js`。

`public/js` 刷新页面即可，不需要重启节点。`check-coverage` 必须仍是「未进补丁: 0」。

### 9.96 乌萨斯的临时层在 SETTLE 被清掉：乌啾 / 折娅「有时」转化不了（2026-12-10）

现场：玩家反馈乌萨斯（`ursusShip`）的临时层**有时**转化不成永久层。根因是生命周期被一次回退改坏：

- 转化驻防（乌啾 `garrison_21`、折娅 `garrison_184`，`SERVER_CONVERT_TEMP_BOND` /
  `SERVER_CONVERT_TEMP_BOND_BY_BOND_CHAR`）挂在 `onPrepStart`，按维护者口径在**下一次进入休整期**时
  从共享临时池里消费一次，剩余丢弃（`prep.js` 在派发完 `onPrepStart` 后清账）。
- 但 `server/match/match/settle.js` 在派发完 `onBattleResult` 后用
  `finally { delete ps.tempLayers }` 清掉临时层袋子，下一 prep 自然读不到 —— 普通回合**永远**转化不了。
- 只有 Boss 回合不经过 SETTLE（`bossRounds.js` 应用临时层后保留），所以玩家看到的是「有时能转、有时不能」。
- 联防路径同样受影响：帮助者本人战斗的临时层在 `_finishCombat` 已写入（联防结果本身不允许新收益），
  SETTLE 的删除把它一起清掉。

修法（回到 `107933885`「统一战后临时盟约余额」的口径，回收 `1f47b318c` 的回退）：

- `settle.js` 不再删除临时层，改为 `applyTempLayers(this.gd, ps, r)`：按本回合结算结果重建
  （过滤未知盟约 / `noStack` / 非有限值，单条上限 10000；报告为空则清掉上一轮残留 ——
  这条「清残留」是 `107933885` 的本意，不是把袋子无条件留着）。
- `server/match/match/views.js` 的 `publicView()` 联盟约条目补传 `ps.tempLayers`：
  此前只有私有视图 `server/match/player/views.js` 传了，队友 / 观战看到的公开视图没有临时层数。
- 与 `docs/design/network.md`（「普通／Boss 结果带 `tempLayerGains` 保留到下一次进入休整期」）和
  `docs/history/0.4.0.md` §37.258（临时层生命周期到下一次进入休整期）一致；规则文档不需要改。

- **回归**：`test/garrisons/regulation.test.js` 的 `SERVER_CONVERT_TEMP_BOND`（共享池、只在进入 prep 时
  转化、SETTLE 保留池、公开/私有视图都带 `tempLayers`）、`SETTLE clears a stale temporary balance...`、
  `乌萨斯 kill temp layers flow into result.tempLayerGains...`；另跑
  `test/bonds/regulation.test.js`、`test/match/{boss-layer-gains,hidden-layer-bonds,feedback3-unitecarry,settle-replay,watch-bonds}.test.js`。

生效：`server/**` 必须分发并重启**空闲**节点（有对局 / 连接的节点不动，见 §9.9）；
`check-coverage` 必须仍是「未进补丁: 0」。

### 9.98 官方主题顶栏右上角按钮被「准备就绪」叠层挡住（2026-12-11）

现场：可露希尔（`ac_s_closur`）主题下，右上角的暂停 / 2 倍速按钮被覆盖，2 倍速点不到；同类官方 prefab 顶栏的包（如 `ac_n_iron`）共用这一套布局，同样有风险。

根因：`.readywrap--pf` 是绝对定位在倒计时上的「准备就绪」层（`z-index:3`），容器本身会拦截点击；右侧按钮没有压过它。

修复（`public/css/screens/game-reghud.css`，通用，不只 Closure）：
- `.gtop__band--pf` 加 `pointer-events:none`；
- `.readywrap--pf` 容器不拦截点击，`.readybtn / .readywrap__why / .readywrap__count` 恢复可点；
- `.gtop__clock--pf .pausebtn`、`.gtop__right .speedvote/.otwarn/.pausevote` 提到 `z-index:4`，确保在角落准备层之上可见可点。

验证：`node patcher/check-coverage.mjs`（未进补丁 0）；未做浏览器实机视觉回归，建议在 `ac_n_iron` / `ac_s_closur` 的准备阶段实测暂停、2 倍速、准备与倒计时。

### 9.100 登录不再限制邮箱格式：未注册账号单独提示；找回密码只认已注册账号（2026-12-11）

现场：用 Gmail 注册/手工加的账号登录时，登录页在提交前就用「请输入正确的 QQ 邮箱」拦下（`authGate.js` / 旧 `account-title.js`）；找回密码也限制 QQ 邮箱，老账号无法自助重置。

口径（维护者 2026-12-11）：
- **注册**仍然只收 QQ 号邮箱（`^[1-9][0-9]{4,11}@qq\.com$`），保持不变。
- **登录**不再限制邮箱格式，只要求非空；账号是否存在由这次登录请求回答，未注册返回 `account_not_found`（界面「该邮箱尚未注册，请先注册」），密码错误仍是 `bad_credentials`。
- **找回密码**不校验邮箱格式，只查账号是否存在；不存在返回 `account_not_found`，不发送验证码、也不进入填验证码/改密码那一步（维护者 2026-12-11：不允许不存在的账号走找回密码）。

避免「输入一次读一次服务器」：
- 不在输入框的 `onInput` / `onBlur` 上做存在性探测；登录 POST 与「发送重置验证码」按钮本身就是一次请求，各自查一次 `accounts` 并返回 `account_not_found`，零额外请求。
- 登录接口已有 `10 次/分钟/IP+邮箱` 限流（`limited('login:...')`），可抑制枚举与刷查询；如果以后要做「输入时提示」，应使用 500ms 防抖 + 客户端短缓存，而不是每次按键都请求。

实现：
- `public/js/screens/authGate.js`：登录/重置去掉 QQ 正则；注册与注册验证码保留；邮箱占位与提示按模式区分；错误表新增 `account_not_found`。
- `matchmaker/account.cjs`：登录未找到账号返回 404 `account_not_found`；`/api/auth/reset/send`、`/api/auth/reset` 去掉所有格式校验，先查 `accounts`，查不到就 404 `account_not_found`；注册与 `/api/auth/send-code` 仍用 `QQ_EMAIL`。
- `matchmaker/public/account-title.js`：旧账号页同步放宽登录与找回密码。
- i18n：新增 `邮箱`、`请输入邮箱`、`该邮箱尚未注册，请先注册`、`使用注册时的邮箱`，en/ja/ko/zh-TW 四个语言包齐全。

验证：
- `node --test test/ui/auth-login-email.test.js test/ui/auth-forgot-password.test.js`
- `node tools/i18n.mjs check --all --strict`；`node patcher/check-coverage.mjs`、`check-deepecho`、`check-repo-split`。

生效：`public/js` 刷新生效；`matchmaker/**` 必须重启 matchmaker（不影响对局）。

### 9.101 管理后台 / 节点控制台房间列表显示玩家名#编号（2026-12-11）

现场：管理后台（`matchmaker/public/admin.html`）和节点控制台（`dashboard/public/app.js`）的房间列表只显示玩家名，没有账号 `#四位编号`；同名玩家难以区分。

口径：房间里每个真实账号玩家统一显示 `名字#编号`；游客（没有 accountId）保持原名。观战席同样显示编号。

实现：
- `matchmaker/server.js` `roomInfo()`：座位的 `players[]` / `spectatorPlayers[]` 增加 `tag`；旧房间文档 / 旧节点进程没有 `tag` 时，按 `accountId` 从账号库补一次（60 秒缓存）。
- `server/persist/lobbyState.js`：座位存档加 `tag`，观战席存档加 `accountId` / `tag`，保证重启后后台仍能显示编号。
- `dashboard/public/app.js`、`matchmaker/public/admin.html`：房间列表的玩家/观战名统一走 `nameTag(p)` = `名字#编号`；tooltip 同。
- `public/js/ui/adminTools.js`：对局内管理员工具的目标下拉也显示 `名字#编号`。
- `server/lobby.js`：观战席创建时带上 `tag`。

验证：
- `content/rooms.json` / `http://127.0.0.1:3080/api/status` 的房间 `players[]` 全部带 `tag`（实测 17/17）。
- `node --test test/health/{departed-vs-offline,offline-not-counted}.test.js test/match/echo-room-dir.test.js test/persist/departed-reason-restart.test.js test/match/dive-solo-hold-badge.test.js`：25/25。
- `node patcher/check-coverage.mjs`、`check-deepecho`、`check-repo-split`。

生效：`dashboard/public/app.js`、`admin.html` 浏览器刷新；`matchmaker/server.js` 重启 matchmaker；`server/**` 分发 + 重启空闲节点。

### 9.102 审计筛选动态化 + 普通玩家设备/IP 登录记录（2026-12-11）

现场：管理后台审计筛选只列了旧动作（新增的自助改名 / 游戏设备登录等选不到）；普通玩家登录不写 `admin_devices`，后台看不到设备/IP。

口径：
- 审计动作筛选由 `/api/admin2/audit` 返回全部动作（带次数），前端动态生成；新增动作不用再改 HTML。搜索同时支持目标账号 ID。
- **所有账号**（含普通玩家）登录都写 `admin_devices`（设备、UA、首次/最近 IP、时间）；新设备 / IP 变动写 `game-new-device` / `game-ip-changed` 审计。管理员/owner 仍额外给 owner 发邮件；普通玩家只记录、不发邮件。
- 管理后台账号详情显示「登录设备」列表（时间、IP、UA）。
- 旧的普通玩家登录没有设备记录；从本次之后的新登录开始记录，历史 UA/IP 无法回填。

验证：
- 普通玩家 gmail 登录实测写入 1 台设备 + `game-new-device` 审计。
- 审计接口 `actions` 含 23 个动作，`action=game-new-device` 可筛；账号详情 `devices` 返回设备。
- `node --test test/ui/admin-audit-devices.test.js`。

### 9.104 房间/对局显示跟随账号当前昵称，恢复对局不再用旧名字（2026-12-11）

现场：账号 1358 改名 `小艾#9192` 后，节点控制台/管理后台房间列表按 accountId 已经能显示当前昵称；但**游戏内房间座位和对局 m.public** 还是进房时的旧会话名（`武桐_Uton#9192`）。恢复对局/刷新页面后名字也不变。

修复：
- `matchmaker/account.cjs` 的 `userTokenFor` 把当前 `nickname` 写进账号 token；新页面/恢复对局拿到的新 token 直接带新名字。
- `server/net.js` hello 用 token 里的 `nickname` 覆盖 hello 的旧 `name`。
- `server/lobby.js` `onHello` 在**对局中也更新座位名**（以前只在没开局时更新）；新增 `syncSessionAccountName(session)`，旧 token 按 `accountId` 向 matchmaker 再查一次当前昵称/编号，更新 session/座位/观战席并广播。
- `server/match/Match.js` 新增 `renamePlayer(playerId, name)`：更新 `ps.name` / 观战者名字，`markPublic` + 立即 flush；`server/match/host/proxy.js` 同步转发给 worker。
- 房间列表（节点控制台/管理后台）继续由 matchmaker `roomInfo` 按 accountId 取当前昵称+编号，和游戏内一致。
- `matchmaker/server.js` 的房间目录（`content/rooms.json`）改为每 5 秒重写一次（房间不为空时）：玩家改名不会改变房间本身，不重写的话后台/控制台会一直读旧文件。

验证：
- 普通玩家 token 解码：`nickname: "流萤"`、`tag: 4523`；`/api/account/names` 同时返回 `nickname`。
- 临时给房间里的账号 2768 改名，`/api/find-room` 返回新昵称+新编号（随后已还原）。
- `node --test test/match/rename-player.test.js`、`test/ui/room-name-tag.test.js`、`test/ui/admin-audit-devices.test.js` 通过。
- 编号规则：同一昵称下编号唯一（唯一索引 + `freshTagFor`），改名换新号且避开同名已用号；不同昵称可同号。

生效：`matchmaker/**` 重启；`server/**` 分发 + 重启空闲节点；对局中的节点空闲后滚动重启。旧 token 由 syncSessionAccountName 兜底，最多 3 秒缓存。

### 9.105 登录 IP 回环清理：127.0.0.1 不再记作玩家 IP（2026-12-11）

现场：设备登录/审计里出现 `127.0.0.1`。核对：真实玩家的设备行都是公网 IP；127 全部来自本机测试登录（直接访问 3090、curl、历史测试账号），不是玩家。

修复：
- `matchmaker/account.cjs` 的 `ipOf()`：按 `X-Real-IP` → `X-Forwarded-For` → socket 取第一个非回环地址；全部是回环时返回空字符串。
- 登录设备块在 `ip` 为空时跳过：不写 `admin_devices`，也不写 `game-new-device` / `game-ip-changed` 审计。
- 历史清理：删除 6 行 127 设备记录；删除 2 条账号 2833 的测试新设备审计；其余 56 条审计 IP、6 条 detail 里的 `127.0.0.1` 改为「本地」；清理前备份到 `backups/admin-ip-127-backup-20261211.json`。
- 真实玩家已有的公网 IP 设备记录保留；之后正常登录继续记录。

验证：
- 本机直接登录：不再产生设备/审计行，127 设备行数为 0。
- 带 `X-Real-IP: 203.0.113.9` 的测试登录：记录该公网 IP 并写 `game-new-device`（测试行随后已删除）。
- `node --test test/ui/room-name-tag.test.js` 通过。

生效：重启 matchmaker。

### 9.106 断点续玩要带上刚结算的「连续完美对战」标记（2026-12-11）

现场（服主）：「连续完美对战的标记好像没有被断点续玩记录」。检查结果分两层：

1. **字段本身没有漏**：连胜就是 `ps.stats.perfectStreak`（`settle.js` 每回合结算 +1 / 清零，`views.js._avatarView` 发布成 `m.public.players[].winStreak/winStreakLevel`），而 `stats` 整份在 `snapshot.js` 的 `PLAYER_FIELDS.saved` 里。实测线上检查点（含一个 63 层深潜）`p.f.stats.perfectStreak` 都在，恢复到新 `Match` 后 `m.public` 也立即带 `winStreak`。
2. **取档点太早**：一回合原来只在「备战结束」（`prep-end`）存一次，而那时这回合的战斗还没打。崩溃 / 重启如果发生在**本回合已经结算之后、下一个 10 秒定时存档之前**，能用的最新档仍是开战前那份：玩家刚拿到 / 加长的连胜，读档后要等这回合重打完才回来，看起来就是「标记没被记录」。

修复：
- `server/match/match/phases.js` 的 `_startRoundAfterOffers`（`ROUND_START`，上一回合已结算、下一回合备战之前）新增 `this._checkpoint('round-start')`。结算后的 `stats`（`perfectStreak` / `perfectRounds` / 伤害 / 金币等）从此刻起就在最新检查点里；崩溃在结算之后就直接回到下一回合开始，不再重打上一回合。
- 战斗途中崩溃仍用 `prep-end` 那份（更早、带 `replayRound`），语义不变：`restoreLocal` 只把 `CHECKPOINT_PREP_END` 当作要重打的回合。
- 深潜有祝福 / 选秀等面板开着时 `canSnapshot` 仍会拒绝（面板状态不可重入），下一次安全点 / 10 秒定时存档照旧补上。

验证：
- 新增 `test/match/checkpoint-round-start.test.js`：连续 3 次无漏怪结算后，`round-start` 检查点里的 `perfectStreak` 已是 3（不是开战前的 2），直接恢复后 `m.public` 的 `winStreak: 3 / winStreakLevel: 1` 立即出现。撤掉修复即失败。
- `node --test test/match/checkpoint-round-start.test.js test/match/avatar-badges.test.js test/match/snapshot-field-coverage.test.js test/match/snapshot-command-state.test.js`、`test/persist`（157 条）全绿。

生效：`server/**` 分发 + 重启空闲节点。

### 9.108 观战管理员「跳到回合」在准备阶段被误判 WRONG_PHASE（2026-12-12）

现场（服主）：「跳到回合 300 — 当前阶段不允许这条操作（例如战斗中不能改经济或棋子）。检查并修正，当前明明是准备阶段。」

根因：**不是阶段判断错，是目标座位错**。观战管理员下 `g.test` 时，`ps` 是观战替身（`this.spectators` 里的 `{ spectator:true }`，不在 `players` 里，**没有 `bandId`**）。`round` 是全局指令，客户端不会给观战管理员补 `targetId`，服务端于是拿观战替身去跑 `_testRound`；`_testRound` 的 `!ps.bandId` 分支直接回 `WRONG_PHASE`，客户端就显示成「当前阶段不允许」。

修复：
- `server/match/match/testCommands.js`：观战管理员 + **非玩家指令**（`round` / `phase` / `timers`）未指定 `targetId` 时，目标落回**房主 / 第一个存活真人 / 第一个真人座位**，不再拿观战替身；玩家指令（经济 / 干员 / 商店 / 盟约 / 悬赏…）仍要求观战管理员显式选择目标。
- `shop` 归入玩家指令：服务端 `PLAYER_SCOPED` 与 `public/js/ui/adminTools.js` 的 `PLAYER_SCOPED` 同步加入 `shop`。观战管理员改商店必须选目标，不会再落到别人的替身。
- 座位上的管理员（`ps.admin`）本来就能直接跳，不受影响。

验证：
- 新增 `test/match/admin-limit-scope.test.js`「观战管理员跳回合：准备阶段也能跳到 300」：观战席 `spec_0` 在 PREP 下 `g.test round 300` 返回 `{ ok:true }`，`m.round === 300`；修复前是 `WRONG_PHASE`。
- 同套 `admin-limit-scope` 6/6、相关 `host-admin-sync` / `cheat-hostid` / `admin-bond-decrease` / `admin-bounty-count` 21/21 通过。

生效：`server/**` 分发 + 重启空闲节点；`adminTools.js` 刷新页面即可。

### 9.125 管理员工具：观战/隐身观战的召唤与入口（2026-12-12）

维护者：`管理员工具的召唤功能在旁观状态下不能使用，检查其他的是否都能在旁观状态下使用。隐身观战时不能打开管理员工具，检查并修复`。

**入口**：`ui/adminGate.js` 只看 `room.seats` / `room.spectators`，隐身观战者既不在 seats 也不在 spectators（服务端只给本人下发 `room.hiddenWatch`），所以打不开。两份注入脚本副本（`mm/client.js`、`matchmaker/public/client.js`）也要同步：生产页面的 `/mm/client.js` 由 matchmaker 转发，`mm/client.js` 此前还被误写成 `false`（点胶囊会 `ReferenceError`）。现在三处都认 `room.hiddenWatch === true`，房间里的管理员（座位/普通观战/隐身观战）都能打开；观战管理员仍不能改自己。

**召唤**：召唤页签原来只读 `m.private.board`，观战替身没有 m.private，列表永远是空。现在目标不是自己时读目标玩家的准备期侦察棋盘 `m.field`（`fieldId === 'n:<pid>'` 的 `units`：`uid` / `defId` / `ownerId` / `area`），只列 `area === 'board'` 的干员；目标不是自己且还没有该棋盘时，面板发 `g.watch { fieldId: 'n:<pid>' }`（观战与队友都允许），服务端随后推来目标棋盘。换目标会清掉上一名玩家的召唤物选择，避免把别人的 uid 发到新目标上。`hiddenWatch` 也纳入 `isSpectatorAdmin`，所以隐身观战同样必须显式选目标。

**其他指令**：`Match.applyTestCommand` 早已支持观战管理员 —— 玩家级指令（funds / chess / item / token / lp / bond / strategy / level / bounty / choice / echoProjection / shop）必须带 `targetId` 且不能指向自己；全局指令（round / phase / timers / hp / teamLp / echoBlessing / echoCurse / echoWord）自动落到房主或第一个存活真人。入口打开后它们走同一条已校验路径，无需另开协议。

**测试**：`test/match/admin-spectator-commands.test.js`（观战管理员 funds + 目标干员召唤、隐身观战平台路由、普通观战仍 SPECTATOR）、`test/ui/adminGate.test.js`（观战/隐身观战可开 + 三份副本条件）、`test/ui/admin-tools-spectator.test.js`（hiddenWatch 判定与 `m.field`/`g.watch` 取值）。三个文件共 20 通过；连同相关 admin-bond / spectator / room-hidden-watch / deep-tab 共 36 通过 / 0 失败。

生效：`public/js` 改动玩家刷新页面即可；`mm/client.js` / `matchmaker/public/client.js` 由 matchmaker 提供，刷新页面即可；本修复不动 `server/**`，无需重启节点。

### 9.126 管理员不能被移出房间 / 无视普通观战上限（2026-12-12）

维护者：`增加管理员不能被踢出房间的功能，以及观战时也是，并增加对应的提示语`；另：`管理员可以无视人数上限进行普通观战`。

**服务端**：
- `Lobby.kick`（房主移出座位）与 `Lobby.removeSpectator`（房主移出观战席，含对局中 HUD 的移除）在真正移除前查 `Lobby.isAdminMember`：会话 `adminId/admin`、座位 `admin`、观战/隐身观战记录 `admin` 任一为真就回 `BAD_TARGET` + `detail: 'admin-immune'`。
- `Lobby.kickIdle` 与 `Match._removeIdle` 对管理员整体豁免（挂机、消极游戏、投票移出都不再移除）。
- `MatchKickVote.kickTargetEligible` 排除 `_isPunishImmune`（`adminId` 或 `admin`），`requestKickVote` 对管理员目标直接回 `admin-immune`；已开的投票在目标变成管理员时会取消。
- 观战记录新增 `admin` 标记：`spectate`（普通/隐身）、`becomeSpectator`、`hello` 重连同步、`room.toState().spectators[]`、`lobbyState` 的 Redis 存档/恢复都带上；前端据此禁用移除按钮。
- `Lobby.spectate`（普通观战）与 `Lobby.becomeSpectator`（转为观战）对 `adminId`/`admin` 不再检查观战席上限，普通玩家仍受 `room.spectatorLimit()` 限制。隐身观战本来就不占普通观战席。

**客户端**：
- `describeError` 认 `BAD_TARGET + admin-immune`，显示「管理员不能被移出房间」；四个语言包已补该 msgid。
- 房间页座位卡 / 观战席、对局 HUD 观战名单：管理员成员的移除按钮改为禁用并显示同一提示语。
- `spectateSwitchReason(room, facts, myId, admin)` 与公开房间列表的「观战」按钮：管理员不再因观战席满而置灰；大厅列表 `RoomList` 传入 `adminId`。

**测试**：`test/match/admin-kick-immune.test.js`（座位/观战席/投票/转为观战/上限/room.state 标记）、`test/ui/admin-kick-prompt.test.js`（提示语与置灰条件）、`test/ui/admin-spectate-cap.test.js`（观战上限与提示语）通过。i18n `--all --strict` 3616 条 100%。

生效：`server/**` 改动需分发 30 节点并滚动重启；客户端刷新页面。

### 9.128 管理后台「数据占用」只显示 20 条（2026-12-12）

维护者：`管理后台中数据占用界面为什么只显示20条，其他的都看不到的吗，检查并修复`。

**根因**：`matchmaker/account.cjs` 的 `/api/admin2/storage` 查询写死 `LIMIT 20`。前端 `admin.html` 本身有分页（`PAGE_SIZE = 20` + 上一页/下一页/跳转），但它拿到的只有前 20 行，所以后面的账号永远翻不到；旁边的「共 N 个账号」又来自另一条 `COUNT(*)`，会按 `user_prefs` 的域行数重复计数，看起来和列表对不上。

**修复**：
- 去掉 SQL 的 `LIMIT 20`，返回全部账号，`ORDER BY bytes DESC, u.id ASC` 保证分页顺序稳定。
- 账号数改为 `COUNT(DISTINCT user_id)`，与按账号分组的列表一致。
- 前端分页保持不变：每页 20 条，可以翻页/跳页查看所有账号。

**测试**：`test/ui/admin-storage-pagination.test.js`（查询不再带 LIMIT 20、排序稳定、账号数去重、前端分页仍在）。

生效：`matchmaker/account.cjs` 由 matchmaker 进程提供，**重启 matchmaker** 后生效；不涉及 30 个游戏节点。

### 9.129 标记特效退化成「!」（2026-12-12）

维护者：`那为什么标记特效没有被画出来，而是变成了！检查并处理`。

**根因**：`public/js/render/fx/simfx.js` 的 `case 'mark'` 是**程序化兜底**，会给没有官方绑定的 `a:'mark'` 事件画一个「!」。Logos 的「语汇演化」(`logosLexicon`) 和 Mantra 的 `mantraGrant` 当初没有接进官方特效层，所以每次都落到这个兜底；它们不是伤害数字，也不是限伤。

**核对官方资源**（`shared/assets/local/fx/index.json`）：
- Logos T1 的 `projectile_chr_logos_t` 带 `logos_talent_start_01`（Logos 身上）+ `logos_talent_hit_01`（命中目标）；`logos_talent_debuff_01` 是 T2 的 RES 减益，不是这次额外伤害。
- Mantra 天赋 2 的资源是 `mantra_mark_01`（`unclassified`，之前没有任何客户端绑定）。

**修复**：
- `public/js/render/vfx/skillfx.js` 新增 `SIM_MARK_PREFABS`：`logosLexicon → logos_talent_hit_01`（并在 Logos 身上补 `logos_talent_start_01`）、`mantraGrant → mantra_mark_01`；用 `playOn(..., { follow: true })` 跟随目标播放，官方层返回 `true` 后就不再落「!」兜底。
- `server/sim/content/kits/ops/op-mantra.js` 的 `mantraGrant` 事件补 `targets: foes.map(e => e.id)`（纯视觉字段），让客户端能在每只被标记的敌人身上播放 `mantra_mark_01`，而不是只在 Mantra 脚下画一个标记。

**测试**：`test/render/vfx-mark-prefab.test.js`（映射、playOn、targets），`test/content/op_logos.test.js` + `op_mantra.test.js` 共 49 通过。限伤仍由 `leaderHitCancelled` 处理，`hitCap` 仍然什么都不画，不会变成「!」。

生效：`server/sim/**` + `public/js/**` 分发 30 节点并滚动重启；客户端刷新。

### 9.130 金色干员在准备阶段显示战斗光晕（2026-12-12）

维护者截图：一个金色/精英干员在准备阶段就带着金色光晕。

**根因**：`public/js/render/units.js` 的 `UnitView` 为 golden 棋子创建了 `this.aura`（金色 elite aura），`render()` 每帧都画它，但没有检查 `this.prep`。准备阶段（棋盘 / 预览 / 侦察）的棋子也是同一个 `UnitView`，于是战斗用的呼吸光晕一直出现在准备界面。

**修复**：`render()` 里 `this.aura.visible = !this.prep`；只有战斗视图才更新它的呼吸 alpha / 缩放。准备阶段只保留棋子本体、等级 chip 和金色标记。

**测试**：`test/render/prep-golden-aura.test.js`（静态钉住 `!this.prep`）。改的是纯前端渲染，玩家刷新页面即可；不需要重启节点。

### 9.131 踢出管理员显示「无效的目标」（2026-12-12）

维护者：`玩家哪里踢出管理显示无效的目标，提示语不对，检查并修复`。

**根因**：
1. 服务端之前只回 `BAD_TARGET + detail: 'admin-immune'`。新客户端有专门映射，但**页面还跑着旧版 toasts.js**（或旧服务器）时，`admin-immune` 不认，就退回 `ERR_TEXT.BAD_TARGET` 的「无效的目标」。
2. `room.kick` 的顺序是「先比对 playerId，再查管理员」：管理员重连换了 playerId（房主端还是旧页面），先命中 `seat changed hands`，同样只显示通用的「无效的目标」。

**修复**：
- `room.kick` / `room.removeSpectator` / `g.kickVote` 全部改成 `fail(ERR.BAD_TARGET, msg('管理员不能被移出房间'))`。net 层会同时下发 `detail`（中文）和 `detailMsg`（msgid），新老客户端都能拿到正确提示；`toasts.js` 里对旧 `admin-immune` 的映射保留作兼容。
- `room.kick` 先按**当前座位**判管理员，再比对请求里的 `playerId`；旧页面拿着过期 id 也不会再显示「无效的目标」。
- 测试：`test/match/admin-kick-immune.test.js` 增加「过期 playerId 仍显示管理员提示」；原座位/观战席/投票用例改为校验 `msgid`。

生效：`server/**` 分发 30 节点并滚动重启。

### 9.132 管理员祝福显示「无效的目标」（2026-12-12）

维护者截图：观战管理员在「祝福」页签点「洞彻」，控制台显示「洞彻 — 无效的目标」。

**根因**：`_echoGrantBlessing` 对「同类祝福已持有」和「祝福名额已满」都返回 `null`，`_testEchoBlessing` 以前一律回 `BAD_TARGET + 'blessing-full'`；`public/js/ui/testAudit.js` 没有 `blessing-full` 的翻译，控制台就落回 `BAD_TARGET` 的通用文案「无效的目标」。不是目标玩家无效，也不是限伤/阶段问题。

**修复**：
- `_testEchoBlessing` 在调用 `_echoGrantBlessing` 前先区分：已持有（非免费、非一次性，`copies >= maxCopies`）回 `blessing-owned|{name}`；名额满时**不再直接拒绝**，而是把这条挂进 `echoAdminPendingPick`，并走与三选一替换相同的全队「舍弃一个」面板（30 秒投票，投完先弃后发）。若此时还有别的选择面板开着，就排进 `echoDiscardPending`，等它结算后自动补开。
- `_echoMaybeOpenBlessingDiscard('replace')` 的判定改为「名额 **≥** 上限」即需要弃选（`curse` 仍是「> 上限」）；`_echoSettleDiscard` / `_echoCloseDiscardPanel` 都会先弃旧祝福再发放管理员这条，且**不扣**三选一的抽取次数。管理员这条与玩家自己的替换撞在同一条面板时，管理员那条会在下一次弃选里接着发。
- `_testEchoBlessing` 双保险：确认还有可弃的祝福才开面板；连可弃的都没有时仍回 `blessing-full|{name,held,max}`。
- `explainTestDetail` 新增：`blessing-owned` →「已经拥有这个祝福「{name}」（同类祝福不能重复；先清除再发）」；`blessing-full` →「祝福名额已满（{held}/{max}）：先清除一个祝福再发」。四个语言包已补齐。
- 祝福仍是全队效果，目标玩家选择只用于玩家级指令。

**测试**：`test/match/echo-admin-blessing-details.test.js`（已持有 detail、名额满 → 排队 → 面板 → 投票弃旧发新、无可弃时的 detail）3 通过；连同 `echo-discard-curse`、`echo-altar-blessing-paths`、`echo-all-panels-freeze-clock`、`echo-client-parity` 共 22 通过；`admin-test-commands-extended`、`echo-blessings-effective`、`echo-public-list` 等亦通过。

生效：`server/match/match/testCommands.js` + `server/match/match/echoPhase.js` 已分发 30 节点，维护者批准后按 node-1…node-30 顺序滚动重启，全部 healthz 恢复；重启时间均晚于新文件 mtime。

### 9.135 观战玩家重启后回到对局（2026-12-12）

维护者：观战玩家重启后不能像对局中的玩家一样继续在房间里观战。

**根因**：普通房没有实验选项时 `room.experimental` 是 `null`，存档里的 `experimental` 也是 `null`；`roomFrom()` 的 `isExperimental(null)` 不成立，普通房全部走 `fallbackRoom()`。fallback 会恢复玩家座位，但旧代码把 `room.spectators` 直接清空 —— 玩家回来了，观战席却没了。对局中的玩家不受影响，所以只有观战者看起来「掉出对局」。

**修复**：`fallbackRoom()` 现在按会话恢复观战席（只恢复仍在本房间的 `sessions`），并保留 `admin` / `owner` 标记，与 `roomFrom()` 同口径；没有可恢复的观战者时才为空。`roomFrom()` 的严格校验（`experimental` 必须是完整对象）保持不变，普通房的 fallback 路径不变，避免影响既有座位 / 对局恢复语义。

**测试**：`test/persist/restore-spectator.test.js` 3 通过（普通房 null experimental 恢复、恢复后的 Match 带观战席、强制 fallback 也保留观战席与 admin 标记）；`test/persist` 全量 169 通过。

生效：`server/persist/lobbyState.js` 已分发；**等待维护者批准后重启节点**。
**顺带修正分发**：节点上的 `public/css`、`public/i18n` 是共享 junction，指向 `D:\Stronghold-Protocol\shared\public\*`。§9.134 的 11 条祭坛文案此前只写进了 `repo-sync/public/i18n`，没有落到共享目录，线上其他语言会退回中文 msgid；本次已把四个语言包复制到 `shared/public/i18n`，静态文件即时生效，**不需要重启**。

### 9.136 炎佑之契叠加只占一个祝福槽（2026-12-12）

维护者：炎佑之契明明可以叠加，却要占玩家 2 个祝福槽位。

**根因**：`yanyou_gift` 有 `stackable: true, maxStacks: 2`，`echoBlessings` 里存的是两条同 id 记录（用于召唤 2 只）。`_echoBlessingSlots()` 以前直接数这个数组的长度，`_echoCanGrantBlessing` / `_echoGrantBlessing` / 管理员发放也用原始条数当「占槽数」，所以 2 层被算成 2 个槽：列表虽然已经合并成「×2」，名额上限和弃选面板却按 2 条算，满槽时也发不出第 2 层。

**修复**：
- `_echoDiscardCandidates()` 按 id 去重：可叠加祝福在槽位计数和弃选面板里只出现一次；`_echoBlessingSlots()` 因此按「槽」而不是按「层」计算。
- `_echoCanGrantBlessing` / `_echoGrantBlessing` / `_testGrantBlessing`：占槽数用去重后的 id；**已经持有同一 id 时加层不占新槽**，只有全新祝福才受 `_echoBlessingCap()` 限制。超上限（诅咒压低）仍要求先弃选。
- 弃选面板的选项带 `stacks`，同一祝福只列一次；投票舍弃它时由 `_echoSettleDiscard` **丢掉该 id 的全部层数**，真正腾出 1 个槽（否则丢 1 层后槽位仍被占，换入新祝福又会超限）。公告会写「（N 层）」。
- 客户端弃选卡片显示 `×N`；HUD / 房间情报本来就用合并后的 `echo.blessings`，无需改。
- 三选一 / 祭坛 / 管理员工具都走同一套发放逻辑，数值规则不变（仍是 2 层、2 只召唤物）。

**测试**：`test/match/echo-blessing-cap.test.js` 新增 3 条（2 层只占 1 槽、满槽可叠第 2 层；弃选只列一次、投它丢全部层数并腾槽；三选一替换选第 2 层不弹弃选）；`echo-admin-blessing-details.test.js` 新增管理员叠层 1 条；`echo-yanyou.test.js` 新增“1 层时仍可再出现、满层后不再出现”1 条；连同弃选 / 祭坛 / 面板暂停 / 客户端一致性等共 47 通过。

**补充（同次检查）**：盘点全表后仅 `yanyou_gift` 带 `stackable/maxStacks`（`afterglow`/`unlock` 为 `repeatable` 一次性/反制，不占槽位，不是同类问题）。额外修正两处与叠层配套的口径：`echoBlessingOffer` 允许未满 `maxStacks` 的 stackable 祝福再次出现（否则第 2 层不会进入三选一）；三选一 due/replace 计数里 `owned` 按实际抽取条目计、`ownedSlots` 按去重槽位计，避免 2 层把“已抽取次数”与“槽位占用”混算。

生效：`server/match/match/echoPhase.js`、`server/match/match/testCommands.js`、`public/js/ui/echoBlessing.js` 已分发；**等待维护者批准后重启节点**（前端刷新即生效）。


### 9.140 救援窗口过后不再显示复活按钮 / 旧失败原因（2026-12-13）

维护者：已经过了被复活的时间，就应该显示「不能被复活」的状态；但现在复活按钮和
「存活队友的生命值都不足 11，无法支付救援」的提示依然挂着。

**根因**：`public/js/ui/revival.js` 的 `ReviveAction` 只判断「本局开了复活 + 队友已死」。
死亡结算后（`pendingDeath` 变回 `false`）它仍然渲染一个永远点不了的禁用按钮，而且
`revivalReason()` 直接把服务端记下的 `revivalUnavailableReason`（死亡当回合的 `donor-lp`）
当作**当前**提示。窗口早已关闭，那句话不再是当前状态。

**修复**：
- 新增 `reviveRowState(pub, myId, target)`，把死者行分成三种：
  `action`（`pendingDeath === true`，仍归救援按钮）、`closed`（已结算且还在 SETTLE，只显示一行状态）、
  `hidden`（下一回合起整块消失，由状态列的「已淘汰」接手）。
- `ReviveAction` 在 `closed` 分支只渲染 `.team-rescue-status` 一行「死亡已经结算，无法复活」，
  不再画禁用按钮；`revivalReason()` 对已结算死亡不再回放 `donor-lp` / `no-helper` 等当回合原因，
  只保留仍成立的状态（主动退出、次数用完、`match-ended` → 深潜「本局深潜已经结束，无法救援」）。
- `pendingDeath` 仍为真但窗口字段已关 / 倒计时已走完时，提示改为
  「本次 15 秒救援窗口已结束，死亡已经结算」，不再说「等待联防结算后的救援窗口」。
- 矮屏（`max-height: 620px`）不再为这条状态行多占高度（`.team-rescue-action--closed` 隐藏）。
- 新增 msgid「死亡已经结算，无法复活」（en / ja / ko / zh-TW）。

**测试**：新增 `test/ui/revive-expired-state.test.js` 9 条（窗口已关 / 倒计时走完 / 按钮可用 /
结算后不回放 `donor-lp` / 下一回合整块消失 / 本局结束 / 主动退出 / 次数用完 / 组件与四语包）；
连同 `test/match/revive-flow.test.js`、`test/ui/team-panel-vs-corner.test.js` 共 32 通过；
`node tools/i18n.mjs check --all --strict` 四个语言包 100 %，0 missing；
`node patcher/check-coverage.mjs` 未进补丁 0。

**生效**：纯前端（`public/js/ui/revival.js`、`public/css/screens/game.css`、四语包）已分发 30 节点
（`public/css`、`public/i18n` 是共享 junction，复制到 `shared/public/*`；`public/js` 逐节点分发），
复检 0 处差异，玩家**刷新页面**即可；无需重启节点。补丁快照（公开与私有）已同步。

### 9.143 跨节点「一个账号一间房」链路修复（DKPB / FYAV）（2026-12-21）

**现象**：同一账号在**不同节点**上各有一间活局（DKPB、FYAV 等），本节点 `oneRoomPerAccount`
看不见别的节点。

**根因（三段链都断）**：① 节点上报的 `owners` 只取房间**第一个**座位的 `accountId`，同房间其它真人
账号不算占用；② `matchmaker/server.js` 只按这个单值回 `elsewhere`；③ 节点侧 `room.join` /
`room.spectate` 没有查 `remoteOwners`（只有 `room.create` 有）。

**修复**：`owners` 改为上报房内**所有真人、未离场**账号（数组，去重）；matchmaker 兼容
`string | string[]`、摊平成 `elsewhere`；`room.create` 保留跨节点检查，`room.join` / `room.spectate`
新增 `remoteOwners` 拦截（只拦「别的房号」）。**不会自动清理修复前已存在的冲突活局** —— 需要人工决定
保留哪一间。

**文件**：`server/lobby.js`（`owners` 构造 + `join` / `spectate` 的 `remoteOwners` 检查）、
`matchmaker/server.js`（`elsewhere` 展开）、`test/lobby/one-room-per-account.test.js`。

**验证**：`node --check server/lobby.js`、单房相关 5 条、文档一致性 32 条、`check-coverage` 未进补丁 0；
已分发 30 节点复检 0 处差异。

**生效**：`server/**` + `matchmaker/**` —— 需重启节点与 matchmaker 才生效；跨节点占用表由每 10 秒的
房间上报刷新。

### 9.144 控制台 / 管理后台房间列表显示「已开启控制台功能」（2026-12-21）

维护者：节点控制台（`:3080`）和管理后台（`:3090`）的房间列表要能看出哪几间开了作弊控制台
（`experimental.cheatConsole`）。

**口径**：在房间号后面挂橙色「控制台已开启」角标，悬停说明开关来源与「这一局不记入对局记录、
不进深渊回响排行榜」；统计行追加「· 控制台 N」。「状态」列仍然只说等待中 / 匹配中 / 对局中 /
保存中，不把控制台当成一种对局状态。公开同盟、深潜公开列表、按房号跳转、匹配池一律不读这个字段，
开关本身的行为（谁能用 `g.test`、是否记入记录）一字未动。

**数据链路**：节点侧的 `server/persist/lobbyState.js` **本来就把** `experimental` 写进 Redis 房间文档，
所以这里只让 `matchmaker/server.js:roomInfo()` 只读派生一个 `cheatConsole` 字段，
写进 `content/rooms.json`，再由两个列表渲染。**没有 `server/**` 改动：不用分发节点、不用重启节点。**

**文件**：`matchmaker/server.js`、`matchmaker/public/admin.html`（不进 git，仅部署）、
`dashboard/public/app.js`、`dashboard/public/index.html`、`test/match/console-enabled-room.test.js`（新增）、
`patcher/README.md`（本服功能登记）。

**验证**：`test/match/console-enabled-room.test.js` 4 条通过；
`test/match/echo-room-dir.test.js`（房间列表既有口径）通过；
`node --check matchmaker/server.js` / `dashboard/public/app.js` 通过；
`node patcher/check-coverage.mjs` 未进补丁 0。

**生效**：`dashboard/public` 是静态文件，刷新页面即可；`matchmaker/server.js` **已重启 matchmaker**
（2026-12-21，pid 17972，Session 0，未动任何游戏节点）。重启后复查 `content/rooms.json`：
8 间房的条目都带上了 `cheatConsole` 字段（当前没有开着控制台的房，所以两处列表没有角标，属预期）。
重启前 `rooms.json` 没有这个字段，两个界面都不显示角标（不会误报）。

### 9.145 管理员普通观战不受「一个账号一间房」限制（2026-12-21）

维护者：管理员在多个标签页 / 多台设备用同一账号**普通观战**多间房时要能同时看；普通玩家仍保持
「一个账号同一时间只能创建或游玩一个对局、也只能占一间房」。管理员隐身观战（`adminWatch`）原本
就不受单房约束，这次只把**普通观战**（`hidden !== true`）补齐。

**根因**：`Lobby.spectate()` 里有两道账号级判定挡住管理员 —— 同节点 `accountRoomConflict`
（会话 A 在甲房观战后，会话 B 同账号去乙房观战被 `SESSION_IN_USE`）与跨节点 `remoteOwners`
（匹配器上报的「该账号在别的节点占有房号」）。隐身观战在两处本来就绕过，普通观战没有。

**口径**：`session.adminId === true || session.admin === true` 时，上面两道账号级判定都跳过。
**适用于所有 coop 房间**——普通同盟房、深渊回响房（`mode:'coop'` + `variant:'deepecho'`）、
控制台实验房都走同一条 `spectate()` 路径，没有按 `variant` / `experimental` 设限，**不是深潜专属**。
只放行观战，`create` / `join` 一字未动 —— 管理员同账号两个标签页仍不能**游玩**两间房。
逐会话 / 逐房间的判定**照旧生效**：当前会话所在房有对局要解决（`ROOM_STARTED`）、
目标房间已有本人玩家座位要走去接管（`ROOM_STARTED`）、隐身观战仍要验管理员 token、
普通观战席去重与管理员免人数上限也维持原样。`mode:'solo'`（独立模拟）本来就没有普通观战席，
对管理员也一样；管理员观单人局走**隐身观战**（`hidden`），这条未改。

**文件**：`server/lobby.js`、`test/lobby/admin-multi-room-spectate.test.js`（新增）、
`test/lobby/one-room-per-account.test.js`（跨节点断言改用 `detail.params.code`）、
`patcher/README.md`、`patcher/check-features.mjs`（新规则 `admin-multi-room-spectate`）、
`patcher/features/*/files/server/lobby.js`（9 份快照同步）、`patcher/features/index.json`。

**验证**：观战 / 单房相关 34 条全过（新增 9 条：两房普通观战、普通玩家仍拦、跨节点豁免/普通玩家仍拦、
目标房有本人座位、当前会话在对局中、create/join 限制照旧、深潜 coop 房+普通房并存、
solo 房仍无普通观战席、隐身观战口径未变）；
`node --check server/lobby.js`、文档一致性、`node patcher/check-coverage.mjs` 未进补丁 0、
`node patcher/check-features.mjs --dir .` 26/26。

**生效**：`server/**` 改动 —— 已分发 30 节点，**需重启节点才生效**；matchmaker / dashboard 无改动。
依赖每 10 秒房间上报刷新 `remoteOwners`，跨节点场景最迟 10 秒内拿到最新占用表。

### 9.146 标题页「博士代号」登录后锁定并显示「名字#四位代号」（2026-12-21）

维护者：玩家已登录时，标题页的「博士代号」输入框仍可点击、能删字；且设过代号后重登，框里会带上
「名字#四位代号」。期望：**登录后代号框显示完整的「名字#四位代号」，并且不能点击 / 不能改**；
没设过名字时仍可编辑，且不显示遗留的 `#代号`。

**原因**：标题页一直用可编辑的 `TextField`，没有读账号身份；账号面板脚本
（`matchmaker/public/account-title.js`）虽然给输入框设了 `readOnly`，但它改的是 Preact 管理的
DOM 属性，重渲染后会被覆盖。另外账号面板把代号里的 `#四位代号` 剥掉了，与期望显示不一致。

**口径**：
- 已登录且账号**设过代号**（`__SP_ACCOUNT_USER` 非空）：输入框 `disabled`（不可点击、无光标），
  显示 `昵称#四位代号`；提交给服务端的仍是**昵称**（不带 `#代号`，服务端也会按账号昵称覆盖）。
- 已登录但**还没设代号**（首次使用）：保持可编辑；若本地草稿尾部有 `#四位代号`，显示时去掉
  （账号昵称规则本来就不允许 `#`，`NICK_RE`）。
- 未登录 / 游客：与原来一样可编辑。
- 账号面板（`account-title.js`）同步显示完整的 `名字#四位代号`，不再剥掉 `#代号`，并保持只读。

**文件**：`public/js/screens/title.js`（`readAccountState` / `lockedName` / `shownName`）、
`matchmaker/public/account-title.js`、`test/ui/title-codename-lock.test.js`（新增）、
`patcher/features/game-core-client-screens/files/public/js/screens/title.js`、
`patcher/features/matching-party/files/matchmaker/public/account-title.js`、`patcher/features/index.json`。

**验证**：`test/ui/title-codename-lock.test.js` 3 条通过；`test/client-static.test.js` 的静态解析通过；
`node --check` 两个文件通过。注：`client-static` 里 `net.js` 的若干用例在纯 Node 下因未定义 `window`
本就失败（与本次改动无关）。

**生效**：纯前端 / 静态文件 —— 玩家刷新页面即拿到新版；`account-title.js` 由 matchmaker 以 `no-store`
提供，也只需刷新，**不用重启节点或 matchmaker**。

### 9.147 赛事房「队长开房」：管理页绑定队伍、观战不限、4 人开局（2026-12-21）

维护者要求：比赛不打扰普通玩家；由**队长开房**；管理员在管理后台给队伍绑定队长；每队可设队名；
**任何玩家都能观战且不限人数**；**必须 4 人才能开始**。

**管理后台**：新增「赛事队伍」页（`/mm/tournament.html`，与账号库同在 matchmaker；`/mm/admin.html`
顶部「赛事队伍」按钮进入）。可按 `昵称#四位代号` / 邮箱搜账号，建队、设队名、指定一名队长、增删队员。
数据存 `<部署根>/content/tournament-teams.json`（运行时数据，不入仓库）；同一账号只能属于一个队。
接口 `/api/tournament/teams`（GET/POST，管理员权限，非管理员 404）。
队伍列表用「**左侧紧凑列表（搜索 + 每页 20 支）+ 右侧单队编辑**」：几百支队时也只在 DOM 里保留当前页的
20 行和选中那一支的编辑器，不会像内联表单那样堆满整页；搜索按队名 / 队长 / 队员过滤。

**节点侧（`server/lobby.js`）**：
- `room.create { variant:'tournament' }`：只允许**被绑定的队长**（`captainAccountId === session.accountId`）；
  **版本 / 难度 / 队伍人数 / 实验性选项全部由管理后台的赛事配置统一设置**
  （`content/tournament-teams.json` 的 `version` / `difficulty` / `teamSize` / `experimental`，
  默认 `act3autochess@V3_1_1` 第三期下半 / `ABYSS` 终极 / 4 人 / 无实验性）。建房时按该版本校验
  「这个难度是否可选」，不可用就拒绝而不是静默降级；房间记 `tournamentTeamId`。
  独立维护开关 `content/game-gate.json` 的 `tournament:false`。
- **队伍人数 1–20**（2026-12-22）：后台「赛事队伍」页的「队伍人数」是一个 1–20 的全局设置，
  同时决定**每队最多人数**、**赛事房座位数 `room.capacity`**、**开局所需真人数量**（含队长）。
  `room.create` 建赛事房时把 `room.capacity` / `room.seats` 直接按该人数裁剪（1–3 人也支持；
  `roomCapacity` 的 4–20 限制不适用于赛事房），`listable()` 对赛事房放宽最小容量（1–3 人房也能上列表）。
  榜 / 房间列表都显示 `X/teamSize`。**后台改人数后，现有还没开局的赛事房会在几秒内跟随**
  （`Lobby.syncTournamentRooms`，5 秒定时；>4 人时同步 `experimental.playerCapacity`；
  缩小时只裁掉空位，尾巴上有人就跳过）。旧后台整份保存时没带 `teamSize` / `experimental` /
  统一种子等新字段的，`mergeUpdate` 会沿用当前值，不会悄悄重置成 4。
- **精确同一时刻开始**（2026-12-22）：后台「赛事房间」新增「开局延迟（秒）」和「同时开始全部」。
  一次请求 `POST /mm/api/tournament/start-all { rooms:[{code,node}], delaySec }`，由 **matchmaker 服务端**
  统一算出 `startAt = Date.now() + delaySec*1000`，再对每间房签名转发 `startAt`；节点用同一个时间戳
  `setTimeout` 到点调用 `startByAdmin`。时间戳不依赖管理员浏览器时钟；每间单独的「开始游戏」仍是立即开始。
  `POST /admin/room/start` 的 HMAC 现在覆盖 `code.exp.startAt`（没带 startAt 时保持旧签名）。
- **观战延迟**（2026-12-22）：后台「观战方式」分两种 —— **按秒延迟**（0–120 秒，0 = 实时）与
  **回合结束后观看**。只对**赛事房**生效：
  - 对局帧（`m.public` / `m.field` / `b.*` / `m.result` 等）不再直接发给普通观战者，而是进入每个观战者的
    延迟队列，用 `sendSession` 按顺序发出；`room.state` 仍实时（座位/准备等）。
  - **按秒延迟**：帧按墙钟延后 N 秒发出，节奏与原对局一致。
  - **回合结束后观看**（防对手报点）：整回合的帧先压住，`SETTLE` 时按**捕获时的帧间距**重新排期
    （`at = start + (srcAt - 第一帧)`），随后按原节奏逐帧回放 —— 观战画面落后整整一回合，但动画、
    时长和右上角倒计时都是连续的；下一回合接在上一次回放的末尾排期，不留空档。此前这里是把压住的帧
    一次性塞给观战者，观战端表现为「每回合只看到一张截图、动画卡住」。
  - 回放的 `m.public` 会把绝对时钟字段（`deadline` / `serverNow` / `overtimeAt` / `draft.turnDeadline` /
    `revival.deadline` / `pauseActive.endsAt`）整体后移回放滞后量：不平移的话截止时间早就过期，
    右上角倒计时会停在 0（玩家反馈「延迟观战右上角时间不动」）。
  - 观战者刚进来那一回合还没有 `m.public`：对局界面显示「本回合结束后开始观战：观战画面落后一回合。」，
    而不是一直停在「正在进入模拟…」。
  - 对局结束（`m.result`）时延迟队列立刻按顺序放完 —— 之后没有「回合结束」可等，房间也可能随即被回收。
  - 普通观战者延迟；管理员/隐身观战者实时，便于处理事故。
  - 观战者重连 / `state.resync` / 延迟变更时清空旧队列（含回放档期），从新延迟点重新开始；
    peer relay 不接管观战者的对局帧。
  - 房间页会显示「观战延迟 N 秒」/「回合结束后观看」。
- **统一暂停策略**（2026-12-22）：后台「暂停策略」选 `off`（禁止暂停，默认）或 `vote`（全员投票暂停）。
  对赛事房生效，复用现有 `pauseVote.js`：≥2 名真人、全票才暂停，全员确认才继续，10 分钟兜底自动继续；
  `off` 时 `m.public` 不出现 `pauseVote`，服务端也拒绝 `g.pauseVote`。对局中改策略会立即生效
  （关闭时会结束正在进行的暂停）；`pausePolicy` 和观战延迟也在同步签名里，后台一改就广播。
- **比赛中的玩家不能观战其他赛事房**（2026-12-22，公平性）：账号所在的赛事对局还在跑时
  （`room.variant === 'tournament' && room.match`），观战**另一间**赛事房会被服务端拒绝
  （`Lobby.spectate` → `tournamentLiveRoomOf`），提示「你正在赛事对局中，不能观战其他赛事房」。
  判定包含 `seat.left`：玩家退出对局界面、掉线重连后换标签页也不能去看对手的实时画面。
  本局结束（`room.match` 置空）后，参赛者照常可以观战；管理员 / 隐身观战不受此限制。
  跨节点：节点每 10 秒上报 `tournamentLive`（房号 → 正在对局的账号），匹配服务在 `/api/rooms/report`
  响应里回传，节点存 `remoteTournamentLive`，所以 A 节点在打、B 节点也能拦住。
- **赛事房内关闭的竞技外功能**（2026-12-22）：`Match.tournament` 下关闭
  **掉线 AI 接管**（`_checkOffline` 直接返回，掉线座位只等本人重连）、**手动 AI 托管**（`g.autoplay` 拒绝，离开弹窗不显示「暂离」）、
  **掉线投票移出**（`g.kickVote` / `kickBallot` 不开放）、**自动挂机移出**（`_checkIdle` 不执行，避免系统改人数/卡池/BOSS 血量）、
  **观战者接替 AI**（已有 `setAiTakeover` 拒绝，`aiTakeoverOption` 也不显示）、**AI 队友 / AI 选人顺序**（`addBot`、`setAiPicksLast` 拒绝）。
  另外仍关闭：**重刷本局**、**匹配队友**、**改版本 / 难度 / 模式 / 玩法插件 / 实验性 / 作弊控制台**、**公开列表开关**。
  玩法插件由 `setPlugins` 明确拒绝（赛事房强制原版内容）；普通房不受影响。
- **后台改配置，现有未开局赛事房一起同步**（2026-12-22）：`Lobby.syncTournamentRooms` 每 5 秒直接读最新
  `tournament-teams.json`，把**版本 / 难度 / 队伍人数 / 实验性选项 / 比赛名字 / 统一种子 / owner 工具 /
  观战延迟 / 暂停策略**应用到所有还没开局的赛事房：版本走 `applyVersion`（内容重载、名片清理、准备清空），难度按该版本校验后设置，
  实验性重新规范化，人数增减座位；规则类变化会清空所有人的准备状态，只改名字 / 种子 / owner 工具则不动准备。
  已经开局的房只更新名字 / owner 工具 / 种子这些展示和显示设置，规则改动等这局结束后再应用。
  建房和开局也直接读最新文件（不等 5 秒缓存），避免管理员刚保存、队长立刻建房 / 管理员立刻点开始拿到旧配置。
- **统一随机种子（公平性）**（2026-12-22）：后台「赛事队伍」页新增「统一随机种子 + 种子」。
  开启后，所有**新开**的赛事房都用这个 uint32 种子（`startMatch` 覆盖 `seedFn()`；恢复中的对局仍用原种子）。
  种子留空保存时服务端自动生成一个并写回；「随机」按钮生成一个 uint32。相同种子 = 相同的出怪 / 奖励序列。
- **赛事房只用原版内容**（2026-12-22，公平性）：建房时跳过服务器的默认玩法插件（`plugins.defaultsFor`），
  只用 `baseContent(version)`；避免不同时间开的房规则不同。
- **可关闭最高管理员的对局内管理工具**（2026-12-22，公平性）：后台「允许最高管理员使用对局内管理工具」默认开启
  （保持原来的 owner-only 工具）；关闭后赛事房开局时把所有座位的 `admin` 置 false，
  `ps.admin` 不成立，`g.test` 等对局内管理命令全部被服务端拒绝；`room.state.ownerTools:false`
  让前端 `adminGate` 同时隐藏入口。
- **房主准备动画 / 名片干员显示**（2026-12-22）：赛事房房主的 `useRise` 闪光不再用 `hostId` 默认点亮，
  点「准备就绪」时和其他队员一样触发绿闪。名片干员 / 皮肤：同步进行中用本地值（点完立刻有反馈），
  同步结束（成功或失败）后一律用服务端 `seats[].card` / `seats[].skins`，避免「自己看到本地设置、
  别人看到服务端结果」的两套画面；对方关了「显示其他玩家的皮肤」时仍按设置显示默认立绘。
- **重启后保留赛事房状态**（2026-12-22）：`server/persist/lobbyState.js` 以前只认 `deepecho`，
  重启后赛事房会被还原成普通房（容量 4、任何人都能坐、队名/比赛名字/准备状态丢失、`listed` 也没恢复）。
  现在 `roomFrom` / `fallbackRoom` 都调用 `restoreTournamentRoom`：恢复 `variant:'tournament'`、
  `tournamentTeamId/TeamName`、`tournamentMatchName`、`capacity`（1–20）与座位数组、`listed:true`；
  备战阶段的 `ready` 也保留（普通房仍按原规则清空）。会话还没回来时，赛事房备战座位**不释放**
  （`connected:false`，等玩家按 `accountId` 接管；普通房仍释放），后台开局仍会因为离线拒绝。
- **赛事名字（全局，下一届可改）**（2026-12-22）：后台「赛事队伍」顶部有「比赛名字」，存
  `content/tournament-teams.json` 的 `matchName`（≤60 字，留空 = 默认「最强卫戍争霸赛」）。
  节点 `tournamentConfig()` 读取它，`room.state.tournamentMatchName` 直接下发当前值；
  房间顶部标题和邀请语都用这个全局名字。**不是每间房/每队单独改名**：改一次，所有赛事房立刻跟着变
  （包括已经建好的房；不需要重建）。玩家 / 队长没有任何修改入口。
- **一键开始全部赛事房**（2026-12-22）：后台「赛事房间」旁新增按钮。按下后前台逐个调用
  `POST /mm/api/tournament/start`（每间仍走节点 HMAC 校验），显示成功 / 失败数量与首个失败原因；
  仍是逐间开始（不是精确同一毫秒），但避免管理员一间间点。
- **实验性选项由后台统一开启**（2026-12-22）：后台「赛事队伍」页新增「实验性功能」区
  （救援 / 独立卡池 / 禁用鸭爵 / 允许重复策略 / 鸭爵叠加 / 解除层数上限 / 取消特质每回合叠层限制 /
  解除 BOSS 单次伤害上限 / 敌人生命与攻击倍率 / BOSS 生命与攻击倍率）。**实验性选项之间的关系与房间面板一致**：
  禁用鸭爵 / 允许重复策略 / 鸭爵叠加只在队伍人数 > 4 时存在；鸭爵叠加还要求「允许重复策略」且没有
  「禁用鸭爵」——不满足时后台直接隐藏/置灰并从保存内容里删掉，节点也会再过滤一次。
  「解除 BOSS 单次伤害上限」只取消 BOSS / 隐藏关领袖的单次 30 万伤害作废规则，不影响普通敌人或命中次数；
  敌人 / BOSS 倍率下拉框的 `<option>` 显式写深色背景和文字颜色（Chrome/Edge 原生下拉在透明 select 上
  曾出现白字白底）。
  **AI 联防置后不写入赛事配置**（赛事房没有 AI 队友，这个开关没有意义）。
  节点建房时读取这份配置并交给 `isExperimental()` / `experimentalOptions()` 规范化；
  `playerCapacity` 由队伍人数覆盖；`cheatConsole` 永远不允许进赛事配置（会作废成绩）。
  房间内仍**不能改**实验性选项（`room.setExperimental` 拒绝，前端也不渲染那个入口）。
- `room.join`：按该队**当前**成员名单校验 `accountId`（每次现查 5 秒缓存，管理员改名单即时生效）；
  非本队 / 游客拒绝 —— 进不了别人的队房。观众（`room.spectate`）不受名单限制。
- `room.spectate`：赛事房 `spectatorLimit()` 不设上限；`room.state` 带 `unlimitedSpectators:true`，
  前端观战席显示「观战席 N」而不是「N/2」。
- **开局由管理员控制**：`start()` 对赛事房要求 `session.adminId === true`（管理员可以普通观战/隐身观战，
  不必坐座位）；同时要求 `activeHumans().length === room.capacity`（= 后台队伍人数），否则 `NOT_READY`。
  `addBot` 被拒（不能用 AI 凑数）。
  **队长（房主）在赛事房里没有「开始游戏」按钮，和队员一样点「准备就绪」**（2026-12-22）：
  房主座位也显示「准备中 / 已就绪」，`roomFacts` 不再把赛事房房主默认算成已就绪；
  全体队员（含队长）全部在线且就绪，管理员才能开始；否则 `NOT_READY` 会带具体原因
  （「有队员已离线」/「还有队员没有准备就绪」/「需要 {n} 名队员全部入场」）。
- **后台直接开始赛事房**（2026-12-21）：管理后台「赛事队伍」tab 会列出当前赛事房（队名 / 节点 / 人数 / 是否已开始），
  点「开始游戏」→ `POST /mm/api/tournament/start { code, node }`（管理员后台会话）→ matchmaker 用
  `.secrets/watch-secret` 签名转发到节点 `POST /admin/room/start`（与关房同一套 HMAC）→
  `Lobby.startByAdmin(code)`。只对 `tournament` 房生效，仍要求 `room.capacity`（后台队伍人数）名真人
  （含队长）到场并全部准备就绪；管理员**不必进房间占观战位**。失败时后台显示节点返回的具体原因
  （差人 / 离线 / 未准备），不再只显示一个 `NOT_READY`。
- **禁用项**：赛事房全程拒绝 `room.rerollSetup`（重刷本局）、`room.setListed` 取消公开、`room.setExperimental`
  （实验性由管理员在后台统一设置）、`room.setDifficulty`、`room.setMode`、`room.proposeVersion`
  （难度/版本由管理员在后台统一设置，模式固定 coop），以及 `room.matchmaking`（不能「匹配队友」拉路人凑桌）。
  界面同时隐藏这些入口（`room.js` 的赛事设置只保留基础项；`setupReroll.js` 整条不渲染；
  注入脚本 `mm/client.js` 的「匹配队友」按钮在赛事房不渲染）。
- **房间页按 `variant` 收起所有管理员统一控制的入口**（2026-12-22）：`room.state` 现在**也下发**
  `variant: 'tournament'`（以前只下发 `deepecho`，导致房间页拿不到标记 —— 赛事房里仍然出现难度切换、
  版本切换、实验性功能、公开同盟开关、「允许观战者接替 AI」和「添加 AI 队友」）。前端据此：
  - 难度只显示为只读胶囊（不再打开模拟协议选择器）、版本切换按钮不渲染；
  - ⚙ 设置面板整体不渲染（实验性 / 公开同盟 / AI 策略选择一并消失），`允许观战者接替 AI` 不渲染
    （服务端 `room.setAiTakeover` 在赛事房也直接拒绝）；
  - 空位卡不再显示「添加 AI 队友」；密钥改称「赛事密钥」；
  - 队长（房主，含管理员）**没有「开始游戏」按钮**，和队员一样显示「准备就绪」；开局只在管理后台；
  - `adminGate.js` 的 owner-only 赛事管理员工具也依赖这个 `variant`，现在才真正生效。
  另外建房时**不再弹「要公开同盟吗」**：赛事房创建即公开，`create()` 跳过 `markListPrompt()`。
- **公开列表**：赛事房创建即 `room.listed = true`，出现在大厅「公开同盟」列表；列表行显示**队伍名字**
  （`teamName`），并按观看者下发 `joinable`（同队成员才能从列表入座，其他人只显示「仅本队可加入」、
  仍可点观战）。跨节点由 matchmaker 的房间目录同样带 `teamName`/`variant`。
  **满员（`teamSize/teamSize`）后仍留在列表**（`pickOpenRoom` / `roomOpen` 对赛事房例外）：管理后台正是
  从这份列表里找到人数已到齐的房并点「开始游戏」；以前满员会被「有空位才列出」过滤掉，后台只能对没坐满的
  房间点开始，于是只得到 `NOT_READY`。后台房间行同时显示「已准备 X/teamSize」（`readyHumans`）并每 15 秒刷新。
  管理后台与节点控制台的房间列表把赛事房显示成金色「赛事房」角标，房间号后面挂队名（`teamName`），
  统计里独立「赛事 X」，不再混进「同盟」。**观战席不限人数**：房间文档 / `roomInfo` 不再写
  `Number.MAX_SAFE_INTEGER`（写 `null` + `unlimitedSpectators:true`），两个控制台显示「N/不限」；
  `openRooms` 与 `/api/find-room` 也按不限处理，已开局、多人观战的赛事房不会被默认 2 席过滤掉。
- **最高管理员（owner）例外**（2026-12-22）：owner（`adminId && accountRole === 'owner'`）即使没被绑成
  任何队队长，也能在客户端看到「赛事房」入口（大厅左侧磁贴 / 同盟模拟按钮）并创建 —— 房间没有队伍，
  登录玩家可加入（游客仍拒），普通 `admin` 未绑定队长时仍被拦。
- **管理员工具**：赛事房只有**最高管理员（owner）**能用 `g.test`；普通 `admin` 在这一局被拒
  （服务端 `ps.admin` / `g.test` 判定读 `session.accountRole === 'owner'`，前端 `canOpenAdminTools` 也隐藏）。
  owner 的工具在**对局内、普通观战、隐身观战**三种状态下都能用：座位在开局时写 `seats[].admin`，
  观战 / 隐身观战在每次 `g.test` 前由 `routeGameNow` 经 `Match.setAdmin` 同步；赛事房开局时
  `applyTournamentOwnerTools` 也会补上观战席（含 `hiddenSpectators`）的 `ps.admin`。
  后台「允许最高管理员使用对局内管理工具」关闭时三种状态一起失效（`room.state.ownerTools:false`）。
  前端角色不再只靠 `window.__SP_ACCOUNT_ROLE` 的异步探测：`welcome.accountRole`（只有管理员账号才带）
  会写进 store，`adminGate.js` / `mm/client.js` 优先用它。隐身观战页
  （`?adminWatch=1`）以前整段跳过账号观察器，连令牌到达后的重新握手也不做，owner 会被服务端当成游客；
  现在只跳过 auto-resume / 恢复提示，仍然用账号令牌重新握手，`session.admin` 与 `accountRole` 正常成立。
- **积分与排行榜**（2026-12-21）：赛事房**每完成一回合**由节点按总式重算并上报一次（`onTournamentRound`），
  结算时再报最终分 ——
  **完美作战** = 本局**没有进入联防**、直接完成回合的次数 ×4（`Match.tournamentPerfectRounds`）；
  **队友兜住了** = 联防**成功**（漏出去的敌人清干净，`uniteResultView.through === 0`）的次数 ×2
  （`Match.tournamentUniteSuccess`），**不是**只要进入联防就算；
  **有效盟约** = 每回合结算时，每名队员**当前已激活**盟约的永久层数（未激活 / 临时层不计）**全队相加**，
  每 50 层折算 1 分，**允许队员混合凑 50**（两人各 30 层，合计 60 层 = 1 分）；每回合按当前有效层数重算
  （盟约失效会扣回），不是峰值。R14 最终攻势 / R15 隐藏核心的战斗内叠层也会在终局前补记一回合
  （`recordTournamentBossRound`），所以回合明细与终局分数不会停在最后一个普通回合。
  通关普通 BOSS +5；通关隐藏关 +15。
  分数 POST 到 `/api/tournament/report`（`.secrets/watch-secret` HMAC 签名，按 `matchKey` **覆盖更新**为最新累计分），
  存 MySQL `tournament_results`；榜单按队伍汇总「每场最新累计分」，不会重复加同一场。
  上报时每个人带自己的 `bondLayers` / `bondScore`；个人 `bondScore` 只是把队伍盟约分按各自层数分摊
  （最大余数法，合计 = 队伍盟约分，仅供个人明细展示）。榜单读取时也按同一口径用每场个人层数重算队伍总分
  （旧记录若按别的口径算过，会一并纠正）。
  榜单 `GET /api/tournament/board` **仅管理后台会话可见**（非管理员 404），只显示在后台「赛事队伍」tab 的
  「赛事榜」（每 15 秒自动刷新）；公开页面 / 接口不暴露。榜单每队有「个人明细」可展开：
  显示每名队员的盟约层数 / 个人盟约积分 / 完美 / 漏怪 / 场次，队伍行仍显示总积分。
- **版本宿主的赛事局积分**（2026-12-22）：赛事版本（第三期下半）走版本宿主时，`wireOptions` 现在转发
  `variant:'tournament'` / `tournamentPauseVote`；worker 每回合 / 终局通过 `tournament` IPC 回传积分快照，
  `MatchProxy` 转给 `Lobby._recordTournament`，否则宿主里的 `Match.tournament` 为 false、榜单永远没有分。
- **后台赛事房实时列表**（2026-12-22）：节点在赛事房入座 / 准备 / 开局 / 离场时，300 毫秒内把实时座位状态
  （每名队员是否准备 / 在线 / 已离场，以及不能开始的原因）补报给 matchmaker；管理后台每 2 秒读
  `/api/tournament/rooms`，不再等 Redis 房间文档的 10 秒落盘和公开列表的 3 秒缓存。房间列表逐间显示
  「未满员 / 有队员没准备 / 有人离线 / 内容未就绪 / 节点座位已满」以及还没准备的队员名字；
  「同时开始全部」被拦下的房间会保留「上次开始被拦下」标记，直到它可开始。旧节点没有实时字段时
  自动与公开列表合并兜底，不会让房间从后台消失。
- **赛事房队长退出即解散**（2026-12-22）：赛事房只有队长能创建，房主 = 队长。队长退出（主动离开 / 断线超时 /
  被移出 / 转为观战）时**不把房主交给其他队员**：等待中的房直接解散并给其他队员 `room.closed{host_left}`
  （文案「队长已离开，赛事房已解散」）；正在进行的对局先照常打完，终局后回收房间。
- 普通房 / 深潜房 / 匹配池逐字节不变（`variant` 为 null，键集不变）。

**文件**：`matchmaker/tournament.cjs`（新增）、`matchmaker/public/tournament.html` / `tournament.js`（新增）、
`matchmaker/server.js`、`server/lobby.js`、`server/net.js`（`welcome.tournamentCaptain`）、
`shared/protocol.js`（`variant` 接受 `tournament`）、`public/js/screens/lobby.js`（队长可见「赛事房」）、
`public/js/screens/room.js`（不限观战 / 禁用设置项）、`public/js/ui/roomList.js`（队名 / 仅本队加入）、
`public/js/ui/setupReroll.js`（赛事房不渲染重刷）、`public/js/ui/adminGate.js`（仅 owner 打开工具）、
`public/js/main.js` / `store.js`、`test/lobby/tournament.test.js`（新增 9 条）、
`patcher/features/tournament/**`、`patcher/features/index.json`、`patcher/check-features.mjs`、`patcher/README.md`。

**验证**：`test/lobby/tournament.test.js` 9/9；`node --check` 全部通过；ESLint 0 error；
`check-features --dir .` 27/27。

**生效**：`server/**` + `shared/**` 需分发 30 节点并**重启节点**；`matchmaker/**` 需**重启 matchmaker**；
`public/**` 刷新页面。首次使用要先在「赛事队伍」页建队并保存，节点才会认队长。


### 9.149 赛事房「转为观战」被判观战席已满 + 离场座位让房间看着满员（2026-12-22）

玩家反馈两条：① 比赛房（赛事房）外面的人能进来观战，但**房间里的队员点「转为观战」显示座位已满**；
② 比赛房进不去、显示满名额。

**根因**：
- `Lobby.becomeSpectator` 的观战席上限用的是 `room.maxSpectators ?? MAX_SPECTATORS` —— `room.maxSpectators`
  **从来不是 Room 的字段**（只有 `spectatorLimit()`），于是永远退回常量 2。赛事房的观战是**不限人数**的
  （`spectatorLimit()` = MAX_SAFE_INTEGER，`room.spectate` / `room.state.unlimitedSpectators` / 房间列表都用它），
  只有「转为观战」这一条路按 2 判：房里已有 2 名观战者时，在座队员直接被 `ROOM_FULL 'no free spectator seat'`
  拒绝（客户端 toast「观战席已满」）。
- `room.state.maxSpectators`：`toState` 里有一行 `...(this.maxSpectators !== MAX_SPECTATORS ? { maxSpectators: this.maxSpectators } : {})`，
  `this.maxSpectators` 是 undefined → 展开成 `maxSpectators: undefined` 把上一行的真实上限覆盖掉，JSON 再把它丢掉。
  结果 normal 房的 `room.state` 永远没有 `maxSpectators`，客户端按 2 兜底：5–20 人房明明有更多观战席，
  「转为观战」/「观战」在 2 人时就显示「观战席已满」/「/2」。现在只在真实上限 ≠ 2 时下发（默认房逐字节不变）。
- 对局中离场（`seat.left = true`）的座位会被存档 / 中断恢复（`abortRestoredMatch`）带回来，而：
  `accountRoomConflict` 跳过 left 座位、`join` 的接管不清 left、`onHello` 也不清、`freeSeat()` 把 left 当占位、
  房间列表 `filled` 把 left 算成占位。于是「没有对局的房间」里这些人既准备不了（`activeHumans` 数不到），
  又占着座位（filled N/N），别人/自己回来都看到「已满」。

**修复**：
- `becomeSpectator` 用 `room.spectatorLimit()`（与 `room.spectate` / `room.state` / `room.list` 同一口径）。
- `toState` 删掉那行死的 `this.maxSpectators`，改为 `...((lim = spectatorLimit()) !== MAX_SPECTATORS ? { maxSpectators: lim } : {})`。
- 「没有对局就没有离场」：`join`（同房 idempotent 分支 / 同账号接管）、`onHello`、`restore`、
  `abortRestoredMatch` 都会把 left 恢复成在座；`freeSeat()` 在无对局时把 left 位置重新算空位；
  `accountRoomConflict` 在无对局时把 left 座位认成「自己的座位」（对局中仍跳过，不能靠它复活）。
- 房间列表（节点内 `room.roomList` 与跨节点 `matchmaker/openRooms.cjs`）的 `filled`/`humans` 不再把
  left 座位算成占位，满员判断与 `activeHumans()` 同口径。

**测试**：`test/lobby/tournament.test.js` 新增「赛事房已有 2 名观战者仍能转为观战」「没有对局时 left 座位只是残影：
不算占位、能重新落座」；`test/match/open-rooms.test.js` 新增「离场座位不算占位」；`test/lobby/*` + `test/persist/*`
260 通过（3 个既有 `device-switch-keeps-settings` 源码断言失败与本次无关）；`test/lobby/tournament.test.js` 全部通过。

**生效**：`server/**`（lobby.js / persist）+ `matchmaker/openRooms.cjs`：已分发 30 节点；空闲节点与
当时只有等待中赛事房的 node-15 已重启（赛事房 RGPV 重启后原样恢复、3 人仍在座），其余有对局的节点等打完再重启；
matchmaker 已重启。纯前端部分（无）—— 玩家刷新页面即可。

### 9.150 观战「只能看房主」：点队友就能切，延迟观战也切得过去（2026-12-22）

玩家反馈：观战的时候只能看房主。

**核查**：观战席 / 被淘汰的玩家本来就有一条「跟随」规则（`Match.watchPref`，社区报告 2026-10-06 第 56 条 /
PR #189）：没有手动选择时跟**座位顺序里第一个还活着的人**（通常就是房主），点队伍面板上任何队友都会
`g.watch` 切过去，并把这个选择记成偏好，之后每回合 / 每个阶段都跟着它（`_watchTargetOf` / `_defaultWatch` /
`_watchBossFields` / `_rescan`）。这条链路本身是好的 —— 用 `test/match/prep-watch.test.js` 新用例钉住：
默认 p_0（房主）→ 点 p_2 → 战斗里仍是 p_2 → 战斗里再点 p_1 → 下一回合备战仍是 p_1 → 房主被淘汰也不回退。

真正会「点了没反应」的是两处：

- **`n:<pid>` 在服务器已有战场时被一律拒绝**（`Match.watch`：`if (this.fields.length) return fail('no such field')`）。
  这一条原本是为了「别为了看备战棋盘丢掉战场流」，但观战延迟（回合结束后观看 / 按秒延迟）时，观战者看到的
  阶段比服务器**晚**：他在看备战，服务器已经在打；他点队友发来的是 `n:<pid>`，于是被拒 → 看起来就是只能看房主。
  现在 `n:<pid>` 先解释成「那个人**现在所在的战场**」（普通 / 联防 / boss 半区）：找到就直接切过去；只有那个人
  本阶段真的没有战场、而服务器又有战场时才拒绝（原意保留）。
- **延迟观战下切换观战对象本来就有一回合 / N 秒的滞后**：新战场的第一帧要等延迟队列放出来。客户端现在会在
  切换成功后说明一句「已切换观战对象：观战画面落后一回合（延迟 N 秒），回放到达后生效。」，不再让人以为点坏了
  （管理员观战是实时流，不提示）。

**文件**：`server/match/match/watch.js`、`public/js/screens/game.js`、`public/i18n/{en,ja,ko,zh-TW}.json`（2 条新文案）。

**测试**：`test/match/prep-watch.test.js` 新增 2 条（观战席默认跟房主但可切换、跨战斗 / 回合保持；`n:<pid>` 在
服务器已有战场时切到那个战场而不是被拒），连同 `feedback5-watch-follow` / `boss-cross-watch` / `room-hidden-watch`
（需 `SP_GATE_IGNORE=1`）/ `watch-bonds` 共 79 通过。

**生效**：`server/**` 需分发并重启节点（`public/**` 刷新页面即可）；赛事房所在的 node-15 是等待中的房，
重启后房间照常从存档恢复。

### 9.151 后台赛事房列表显示「[object Object]」（2026-12-22）

维护者：管理后台的赛事房间列表里会显示 `[object Object]`。

**根因**：节点每 10 秒上报的 `tournamentRooms` 里，`blocker.detail` 来自 `tournamentStartBlocker()` 的
`msg('…', {…})` —— 那是一个 `{ msgid, params }` 对象。`reportRoomDirectory()` 里用
`String(blocker.detail || '')` 拼成了字面量 `"[object Object]"`，后台「为什么不能开始」那一行就原样显示了它。

**修复**：
- `server/lobby.js`：上报时用 `renderMessage(blocker.detail)` 渲染成中文文本（`missing` 会写成
  「赛事房需要 N 名队员全部入场后才能开始」等），不再 `String()` 一个对象。
- `matchmaker/public/tournament.js` 的 `roomBlockerText`：先把 `blocker.detail` 走 `messageText(...)`
  （兼容 `{ msgid, params }`），并且把旧节点可能上报的**字面量** `"[object Object]"` 判为不可用；
  不可用时按 `blocker.reason`（`missing` / `unready` / `offline` / `content` / `node-capacity`）自己说明原因。
  这样即使某些节点还在跑旧服务端代码（有对局不能重启），后台也已经显示正常文案。
- `matchmaker/public/tournament.html`：脚本 `?v=` 从 `20261222-22` 升到 `20261222-23` —— 不改版本号的话，
  浏览器会继续用缓存里的旧 `tournament.js`。

**测试**：`test/lobby/tournament.test.js` 新增「房间目录的阻塞原因：msg() 渲染成中文文本，不是 [object Object]」，
并把后台列表用例扩充为「阻塞原因按 msg() 渲染 / 旧节点的 [object Object] 有兜底 / 按 reason 给出还差几人」；
`test/lobby/tournament.test.js` 72/72。

**生效**：`matchmaker/public/**` 刷新后台页面即生效（已分发到运行中的 matchmaker）；`server/lobby.js`
已分发 30 节点，各节点**下次重启**后上报的 detail 就是渲染好的文本（在此之前后台靠上面的兜底显示正确文案）。

### 9.152 延迟观战：点别人立刻切过去（2026-12-22）

维护者：延迟观战（「回合结束后观看」）里点队伍面板换人，只有右上角的名字和盟约在变，战场还是原来那个，
要到下一回合开始才换成选的那个人。要求做到**及时切换**。

**根因**：延迟队列只收到**当前观战那一场**的帧（Match 的战场广播按 `watchersOf(fieldId)` 发）。观战者点别人时，
服务端当场把 `g.watch` 的 `m.field` + 快照压进延迟队列 —— 那一帧是在**直播时间**捕获的，只能在下一回合的回放里
放到对应位置。所以在当前这一回合的回放里，画面没有新战场的任何帧，只能继续播原来的。

**修复**（延迟观战者拿到每一场战场的延迟帧，切换时在自己的延迟时间轴里立刻换台）：

- `Match.addSpectator(playerId, hidden, buffered)`：`buffered` = 观战延迟的观战者。`Match.setBufferedSpectators`
  在后台改延迟策略 / 观战者离开时同步；`Match.fieldViewers(fieldId)` = 该场的观众 + 所有 buffered 观战者。
- `server/match/fields.js` 的 `_emit` 改用 `fieldViewers`：buffered 观战者因此收到**每一场**战场的 `b.ev` / `b.snap`；
  场上单位增减时再补一份 `m.field`（否则切过去时后出现的单位没有 UnitInfo，会被画成占位）。
- `_defaultWatch` 给 buffered 观战者额外发**每一场**的 meta（`_sendAllFieldMetas`）；`_followScout` 把**所有队友**
  的备战棋盘推一份（备战阶段点别人也要能立刻切）。这些「指定看哪一场 / 哪一块」的帧带 `assigned` / `watched` 标记。
- 延迟队列：帧带 `fieldId`；**只放他现在看的那一场**（非当前的战斗 meta 进 stash 而不是放给客户端，避免重复
  `m.field` 让战场重新进场；备战棋盘照常实时刷新）。`assigned` / `watched` 帧在**放出时**才改当前战场 ——
  直播那边换阶段不会提前改掉他正在回放的那一回合。
- 观战者点别人（`g.watch`）：对局收下之后，`Lobby.switchDelayedSpectator` 把目标战场在**延迟时间轴**上最新的
  meta + 快照立刻补发（来自 stash，仍然是落后一回合的内容），画面当场切换；之后的帧按新战场继续放。
- `Match` 的宿主（版本宿主 worker）通过 `MatchProxy.addSpectator` / `setBufferedSpectators` 转发（`_notify`），
  `entry.js` 按方法名调用，不需要额外的 IPC 帧。
- 客户端删掉上一版那句「切换将在回放到达后生效」的提示（现在是即时的）。

**测试**：新增 `test/match/delayed-spectate-switch.test.js`（buffered 观战者收全每一场的 meta/帧、普通观战者和玩家
只收自己那一场、`setBufferedSpectators` 开关）；`test/lobby/tournament.test.js` 新增「点别人时把目标战场在延迟
时间轴里的画面立刻补发」；`test/match/watch-bonds.test.js` 的 FieldRunner 桩补 `fieldViewers`。相关 178 通过；
i18n 100%；`check-features` 27/27（`addSpectator` 的新签名同步了补丁检查）。

**生效**：`server/**` 分发 30 节点并重启（node-15 的赛事房 RGPV 等待中，重启后照常从存档恢复）；
`public/**` 刷新页面即可。

### 9.153 服务端结算（赛事房）的 boss 回合没有「左右半场」按钮（2026-12-22）

维护者：到了 14 回合进入战斗后，下面没有切换查看左右半场玩家的按钮。检查后确认这不是 UI 代码被改坏，而是
**赛事房改成服务端结算**（§9.147 的公平性改动：赛事房强制 `clientCombat=false`）带来的：左右半场的 ‹ › 药丸
以前只在**客户端结算**的 HUD 里算（`public/js/screens/game.js`：`cc && combat && field.local && …`；HUD 的
`client` 参数也只在 `cc` 时传）。服务端结算走的是另一条分支（只有一个按 `m.public.fields` 轮换战场的
‹ 自己 › 药丸），所以一场 boss 战场（两个半场）没有任何左右切换。

**修复**（相机本来就在客户端，服务端只负责发帧，两种结算方式都应该有半场）：

- `public/js/screens/game.js`：`layers` 去掉 `cc` / `field.local` 限制；`m.field`（服务端结算）不带 `players`，
  按 `fieldId` 从 `m.public.fields` 补一份 `layerField` 再算左右（服务端 boss 场按 `players` 顺序分 L/R，
  与 `bossRounds.js` 的 `side: j === 0 ? 'L' : 'R'` 一致）。`[layer]` / 观战某人的半场相机 effect 也改用 `layerField`。
- `public/js/ui/combatHud.js`：把 ‹ › 半场药丸抽成 `LayerPill`，客户端结算与服务端结算两个分支共用；
  服务端分支在战场有半场时用它（否则仍是原来的战场轮换）。
- 观战延迟的观战者同样受益：相机是纯客户端操作，半场切换立即生效，不受「落后一回合」影响。

**测试**：新增 `test/ui/server-run-halves.test.js`（boss / 隐秘核心 / 联防 的 meta 补上 players 后算出
L/ALL/R；game.js 不再要求客户端结算并从 `m.public.fields` 补 players；combatHud 两个分支共用 LayerPill）3/3。

**生效**：纯前端（`public/**`），已分发 30 节点，刷新页面即可（赛事房 / SP_COMBAT=server 的 14、15 回合都有）。

### 9.154 延迟观战（服务端结算）换场不跟随被观战者（2026-12-22）

维护者：延迟观战时，进入联防（以及最终攻势）不会自动切到「对应的那个联防玩家」上。问是不是原版也这样。

**核查**：原版（以及本服的客户端结算）里，观战席 / 被淘汰的玩家是「跟着某个人」的：阶段一变
（各自行动 → 联防 / 最终攻势 / 隐秘核心），画面跟到他所在的那一场，相机对准他那一半（research 09 §3.1
DeadAutoObDn「preparation」）。客户端结算靠 `b.start` 的 `watch` 做到；**服务端结算**（赛事房 / SP_COMBAT=server）
原来没有这条：换场后 `m.field` 只是换了 fieldId，客户端不知道「跟的是谁」，于是停在 全景 / 别人的半场。
延迟观战不是原因，只是让这件事晚一回合出现。

**修复**：
- 服务端 `server/match/match/watch.js`：指定战场（`assigned`）的 `m.field` 现在带 `watchedPlayer` ——
  `_defaultWatch` / `_resync` 用 `_watchTargetOf`（观战席 / 被淘汰的人才有；本场玩家不带），`g.watch` 用手点的
  那个人（或偏好）。`_sendField(playerId, fieldId, assigned, watchedPlayer)`。
- 客户端 `public/js/screens/game.js`：服务端结算时认 `field.watchedPlayer`，把它设成 `watching` / `watchWho` ——
  战场换到 `u` / `b1` 时画面自动跟过去，相机走到那个人那一半，盟约条也跟他对齐。两条保护：
  手动点过别人、而他那一场还在时不被延迟队列里更早的指定帧拉回；跟着的人被淘汰 / 换场后原来那场已经不在
  `m.public.fields` 里了，就以服务端的指定为准。客户端结算不受影响（`combatMode: 'client'` 直接跳过）。
- 延迟队列本身不用改：`assigned` 帧在**放出时**才切换当前战场（§9.152），`watchedPlayer` 随它一起到达，所以
  延迟观战是「晚一回合但自动跟过去」。

**测试**：`test/match/delayed-spectate-switch.test.js` 新增「指定战场的 m.field 带 watchedPlayer」（各自行动跟着
p_2、联防换场仍然跟着 p_2、本场玩家不带）；`test/ui/server-run-halves.test.js` 新增客户端采纳 / 手动保护 / 客户端
结算不受影响的源码断言。相关 159 通过；ESLint 0 error；i18n 100%；`check-features` 27/27。

**生效**：`server/**` + `public/**` 已分发；空闲节点与 node-15（赛事房等待中，重启后恢复）已重启，
其余有对局的节点等本局结束后生效。

### 9.155 联防倒地干员的再部署时间：曾改为延续剩余时间，已回退（2026-12-22 / 2026-12-23）

维护者：第三期下半，干员打完自己的对战、没有漏怪进入联防时，倒地的干员应该接着自己那边打完时的剩余时间继续
倒计时复活，而不是重新从完整再部署时间开始。

**2026-12-22 的实现**：按维护者的要求加了 `BattleResult.unitsEnd[].respawnLeft` → `carryState`
`{ down: true, respawnLeft }` → 联防开场「强制退场」后 `respawnAt = time + respawnLeft`；客户端结算的
`server/match/fields.js` 也保留这个字段。golden `matches / coop2-NORMAL-1-coverage-standins` 因此移动
（联防多救回 1 点 LP、多 1 杀）。

**2026-12-23 回退**：维护者要求核对上游版本。`Stronghold-Protocol-v0.4.2-update.zip` 里上游是**重置**：

- `server/match/unite.js`：`if (!u.alive) { carry.set(u.uid, { down: true }); continue; }`（不传剩余时间）。
- `server/sim/battle/lifecycle.js`：联防开场「强制退场」后按完整再部署时间重读
  `respawnAt = deathAt + respawnTime × persist.redeployMul × s.redeployMul`；注释写明
  “Its timer is its full redeploy time (the official setup carries only hp / tech per operator …; the user confirmed
  it restarts)”。
- 官方联防 setup（`docs/research/09-ux-official.md` §3）：`HelpBattleInfo { players: [{ deployment,
  charBattleStatusList: [{ instId, hp, tech }] }] }` —— 只有生命 / 技力，没有剩余再部署时间。

因此「延续剩余时间」没有上游 / 官方依据，是当时按维护者口述加的自定义规则。按维护者 2026-12-23 的要求已回退：
`lifecycle.js` / `unite.js` / `fields.js` 恢复完整计时，`test/content/unite-respawn-continues.test.js` 删除，
`unitedown` / `docs-consistency` 的断言与 `META` / `SIM` / `PLAYING` / `design/engine` / `design/match` /
`history §19.3` 的说明恢复原文，golden 恢复（`coop2-NORMAL-1-coverage-standins` 回到 teamLp 70 等）。

**回退后的测试**：unite / 联合 / docs 相关测试恢复通过；golden 全量通过。`server/**` 已重新分发，空闲节点重启
生效。

### 9.156 联防不能切换左右半场（2026-12-23）

维护者：联防也变成不能切换左右半场了，问是不是跟 §9.153 的 boss 问题一样。

**核查**：是同一类「服务端结算的 m.field 不带 players / sides」问题，但还叠加了三处会把手动切到的半场打回
全景 / 别人的半场；另外联防的左右归属与 boss **相反**，按 boss 的规则算会把两个 helper 标反：

- 赛事房是服务端结算（`clientCombat=false`），`m.field` 只有 fieldId / kind / rect / units。左右半场靠
  `m.public.fields[].players` 补（§9.153）。
- **延迟观战者（spectatorDelayPolicy: round）每次场上单位增减都会收到一份新的 `m.field`**（§9.152 的补发）。
  入场 effect 只要看到新的 field 对象就 `setLayer(helperHalf || 'ALL')` 并重设相机 —— 于是切到某半场后，下一次
  单位增减又被拉回全景，看起来就是「切不了」。
- 「前往查看某人」的半场 effect 用 **field 对象身份**去重，新的 meta 对象同样会被当成「新的一场」，把玩家手动
  切到的半场拉回被跟随者的半场（跟着 p_1 时尤其明显）。
- **`watchedPlayer` 以前只在 `assigned`（buffered 延迟观战）时才带上**：实时观战席、被淘汰的人、漏怪后没进联防
  的人（都不是 buffered）从来没收到过它；`_resync` 又只给 `ps.spectator` 带这个字段 —— 死亡观战 / 掉线重连后
  自动跟随实际上一直不生效（§9.154 的自动跟随也受这个影响）。再加上客户端用 `field.players` 判断（服务端
  m.field 没有 players），这条路径是死的。
- `flyOpsFor`（浮窗里队友的干员列表）传的是原始 `m.field`：服务端结算没有 `players` / `sides`，于是联防 / boss
  的浮窗里队友那一栏一直是空的。
- 联防两个 helper 的左右：`unite.js uniteBattleOpts` 给**第一个** helper `colOffset +8`（右半场），
  `battle/runner.js` 的客户端结算也按这个算 `sides`；而客户端 `sidesOf()` 原来按「第二个人在右」补，
  服务端结算的联防因此把 L/R 标签、跟随目标都算反了（boss 的确是第二个人在右）。

**修复**：

- `public/js/battle/observe.js` `sidesOf()`：没有显式 `sides` 时按战场类型补 —— 联防两人时**第一个在右**、
  单人 helper 在左；boss / 隐秘核心仍是第二个人在右；客户端结算自带的 `sides` 优先。
- `public/js/screens/game.js` 入场 effect：同一战场、同一场战斗（`fieldId` + `kind` + `prep` + `battleId`）的新
  meta 只更新单位，不再重置 `layer` / 相机；看板 → 该玩家的普通战斗（`n:<pid>`）、客户端补发仍算新的一场。
  入场半场改用 `sidesOf`（联防第一个 helper 在右）；盟约条也按补好的战场（`layerField`）选人，服务端结算切到
  哪半就显示哪半的盟约；浮窗的队友干员（`flyOpsFor`）同样用 `layerField`，联防 / boss 不再空。
- 「前往查看」的半场 effect：去重键从 field 对象改成稳定的 `fieldId:battleId:kind`，同一战场的新 meta 不重复
  应用被跟随者的半场，玩家手点的 ‹ › 保持。
- `watchedPlayer` 自动跟随：客户端改用 `layerField`（`m.public.fields`）判断，且**自己就在这一场时跳过**（返回
  自己的战场不会被旧偏好拉去队友半场）。
- `server/match/match/watch.js` `_sendField`：`assigned` 与 `watchedPlayer` 各自独立 —— 实时观战 / 被淘汰 /
  漏怪的人没有 `assigned`，现在也带 `watchedPlayer`。新增 `_followedOnField`：只在目标确实在这一场里时才跟随
  （偏好不在本场就用本场第一个人；自己就在本场 → null），`_defaultWatch` / `watch()` / 重连都走它。
- `server/match/match/platform.js` `_resync`：被淘汰 / 漏怪的人重连时也带「跟的是谁」（以前只有观战席）。

**测试**：`test/ui/server-run-halves.test.js` 6/6（联防第一个 helper 在右 / 单人 helper 在左 / boss 不变 /
客户端自带 sides 优先、跟随目标半场正确；同战场新 meta 不重置 layer；`watchedPlayer` 按 `layerField` 且自己
在本场时跳过）；`test/match/delayed-spectate-switch.test.js` 4/4（新增：实时观战者 / 手动切人 / 被淘汰的人
重连 / 观战席重连都带 watchedPlayer，本场玩家不带、旧偏好不会把人从自己的战场拉走）。相关 189 条（observe、
watch-bonds、bond-stage、command-spectate、boss-cross-watch、prep-watch、clientCombat、赛事房）全过，另跑
`test/ui/team-flyout.test.js`；ESLint 0 error。

**生效**：`public/js` 刷新页面即可；`server/match/match/watch.js`、`platform.js` 需要重启节点（空闲节点已重启，
有对局的节点等本局结束后由滚动重启补上）。

### 9.157 延迟观战进入时没有默认画面（空白场地，要自己点玩家）（2026-12-23）

维护者：延迟观战进去没有默认观看房主，而是一个空白的场地，要自己点对应的玩家才看得到；要求与正常观战一致。

**原因**：赛事房的「回合结束后观看」（`spectatorDelayPolicy: 'round'`）下，延迟观战者加入 / 重连 / 对局刚开始时，
`Match._resync` 发出的 `m.public`、指定战场的 `m.field`、`b.snap` 全部进延迟队列，`at = Infinity` 压到本回合
SETTLE；客户端因此一直没有 field / public 可选，屏幕空白。正常观战是立即收到这些帧，所以默认就停在房主 / 被跟随者
的战场。

**修复**（`server/lobby.js`）：

- 新增 `seedDelayedSpectator`：延迟观战者刚进入、重连、对局开局时，给入场用的三类帧（`m.public`、指定战场的
  `m.field`、`b.snap`）各放行一次（`left` 上限 6，防止某类一直不来把后续帧也提前放出去），由
  `queueSpectatorFrame` 以 `at = now` 入队，下一次 flush 立即送出；之后的帧仍按延迟队列 / 回合回放走。
- 设置点：`spectate` 中途进入、`resyncNow` 重连、对局创建后对所有已有的延迟观战者；`clearSpectatorQueue` /
  `syncDelayedSpectators` 会清掉过期的 seed。
- 入场画面是**进入那一刻**的当前状态（与正常观战一致）；之后仍落后一回合。这是这次按维护者要求做的折中，
  `[ASSUMED]` 允许入场时看到一次当前帧。

**测试**：`test/lobby/tournament.test.js` 新增：入场三帧（public / 指定战场 meta / 快照）立即放、默认战场被选中、
第 4 帧起仍压在队列；中途进入与重连会设 seed，重连先清旧的。`tournament` + `delayed-spectate-switch` 79/79 通过。

**生效**：`server/lobby.js` 分发 + 重启节点后生效。

### 9.158 联防相机状态跟随上游（2026-12-23）

维护者：对局中看联防阶段显示一整个超大场地（两半拼起来的 20 格），需要跟原来一致；随后明确「联防阶段相机状态
也要跟随上游」，并确认 boss 与上游一致。

**上游 v0.4.2 的实际相机状态**：

- 入场：`setLayer(helperHalf || 'ALL')`，`setCam(kind, helperHalf ? layerCamera(...) : { rect, side, ... })` —— 只有
  **单人 helper**（`loneHalf`）按半场取景；两名 helper、观战者 / 被淘汰 / 漏怪的人都是**全景**（20 格）。
- 相机半场只在**手动**「前往查看」/ ‹ › 时切（`watchWho` 由点击设置）；没有服务端的自动半场状态。
- boss / 隐秘核心：两人场全景，单人场按半场（`lone`）。

**本服的实现**（现在与上游一致）：

- 入场不再按观战者自动切半场（去掉临时的 `observerHalf`），恢复 `startLayer = helperHalf || 'ALL'`；单人 helper
  仍按半场。
- 自动跟随（服务端 `watchedPlayer`）只切换**战场**，不改变相机半场：`watchWho` 带 `auto` 标记，「前往查看」手点
  仍然会切半场；‹ › 半场药丸照常可用（赛事房也有）。
- boss / 隐秘核心保持上游：两人全景、单人半场；自动跟随同样不拉半场。

**保留的本服改动**：`sidesOf` 对服务端结算的联防按「第一个 helper 在右半场」补 sides（上游没有服务端结算的
半场，但本服需要正确的 L/R 标签）；半场药丸在服务端结算也可用。

**测试**：`test/ui/server-run-halves.test.js` 断言入场 `startLayer = helperHalf || 'ALL'`、没有 `observerHalf`、
自动跟随 `auto: true` 且 `if (who.auto) return`；相关 70 条通过（observe / watch-bonds / team-flyout）。

**生效**：纯前端，刷新页面即可。

### 9.159 第三期下半房间的名片显示第一期的红豆（账号 / 本机名片隔离）（2026-12-23）

维护者：玩家小艾#9192 进入第三期下半版本的房间，座位名片是第一期的红豆（Vigna）。

**核查**：名片 `room.card` 是账号云端 / 房间 `seats[].card` 的 charId。跨时期名片本身是 #877 的既定功能
（任一官方时期的候选，切版本保留，见 §37.325）；红豆在名册里的时期是 `act1autochess@V1_1` / `act1autochess` /
`act2autochess@V2_1`，第三期下半没有她的 chess 记录，所以第三期下半房间显示的就是名册里的第一期/第二期上半红豆。
真正的问题在**账号与本机的名片同步**：

- `matchmaker/public/account-title.js pullPrefs` 把云端设置写回 localStorage，但游戏页的
  `public/js/ui/accountSettingsBridge.js` 只重读 loadout / ownership / diy，**没有重读 card**。`cardStore` 停在
  模块加载时的本机值；进房时 `installCardSync` 把本机旧名片推给服务器，盖掉账号云端的名片（换设备 / 换账号 /
  同一浏览器上一任玩家的残留）。
- 云端**没有** card 记录时，`pullPrefs` 会把本机非空的 card 合并进账号（`/api/prefs/merge`），新账号会继承
  上一任玩家的名片。

**修复**：

- `public/js/ui/accountSettingsBridge.js`：云端落盘 / 页面安装后重读 `sp.pref.room.card` 到 `cardStore`（没有就是
  `''` = 默认）；随后 `installCardSync` 把账号的名片（或清空）同步给房间。
- `matchmaker/public/account-title.js`：`domain === 'card'` 且云端没有记录时，**删除**本机 key、不并入账号 ——
  账号的空白就是「默认」，不再继承设备上的名片。云端 record 存在时仍以云端（包括空字符串）为准。

跨时期名片（#877）保留：本人选的第一期干员仍能在第三期房间显示；这次只阻止「本机/上一账号的名片被当成账号的」。

**测试**：`test/ui/account-settings-sync.test.js` 10/10（DOMAINS 含 card、card 不并云、bridge 重读 card）；
`card-pref-sync.mjs` 相关；`seat-art` 21/21。

**生效**：前端 + 维护者页面静态文件，刷新即可。已存在的账号云端 card 不会被自动改写；如果某账号的云端名片
已经是旧的红豆（旧合并或本人选择），需要该账号在「更换立绘」里重选一次（或后台重置 card）。

### 9.160 公开同盟列表没有赛事房的「观战」按钮（2026-12-23）

维护者：公开同盟列表里的赛事房显示「仅本队可加入」（禁用），非本队玩家**没有观战按钮**，没法从列表进去观战。

**原因**：`public/js/screens/lobby.js` 里普通「公开同盟」弹窗
（`browseOpen && allyOpen`）只传了 `onJoin`，**没传 `onSpectate`**。`public/js/ui/roomList.js` 的 `RoomRow`
只在 `onSpectate` 存在时才画观战按钮，所以整张普通公开同盟列表（不只赛事房）都没有观战入口；「公开深潜」
那一处传了，所以深潜房一直有。

服务端本来就没问题：`server/lobby.js roomList()` / `matchmaker/server.js /api/rooms/open` 都下发
`variant: 'tournament'`、队伍名和按观看者算的 `joinable`，赛事房 `maxSpectators: null`（观战不限人数），
`room.spectate` 也不按队伍成员限制普通观战。

**修复**：普通公开同盟列表把 `onSpectate` 传给 `RoomListDialog`，回调与「加入」一致：先关掉列表和同盟模拟
（`setBrowseOpen(false); setAllyOpen(false)`），再走 `spectateRoom(code, node)`（跨节点带 `?n=` 与
`spectate=1`，落地按观战进房）。非本队成员点「观战」即可观看赛事房；本队成员仍用「加入赛事房」。

**测试**：`test/ui/lobby-browse.test.js` 5/5（新增：公开同盟列表必须传 `onSpectate` 并调用
`spectateRoom`；列表行有观战按钮、赛事房提示不限人数）。

**生效**：前端静态文件，刷新即可。

### 9.161 点「赛事房」弹出「要公开这个同盟吗」（2026-12-23）

维护者：在「同盟模拟」里点「赛事房」创建赛事房，进房却跳出「要公开这个同盟吗？」的公开同盟询问。

**原因**：赛事房由服务端创建即公开（`room.listed = true`），前端 `create()` 也正确地跳过了
`markListPrompt()`。问题是**上一次建房留下的会话标记** `sp.listPrompt` 没被消费（旧版本、换节点前提前关页、
建房请求失败等），而 `screens/room.js` 的 `takeListPrompt()` 会在**下一次进入任何房间**时取走它并弹框 ——
于是下一间赛事房（或已经公开的深潜房）凭空问「要公开这个同盟吗」。本地用真实服务器 + 浏览器复现：
预置 `sessionStorage['sp.listPrompt'] = '1'` 后点「赛事房」，房间 variant 是 `tournament`，询问框照常弹出。

**修复**：

- `public/js/screens/lobby.js`：`create()` 一开始先 `takeListPrompt()` 清掉上一次的遗留标记，再发
  `room.create`；普通合作房建好后仍会 `markListPrompt()` 重新写入，赛事房 / 已公开的深潜房不写。
- `public/js/screens/room.js`：询问框的显示条件加上 `room.variant !== 'tournament'` 和 `room.listed !== true` ——
  赛事房创建即公开、已经公开的房都不用再问（即使标记从别处漏进来也不会弹）。

普通合作房的「要公开这个同盟吗」保持不变。

**测试**：新增 `test/ui/tournament-list-prompt.test.js` 4/4（create 前清标记、赛事房不写标记、房间页排除赛事房 /
已公开房、标记写一次取一次即自毁）；`echo-public-list` / `lobby-browse` / `lobby-hub` / `room-list` /
`tournament` / docs 共 168 个测试全过。浏览器复现脚本在修复后：赛事房正常进入，`listask=false`。

**生效**：前端静态文件（两个 screens 文件），刷新即可。

### 9.162 大厅「赛事大厅」：直接浏览 / 加入 / 观战当前赛事房（2026-12-23）

维护者：有比赛时，玩家不该先找到「同盟模拟 → 公开同盟」才能看赛事房。大厅左侧（队长创建「赛事房」磁贴同一列）
新增「赛事大厅」磁贴：有赛事房可看时出现，点开只列赛事房 —— 本队队员可以直接加入自己队伍的房间，其他博士点
「观战」即可观看。

**入口与数据**：

- `public/js/screens/lobby.js`：大厅每 15 秒问一次匹配服务的跨节点公开目录（服务端 3 秒缓存，
  `public/js/ui/roomList.js` 的 `fetchTournamentRooms`），有 `variant: 'tournament'` 的房间才显示磁贴；
  页面隐藏时不问，进房 / 回大厅会重新取。磁贴 `testId="tournament-browse-tile"`，名字 **赛事大厅**
  （`TOURNAMENT HALL`）。点开是 `RoomListDialog variant="tournament"`，加入走 `enterRoom`、观战走
  `spectateRoom`（跨节点同样带 `?n=`）。
- `public/js/ui/roomList.js`：`RoomListDialog` 增加赛事房模式，节点内 `room.list` 与跨节点目录都只保留
  `variant === 'tournament'`；标题 / 说明 / 空列表 / 载入文案独立。行内沿用现有规则：本队队员（
  `joinable === true`）可「加入赛事房」，其他人「仅本队可加入」+「观战」；已开局只能观战，赛事房观战不限人数。
- 房间数据的可见性仍由 `server/lobby.js roomOpen` / `matchmaker/openRooms.cjs pickOpenRoom` 负责：赛事房
  满员、已开局仍留在列表（后台要能找到并开始），观战不限人数。**不需要改服务端**，纯前端刷新生效。

**按钮名字**：`赛事大厅`（不是「赛事房间」）—— 它同时承担「看比赛」和「队员回自己房间」，大厅里也不会和队长
创建用的「赛事房」混淆；英文 `TOURNAMENT HALL`。

**测试**：新增 `test/ui/tournament-hall.test.js` 3/3（磁贴 / 15 秒刷新 / 只列赛事房 / 观战入口 /
`fetchTournamentRooms` 过滤）；浏览器烟测（真实服务器 + 拦截跨节点目录）显示「赛事大厅」磁贴，列表只有赛事房，
非队员「观战」可用、加入禁用。`node tools/i18n.mjs check --all --strict` 四语言 100%。

### 9.163 后台「赛事房间」出现 1 个队伍 4 个房间（测试服冒充节点上报）（2026-12-23）

维护者：管理后台的赛事房间列表里，同一个队伍（超级小艾）出现 4 间赛事房。

**根因**：不是线上真的开了 4 间房，而是**本地 e2e / 调试服务器被当成了线上节点**。`server/lobby.js` 旧的节点号算法是
`PORT > 3000 ? PORT - 3000 : 0`；`startRealServer` 用随机端口起测试服（如 44513），于是测试服认为自己是 `node-41513`，
每 10 秒把测试房上报到 `127.0.0.1:3090` 的**正式匹配服务**。测试脚本用赛事队长账号（小艾#9192）创建赛事房做浏览器
验证，这些房间就出现在正式后台 —— 同一队长的多次测试 = 4 间同队房间。`content/rooms.json` 里确实有
`node 41513/33635/14200` 这类非法节点，测试服退出后匹配服务还保留着它们。

**修复**：

- `server/lobby.js`：节点号只认 `node-N` 目录、3001–3030 端口或显式 `SP_NODE_NO=1..30`；显式 `0` / 其它端口 = 0
  （不是节点，不上报）。三处重复的算法合并为 `currentNodeNumber()` 并导出供测试覆盖。
- `matchmaker/server.js`：`/api/rooms/report` 只接受 1..30 的节点号，收到上报时清掉缓存里已有的伪节点；
  `liveTournamentRooms` / `writeRoomDir` 也跳过非法节点。已重启 matchmaker，旧的 4 条伪房间条目立即消失。
- `test/e2e/client.mjs`：`startRealServer` 显式设 `SP_NODE_NO=0`，e2e 服务器永远不会上报房间目录。
- 额外防线（同一队伍只允许一间赛事房）：`create` 发现本队已有赛事房时拒绝新建（房间空壳则先收掉）；
  `syncTournamentRooms` 每 5 秒按队伍去重，保留「对局中 > 真人数多 > 新」的一间，收掉空壳 / 旧房并记日志。
  这样即使队长换节点 / 掉线重开，也不会再在后台堆出同名房间。

**验证**：`node --test test/lobby/node-number.test.js test/lobby/tournament.test.js ...` 99/99；向正式匹配服务 POST 一个
`node:9999` 的假上报，`content/rooms.json` 不出现非法节点；重启后 `content/rooms.json` 的 30 个节点号全部合法、
没有遗留赛事房。`server/lobby.js` 已分发；滚动重启会只挑**没有对局 / 连接 / 房间**的节点应用，绝不打断比赛。

**注意**：这次后台里的 4 间房是本机测试产物，不是玩家数据；线上玩家没有丢失任何房间。

### 9.164 赛事「统一出怪，商店按队伍分种子」（2026-12-23）

维护者：统一随机种子下所有赛事房商店序列完全一样，重复感太强。

**改法**：统一随机种子仍然决定 **出怪 / 战场 / 首领 / 奖励 / 随机封禁的盟约**（`rngSetup` / `rngWaves` /
`rngDraft` / `rngMeta` 不变），只有**商店 RNG** 额外派生一个 salt：

- `server/match/Match.js`：`rngShop = createRng(deriveSeed(seed, `shop:${shopSalt}`))`；没有 salt 的普通对局
  继续用 `shop`，与以前逐字节一致。
- `server/lobby.js`：赛事房开赛时传 `shopSalt = `${tournamentTeamId || room.code}:${matchNo}`` ——
  不同队伍商店不同，同一队同一局可复现，下一局（matchNo 变化）商店也会换。
- `server/match/host/proxy.js`：`shopSalt` 进 worker 白名单（赛事房是服务端结算，可能在 worker 里建 Match）。
- 后台赛事页的「统一随机种子」改为「统一出怪种子（商店按队伍）」，悬浮说明写清楚。

**封禁的盟约**：随机禁用的羁绊来自 `rngSetup` 的 `drawDisabledBonds`，不经过商店流，所以所有赛事房依旧完全一致；
后台手动勾选的禁用策略（`bannedBands`）本来就是全局配置。测试显式断言不同 `shopSalt` 的
`disabledBonds` / `bannedChess` 相同，`rngSetup` / `rngWaves` / `rngDraft` / `rngMeta` 的抽样也相同。

**测试**：新增 `test/match/tournament-shop-seed.test.js` 3/3（同队同局可复现、不同队/不同局不同、
出怪/封禁盟约/奖励不变、worker 转发 salt、大厅按队伍 + 局号生成 salt）。普通对局不传 salt，golden 不受影响。

**生效**：`server/**` 分发 + 节点重启（滚动重启只挑无对局/无连接的节点）；**已经在跑的对局保持原商店**，
下一局开始使用。后台赛事页刷新即可看到新标签。

### 9.165 新时装：吉星「幻梦奇境」、赫拉格「严霜之下」（2026-12-23）

官方 2026-12-02「星星不愿入睡」上新：

- 吉星：`char_4203_kichi@epoque#61` → 模型 `char_4203_kichi_epoque_61`，`幻梦奇境`，`时代/LXI`
- 赫拉格：`char_188_helage@snow#9` → 模型 `char_188_helage_snow_9`，`严霜之下`，`冰原信使/IX`

**本地优先的路径**（服务器的 `public/assets` 是 `shared/assets` 的 junction，所以放到这里所有节点都能直接用）：

```text
shared/assets/skins/<model>/front/<model>.{skel,atlas,png}
shared/assets/skins/<model>/back/<model>.{skel,atlas,png}
shared/assets/skins/<model>/portrait.png      # 资源包完整性用；清单实际用下一行
shared/assets/skins/<model>/avatar.png
shared/assets/char/skin/<model>.png           # 皮肤立绘（180×360）
shared/assets/char/skin_avatar/<model>.png    # 皮肤头像（180×180）
```

`data/assets.json` 里写同源相对地址（客户端 `sameOriginAsset` 统一收成 `/assets/…`，再由服务器的「本地优先、
资源站兜底」处理）：

```text
portrait/portraitE2: /assets/char/skin/<model>.png
avatar:              /assets/char/skin_avatar/<model>.png
spine.front/back:    /assets/skins/<model>/{front,back}/<model>.{skel,atlas,png}
```

资源站兜底路径与此一一对应：`https://assets.luobomiao.love/assets/skins/<model>/…`、
`/assets/char/skin/<model>.png`、`/assets/char/skin_avatar/<model>.png`（本次本地已有，不依赖兜底；以后要上传
资源站时按这三条复制即可）。

**清单**：`shared/data/assets.json`（线上）、`repo-sync/data/assets.json`（仓库相对地址）、
`patcher/features/game-core-data/files/data/assets.json`（补丁快照）三份都写入；`spine` 的
`anims/animations/events/hits/bounds` 由 `tools/fix-skin-spine-meta.mjs --apply --sync --only …` 解析补全。
本地节点请求带 hash 的清单路径和原始 `/assets/...` 路径均 200。

**测试**：`assets-skins` / `assets-skin-battle-anims` / `skins` / `ui/skin-picker` / `ui/picture-skins` 共 58/58。
刷新页面即可在两名干员的「更换立绘」里看到新时装；无需重启节点。

### 9.166 可露希尔主题下 2 倍速按钮盖住策略指令（2026-12-23）

维护者：换到可露希尔主题后，顶栏右侧的「2 倍速」按钮压住了「策略指令」按钮；要求检查其它主题。

**根因**：`.gm__effects`（策略指令 + 效果图标那一列）是绝对定位，`top` 只按 `--gm-cd-foot`（官方主题的
倒计时 / 准备脸的脚）算。但 `.gtop__right` 这一列里排在 `.gm__effects` 前面的还有 SpeedVote（2 倍速）、
PauseVote（暂停投票）、准备就绪等按钮；官方主题的倒计时很高时，SpeedVote 正好落在 `--gm-cd-foot + .3rem`
的位置，与 `.gm__effects` 的顶边重叠。实测三套官方 prefab 主题都命中：

- `ac_n_initial`（默认官方主题）：倒计时脚 4.362rem，SpeedVote 底 ≈ 5.042rem，策略列旧顶 4.662rem；
- `ac_n_iron`（乌萨斯）：2.3153 / 2.9953 / 2.6153；
- `ac_s_closur`（可露希尔）：2.952 / 3.632 / 3.252。

**修复**：

- `public/js/screens/game.js`：`useLayoutEffect` 量 `.gtop__right` 的实际 flow 底边（不含 `.gm__effects`，
  它在 `.gm__hud` 下），换算成 rem 写到 `.gm__hud` 的 `--gm-right-foot`；`ResizeObserver` 监听
  SpeedVote 出现 / 消失、换主题、字号变化，`resize` 兜底。
- `public/css/screens/game.css`：`.gm__effects` 的 `top` 改为
  `max(2.4rem, calc(var(--gm-cd-foot) + .3rem), calc(var(--gm-right-foot) + .1rem))`，`.gm.has-readywhy`
  同样在 `max(...)` 基础上加一行。手写 HUD 下 `--gm-right-foot` 约 1.48rem，仍由 2.4rem 决定，布局不变。
- 这样三套官方主题的 SpeedVote/PauseVote/准备按钮都会把策略列往下让；其它字体缩放、自定义主题、窄屏
  也由实际测量覆盖。

**测试**：`test/ui/countdown-strategy.test.js` 新增右栏底边几何断言（合成高 TV + 三套已安装官方主题），
连同 `speed-vote-hud` / `prefab-hud` / `match-topbar` 共 46/46 通过；e2e 套件需要本机 Chrome，这里用 Edge
跑时导航超时，未作为结论。

**生效**：纯前端 `public/js` / `public/css`，同步到 30 节点，**刷新页面**即可。

### 9.168 干员调配改了技能，游玩里没变（账号云同步 409 覆盖本机 / 拉取竞态）（2026-12-23）

玩家反馈：在调配里改了干员技能，游玩中发现没有变。维护者补充：出问题的玩家是以前注册的；怀疑与之前的账号数据同步有关。

**核查（账号云同步链路，确实找到会直接造成该现象的缺陷）**：

1. **409 一律采纳旧云端并广播**（§9.63 2026-12-03 加的「409 写回后广播 `sp-prefs-pulled`」）：
   `matchmaker/public/account-title.js` `schedulePush` 对**所有** 409 都把 `server.payload` 写回 localStorage
   并广播；`public/js/ui/accountSettingsBridge.js` 收到广播后把 `loadoutStore.byChar` / `ops` 设为旧云端值，
   `installLoadoutSync` 随即把这份旧调配用 `room.loadout` 发回游戏服，覆盖掉玩家刚改好的 seat.loadout。
   - `version_conflict`：另一台设备 / 标签页 / 上一次页面先写过（云端 `version` 已前进），本机 `baseVersion` 过期即 409；
     **老账号有既有云端 loadout 记录（`cur > 0`），任何过期 base 都会走这里**。
   - `mass_removal_guard`：云端条目 `oldN >= 4` 且本机 `newN < ceil(oldN/2)`（例如「全部恢复默认」、导入小配置）也会 409；
     旧代码同样把云端旧调配写回并推回游戏服 —— 玩家重置/修改后进游戏仍是旧技能。客户端从未实现服务端的 `force: true` 确认路径。
2. **拉取 / 轮询覆盖本机未推送编辑**：`pullPrefs` 的 `/api/prefs` 返回前（老账号云端数据更大更慢）或
   `pollPrefVersions` 的请求窗口里，玩家刚改的 loadout 会被云端旧值直接写回 localStorage 并广播；
   `pollPrefVersions` 对 `localDirty` / 在途 PUT 的 domain 也没有跳过。
3. **无变化也重写 store**：`adoptCloudSettings` 每次 `sp-prefs-pulled` 都把 `ops` 新建对象 `{}` 写进 store，
   即使内容没变也触发 `installLoadoutSync` 的 `ops` 引用变化 → 凭空再发一次 `room.loadout`（可能把旧值再推给游戏服）。

**修法（前端 + matchmaker 静态脚本，无服务端数据迁移）**：

- `matchmaker/public/account-title.js`：
  - `version_conflict`：以服务端新版本号为基准，**按干员三方合并**（`mergeLoadout`：服务端 `byChar`/`ops` 为底，
    叠上本机相对上次同步 `lastSynced` 的增删改）后重推（≤3 次）；不覆盖本机、不广播旧值。连续冲突才回退服务端。
  - `mass_removal_guard`：弹出确认；确认后带 `force: true` 重推本机配置，取消才采纳服务端并广播。
  - `localDirty` / `writeSeq` / `pushing`：本机写入标 dirty；`pullPrefs`、`pollPrefVersions` 跳过 dirty / 在途的 domain；
    拉取请求期间换账号的旧响应丢弃；其它 5xx/网络失败保留本机并退避重试。
  - 只有真正写回 / 采纳服务端时才广播 `sp-prefs-pulled`。
- `public/js/ui/accountSettingsBridge.js`：`sameValue` 深度比较，只有 `byChar` / `ops` / `notOwnedChars` / `diy` / `card`
  内容变化才写对应 store；`ops` 不再因新对象引用触发 `room.loadout` 重发。
- 未改服务端 `PUT /api/prefs/:domain` 的乐观锁与 `mass_removal_guard` 语义；`force` 仅由客户端确认后发送。

**老账号 / 新账号排查（线上 DB，只读）**：

- `user_prefs(domain='loadout')` 共 1807 行：1485 行 v2（`byChar`），**322 行仍是旧 v1 `{v:1, entries, ops}`**（账号注册于 10 月，
  最后更新 ≤ 2026-11-14，`last_login_at >= 2026-12-01` 的为 0；Redis 现有 `lobby:sessions` 17 个活跃账号全部是 v2）。
- 账号总数 2916（12-01 后新注册 184；其中 145 已有 `loadout` 云记录）。
- 结论：**不是「老账号专属」**。这个 409 覆盖 / 拉取竞态对所有已登录玩家生效；老账号有既有云端记录更容易走
  `version_conflict`（`cur=0` 的新账号首次保存不会冲突），云端数据更大也会放大 `/api/prefs` 的拉取窗口；
  新账号第一次保存之后同样会出现云记录，后续编辑也会受影响（本次修复全部覆盖）。
- 另外仍存在「未持有 → 替补干员技能固定」「自选编队用 pick 自己的技能」两种设计行为；若玩家对这类干员改调配不会生效，
  页面已有说明。冷门旧 v1 云记录（322 行）本次未做自动迁移，如该玩家正好是其中之一可再按账号单独核对。

**回归测试**：

- `test/ui/account-settings-sync.test.js` 11/11：新增 `account-title.js` 同步行为用例（`version_conflict` 三方合并重推且本机技能保留、
  `mass_removal_guard` 确认才 `force` / 取消采纳、`pullPrefs` 响应前编辑不被覆盖、轮询跳过 dirty）与桥接无变化不写 store。
- `test/ui/loadout*.test.js`、`test/ui/card-sync.test.js`、`test/ui/card-pref-sync.test.js`、`test/ui/seat-art.test.js` 全通过；
  `npm run golden` 通过；`node patcher/check-coverage.mjs` 未进补丁 0、`check-deepecho` 0 过期、`check-features --dir .` 27/27。
- 纯前端：`accountSettingsBridge.js` 已 `sync-nodes --apply` 分发 30 节点（0 差异）；`account-title.js` 已更新 matchmaker 根目录
  （`http://127.0.0.1:3090/account-title.js` 返回新版），刷新页面生效，无需重启节点。

### 9.169 新时装：逻各斯「栖玄羽」、阿斯卡纶「驻玉台」（2026-12-23）

官方 2026-12-23 更新（CN 数据 `26-12-17-13-52-54-91223755`）：

- 逻各斯：`char_4133_logos@sale#21` → 模型 `char_4133_logos_sale_21`，`栖玄羽`，`忒斯特收藏/XXIII`
- 阿斯卡纶：`char_4132_ascln@sale#21` → 模型 `char_4132_ascln_sale_21`，`驻玉台`，`忒斯特收藏/XXIII`

**素材来源**：

- 名称 / 系列 / ID：`Kengxxiao/ArknightsGameData` 提交 `947d8064edd40d0b0174d6cb87525d5153944d84` 的
  `skin_table.json`。
- 骨骼 front/back + avatar（180×180）：`fexli/ArknightsResource` 提交
  `d414c94f2fa2de1506901760ff9ccd823b864050`（`spine/<charId>/<model>/{Front,Back}/*`、
  `avatar/ASSISTANT/<model>.png`）。
- 立绘（180×360 官方皮肤头像）：`yuanyan3060/ArknightsGameResource` 当时尚未更新这套；改从官方 CDN
  `ak.hycdn.cn` 的 `26-12-17-13-52-54-91223755` 热更包取 `spritepack/char_portrait_14.eecc77.ab`，
  用 `tools/local-extract/aklz4.py` + UnityPy 解出 `char_4133_logos_sale#21`、`char_4132_ascln_sale#21`
  的 Sprite（PNG，180×360），与旧的官方立绘尺寸一致。

**落盘**（与 §9.165 相同布局，全部本地优先，`node-N/public/assets` 与 `node-N/data` 是 `shared/` 的 junction）：

```text
shared/assets/skins/<model>/front|<back>/<model>.{atlas,png,skel}
shared/assets/skins/<model>/{portrait,avatar}.png
shared/assets/char/skin/<model>.png          # 180×360
shared/assets/char/skin_avatar/<model>.png   # 180×180
```

三份清单（`shared/data/assets.json`、`repo-sync/data/assets.json`、
`patcher/features/game-core-data/files/data/assets.json`）都新增了两条 `type: 'outfit'`，URL 用同源相对
`/assets/...`；`tools/fix-skin-spine-meta.mjs --apply --sync --only char_4132_ascln_sale_21,char_4133_logos_sale_21`
从本地 atlas/skel 补全 4 个模型（front/back）的 `anims/animations/events/hits/bounds/pma`。

**验证**：

- `assets-skins` / `assets-skin-battle-anims` / `skins` / `ui/skin-picker` / `ui/picture-skins` 共 58/58 通过。
- `node-1` 线上静态请求：新 `data/assets.json` 含两条新皮肤（200），两套 `char/skin/*.png`、
  `char/skin_avatar/*.png`、`skins/*/front|back/*` 全部 200。
- `patcher/check-coverage.mjs` 未进补丁 0、`check-features --dir .` 27/27。

**生效**：纯静态素材与清单，30 节点共享 `shared/assets` / `shared/data`，玩家刷新页面即可在「更换立绘」看到；
无需重启节点。资源站 / APK 离线回退包尚未同步这两套（本地同源已完整，不影响游玩）。

### 9.170 载客运载敌人：木驮兽按载客数切换模型皮肤（“越长尘”仅默认模型）（2026-12-23）

玩家反馈：载客运载敌人（伊利昂的木驮兽 `enemy_10159_mntrjn`、越长尘 `enemy_1302_ymtro_2`）装人后看不到模型变化。

**核查**：

- 两套骨架都在本地素材里。木驮兽 `enemy_10159_mntrjn.skel` 有 Spine 皮肤 `default`（摩托 + GuysA）、`Half`
  （追加乘客 GuysB、GuysD，共 2 名乘客）、`Full`（追加 GuysB–F，共 5 名乘客）；数据黑盒 `bus.half_cnt: 2`、
  `bus.max_cnt: 5` 对应 PRTS 的模型切换阈值。原 `server/sim/content/enemies/passengers.js` 只更新座位与减速
  `moveMul`，没有把 `half_cnt` 应用到模型；客户端 `render/units.js FORMS` 只有动画片段形态，没有皮肤切换。
- “越长尘” `enemy_1302_ymtro_2.skel` 只有 `default` 一个皮肤，数据只有 `Bus.max_cnt: 4`、没有半程/满载切换阈值，
  官方也没有第二种模型可切（§32.14.4 原记录同样如此）。

**修法**：

- `server/sim/content/enemies/passengers.js`：木驮兽载客数 0–1 为默认，≥ `bus.half_cnt`（2）为 `half`，≥ `bus.max_cnt`（5）
  为 `full`；人数变化时调用共享 `setForm(b, e, form)`，写入 `e.form`（快照 `UnitInfo.form`，晚加入/观战/重连视图
  直接按当前形态起模）并广播 `phase` fx `{ kind, form }`（沿用 `shared/protocol.js fxForm` 的状态事件机制，断线/
  追赶不丢）。载客死亡/卸客降到阈值以下自动回退；节点销毁时不强制回退，让死亡动画保留原形态。
- `public/js/render/units.js`：`FORMS.enemy_10159_mntrjn` 新增 `half: { skin: 'Half' }`、`full: { skin: 'Full' }`
  （`roles: {}`、无切换动画片段）；`UnitView.setForm`、晚建视图（`_acquireSpine`）、`revive` 同步调用
  `SpineActor.setSkin`；`_formSkins()` 把这些形态皮肤交给 `clipBounds`，让 impostor box 覆盖满载乘客，避免
  人群/低端机 impostor 裁掉乘客。
- `public/js/render/spine.js`：新增 `applySkeletonSkin` / `SpineActor.setSkin(name)`，在默认皮肤基础上替换目标
  皮肤的槽位附件，同时保留默认皮肤正在显示的滚轮帧（Move/Die 的 AttachmentTimeline），切回 `null`/`default`
  恢复只有摩托与 GuysA；`clipBounds`/`requestClipBounds`/`stepClipBounds` 支持额外皮肤，按各形态取并集边界。
- `public/js/render/fx/kinds.js`：`SILENT_PHASES` 增加 `half` / `full`，模型换肤本身不再额外画 `phase` 消失烟雾。
- `test/render/forms.test.js`：FORMS 片段名校验跳过非片段的 `skin` 字段。
- `docs/design/engine.md`、`docs/ASSETS.md`、`server/sim/snapshot.js`、`public/js/render/app/info.js` / `app.js`
  注释与规则说明同步更新。

**验证**：

- `test/content/enemy_passengers.test.js` 32/32：新增木驮兽 0→1→2(half)→3/4→5(full)→4(half)→1(default) 的形态
  与 fx 断言，以及 “越长尘” 不产生 form 的断言。
- 新增 `test/render/carrier-skins.test.js` 5/5（真实木驮兽骨架 + `@pixi-spine/runtime-3.8`）：皮肤附件组、
  `SpineActor.setSkin` 来回切换、滚轮帧保留、`UnitView` 按 `UnitInfo.form` 起模与 Half→Full→默认切换、impostor
  box 覆盖 Full 高度。
- `test/render/forms.test.js`、`feedback2-doll.test.js`、`impostor-bounds.test.js`、`unitview.test.js` 全通过；
  `tools/check-client-imports.mjs` 通过。
- 该改动让场景里的木驮兽在载客时多一条 `phase` fx（无战斗数值变化）；`roster-012`、`roster-033`、`standin-05`
  三个 golden 场景的 `.events.fx` 计数 / `.fx.phase` 随预期更新，其余 golden 不变。
- 重启空闲节点后生效（共享前端刷新即可，模拟改动需节点重启）。

### 9.171 干员皮肤技能特效全量核对与修正（2026-12-24）

维护者：检查我们现有的所有干员皮肤的技能特效是否都与原版对应，检查并修正（附 `安装包/Windows.zip`，客户端 26-11-22 资源；另用 Android 热更 26-12-17 补查最新两套时装）。

**核查发现（旧表问题不止漏项）**：

- 官方皮肤预制件（`skinpack/<charId>.ab` 里的 `MonoBehaviour`）有明确的 `_replaceEffectPairs`：`{fromEffect, toEffect}`；干员皮肤预制件与召唤物皮肤预制件各自一份。同一外观模型下两者可以同名不同目标（例如傀影「焦点」的 `phatom_attack_01_hit`：干员 → `phatom_attack_01_hit_sale#4`，召唤物 → `token_phatom_attack_01_hit_sale#4`）。
- 旧 `data/skin-fx.json`（271 模型 / 4995 对）由皮肤包原始字节里的字符串后缀截取而来：把 `common_char_birth_01 -> kalts_birth_01_boc#6` 误记成 `kalts_birth_01 -> ...`（256 条旧表多出来的错误基础名）；干员/召唤物合并成一张表，导致同名键被召唤物目标覆盖；漏了 5 套已有皮肤（安洁莉娜 sale#8、Halo2 striker#4、赫拉格 snow#9、BHDKGT yun#2、Kichi epoque#61）以及最新 2 套（逻各斯「栖玄羽」sale#21、阿斯卡纶「驻玉台」sale#21）。
- 本地 `local-fx` 清单 10718 prefab 中缺 353 个官方目标（其中 64 个是 sale#21 新时装）；旧版导出批处理还因大小写/键名截断漏过素材。
- 运行时不仅 `playOn` 的基础查表有问题：目标身上的命中/投射物命中特效用的是目标视图的皮肤（敌人无皮肤 → 总是基础特效）；投射物主拖尾、连锁线、浮游单元等直接 `ofx.spawn` 的路径完全没查皮肤表；`keysFor` 预热也没有区分干员 / 召唤物表。

**修法**：

- 重抽 `data/skin-fx.json` 为 version 2：`skins[charId][model] = { op: {基础→皮肤}, token: {基础→皮肤} }`。扫描当前 assets 全部干员/召唤物的 `skinpack` 包（共 242 个包含皮肤预制件），按 `_replaceEffectPairs` 精确取对：**186 干员 / 278 套皮肤 / 5078 条 op + 526 条 token = 5604 对**（`shared/data`、`repo-sync/data`、`patcher/features/game-core-data/files/data` 三份一致）。其余 71 套皮肤在原版预制件里没有 `_replaceEffectPairs`（无专属替换，保持基础特效即原版行为）。
- `public/js/render/vfx/skinfx.js`：解析 v2 的 op/token 双表（兼容旧 v1 扁平表）；`skinEffectFor(map, skinId, key, kind)` 干员只查 op，token 先查 token 再回落 op。
- 从 `Windows.zip` 与最新热更的 `battle/prefabs/effects` 补导出并合并全部缺失素材：本地 `fx/prefabs` 10718 → **11184**、`fx/tex` 7000 → **7215**、`fx/mesh` 2414 → **2470**；5416 个皮肤特效目标全部在清单中，且其 textures / meshes / refs 逐个核对 0 缺失。补导前把 `.cache/client-win/battle/prefabs/effects` 同步到当前客户端包，消除旧客户端缓存误差。
- 运行时归属修正：
  - `wiring.js` 新增 `skinKey(key, owner)`；`playOn` 支持 `o.skinView`，在目标身上的 `castTarget / inputTarget`、投射物 `toTargetOnStart / onTileOnStart / onHit / onReached`、近战命中行、连锁线都按**施法者/攻击者**皮肤查表（放置仍按目标视图）；`_fly` 的投射物主拖尾/绳索、`_bounce` 连锁线直接按射手皮肤解析；`keysFor` 预热按视图 kind 展开对应的 op/token 皮肤版。
  - `skillfx.js` 的 `_play` 及 zone / drift / lock / pathLine / track / recall / landArrived / auraHit / strike 等调用、`talentfx.js`、`funnelfx.js`（含 `_flight` 主特效）、`bouncefx.js`、`radianfx.js`、`orbitfx.js` 中所有直接 `ofx.spawn` 与目标命中的 `playOn` 均补上皮肤归属 / 皮肤 key 解析；`YuWall` 保持原有皮肤控制器逻辑。
- 核对说明：Windows.zip 里 `skinpack/char_4117_ray.ab` 的「夏日」皮肤有 `_fakeProjectileConfigs` 把 `projectile_chr_ray_s2_graphic` 指向 `projectile_chr_ray_s2_graphic_summer#22`，但两者 `_mainEffect` 同为 `ray_skill_02_trail_01`；trail 的皮肤版已由 `skin-fx` 正确映射，无需另造资源。

**验证**：

- `test/ui/skin-fx.test.js`、`test/ui/skin-fx-preload.test.js`、新增 `test/render/skin-fx-runtime.test.js` 共 **17/17** 通过：v2 双表、干员/token 隔离与回落、目标命中按施法者皮肤、`_landed`/`_arrive`/`_fly` 皮肤解析、正式表结构与全部目标在本地清单中。
- `test/render/vfx-yu-s3-cover.test.js` / `vfx-plan-preload` / `vfx-skills` / `vfx-skillfx` / `vfx-hits` / `vfx-index2` / `vfx-funnels` / `vfx-skill-fixes` / `vfx-origins` / `vfx-follow` / `vfx-talents` 等回归 **270/270** 通过；`tools/check-client-imports.mjs` 通过。
- `patcher/check-coverage.mjs` 未进补丁 0、`check-deepecho.mjs` 158/158 最新、`check-features.mjs --dir .` 27/27；已把本次前端文件与 `skin-fx.json` / `local-fx.json` 同步进补丁快照。

**生效**：`skin-fx.json` / `local-fx.json` / 新 prefab 进入 `shared/`（全节点 junction 立即生效）；8 个前端特效 JS 经 `sync-nodes --apply` 分发到 30 节点，玩家刷新页面即生效，无需重启节点。

### 9.172 仓库边界整理：公开记录与补丁登记分仓（2026-12-31）

维护者指出公开仓库里混入了大量私有模式的维护记录与补丁登记。整理：

- 公开 `MAINTENANCE.md` 中私有模式专属的维护章节、公开 `patcher/README.md` 中的私有模式功能登记行，迁到不跟踪的私有文档目录（随私有仓库保存）。
- 公开 `patcher/features.json` / `patcher/features/index.json` 不再登记私有模式条目；改为私有登记片段承载，补丁检查与私有仓库生成脚本读写新位置，升级合并脚本发现片段时自动并入。
- `patcher/check-repo-split.mjs` 新增守卫：公开补丁登记一旦再出现私有模式条目即失败；并补齐私有模式专属界面与测试文件的忽略规则。
- 公开分支 `merge-041` 以官方上游 `v0.4.2`（`41776f6cc`）为父、重建为单一公开快照提交，清除自定义历史里的私有模式记录；其余保留分支均已核对无相关提交记录。

验证：补丁完整性、公开/私有分仓检查与隔离测试全部通过（166 个运行文件快照齐全、未进补丁 0、隔离测试 3/3）。

### 9.173 客户端战斗阶段未进入战场画面的修复（2026-12-31）

玩家反馈进入战斗阶段后顶部倒计时已经开始，但画面仍停留在备战状态，敌人没有出现，顶部也不显示本回合敌方总数。

根因：客户端战斗的 `b.start` 会先于（被节流的）`m.public` 阶段切换到达；如果渲染视图恰好在这段备战帧里重建，`staleFieldRef` 会把这份**当前回合**的战场对象记成“上一场旧战场”，阶段变成战斗后进入战场的判断就一直跳过——本地模拟仍在运行，但 `lastFieldRef` 没有建立，快照只被缓冲，HUD 拿不到本回合总数，画面也留在备战棋盘。

修法：
- `public/js/battle/observe.js` 新增 `battleFieldRound` / `isBattleFieldOfRound`，按 `battleId` 中的回合号识别当前回合的战场。
- `public/js/screens/game.js`：进入备战重置 `staleFieldRef`、以及战斗阶段进入战场的判断，都不再把当前回合的战场对象当作旧战场跳过。
- 兜底：战斗/结算阶段 1.5 秒内仍未进入任何战场时，客户端主动向服务器请求重发当前战场（`g.watch`），避免 `b.start` 丢失后只能等服务器超时接管。

回归：`test/match/observe.test.js` 新增当前回合/旧回合战场判定断言，6/6 通过；`node patcher/check-coverage.mjs` 未进补丁 0。

生效：`public/js` 两个文件已同步全部节点（复检 0 处差异），刷新页面即可生效；不涉及服务端进程逻辑，无需重启节点。

### 9.174 自选编队跨设备账号同步（2026-12-31）

玩家反馈：在调配中心配置的自选干员，换设备登录同一账号后没有同步。

根因：自选编队（diy）按版本分键存放在 localStorage（默认版本 sp.pref.diy，其它官方版本 sp.pref.diy.<slug>），但账号云同步的 PREF_MAP 与写入钩子只认 sp.pref.diy。默认大厅版本已是第三期下半（非默认版本），所以玩家在调配中心选的自选干员只存在本机该版本键里，既不会上传到账号云端，换设备也读不到；写入钩子也不把版本分键标记为 dirty。

修法（matchmaker/public/account-title.js）：
- diy 云端域升级为 { v: 2, byKey: { '': {v:1,picks}, '<slug>': ... } }，键后缀对应 localStorage 的版本分键；旧云端扁平 { v:1, picks } 自动视为默认版本（''）那一份，无损兼容。
- 拉取 / 轮询把云端各版本写回对应的 sp.pref.diy / sp.pref.diy.<slug>；旧云端只有默认版本时，保留本机其它版本分键并把并集推回云端。
- 推送从全部分键生成云端载荷；版本冲突（409）按版本、槽位合并两台设备的改动（mergeLoadout 的 diy 分支），不丢任一端；写入钩子识别 sp.pref.diy.* 并标记 dirty；退出账号时一并清理版本分键。
- patcher/features/matching-party/files/matchmaker/public/account-title.js 功能快照与 patcher/features/index.json 字节数同步更新。

回归：新增 test/ui/diy-pref-sync.test.js 4 条（非默认版本上传、旧云端兼容与并集回推、20 秒轮询/冲突合并、桥接重读），与账号同步/桥接/名片测试共 35 项通过；check-coverage 未进补丁 0，check-features 27 项通过。

生效：已同步到生产 matchmaker/public/account-title.js 并重启 matchmaker，刷新页面后登录即可跨设备同步。

### 9.175 宿主异常结束的对局保留续玩检查点（所有模式，2026-12-31）

玩家反馈「刚刚对局被意外结束了」。排查结论：

- 18:14:51–18:14:52，节点 4、17、23、27、30 上的 `act3autochess@V3_1_1` 版本宿主同时报 `version-hang: no heartbeat for 132–134 s`，结束 8 局（AVKN、UGLD、BUZU、BVAG、RFAF、FNUW、UBZX、RGZR）。
- 当天 16:24:02–16:24:35 也发生过同类事件（节点 7、28、11、17、23、30、5 等，心跳中断 56–89 秒）。
- 两次时间点分别紧贴 Windows Defender 安全智能更新（16:23:06 更新到 1.469.52.0）与状态/安全智能更新检查（18:12:34）；18:13 的 PM2 巡检从约 1 秒拖到 27 秒，随后各节点主进程才恢复调度并同时触发看门狗。属于宿主机层面的资源卡顿，不是对局逻辑或本轮 matchmaker / 客户端改动导致（本轮 matchmaker 重启在 17:14，早于 18:14）。
- 原兜底只对「单人深渊回响」异常结束保留 `savedCheckpoint`，普通对局被 `version-hang` 结束时直接丢弃检查点并清理房间，因此无法恢复。

修法（所有玩法模式）：

- `server/lobby.js`：`_keepSavedCheckpoint` 对普通 solo / coop（含多人）、赛事房、深潜单人 / 多人，只要因 `version-` / `plugin-` 的 crash / hang / start 或 `host-stopped` 异常结束且原班真人未离开，就保留检查点引用；测试房、作弊控制台房、深潜调参房（`echoCfg`）、自然结算 / 主动结束仍不保留。`startSavedRun` 对带 `seats` 的引用按原班人马逐座位校验（同账号换 `playerId` 视为同一人），座位变化 / 有人离开则摘掉引用照常新开。`startByAdmin` 赛事房在开赛前先尝试续玩。
- `server/persist/persister.js`：`keepResume` 为普通对局、多人局、赛事房与多人深潜记录 `seats`（深潜单人保持旧字段）。
- `server/persist/lobbyState.js`：`savedCheckpointDoc` 持久化 `seats`；`soloLikeRoomDoc` 对带续玩检查点的非赛事房给 24 小时会话窗口。
- `server/soloHold.js`：`savedRunHoldOf` 给普通对局、赛事房、多人深潜的续玩房 24 小时保存窗口（原班座位有人离开 / 主动放弃则不保留），`hasLiveHuman` / `sweepOldRooms` 不再提前回收。
- `server/http/routes.js`：赛事房管理端开始接口兼容 `startByAdmin` 的异步续玩结果。
- 功能快照已同步到所有包含这些文件的 `patcher/features/*/files/`（含私有深潜快照），`patcher/features/index.json` 的 `customBytes` 已更新。

验证：新增 `test/persist/host-hang-resume.test.js` 6 条（普通 coop 完整续玩、异常判定、多人原班校验、版本宿主 hosted、赛事房端到端、读档与窗口）；`test/persist` 186 项、`test/lobby/tournament.test.js` 84 项通过；`check-deepecho` 166/166、`check-coverage` 未进补丁 0、`check-features` 27/27、`check-repo-split --strict` 通过。

生效：`server/**` 改动已同步全部节点（复检 0 处差异）；空闲节点已重启，有对局的节点待滚动重启（`rolling-restart` 会在节点空闲时自动重启）。

### 9.176 修复多节点同时 `version-hang` 的宿主卡顿根因（2026-12-31）

对 §9.175 的进一步核查确认，问题来自宿主机层面的周期性 I/O / CPU 卡顿，同时暴露了本服自己的高 I/O 巡检任务：

- 16:23:06 Windows Defender 安全智能版本从 1.469.37.0 更新到 1.469.52.0；各节点最后心跳正好在 16:23:06，16:24:02–16:24:35 先后报 `version-hang`（56–89 秒）。
- 18:12:34 Defender 客户端状态/安全智能检查（事件 1150/1151）；18:12:37–18:12:38 各节点心跳同时停止，18:14:51 恢复后同时触发看门狗（132–134 秒）。18:13 的 PM2 巡检从约 1 秒拖到 27 秒。Defender 当时没有任何排除路径，QuickScan 曾从 05:10 跑到 07:46。
- 同时发现本服巡检本身在制造大量磁盘读：
  - `deploy/rolling-restart.ps1` 每 10 分钟读取并 SHA256 哈希 `node-1/server` 全部 537 个 JS 文件，并对 30 个节点逐一调用 `computeBuildTag`（每个节点都读一遍 public/server-sim/shared/data）。
  - `dashboard/server.js` 的 `consistencySnapshot` 每 20 秒读取 30 节点 × 6 个关键文件（含约 487KB 的 `server/lobby.js`，约 14MB/次）。
  - `SP-Audit-Collect` / `SP-AutoBan-Watch` / `SP-Stack-Watchdog` 的 WMI 进程查询与这些任务在 :12/:13 附近重叠。
  有对局的节点在写日志时被 D 盘 I/O 卡住，主进程事件循环停摆，心跳与看门狗一起停，直到 I/O 恢复才同时触发超时。

修复：

- Windows Defender 添加 34 条排除路径：`D:\Stronghold-Protocol\logs`、`backups`、`D:\Redis`、`C:\Users\Administrator\.pm2`、`node-1` … `node-30`（`Add-MpPreference -ExclusionPath`，保留实时保护开启，不关闭 Defender）。
- `deploy/rolling-restart.ps1`：`server/` 指纹改为只取元数据（相对路径 + 大小 + mtime ticks），不再每轮读源码内容；磁盘 build 基准只从 `node-1` 计算一次，不再对 30 个节点各读一遍全部前端/模拟/数据文件。
- `dashboard/server.js`：`consistencySnapshot` 缓存从 20 秒提高到 120 秒。
- `server/match/host/index.js`：看门狗默认 `watchdogMs` 从 10 秒提高到 60 秒（短于 1 分钟的卡顿不再误杀对局；更长的异常仍走 §9.175 的续玩检查点兜底）。功能快照 `game-core-match` / `game-core-server` 已同步。
- `dashboard` 已重启；`deploy/rolling-restart.ps1` 生产副本与仓库副本一致。

验证：PowerShell 语法检查通过；`Get-MpPreference` 已列出 34 条排除路径；`sync-nodes` 复检 0 处差异；`check-coverage` 未进补丁 0、`check-deepecho` 166/166、`check-features` 27/27、`check-repo-split --strict` 通过。

生效：Defender 排除项立即生效；`dashboard` 已重启；`server/match/host/index.js` 已同步，空闲节点重启生效，忙节点待滚动重启。后续观察是否还会出现多节点同时 `version-hang`。


### 9.177 修复赛事房 / 全节点每 3 秒周期性卡顿（pageBuildTag 全量读盘，2027-01-01）

玩家反馈赛事房都很卡。排查确认是 2026-12-30 加入的 `/healthz.pageBuild` 触发了全节点同步读盘：
- `server/http/buildTag.js` 的 `pageBuildTag()` 缓存只有 2 秒，过期后同步遍历 `public/`、`public/i18n`、`server/sim`、`shared` 共 846 个文件（约 14.6 MB），逐个读取并计算 SHA1；
- `matchmaker/server.js` 的 `refreshNodes` 与 `dashboard/server.js` 的 `refresh` 都每 3 秒请求全部 30 个节点的 `/healthz`，3 秒 > 2 秒缓存，导致 30 个节点每 3 秒同时重算一次 pageBuild；实测一次 130–670 ms，30 个进程同步占满 80–100% CPU，节点事件循环停顿 130–250 ms，所有对局（尤其赛事房）一起卡顿；
- 与 Defender 无关（排除项已生效，卡顿与 Defender 事件不对齐）。

修复：
- `server/http/buildTag.js`：为每个文件的内容哈希增加按 `路径 + 大小 + mtimeMs` 的进程内缓存，未变化的文件不再重复读取；修改文件内容 / 大小 / mtime 仍会更新 pageBuild；`resetBuildTag()` 清空缓存。
- `server/http/routes.js`：`/healthz?probe=1` 跳过 pageBuild 计算（仅给本机探活使用）；普通 `/healthz` 仍返回 pageBuild。
- `matchmaker/server.js`：节点探活改用 `/healthz?probe=1`；仍返回 pageBuild 的旧代码节点（忽略 probe=1）每节点错开 30–45 秒再探（避免 30 节点同时重算），新代码节点仍按 3 秒探活；`nodeStatus()` 复用 `nodeLoad`，不再因后台刷新重新探测全部节点。
- `dashboard/server.js`：探活改用 `/healthz?probe=1`；旧代码节点结果按节点错开缓存 30–45 秒，新代码节点保持正常刷新。
- 生产已同步并重启 `matchmaker`、`dashboard` 立即生效；`server/http/buildTag.js`、`server/http/routes.js` 已同步全部节点（`sync-nodes` 复检 0 处差异），空闲节点已通过 `rolling-restart` 重启；仍有对局的节点（1、2、3、4、5、8、9、10、12、13、15、17、20、21、22、23、24、25、27、30）待空闲后由滚动重启加载。功能快照（`game-core-server` 的 buildTag/routes、`tournament`/`matching-party`/`feedback-board` 的 matchmaker、`deepecho` 私有快照）与 `patcher/features/index.json` 已同步。

验证：修复前 600 次节点探测中 248 次 >80 ms（最高 985 ms），主机 CPU 每 ~2.7 秒出现 80–100% 同步高峰；修复后主机 CPU 平稳在 7–18%，180 次探测仅 1 次 >80 ms（113 ms）；`test/build.test.js` 13 项通过；`check-features` 27/27、`check-deepecho` 166/166、`check-coverage` 未进补丁 0、`check-repo-split --strict` 通过。


### 9.178 修复回合 2/3 全员准备瞬间开战、玩家端仍显示 3/4 且倒计时未完（2027-01-01）

玩家反馈「跨年夜开台个个十三幺」（房间 MYTA，node-21）第 2、3 回合没有 4 个人都准备却开战、且倒计时还有剩余。核对服务端逻辑后确认：**开战时服务端确实要求全员 ready，提前开战是因为 4 人实际都已点击准备**；但最后一名玩家的 ready 状态在广播时被节流吞掉了，客户端画面从「已就绪 3/4 + 倒计时」直接跳到战斗，玩家因此以为「没满 4 人准备就自动开战」。

根因：
- `MatchPrep.maybeEndPrep` 在全员 ready 后安排 `later(0)` 的 `endPrep()`；
- 最后一名玩家 ready 发生在 `m.public` 的 100 ms 节流窗口内时（`DELAYS.PUBLIC_THROTTLE = 100`），`_handleSeatIntent` 末尾的 `flush()` 只挂了一个 1–100 ms 后的 `_pubTimer`；
- `later(0)` 的 `endPrep` 先于节流定时器执行并把阶段切到 COMBAT，最终客户端从未收到 PREP 阶段「4/4 已准备」的那一帧，只看到 3/4 和未完倒计时后突然进战斗。
- 回合归档也吻合：MYTA 第 2 回合距第 1 回合结束仅 34 s（全员快速准备后提前结束），第 3–5 回合接近完整 prepTime + 战斗时长，并未出现计时器提前触发。

修复：
- `server/match/match/prep.js`：`maybeEndPrep()` 确认全员 ready 后先 `flush(true)` 强制发送「PREP + 全员 ready」的 m.public；再等待一个 `DELAYS.PUBLIC_THROTTLE`（100 ms）节拍才执行 `endPrep()`，并保留窗口内取消准备则取消开战的判断。这样客户端一定能收到并渲染 4/4 后再进入战斗；玩家在 100 ms 内取消准备仍会取消开战。
- 新增回归测试 `test/match/prep-ready-broadcast.test.js`（2 项）：验证全员准备时 PREP 4/4 帧先于 COMBAT 帧广播；验证节拍内取消准备会取消开战。
- 功能快照（`game-core-match` / `game-core-server` / 私有 `deepecho` 的 `server/match/match/prep.js`）与 `patcher/features/index.json` 已同步。

验证：`test/match/prep-ready-broadcast.test.js` 2/2、`combat` / `temp` / `clientCombat` / `echo-pause-vote` / `echo-prep-clock` 共 57 项通过；`check-features` 27/27、`check-deepecho` 166/166、`check-coverage` 未进补丁 0、`check-repo-split --strict` 通过；`sync-nodes` 复检 0 处差异，空闲节点已通过 `rolling-restart` 重启，忙节点待空闲重启。


### 9.179 称号仓库：管理后台授予 / 玩家自选佩戴（2027-01-02）

原先后台只能给账号设一个称号（`accounts.title`），玩家不能自己更换。现在拆成「目录 / 仓库 / 佩戴」三层：

- **数据模型**：`titles` 仍是称号目录（后台新增 / 软删）；新增 `account_titles(account_id, title_id, granted_by, granted_at, PRIMARY KEY(account_id, title_id)) `记录账号拥有的称号；`accounts.title` 继续表示**当前佩戴**的称号。`ensureSchema` 建表后把已有 `accounts.title` 回填进 `account_titles`（`INSERT IGNORE ... SELECT`，老账号保持已拥有 + 正在佩戴）。
- **管理后台**：
  - 「玩家账号」列表每行原来的称号下拉框改为「称号仓库」按钮（有 `accounts.rename` 且等级高于目标账号才显示）；弹窗列出全部称号，勾选 = 授予、取消勾选 = 收回。收回正在佩戴的称号会同时卸下；账号当前没有佩戴任何称号时，授予的第一个称号会自动佩戴。操作写审计日志 `grant-title` / `revoke-title`（旧接口 `POST /api/admin2/accounts/:id/title` 保留兼容，会同时写入仓库）。
  - 接口：`GET /api/admin2/accounts/:id/titles`（需要 `accounts.view`）、`POST /api/admin2/accounts/:id/titles/grant` / `revoke`（需要 `accounts.rename` + 等级校验）。
  - 「称号管理」页拆出「持有人数」（`account_titles` 行数）与「佩戴人数」（`accounts.title` 行数）；删除称号时一并收回所有持有记录并清空佩戴。
- **玩家前端**：标题页账号行的「称号仓库」入口打开弹窗，展示已拥有的称号（名字 / 说明 / 配色），可「佩戴」「更换」或「不佩戴称号」。
  - 接口：`GET /api/account/titles` 返回自己拥有的称号与当前佩戴；`POST /api/account/titles/equip { titleId }` 校验称号存在且在自己的仓库里（未拥有返回 403 `not_owned`），写回 `accounts.title`，重新签发带 `title` 显示信息的 `userToken` 并返回；前端更新 `window.__SP_ACCOUNT_TOKEN` 后派发 `sp-account-token`，游戏侧重新握手更新 `session.title`，进入房间后座位卡 / 观战席显示新称号。
  - 频率限制：同一账号 60 秒最多 30 次更换；操作写审计日志 `self-equip-title`。

**改动文件**：`matchmaker/account.cjs`、`matchmaker/public/admin.html`、`matchmaker/public/account-title.js`、`deploy/nginx.conf`（`account-title.js` 注入版本号 `?v=20270102-1`）、`test/title-warehouse.test.js`（新增 5 项源码回归测试）。功能快照（`matching-party`、`account-and-dashboard`、私有 `deepecho` 的 matchmaker 文件）与 `patcher/features/index.json` 已同步；`patcher/README.md` 已登记。

**验证**：
- `node --test test/title-warehouse.test.js` 5/5 通过；`node --check` 检查 account.cjs / account-title.js / admin.html 内联脚本通过。
- 生产库核对：`account_titles` 已建表，5 个原有 `accounts.title` 账号全部回填（缺 0）；`check-features` 27/27、`check-deepecho` 166/166、`check-coverage` 未进补丁 0、`check-repo-split --strict` 通过。
- 用临时账号走通真实接口（测试后已清理）：未拥有不可佩戴 → 后台授予并自动佩戴 → 再授予不覆盖 → 玩家自行更换且新 `userToken` 带新称号 → 卸下 → 后台收回未佩戴 / 正在佩戴（同时卸下）→ 收回后仓库为空；无效称号被拒。
- 已同步生产 `matchmaker/` 三个文件并 `pm2 restart matchmaker`（`account schema ready`，新接口 401 鉴权正常）；`nginx -t` 通过，`SP-Nginx-Reload` 重载后首页注入 `account-title.js?v=20270102-1` 且脚本含新入口。仅需重启 matchmaker + 重载 nginx，30 个游戏节点无需重启。


### 9.180 称号随机轮换（最多 5 个）（2027-01-02）

在称号仓库基础上新增玩家自选「随机轮换」：

- **数据**：`accounts` 新增 `title_rotation VARCHAR(255) NULL`，保存轮换池 JSON 数组（最多 5 个已拥有的称号 id）；`accounts.title` 仍是当前佩戴的称号。
- **玩家端**：
  - 称号仓库弹窗里每个称号新增「轮换」勾选框，可勾选 2–5 个已拥有称号后点「保存轮换（n/5）」；勾选 1 个时保存按钮禁用并提示至少 2 个；超过 5 个禁止勾选。
  - 开启后服务端从轮换池随机挑一个与当前不同的称号佩戴；**页面加载 / 登录后**、**每 10 分钟**（`TITLE_ROTATE_INTERVAL_MS = 600000`，仅在页面可见时）自动轮换，弹窗里也可点「随机换一个」立即更换。
  - **手动佩戴 / 卸下 / 不佩戴会关闭随机轮换**（清空 `title_rotation`），避免自动轮换覆盖玩家的明确选择。
  - 接口：`POST /api/account/titles/rotation { titleIds }`（`[]` 关闭轮换并保留当前佩戴；`1` 个返回 400 `rotation_need_two`；超过 5 个返回 400 `too_many_titles`；未拥有返回 403 `not_owned`）、`POST /api/account/titles/rotate`（轮换池不足 2 个时返回 `rotated:false` + `reason`，不报错）。两者均重签带新称号的 `userToken` 并触发前端 `sp-account-token` 重新握手。
  - `GET /api/account/titles` 额外返回 `rotation` 与 `rotationMax: 5`（轮换池会过滤掉已收回 / 已下架的称号）。
- **节点实时同步**：`server/lobby.js` 的 `onHello` 在重复握手时把 `session.title` 同步到座位 / 观战席（不同则更新并广播 `room.state`），因此在房间 / 大厅里轮换后其他人也能看到新称号，不再需要重新进房。
- **改动文件**：`matchmaker/account.cjs`、`matchmaker/public/account-title.js`、`server/lobby.js`、`deploy/nginx.conf`（注入版本号 `?v=20270102-2`）、`test/title-warehouse.test.js`（新增 3 项轮换测试，共 8 项）。

**验证**：
- `node --test test/title-warehouse.test.js` 8/8 通过（含房间重新握手同步座位称号的运行测试）；`node --check` 检查 account.cjs / account-title.js / lobby.js 通过。
- 临时账号端到端验证（测试后已清理）：授予 3 个称号 → 1 个 / 超过 5 个 / 未拥有被拒 → 开启轮换随机佩戴且令牌同步 → 连续 8 次 `rotate` 每次都与上次不同且在池内 → 数据库保存轮换池 → 手动佩戴关闭轮换并清空数据库列 → 关闭后 `rotate` 返回 `rotation_off` → 重新开启 / 空数组关闭保留当前佩戴。
- 生产库已新增 `title_rotation` 列（`varchar(255)`，当前无账号开启轮换）；`sync-nodes --apply` 后复检 `0 处差异`；空闲节点已通过 `rolling-restart` 重启（14:10–14:11 共重启 8,10,12–17,19,21–23,25,26,28–30 等空闲节点，最终日志无剩余 stale 节点）。
- 已同步生产 `matchmaker/account.cjs`、`matchmaker/public/account-title.js`、`node-1/server/lobby.js` 并 `pm2 restart matchmaker`；`nginx -t` 通过，`SP-Nginx-Reload` 重载后首页注入 `account-title.js?v=20270102-2` 且脚本含轮换接口。补丁检查 `check-features` / `check-deepecho` / `check-coverage` / `check-repo-split --strict` 全部通过。


### 9.181 清理卡住 16 小时的后台测试任务并修复测试挂起（2027-01-02）

**现象**：后台一个 `node --test test/match/p2p-server.test.js test/lobby.test.js test/persist/tournament-match-resume.test.js` 任务从 2027-01-01 21:52 一直运行到 2027-01-02 14:1x（约 16 小时），没有输出、CPU 为 0，但进程常驻（PID 20296 父进程 + PID 29300 子进程跑 `test/lobby.test.js`）。

**原因**：
- 仓库里的 `data/create-room.json` 默认是 `{"enabled":false}`（公开仓库不默认开放建房），而 `test/lobby.test.js` 顶部没有像其他本服测试那样设置 `process.env.SP_GATE_IGNORE = '1'`；
- `heartbeat and shutdown` 的 `close() notifies rooms...` 用例在 `createRoom(c)` 处收到 `CREATE_DISABLED` 断言失败，但该用例没有 `try/finally`，`srv.close()` 没有执行，HTTP 服务器与 WebSocket 客户端句柄一直存活，导致 `node --test` 跑完所有用例后永不退出；外层管道 `Select-Object -Last 20` 一直等不到结束，输出文件 0 字节。

**处理**：
- 结束残留测试进程 PID 20296 / 29300，后台任务已结束，CPU 与内存释放；线上 30 节点 / matchmaker / dashboard / nginx 均不受影响。
- `test/lobby.test.js`：顶部设置 `process.env.SP_GATE_IGNORE = '1'`；`close() notifies rooms...` 用例补 `try/finally`，无论断言是否失败都会关闭客户端与服务器，避免再次挂住进程。
- `test/lobby-title.test.js`：同样补 `SP_GATE_IGNORE = '1'`，该文件 5/5 通过。
- 验证：`test/lobby.test.js` 现在会在约 20 秒内正常退出，不再挂起；其中 `match result replay` 有 3 项既有失败（期望 `room.state` 在重连结果前、实际顺序缺 `room.state`，用改动前的 `server/lobby.js` 复现同样失败，与本次无关，另行排查）。


### 9.182 标题页账号行按钮挤压与底部法务行被「下载资源管理」按钮遮挡（2027-01-02）

**现象**：标题页登录框里的账号操作胶囊（修改博士代号 / 修改密码 / 称号仓库 / 重置云端数据 / 管理后台 / 登出）在窄列里被 flex 压缩，文字折成两行竖排、互相挤压；同时登录框变高后，下面的「下载资源管理」按钮压住了页脚备案号 / 版权法务行。

**修复**：
- `matchmaker/public/account-title.js`：账号行容器改为 `flex-wrap: wrap; gap: 6px; max-width: 100%`；每个胶囊按钮改为 `inline-flex; flex: 0 0 auto; white-space: nowrap; box-sizing: border-box; padding: 3px 8px`（并隐藏空的 `mm-acc-who` 占位），一行放得下时保持单行、放不下时整颗按钮换行，不再把文字挤成竖排。注入版本号升到 `account-title.js?v=20270102-3`。
- `public/css/screens/title.css`：`.title-screen` 增加 `padding-bottom: 1.05rem; box-sizing: border-box` 为绝对定位的页脚预留高度；同时略收紧 `.title-login` 的 gap / 上下 padding 与 `.title-assets` 按钮的 margin-top / min-height，整体上移后「下载资源管理」不再压住页脚法务行。

**验证**：`test/title-warehouse.test.js` 新增布局回归断言，与 `test/ui/title-codename-lock.test.js` 共 12 项通过；`check-features` 27/27、`check-coverage` 未进补丁 0、`check-deepecho` 166/166、`check-repo-split --strict` 通过；`sync-nodes --apply` 后复检 0 处差异，线上首页注入 `account-title.js?v=20270102-3`、脚本与 `/css/screens/title.css` 均已确认是新版（CSS no-cache 刷新即生效，节点无需重启）。


### 9.183 称号仓库弹窗改用游戏本体一致的弹窗 / 按钮样式（2027-01-02）

**反馈**：玩家端称号仓库弹窗之前是注入脚本里自己写的一套内联样式（自定圆角、深色背景、固定 px 字号与配色），和游戏本体的弹窗 / 按钮风格不一致。

**修复**：
- `matchmaker/public/account-title.js`：弹窗结构改为复用 `components.css` 的游戏通用类：`.modal` 遮罩、`.modal__box.brackets.modal__box--mint`、`.modal__stripe`、`.modal__x` 关闭按钮、`.modal__head` + `.micro` + `.modal__title`、`.modal__body` + `.modal__text`、`.modal__actions` 以及 `.btn.btn--sm`（主操作 `btn--primary`、次操作 `btn--secondary`、不佩戴 `btn--ghost`）；去掉原来的全部内联颜色 / 圆角 / px 字号。注入版本号升到 `account-title.js?v=20270102-4`。
- `public/css/screens/title.css`：只补充仓库列表的 `.tw-*` 样式（`.modal__box.tw-modal` 宽度、`.tw-row` / `.tw-name--<tone>` / `.tw-desc` / `.tw-rot` / `.tw-msg` 等），全部使用主题变量（`--line`、`--mint-*`、`--text-*`、`--red-premium`）与 `calc(.xx * var(--t))` 字号，和房间座位卡 / 游戏弹窗保持同一套视觉。

**验证**：`test/title-warehouse.test.js` 增加断言（复用 `.modal__box` / `.btn.btn--sm`、列表样式定义在 `title.css`），与 `title-codename-lock` 共 12 项通过；`check-features` 27/27、`check-coverage` 未进补丁 0、`check-deepecho` 166/166、`check-repo-split --strict` 通过；`sync-nodes --apply` 复检 0 处差异，线上首页注入 `account-title.js?v=20270102-4`，脚本与全部节点 `title.css` 均已确认是新版（CSS no-cache，刷新页面生效）。


### 9.184 内置称号新增「服主」与「管理员」，角色称号自动授予 / 收回（2027-01-02）

- **称号目录**：`shared/titles.js` 新增两个内置称号——`server_owner`「服主」（金色，说明「服务器的所有者与最高管理员」）与 `server_admin`「管理员」（蓝色，说明「参与服务器日常管理的管理员」）；四语言包补齐名称与说明翻译。
- **自动授予 / 收回**：
  - 首次播种这两个新称号时（`seedTitles` 返回新插入的 id），给现有 `role='owner'` 账号回填 `server_owner`、`role='admin'` 账号回填 `server_admin`（不覆盖已佩戴的其他称号）。
  - 后台修改账号角色（`POST /api/admin2/accounts/:id/role`）或恢复账号时调用 `syncRoleTitles`：owner → 授予并（无佩戴时）自动佩戴「服主」、收回「管理员」；admin → 授予并（无佩戴时）自动佩戴「管理员」、收回「服主」；player → 两者都收回并卸下。手动在后台收回的角色称号不会被重启重新发回（只在角色变化 / 新称号首次播种时同步）。
- **上线核对**：生产库已播种 `server_owner` / `server_admin`，现有 2 个 owner 与 2 个 admin 账号全部回填对应称号（缺失 0）；临时账号端到端验证通过：普通玩家 → 提升 admin 自动获得并佩戴「管理员」→ 降回 player 自动收回并卸下；现有 owner 无法通过接口授予 owner 的限级规则保持不变。
- **验证**：`test/title-warehouse.test.js` 新增角色称号断言，与 `lobby-title` 共 15 项通过；四语言 `i18n check --all --strict` 通过；`check-features` 27/27、`check-coverage` 未进补丁 0、`check-deepecho` 166/166、`check-repo-split --strict` 通过；`sync-nodes --apply` 复检 0 处差异，生产 `shared/titles.js` 与 `matchmaker/account.cjs` 已更新并重启 matchmaker。


### 9.185 称号仓库允许服主 / 管理员管理自己与同等级账号的称号（2027-01-02）

**反馈**：服主和管理员无法给自己或同等级账号设置 / 修改称号——称号仓库接口和后台按钮都沿用了「必须严格高于目标等级」的规则。

**修复**：
- `matchmaker/account.cjs`：
  - `/api/admin2/accounts/:id/titles/grant|revoke` 的等级校验由 `>=` 改为 `>`：服主可管理 owner（含自己）及以下，管理员可管理 admin（含自己）及以下，管理员仍不能操作 owner；封禁 / 改名 / 改角色 / 删号等其他操作保持原严格 `>=` 校验。
  - 旧版 `POST /api/admin2/accounts/:id/title` 同样对称号操作放开同等级，其他操作不变。
- `matchmaker/public/admin.html`：玩家账号列表新增 `canTitle = canPerm('accounts.rename') && myRank >= (RANK[a.role] || 0)`，服主 / 管理员在自己和同等级账号行也能看到「称号仓库」按钮（其他操作按钮仍用 `canRank` 严格高于）。
- 角色称号自动授予 / 收回逻辑不变；自己 / 同等级授予或收回照常写审计日志 `grant-title` / `revoke-title`。

**验证**：临时账号端到端验证 13 项全部通过——服主给自己 / 同等级 owner 授予与收回、旧接口设置自己；管理员给自己 / 同等级 admin 授予与收回、旧接口设置自己；管理员给服主授予 / 收回被 `rank_denied`；管理员改同等级 admin 角色仍被 `rank_denied`。`test/title-warehouse.test.js` 增加权限断言，与 `lobby-title` 共 15 项通过；`check-features` 27/27、`check-coverage` 未进补丁 0、`check-deepecho` 166/166、`check-repo-split --strict` 通过。生产 `matchmaker/account.cjs`、`matchmaker/public/admin.html` 已同步并重启 matchmaker。


### 9.186 服主 / 管理员称号佩戴时的高亮效果（2027-01-02）

- **称号仓库弹窗**：`server_owner` / `server_admin` 称号行加 `is-owner` / `is-admin` 类；名字带同色光晕，**佩戴时整行高亮**——服主为金色边框 + 金色渐变底 + 外发光，管理员为蓝色边框 + 蓝色渐变底 + 外发光；普通称号佩戴时也加强了主题绿描边（`.tw-row.is-equipped`），佩戴中的按钮不再发灰。
- **房间座位卡 / 观战席**：`room.css` 对 `.seat__title[data-title="server_owner"]` / `server_admin` 加金色 / 蓝色文字光晕和淡底色（使用双类选择器，深渊房也保留高亮）。
- **上线**：`matchmaker/public/account-title.js` 注入版本升到 `account-title.js?v=20270102-5` 并重载 nginx；`title.css` / `room.css` 已同步全部节点（`sync-nodes` 复检 0 处差异，CSS no-cache，刷新即生效，无需重启节点）。
- **验证**：`test/title-warehouse.test.js` 新增高亮断言，与 `lobby-title` 共 16 项通过；补丁 / 边界检查全部通过。


### 9.187 服主 / 管理员称号高亮升级为流光 + 扫光 + 呼吸光晕（2027-01-02）

参考常见游戏稀有称号 / 名片的做法（金属渐变流光文字、佩戴行扫光、边框呼吸光晕、皇冠 / 星徽标记），把之前偏静态的描边高亮升级：

- **称号仓库弹窗（title.css）**：
  - 服主 / 管理员称号名字改为动态金属流光渐变文字（`background-clip: text` + `@keyframes tw-role-foil`），并加 `♛` / `✦` 标记与同色 `drop-shadow`；
  - 佩戴时整行金色 / 蓝色边框 + 渐变流光底 + 呼吸光晕（`tw-role-pulse`）+ 周期性扫过的高光带（`tw-role-shine`）。
- **房间座位卡 / 观战席（room.css）**：称号带 `♛` / `✦` 标记、流动高光底色（`seat-role-sheen`）与呼吸光晕（`seat-role-glow`），深渊房同样保留。
- 两处均加 `@media (prefers-reduced-motion: reduce)` 关闭动画、保留静态渐变与光晕。
- **上线**：`title.css` / `room.css` 已同步全部节点（`sync-nodes` 复检 0 处差异，CSS no-cache，刷新页面即生效，无需重启节点 / nginx）。
- **验证**：`test/title-warehouse.test.js` 新增流光 / 扫光 / 呼吸 / 标记 / reduced-motion 断言，11 项通过；补丁 / 边界检查全部通过。


### 9.188 修复称号仓库列表过长时佩戴中的角色称号行被压扁（2027-01-02）

**现象**：截图里称号仓库的「服主」行被压成一条细条、文字上下被裁切，其他行正常。

**原因**：`.tw-list` 是纵向 flex（`max-height: 52vh; overflow: auto`），`.tw-row` 默认 `flex-shrink: 1`；佩戴中的角色称号行又设了 `overflow: hidden`（给扫光带裁边），于是内容超出 `max-height` 时只有这一行能被压到低于内容高度，被压成一条；其他行因 `overflow: visible` 保持最小内容高度。

**修复**：`.tw-row` 加 `flex: 0 0 auto`，列表超出高度时由 `.tw-list` 正常滚动，所有称号行保持完整高度。已同步全部节点（`sync-nodes` 复检 0 处差异，CSS no-cache，刷新页面即生效）；`title-warehouse` 11 项测试通过，补丁检查通过。
