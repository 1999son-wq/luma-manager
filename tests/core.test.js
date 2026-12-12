'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const { compare } = require('../src/core/version');
const { parseCatalog, validateCatalog, isSafeRelativePath } = require('../src/core/catalog');
const { listEntries, checkEntries } = require('../src/core/zip');
const { createManager } = require('../src/core/manager');
const { createHost } = require('../src/core/host');
const { runRequest, runRequestFile } = require('../src/core/privileged');
const { readResult } = require('../src/core/elevate');
const { tempDir, writeFiles, makePackage, fakeMac, signingKeys } = require('./helpers');

const plist = (version) => `<plist><dict><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`;
const manifest = (version) => `<ExtensionManifest ExtensionBundleId="studio.luma.color" ExtensionBundleVersion="${version}"></ExtensionManifest>`;

function colorPlugin(pkg, version) {
  return {
    id: 'luma-color', name: 'LUMA Color', version,
    platforms: {
      mac: {
        url: pkg.url, sha256: pkg.sha256, size: pkg.size, root: `LUMAColor-mac-${version}`,
        components: [
          { type: 'ae-plugin', source: 'LUMA Color.plugin' },
          { type: 'cep-extension', source: 'LUMAColorPanel', versionProbe: { file: 'CSXS/manifest.xml', pattern: 'ExtensionBundleVersion="([^"]+)"' } },
        ],
      },
    },
  };
}

async function colorPackage(dir, version) {
  return makePackage(dir, `color-${version}`, {
    [`LUMAColor-mac-${version}/LUMA Color.plugin/Contents/Info.plist`]: plist(version),
    [`LUMAColor-mac-${version}/LUMAColorPanel/CSXS/manifest.xml`]: manifest(version),
    [`LUMAColor-mac-${version}/LUMAColorPanel/app.js`]: `// ${version}`,
  });
}

async function writeCatalog(dir, plugins) {
  const file = path.join(dir, 'catalog.json');
  await fsp.writeFile(file, JSON.stringify({ schema: 1, plugins }));
  return pathToFileURL(file).href;
}

function newManager(host, catalogUrl, extra = {}) {
  return createManager({ host, managerVersion: '0.1.0', catalogUrl, allowUnsigned: true, allowInsecureUrls: true, ...extra });
}

test('version comparison', () => {
  assert.equal(compare('1.0.13', '1.0.9'), 1);
  assert.equal(compare('1.8.0', '1.8'), 0);
  assert.equal(compare('1.1.0-beta.1', '1.1.0'), -1);
  assert.equal(compare('2.0.0', '10.0.0'), -1);
  assert.throws(() => compare('abc', '1.0'));
});

test('safe relative paths', () => {
  for (const ok of ['LUMA Color.plugin', 'MyKit/bin/clipkit', 'a/b.jsx']) assert.ok(isSafeRelativePath(ok), ok);
  for (const bad of ['', '/etc', '../x', 'a/../b', 'a\\b', 'C:/x', 'a//b', './a']) assert.ok(!isSafeRelativePath(bad), bad);
});

test('catalog signature is required and checked', () => {
  const keys = signingKeys();
  const bytes = Buffer.from(JSON.stringify({ schema: 1, plugins: [] }));
  assert.deepEqual(parseCatalog(bytes, keys.sign(bytes), { keys: [keys.publicPem] }).plugins, []);
  assert.throws(() => parseCatalog(bytes, '', { keys: [keys.publicPem] }), { code: 'CATALOG_SIGNATURE' });
  const tampered = Buffer.from(JSON.stringify({ schema: 1, plugins: [], x: 1 }));
  assert.throws(() => parseCatalog(tampered, keys.sign(bytes), { keys: [keys.publicPem] }), { code: 'CATALOG_SIGNATURE' });
  const other = signingKeys();
  assert.throws(() => parseCatalog(bytes, other.sign(bytes), { keys: [keys.publicPem] }), { code: 'CATALOG_SIGNATURE' });
});

test('catalog validation rejects unsafe entries', () => {
  const build = { url: 'https://x/y.zip', sha256: 'a'.repeat(64), size: 1, components: [{ type: 'ae-plugin', source: 'X.plugin' }] };
  const catalog = (b, id = 'x') => ({ schema: 1, plugins: [{ id, name: 'X', version: '1.0', platforms: { mac: b } }] });
  validateCatalog(catalog(build));
  assert.throws(() => validateCatalog(catalog({ ...build, url: 'http://x/y.zip' })), /https/);
  assert.throws(() => validateCatalog(catalog({ ...build, components: [{ type: 'ae-plugin', source: '../x' }] })), /safe/);
  assert.throws(() => validateCatalog(catalog({ ...build, components: [{ type: 'shell', source: 'x' }] })), /unknown component/);
  assert.throws(() => validateCatalog(catalog(build, 'Bad Id')), /invalid id/);
  assert.throws(() => validateCatalog(catalog({ ...build, components: [{ type: 'user-files', source: 'x', dest: '/usr/bin/x' }] })), /dest/);
});

test('zip entries outside the package are rejected', async () => {
  const dir = await tempDir();
  const pkg = await makePackage(dir, 'ok', { 'a/b.txt': 'x' });
  assert.deepEqual((await listEntries(pkg.zip)).map((e) => e.name).sort(), ['a/', 'a/b.txt']);
  await writeFiles(dir, { 'evil/x.txt': 'x' });
  const evil = path.join(dir, 'evil.zip');
  execFileSync('zip', ['-q', evil, '../evil/x.txt'], { cwd: path.join(dir, 'ok-src') });
  assert.throws(() => checkEntries([{ name: '../evil/x.txt' }]), { code: 'PACKAGE_INVALID' });
  await assert.rejects(async () => checkEntries(await listEntries(evil)), { code: 'PACKAGE_INVALID' });
  fs.symlinkSync('/etc/passwd', path.join(dir, 'ok-src', 'link'));
  const linked = path.join(dir, 'link.zip');
  execFileSync('zip', ['-qry', linked, '.'], { cwd: path.join(dir, 'ok-src') });
  await assert.rejects(async () => checkEntries(await listEntries(linked)), /Symbolic links/);
});

test('install, update and uninstall with backups', async () => {
  const root = await tempDir();
  const host = await fakeMac(root);
  const v1 = await colorPackage(root, '1.0.12');
  const v2 = await colorPackage(root, '1.0.13');
  let catalogUrl = await writeCatalog(root, [colorPlugin(v1, '1.0.12')]);
  let manager = newManager(host, catalogUrl);
  await manager.loadCatalog();

  let status = await manager.getStatus();
  assert.equal(status.aeInstalls.length, 2);
  assert.equal(status.plugins[0].status, 'not-installed');

  // Unsigned CEP panel needs explicit consent.
  await assert.rejects(manager.install('luma-color'), { code: 'CEP_CONSENT_REQUIRED' });
  const phases = [];
  await manager.install('luma-color', { allowUnsignedCep: true, onProgress: (p) => phases.push(p.phase) });
  assert.deepEqual([...new Set(phases)], ['download', 'extract', 'install', 'done']);

  const plugin2024 = path.join(root, 'Applications/Adobe After Effects 2024/Plug-ins/LUMA Color.plugin/Contents/Info.plist');
  const plugin2025 = path.join(root, 'Applications/Adobe After Effects 2025/Plug-ins/LUMA Color.plugin/Contents/Info.plist');
  const panel = path.join(root, 'Users/tester/Library/Application Support/Adobe/CEP/extensions/LUMAColorPanel/CSXS/manifest.xml');
  assert.match(fs.readFileSync(plugin2024, 'utf8'), /1\.0\.12/);
  assert.match(fs.readFileSync(plugin2025, 'utf8'), /1\.0\.12/);
  assert.match(fs.readFileSync(panel, 'utf8'), /1\.0\.12/);
  // No staging folders left inside Adobe's scan paths.
  assert.deepEqual(fs.readdirSync(path.join(root, 'Applications/Adobe After Effects 2024/Plug-ins')), ['LUMA Color.plugin']);
  assert.ok(!fs.readdirSync(path.join(root, 'Applications/Adobe After Effects 2024')).some((n) => n.startsWith('.luma-stage')));

  status = await manager.getStatus();
  assert.equal(status.plugins[0].status, 'installed');
  assert.equal(status.plugins[0].installedVersion, '1.0.12');

  // New catalog version → update available → update, keeping a backup.
  catalogUrl = await writeCatalog(root, [colorPlugin(v2, '1.0.13')]);
  await manager.loadCatalog();
  status = await manager.getStatus();
  assert.equal(status.plugins[0].status, 'update-available');
  await manager.install('luma-color', { allowUnsignedCep: true });
  assert.match(fs.readFileSync(plugin2024, 'utf8'), /1\.0\.13/);
  assert.match(fs.readFileSync(panel, 'utf8'), /1\.0\.13/);
  const backups = path.join(root, 'Users/tester/Library/Application Support/LUMA Manager/Backups/luma-color');
  assert.equal(fs.readdirSync(backups).length, 1);

  // Deselecting AE 2025 retires the copy there.
  const pluginDir2024 = path.dirname(path.dirname(path.dirname(plugin2024)));
  await manager.install('luma-color', { allowUnsignedCep: true, aeTargets: [pluginDir2024] });
  assert.ok(fs.existsSync(plugin2024));
  assert.ok(!fs.existsSync(plugin2025));

  // A deleted file shows as broken and can be repaired by reinstalling.
  fs.rmSync(path.dirname(path.dirname(panel)), { recursive: true });
  assert.equal((await manager.getStatus()).plugins[0].status, 'broken');
  await manager.install('luma-color', { allowUnsignedCep: true });
  assert.equal((await manager.getStatus()).plugins[0].status, 'installed');

  await manager.uninstall('luma-color');
  assert.ok(!fs.existsSync(plugin2024));
  assert.ok(!fs.existsSync(panel));
  assert.equal((await manager.getStatus()).plugins[0].status, 'not-installed');
  assert.ok(fs.readdirSync(backups).length <= 3);
});

test('detects a version installed without the manager', async () => {
  const root = await tempDir();
  const host = await fakeMac(root);
  await writeFiles(path.join(root, 'Users/tester/Library/Application Support/Adobe/CEP/extensions'), {
    'LUMAColorPanel/CSXS/manifest.xml': manifest('1.0.4'),
  });
  const pkg = await colorPackage(root, '1.0.13');
  const manager = newManager(host, await writeCatalog(root, [colorPlugin(pkg, '1.0.13')]));
  await manager.loadCatalog();
  const [plugin] = (await manager.getStatus()).plugins;
  assert.equal(plugin.status, 'external');
  assert.equal(plugin.externalVersion, '1.0.4');
});

test('refuses while After Effects is running and on checksum mismatch', async () => {
  const root = await tempDir();
  const pkg = await colorPackage(root, '1.0.13');
  const running = newManager(await fakeMac(root, ['2024'], { running: true }), await writeCatalog(root, [colorPlugin(pkg, '1.0.13')]));
  await running.loadCatalog();
  await assert.rejects(running.install('luma-color', { allowUnsignedCep: true }), { code: 'AE_RUNNING' });

  const bad = { ...pkg, sha256: '0'.repeat(64) };
  const manager = newManager(await fakeMac(root, ['2024']), await writeCatalog(root, [colorPlugin(bad, '1.0.13')]));
  await manager.loadCatalog();
  await assert.rejects(manager.install('luma-color', { allowUnsignedCep: true }), { code: 'DOWNLOAD_FAILED' });
  assert.ok(!fs.existsSync(path.join(root, 'Applications/Adobe After Effects 2024/Plug-ins/LUMA Color.plugin')));
});

test('a failed administrator step rolls back the panel', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, ['2024']);
  const panelDir = path.join(root, 'Users/tester/Library/Application Support/Adobe/CEP/extensions/LUMAColorPanel');
  await writeFiles(panelDir, { 'CSXS/manifest.xml': manifest('1.0.4') });
  host.canWrite = async (dir) => !dir.includes('Applications');
  const elevated = [];
  const pkg = await colorPackage(root, '1.0.13');
  const manager = newManager(host, await writeCatalog(root, [colorPlugin(pkg, '1.0.13')]), {
    elevate: async (request) => { elevated.push(request); throw Object.assign(new Error('denied'), { code: 'USER_CANCELLED' }); },
  });
  await manager.loadCatalog();
  await assert.rejects(manager.install('luma-color', { allowUnsignedCep: true }), { code: 'USER_CANCELLED' });
  assert.equal(elevated.length, 1);
  // Only what to do goes to the helper, never paths to copy from or back up to.
  const [request] = elevated;
  assert.equal(request.action, 'install');
  assert.equal(request.pluginId, 'luma-color');
  assert.deepEqual(request.aeTargets, [path.join(root, 'Applications/Adobe After Effects 2024/Plug-ins')]);
  assert.match(request.zip, /luma-color-1\.0\.13-mac\.zip$/);
  assert.equal(JSON.parse(Buffer.from(request.catalog, 'base64')).plugins[0].id, 'luma-color');
  assert.ok(!('ops' in request) && !('backupDir' in request));
  // The previous panel is back in place.
  assert.match(fs.readFileSync(path.join(panelDir, 'CSXS/manifest.xml'), 'utf8'), /1\.0\.4/);
  assert.equal((await manager.getStatus()).plugins[0].status, 'external');
});

test('privileged helper verifies everything itself', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, ['2024']);
  const keys = signingKeys();
  const pkg = await colorPackage(root, '1.0.13');
  const plugin = colorPlugin({ ...pkg, url: 'https://example.com/color.zip' }, '1.0.13');
  const bytes = Buffer.from(JSON.stringify({ schema: 1, serial: 1, plugins: [plugin] }));
  const plugins = path.join(root, 'Applications/Adobe After Effects 2024/Plug-ins');
  const base = { action: 'install', pluginId: 'luma-color', nonce: 'a'.repeat(32), catalog: bytes.toString('base64'), signature: keys.sign(bytes), zip: pkg.zip, aeTargets: [plugins], removeDests: [] };
  const run = (changes) => runRequest(host, { ...base, ...changes }, { keys: [keys.publicPem] });

  // Refused: unsigned or altered catalog, unknown plug-in, a folder that is
  // not a detected AE Plug-ins folder, a package that is not the signed one.
  await assert.rejects(run({ signature: keys.sign(Buffer.from('x')) }), /signature/i);
  await assert.rejects(run({ pluginId: 'other' }), { code: 'REFUSED' });
  await assert.rejects(run({ aeTargets: [path.join(root, 'usr/local/bin')] }), { code: 'REFUSED' });
  await assert.rejects(run({ aeTargets: [path.join(plugins, '..')] }), { code: 'REFUSED' });
  await assert.rejects(run({ nonce: '../x' }), { code: 'REFUSED' });
  const other = await makePackage(root, 'other', { 'x.txt': 'x' });
  await assert.rejects(run({ zip: other.zip }), { code: 'REFUSED' });
  const linkedZip = path.join(root, 'linked.zip');
  await fsp.symlink(pkg.zip, linkedZip);
  await assert.rejects(run({ zip: linkedZip }));
  assert.ok(!fs.existsSync(path.join(plugins, 'LUMA Color.plugin')));

  // Installs only the ae-plugin component; removals outside this plug-in's
  // effect names are skipped, not carried out.
  const victim = path.join(root, 'etc/important');
  await writeFiles(path.dirname(victim), { important: 'keep' });
  const result = await run({ removeDests: [victim, path.join(plugins, 'Other.plugin')] });
  assert.deepEqual(result.dests, [path.join(plugins, 'LUMA Color.plugin')]);
  assert.equal(result.skipped.length, 2);
  assert.ok(fs.existsSync(path.join(plugins, 'LUMA Color.plugin/Contents/Info.plist')));
  assert.ok(!fs.existsSync(path.join(plugins, 'LUMAColorPanel')));
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');

  // Uninstall moves it into the helper's own backup folder.
  await run({ action: 'uninstall', zip: undefined, removeDests: [path.join(plugins, 'LUMA Color.plugin')] });
  assert.ok(!fs.existsSync(path.join(plugins, 'LUMA Color.plugin')));
  const backups = path.join(root, 'Library/Application Support/LUMA Manager/Backups/luma-color');
  assert.equal(fs.readdirSync(backups).length, 1);

  // A Plug-ins folder redirected by a link is not a target.
  const elsewhere = path.join(root, 'elsewhere');
  await fsp.mkdir(elsewhere);
  await fsp.rm(plugins, { recursive: true });
  await fsp.symlink(elsewhere, plugins);
  await assert.rejects(run({}), { code: 'REFUSED' });
  assert.equal(fs.readdirSync(elsewhere).length, 0);
});

test('privileged result goes to the helper folder, not next to the request', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, ['2024']);
  const keys = signingKeys();
  const bytes = Buffer.from(JSON.stringify({ schema: 1, plugins: [] }));
  const requestFile = path.join(root, 'request.json');
  const nonce = 'b'.repeat(32);
  await fsp.writeFile(requestFile, JSON.stringify({ action: 'install', pluginId: 'luma-color', nonce, catalog: bytes.toString('base64'), signature: keys.sign(bytes), zip: '/x', aeTargets: [], removeDests: [] }));
  const result = await runRequestFile(requestFile, { hostOptions: { platform: 'darwin', home: '/Users/tester', root, exec: host.exec }, keys: [keys.publicPem] });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'REFUSED');
  assert.deepEqual(await readResult(host, nonce), result);
  assert.ok(!fs.existsSync(`${requestFile}.result.json`));

  // A request file that is a link is not read.
  const linked = path.join(root, 'linked.json');
  await fsp.symlink(requestFile, linked);
  assert.equal((await runRequestFile(linked, { hostOptions: { platform: 'darwin', home: '/Users/tester', root, exec: host.exec }, keys: [keys.publicPem] })).code, 'REFUSED');
});

test('scriptui panels and user files (MyKit style)', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, ['2024']);
  await fsp.mkdir(path.join(root, 'Users/tester/Library/Preferences/Adobe/After Effects/24.0'), { recursive: true });
  await fsp.mkdir(path.join(root, 'Users/tester/Library/Preferences/Adobe/After Effects/25.0'), { recursive: true });
  const pkg = await makePackage(root, 'mykit', {
    'MyKit Paste.jsx': '// panel', 'MyKit_lib.jsxinc': '// lib', 'clipkit': '#!/bin/sh\necho ok\n',
  });
  const plugin = {
    id: 'mykit', name: 'MyKit', version: '0.1.0',
    platforms: { mac: { url: pkg.url, sha256: pkg.sha256, size: pkg.size, components: [
      { type: 'scriptui-panel', source: 'MyKit Paste.jsx' },
      { type: 'scriptui-panel', source: 'MyKit_lib.jsxinc' },
      { type: 'user-files', source: 'clipkit', dest: 'MyKit/bin/clipkit' },
    ] } },
  };
  const manager = newManager(host, await writeCatalog(root, [plugin]));
  await manager.loadCatalog();
  await manager.install('mykit');
  for (const version of ['24.0', '25.0']) {
    assert.ok(fs.existsSync(path.join(root, `Users/tester/Library/Preferences/Adobe/After Effects/${version}/Scripts/ScriptUI Panels/MyKit Paste.jsx`)));
  }
  assert.ok(fs.existsSync(path.join(root, 'Users/tester/Library/Application Support/MyKit/bin/clipkit')));
  const state = await manager.readState();
  assert.equal(state.plugins.mykit.components.length, 5);
  assert.deepEqual(state.plugins.mykit.aeTargets, []);
});

test('Windows paths', () => {
  const host = createHost({ platform: 'win32', home: 'C:\\Users\\t', env: { APPDATA: 'C:\\Users\\t\\AppData\\Roaming', ProgramData: 'C:\\ProgramData', ProgramFiles: 'C:\\Program Files' } });
  assert.equal(host.key, 'win');
  assert.ok(host.paths.cepExtensions.replace(/\\/g, '/').endsWith('AppData/Roaming/Adobe/CEP/extensions'));
  assert.ok(host.paths.applications.replace(/\\/g, '/').endsWith('Program Files/Adobe'));
});

test('a platform build can carry its own version', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, ['2024']);
  const pkg = await colorPackage(root, '1.0.13');
  const plugin = colorPlugin(pkg, '1.0.13');
  plugin.version = '1.0.14';             // Windows already on 1.0.14
  plugin.platforms.mac.version = '1.0.13';
  const manager = newManager(host, await writeCatalog(root, [plugin]));
  await manager.loadCatalog();
  assert.equal((await manager.getStatus()).plugins[0].latestVersion, '1.0.13');
  await manager.install('luma-color', { allowUnsignedCep: true });
  const [entry] = (await manager.getStatus()).plugins;
  assert.equal(entry.status, 'installed');
  assert.equal(entry.installedVersion, '1.0.13');
});
