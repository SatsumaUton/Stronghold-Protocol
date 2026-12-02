// 用 .reg-slab--echo 选择器实测角标（data-testid 在 DOM 上不存在）。
import puppeteer from 'puppeteer-core';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const b = await puppeteer.launch({
  executablePath: EDGE, headless: 'new', ignoreHTTPSErrors: true,
  args: ['--no-sandbox', '--disable-gpu', '--ignore-certificate-errors', '--allow-insecure-localhost'],
});

const out = [];
for (const [w, h] of [[1600, 900], [1366, 768]]) {
  const p = await b.newPage();
  await p.setViewport({ width: w, height: h });
  await p.goto('https://127.0.0.1/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  await p.evaluate(() => sessionStorage.setItem('sp.authGate.guest', '1'));
  await p.goto('https://127.0.0.1/', { waitUntil: 'networkidle2', timeout: 45000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 4000));
  await p.evaluate(() => {
    const i = document.querySelector('.field__input');
    if (!i) return;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    set.call(i, 'T'); i.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 700));
  const btn = await p.evaluate(() => {
    const e = document.querySelector('.btn--xl.btn--primary');
    if (!e) return null;
    const r = e.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, disabled: e.disabled };
  });
  if (btn && !btn.disabled) await p.mouse.click(btn.x, btn.y);
  await new Promise((r) => setTimeout(r, 5500));

  const m = await p.evaluate(() => {
    const echo = document.querySelector('.reg-slab--echo');
    const badge = echo ? echo.querySelector('.reg-slab__badge') : null;
    const r = (el) => { const x = el.getBoundingClientRect(); return { x: Math.round(x.x), y: Math.round(x.y), r: Math.round(x.right), b: Math.round(x.bottom), w: Math.round(x.width), h: Math.round(x.height) }; };
    return {
      echo: echo ? r(echo) : null,
      badge: badge ? { ...r(badge), text: (badge.textContent || '').trim(), op: getComputedStyle(badge).opacity } : null,
      // 顺带看经典大厅那套还在不在（切到经典界面的 DOM 里）
      allSlabs: [...document.querySelectorAll('.reg-slab')].map((e) => (e.textContent || '').trim().slice(0, 10)),
    };
  });
  await p.close();

  if (!m.echo) { out.push([`${w}×${h}`, '没找到 .reg-slab--echo', JSON.stringify(m.allSlabs)]); continue; }
  if (!m.badge) { out.push([`${w}×${h}`, '★ 角标仍然缺失']); continue; }
  const inside = m.badge.x >= m.echo.x - 2 && m.badge.r <= m.echo.r + 2 && m.badge.y >= m.echo.y - 2 && m.badge.b <= m.echo.b + 2;
  out.push([`${String(w) + '×' + h}`.padEnd(10),
    `按钮 x${m.echo.x}..${m.echo.r} y${m.echo.y}..${m.echo.b}`.padEnd(34),
    `角标 x${m.badge.x}..${m.badge.r} y${m.badge.y}..${m.badge.b} "${m.badge.text}"`.padEnd(54),
    inside ? '在按钮内 ✓' : '★ 超出按钮']);
}
console.log('尺寸        按钮区域                          角标区域                                                结论');
for (const r of out) console.log(r.join('  '));
await b.close();
