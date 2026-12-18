'use strict';
// Updates LUMA Manager itself from the signed catalog's `manager.platforms`.
//
// macOS: download the .zip, check its SHA-256, extract the .app beside the
//   running one, check its bundle id and version, swap the two bundles and
//   relaunch. No Apple notarization is involved; the download never gets a
//   quarantine flag because the app fetches it itself.
// Windows: download the NSIS setup, check its SHA-256 and run it silently;
//   it replaces the installed app and starts it again (--force-run).

const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const { compare } = require('./version');
const { notesFor } = require('./catalog');
const { download } = require('./download');
const { listEntries, checkEntries } = require('./zip');

const BUNDLE_ID = 'studio.luma.manager';

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function availableUpdate(catalog, currentVersion, platformKey) {
  const manager = catalog && catalog.manager;
  const build = manager && manager.platforms && manager.platforms[platformKey];
  if (!build || compare(build.version, currentVersion) <= 0) return null;
  // releaseNotes: as before (older screens); notes: this version's own (0.3.0+).
  return { version: build.version, size: build.size, releaseNotes: manager.releaseNotes || null, notes: notesFor(manager, build.version, manager.latestVersion) };
}

// The running .app, or a reason it cannot be replaced in place.
function locateMacBundle(P, execPath) {
  const bundle = P.dirname(P.dirname(P.dirname(execPath)));
  if (!bundle.endsWith('.app')) return { error: 'NOT_BUNDLED' };
  // Run straight from the DMG, or from a randomized Gatekeeper copy.
  if (bundle.startsWith('/Volumes/') || bundle.includes('/AppTranslocation/')) return { error: 'MOVE_TO_APPLICATIONS' };
  return { bundle };
}

function plistValue(xml, key) {
  const match = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(xml);
  return match ? match[1] : null;
}

// Every symlink must point inside `root` (Electron frameworks use relative
// links such as Versions/Current -> A).
async function checkSymlinks(P, root) {
  const realRoot = await fsp.realpath(root);
  const walk = async (dir) => {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = P.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const target = P.resolve(dir, await fsp.readlink(full));
        const relative = P.relative(realRoot, target);
        if (!relative || relative.startsWith('..') || P.isAbsolute(relative)) throw fail('PACKAGE_INVALID', `Link points outside the update: ${full}`);
      } else if (entry.isDirectory()) {
        await walk(full);
      }
    }
  };
  await walk(realRoot);
}

async function prepareMac({ host, zip, bundle, version }) {
  const P = host.path;
  const entries = checkEntries(await listEntries(zip), { allowSymlinks: true });
  const appName = P.basename(bundle);
  if (!entries.some((e) => e.name === `${appName}/Contents/Info.plist`)) throw fail('PACKAGE_INVALID', `Update does not contain ${appName}`);
  // Same folder as the running app, so the swap is two renames on one volume.
  const staging = await fsp.mkdtemp(P.join(P.dirname(bundle), '.luma-manager-update-'));
  try {
    await host.extractZip(zip, staging);
    const fresh = P.join(staging, appName);
    await checkSymlinks(P, staging);
    const plist = await fsp.readFile(P.join(fresh, 'Contents', 'Info.plist'), 'utf8');
    if (plistValue(plist, 'CFBundleIdentifier') !== BUNDLE_ID) throw fail('PACKAGE_INVALID', 'Update is not LUMA Manager');
    if (plistValue(plist, 'CFBundleShortVersionString') !== version) throw fail('PACKAGE_INVALID', 'Update version does not match the catalog');
    return { staging, fresh };
  } catch (error) {
    await fsp.rm(staging, { recursive: true, force: true });
    throw error;
  }
}

// Swap old and new bundles. The running process keeps its open files, so
// renaming its bundle away is safe; it exits right after.
async function swapMac({ host, bundle, staging, fresh }) {
  const P = host.path;
  const old = P.join(staging, `previous-${crypto.randomBytes(3).toString('hex')}.app`);
  await fsp.rename(bundle, old);
  try {
    await fsp.rename(fresh, bundle);
  } catch (error) {
    await fsp.rename(old, bundle);
    throw error;
  }
  return old;
}

// Left-over staging folders from an earlier update (the old bundle).
async function cleanupMac(host, bundle) {
  const P = host.path;
  let names = [];
  try { names = await fsp.readdir(P.dirname(bundle)); } catch { return; }
  for (const name of names.filter((n) => n.startsWith('.luma-manager-update-'))) {
    await fsp.rm(P.join(P.dirname(bundle), name), { recursive: true, force: true }).catch(() => {});
  }
}

// Downloads and verifies the update; returns how to apply it.
async function prepareUpdate({ host, catalog, currentVersion, execPath, fetchImpl, onProgress = () => {} }) {
  const update = availableUpdate(catalog, currentVersion, host.key);
  if (!update) throw fail('NO_UPDATE', 'LUMA Manager is up to date');
  const build = catalog.manager.platforms[host.key];
  const P = host.path;
  let bundle;
  if (host.key === 'mac') {
    const located = locateMacBundle(P, execPath);
    if (located.error) throw fail(located.error, 'LUMA Manager must run from the Applications folder to update itself');
    bundle = located.bundle;
    if (!(await host.canWrite(P.dirname(bundle)))) throw fail('UPDATE_NOT_WRITABLE', `Cannot write to ${P.dirname(bundle)}`);
  } else if (host.key !== 'win') {
    throw fail('UNSUPPORTED', 'Self-update is only available on macOS and Windows');
  }
  const dir = P.join(host.paths.appData, 'Updates');
  await fsp.mkdir(dir, { recursive: true });
  const file = P.join(dir, host.key === 'mac' ? `LUMA-Manager-${build.version}-mac.zip` : `LUMA-Manager-Setup-${build.version}.exe`);
  await download({
    url: build.url, sha256: build.sha256, size: build.size, destination: file, fetchImpl,
    onProgress: (received, total) => onProgress({ phase: 'download', received, total }),
  });
  onProgress({ phase: 'extract' });
  if (host.key === 'mac') {
    const prepared = await prepareMac({ host, zip: file, bundle, version: build.version });
    return { platform: 'mac', version: build.version, bundle, file, ...prepared };
  }
  return { platform: 'win', version: build.version, file };
}

module.exports = { availableUpdate, prepareUpdate, swapMac, cleanupMac, locateMacBundle, checkSymlinks, BUNDLE_ID };
