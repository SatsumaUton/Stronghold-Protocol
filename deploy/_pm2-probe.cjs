'use strict';
// deploy/_pm2-probe.cjs — a case-safe reader for `pm2 jlist`.
//
// WHY (2026-12-04): `pm2 jlist` emits object keys that differ only in case:
//   `username` / `USERNAME`, and (after a late-2026 pm2 + Windows update) `Path` / `PATH`.
// Windows PowerShell 5.1 — which all SP-* scheduled tasks run — refuses such JSON with
// ConvertFrom-Json ("keys that differ only in case"), and `-AsHashtable` exists only in
// PowerShell 7. The old workaround renamed a hard-coded list of keys with `-replace`,
// so the moment a new colliding pair appeared the scripts went blind:
//   * rolling-restart.ps1 logged "pm2 json unreadable -> skip" every round and therefore
//     never restarted an idle node running old server/ code;
//   * env-reload.ps1 failed the same way;
//   * restart-watch.ps1 used -AsHashtable, so its restart report always said
//     "could not read pm2 restarts".
// Node's JSON.parse takes such keys fine (the last occurrence wins) and none of the fields
// these scripts read is a colliding key, so decode once here and print only the fields
// they need. A `-replace` list would have to be patched again at the next pm2 update.
//
// Usage: node deploy/_pm2-probe.cjs <jlist.json> [ENV_KEY...]
// Output: [{"name":"node-1","uptime":<ms|null>,"status":"online","restartTime":N,"env":{"KEY":"value"}}]
//   `env` holds only the requested keys (absent keys are omitted), so the output stays small
//   even though pm2 stores a full environment snapshot per app.
const fs = require('node:fs');

function fail(message) {
  process.stderr.write(message + '\n');
  process.exit(1);
}

const file = process.argv[2];
if (!file) fail('usage: node deploy/_pm2-probe.cjs <jlist.json> [ENV_KEY...]');
const envKeys = process.argv.slice(3);

let apps;
try {
  apps = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (e) {
  fail('cannot parse pm2 jlist: ' + e.message);
}
if (!Array.isArray(apps)) fail('pm2 jlist is not an array');

const out = [];
for (const app of apps) {
  if (!app || typeof app !== 'object') continue;
  const env = app.pm2_env && typeof app.pm2_env === 'object' ? app.pm2_env : {};
  const envValue = env.env && typeof env.env === 'object' ? env.env : {};
  const row = {
    name: typeof app.name === 'string' ? app.name : '',
    uptime: Number.isFinite(Number(env.pm_uptime)) ? Number(env.pm_uptime) : null,
    status: typeof env.status === 'string' ? env.status : '',
    restartTime: Number.isFinite(Number(env.restart_time)) ? Number(env.restart_time) : null,
    env: {},
  };
  for (const key of envKeys) {
    // Only scalars: one env value can be a multi-kilobyte PATH blob, and the callers
    // compare strings anyway.
    if (typeof envValue[key] === 'string') row.env[key] = envValue[key];
  }
  out.push(row);
}

process.stdout.write(JSON.stringify(out));
