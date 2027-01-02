// 标题页：邮箱登录 / 注册（图形验证码） / 游客访问
(function () {
  if (window.__mmAccountTitle) return;
  window.__mmAccountTitle = true;

  const state = { user: null, guest: false, busy: false, mode: 'login', cooldown: 0, timer: null, captchaId: '', authReady: false };

  // 博士代号的规则：必须与服务端 matchmaker/account.cjs 的 /api/auth/set-name 完全一致。
  // 按**显示宽度**计算：一个汉字记 2、一个英文/数字记 1，上限 16 个宽度单位，
  // 也就是 8 个汉字 或 16 个英文/数字（或任意混合，如 4 汉字 + 8 英文）。
  // 以前前端只查 1~8 字、服务端只收 1~7 字，8 个字符的代号（ZcElytra）会被拒，
  // 而玩家只看到「代号保存失败，请稍后重试」，完全不知道原因。
  const NICK_W_MAX = 16;
  const NICK_RE = /^[\p{L}\p{N}_\-·]+$/u;
  const NICK_RULE = '代号最多 8 个汉字或 16 个英文字母/数字（可混合），只能使用中英文、数字、下划线、短横线和间隔号「·」';
  /** 显示宽度：全角/宽字符记 2，其余记 1（与服务端 nickWidth 同一套范围） */
  function nickWidth(str) {
    let w = 0;
    for (const ch of String(str || '')) {
      const cp = ch.codePointAt(0);
      w += (cp >= 0x1100 && (
        cp <= 0x115f ||
        cp === 0x2329 || cp === 0x232a ||
        (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
        (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe30 && cp <= 0xfe6f) ||
        (cp >= 0xff00 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        (cp >= 0x20000 && cp <= 0x3fffd)
      )) ? 2 : 1;
    }
    return w;
  }
  /** @returns {string|null} 一句可以直接给玩家看的原因；合规时返回 null */
  function nickProblem(v) {
    const s = String(v || '').trim();
    if (!s) return '请输入博士代号';
    if (!NICK_RE.test(s)) return NICK_RULE;
    const w = nickWidth(s);
    if (w > NICK_W_MAX) return `代号太长：最多 8 个汉字或 16 个英文字母/数字，当前相当于 ${Math.ceil(w / 2)} 个汉字宽`;
    return null;
  }

  const api = async (path, opts) => {
    const o = { credentials: 'same-origin', cache: 'no-store', ...(opts || {}) };
    try {
      const sid = localStorage.getItem('mm.sid');
      if (sid) o.headers = { ...(o.headers || {}), authorization: 'Bearer ' + sid };
    } catch { /* 隐私模式 */ }
    const r = await fetch('/mm' + path, o);
    let j = null;
    try { j = await r.json(); } catch { j = null; }
    return { status: r.status, body: j };
  };

  function titleScreen() {
    const el = document.querySelector('.title-screen');
    return el && el.offsetParent ? el : null;
  }
  function findCallsign() {
    const scr = titleScreen();
    if (!scr) return null;
    return scr.querySelector('input.field__input')
      || [...scr.querySelectorAll('input')].find((i) => /代号|CALLSIGN/i.test(i.placeholder || ''))
      || null;
  }

  const inputStyle = 'background:#0a1114;border:1px solid #27393b;color:#dfe;border-radius:6px;padding:6px 10px;font-size:12px;width:100%;box-sizing:border-box';
  const btnStyle = 'flex:1;background:#1b2a2e;border:1px solid #2f4a4f;color:#7ff0cf;border-radius:6px;padding:6px 0;font-size:12px';

  // ---------------------------------------------------------------- 称号仓库（2027-01-02）
  // 后台授予的称号进入账号仓库；玩家在这里自己选择佩戴 / 卸下，或选择最多 5 个称号开启随机轮换。
  // 佩戴结果由服务端写回账号，并随接口返回新的 userToken（房间座位卡 / 观战席靠令牌里的称号显示）。
  const TITLE_TONE_COLOR = { echo: '#c9b4ff', gold: '#ffd899', mint: '#7ff0cf', blue: '#9fc8ff' };
  const TITLE_ROTATE_INTERVAL_MS = 10 * 60 * 1000; // 自动随机轮换间隔（刷新页面 / 点按钮时也会换）
  const twEsc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let twData = { equipped: null, titles: [], rotation: [], rotationMax: 5 };
  let twSelected = new Set();
  let twMsg = '';
  let twMsgTone = 'ok';
  function setTwMsg(text, tone) { twMsg = text || ''; twMsgTone = tone || 'ok'; }
  function applyTitleAuth(body) {
    if (body && body.userToken) window.__SP_ACCOUNT_TOKEN = body.userToken;
    if (body && body.user) state.user = { ...state.user, ...body.user };
    else if (body) state.user = { ...state.user, title: body.equipped || null };
    // 让游戏侧重新握手：服务端 session.title 随新令牌更新，房间座位卡 / 观战席显示新称号
    try { window.dispatchEvent(new Event('sp-account-token')); } catch { /* ignore */ }
  }
  function ensureTitleWarehouse() {
    let mask = document.getElementById('mm-tw-mask');
    if (mask) return mask;
    mask = document.createElement('div');
    mask.id = 'mm-tw-mask';
    mask.style.cssText = 'position:fixed;inset:0;z-index:100000;display:none;align-items:center;justify-content:center;padding:16px;background:rgba(4,10,11,.74);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px)';
    mask.innerHTML = '<div role="dialog" aria-modal="true" aria-label="称号仓库" style="width:min(460px,100%);max-height:86vh;display:flex;flex-direction:column;background:#0d181b;border:1px solid #2f4a4f;border-radius:12px;box-shadow:0 18px 50px rgba(0,0,0,.55);color:#e6f5f2;font-size:13px;overflow:hidden">'
      + '<div style="display:flex;align-items:center;gap:10px;padding:14px 16px 10px;border-bottom:1px solid #1c2c2f">'
      + '<b style="font-size:15px;letter-spacing:1px">称号仓库</b><span style="flex:1"></span>'
      + '<button type="button" id="mm-tw-x" style="background:none;border:1px solid #2f4a4f;border-radius:999px;color:#9fb4b8;font-size:12px;padding:3px 12px;cursor:pointer">关闭</button></div>'
      + '<div style="padding:10px 16px 4px;color:#9fb4b8;font-size:12px;line-height:1.6">已拥有的称号可以在这里佩戴或更换；也可以勾选 2–5 个称号开启随机轮换（刷新页面、每 10 分钟或点「随机换一个」时随机佩戴其中一个）。手动佩戴 / 卸下会关闭随机轮换。</div>'
      + '<div id="mm-tw-list" style="padding:4px 16px 8px;overflow:auto;min-height:90px"></div>'
      + '<div id="mm-tw-msg" style="padding:0 16px;min-height:18px;font-size:12px;line-height:1.5"></div>'
      + '<div id="mm-tw-foot" style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;padding:8px 16px 14px;border-top:1px solid #1c2c2f"></div>'
      + '</div>';
    document.body.appendChild(mask);
    mask.addEventListener('click', (e) => { if (e.target === mask) closeTitleWarehouse(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeTitleWarehouse(); });
    const x = mask.querySelector('#mm-tw-x');
    if (x) x.onclick = closeTitleWarehouse;
    return mask;
  }
  function closeTitleWarehouse() {
    const mask = document.getElementById('mm-tw-mask');
    if (mask) mask.style.display = 'none';
  }
  function renderTitleWarehouse() {
    const listEl = document.getElementById('mm-tw-list');
    const footEl = document.getElementById('mm-tw-foot');
    const msgEl = document.getElementById('mm-tw-msg');
    if (!listEl || !footEl) return;
    const list = Array.isArray(twData.titles) ? twData.titles : [];
    const max = Number(twData.rotationMax) || 5;
    const sc = listEl.scrollTop || 0;
    if (msgEl) {
      msgEl.textContent = twMsg || '';
      msgEl.style.color = twMsgTone === 'err' ? '#ffb4a8' : '#9ff0d8';
    }
    if (!list.length) {
      listEl.innerHTML = '<div style="padding:16px 0;color:#9fb4b8;text-align:center;line-height:1.7">还没有获得称号。<br>管理员授予后会出现在这里。</div>';
      footEl.innerHTML = '';
      return;
    }
    listEl.innerHTML = list.map((t) => {
      const tone = TITLE_TONE_COLOR[t.tone] || TITLE_TONE_COLOR.echo;
      const on = !!t.equipped;
      const checked = twSelected.has(t.id);
      const rotDisabled = !checked && twSelected.size >= max;
      return '<div style="display:flex;gap:8px;align-items:flex-start;padding:10px 0;border-bottom:1px solid #1c2c2f">'
        + '<span style="flex:none;max-width:7.5em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:700;color:' + tone + '" title="' + twEsc(t.desc || '') + '">' + twEsc(t.name || '') + '</span>'
        + '<span style="flex:1;min-width:0;color:#9fb4b8;font-size:12px;line-height:1.55;word-break:break-word">' + twEsc(t.desc || '') + '</span>'
        + '<label style="flex:none;display:flex;align-items:center;gap:4px;font-size:12px;color:' + (rotDisabled ? '#5f7477' : '#9fb4b8') + ';cursor:' + (rotDisabled ? 'not-allowed' : 'pointer') + ';user-select:none;white-space:nowrap" title="加入随机轮换（最多 ' + max + ' 个）"><input type="checkbox" data-mm-tw-rot="' + twEsc(t.id) + '"' + (checked ? ' checked' : '') + (rotDisabled ? ' disabled' : '') + ' style="accent-color:#7ff0cf;margin:0" />轮换</label>'
        + '<button type="button" data-mm-tw-equip="' + twEsc(t.id) + '"' + (on ? ' disabled' : '') + ' style="flex:none;min-width:62px;border-radius:999px;padding:4px 12px;font-size:12px;cursor:' + (on ? 'default' : 'pointer') + ';border:1px solid ' + (on ? '#2f4a4f' : '#5ee0b9') + ';background:' + (on ? 'rgba(19,28,31,.9)' : 'rgba(94,224,185,.14)') + ';color:' + (on ? '#7f9a95' : '#9ff0d8') + '">' + (on ? '佩戴中' : '佩戴') + '</button>'
        + '</div>';
    }).join('');
    listEl.scrollTop = sc;
    const rotOn = Array.isArray(twData.rotation) && twData.rotation.length >= 2;
    const saveRotLabel = '保存轮换（' + twSelected.size + '/' + max + '）';
    const saveRotDisabled = twSelected.size === 1;
    footEl.innerHTML = (rotOn ? '<button type="button" id="mm-tw-rotate" style="border:1px solid #5ee0b9;border-radius:999px;background:rgba(94,224,185,.12);color:#9ff0d8;font-size:12px;padding:5px 14px;cursor:pointer">随机换一个</button>' : '')
      + '<button type="button" id="mm-tw-save-rot"' + (saveRotDisabled ? ' disabled' : '') + ' style="border:1px solid ' + (saveRotDisabled ? '#2f4a4f' : '#4a6f7a') + ';border-radius:999px;background:#16262a;color:' + (saveRotDisabled ? '#6d8285' : '#c9dbe0') + ';font-size:12px;padding:5px 14px;cursor:' + (saveRotDisabled ? 'default' : 'pointer') + '">' + saveRotLabel + '</button>'
      + (twData.equipped ? '<button type="button" id="mm-tw-none" style="border:1px solid #4a3a2f;border-radius:999px;background:rgba(31,24,19,.9);color:#f0c674;font-size:12px;padding:5px 14px;cursor:pointer">不佩戴称号</button>' : '')
      + '<button type="button" id="mm-tw-done" style="border:1px solid #2f4a4f;border-radius:999px;background:#1b2a2e;color:#c9dbe0;font-size:12px;padding:5px 14px;cursor:pointer">完成</button>';
    listEl.querySelectorAll('[data-mm-tw-rot]').forEach((c) => {
      c.onchange = () => {
        const id = c.dataset.mmTwRot;
        if (c.checked) {
          if (twSelected.size >= max) { c.checked = false; setTwMsg('随机轮换最多选择 ' + max + ' 个称号', 'err'); renderTitleWarehouse(); return; }
          twSelected.add(id);
        } else twSelected.delete(id);
        setTwMsg(twSelected.size === 1 ? '再勾选 1 个称号即可开启随机轮换（至少 2 个）' : '');
        renderTitleWarehouse();
      };
    });
    listEl.querySelectorAll('[data-mm-tw-equip]').forEach((b) => { b.onclick = () => equipTitle(b.dataset.mmTwEquip); });
    const saveRot = document.getElementById('mm-tw-save-rot');
    if (saveRot) saveRot.onclick = () => saveTitleRotation();
    const rot = document.getElementById('mm-tw-rotate');
    if (rot) rot.onclick = () => rotateTitleNow();
    const none = document.getElementById('mm-tw-none');
    if (none) none.onclick = () => equipTitle('');
    const done = document.getElementById('mm-tw-done');
    if (done) done.onclick = closeTitleWarehouse;
  }
  async function loadTitleWarehouse() {
    const listEl = document.getElementById('mm-tw-list');
    const footEl = document.getElementById('mm-tw-foot');
    if (listEl) listEl.innerHTML = '<div style="padding:16px 0;color:#9fb4b8;text-align:center">加载中…</div>';
    if (footEl) footEl.innerHTML = '';
    const r = await api('/api/account/titles');
    if (!r.body || !r.body.ok) {
      if (listEl) listEl.innerHTML = '<div style="padding:16px 0;color:#ffb4a8;text-align:center">' + (r.status === 401 ? '请先登录账号' : '加载失败，请稍后重试') + '</div>';
      return;
    }
    const rotation = Array.isArray(r.body.rotation) ? r.body.rotation : [];
    twData = { equipped: r.body.equipped || null, titles: Array.isArray(r.body.titles) ? r.body.titles : [], rotation, rotationMax: Number(r.body.rotationMax) || 5 };
    twSelected = new Set(rotation);
    renderTitleWarehouse();
  }
  async function equipTitle(titleId) {
    const r = await api('/api/account/titles/equip', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ titleId: titleId || '' }) });
    if (!r.body || !r.body.ok) {
      const why = { not_owned: '你还没有获得这个称号', invalid_title: '称号不存在或已下架', too_many_requests: '操作太频繁，请稍后再试', unauthorized: '请先登录账号' }[(r.body && r.body.error) || ''] || '操作失败，请稍后重试';
      setTwMsg(why, 'err');
      renderTitleWarehouse();
      return;
    }
    applyTitleAuth(r.body);
    const eq = r.body.equipped || null;
    twData = {
      ...twData,
      equipped: eq,
      rotation: [],
      titles: (twData.titles || []).map((t) => ({ ...t, equipped: t.id === eq })),
    };
    twSelected = new Set();
    setTwMsg(eq ? '已佩戴「' + ((r.body.title && r.body.title.name) || eq) + '」，随机轮换已关闭' : '已不佩戴称号，随机轮换已关闭');
    renderTitleWarehouse();
  }
  async function saveTitleRotation() {
    if (twSelected.size === 1) { setTwMsg('至少选择 2 个称号才能开启随机轮换', 'err'); renderTitleWarehouse(); return; }
    const ids = [...twSelected];
    const r = await api('/api/account/titles/rotation', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ titleIds: ids }) });
    if (!r.body || !r.body.ok) {
      const why = { too_many_titles: '随机轮换最多选择 ' + (twData.rotationMax || 5) + ' 个称号', rotation_need_two: '至少选择 2 个称号才能开启随机轮换', not_owned: '你还没有获得这个称号', invalid_title: '称号不存在或已下架', too_many_requests: '操作太频繁，请稍后再试', unauthorized: '请先登录账号' }[(r.body && r.body.error) || ''] || '操作失败，请稍后重试';
      setTwMsg(why, 'err');
      renderTitleWarehouse();
      return;
    }
    if (r.body.rotated) applyTitleAuth(r.body);
    const rotation = Array.isArray(r.body.rotation) ? r.body.rotation : [];
    const eq = r.body.equipped || null;
    twData = {
      ...twData,
      equipped: eq,
      rotation,
      rotationMax: Number(r.body.rotationMax) || twData.rotationMax || 5,
      titles: (twData.titles || []).map((t) => ({ ...t, equipped: t.id === eq })),
    };
    twSelected = new Set(rotation);
    setTwMsg(rotation.length >= 2 ? '已开启随机轮换：当前佩戴「' + ((r.body.title && r.body.title.name) || eq || '') + '」' : '已关闭随机轮换');
    renderTitleWarehouse();
  }
  async function rotateTitleNow() {
    const r = await api('/api/account/titles/rotate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    if (!r.body || !r.body.ok) {
      const why = { too_many_requests: '操作太频繁，请稍后再试', unauthorized: '请先登录账号' }[(r.body && r.body.error) || ''] || '操作失败，请稍后重试';
      setTwMsg(why, 'err');
      renderTitleWarehouse();
      return;
    }
    if (!r.body.rotated) {
      setTwMsg(r.body.reason === 'not_enough_titles' ? '轮换里的称号已不足 2 个（可能被收回了），请重新选择' : '还没有开启随机轮换', 'err');
      await loadTitleWarehouse();
      return;
    }
    applyTitleAuth(r.body);
    const eq = r.body.equipped || null;
    twData = {
      ...twData,
      equipped: eq,
      rotation: Array.isArray(r.body.rotation) ? r.body.rotation : twData.rotation,
      titles: (twData.titles || []).map((t) => ({ ...t, equipped: t.id === eq })),
    };
    setTwMsg('随机换成了「' + ((r.body.title && r.body.title.name) || eq || '') + '」');
    renderTitleWarehouse();
  }
  async function autoRotateTitle() {
    if (!state.user || !window.__SP_ACCOUNT_TOKEN) return;
    try { if (document.visibilityState && document.visibilityState !== 'visible') return; } catch { /* ignore */ }
    try {
      const r = await api('/api/account/titles/rotate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      if (!r.body || !r.body.ok || !r.body.rotated) return;
      applyTitleAuth(r.body);
      const eq = r.body.equipped || null;
      twData = {
        ...twData,
        equipped: eq,
        rotation: Array.isArray(r.body.rotation) ? r.body.rotation : twData.rotation,
        titles: (twData.titles || []).map((t) => ({ ...t, equipped: t.id === eq })),
      };
      const mask = document.getElementById('mm-tw-mask');
      if (mask && mask.style.display !== 'none') loadTitleWarehouse();
    } catch { /* 轮换失败不影响正常游戏 */ }
  }
  async function openTitleWarehouse() {
    ensureTitleWarehouse().style.display = 'flex';
    setTwMsg('');
    await loadTitleWarehouse();
  }

  async function loadCaptcha() {
    try {
      const r = await api('/api/auth/captcha');
      if (!r.body || !r.body.ok) return;
      state.captchaId = r.body.id;
      const box = document.getElementById('mm-captcha-box');
      if (box) {
        box.innerHTML = r.body.svg;
        const svg = box.querySelector('svg');
        if (svg) { svg.style.width = '120px'; svg.style.height = '44px'; svg.style.borderRadius = '6px'; svg.style.cursor = 'pointer'; svg.title = '点击刷新'; }
        box.onclick = loadCaptcha;
      }
      const inp = document.getElementById('mm-acc-captcha');
      if (inp) {
        inp.value = '';
        inp.style.cssText = (inp.style.cssText || '') + ';height:44px;font-size:16px;min-width:110px;flex:1 1 120px;padding:8px 10px';
        if (!inp.__mmFocusBound) {
          inp.__mmFocusBound = true;
          inp.addEventListener('focus', () => {
            setTimeout(() => { try { inp.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { /* 忽略 */ } }, 280);
          });
        }
      }
    } catch { /* 忽略 */ }
  }

  function fieldBoxOf(input) {
    return (input && input.closest('.field__box')) || (input ? input.parentElement : null);
  }
  // 登录面板要挂在游戏代号 field 之后（兄弟节点），否则会被隐藏规则一起藏掉
  function anchorOf(input) {
    if (!input) return null;
    return input.closest('.field') || input.closest('label') || fieldBoxOf(input);
  }
  // 「博士代号 CALLSIGN」标题在登录/注册态也应隐藏
  function fieldLabelOf(input) {
    if (!input) return null;
    const field = input.closest('.field') || input.closest('label');
    if (field) {
      const l = field.querySelector('.field__label');
      if (l) return l;
    }
    const box = fieldBoxOf(input);
    let prev = box ? box.previousElementSibling : null;
    if (prev && /代号|CALLSIGN/i.test(prev.textContent || '')) return prev;
    return null;
  }
  function setLabelVisible(label, on) {
    if (!label) return;
    label.style.display = on ? '' : 'none';
  }
  function startButton() {
    return [...document.querySelectorAll('button')].find((b) => /开始/.test((b.textContent || '').trim()));
  }
  function setStartEnabled(on) {
    const btn = startButton();
    if (!btn) return;
    // 未登录/未选游客时整个隐藏开始按钮，避免界面被拉长
    btn.style.display = on ? '' : 'none';
    btn.disabled = !on;
  }

  // 标题下方的一行同步提示（未登录=邀请登录；已登录=已同步状态）
  function ensureSyncHint() {
    const tagline = document.querySelector('.title-main .title-tag') || document.querySelector('.title-tag');
    if (!tagline) return;
    if (document.getElementById('mm-sync-hint')) return;
    const hint = document.createElement('p');
    hint.id = 'mm-sync-hint';
    hint.style.cssText = 'margin:8px 0 2px;text-align:center;font-size:15px;font-weight:600;letter-spacing:1px;color:#f0c674';
    tagline.insertAdjacentElement('afterend', hint);
  }

  function renderSyncHint() {
    const hint = document.getElementById('mm-sync-hint');
    if (!hint) return;
    if (state.user) {
      hint.textContent = '已同步：干员调配 · 皮肤 · 对局统计';
      hint.style.color = '#7ff0cf';
    } else {
      hint.textContent = '登录以同步干员调配、皮肤与对局统计';
      hint.style.color = '#f0c674';
    }
  }

  function build(afterEl) {
    const wrap = document.createElement('div');
    wrap.id = 'mm-acc-wrap';
    wrap.style.cssText = 'margin-top:2px;margin-bottom:0;display:flex;flex-direction:column;gap:3px;overflow:visible';

    // ★ 2026-11-16（维护者）：登录 / 注册**搬到了游戏客户端的第一屏**
    //   （public/js/screens/authGate.js，流程 [登录/注册] → [点击进入] → [片头] → [本页] → [大厅]）。
    //   这里因此不再建登录/注册表单（tabs + 输入框 + 游客入口），只留「已登录 / 游客」那一行与提示行。
    //   `form` 与 `fields` 仍然存在（空壳）：render() 用它们判断标题页在不在，删掉会让已登录态也不渲染。
    const form = document.createElement('div');
    form.id = 'mm-acc-form';
    form.style.cssText = 'display:none';

    const fields = document.createElement('div');
    fields.id = 'mm-acc-fields';
    fields.style.cssText = 'display:none';

    // ★ 2026-11-16：登录/注册表单搬去第一屏之后，未登录状态下这一页仍然需要一个入口 ——
    //   否则「登出」（本页 logged 行里那个按钮）之后玩家会卡在标题页、开始按钮永远是灰的。
    //   这个按钮把第一屏的登录闸门重新叫出来（main.js 挂的全局函数）。
    const gateBtn = document.createElement('button');
    gateBtn.type = 'button';
    gateBtn.id = 'mm-acc-gate';
    gateBtn.textContent = '登录 / 注册 ›';
    gateBtn.style.cssText = 'width:100%;padding:9px 0;border:1px solid #2f4a4f;border-radius:2px;'
      + 'background:#9ff0d8;color:#07100f;font-size:14px;letter-spacing:2px;font-weight:600;cursor:pointer';
    gateBtn.onclick = (e) => {
      e.preventDefault();
      try {
        if (typeof window.__SP_OPEN_AUTH_GATE === 'function') window.__SP_OPEN_AUTH_GATE();
      } catch { /* 降级：没有闸门就没什么可点的 */ }
    };

    const msg = document.createElement('div');
    msg.id = 'mm-acc-msg';
    msg.style.cssText = 'display:none';

    form.appendChild(gateBtn);
    form.appendChild(fields);
    form.appendChild(msg);

    const guestRow = document.createElement('div');
    guestRow.id = 'mm-acc-guest-row';
    guestRow.style.cssText = 'display:none';

    const logged = document.createElement('div');
    logged.id = 'mm-acc-logged';
    logged.style.cssText = 'display:none;align-items:center;justify-content:center;gap:10px;font-size:12px;color:#9fb4b8;margin-top:2px';
    logged.innerHTML = '<span id="mm-acc-who"></span>'
      + '<a href="#" id="mm-acc-rename" style="display:inline-block;padding:3px 12px;border:1px solid #2f4a4f;border-radius:999px;background:rgba(19,28,31,.9);color:#c9dbe0;text-decoration:none;font-size:11px;line-height:16px">修改博士代号</a>'
      + '<a href="#" id="mm-acc-passwd" style="display:inline-block;padding:3px 12px;border:1px solid #2f4a4f;border-radius:999px;background:rgba(19,28,31,.9);color:#c9dbe0;text-decoration:none;font-size:11px;line-height:16px">修改密码</a>'
      + '<a href="#" id="mm-acc-titles" style="display:inline-block;padding:3px 12px;border:1px solid #2f4a4f;border-radius:999px;background:rgba(19,28,31,.9);color:#c9dbe0;text-decoration:none;font-size:11px;line-height:16px">称号仓库</a>'
      + '<a href="#" id="mm-acc-reset" style="display:inline-block;padding:3px 12px;border:1px solid #4a3a2f;border-radius:999px;background:rgba(31,24,19,.9);color:#f0c674;text-decoration:none;font-size:11px;line-height:16px">重置云端数据</a>'
      + '<a href="/mm/admin.html" target="_blank" id="mm-acc-admin" style="display:none;padding:3px 14px;border:1px solid #2f4a4f;border-radius:999px;'
      + 'background:rgba(19,28,31,.9);color:#f0c674;text-decoration:none;font-size:11px;line-height:16px;letter-spacing:.5px">管理后台</a>'
      + '<a href="#" id="mm-acc-out" style="display:inline-block;padding:3px 14px;border:1px solid #2f4a4f;border-radius:999px;'
      + 'background:rgba(19,28,31,.9);color:#7ff0cf;text-decoration:none;font-size:11px;line-height:16px;letter-spacing:.5px">登出</a>';

    const hint = document.createElement('div');
    hint.id = 'mm-acc-guest-hint';
    hint.style.cssText = 'display:none;align-items:center;gap:10px;font-size:12px;color:#9fb4b8';
    hint.innerHTML = '<span>游客模式（不能创建同盟/添加 AI）</span><a href="#" id="mm-acc-back" style="color:#7ff0cf;text-decoration:none">返回登录</a>';

    wrap.appendChild(form);
    wrap.appendChild(guestRow);
    wrap.appendChild(logged);
    wrap.appendChild(hint);
    afterEl.insertAdjacentElement('afterend', wrap);

    // 登录/注册的那几个按钮已经随表单一起搬去了游戏客户端的第一屏（见上面的注释），
    // 这里只剩「返回」——游客态的退出口。
    // ★ 2026-11-16（维护者反馈「游客模式点返回登录，掉到只有『登录 / 注册 ›』按钮的页面」）：
    //   登录/注册已经是**第一屏**（public/js/screens/authGate.js），所以这里不能只是把 state.guest
    //   置回 false 就重绘 —— 那只会重绘出「未登录」的标题页（表单已经搬走，只剩一个入口按钮）。
    //   正确做法：清掉游客标记 + 把第一屏闸门直接叫出来。
    hint.querySelector('#mm-acc-back').onclick = (e) => {
      e.preventDefault();
      state.guest = false;
      try { sessionStorage.removeItem('sp.authGate.guest'); } catch { /* 隐私模式 */ }
      render();
      try {
        if (typeof window.__SP_OPEN_AUTH_GATE === 'function') window.__SP_OPEN_AUTH_GATE();
      } catch { /* 降级：至少回到未登录状态，还留着那个入口按钮 */ }
    };
    logged.querySelector('#mm-acc-rename').onclick = async (e) => {
      e.preventDefault();
      const cur = state.user ? (state.user.nickname || '') : '';
      const v = prompt('输入新的博士代号（最多 8 个汉字或 16 个字母/数字）。改名后会分配新的四位代码', cur);
      if (!v) return;
      const why = nickProblem(v);
      if (why) { alert(why); return; }
      const r = await api('/api/auth/set-name', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nickname: String(v).trim() }) });
      if (!r.body || !r.body.ok) {
        alert(r.body && r.body.error === 'invalid_nickname' ? NICK_RULE : '修改失败，请稍后重试');
        return;
      }
      state.user = { ...state.user, ...r.body.user };
      window.__SP_ACCOUNT_TOKEN = r.body.userToken || window.__SP_ACCOUNT_TOKEN || null;
      window.__SP_ADMIN_TOKEN = r.body.adminToken || window.__SP_ADMIN_TOKEN || null;
      window.__SP_ACCOUNT_TAG = state.user && state.user.tag ? String(state.user.tag) : null;
      if (state.user && state.user.tag) {
        try { localStorage.setItem('mm.tag', String(state.user.tag)); } catch { /* ignore */ }
        try { window.dispatchEvent(new Event('sp-account-token')); } catch { /* ignore */ }
      }
      if (r.body.user && r.body.user.tag && r.body.user.nickname) {
        try { localStorage.setItem('mm.name', r.body.user.nickname); } catch { /* 忽略 */ }
      }
      alert('代号已修改；重新进入对局后其他玩家会看到新代号。');
      render();
    };
    logged.querySelector('#mm-acc-passwd').onclick = async (e) => {
      e.preventDefault();
      const oldPw = prompt('请输入当前密码');
      if (!oldPw) return;
      const pw1 = prompt('请输入新密码（至少 8 位）');
      if (!pw1) return;
      if (pw1.length < 8) { alert('新密码至少 8 位'); return; }
      const pw2 = prompt('请再次输入新密码以确认');
      if (!pw2) return;
      if (pw1 !== pw2) { alert('两次输入的新密码不一致，请重新操作'); return; }
      const r = await api('/api/auth/password', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ oldPassword: oldPw, newPassword: pw1 }) });
      if (!r.body || !r.body.ok) {
        const map = { bad_old_password: '当前密码不正确', invalid_password: '新密码至少 8 位' };
        alert('修改失败：' + (map[(r.body && r.body.error) || ''] || '请稍后重试'));
        return;
      }
      alert('密码已修改成功，其他设备上的登录已失效。');
    };
    logged.querySelector('#mm-acc-titles').onclick = (e) => {
      e.preventDefault();
      openTitleWarehouse();
    };
    logged.querySelector('#mm-acc-reset').onclick = async (e) => {
      e.preventDefault();
      if (!confirm('确定重置云端数据？\n\n将清空：干员调配、持有、自选编队、皮肤、外观插件、提示/公告已读、对局统计。\n账号本身与昵称不受影响。')) return;
      const r = await api('/api/prefs/reset', { method: 'POST' });
      if (!r.body || !r.body.ok) { alert('重置失败，请稍后重试'); return; }
      try {
        for (const key of Object.values(PREF_MAP)) localStorage.removeItem(key);
        localStorage.removeItem('mm.annDismissed');
      } catch { /* 忽略 */ }
      setSyncState('idle');
      alert('云端数据已重置，页面将刷新。');
      location.reload();
    };
    logged.querySelector('#mm-acc-out').onclick = async (e) => {
      e.preventDefault();
      await api('/api/auth/logout', { method: 'POST' });
      state.user = null; state.guest = false; syncReady = false;
    window.__SP_ADMIN_TOKEN = null;
    window.__SP_ACCOUNT_TOKEN = null;
      // 登出要连兑换令牌一起清（否则换账号登录还带着上一个人的授权）
      try { sessionStorage.removeItem('sp.adminToken'); } catch { /* ignore */ }
      try { localStorage.removeItem('sp.adminCodeExp'); } catch { /* ignore */ }
      clearAccountCache();
      // 清掉输入框里的账号代号，避免游客模式继承
      const cs = findCallsign();
      if (cs) {
        cs.value = '';
        cs.readOnly = false;
        try { cs.dispatchEvent(new Event('input', { bubbles: true })); } catch { /* 忽略 */ }
      }
      render();
      // ★ 2026-11-16（维护者反馈「登出后停在原标题页、只看到登录 / 注册 › 按钮」）：
      //   登录/注册已经是**第一屏**（public/js/screens/authGate.js），登出之后必须把它重新叫出来，
      //   而不是留在标题页等玩家自己点那个小按钮。闸门由 main.js 挂的全局函数负责（authGateHost.js）。
      //   这里可能有两种情况：① 玩家本来就在第一屏后面（闸门关着）→ 重开；
      //   ② 玩家已经从第一屏走到标题页 → 同样重开，登录成功后再回到标题页继续。
      try {
        if (typeof window.__SP_OPEN_AUTH_GATE === 'function') window.__SP_OPEN_AUTH_GATE();
      } catch { /* 降级：至少还留着那个按钮 */ }
    };

    renderFields();
  }

  function renderFields() {
    const fields = document.getElementById('mm-acc-fields');
    if (!fields) return;
    const tabLogin = document.getElementById('mm-tab-login');
    const tabReg = document.getElementById('mm-tab-reg');
    if (tabLogin && tabReg) {
      const onLogin = state.mode === 'login';
      Object.assign(tabLogin.style, {
        background: onLogin ? '#9ff0d8' : '#0b1416',
        color: onLogin ? '#07100f' : '#c9dbe0',
        fontWeight: onLogin ? '600' : '400',
      });
      Object.assign(tabReg.style, {
        background: onLogin ? '#0b1416' : '#9ff0d8',
        color: onLogin ? '#c9dbe0' : '#07100f',
        fontWeight: onLogin ? '400' : '600',
      });
    }
    const captchaRow = '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">'
      + '<div id="mm-captcha-box" style="width:120px;height:44px;flex:none;border-radius:6px;overflow:hidden;background:#0b1416"></div>'
      + '<input id="mm-acc-captcha" placeholder="图形验证码" autocomplete="off" inputmode="text" style="flex:1 1 120px;min-width:110px;height:44px;font-size:16px" />'
      + '<a href="#" id="mm-captcha-refresh" style="color:#7ff0cf;text-decoration:none;font-size:13px;flex:none;padding:6px 2px">换一张</a>'
      + '</div>';

    if (state.mode === 'login') {
      fields.innerHTML = '<input id="mm-acc-email" placeholder="邮箱" autocomplete="username" />'
        + '<input id="mm-acc-pass" type="password" placeholder="密码" autocomplete="current-password" />'
        + captchaRow
        + '<div style="display:flex;gap:8px;align-items:center"><button id="mm-acc-login" style="' + btnStyle + '">登录</button>'
        + '<a href="#" id="mm-acc-forgot" style="color:#9fb4b8;text-decoration:none;font-size:11px;flex:none">忘记密码</a></div>';
      fields.querySelectorAll('input').forEach((i) => (i.style.cssText = inputStyle));
      fields.querySelector('#mm-acc-login').onclick = () => submitLogin();
      fields.querySelector('#mm-acc-forgot').onclick = (e) => { e.preventDefault(); startReset(); };
      fields.querySelector('#mm-acc-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') submitLogin(); });
    } else {
      fields.innerHTML = '<input id="mm-acc-email" placeholder="QQ 邮箱（如 123456@qq.com）" autocomplete="username" />'
        + '<div style="display:flex;gap:8px"><input id="mm-acc-code" placeholder="6 位邮箱验证码" style="flex:1" />'
        + '<button id="mm-acc-send" style="width:120px;background:#131c1f;border:1px solid #27393b;color:#9fb4b8;border-radius:6px;padding:8px 0;font-size:12px">发送验证码</button></div>'
        + '<input id="mm-acc-pass" type="password" placeholder="密码（至少 8 位）" autocomplete="new-password" />'
        + captchaRow
        + '<div style="display:flex;gap:8px"><button id="mm-acc-reg" style="' + btnStyle + '">注册并登录</button></div>';
      fields.querySelectorAll('input').forEach((i) => (i.style.cssText = inputStyle));
      fields.querySelector('#mm-acc-send').onclick = sendCode;
      fields.querySelector('#mm-acc-reg').onclick = () => submitRegister();
    }
    const refresh = fields.querySelector('#mm-captcha-refresh');
    if (refresh) refresh.onclick = (e) => { e.preventDefault(); loadCaptcha(); };
    loadCaptcha();
  }

  function startCooldown(sec) {
    state.cooldown = Math.max(1, Math.min(3600, Number(sec) || 60));
    if (state.timer) clearInterval(state.timer);
    const tick = () => {
      const btn = document.getElementById('mm-acc-send');
      if (!btn) { clearInterval(state.timer); return; }
      if (state.cooldown <= 0) {
        btn.textContent = '发送验证码'; btn.disabled = false; btn.style.opacity = '';
        clearInterval(state.timer); return;
      }
      btn.textContent = state.cooldown + 's 后重发';
      btn.disabled = true; btn.style.opacity = '.6';
      state.cooldown--;
    };
    tick();
    state.timer = setInterval(tick, 1000);
  }

  async function sendCode() {
    const email = (document.getElementById('mm-acc-email').value || '').trim();
    const msg = document.getElementById('mm-acc-msg');
    if (!/^[1-9][0-9]{4,11}@qq\.com$/.test(email)) { msg.textContent = '请输入正确的 QQ 邮箱'; return; }
    const btn = document.getElementById('mm-acc-send');
    btn.disabled = true;
    msg.style.color = '#9fb4b8'; msg.textContent = '发送中…';
    try {
      const r = await api('/api/auth/send-code', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) });
      if (r.body && r.body.ok) {
        msg.style.color = '#7ff0cf';
        msg.textContent = '验证码已发送，请查收邮箱（10 分钟内有效）';
        startCooldown(r.body.cooldown || 60);
      } else {
        const map = { invalid_email: '邮箱格式不正确', email_taken: '该邮箱已注册', too_soon: '发送太频繁，请稍后再试', too_many_codes: '半小时内发送次数过多，请稍后再试', too_many_requests: '请求过于频繁', mail_failed: '邮件发送失败，请稍后重试' };
        msg.style.color = '#ffb4a8';
        msg.textContent = map[(r.body && r.body.error) || ''] || '发送失败，请稍后重试';
        if (r.body && r.body.retryAfter) startCooldown(r.body.retryAfter);
        else { btn.disabled = false; btn.style.opacity = ''; }
      }
    } catch {
      msg.style.color = '#ffb4a8'; msg.textContent = '网络错误，请稍后重试'; btn.disabled = false;
    }
  }

  function captchaInput() {
    return (document.getElementById('mm-acc-captcha').value || '').trim();
  }

  async function startReset() {
    const msg = document.getElementById('mm-acc-msg');
    const emailInput = document.getElementById('mm-acc-email');
    const email = (prompt('请输入绑定账号的邮箱', emailInput ? emailInput.value : '') || '').trim().toLowerCase();
    if (!email) { alert('请输入账号的邮箱'); return; }
    const s = await api('/api/auth/reset/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) });
    if (!s.body || !s.body.ok) {
      const map = { account_not_found: '该邮箱尚未注册，请先注册', too_soon: '发送过于频繁，请稍后再试', too_many_codes: '今日次数过多', too_many_requests: '请求过多' };
      alert('发送失败：' + (map[(s.body && s.body.error) || ''] || '请稍后再试'));
      return;
    }
    const code = (prompt('验证码已发送到邮箱（10 分钟内有效），请输入 6 位验证码') || '').trim();
    if (!/^[0-9]{6}$/.test(code)) { alert('验证码格式不正确'); return; }
    const pw1 = prompt('请输入新密码（至少 8 位）');
    if (!pw1) return;
    if (pw1.length < 8) { alert('新密码至少 8 位'); return; }
    const pw2 = prompt('请再次输入新密码以确认');
    if (pw1 !== pw2) { alert('两次密码不一致，请重新操作'); return; }
    const r = await api('/api/auth/reset', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, code, password: pw1 }) });
    if (!r.body || !r.body.ok) {
      const map2 = { account_not_found: '该邮箱尚未注册，请先注册', code_wrong: '验证码错误', code_expired: '验证码已过期', code_required: '请先获取验证码', code_attempts: '错误次数过多，请重新获取', invalid_password: '新密码至少 8 位' };
      alert('重置失败：' + (map2[(r.body && r.body.error) || ''] || '请稍后重试'));
      return;
    }
    if (msg) { msg.style.color = '#7ff0cf'; msg.textContent = '密码已重置，请用新密码登录'; }
    alert('密码已重置成功，所有旧登录已失效。');
  }

  async function submitLogin() {
    if (state.busy) return;
    const email = (document.getElementById('mm-acc-email').value || '').trim();
    const pass = document.getElementById('mm-acc-pass').value || '';
    const msg = document.getElementById('mm-acc-msg');
    // 登录不限制邮箱格式（QQ 邮箱只约束注册）；账号是否存在由这次登录请求一并回答。
    if (!email) { msg.textContent = '请输入邮箱'; return; }
    if (!pass) { msg.textContent = '请输入密码'; return; }
    if (!captchaInput()) { msg.textContent = '请输入图形验证码'; return; }
    await doAuth('/api/auth/login', { email, password: pass, captcha: captchaInput(), captchaId: state.captchaId }, msg);
  }

  async function submitRegister() {
    if (state.busy) return;
    const email = (document.getElementById('mm-acc-email').value || '').trim();
    const code = (document.getElementById('mm-acc-code').value || '').trim();
    const pass = document.getElementById('mm-acc-pass').value || '';
    const msg = document.getElementById('mm-acc-msg');
    if (!/^[1-9][0-9]{4,11}@qq\.com$/.test(email)) { msg.textContent = '请输入正确的 QQ 邮箱'; return; }
    if (!/^[0-9]{6}$/.test(code)) { msg.textContent = '请输入 6 位邮箱验证码'; return; }
    if (pass.length < 8) { msg.textContent = '密码至少 8 位'; return; }
    if (!captchaInput()) { msg.textContent = '请输入图形验证码'; return; }
    await doAuth('/api/auth/register', { email, code, password: pass, captcha: captchaInput(), captchaId: state.captchaId }, msg);
  }

  async function doAuth(path, body, msg) {
    state.busy = true;
    msg.style.color = '#9fb4b8'; msg.textContent = '处理中…';
    try {
      const r = await api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!r.body || !r.body.ok) {
        const map = {
          bad_credentials: '邮箱或密码错误', account_not_found: '该邮箱尚未注册，请先注册', email_taken: '该邮箱已注册', invalid_email: '邮箱格式不正确',
          invalid_password: '密码需 8 位以上', invalid_nickname: NICK_RULE, invalid_code: '验证码格式不正确',
          code_required: '请先获取验证码', code_expired: '验证码已过期，请重新获取', code_wrong: '邮箱验证码错误',
          code_attempts: '验证码错误次数过多，请重新获取', too_many_requests: '操作过于频繁，请稍后再试',
          captcha_wrong: '图形验证码错误',
        };
        msg.style.color = '#ffb4a8';
        msg.textContent = map[(r.body && r.body.error) || ''] || '操作失败，请稍后重试';
        loadCaptcha();
        return;
      }
      state.user = r.body.user;
      state.guest = false;
      // ★ 2026-10-31：服务端已不再下发 adminToken（要用验证码换）。
      //   这里必须**保留手头那枚**（可能正是刚兑换来的），不能写成 `|| null` ——
      //   那样每次登录都会把兑换到的授权清掉，表现为「输码成功、一刷新又要求输码」。
      window.__SP_ADMIN_TOKEN = r.body.adminToken || window.__SP_ADMIN_TOKEN || null;
      window.__SP_ACCOUNT_TOKEN = r.body.userToken || null;
      try { window.dispatchEvent(new Event('sp-account-token')); } catch { /* ignore */ }
      try { if (r.body.token) localStorage.setItem('mm.sid', r.body.token); } catch { /* 忽略 */ }
      pullPrefs();
      void autoRotateTitle();
      msg.textContent = '';
      render();
    } catch {
      msg.style.color = '#ffb4a8'; msg.textContent = '网络错误，请稍后重试';
    } finally {
      state.busy = false;
    }
  }

  function render() {
    // 无论当前在哪个界面，都把账号信息暴露给游戏（房间/协议界面显示同一四位代码）
    window.__SP_ACCOUNT_USER = state.user ? state.user.name : null;
    window.__SP_ACCOUNT_TAG = state.user && state.user.tag ? String(state.user.tag) : null;
    window.__SP_ACCOUNT_ROLE = state.user && state.user.role ? String(state.user.role) : null;
    // 本服：游戏内管理员工具兑换验证码时要用邮箱（/api/admintool/exchange）。
    // 只暴露给本页脚本，不写进任何 DOM / URL。
    window.__SP_ACCOUNT_EMAIL = state.user && state.user.email ? String(state.user.email) : null;
    // 角色是判定「管理员 / 服主」的唯一前端依据（房间免销毁、维护开关放行都用它）。
    // 它可能比 sp-account-token 更晚写入，所以单独派发一次，让游戏侧重握手补身份。
    // render() 会被反复调用，只在角色真的变化时派发，避免触发无意义的重复握手。
    try {
      if (window.__SP_LAST_DISPATCHED_ROLE !== window.__SP_ACCOUNT_ROLE) {
        window.__SP_LAST_DISPATCHED_ROLE = window.__SP_ACCOUNT_ROLE;
        window.dispatchEvent(new Event('sp:account-changed'));
      }
    } catch { /* ignore */ }
    ensureSyncHint();
    renderSyncHint();
    try {
      if (state.user && state.user.tag) {
        localStorage.setItem('mm.tag', String(state.user.tag));
        if (state.user.nickname) localStorage.setItem('mm.name', state.user.nickname);
      }
    } catch { /* 隐私模式 */ }
    const wrapEl = document.getElementById('mm-acc-wrap');
    if (!titleScreen()) { if (wrapEl) wrapEl.style.display = 'none'; return; }
    if (wrapEl) wrapEl.style.display = '';
    const form = document.getElementById('mm-acc-form');
    const guestRow = document.getElementById('mm-acc-guest-row');
    const logged = document.getElementById('mm-acc-logged');
    const hint = document.getElementById('mm-acc-guest-hint');
    const callsign = findCallsign();
    if (!form || !callsign) return;
    const box = fieldBoxOf(callsign);
    const label = fieldLabelOf(callsign);
    // 用 html class 持久控制显隐（游戏重渲染也不会把旧界面放出来）
    document.documentElement.classList.add('mm-acc-ready');
    document.documentElement.classList.toggle('mm-acc-login', !state.user && !state.guest);

    if (state.user) {
      setLabelVisible(label, true);
      const needName = !state.user.nickname;
      form.style.display = 'none';
      guestRow.style.display = 'none';
      logged.style.display = needName ? 'none' : 'flex';
      const who = document.getElementById('mm-acc-who');
      if (who) who.textContent = '';
      renderSyncLine();
      // 有权限的账号显示「管理后台」入口
      const adm = document.getElementById('mm-acc-admin');
      if (adm) adm.style.display = (state.user.role && state.user.role !== 'player') ? 'inline-block' : 'none';
      if (box) box.style.display = '';
      callsign.style.display = '';
      if (needName) {
        // 首次使用：可编辑代号，开始前自动保存并追加 #代码
        hint.style.display = 'flex';
        const hintText = hint.querySelector('span');
        if (hintText) hintText.textContent = '首次使用：请输入博士代号';
        callsign.readOnly = false;
        callsign.style.opacity = '';
        callsign.maxLength = 8;
        callsign.placeholder = '输入你的博士代号（最多 8 字）';
        setStartEnabled(true);
      } else {
        hint.style.display = 'none';
        callsign.readOnly = true;
        callsign.style.opacity = '.75';
        callsign.placeholder = '输入你的代号（最多 12 字）';
        // 维护者 2026-12-21：登录后代号框显示完整的「名字#四位代号」（锁定、不可编辑）；
        // 没设过代号时走上面的 needName 分支（保持可编辑），这里不会拼出 #代号。
        const nm = String(state.user.titleName || (state.user.nickname && state.user.tag ? `${state.user.nickname}#${state.user.tag}` : '') || state.user.name || '').trim();
        if (nm && document.activeElement !== callsign && callsign.value !== nm) {
          callsign.value = nm;
          // 同步给游戏自身的状态，避免它按空名字渲染回去
          try {
            callsign.dispatchEvent(new Event('input', { bubbles: true }));
            callsign.dispatchEvent(new Event('change', { bubbles: true }));
          } catch { /* 忽略 */ }
        }
        setStartEnabled(true);
      }
      return;
    }

    logged.style.display = 'none';
    if (state.guest) {
      setLabelVisible(label, true);
      form.style.display = 'none';
      guestRow.style.display = 'none';
      hint.style.display = 'flex';
      if (box) box.style.display = '';
      callsign.style.display = '';
      callsign.readOnly = false;
      callsign.style.opacity = '';
      setStartEnabled(true);
    } else {
      // 未登录：不显示表单（它在第一屏），只留「登录 / 注册 ›」这一个入口。
      // 代号那一栏仍然隐藏 —— 代号要等登录之后才轮到玩家填（流程最后一屏）。
      setLabelVisible(label, false);
      form.style.display = 'flex';
      guestRow.style.display = 'none';
      hint.style.display = 'none';
      if (box) box.style.display = 'none';
      setStartEnabled(false);
    }
  }

  function isAccountName(v) {
    return typeof v === 'string' && /^.+[#][0-9]{4}$/.test(v.trim());
  }

  // 退出登录/未登录时，不保留任何账号态数据。
  // keepAnnRead=true 仅用于「打开页面时本来就没登录」：游客的公告已读仍留在本机；
  // 主动退出登录时不保留，避免下一个账号继承上一个账号的已读。
  function clearAccountCache({ keepAnnRead = false } = {}) {
    window.__SP_ACCOUNT_TOKEN = null;
    try {
      const tm = document.getElementById('mm-tw-mask');
      if (tm) tm.style.display = 'none';
    } catch { /* ignore */ }
    try {
      const n = localStorage.getItem('sp.name');
      if (n && isAccountName(n)) localStorage.removeItem('sp.name');
      for (const k of ['sp.tokens', 'sp.token', 'sp.tokenWelcome', 'sp.lastRoom', 'mm.tag', 'mm.name', 'mm.sid']) localStorage.removeItem(k);
      // 账号云端的偏好也一并清掉，避免退出后仍以缓存形式显示
      for (const key of Object.values(PREF_MAP)) {
        if (keepAnnRead && key === 'mm.annReadIds') continue;
        localStorage.removeItem(key);
      }
      clearLocalDiyKeys();
      localStorage.removeItem('mm.annDismissed');
      sessionStorage.removeItem('sp.token');
    } catch { /* 隐私模式 */ }
  }

  // ---------------------------------------------------------------- 账号数据云同步
  const PREF_MAP = {
    loadout: 'sp.pref.loadout',
    ownership: 'sp.pref.ownership',
    diy: 'sp.pref.diy',
    skins: 'sp.pref.skins',
    cosmetics: 'sp.pref.cosmetics',
    notices: 'sp.pref.notices-seen',
    stats: 'sp.pref.stats',
    // 公告板逐条已读（客户端真实使用的键）：放进账号云同步，换设备后保持已读。
    // 旧版整包修订号 mm.annDismissed 只做遗留写入，不再是账号同步域。
    annSeen: 'mm.annReadIds',
    identity: 'sp.name',
    // 名片干员（ui/seatArt.js 的 CARD_PREF 'room.card'）：玩家选的那张立绘。
    // 以前不在云同步里，只存在浏览器本地 —— 换设备/清缓存就丢，玩家反馈要保存在账号里。
    // 注意：store.js 的 loadPref/savePref 会自动加 'sp.pref.' 前缀，
    // 所以真实的 localStorage 键是 'sp.pref.room.card'，这里必须写全名。
    card: 'sp.pref.room.card',
  };
  const KEY_DOMAIN = Object.fromEntries(Object.entries(PREF_MAP).map(([d, k]) => [k, d]));
  // 自选编队（diy）按版本分键：sp.pref.diy（第二期下半）与 sp.pref.diy.<slug>（其它官方版本）。
  // 云端 diy 域用 { v: 2, byKey: { '': {v:1,picks}, '<slug>': ... } } 收纳所有版本；
  // 旧版云端的扁平 { v:1, picks } 视为默认版本（键后缀 ''）那一份，首次同步时无损升级。
  const DIY_PREF_KEY = 'sp.pref.diy';
  const DIY_SLOT_LIMIT = 4;
  const diyEntryKey = (suffix) => (suffix ? `${DIY_PREF_KEY}.${suffix}` : DIY_PREF_KEY);
  const diySuffixOfKey = (key) => (key === DIY_PREF_KEY ? '' : (typeof key === 'string' && key.startsWith(`${DIY_PREF_KEY}.`) ? key.slice(DIY_PREF_KEY.length + 1) : null));
  const isDiyId = (v) => typeof v === 'string' && /^[A-Za-z0-9_\-.:]{1,64}$/.test(v) && v !== '__proto__' && v !== 'constructor' && v !== 'prototype';
  function cleanDiyPicks(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [slotId, p] of Object.entries(raw)) {
      if (Object.keys(out).length >= DIY_SLOT_LIMIT) break;
      if (!isDiyId(slotId) || !p || typeof p !== 'object' || Array.isArray(p) || !isDiyId(p.charId)) continue;
      const pick = { charId: p.charId };
      if (Number.isInteger(p.skillIndex) && p.skillIndex >= 0 && p.skillIndex <= 9) pick.skillIndex = p.skillIndex;
      if (isDiyId(p.uniEquipId)) pick.uniEquipId = p.uniEquipId;
      else if (p.uniEquipId === null) pick.uniEquipId = null;
      out[slotId] = pick;
    }
    return out;
  }
  function normalizeDiyStored(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out = { v: 1, picks: cleanDiyPicks(raw.picks) };
    if (Array.isArray(raw.cleared)) {
      const cleared = [...new Set(raw.cleared.filter((x) => typeof x === 'string'))].slice(0, DIY_SLOT_LIMIT);
      if (cleared.length) out.cleared = cleared;
    }
    return out;
  }
  function normalizeDiyCloud(payload) {
    const byKey = {};
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      if (payload.v === 2 && payload.byKey && typeof payload.byKey === 'object' && !Array.isArray(payload.byKey)) {
        for (const [suffix, value] of Object.entries(payload.byKey)) {
          if (suffix !== '' && !/^[A-Za-z0-9._-]{1,64}$/.test(suffix)) continue;
          const norm = normalizeDiyStored(value);
          if (norm) byKey[suffix] = norm;
        }
      } else if (Object.hasOwn(payload, 'picks')) {
        const norm = normalizeDiyStored(payload);
        if (norm) byKey[''] = norm;
      }
    }
    return { v: 2, byKey };
  }
  function scanLocalDiyKeys() {
    const keys = new Set([DIY_PREF_KEY]);
    try {
      const len = Number(localStorage.length) || 0;
      for (let i = 0; i < len; i++) {
        const k = typeof localStorage.key === 'function' ? localStorage.key(i) : null;
        if (typeof k === 'string' && diySuffixOfKey(k) != null) keys.add(k);
      }
    } catch { /* ignore */ }
    return keys;
  }
  function readLocalDiyCloud() {
    const byKey = {};
    for (const key of scanLocalDiyKeys()) {
      let raw = null;
      try { raw = localStorage.getItem(key); } catch { raw = null; }
      if (raw == null) continue;
      let parsed;
      try { parsed = JSON.parse(raw); } catch { continue; }
      const norm = normalizeDiyStored(parsed);
      if (norm) byKey[diySuffixOfKey(key)] = norm;
    }
    return { v: 2, byKey };
  }
  function writeDiyCloudToLocal(cloud, { keepLocalOnly = false } = {}) {
    const byKey = cloud && cloud.byKey ? cloud.byKey : {};
    for (const [suffix, value] of Object.entries(byKey)) {
      try { localStorage.setItem(diyEntryKey(suffix), JSON.stringify(value)); } catch { /* ignore */ }
    }
    if (!keepLocalOnly) {
      for (const key of scanLocalDiyKeys()) {
        const suffix = diySuffixOfKey(key);
        if (suffix != null && !Object.hasOwn(byKey, suffix)) { try { localStorage.removeItem(key); } catch { /* ignore */ } }
      }
    }
  }
  function clearLocalDiyKeys() {
    for (const key of scanLocalDiyKeys()) {
      const suffix = diySuffixOfKey(key);
      if (suffix) { try { localStorage.removeItem(key); } catch { /* ignore */ } }
    }
  }
  const prefVersions = {};
  const pushTimers = {};
  /** 本机有尚未成功上云的修改：拉取 / 轮询都不能用旧云端值覆盖它。 */
  const localDirty = {};
  /** 每次本机写入递增；在途 PUT 返回时若已有更新的写入，不清 dirty、继续推送。 */
  const writeSeq = {};
  /** 本进程里有 PUT 在途的 domain。 */
  const pushing = {};
  /** 上一次与云端一致的那份载荷（按 domain）：version_conflict 时用来做三方合并，不丢另一台设备的改动。 */
  const lastSynced = {};
  let lastAccountId = null;
  let syncReady = false;
  let applyingRemote = false;
  // 同步状态：idle | syncing | error
  let syncState = 'idle';
  let lastSyncAt = 0;
  let syncMinUntil = 0;
  function setSyncState(s) {
    if (s === 'syncing') {
      syncState = 'syncing';
      syncMinUntil = Date.now() + 700; // 至少显示 0.7 秒，避免一闪而过
      renderSyncLine();
      return;
    }
    if (s === 'idle') {
      lastSyncAt = Date.now();
      const wait = Math.max(0, syncMinUntil - Date.now());
      if (wait > 0) { setTimeout(() => { syncState = 'idle'; renderSyncLine(); }, wait); }
      else { syncState = 'idle'; renderSyncLine(); }
      return;
    }
    syncState = s;
    renderSyncLine();
  }
  function renderSyncLine() {
    const el = document.getElementById('mm-acc-sync');
    if (!el) return;
    if (!state.user) { el.textContent = ''; return; }
    if (syncState === 'syncing') { el.style.color = '#9fb4b8'; el.textContent = '同步中…'; return; }
    if (syncState === 'error') { el.style.color = '#ffb4a8'; el.textContent = '同步失败'; return; }
    const t = new Date(lastSyncAt || Date.now());
    const hh = String(t.getHours()).padStart(2, '0');
    const mm = String(t.getMinutes()).padStart(2, '0');
    el.style.color = '#7ff0cf';
    el.textContent = '已同步 · ' + hh + ':' + mm;
  }

  /** 空载荷：null / {} / [] （用于判断“云端空白”和“本地没东西可合并”） */
  const isEmptyPref = (v) => v == null || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) || (Array.isArray(v) && v.length === 0);
  const cloneJson = (v) => { try { return JSON.parse(JSON.stringify(v)); } catch { return v; } };
  const isV2Loadout = (p) => !!(p && typeof p === 'object' && !Array.isArray(p) && p.v === 2 && p.byChar && typeof p.byChar === 'object' && !Array.isArray(p.byChar));
  const valJson = (v) => { try { return JSON.stringify(v); } catch { return ''; } };
  /** 公告已读是一组指纹：只保留字符串、去重，最多 500 条（客户端同为 500 上限）。 */
  function normalizeAnnReadIds(v) {
    const arr = Array.isArray(v) ? v : [];
    const out = [];
    for (const x of arr) if (typeof x === 'string' && x && !out.includes(x)) out.push(x);
    return out.length > 500 ? out.slice(-500) : out;
  }
  function unionAnnReadIds(a, b) {
    return normalizeAnnReadIds([...normalizeAnnReadIds(a), ...normalizeAnnReadIds(b)]);
  }
  /**
   * 另一台设备先写了一步时，把本机相对上次同步的改动叠到服务端那份上（按干员 / 按 charId），
   * 这样本机刚改的技能会生效，另一台设备改的其它干员也不会被覆盖。
   * 公告已读没有「删除已读」语义，合并取并集，避免一台设备读过的公告被另一台设备覆盖回未读。
   */
  function mergeLoadout(domain, serverPayload, localPayload, basePayload) {
    if (domain === 'annSeen') return unionAnnReadIds(serverPayload, localPayload);
    if (domain === 'diy') {
      const S = normalizeDiyCloud(serverPayload), L = normalizeDiyCloud(localPayload), B = normalizeDiyCloud(basePayload);
      const mergeEntry = (sEntry, lEntry, bEntry) => {
        if (!sEntry) return lEntry || null;
        if (!lEntry) return bEntry ? null : sEntry;
        if (!bEntry) return lEntry;
        const sp = sEntry.picks || {}, lp = lEntry.picks || {}, bp = bEntry.picks || {};
        const picks = { ...sp };
        for (const k of Object.keys(bp)) if (!Object.hasOwn(lp, k)) delete picks[k];
        for (const [k, v] of Object.entries(lp)) if (!Object.hasOwn(bp, k) || valJson(bp[k]) !== valJson(v)) picks[k] = v;
        const cleared = new Set(Array.isArray(sEntry.cleared) ? sEntry.cleared : []);
        const bc = new Set(Array.isArray(bEntry.cleared) ? bEntry.cleared : []);
        const lc = new Set(Array.isArray(lEntry.cleared) ? lEntry.cleared : []);
        for (const c of bc) if (!lc.has(c)) cleared.delete(c);
        for (const c of lc) if (!bc.has(c)) cleared.add(c);
        const out = { v: 1, picks: cleanDiyPicks(picks) };
        if (cleared.size) out.cleared = [...cleared].slice(0, DIY_SLOT_LIMIT);
        return out;
      };
      const outBy = {};
      for (const suffix of new Set([...Object.keys(S.byKey), ...Object.keys(L.byKey), ...Object.keys(B.byKey)])) {
        const entry = mergeEntry(S.byKey[suffix], L.byKey[suffix], B.byKey[suffix]);
        if (entry) outBy[suffix] = entry;
      }
      return { v: 2, byKey: outBy };
    }
    if (domain !== 'loadout' || !isV2Loadout(serverPayload) || !isV2Loadout(localPayload)) return localPayload;
    const baseBy = isV2Loadout(basePayload) ? basePayload.byChar : null;
    const localBy = localPayload.byChar;
    const outBy = { ...serverPayload.byChar };
    if (baseBy) {
      for (const k of Object.keys(baseBy)) if (!Object.hasOwn(localBy, k)) delete outBy[k];
      for (const [k, v] of Object.entries(localBy)) {
        if (!Object.hasOwn(baseBy, k) || valJson(baseBy[k]) !== valJson(v)) outBy[k] = v;
      }
    } else {
      for (const [k, v] of Object.entries(localBy)) outBy[k] = v;
    }
    const baseOps = isV2Loadout(basePayload) && basePayload.ops && typeof basePayload.ops === 'object' ? basePayload.ops : null;
    const localOps = localPayload.ops && typeof localPayload.ops === 'object' ? localPayload.ops : {};
    const outOps = { ...(serverPayload.ops && typeof serverPayload.ops === 'object' ? serverPayload.ops : {}) };
    if (baseOps) {
      for (const k of Object.keys(baseOps)) if (!Object.hasOwn(localOps, k)) delete outOps[k];
      for (const [k, v] of Object.entries(localOps)) {
        if (!Object.hasOwn(baseOps, k) || valJson(baseOps[k]) !== valJson(v)) outOps[k] = v;
      }
    } else {
      for (const [k, v] of Object.entries(localOps)) outOps[k] = v;
    }
    const out = { ...localPayload, byChar: outBy };
    if (Object.keys(outOps).length || localPayload.ops != null) out.ops = outOps;
    return out;
  }

  async function pullPrefs() {
    const me = state.user && state.user.id;
    if (!me) return;
    try {
      const r = await api('/api/prefs');
      if (!r.body || !r.body.ok) return;
      // 请求期间换了账号：旧账号的响应绝不能落进当前账号 / 本机设置
      if (!state.user || state.user.id !== me) return;
      // 换账号：清掉上一个账号的版本号与待推送标记（首次拉取前的本机编辑仍保留）
      if (lastAccountId && lastAccountId !== me) {
        for (const d of Object.keys(prefVersions)) delete prefVersions[d];
        for (const d of Object.keys(localDirty)) delete localDirty[d];
        for (const d of Object.keys(writeSeq)) delete writeSeq[d];
        for (const d of Object.keys(pushing)) delete pushing[d];
        for (const d of Object.keys(lastSynced)) delete lastSynced[d];
        for (const d of Object.keys(pushTimers)) { clearTimeout(pushTimers[d]); delete pushTimers[d]; }
        syncReady = false;
      }
      lastAccountId = me;
      const domains = r.body.domains || {};
      const merge = {};
      const recover = [];
      applyingRemote = true;
      try {
        for (const [domain, key] of Object.entries(PREF_MAP)) {
          const rec = domains[domain];
          if (rec) prefVersions[domain] = Number(rec.version) || 0;
          let localVal = null;
          let raw = null;
          try { raw = localStorage.getItem(key); localVal = raw == null ? null : JSON.parse(raw); } catch { localVal = null; }
          // 公告已读：云端 + 本机取并集（换设备 / 重新登录 / 拉取期间刚读了公告都不丢，也不把已读覆盖回未读）
          if (domain === 'annSeen' && rec) {
            const serverIds = normalizeAnnReadIds(rec.payload);
            const merged = unionAnnReadIds(serverIds, localVal);
            try { localStorage.setItem(key, JSON.stringify(merged)); } catch { /* 忽略 */ }
            lastSynced[domain] = cloneJson(serverIds);
            if (localDirty[domain] || valJson(merged) !== valJson(serverIds)) recover.push(domain);
            continue;
          }
          // 本机刚改过还没推上云（例如登录后 /api/prefs 返回前就改了）：保留本机，等这次拉取结束后推送
          if (localDirty[domain]) { recover.push(domain); continue; }
          if (domain === 'diy') {
            const localCloud = readLocalDiyCloud();
            const localKeys = Object.keys(localCloud.byKey);
            if (rec) {
              const cloud = normalizeDiyCloud(rec.payload);
              const serverKeys = Object.keys(cloud.byKey);
              if (!serverKeys.length && localKeys.length) { recover.push(domain); continue; }
              applyingRemote = true;
              try {
                writeDiyCloudToLocal(cloud, { keepLocalOnly: true });
                for (const suffix of localKeys) {
                  if (Object.hasOwn(cloud.byKey, suffix)) continue;
                  try { localStorage.setItem(diyEntryKey(suffix), JSON.stringify(localCloud.byKey[suffix])); } catch { /* ignore */ }
                }
              } finally { applyingRemote = false; }
              lastSynced[domain] = cloneJson(rec.payload);
              // 旧云端只存过默认版本：本机其它版本的自选编队不能丢，保留并作为并集推回云端。
              if (localKeys.some((suffix) => !Object.hasOwn(cloud.byKey, suffix))) recover.push(domain);
              continue;
            }
            if (localKeys.length) merge[domain] = { payload: localCloud };
            continue;
          }
          if (rec) {
            // 云端是空白、本机有数据：保留本机并回填云端（避免换设备/清缓存后看到空白）
            if ((domain === 'loadout' || domain === 'skins') && isEmptyPref(rec.payload) && !isEmptyPref(localVal)) {
              recover.push(domain);
              continue;
            }
            try { localStorage.setItem(key, JSON.stringify(rec.payload)); } catch { /* 忽略 */ }
            lastSynced[domain] = cloneJson(rec.payload);
          } else if (domain === 'annSeen') {
            const ids = normalizeAnnReadIds(localVal);
            if (ids.length) {
              try { localStorage.setItem(key, JSON.stringify(ids)); } catch { /* 忽略 */ }
              merge[domain] = { payload: ids };
            }
          } else if (domain === 'card') {
            // 名片干员：账号云端还没有名片时，不要把本机名片合并进账号。本机可能是上一个账号 / 上一台设备残留的
            // （玩家反馈：进入第三期下半房间，名片是第一期的红豆）—— 账号的空白就是「默认」，不是「采用本机」。
            // 清掉本机值，游戏页的 bridge 会把 cardStore 重读为 ''，随后 room.card 把名片恢复成默认。
            try { localStorage.removeItem(key); } catch { /* ignore */ }
          } else if (localVal != null && !isEmptyPref(localVal)) {
            // 只把非空的本地数据合并上云；空数据不该生成一条空白记录
            merge[domain] = { payload: localVal };
          }
        }
      } finally { applyingRemote = false; }
      // ★ 2026-12-02：云端数据已写回 localStorage，通知游戏页面重读。
      //   不广播的话，各 store 仍是模块加载时那份旧值 —— 换设备后界面看不到云端的设置。
      try { window.dispatchEvent(new Event('sp-prefs-pulled')); } catch { /* ignore */ }
      if (Object.keys(merge).length) {
        const m = await api('/api/prefs/merge', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ domains: merge }),
        });
        const res = (m.body && m.body.result) || {};
        for (const [domain, v] of Object.entries(res)) {
          if (v && v.version) prefVersions[domain] = v.version;
          if (v && v.merged && merge[domain]) lastSynced[domain] = cloneJson(merge[domain].payload);
        }
      }
      syncReady = true;
      const pushSet = new Set([...recover, ...Object.keys(localDirty)]);
      for (const domain of pushSet) schedulePush(domain);
    } catch { /* 离线时保持本地 */ }
  }

  // ★ 2026-12-02 多设备即时同步：每 20 秒问一次「我的设置版本变了吗」。
  //   变了就只拉那一个 domain、落盘，再发 sp-prefs-pulled 让游戏的 store 重读。
  //   自己刚推上去的版本号已经记在 prefVersions 里，所以不会自己拉自己。
  //   本机还有未推送 / 在途写入的 domain 不拉（否则会覆盖刚改的设置并把它推回游戏服）。
  async function pollPrefVersions() {
    if (!state.user || applyingRemote) return;
    const me = state.user.id;
    try {
      const r = await api('/api/prefs/versions');
      if (!r.body || !r.body.ok) return;
      if (!state.user || state.user.id !== me || applyingRemote) return;
      const remote = r.body.versions || {};
      const changed = [];
      for (const [domain, v] of Object.entries(remote)) {
        if (!PREF_MAP[domain]) continue;
        if (localDirty[domain] || pushing[domain]) continue;
        if (Number(v) > Number(prefVersions[domain] || 0)) changed.push(domain);
      }
      if (!changed.length) return;
      let touched = false;
      for (const domain of changed) {
        const g = await api('/api/prefs/' + domain);
        if (!g.body || !g.body.ok) continue;
        if (!state.user || state.user.id !== me) return;
        // 拉取期间玩家又在本机改了这个 domain：保留本机编辑（它的推送会处理版本）
        if (localDirty[domain] || pushing[domain]) continue;
        const key = PREF_MAP[domain];
        let payload = g.body.payload;
        let needPush = false;
        if (domain === 'diy') {
          const cloud = normalizeDiyCloud(payload);
          applyingRemote = true;
          try { writeDiyCloudToLocal(cloud); } finally { applyingRemote = false; }
          prefVersions[domain] = Number(g.body.version || remote[domain] || 0);
          lastSynced[domain] = cloneJson(g.body.payload);
          touched = true;
          continue;
        }
        if (domain === 'annSeen') {
          let localVal = null;
          try { const raw = localStorage.getItem(key); localVal = raw == null ? null : JSON.parse(raw); } catch { localVal = null; }
          const remoteIds = normalizeAnnReadIds(g.body.payload);
          payload = unionAnnReadIds(localVal, remoteIds);
          needPush = valJson(payload) !== valJson(remoteIds);
        }
        applyingRemote = true;
        try { localStorage.setItem(key, JSON.stringify(payload)); } finally { applyingRemote = false; }
        prefVersions[domain] = Number(g.body.version || remote[domain] || 0);
        lastSynced[domain] = cloneJson(g.body.payload);
        touched = true;
        if (needPush) {
          localDirty[domain] = true;
          writeSeq[domain] = (writeSeq[domain] || 0) + 1;
          schedulePush(domain);
        }
      }
      if (touched) { try { window.dispatchEvent(new Event('sp-prefs-pulled')); } catch { /* ignore */ } }
    } catch { /* 离线 / 未登录时静默 */ }
  }
  if (!window.__spPrefsPollStarted) {
    window.__spPrefsPollStarted = true;
    setInterval(pollPrefVersions, 20_000);
  }

  function schedulePush(domain, delay = 800) {
    if (applyingRemote) return;
    if (!syncReady || !state.user) return;
    const key = PREF_MAP[domain];
    if (!key) return;
    clearTimeout(pushTimers[domain]);
    pushTimers[domain] = setTimeout(() => { delete pushTimers[domain]; void pushDomain(domain); }, delay);
  }

  /**
   * Push one domain's current local payload.
   *
   * 409 分两种，处理完全不同（维护者 2026-12-23：玩家反馈在调配里改了干员技能，游玩时没有变）：
   *   * version_conflict —— 另一台设备 / 另一个标签页先写了一步。本机刚做的是玩家最新的明确操作，
   *     必须以服务端的新版本号为基准把本机载荷再推一次（不是拿旧云端覆盖本机！）。
   *     以前所有 409 都把旧云端写回 localStorage 并广播 sp-prefs-pulled，store 于是变成旧技能，
   *     installLoadoutSync 又把旧技能发回游戏服，覆盖掉玩家刚改好的 seat.loadout。
   *   * mass_removal_guard —— 条目大幅减少（如「全部恢复默认」）。这是服务端要求显式确认的闸门：
   *     玩家确认后用 force: true 重推；取消才采纳云端那份并广播（界面回到云端状态）。
   */
  async function pushDomain(domain, { force = false, attempt = 0 } = {}) {
    if (applyingRemote || !state.user || !syncReady) return;
    const key = PREF_MAP[domain];
    if (!key) return;
    let payload;
    if (domain === 'diy') {
      payload = readLocalDiyCloud();
      if (!Object.keys(payload.byKey).length) { localDirty[domain] = false; return; }
    } else {
      let raw = null;
      try { raw = localStorage.getItem(key); } catch { raw = null; }
      if (raw == null) { localDirty[domain] = false; return; }
      try { payload = JSON.parse(raw); } catch { return; }
    }
    // ★ 本服 2026-11-01：空载荷**默认不推**，别让「清浏览器数据」变成「删云端记录」。
    // 以前只挡 raw == null，`{}` / `[]` 照样 PUT 上去，于是玩家清一次缓存 → 本地空 → 一登录
    // 就把云端的 111 个干员皮肤选择覆盖成 {}（2026-11-01 实测事故）。
    //
    // 但有两种空是**玩家主动清出来的**，必须放行，否则云端那份永远删不掉、下次 pullPrefs 又拉回本地：
    //   ownership（notOwned 全空）、diy（自选全空）—— 玩家确实可以把它们清到一个不剩。
    // skins 的主动清空由 ui/loadoutSync.js 的 `prepare(fromEdit)` 自己放行（那条走 WebSocket），这里不重复。
    // 真要一次清空全部云端数据，用账号面板的「重置云端数据」（/api/prefs/reset，有确认框）。
    if (isEmptyPref(payload) && domain !== 'ownership' && domain !== 'diy') { localDirty[domain] = false; return; }
    const seqAtSend = writeSeq[domain] || 0;
    pushing[domain] = true;
    let scheduleRetry = false;
    let retryDelay = 3000 * (attempt + 1);
    try {
      setSyncState('syncing');
      const body = { payload, baseVersion: prefVersions[domain] || 0 };
      if (force) body.force = true;
      const r = await api('/api/prefs/' + domain, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      if (r.status === 200 && r.body && r.body.ok) {
        prefVersions[domain] = Number(r.body.version) || prefVersions[domain] || 0;
        lastSynced[domain] = cloneJson(payload);
        if ((writeSeq[domain] || 0) === seqAtSend) localDirty[domain] = false;
        else schedulePush(domain); // 推送期间又改了一次：还要再推最新值
        setSyncState('idle');
        return;
      }
      if (r.status === 409 && r.body && r.body.server) {
        const server = r.body.server;
        prefVersions[domain] = Number(server.version) || prefVersions[domain] || 0;
        const why = r.body.error;
        if (why === 'version_conflict') {
          if (attempt < 3) {
            // 重置云端的合并：以服务端新版本为底，叠上本机相对上次同步的改动，再推一次
            let latest = payload;
            if (domain === 'diy') latest = readLocalDiyCloud();
            else { try { const lr = localStorage.getItem(key); if (lr != null) latest = JSON.parse(lr); } catch { /* keep payload */ } }
            const merged = mergeLoadout(domain, server.payload, latest, lastSynced[domain]);
            if (valJson(merged) !== valJson(latest)) {
              applyingRemote = true;
              try {
                if (domain === 'diy') writeDiyCloudToLocal(merged);
                else localStorage.setItem(key, JSON.stringify(merged));
              } finally { applyingRemote = false; }
              try { window.dispatchEvent(new Event('sp-prefs-pulled')); } catch { /* ignore */ }
            }
            pushing[domain] = false;
            await pushDomain(domain, { force, attempt: attempt + 1 });
            return;
          }
          // 连续冲突（极少）：最后采纳服务端，避免两端无限互推
          applyingRemote = true;
          try {
            if (domain === 'diy') writeDiyCloudToLocal(normalizeDiyCloud(server.payload));
            else localStorage.setItem(key, JSON.stringify(server.payload));
          } finally { applyingRemote = false; }
          lastSynced[domain] = cloneJson(server.payload);
          localDirty[domain] = false;
          setSyncState('idle');
          try { window.dispatchEvent(new Event('sp-prefs-pulled')); } catch { /* ignore */ }
          return;
        }
        if (why === 'mass_removal_guard') {
          let ok = false;
          try {
            ok = typeof window.confirm === 'function'
              ? window.confirm('当前设置比云端保存的少了较多条目（例如「全部恢复默认」）。确定要用本机设置覆盖云端吗？')
              : false;
          } catch { ok = false; }
          if (ok) {
            pushing[domain] = false;
            await pushDomain(domain, { force: true, attempt: attempt + 1 });
            return;
          }
          applyingRemote = true;
          try {
            if (domain === 'diy') writeDiyCloudToLocal(normalizeDiyCloud(server.payload));
            else localStorage.setItem(key, JSON.stringify(server.payload));
          } finally { applyingRemote = false; }
          lastSynced[domain] = cloneJson(server.payload);
          localDirty[domain] = false;
          setSyncState('idle');
          try { window.dispatchEvent(new Event('sp-prefs-pulled')); } catch { /* ignore */ }
          return;
        }
      }
      // 其它失败（5xx / 429 / 网络）：保留本机编辑并稍后重试，绝不把本机改动静默改回旧值
      setSyncState('error');
      if (attempt < 3 && r.status !== 400 && r.status !== 403 && r.status !== 404) scheduleRetry = true;
    } catch {
      setSyncState('error');
      if (attempt < 3) scheduleRetry = true;
    } finally {
      pushing[domain] = false;
    }
    if (scheduleRetry && (writeSeq[domain] || 0) === seqAtSend && !pushTimers[domain]) {
      pushTimers[domain] = setTimeout(() => { delete pushTimers[domain]; void pushDomain(domain, { force, attempt: attempt + 1 }); }, retryDelay);
    }
  }

  // 监听本地写入：账号登录后，账号域数据自动同步到云端
  if (!window.__mmPrefHook) {
    window.__mmPrefHook = true;
    const rawSet = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      rawSet.call(this, key, value);
      try {
        if (typeof key === 'string' && key.startsWith(DIY_PREF_KEY + '.') && !KEY_DOMAIN[key]) KEY_DOMAIN[key] = 'diy';
        const dom = KEY_DOMAIN[key];
        if (!applyingRemote && this === localStorage && dom && state.user) {
          localDirty[dom] = true;
          writeSeq[dom] = (writeSeq[dom] || 0) + 1;
          schedulePush(dom);
        }
      } catch { /* 忽略 */ }
    };
  }

  async function boot() {
    // hello 里只发纯昵称：四位代码只用于 DOCTOR # 显示，不进入玩家名字
    if (!window.__mmWsTag) {
      window.__mmWsTag = true;
      const rawSend = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        try {
          if (typeof data === 'string' && data.indexOf('"hello"') >= 0) {
            const msg = JSON.parse(data);
            if (msg && msg.t === 'hello') {
              let dirty = false;
              if (typeof msg.name === 'string') {
                const plain = msg.name.replace(/#[0-9]{4}\s*$/, '').trim();
                if (plain && plain !== msg.name) { msg.name = plain.slice(0, 12); dirty = true; }
              }
              const tag = window.__SP_ACCOUNT_TAG;
              if (tag && /^[0-9]{4}$/.test(tag) && msg.tag !== tag) { msg.tag = tag; dirty = true; }
              if (dirty) data = JSON.stringify(msg);
            }
          }
        } catch { /* 原样发送 */ }
        return rawSend.call(this, data);
      };
    }
    // 同步锁定：在 /me 返回前先隐藏代号框/开始按钮，避免页面先显示旧界面被点击进入
    const cs0 = findCallsign();
    if (cs0) {
      setLabelVisible(fieldLabelOf(cs0), false);
      const b0 = fieldBoxOf(cs0);
      if (b0) b0.style.display = 'none';
    }
    setStartEnabled(false);
    // 认证状态未知时拦截「开始」点击（连点也进不去）
    document.addEventListener('click', (e) => {
      if (state.authReady) return;
      const btn = e.target && e.target.closest ? e.target.closest('button') : null;
      if (btn && /开始/.test((btn.textContent || '').trim())) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, true);

    // 旧缓存自检已移除（2026-10-26）：它检查 /js/screens/lobby.js 里是否含 'accountTag'，
    // 但整个项目从来没有写入过这个标记，于是**每次进入页面都判定「脚本是旧版」并强制
    // location.reload() 一次**。后果不只是多刷一次：
    //   第 1 次加载读走 sessionStorage 里的 mm.pendingRoom（跨节点加入/观战的目标房间）并删除，
    //   第 2 次加载读不到它 —— 玩家在「加入同盟 / 观战」跨节点后必须再输一次房间号。
    // 页面本身已有 buildGuard 负责「服务端换版后刷新」，不需要这层失效的自检。

    try {
      const r = await api('/api/auth/me');
      if (r.status === 200 && r.body && r.body.user) {
        state.user = r.body.user;
        // ★ 2026-10-31：**这一行每次刷新都会跑**，写 `|| null` 会把
        //   ui/adminTools.js 从 sessionStorage 恢复出来的兑换令牌清掉 ——
        //   表现为「验证成功 -> 刷新 -> 又要输码」。必须保留已有值。
        window.__SP_ADMIN_TOKEN = r.body.adminToken || window.__SP_ADMIN_TOKEN || null;
        window.__SP_ACCOUNT_TOKEN = r.body.userToken || null;
        try { window.dispatchEvent(new Event('sp-account-token')); } catch { /* ignore */ }
        pullPrefs();
        void autoRotateTitle();
        // 账号代码持久化：大厅/房间的 DOCTOR # 直接读它
        try {
          if (state.user.tag) localStorage.setItem('mm.tag', String(state.user.tag));
          if (state.user.nickname) localStorage.setItem('mm.name', state.user.nickname);
          if (state.user.nickname) localStorage.setItem('sp.name', state.user.nickname);
        } catch { /* 隐私模式 */ }
      } else clearAccountCache({ keepAnnRead: true });
    } catch { clearAccountCache({ keepAnnRead: true }); }
    state.authReady = true;
    // ★ 2026-11-16（维护者反馈「点游客访问应该跳到原版输入名字的界面，但现在没有」）：
    //   第一屏（public/js/screens/authGate.js）点「游客访问」时只写了 sessionStorage 的
    //   `sp.authGate.guest`，本文件的 `state.guest` 是内存态、没人同步 —— 于是这一页仍然按
    //   「未登录」渲染（代号框隐藏、开始按钮灰着），玩家看到的就是「停在登录界面」。
    //   这里在启动时读一次那个标记，让游客态从第一屏接过来（渲染出来就是原版的代号输入 + 开始）。
    try { state.guest = sessionStorage.getItem('sp.authGate.guest') === '1'; } catch { /* 隐私模式 */ }
    const anchor = anchorOf(findCallsign());
    if (anchor && !document.getElementById('mm-acc-wrap')) build(anchor);
    render();

    // ★ 2026-11-16（维护者）：登录/注册搬去游戏客户端的第一屏之后，登录是在**那边的组件**里完成的
    //   （public/js/screens/authGate.js adoptAuth），本文件不会走 doAuth 的赋值路径 —— 于是上面那次
    //   /me 拿到的仍是「未登录」，state.user 空着，这一页会一直停在「登录 / 注册 ›」，开始按钮永远是灰的。
    //   第一屏登录成功会派发 `sp-account-token`（adoptAuth 里那一次），这里接住它，把账号态补回来。
    window.addEventListener('sp-account-token', () => {
      if (state.user) { render(); return; }
      void (async () => {
        try {
          const r = await api('/api/auth/me');
          if (r.status === 200 && r.body && r.body.user) {
            state.user = r.body.user;
            window.__SP_ACCOUNT_TOKEN = r.body.userToken || window.__SP_ACCOUNT_TOKEN || null;
            try { if (state.user.tag) localStorage.setItem('mm.tag', String(state.user.tag)); } catch { /* 隐私模式 */ }
            pullPrefs();
            render();
            void autoRotateTitle();
          }
        } catch { /* 忽略：下一次事件/刷新还有机会 */ }
      })();
    });

    // ★ 2026-11-16：登录闸门（第一屏）走完时广播 `sp-auth-gate-done`。
    //   游客访问 → 本页要切到「代号 + 开始」（原版那一屏）；登录/注册成功 → 补账号态。
    window.addEventListener('sp-auth-gate-done', (ev) => {
      const how = ev && ev.detail ? ev.detail.how : null;
      if (how === 'guest') {
        state.guest = true;
        render();
        return;
      }
      if (how === 'login' || how === 'register') {
        // adoptAuth 已经写了全局量并派发过 sp-account-token；这里只补 state.user（万一那次 /me 还没回来）
        if (!state.user) {
          void (async () => {
            try {
              const r = await api('/api/auth/me');
              if (r.status === 200 && r.body && r.body.user) { state.user = r.body.user; render(); void autoRotateTitle(); }
            } catch { /* ignore */ }
          })();
        } else render();
      }
    });

    // 首次设置代号：点「开始」前自动保存并追加 #代码
    document.addEventListener('click', async (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('button') : null;
      if (!btn || !/开始/.test((btn.textContent || '').trim())) return;
      // ★ 2026-10-28：只在【标题页】拦截。
      //
      //   房间里的「开始模拟」按钮同样含「开始」两个字，以前也被这个监听抓住，
      //   于是它跑到标题页去找代号输入框 —— 房间里根本没有那个 input，
      //   取到空字符串后弹 alert('请输入博士代号')，玩家点了开始却只看到这句话，
      //   根本不知道该怎么办（反馈截图：已经在 4 人房里、点开始模拟弹这个框）。
      //
      //   代号只在标题页设置；房间里的开始按钮交给游戏自己的流程。
      if (!titleScreen()) return;
      if (state.user && state.user.nickname) {
        // 代号框保持显示「名字#四位代号」（由标题页组件负责）；这里只把**昵称**写进本地草稿，
        // 大厅 / 后续会话用昵称，不带 #代号。
        const nm2 = String(state.user.nickname || state.user.titleName || state.user.name || '').replace(/#\d{4}\s*$/, '').trim();
        try {
          if (nm2) localStorage.setItem('sp.name', nm2);      // 标题/大厅只显示昵称
          if (state.user.tag) localStorage.setItem('mm.tag', String(state.user.tag));
        } catch { /* 隐私模式 */ }
        return;
      }
      if (!state.user) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const input = findCallsign();
      const val = (input && input.value ? input.value : '').trim();
      // 与服务端 matchmaker/account.cjs 的 checkNickname 保持一致（按显示宽度，8 汉字 / 16 英文）
      const bad = nickProblem(val);
      if (bad) { alert(bad); if (input) input.focus(); return; }
      const r = await api('/api/auth/set-name', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nickname: val }),
      });
      if (!r.body || !r.body.ok) {
        alert(r.body && r.body.error === 'invalid_nickname' ? NICK_RULE : '代号保存失败，请稍后重试');
        return;
      }
      state.user = r.body.user;
      if (input) input.value = state.user.titleName || state.user.nickname || state.user.name;
      window.__SP_ACCOUNT_TOKEN = r.body.userToken || window.__SP_ACCOUNT_TOKEN || null;
      window.__SP_ADMIN_TOKEN = r.body.adminToken || window.__SP_ADMIN_TOKEN || null;
      window.__SP_ACCOUNT_TAG = state.user && state.user.tag ? String(state.user.tag) : null;
      if (state.user && state.user.tag) {
        try { localStorage.setItem('mm.tag', String(state.user.tag)); } catch { /* ignore */ }
        try { localStorage.setItem('mm.name', state.user.nickname || ''); } catch { /* ignore */ }
        try { localStorage.setItem('sp.name', state.user.nickname || ''); } catch { /* ignore */ }
        try { window.dispatchEvent(new Event('sp-account-token')); } catch { /* ignore */ }
      }
      render();
      btn.click();
    }, true);

    setInterval(() => {
      const a2 = anchorOf(findCallsign());
      if (a2 && !document.getElementById('mm-acc-wrap')) { build(a2); render(); }
      else render();
    }, 1500);
    setInterval(() => { void autoRotateTitle(); }, TITLE_ROTATE_INTERVAL_MS);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
