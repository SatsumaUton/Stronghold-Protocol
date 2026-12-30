// public/js/ui/nodeCodeHint.js — 旧节点探测 helper（保留给测试 / 以后路由改造用）。
//
// ★ 2026-12-30（维护者）：**不再在旧节点上显示「刷新页面即可换到新版本」提示**。
//   原因：nginx 的 sp_route cookie 仍会把刷新粘回同一台旧节点（除非带 ?room= 等显式目标），
//   玩家点了刷新发现还是旧节点，变成无效重复刷新。现在只在磁盘前端页面真的更新（/healthz.pageBuild
//   变化，前端静态文件直接从磁盘提供、不需要重启节点）时由 buildGuard 提示
//   「前端页面已更新，请刷新页面」；旧节点不再显示这种刷新换新节点提示。
//
// 怎么知道「我这个节点是不是旧代码」：nginx 在每个响应上带 `X-SP-Accepts-New`，
// 1 = 接新玩家（新代码），0 = 不接（旧代码）。它来自 open-nodes.conf 的
// map $sp_node $sp_node_accepts_new，由 tools/sync-open-nodes.ps1 按 /api/ops/state 的 stale 生成。
//
// Kept dependency-free and injectable so test/ui/nodeCodeHint.test.js can drive it.

/** nginx 响应头名（小写，Headers 的取值方式）。 */
export const ACCEPTS_HEADER = 'x-sp-accepts-new';

/**
 * 从响应头判断本页所在的节点还接不接新玩家。
 * @param {{ headers?: { get: (n: string) => string|null } } | null} res
 * @returns {boolean|null} true 接新（新代码）/ false 不接（旧代码）/ null 判断不了
 *
 * ⚠ 拿不到就返回 null，**不能当成 false**：那会让所有玩家（包括新代码节点上的）都看到
 * 「刷新一下换新版本」的提示，而刷新对没有任何待更新的玩家只是白重载一次。
 */
export function nodeAcceptsNew(res) {
  try {
    const raw = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get(ACCEPTS_HEADER) : null;
    if (raw == null) return null;
    const v = String(raw).trim();
    if (v === '1') return true;
    if (v === '0') return false;
    return null;
  } catch {
    return null;
  }
}

/**
 * 问一次服务器：本页所在节点还接不接新玩家。
 * 复用页面自己发出的任意一个请求即可（nginx 会给所有响应加这个头），
 * 这里打 `/healthz`：它很小、本来就被 buildGuard 周期性调用，不会造成额外负担，也不会被缓存。
 * @param {Function} fetchFn
 * @param {{ timeoutMs?: number, setTimeout?: Function, clearTimeout?: Function }} [o]
 * @returns {Promise<boolean|null>} 同 nodeAcceptsNew；失败一律 null
 */
export async function checkNodeAcceptsNew(fetchFn, o = {}) {
  const timeoutMs = Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : 5000;
  const setT = o.setTimeout || ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearT = o.clearTimeout || ((h) => globalThis.clearTimeout(h));
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const tooSlow = new Promise((resolve) => {
    timer = setT(() => { try { ctrl?.abort(); } catch { /* ignore */ } resolve(null); }, timeoutMs);
  });
  try {
    const res = await Promise.race([
      fetchFn('/healthz', { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined }),
      tooSlow,
    ]);
    return nodeAcceptsNew(res);
  } catch {
    return null;
  } finally {
    if (timer != null) clearT(timer);
  }
}

// 旧节点不渲染任何「刷新换新版本」提示（见文件头 2026-12-30 说明）。
// 组件已移除，保留 nodeAcceptsNew / checkNodeAcceptsNew 两个纯函数供测试与未来使用。

