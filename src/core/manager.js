'use strict';
// Install, update, repair and uninstall plug-ins listed in the catalog.

const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { parseCatalog, isManagerTooOld, buildVersion, catalogEntries, readCatalogBundle, bundleUrlFor, notesFor } = require('./catalog');
const { compare, isValid } = require('./version');
const { listEntries, checkEntries } = require('./zip');
const { download } = require('./download');
const { applyOps, rollback, pruneBackups, exists } = require('./ops');
const { checkSymlinks } = require('./selfupdate');

const AE_TYPES = ['ae-plugin', 'cep-extension', 'scriptui-panel'];
const touchesAe = (components) => components.some((c) => AE_TYPES.includes(c.type));

function fail(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

const stamp = () => `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')}-${crypto.randomBytes(3).toString('hex')}`;

function createManager({
  host, managerVersion, catalogUrl, fetchImpl = globalThis.fetch,
  allowUnsigned = false, allowInsecureUrls = false, keys, elevate, minCatalogSerial = 0,
  catalogAttempts: CATALOG_ATTEMPTS = 2, retryDelayMs = 1500,
  // catalog.bundle.json (catalog + signature in one answer); derived from
  // catalogUrl when not given. null/'' turns it off.
  catalogBundleUrl,
  // After a signature mismatch or an older catalog (CDN catching up), checks
  // again in the background at these delays (about 7.5 minutes in all, longer
  // than the CDN's 5-minute cache). onCatalogChange runs when such a check
  // brings a newer catalog or the retries end.
  backgroundRetryDelaysMs = [30000, 60000, 120000, 240000],
  onCatalogChange = () => {},
  // Headers for a package URL (the license token for the license server's
  // /v1/packages). Returns {} for anything else.
  downloadHeaders = async () => ({}),
}) {
  const P = host.path;
  const stateFile = P.join(host.paths.appData, 'state.json');
  let catalog = null;
  let catalogNotice = null;
  let catalogRaw = null; // signed bytes, handed to the elevated helper to verify itself
  let catalogError = null;
  const bundleUrl = catalogBundleUrl === undefined ? bundleUrlFor(catalogUrl) : catalogBundleUrl || null;
  // Shown to the UI as status.catalogStatus (see the 0.2.3 contract).
  let catalogStatus = { serial: null, source: null, via: null, verifiedAt: null, lastAttemptAt: null, error: null, retry: null };
  let retryTimer = null;
  let retryAttempt = 0;

  async function readState() {
    try {
      const state = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
      if (state && state.schema === 1) return { plugins: {}, settings: {}, ...state };
    } catch { /* first run */ }
    return { schema: 1, plugins: {}, settings: {} };
  }

  async function writeState(state) {
    await fsp.mkdir(host.paths.appData, { recursive: true });
    const temporary = `${stateFile}.${process.pid}.tmp`;
    await fsp.writeFile(temporary, JSON.stringify(state, null, 2));
    await fsp.rename(temporary, stateFile);
  }

  async function fetchBytes(url) {
    const parsed = new URL(url);
    if (parsed.protocol === 'file:') return fsp.readFile(fileURLToPath(parsed));
    const response = await fetchImpl(url, { cache: 'no-store' });
    if (!response.ok) throw fail('CATALOG_UNAVAILABLE', `Catalog download failed (HTTP ${response.status})`);
    return Buffer.from(await response.arrayBuffer());
  }

  // raw.githubusercontent.com caches each file for up to 5 minutes, per
  // edge server and ignoring query strings. Right after a release it can
  // hand out the new catalog.json with the old .sig, or the old catalog to
  // a computer that has already seen the new one. Those answers are retried
  // and, if they persist while the cached copy is already the newest seen,
  // not reported as a problem.
  const TRANSIENT = new Set(['CATALOG_SIGNATURE', 'CATALOG_ROLLBACK']);

  // Newest-first sources: the bundle (one answer, always a matching pair),
  // then catalog.json + catalog.json.sig (what 0.2.2 and older read).
  async function fetchVerified(options, seenSerial) {
    const check = (bytes, signature, via) => {
      const fresh = parseCatalog(bytes, signature, options);
      // A replayed older catalog (still validly signed) must not roll
      // customers back to an older plug-in or manager.
      if ((fresh.serial || 0) < Math.max(seenSerial, minCatalogSerial)) throw fail('CATALOG_ROLLBACK', 'The server returned an older catalog than this computer has already seen');
      return { fresh, bytes, signature, via };
    };
    if (bundleUrl && !allowUnsigned) {
      try {
        const { bytes, signature } = readCatalogBundle(await fetchBytes(bundleUrl));
        return check(bytes, signature, 'bundle');
      } catch { /* not published yet, or stale/broken: use the two files */ }
    }
    const bytes = await fetchBytes(catalogUrl);
    const signature = allowUnsigned ? '' : (await fetchBytes(`${catalogUrl}.sig`)).toString('utf8');
    return check(bytes, signature, 'pair');
  }

  function cancelCatalogRetry() {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    retryAttempt = 0;
    catalogStatus = { ...catalogStatus, retry: null };
  }

  function scheduleRetry() {
    if (retryAttempt >= backgroundRetryDelaysMs.length) { cancelCatalogRetry(); return; }
    const delay = backgroundRetryDelaysMs[retryAttempt];
    retryAttempt += 1;
    const attempt = retryAttempt;
    catalogStatus = { ...catalogStatus, retry: { nextAt: new Date(Date.now() + delay).toISOString(), attempt, maxAttempts: backgroundRetryDelaysMs.length } };
    retryTimer = setTimeout(async () => {
      retryTimer = null;
      const before = catalog ? catalog.serial : null;
      try { await loadCatalog({ background: true }); } catch { /* reported through status */ }
      const changed = (catalog ? catalog.serial : null) !== before || !catalogStatus.retry;
      if (changed) { try { onCatalogChange(catalogStatus); } catch { /* UI gone */ } }
    }, delay);
    if (retryTimer.unref) retryTimer.unref();
  }

  // Loads the catalog from the network; falls back to the last verified copy.
  // A manual call cancels any scheduled background check and starts over.
  async function loadCatalog({ background = false } = {}) {
    if (!background) cancelCatalogRetry();
    const cacheFile = P.join(host.paths.appData, 'catalog-cache.json');
    const options = { allowUnsigned, allowInsecureUrls, keys };
    const state = await readState();
    const seenSerial = state.catalogSerial || 0;
    catalogNotice = null;
    const attemptAt = new Date().toISOString();
    try {
      let result;
      for (let attempt = 1; ; attempt++) {
        try {
          result = await fetchVerified(options, seenSerial);
          break;
        } catch (error) {
          if (!TRANSIENT.has(error.code) || attempt >= CATALOG_ATTEMPTS) throw error;
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
      }
      const { fresh, bytes, signature, via } = result;
      const serial = fresh.serial || 0;
      catalog = fresh;
      catalogRaw = { catalog: bytes.toString('base64'), signature };
      catalogError = null;
      if (serial > seenSerial) { state.catalogSerial = serial; await writeState(state); }
      await fsp.mkdir(host.paths.appData, { recursive: true });
      const temporary = `${cacheFile}.${process.pid}.tmp`;
      await fsp.writeFile(temporary, JSON.stringify({ catalog: bytes.toString('base64'), signature, verifiedAt: attemptAt, via }));
      await fsp.rename(temporary, cacheFile);
      cancelCatalogRetry();
      catalogStatus = { serial: fresh.serial ?? null, source: 'network', via, verifiedAt: attemptAt, lastAttemptAt: attemptAt, error: null, retry: null };
    } catch (error) {
      catalogError = { code: error.code || 'CATALOG_UNAVAILABLE', message: error.message };
      catalogStatus = { ...catalogStatus, lastAttemptAt: attemptAt, error: { ...catalogError } };
      try {
        const cached = JSON.parse(await fsp.readFile(cacheFile, 'utf8'));
        const parsed = parseCatalog(Buffer.from(cached.catalog, 'base64'), cached.signature, options);
        if ((parsed.serial || 0) < minCatalogSerial) throw new Error('Cached catalog is too old');
        catalog = parsed;
        catalogRaw = { catalog: cached.catalog, signature: cached.signature };
        catalogStatus = { ...catalogStatus, serial: parsed.serial ?? null, source: 'cache', via: cached.via || null, verifiedAt: cached.verifiedAt || catalogStatus.verifiedAt || null };
        if (error.code === 'CATALOG_ROLLBACK' && (parsed.serial || 0) >= seenSerial) {
          // The server is only behind this computer: the cached copy is
          // already the newest catalog. Nothing to tell the customer.
          catalogNotice = catalogError;
          catalogError = null;
          // Nothing for the UI to warn about either.
          catalogStatus = { ...catalogStatus, source: 'cache-current', error: null };
        } else if (TRANSIENT.has(error.code)) {
          catalogError.cached = true;
        } else {
          catalogError.offline = true;
        }
      } catch { /* nothing cached */ }
      // Mismatched catalog/signature or a lagging server usually clears up
      // within the CDN's cache time: look again later, without blocking.
      if (TRANSIENT.has(error.code) && catalogError) scheduleRetry();
      else if (background) cancelCatalogRetry();
    }
    return catalog;
  }

  const findPlugin = (id) => catalogEntries(catalog).find((plugin) => plugin.id === id);

  // Where a standalone app goes. macOS: /Applications when this user may
  // write there (admins can), otherwise ~/Applications. Windows: the
  // per-user Programs folder, like other per-user installers.
  async function appDirs() {
    if (host.key === 'mac') return [host.paths.applications, host.paths.userApplications];
    if (host.key === 'win') return [host.paths.userPrograms];
    return [];
  }
  async function appDir() {
    const [preferred, fallback] = await appDirs();
    if (!fallback || await host.canWrite(preferred)) return preferred;
    return fallback;
  }

  async function readProbe(file, pattern) {
    try {
      const match = new RegExp(pattern).exec(await fsp.readFile(file, 'utf8'));
      return match ? (match[1] || match[0]) : null;
    } catch { return null; }
  }

  // Where each component lands for the given AE folders.
  async function destinations(component, aeTargets) {
    const name = P.basename(component.source);
    switch (component.type) {
      case 'ae-plugin': return aeTargets.map((dir) => P.join(dir, name));
      case 'cep-extension': return [P.join(host.paths.cepExtensions, name)];
      case 'scriptui-panel': return (await host.findScriptPanelDirs()).map((entry) => P.join(entry.dir, name));
      case 'user-files': return [P.join(host.paths.userFilesBase, ...component.dest.split('/'))];
      case 'app': return [P.join(await appDir(), name)];
      default: return [];
    }
  }

  // Version of an installed copy from the catalog's versionProbe: `plistKey`
  // (0.2.3+, read from the property list, XML or binary) or the `pattern`.
  async function probeVersion(dest, probe) {
    if (!probe) return { version: null, versionSource: null };
    const file = P.join(dest, ...probe.file.split('/'));
    if (probe.plistKey) {
      let version = null;
      if (host.key === 'mac' && !host.root) {
        const result = await host.exec('/usr/bin/plutil', ['-extract', probe.plistKey, 'raw', '-o', '-', file]);
        if (result.code === 0 && result.stdout.trim()) version = result.stdout.trim();
      }
      if (!version) {
        const key = probe.plistKey.replace(/[.]/g, '\\.');
        version = await readProbe(file, `<key>${key}</key>\\s*<string>([^<]+)</string>`);
      }
      if (version) return { version, versionSource: 'plist' };
    }
    const version = await readProbe(file, probe.pattern);
    return version ? { version, versionSource: 'probe' } : { version: null, versionSource: null };
  }

  const aeNameOf = (aeInstalls, dest) => {
    const ae = aeInstalls.find((entry) => P.dirname(dest) === entry.pluginDir);
    return ae ? ae.name : null;
  };

  // Same-named bundles of an ae-plugin component elsewhere under a Plug-ins
  // folder (up to two levels down, e.g. Plug-ins/Luma/LumaParticles.plugin).
  // Reported only: the manager never replaces or deletes them.
  async function findDuplicates(name, aeInstalls, expected) {
    const found = [];
    const walk = async (dir, depth, ae) => {
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const full = P.join(dir, entry.name);
        if (entry.name === name) {
          if (!expected.has(full)) found.push({ path: full, aeName: ae.name });
        } else if (depth < 2 && !/\.(plugin|bundle|app)$/i.test(entry.name) && !entry.name.startsWith('.')) {
          await walk(full, depth + 1, ae);
        }
      }
    };
    for (const ae of aeInstalls) await walk(ae.pluginDir, 0, ae);
    return found;
  }

  // Per component: where copies are, their versions, what an install would
  // replace; plus same-named copies outside those places (see the 0.2.3
  // contract, status.plugins[].components / duplicates).
  async function inspectComponents(build, aeInstalls, installed) {
    const targets = installed && Array.isArray(installed.aeTargets) && installed.aeTargets.length
      ? installed.aeTargets : aeInstalls.map((ae) => ae.pluginDir);
    const components = [];
    const duplicates = [];
    for (const component of build.components) {
      const name = P.basename(component.source);
      const places = component.type === 'app'
        ? (await appDirs()).map((dir) => P.join(dir, name))
        : await destinations(component, aeInstalls.map((ae) => ae.pluginDir));
      const found = [];
      for (const dest of places) {
        if (!(await exists(dest))) continue;
        let { version, versionSource } = await probeVersion(dest, component.versionProbe);
        if (!version && installed && installed.components.some((c) => c.dest === dest)) {
          version = installed.version;
          versionSource = 'state';
        }
        found.push({ path: dest, version, versionSource, aeName: component.type === 'ae-plugin' ? aeNameOf(aeInstalls, dest) : null });
      }
      const replaceTargets = component.type === 'app'
        ? [P.join(await appDir(), name)]
        : await destinations(component, targets);
      components.push({ type: component.type, name, found, replaceTargets });
      if (component.type === 'ae-plugin') {
        for (const dup of await findDuplicates(name, aeInstalls, new Set(places))) {
          const { version } = await probeVersion(dup.path, component.versionProbe);
          duplicates.push({ component: name, path: dup.path, version, aeName: dup.aeName });
        }
      }
    }
    return { components, duplicates };
  }

  // A version for the old single "installed outside the manager" line: the
  // first version read from any component, else 'unknown' when files exist.
  function externalVersionOf(components) {
    const all = components.flatMap((c) => c.found);
    if (!all.length) return null;
    const known = all.find((f) => f.version);
    return known ? known.version : 'unknown';
  }

  async function getStatus() {
    const state = await readState();
    const aeInstalls = await findAfterEffects(state);
    const plugins = [];
    for (const plugin of catalogEntries(catalog)) {
      const build = plugin.platforms[host.key];
      const installed = state.plugins[plugin.id] || null;
      const entry = {
        id: plugin.id, name: plugin.name, description: plugin.description, releaseNotes: plugin.releaseNotes,
        homepage: plugin.homepage, latestVersion: buildVersion(plugin, build), installedVersion: installed ? installed.version : null,
        aeTargets: installed ? installed.aeTargets : null, externalVersion: null,
        needsAfterEffects: Boolean(build && build.components.some((c) => c.type === 'ae-plugin')),
        // Blocked while After Effects runs (standalone apps are not).
        touchesAe: Boolean(build && touchesAe(build.components)),
        isApp: Boolean(build && build.components.some((c) => c.type === 'app')),
        size: build ? build.size : null,
        // Every version the user can pick ("other versions"), newest first.
        // notes (0.3.0+): that version's own changelog, never another's.
        versions: build ? [build, ...(build.previous || [])].filter((b) => !b.unsupported).map((b, index) => {
          const version = buildVersion(plugin, b);
          const comparable = Boolean(installed) && isValid(installed.version) && isValid(version);
          return {
            version, size: b.size, notes: notesFor(plugin, version), latest: index === 0,
            installed: comparable && compare(version, installed.version) === 0,
            newer: comparable && compare(version, installed.version) > 0,
          };
        }) : [],
      };
      if (build) Object.assign(entry, await inspectComponents(build, aeInstalls, installed));
      if (!build) entry.status = 'unavailable';
      else if (isManagerTooOld(plugin, managerVersion, build)) entry.status = 'manager-too-old';
      else if (installed) {
        const missing = [];
        for (const component of installed.components) if (!(await exists(component.dest))) missing.push(component.dest);
        entry.missing = missing;
        entry.status = missing.length ? 'broken' : compare(installed.version, entry.latestVersion) < 0 ? 'update-available' : 'installed';
      } else {
        entry.externalVersion = externalVersionOf(entry.components);
        entry.status = entry.externalVersion ? 'external' : 'not-installed';
      }
      plugins.push(entry);
    }
    // Installed through the manager but no longer in the catalog.
    for (const [id, installed] of Object.entries(state.plugins)) {
      if (findPlugin(id)) continue;
      plugins.push({
        id, name: installed.name || id, installedVersion: installed.version, status: 'orphaned',
        touchesAe: touchesAe(installed.components), isApp: installed.components.some((c) => c.type === 'app'),
      });
    }
    return {
      platform: host.key,
      managerVersion,
      latestManager: catalog && catalog.manager ? catalog.manager : null,
      latestManagerNotes: catalog && catalog.manager ? notesFor(catalog.manager, catalog.manager.latestVersion) : null,
      catalogError,
      catalogNotice,
      catalogStatus: { ...catalogStatus, error: catalogStatus.error ? { ...catalogStatus.error } : null, retry: catalogStatus.retry ? { ...catalogStatus.retry } : null },
      aeInstalls: aeInstalls.map(({ name, pluginDir, custom }) => ({ name, pluginDir, custom: Boolean(custom) })),
      aeRunning: await host.isAfterEffectsRunning(),
      settings: state.settings,
      plugins,
    };
  }

  // Found automatically, plus folders the user picked (settings.aeFolders).
  const findAfterEffects = (state) => host.findAfterEffects({ extraFolders: state.settings.aeFolders || [] });

  // A folder the user picked in the system folder dialog when AE was not
  // found. Custom folders must be writable by the user: the administrator
  // helper only writes into AE folders it can verify itself (on macOS:
  // owned by root and holding Adobe's signed app; never on Windows, where
  // an admin-only AE is listed in the registry and found without this).
  async function addAeFolder(folder) {
    const ae = await host.inspectAfterEffectsFolder(String(folder));
    if (!ae) throw fail('AE_FOLDER_INVALID', `No After Effects in ${folder}`);
    const state = await readState();
    const same = (a, b) => (host.key === 'win' ? a.toLowerCase() === b.toLowerCase() : a === b);
    const known = (await findAfterEffects(state)).find((x) => same(x.pluginDir, ae.pluginDir));
    if (known) return { name: known.name, pluginDir: known.pluginDir, custom: Boolean(known.custom), added: false };
    if (host.key === 'win' && !(await host.canWrite(ae.pluginDir))) {
      throw fail('AE_FOLDER_NEEDS_ADMIN', `${ae.pluginDir} needs administrator rights`);
    }
    state.settings.aeFolders = [...(state.settings.aeFolders || []), ae.pluginDir];
    if (Array.isArray(state.settings.aeTargets)) state.settings.aeTargets = [...state.settings.aeTargets, ae.pluginDir];
    await writeState(state);
    return { name: ae.name, pluginDir: ae.pluginDir, custom: true, added: true };
  }

  // Forget a picked folder. Plug-ins already installed there stay.
  async function removeAeFolder(pluginDir) {
    const state = await readState();
    const keep = (dir) => dir !== pluginDir;
    state.settings.aeFolders = (state.settings.aeFolders || []).filter(keep);
    if (Array.isArray(state.settings.aeTargets)) state.settings.aeTargets = state.settings.aeTargets.filter(keep);
    await writeState(state);
    return state.settings;
  }

  async function saveSettings(settings) {
    const state = await readState();
    state.settings = { ...state.settings, ...settings };
    await writeState(state);
    return state.settings;
  }

  // Splits ops into ones this process can do and ones needing admin rights.
  // The admin part is not sent as file operations: the helper gets the signed
  // catalog, the plug-in id, the package and the AE folders, and works out
  // and checks every path itself. The user part runs first and is rolled
  // back if the admin part fails.
  async function execute(ops, { action, pluginId, zip, version, onProgress }) {
    const userOps = [];
    const adminOps = [];
    for (const op of ops) {
      const dir = P.dirname(op.dest);
      const writable = (await exists(dir)) ? await host.canWrite(dir) : await host.canWrite(P.dirname(dir));
      (op.admin && !writable ? adminOps : userOps).push(op);
    }
    onProgress({ phase: 'install' });
    const journal = await applyOps(host, userOps.map(({ admin, ...op }) => op));
    if (!adminOps.length) return [];
    onProgress({ phase: 'admin' });
    try {
      if (!catalogRaw) throw fail('CATALOG_UNAVAILABLE', 'No verified catalog');
      const installs = adminOps.filter((op) => op.kind === 'install');
      const result = await elevate({
        action,
        pluginId,
        catalog: catalogRaw.catalog,
        signature: catalogRaw.signature,
        zip: installs.length ? zip : undefined,
        // The helper checks the package against this version in the signed catalog.
        version: installs.length ? version : undefined,
        aeTargets: [...new Set(installs.map((op) => P.dirname(op.dest)))],
        removeDests: adminOps.filter((op) => op.kind === 'remove').map((op) => op.dest),
      });
      return (result && result.dests) || installs.map((op) => op.dest);
    } catch (error) {
      const problems = await rollback(host, journal);
      error.rollbackProblems = [...(error.rollbackProblems || []), ...problems];
      throw error;
    }
  }

  // version: one of getStatus().versions (default: the latest).
  async function install(id, { aeTargets, allowUnsignedCep = false, version: wanted, onProgress = () => {} } = {}) {
    const plugin = findPlugin(id);
    if (!plugin) throw fail('NOT_FOUND', `Unknown plug-in ${id}`);
    const latest = plugin.platforms[host.key];
    if (!latest) throw fail('NOT_AVAILABLE', `${id} is not available for this platform`);
    const build = !wanted || wanted === buildVersion(plugin, latest)
      ? latest
      : (latest.previous || []).find((b) => b.version === wanted);
    if (!build) throw fail('VERSION_NOT_FOUND', `${id} ${wanted} is not available`);
    if (isManagerTooOld(plugin, managerVersion, build)) throw fail('MANAGER_TOO_OLD', `Update LUMA Manager to ${plugin.minManagerVersion || 'the latest version'} or later`);

    const version = buildVersion(plugin, build);
    const state = await readState();
    const previous = state.plugins[id] || null;
    await checkNotRunning([...build.components, ...(previous ? previous.components : [])], previous);
    const detected = (await findAfterEffects(state)).map((ae) => ae.pluginDir);
    const needsAe = build.components.some((c) => c.type === 'ae-plugin');
    let targets = aeTargets || (previous && previous.aeTargets) || state.settings.aeTargets || detected;
    targets = targets.filter((dir) => detected.includes(dir));
    if (needsAe && !targets.length) throw fail('NO_AFTER_EFFECTS', 'No After Effects installation selected');
    if (build.components.some((c) => c.type === 'scriptui-panel') && !(await host.findScriptPanelDirs()).length) {
      throw fail('NO_AE_PREFERENCES', 'Launch After Effects once, then try again');
    }
    // A CEP extension signed with a ZXP certificate loads without
    // PlayerDebugMode, so only unsigned ones need the user's consent.
    const cepVersions = [...new Set(build.components.filter((c) => c.type === 'cep-extension' && !c.signed).flatMap((c) => c.cepVersions || [11, 12]))];
    const cepPrevious = {};
    for (const version of cepVersions) cepPrevious[version] = await host.getCepDebugMode(version);
    if (cepVersions.some((version) => cepPrevious[version] !== '1') && !allowUnsignedCep) {
      throw fail('CEP_CONSENT_REQUIRED', 'This plug-in has an unsigned panel', { cepVersions });
    }

    const downloads = P.join(host.paths.appData, 'Downloads');
    await fsp.mkdir(downloads, { recursive: true });
    const zip = P.join(downloads, `${id}-${version}-${host.key}.zip`);
    onProgress({ phase: 'download', received: 0, total: build.size });
    await download({
      url: build.url, sha256: build.sha256, size: build.size, destination: zip, fetchImpl,
      headers: await downloadHeaders(build.url, { kind: previous ? 'update' : 'install' }),
      onProgress: (received, total) => onProgress({ phase: 'download', received, total }),
    });

    onProgress({ phase: 'extract' });
    const appSources = build.components.filter((c) => c.type === 'app').map((c) => c.source);
    // Apps (Electron frameworks on macOS) contain symlinks; they are allowed
    // only inside an app and must point inside it, checked after extraction.
    const entries = checkEntries(await listEntries(zip), { allowSymlinks: appSources.length > 0 });
    const staging = await fsp.mkdtemp(P.join(host.paths.appData, 'staging-'));
    try {
      await host.extractZip(zip, staging);
      const base = build.root ? P.join(staging, ...build.root.split('/')) : staging;
      if (entries.some((entry) => entry.isSymlink)) await checkAppLinks(staging, base, appSources);
      const backupBase = P.join(host.paths.appData, 'Backups', id, stamp());
      const ops = [];
      const components = [];
      for (const component of build.components) {
        const source = P.join(base, ...component.source.split('/'));
        if (!(await exists(source))) throw fail('PACKAGE_INVALID', `Package is missing ${component.source}`);
        // Without its signature CEP would not load a "signed" panel, and the
        // user was never asked to allow unsigned ones: refuse it here.
        if (component.type === 'cep-extension' && component.signed && !(await exists(P.join(source, 'META-INF', 'signatures.xml')))) {
          throw fail('PACKAGE_INVALID', `${component.source} is not signed`);
        }
        for (const dest of await destinations(component, targets)) {
          const op = { kind: 'install', source, dest, backupDir: P.join(backupBase, String(ops.length)), admin: component.type === 'ae-plugin' };
          if (component.type === 'app') {
            op.stageDir = P.dirname(dest);
            await fsp.mkdir(op.stageDir, { recursive: true });
          }
          ops.push(op);
          if (component.type === 'app' && component.exe) components.push({ type: 'app', dest, exe: component.exe });
          else if (component.type === 'cep-extension' && component.signed) components.push({ type: component.type, dest, signed: true });
          else components.push({ type: component.type, dest });
        }
      }
      // Windows: a Start Menu entry for each app that asks for one. Made
      // after the files are in place; recorded so uninstall removes it.
      const shortcuts = host.key === 'win'
        ? build.components.filter((c) => c.type === 'app' && c.shortcut && c.exe).map((c) => {
          const app = components.find((x) => x.type === 'app' && P.basename(x.dest) === P.basename(c.source));
          return { type: 'shortcut', dest: P.join(host.paths.startMenu, `${P.basename(c.source)}.lnk`), target: P.join(app.dest, c.exe) };
        })
        : [];
      components.push(...shortcuts.map(({ type, dest }) => ({ type, dest })));
      // Files from the previous install that the new one does not replace
      // (an AE version was deselected, or a component was dropped).
      const newDests = new Set(components.map((c) => c.dest));
      for (const old of previous ? previous.components : []) {
        if (newDests.has(old.dest)) continue;
        if (old.type === 'shortcut') ops.push({ kind: 'remove', dest: old.dest, backupDir: P.join(backupBase, String(ops.length)) });
        else ops.push({ kind: 'remove', dest: old.dest, backupDir: P.join(backupBase, String(ops.length)), admin: old.type === 'ae-plugin' });
      }
      const adminDests = await execute(ops, { action: 'install', pluginId: id, zip, version, onProgress });
      const made = [];
      for (const shortcut of shortcuts) if (await host.createShortcut(shortcut.dest, shortcut.target)) made.push(shortcut.dest);
      const installedComponents = components.filter((c) => c.type !== 'shortcut' || made.includes(c.dest));

      if (cepVersions.length) {
        if (!state.cepPrevious) state.cepPrevious = cepPrevious;
        for (const version of cepVersions) if (cepPrevious[version] !== '1') await host.setCepDebugMode(version, '1');
      }
      state.plugins[id] = {
        name: typeof plugin.name === 'string' ? plugin.name : Object.values(plugin.name)[0],
        version,
        installedAt: new Date().toISOString(),
        aeTargets: needsAe ? targets : [],
        components: installedComponents.map((c) => ({ ...c, admin: adminDests.includes(c.dest) })),
      };
      // An update from an unsigned to a signed panel may leave no plug-in
      // that needs PlayerDebugMode.
      await restoreCepIfUnused(state, { replacedUnsigned: !!previous && previous.components.some(isUnsignedCep) && !installedComponents.some(isUnsignedCep) });
      await writeState(state);
      // The old files were kept only to undo a failed install.
      await pruneBackups(host, P.join(host.paths.appData, 'Backups', id), 0);
      await fsp.rm(zip, { force: true });
      onProgress({ phase: 'done' });
      return state.plugins[id];
    } finally {
      await fsp.rm(staging, { recursive: true, force: true });
    }
  }

  // AE must be closed for anything AE loads; an app must be closed before
  // its own files are replaced or removed.
  async function checkNotRunning(components, installed) {
    if (touchesAe(components) && await host.isAfterEffectsRunning()) throw fail('AE_RUNNING', 'Quit After Effects first');
    for (const component of installed ? installed.components : []) {
      if (component.type === 'app' && await host.isAppRunning(component.dest, component.exe)) {
        throw fail('APP_RUNNING', `Quit ${P.basename(component.dest)} first`);
      }
    }
    for (const component of components) {
      if (component.type !== 'app' || !component.source) continue;
      for (const dir of await appDirs()) {
        const dest = P.join(dir, P.basename(component.source));
        if (await exists(dest) && await host.isAppRunning(dest, component.exe)) {
          throw fail('APP_RUNNING', `Quit ${P.basename(dest)} first`);
        }
      }
    }
  }

  // Every link in the package must sit inside an app component and point
  // inside that same app (a link that is fine in the staging folder could
  // escape once the app is copied elsewhere).
  async function checkAppLinks(staging, base, appSources) {
    const roots = appSources.map((source) => P.join(base, ...source.split('/')));
    for (const root of roots) if (await exists(root)) await checkSymlinks(P, root);
    const walk = async (dir) => {
      for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
        const full = P.join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          if (!roots.some((root) => full.startsWith(root + P.sep))) throw fail('PACKAGE_INVALID', `Link outside an app: ${full}`);
        } else if (entry.isDirectory()) await walk(full);
      }
    };
    await walk(staging);
  }

  // Path to open an installed app with.
  async function appLaunchPath(id) {
    const state = await readState();
    const installed = state.plugins[id];
    const app = installed && installed.components.find((c) => c.type === 'app');
    if (!app) throw fail('NOT_INSTALLED', `${id} is not an installed app`);
    const target = host.key === 'win' ? P.join(app.dest, app.exe) : app.dest;
    if (!(await exists(target))) throw fail('NOT_INSTALLED', `${target} is missing`);
    return target;
  }

  // Once no installed LUMA plug-in has an unsigned panel (signed panels load
  // without PlayerDebugMode), turn PlayerDebugMode back off. A version the
  // manager turned on goes back to its earlier value. One that was already on
  // (LUMA's old installers turned it on themselves) goes off too, unless
  // another unsigned CEP extension is installed that still needs it.
  // `replacedUnsigned`: this install or uninstall took an unsigned LUMA panel away.
  const isUnsignedCep = (c) => c.type === 'cep-extension' && !c.signed;
  async function restoreCepIfUnused(state, { replacedUnsigned = false } = {}) {
    if (!state.cepPrevious && !replacedUnsigned) return;
    if (Object.values(state.plugins).some((p) => p.components.some(isUnsignedCep))) return;
    const previous = state.cepPrevious || {};
    const versions = [...new Set([11, 12, ...Object.keys(previous).map(Number)])];
    let othersNeedIt = null;
    for (const version of versions) {
      const before = Object.prototype.hasOwnProperty.call(previous, version) ? previous[version] : '1';
      if (before !== '1') {
        await host.setCepDebugMode(version, before);
        continue;
      }
      if (othersNeedIt === null) othersNeedIt = (await host.findUnsignedCepExtensions()).length > 0;
      if (othersNeedIt) continue;
      if ((await host.getCepDebugMode(version)) === '1') await host.setCepDebugMode(version, '0');
    }
    delete state.cepPrevious;
  }

  async function uninstall(id, { onProgress = () => {} } = {}) {
    const state = await readState();
    const installed = state.plugins[id];
    if (!installed) throw fail('NOT_INSTALLED', `${id} is not installed`);
    await checkNotRunning(installed.components, installed);
    const backupBase = P.join(host.paths.appData, 'Backups', id, `${stamp()}-removed`);
    const ops = installed.components.map((component, index) => ({
      kind: 'remove', dest: component.dest, backupDir: P.join(backupBase, String(index)), admin: component.type === 'ae-plugin',
    }));
    await execute(ops, { action: 'uninstall', pluginId: id, onProgress });
    delete state.plugins[id];
    await restoreCepIfUnused(state, { replacedUnsigned: installed.components.some(isUnsignedCep) });
    await writeState(state);
    await pruneBackups(host, P.join(host.paths.appData, 'Backups', id), 0);
    onProgress({ phase: 'done' });
  }

  return { loadCatalog, cancelCatalogRetry, getStatus, install, uninstall, saveSettings, addAeFolder, removeAeFolder, readState, appLaunchPath, getCatalog: () => catalog };
}

module.exports = { createManager };
