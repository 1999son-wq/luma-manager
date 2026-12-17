'use strict';
const path = require('node:path');

// Elevated Windows run: carry out one request and exit before any window exists.
const requestFlag = process.argv.indexOf('--luma-privileged-request');
if (requestFlag !== -1) {
  const { app } = require('electron');
  const requestFile = process.argv[requestFlag + 1];
  if (!requestFile || !path.isAbsolute(requestFile)) app.exit(2);
  else require('../core/privileged').runRequestFile(requestFile).then((result) => app.exit(result.ok ? 0 : 1), () => app.exit(1));
  return;
}

const os = require('node:os');
const { app, BrowserWindow, ipcMain, net, shell, Menu, clipboard, dialog, safeStorage } = require('electron');
const { createHost } = require('../core/host');
const { createManager } = require('../core/manager');
const { runElevated } = require('../core/elevate');
const selfUpdate = require('../core/selfupdate');
const diagnostics = require('../core/diagnostics');
const { TRUSTED_PUBLIC_KEYS, LICENSE_PUBLIC_KEYS } = require('../core/trust');
const { createLicenseClient } = require('../core/license');
const pkg = require('../../package.json');

const CATALOG_URL = (!app.isPackaged && process.env.LUMA_CATALOG_URL) || pkg.lumaManager.catalogUrl;
// Unsigned catalogs are a development convenience only.
const ALLOW_UNSIGNED = !app.isPackaged && (process.env.LUMA_ALLOW_UNSIGNED_CATALOG === '1' || TRUSTED_PUBLIC_KEYS.length === 0);

if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

// Development only: run against a fake macOS/Windows folder tree (tests/e2e).
const host = !app.isPackaged && process.env.LUMA_FAKE_ROOT
  ? createHost({ platform: process.env.LUMA_FAKE_PLATFORM || 'darwin', home: '/Users/dev', root: process.env.LUMA_FAKE_ROOT })
  : createHost();
// Development only, with LUMA_FAKE_ROOT: LUMA_FAKE_AE_RUNNING=0 or 1 replaces
// the real process check, so the e2e test does not depend on whether After
// Effects happens to be open on this computer.
if (!app.isPackaged && process.env.LUMA_FAKE_ROOT && ['0', '1'].includes(process.env.LUMA_FAKE_AE_RUNNING)) {
  const running = process.env.LUMA_FAKE_AE_RUNNING === '1';
  host.isAfterEffectsRunning = async () => running;
}
let window = null;
let busy = false;
let catalogLoadedAt = 0;
let lastError = null;
const log = diagnostics.createLog(path.join(host.paths.appData, 'Logs', 'manager.log'));

const manager = createManager({
  host,
  managerVersion: app.getVersion(),
  catalogUrl: CATALOG_URL,
  // Development override for the bundle; otherwise catalog.bundle.json next to catalog.json.
  catalogBundleUrl: (!app.isPackaged && process.env.LUMA_CATALOG_BUNDLE_URL) || pkg.lumaManager.catalogBundleUrl,
  // A background catalog check finished (newer catalog, or retries ended): tell the window.
  onCatalogChange: () => {
    catalogLoadedAt = Date.now();
    if (window && !window.isDestroyed()) window.webContents.send('luma:status-changed');
  },
  fetchImpl: (url, options) => net.fetch(url, options),
  allowUnsigned: ALLOW_UNSIGNED,
  allowInsecureUrls: !app.isPackaged,
  minCatalogSerial: pkg.lumaManager.minCatalogSerial || 0,
  elevate: (request) => runElevated(host, request, {
    execPath: process.execPath,
    helperPath: path.join(__dirname, '..', 'core', 'privileged.js').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`),
    appArgs: process.defaultApp ? [app.getAppPath()] : [],
    prompt: 'LUMA Manager needs your password to install After Effects plug-ins.',
    workDir: path.join(host.paths.appData, 'Elevation'),
  }),
  // Package downloads from the license server carry the license token.
  downloadHeaders: (url, options) => license.downloadHeaders(url, options),
});

// Licensing (off until the server URL and its public key are set).
// Development: LUMA_LICENSE_URL and LUMA_LICENSE_PUBLIC_KEY (a PEM file).
const devLicense = !app.isPackaged && process.env.LUMA_LICENSE_URL;
const license = createLicenseClient({
  host,
  // A fake folder tree (tests/e2e) never talks to the real server.
  serverUrl: devLicense ? process.env.LUMA_LICENSE_URL : (!app.isPackaged && process.env.LUMA_FAKE_ROOT ? '' : pkg.lumaManager.licenseUrl),
  publicKeys: devLicense && process.env.LUMA_LICENSE_PUBLIC_KEY
    ? [require('node:fs').readFileSync(process.env.LUMA_LICENSE_PUBLIC_KEY, 'utf8')]
    : LICENSE_PUBLIC_KEYS,
  fetchImpl: (url, options) => net.fetch(url, options),
  appVersion: app.getVersion(),
  // The key on disk is encrypted with the user's OS keychain (macOS) or
  // DPAPI (Windows). Without one it is kept in memory only.
  storage: {
    available: () => safeStorage.isEncryptionAvailable() && !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text'),
    encrypt: (text) => safeStorage.encryptString(text),
    decrypt: (buffer) => safeStorage.decryptString(buffer),
  },
});

function sendProgress(id, progress) {
  if (window && !window.isDestroyed()) window.webContents.send('luma:progress', { id, ...progress });
}

// Answers the app expects as part of a normal flow, not failures.
const NOT_FAILURES = new Set(['CEP_CONSENT_REQUIRED', 'NO_UPDATE', 'DEVICE_LIMIT']);

function serializeError(error, action) {
  if (NOT_FAILURES.has(error.code)) {
    log.write('note', { action, code: error.code });
  } else {
    lastError = { code: error.code || 'ERROR', message: error.message, reason: error.reason, folders: error.folders };
    log.write('error', { action, ...diagnostics.errorDetails(error) });
  }
  return { error: { code: error.code || 'ERROR', message: error.message, cepVersions: error.cepVersions, rollbackProblems: error.rollbackProblems, devices: error.devices, maxDevices: error.maxDevices, reason: error.reason, folders: error.folders } };
}

// Only one install/uninstall at a time.
async function exclusive(task, action = 'task', details = {}) {
  if (busy) return serializeError(Object.assign(new Error('Another operation is running'), { code: 'BUSY' }), action);
  busy = true;
  log.write(`${action} start`, details);
  try {
    const result = await task();
    log.write(`${action} ok`, details);
    return { result };
  } catch (error) {
    return serializeError(error, `${action} ${details.id || ''}`.trim());
  } finally { busy = false; }
}

ipcMain.handle('luma:status', async (_event, { refresh = false } = {}) => {
  try {
    if (!host.key) throw Object.assign(new Error('LUMA Manager runs on macOS and Windows'), { code: 'UNSUPPORTED' });
    const reload = refresh || Date.now() - catalogLoadedAt > 5 * 60 * 1000;
    if (reload) {
      await manager.loadCatalog();
      catalogLoadedAt = Date.now();
    }
    const status = await manager.getStatus();
    const problem = reload && (status.catalogError || status.catalogNotice);
    if (problem) log.write('catalog', { code: problem.code, message: problem.message, shown: status.catalogError ? 'yes' : 'no' });
    return { result: { ...status, busy, managerUpdate: managerUpdateStatus() } };
  } catch (error) {
    return serializeError(error, 'status');
  }
});

// Stop the scheduled background catalog checks (the user can still refresh).
ipcMain.handle('luma:cancel-catalog-retry', async () => {
  manager.cancelCatalogRetry();
  return { result: true };
});

// The manager's own update, with whether this copy can replace itself.
function managerUpdateStatus() {
  const update = selfUpdate.availableUpdate(manager.getCatalog(), app.getVersion(), host.key);
  if (!update) return null;
  let blocked = null;
  if (!app.isPackaged) blocked = 'DEVELOPMENT';
  else if (host.key === 'mac') blocked = selfUpdate.locateMacBundle(host.path, process.execPath).error || null;
  return { ...update, blocked };
}

ipcMain.handle('luma:self-update', () => exclusive(async () => {
  const status = managerUpdateStatus();
  if (!status) throw Object.assign(new Error('LUMA Manager is up to date'), { code: 'NO_UPDATE' });
  if (status.blocked) throw Object.assign(new Error('This copy cannot update itself'), { code: status.blocked });
  const prepared = await selfUpdate.prepareUpdate({
    host, catalog: manager.getCatalog(), currentVersion: app.getVersion(), execPath: process.execPath,
    fetchImpl: (url, options) => net.fetch(url, options),
    onProgress: (progress) => sendProgress('__manager__', progress),
  });
  sendProgress('__manager__', { phase: 'restart' });
  if (prepared.platform === 'mac') {
    await selfUpdate.swapMac({ host, ...prepared });
    app.relaunch();
  } else {
    // The installer is per-machine and asks Windows for administrator rights
    // itself, which a plain spawn cannot do, so it starts through the shell.
    // NSIS: /S silent, --updated keeps settings, --force-run starts the new version.
    const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
    const command = `try { Start-Process -FilePath ${quote(prepared.file)} -ArgumentList '/S','--updated','--force-run' -ErrorAction Stop; exit 0 } catch { exit 1223 }`;
    const powershell = path.join(host.paths.systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const launched = await host.exec(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')]);
    if (launched.code !== 0) throw Object.assign(new Error('The update was cancelled'), { code: 'USER_CANCELLED' });
  }
  log.write('self-update restart', { to: prepared.version });
  setTimeout(() => app.exit(0), 300);
  return { version: prepared.version };
}, 'self-update', { from: app.getVersion() }));

ipcMain.handle('luma:install', (_event, { id, aeTargets, allowUnsignedCep, version }) => exclusive(() =>
  manager.install(String(id), {
    aeTargets: Array.isArray(aeTargets) ? aeTargets.map(String) : undefined,
    allowUnsignedCep: allowUnsignedCep === true,
    version: typeof version === 'string' ? version.slice(0, 40) : undefined,
    onProgress: (progress) => sendProgress(id, progress),
  }), 'install', { id: String(id), ae: Array.isArray(aeTargets) ? aeTargets.map(diagnostics.aeLabel).join(',') : undefined }));

ipcMain.handle('luma:uninstall', (_event, { id }) => exclusive(() =>
  manager.uninstall(String(id), { onProgress: (progress) => sendProgress(id, progress) }), 'uninstall', { id: String(id) }));

// Opens an installed standalone app (only a path the manager installed).
ipcMain.handle('luma:launch', async (_event, { id }) => {
  try {
    const target = await manager.appLaunchPath(String(id));
    const problem = await shell.openPath(target);
    if (problem) throw Object.assign(new Error(problem), { code: 'LAUNCH_FAILED' });
    return { result: true };
  } catch (error) {
    return serializeError(error, `launch ${id}`);
  }
});

// Puts a support report on the clipboard. Nothing is sent anywhere.
ipcMain.handle('luma:report', async (_event, { locale } = {}) => {
  let status = null;
  let statusError = null;
  try {
    status = await manager.getStatus();
    const catalog = manager.getCatalog();
    status.catalogSerial = catalog ? catalog.serial : undefined;
  } catch (error) {
    statusError = { code: error.code, message: error.message };
  }
  const text = diagnostics.buildReport({
    app: { version: app.getVersion(), electron: process.versions.electron, packaged: app.isPackaged, locale: typeof locale === 'string' ? locale.slice(0, 8) : app.getLocale() },
    os: { platform: process.platform, release: os.release(), arch: process.arch, version: typeof os.version === 'function' ? os.version() : '' },
    status, statusError, lastError,
    license: await license.summary().catch(() => null),
    logLines: await log.tail(),
    redactWith: { home: os.homedir(), user: os.userInfo().username },
  });
  clipboard.writeText(text);
  return { result: { length: text.length } };
});

ipcMain.handle('luma:settings', async (_event, settings) => {
  const allowed = {};
  if (settings && typeof settings.language === 'string') allowed.language = settings.language.slice(0, 8);
  if (settings && Array.isArray(settings.aeTargets)) allowed.aeTargets = settings.aeTargets.map(String);
  return { result: await manager.saveSettings(allowed) };
});

// The folder comes from the system dialog, never from the page.
ipcMain.handle('luma:pick-ae-folder', async (_event, { title } = {}) => {
  try {
    const picked = await dialog.showOpenDialog(window, {
      title: typeof title === 'string' ? title.slice(0, 120) : undefined,
      defaultPath: host.paths.applications,
      properties: ['openDirectory', 'dontAddToRecent'],
    });
    if (picked.canceled || !picked.filePaths.length) return { result: null };
    const result = await manager.addAeFolder(picked.filePaths[0]);
    log.write('ae folder', { added: result.added ? 'yes' : 'known', ae: diagnostics.aeLabel(result.pluginDir) });
    return { result };
  } catch (error) {
    return serializeError(error, 'pick ae folder');
  }
});

ipcMain.handle('luma:remove-ae-folder', async (_event, { pluginDir } = {}) => {
  try {
    return { result: await manager.removeAeFolder(String(pluginDir)) };
  } catch (error) {
    return serializeError(error, 'remove ae folder');
  }
});

const licenseCall = (action, run) => async (_event, args = {}) => {
  try {
    const result = await run(args || {});
    log.write('license', { action, ok: 'yes' });
    return { result };
  } catch (error) {
    return serializeError(error, `license ${action}`);
  }
};
ipcMain.handle('luma:license', licenseCall('status', ({ refresh }) => license.status({ refresh: refresh === true })));
const agreedVersion = (agreed) => (typeof agreed === 'string' ? agreed.slice(0, 20) : undefined);
ipcMain.handle('luma:license-legal', licenseCall('legal', () => license.legal()));
ipcMain.handle('luma:license-generate', licenseCall('generate', ({ agreed } = {}) => license.generateTestKey(agreedVersion(agreed))));
ipcMain.handle('luma:license-activate', licenseCall('activate', ({ key, agreed }) => license.activate(String(key || '').slice(0, 64), agreedVersion(agreed))));
ipcMain.handle('luma:license-deactivate', licenseCall('deactivate', ({ activationId }) => license.deactivate(activationId ? String(activationId).slice(0, 64) : undefined)));
ipcMain.handle('luma:license-free', licenseCall('free', ({ key, activationId, agreed }) => license.freeAndActivate(String(key || '').slice(0, 64), String(activationId || '').slice(0, 64), agreedVersion(agreed))));
ipcMain.handle('luma:license-purchase', licenseCall('purchase', async ({ locale, agreed }) => {
  const { url } = await license.startCheckout(typeof locale === 'string' ? locale.slice(0, 5) : undefined, agreedVersion(agreed));
  if (!/^https:\/\//.test(url)) throw Object.assign(new Error('Bad checkout URL'), { code: 'CHECKOUT_FAILED' });
  await shell.openExternal(url);
  return license.claimPurchase();
}));

ipcMain.handle('luma:copy', async (_event, { text } = {}) => {
  clipboard.writeText(String(text || '').slice(0, 200));
  return { result: true };
});

ipcMain.handle('luma:open', async (_event, { url }) => {
  if (typeof url === 'string' && /^https:\/\//.test(url)) await shell.openExternal(url);
  return { result: true };
});

function createWindow() {
  window = new BrowserWindow({
    width: 880,
    height: 720,
    minWidth: 640,
    minHeight: 480,
    title: 'LUMA Manager',
    backgroundColor: '#17181b',
    // One top bar: the window controls sit inside the app's own header.
    // macOS keeps its traffic lights at the left; Windows draws
    // minimise / maximise / close over the right end in the app's colours.
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    ...(process.platform === 'darwin'
      ? { trafficLightPosition: { x: 18, y: 18 } }
      : { titleBarOverlay: { color: '#17181b', symbolColor: '#e8e9ec', height: 51 } }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  // Closing mid-install could leave a plug-in half replaced.
  window.on('close', (event) => {
    if (!busy) return;
    event.preventDefault();
    require('electron').dialog.showMessageBox(window, { type: 'warning', message: 'An installation is in progress. Please wait until it finishes.' });
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

app.on('second-instance', () => {
  if (window) { if (window.isMinimized()) window.restore(); window.focus(); }
});

app.whenReady().then(() => {
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
  // Remove the previous bundle left beside the app by a self-update.
  if (app.isPackaged && host.key === 'mac') {
    const located = selfUpdate.locateMacBundle(host.path, process.execPath);
    if (located.bundle) selfUpdate.cleanupMac(host, located.bundle);
  }
  log.write('start', { version: app.getVersion(), os: `${process.platform} ${os.release()} ${process.arch}` });
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => app.quit());
