'use strict';
// The part of an install that runs with administrator rights: placing
// native effects into After Effects' own Plug-ins folders.
//
// It trusts nothing from the unprivileged app except *which* signed plug-in
// to install and into which AE versions:
// - the request names a plug-in id and AE folders, and carries the catalog
//   bytes + signature, which are verified here against trust.js;
// - the package ZIP is copied into an admin-only work folder, its size and
//   SHA-256 are checked there, then it is extracted there;
// - source and destination paths are derived here, destinations only
//   directly inside AE Plug-ins folders that this side detected and checked
//   (real path, no links, root-owned on macOS, real AE app);
// - backups and results live in the manager's system folder, created and
//   locked down by this side.
// System folders and tools come from fixed paths or HKLM, not from the
// environment.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const { createTrustedHost } = require('./host');
const { parseCatalog } = require('./catalog');
const { hashFile } = require('./download');
const { listEntries, checkEntries } = require('./zip');
const { applyOps, pruneBackups } = require('./ops');
const { assertRealPath, assertNoLinks, assertRootOwned, folderIdentity, verifyIdentity, secureSystemData, secureSubdir } = require('./safefs');

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const NONCE_PATTERN = /^[0-9a-f]{16,64}$/;
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;

function refuse(message) {
  return Object.assign(new Error(message), { code: 'REFUSED' });
}

// Why an AE folder was refused, for the UI: permission problems (the folder
// is fine but its owner/mode/ACL is not accepted) versus anything that looks
// like the folder is not what it claims to be.
const PERMISSION_REASONS = new Set(['not-root-owned', 'group-writable', 'other-writable', 'acl-writable']);
function folderError(folders) {
  const first = folders[0];
  const code = PERMISSION_REASONS.has(first.reason) ? 'AE_FOLDER_PERMISSIONS' : 'AE_FOLDER_UNSAFE';
  return Object.assign(new Error(`After Effects folder refused (${first.reason}): ${first.path}`), { code, reason: first.reason, folders });
}

// Read the request without following a link at the file itself.
async function readRequest(file) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let handle;
  try { handle = await fsp.open(file, flags); } catch { throw refuse('Invalid request file'); }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_REQUEST_BYTES) throw refuse('Invalid request file');
    return JSON.parse(await handle.readFile('utf8'));
  } catch (error) {
    // Never echo file contents back (the path may point anywhere).
    throw error.code === 'REFUSED' ? error : refuse('Invalid request file');
  } finally {
    await handle.close();
  }
}

// Copy the downloaded package (a user-writable path) without following a
// link at it and without reading past the size the catalog allows.
async function copyRegularFile(from, to, maxSize) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const source = await fsp.open(from, flags);
  try {
    const stat = await source.stat();
    if (!stat.isFile() || stat.size !== maxSize) throw refuse('Package does not match the signed catalog');
    const target = await fsp.open(to, 'wx', 0o600);
    try {
      const buffer = Buffer.alloc(1024 * 1024);
      let total = 0;
      for (;;) {
        const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        total += bytesRead;
        if (total > maxSize) throw refuse('Package does not match the signed catalog');
        await target.write(buffer, 0, bytesRead);
      }
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }
}

// AE installs this side is willing to write into. `requested` are the
// folders named in the request: on macOS one the scan missed (AE moved out
// of /Applications/Adobe After Effects*, picked by the user) is accepted
// after the same checks: a real AE top folder, owned by root, not writable
// by others, and holding Adobe's app. Windows uses only the scan and the
// registry (HKLM), which the user cannot change.
//
// macOS policy (0.2.3): the AE top folder may be group-writable when its
// group is admin (Adobe's installer leaves it root:admin 775); the admin
// group is trusted for that folder only. The Plug-ins folder itself, and the
// manager's system folders, stay strict (root-owned, no group/other/ACL
// write). See safefs.assertRootOwned.
//
// Returns { accepted: [{ name, folder, pluginDir, identities }], rejected:
// [{ name, folder, pluginDir, path, reason, message }] }.
async function checkAfterEffectsFolders(host, requested = []) {
  const P = host.path;
  const candidates = await host.findAfterEffects();
  if (host.key === 'mac') {
    const known = new Set(candidates.map((ae) => P.resolve(ae.pluginDir)));
    for (const dir of new Set(requested.map((d) => P.resolve(d)))) {
      if (known.has(dir) || P.basename(dir) !== 'Plug-ins') continue;
      const ae = await host.inspectAfterEffectsFolder(dir);
      if (ae && P.resolve(ae.pluginDir) === dir) { candidates.push(ae); known.add(dir); }
    }
  }
  const accepted = [];
  const rejected = [];
  for (const ae of candidates) {
    const base = { name: ae.name, folder: P.dirname(P.resolve(ae.pluginDir)), pluginDir: P.resolve(ae.pluginDir) };
    try {
      const folder = await assertRealPath(host, base.folder);
      const pluginDir = await assertRealPath(host, base.pluginDir);
      await assertRootOwned(host, folder, { allowAdminGroupWrite: true });
      await assertRootOwned(host, pluginDir);
      if (host.key === 'mac' && !host.root) {
        const id = await host.exec('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', P.join(ae.app, 'Contents', 'Info.plist')]);
        if (id.code !== 0 || id.stdout.trim() !== 'com.adobe.AfterEffects') {
          rejected.push({ ...base, path: ae.app, reason: 'not-after-effects', message: `Not Adobe After Effects: ${ae.app}` });
          continue;
        }
      }
      accepted.push({ ...base, identities: [await folderIdentity(host, folder), await folderIdentity(host, pluginDir)] });
    } catch (error) {
      rejected.push({ ...base, path: error.path || base.pluginDir, reason: error.reason || 'unsafe', message: error.message });
    }
  }
  return { accepted, rejected };
}

// The verified Plug-ins folders (kept for callers that only need the list).
async function checkedAfterEffects(host, requested = []) {
  return (await checkAfterEffectsFolders(host, requested)).accepted.map((ae) => ae.pluginDir);
}

function validateShape(request) {
  if (!request || typeof request !== 'object') throw refuse('Invalid request');
  if (!['install', 'uninstall'].includes(request.action)) throw refuse('Invalid action');
  if (!ID_PATTERN.test(String(request.pluginId))) throw refuse('Invalid plug-in id');
  if (!NONCE_PATTERN.test(String(request.nonce))) throw refuse('Invalid nonce');
  for (const key of ['aeTargets', 'removeDests']) {
    if (!Array.isArray(request[key]) || !request[key].every((v) => typeof v === 'string')) throw refuse(`Invalid ${key}`);
  }
  if (typeof request.catalog !== 'string' || typeof request.signature !== 'string') throw refuse('Catalog missing');
  if (request.action === 'install' && typeof request.zip !== 'string') throw refuse('Package missing');
  if (request.version !== undefined && (typeof request.version !== 'string' || request.version.length > 40)) throw refuse('Invalid version');
}

async function runRequest(host, request, { keys } = {}) {
  const P = host.path;
  validateShape(request);
  const catalog = parseCatalog(Buffer.from(request.catalog, 'base64'), request.signature, { keys });
  const plugin = catalog.plugins.find((p) => p.id === request.pluginId);
  const latest = plugin && plugin.platforms[host.key];
  if (!latest) throw refuse('Plug-in is not in the signed catalog for this platform');
  // An earlier version ("other versions") must also be in the signed catalog.
  const build = request.version === undefined || request.version === (latest.version || plugin.version)
    ? latest
    : (latest.previous || []).find((b) => b.version === request.version);
  if (!build) throw refuse('That version is not in the signed catalog');
  const components = build.components.filter((c) => c.type === 'ae-plugin');
  const allowedNames = new Set(components.map((c) => P.basename(c.source)));

  const checked = await checkAfterEffectsFolders(host, [...request.aeTargets, ...request.removeDests.map((d) => P.dirname(d))]);
  const pluginDirs = checked.accepted.map((ae) => ae.pluginDir);
  const inPluginDir = (dest) => {
    const resolved = P.resolve(dest);
    return pluginDirs.some((dir) => P.dirname(resolved) === dir) && allowedNames.has(P.basename(resolved));
  };
  const targets = request.aeTargets.map((dir) => P.resolve(dir));
  const unverified = targets.filter((dir) => !pluginDirs.includes(dir));
  if (unverified.length) {
    const reasons = checked.rejected.filter((ae) => unverified.includes(ae.pluginDir));
    if (reasons.length) throw folderError(reasons);
    throw refuse('Target is not a verified After Effects Plug-ins folder');
  }
  // Right before each change (and again before its final rename) the AE
  // folder and its Plug-ins folder must still be the ones checked above.
  const verifyFor = (dest) => {
    const ae = checked.accepted.find((entry) => P.dirname(P.resolve(dest)) === entry.pluginDir);
    return async () => {
      try {
        for (const identity of ae.identities) await verifyIdentity(host, identity);
      } catch (error) {
        throw folderError([{ name: ae.name, folder: ae.folder, pluginDir: ae.pluginDir, path: error.path || ae.pluginDir, reason: error.reason || 'changed', message: error.message }]);
      }
    };
  };
  // Removals are limited to this plug-in's effect names inside verified
  // Plug-ins folders; anything else is left alone and reported.
  const removeDests = request.removeDests.map((d) => P.resolve(d));
  const skipped = removeDests.filter((d) => !inPluginDir(d));

  const systemData = await secureSystemData(host);
  const backups = await secureSubdir(host, await secureSubdir(host, systemData, 'Backups'), plugin.id);
  const workRoot = await secureSubdir(host, systemData, 'Work');
  const work = await fsp.mkdtemp(P.join(workRoot, 'job-'));
  const stamp = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')}-${crypto.randomBytes(3).toString('hex')}`;
  const backupBase = P.join(backups, stamp);
  try {
    const ops = [];
    if (request.action === 'install') {
      const zip = P.join(work, 'package.zip');
      await copyRegularFile(request.zip, zip, build.size);
      const { size } = await fsp.stat(zip);
      if (size !== build.size || (await hashFile(zip)) !== build.sha256) throw refuse('Package does not match the signed catalog');
      checkEntries(await listEntries(zip));
      const extracted = P.join(work, 'files');
      await host.extractZip(zip, extracted);
      await assertNoLinks(host, extracted);
      const base = build.root ? P.join(extracted, ...build.root.split('/')) : extracted;
      for (const component of components) {
        const source = P.join(base, ...component.source.split('/'));
        await fsp.lstat(source);
        for (const dir of targets) {
          const dest = P.join(dir, P.basename(source));
          ops.push({ kind: 'install', source, dest, verify: verifyFor(dest) });
        }
      }
    }
    const installing = new Set(ops.map((op) => op.dest));
    for (const dest of removeDests) {
      if (!installing.has(dest) && !skipped.includes(dest)) ops.push({ kind: 'remove', dest, verify: verifyFor(dest) });
    }
    ops.forEach((op, index) => { op.backupDir = P.join(backupBase, String(index)); });
    await applyOps(host, ops);
    // Old files are kept only until the change has gone through.
    await pruneBackups(host, backups, 0);
    return { dests: ops.filter((op) => op.kind === 'install').map((op) => op.dest), skipped };
  } finally {
    await fsp.rm(work, { recursive: true, force: true });
  }
}

// Results go into the secured system folder, never next to the request.
async function writeResult(host, nonce, result) {
  if (!NONCE_PATTERN.test(String(nonce))) return;
  const P = host.path;
  const results = await secureSubdir(host, await secureSystemData(host), 'Results');
  const names = (await fsp.readdir(results)).filter((n) => n.endsWith('.json')).sort();
  for (const name of names.slice(0, Math.max(0, names.length - 20))) await fsp.rm(P.join(results, name), { force: true });
  await fsp.writeFile(P.join(results, `${Date.now()}-${nonce}.json`), JSON.stringify(result), { flag: 'wx', mode: 0o644 });
}

async function runRequestFile(file, { hostOptions, keys } = {}) {
  let host;
  let nonce = null;
  let result;
  try {
    host = await createTrustedHost(hostOptions);
    const request = await readRequest(file);
    nonce = request && request.nonce;
    result = { ok: true, ...(await runRequest(host, request, { keys })) };
  } catch (error) {
    result = { ok: false, code: error.code || 'ERROR', message: error.message, rollbackProblems: error.rollbackProblems || [] };
    if (error.reason) result.reason = error.reason;
    if (Array.isArray(error.folders)) result.folders = error.folders;
  }
  if (host && nonce) await writeResult(host, nonce, result).catch(() => {});
  return result;
}

module.exports = { runRequest, runRequestFile, checkedAfterEffects, checkAfterEffectsFolders, NONCE_PATTERN };

// Entry point when started as `ELECTRON_RUN_AS_NODE=1 <app> privileged.js <request>`.
if (require.main === module) {
  const file = process.argv[2];
  if (!file || !require('node:path').isAbsolute(file)) process.exit(2);
  runRequestFile(file).then((result) => process.exit(result.ok ? 0 : 1), () => process.exit(1));
}
