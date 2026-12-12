'use strict';
// Install, update, repair and uninstall plug-ins listed in the catalog.

const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { parseCatalog, isManagerTooOld, buildVersion } = require('./catalog');
const { compare } = require('./version');
const { listEntries, checkEntries } = require('./zip');
const { download } = require('./download');
const { applyOps, rollback, pruneBackups, exists } = require('./ops');

function fail(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

const stamp = () => `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')}-${crypto.randomBytes(3).toString('hex')}`;

function createManager({
  host, managerVersion, catalogUrl, fetchImpl = globalThis.fetch,
  allowUnsigned = false, allowInsecureUrls = false, keys, elevate, minCatalogSerial = 0,
}) {
  const P = host.path;
  const stateFile = P.join(host.paths.appData, 'state.json');
  let catalog = null;
  let catalogRaw = null; // signed bytes, handed to the elevated helper to verify itself
  let catalogError = null;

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

  // Loads the catalog from the network; falls back to the last verified copy.
  async function loadCatalog() {
    const cacheFile = P.join(host.paths.appData, 'catalog-cache.json');
    const options = { allowUnsigned, allowInsecureUrls, keys };
    try {
      const bytes = await fetchBytes(catalogUrl);
      const signature = allowUnsigned ? '' : (await fetchBytes(`${catalogUrl}.sig`)).toString('utf8');
      const fresh = parseCatalog(bytes, signature, options);
      // A replayed older catalog (still validly signed) must not roll
      // customers back to an older plug-in or manager.
      const state = await readState();
      const serial = fresh.serial || 0;
      if (serial < Math.max(state.catalogSerial || 0, minCatalogSerial)) throw fail('CATALOG_ROLLBACK', 'The server returned an older catalog than this computer has already seen');
      catalog = fresh;
      catalogRaw = { catalog: bytes.toString('base64'), signature };
      catalogError = null;
      if (serial > (state.catalogSerial || 0)) { state.catalogSerial = serial; await writeState(state); }
      await fsp.mkdir(host.paths.appData, { recursive: true });
      await fsp.writeFile(cacheFile, JSON.stringify({ catalog: bytes.toString('base64'), signature }));
    } catch (error) {
      catalogError = { code: error.code || 'CATALOG_UNAVAILABLE', message: error.message };
      try {
        const cached = JSON.parse(await fsp.readFile(cacheFile, 'utf8'));
        const parsed = parseCatalog(Buffer.from(cached.catalog, 'base64'), cached.signature, options);
        if ((parsed.serial || 0) < minCatalogSerial) throw new Error('Cached catalog is too old');
        catalog = parsed;
        catalogRaw = { catalog: cached.catalog, signature: cached.signature };
        catalogError.offline = true;
      } catch { /* nothing cached */ }
    }
    return catalog;
  }

  const findPlugin = (id) => catalog && catalog.plugins.find((plugin) => plugin.id === id);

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
      default: return [];
    }
  }

  async function detectExternal(build, aeInstalls) {
    for (const component of build.components) {
      const dests = await destinations(component, aeInstalls.map((ae) => ae.pluginDir));
      for (const dest of dests) {
        if (!(await exists(dest))) continue;
        if (component.versionProbe) {
          const version = await readProbe(P.join(dest, ...component.versionProbe.file.split('/')), component.versionProbe.pattern);
          if (version) return version;
        }
        return 'unknown';
      }
    }
    return null;
  }

  async function getStatus() {
    const state = await readState();
    const aeInstalls = await host.findAfterEffects();
    const plugins = [];
    for (const plugin of catalog ? catalog.plugins : []) {
      const build = plugin.platforms[host.key];
      const installed = state.plugins[plugin.id] || null;
      const entry = {
        id: plugin.id, name: plugin.name, description: plugin.description, releaseNotes: plugin.releaseNotes,
        homepage: plugin.homepage, latestVersion: buildVersion(plugin, build), installedVersion: installed ? installed.version : null,
        aeTargets: installed ? installed.aeTargets : null, externalVersion: null,
        needsAfterEffects: Boolean(build && build.components.some((c) => c.type === 'ae-plugin')),
        size: build ? build.size : null,
      };
      if (!build) entry.status = 'unavailable';
      else if (isManagerTooOld(plugin, managerVersion)) entry.status = 'manager-too-old';
      else if (installed) {
        const missing = [];
        for (const component of installed.components) if (!(await exists(component.dest))) missing.push(component.dest);
        entry.missing = missing;
        entry.status = missing.length ? 'broken' : compare(installed.version, entry.latestVersion) < 0 ? 'update-available' : 'installed';
      } else {
        entry.externalVersion = await detectExternal(build, aeInstalls);
        entry.status = entry.externalVersion ? 'external' : 'not-installed';
      }
      plugins.push(entry);
    }
    // Installed through the manager but no longer in the catalog.
    for (const [id, installed] of Object.entries(state.plugins)) {
      if (findPlugin(id)) continue;
      plugins.push({ id, name: installed.name || id, installedVersion: installed.version, status: 'orphaned' });
    }
    return {
      platform: host.key,
      managerVersion,
      latestManager: catalog && catalog.manager ? catalog.manager : null,
      catalogError,
      aeInstalls: aeInstalls.map(({ name, pluginDir }) => ({ name, pluginDir })),
      aeRunning: await host.isAfterEffectsRunning(),
      settings: state.settings,
      plugins,
    };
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
  async function execute(ops, { action, pluginId, zip, onProgress }) {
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

  async function install(id, { aeTargets, allowUnsignedCep = false, onProgress = () => {} } = {}) {
    const plugin = findPlugin(id);
    if (!plugin) throw fail('NOT_FOUND', `Unknown plug-in ${id}`);
    const build = plugin.platforms[host.key];
    if (!build) throw fail('NOT_AVAILABLE', `${id} is not available for this platform`);
    if (isManagerTooOld(plugin, managerVersion)) throw fail('MANAGER_TOO_OLD', `Update LUMA Manager to ${plugin.minManagerVersion} or later`);
    if (await host.isAfterEffectsRunning()) throw fail('AE_RUNNING', 'Quit After Effects first');

    const version = buildVersion(plugin, build);
    const state = await readState();
    const previous = state.plugins[id] || null;
    const detected = (await host.findAfterEffects()).map((ae) => ae.pluginDir);
    const needsAe = build.components.some((c) => c.type === 'ae-plugin');
    let targets = aeTargets || (previous && previous.aeTargets) || state.settings.aeTargets || detected;
    targets = targets.filter((dir) => detected.includes(dir));
    if (needsAe && !targets.length) throw fail('NO_AFTER_EFFECTS', 'No After Effects installation selected');
    if (build.components.some((c) => c.type === 'scriptui-panel') && !(await host.findScriptPanelDirs()).length) {
      throw fail('NO_AE_PREFERENCES', 'Launch After Effects once, then try again');
    }
    const cepVersions = [...new Set(build.components.filter((c) => c.type === 'cep-extension').flatMap((c) => c.cepVersions || [11, 12]))];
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
      onProgress: (received, total) => onProgress({ phase: 'download', received, total }),
    });

    onProgress({ phase: 'extract' });
    checkEntries(await listEntries(zip));
    const staging = await fsp.mkdtemp(P.join(host.paths.appData, 'staging-'));
    try {
      await host.extractZip(zip, staging);
      const base = build.root ? P.join(staging, ...build.root.split('/')) : staging;
      const backupBase = P.join(host.paths.appData, 'Backups', id, stamp());
      const ops = [];
      const components = [];
      for (const component of build.components) {
        const source = P.join(base, ...component.source.split('/'));
        if (!(await exists(source))) throw fail('PACKAGE_INVALID', `Package is missing ${component.source}`);
        for (const dest of await destinations(component, targets)) {
          ops.push({ kind: 'install', source, dest, backupDir: P.join(backupBase, String(ops.length)), admin: component.type === 'ae-plugin' });
          components.push({ type: component.type, dest });
        }
      }
      // Files from the previous install that the new one does not replace
      // (an AE version was deselected, or a component was dropped).
      const newDests = new Set(components.map((c) => c.dest));
      for (const old of previous ? previous.components : []) {
        if (newDests.has(old.dest)) continue;
        ops.push({ kind: 'remove', dest: old.dest, backupDir: P.join(backupBase, String(ops.length)), admin: old.type === 'ae-plugin' });
      }
      const adminDests = await execute(ops, { action: 'install', pluginId: id, zip, onProgress });

      if (cepVersions.length) {
        if (!state.cepPrevious) state.cepPrevious = cepPrevious;
        for (const version of cepVersions) if (cepPrevious[version] !== '1') await host.setCepDebugMode(version, '1');
      }
      state.plugins[id] = {
        name: typeof plugin.name === 'string' ? plugin.name : Object.values(plugin.name)[0],
        version,
        installedAt: new Date().toISOString(),
        aeTargets: needsAe ? targets : [],
        components: components.map((c) => ({ ...c, admin: adminDests.includes(c.dest) })),
      };
      await writeState(state);
      await pruneBackups(host, P.join(host.paths.appData, 'Backups', id));
      await fsp.rm(zip, { force: true });
      onProgress({ phase: 'done' });
      return state.plugins[id];
    } finally {
      await fsp.rm(staging, { recursive: true, force: true });
    }
  }

  async function uninstall(id, { onProgress = () => {} } = {}) {
    const state = await readState();
    const installed = state.plugins[id];
    if (!installed) throw fail('NOT_INSTALLED', `${id} is not installed`);
    if (await host.isAfterEffectsRunning()) throw fail('AE_RUNNING', 'Quit After Effects first');
    const backupBase = P.join(host.paths.appData, 'Backups', id, `${stamp()}-removed`);
    const ops = installed.components.map((component, index) => ({
      kind: 'remove', dest: component.dest, backupDir: P.join(backupBase, String(index)), admin: component.type === 'ae-plugin',
    }));
    await execute(ops, { action: 'uninstall', pluginId: id, onProgress });
    delete state.plugins[id];
    // Put CEP back the way it was once no installed plug-in needs it.
    const cepStillNeeded = Object.values(state.plugins).some((p) => p.components.some((c) => c.type === 'cep-extension'));
    if (state.cepPrevious && !cepStillNeeded) {
      for (const [version, value] of Object.entries(state.cepPrevious)) if (value !== '1') await host.setCepDebugMode(Number(version), value);
      delete state.cepPrevious;
    }
    await writeState(state);
    await pruneBackups(host, P.join(host.paths.appData, 'Backups', id));
    onProgress({ phase: 'done' });
  }

  return { loadCatalog, getStatus, install, uninstall, saveSettings, readState, getCatalog: () => catalog };
}

module.exports = { createManager };
