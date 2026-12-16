'use strict';
// 0.2.3: macOS ownership rules of the elevated helper, run against a fake
// tree whose owner/group/mode/ACL are injected (the test user cannot create
// root-owned folders).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { checkAfterEffectsFolders, runRequest, runRequestFile } = require('../src/core/privileged');
const { runElevated } = require('../src/core/elevate');
const { tempDir, writeFiles, makePackage, fakeMac, signingKeys } = require('./helpers');

const ROOT_WHEEL = { uid: 0, gid: 0, mode: 0o40755 };
const TOP = 'Applications/Adobe After Effects 2024';
const PLUGINS = `${TOP}/Plug-ins`;

// A fake Mac where every folder is root:wheel 755 unless `modes` says otherwise.
async function macWith(modes = {}, acls = {}) {
  const root = await tempDir();
  const rel = (target) => path.relative(root, target);
  const host = await fakeMac(root, ['2024'], {
    ownership: async (target) => modes[rel(target)] || ROOT_WHEEL,
    acl: async (target) => acls[rel(target)] || [],
  });
  return { root, host, plugins: path.join(root, PLUGINS) };
}

async function check(modes, acls) {
  const { host } = await macWith(modes, acls);
  return checkAfterEffectsFolders(host);
}

test('755 root:wheel AE folder is accepted', async () => {
  const result = await check({});
  assert.equal(result.accepted.length, 1);
  assert.equal(result.rejected.length, 0);
});

test('775 root:admin AE top folder (Adobe default) is accepted', async () => {
  const result = await check({ [TOP]: { uid: 0, gid: 80, mode: 0o40775 } });
  assert.equal(result.accepted.length, 1, JSON.stringify(result.rejected));
});

test('775 root:<not admin> AE top folder is refused as group-writable', async () => {
  const result = await check({ [TOP]: { uid: 0, gid: 20, mode: 0o40775 } });
  assert.equal(result.accepted.length, 0);
  assert.equal(result.rejected[0].reason, 'group-writable');
  assert.equal(result.rejected[0].name, 'Adobe After Effects 2024');
});

test('user-owned AE top folder is refused', async () => {
  const result = await check({ [TOP]: { uid: 501, gid: 20, mode: 0o40755 } });
  assert.equal(result.rejected[0].reason, 'not-root-owned');
});

test('world-writable AE top folder is refused even with group admin', async () => {
  const result = await check({ [TOP]: { uid: 0, gid: 80, mode: 0o40777 } });
  assert.equal(result.rejected[0].reason, 'other-writable');
});

test('group-writable Plug-ins folder is refused, even root:admin', async () => {
  const result = await check({ [PLUGINS]: { uid: 0, gid: 80, mode: 0o40775 } });
  assert.equal(result.accepted.length, 0);
  assert.equal(result.rejected[0].reason, 'group-writable');
  assert.ok(result.rejected[0].path.endsWith('Plug-ins'));
});

test('an access list that grants write is refused (admin only on the top folder)', async () => {
  assert.equal((await check({}, { [TOP]: ['group:staff'] })).rejected[0].reason, 'acl-writable');
  assert.equal((await check({ [TOP]: { uid: 0, gid: 80, mode: 0o40775 } }, { [TOP]: ['group:admin'] })).accepted.length, 1);
  assert.equal((await check({}, { [PLUGINS]: ['group:admin'] })).rejected[0].reason, 'acl-writable');
});

test('a Plug-ins folder replaced by a link is refused', async () => {
  const { root, host, plugins } = await macWith();
  const elsewhere = path.join(root, 'elsewhere');
  await fsp.mkdir(elsewhere);
  await fsp.rm(plugins, { recursive: true });
  await fsp.symlink(elsewhere, plugins);
  const result = await checkAfterEffectsFolders(host);
  assert.equal(result.rejected[0].reason, 'linked');
});

// ---- end to end through runRequest ----

async function colorRequest(root, keys) {
  const pkg = await makePackage(root, 'color', { 'LUMA Color.plugin/Contents/Info.plist': '<plist/>' });
  const plugin = {
    id: 'luma-color', name: 'LUMA Color', version: '1.0.0',
    platforms: { mac: { url: 'https://example.com/c.zip', sha256: pkg.sha256, size: pkg.size, components: [{ type: 'ae-plugin', source: 'LUMA Color.plugin' }] } },
  };
  const bytes = Buffer.from(JSON.stringify({ schema: 1, serial: 1, plugins: [plugin] }));
  return { pkg, bytes, request: (plugins) => ({ action: 'install', pluginId: 'luma-color', nonce: 'c'.repeat(32), catalog: bytes.toString('base64'), signature: keys.sign(bytes), zip: pkg.zip, aeTargets: [plugins], removeDests: [] }) };
}

test('install into a root:admin 775 AE folder goes through', async () => {
  const { root, host, plugins } = await macWith({ [TOP]: { uid: 0, gid: 80, mode: 0o40775 } });
  const keys = signingKeys();
  const { request } = await colorRequest(root, keys);
  const result = await runRequest(host, request(plugins), { keys: [keys.publicPem] });
  assert.deepEqual(result.dests, [path.join(plugins, 'LUMA Color.plugin')]);
});

test('a refused AE folder comes back as AE_FOLDER_PERMISSIONS with the reason and folder', async () => {
  const { root, host, plugins } = await macWith({ [TOP]: { uid: 0, gid: 20, mode: 0o40775 } });
  const keys = signingKeys();
  const { request } = await colorRequest(root, keys);
  await assert.rejects(runRequest(host, request(plugins), { keys: [keys.publicPem] }), (error) => {
    assert.equal(error.code, 'AE_FOLDER_PERMISSIONS');
    assert.equal(error.reason, 'group-writable');
    assert.equal(error.folders[0].name, 'Adobe After Effects 2024');
    assert.equal(error.folders[0].pluginDir, plugins);
    return true;
  });
  // The result file carries the same fields.
  const requestFile = path.join(root, 'request.json');
  await fsp.writeFile(requestFile, JSON.stringify(request(plugins)));
  const modes = { [TOP]: { uid: 0, gid: 20, mode: 0o40775 } };
  const result = await runRequestFile(requestFile, {
    hostOptions: { platform: 'darwin', home: '/Users/tester', root, exec: host.exec, ownership: async (t) => modes[path.relative(root, t)] || ROOT_WHEEL },
    keys: [keys.publicPem],
  });
  assert.equal(result.code, 'AE_FOLDER_PERMISSIONS');
  assert.equal(result.reason, 'group-writable');
  assert.equal(result.folders.length, 1);
});

test('a Plug-ins folder swapped after the check is caught before anything is written', async () => {
  const { root, host, plugins } = await macWith();
  const keys = signingKeys();
  const { request } = await colorRequest(root, keys);
  const extract = host.extractZip;
  host.extractZip = async (...args) => {
    // Runs after the folder check, before the copy: swap the folder.
    await fsp.rename(plugins, path.join(root, 'old-plugins'));
    await fsp.mkdir(plugins);
    return extract(...args);
  };
  await assert.rejects(runRequest(host, request(plugins), { keys: [keys.publicPem] }), (error) => {
    assert.equal(error.code, 'AE_FOLDER_UNSAFE');
    assert.equal(error.reason, 'changed');
    return true;
  });
  assert.equal(fs.readdirSync(plugins).length, 0);
});

test('the app keeps AE_FOLDER_* codes from the administrator step', async () => {
  const { root, host } = await macWith();
  const workDir = path.join(root, 'work');
  const results = path.join(root, 'Library/Application Support/LUMA Manager/Results');
  await fsp.mkdir(results, { recursive: true });
  host.exec = async (file, args) => {
    if (file !== '/usr/bin/osascript') return { code: 1, stdout: '', stderr: '' };
    const requestFile = args.find((a) => /request-[0-9a-f]+\.json$/.test(a));
    const nonce = /request-([0-9a-f]+)\.json$/.exec(requestFile)[1];
    await writeFiles(results, { [`1-${nonce}.json`]: JSON.stringify({ ok: false, code: 'AE_FOLDER_PERMISSIONS', reason: 'acl-writable', message: 'x', folders: [{ name: 'AE', path: '/x', reason: 'acl-writable' }], rollbackProblems: [] }) });
    return { code: 1, stdout: '', stderr: '' };
  };
  await assert.rejects(runElevated(host, { action: 'install' }, { execPath: '/x', helperPath: '/y', prompt: 'p', workDir }), (error) => {
    assert.equal(error.code, 'AE_FOLDER_PERMISSIONS');
    assert.equal(error.reason, 'acl-writable');
    assert.equal(error.folders[0].reason, 'acl-writable');
    return true;
  });
});
