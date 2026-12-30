// matchmaker/public/tournament.js — 「赛事队伍」管理页逻辑（2026-12-21；2026-12-22 改为列表 + 单队编辑）。
// 读 / 写 /mm/api/tournament/teams；账号搜索复用 /mm/api/admin2/accounts?q=。
//
// 为什么要列表 + 编辑：以前每支队伍都渲染成一整块内联表单，几百支队时 DOM 巨大、每次改动都整页重绘。
// 现在左侧只渲染**当前页**（20 支）的紧凑行，右侧只编辑选中的一支；搜索 / 分页 / 新增都不会堆表单。
(function () {
  'use strict';
  const API = '/mm/api/tournament/teams';
  const PAGE = 20;
  // 管理后台的鉴权：Authorization: Bearer <sp_admin_token>（与 /api/admin2/* 同一套）。
  const authHeaders = () => {
    try {
      const t = localStorage.getItem('sp_admin_token');
      return t ? { authorization: 'Bearer ' + t } : {};
    } catch { return {}; }
  };
  const DIFF_LABEL = { FUNNY: '标准模拟', NORMAL: '险境模拟', HARD: '绝境模拟', ABYSS: '终极模拟' };
  const PAUSE_POLICIES = ['off', 'vote', 'disconnect', 'disconnect_vote'];
  const normPausePolicy = (v) => (PAUSE_POLICIES.includes(v) ? v : 'off');
  const S = {
    enabled: true, version: '', difficulty: '', matchName: '', versions: [], difficulties: [],
    spectatorDelaySec: 0, spectatorDelayPolicy: 'seconds', pausePolicy: 'off',
    teamSize: 4, teamSizeMin: 1, teamSizeMax: 20,
    experimental: {}, unifiedSeed: false, seed: null, allowOwnerTools: true, rosterLocked: false, recruitOpen: false, rulesHash: '',
    bannedBands: [], bandCatalog: [], bandSearch: '', bandError: '',
    teams: [], selectedId: null, query: '', page: 0, memberQuery: '', memberResults: [],
    rooms: [], board: [], events: [], boardEvent: '__all__', boardMatchName: null,
    roomsLoading: false, roomsAt: 0, roomsReload: false, blockedCodes: new Set(), scheduled: new Map(),
    busy: false, status: '', statusTone: '',
  };
  // 实验性开关：id → 配置键（复数倍率单独处理）。
  const EXP_TOGGLES = {
    expRevival: 'revivalEnabled',
    expSharedPool: 'disableSharedPool',
    expNoDuck: 'disableDuckLord',
    expRepeat: 'allowRepeat',
    expStackDuck: 'stackDuckLord',
    expLayerCap: 'disableLayerCap',
    expTraitStack: 'traitStackUnlimited',
    expHitLimit: 'disableHitLimit',
  };
  const EXP_MULS = {
    expEnemyHp: 'enemyHpMul',
    expEnemyAtk: 'enemyAtkMul',
    expBossHp: 'bossHpMul',
    expBossAtk: 'bossAtkMul',
  };
  const $ = (sel, root) => (root || document).querySelector(sel);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  /**
   * 服务端 / 节点的错误原因可能是 `{ msgid, params }`（shared/i18n.js 的 msg()）。
   * 直接塞进 textContent 会变成 "[object Object]"；这里先渲染成中文。
   */
  function messageText(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    if (typeof value !== 'object') return String(value);
    const id = typeof value.msgid === 'string' ? value.msgid : '';
    if (!id) return typeof value.text === 'string' ? value.text
      : (typeof value.message === 'string' ? value.message : '');
    const params = value.params && typeof value.params === 'object' ? value.params : null;
    if (!params) return id;
    return id.replace(/\{([A-Za-z0-9_$]+)\}/g, (m, key) => (params[key] == null ? m : String(params[key])));
  }
  /** 后台请求失败时优先展示可读 detail，其次错误码，最后兜底文案。 */
  const errText = (j, fallback) => messageText(j && j.detail) || messageText(j && j.error) || fallback;
  const uid = () => 't-' + Math.random().toString(16).slice(2, 10);
  const labelOf = (m) => (m && (m.label || m.accountId)) || '';
  const currentTeam = () => S.teams.find((t) => t.id === S.selectedId) || null;
  const captainLabel = (t) => {
    if (!t || !t.captainAccountId) return '未设队长';
    const m = (t.members || []).find((x) => x.accountId === t.captainAccountId);
    return m ? labelOf(m) : t.captainAccountId;
  };

  function setStatus(msg, tone) {
    S.status = typeof msg === 'string' ? msg : (messageText(msg) || String(msg == null ? '' : msg));
    S.statusTone = tone || '';
    renderStatus();
  }
  function renderStatus() {
    const el = $('#status');
    if (!el) return;
    el.textContent = S.status;
    el.className = 'status' + (S.statusTone ? ' ' + S.statusTone : '');
  }

  /** 版本 / 难度下拉：选项来自服务端（官方版本与难度），选中值来自当前配置。 */
  function renderConfig() {
    const ver = $('#tournamentVersion');
    if (ver) {
      const want = (S.versions || []).map((v) => `<option value="${esc(v.id)}">${esc(v.label)}</option>`).join('');
      if (ver.innerHTML !== want) ver.innerHTML = want;
      if (S.version != null && ver.value !== S.version) ver.value = S.version;
    }
    const diff = $('#tournamentDifficulty');
    if (diff) {
      const want = (S.difficulties || []).map((d) => `<option value="${esc(d)}">${esc(DIFF_LABEL[d] || d)}</option>`).join('');
      if (diff.innerHTML !== want) diff.innerHTML = want;
      if (S.difficulty != null && diff.value !== S.difficulty) diff.value = S.difficulty;
    }
    const name = $('#tournamentMatchName');
    if (name && document.activeElement !== name) name.value = S.matchName || '';
    const delay = $('#tournamentSpectatorDelay');
    if (delay && document.activeElement !== delay) delay.value = String(S.spectatorDelaySec || 0);
    if (delay) delay.disabled = S.spectatorDelayPolicy === 'round';
    const delayPolicy = $('#tournamentSpectatorDelayPolicy');
    if (delayPolicy) delayPolicy.value = S.spectatorDelayPolicy === 'round' ? 'round' : 'seconds';
    const pause = $('#tournamentPausePolicy');
    if (pause) pause.value = normPausePolicy(S.pausePolicy);
    const size = $('#tournamentTeamSize');
    if (size) {
      size.min = String(S.teamSizeMin);
      size.max = String(S.teamSizeMax);
      if (document.activeElement !== size) size.value = String(S.teamSize);
    }
    const hint = $('#tournamentRoomsHint');
    if (hint) hint.textContent = `（管理员可直接开始；需要 ${S.teamSize} 名队员全部入场并准备）`;
    const unified = $('#tournamentUnifiedSeed');
    if (unified) unified.checked = S.unifiedSeed === true;
    const seed = $('#tournamentSeed');
    if (seed) {
      seed.disabled = S.unifiedSeed !== true;
      if (document.activeElement !== seed) seed.value = S.seed == null ? '' : String(S.seed);
    }
    const ownerTools = $('#tournamentOwnerTools');
    if (ownerTools) ownerTools.checked = S.allowOwnerTools !== false;
    const roster = $('#tournamentRosterLocked');
    if (roster) roster.checked = S.rosterLocked === true;
    const addTeam = $('#addTeam');
    if (addTeam) addTeam.disabled = S.rosterLocked === true;
    // 实验性开关 / 倍率
    for (const [id, key] of Object.entries(EXP_TOGGLES)) {
      const el = document.getElementById(id);
      if (el) el.checked = S.experimental[key] === true;
    }
    for (const [id, key] of Object.entries(EXP_MULS)) {
      const el = document.getElementById(id);
      if (el) el.value = String(S.experimental[key] || 1);
    }
    renderExpDeps();
  }

  /**
   * 实验性选项之间是有依赖的（与房间里的实验性面板一致）：
   *   · 禁用鸭爵 / 允许重复策略 / 鸭爵叠加只在队伍人数 > 4 时存在；
   *   · 鸭爵叠加还要求「允许重复策略」且没有「禁用鸭爵」。
   * 不满足的选项直接隐藏 / 置灰 / 取消勾选，并从待保存配置里删掉。
   */
  function renderExpDeps() {
    const multi = Number(S.teamSize) > 4;
    const noDuck = !!document.getElementById('expNoDuck')?.checked;
    const repeat = !!document.getElementById('expRepeat')?.checked;
    for (const [id, key] of [['expNoDuck', 'disableDuckLord'], ['expRepeat', 'allowRepeat'], ['expStackDuck', 'stackDuckLord']]) {
      const el = document.getElementById(id);
      const label = el && el.closest('label');
      if (label) label.style.display = multi ? '' : 'none';
      if (!multi && el) {
        el.checked = false;
        delete S.experimental[key];
      }
    }
    const stack = document.getElementById('expStackDuck');
    const allowStack = multi && repeat && !noDuck;
    if (stack) {
      stack.disabled = !allowStack;
      if (!allowStack) { stack.checked = false; delete S.experimental.stackDuckLord; }
    }
    const capNote = $('#expCapNote');
    if (capNote) capNote.style.display = multi ? 'none' : '';
  }

  /** 从后台表单读出实验性配置（只保留白名单字段；未开启的键不写）。 */
  function readExperimental() {
    const exp = {};
    for (const [id, key] of Object.entries(EXP_TOGGLES)) {
      if (document.getElementById(id)?.checked) exp[key] = true;
    }
    // 与房间实验性面板一致：人数 <= 4 没有多人策略；鸭爵叠加需要「允许重复」且未禁用鸭爵。
    if (Number(S.teamSize) <= 4) {
      delete exp.disableDuckLord;
      delete exp.allowRepeat;
      delete exp.stackDuckLord;
    }
    if (exp.stackDuckLord && (!exp.allowRepeat || exp.disableDuckLord)) delete exp.stackDuckLord;
    for (const [id, key] of Object.entries(EXP_MULS)) {
      const value = Number(document.getElementById(id)?.value);
      if (Number.isFinite(value) && value !== 1) exp[key] = value;
    }
    return exp;
  }

  function syncExperimental() {
    S.experimental = readExperimental();
    renderExpDeps();              // 依赖不成立时取消勾选 / 置灰
    S.experimental = readExperimental();
  }

  /** 读取当前版本可选的策略列表（只用于后台勾选；真正生效的是保存下来的 id）。 */
  async function loadBands() {
    const version = S.version;
    // 切版本时先清空旧列表，避免上一版本的策略在新版本加载完成前还留在界面上。
    S.bandCatalog = [];
    S.bandError = '';
    renderBands();
    try {
      const r = await fetch('/mm/api/tournament/bands?version=' + encodeURIComponent(version), {
        credentials: 'same-origin', cache: 'no-store', headers: authHeaders(),
      });
      const j = await r.json().catch(() => null);
      if (version !== S.version) return;   // 读取期间切了版本：丢掉旧结果
      const bands = Array.isArray(j && j.bands) ? j.bands : [];
      S.bandCatalog = bands;
      if (bands.length) {
        // 只保留当前版本存在的 id：切版本后旧版本的已选策略不再显示、也不再提交。
        const known = new Set(bands.map((b) => b.id));
        S.bannedBands = (Array.isArray(S.bannedBands) ? S.bannedBands : []).filter((id) => known.has(id));
      }
      S.bandError = bands.length ? '' : '没有读到这个版本的策略列表';
    } catch {
      if (version !== S.version) return;
      S.bandCatalog = [];
      S.bandError = '读取策略列表失败';
    }
    renderBands();
  }

  /** 勾选框网格：只显示当前版本多人模式可选的策略。 */
  function renderBands() {
    const box = $('#tournamentBands');
    if (!box) return;
    const all = Array.isArray(S.bandCatalog) ? S.bandCatalog : [];
    const known = new Set(all.map((b) => b.id));
    const selected = new Set((Array.isArray(S.bannedBands) ? S.bannedBands : []).filter((id) => known.has(id)));
    const q = S.bandSearch.trim().toLowerCase();
    const count = $('#tournamentBandsCount');
    const hint = $('#tournamentBandsHint');
    const ver = (S.versions || []).find((v) => v.id === S.version);
    if (hint) {
      hint.textContent = `当前版本：${ver?.label || S.version || '—'} · 只列出该版本多人模式可选的策略；切换版本后会重新读取。至少保留一个可选策略（不能全部禁用）。`;
    }
    if (!all.length && !S.bandError) {
      if (count) count.textContent = `已禁用 ${selected.size} 个`;
      box.innerHTML = '<span class="muted">加载中…</span>';
      return;
    }
    const rows = all.filter((b) => !q
      || `${b.name || ''} ${b.effectName || ''} ${b.id || ''}`.toLowerCase().includes(q));
    const item = (id, name, meta) => `<label class="tt-band${selected.has(id) ? ' is-banned' : ''}" title="${esc(id)}">
      <input type="checkbox" data-band-id="${esc(id)}" ${selected.has(id) ? 'checked' : ''}>
      <span class="tt-band__name">${esc(name)}</span><span class="tt-band__meta">${esc(meta)}</span></label>`;
    box.innerHTML = rows.length
      ? rows.map((b) => item(b.id, b.name || b.id, b.effectName || '')).join('')
      : `<span class="muted">${esc(S.bandError || (q ? '没有匹配的策略' : '没有可显示的策略'))}</span>`;
    if (count) count.textContent = `已禁用 ${selected.size} / ${all.length} 个`;
  }

  function filteredTeams() {
    const q = S.query.trim().toLowerCase();
    if (!q) return S.teams;
    return S.teams.filter((t) => [t.name || '', captainLabel(t), ...(t.members || []).map(labelOf)]
      .join(' ').toLowerCase().includes(q));
  }

  function render() {
    renderConfig();
    const en = $('#enabled');
    if (en) en.checked = S.enabled !== false;
    const ro = $('#tournamentRecruitOpen');
    if (ro) ro.checked = S.recruitOpen === true;
    renderBands();
    renderList();
    renderEditor();
    renderStatus();
    renderRulesLock();
  }

  /** 左侧紧凑列表：只渲染当前页（PAGE 支），几百支队也不会堆 DOM。 */
  function renderList() {
    const box = $('#teams');
    if (!box) return;
    const all = filteredTeams();
    const pages = Math.max(1, Math.ceil(all.length / PAGE));
    if (S.page >= pages) S.page = pages - 1;
    if (S.page < 0) S.page = 0;
    const rows = all.slice(S.page * PAGE, S.page * PAGE + PAGE);
    box.innerHTML = rows.length
      ? rows.map((t) => `<button type="button" class="trow${t.id === S.selectedId ? ' is-on' : ''}" data-act="select-team" data-id="${esc(t.id)}">
          <b>${esc(t.name || '(未命名)')}</b>
          <span class="muted">${esc(captainLabel(t))} · ${(t.members || []).length}/${S.teamSize} 人</span>
        </button>`).join('')
      : '<div class="empty">没有匹配的队伍</div>';
    const pager = $('#teamsPager');
    if (pager) {
      pager.innerHTML = all.length
        ? `<button type="button" class="btn" data-act="page-prev" ${S.page <= 0 ? 'disabled' : ''}>上一页</button>
           <span>第 ${S.page + 1}/${pages} 页 · 共 ${all.length} 队</span>
           <button type="button" class="btn" data-act="page-next" ${S.page >= pages - 1 ? 'disabled' : ''}>下一页</button>`
        : '';
    }
  }

  /** 右侧：只编辑选中的一支队伍。 */
  function renderEditor() {
    const box = $('#teamEditor');
    if (!box) return;
    const t = currentTeam();
    if (!t) { box.innerHTML = '<div class="empty">从左侧选择一支队伍，或点「新增队伍」。</div>'; return; }
    const captain = t.captainAccountId || '';
    const members = (t.members || []).map((m) => `
      <span class="member${m.accountId === captain ? ' is-captain' : ''}">
        <label title="设为队长"><input type="radio" name="tournament-captain" data-act="captain" data-acc="${esc(m.accountId)}" ${m.accountId === captain ? 'checked' : ''}>队长</label>
        <b>${esc(labelOf(m))}</b>
        <button type="button" class="btn danger" data-act="remove-member" data-acc="${esc(m.accountId)}" title="移出队伍">✕</button>
      </span>`).join('') || '<span class="muted">还没有队员</span>';
    const results = (S.memberResults || []).map((r) => `
      <button type="button" class="result" data-act="add-member" data-acc="${esc(r.accountId)}" data-label="${esc(r.label)}">＋ ${esc(r.label)} <span class="muted">#${esc(r.accountId)}</span></button>`).join('');
    box.innerHTML = `<div class="team">
      <div class="team__head">
        <input type="text" class="team__name" data-act="name" maxlength="40" placeholder="队伍名称" value="${esc(t.name || '')}">
        <span class="muted">队员 ${(t.members || []).length}/${S.teamSize}</span>
        <span class="muted">队长：${esc(captainLabel(t))}</span>
        <button type="button" class="btn danger" data-act="delete-team">删除队伍</button>
      </div>
      <div class="members">${members}</div>
      <div class="addrow">
        <input type="text" data-act="member-input" placeholder="搜索账号：昵称 / 四位代号 / 邮箱" value="${esc(S.memberQuery)}">
        <button type="button" class="btn" data-act="member-search">搜索</button>
      </div>
      <div class="results">${results}</div>
    </div>`;
    if (S.rosterLocked) {
      // 锁定后只能查看；要换人先取消顶部「锁定队伍名单」并保存。
      box.querySelectorAll('input,button').forEach((el) => { el.disabled = true; });
    }
  }

  /** 当前赛事房（后台专用接口：节点实时上报的座位 / 准备状态；旧 matchmaker 退回公开列表）。 */
  async function loadRooms() {
    if (S.roomsLoading) { S.roomsReload = true; return; }
    S.roomsLoading = true;
    try {
      let liveRows = null;
      try {
        const r = await fetch('/mm/api/tournament/rooms', { credentials: 'same-origin', cache: 'no-store', headers: authHeaders() });
        if (r.ok) {
          const j = await r.json();
          if (j && j.ok && Array.isArray(j.rooms)) liveRows = j.rooms;
        }
      } catch { /* fall through to the public list */ }
      // 公开列表兜底 / 合并：刚升级还没重启的节点不会上报实时状态，不能让它们的房从后台消失。
      let publicRows = null;
      try {
        const r = await fetch('/mm/api/rooms/open', { credentials: 'same-origin', cache: 'no-store', headers: authHeaders() });
        if (r.ok) {
          const j = await r.json();
          if (j && Array.isArray(j.rooms)) publicRows = j.rooms.filter((x) => x && x.variant === 'tournament');
        }
      } catch { /* keep the previous list */ }
      if (liveRows || publicRows) {
        const byCode = new Map();
        for (const row of publicRows || []) {
          const n = normalizeRoomRow(row);
          if (n) byCode.set(n.code, n);
        }
        // 实时行覆盖公开行（实时数据在下一次轮询就会刷新）
        for (const row of liveRows || []) {
          const n = normalizeRoomRow(row);
          if (n) byCode.set(n.code, n);
        }
        S.rooms = [...byCode.values()];
        S.roomsAt = Date.now();
      }
    } finally {
      S.roomsLoading = false;
    }
    // 已经能开始的房间不再标「上次开始被拦下」
    for (const code of [...S.blockedCodes]) {
      const row = S.rooms.find((x) => x && x.code === code);
      if (!row || roomCanStart(row)) S.blockedCodes.delete(code);
    }
    // 排定倒计时结束 / 房间已开始后不再显示「已排定」
    for (const [code, at] of [...S.scheduled]) {
      const row = S.rooms.find((x) => x && x.code === code);
      if (!row || row.started || Number(at) < Date.now() - 3000) S.scheduled.delete(code);
    }
    renderRooms();
    renderRulesLock();
    if (S.roomsReload) { S.roomsReload = false; queueMicrotask(() => { loadRooms(); }); }
  }

  /** 节点实时行 / 公开列表行的统一字段（旧接口没有 seats / blocker 时按人数推算）。 */
  function normalizeRoomRow(row) {
    if (!row || typeof row !== 'object') return null;
    const seats = Array.isArray(row.seats) ? row.seats.filter((s) => s && typeof s === 'object') : null;
    const filled = Math.max(0, Number(row.filled ?? (seats ? seats.filter((s) => !s.left).length : 0)) || 0);
    const capacity = Math.max(0, Number(row.capacity) || filled);
    const readyHumans = Math.max(0, Number(row.readyHumans
      ?? (seats ? seats.filter((s) => !s.isBot && !s.left && s.connected !== false && s.ready === true).length : 0)) || 0);
    return { ...row, filled, capacity, readyHumans, seats };
  }

  /** 有赛事对局进行中时，节点会冻结规则类字段到本批结束；这里把原因写给管理员看。 */
  function renderRulesLock() {
    const live = (S.rooms || []).filter((r) => r && r.started).length;
    const el = $('#tournamentRulesLock');
    if (el) {
      el.textContent = live
        ? `有 ${live} 间赛事房对局中：版本 / 难度 / 队伍人数 / 实验性 / 种子 / 禁用策略的修改，会在本批全部结束后才应用到未开局房；本批进行中也不能新建赛事房（现有对局和等待中的房先保持原规则）。`
        : '';
    }
  }

  /** 与节点 startByAdmin 同一条判据：全部座位都有人、并且全部准备就绪，才能开始。 */
  function roomCanStart(row) {
    if (!row || row.started) return false;
    const cap = Number(row.capacity) || 0;
    const filled = Number(row.filled) || 0;
    const ready = Number(row.readyHumans) || 0;
    return cap > 0 && filled >= cap && ready >= cap && !row.blocker;
  }

  /** 房间为什么不能开始：优先用节点给的实时 blocker（含离线 / 内容集 / 座位预算）。 */
  function roomBlockerText(row) {
    if (!row || row.started) return '';
    const cap = Number(row.capacity) || 0;
    const filled = Number(row.filled) || 0;
    const ready = Number(row.readyHumans) || 0;
    const blocker = row.blocker && typeof row.blocker === 'object' ? row.blocker : null;
    const reason = blocker && typeof blocker.reason === 'string' ? blocker.reason : '';
    const detail = blocker ? messageText(blocker.detail) : '';
    // ★ 2026-12-22（后台显示 [object Object]）：节点旧版把 msg() 用 String() 拼成了字面量 "[object Object]"，
    //   这种值不能直接显示；能按 reason 自己说出原因就不依赖它。
    const usable = detail && detail !== '[object Object]' ? detail : '';
    if (usable) return usable;
    if (reason === 'missing') return filled < cap ? `还差 ${cap - filled} 名队员入场` : '队员还没全部入场';
    if (reason === 'unready') return ready < cap ? `还有 ${cap - ready} 名队员没有准备` : '队员还没有全部准备';
    if (reason === 'offline') return '有队员离线，等他重连后再开始';
    if (reason === 'content') return '版本内容还没就绪（房间数据加载完后才能开始）';
    if (reason === 'node-capacity') return '本节点赛事对局容量已满，请把其中一队换到其他节点后再开始';
    if (filled < cap) return `还差 ${cap - filled} 名队员入场`;
    if (ready < cap) return `还有 ${cap - ready} 名队员没有准备`;
    return '';
  }

  function roomStatusLabel(row) {
    if (row && row.started) return { text: '对局中', color: '#7aa7ff', bg: 'rgba(122,167,255,.12)' };
    if (roomCanStart(row)) return { text: '可开始', color: '#17f9b7', bg: 'rgba(23,249,183,.12)' };
    const cap = Number(row && row.capacity) || 0;
    const filled = Number(row && row.filled) || 0;
    const ready = Number(row && row.readyHumans) || 0;
    const reason = row && row.blocker && row.blocker.reason;
    const text = reason === 'missing' || (!reason && filled < cap) ? '未满员'
      : reason === 'offline' ? '有人离线'
      : reason === 'content' ? '内容未就绪'
      : reason === 'node-capacity' ? '节点座位已满'
      : reason === 'unready' || (!reason && ready < cap) ? '未准备' : '未就绪';
    return { text, color: '#ffb35c', bg: 'rgba(255,179,92,.13)' };
  }

  /** 还没准备的队员名字（节点实时行才有 seats；最多显示 4 个）。 */
  function unreadyNames(row) {
    const seats = row && Array.isArray(row.seats) ? row.seats : [];
    return seats.filter((s) => s && !s.isBot && !s.left && s.connected !== false && s.ready !== true)
      .map((s) => s.name || '未命名').slice(0, 4);
  }

  function renderRooms() {
    const box = $('#tournamentRooms');
    if (!box) return;
    const hint = $('#tournamentRoomsHint');
    const rooms = Array.isArray(S.rooms) ? S.rooms : [];
    const waiting = rooms.filter((r) => r && !r.started);
    const readyCount = waiting.filter(roomCanStart).length;
    const blockedCount = waiting.length - readyCount;
    const liveCount = rooms.length - waiting.length;
    if (hint) {
      // 后台列表的状态来自节点实时上报（入座 / 准备变化会立即补报），这里给管理员一个一眼可读的汇总。
      hint.textContent = rooms.length
        ? `可开始 ${readyCount} 间 · 待准备 / 未满员 ${blockedCount} 间 · 对局中 ${liveCount} 间`
        : '管理员可直接开始；队伍满员且全员准备后可开始';
    }
    if (!rooms.length) { box.innerHTML = '<div class="empty">暂无赛事房</div>'; return; }
    const blockedNotice = blockedCount
      ? `<div class="muted" style="margin:0 0 8px;padding:7px 10px;border:1px solid rgba(255,179,92,.4);border-radius:8px;background:rgba(255,179,92,.06);color:#ffcf8f">${blockedCount} 间还不能开始：未满员 / 有队员没准备 / 离线；点击对应房间的「提示准备」可让房间里未准备的玩家收到提示。</div>`
      : '';
    box.innerHTML = blockedNotice + rooms.map((row) => {
      const ready = roomCanStart(row);
      const cap = Number(row.capacity) || 0;
      const filled = Number(row.filled) || 0;
      const readyHumans = Number(row.readyHumans) || 0;
      const scheduledAt = S.scheduled.get(row.code);
      const scheduledSec = scheduledAt ? Math.max(0, Math.ceil((scheduledAt - Date.now()) / 1000)) : 0;
      const status = scheduledAt
        ? { text: '已排定', color: '#7aa7ff', bg: 'rgba(122,167,255,.12)' }
        : roomStatusLabel(row);
      const why = roomBlockerText(row);
      const waitNames = unreadyNames(row);
      const lastBlocked = S.blockedCodes.has(row.code);
      const hash = typeof row.rulesHash === 'string' ? row.rulesHash : '';
      const mismatch = !!(hash && S.rulesHash && hash !== S.rulesHash);
      const age = Number(row.at) > 0 ? Math.max(0, Math.round((Date.now() - Number(row.at)) / 1000)) : null;
      const border = row.started ? 'rgba(122,167,255,.35)' : ready ? 'rgba(23,249,183,.35)' : 'rgba(255,179,92,.35)';
      return `<div class="tt-room" style="border-color:${border}${lastBlocked ? ';box-shadow:0 0 0 1px rgba(255,90,106,.45) inset' : ''}">
        <div class="tt-room__main">
          <b>${esc(row.teamName || row.host || row.code)} <span style="font-size:10px;font-weight:600;color:${status.color};background:${status.bg};border-radius:999px;padding:1px 7px;margin-left:6px">${esc(status.text)}</span>${lastBlocked ? ' <span style="font-size:10px;color:#ff8b96">上次开始被拦下</span>' : ''}</b>
          <span class="tt-room__meta">房间 ${esc(row.code)} · 节点 ${esc(row.node)} · ${esc(filled)}/${esc(cap)} 人 · 已准备 ${esc(readyHumans)}/${esc(filled)}${row.started && Number(row.round) ? ` · 第 ${esc(row.round)} 回合` : ''}${scheduledSec ? ` · ${esc(scheduledSec)} 秒后开始` : ''}${hash ? ` · 规则 ${esc(hash.slice(0, 8))}${mismatch ? ' <b style="color:var(--danger)">≠ 当前配置</b>' : ''}` : ''}${age != null && age >= 3 ? ` · 状态 ${esc(age)} 秒前` : ''}</span>
          ${why ? `<span class="tt-room__meta" style="color:#ffcf8f">${esc(why)}${waitNames.length ? ` · 等待准备：${esc(waitNames.join('、'))}` : ''}</span>` : ''}
        </div>
        <div class="tt-room__actions">
          ${row.started || scheduledAt ? '' : `<button type="button" class="btn" data-act="start-room" data-code="${esc(row.code)}" data-node="${esc(row.node)}" title="${ready ? '开始这间赛事房' : esc(why || '还没准备好')}">${ready ? '开始游戏' : '提示准备'}</button>`}
        </div>
      </div>`;
    }).join('');
  }

  async function requestStart(code, node, startAt = null) {
    try {
      const r = await fetch('/mm/api/tournament/start', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ code, node, ...(startAt ? { startAt } : {}) }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || !j.ok) return { ok: false, error: errText(j, '开始失败') };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e && e.message) || '开始失败' };
    }
  }

  async function startRoom(code, node) {
    if (S.busy) return;
    S.busy = true;
    setStatus('正在开始…');
    const r = await requestStart(code, node);
    S.busy = false;
    if (!r.ok) {
      S.blockedCodes.add(code);
      renderRooms();
      setStatus(r.error, 'err');
      return;
    }
    S.blockedCodes.delete(code);
    setStatus('已开始 ' + code, 'ok');
    loadRooms();
  }

  /** 一键开始当前列表里所有还没开始的赛事房；未满员 / 未准备的房间由节点给玩家弹准备提示。 */
  async function startAllRooms() {
    if (S.busy) return;
    const notStarted = S.rooms.filter((row) => row && !row.started);
    if (!notStarted.length) { setStatus('没有可开始的赛事房', 'warn'); return; }
    const unready = notStarted.filter((row) => !roomCanStart(row)).length;
    const delaySec = Math.max(1, Math.min(120, Math.round(Number($('#tournamentStartDelaySec')?.value)) || 5));
    S.busy = true;
    setStatus(`正在排定 ${notStarted.length} 间赛事房，${delaySec} 秒后同时开始${unready ? `；${unready} 间未准备 / 未满员的房间会提示玩家准备` : ''}…`);
    try {
      // 服务端统一算 startAt，所有房间同一个时间戳；不受管理员浏览器时钟影响。
      // 未准备好的房间也要发：节点会在这一刻给房间里的玩家发「请准备」提示，并拒绝排定。
      const r = await fetch('/mm/api/tournament/start-all', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ delaySec, rooms: notStarted.map((row) => ({ code: row.code, node: row.node, capacity: Number(row.capacity) || 0 })) }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || !j.ok) {
        const nr = Array.isArray(j && j.notReady) ? j.notReady : [];
        if (j && j.error === 'NODE_CAPACITY' && nr.length) {
          setStatus(`同一节点的赛事座位超过服务端结算上限，整批未开始：${nr.map((x) => `${x.code}：${x.error}`).join('；')}`, 'err');
          return;
        }
        if (j && j.error === 'NOT_READY' && nr.length) {
          S.blockedCodes = new Set(nr.map((x) => x && x.code).filter(Boolean));
          renderRooms();
          setStatus(`还没有开始任何房间：${nr.length} 间赛事房未准备 / 未满员，已给这些房间的玩家弹准备提示；全部准备后再点一次「同时开始全部」。${nr.slice(0, 3).map((x) => `${x.code}：${x.error}`).join('；')}${nr.length > 3 ? '…' : ''}`, 'warn');
          return;
        }
        setStatus(errText(j, '排定失败'), 'err');
        return;
      }
      const scheduled = Array.isArray(j.scheduled) ? j.scheduled.length : 0;
      const failed = Array.isArray(j.failed) ? j.failed : [];
      if (failed.length) {
        for (const x of failed) if (x && x.code) S.blockedCodes.add(x.code);
        renderRooms();
        setStatus(`已排定 ${scheduled} 间；${failed.length} 间未开始（未准备 / 未满员的房间已提示玩家准备）：${failed.slice(0, 3).map((x) => `${x.code}：${x.error}`).join('；')}${failed.length > 3 ? '…' : ''}`, 'err');
      } else {
        const at = Number(j.startAt) || Date.now() + delaySec * 1000;
        for (const code of Array.isArray(j.scheduled) ? j.scheduled : []) {
          S.blockedCodes.delete(code);
          S.scheduled.set(code, at);
        }
        renderRooms();
        setStatus(`已排定 ${scheduled} 间赛事房：约 ${delaySec} 秒后（同一时刻）开始`, 'ok');
      }
    } catch {
      setStatus('排定失败', 'err');
    } finally {
      S.busy = false;
      await loadRooms();
    }
  }

  async function loadBoard(event = S.boardEvent) {
    S.boardEvent = event || '__all__';
    let url = '/mm/api/tournament/board';
    if (S.boardEvent !== '__all__') {
      const name = S.boardEvent === '__unnamed__' ? '' : S.boardEvent;
      url += '?matchName=' + encodeURIComponent(name);
    }
    try {
      const r = await fetch(url, { credentials: 'same-origin', cache: 'no-store', headers: authHeaders() });
      const j = await r.json();
      S.board = (j && Array.isArray(j.teams) ? j.teams : []);
      S.events = (j && Array.isArray(j.events) ? j.events : []);
      S.boardMatchName = j && Object.prototype.hasOwnProperty.call(j, 'matchName') ? j.matchName : null;
      // 当前选择只存在于配置里、但还没有成绩（例如刚换了比赛名字）：回到「全部赛事」，
      // 否则页面会显示空榜，旁边却明明有旧记录。
      const events = S.events;
      const hasUnnamed = events.some((e) => e && !e.matchName);
      const hasNamed = events.some((e) => e && e.matchName === S.boardEvent);
      if (S.boardEvent !== '__all__' && !(S.boardEvent === '__unnamed__' ? hasUnnamed : hasNamed)) {
        S.boardEvent = '__all__';
        S.boardMatchName = null;
        return loadBoard('__all__');
      }
    } catch { S.board = []; S.events = []; S.boardMatchName = null; }
    renderBoardEvents();
    renderBoard();
  }

  /** 赛事榜的「比赛名字」选择器：全部 / 未命名 / 各个比赛名字。 */
  function renderBoardEvents() {
    const sel = $('#tournamentBoardEvent');
    if (!sel) return;
    const events = Array.isArray(S.events) ? S.events : [];
    const opts = ['<option value="__all__">全部赛事</option>'];
    if (events.some((e) => e && !e.matchName)) opts.push('<option value="__unnamed__">未命名赛事（旧记录 / 测试局）</option>');
    for (const e of events) {
      if (!e || !e.matchName) continue;
      opts.push(`<option value="${esc(e.matchName)}">${esc(e.matchName)}（${esc(e.matches || 0)} 场）</option>`);
    }
    // 当前选择的赛事已被删除 / 还没出现在记录里：退回「全部赛事」。
    const valid = S.boardEvent === '__all__' || S.boardEvent === '__unnamed__'
      || events.some((e) => e && e.matchName === S.boardEvent);
    if (!valid) { S.boardEvent = '__all__'; S.boardMatchName = null; }
    sel.innerHTML = opts.join('');
    sel.value = S.boardEvent;
    const del = $('#deleteEventRecords');
    if (del) del.disabled = S.boardMatchName == null;
  }

  function renderBoard() {
    const box = $('#tournamentBoard');
    if (!box) return;
    if (!S.board.length) { box.innerHTML = '<div class="empty">还没有赛事成绩</div>'; return; }
    const canDelete = S.boardMatchName != null;
    box.innerHTML = `<div style="overflow-x:auto"><table>
      <thead><tr><th>#</th><th>队伍</th><th>总积分</th><th>场次</th><th>完美</th><th>兜住</th><th>有效盟约（层/分）</th><th>BOSS</th><th>隐藏</th><th>最高单场</th><th>操作</th></tr></thead>
      <tbody>${S.board.map((t, i) => {
        const id = esc(t.teamId || ('row-' + i));
        const players = Array.isArray(t.players) ? t.players : [];
        const detail = players.length ? `<tr data-team-detail="${id}" hidden><td colspan="11">
          <div style="padding:4px 2px 10px">
            <p class="muted" style="margin:0 0 6px;font-size:11px">个人明细（跨场次累计；个人盟约积分 = 按各自层数分摊的队伍盟约分，仅展示，合计 = 队伍盟约分）</p>
            <table style="width:auto;min-width:520px"><thead><tr><th>玩家</th><th>有效盟约层数</th><th>个人盟约积分</th><th>完美</th><th>漏怪</th><th>场次</th></tr></thead>
            <tbody>${players.map((p) => `<tr><td>${esc(p.name)}${p.left ? ' <span class="muted">（已离场）</span>' : ''}</td>
              <td class="num">${esc(p.bondLayers)}</td><td class="num">${esc(p.bondScore)}</td>
              <td class="num">${esc(p.perfectRounds)}</td><td class="num">${esc(p.leaks)}</td><td class="num">${esc(p.matches)}</td></tr>`).join('')}</tbody></table>
          </div></td></tr>` : '';
        const roundsRow = `<tr data-team-rounds="${id}" hidden><td colspan="11"><div class="rounds-box" style="padding:4px 2px 10px">点击「回合明细」后载入每回合加分 / 扣分流水。</div></td></tr>`;
        return `<tr>
          <td>${i + 1}</td>
          <td><b>${esc(t.teamName || t.teamId)}</b>${players.length ? ` <button type="button" class="btn" data-act="toggle-team-detail" data-team="${id}" style="margin-left:6px;padding:2px 7px;font-size:11px">个人明细</button>` : ''} <button type="button" class="btn" data-act="toggle-team-rounds" data-team="${id}" style="margin-left:4px;padding:2px 7px;font-size:11px">回合明细</button></td>
          <td class="num">${esc(t.score)}</td><td class="num">${esc(t.matches)}</td>
          <td class="num">${esc(t.perfect)}</td><td class="num">${esc(t.unite)}</td>
          <td class="num">${esc(t.bondLayers)}${t.bondPoints != null ? ' / ' + esc(t.bondPoints) : ''}</td>
          <td class="num">${esc(t.boss)}</td><td class="num">${esc(t.hidden)}</td><td class="num">${esc(t.best)}</td>
          <td>${canDelete ? `<button type="button" class="btn danger" data-act="delete-team-records" data-team="${id}" style="padding:2px 7px;font-size:11px">删除记录</button>` : '<span class="muted">—</span>'}</td>
        </tr>${detail}${roundsRow}`;
      }).join('')}</tbody></table></div>
      <p class="muted" style="margin:8px 0 0;font-size:11px">「有效盟约（层/分）」的层数 = 所有队员<b>当前已激活</b>盟约的永久层数之和（未激活的盟约不计、临时层不计）。积分<b>按全队合计</b>：全队有效层数每 50 层折算 1 分，<b>允许队员混合凑 50</b>（例如两人各 30 层，合计 60 层 = 1 分）。每场按最后一次结算的层数计算，盟约失效后会按新的有效层数重算，多算的分数会扣回。完美、兜住、BOSS、隐藏是队伍分。个人明细里的「个人盟约积分」只是把这笔队伍分按各自层数分摊展示（合计 = 队伍盟约分），不是每人单独到 50 才得分。点「回合明细」可查看每一回合的加分 / 扣分，以及当时每名队员的盟约层数证据。</p>`;
  }

  function boardEventLabel() {
    if (S.boardMatchName == null) return '全部赛事';
    return S.boardMatchName || '未命名赛事';
  }

  /** 删除当前赛事里某支队伍的全部成绩 + 回合流水（两次确认）。 */
  async function deleteTeamRecords(teamId) {
    if (S.boardMatchName == null) return setStatus('先选择一个具体比赛名字，再删除队伍记录', 'err');
    const team = S.board.find((t) => String(t.teamId) === String(teamId));
    const label = team ? (team.teamName || team.teamId) : teamId;
    const where = `${boardEventLabel()} / ${label}`;
    if (!window.confirm(`确定删除「${where}」的全部成绩和回合明细？`)) return;
    if (!window.confirm(`二次确认：删除后不可恢复。真的要删除「${where}」吗？`)) return;
    setStatus('正在删除…');
    try {
      const r = await fetch('/mm/api/tournament/delete', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ matchName: S.boardMatchName, teamId: String(teamId), confirm: true }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || !j.ok) { setStatus(errText(j, '删除失败'), 'err'); return; }
      setStatus(`已删除「${where}」：成绩 ${j.results || 0} 条，回合 ${j.rounds || 0} 条`, 'ok');
      loadBoard(S.boardEvent);
    } catch { setStatus('删除失败，请重试', 'err'); }
  }

  /** 删除当前比赛名字下的全部队伍成绩 + 回合流水（两次确认）。 */
  async function deleteEventRecords() {
    if (S.boardMatchName == null) return setStatus('先选择一个具体比赛名字，再删除该赛事记录', 'err');
    const label = boardEventLabel();
    if (!window.confirm(`确定删除「${label}」的整个赛事榜记录（所有队伍）？`)) return;
    if (!window.confirm(`二次确认：删除后不可恢复。真的要清空「${label}」吗？`)) return;
    setStatus('正在删除…');
    try {
      const r = await fetch('/mm/api/tournament/delete', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ matchName: S.boardMatchName, confirm: true }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || !j.ok) { setStatus(errText(j, '删除失败'), 'err'); return; }
      setStatus(`已清空「${label}」：成绩 ${j.results || 0} 条，回合 ${j.rounds || 0} 条`, 'ok');
      S.boardEvent = '__all__';
      loadBoard('__all__');
    } catch { setStatus('删除失败，请重试', 'err'); }
  }


  function bondTags(list) {
    const arr = Array.isArray(list) ? list : [];
    if (!arr.length) return '<span class="muted">—</span>';
    return arr.map((b) => `<span title="${esc(b.id || '')}">${esc(b.name || b.id)} ×${esc(b.layers)}</span>`).join('、');
  }

  function renderRoundPlayers(players) {
    const arr = Array.isArray(players) ? players : [];
    if (!arr.length) return '<div class="muted">无队员证据</div>';
    // 用自适应卡片而不是嵌套表格：证据嵌在回合表里，`<table min-width:720px>` 会把整张表撑宽，
    // 页面出现莫名的横向 / 纵向滚动条（维护者 2026-12-22）。卡片按宽度自动换行，内容再多也不撑破。
    return `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:8px;width:100%;min-width:0">
      ${arr.map((p) => `
        <div style="border:1px solid #1c2a2e;border-radius:8px;padding:7px 9px;background:#0a1114;min-width:0">
          <div style="font-weight:600;margin-bottom:2px">${esc(p.name)}${p.left ? ' <span class="muted">（已离场）</span>' : ''}</div>
          <div class="muted" style="font-size:11px">有效层 ${esc(p.bondLayers != null ? p.bondLayers : p.activeLayers)} · 个人盟约分 ${esc(p.bondScore)}</div>
          <div style="font-size:11px;margin-top:3px;white-space:normal;overflow-wrap:anywhere">计入：${bondTags(p.bonds)}</div>
          <div style="font-size:11px;margin-top:2px;white-space:normal;overflow-wrap:anywhere">未计入：${bondTags(p.off)}</div>
          <div style="font-size:11px;margin-top:2px;white-space:normal;overflow-wrap:anywhere">临时：${bondTags(p.temp)}</div>
        </div>`).join('')}
    </div>`;
  }

  function renderRounds(matches) {
    const arr = Array.isArray(matches) ? matches : [];
    if (!arr.length) return '<div class="empty">还没有回合流水（本功能上线后的新对局才会记录）。</div>';
    return arr.map((m) => {
      const log = Array.isArray(m.roundLog) ? m.roundLog : [];
      const head = `${m.matchName ? `赛事 ${esc(m.matchName)} · ` : ''}房间 ${esc(m.roomCode || '?')} · 节点 ${esc(m.node || '?')} · ${esc(m.version || '?')} / ${esc(m.difficulty || '?')} · 种子 ${esc(m.seed || 0)}${m.rulesHash ? ` · 规则 ${esc(String(m.rulesHash).slice(0, 8))}` : ''} · 最终 ${esc(m.score)} 分${m.victory ? ' · 通关' : ''}`;
      const times = `开始 ${m.startedAt ? esc(new Date(m.startedAt).toLocaleString()) : '—'} · 结束 ${m.endedAt ? esc(new Date(m.endedAt).toLocaleString()) : '—'}`;
      const rows = log.map((e, idx) => {
        const isFinal = e.kind === 'final';
        const label = isFinal ? '终局' : ('第 ' + esc(e.round) + ' 回合');
        const perfect = e.perfect ? '+4' : '—';
        const unite = e.unite ? '+2' : '—';
        const bond = `${esc(e.bondLayers)} → ${esc(e.bondPoints)}${e.bondDelta ? `（${e.bondDelta > 0 ? '+' : ''}${esc(e.bondDelta)}）` : ''}`;
        const bonus = [e.boss ? 'BOSS +5' : '', e.hidden ? '隐藏 +15' : ''].filter(Boolean).join(' / ') || '—';
        const delta = `${e.delta > 0 ? '+' : ''}${esc(e.delta)}`;
        const lost = Array.isArray(e.changes && e.changes.lost) ? e.changes.lost : [];
        const gained = Array.isArray(e.changes && e.changes.gained) ? e.changes.gained : [];
        const changes = lost.length || gained.length
          ? `<div style="margin:4px 0 8px;font-size:11px">${lost.map((c) => `<span style="color:#e06c75">失效：${esc(c.player)} · ${esc(c.bond)} ${esc(c.from)} → ${esc(c.to)} 层</span>`).join('　')}${gained.map((c) => `<span style="color:#6fe0c0">新增：${esc(c.player)} · ${esc(c.bond)} ${esc(c.from)} → ${esc(c.to)} 层</span>`).join('　')}</div>`
          : '';
        // 证据放在**单独一整行**（colspan=8），不再塞进「证据」列里：
        // 里面还有嵌套表格，塞在窄列里会把整张表撑宽 / 撑高，页面出现莫名的滚动条。
        const evId = `${m.matchKey || m.roomCode || 'm'}:${e.round}:${e.kind || 'round'}:${idx}`;
        return `<tr><td>${label}</td><td class="num">${perfect}</td><td class="num">${unite}</td><td class="num">${bond}</td><td class="num">${bonus}</td><td class="num">${delta}</td><td class="num">${esc(e.scoreAfter)}</td>
          <td><button type="button" class="btn" data-act="toggle-round-evidence" data-evidence="${esc(evId)}" style="padding:1px 7px;font-size:11px">证据</button></td></tr>
          <tr class="round-evidence" data-evidence-row="${esc(evId)}" hidden><td colspan="8" style="white-space:normal;text-align:left">
            <div style="max-width:100%;max-height:360px;overflow:auto;padding:6px 2px 8px">${changes}${renderRoundPlayers(e.players)}</div>
          </td></tr>`;
      }).join('');
      return `<div style="margin:10px 0 14px"><div style="font-weight:600;margin:0 0 4px">${head}<span class="muted" style="font-weight:400"> · ${times}</span></div>
        <div style="overflow-x:auto"><table><thead><tr><th>回合</th><th>完美</th><th>兜住</th><th>有效盟约（层→分）</th><th>终局奖励</th><th>本回合</th><th>累计</th><th>证据</th></tr></thead><tbody>${rows || '<tr><td colspan="8" class="muted">没有流水</td></tr>'}</tbody></table></div></div>`;
    }).join('');
  }

  async function loadRoundsInto(row, teamId) {
    const box = row.querySelector('.rounds-box');
    if (!box) return;
    box.textContent = '载入中…';
    try {
      let url = '/mm/api/tournament/rounds?teamId=' + encodeURIComponent(teamId);
      if (S.boardMatchName != null) url += '&matchName=' + encodeURIComponent(S.boardMatchName);
      const r = await fetch(url, {
        credentials: 'same-origin', cache: 'no-store', headers: authHeaders(),
      });
      if (r.status === 404) { box.textContent = '没有权限（需要管理员登录）'; return; }
      const j = await r.json();
      box.innerHTML = renderRounds(j && j.matches);
    } catch { box.textContent = '载入失败，请重试'; }
  }

  async function load() {
    try {
      const r = await fetch(API, { credentials: 'same-origin', cache: 'no-store', headers: authHeaders() });
      if (r.status === 404) { setStatus('没有权限（需要管理员登录）', 'err'); return; }
      const j = await r.json();
      if (!j || !j.ok) { setStatus((j && j.error) || '读取失败', 'err'); return; }
      S.enabled = j.enabled !== false;
      S.version = typeof j.version === 'string' ? j.version : '';
      S.difficulty = typeof j.difficulty === 'string' ? j.difficulty : '';
      S.matchName = typeof j.matchName === 'string' ? j.matchName : '';
      S.spectatorDelaySec = Number.isInteger(Number(j.spectatorDelaySec)) ? Number(j.spectatorDelaySec) : 0;
      S.spectatorDelayPolicy = j.spectatorDelayPolicy === 'round' ? 'round' : 'seconds';
      S.pausePolicy = normPausePolicy(j.pausePolicy);
      S.versions = Array.isArray(j.versions) ? j.versions : [];
      S.difficulties = Array.isArray(j.difficulties) ? j.difficulties : [];
      S.teamSize = Number.isInteger(Number(j.teamSize)) ? Number(j.teamSize) : 4;
      S.teamSizeMin = Number.isInteger(Number(j.teamSizeMin)) ? Number(j.teamSizeMin) : 1;
      S.teamSizeMax = Number.isInteger(Number(j.teamSizeMax)) ? Number(j.teamSizeMax) : 20;
      S.experimental = j.experimental && typeof j.experimental === 'object' ? { ...j.experimental } : {};
      S.unifiedSeed = j.unifiedSeed === true;
      S.seed = Number.isInteger(Number(j.seed)) ? Number(j.seed) : null;
      S.allowOwnerTools = j.allowOwnerTools !== false;
      S.rosterLocked = j.rosterLocked === true;
      S.recruitOpen = j.recruitOpen === true;
      S.rulesHash = typeof j.rulesHash === 'string' ? j.rulesHash : '';
      S.bannedBands = Array.isArray(j.bannedBands) ? j.bannedBands.filter((id) => typeof id === 'string') : [];
      S.teams = Array.isArray(j.teams) ? j.teams : [];
      if (!currentTeam()) S.selectedId = S.teams.length ? S.teams[0].id : null;
      S.boardEvent = S.matchName ? S.matchName : '__all__';
      render();
      loadBands();
      loadRooms();
      loadBoard();
    } catch { setStatus('读取失败，请刷新重试', 'err'); }
  }

  async function searchAccounts() {
    const t = currentTeam();
    if (!t) return;
    const q = S.memberQuery.trim();
    if (!q) { S.memberResults = []; renderEditor(); return; }
    setStatus('搜索中…');
    try {
      const r = await fetch('/mm/api/admin2/accounts?q=' + encodeURIComponent(q), { credentials: 'same-origin', cache: 'no-store', headers: authHeaders() });
      const j = await r.json();
      if (!j || !j.ok) { setStatus((j && j.error) || '搜索失败', 'err'); return; }
      S.memberResults = (j.accounts || []).slice(0, 8).map((a) => ({
        accountId: String(a.id),
        label: a.nickname ? `${a.nickname}#${a.tag || ''}` : (a.email || ('#' + a.id)),
      }));
      setStatus(S.memberResults.length ? '' : '没有找到匹配的账号');
      renderEditor();
    } catch { setStatus('搜索失败', 'err'); }
  }

  function teamOfAccount(accountId, exceptId) {
    return S.teams.find((t) => t.id !== exceptId && (t.members || []).some((m) => m.accountId === accountId)) || null;
  }

  function addMember(accountId, label) {
    const t = currentTeam();
    if (!t) return;
    if (!t.members) t.members = [];
    if (t.members.length >= S.teamSize) return setStatus(`队伍人数上限是 ${S.teamSize} 人；先在顶部把「队伍人数」调大`, 'err');
    if (t.members.some((m) => m.accountId === accountId)) return setStatus('这个账号已经在本队里了', 'err');
    if (teamOfAccount(accountId, t.id)) return setStatus('这个账号已经在另一个队伍里了（一个账号只能属于一个队）', 'err');
    t.members.push({ accountId, label: label || accountId });
    if (!t.captainAccountId) t.captainAccountId = accountId;   // 第一个队员默认队长，可再改
    S.memberQuery = '';
    S.memberResults = [];
    setStatus('已加入，记得点「保存」');
    renderEditor();
    renderList();
  }

  function deleteTeam() {
    const t = currentTeam();
    if (!t) return;
    S.teams = S.teams.filter((x) => x.id !== t.id);
    S.selectedId = S.teams.length ? S.teams[Math.min(S.page * PAGE, S.teams.length - 1)].id : null;
    S.memberQuery = '';
    S.memberResults = [];
    render();
  }

  function save() {
    const sizeInput = $('#tournamentTeamSize');
    const size = Math.round(Number(sizeInput ? sizeInput.value : S.teamSize));
    if (!Number.isInteger(size) || size < S.teamSizeMin || size > S.teamSizeMax) {
      return setStatus(`队伍人数必须是 ${S.teamSizeMin}–${S.teamSizeMax} 的整数`, 'err');
    }
    S.teamSize = size;
    const seedRaw = $('#tournamentSeed')?.value;
    const seedN = Number(seedRaw);
    if (seedRaw !== '' && (!Number.isInteger(seedN) || seedN < 0 || seedN > 0xFFFFFFFF)) {
      return setStatus('种子必须是 0–4294967295 的整数（留空则自动生成）', 'err');
    }
    if (S.bandCatalog.length) {
      const known = new Set(S.bandCatalog.map((b) => b.id));
      if (S.bannedBands.filter((id) => known.has(id)).length >= S.bandCatalog.length) {
        return setStatus('不能禁用全部策略：至少保留一个可选策略', 'err');
      }
    }
    for (const t of S.teams) {
      if (!String(t.name || '').trim()) return setStatus('每支队伍都要填名称', 'err');
      if (!t.members || !t.members.length) return setStatus(`「${t.name || '(未命名)'}」还没有队员`, 'err');
      if (t.members.length > size) return setStatus(`「${t.name || '(未命名)'}」有 ${t.members.length} 人，超过队伍人数 ${size}`, 'err');
      if (!t.captainAccountId || !t.members.some((m) => m.accountId === t.captainAccountId)) return setStatus(`「${t.name || '(未命名)'}」要选一名队长`, 'err');
    }
    setStatus('保存中…');
    fetch(API, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...authHeaders() },
      body: JSON.stringify({
        enabled: S.enabled, version: S.version, difficulty: S.difficulty,
        matchName: String($('#tournamentMatchName')?.value || '').trim(),
        spectatorDelaySec: (() => {
          const n = Math.round(Number($('#tournamentSpectatorDelay')?.value));
          return Number.isInteger(n) && n >= 0 && n <= 120 ? n : 0;
        })(),
        spectatorDelayPolicy: $('#tournamentSpectatorDelayPolicy')
          ? ($('#tournamentSpectatorDelayPolicy').value === 'round' ? 'round' : 'seconds')
          : S.spectatorDelayPolicy,
        pausePolicy: (() => {
          const el = $('#tournamentPausePolicy');
          if (!el) return S.pausePolicy;
          const v = el.value;
          return PAUSE_POLICIES.includes(v) ? v : S.pausePolicy;
        })(),
        teamSize: size, experimental: readExperimental(), teams: S.teams,
        bannedBands: S.bannedBands,
        unifiedSeed: !!$('#tournamentUnifiedSeed')?.checked,
        seed: (() => {
          const raw = $('#tournamentSeed')?.value;
          const n = Number(raw);
          return raw !== '' && Number.isInteger(n) && n >= 0 ? n : null;
        })(),
        allowOwnerTools: $('#tournamentOwnerTools') ? !!$('#tournamentOwnerTools').checked : S.allowOwnerTools,
        rosterLocked: $('#tournamentRosterLocked') ? !!$('#tournamentRosterLocked').checked : S.rosterLocked,
        recruitOpen: $('#tournamentRecruitOpen') ? !!$('#tournamentRecruitOpen').checked : S.recruitOpen,
      }),
    }).then(async (r) => {
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || !j.ok) { setStatus((j && j.error) || '保存失败', 'err'); return; }
      S.teams = j.teams || S.teams;
      if (j.version) S.version = j.version;
      if (j.difficulty) S.difficulty = j.difficulty;
      if (typeof j.matchName === 'string') S.matchName = j.matchName;
      if (Number.isInteger(Number(j.spectatorDelaySec))) S.spectatorDelaySec = Number(j.spectatorDelaySec);
      if (j.spectatorDelayPolicy === 'round' || j.spectatorDelayPolicy === 'seconds') S.spectatorDelayPolicy = j.spectatorDelayPolicy;
      if (PAUSE_POLICIES.includes(j.pausePolicy)) S.pausePolicy = j.pausePolicy;
      if (Number.isInteger(Number(j.teamSize))) S.teamSize = Number(j.teamSize);
      S.experimental = j.experimental && typeof j.experimental === 'object' ? { ...j.experimental } : S.experimental;
      if (typeof j.unifiedSeed === 'boolean') S.unifiedSeed = j.unifiedSeed;
      if (Object.prototype.hasOwnProperty.call(j, 'seed')) S.seed = Number.isInteger(Number(j.seed)) ? Number(j.seed) : null;
      if (typeof j.allowOwnerTools === 'boolean') S.allowOwnerTools = j.allowOwnerTools;
      if (typeof j.rosterLocked === 'boolean') S.rosterLocked = j.rosterLocked;
      if (typeof j.recruitOpen === 'boolean') S.recruitOpen = j.recruitOpen;
      if (typeof j.rulesHash === 'string') S.rulesHash = j.rulesHash;
      if (Array.isArray(j.bannedBands)) S.bannedBands = j.bannedBands.filter((id) => typeof id === 'string');
      if (Array.isArray(j.versions)) S.versions = j.versions;
      if (Array.isArray(j.difficulties)) S.difficulties = j.difficulties;
      if (!currentTeam()) S.selectedId = S.teams.length ? S.teams[0].id : null;
      setStatus(`已保存 · 队伍人数 ${Number.isInteger(Number(j.teamSize)) ? Number(j.teamSize) : S.teamSize}（版本 / 难度 / 规则 / 人数 / 名字 / 种子 / 禁用策略会在几秒内同步到现有未开局赛事房）`, 'ok');
      render();
      loadBands();
    }).catch(() => setStatus('保存失败，请重试', 'err'));
  }

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const acc = el.dataset.acc;
    switch (el.dataset.act) {
      case 'select-team':
        S.selectedId = el.dataset.id;
        S.memberQuery = '';
        S.memberResults = [];
        render();
        break;
      case 'delete-team': deleteTeam(); break;
      case 'remove-member': {
        const t = currentTeam(); if (!t) break;
        t.members = (t.members || []).filter((m) => m.accountId !== acc);
        if (t.captainAccountId === acc) t.captainAccountId = (t.members[0] || {}).accountId || '';
        render();
        break;
      }
      case 'add-member': addMember(acc, el.dataset.label); break;
      case 'member-search': searchAccounts(); break;
      case 'page-prev': if (S.page > 0) { S.page -= 1; renderList(); } break;
      case 'page-next': S.page += 1; renderList(); break;
      case 'filter-clear': {
        S.query = ''; S.page = 0;
        const f = document.querySelector('[data-act="filter"]');
        if (f) f.value = '';
        renderList();
        break;
      }
      case 'start-room': startRoom(el.dataset.code, Number(el.dataset.node)); break;
      case 'delete-team-records': deleteTeamRecords(el.dataset.team); break;
      case 'toggle-team-detail': {
        const id = el.dataset.team;
        const row = [...document.querySelectorAll('[data-team-detail]')].find((x) => x.dataset.teamDetail === id);
        if (row) row.hidden = !row.hidden;
        break;
      }
      case 'toggle-team-rounds': {
        const id = el.dataset.team;
        const row = [...document.querySelectorAll('[data-team-rounds]')].find((x) => x.dataset.teamRounds === id);
        if (!row) break;
        row.hidden = !row.hidden;
        if (!row.hidden && row.dataset.loaded !== '1') {
          row.dataset.loaded = '1';
          loadRoundsInto(row, id);
        }
        break;
      }
      case 'toggle-round-evidence': {
        const id = el.dataset.evidence;
        const row = [...document.querySelectorAll('[data-evidence-row]')].find((x) => x.dataset.evidenceRow === id);
        if (!row) break;
        row.hidden = !row.hidden;
        el.textContent = row.hidden ? '证据' : '收起';
        break;
      }
      default: break;
    }
  });
  document.addEventListener('change', (e) => {
    const el = e.target.closest('[data-act="captain"]');
    if (!el) return;
    const t = currentTeam();
    if (t) { t.captainAccountId = el.dataset.acc; render(); }
  });
  document.addEventListener('input', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    if (el.dataset.act === 'name') {
      const t = currentTeam();
      if (t) {
        t.name = el.value;
        // 只更新左侧当前行的标题，不整页重绘，避免输入框失焦。
        const row = document.querySelector(`.trow.is-on b`);
        if (row) row.textContent = el.value || '(未命名)';
      }
    }
    if (el.dataset.act === 'member-input') { S.memberQuery = el.value; }
    if (el.dataset.act === 'filter') { S.query = el.value; S.page = 0; renderList(); }
  });
  document.addEventListener('keydown', (e) => {
    const el = e.target.closest('[data-act="member-input"]');
    if (el && e.key === 'Enter') { e.preventDefault(); searchAccounts(); }
  });
  const addTeamBtn = $('#addTeam');
  if (addTeamBtn) addTeamBtn.addEventListener('click', () => {
    const t = { id: uid(), name: '', captainAccountId: '', members: [] };
    S.teams.push(t);
    S.selectedId = t.id;
    S.query = '';
    S.page = Math.max(0, Math.ceil(S.teams.length / PAGE) - 1);
    S.memberQuery = '';
    S.memberResults = [];
    render();
  });
  const saveBtn = $('#save');
  if (saveBtn) saveBtn.addEventListener('click', save);
  const en = $('#enabled');
  if (en) en.addEventListener('change', (e) => { S.enabled = e.target.checked; });
  const recruitOpenBox = $('#tournamentRecruitOpen');
  if (recruitOpenBox) recruitOpenBox.addEventListener('change', (e) => { S.recruitOpen = !!e.target.checked; });
  const verSel = $('#tournamentVersion');
  if (verSel) verSel.addEventListener('change', () => {
    S.version = verSel.value;
    // 策略列表按版本读取；切版本立即重取，已保存但新版本没有的 id 会标成「保存后清掉」。
    loadBands();
  });
  const diffSel = $('#tournamentDifficulty');
  if (diffSel) diffSel.addEventListener('change', () => { S.difficulty = diffSel.value; });
  const matchNameInput = $('#tournamentMatchName');
  if (matchNameInput) matchNameInput.addEventListener('input', () => { S.matchName = matchNameInput.value; });
  const spectatorDelayInput = $('#tournamentSpectatorDelay');
  if (spectatorDelayInput) spectatorDelayInput.addEventListener('input', () => {
    const n = Math.round(Number(spectatorDelayInput.value));
    S.spectatorDelaySec = Number.isInteger(n) && n >= 0 && n <= 120 ? n : 0;
  });
  const spectatorDelayPolicySel = $('#tournamentSpectatorDelayPolicy');
  if (spectatorDelayPolicySel) spectatorDelayPolicySel.addEventListener('change', () => {
    S.spectatorDelayPolicy = spectatorDelayPolicySel.value === 'round' ? 'round' : 'seconds';
    renderConfig();
  });
  const pausePolicySelect = $('#tournamentPausePolicy');
  if (pausePolicySelect) pausePolicySelect.addEventListener('change', () => {
    S.pausePolicy = normPausePolicy(pausePolicySelect.value);
  });
  // 队伍人数 1–20：左侧/右侧的队伍人数计数与「已准备」提示立即跟着变。
  const sizeInput = $('#tournamentTeamSize');
  if (sizeInput) {
    const applySize = () => {
      const n = Math.round(Number(sizeInput.value));
      if (!Number.isInteger(n) || n < S.teamSizeMin || n > S.teamSizeMax) return;
      S.teamSize = n;
      renderList();
      renderEditor();
      renderConfig();
    };
    sizeInput.addEventListener('input', applySize);
    sizeInput.addEventListener('change', applySize);
  }
  // 实验性选项：任何改动都记进 S.experimental，保存时一起提交。
  for (const id of [...Object.keys(EXP_TOGGLES), ...Object.keys(EXP_MULS)]) {
    const el = document.getElementById(id);
    if (el) el.addEventListener('change', syncExperimental);
  }
  // 统一随机种子：勾选后才需要种子；「随机一个」直接生成 uint32。
  const unifiedSeed = $('#tournamentUnifiedSeed');
  if (unifiedSeed) unifiedSeed.addEventListener('change', () => { S.unifiedSeed = unifiedSeed.checked; renderConfig(); });
  const seedInput = $('#tournamentSeed');
  if (seedInput) seedInput.addEventListener('input', () => {
    const n = Number(seedInput.value);
    S.seed = seedInput.value !== '' && Number.isInteger(n) && n >= 0 ? n : null;
  });
  const randomSeed = $('#randomSeed');
  if (randomSeed) randomSeed.addEventListener('click', () => {
    const buf = new Uint32Array(1);
    try { crypto.getRandomValues(buf); } catch { buf[0] = Math.floor(Math.random() * 0xFFFFFFFF); }
    S.seed = buf[0] >>> 0;
    S.unifiedSeed = true;
    if (unifiedSeed) unifiedSeed.checked = true;
    renderConfig();
  });
  const ownerTools = $('#tournamentOwnerTools');
  if (ownerTools) ownerTools.addEventListener('change', () => { S.allowOwnerTools = ownerTools.checked; });
  const rosterLocked = $('#tournamentRosterLocked');
  if (rosterLocked) rosterLocked.addEventListener('change', () => {
    S.rosterLocked = rosterLocked.checked;
    renderEditor();
    renderConfig();
  });
  // 禁用策略：勾选 / 取消立即记进 S.bannedBands，保存时整份提交。
  const bandsBox = $('#tournamentBands');
  if (bandsBox) bandsBox.addEventListener('change', (e) => {
    const id = e.target && e.target.dataset ? e.target.dataset.bandId : '';
    if (!id) return;
    const next = new Set(Array.isArray(S.bannedBands) ? S.bannedBands : []);
    if (e.target.checked) next.add(id); else next.delete(id);
    S.bannedBands = [...next];
    renderBands();
  });
  const bandSearch = $('#tournamentBandSearch');
  if (bandSearch) bandSearch.addEventListener('input', () => {
    S.bandSearch = bandSearch.value;
    renderBands();
  });
  const clearBanned = $('#clearBannedBands');
  if (clearBanned) clearBanned.addEventListener('click', () => {
    S.bannedBands = [];
    renderBands();
  });
  const startAll = $('#startAllRooms');
  if (startAll) startAll.addEventListener('click', startAllRooms);
  const refreshRoomsBtn = $('#refreshTournamentRooms');
  if (refreshRoomsBtn) refreshRoomsBtn.addEventListener('click', () => loadRooms());
  const refreshBoard = $('#refreshBoard');
  if (refreshBoard) refreshBoard.addEventListener('click', () => loadBoard(S.boardEvent));
  const boardEventSel = $('#tournamentBoardEvent');
  if (boardEventSel) boardEventSel.addEventListener('change', () => loadBoard(boardEventSel.value));
  const deleteEventBtn = $('#deleteEventRecords');
  if (deleteEventBtn) deleteEventBtn.addEventListener('click', deleteEventRecords);
  // 赛事房列表 2 秒刷新（只在页面可见、房间列表在屏幕上时请求）：
  // 节点的准备 / 入座 / 开局变化会立即补报给 matchmaker，后台不再等 15 秒。
  setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    const rooms = $('#tournamentRooms');
    if (rooms && rooms.offsetParent !== null) loadRooms();
  }, 2000);
  // 赛事榜分数每回合才变，15 秒足够；正在展开个人 / 回合明细时不自动重绘。
  setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    const board = $('#tournamentBoard');
    const expanded = board && board.querySelector('[data-team-detail]:not([hidden]), [data-team-rounds]:not([hidden])');
    if (board && board.offsetParent !== null && !expanded) loadBoard();
  }, 15000);

  // 不自动加载：后台 tab 在登录后点开时再加载（避免登录前拿不到令牌）。
  window.loadTournament = load;
})();
