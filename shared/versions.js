// shared/versions.js — the official versions this remake can play (DESIGN §35.22, docs/DATA.md "Official versions
// (M0)"). Pure ESM, no Node APIs: the server, the browser and the tools read the same table.
//
//   id         the official activity id (activity_table AUTOCHESS_SEASON key), plus `@<versionInfoDict id>` for a
//              sub-version (autoChessData.versionInfoDict: V1_1 from 2025-11-14 16:00, V1_2 from 2025-11-25 16:00,
//              V2_1 from 2026-03-14 16:00, V2_2 from 2026-03-27 16:00); the id without a suffix is the season's final
//              sub-version
//   season     the activity id the build reads (`config.season` of the built data)
//   family     'covenant' (盟约, AUTOCHESS_SEASON) or 'regulation' (规程, activity.AUTOCHESS: one entry per sub-version,
//              V3_1 from 2026-11-08 16:00, V3_1_1 from the 2026-12-02 update): the build adapters and the rule switches
//              of one engine
//   label      a msgid (public/i18n/*.json): the maintainer's names by period (2026-10-22) — 第一期 is act1autochess, the
//              official 「卫戍协议：盟约」 上半期活动, 第二期 act2autochess, its 下半期活动; each period's 上半 / 下半 are its
//              sub-versions V1_1 / V1_2 and V2_1 / V2_2. Not the official activity names [ASSUMED translations]. 第三期 is
//              「卫戍协议·规程」 (act3autochess): 第三期上半 its first sub-version V3_1 (formerly labelled 规程·序列Ⅰ), 第三期下半
//              the 2026-12-02 update V3_1_1 (the maintainer, 2026-12-02: 「新版本就作为三期下吧，之前的规程作为三期上」); the ids
//              keep the sub-version suffix
//   roomModes  the room modes the version offers
//   dir        where the built data lives under data/: '' for the default (data/*.json, unchanged), otherwise
//              versions/<slug>/ — lowercase and safe on every OS (no '@'); a path or a file name uses versionSlug()
//
// The default is a code constant, never a server setting: data, rooms and logs without a version mean act2autochess.
// The lobby's preselected version is another constant (LOBBY_DEFAULT_VERSION: the running official season — 第三期上半 from
// 2026-11-09, 第三期下半 from the 2026-12-02 update) that a server setting may override.
// tools/versions/<slug>.mjs holds each version's build profile (pins, adapters, expected counts). M0 built the data;
// M2 tools bootstrap a selected version per process/worker (DESIGN §35.22.7–§35.22.9). Since M1 (DESIGN §35.23) a
// server serves the versions it enables, plays their rooms in version match hosts, and the page loads their data
// (server/versions.js, public/js/versions.js). Nothing set enables every id here; SP_VERSIONS or the `versions`
// option narrows the list.

import { N_ } from './i18n.js';
import { modeIdFor } from './constants.js';

/** The version every record without one means (today's 第二期下半: act2autochess V2_2). */
export const DEFAULT_VERSION = 'act2autochess';

/**
 * The version a server preselects in the lobby when its configuration names none (server/http/config.js versionsFrom;
 * SP_VERSION_DEFAULT / the `versions.default` option override it): the running official season — 第三期上半 from 2026-11-09
 * (owner: 「规程做完整后就改成默认」), 第三期下半 since the 2026-12-02 update. It is not DEFAULT_VERSION: data, rooms, replays and
 * logs without a version still mean act2autochess, and a server that does not enable it falls back to DEFAULT_VERSION.
 */
export const LOBBY_DEFAULT_VERSION = 'act3autochess@V3_1_1';

/**
 * 允许「深渊回响」使用的版本（2026-12-27：**全部正式版本**）。
 *
 * 以前只开放第二期下半与两个规程版本；现在六个别本全部适配：
 *   * 对局数据（干员 / 策略 / 盟约 / 词条 / 装备 / 核心盟约投影）走房间自己的版本数据；
 *   * 跨版本敌人 / 战场 / BOSS / 波次模板由 `server/match/match/echoCrossVersion.js` 与
 *     `data/echo-stages.json` 补齐（默认版本第二期下半也作为跨版本来源并入非默认版本）；
 *   * 各版本没有「深渊」难度的（第一期 / 第二期上半）由大厅按原规则回落到「绝境」。
 */
// 2026-12-27：排行榜/版本按钮按官方时期从早到晚排列（第一期上半 → 第一期下半 → 第二期上半 →
// 第二期下半 → 第三期上半 → 第三期下半），不再把默认版本（第二期下半）放第一位。
// `VERSIONS` 的注册表顺序保持不变（服务端 welcome / golden 依赖它），这里只是深潜版本列表的顺序。
export const ECHO_VERSIONS = Object.freeze([
  'act1autochess@V1_1', 'act1autochess',
  'act2autochess@V2_1', DEFAULT_VERSION,
  'act3autochess@V3_1', 'act3autochess@V3_1_1',
]);

/**
 * 该版本能否开「深渊回响」。
 * @param {unknown} version
 * @returns {boolean}
 */
export function echoVersionSupported(version) {
  return typeof version === 'string' && ECHO_VERSIONS.includes(version);
}

/**
 * @typedef {{ id: string, season: string, family: 'covenant' | 'regulation', label: string, roomModes: readonly string[], dir: string, echoCross?: boolean }} OfficialVersion
 */

/** @type {readonly OfficialVersion[]} */
export const VERSIONS = Object.freeze([
  { id: 'act2autochess', season: 'act2autochess', family: 'covenant', label: N_('第二期下半'), roomModes: ['solo', 'coop'], dir: '' },
  { id: 'act2autochess@V2_1', season: 'act2autochess', family: 'covenant', label: N_('第二期上半'), roomModes: ['solo', 'coop'], dir: 'versions/act2autochess-v2_1/' },
  { id: 'act1autochess', season: 'act1autochess', family: 'covenant', label: N_('第一期下半'), roomModes: ['solo', 'coop'], dir: 'versions/act1autochess/' },
  { id: 'act1autochess@V1_1', season: 'act1autochess', family: 'covenant', label: N_('第一期上半'), roomModes: ['solo', 'coop'], dir: 'versions/act1autochess-v1_1/' },
  { id: 'act3autochess@V3_1', season: 'act3autochess', family: 'regulation', label: N_('第三期上半'), roomModes: ['solo', 'coop'], dir: 'versions/act3autochess-v3_1/' },
  // 2026-12-28 维护者：所有版本使用的地图、敌对目标和 BOSS 都是全版本的，V3_1_1 也并入跨版本池；
  // 相同裸 key 的敌人由 crossVersionEnemies 按来源顺序去重（保留先出现的一份，不产生双份前缀）。
  { id: 'act3autochess@V3_1_1', season: 'act3autochess', family: 'regulation', label: N_('第三期下半'), roomModes: ['solo', 'coop'], dir: 'versions/act3autochess-v3_1_1/' },
].map((v) => /** @type {OfficialVersion} */ (Object.freeze({ ...v, roomModes: Object.freeze(v.roomModes) }))));

/**
 * 深潜跨版本池（敌人 / 同回合波次 / BOSS 模板 / 悬赏卡）读取的非默认版本目录，按 slug 排序保证顺序稳定。
 *
 * 从 VERSIONS 自动派生：以后适配新版本只要在 VERSIONS 登记，就会自动追加进跨版本池，
 * 不会因为漏改某个硬编码列表让旧版本或新版本的路径 / 模板来源丢失。默认版本数据在 `data/` 根目录，
 * 另行作为来源处理。确需排除某个版本时可在记录上显式写 `echoCross: false`（目前所有正式版本都参与）。
 * @type {readonly string[]}
 */
export const ECHO_CROSS_SLUGS = Object.freeze(
  VERSIONS.filter((v) => v.dir && v.echoCross !== false).map(versionSlug).sort(),
);

/**
 * The registry entry of a version id.
 * @param {unknown} id
 * @returns {OfficialVersion | null}
 */
export function versionById(id) {
  return VERSIONS.find((v) => v.id === id) || null;
}

/**
 * The file-system name of a version: the last segment of its dir, or its id for the default ('act2autochess').
 * @param {OfficialVersion} entry
 * @returns {string}
 */
export function versionSlug(entry) {
  if (!entry.dir) return entry.id;
  const parts = entry.dir.split('/').filter(Boolean);
  return parts[parts.length - 1];
}

/**
 * The version a loaded data set belongs to: config.version.id of a non-default build, else the default.
 * @param {{ config?: { version?: { id?: unknown } } } | null | undefined} data
 * @returns {string}
 */
export function versionOfData(data) {
  const id = data?.config?.version?.id;
  return typeof id === 'string' ? id : DEFAULT_VERSION;
}

/**
 * The official mode a room mode plays at a difficulty on a data set (config.modes): its `mode_<type>_<difficulty>` when
 * the config has it with the room mode's type, else the first mode of that type and difficulty in sortId order — 规程's
 * solo ladder (险境 → 规程等级5); a config mode id passes through. null when the config has none. The lobby keeps such a
 * room's mode itself (server/lobby.js ladderMode); tools and benches name a difficulty or a mode id.
 * @param {{ modes?: Record<string, { type?: string, difficulty?: string, sortId?: number }> } | null | undefined} config
 * @param {'solo' | 'coop'} roomMode
 * @param {string} difficultyOrId
 * @returns {string | null}
 */
export function officialModeId(config, roomMode, difficultyOrId) {
  const modes = config?.modes && typeof config.modes === 'object' ? config.modes : {};
  const type = roomMode === 'solo' ? 'SINGLE' : 'MULTI';
  if (modes[difficultyOrId]?.type === type) return difficultyOrId;
  const plain = modeIdFor(roomMode, String(difficultyOrId));
  const list = Object.entries(modes).filter(([, m]) => m?.type === type).sort(([a, x], [b, y]) => (x.sortId ?? 0) - (y.sortId ?? 0) || (a < b ? -1 : 1));
  const laddered = list.some(([id, m]) => id !== modeIdFor(roomMode, String(m.difficulty)));
  if (!laddered && modes[plain]?.type === type) return plain;
  return list.find(([, m]) => m.difficulty === String(difficultyOrId).toUpperCase())?.[0] ?? null;
}
