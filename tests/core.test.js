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
  // A type from a newer manager marks only that build unsupported.
  assert.equal(validateCatalog(catalog({ ...build, components: [{ type: 'shell', source: 'x' }] })).plugins[0].platforms.mac.unsupported, true);
  assert.throws(() => validateCatalog(catalog({ ...build, components: [{ type: 'shell', source: '../x' }] })), /safe/);
  assert.throws(() => validateCatalog(catalog({ ...build, components: [{ type: 'app', source: 'Render Manager' }] })), /\.app/);
  assert.throws(() => validateCatalog({ schema: 1, plugins: [], apps: [{ id: 'x', name: 'X', version: '1.0', platforms: { win: { ...build, components: [{ type: 'app', source: 'X' }] } } }] }), /exe/);
  assert.throws(() => validateCatalog({ schema: 1, plugins: [{ id: 'x', name: 'X', version: '1.0', platforms: { mac: build } }], apps: [{ id: 'x', name: 'X', version: '1.0', platforms: { mac: build } }] }), /duplicate/);
  assert.throws(() => validateCatalog(catalog(build, 'Bad Id')), /invalid id/);
  assert.throws(() => validateCatalog(catalog({ ...build, components: [{ type: 'user-files', source: 'x', dest: '/usr/bin/x' }] })), /dest/);
  // signed: only a boolean, only on CEP extensions.
  validateCatalog(catalog({ ...build, components: [{ type: 'cep-extension', source: 'X', signed: true }] }));
  assert.throws(() => validateCatalog(catalog({ ...build, components: [{ type: 'cep-extension', source: 'X', signed: 'yes' }] })), /signed/);
  assert.throws(() => validateCatalog(catalog({ ...build, components: [{ type: 'ae-plugin', source: 'X.plugin', signed: true }] })), /signed/);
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
  // Old files are kept only until the update has gone through.
  const backups = path.join(root, 'Users/tester/Library/Application Support/LUMA Manager/Backups/luma-color');
  assert.equal(fs.readdirSync(backups).length, 0);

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
  assert.equal(fs.readdirSync(backups).length, 0);
});

function toolkitPlugin(pkg, version, signed) {
  return {
    id: 'luma-toolkit', name: 'LUMA Toolkit', version,
    platforms: {
      mac: {
        url: pkg.url, sha256: pkg.sha256, size: pkg.size, root: `LUMAToolkit-${version}`,
        components: [{ type: 'cep-extension', source: 'studio.luma.toolkit', signed,
          versionProbe: { file: 'CSXS/manifest.xml', pattern: 'ExtensionBundleVersion="([^"]+)"' } }],
      },
    },
  };
}

async function toolkitPackage(dir, version, { signature = true } = {}) {
  const files = {
    [`LUMAToolkit-${version}/studio.luma.toolkit/CSXS/manifest.xml`]: manifest(version),
    [`LUMAToolkit-${version}/studio.luma.toolkit/toolkit/index.html`]: '<!doctype html>',
  };
  if (signature) files[`LUMAToolkit-${version}/studio.luma.toolkit/META-INF/signatures.xml`] = '<signatures/>';
  return makePackage(dir, `toolkit-${version}-${signature}`, files);
}

// In-memory PlayerDebugMode (the test host does not touch the real one).
function fakeCepSettings(host, values = {}) {
  const log = [];
  host.getCepDebugMode = async (version) => { log.push(['read', version]); return values[version] ?? null; };
  host.setCepDebugMode = async (version, value) => { log.push(['write', version, value]); values[version] = value; };
  return { values, log, writes: () => log.filter((e) => e[0] === 'write') };
}

test('a signed CEP extension installs without consent and leaves PlayerDebugMode alone', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, ['2024']);
  const cep = fakeCepSettings(host);
  const pkg = await toolkitPackage(root, '0.3.0');
  const manager = newManager(host, await writeCatalog(root, [toolkitPlugin(pkg, '0.3.0', true)]));
  await manager.loadCatalog();
  const installed = await manager.install('luma-toolkit');
  assert.deepEqual(installed.components.map((c) => c.signed), [true]);
  const ext = path.join(root, 'Users/tester/Library/Application Support/Adobe/CEP/extensions/studio.luma.toolkit');
  assert.ok(fs.existsSync(path.join(ext, 'META-INF/signatures.xml')));
  assert.equal((await manager.getStatus()).plugins[0].installedVersion, '0.3.0');
  assert.deepEqual(cep.log, [], 'not even read');
  await manager.uninstall('luma-toolkit');
  assert.ok(!fs.existsSync(ext));
  assert.deepEqual(cep.log, []);
});

test('a "signed" CEP extension without its signature is refused', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, ['2024']);
  const pkg = await toolkitPackage(root, '0.3.0', { signature: false });
  const manager = newManager(host, await writeCatalog(root, [toolkitPlugin(pkg, '0.3.0', true)]));
  await manager.loadCatalog();
  await assert.rejects(manager.install('luma-toolkit'), { code: 'PACKAGE_INVALID', message: /not signed/ });
  assert.ok(!fs.existsSync(path.join(root, 'Users/tester/Library/Application Support/Adobe/CEP/extensions/studio.luma.toolkit')));
});

test('PlayerDebugMode is restored once the last unsigned panel becomes signed', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, ['2024']);
  const cep = fakeCepSettings(host, { 12: '0' });
  const unsigned = await toolkitPackage(root, '0.2.9', { signature: false });
  const signed = await toolkitPackage(root, '0.3.0');
  const manager = newManager(host, await writeCatalog(root, [toolkitPlugin(unsigned, '0.2.9', false)]));
  await manager.loadCatalog();
  await assert.rejects(manager.install('luma-toolkit'), { code: 'CEP_CONSENT_REQUIRED' });
  await manager.install('luma-toolkit', { allowUnsignedCep: true });
  assert.deepEqual(cep.values, { 11: '1', 12: '1' });

  await writeCatalog(root, [toolkitPlugin(signed, '0.3.0', true)]);
  await manager.loadCatalog();
  await manager.install('luma-toolkit');
  // Back to how it was before: not set for 11, "0" for 12.
  assert.deepEqual(cep.values, { 11: null, 12: '0' });
  const before = cep.log.length;
  await manager.uninstall('luma-toolkit');
  assert.equal(cep.log.length, before, 'nothing left to restore');
});

// A second plug-in with its own panel (com.luma.particles.panel).
async function particlesPackage(dir, version, { signature = true } = {}) {
  const files = { [`P-${version}/com.luma.particles.panel/CSXS/manifest.xml`]: manifest(version) };
  if (signature) files[`P-${version}/com.luma.particles.panel/META-INF/signatures.xml`] = '<signatures/>';
  return makePackage(dir, `particles-${version}-${signature}`, files);
}
function particlesPlugin(pkg, version, signed) {
  return {
    id: 'luma-particles', name: 'LUMA Particles', version,
    platforms: { mac: { url: pkg.url, sha256: pkg.sha256, size: pkg.size, root: `P-${version}`,
      components: [{ type: 'cep-extension', source: 'com.luma.particles.panel', signed }] } },
  };
}

test('PlayerDebugMode that was already on goes off once the last unsigned panel becomes signed', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, ['2024']);
  // On before the manager (LUMA's old installers turned it on).
  const cep = fakeCepSettings(host, { 11: '1', 12: '1' });
  const pkgs = {
    toolkit: [await toolkitPackage(root, '0.2.9', { signature: false }), await toolkitPackage(root, '0.3.0')],
    particles: [await particlesPackage(root, '0.1.0', { signature: false }), await particlesPackage(root, '0.1.1')],
  };
  const catalogWith = (t, p) => writeCatalog(root, [
    t ? toolkitPlugin(pkgs.toolkit[1], '0.3.0', true) : toolkitPlugin(pkgs.toolkit[0], '0.2.9', false),
    p ? particlesPlugin(pkgs.particles[1], '0.1.1', true) : particlesPlugin(pkgs.particles[0], '0.1.0', false),
  ]);
  const manager = newManager(host, await catalogWith(false, false));
  await manager.loadCatalog();
  await manager.install('luma-toolkit');
  await manager.install('luma-particles');
  assert.deepEqual(cep.writes(), [], 'already on: nothing to write');

  // One of two updated: the other still needs it.
  await catalogWith(true, false);
  await manager.loadCatalog();
  await manager.install('luma-toolkit');
  assert.deepEqual(cep.values, { 11: '1', 12: '1' });

  // The last one updated: off.
  await catalogWith(true, true);
  await manager.loadCatalog();
  await manager.install('luma-particles');
  assert.deepEqual(cep.values, { 11: '0', 12: '0' });
  assert.equal((await manager.readState()).cepPrevious, undefined);

  // Signed from here on: later updates and removals leave it alone.
  const before = cep.log.length;
  await manager.uninstall('luma-toolkit');
  await manager.install('luma-particles');
  assert.equal(cep.log.length, before);
});

test('PlayerDebugMode stays on while another unsigned CEP extension needs it', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, ['2024']);
  const cep = fakeCepSettings(host, { 11: '1', 12: '1' });
  const other = path.join(root, 'Users/tester/Library/Application Support/Adobe/CEP/extensions/com.example.panel/CSXS');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'manifest.xml'), manifest('1.0.0'));
  // A signed extension in the system folder does not count.
  const adobe = path.join(root, 'Library/Application Support/Adobe/CEP/extensions/com.adobe.signed');
  fs.mkdirSync(path.join(adobe, 'CSXS'), { recursive: true });
  fs.mkdirSync(path.join(adobe, 'META-INF'), { recursive: true });
  fs.writeFileSync(path.join(adobe, 'CSXS/manifest.xml'), manifest('1.0.0'));
  fs.writeFileSync(path.join(adobe, 'META-INF/signatures.xml'), '<signatures/>');
  assert.deepEqual((await host.findUnsignedCepExtensions()).map((p) => path.basename(p)), ['com.example.panel']);

  const unsigned = await toolkitPackage(root, '0.2.9', { signature: false });
  const signed = await toolkitPackage(root, '0.3.0');
  const manager = newManager(host, await writeCatalog(root, [toolkitPlugin(unsigned, '0.2.9', false)]));
  await manager.loadCatalog();
  await manager.install('luma-toolkit');
  await writeCatalog(root, [toolkitPlugin(signed, '0.3.0', true)]);
  await manager.loadCatalog();
  await manager.install('luma-toolkit');
  assert.deepEqual(cep.values, { 11: '1', 12: '1' });
  assert.deepEqual(cep.writes(), []);

  // With that panel gone too, the next unsigned-to-signed change turns it off.
  fs.rmSync(path.dirname(other), { recursive: true });
  await manager.uninstall('luma-toolkit');
  assert.deepEqual(cep.writes(), [], 'the removed toolkit was already signed');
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

  // Uninstall removes it; the helper keeps no backup once it has gone through.
  await run({ action: 'uninstall', zip: undefined, removeDests: [path.join(plugins, 'LUMA Color.plugin')] });
  assert.ok(!fs.existsSync(path.join(plugins, 'LUMA Color.plugin')));
  const backups = path.join(root, 'Library/Application Support/LUMA Manager/Backups/luma-color');
  assert.equal(fs.readdirSync(backups).length, 0);

  // A Plug-ins folder redirected by a link is not a target.
  const elsewhere = path.join(root, 'elsewhere');
  await fsp.mkdir(elsewhere);
  await fsp.rm(plugins, { recursive: true });
  await fsp.symlink(elsewhere, plugins);
  await assert.rejects(run({}), { code: 'AE_FOLDER_UNSAFE', reason: 'linked' });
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
  assert.ok(host.paths.userPrograms.replace(/\\/g, '/').endsWith('AppData/Local/Programs'));
  assert.ok(host.paths.startMenu.replace(/\\/g, '/').endsWith('Roaming/Microsoft/Windows/Start Menu/Programs'));
});

// ---------- standalone apps (Render Manager) ----------

async function appPackage(dir, name, version, { links = {} } = {}) {
  const source = path.join(dir, `${name}-src`);
  await writeFiles(source, {
    [`RM-${version}/Render Manager.app/Contents/Info.plist`]: plist(version),
    [`RM-${version}/Render Manager.app/Contents/Frameworks/E.framework/Versions/A/E`]: 'bin',
  });
  fs.symlinkSync('A', path.join(source, `RM-${version}/Render Manager.app/Contents/Frameworks/E.framework/Versions/Current`));
  for (const [at, target] of Object.entries(links)) fs.symlinkSync(target, path.join(source, at));
  const zip = path.join(dir, `${name}.zip`);
  execFileSync('zip', ['-qry', zip, '.'], { cwd: source });
  const bytes = fs.readFileSync(zip);
  const { createHash } = require('node:crypto');
  return { url: pathToFileURL(zip).href, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
}

function renderManagerApp(pkg, version) {
  return {
    id: 'render-manager', name: 'Render Manager', version,
    platforms: {
      mac: {
        url: pkg.url, sha256: pkg.sha256, size: pkg.size, root: `RM-${version}`,
        components: [{ type: 'app', source: 'Render Manager.app', versionProbe: { file: 'Contents/Info.plist', pattern: 'CFBundleShortVersionString</key>\\s*<string>([^<]+)' } }],
      },
    },
  };
}

async function writeFullCatalog(dir, catalog) {
  const file = path.join(dir, 'catalog.json');
  await fsp.writeFile(file, JSON.stringify({ schema: 1, ...catalog }));
  return pathToFileURL(file).href;
}

test('standalone apps install into Applications, keep their links and ignore After Effects', async () => {
  const root = await tempDir();
  const appPath = path.join(root, 'Applications/Render Manager.app');
  // An older copy installed by hand is detected and replaced (kept as a backup).
  await writeFiles(appPath, { 'Contents/Info.plist': plist('1.2.0') });
  const pkg = await appPackage(root, 'rm', '1.6.1');
  const catalogUrl = await writeFullCatalog(root, { plugins: [], apps: [renderManagerApp(pkg, '1.6.1')] });

  // After Effects running does not block an app; the app itself running does.
  const busy = newManager(await fakeMac(root, ['2024'], { running: true }), catalogUrl);
  await busy.loadCatalog();
  await assert.rejects(busy.install('render-manager'), { code: 'APP_RUNNING' });

  const host = await fakeMac(root, ['2024']);
  const manager = newManager(host, catalogUrl);
  await manager.loadCatalog();
  let [entry] = (await manager.getStatus()).plugins;
  assert.equal(entry.status, 'external');
  assert.equal(entry.externalVersion, '1.2.0');
  assert.equal(entry.isApp, true);
  assert.equal(entry.touchesAe, false);

  await manager.install('render-manager');
  assert.match(fs.readFileSync(path.join(appPath, 'Contents/Info.plist'), 'utf8'), /1\.6\.1/);
  assert.equal(fs.readlinkSync(path.join(appPath, 'Contents/Frameworks/E.framework/Versions/Current')), 'A');
  assert.ok(!fs.readdirSync(path.join(root, 'Applications')).some((n) => n.startsWith('.luma-stage')));
  [entry] = (await manager.getStatus()).plugins;
  assert.equal(entry.status, 'installed');
  assert.equal(await manager.appLaunchPath('render-manager'), appPath);
  const state = await manager.readState();
  assert.equal(state.plugins['render-manager'].components[0].admin, false);

  await assert.rejects(busy.install('render-manager'), { code: 'APP_RUNNING' });
  await assert.rejects(busy.uninstall('render-manager'), { code: 'APP_RUNNING' });

  await manager.uninstall('render-manager');
  assert.ok(!fs.existsSync(appPath));
});

const EXTRACT_WITH_LINKS = `
import os, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
for i in z.infolist():
    out = os.path.join(sys.argv[2], i.filename)
    if i.is_dir():
        os.makedirs(out, exist_ok=True)
    elif (i.external_attr >> 16) & 0o170000 == 0o120000:
        os.makedirs(os.path.dirname(out), exist_ok=True)
        os.symlink(z.read(i).decode(), out)
    else:
        os.makedirs(os.path.dirname(out), exist_ok=True)
        open(out, 'wb').write(z.read(i))
`;

test('app packages may not carry links that leave the app', async () => {
  const root = await tempDir();
  const escape = await appPackage(root, 'escape', '1.6.1', { links: { 'RM-1.6.1/Render Manager.app/Contents/evil': '../../../../../etc' } });
  const outside = await appPackage(root, 'outside', '1.6.1', { links: { 'RM-1.6.1/loose': 'Render Manager.app' } });
  for (const pkg of [escape, outside]) {
    const host = await fakeMac(root, ['2024']);
    // Extract links exactly as stored, as ditto does (some unzip builds
    // defuse outward links, which would hide what this test checks).
    host.extractZip = async (zip, dest) => execFileSync('python3', ['-I', '-c', EXTRACT_WITH_LINKS, zip, dest]);
    const manager = newManager(host, await writeFullCatalog(root, { plugins: [], apps: [renderManagerApp(pkg, '1.6.1')] }));
    await manager.loadCatalog();
    await assert.rejects(manager.install('render-manager'), { code: 'PACKAGE_INVALID' });
    assert.ok(!fs.existsSync(path.join(root, 'Applications/Render Manager.app')));
  }
  // Plug-in packages still reject every link.
  const host = await fakeMac(root, ['2024']);
  const plugin = renderManagerApp(escape, '1.6.1');
  plugin.platforms.mac.components = [{ type: 'user-files', source: 'Render Manager.app', dest: 'X' }];
  const manager = newManager(host, await writeFullCatalog(root, { plugins: [plugin] }));
  await manager.loadCatalog();
  await assert.rejects(manager.install('render-manager'), { code: 'PACKAGE_INVALID' });
});

test('a component type from a newer manager asks for an update instead of breaking the catalog', async () => {
  const root = await tempDir();
  const pkg = await colorPackage(root, '1.0.13');
  const future = { ...colorPlugin(pkg, '1.0.13'), id: 'future' };
  future.platforms = { mac: { ...future.platforms.mac, components: [{ type: 'hologram', source: 'x' }] } };
  const manager = newManager(await fakeMac(root, ['2024']), await writeCatalog(root, [colorPlugin(pkg, '1.0.13'), future]));
  await manager.loadCatalog();
  const status = await manager.getStatus();
  assert.equal(status.catalogError, null);
  assert.equal(status.plugins.find((p) => p.id === 'future').status, 'manager-too-old');
  await assert.rejects(manager.install('future'), { code: 'MANAGER_TOO_OLD' });
});

test('an earlier version from the catalog can be installed instead of the latest', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, ['2024']);
  const v13 = await colorPackage(root, '1.0.13');
  const v14 = await colorPackage(root, '1.0.14');
  const plugin = colorPlugin(v14, '1.0.14');
  plugin.platforms.mac.version = '1.0.14';
  plugin.platforms.mac.previous = [{ ...colorPlugin(v13, '1.0.13').platforms.mac, version: '1.0.13' }];
  const manager = newManager(host, await writeCatalog(root, [plugin]));
  await manager.loadCatalog();
  assert.deepEqual((await manager.getStatus()).plugins[0].versions.map((v) => v.version), ['1.0.14', '1.0.13']);

  await manager.install('luma-color', { allowUnsignedCep: true, version: '1.0.13' });
  const plugin2024 = path.join(root, 'Applications/Adobe After Effects 2024/Plug-ins/LUMA Color.plugin/Contents/Info.plist');
  assert.match(fs.readFileSync(plugin2024, 'utf8'), /1\.0\.13/);
  const status = (await manager.getStatus()).plugins[0];
  assert.deepEqual([status.installedVersion, status.status], ['1.0.13', 'update-available']);

  await manager.install('luma-color', { allowUnsignedCep: true });
  assert.match(fs.readFileSync(plugin2024, 'utf8'), /1\.0\.14/);
  await assert.rejects(manager.install('luma-color', { version: '0.9.0' }), { code: 'VERSION_NOT_FOUND' });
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

test('Windows write check tries the folder instead of trusting access()', async () => {
  const root = await tempDir();
  const host = createHost({ platform: 'win32', home: root, env: { APPDATA: root, LOCALAPPDATA: root } });
  const open = path.join(root, 'open');
  fs.mkdirSync(open);
  assert.equal(await host.canWrite(open), true);
  assert.deepEqual(fs.readdirSync(open), []);
  // Simulate a folder that access() reports writable but refuses new entries.
  const fsp2 = require('node:fs/promises');
  const original = fsp2.mkdtemp;
  fsp2.mkdtemp = async () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
  try { assert.equal(await host.canWrite(open), false); } finally { fsp2.mkdtemp = original; }
  assert.equal(await host.canWrite(path.join(root, 'missing')), false);
});

// raw.githubusercontent.com can serve an older catalog for a few minutes
// after a release, even to a computer that already saw the newer one.
test('a lagging server does not look like an outage', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, ['Adobe After Effects 2025']);
  const file = path.join(root, 'catalog.json');
  const serve = (serial) => fsp.writeFile(file, JSON.stringify({ schema: 1, serial, plugins: [] }));
  const url = pathToFileURL(file).href;
  const manager = newManager(host, url, { retryDelayMs: 0 });

  await serve(5);
  await manager.loadCatalog();
  assert.equal((await manager.getStatus()).catalogError, null);

  // Stale edge: old serial on every attempt. The cached copy is the newest
  // seen, so no banner; the notice is kept for the log.
  await serve(4);
  await manager.loadCatalog();
  let status = await manager.getStatus();
  assert.equal(status.catalogError, null);
  assert.equal(status.catalogNotice.code, 'CATALOG_ROLLBACK');
  assert.equal(manager.getCatalog().serial, 5);
  // 0.2.3: the UI status says the cache is current, with nothing to warn about.
  assert.equal(status.catalogStatus.source, 'cache-current');
  assert.equal(status.catalogStatus.error, null);
  assert.equal(status.catalogStatus.retry, null);
  assert.equal(status.catalogStatus.serial, 5);

  // The server catches up between retries: the new catalog is used.
  let calls = 0;
  const catchingUp = createManager({
    host, managerVersion: '0.1.0', catalogUrl: 'https://example.test/catalog.json', allowUnsigned: true, retryDelayMs: 0,
    fetchImpl: async () => {
      calls += 1;
      const body = JSON.stringify({ schema: 1, serial: calls < 2 ? 4 : 6, plugins: [] });
      return { ok: true, status: 200, arrayBuffer: async () => Buffer.from(body) };
    },
  });
  await catchingUp.loadCatalog();
  status = await catchingUp.getStatus();
  assert.equal(status.catalogError, null);
  assert.equal(catchingUp.getCatalog().serial, 6);

  // A real outage still says so.
  const offline = createManager({
    host, managerVersion: '0.1.0', catalogUrl: 'https://example.test/catalog.json', allowUnsigned: true, retryDelayMs: 0,
    fetchImpl: async () => { throw Object.assign(new TypeError('fetch failed'), { code: undefined }); },
  });
  await offline.loadCatalog();
  status = await offline.getStatus();
  assert.equal(status.catalogError.offline, true);
  assert.equal(offline.getCatalog().serial, 6);
});

test('a signature that keeps failing falls back without blaming the network', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, []);
  const { privateKey, publicKey } = require('node:crypto').generateKeyPairSync('ed25519');
  const keys = [publicKey.export({ type: 'spki', format: 'pem' })];
  const body = (serial) => Buffer.from(JSON.stringify({ schema: 1, serial, plugins: [] }));
  const sign = (bytes) => require('node:crypto').sign(null, bytes, privateKey).toString('base64');
  let catalogBytes = body(1);
  let sigText = sign(catalogBytes);
  const fetchImpl = async (url) => {
    const data = url.endsWith('.sig') ? Buffer.from(sigText) : catalogBytes;
    return { ok: true, status: 200, arrayBuffer: async () => data };
  };
  const manager = createManager({ host, managerVersion: '0.1.0', catalogUrl: 'https://example.test/catalog.json', keys, fetchImpl, retryDelayMs: 0 });
  await manager.loadCatalog();
  assert.equal((await manager.getStatus()).catalogError, null);
  // New catalog.json, old .sig (edges caught at different moments).
  catalogBytes = body(2);
  await manager.loadCatalog();
  const { catalogError } = await manager.getStatus();
  assert.equal(catalogError.code, 'CATALOG_SIGNATURE');
  assert.equal(catalogError.cached, true);
  assert.notEqual(catalogError.offline, true);
  assert.equal(manager.getCatalog().serial, 1);
  // Once the .sig matches, the new catalog is accepted.
  sigText = sign(catalogBytes);
  await manager.loadCatalog();
  assert.equal(manager.getCatalog().serial, 2);
});

// Creative Cloud lets users install AE on another drive or in a custom folder.
test('Windows finds After Effects outside Program Files through the registry', async () => {
  const root = await tempDir();
  const { parseRegistryValues } = require('../src/core/host');
  const programFiles = path.join(root, 'PF');
  const other = path.join(root, 'D', 'Apps', 'Adobe After Effects 2025');
  const stale = path.join(root, 'D', 'Old', 'Adobe After Effects 2023');
  const usual = path.join(programFiles, 'Adobe', 'Adobe After Effects 2024');
  for (const dir of [other, usual]) await writeFiles(path.join(dir, 'Support Files'), { 'AfterFX.exe': 'exe', 'Plug-ins/.keep': '' });
  const calls = [];
  const lines = [
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\Adobe\\After Effects\\23.0',
    `    PluginInstallPath    REG_SZ    ${stale}/Support Files/Plug-ins/`,
    '',
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\Adobe\\After Effects\\24.0',
    `    PluginInstallPath    REG_SZ    ${usual}/Support Files/Plug-ins/`,
    '',
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\Adobe\\After Effects\\25.0',
    `    PluginInstallPath    REG_SZ    ${other}/Support Files/Plug-ins/   `,
    '    InstallPath    REG_SZ    %ProgramFiles%\\Adobe\\Support Files\\Plug-ins',
    '',
    'End of search: 3 match(es) found.',
  ];
  const exec = async (file, args) => {
    calls.push([file, ...args]);
    return { code: 0, stdout: lines.join('\r\n'), stderr: '' };
  };
  const host = createHost({ platform: 'win32', home: root, root: '', exec, env: { APPDATA: root, LOCALAPPDATA: root, ProgramFiles: programFiles, SystemRoot: path.join(root, 'Windows') } });
  const found = await host.findAfterEffects();
  assert.deepEqual(found.map((ae) => ae.name), ['Adobe After Effects 2025', 'Adobe After Effects 2024']);
  assert.equal(found[0].pluginDir, path.join(other, 'Support Files', 'Plug-ins'));
  assert.equal(found[1].pluginDir, path.join(usual, 'Support Files', 'Plug-ins'));
  assert.ok(calls[0][0].endsWith(path.join('Windows', 'System32', 'reg.exe')));
  assert.ok(calls[0].includes('HKLM\\SOFTWARE\\Adobe\\After Effects') && calls[0].includes('PluginInstallPath'));

  // No AE key at all (reg.exe exits 1): only the Program Files scan counts.
  const none = createHost({ platform: 'win32', home: root, exec: async () => ({ code: 1, stdout: '', stderr: 'ERROR' }), env: { APPDATA: root, LOCALAPPDATA: root, ProgramFiles: programFiles, SystemRoot: root } });
  assert.deepEqual((await none.findAfterEffects()).map((ae) => ae.name), ['Adobe After Effects 2024']);

  assert.deepEqual(parseRegistryValues('    PluginInstallPath    REG_EXPAND_SZ    C:\\A B\\Plug-ins\\\r\n    Other    REG_SZ    x', 'PluginInstallPath'), ['C:\\A B\\Plug-ins\\']);
});

// When AE is not found where Adobe puts it, the user can point at its folder.
test('a folder the user picks is checked, listed and installed into', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, []);
  const top = path.join(root, 'Volumes/Work/Adobe After Effects 2025');
  await fsp.mkdir(path.join(top, 'Adobe After Effects 2025.app/Contents'), { recursive: true });
  await fsp.mkdir(path.join(top, 'Plug-ins'), { recursive: true });
  const plugins = path.join(top, 'Plug-ins');

  // The top folder, one level too deep, or the app itself all point to the same install.
  for (const pick of [top, plugins, path.join(top, 'Adobe After Effects 2025.app')]) {
    assert.equal((await host.inspectAfterEffectsFolder(pick)).pluginDir, plugins);
  }
  // Anything else is not After Effects, and a missing Plug-ins folder is not guessed.
  const bare = path.join(root, 'Volumes/Work/Adobe After Effects 2024');
  await fsp.mkdir(path.join(bare, 'Adobe After Effects 2024.app/Contents'), { recursive: true });
  assert.equal(await host.inspectAfterEffectsFolder(bare), null);
  assert.equal(await host.inspectAfterEffectsFolder(path.join(root, 'Volumes/Work')), null);
  assert.equal(await host.inspectAfterEffectsFolder(path.join(root, 'nowhere')), null);

  const pkg = await colorPackage(root, '1.0.13');
  const manager = newManager(host, await writeCatalog(root, [colorPlugin(pkg, '1.0.13')]));
  await manager.loadCatalog();
  assert.deepEqual((await manager.getStatus()).aeInstalls, []);
  await assert.rejects(manager.addAeFolder(path.join(root, 'Volumes/Work')), { code: 'AE_FOLDER_INVALID' });

  await manager.saveSettings({ aeTargets: [] });
  const added = await manager.addAeFolder(top);
  assert.deepEqual(added, { name: 'Adobe After Effects 2025', pluginDir: plugins, custom: true, added: true });
  assert.equal((await manager.addAeFolder(plugins)).added, false);
  const status = await manager.getStatus();
  assert.deepEqual(status.aeInstalls, [{ name: 'Adobe After Effects 2025', pluginDir: plugins, custom: true }]);
  assert.deepEqual(status.settings.aeFolders, [plugins]);
  assert.deepEqual(status.settings.aeTargets, [plugins], 'a picked folder is selected right away');

  await manager.install('luma-color', { allowUnsignedCep: true });
  assert.ok(fs.existsSync(path.join(plugins, 'LUMA Color.plugin/Contents/Info.plist')));

  // Forgetting the folder leaves the installed plug-in alone.
  await manager.removeAeFolder(plugins);
  const after = await manager.getStatus();
  assert.deepEqual(after.aeInstalls, []);
  assert.deepEqual(after.settings.aeTargets, []);
  assert.ok(fs.existsSync(path.join(plugins, 'LUMA Color.plugin/Contents/Info.plist')));

  // A deleted folder drops out of the list by itself.
  await manager.addAeFolder(top);
  await fsp.rm(top, { recursive: true });
  assert.deepEqual((await manager.getStatus()).aeInstalls, []);
});

test('Windows does not take a picked folder that needs administrator rights', async () => {
  const root = await tempDir();
  const top = path.join(root, 'D', 'Adobe After Effects 2025');
  await writeFiles(path.join(top, 'Support Files'), { 'AfterFX.exe': 'exe', 'Plug-ins/.keep': '' });
  const host = createHost({ platform: 'win32', home: root, exec: async () => ({ code: 1, stdout: '', stderr: '' }), env: { APPDATA: root, LOCALAPPDATA: root, ProgramFiles: path.join(root, 'PF'), SystemRoot: root } });
  const manager = newManager(host, await writeCatalog(root, []));
  assert.equal((await host.inspectAfterEffectsFolder(path.join(top, 'Support Files'))).name, 'Adobe After Effects 2025');
  host.canWrite = async () => false;
  await assert.rejects(manager.addAeFolder(top), { code: 'AE_FOLDER_NEEDS_ADMIN' });
  host.canWrite = async () => true;
  assert.equal((await manager.addAeFolder(path.join(top, 'Support Files', 'Plug-ins'))).added, true);
});

test('the privileged helper accepts a requested AE folder only after its own checks', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, []);
  const top = path.join(root, 'Volumes/Work/Adobe After Effects 2025');
  await fsp.mkdir(path.join(top, 'Adobe After Effects 2025.app/Contents'), { recursive: true });
  await fsp.mkdir(path.join(top, 'Plug-ins'), { recursive: true });
  const { checkedAfterEffects } = require('../src/core/privileged');
  assert.deepEqual(await checkedAfterEffects(host), []);
  assert.deepEqual(await checkedAfterEffects(host, [path.join(top, 'Plug-ins')]), [path.join(top, 'Plug-ins')]);
  // Not a Plug-ins folder of an AE install: ignored.
  const fake = path.join(root, 'tmp/Plug-ins');
  await fsp.mkdir(fake, { recursive: true });
  assert.deepEqual(await checkedAfterEffects(host, [fake, top, path.join(root, 'etc')]), []);
  // Windows only trusts Program Files and the registry.
  const win = createHost({ platform: 'win32', home: root, exec: async () => ({ code: 1, stdout: '', stderr: '' }), env: { APPDATA: root, LOCALAPPDATA: root, ProgramFiles: path.join(root, 'PF'), SystemRoot: root } });
  await writeFiles(path.join(root, 'D/Adobe After Effects 2025/Support Files'), { 'AfterFX.exe': 'exe', 'Plug-ins/.keep': '' });
  assert.deepEqual(await checkedAfterEffects(win, [path.join(root, 'D/Adobe After Effects 2025/Support Files/Plug-ins')]), []);
});
