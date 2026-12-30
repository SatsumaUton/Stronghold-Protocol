// 赛事招募前端（matchmaker/public/recruit.html）。
//
// 只在赛事报名期间开放：服务端 /api/recruit/meta 返回 open；关闭时只显示提示页。
// 人数上限（当前成员 1 ~ teamSize-1）与示例文案完全跟随管理后台的赛事队伍人数，
// 页面可见 / 打开发帖弹窗时会重新读取 meta，后台调整人数后无需手动刷新。
// 所有用户文本用 esc() 转义后写入，避免 XSS；署名与权限全由服务端决定。
(function () {
  'use strict';

  var state = {
    meta: null,
    me: null,
    bonds: [],
    levels: [],
    bondName: {},
    coreBond: {},
    levelName: {},
    items: [],
    next: null,
    counts: { all: 0, team: 0, solo: 0 },
    selectedId: null,
    kind: '',
    bond: '',
    status: 'open',
    q: '',
    includeHidden: false,
    loading: false,
    myPost: null,
    deepLinkItem: null,
    deepLinkId: null,
    formKind: 'team',
    formMembers: [],
    formWantBonds: ['', '', ''],
    editingId: null,
  };

  var $ = function (id) { return document.getElementById(id); };
  var els = {
    who: $('who'), compose: $('compose'), subtitle: $('subtitle'),
    closed: $('closed'), closedTitle: $('closedTitle'), closedText: $('closedText'), closedSub: $('closedSub'),
    board: $('board'), eventBar: $('eventBar'), mineBar: $('mineBar'),
    tabs: $('tabs'), bondFilter: $('bondFilter'), statusFilter: $('statusFilter'), search: $('search'),
    adminHiddenWrap: $('adminHiddenWrap'), includeHidden: $('includeHidden'),
    shell: $('shell'), list: $('list'), more: $('more'), loadMore: $('loadMore'), detail: $('detail'),
    modal: $('modal'), modalTitle: $('modalTitle'), form: $('form'), postId: $('postId'),
    kindSeg: $('kindSeg'), teamNameField: $('teamNameField'), fTeamName: $('f-teamName'), cTeamName: $('c-teamName'),
    missingHint: $('missingHint'), members: $('members'), addMember: $('addMember'),
    fWantLevel: $('f-wantLevel'), wantBonds: $('wantBonds'),
    fNote: $('f-note'), cNote: $('c-note'), fContact: $('f-contact'), cContact: $('c-contact'),
    formErr: $('formErr'), submit: $('submit'),
    toast: $('toast'),
  };

  // ── 工具 ────────────────────────────────────────────────────────────────

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  }
  function fmtTime(ms) {
    if (!ms) return '';
    var d = new Date(ms), diff = Date.now() - ms;
    if (diff < 60e3) return '刚刚';
    if (diff < 3600e3) return Math.floor(diff / 60e3) + ' 分钟前';
    if (diff < 86400e3) return Math.floor(diff / 3600e3) + ' 小时前';
    if (diff < 7 * 86400e3) return Math.floor(diff / 86400e3) + ' 天前';
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  var toastTimer = null;
  function toast(msg, isErr) {
    els.toast.textContent = msg;
    els.toast.className = 'toast is-show' + (isErr ? ' is-err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.className = 'toast'; }, 3200);
  }
  function isAdmin() {
    return !!(state.me && state.me.role && (state.me.role === 'admin' || state.me.role === 'owner'));
  }
  function isMobile() {
    try { return window.matchMedia('(max-width: 860px)').matches; } catch (e) { return window.innerWidth <= 860; }
  }
  function levelName(id) { return state.levelName[id] || id || '未填'; }
  function bondName(id) { return state.bondName[id] || id; }
  function coreBond(id) { return !!state.coreBond[id]; }
  function bondsChips(ids, extraCls) {
    if (!Array.isArray(ids) || !ids.length) return '';
    return '<span class="rb-chips">' + ids.map(function (id) {
      return '<span class="chip' + (extraCls ? ' ' + extraCls : (coreBond(id) ? ' is-core' : '')) + '">' + esc(bondName(id)) + '</span>';
    }).join('') + '</span>';
  }
  function postTitle(it) {
    if (it.kind === 'team') return it.teamName || '未命名队伍';
    var m = (it.members || [])[0];
    return (m && m.name) || it.author || '个人求组';
  }
  function ratioText(it) {
    var cur = Array.isArray(it.members) ? it.members.length : 0;
    return cur + '=' + Math.max(0, Number(it.missing) || 0);
  }
  // 当前赛事的队伍人数 / 现有成员上限（全部以服务端 meta 为准）。
  function teamSize() {
    var n = state.meta ? Number(state.meta.teamSize) : 0;
    return n >= 2 ? n : 0;
  }
  function maxMembers() {
    if (!state.meta) return 0;
    var n = Number(state.meta.maxMembers);
    if (n > 0) return n;
    var size = teamSize();
    return size >= 2 ? size - 1 : 0;
  }
  // 按队伍人数生成「3=1 / 2=2 / 1=3」这类示例，2 人队为「1=1」，20 人队为「19=1 / 10=10 / 1=19」。
  function sizeExamples(size) {
    size = Number(size) || 0;
    if (size < 2) return '';
    var a = (size - 1) + '=1';
    var b = '1=' + (size - 1);
    var mid = Math.floor(size / 2) + '=' + Math.ceil(size / 2);
    var out = [a];
    if (mid !== a && mid !== b) out.push(mid);
    if (b !== a) out.push(b);
    return out.join(' / ');
  }
  function teamKindLabel(size) {
    size = Number(size) || 0;
    if (size < 2) return '队伍招人';
    if (size === 2) return '队伍招人（1=1）';
    if (size === 3) return '队伍招人（2=1 等）';
    return '队伍招人（' + (size - 1) + '=1 / ' + (size - 2) + '=2 等）';
  }
  function soloKindLabel(size) {
    size = Number(size) || 0;
    if (size < 2) return '个人求组';
    return '个人求组（1=' + (size - 1) + '）';
  }
  function closedCopy(m) {
    var ex = m ? sizeExamples(m.teamSize) : '';
    return '赛事招募只在赛事报名期间开放。开放后游戏大厅顶部会出现「赛事招募」入口，届时可以在这里发布招募帖'
      + (ex ? '（如 ' + ex + ' 等）' : '') + '。';
  }
  function syncDynamicCopy(m) {
    var ex = m ? sizeExamples(m.teamSize) : '';
    if (els.subtitle) {
      els.subtitle.textContent = '赛事报名期间在这里发布招募帖找队友：告诉其他玩家队伍现有人数、还缺几人、成员水平和常用盟约，'
        + (ex ? ex + ' 等都能快速凑齐。' : '快速凑齐队伍。');
    }
    if (!els.kindSeg) return;
    var btns = els.kindSeg.querySelectorAll('.seg__btn');
    for (var i = 0; i < btns.length; i++) {
      var k = btns[i].getAttribute('data-kind');
      if (k === 'team') btns[i].textContent = teamKindLabel(m && m.teamSize);
      else if (k === 'solo') btns[i].textContent = soloKindLabel(m && m.teamSize);
    }
  }
  function findItem(id) {
    for (var i = 0; i < state.items.length; i++) if (Number(state.items[i].id) === Number(id)) return state.items[i];
    if (state.myPost && Number(state.myPost.id) === Number(id)) return state.myPost;
    if (state.deepLinkItem && Number(state.deepLinkItem.id) === Number(id)) return state.deepLinkItem;
    return null;
  }
  function urlPostId() {
    try {
      var n = Number(new URLSearchParams(window.location.search || '').get('id'));
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    } catch (e) { return null; }
  }
  function replaceItem(fresh) {
    if (!fresh) return;
    var found = false;
    for (var i = 0; i < state.items.length; i++) {
      if (Number(state.items[i].id) === Number(fresh.id)) { state.items[i] = fresh; found = true; break; }
    }
    if (!found && state.selectedId != null && Number(fresh.id) === Number(state.selectedId)) state.deepLinkItem = fresh;
    if (state.myPost && Number(state.myPost.id) === Number(fresh.id)) state.myPost = fresh;
    if (state.deepLinkItem && Number(state.deepLinkItem.id) === Number(fresh.id)) state.deepLinkItem = fresh;
  }

  // ── 接口 ────────────────────────────────────────────────────────────────

  function api(path, opts) {
    opts = opts || {};
    var init = { method: opts.method || 'GET', credentials: 'same-origin', headers: {}, cache: 'no-store' };
    try {
      var sid = localStorage.getItem('mm.sid');
      if (sid) init.headers.authorization = 'Bearer ' + sid;
    } catch (e) { /* 隐私模式 */ }
    if (opts.body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    return fetch('/mm' + path, init).then(function (r) {
      if (r.status === 204) return { status: 204, data: null };
      return r.text().then(function (txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = null; }
        return { status: r.status, data: data };
      });
    });
  }

  function errText(r) {
    var d = (r && r.data) || {};
    var e = d.error || '';
    if (e === 'LOGIN_REQUIRED') return '请先登录账号再发布招募帖（请在游戏内登录后刷新本页）。';
    if (e === 'CLOSED') return '赛事招募当前未开放，仅在赛事报名期间可以发帖。';
    if (e === 'ALREADY_POSTED') return '你在本届赛事已经有一条有效的招募帖，可以在页面顶部「我的招募帖」里编辑。';
    if (e === 'RATE_LIMITED') return '操作太频繁，请稍后再试。';
    if (e === 'NO_SLOTS') return '当前赛事为 1 人赛，无需招募队友。';
    if (e === 'BOARD_FULL') return '招募帖数量已达上限，请稍后再试。';
    if (e === 'POST_FULL') return '该招募已招满，暂不接受新回复。';
    if (e === 'REPLIES_FULL') return '该招募帖的回复数量已达上限。';
    if (e === 'INVALID') {
      var f = d.field || '';
      var mm = /^members\[(\d+)\]\.(.+)$/.exec(f);
      if (mm) {
        var idx = Number(mm[1]) + 1;
        if (mm[2] === 'name') return '第 ' + idx + ' 位成员的代号需为 1–24 个字。';
        if (mm[2] === 'level') return '第 ' + idx + ' 位成员请选择水平。';
        if (mm[2] === 'bonds') return '第 ' + idx + ' 位成员的常用盟约无效（最多 3 个，且需在当前版本存在）。';
      }
      if (f === 'kind') return '请选择招募类型。';
      if (f === 'teamName') return '请填写队伍名称（1–30 个字）。';
      if (f === 'members') return '现有成员人数不符合要求：队伍招人需 1–（队伍人数−1）人，个人求组固定 1 人。';
      if (f === 'wantLevel') return '希望队友水平无效。';
      if (f === 'wantBonds') return '希望队友盟约无效（最多 3 个，且需在当前版本存在）。';
      if (f === 'note') return '补充说明最多 300 个字。';
      if (f === 'text') return '请填写回复内容（1–300 个字）。';
      if (f === 'contact') return '请填写联系方式（1–60 个字）。';
      if (f === 'status') return '状态无效。';
      return '填写内容不符合要求，请检查后重试。';
    }
    if (r && r.status === 401) return '请先登录账号再发布招募帖或回复。';
    if (r && r.status === 403) return '当前无法操作。';
    if (r && r.status === 404) return '该招募帖不存在或已下架。';
    return '操作失败，请稍后重试。';
  }

  // ── 登录状态 ────────────────────────────────────────────────────────────

  function loadMe() {
    return api('/api/auth/me').then(function (r) {
      state.me = (r.status === 200 && r.data && r.data.user) ? r.data.user : null;
      renderWho();
    }).catch(function () { state.me = null; renderWho(); });
  }
  function renderWho() {
    els.who.textContent = '';
    if (state.me) {
      els.who.appendChild(document.createTextNode('已登录：'));
      els.who.appendChild(el('b', null, state.me.name || state.me.displayName || '博士'));
      if (state.me.role && state.me.role !== 'player') {
        els.who.appendChild(el('span', 'role', state.me.role === 'owner' ? ' 服主' : ' 管理员'));
      }
    } else {
      els.who.appendChild(document.createTextNode('未登录（可以浏览，发布招募帖需登录）'));
    }
    els.adminHiddenWrap.hidden = !isAdmin();
    if (!isAdmin()) {
      state.includeHidden = false;
      if (els.includeHidden) els.includeHidden.checked = false;
    }
  }

  // ── 元信息 / 开放状态 ───────────────────────────────────────────────────

  function eventLine(m) {
    return [m.matchName, m.versionLabel, m.difficultyLabel, '队伍人数 ' + m.teamSize + ' 人'].filter(Boolean).join(' · ');
  }
  function showClosed(title, text, sub) {
    els.closedTitle.textContent = title || '赛事招募当前未开放';
    els.closedText.textContent = text || closedCopy(state.meta);
    els.closedSub.textContent = sub || '';
    els.closed.hidden = false;
    els.board.hidden = true;
    els.compose.hidden = true;
    closeModal();
  }
  function showBoard() {
    els.closed.hidden = true;
    els.board.hidden = false;
    els.compose.hidden = false;
  }
  function applyMeta(m, opts) {
    opts = opts || {};
    var prev = state.meta;
    if (!(Number(m.maxMembers) > 0)) {
      var sz = Number(m.teamSize);
      m.maxMembers = sz >= 2 ? Math.min(20, sz) - 1 : 0;
    }
    var structural = !prev
      || prev.eventKey !== m.eventKey
      || Number(prev.teamSize) !== Number(m.teamSize)
      || !!prev.open !== !!m.open
      || (prev.enabled !== m.enabled);
    state.meta = m;
    state.bonds = Array.isArray(m.bonds) ? m.bonds : [];
    state.levels = Array.isArray(m.levels) ? m.levels : [];
    state.bondName = {};
    state.coreBond = {};
    state.bonds.forEach(function (b) { state.bondName[b.id] = b.name; state.coreBond[b.id] = !!b.isCore; });
    state.levelName = {};
    state.levels.forEach(function (l) { state.levelName[l.id] = l.name; });
    buildFilterOptions();
    syncDynamicCopy(m);
    if (!m.open) {
      var why = m.enabled === false
        ? '赛事功能当前未启用，赛事招募暂不开放。'
        : closedCopy(m);
      showClosed('赛事招募当前未开放', why, eventLine(m));
      return { structural: structural, prev: prev };
    }
    if (!(Number(m.teamSize) >= 2)) {
      showClosed('当前赛事无需招募', '本届赛事队伍人数为 1 人，不需要招募队友。', eventLine(m));
      return { structural: structural, prev: prev };
    }
    showBoard();
    els.eventBar.innerHTML = '<b>' + esc(m.matchName) + '</b><span class="dot"></span><span>'
      + esc(m.versionLabel) + ' · ' + esc(m.difficultyLabel) + '</span><span class="dot"></span><span>队伍人数 '
      + esc(m.teamSize) + ' 人</span><span class="pill">报名期开放 · 招募中</span>';
    els.eventBar.hidden = false;
    updateComposeButton();
    if (structural || opts.force) {
      var eventChanged = !!(prev && prev.eventKey !== m.eventKey);
      if (eventChanged) {
        state.selectedId = null;
        state.myPost = null;
        state.deepLinkItem = null;
        state.deepLinkId = null;
        closeModal();
      }
      loadMine();
      loadList(true);
      if (state.deepLinkId != null) loadDeepLink();
    }
    return { structural: structural, prev: prev };
  }
  var deepLinkSeq = 0;
  function loadDeepLink() {
    var id = state.deepLinkId;
    if (id == null) return;
    var seq = ++deepLinkSeq;
    api('/api/recruit/posts/' + encodeURIComponent(id)).then(function (r) {
      if (seq !== deepLinkSeq) return;
      if (r.status === 200 && r.data && r.data.item) {
        state.deepLinkItem = r.data.item;
        state.selectedId = Number(r.data.item.id);
        renderList();
        renderDetail();
        if (isMobile()) els.shell.classList.add('detail-open');
      }
    }).catch(function () { /* 忽略，列表照常可用 */ });
  }
  function loadMeta(opts) {
    opts = opts || {};
    return api('/api/recruit/meta').then(function (r) {
      if (r.status !== 200 || !r.data || !r.data.ok) {
        if (!state.meta) showClosed('招募页面读取失败', '请稍后刷新页面重试。', '');
        return;
      }
      var out = applyMeta(r.data, opts);
      var prev = out.prev;
      if (prev && prev.open && r.data.open && Number(prev.teamSize) !== Number(r.data.teamSize) && !opts.quiet) {
        toast('本届赛事队伍人数已更新为 ' + r.data.teamSize + ' 人');
      }
    }).catch(function () {
      if (!state.meta) showClosed('招募页面读取失败', '网络异常，请稍后刷新重试。', '');
    });
  }

  function buildFilterOptions() {
    var opts = '<option value="">全部盟约</option>';
    state.bonds.forEach(function (b) {
      opts += '<option value="' + esc(b.id) + '">' + esc(b.name + (b.isCore ? '（核心）' : '')) + '</option>';
    });
    els.bondFilter.innerHTML = opts;
    els.bondFilter.value = state.bond || '';
    var lv = '<option value="">不限</option>';
    state.levels.forEach(function (l) {
      lv += '<option value="' + esc(l.id) + '">' + esc(l.name + (l.desc ? ' · ' + l.desc : '')) + '</option>';
    });
    var prevLevel = els.fWantLevel.value || '';
    els.fWantLevel.innerHTML = lv;
    if (prevLevel) els.fWantLevel.value = prevLevel;
  }
  function levelOptions(selected) {
    return state.levels.map(function (l) {
      return '<option value="' + esc(l.id) + '"' + (l.id === selected ? ' selected' : '') + '>' + esc(l.name) + '</option>';
    }).join('');
  }
  function bondOptions(selected) {
    var out = '<option value="">不选</option>';
    state.bonds.forEach(function (b) {
      out += '<option value="' + esc(b.id) + '"' + (b.id === selected ? ' selected' : '') + '>' + esc(b.name) + '</option>';
    });
    return out;
  }
  function updateComposeButton() {
    els.compose.textContent = state.myPost ? '编辑我的招募帖' : '发布招募帖';
  }

  // ── 我的招募帖 ──────────────────────────────────────────────────────────

  function loadMine() {
    if (!state.meta || !state.meta.open) return Promise.resolve();
    return api('/api/recruit/mine').then(function (r) {
      if (r.status === 200 && r.data) state.myPost = r.data.item || null;
      else state.myPost = null;
      renderMineBar();
      updateComposeButton();
    }).catch(function () { /* 忽略，列表仍可用 */ });
  }
  function renderMineBar() {
    if (!state.myPost) {
      els.mineBar.hidden = true;
      els.mineBar.innerHTML = '';
      return;
    }
    var it = state.myPost;
    els.mineBar.hidden = false;
    els.mineBar.innerHTML = '<span>我的招募帖：<b>' + esc(postTitle(it)) + '</b> <span class="rb-ratio" style="min-width:0;padding:1px 7px;font-size:12px">'
      + esc(ratioText(it)) + '</span> · ' + (it.status === 'full' ? '已招满' : '招募中') + '</span>'
      + '<span class="rb-mine__actions">'
      + '<button type="button" class="btn btn--ghost btn--sm" data-act="edit-post" data-id="' + esc(it.id) + '">编辑</button>'
      + (it.status === 'full'
        ? '<button type="button" class="btn btn--ghost btn--sm" data-act="toggle-full" data-id="' + esc(it.id) + '">重新开放</button>'
        : '<button type="button" class="btn btn--ghost btn--sm" data-act="toggle-full" data-id="' + esc(it.id) + '">标记已招满</button>')
      + '<button type="button" class="btn btn--danger btn--sm" data-act="delete-post" data-id="' + esc(it.id) + '">删除</button>'
      + '</span>';
  }

  // ── 列表 ────────────────────────────────────────────────────────────────

  var listSeq = 0;
  function buildListQuery(reset) {
    var qs = [];
    if (state.kind) qs.push('kind=' + encodeURIComponent(state.kind));
    if (state.status && state.status !== 'open') qs.push('status=' + encodeURIComponent(state.status));
    if (state.bond) qs.push('bond=' + encodeURIComponent(state.bond));
    if (state.q) qs.push('q=' + encodeURIComponent(state.q));
    if (isAdmin() && state.includeHidden) qs.push('includeHidden=1');
    if (!reset && state.next) qs.push('before=' + encodeURIComponent(state.next));
    qs.push('limit=20');
    return '/api/recruit/posts?' + qs.join('&');
  }

  function loadList(reset) {
    if (!state.meta || !state.meta.open) return;
    var seq = ++listSeq;
    state.loading = true;
    if (reset) {
      state.next = null;
      els.list.innerHTML = '<div class="state"><b>加载中…</b></div>';
      els.more.hidden = true;
    } else {
      els.loadMore.disabled = true;
    }
    api(buildListQuery(reset)).then(function (r) {
      if (seq !== listSeq) return;
      state.loading = false;
      els.loadMore.disabled = false;
      if (r.status === 403 && r.data && r.data.error === 'CLOSED') { loadMeta(); return; }
      if (r.status !== 200 || !r.data) {
        els.list.innerHTML = '';
        var box = el('div', 'state state--err');
        box.appendChild(el('b', null, r.status === 400 ? '筛选条件不合法' : '加载失败'));
        box.appendChild(el('span', null, '请稍后重试。'));
        els.list.appendChild(box);
        return;
      }
      var items = Array.isArray(r.data.items) ? r.data.items : [];
      state.items = reset ? items : state.items.concat(items);
      state.next = r.data.next != null ? r.data.next : null;
      state.counts = r.data.counts && typeof r.data.counts === 'object'
        ? { all: Number(r.data.counts.all) || 0, team: Number(r.data.counts.team) || 0, solo: Number(r.data.counts.solo) || 0 }
        : { all: state.items.length, team: 0, solo: 0 };
      if (state.selectedId != null && !state.items.some(function (x) { return Number(x.id) === Number(state.selectedId); })) {
        state.selectedId = null;
      }
      if (!isMobile() && state.selectedId == null && state.items.length) state.selectedId = state.items[0].id;
      renderTabs();
      renderList();
      renderDetail();
      els.more.hidden = !state.next;
    }).catch(function () {
      if (seq !== listSeq) return;
      state.loading = false;
      els.loadMore.disabled = false;
      els.list.innerHTML = '';
      var box = el('div', 'state state--err');
      box.appendChild(el('b', null, '加载失败'));
      box.appendChild(el('span', null, '网络异常，请稍后重试。'));
      els.list.appendChild(box);
    });
  }

  function renderTabs() {
    var btns = els.tabs.querySelectorAll('.tab');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      var k = b.getAttribute('data-kind') || '';
      b.setAttribute('aria-selected', k === state.kind ? 'true' : 'false');
      var n = b.querySelector('.n');
      if (n) n.textContent = String(state.counts[k === '' ? 'all' : k] || 0);
    }
  }

  function cardHtml(it) {
    var cur = Array.isArray(it.members) ? it.members.length : 0;
    var names = (it.members || []).map(function (m) { return m.name + '（' + levelName(m.level) + '）'; }).join('、');
    var allBonds = [];
    (it.members || []).forEach(function (m) {
      (m.bonds || []).forEach(function (b) { if (allBonds.indexOf(b) < 0) allBonds.push(b); });
    });
    var chips = bondsChips(allBonds.slice(0, 5));
    if (allBonds.length > 5) chips += '<span class="chip">+' + (allBonds.length - 5) + '</span>';
    var flags = '';
    if (it.mine) flags += '<span class="rb-flag rb-flag--mine">我的</span>';
    if (it.status === 'full') flags += '<span class="rb-flag rb-flag--full">已招满</span>';
    if (Number(it.replyCount) > 0) flags += '<span class="rb-flag rb-flag--reply">回复 ' + Number(it.replyCount) + '</span>';
    if (it.hidden) flags += '<span class="rb-flag rb-flag--hidden">已隐藏</span>';
    return '<button type="button" class="rb-card' + (Number(it.id) === Number(state.selectedId) ? ' is-on' : '')
      + (it.hidden ? ' is-hidden' : '') + '" data-act="select-post" data-id="' + esc(it.id) + '">'
      + '<div class="rb-card__top"><span class="rb-ratio' + (Number(it.missing) <= 0 ? ' is-full' : '') + '">'
      + esc(ratioText(it)) + '</span><span class="rb-kind' + (it.kind === 'solo' ? ' is-solo' : '') + '">'
      + (it.kind === 'solo' ? '个人求组' : '队伍招人') + '</span>' + flags + '</div>'
      + '<div class="rb-card__title"><b>' + esc(postTitle(it)) + '</b><span>' + esc(fmtTime(it.updatedAt || it.createdAt)) + '</span></div>'
      + (it.kind === 'team' ? '<div class="rb-card__members">' + esc(names || '还没有填写成员') + '</div>' : '')
      + '<div class="rb-card__meta">'
      + (it.wantLevel ? '<span>期望：' + esc(levelName(it.wantLevel)) + '</span>' : '')
      + (chips || '')
      + '</div></button>';
  }

  function renderList() {
    if (!state.items.length) {
      els.list.innerHTML = '<div class="state"><b>暂时没有符合条件的招募帖</b><span>可以调整筛选条件，或点右上角「发布招募帖」发一条。</span></div>';
      return;
    }
    els.list.innerHTML = state.items.map(cardHtml).join('');
  }

  // ── 详情 ────────────────────────────────────────────────────────────────

  function renderDetail() {
    var it = state.selectedId != null ? findItem(state.selectedId) : null;
    if (!it) {
      els.detail.innerHTML = '<div class="state"><b>选择左侧一条招募帖</b><span>这里会显示完整成员、常用盟约与联系方式。</span></div>';
      return;
    }
    var members = Array.isArray(it.members) ? it.members : [];
    var cur = members.length;
    var missing = Math.max(0, Number(it.missing) || 0);
    var html = '<button type="button" class="btn btn--ghost btn--sm rb-back" data-act="back-list">← 返回列表</button>';
    html += '<div class="rb-detail__head"><div class="rb-detail__title"><h2>' + esc(postTitle(it)) + '</h2>'
      + '<div class="sub">' + (it.kind === 'team' ? esc(it.teamName || '') + ' · ' : '') + '发布者 ' + esc(it.author || '未知')
      + ' · 更新 ' + esc(fmtTime(it.updatedAt || it.createdAt)) + '</div></div>'
      + '<div class="rb-detail__badges"><span class="rb-ratio' + (missing <= 0 ? ' is-full' : '') + '">' + esc(ratioText(it)) + '</span>'
      + '<span class="rb-kind' + (it.kind === 'solo' ? ' is-solo' : '') + '">' + (it.kind === 'solo' ? '个人求组' : '队伍招人') + '</span>'
      + (it.status === 'full' ? '<span class="rb-flag rb-flag--full">已招满</span>' : '')
      + (it.mine ? '<span class="rb-flag rb-flag--mine">我的招募帖</span>' : '')
      + (it.hidden ? '<span class="rb-flag rb-flag--hidden">管理员已隐藏</span>' : '')
      + '</div></div>';

    html += '<div class="rb-section"><h3>现有成员（' + cur + ' / ' + (cur + missing) + ' 人，还缺 ' + missing + ' 人）</h3>';
    if (!members.length) html += '<div class="state"><span>还没有填写成员。</span></div>';
    members.forEach(function (m) {
      html += '<div class="member-detail"><span class="member-detail__name">' + esc(m.name) + '</span>'
        + '<span class="lv lv--' + esc(m.level) + '">' + esc(levelName(m.level)) + '</span>'
        + (m.bonds && m.bonds.length ? bondsChips(m.bonds) : '<span class="chip">未填常用盟约</span>')
        + '</div>';
    });
    html += '</div>';

    html += '<div class="rb-section"><h3>招募要求</h3><div class="rb-need">'
      + '<span>还缺 <b>' + missing + '</b> 人（' + esc(ratioText(it)) + '）</span>'
      + '<span>希望水平：<b>' + (it.wantLevel ? esc(levelName(it.wantLevel)) : '不限') + '</b></span>'
      + '<span>希望盟约：' + (it.wantBonds && it.wantBonds.length ? bondsChips(it.wantBonds, 'is-want') : '<b>不限</b>') + '</span>'
      + '</div></div>';

    if (it.note) html += '<div class="rb-section"><h3>补充说明</h3><p class="rb-note">' + esc(it.note) + '</p></div>';

    html += '<div class="rb-section"><h3>联系方式</h3><div class="rb-contact">'
      + '<span class="rb-contact__v">' + esc(it.contact || '（未填写）') + '</span>'
      + '<button type="button" class="btn btn--sm" data-act="copy-contact" data-id="' + esc(it.id) + '">复制联系方式</button>'
      + '</div></div>';

    var acts = [];
    if (it.mine && !it.hidden) {
      acts.push('<button type="button" class="btn btn--primary btn--sm" data-act="edit-post" data-id="' + esc(it.id) + '">编辑招募帖</button>');
      if (it.status === 'full') acts.push('<button type="button" class="btn btn--ghost btn--sm" data-act="toggle-full" data-id="' + esc(it.id) + '">重新开放</button>');
      else acts.push('<button type="button" class="btn btn--ghost btn--sm" data-act="toggle-full" data-id="' + esc(it.id) + '">标记已招满</button>');
      acts.push('<button type="button" class="btn btn--danger btn--sm" data-act="delete-post" data-id="' + esc(it.id) + '">删除招募帖</button>');
    }
    if (isAdmin()) {
      acts.push('<button type="button" class="btn btn--ghost btn--sm" data-act="admin-hide" data-id="' + esc(it.id) + '">' + (it.hidden ? '恢复显示' : '隐藏帖子') + '</button>');
      if (!it.mine) acts.push('<button type="button" class="btn btn--danger btn--sm" data-act="delete-post" data-id="' + esc(it.id) + '">管理员删除</button>');
    }
    if (acts.length) html += '<div class="rb-actions">' + acts.join('') + '</div>';

    // ── 回复区（回复公开显示；给发布者发邮件通知）──────────────────────────
    var replies = Array.isArray(it.replies) ? it.replies : [];
    html += '<div class="rb-section rb-replies"><h3>回复（' + replies.length + '）</h3>';
    if (!replies.length) {
      html += '<div class="rb-reply-empty">还没有回复。'
        + (it.status === 'open' && !it.hidden ? '登录后可以回复这条招募帖，发布者会收到邮件通知。' : '') + '</div>';
    } else {
      replies.forEach(function (r) {
        html += '<div class="rb-reply"><div class="rb-reply__head"><b>' + esc(r.author || '玩家') + '</b>'
          + (r.mine ? '<span class="rb-flag rb-flag--mine">我</span>' : '')
          + '<span class="rb-reply__time">' + esc(fmtTime(r.createdAt)) + '</span></div>'
          + '<div class="rb-reply__text">' + esc(r.text) + '</div>'
          + '<div class="rb-reply__contact"><span>联系方式：<b>' + esc(r.contact || '（未填写）') + '</b></span>'
          + (r.contact ? '<button type="button" class="btn btn--ghost btn--sm" data-act="copy-reply-contact" data-id="' + esc(it.id) + '" data-rid="' + esc(r.id) + '">复制</button>' : '')
          + '</div></div>';
      });
    }
    if (it.hidden) {
      html += '<div class="rb-reply-hint">该帖子已被管理员隐藏，无法回复。</div>';
    } else if (it.status === 'full') {
      html += '<div class="rb-reply-hint">该队伍已招满，暂不接受新回复。</div>';
    } else if (!state.me) {
      html += '<div class="rb-reply-hint">登录账号后可以回复这条招募帖，发布者会收到邮件通知。</div>';
    } else {
      html += '<div class="rb-reply-form">'
        + '<label for="replyText">回复内容<span class="req">*</span></label>'
        + '<textarea id="replyText" maxlength="300" placeholder="例如：可以打 1 号位，主玩维多利亚 / 谢拉格，1 月 1 日晚上有空…"></textarea>'
        + '<div class="counter" id="c-replyText">0 / 300</div>'
        + '<label for="replyContact">你的联系方式<span class="req">*</span></label>'
        + '<input id="replyContact" type="text" maxlength="60" autocomplete="off" placeholder="QQ 号 / 群内昵称">'
        + '<div class="rb-reply-foot"><span class="rb-reply-tip">'
        + (it.mine ? '这是你自己的招募帖，回复会直接显示在下方。' : '提交后会发送邮件通知发布者；回复内容与联系方式会公开展示。')
        + '</span><button type="button" class="btn btn--primary btn--sm" data-act="send-reply" data-id="' + esc(it.id) + '">发送回复</button></div>'
        + '<div class="modal__err" id="replyErr"></div>'
        + '</div>';
    }
    html += '</div>';

    els.detail.innerHTML = html;
  }

  function selectPost(id) {
    state.selectedId = Number(id);
    renderList();
    renderDetail();
    if (isMobile()) {
      els.shell.classList.add('detail-open');
      try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { window.scrollTo(0, 0); }
    }
    try { els.detail.scrollTop = 0; } catch (e) { /* ignore */ }
  }

  function toggleFull(id) {
    var it = findItem(id);
    if (!it) return;
    var target = it.status === 'full' ? 'open' : 'full';
    api('/api/recruit/posts/' + encodeURIComponent(id), { method: 'POST', body: { status: target } })
      .then(function (r) {
        if (r.status !== 200 || !r.data || !r.data.item) { toast(errText(r), true); return; }
        toast(target === 'full' ? '已标记为招满' : '已重新开放招募');
        loadMine();
        loadList(true);
      }).catch(function () { toast('操作失败，请稍后重试', true); });
  }

  function deletePost(id) {
    if (!window.confirm('确定删除这条招募帖吗？删除后无法恢复。')) return;
    api('/api/recruit/posts/' + encodeURIComponent(id), { method: 'DELETE' })
      .then(function (r) {
        if (r.status === 200 && r.data && r.data.ok) {
          toast('已删除招募帖');
          if (Number(state.selectedId) === Number(id)) state.selectedId = null;
          loadMine();
          loadList(true);
        } else {
          toast(errText(r), true);
        }
      }).catch(function () { toast('操作失败，请稍后重试', true); });
  }

  function adminHide(id) {
    var it = findItem(id);
    if (!it) return;
    var target = !it.hidden;
    api('/api/recruit/posts/' + encodeURIComponent(id) + '/admin', { method: 'POST', body: { hidden: target } })
      .then(function (r) {
        if (r.status !== 200 || !r.data || !r.data.item) { toast(errText(r), true); return; }
        toast(target ? '已隐藏该帖子' : '已恢复显示该帖子');
        loadMine();
        loadList(true);
      }).catch(function () { toast('操作失败，请稍后重试', true); });
  }

  function copyText(text) {
    return new Promise(function (resolve, reject) {
      function fallback() {
        try {
          var ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          var ok = document.execCommand('copy');
          ta.remove();
          if (ok) resolve(); else reject(new Error('copy failed'));
        } catch (e) { reject(e); }
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(resolve, fallback);
      } else {
        fallback();
      }
    });
  }
  function copyContact(id) {
    var it = findItem(id);
    if (!it || !it.contact) { toast('没有可复制的联系方式', true); return; }
    copyText(it.contact).then(function () { toast('已复制联系方式'); }, function () { toast('复制失败，请手动选择文本复制', true); });
  }
  function copyReplyContact(id, rid) {
    var it = findItem(id);
    var arr = it && Array.isArray(it.replies) ? it.replies : [];
    for (var i = 0; i < arr.length; i++) {
      if (Number(arr[i].id) === Number(rid)) {
        var text = arr[i].contact || '';
        if (!text) { toast('没有可复制的联系方式', true); return; }
        copyText(text).then(function () { toast('已复制联系方式'); }, function () { toast('复制失败，请手动选择文本复制', true); });
        return;
      }
    }
  }
  function sendReply(id) {
    var it = findItem(id);
    if (!it) return;
    var ta = document.getElementById('replyText');
    var ct = document.getElementById('replyContact');
    var errEl = document.getElementById('replyErr');
    var btn = els.detail.querySelector('[data-act="send-reply"]');
    var text = ta ? String(ta.value || '').trim() : '';
    var contact = ct ? String(ct.value || '').trim() : '';
    if (!text) {
      if (errEl) errEl.textContent = '请填写回复内容。';
      if (ta) { try { ta.focus(); } catch (e) { /* ignore */ } }
      return;
    }
    if (!contact) {
      if (errEl) errEl.textContent = '请填写你的联系方式（QQ 号 / 群内昵称）。';
      if (ct) { try { ct.focus(); } catch (e) { /* ignore */ } }
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = '发送中…'; }
    if (errEl) errEl.textContent = '';
    api('/api/recruit/posts/' + encodeURIComponent(id) + '/replies', { method: 'POST', body: { text: text, contact: contact } })
      .then(function (r) {
        if (r.status === 201 && r.data && r.data.item) {
          replaceItem(r.data.item);
          toast(it.mine ? '回复已发布' : '回复已发送，发布者会收到邮件通知');
          renderList();
          renderDetail();
          return;
        }
        if (r.status === 403 && r.data && r.data.error === 'CLOSED') { loadMeta(); return; }
        var msg = errText(r);
        if (errEl) errEl.textContent = msg; else toast(msg, true);
        if (btn) { btn.disabled = false; btn.textContent = '发送回复'; }
      }).catch(function () {
        if (errEl) errEl.textContent = '网络异常，请稍后重试。';
        if (btn) { btn.disabled = false; btn.textContent = '发送回复'; }
      });
  }

  // ── 发布 / 编辑弹窗 ─────────────────────────────────────────────────────

  function renderWantBonds() {
    els.wantBonds.innerHTML = [0, 1, 2].map(function (i) {
      return '<select data-wb="' + i + '" aria-label="期望盟约 ' + (i + 1) + '">' + bondOptions(state.formWantBonds[i] || '') + '</select>';
    }).join('');
  }
  function syncWantBondsFromDom() {
    var sels = els.wantBonds.querySelectorAll('select');
    for (var i = 0; i < sels.length; i++) state.formWantBonds[i] = sels[i].value;
  }

  function renderMembers() {
    var solo = state.formKind === 'solo';
    els.members.innerHTML = state.formMembers.map(function (m, i) {
      return '<div class="m-row" data-idx="' + i + '">'
        + '<div class="m-row__top"><b>' + (solo ? '我的信息' : '队员 ' + (i + 1)) + '</b>'
        + (solo ? '' : '<button type="button" class="m-remove" data-act="remove-member" data-idx="' + i + '">移除</button>')
        + '</div>'
        + '<div class="m-row__grid">'
        + '<label><span>游戏代号 *</span><input type="text" class="m-name" maxlength="24" value="' + esc(m.name || '') + '" placeholder="游戏内代号 / 昵称"></label>'
        + '<label><span>水平</span><select class="m-level">' + levelOptions(m.level || 'normal') + '</select></label>'
        + [0, 1, 2].map(function (k) {
          return '<label><span>盟约' + (k + 1) + (k === 0 ? '（主玩）' : '') + '</span>'
            + '<select class="m-bond" data-k="' + k + '">' + bondOptions((m.bonds || [])[k] || '') + '</select></label>';
        }).join('')
        + '</div></div>';
    }).join('');
    els.addMember.hidden = solo || state.formMembers.length >= maxMembers();
    updateMissingHint();
  }

  function syncMembersFromDom() {
    var rows = els.members.querySelectorAll('.m-row');
    if (!rows.length) return;
    var arr = [];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var nameEl = row.querySelector('.m-name');
      var lvEl = row.querySelector('.m-level');
      var bonds = ['', '', ''];
      var sels = row.querySelectorAll('.m-bond');
      for (var j = 0; j < sels.length; j++) {
        var k = Number(sels[j].getAttribute('data-k'));
        if (k >= 0 && k < 3) bonds[k] = sels[j].value;
      }
      arr.push({ name: nameEl ? nameEl.value : '', level: lvEl ? lvEl.value : 'normal', bonds: bonds });
    }
    state.formMembers = arr;
  }

  function updateMissingHint() {
    if (!state.meta) return;
    var size = teamSize();
    if (!size) { els.missingHint.textContent = ''; return; }
    var n = state.formMembers.length;
    var missing = size - n;
    var text;
    if (state.formKind === 'solo') {
      text = '个人求组 1=' + Math.max(0, size - 1) + '（还缺 ' + Math.max(0, size - 1) + ' 人）';
    } else if (missing <= 0) {
      text = '现有人数已达队伍人数上限 ' + size + ' 人，请移除一名成员';
    } else {
      text = '已有 ' + n + ' 人 / 共 ' + size + ' 人 → 还缺 ' + missing + ' 人（' + n + '=' + missing + '）';
    }
    els.missingHint.textContent = text;
    els.missingHint.classList.toggle('is-bad', missing <= 0);
  }

  function setFormKind(kind) {
    state.formKind = kind === 'solo' ? 'solo' : 'team';
    var btns = els.kindSeg.querySelectorAll('.seg__btn');
    for (var i = 0; i < btns.length; i++) {
      btns[i].setAttribute('aria-pressed', btns[i].getAttribute('data-kind') === state.formKind ? 'true' : 'false');
    }
    els.teamNameField.hidden = state.formKind === 'solo';
    if (state.formKind === 'solo' && state.formMembers.length > 1) state.formMembers = state.formMembers.slice(0, 1);
    if (!state.formMembers.length) state.formMembers = [{ name: '', level: 'normal', bonds: ['', '', ''] }];
    renderMembers();
  }

  function updateCounters() {
    if (els.cTeamName) els.cTeamName.textContent = String([...els.fTeamName.value].length) + ' / 30';
    if (els.cNote) els.cNote.textContent = String([...els.fNote.value].length) + ' / 300';
    if (els.cContact) els.cContact.textContent = String([...els.fContact.value].length) + ' / 60';
  }

  function openCompose(item) {
    if (!state.meta || !state.meta.open) { toast('赛事招募当前未开放', true); return; }
    if (!state.me) { toast('发布招募帖需要先登录账号（请在游戏内登录后刷新本页）', true); return; }
    if (!(Number(state.meta.teamSize) >= 2)) { toast('当前赛事为 1 人赛，无需招募队友', true); return; }
    if (item && item.hidden) { toast('该帖子已被管理员隐藏，无法编辑', true); return; }
    state.editingId = item ? Number(item.id) : null;
    els.postId.value = item ? String(item.id) : '';
    els.modalTitle.textContent = item ? '编辑招募帖' : '发布招募帖';
    els.submit.textContent = item ? '保存修改' : '发布招募帖';
    els.formErr.textContent = '';
    els.fTeamName.value = item ? (item.teamName || '') : '';
    if (item && Array.isArray(item.members) && item.members.length) {
      state.formMembers = item.members.map(function (m) {
        return { name: m.name || '', level: m.level || 'normal', bonds: [m.bonds[0] || '', m.bonds[1] || '', m.bonds[2] || ''] };
      });
    } else {
      var nick = state.me.nickname || (state.me.name || '').replace(/#\d+$/, '') || '';
      state.formMembers = [{ name: nick, level: 'normal', bonds: ['', '', ''] }];
    }
    state.formWantBonds = item && Array.isArray(item.wantBonds)
      ? [item.wantBonds[0] || '', item.wantBonds[1] || '', item.wantBonds[2] || '']
      : ['', '', ''];
    els.fWantLevel.value = item ? (item.wantLevel || '') : '';
    els.fNote.value = item ? (item.note || '') : '';
    els.fContact.value = item ? (item.contact || '') : '';
    renderWantBonds();
    setFormKind(item && item.kind === 'solo' ? 'solo' : 'team');
    updateCounters();
    els.modal.classList.add('is-open');
    document.body.classList.add('modal-open');
    setTimeout(function () { try { els.fTeamName.focus(); } catch (e) { /* ignore */ } }, 30);
  }

  // 打开发帖弹窗前先同步一次后台 meta：管理后台刚调整过队伍人数时，人数上限与示例文案立即跟上。
  function openComposeFlow(item) {
    loadMeta({ quiet: true }).then(function () {
      if (!state.meta || !state.meta.open) return;
      var fresh = null;
      if (item && item.id != null) fresh = findItem(item.id) || state.myPost || item;
      openCompose(fresh);
    });
  }

  function closeModal() {
    if (!els.modal) return;
    els.modal.classList.remove('is-open');
    document.body.classList.remove('modal-open');
    state.editingId = null;
    if (els.formErr) els.formErr.textContent = '';
    if (els.submit) els.submit.disabled = false;
  }

  function ensureVisibleAfterSave(item) {
    if (!item) return;
    if (state.kind && item.kind !== state.kind) state.kind = '';
    if (state.status === 'open' && item.status === 'full') state.status = 'all';
    if (state.q || state.bond) { state.q = ''; state.bond = ''; els.search.value = ''; els.bondFilter.value = ''; }
    els.statusFilter.value = state.status;
    state.selectedId = Number(item.id);
  }

  function onSubmit(e) {
    e.preventDefault();
    if (!state.meta || !state.meta.open) { els.formErr.textContent = '赛事招募当前未开放。'; return; }
    syncMembersFromDom();
    syncWantBondsFromDom();
    var members = state.formMembers.map(function (m) {
      var bonds = [];
      (m.bonds || []).forEach(function (b) { if (b && bonds.indexOf(b) < 0) bonds.push(b); });
      return { name: String(m.name || '').trim(), level: m.level, bonds: bonds };
    });
    var wantBonds = [];
    state.formWantBonds.forEach(function (b) { if (b && wantBonds.indexOf(b) < 0) wantBonds.push(b); });
    var payload = {
      kind: state.formKind,
      teamName: state.formKind === 'team' ? String(els.fTeamName.value || '').trim() : '',
      members: members,
      wantLevel: els.fWantLevel.value || '',
      wantBonds: wantBonds,
      note: String(els.fNote.value || ''),
      contact: String(els.fContact.value || '').trim(),
    };
    var isEdit = state.editingId != null;
    els.formErr.textContent = '';
    els.submit.disabled = true;
    els.submit.textContent = isEdit ? '保存中…' : '发布中…';
    var req = isEdit
      ? api('/api/recruit/posts/' + encodeURIComponent(state.editingId), { method: 'POST', body: payload })
      : api('/api/recruit/posts', { method: 'POST', body: payload });
    req.then(function (r) {
      els.submit.disabled = false;
      els.submit.textContent = isEdit ? '保存修改' : '发布招募帖';
      if ((r.status === 201 || r.status === 200) && r.data && r.data.item) {
        toast(isEdit ? '已保存修改' : '招募帖已发布');
        ensureVisibleAfterSave(r.data.item);
        closeModal();
        loadMine();
        loadList(true);
      } else if (r.status === 409 && r.data && r.data.error === 'ALREADY_POSTED') {
        els.formErr.textContent = errText(r);
        loadMine();
      } else {
        els.formErr.textContent = errText(r);
      }
    }).catch(function () {
      els.submit.disabled = false;
      els.submit.textContent = isEdit ? '保存修改' : '发布招募帖';
      els.formErr.textContent = '网络异常，请稍后重试。';
    });
  }

  // ── 事件绑定 ────────────────────────────────────────────────────────────

  function init() {
    // 筛选
    els.tabs.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.tab') : null;
      if (!b) return;
      state.kind = b.getAttribute('data-kind') || '';
      renderTabs();
      loadList(true);
    });
    els.bondFilter.addEventListener('change', function () {
      state.bond = els.bondFilter.value || '';
      loadList(true);
    });
    els.statusFilter.addEventListener('change', function () {
      state.status = els.statusFilter.value || 'open';
      loadList(true);
    });
    var searchTimer = null;
    els.search.addEventListener('input', function () {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        state.q = String(els.search.value || '').trim();
        loadList(true);
      }, 260);
    });
    els.includeHidden.addEventListener('change', function () {
      state.includeHidden = !!els.includeHidden.checked;
      loadList(true);
    });
    els.loadMore.addEventListener('click', function () { loadList(false); });
    els.compose.addEventListener('click', function () {
      openComposeFlow(state.myPost);
    });

    // 弹窗表单
    els.form.addEventListener('submit', onSubmit);
    els.kindSeg.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.seg__btn') : null;
      if (!b) return;
      syncMembersFromDom();
      setFormKind(b.getAttribute('data-kind'));
    });
    els.members.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.m-remove') : null;
      if (!b) return;
      syncMembersFromDom();
      var idx = Number(b.getAttribute('data-idx'));
      if (!Number.isInteger(idx) || idx < 0 || idx >= state.formMembers.length) return;
      if (state.formMembers.length <= 1) return;
      state.formMembers.splice(idx, 1);
      renderMembers();
    });
    els.addMember.addEventListener('click', function () {
      if (!state.meta) return;
      syncMembersFromDom();
      var max = maxMembers();
      if (max <= 0 || state.formMembers.length >= max) return;
      state.formMembers.push({ name: '', level: 'normal', bonds: ['', '', ''] });
      renderMembers();
      var inputs = els.members.querySelectorAll('.m-name');
      if (inputs.length) { try { inputs[inputs.length - 1].focus(); } catch (e) { /* ignore */ } }
    });
    els.fTeamName.addEventListener('input', updateCounters);
    els.fNote.addEventListener('input', updateCounters);
    els.fContact.addEventListener('input', updateCounters);
    els.fWantLevel.addEventListener('change', function () { /* select value 直接读取 */ });

    // 详情 / 卡片操作（统一委托）
    document.addEventListener('click', function (e) {
      var close = e.target.closest ? e.target.closest('[data-close]') : null;
      if (close) { closeModal(); return; }
      var t = e.target.closest ? e.target.closest('[data-act]') : null;
      if (!t) return;
      var act = t.getAttribute('data-act');
      var id = t.getAttribute('data-id');
      if (act === 'select-post') selectPost(Number(id));
      else if (act === 'back-list') els.shell.classList.remove('detail-open');
      else if (act === 'copy-contact') copyContact(Number(id));
      else if (act === 'copy-reply-contact') copyReplyContact(Number(id), Number(t.getAttribute('data-rid')));
      else if (act === 'send-reply') sendReply(Number(id));
      else if (act === 'edit-post') {
        var it = findItem(Number(id));
        if (it) openComposeFlow(it);
      } else if (act === 'toggle-full') toggleFull(Number(id));
      else if (act === 'delete-post') deletePost(Number(id));
      else if (act === 'admin-hide') adminHide(Number(id));
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && els.modal.classList.contains('is-open')) closeModal();
    });

    els.detail.addEventListener('input', function (e) {
      if (e.target && e.target.id === 'replyText') {
        var c = document.getElementById('c-replyText');
        if (c) c.textContent = String([...e.target.value].length) + ' / 300';
      }
    });

    // 页面重新可见 / 定时同步后台 meta：管理后台调整队伍人数或开关招募后，无需手动刷新。
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && state.meta) loadMeta();
    });
    setInterval(function () {
      if (!document.hidden && state.meta) loadMeta();
    }, 60000);

    state.deepLinkId = urlPostId();
    loadMe();
    loadMeta();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
