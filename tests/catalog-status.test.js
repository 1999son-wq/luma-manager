'use strict';
// 0.2.3: catalog.bundle.json, status.catalogStatus and background re-checks;
// per-component versions and duplicate copies (status.plugins[].components).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { createManager } = require('../src/core/manager');
const { makeCatalogBundle, readCatalogBundle, bundleUrlFor, validateCatalog } = require('../src/core/catalog');
const { tempDir, writeFiles, fakeMac } = require('./helpers');

function keyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { keys: [publicKey.export({ type: 'spki', format: 'pem' })], sign: (b) => crypto.sign(null, b, privateKey).toString('base64') };
}
const body = (serial, plugins = []) => Buffer.from(JSON.stringify({ schema: 1, serial, plugins }));
const URL_ = 'https://example.test/catalog.json';

// A server with catalog.json, catalog.json.sig and (optionally) the bundle.
function server(files) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const name = url.split('/').pop();
    if (!(name in files) || files[name] === null) return { ok: false, status: 404, arrayBuffer: async () => Buffer.alloc(0) };
    return { ok: true, status: 200, arrayBuffer: async () => Buffer.from(files[name]) };
  };
  return { fetchImpl, calls };
}

test('bundle helpers round-trip and find the bundle next to catalog.json', () => {
  const bytes = body(3);
  const bundle = readCatalogBundle(Buffer.from(makeCatalogBundle(bytes, 'SIG\n')));
  assert.deepEqual(bundle.bytes, bytes);
  assert.equal(bundle.signature, 'SIG');
  assert.throws(() => readCatalogBundle(bytes), /bundle/);
  assert.equal(bundleUrlFor('https://x/y/catalog.json'), 'https://x/y/catalog.bundle.json');
  assert.equal(bundleUrlFor('https://x/y/other.json'), null);
});

test('the bundle is used when published; a mismatched pair does not matter then', async () => {
  const host = await fakeMac(await tempDir(), []);
  const { keys, sign } = keyPair();
  const fresh = body(7);
  const files = {
    'catalog.bundle.json': makeCatalogBundle(fresh, sign(fresh)),
    'catalog.json': fresh, 'catalog.json.sig': sign(body(6)), // pair out of step
  };
  const { fetchImpl } = server(files);
  const manager = createManager({ host, managerVersion: '0.2.3', catalogUrl: URL_, keys, fetchImpl, retryDelayMs: 0, backgroundRetryDelaysMs: [] });
  await manager.loadCatalog();
  const status = await manager.getStatus();
  assert.equal(status.catalogError, null);
  assert.equal(status.catalogStatus.serial, 7);
  assert.equal(status.catalogStatus.via, 'bundle');
  assert.equal(status.catalogStatus.source, 'network');
  assert.ok(status.catalogStatus.verifiedAt);
});

test('without a bundle the two files are used (0.2.2 layout)', async () => {
  const host = await fakeMac(await tempDir(), []);
  const { keys, sign } = keyPair();
  const fresh = body(4);
  const { fetchImpl, calls } = server({ 'catalog.json': fresh, 'catalog.json.sig': sign(fresh) });
  const manager = createManager({ host, managerVersion: '0.2.3', catalogUrl: URL_, keys, fetchImpl, retryDelayMs: 0, backgroundRetryDelaysMs: [] });
  await manager.loadCatalog();
  const { catalogStatus } = await manager.getStatus();
  assert.equal(catalogStatus.via, 'pair');
  assert.equal(catalogStatus.serial, 4);
  assert.ok(calls[0].endsWith('catalog.bundle.json'));
});

test('a bundle signed by someone else is not trusted', async () => {
  const host = await fakeMac(await tempDir(), []);
  const { keys, sign } = keyPair();
  const other = keyPair();
  const fresh = body(9);
  const { fetchImpl } = server({ 'catalog.bundle.json': makeCatalogBundle(fresh, other.sign(fresh)), 'catalog.json': body(2), 'catalog.json.sig': sign(body(2)) });
  const manager = createManager({ host, managerVersion: '0.2.3', catalogUrl: URL_, keys, fetchImpl, retryDelayMs: 0, backgroundRetryDelaysMs: [] });
  await manager.loadCatalog();
  assert.equal(manager.getCatalog().serial, 2);
  assert.equal((await manager.getStatus()).catalogStatus.via, 'pair');
});

test('a mismatched pair shows the verified cache and schedules a background check that picks up the new catalog', async () => {
  const host = await fakeMac(await tempDir(), []);
  const { keys, sign } = keyPair();
  const files = { 'catalog.json': body(1), 'catalog.json.sig': sign(body(1)) };
  const { fetchImpl } = server(files);
  let changed = 0;
  const manager = createManager({
    host, managerVersion: '0.2.3', catalogUrl: URL_, keys, fetchImpl, retryDelayMs: 0,
    backgroundRetryDelaysMs: [20, 20], onCatalogChange: () => { changed += 1; },
  });
  await manager.loadCatalog();
  files['catalog.json'] = body(2); // new catalog, old signature (CDN skew)
  await manager.loadCatalog();
  let status = await manager.getStatus();
  assert.equal(status.catalogError.code, 'CATALOG_SIGNATURE');
  assert.equal(status.catalogError.cached, true);
  assert.equal(status.catalogStatus.source, 'cache');
  assert.equal(status.catalogStatus.serial, 1);
  assert.equal(status.catalogStatus.error.code, 'CATALOG_SIGNATURE');
  assert.equal(status.catalogStatus.retry.attempt, 1);
  assert.equal(status.catalogStatus.retry.maxAttempts, 2);
  assert.ok(Date.parse(status.catalogStatus.retry.nextAt) >= Date.parse(status.catalogStatus.lastAttemptAt));
  files['catalog.json.sig'] = sign(body(2)); // the edge catches up
  await new Promise((resolve) => setTimeout(resolve, 120));
  status = await manager.getStatus();
  assert.equal(manager.getCatalog().serial, 2);
  assert.equal(status.catalogError, null);
  assert.equal(status.catalogStatus.retry, null);
  assert.equal(changed, 1);
});

test('background checks stop after the last attempt and can be cancelled', async () => {
  const host = await fakeMac(await tempDir(), []);
  const { keys, sign } = keyPair();
  const files = { 'catalog.json': body(1), 'catalog.json.sig': sign(body(1)) };
  const { fetchImpl } = server(files);
  let changed = 0;
  const manager = createManager({ host, managerVersion: '0.2.3', catalogUrl: URL_, keys, fetchImpl, retryDelayMs: 0, backgroundRetryDelaysMs: [10, 10], onCatalogChange: () => { changed += 1; } });
  await manager.loadCatalog();
  files['catalog.json'] = body(2);
  await manager.loadCatalog();
  await new Promise((resolve) => setTimeout(resolve, 150));
  let status = await manager.getStatus();
  assert.equal(status.catalogStatus.retry, null);
  assert.equal(status.catalogError.code, 'CATALOG_SIGNATURE');
  assert.equal(changed, 1); // told once, when the retries ended
  // Cancel right after scheduling.
  const again = createManager({ host, managerVersion: '0.2.3', catalogUrl: URL_, keys, fetchImpl, retryDelayMs: 0, backgroundRetryDelaysMs: [5000] });
  await again.loadCatalog();
  assert.ok((await again.getStatus()).catalogStatus.retry);
  again.cancelCatalogRetry();
  assert.equal((await again.getStatus()).catalogStatus.retry, null);
});

test('an outage is not retried in the background', async () => {
  const host = await fakeMac(await tempDir(), []);
  const manager = createManager({
    host, managerVersion: '0.2.3', catalogUrl: URL_, keys: keyPair().keys, retryDelayMs: 0, backgroundRetryDelaysMs: [10],
    fetchImpl: async () => { throw new TypeError('fetch failed'); },
  });
  await manager.loadCatalog();
  const { catalogStatus } = await manager.getStatus();
  assert.equal(catalogStatus.retry, null);
  assert.ok(catalogStatus.error);
});

// ---- components ----

function particlesCatalog(probe) {
  return {
    schema: 1, serial: 1,
    plugins: [{
      id: 'luma-particles', name: 'LUMA Particles', version: '0.1.2',
      platforms: { mac: { url: 'https://example.test/p.zip', sha256: 'a'.repeat(64), size: 10, components: [
        { type: 'ae-plugin', source: 'LumaParticles.plugin', ...(probe ? { versionProbe: probe } : {}) },
        { type: 'cep-extension', source: 'com.luma.particles.panel', versionProbe: { file: 'CSXS/manifest.xml', pattern: 'ExtensionBundleVersion="([^"]+)"' } },
      ] } },
    }],
  };
}
const plist = (v) => `<?xml version="1.0"?><plist><dict><key>CFBundleShortVersionString</key><string>${v}</string></dict></plist>`;
const PROBE = { file: 'Contents/Info.plist', pattern: 'CFBundleShortVersionString</key>\\s*<string>([^<]+)', plistKey: 'CFBundleShortVersionString' };

test('versionProbe.plistKey is validated', () => {
  assert.doesNotThrow(() => validateCatalog(particlesCatalog(PROBE)));
  assert.throws(() => validateCatalog(particlesCatalog({ ...PROBE, plistKey: 'a b/../' })), /plistKey/);
});

test('components report versions per component, what an install replaces, and duplicate copies', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, ['2024']);
  const plugins = path.join(root, 'Applications/Adobe After Effects 2024/Plug-ins');
  await writeFiles(path.join(plugins, 'LumaParticles.plugin/Contents'), { 'Info.plist': plist('0.1.0') });
  await writeFiles(path.join(plugins, 'Luma/LumaParticles.plugin/Contents'), { 'Info.plist': plist('0.1.1') });
  await writeFiles(path.join(host.paths.cepExtensions, 'com.luma.particles.panel/CSXS'), { 'manifest.xml': '<x ExtensionBundleVersion="0.1.0"/>' });
  const manager = createManager({ host, managerVersion: '0.2.3', catalogUrl: URL_, allowUnsigned: true, retryDelayMs: 0, backgroundRetryDelaysMs: [],
    fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from(JSON.stringify(particlesCatalog(PROBE))) }) });
  await manager.loadCatalog();
  const entry = (await manager.getStatus()).plugins[0];
  assert.equal(entry.status, 'external');
  assert.equal(entry.externalVersion, '0.1.0');
  const [native, panel] = entry.components;
  assert.equal(native.name, 'LumaParticles.plugin');
  assert.deepEqual(native.found, [{ path: path.join(plugins, 'LumaParticles.plugin'), version: '0.1.0', versionSource: 'plist', aeName: 'Adobe After Effects 2024' }]);
  assert.deepEqual(native.replaceTargets, [path.join(plugins, 'LumaParticles.plugin')]);
  assert.equal(panel.found[0].version, '0.1.0');
  assert.equal(panel.found[0].versionSource, 'probe');
  assert.equal(panel.found[0].aeName, null);
  assert.deepEqual(entry.duplicates, [{ component: 'LumaParticles.plugin', path: path.join(plugins, 'Luma/LumaParticles.plugin'), version: '0.1.1', aeName: 'Adobe After Effects 2024' }]);
});

test('without a probe the version stays unknown (null) and the old field says unknown', async () => {
  const root = await tempDir();
  const host = await fakeMac(root, ['2024']);
  const plugins = path.join(root, 'Applications/Adobe After Effects 2024/Plug-ins');
  await writeFiles(path.join(plugins, 'LumaParticles.plugin/Contents'), { 'Info.plist': plist('0.1.0') });
  const catalog = particlesCatalog(null);
  const manager = createManager({ host, managerVersion: '0.2.3', catalogUrl: URL_, allowUnsigned: true, retryDelayMs: 0, backgroundRetryDelaysMs: [],
    fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from(JSON.stringify(catalog)) }) });
  await manager.loadCatalog();
  const entry = (await manager.getStatus()).plugins[0];
  assert.equal(entry.components[0].found[0].version, null);
  assert.equal(entry.externalVersion, 'unknown');
  assert.deepEqual(entry.duplicates, []);
});
