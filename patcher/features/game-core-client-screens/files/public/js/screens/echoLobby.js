// public/js/screens/echoLobby.js — 「深渊回响」的专属大厅（维护者 2026-11-03 定）。
//
// 从大厅第三张卡进入（目前只有管理员进得来），里面有：
//   * 难度三档（险境 / 绝境 / 终极 —— 不给「标准模拟」）
//   * 排行榜（服务端 GET /api/dive/board，Redis 共用，30 台一致）+ 本周最佳
//   * 我的最佳（对局记录里的 echoDepth 算出来的，跟账号走 —— 见 bestEchoDepth）
//   * 找房间（等价于同盟模拟的「公开同盟」，改名「深潜同盟」；模式未开放前禁用）
//   * 调参（只有管理员看得到；调过参的房间**不进排行榜**）
//   * 开始深潜
//
// 配色沿用模式主题（深紫），样式钩子都在 game-panels.css 的 `.echo-*` 里。
import { useEffect, useMemo, useState } from '../../vendor/hooks.module.v2.js';
import { html, Button } from '../ui/components.js';
import { store, useStore } from '../store.js';
import { t } from '../../../shared/i18n.js';
import { DIFFICULTY_NAMES } from '../../../shared/constants.js';
import { peekStatsRecords, bestEchoDepth } from '../ui/stats.js';

/** 深潜开放的难度（与 screens/lobby.js 的 DEEP_ECHO_DIFFICULTIES 一致）。 */
const DIFFICULTIES = ['NORMAL', 'HARD', 'ABYSS'];
const DEFAULT_DIFFICULTY = 'HARD';
/** 榜单默认取多少条。 */
const BOARD_LIMIT = 20;
const WEEK_MS = 7 * 24 * 3600 * 1000;

/**
 * 「我的最佳」深度 —— 与大厅那个整屏（screens/lobby.js EchoSelect）**同一个数据源**：
 * 对局记录里的 `echoDepth`（ui/stats.js bestEchoDepth），跟账号走。
 *
 * 这里以前自己维护一个 localStorage 键 `sp.echo.best`，但它**没有任何真实写入**：
 * `writeBest` 写的是 `readBest()?.depth ?? 0`（把旧值原样写回），而且这个文件现在已经没有调用方
 * （大厅用的是 screens/lobby.js 的 EchoSelect）。留着只会在某天被重新启用时又开始说谎。
 */
const readBest = () => {
  try { return bestEchoDepth(peekStatsRecords()); } catch { return null; }
};

/** 把一条成绩格式化成「深度 N · 房间 · 时间」。 */
const rowText = (r) => {
  const when = r.at ? new Date(r.at).toLocaleDateString() : '-';
  return t('深度 {depth} · {room} · {when}', { depth: r.depth, room: r.roomCode || '----', when });
};

export function EchoLobby({ onClose, onStart }) {
  const adminId = useStore((s) => s.adminId === true);
  const [difficulty, setDifficulty] = useState(DEFAULT_DIFFICULTY);
  const [rows, setRows] = useState(null);          // null = 还没加载
  const [err, setErr] = useState(null);
  const [best] = useState(() => readBest());
  // 管理员调参
  const [curve, setCurve] = useState('aggressive');
  const [eliteEvery, setEliteEvery] = useState(3);
  const [wordCap, setWordCap] = useState(8);
  const [bounty, setBounty] = useState(true);
  // ★ 2026-11-20（维护者：榜单按版本分）：深潜榜跟着大厅选中的版本走，
  //   规程·序列Ⅰ 与 第二期下半 各一张榜；取不到偏好就用默认版本。
    // ★ 2026-11-20（玩家：切过版本后两个榜都空）：榜是按**房间版本**写的，所以读也要房间优先；
  //   只有还没进房（深潜大厅 / 大厅卡片）时才退回大厅偏好。
  const boardVersion = (() => {
    try {
      const roomVer = store.getState?.().room?.version;
      if (typeof roomVer === 'string' && roomVer) return roomVer;
      const v = globalThis.localStorage?.getItem('sp.pref.lobby.version');
      return typeof v === 'string' && v ? v : 'act2autochess';
    } catch {
      return 'act2autochess';
    }
  })();

  useEffect(() => {
    let alive = true;
    fetch(`/api/dive/board?limit=${BOARD_LIMIT}&version=${encodeURIComponent(boardVersion)}`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((j) => { if (alive) setRows(Array.isArray(j?.rows) ? j.rows : []); })
      .catch((e) => { if (alive) { setRows([]); setErr(e.message || 'load failed'); } });
    return () => { alive = false; };
  }, []);

  // ★ 2026-11-21：榜是终身的，取整张榜最高层数（原来算 7 天内那几条，既不对也不等于榜首）
  const bestDepth = useMemo(() => {
    const list = rows || [];
    return list.length ? Math.max(...list.map((r) => Number(r.depth) || 0)) : null;
  }, [rows]);

  // 调参与默认值一致才算「标准配置」（可进榜）；否则这局不进榜
  const echoConfig = useMemo(() => {
    const cfg = { curve, eliteEvery, wordCap, bounty };
    const standard = curve === 'aggressive' && eliteEvery === 3 && wordCap === 8 && bounty === true;
    return standard ? null : cfg;
  }, [curve, eliteEvery, wordCap, bounty]);

  const start = () => {
    // 正式成绩由服务端在结算时写榜、由 ui/stats.js 记进对局记录（「我的最佳」就是从那里读的）
    onStart({ difficulty, echo: echoConfig });
  };

  return html`<section class="echo-lobby" aria-label=${t('深渊回响')}>
    <div class="echo-lobby__sheet">
      <header class="echo-lobby__head">
        <div class="echo-lobby__title">
          <h2>${t('深渊回响')}</h2>
          <span class="echo-lobby__sub">${t('无尽深潜 · 深度即成绩')}</span>
        </div>
        <${Button} size="sm" variant="ghost" icon="close" onClick=${onClose}>${t('返回大厅')}<//>
      </header>

      <div class="echo-lobby__cols">
        <div class="echo-lobby__left">
          <section class="echo-panel">
            <h3 class="echo-panel__h">${t('难度')}</h3>
            <div class="echo-lobby__diffs">
              ${DIFFICULTIES.map((d) => html`<button key=${d} type="button"
                  class=${`echo-diff${difficulty === d ? ' is-sel' : ''}`}
                  onClick=${() => setDifficulty(d)}>
                  <b>${t(DIFFICULTY_NAMES[d] || d)}</b>
                  ${difficulty === d ? html`<span class="echo-diff__tick" aria-hidden="true">✓</span>` : null}
                </button>`)}
            </div>
            <p class="echo-lobby__note">${t('标准模拟不进深潜：它的强度曲线是按前 14 回合配的，R15 之后压力太低。')}</p>
          </section>

          <section class="echo-panel">
            <h3 class="echo-panel__h">${t('我的成绩')}</h3>
            <div class="echo-stats">
              <div class="echo-stat">
                <span class="echo-stat__k">${t('我的最佳')}</span>
                <b class="echo-stat__v">${best == null ? '—' : best}</b>
              </div>
              <div class="echo-stat">
                <span class="echo-stat__k">${t('历史最佳')}</span>
                <b class="echo-stat__v">${bestDepth == null || bestDepth <= 0 ? '—' : bestDepth}</b>
              </div>
            </div>
          </section>
        </div>

        <section class="echo-panel echo-panel--board">
          <h3 class="echo-panel__h">${t('排行榜')}</h3>
          ${rows == null
            ? html`<p class="echo-lobby__note">${t('读取中…')}</p>`
            : rows.length === 0
              ? html`<div class="echo-empty">
                  <b>${err ? t('排行榜暂时不可用') : t('还没有人留下深度记录')}</b>
                  <span>${t('第一条深度记录会出现在这里。')}</span>
                </div>`
              : html`<ol class="echo-lobby__board">
                  ${rows.map((r) => html`<li key=${r.member} class=${r.rank <= 3 ? 'is-top' : ''}>
                    <b class="num">${r.rank}</b><span>${rowText(r)}</span></li>`)}
                </ol>`}
        </section>
      </div>

      <footer class="echo-lobby__foot">
        <${Button} variant="secondary" icon="search" disabled=${true}
          title=${t('模式未开放前无法浏览房间')}>${t('深潜同盟（找房间）')}<//>
        <${Button} variant="primary" size="lg" iconRight="chevrons" onClick=${start}>${t('开始深潜')}<//>
      </footer>
      ${echoConfig ? html`<p class="echo-lobby__note echo-lobby__note--warn">${t('当前为调参配置，这一局不会进入排行榜。')}</p>` : null}

      ${adminId ? html`<details class="echo-lobby__tune">
        <summary>${t('调参（仅管理员 · 调过参的房间不进排行榜）')}</summary>
        <div class="echo-lobby__tune-grid">
          <label>${t('曲线')}
            <select value=${curve} onChange=${(e) => setCurve(e.target.value)}>
              <option value="gentle">${t('保守')}</option>
              <option value="standard">${t('标准')}</option>
              <option value="aggressive">${t('激进（默认）')}</option>
            </select>
          </label>
          <label>${t('精英间隔（层）')}
            <input type="number" min="1" max="10" value=${eliteEvery} onChange=${(e) => setEliteEvery(Number(e.target.value) || 3)} />
          </label>
          <label>${t('词条上限')}
            <input type="number" min="1" max="8" value=${wordCap} onChange=${(e) => setWordCap(Number(e.target.value) || 8)} />
          </label>
          <label>${t('深潜悬赏')}
            <input type="checkbox" checked=${bounty} onChange=${(e) => setBounty(e.target.checked === true)} />
          </label>
        </div>
      </details>` : null}
    </div>
  </section>`;
}
