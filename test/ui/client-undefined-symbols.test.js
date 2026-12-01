// test/ui/client-undefined-symbols.test.js —— 客户端不能出现「用了但没定义/没导入」的符号。
//
// 为什么要这条（2026-12-02 事故）：合并上游 0.4.1 时，有些文件变成了
//   「**函数体**是上游 0.4.1 的，**签名 / const 声明 / import** 还是本服 0.4.0 的」。
// 于是浏览器里成片 `ReferenceError: xxx is not defined`：
//   标题页 `useEffect is not defined`（pluginTag.js）、大厅 `lobbyPreview is not defined`（lobby.js）、
//   对局里 bondStrip / teamPanel / game / room 各有一批。
// 单元测试抓不到这类问题（它们只测纯逻辑、不加载这些 UI 模块），所以上线后才被玩家发现。
//
// 这条测试用 ESLint 的 `no-undef` 把整个 `public/js` 扫一遍：只要出现一个「用到但没定义」的符号就失败。
// 配置在同目录的 `eslint-no-undef.config.mjs`（含浏览器全局白名单，避免把 `window` 之类当成错误）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONFIG = path.join(ROOT, 'test', 'ui', 'eslint-no-undef.config.mjs');

/** 跑 eslint，返回 `{ file: [{ line, symbol }] }`（只取 no-undef）。 */
function lint() {
  return new Promise((resolve, reject) => {
    const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    execFile(
      npx,
      ['eslint', 'public/js', '--config', CONFIG, '-f', 'json'],
      { cwd: ROOT, timeout: 600_000, maxBuffer: 128 * 1024 * 1024, shell: process.platform === 'win32' },
      (err, stdout) => {
        // eslint 有 error 级违规时退出码非 0，但 stdout 仍是 JSON —— 只有解析不出来才算真失败
        let parsed;
        try { parsed = JSON.parse(stdout); } catch { reject(new Error(`eslint 没有输出 JSON：${String(err?.message || err)}\n${String(stdout).slice(0, 800)}`)); return; }
        const out = {};
        for (const f of parsed) {
          for (const m of f.messages) {
            if (m.ruleId !== 'no-undef') continue;
            const symbol = (/'([^']+)'/.exec(m.message) || [])[1] || m.message;
            const rel = path.relative(path.join(ROOT, 'public', 'js'), f.filePath).split(path.sep).join('/');
            (out[rel] ||= []).push({ line: m.line, symbol });
          }
        }
        resolve(out);
      },
    );
  });
}

test('public/js 里没有「用到但没定义」的符号（合并丢失声明/导入的回归闸门）', async () => {
  const bad = await lint();
  const lines = Object.entries(bad).flatMap(([file, list]) =>
    list.map((x) => `${file}:${x.line}  ${x.symbol} is not defined`),
  );
  assert.deepEqual(lines.sort(), [], `这些符号被用到但没有定义/导入（多半是合并时丢了 import 或 const）：\n${lines.join('\n')}`);
});
