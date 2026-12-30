// Browser/Worker engine loader. Workers receive data and never fetch it (DESIGN §32.11).
export const SIM_DATA_FILES = Object.freeze(['chess', 'enemies', 'tokens', 'stages', 'waves', 'bonds', 'items', 'garrisons', 'bands', 'effects', 'backups']);

function deepFreeze(root) {
  const stack = [root];
  while (stack.length) {
    const o = stack.pop();
    if (o === null || typeof o !== 'object' || Object.isFrozen(o)) continue;
    Object.freeze(o);
    for (const v of Object.values(o)) if (v !== null && typeof v === 'object') stack.push(v);
  }
  return root;
}

/**
 * Browser sim loader: the /sim/ modules + the data files (own frozen copies — the server's data is frozen too, so a
 * content bug that writes into a record fails identically on both sides). `raw` is that frozen data: the rehearsal
 * worker (battle/rehearsal.js) is handed the page's official copy once instead of fetching the files again. `data`
 * (DESIGN §32.6): the files of a room's content set the page checked (public/js/content.js) instead of fetching
 * /data/; `cs` names what was loaded; `bounds` its official-bounds snapshot (installSimBounds). `reuse(name)`: a file
 * of the original content the page already parsed (public/js/data.js `getRaw` — the match UI has ten of the eleven),
 * adopted instead of fetched and parsed again. `reuseOwner()` says what the page's store holds right now (data.js
 * `contentId`: null = the original): files are adopted only while it is null, so a content set that is already in the
 * store, or adopted while this load is in flight, is never handed to a simulation of the original content — the loader
 * fetches instead, exactly as before.
 */
let loadedScripts = false, loadedTraits = false, traitInstaller = null;
export async function loadBrowserSim({ base = '/sim/', dataBase = '/data/', fetchFn = (...a) => globalThis.fetch(...a), data = null, cs = null, bounds = null,
  scripts = [], hashInput = null, nativeVerified = false, deferScripts = false, traitRuntimeVerified = null, reuse = null,
  reuseOwner = null, echoStages: passedEchoStages = null } = {}) {
  // The page's store holds the original content only while `reuseOwner()` returns null: a room's content set may
  // already be in it when a vanilla simulation starts, or be adopted while this load is in flight (content.js).
  // `original()` is checked around every retrieval, so either case falls back to fetching — the behaviour before reuse.
  const original = typeof reuse === 'function' && typeof reuseOwner === 'function' ? () => reuseOwner() === null : null;
  const [spec, simdata, support] = await Promise.all([
    import(`${base}spec.js`), import(`${base}simdata.js`), import(`${base}content/support/index.js`),
  ]);
  const fetchOnce = async (n) => {
    try {
      const res = await fetchFn(`${dataBase}${n}.json`, { cache: 'no-cache' });
      return res && res.ok ? await res.json() : null;
    } catch { return null; }
  };
  // (a content set's data: structured copies, frozen below like downloaded files)
  // `reuse(name)`: a file the page already parsed (public/js/data.js — the match UI loads ten of these eleven on entering
  // a room), adopted as it is instead of fetched and parsed a second time — one object graph per page instead of two
  // (about 8 MiB of heap and a 5 MB parse at the first battle). The adopted copies are the page's own objects; the
  // `deepFreeze` below is what keeps the sim's guarantee (a content bug that writes into a record fails here too).
  const files = data ? SIM_DATA_FILES.map((n) => (data[n] && typeof data[n] === 'object' ? structuredClone(data[n]) : null))
    : await Promise.all(SIM_DATA_FILES.map(async (n) => {
      // Checked before and after the retrieval: the store can change hands while the load is in flight, or during the
      // retrieval itself — an object from a content set is thrown away and the file fetched instead.
      let local = original && original() ? reuse(n) : null;
      if (local && original && !original()) local = null;
      if (local && typeof local === 'object') return local;
      return (await fetchOnce(n)) ?? fetchOnce(n);
    }));
  // a battle simulated without part of the data would still produce a plausible result the server accepts: never run
  // one — the loader fails (the next b.start retries it; meanwhile the server's deadline takes the field over)
  const missing = SIM_DATA_FILES.filter((n, i) => !files[i] || typeof files[i] !== 'object');
  if (missing.length) throw new Error(`simulation data unavailable: ${missing.join(', ')}`);
  // 「深渊回响」的跨版本战场记录（`data/echo-stages.json`）不在 `data/stages.json` 里。画面用
  // ui/echoStages.js 的 echoStageRec 兜底，战斗模拟也必须拿到同一份场地记录 —— 否则 Battle 退回空场地
  // （没有可走格），地面敌人生成后 planLeg 直接 blocked，永远停在出怪口；飞行单位走直线不受影响。
  // 内容包（`data` 参数）用自己的 `echoStages`（没有就跳过）；原版内容先复用页面已加载的 store，
  // 没加载到时再取一次。只补缺失的 id（另一个版本的记录表本来就有这些图，它自己的口径优先）；
  // 文件缺失只是不合并（老部署 / 精简内容照旧跑）。
  const stagesAt = SIM_DATA_FILES.indexOf('stages');
  // 2026-12-27：simContent() 把 echoStages 放在内容集顶层（随 Worker 消息原样传入）；也兼容 data.echoStages。
  let echoLib = passedEchoStages ?? (data ? (data.echoStages ?? null) : null);
  if (stagesAt >= 0 && !echoLib && typeof reuse === 'function' && original && original()) {
    const local = reuse('echoStages');
    if (local && typeof local === 'object') echoLib = local;
  }
  // 原版（无内容集）或官方版本内容集（hashInput.vanilla === true）在没拿到 echoStages 时补取顶层公共文件；
  // 插件内容集不额外拉这个文件。Worker 里 fetchOnce 会安全失败，由主线程 contentFor 传入的 echoStages 覆盖。
  if (stagesAt >= 0 && !echoLib && (!data || hashInput?.vanilla === true)) echoLib = await fetchOnce('echo-stages');
  const echoStages = echoLib && typeof echoLib === 'object' && echoLib.stages && typeof echoLib.stages === 'object'
    ? echoLib.stages : null;
  if (echoStages && stagesAt >= 0 && files[stagesAt] && typeof files[stagesAt] === 'object') {
    const table = files[stagesAt];
    let merged = null;
    for (const [id, rec] of Object.entries(echoStages)) {
      if (Object.hasOwn(table, id)) continue;
      merged = merged || { ...table };
      merged[id] = rec;
    }
    if (merged) files[stagesAt] = merged;
  }
  const raw = {};
  SIM_DATA_FILES.forEach((n, i) => { raw[n] = deepFreeze(files[i]); });
  // another official version's set (versions M1, DESIGN §35.23): its version marker, so the content modules find kits
  // and item behaviour by charId / effectId (support isVersionData reads config.version) like the version host does.
  // The default data and plugin sets carry no config.version: their raw stays without `config`, as before.
  if (data?.config?.version && typeof data.config.version === 'object') raw.config = deepFreeze({ version: structuredClone(data.config.version) });
  simdata.setSimData(raw);
  if (typeof support.setGameData === 'function') support.setGameData(null); // re-read through the injected data
  await installSimBounds(base, raw, data ? bounds : undefined);
  if (!deferScripts && scripts.length) {
    const sdkUrl = /^file:/i.test(base) ? new URL('../../shared/plugins/sdk.js',base).href : new URL('/shared/plugins/sdk.js',globalThis.location.href).href;
    const {loadScripts} = await import(new URL('scriptLoad.js',sdkUrl).href);
    await loadScripts(scripts,{hashInput,sdkUrl,extensionsUrl:base+'content/extensions.js',cs,nativeVerified});
  } else if (loadedScripts) (await import(base+'content/extensions.js')).resetExtensions();
  if (Object.values(raw.garrisons ?? {}).some(g => g.operatorTrait) || loadedTraits) {
    if (/^file:/i.test(base)) {
      const { installServerOperatorTraits } = await import(new URL('../../../server/plugins/operatorTraits.js', import.meta.url).href);
      await installServerOperatorTraits(raw, base);
    } else {
      const expected = traitRuntimeHash(raw);
      if (expected && traitRuntimeVerified !== expected) {
        if (deferScripts) throw new Error('operator trait runtime was not checked by the page');
        await checkOperatorTraitRuntime(raw, fetchFn);
      }
      if (!expected && traitInstaller) await traitInstaller(raw, base);
      else {
        const { installOperatorTraits } = await import(new URL('./operatorTraits.js?v=' + expected, import.meta.url).href);
        if (traitInstaller && traitInstaller !== installOperatorTraits) await traitInstaller({}, base);
        await installOperatorTraits(raw, base);
        traitInstaller = installOperatorTraits;
      }
    }
    loadedTraits = Object.values(raw.garrisons ?? {}).some(g => g.operatorTrait);
  }
  loadedScripts = !deferScripts && scripts.length > 0;
  return { spec, ds: new simdata.DataSource(raw, null), cs, raw };
}

/**
 * The official-bounds table of the engine's plugin caps (shared/plugins/officialBounds.js, DESIGN §32.5): the original
 * content's page scans the data it loaded (no request); a room's content set installs the snapshot its index lists
 * (public/js/content.js loads and checks it beside the data files) — the one the server validated against and its match
 * host installs too, so both simulate a modded battle with the same caps. A content set without one runs on the floor,
 * never on a scan of its own tables (a bomb would raise its own cap). `bounds` undefined: the original content.
 * @param {string} base @param {Record<string, any>} raw @param {any} [bounds]
 */
async function installSimBounds(base, raw, bounds) {
  let boundsMod;
  try {
    const spec = /^https?:|^file:/i.test(String(base))
      ? new URL('../../shared/plugins/officialBounds.js', base).href
      : '/shared/plugins/officialBounds.js';
    boundsMod = await import(spec);
  } catch { return; }
  if (bounds === undefined) boundsMod.rememberOfficialBounds(raw);
  else boundsMod.installOfficialBounds(bounds && bounds.v === 1 ? bounds : null);
}


function traitRuntimeHash(raw) {
  const hashes = Object.values(raw.garrisons ?? {}).filter(g => g.operatorTrait).map(g => g.operatorTrait.runtime);
  if (!hashes.length) return null;
  if (hashes.some(h => typeof h !== 'string' || !/^[a-f0-9]{64}$/.test(h) || h !== hashes[0])) throw new Error('operator trait runtime pins differ');
  return hashes[0];
}
/** Verify on the page; the simulation Worker's connect-src remains none. */
export async function checkOperatorTraitRuntime(raw, fetchFn = (...args) => globalThis.fetch(...args)) {
  const expected = traitRuntimeHash(raw);
  if (!expected) return null;
  const source = await fetchFn(new URL('./operatorTraits.js?v=' + expected, import.meta.url).href, { cache: 'no-cache' });
  if (!source?.ok) throw new Error('operator trait runtime unavailable');
  const { sha256Hex } = await import('../../../shared/sha256.js');
  if (sha256Hex(new Uint8Array(await source.arrayBuffer())) !== expected) throw new Error('operator trait runtime hash mismatch');
  return expected;
}
