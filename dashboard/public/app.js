'use strict';

const NODES = 30;

// 30 个节点用《明日方舟》泰拉地理的地名显示（顺序对应 node-1 … node-30）
// 来源：PRTS 泰拉大典:地理 — 19 个国家 + 独立城邦汐斯塔 + 6 座城市 + 4 个地区
const NAMES = [
  '阿戈尔', '玻利瓦尔', '东', '杜林', '哥伦比亚',
  '卡西米尔', '卡兹戴尔', '拉特兰', '莱塔尼亚', '雷姆必拓',
  '米诺斯', '萨尔贡', '萨米', '维多利亚', '乌萨斯',
  '谢拉格', '叙拉古', '炎', '伊比利亚', '汐斯塔',
  '龙门', '伦蒂尼姆', '切尔诺伯格', '沃伦姆德', '长泉镇',
  '多索雷斯', '阿卡胡拉', '因非冰原', '焚风热土', '瓦伊凡',
];
const $ = (id) => document.getElementById(id);
// 游戏版本 id → 显示名（匹配按版本隔离，控制台也要看得出来）
const VERSION_LABELS = {
  act2autochess: '第二期下半',
  'act2autochess@V2_1': '第二期上半',
  act1autochess: '第一期下半',
  'act1autochess@V1_1': '第一期上半',
  'act3autochess@V3_1': '第三期上半',
  'act3autochess@V3_1_1': '第三期下半',
};
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// 节点控制台/房间列表统一显示账号编号：玩家名#四位编号（没有账号的游客保持原名）。
const nameTag = (p) => esc(p.name || '') + (p.tag ? '#' + esc(p.tag) : '');
const nodeLabel = (target) => {
  if (target === 'all') return '全部 30 个节点';
  const n = Number(String(target).replace(/^node-/, ''));
  return NAMES[n - 1] || String(target);
};

/**
 * 「深渊回响」单人房的 24 小时保存标记（维护者 2026-11-08）。
 *
 * 服务端（`server/persist/lobbyState.js` 的 `soloHoldDoc`）只有在**真的处于「没人玩、等他回来」**
 * 时才下发 `soloHold = { since, until, windowMs, name }`：
 * 深潜房 + 只有一个真人 + 那个人不在线。界面这边只负责说清楚「保存到什么时候」。
 *
 * 剩余时间按小时向上取整（还剩 30 分钟也写「剩 1 小时」，不会写成「剩 0 小时」让人以为已经到期）；
 * 过期的窗口标成红色「已过期」（这时房间正在被回收，运维要能立刻看出来）。
 * @param {{ since?: number, until?: number, windowMs?: number, name?: string } | null | undefined} hold
 * @returns {{ text: string, title: string, expired: boolean } | null}
 */
function soloHoldBadge(hold) {
  if (!hold || typeof hold !== 'object') return null;
  const until = Number(hold.until);
  if (!Number.isFinite(until) || until <= 0) return null;
  const left = until - Date.now();
  const hours = Math.max(0, Math.ceil(left / 3600000));
  const who = String(hold.name || '').trim();
  const since = Number(hold.since);
  const when = Number.isFinite(since) && since > 0 ? fmtClock(since) : '';
  const text = left > 0 ? '已保存 · 剩 ' + hours + ' 小时' : '已过期';
  const title = '深渊回响单人房：' + (who ? who + ' ' : '') + '关掉页面 / 掉线后，座位和这一局替他保留 24 小时'
    + (when ? '（从 ' + when + ' 开始算）' : '') + (left > 0 ? '，回来点大厅右上角「恢复对局」就能接着打。' : '，现在正在被回收。');
  return { text, title, expired: !(left > 0) };
}

/** 毫秒时间戳 → 「MM-DD HH:mm」（本地时区，控制台只用来核对，不需要秒）。 */
function fmtClock(ms) {
  const d = new Date(Number(ms) || 0);
  if (!Number.isFinite(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
const grid = $('grid');
const cards = new Map();
let logsTimer = null;
let logsName = null;
const ROOMS_PAGE_SIZE = 20;
let roomsCache = [];
let roomsPage = 1;

const SITE = 'https://stronghold.luobomiao.love';
// 打开节点：用公网站点的节点固定参数（?n=N），而不是本机的 127.0.0.1:端口
const urlFor = (n) => `${SITE}/?n=${n}`;

function fmtMem(bytes) {
  const mb = (bytes || 0) / 1048576;
  return mb >= 1024 ? (mb / 1024).toFixed(1) + 'G' : Math.round(mb) + 'M';
}

function fmtUptime(ms) {
  if (!ms || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  return h + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '');
}

function toast(msg, ms = 2600) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}

function buildCards() {
  for (let n = 1; n <= NODES; n++) {
    const port = 3000 + n;
    const el = document.createElement('article');
    el.className = 'card down';
    el.innerHTML = `
      <div class="row"><span class="dot"></span><h3 title="node-${n} · 端口 ${port}">${NAMES[n - 1]}</h3><span class="port">端口 ${port}</span></div>
      <div class="stats">
        <div><b class="cpu">—</b><span>CPU</span></div>
        <div><b class="mem">—</b><span>内存</span></div>
        <div><b class="up">—</b><span>运行</span></div>
        <div><b class="rs">—</b><span>重启</span></div>
      </div>
      <div class="game">
        <span class="players">—</span>
        <span class="rooms">—</span>
        <span class="matches">—</span>
        <span class="lat"></span>
      </div>
      <div class="btns">
        <a class="open" target="_blank" rel="noreferrer">打开</a>
        <button class="restart">重启</button>
        <button class="stop"></button>
        <button class="logs">日志</button>
      </div>`;
    el.querySelector('.open').href = urlFor(n);
    el.querySelector('.restart').onclick = () => act('restart', `node-${n}`, el.querySelector('.restart'));
    el.querySelector('.stop').onclick = (e) => {
      const stopping = e.target.dataset.stopping === '1';
      act(stopping ? 'start' : 'stop', `node-${n}`, e.target);
    };
    el.querySelector('.logs').onclick = () => openLogs(`node-${n}`);
    grid.appendChild(el);
    cards.set(n, el);
  }
}

function updateCard(el, d) {
  const cls = d.status !== 'online' ? (d.status === 'errored' ? 'bad' : 'down')
    : (d.httpOk ? 'online' : 'warn');
  el.className = 'card ' + cls;
  el.querySelector('.cpu').textContent = d.status === 'online' ? (d.cpu || 0).toFixed(0) + '%' : '—';
  el.querySelector('.mem').textContent = d.status === 'online' ? fmtMem(d.mem) : '—';
  el.querySelector('.up').textContent = d.status === 'online' ? fmtUptime(d.uptimeMs) : '—';
  el.querySelector('.rs').textContent = d.restarts;

  const h = d.health;
  const players = h ? (h.humans ?? 0) : 0;
  const offline = h ? (h.offline ?? 0) : 0;
  // ★ 2026-11-29（维护者：「被踢」和「离线」不要用同一个状态显示）：
  //   已离场 = 座位还在、但人已经永久走了（挂机移出 / 投票移出 / 自己退出 / 窗口到期）。
  //   它以前和「掉线等重连」一起算进 offline，节点卡片上的数字于是分不清两种局面。
  const departed = h ? (h.departed ?? 0) : 0;
  const rooms = h ? (h.rooms ?? 0) : 0;
  const matches = h ? (h.matches ?? 0) : 0;
  // ★ 2026-11-28（维护者：离线的玩家不该算进节点控制台的人数）：
  //   `humans` 现在只数**在线**的真人（server/lobby.js stats）。离线但座位还留着的单独显示成
  //   「· N 离线」，既不让在线人数虚高，也不把「有人在挂机等着回来」这件事藏掉。
  const extras = (offline > 0 ? ` · ${offline} 离线` : '') + (departed > 0 ? ` · ${departed} 已离场` : '');
  el.querySelector('.players').textContent = `${players} 玩家${extras}`;
  el.querySelector('.rooms').textContent = `${rooms} 房间`;
  el.querySelector('.matches').textContent = `${matches} 对局`;
  const lat = el.querySelector('.lat');
  lat.textContent = d.httpOk ? `${d.latencyMs} ms` : (d.status === 'online' ? '无响应' : '');
  lat.className = 'lat' + (players > 0 ? ' live' : '');

  const stopBtn = el.querySelector('.stop');
  stopBtn.textContent = d.status === 'online' ? '停止' : '启动';
  stopBtn.dataset.stopping = d.status === 'online' ? '1' : '0';
}

function updateNginx(ng) {
  const bar = $('ngx-bar');
  if (!bar) return;
  const on = !!(ng && ng.running);
  bar.classList.toggle('up', on);
  bar.classList.toggle('down', !on);
  $('ngx-state').textContent = on ? '运行中' : '未运行';
  const portal = $('ngx-portal');
  if (portal && ng && ng.portal) portal.href = ng.portal;
  $('ngx-pid').textContent = on && ng.pid
    ? `PID ${ng.pid}${ng.portalOk ? ' · 门户正常' : ' · 门户无响应'}`
    : '';
}

async function nginxAct(action, btn) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '…';
  try {
    const res = await fetch('/api/nginx', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    const j = await res.json();
    toast(`nginx ${action} ${j.ok ? '已执行' : '失败：' + (j.err || '')}`);
  } catch (e) {
    toast('nginx 操作失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
    setTimeout(refresh, 600);
  }
}

function updateMatchmaking(mm) {
  const bar = $('mm-bar');
  if (!bar) return;
  const on = !!(mm && mm.ok);
  bar.classList.toggle('up', on);
  bar.classList.toggle('down', !on);
  $('mm-waiting').textContent = on ? mm.waiting : '–';
  $('mm-matches').textContent = on ? mm.matches : '–';
  $('mm-parties').textContent = on ? (mm.parties ?? 0) : '–';
  $('mm-partywait').textContent = on ? (mm.partyWaiting ?? 0) : '–';
  $('mm-totalwait').textContent = on ? ((Number(mm.waiting) || 0) + (Number(mm.partyWaiting) || 0)) : '–';
  const expEl = $('mm-exp20');
  if (expEl) {
    if (!on) { expEl.textContent = ''; expEl.hidden = true; }
    else {
      let expWaiting = 0, expMatches = 0, expParties = 0;
      const expByDiff = [];
      const shortDiff = { FUNNY: '标准', NORMAL: '险境', HARD: '绝境', ABYSS: '终极' };
      for (const [d, data] of Object.entries(mm.byDifficulty || {})) {
        let dw = 0, dm = 0, dteam = 0;
        for (const c of (Array.isArray(data.byCapacity) ? data.byCapacity : [])) {
          if (Number(c.capacity) > 4) {
            // 单人票据 + 组队房间里的人数都要算（同上：以前漏了组队）
            dw += (Number(c.waiting) || 0) + (Number(c.partyWaiting) || 0);
            dm += Number(c.matches) || 0;
            dteam += Number(c.parties) || 0;
          }
        }
        expWaiting += dw;
        expMatches += dm;
        expParties += dteam;
        if (dw || dm) expByDiff.push(`${shortDiff[d] || d} ${dw}人/${dm}局`);
      }
      expEl.innerHTML = `实验池（分难度） <b>${expWaiting}</b> 人排队 · <b>${expParties}</b> 队 · <b>${expMatches}</b> 局`;
      expEl.title = expByDiff.length ? `按难度：${expByDiff.join(' · ')}（同难度内再按具体人数）` : '5～20 人实验池，按难度和具体人数分开';
      expEl.hidden = false;
    }
  }
  const pools = $('mm-pools');
  if (pools) {
    if (!on || !mm.byDifficulty) pools.innerHTML = '';
    else {
      const labels = { FUNNY: '标准模拟', NORMAL: '险境模拟', HARD: '绝境模拟', ABYSS: '终极模拟' };
      pools.innerHTML = Object.keys(labels).map((d) => {
        const x = mm.byDifficulty[d] || {};
        const caps = Array.isArray(x.byCapacity) ? x.byCapacity : null;
        // 匹配按游戏版本隔离：同一难度下有多个版本时，标出「多版本」并列出各版本明细
        const vers = Array.isArray(x.byVersion) ? x.byVersion : [];
        const verTip = vers.map((v) => `${VERSION_LABELS[v.version] || v.version}：排队 ${Number(v.partyWaiting) || Number(v.waiting) || 0} 人 / 已开 ${Number(v.matches) || 0} 局`).join(' · ');
        const verTag = vers.length > 1 ? `<i class="mm-ver" title="${verTip.replace(/"/g, '&quot;')}">多版本</i>` : '';
        // 「深渊回响」（深潜）单独一档：维护者 2026-11-06 要求节点控制台的匹配队列能看见深潜池
        const echoPool = (Array.isArray(x.byVariant) ? x.byVariant : []).find((v) => v && v.variant === 'deepecho') || null;
        const echoTotal = echoPool ? (Number(echoPool.waiting) || 0) + (Number(echoPool.partyWaiting) || 0) : 0;
        const echoTag = echoPool && (echoTotal || Number(echoPool.matches) || 0)
          ? `<span class="mm-echo" title="深渊回响（深潜）单独排队：只会配到同样在深潜队列里的队伍">深渊回响 <b>${echoTotal}</b> 人 · <b>${Number(echoPool.matches) || 0}</b> 局</span>`
          : '';
        const exp = caps ? caps.filter((c) => Number(c.capacity) > 4 && (Number(c.waiting) || Number(c.parties) || Number(c.matches))) : [];
        if (exp.length) {
          // ★ 实验池（5–20 人）的排队人数必须同时算「单人票据」和「组队房间」。
          //   以前只累加 c.waiting，房间里点「匹配队友」的玩家在后台是看不见的。
          const expWaiting = exp.reduce((n, c) => n + (Number(c.waiting) || 0) + (Number(c.partyWaiting) || 0), 0);
          const expMatches = exp.reduce((n, c) => n + (Number(c.matches) || 0), 0);
          const expParties = exp.reduce((n, c) => n + (Number(c.parties) || 0), 0);
          const detail = exp.map((c) => {
            const w = (Number(c.waiting) || 0) + (Number(c.partyWaiting) || 0);
            const team = Number(c.parties) || 0;
            return `${Number(c.capacity)}人 ${w}/${Number(c.capacity)}${team ? `（${team} 队）` : ''}`;
          }).join(' · ');
          const base = caps.find((c) => Number(c.capacity) === 4);
          return `<span class="mm-pool diff-${d}"><b>${labels[d]}</b>${verTag}${echoTag}<i>4人 单人 <b>${Number(base?.waiting) || 0}</b></i>`
            + `<i>房间 <b>${Number(base?.parties) || 0}</b> 队/<b>${Number(base?.partyWaiting) || 0}</b> 人</i>`
            + `<i>已开 <b>${Number(base?.matches) || 0}</b></i>`
            + `<span class="mm-cap is-exp" title="${detail || '5～20 人实验池'}"><b>实验池 5～20人</b>`
            + `<i>排队 <b>${expWaiting}</b></i><i>房间 <b>${expParties}</b> 队</i><i>已开 <b>${expMatches}</b></i></span></span>`;
        }
        return `<span class="mm-pool diff-${d}"><b>${labels[d]}</b>${verTag}${echoTag}<i>单人 <b>${Number(x.waiting) || 0}</b></i><i>房间 <b>${Number(x.parties) || 0}</b> 队/<b>${Number(x.partyWaiting) || 0}</b> 人</i><i>已开 <b>${Number(x.matches) || 0}</b></i></span>`;
      }).join('');
    }
  }
  $('mm-state').textContent = on ? '' : '匹配服务未运行';
}

function updateProtection(p) {
  if (!p) return;
  const ab = p.autoban || { running: false, bans: [] };
  const abBar = $('ab-bar');
  abBar.classList.toggle('up', !!ab.running);
  abBar.classList.toggle('down', !ab.running);
  $('ab-state').textContent = ab.running ? '守护运行中' : '守护未运行';
  const bans = ab.bans || [];
  $('ab-bans').innerHTML = bans.length
    ? '已封 ' + bans.length + ' 个：' + bans.map((b) => `<span class="banchip">${b.ip}<button data-ip="${b.ip}" title="解封">✕</button></span>`).join(' ')
    : '当前没有封禁';
}

function updateConsistency(c) {
  const bar = $('consistency-bar');
  if (!bar || !c) return;
  const ok = c.differing === 0;
  bar.classList.toggle('up', ok);
  bar.classList.toggle('down', !ok);
  const files = (c.files || []).length;
  $('consistency-state').textContent = ok ? `全部一致（${c.total}/${c.total} 节点 · ${files} 个文件）` : `${c.differing} 个节点与 node-1 不一致`;
  $('consistency-detail').textContent = ok
    ? '只读对比 lobby.js / persist / net.js / shared/constants.js'
    : (c.nodes || []).slice(0, 4).map((n) => `node-${n.n}: ${n.diffs.join(', ')}`).join(' · ') + (c.differing > 4 ? ` … 共 ${c.differing} 个` : '');
}

function updateRooms(r) {
  const count = $('rooms-count');
  if (!count) return;
  const nodes = (r && r.nodes) || [];
  const bar = $('rooms-bar');
  if (bar) bar.classList.toggle('up', nodes.length > 0);
  const rooms = [];
  for (const n of nodes) for (const rm of (n.rooms || [])) rooms.push({ ...rm, node: n.n });
  rooms.sort((a, b) => (a.node - b.node) || String(a.code).localeCompare(String(b.code)));
  roomsCache = rooms;
  const pages = Math.max(1, Math.ceil(rooms.length / ROOMS_PAGE_SIZE));
  if (roomsPage > pages) roomsPage = pages;
  if (roomsPage < 1) roomsPage = 1;
  const solo = rooms.filter((x) => x.mode === 'solo' && x.variant !== 'deepecho' && x.variant !== 'tournament').length;
  const coop = rooms.filter((x) => x.mode === 'coop' && x.variant !== 'deepecho' && x.variant !== 'tournament').length;
  const echo = rooms.filter((x) => x.variant === 'deepecho').length;
  // 赛事房（2026-12-22）：独立计数，不混进「同盟」。
  const tournament = rooms.filter((x) => x.variant === 'tournament').length;
  const queued = rooms.filter((x) => x.queued && !x.started).length;
  // 「深渊回响」单人房正被 24 小时保存的数量（维护者 2026-11-08）
  // 2026-12-13：区分「对局还在、只是人掉线」（保存中）和「对局已经结束、只留 24 小时存档」（已保存）。
  const holds = rooms.filter((x) => x.soloHold && x.started).length;
  const saved = rooms.filter((x) => x.soloHold && !x.started).length;
  // 2026-12-21（维护者）：开了作弊控制台的房间在列表里单独数一眼，免得逐行找角标。
  const consoles = rooms.filter((x) => x.cheatConsole).length;
  count.textContent = rooms.length ? `${rooms.length} 个房间 / ${nodes.length} 个节点（单人 ${solo} · 同盟 ${coop}${tournament ? ' · 赛事 ' + tournament : ''}${echo ? ' · 深渊回响 ' + echo : ''} · 匹配中 ${queued}${holds ? ' · 保存中 ' + holds : ''}${saved ? ' · 已保存 ' + saved : ''}${consoles ? ' · 控制台 ' + consoles : ''}）` : '暂无房间';
  renderRoomsTable();
}

function renderRoomsTable() {
  const body = $('rooms-body');
  const pager = $('roomsPager');
  if (!body) return;
  const rooms = roomsCache;
  const pages = Math.max(1, Math.ceil(rooms.length / ROOMS_PAGE_SIZE));
  if (roomsPage > pages) roomsPage = pages;
  if (roomsPage < 1) roomsPage = 1;
  const start = (roomsPage - 1) * ROOMS_PAGE_SIZE;
  const pageRows = rooms.slice(start, start + ROOMS_PAGE_SIZE);
  body.innerHTML = pageRows.length ? pageRows.map((x) => {
    // 状态列（2026-12-13 维护者：打完的房不应再显示「保存中」）：
    //   对局还活着 + 单人离线   → 「保存中」（这一局还在，替他保留 24 小时）
    //   对局已经结束、只留存档 → 「已保存」（可以恢复，但不是正在打的局）
    const liveHold = !!(x.soloHold && x.started);
    const savedHold = !!(x.soloHold && !x.started);
    const state = liveHold ? '保存中' : savedHold ? '已保存' : x.started ? '对局中' : (x.queued ? '匹配中' : '等待中');
    const stateClass = liveHold ? ' is-hold' : savedHold ? ' is-saved' : x.started ? ' is-live' : (x.queued ? ' is-queued' : '');
    const playerHtml = (x.players || []).map((p) => {
      // 身份标签：管理员/服主 > 游客 > 玩家
      const kind = p.admin ? { cls: 'is-admin', text: '管理员' } : p.guest ? { cls: 'is-guest', text: '游客' } : { cls: 'is-player', text: '玩家' };
      // ★ 2026-11-29（维护者：「被踢」和「离线」不要用同一个状态显示）：
      //   以前只看 `connected === false`，于是「挂机被移出 / 投票被踢 / 自己退出」和
      //   「掉线、座位给他留着等重连」显示成一模一样的「离线」——LCRN 那种房看起来像两个人都断了。
      //   现在：`left` → 「已离场 · 原因」，`connected === false` 且未离场 → 「离线」。
      //   离场原因来自座位上的 leftReason（server/lobby.js removeMember），老存档没有就只写「已离场」。
      const leftText = ({ afk: '挂机移出', kicked: '被移出', left: '主动退出', expired: '到期离场', timeout: '掉线超时', switch: '换房' })[p.leftReason]
        || (p.left === true ? '' : null);
      const tag = p.left === true
        ? '<i class="is-left" title="' + esc(leftText ? `已离场：${leftText}` : '已离场') + '">已离场' + (leftText ? '·' + leftText : '') + '</i>'
        : (p.connected === false ? '<i>离线</i>' : '');
      return '<span class="room-player' + (p.host ? ' is-host' : '') + (p.left === true ? ' is-left' : '') + '" title="' + nameTag(p) + '">'
        + '<span class="room-kind ' + kind.cls + '">' + kind.text + '</span>'
        + nameTag(p) + (p.host ? '<em>房主</em>' : '') + tag
        + '</span>';
    }).join('') || '<span class="room-empty">—</span>';
    // 2026-10-31：以前只在 connected === false 时标「离线」，字段缺失就什么都不显示，
    //   看起来像在线。改成明确区分三种：true=在线（不标）、false=离线、其它=未知。
    const spectatorHtml = (x.spectatorPlayers || []).map((p) => {
      const tag = p.connected === true ? '' : (p.connected === false ? '<i>离线</i>' : '<i>状态未知</i>');
      return '<span class="room-spectator">' + nameTag(p) + tag + '</span>';
    }).join('') || '<span class="room-empty">—</span>';
    const count = (n) => '<span class="room-count' + (!n ? ' is-zero' : '') + '">' + (n == null ? '—' : n) + '</span>';
    // 「真人」列只数在线的（matchmaker 的 humans 已经不数离场/离线）；已离场的人让这一列不再虚高，
    // 但也不能让运维以为「这个人还在」—— 悬停时补一句到底几个人已经走了（2026-11-29）。
    const humansTitle = Number(x.departed) > 0 ? `在线 ${Number(x.humans) || 0} · 已离场 ${Number(x.departed)}` : '';
    const humansCell = humansTitle ? '<span title="' + esc(humansTitle) + '">' + count(x.humans) + '</span>' : count(x.humans);
    // 赛事房观战不限人数：不要显示 0/9007199254740991（旧文档的 MAX_SAFE_INTEGER 哨兵）。
    const unlimitedSpec = x.unlimitedSpectators === true || x.variant === 'tournament' || Number(x.maxSpectators) >= 1e6;
    const spectate = x.mode === 'solo' ? '<span class="room-empty">—</span>' : '<span class="room-count' + (!x.spectators ? ' is-zero' : '') + '"' + (unlimitedSpec ? ' title="赛事房观战不限人数"' : '') + '>' + (x.spectators != null ? x.spectators : 0) + (unlimitedSpec ? '/不限' : (x.maxSpectators ? '/' + x.maxSpectators : '')) + '</span>';
    const roundText = x.round > 0 ? 'R' + x.round : (x.started && x.round === 0 ? '准备中' : '—');
    // 赛事房（2026-12-22）：列表里用金色角标 + 队名标出，管理后台同款。
    const isTournament = x.variant === 'tournament';
    const teamBadge = isTournament && x.teamName
      ? '<span class="room-team" title="赛事队伍：' + esc(x.teamName) + '">' + esc(x.teamName) + '</span>'
      : '';
    const roundTitle = x.variant === 'deepecho'
      ? (x.round > 0 ? '深潜第 ' + x.round + ' 层' : (x.started ? '深潜开局中' : '深潜等待中'))
      : isTournament
        ? (x.round > 0 ? '赛事第 ' + x.round + ' 回合' : (x.started ? '赛事对局准备中' : '赛事等待开局'))
        : (x.round > 0 ? '第 ' + x.round + ' 回合' : (x.started ? '对局准备中' : '暂无对局'));
    // 类型列：深潜（深渊回响）是第三种玩法，但协议里还是 mode:'coop' + variant:'deepecho'，按 variant 显示。
    // ★ 2026-12-08（维护者：节点控制台悬停深潜房时，tooltip 还写着它是内部测试专用、不进匹配）：
    //   深潜 2026-11-07 起对**所有玩家开放**（server/lobby.js createRoom 已删掉那两道门），
    //   并且有自己的匹配队列（matchmaker/server.js 的 byVariant 隔离池）。旧 tooltip 是错的。
    //   这里与管理后台 matchmaker/public/admin.html 的文案保持一致。
    const modeCell = x.variant === 'deepecho'
      ? '<span class="room-mode is-echo" title="深渊回响（深潜）：单独排队，只和同样在深潜队列里的队伍匹配">深渊回响</span>'
      : isTournament
        ? '<span class="room-mode is-tourney" title="赛事房：版本/难度/人数/实验性由后台统一设置，管理员开始对局，观战不限人数">赛事房</span>'
        : '<span class="room-mode">' + (x.mode === 'solo' ? '单人模拟' : x.mode === 'coop' ? '同盟模拟' : '—') + '</span>';
    // 「深渊回响」单人房**正被 24 小时保存**（维护者 2026-11-08）：房间里只有一个真人、他人不在线，
    // 座位和整局都替他留着，回来还能接着打。标记放在房间号后面，附剩余时间。
    const hold = soloHoldBadge(x.soloHold);
    const holdBadge = hold ? '<span class="room-hold' + (hold.expired ? ' is-expired' : '') + '" title="' + esc(hold.title) + '">' + esc(hold.text) + '</span>' : '';
    const diffName = ({ FUNNY: '标准模拟', NORMAL: '险境模拟', HARD: '绝境模拟', ABYSS: '终极模拟' })[x.difficulty] || (x.difficulty || '—');
    const cap = Number(x.seats) || 4;
    const capBadge = cap > 4 ? '<span class="room-cap">' + cap + '人</span>' : '';
    const adminBadge = x.adminCreated ? '<span class="room-admin">管理员房</span>' : '';
    // 2026-12-21（维护者）：房间列表要能看出哪几间开了控制台功能（experimental.cheatConsole）。
    // 和管理后台同一句文案、同一种角标，放在房间号后面（不改变「状态」列的等待/对局口径）。
    const consoleBadge = x.cheatConsole ? '<span class="room-console" title="已开启控制台功能（experimental.cheatConsole）：这一局不记入对局记录、不进深渊回响排行榜">控制台已开启</span>' : '';
    // 房间所用的游戏版本：默认版本（第二期下半）显示成低调的灰字，其它版本高亮 ——
    // 匹配是按版本隔离的，后台一眼能看出这局到底跑的是哪个版本。
    const verId = typeof x.version === 'string' && x.version ? x.version : 'act2autochess';
    const verName = VERSION_LABELS[verId] || verId;
    const verCell = '<span class="room-ver' + (verId !== 'act2autochess' ? ' is-other' : '') + '" title="' + esc(verId) + '">' + esc(verName) + '</span>';
    // 关闭这间房：房间归某台节点所有，必须带上 node 才能打到对的那台。
    const closeBtn = '<button class="room-close" data-close="' + esc(x.code) + '" data-node="' + Number(x.node)
      + '" data-humans="' + (Number(x.humans) || 0) + '" data-running="' + (x.started ? 1 : 0) + '"'
      + ' title="关闭这个房间">关闭</button>';
    // 结束这局（房间保留）：**始终显示**，不按对局状态隐藏。
    // 维护者 2026-10-30：管理后台那边也是常驻，两边保持一致 ——
    // 没有对局可结束时按钮变灰不可点（点了只会被服务端拒掉，灰着更诚实），
    // 而不是整条消失让人以为这功能不存在。结束之后玩家留在房间里，可以重新开局。
    const abortBtn = x.started
      ? '<button class="room-abort" data-abort="' + esc(x.code) + '" data-node="' + Number(x.node)
        + '" data-humans="' + (Number(x.humans) || 0) + '" data-round="' + (Number(x.round) || 0) + '"'
        + ' title="结束当前这一局，房间和座位都保留，玩家可以重新开局">结束对局</button>'
      : '<button class="room-abort" disabled title="当前没有进行中的对局，无法结束">结束对局</button>';
    return '<tr><td><span class="room-code">' + esc(x.code) + '</span>' + teamBadge + capBadge + adminBadge + consoleBadge + holdBadge + '</td><td title="node-' + x.node + '"><span class="room-node">' + esc(NAMES[x.node - 1] || ('节点 ' + x.node)) + '</span></td><td>' + modeCell + '</td><td><span class="room-diff' + (x.difficulty ? ' diff-' + esc(x.difficulty) : '') + '">' + esc(diffName) + '</span></td><td>' + verCell + '</td><td><span class="room-state' + stateClass + '">' + state + '</span></td><td><span class="room-round' + (x.round > 0 ? '' : ' is-empty') + '" title="' + roundTitle + '">' + roundText + '</span></td><td><div class="room-players' + (cap > 4 ? ' room-players--large' : '') + '">' + playerHtml + '</div></td><td>' + humansCell + '</td><td>' + count(x.bots) + '</td><td>' + spectate + '</td><td><div class="room-spectators">' + spectatorHtml + '</div></td><td><span class="room-actions">' + abortBtn + closeBtn + '</span></td></tr>';
  }).join('') : '<tr><td colspan="13" class="muted">暂无房间</td></tr>';
  // 按钮（每次重绘表格都会重建，所以在这里绑定）
  body.querySelectorAll('[data-abort]').forEach((b) => {
    b.onclick = () => abortMatch(b.dataset.abort, Number(b.dataset.node), {
      humans: Number(b.dataset.humans) || 0,
      round: Number(b.dataset.round) || 0,
      btn: b,
    });
  });
  body.querySelectorAll('[data-close]').forEach((b) => {
    b.onclick = () => closeRoom(b.dataset.close, Number(b.dataset.node), {
      humans: Number(b.dataset.humans) || 0,
      running: b.dataset.running === '1',
      btn: b,
    });
  });
  if (!pager) return;
  if (rooms.length <= ROOMS_PAGE_SIZE) { pager.innerHTML = rooms.length ? `<span class="muted">共 ${rooms.length} 间</span>` : ''; return; }
  pager.innerHTML = `<button data-p="-1"${roomsPage <= 1 ? ' disabled' : ''}>上一页</button>`
    + `<span class="muted">第 ${roomsPage} / ${pages} 页 · 共 ${rooms.length} 间</span>`
    + `<button data-p="1"${roomsPage >= pages ? ' disabled' : ''}>下一页</button>`;
  pager.querySelectorAll('[data-p]').forEach((b) => {
    b.onclick = () => {
      roomsPage += Number(b.dataset.p);
      renderRoomsTable();
    };
  });
}

/**
 * 结束一个房间当前这一局，但**保留房间**。
 *
 * 和 closeRoom 的区别（维护者 2026-10-29 要求两个按钮分开）：
 *   closeRoom → 房间没了，玩家被移出同盟、回到大厅
 *   abortMatch → 只是这一局结束，房间、座位、玩家都还在，可以立刻重新开局
 */
async function abortMatch(code, node, { humans = 0, round = 0, btn = null } = {}) {
  let msg = `结束房间 ${code}（node-${node}）当前的这一局？`;
  if (round > 0) msg += `\n\n当前进行到第 ${round} 回合。`;
  if (humans) msg += `\n\n⚠ 这一局会立即终止，里面 ${humans} 名玩家的进度会作废。`;
  msg += '\n\n房间会保留，玩家不用重新进房，可以直接重新开局。';
  if (!confirm(msg)) return;
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '结束中…'; }
  try {
    const r = await fetch('/api/rooms/abort', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, node, confirm: true }),
    });
    const j = await r.json().catch(() => ({}));
    if (j.ok) {
      toast(`已结束 ${code} 的对局（房间保留，${j.humans || 0} 名玩家还在房里）`);
    } else {
      const zh = j.hint || {
        forbidden: '没有权限', no_room: '房间已不存在', room_not_found: '找不到该房间',
        no_match: '这个房间当前没有进行中的对局',
        timeout: '节点无响应', no_secret: '缺少密钥文件', bad_code: '房间号无效', abort_failed: '结束对局失败',
        node_not_ready: '节点需要重启才能用这个功能',
      }[j.error] || j.error || `HTTP ${r.status}`;
      toast(`结束对局失败：${zh}`, 6000);
    }
  } catch (e) {
    toast(`结束对局失败：${e && e.message ? e.message : e}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label; }
    refresh();
  }
}

/** 关闭一个房间。房间归某台节点所有，必须把 node 一起发过去。 */
async function closeRoom(code, node, { humans = 0, running = false, btn = null } = {}) {
  let msg = `关闭房间 ${code}（node-${node}）？`;
  if (humans) msg += `\n\n里面有 ${humans} 名玩家，会被移出同盟。`;
  if (running) msg += '\n\n⚠ 这个房间正在对局中，关闭会立即终止该对局。';
  if (!confirm(msg)) return;
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '关闭中…'; }
  try {
    const r = await fetch('/api/rooms/close', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, node, confirm: true }),
    });
    const j = await r.json().catch(() => ({}));
    if (j.ok) {
      toast(`已关闭 ${code}（移出 ${j.humans || 0} 名玩家）`);
    } else {
      // hint 由服务端翻译好（例如「node-1 还没重启，不支持关闭房间」），有就直接用它
      const zh = j.hint || {
        forbidden: '没有权限', no_room: '房间已不存在', room_not_found: '找不到该房间',
        timeout: '节点无响应', no_secret: '缺少密钥文件', bad_code: '房间号无效', close_failed: '关闭失败',
        node_not_ready: '节点需要重启才能用这个功能',
      }[j.error] || j.error || `HTTP ${r.status}`;
      toast(`关闭失败：${zh}`, 6000);
    }
  } catch (e) {
    toast(`关闭失败：${e && e.message ? e.message : e}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label; }
    refresh();
  }
}

/**
 * 「被异常销毁的深渊回响单人保存房」恢复 —— 独立模块（不在上面的房间列表里）。
 *
 * 列表来自各节点墓碑（`sp:nN:tomb:<房号>`，TTL 24h），房间号早已不在 rooms.json 里，
 * 所以这里必须逐台节点问，不能按房间目录找。判定在服务端（lobbyState.tombstoneRescueVerdict）
 * 与启动自动回填共用一套，界面只负责翻译 `why`。
 *
 * ⚠ 恢复只写回存档（房间文档 + 检查点），房间真正回来要等该节点重启一次；按钮文案必须说清楚，
 *   否则运维会以为点完玩家就回去了。
 */
const RESCUE_WHY = {
  live: '房间还活着 / 存档里已经有它',
  saved: '已写回，等节点重启',
  window_passed: '24 小时保存窗口已过',
  account_has_room: '该账号已有另一间活房',
  abandoned: '玩家已主动放弃（离开 / 换房）',
  not_deepecho: '不是「深渊回响」单人房',
  not_solo: '当时不是单人房',
  no_room_doc: '墓碑里没有房间文档',
  bad_tombstone: '墓碑内容损坏',
  kind: '存档类型不一致（本地 / 集群）',
  code_mismatch: '墓碑记录的房号与房间文档不一致',
  no_checkpoint: '无对局检查点（房间能回，这一局不能续）',
};
function rescueWhyText(t) {
  if (t.ok) return '可恢复';
  const why = String(t.why || '');
  if (why.startsWith('intentional:')) return '明确要求删除（' + why.slice('intentional:'.length) + '）';
  return RESCUE_WHY[why] || (why || '不能恢复');
}
function rescueReasonText(reason) {
  return ({
    empty: '空房回收', expired: '24 小时窗口到期', 'node-restarted': '节点重启',
    shutdown: '进程退出', 'admin-closed': '管理员关房', replaced: '被新房替换', switched: '玩家换房',
  })[reason] || (reason || '—');
}

let rescueCache = { at: 0, tombstones: [], hidden: 0 };

function updateRescue(out) {
  rescueCache = { at: Date.now(), tombstones: (out && out.tombstones) || [], hidden: Number(out && out.hidden) || 0 };
  renderRescueTable(out);
}

function renderRescueTable(out = null) {
  const body = $('rescue-body');
  const state = $('rescue-state');
  const dot = $('rescue-dot');
  if (!body) return;
  const rows = rescueCache.tombstones;
  const recoverable = rows.filter((t) => t.ok).length;
  const hidden = Number(rescueCache.hidden) || 0;
  if (state) {
    const at = rescueCache.at ? new Date(rescueCache.at).toLocaleTimeString('zh-CN', { hour12: false }) : '';
    state.textContent = rows.length
      ? `${rows.length} 间已保存的单人深渊回响 · ${recoverable} 间可恢复${at ? ' · ' + at + ' 扫描' : ''}`
        + (hidden ? ` · 另隐去 ${hidden} 条其他墓碑` : '')
      : (rescueCache.at
        ? (hidden ? `没有已保存的单人深渊回响房（已隐去 ${hidden} 条其他墓碑）` : '没有已保存的单人深渊回响房')
        : '尚未扫描');
  }
  if (dot) {
    dot.style.background = rows.length ? (recoverable ? '#b79cff' : '#7e9295') : '#4ed8af';
  }
  if (out && Array.isArray(out.nodes)) {
    const bad = out.nodes.filter((x) => !x.ok && x.error && x.error !== 'no_persistence');
    const hint = $('rescue-hint');
    if (hint) {
      hint.textContent = bad.length
        ? `有 ${bad.length} 台节点没回答（${bad.slice(0, 3).map((x) => 'node-' + x.n + ':' + x.error).join(' · ')}${bad.length > 3 ? ' …' : ''}）`
        : '只列出「深渊回响」已保存的单人房（24 小时窗口）。恢复只写回存档，需重启对应节点后生效。';
    }
  }
  body.innerHTML = rows.length ? rows.map((t) => {
    const hold = t.room && t.room.soloHold ? t.room.soloHold : null;
    const until = hold ? Number(hold.until) : 0;
    const left = until ? until - Date.now() : 0;
    const windowText = until
      ? (left > 0 ? '剩 ' + Math.max(1, Math.ceil(left / 3600000)) + ' 小时' : '已过期')
      : '—';
    const verdict = t.ok
      ? '<span class="rescue-verdict is-ok">可恢复</span>'
      : (t.saved ? '<span class="rescue-verdict is-ok">已写回 · 等重启</span>'
        : '<span class="rescue-verdict is-no" title="' + esc(rescueWhyText(t)) + '">' + esc(rescueWhyText(t)) + '</span>');
    const btn = t.ok
      ? '<button class="rescue-restore" data-restore="' + esc(t.code) + '" data-node="' + Number(t.node) + '"'
        + ' data-until="' + (until || 0) + '">恢复</button>'
      : '<span class="rescue-empty">—</span>';
    const name = t.room && t.room.name ? esc(t.room.name) : '<span class="rescue-empty">—</span>';
    return '<tr><td><span class="rescue-code">' + esc(t.code) + '</span></td>'
      + '<td title="node-' + Number(t.node) + '"><span class="room-node">' + esc(NAMES[Number(t.node) - 1] || ('节点 ' + t.node)) + '</span></td>'
      + '<td>' + name + '</td>'
      + '<td><span class="muted">' + esc(t.at ? new Date(t.at).toLocaleString('zh-CN', { hour12: false }) : '—') + '</span></td>'
      + '<td><span class="rescue-reason">' + esc(rescueReasonText(t.reason)) + '</span></td>'
      + '<td><span class="rescue-reason">' + esc(windowText) + '</span></td>'
      + '<td>' + (t.hasCheckpoint ? '有' : '<span class="rescue-empty">无</span>') + '</td>'
      + '<td>' + verdict + '</td>'
      + '<td>' + btn + '</td></tr>';
  }).join('') : '<tr><td colspan="9" class="rescue-empty">没有已保存的单人深渊回响房。窗口内的保存房都还活着，或已经被自动救回。</td></tr>';
  body.querySelectorAll('[data-restore]').forEach((b) => {
    b.onclick = () => rescueSavedRoom(b.dataset.restore, Number(b.dataset.node), { btn: b });
  });
}

async function loadRescue(node = null) {
  const btn = $('rescue-refresh');
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '扫描中…'; }
  try {
    const qs = node ? `?node=${encodeURIComponent(node)}` : '';
    const r = await fetch('/api/rooms/rescue' + qs, { cache: 'no-store' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.hint || j.error || `HTTP ${r.status}`);
    updateRescue(j);
  } catch (e) {
    toast('扫描保存房失败：' + (e && e.message ? e.message : e), 6000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label; }
  }
}

/** 写回一间保存房（只写存档；玩家要等该节点重启后才会真正回到房间）。 */
async function rescueSavedRoom(code, node, { btn = null } = {}) {
  let msg = `把保存房 ${code}（node-${node}）写回存档？`;
  msg += '\n\n房间文档和对局检查点会写回该节点的 Redis。';
  msg += '\n\n⚠ 真正回到游戏需要**重启 node-' + node + '**（重启只在该节点没有对局时做，见运维区「可以重启的节点」）。';
  msg += '\n\n重启后玩家在大厅点「恢复对局」即可继续这一局。';
  if (!confirm(msg)) return;
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '写回中…'; }
  try {
    const r = await fetch('/api/rooms/rescue', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, node, confirm: true }),
    });
    const j = await r.json().catch(() => ({}));
    if (j.ok) {
      toast(`已写回 ${code} 的存档${j.checkpoint ? '（含对局检查点）' : '（无检查点）'} · 重启 node-${node} 后生效`, 6000);
    } else {
      const zh = j.hint || {
        bad_code: '房间号无效', bad_node: '节点号无效', no_secret: '缺少密钥文件',
        node_not_ready: '节点需要重启才能用这个功能', timeout: '节点无响应',
      }[j.error] || j.error || `HTTP ${r.status}`;
      toast(`恢复失败：${zh}`, 6000);
    }
  } catch (e) {
    toast('恢复失败：' + (e && e.message ? e.message : e), 6000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label; }
    loadRescue(node);
  }
}

async function protectionAction(action, ip, btn) {
  const label = btn ? btn.textContent : '';  if (btn) { btn.disabled = true; btn.textContent = '执行中…'; }
  try {
    const res = await fetch('/api/protection/action', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, ip }),
    });
    const j = await res.json();
    toast(`${action} ${j.ok ? '完成' : '失败：' + (j.err || j.error || '')}`, j.ok ? 2600 : 6000);
  } catch (e) {
    toast('操作失败：' + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label; }
    setTimeout(refresh, 800);
  }
}

async function refresh() {
  try {
    const res = await fetch('/api/status', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    for (const d of data.nodes) {
      const el = cards.get(d.n);
      if (el) updateCard(el, d);
    }
    const s = data.summary;
    $('s-online').textContent = `${s.online}/${s.total}`;
    $('s-players').textContent = s.players;
    $('s-guests').textContent = s.guests ?? 0;
    $('s-other').textContent = Math.max(0, (s.connections || 0) - (s.players || 0) - (s.guests || 0));
    $('s-total').textContent = s.connections ?? 0;
    $('s-rooms').textContent = s.rooms;
    $('s-matches').textContent = s.matches != null ? s.matches : 0;
    $('s-ai').textContent = s.ai != null ? s.ai : 0;
    $('s-mem').textContent = fmtMem(s.mem);
    $('s-time').textContent = new Date(data.ts).toLocaleTimeString('zh-CN', { hour12: false });
    $('err').textContent = data.error || '';
    updateNginx(data.nginx);
    updateMatchmaking(data.matchmaking);
    updateConsistency(data.consistency);
    updateRooms(data.rooms);
    updateProtection(data.protection);
  } catch (e) {
    $('err').textContent = '面板读取失败：' + e.message;
  }
}

async function act(action, target, btn) {
  const label = btn ? btn.textContent : '';
  if (action === 'restart') {
    if (!confirm(`确定重启 ${nodeLabel(target)}？该节点上的玩家会断线，进行中的对局会中断。`)) return;
    if (!confirm(`再次确认：现在重启 ${nodeLabel(target)}？`)) return;
  }
  if (action === 'stop') {
    if (!confirm(`确定停止 ${nodeLabel(target)}？该节点上的玩家会断线，进行中的对局会中断。`)) return;
    if (!confirm(`再次确认：现在停止 ${nodeLabel(target)}？`)) return;
  }
  if (btn) { btn.disabled = true; btn.textContent = '…'; }
  try {
    const res = await fetch('/api/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, target }),
    });
    const j = await res.json();
    toast(`${action} ${nodeLabel(target)} ${j.ok ? '已执行' : '失败：' + (j.err || '')}`);
  } catch (e) {
    toast('操作失败：' + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label; }
    setTimeout(refresh, 1200);
  }
}

async function openLogs(name) {
  logsName = name;
  $('logs-title').textContent = `${name} · 日志（最后 64 KB）`;
  $('logs').classList.remove('hidden');
  await loadLogs();
  clearInterval(logsTimer);
  logsTimer = setInterval(loadLogs, 3000);
}

async function loadLogs() {
  if (!logsName) return;
  try {
    const res = await fetch(`/api/logs?name=${encodeURIComponent(logsName)}`);
    const j = await res.json();
    $('logs-out').textContent = j.out || '（空）';
    $('logs-err').textContent = j.err || '（空）';
  } catch (e) {
    $('logs-out').textContent = '读取失败：' + e.message;
  }
}

function closeLogs() {
  $('logs').classList.add('hidden');
  clearInterval(logsTimer);
  logsTimer = null;
  logsName = null;
}

buildCards();

document.querySelectorAll('.act').forEach((b) => {
  b.onclick = () => act(b.dataset.act, b.dataset.target, b);
});
$('ngx-start').onclick = (e) => nginxAct('start', e.target);
$('ngx-stop').onclick = (e) => nginxAct('stop', e.target);
$('ngx-reload').onclick = (e) => nginxAct('reload', e.target);
$('ab-start').onclick = (e) => protectionAction('autoban-start', null, e.target);
$('ab-stop').onclick = (e) => protectionAction('autoban-stop', null, e.target);
$('ab-bans').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-ip]');
  if (b) protectionAction('autoban-unban', b.dataset.ip, b);
});
$('consistency-check').onclick = async (e) => {
  const b = e.target;
  const label = b.textContent;
  b.disabled = true; b.textContent = '检查中…';
  try {
    const r = await fetch('/api/consistency', { cache: 'no-store' });
    const j = await r.json();
    if (j.ok) updateConsistency(j);
    else toast('一致性检查失败');
  } catch (err) { toast('一致性检查失败：' + err.message); }
  finally { b.disabled = false; b.textContent = label; }
};
$('logs-close').onclick = closeLogs;
$('logs').onclick = (e) => { if (e.target.id === 'logs') closeLogs(); };
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLogs(); });

// 保存房恢复：独立模块，按需加载（进「匹配与房间」页签时扫一次，之后手动刷新）
$('rescue-refresh').onclick = () => loadRescue();
let rescueAutoLoaded = false;
function rescueOnShown() {
  const bar = $('rescue-bar');
  if (!bar || bar.classList.contains('tab-hidden')) return;
  // 第一次进这个页签扫一次；之后回到该页签时，缓存超过 1 分钟就再扫一次（列表是只读的，扫了没副作用）。
  if (rescueAutoLoaded && Date.now() - rescueCache.at < 60_000) return;
  rescueAutoLoaded = true;
  loadRescue();
}
window.addEventListener('dash:tab', (e) => { if (e.detail === 'match') rescueOnShown(); });
setTimeout(rescueOnShown, 800);

let timer = setInterval(() => { if ($('auto').checked) refresh(); }, 3000);
$('auto').onchange = () => { if ($('auto').checked) refresh(); };

refresh();

// ---- 临时公告 ----
let annClearAt = 0; // 兼容旧逻辑
let annFilled = false; // 本页面是否已经把服务端内容填进输入框

function annStats() {
  const el = $('ann-text');
  const lines = (el.value || '').split('\n').map((s) => s.trim()).filter(Boolean);
  const chars = lines.join('').length;
  const c = $('ann-count');
  if (c) c.textContent = lines.length + ' 条 · ' + chars + ' 字';
  return lines;
}

/** ISO → <input type="datetime-local"> 需要的本地时间串（YYYY-MM-DDTHH:mm）。 */
function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
/** <input type="datetime-local"> 的值 → ISO；留空返回 null（不过期）。 */
function fromLocalInput(v) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}
/** 三项行为设置，保存时统一带上。 */
function annBehaviour() {
  const important = !!$('ann-important')?.checked;
  const raw = Number($('ann-autohide')?.value);
  const autoHideSec = Number.isFinite(raw) ? Math.max(0, Math.min(600, Math.round(raw))) : 15;
  const expiresAt = fromLocalInput($('ann-expires')?.value || '');
  return { important, autoHideSec, expiresAt };
}

async function loadAnnouncement() {
  try {
    const j = await (await fetch('/api/announcement')).json();
    if (!annFilled) { $('ann-text').value = j.text || ''; annFilled = true; annStats(); }
    $('ann-on').checked = !!j.enabled;
    // 三项行为每次都以服务端为准（它们和正文不同，改了就应该立刻反映）
    const imp = $('ann-important'); if (imp) imp.checked = j.important === true;
    const ah = $('ann-autohide'); if (ah) ah.value = String(Number.isFinite(Number(j.autoHideSec)) ? Number(j.autoHideSec) : 15);
    const ex = $('ann-expires'); if (ex) ex.value = toLocalInput(j.expiresAt);
    const up = $('ann-updated');
    if (up) {
      let s = j.updatedAt ? ('上次更新 ' + new Date(j.updatedAt).toLocaleString('zh-CN')) : '尚未发布';
      if (j.expiresAt) s += ' · 到期 ' + new Date(j.expiresAt).toLocaleString('zh-CN');
      up.textContent = s;
    }
  } catch { /* ignore */ }
}
async function saveAnnouncement(enabled, text) {
  const j = await (await fetch('/api/announcement', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled, text, ...annBehaviour() }),
  })).json();
  toast(j.ok ? '公告已保存' : '保存失败', j.ok ? 2000 : 4000);
  annFilled = true;
  loadAnnouncement();
}

const annEl = $('ann-text');
if (annEl) {
  annEl.addEventListener('input', annStats);
  annEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    $('ann-save').click();
  });
}

$('ann-save').onclick = () => {
  const lines = annStats();
  if (!lines.length) { toast('公告内容不能为空', 2000); return; }
  $('ann-on').checked = true;
  saveAnnouncement(true, $('ann-text').value.trim());
  // 保存成功时闪一下绿色作为反馈。
  //
  // ⚠ 2026-10-29 修：原来写的是 `el.style.background = ''` 来复原 —— 这会把背景**清空**，
  // 而不是恢复成 HTML 里那个行内值。行内 style 的 background:#0d1417 在赋值那一刻就被
  // JS 覆盖掉了，再置空只会回落到浏览器默认的**白色**，而文字色是浅色 #cfe ——
  // 于是保存一次之后输入框变成白底浅字，内容完全看不清（维护者反馈）。
  //
  // 正确做法：先把原值存下来，闪完再写回去。
  const el = $('ann-text');
  const prevBg = el.style.background;
  el.style.background = 'rgba(78,216,175,.18)';
  setTimeout(() => { el.style.background = prevBg; }, 220);
};
$('ann-clear').onclick = () => {
  $('ann-text').value = '';
  annStats();
  $('ann-on').checked = false;
  saveAnnouncement(false, '');
};
// 到期时间「清除」：留空就是不过期
const annExpClear = $('ann-expires-clear');
if (annExpClear) annExpClear.onclick = () => { const ex = $('ann-expires'); if (ex) ex.value = ''; };
// 勾了「重要公告」就不再自动消失 —— 把秒数输入框禁用，避免两个设置互相矛盾
const annImp = $('ann-important');
if (annImp) {
  const sync = () => {
    const ah = $('ann-autohide');
    if (!ah) return;
    ah.disabled = !!annImp.checked;
    ah.title = annImp.checked ? '重要公告不自动消失' : '0 = 不自动消失，玩家自己点 × 关掉';
  };
  annImp.addEventListener('change', sync);
  sync();
}
annStats();
setTimeout(loadAnnouncement, 800);

// ---- 公告板（content/announcements.json） ----
// 友好编辑器：卡片列表 + 表单；高级模式保留原始 JSON。
let annList = [];
let annEditIndex = -1;

function annMsg(text, ok) {
  const msg = $('ann-board-msg');
  if (!msg) return;
  msg.textContent = text || '';
  msg.style.color = ok === false ? '#ffb4a8' : (ok ? '#7ff0cf' : '');
}

async function saveAnnList(list) {
  const r = await fetch('/api/announcements', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(list),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(j.error || '未知错误');
  annList = list;
  renderAnnBoard();
  annMsg('已保存 ' + j.count + ' 条公告');
  toast('公告板已保存', 2000);
}

function renderAnnBoard() {
  const box = $('ann-board-list');
  if (!box) return;
  box.innerHTML = '';
  if (!annList.length) {
    box.innerHTML = '<div class="muted" style="padding:14px;border:1px dashed #27393b;border-radius:10px">还没有公告，点右上角「＋ 新增公告」。</div>';
    return;
  }
  annList.forEach((en, i) => {
    const card = document.createElement('div');
    card.style.cssText = 'display:flex;gap:12px;align-items:center;border:1px solid #27393b;border-radius:10px;padding:12px 14px;background:#0b1214';
    const info = document.createElement('div');
    info.style.cssText = 'flex:1;min-width:0;display:flex;flex-direction:column;gap:4px';
    const title = document.createElement('b');
    title.textContent = (en.pinned === true ? '【置顶】' : '') + (en.title || '(无标题)');
    title.style.cssText = 'font-size:14px;color:#dff3ee;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
    const meta = document.createElement('span');
    meta.className = 'muted';
    meta.style.fontSize = '12px';
    meta.textContent = (en.category || '自动分类') + ' · ' + (en.date || '无日期') + ' · ' + (en.paragraphs || []).length + ' 段';
    info.appendChild(title);
    info.appendChild(meta);
    card.appendChild(info);

    const mk = (label, fn, color) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.style.cssText = 'background:#131c1f;border:1px solid #27393b;color:' + (color || '#9fb4b8') + ';border-radius:8px;padding:6px 10px;font-size:12px';
      b.onclick = fn;
      return b;
    };
    card.appendChild(mk('↑', () => moveAnn(i, -1)));
    card.appendChild(mk('↓', () => moveAnn(i, 1)));
    card.appendChild(mk(en.pinned === true ? '取消置顶' : '置顶', async () => {
      const next = annList.slice();
      const cur = { ...next[i] };
      if (cur.pinned === true) delete cur.pinned; else cur.pinned = true;
      next[i] = cur;
      try { await saveAnnList(next); } catch (e) { annMsg('保存失败：' + e.message, false); }
    }, '#ffd978'));
    card.appendChild(mk('编辑', () => openAnnEditor(i), '#7ff0cf'));
    card.appendChild(mk('删除', async () => {
      if (!confirm('删除这条公告？\n\n' + (annList[i].title || ''))) return;
      const next = annList.slice();
      next.splice(i, 1);
      try { await saveAnnList(next); } catch (e) { annMsg('保存失败：' + e.message, false); }
    }, '#ffb4a8'));
    box.appendChild(card);
  });
}

async function moveAnn(i, dir) {
  const j = i + dir;
  if (j < 0 || j >= annList.length) return;
  const next = annList.slice();
  [next[i], next[j]] = [next[j], next[i]];
  try { await saveAnnList(next); } catch (e) { annMsg('保存失败：' + e.message, false); }
}

function openAnnEditor(i) {
  annEditIndex = i;
  const en = i >= 0 ? annList[i] : { title: '', date: new Date().toISOString().slice(0, 10), paragraphs: [] };
  $('ann-edit-title').value = en.title || '';
  $('ann-edit-date').value = en.date || new Date().toISOString().slice(0, 10);
  $('ann-edit-body').value = (en.paragraphs || []).join('\n');
  if ($('ann-edit-category')) $('ann-edit-category').value = en.category || '';
  if ($('ann-edit-pinned')) $('ann-edit-pinned').checked = en.pinned === true;
  const ed = $('ann-board-editor');
  ed.style.display = 'flex';
  $('ann-edit-title').focus();
}

function closeAnnEditor() {
  $('ann-board-editor').style.display = 'none';
  annEditIndex = -1;
}

async function loadAnnBoard() {
  try {
    const list = await (await fetch('/api/announcements')).json();
    annList = Array.isArray(list) ? list : [];
    renderAnnBoard();
    const el = $('ann-board-text');
    if (el) el.value = JSON.stringify(annList, null, 2);
  } catch { /* ignore */ }
}

function bindAnnBoard() {
  const newBtn = $('ann-board-new');
  if (newBtn) newBtn.onclick = () => openAnnEditor(-1);
  const cancel = $('ann-edit-cancel');
  if (cancel) cancel.onclick = closeAnnEditor;

  const save = $('ann-edit-save');
  if (save) save.onclick = async () => {
    const title = ($('ann-edit-title').value || '').trim();
    const date = ($('ann-edit-date').value || '').trim();
    const paragraphs = ($('ann-edit-body').value || '').split('\n').map((s) => s.trim()).filter(Boolean);
    const category = ($('ann-edit-category') ? $('ann-edit-category').value : '').trim();
    const pinned = !!($('ann-edit-pinned') && $('ann-edit-pinned').checked);
    if (!title) { annMsg('标题不能为空', false); return; }
    if (!paragraphs.length) { annMsg('正文至少要有一段', false); return; }
    // 保留已有公告的其它字段（例如以后扩展的置顶/分类），不要编辑一次就丢
    const base = annEditIndex >= 0 ? { ...annList[annEditIndex] } : {};
    const entry = { ...base, title, date, paragraphs };
    if (category) entry.category = category; else delete entry.category;
    if (pinned) entry.pinned = true; else delete entry.pinned;
    const next = annList.slice();
    if (annEditIndex >= 0) next[annEditIndex] = entry; else next.unshift(entry);
    try {
      await saveAnnList(next);
      closeAnnEditor();
    } catch (e) { annMsg('保存失败：' + e.message, false); }
  };

  const toggle = $('ann-board-json-toggle');
  if (toggle) toggle.onclick = () => {
    const box = $('ann-board-json');
    const show = box.style.display === 'none' || !box.style.display;
    box.style.display = show ? 'flex' : 'none';
    if (show) $('ann-board-text').value = JSON.stringify(annList, null, 2);
  };

  const reload = $('ann-board-reload');
  if (reload) reload.onclick = loadAnnBoard;

  const btn = $('ann-board-save');
  if (btn) btn.onclick = async () => {
    let list;
    try {
      list = JSON.parse($('ann-board-text').value || '[]');
      if (!Array.isArray(list)) throw new Error('必须是数组');
    } catch (e) { annMsg('JSON 格式错误：' + e.message, false); return; }
    try { await saveAnnList(list); } catch (e) { annMsg('保存失败：' + e.message, false); }
  };
}
loadAnnBoard();
bindAnnBoard();

// ---- 更新公告 ----
async function loadUpdate() {
  try {
    const j = await (await fetch('/api/update')).json();
    $('upd-version').value = j.version || '';
    $('upd-text').value = j.text || '';
    $('upd-on').checked = !!j.enabled;
  } catch { /* ignore */ }
}
async function saveUpdate(enabled, version, text) {
  const j = await (await fetch('/api/update', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled, version, text }),
  })).json();
  toast(j.ok ? '更新公告已保存' : '保存失败', j.ok ? 2000 : 4000);
  loadUpdate();
}
$('upd-save').onclick = () => saveUpdate($('upd-on').checked, $('upd-version').value.trim(), $('upd-text').value.trim());
$('upd-clear').onclick = () => { $('upd-version').value = ''; $('upd-text').value = ''; $('upd-on').checked = false; saveUpdate(false, '', ''); };
setTimeout(loadUpdate, 900);

// ---- 同盟解散时间 ----
async function loadCreateRoom() {
  try {
    const res = await fetch('/api/create-room', { cache: 'no-store' });
    const j = await res.json();
    const el = document.getElementById('create-room-toggle');
    if (el) el.checked = j.enabled !== false;
  } catch { /* 忽略 */ }
}

function bindCreateRoom() {
  loadCreateRoom();
}

async function loadGameGate() {
  try {
    const res = await fetch('/api/game-gate', { cache: 'no-store' });
    const j = await res.json();
    const s = document.getElementById('gate-start');
    const m = document.getElementById('gate-match');
    const e = document.getElementById('gate-echo');
    if (s) s.checked = j.start !== false;
    if (m) m.checked = j.match !== false;
    if (e) e.checked = j.echo !== false;
    const create = !!document.getElementById('create-room-toggle')?.checked;
    const st = document.getElementById('gate-state');
    if (st) st.textContent = (create ? '创建房间开放' : '创建房间已关闭') + ' · ' + (j.start === false ? '开始游戏已关闭' : '开始游戏开放') + ' · ' + (j.match === false ? '匹配队友已关闭' : '匹配队友开放');
  } catch { /* ignore */ }
}

function bindGameGate() {
  const btn = document.getElementById('gate-save');
  if (!btn || btn.dataset.bound) return;
  btn.dataset.bound = '1';
  btn.onclick = async () => {
    const start = !!document.getElementById('gate-start')?.checked;
    const echoNow = !!document.getElementById('gate-echo')?.checked;
    const match = !!document.getElementById('gate-match')?.checked;
    const create = !!document.getElementById('create-room-toggle')?.checked;
    const st = document.getElementById('gate-state');
    try {
      const [gateRes, createRes] = await Promise.all([
        fetch('/api/game-gate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ start, match }),
        }),
        fetch('/api/create-room', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: create }),
        }),
      ]);
      const j = gateRes.ok ? await gateRes.json().catch(() => ({})) : {};
      const c = createRes.ok ? await createRes.json().catch(() => ({})) : {};
      if (st) {
        const createOk = c.enabled !== false;
        st.textContent = (createOk ? '创建房间开放' : '创建房间已关闭') + ' · '
          + (j.start === false ? '开始游戏已关闭' : '开始游戏开放') + ' · '
          + (j.match === false ? '匹配队友已关闭' : '匹配队友开放');
      }
    } catch { if (st) st.textContent = '保存失败'; }
  };
  loadGameGate();
}

async function loadRoomTtl() {
  try {
    const res = await fetch('/api/room-ttl');
    const d = await res.json();
    const el = document.getElementById('ttl-min');
    if (el) el.value = d.minutes || 15;
    const en = document.getElementById('ttl-enabled');
    if (en) en.checked = d.enabled !== false;
    syncTtlDisabled(d.enabled !== false);
  } catch { /* ignore */ }
}
/** 关掉自动解散时把分钟数灰掉 —— 它已经不起作用了。 */
function syncTtlDisabled(on) {
  const el = document.getElementById('ttl-min');
  if (el) { el.disabled = !on; el.style.opacity = on ? '1' : '.45'; }
}
function bindRoomTtl() {
  const btn = document.getElementById('ttl-save');
  const en = document.getElementById('ttl-enabled');
  if (en) en.onchange = () => syncTtlDisabled(en.checked);
  if (!btn) return;
  btn.onclick = async () => {
    const msg = document.getElementById('ttl-msg');
    const m = Number(document.getElementById('ttl-min').value);
    if (!Number.isFinite(m) || m < 1 || m > 1440) { if (msg) msg.textContent = '请输入 1~1440'; return; }
    const enabled = !en || en.checked;
    const r = await fetch('/api/room-ttl', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled, minutes: m }),
    });
    const d = await r.json().catch(() => ({}));
    if (msg) {
      msg.textContent = d.ok ? ('已保存：' + (d.enabled === false ? '不自动解散' : d.minutes + ' 分钟')) : ('失败：' + (d.error || '未知'));
      msg.style.color = d.ok ? '#7ff0cf' : '#ffb4a8';
    }
    if (d.ok) { syncTtlDisabled(d.enabled !== false); toast('房间自动解散设置已更新', 2000); }
  };
}
loadRoomTtl();
bindRoomTtl();
bindCreateRoom();
bindGameGate();

// ---------------------------------------------------------------- 指标趋势（点线图）
const TREND_COLORS = { players: '#6fe0c0', ai: '#f0c674', rooms: '#7aa7ff' };

function drawTrend(points) {
  const svg = document.getElementById('trendSvg');
  const tip = document.getElementById('trendTip');
  if (!svg) return;
  const W = 800, H = 220, PAD = 26;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  if (!points || !points.length) {
    svg.innerHTML = '<text x="400" y="110" fill="#6c8a84" font-size="14" text-anchor="middle">暂无数据，稍后自动采集</text>';
    return;
  }
  const t0 = points[0].t, t1 = points[points.length - 1].t;
  const span = Math.max(1, t1 - t0);
  const maxY = Math.max(4, ...points.map((p) => Math.max(p.players, p.ai, p.rooms)));
  const xOf = (t) => PAD + ((t - t0) / span) * (W - PAD * 2);
  const yOf = (v) => H - PAD - (v / maxY) * (H - PAD * 2);
  const keys = ['players', 'ai', 'rooms'];
  let out = '';
  // 网格
  for (let i = 0; i <= 4; i++) {
    const y = PAD + (i * (H - PAD * 2)) / 4;
    const v = Math.round(maxY * (1 - i / 4));
    out += `<line x1="${PAD}" y1="${y}" x2="${W - PAD}" y2="${y}" stroke="#1e3234" stroke-width="1"/>`;
    out += `<text x="${PAD - 6}" y="${y + 4}" fill="#6c8a84" font-size="10" text-anchor="end">${v}</text>`;
  }
  // 折线 + 点
  for (const k of keys) {
    const color = TREND_COLORS[k];
    const pts = points.map((p) => `${xOf(p.t).toFixed(1)},${yOf(p[k]).toFixed(1)}`).join(' ');
    out += `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" opacity="0.9"/>`;
    for (const p of points) {
      const d = new Date(p.t);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      out += `<circle cx="${xOf(p.t).toFixed(1)}" cy="${yOf(p[k]).toFixed(1)}" r="3" fill="${color}" data-tip="${hh}:${mm} · 玩家 ${p.players} · AI ${p.ai} · 房间 ${p.rooms}"/>`;
    }
  }
  svg.innerHTML = out;
  // 悬停显示该点数据
  svg.querySelectorAll('circle[data-tip]').forEach((c) => {
    c.style.cursor = 'pointer';
    c.addEventListener('mouseenter', (e) => {
      if (!tip) return;
      tip.textContent = c.getAttribute('data-tip');
      tip.style.display = 'block';
      const wrap = document.getElementById('trendWrap').getBoundingClientRect();
      tip.style.left = Math.min(wrap.width - 150, Math.max(0, e.clientX - wrap.left + 12)) + 'px';
      tip.style.top = Math.max(0, e.clientY - wrap.top - 30) + 'px';
    });
    c.addEventListener('mouseleave', () => { if (tip) tip.style.display = 'none'; });
  });
}

async function refreshTrend() {
  const sel = document.getElementById('trendRange');
  const minutes = sel ? Number(sel.value) || 180 : 180;
  try {
    const r = await fetch('/api/history?minutes=' + minutes, { cache: 'no-store' });
    if (!r.ok) return;
    const j = await r.json();
    drawTrend(j.points || []);
  } catch { /* 忽略 */ }
}

if (document.getElementById('trendSvg')) {
  const sel = document.getElementById('trendRange');
  if (sel) sel.onchange = refreshTrend;
  refreshTrend();
  setInterval(refreshTrend, 30000);
}

// ---- 运维：哪些节点能安全重启 / 重启 / 更新 nginx 开放列表 ----
// 与部署根目录的 `运维.bat` 菜单是同一套判断口径，这里是网页版。
let opsData = null;

function fmtList(arr) {
  return arr && arr.length ? arr.map((n) => NAMES[n - 1] || `node-${n}`).join('、') : '—';
}

async function loadOps() {
  const box = $('ops-restartable');
  if (!box) return;
  try {
    const r = await fetch('/api/ops/state', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    opsData = await r.json();
  } catch (e) {
    $('ops-state').textContent = '读取失败：' + e.message;
    $('ops-dot').style.background = '#e05252';
    return;
  }
  const s = opsData.summary;
  $('ops-dot').style.background = '#3fb27f';
  $('ops-state').textContent = `${opsData.fresh.length} / ${NODES} 个节点已跑最新代码`;
  // 代码时间：分开显示 server / shared。
  // 这两块都是「每个节点一份副本，改完要分发 + 重启」；只写一个时间会让人以为改了 A 就等于改了 B
  // （2026-10-28 就是改了 shared/protocol.js，控制台只看 server/，于是显示「都已最新」而复活其实没生效）。
  const KIND_ZH = { server: '服务端', shared: '共享代码' };
  const kAt = opsData.codeKindAt || {};
  $('ops-code').textContent = opsData.codeAt
    ? '代码时间 ' + Object.keys(KIND_ZH)
        .filter((k) => kAt[k])
        .map((k) => `${KIND_ZH[k]} ${new Date(kAt[k]).toLocaleString('zh-CN', { hour12: false })}`)
        .join(' · ')
    : '读不到代码时间';
  // 排队人数单独列出来：这些人不在任何房间里，只看「房间 / 对局」是看不见的
  const queuedTotal = Number(opsData.queued) || opsData.nodes.reduce((a, x) => a + (x.queued || 0), 0);
  $('ops-summary').textContent =
    `节点响应 ${s.alive}/${NODES} · 房间 ${s.rooms} · 对局 ${s.matches} · 在线 ${s.players}`
    + (queuedTotal ? ` · 多人匹配排队 ${queuedTotal}` : '');

  // 一键重启的实时计数：先说清「现在按下去会动几台」
  const allHint = $('ops-restart-all-hint');
  if (allHint) {
    const idleN = opsData.nodes.filter((x) => x.alive && x.matches === 0).length;
    const busyN = opsData.nodes.filter((x) => x.alive && x.matches > 0).length;
    const downN = opsData.nodes.filter((x) => !x.alive).length;
    const incl = $('ops-include-busy') && $('ops-include-busy').checked;
    allHint.textContent = `${NODES} 台：空闲 ${idleN} · 对局中 ${busyN}`
      + (downN ? ` · 无响应 ${downN}` : '')
      + (incl ? ' → 会重启全部，含对局中的' : ' → 只重启空闲的');
  }

  // 可重启：绿；跑旧代码但有对局：黄（不能动）
  const can = opsData.restartable;
  const oldBusy = opsData.nodes.filter((x) => !x.fresh && x.alive && x.matches > 0);
  // 落后在哪一块：server（服务端逻辑）/ shared（协议、常量、玩法规则）。两个都落后时都写出来。
  const behindText = (x) => {
    const b = (x.behind || []).map((k) => KIND_ZH[k] || k);
    return b.length ? b.join('+') : '';
  };
  box.innerHTML = can.length
    ? can.map((n) => {
        const x = opsData.nodes.find((y) => y.n === n);
        const bw = behindText(x);
        return `<span class="chip" style="display:inline-flex;align-items:center;gap:6px;margin:2px 4px 2px 0;padding:4px 10px;border:1px solid #2c6b52;border-radius:20px;background:#0f211b">
          <b style="color:#5fd39b">${esc(NAMES[n - 1])}</b><span class="muted" style="font-size:11px">node-${n} · ${x.rooms} 房 / ${x.sockets} 连</span>${bw ? `<span style="font-size:11px;color:#e8b25a">差${bw}</span>` : ''}</span>`;
      }).join('')
    : '<span class="muted">（没有空闲且需要更新的节点——都还在对局里，等空闲了刷新这里）</span>';
  $('ops-busy').textContent = oldBusy.length
    ? `⛔ 跑旧代码但正在对局，不能动（${oldBusy.length}）：` +
      oldBusy.map((x) => {
        const bw = behindText(x);
        return `${NAMES[x.n - 1]}(${x.matches}局${bw ? '，差' + bw : ''})`;
      }).join('、')
    : '';
  $('ops-restart').disabled = !can.length;
  $('ops-restart').textContent = can.length ? `重启这 ${can.length} 个空闲节点` : '没有可重启的节点';

  const open = opsData.openList;
  $('ops-open').disabled = false;
  $('ops-open-now').textContent = open
    ? `当前开放 ${open.length} 个；已跑新代码 ${opsData.fresh.length} 个`
    : '读不到 nginx 配置';
}

async function opsPost(path, label, btn, extra = {}) {
  const out = $('ops-out');
  if (btn) { btn.disabled = true; btn.dataset.label = btn.textContent; btn.textContent = '执行中…'; }
  try {
    const r = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true, ...extra }),
    });
    const j = await r.json();
    if (out) {
      out.style.display = 'block';
      out.textContent = [j.message || label, j.err || '', j.out || ''].filter(Boolean).join('\n');
    }
    toast(j.ok ? (j.message || label + '完成') : (j.error || j.message || label + '失败'));
  } catch (e) {
    toast(label + '失败：' + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = btn.dataset.label || btn.textContent; }
    loadOps();
  }
}

if (document.getElementById('ops-bar')) {
  $('ops-restart').onclick = () => {
    const n = opsData ? opsData.restartable : [];
    if (!n.length) return toast('没有可重启的节点');
    const busy = opsData ? opsData.nodes.filter((x) => x.matches > 0).length : 0;
    if (!confirm(`将重启 ${n.length} 个空闲节点：\n${fmtList(n)}\n\n这些节点上的玩家会断线 1–2 秒，浏览器自动重连，对局数据不丢。\n另有 ${busy} 个节点正在对局，不会动。\n\n确认重启？`)) return;
    opsPost('/api/ops/restart-idle', '重启空闲节点', $('ops-restart'));
  };

  // 一键重启全部节点：不看新旧代码，30 台全重启。
  // 默认【只重启空闲的】；勾了「也重启正在对局的节点」才会碰有对局的，且要多确认一次。
  //
  // 先让服务端 dryRun 复查一遍再写确认框：本地 opsData 可能是几秒前的，中途有人开局就会漏报，
  // 而「正在对局」恰恰是最不该漏的那一类。服务端真正动手前还会再审一次。
  $('ops-restart-all').onclick = async () => {
    const btn = $('ops-restart-all');
    const includeBusy = !!($('ops-include-busy') && $('ops-include-busy').checked);
    let plan;
    if (btn) { btn.disabled = true; btn.dataset.label = btn.textContent; btn.textContent = '复查中…'; }
    try {
      const r = await fetch('/api/ops/restart-all', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true, dryRun: true, includeBusy }),
      });
      plan = await r.json();
    } catch (e) {
      toast('预览失败：' + e.message);
      return;
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = btn.dataset.label || btn.textContent; }
    }
    const would = plan.wouldRestart || [];
    const busyList = (plan.skipped || []).map((x) => x.n);
    const dead = plan.dead || [];
    if (!would.length) return toast(plan.message || '没有可重启的节点');

    if (includeBusy && busyList.length) {
      const players = (opsData ? opsData.nodes : [])
        .filter((x) => busyList.includes(x.n))
        .reduce((a, x) => a + (x.players || 0), 0);
      if (!confirm(`⚠ 这会中断正在进行的对局！\n\n`
        + `${busyList.length} 个节点上有对局：${fmtList(busyList)}\n`
        + `受影响玩家约 ${players} 人，本局会中断，需要重新开一局。\n\n确定连它们一起重启？`)) return;
      if (!confirm(`再次确认：现在就重启这 ${would.length} 台？`)) return;
    } else {
      let msg = `将重启 ${would.length} 个空闲节点：\n${fmtList(would)}\n\n`
        + '这些节点上的玩家会断线 1–2 秒，浏览器自动重连，对局数据不丢。';
      if (busyList.length) msg += `\n\n跳过 ${busyList.length} 个正在对局的：${fmtList(busyList)}`;
      if (dead.length) msg += `\n⚠ 另有 ${dead.length} 个无响应：${fmtList(dead)}`;
      msg += '\n\n确认重启？';
      if (!confirm(msg)) return;
    }

    opsPost('/api/ops/restart-all', '一键重启全部节点', btn, { includeBusy });
  };
  // 勾选状态一变就刷新那句计数提示（要重新算「按下去会动几台」）
  const busyChk = $('ops-include-busy');
  if (busyChk) busyChk.onchange = () => loadOps();

  $('ops-open').onclick = () => {
    // 语义：「探测存活节点 → 重写 open-nodes.conf → reload」。
    // 只读各节点 /healthz，不重启任何东西、不改代码。
    const open = opsData ? opsData.openList : null;
    const alive = opsData ? (opsData.summary && opsData.summary.alive) : '?';
    const downOpen = opsData
      ? (opsData.nodes || []).filter((x) => Array.isArray(open) && open.includes(x.n) && !x.alive).map((x) => x.n)
      : [];
    let msg = `更新 nginx 开放列表：探测全部节点的 /healthz，\n`
      + `把「活着」的节点写进 nginx 开放列表并 reload。\n`
      + `跑旧代码的节点不接新玩家，但其中正在玩的人刷新/重连不受影响。\n\n`
      + `当前开放 ${Array.isArray(open) ? open.length : '?'} 个，探测到在线 ${alive} 个。\n`;
    if (downOpen.length) {
      msg += `\n⚠ 这些节点已经连不上，却还在开放列表里：${fmtList(downOpen)}\n`
        + `同步之后新访客就不会再被分过去。\n`;
    }
    msg += `\n只读取状态，不重启任何节点，也不影响正在对局的人。\n`
      + `（计划任务 SP-Open-Nodes 每 5 分钟会自动做一次，这里是不想等。）\n\n现在更新？`;
    if (!confirm(msg)) return;
    opsPost('/api/ops/open-list', '更新开放列表', $('ops-open'));
  };

  // 重启 nginx：走 tools/restart-nginx.mjs（先清进程 → 再经计划任务启动到 Session 0）
  $('ops-nginx').onclick = () => {
    const total = NODES;
    const fresh = opsData ? opsData.fresh.length : 0;
    const matches = opsData ? (opsData.summary?.matches || 0) : 0;
    // ⚠ 不能再用「total - fresh」笼统地说「跑旧代码」：那样会把「只缺 shared（复活）」
    // 的节点误报成「缺座位守卫」，让人以为重连会掉座位。
    // 两者的后果完全不同，必须分开数：
    //   · 缺 server  → server/lobby.js 的座位守卫没加载，断线重连**可能丢座位**
    //   · 缺 shared  → shared/protocol.js 的协议白名单没加载，影响的是新功能（如复活），
    //                  与座位无关
    const noSeat = (opsData ? opsData.nodes : []).filter((x) => x.alive && (x.behind || []).includes('server'));
    const noShared = (opsData ? opsData.nodes : []).filter((x) => x.alive
      && !(x.behind || []).includes('server') && (x.behind || []).includes('shared'));
    let msg = `重启 nginx？\n\n`;
    msg += `影响：站点中断约 5–20 秒，所有在线玩家的连接会断开并自动重连。\n`;
    msg += `对局数据不丢 —— 30 个 node 进程不会被动到。\n\n`;
    if (matches) msg += `当前有 ${matches} 局对局在进行。\n\n`;
    if (noSeat.length) {
      msg += `⚠ 注意：有 ${noSeat.length} 个节点还没加载「对局中保留座位」的修复（${fmtList(noSeat.map((x) => x.n))}）。\n`;
      msg += `   这些节点上的玩家断线重连时，仍可能丢失座位、回不到对局。\n\n`;
    }
    if (noShared.length) {
      msg += `ℹ 另有 ${noShared.length} 个节点只差「共享代码」没更新（${fmtList(noShared.map((x) => x.n))}）——\n`;
      msg += `   缺的是协议白名单那类新功能（例如队友复活），**不影响座位**，重连不会掉对局。\n\n`;
    }
    if (!noSeat.length && !noShared.length) {
      msg += `✅ ${total} 个节点都已加载最新代码，重连不会掉座位。\n\n`;
    }
    msg += `执行流程：quit → 确认进程归零（没退的强杀）→ 确认 443 释放 → 计划任务启动 → 校验。\n\n确认重启？`;
    if (!confirm(msg)) return;
    opsPost('/api/nginx/restart', '重启 nginx', $('ops-nginx'));
  };

  loadOps();
  setInterval(loadOps, 15000);
}

