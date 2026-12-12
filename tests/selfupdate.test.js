'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const selfUpdate = require('../src/core/selfupdate');
const { createManager } = require('../src/core/manager');
const { checkEntries } = require('../src/core/zip');
const { tempDir, writeFiles, makePackage, fakeMac } = require('./helpers');

const infoPlist = (id, version) =>
  `<plist><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`;

// A fake installed app at <root>/Applications/LUMA Manager.app and an update ZIP.
async function setup({ id = selfUpdate.BUNDLE_ID, version = '0.2.0', link } = {}) {
  const root = await tempDir();
  const host = await fakeMac(root, []);
  const bundle = path.join(root, 'Applications/LUMA Manager.app');
  await writeFiles(bundle, { 'Contents/Info.plist': infoPlist(selfUpdate.BUNDLE_ID, '0.1.0'), 'Contents/MacOS/LUMA Manager': 'old' });
  const files = { 'LUMA Manager.app/Contents/Info.plist': infoPlist(id, version), 'LUMA Manager.app/Contents/MacOS/LUMA Manager': 'new' };
  const pkg = await makePackage(root, 'update', files);
  if (link) {
    const src = path.join(root, 'update-src');
    fs.symlinkSync(link, path.join(src, 'LUMA Manager.app/Contents/link'));
    fs.rmSync(pkg.zip);
    execFileSync('zip', ['-qry', pkg.zip, '.'], { cwd: src });
    const bytes = fs.readFileSync(pkg.zip);
    pkg.sha256 = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
    pkg.size = bytes.length;
  }
  const catalog = { schema: 1, plugins: [], manager: { latestVersion: '0.2.0', platforms: { mac: { version: '0.2.0', url: pkg.url, sha256: pkg.sha256, size: pkg.size } } } };
  return { root, host, bundle, catalog, execPath: path.join(bundle, 'Contents/MacOS/LUMA Manager') };
}

test('update is offered only when newer', () => {
  const catalog = { manager: { latestVersion: '0.2.0', platforms: { mac: { version: '0.2.0', size: 1 } } } };
  assert.equal(selfUpdate.availableUpdate(catalog, '0.1.0', 'mac').version, '0.2.0');
  assert.equal(selfUpdate.availableUpdate(catalog, '0.2.0', 'mac'), null);
  assert.equal(selfUpdate.availableUpdate(catalog, '0.3.0', 'mac'), null);
  assert.equal(selfUpdate.availableUpdate(catalog, '0.1.0', 'win'), null);
});

test('running from the DMG or a translocated copy cannot self-update', () => {
  const P = path.posix;
  assert.equal(selfUpdate.locateMacBundle(P, '/Applications/LUMA Manager.app/Contents/MacOS/LUMA Manager').bundle, '/Applications/LUMA Manager.app');
  assert.equal(selfUpdate.locateMacBundle(P, '/Volumes/LUMA Manager/LUMA Manager.app/Contents/MacOS/LUMA Manager').error, 'MOVE_TO_APPLICATIONS');
  assert.equal(selfUpdate.locateMacBundle(P, '/private/var/folders/x/AppTranslocation/1/d/LUMA Manager.app/Contents/MacOS/LUMA Manager').error, 'MOVE_TO_APPLICATIONS');
  assert.equal(selfUpdate.locateMacBundle(P, '/usr/bin/node').error, 'NOT_BUNDLED');
});

test('mac update replaces the bundle and cleans up afterwards', async () => {
  const { host, bundle, catalog, execPath } = await setup({ link: 'MacOS' });
  const prepared = await selfUpdate.prepareUpdate({ host, catalog, currentVersion: '0.1.0', execPath });
  assert.equal(fs.readFileSync(path.join(bundle, 'Contents/MacOS/LUMA Manager'), 'utf8'), 'old');
  await selfUpdate.swapMac({ host, ...prepared });
  assert.equal(fs.readFileSync(path.join(bundle, 'Contents/MacOS/LUMA Manager'), 'utf8'), 'new');
  await selfUpdate.cleanupMac(host, bundle);
  assert.deepEqual(fs.readdirSync(path.dirname(bundle)), ['LUMA Manager.app']);
});

test('mac update rejects a different app or a wrong version', async () => {
  for (const [options, pattern] of [
    [{ id: 'com.example.other' }, /not LUMA Manager/],
    [{ version: '0.1.9' }, /version does not match/],
  ]) {
    const { host, bundle, catalog, execPath } = await setup(options);
    await assert.rejects(selfUpdate.prepareUpdate({ host, catalog, currentVersion: '0.1.0', execPath }), pattern);
    // The installed app is untouched and no staging folder is left.
    assert.equal(fs.readFileSync(path.join(bundle, 'Contents/MacOS/LUMA Manager'), 'utf8'), 'old');
    assert.deepEqual(fs.readdirSync(path.dirname(bundle)), ['LUMA Manager.app']);
  }
});

test('mac update refuses a tampered download', async () => {
  const { host, catalog, execPath } = await setup();
  catalog.manager.platforms.mac.sha256 = 'f'.repeat(64);
  await assert.rejects(selfUpdate.prepareUpdate({ host, catalog, currentVersion: '0.1.0', execPath }), { code: 'DOWNLOAD_FAILED' });
});

test('an older catalog cannot replace a newer one', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, ['2024']);
  const file = path.join(root, 'catalog.json');
  const manager = createManager({ host, managerVersion: '0.1.0', catalogUrl: pathToFileURL(file).href, allowUnsigned: true, allowInsecureUrls: true, retryDelayMs: 0 });
  const pkg = await makePackage(root, 'p', { 'X.plugin/Contents/Info.plist': 'x' });
  const plugin = (version) => ({ id: 'x', name: 'X', version, platforms: { mac: { url: pkg.url, sha256: pkg.sha256, size: pkg.size, components: [{ type: 'ae-plugin', source: 'X.plugin' }] } } });
  await fsp.writeFile(file, JSON.stringify({ schema: 1, serial: 5, plugins: [plugin('2.0')] }));
  await manager.loadCatalog();
  await fsp.writeFile(file, JSON.stringify({ schema: 1, serial: 4, plugins: [plugin('1.0')] }));
  await manager.loadCatalog();
  const status = await manager.getStatus();
  // Refused and logged; the newest verified catalog stays in use. No banner,
  // because this is also what a lagging CDN looks like.
  assert.equal(status.catalogError, null);
  assert.equal(status.catalogNotice.code, 'CATALOG_ROLLBACK');
  assert.equal(status.plugins[0].latestVersion, '2.0');
});

test('zip names with ":" are rejected', () => {
  assert.throws(() => checkEntries([{ name: 'Panel/file.js:evil' }]), { code: 'PACKAGE_INVALID' });
});

// Tested on a tree directly: some unzip builds turn escaping links into
// plain files, while macOS ditto (used in the app) keeps them as links.
test('links must stay inside the extracted update', async () => {
  const root = await tempDir();
  await writeFiles(root, { 'A.app/Contents/Frameworks/F.framework/Versions/A/F': 'x' });
  const framework = path.join(root, 'A.app/Contents/Frameworks/F.framework');
  fs.symlinkSync('A', path.join(framework, 'Versions/Current'));
  fs.symlinkSync('Versions/Current/F', path.join(framework, 'F'));
  await selfUpdate.checkSymlinks(path, root);
  for (const target of ['/etc', '../../../../../outside']) {
    const link = path.join(root, 'A.app/Contents/evil');
    fs.rmSync(link, { force: true });
    fs.symlinkSync(target, link);
    await assert.rejects(selfUpdate.checkSymlinks(path, root), /outside the update/);
  }
});
