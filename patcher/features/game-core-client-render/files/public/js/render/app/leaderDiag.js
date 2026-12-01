// public/js/render/app/leaderDiag.js — 「隐藏核心准备阶段看不到 BOSS 模型」的诊断记录（维护者 2026-11-30）。
//
// 现象：玩家进了隐藏核心（第 15 层确实打了 boss、场地也是 boss 场地），准备阶段却看不到 boss 模型。
// 服务端已经把该给的东西都给全了（pub.echo.bossRound / bossId、m.private.nextEnemies 里的 boss 条目、
// spine 资源 HTTP 200），所以断点只可能在**渲染侧**的这几步之一：
//   nextEnemies → leaderStand（挑出 boss 条目）→ setLeader（建 UnitView）→ setLeaderHidden（显隐）
//   → drawFrame（真正画出来）→ spine 加载
//
// 这个模块只做一件事：把每一步的结果记进一个**有上限**的环形缓冲，
// 并挂到 `window.__spLeaderDiag()` 上，玩家在控制台敲一行就能拿到全部上下文（可以直接复制给维护者）。
// 它不做任何判断、不改渲染行为 —— 出问题时**必须有现场数据**，靠猜已经花了太多时间。

/** 最多保留多少条（一次准备阶段几十条足够，出问题也不会把内存吃满）。 */
const MAX = 200;

/** @type {Array<{ t: number, step: string, data: any }>} */
const log = [];
/** 最近一次的完整快照（`__spLeaderDiag()` 主要看它）。 */
let last = null;

const now = () => (typeof performance !== 'undefined' && performance.now ? Math.round(performance.now()) : Date.now());

/**
 * 记一条。
 * @param {string} step 哪一步（stand / setLeader / hidden / draw / spine / clear ...）
 * @param {any} data 这一步的结果（只用基本类型与短数组，避免把整棵对象树挂住）
 */
export function leaderTrace(step, data) {
  try {
    const rec = { t: now(), step, data };
    log.push(rec);
    if (log.length > MAX) log.shift();
    last = rec;
  } catch { /* 诊断本身绝不能影响渲染 */ }
}

/** 把一段可能很长的值缩成短描述（数组取前几项，对象取键名）。 */
export function brief(v, n = 6) {
  if (v == null) return v;
  if (Array.isArray(v)) return v.length > n ? [...v.slice(0, n), `…+${v.length - n}`] : v;
  if (typeof v === 'object') return Object.keys(v).slice(0, n);
  return v;
}

/**
 * 给一行字符串化的诊断报告（玩家复制给维护者用的就是它）。
 * @returns {string}
 */
export function leaderDiagText() {
  const lines = [];
  lines.push(`[leader-diag] ${log.length} 条记录（最近 ${MAX} 条）`);
  for (const r of log) {
    let d;
    try { d = JSON.stringify(r.data); } catch { d = String(r.data); }
    if (typeof d === 'string' && d.length > 240) d = d.slice(0, 240) + '…';
    lines.push(`  ${String(r.t).padStart(7)}ms  ${r.step.padEnd(12)}  ${d}`);
  }
  return lines.join('\n');
}

/** 安装到 window（幂等；只在浏览器里装）。 */
export function installLeaderDiag(win = typeof window !== 'undefined' ? window : null) {
  if (!win) return;
  if (typeof win.__spLeaderDiag === 'function') return win.__spLeaderDiag;
  const fn = () => {
    const text = leaderDiagText();
    // 直接打出来：控制台里点右键就能整段复制
    try { console.log(text); } catch { /* ignore */ }
    return { last, entries: log.slice(), text };
  };
  fn.text = leaderDiagText;
  win.__spLeaderDiag = fn;
  return fn;
}

/** 清空（换局 / 重新部署时用）。 */
export function leaderDiagClear() {
  log.length = 0;
  last = null;
}
