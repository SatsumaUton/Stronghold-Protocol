// matchmaker/settings.cjs — 账号级「本机设置」的云同步（维护者 2026-12-02）。
//
// 背景：干员调配（LOADOUT_PREF）、干员持有、自选编队这些设置一直只存在浏览器
//   localStorage（`sp.pref.<key>`，见 public/js/store.js savePref）。换一台设备登录同一账号，
//   读到的永远是那台设备自己的（或空的）—— 玩家反馈「换设备后干员调配没同步」。
//
// 设计：
//   · 存**账号**维度，不存会话维度。一个账号一台记录，多设备共享。
//   · 每个 key 存一份 `{ value, rev, updated_at, device }`。
//     rev 是单调递增的版本号：客户端提交时带 `baseRev`，
//       - 与服务器当前 rev 相同 → 接受，rev+1（正常的“我改完推上去”）
//       - 不同 → 409，并把服务器当前的整份返回，客户端据此决定（默认：服务器赢，
//         因为“换设备”场景下新设备是空的，旧设备的改动更有价值）
//     这样两台设备同时改不会静默丢数据。
//   · 只允许白名单 key（下面 KEYS）。不放任意 key 进来，避免变成通用 blob 存储。
//   · 单条上限 256 KB（干员调配的完整快照大约 20–60 KB）。
const MAX_BYTES = 256 * 1024;

/** 允许云同步的设置 key（与客户端 sp.pref.<key> 的 <key> 一一对应）。 */
const KEYS = new Set([
  'loadout',          // 干员调配：entries / ops / byChar
  'ownership',        // 干员持有（notOwned / notOwnedChars）
  'diy',              // 自选编队
  'skins',            // 干员皮肤（本机导入的）
  'card',             // 名片干员
]);

function allowedKey(k) {
  return typeof k === 'string' && KEYS.has(k);
}

/** 建表（幂等）。由 account.cjs 的 ensureSchema 之后调用。 */
async function ensureSchema(db) {
  const c = await db.getConnection();
  try {
    await c.query(`CREATE TABLE IF NOT EXISTS account_settings (
      account_id BIGINT UNSIGNED NOT NULL,
      k VARCHAR(32) NOT NULL,
      v LONGTEXT NOT NULL,
      rev INT UNSIGNED NOT NULL DEFAULT 1,
      device CHAR(64) NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (account_id, k)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  } finally { c.release(); }
}

/**
 * 处理 /api/settings 的请求。返回 true 表示已处理（调用方直接 return）。
 * @param {{ req: any, res: any, url: URL, method: string, db: () => any, currentUser: (req:any)=>Promise<any>, json: (res:any, code:number, body:any)=>void }} o
 */
async function handle({ req, res, pathname, method, db, currentUser, json }) {
  if (!pathname.startsWith('/api/settings')) return false;
  const user = await currentUser(req);
  if (!user) { json(res, 401, { ok: false, error: 'login required' }); return true; }

  // GET /api/settings —— 取回这个账号的全部设置
  if (method === 'GET' && pathname === '/api/settings') {
    const [rows] = await db().query(
      'SELECT k, v, rev, device, UNIX_TIMESTAMP(updated_at) AS at FROM account_settings WHERE account_id = ?',
      [user.id],
    );
    const out = {};
    for (const r of rows) {
      let value = null;
      try { value = JSON.parse(r.v); } catch { value = null; }
      out[r.k] = { value, rev: r.rev, at: r.at, device: r.device };
    }
    json(res, 200, { ok: true, settings: out });
    return true;
  }

  // POST /api/settings —— 提交若干条；body { items: [{ k, value, baseRev, device }] }
  if (method === 'POST' && pathname === '/api/settings') {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > MAX_BYTES * 2) { json(res, 413, { ok: false, error: 'too large' }); return true; }
    }
    let parsed;
    try { parsed = JSON.parse(body || '{}'); } catch { json(res, 400, { ok: false, error: 'bad json' }); return true; }
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    if (!items.length) { json(res, 400, { ok: false, error: 'no items' }); return true; }

    const conn = await db().getConnection();
    const accepted = [];
    const conflicts = {};
    try {
      for (const it of items) {
        const k = it?.k;
        if (!allowedKey(k)) continue;
        const payload = JSON.stringify(it.value ?? null);
        if (payload.length > MAX_BYTES) { conflicts[k] = { error: 'too large' }; continue; }
        const device = typeof it.device === 'string' ? it.device.slice(0, 64) : null;

        const [rows] = await conn.query('SELECT v, rev FROM account_settings WHERE account_id = ? AND k = ?', [user.id, k]);
        const cur = rows[0] || null;

        // baseRev 省略 = 客户端不知道服务器状态（首次上传），直接接受
        const baseRev = Number.isInteger(it.baseRev) ? it.baseRev : null;
        if (cur && baseRev !== null && baseRev !== cur.rev) {
          let value = null;
          try { value = JSON.parse(cur.v); } catch { value = null; }
          conflicts[k] = { value, rev: cur.rev };
          continue;
        }
        const nextRev = (cur ? cur.rev : 0) + 1;
        if (cur) {
          await conn.query('UPDATE account_settings SET v = ?, rev = ?, device = ? WHERE account_id = ? AND k = ?',
            [payload, nextRev, device, user.id, k]);
        } else {
          await conn.query('INSERT INTO account_settings (account_id, k, v, rev, device) VALUES (?,?,?,?,?)',
            [user.id, k, payload, nextRev, device]);
        }
        accepted.push({ k, rev: nextRev });
      }
    } finally { conn.release(); }
    json(res, conflicts && Object.keys(conflicts).length ? 409 : 200, { ok: true, accepted, conflicts });
    return true;
  }

  // DELETE /api/settings/:key —— 玩家主动清掉云端这一项
  if (method === 'DELETE' && pathname.startsWith('/api/settings/')) {
    const k = decodeURIComponent(pathname.slice('/api/settings/'.length));
    if (!allowedKey(k)) { json(res, 400, { ok: false, error: 'unknown key' }); return true; }
    await db().query('DELETE FROM account_settings WHERE account_id = ? AND k = ?', [user.id, k]);
    json(res, 200, { ok: true });
    return true;
  }

  json(res, 404, { ok: false, error: 'not found' });
  return true;
}

module.exports = { handle, ensureSchema, KEYS, allowedKey, MAX_BYTES };
