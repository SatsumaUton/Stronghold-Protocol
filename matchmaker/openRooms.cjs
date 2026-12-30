// matchmaker/openRooms.cjs — 「跨节点公开同盟」的纯筛选逻辑（CommonJS，供 server.js 与测试共用）。
//
// 为什么要单独一个文件：matchmaker/server.js 是 CommonJS（`require` + 进程内起 HTTP 服务），
// 没法在里面 `export` 给单测用 —— 以前为了「测一下筛选规则」只能把它整段复制到测试里，
// 复制出来的一改就跟线上不一样了。这里只放**没有 I/O** 的判断，读写 Redis 仍在 server.js。
//
// 数据来源：每个节点的 Lobby 把房间写进 Redis 的 `sp:n<node>:lobby:rooms` 哈希
// （field = 房间码，value = server/persist/lobbyState.js 的 roomDoc）。
// `listed` / `matchmaking` 两个字段就是这里判定的依据 —— 2026-11-02 之前 lobbyState
// 根本没存 `listed`，所以匹配服务即使读到房间也不知道哪间是公开的，跨节点列表永远是空的。

/** 默认座位数（与 shared/constants.js 的 MAX_SEATS 一致）。 */
const SEATS = 4;

/**
 * 一间房要不要出现在跨节点「公开同盟」列表里。
 *
 * 条件与节点内 `Lobby.roomList()` 一致：挂了公开同盟、还没开局、还有空位。
 * 额外返回 `node` —— 客户端没有它就不知道该用 `?n=` 连到哪台节点。
 *
 * @param {string} code 房间码（Redis 哈希的 field）
 * @param {number} node 节点号 1..30
 * @param {any} doc 房间文档（lobbyState.roomDoc 的产物）
 * @returns {null | { code: string, node: number, host: string, humans: number, filled: number,
 *   capacity: number, difficulty: string|null, version: string, matchmaking: boolean, experimental: boolean }}
 */
function pickOpenRoom(code, node, doc) {
  if (!doc || typeof doc !== 'object') return null;
  if (doc.listed !== true) return null;                        // 没挂公开同盟
  // ★ 2026-11-28（维护者：开局后仍留在公开列表上、显示「已开始」、可点观战）：
  //   以前这里 `matchLive/matchKey/match` 任一为真就直接丢弃 → 一开局就从列表消失。
  //   现在只丢弃「观战席已满」的已开局房；其余保留并标 started，客户端据此把「加入」换成「已开始」。
  const started = !!(doc.matchLive || doc.matchKey || doc.match);
  const seats = Array.isArray(doc.seats) ? doc.seats : [];
  // ★ 2026-12-22：`left: true` 的座位是上一次对局里退场的记录（对局中保留给结算），**不占位置**。
  //   以前和别的占位一起数，房间看起来 4/4 已满，队员在列表里看到「已满」进不来。
  const taken = seats.filter((s) => s && !s.left).length;
  const capacity = Number(doc.capacity ?? (doc.experimental && doc.experimental.playerCapacity) ?? SEATS);
  const cap = Number.isInteger(capacity) && capacity > 0 ? capacity : SEATS;
  // 已开局的房：座位满了没关系（不能再加入），只要观战席还有空就继续列出
  // 赛事房观战**不限人数**（Lobby.spectatorLimit 返回 MAX_SAFE_INTEGER，文档里可能写 null）：
  // 不能按默认 2 席把它过滤掉 —— 多人观战的赛事房仍要留在公开列表上。
  const unlimitedSpec = doc.variant === 'tournament';
  const maxSpec = unlimitedSpec ? Number.POSITIVE_INFINITY
    : (Number(doc.maxSpectators) > 0 ? Number(doc.maxSpectators) : 2);
  const specs = Array.isArray(doc.spectators) ? doc.spectators.length : 0;
  // 赛事房满员（4/4）时**仍要列出**：管理后台正是从这里找到「4 人已到场」的房并点「开始游戏」；
  // 之前和其他房一样被「有空位才列出」过滤掉，满员的赛事房会从后台消失，管理员只能对 3/4 的房点开始 → NOT_READY。
  const fullTournament = doc.variant === 'tournament';
  if (started) { if (specs >= maxSpec) return null; } else if (taken >= cap && !fullTournament) return null;
  const hostSeat = seats.find((s) => s && doc.hostId && s.playerId === doc.hostId) || seats.find(Boolean);
  return {
    code: String(code || doc.code || ''),
    node: Number(node) || 0,
    host: String((hostSeat && hostSeat.name) || ''),
    humans: seats.filter((s) => s && !s.isBot && !s.left).length,
    filled: taken,
    capacity: cap,
    difficulty: doc.difficulty || null,
    version: typeof doc.version === 'string' && doc.version ? doc.version : 'act2autochess',
    matchmaking: doc.matchmaking === true,
    // 已开局：客户端据此禁用「加入」、显示「已开始」，只留观战
    started,
    spectators: specs,
    maxSpectators: unlimitedSpec ? null : maxSpec,
    ...(unlimitedSpec ? { unlimitedSpectators: true } : {}),
    // 「深渊回响」（深潜）：公开的深潜房也要能被认出来（列表里显示成深渊回响，维护者 2026-11-06）
    // 赛事房：普通列表里带上 variant 与队名（维护者 2026-12-21）。
    variant: doc.variant === 'deepecho' ? 'deepecho' : doc.variant === 'tournament' ? 'tournament' : null,
    ...(doc.variant === 'tournament' ? {
      teamId: doc.teamId || null,
      teamName: String(doc.teamName || ''),
      rulesHash: String(doc.rulesHash || ''),
      // 后台「赛事队伍」页显示已准备人数：文档里的座位带 ready（lobbyState 的 SEAT_FIELDS）。
      readyHumans: seats.filter((s) => s && !s.isBot && !s.left && s.connected !== false && s.ready === true).length,
    } : {}),
    experimental: !!(doc.experimental && typeof doc.experimental === 'object' && Object.keys(doc.experimental).length),
  };
}

/**
 * 把「所有节点 HGETALL 回来的一堆 (field, value) 平铺数组」筛成公开同盟列表。
 *
 * 排序和节点内 `room.list` 一致：空位少的在前，同样多按房间码。
 * @param {Array<{ node: number, flat: string[] }>} perNode
 */
function collectOpenRooms(perNode, { variant = null } = {}) {
  // 「深渊回响」有**自己的**公开列表（维护者 2026-11-06）：带 variant 只列深潜房，不带则只列普通同盟房。
  const wantEcho = variant === 'deepecho';
  const out = [];
  for (const { node, flat } of perNode) {
    if (!Array.isArray(flat)) continue;
    for (let k = 0; k + 1 < flat.length; k += 2) {
      let doc = null;
      try { doc = JSON.parse(flat[k + 1]); } catch { continue; }
      const row = pickOpenRoom(flat[k], node, doc);
      if (!row) continue;
      if ((row.variant === 'deepecho') !== wantEcho) continue;
      out.push(row);
    }
  }
  out.sort((a, b) => (a.capacity - a.filled) - (b.capacity - b.filled) || a.code.localeCompare(b.code));
  return out;
}

module.exports = { SEATS, pickOpenRoom, collectOpenRooms };
