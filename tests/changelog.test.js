'use strict';
// 0.3.0: per-version release notes (catalog `changelog`), what the screen
// gets (status.plugins[].versions[].notes, managerUpdate.notes,
// latestManagerNotes), compatibility with catalogs that only have
// `releaseNotes`, and the release tools refusing missing, incomplete or
// reused notes (tools/catalog.mjs, tools/release.mjs, tools/notes.mjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { validateCatalog, notesFor, cleanNotes, changelogProblems } = require('../src/core/catalog');
const { createManager } = require('../src/core/manager');
const selfUpdate = require('../src/core/selfupdate');
const { tempDir, writeFiles, makePackage, fakeMac } = require('./helpers');

const TOOLS = path.join(__dirname, '..', 'tools');
const notesModule = () => import('../tools/notes.mjs');
const N = (v) => ({ ko: `${v} 한국어`, en: `${v} English`, ja: `${v} 日本語` });
const sha = 'a'.repeat(64);
const build = (version, extra = {}) => ({ version, url: `https://example.test/${version}.zip`, sha256: sha, size: 10, components: [{ type: 'ae-plugin', source: 'X.plugin' }], ...extra });

// mac is on 1.0.16; win lags on 1.0.15.
function colorEntry({ changelog, releaseNotes = N('1.0.16') } = {}) {
  return {
    id: 'luma-color', name: 'LUMA Color', version: '1.0.16', releaseNotes,
    ...(changelog === undefined ? {} : { changelog }),
    platforms: {
      mac: build('1.0.16', { previous: [build('1.0.15'), build('1.0.14')] }),
      win: build('1.0.15', { previous: [build('1.0.14')] }),
    },
  };
}

// ---- core: parsing and choosing notes ----

test('notesFor uses the version\'s own changelog and the old releaseNotes only for the headline version', () => {
  const entry = colorEntry({ changelog: { '1.0.16': N('1.0.16'), '1.0.15': N('1.0.15') } });
  assert.deepEqual(notesFor(entry, '1.0.16'), N('1.0.16'));
  assert.deepEqual(notesFor(entry, '1.0.15'), N('1.0.15'));
  assert.equal(notesFor(entry, '1.0.14'), null, 'no notes: never another version\'s');
  const legacy = colorEntry();
  assert.deepEqual(notesFor(legacy, '1.0.16'), N('1.0.16'));
  assert.equal(notesFor(legacy, '1.0.15'), null, 'a lagging build never gets the newer headline notes');
  assert.equal(notesFor(legacy, 'not-a-version'), null);
  // manager: the headline is latestVersion.
  assert.deepEqual(notesFor({ latestVersion: '0.3.0', releaseNotes: N('0.3.0') }, '0.3.0'), N('0.3.0'));
});

test('bad changelog values are skipped, not fatal; cleanNotes keeps only non-empty text', () => {
  assert.deepEqual(cleanNotes({ ko: 'a', en: '', ja: '  ', xx_bad: 'x', fr: 3 }), { ko: 'a' });
  assert.deepEqual(cleanNotes('plain'), { en: 'plain' });
  assert.equal(cleanNotes(''), null);
  assert.equal(cleanNotes(['a']), null);
  const entry = colorEntry({ changelog: { '1.0.16': 5, '1.0.15': { ko: '' }, 'oops': N('x'), '__proto__': N('p'), '1.0.14': N('1.0.14') } });
  // 1.0.16's changelog value is broken: falls back to releaseNotes (headline).
  assert.deepEqual(notesFor(entry, '1.0.16'), N('1.0.16'));
  assert.equal(notesFor(entry, '1.0.15'), null);
  assert.deepEqual(notesFor(entry, '1.0.14'), N('1.0.14'));
  assert.equal(notesFor({ version: '1.0.0', changelog: ['1.0.0'] }, '1.0.0'), null);
  assert.ok(changelogProblems(entry).length >= 3);
  assert.deepEqual(changelogProblems(colorEntry({ changelog: { '1.0.16': N('1.0.16') } })), []);
  assert.deepEqual(changelogProblems(colorEntry()), []);
});

test('validateCatalog accepts catalogs with or without changelog, including broken ones (schema 1)', () => {
  const withLog = { schema: 1, plugins: [colorEntry({ changelog: { '1.0.16': N('1.0.16'), bad: 7 } })], manager: { latestVersion: '0.3.0', releaseNotes: N('0.3.0'), changelog: { '0.3.0': N('0.3.0') } } };
  assert.doesNotThrow(() => validateCatalog(structuredClone(withLog)));
  assert.doesNotThrow(() => validateCatalog({ schema: 1, plugins: [colorEntry()] }));
  assert.doesNotThrow(() => validateCatalog({ schema: 1, plugins: [colorEntry({ changelog: 'nonsense' })] }));
  // releaseNotes stays checked as before (older managers read it).
  assert.throws(() => validateCatalog({ schema: 1, plugins: [colorEntry({ releaseNotes: 5 })] }), /releaseNotes/);
});

// ---- core: what the screen gets ----

async function statusFor(catalog, { platform = 'mac', installed } = {}) {
  const root = await tempDir();
  const host = await fakeMac(root, ['2025']);
  if (platform === 'win') host.key = 'win';
  if (installed) {
    await writeFiles(host.paths.appData, { 'state.json': JSON.stringify({ schema: 1, settings: {}, plugins: installed }) });
  }
  const file = path.join(root, 'catalog.json');
  await fsp.writeFile(file, JSON.stringify(catalog));
  const manager = createManager({ host, managerVersion: '0.3.0', catalogUrl: `file://${file}`, catalogBundleUrl: null, allowUnsigned: true, retryDelayMs: 0, backgroundRetryDelaysMs: [] });
  await manager.loadCatalog();
  return manager.getStatus();
}

test('status: each version carries its own notes and latest/installed/newer flags', async () => {
  const catalog = { schema: 1, plugins: [colorEntry({ changelog: { '1.0.16': N('1.0.16'), '1.0.15': N('1.0.15') } })] };
  const status = await statusFor(catalog, { installed: { 'luma-color': { version: '1.0.14', components: [], aeTargets: [] } } });
  const color = status.plugins.find((p) => p.id === 'luma-color');
  assert.deepEqual(color.versions.map((v) => [v.version, v.notes && v.notes.en, v.latest, v.installed, v.newer]), [
    ['1.0.16', '1.0.16 English', true, false, true],
    ['1.0.15', '1.0.15 English', false, false, true],
    ['1.0.14', null, false, true, false],
  ]);
  assert.deepEqual(color.releaseNotes, N('1.0.16'), 'releaseNotes still passed through');
});

test('status: a lagging platform shows its own version\'s notes, and an old catalog only the headline\'s', async () => {
  const withLog = await statusFor({ schema: 1, plugins: [colorEntry({ changelog: { '1.0.16': N('1.0.16'), '1.0.15': N('1.0.15') } })] }, { platform: 'win' });
  const win = withLog.plugins.find((p) => p.id === 'luma-color');
  assert.deepEqual(win.versions.map((v) => [v.version, v.notes && v.notes.en, v.installed, v.newer]), [['1.0.15', '1.0.15 English', false, false], ['1.0.14', null, false, false]]);
  const old = await statusFor({ schema: 1, plugins: [colorEntry()] }, { platform: 'win' });
  assert.deepEqual(old.plugins.find((p) => p.id === 'luma-color').versions.map((v) => v.notes), [null, null]);
  const oldMac = await statusFor({ schema: 1, plugins: [colorEntry()] });
  assert.deepEqual(oldMac.plugins.find((p) => p.id === 'luma-color').versions.map((v) => v.notes && v.notes.en), ['1.0.16 English', null, null]);
});

test('status: manager notes for the update banner and the blocked latestManager line', async () => {
  const manager = {
    latestVersion: '0.3.0', releaseNotes: N('0.3.0'), changelog: { '0.3.0': N('0.3.0') },
    platforms: { mac: { version: '0.3.0', url: 'https://example.test/m.zip', sha256: sha, size: 5 } },
  };
  const status = await statusFor({ schema: 1, plugins: [], manager });
  assert.deepEqual(status.latestManagerNotes, N('0.3.0'));
  const update = selfUpdate.availableUpdate({ manager }, '0.2.3', 'mac');
  assert.deepEqual(update.notes, N('0.3.0'));
  assert.deepEqual(update.releaseNotes, N('0.3.0'));
  // The 0.2.3 case: releaseNotes left over from 0.2.2 under a lagging build
  // whose version has no changelog: no notes rather than wrong ones.
  const lagging = { latestVersion: '0.2.3', releaseNotes: N('0.2.3'), platforms: { mac: { version: '0.2.2', url: 'https://example.test/m.zip', sha256: sha, size: 5 } } };
  assert.equal(selfUpdate.availableUpdate({ manager: lagging }, '0.2.0', 'mac').notes, null);
  // Old catalog: releaseNotes only.
  const plain = { latestVersion: '0.3.0', releaseNotes: N('0.3.0'), platforms: manager.platforms };
  assert.deepEqual(selfUpdate.availableUpdate({ manager: plain }, '0.2.3', 'mac').notes, N('0.3.0'));
  assert.equal((await statusFor({ schema: 1, plugins: [] })).latestManagerNotes, null);
});

// ---- tools: catalog.mjs ----

function tool(args, cwd) {
  const result = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}
const notesArgs = (n) => ['--notes-ko', n.ko, '--notes-en', n.en, '--notes-ja', n.ja];

async function catalogFixture() {
  const dir = await tempDir('luma-changelog-');
  const pkg = await makePackage(dir, 'color', { 'X.plugin/Contents/Info.plist': 'x' });
  const catalog = { schema: 1, serial: 5, plugins: [{
    id: 'luma-color', name: 'LUMA Color', version: '1.0.15', releaseNotes: N('1.0.15'), changelog: { '1.0.15': N('1.0.15'), '1.0.9': N('1.0.9') },
    platforms: { mac: build('1.0.15', { previous: [build('1.0.14')] }) },
  }], manager: {
    latestVersion: '0.2.2', releaseNotes: N('0.2.2'),
    platforms: { win: { version: '0.2.2', url: 'https://example.test/s.exe', sha256: sha, size: 5 } },
  } };
  const file = path.join(dir, 'catalog.json');
  fs.writeFileSync(file, JSON.stringify(catalog, null, 2));
  const exe = path.join(dir, 'LUMA-Manager-Setup.exe');
  fs.writeFileSync(exe, 'setup');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const add = (version, extra) => tool([path.join(TOOLS, 'catalog.mjs'), 'add', '--catalog', file, '--plugin', 'luma-color', '--platform', 'mac', '--version', version, '--zip', pkg.zip, '--url', 'https://example.test/c.zip', ...extra], dir);
  const manager = (version, extra) => tool([path.join(TOOLS, 'catalog.mjs'), 'manager', '--catalog', file, '--platform', 'win', '--version', version, '--file', exe, '--url', 'https://example.test/s.exe', ...extra], dir);
  return { dir, file, read, add, manager };
}

test('catalog.mjs add refuses missing or incomplete notes and leaves the catalog alone', async () => {
  const f = await catalogFixture();
  const before = fs.readFileSync(f.file, 'utf8');
  let r = f.add('1.0.16', []);
  assert.notEqual(r.code, 0); assert.match(r.out, /release notes .* missing/);
  r = f.add('1.0.16', ['--notes-ko', 'k', '--notes-en', 'e']);
  assert.notEqual(r.code, 0); assert.match(r.out, /--notes-ja/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
});

test('catalog.mjs add records changelog and releaseNotes, prunes unserved versions', async () => {
  const f = await catalogFixture();
  const r = f.add('1.0.16', notesArgs(N('1.0.16')));
  assert.equal(r.code, 0, r.out);
  const entry = f.read().plugins[0];
  assert.deepEqual(entry.changelog, { '1.0.16': N('1.0.16'), '1.0.15': N('1.0.15') }, '1.0.9 is no longer served');
  assert.deepEqual(entry.releaseNotes, N('1.0.16'));
  assert.equal(f.read().serial, 6);
});

test('catalog.mjs add stops on notes reused from the previous version unless --allow-same-notes', async () => {
  const f = await catalogFixture();
  const reused = { ...N('1.0.16'), en: N('1.0.15').en };
  let r = f.add('1.0.16', notesArgs(reused));
  assert.notEqual(r.code, 0); assert.match(r.out, /same as the previous/); assert.match(r.out, /English/);
  r = f.add('1.0.16', [...notesArgs(reused), '--allow-same-notes']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(f.read().plugins[0].changelog['1.0.16'], reused);
});

test('catalog.mjs add --no-notes drops releaseNotes instead of leaving the old version\'s', async () => {
  const f = await catalogFixture();
  const r = f.add('1.0.16', ['--no-notes']);
  assert.equal(r.code, 0, r.out);
  const entry = f.read().plugins[0];
  assert.equal(entry.releaseNotes, undefined);
  assert.equal(entry.changelog['1.0.16'], undefined);
  assert.deepEqual(entry.changelog['1.0.15'], N('1.0.15'));
});

test('0.2.3 again: manager without notes, or with 0.2.2\'s, stops', async () => {
  const f = await catalogFixture();
  let r = f.manager('0.2.3', []);
  assert.notEqual(r.code, 0); assert.match(r.out, /missing/);
  r = f.manager('0.2.3', notesArgs(N('0.2.2')));
  assert.notEqual(r.code, 0); assert.match(r.out, /same as the previous/);
  r = f.manager('0.2.3', notesArgs(N('0.2.3')));
  assert.equal(r.code, 0, r.out);
  const m = f.read().manager;
  assert.deepEqual(m.changelog, { '0.2.3': N('0.2.3') });
  assert.deepEqual(m.releaseNotes, N('0.2.3'));
  assert.equal(m.latestVersion, '0.2.3');
});

// ---- tools: notes.mjs (sources, plug-in paths, checks) ----

async function sourcesFixture() {
  const base = await tempDir('luma-notes-');
  const repoRoot = path.join(base, 'luma-manager');
  await writeFiles(repoRoot, { 'tools/release-notes.json': JSON.stringify({ manager: { '0.3.0': N('0.3.0') }, mykit: { '0.5.0': { ko: 'k', en: 'e' } } }) });
  await writeFiles(base, {
    'luma-color/packaging/release-notes.json': JSON.stringify({ '1.0.17': N('1.0.17'), '1.0.16': N('1.0.16') }),
    'luma-toolkit/packaging/release-notes.json': JSON.stringify({ '0.5.0': { ko: 'k', en: 'e', ja: 'j' } }),
    'luma-particles/packaging/release-notes.json': JSON.stringify({ '0.1.3': { ko: 'other', en: 'e', ja: 'j' } }),
  });
  await writeFiles(repoRoot, { 'tools/release-notes.json': JSON.stringify({ manager: { '0.3.0': N('0.3.0') }, mykit: { '0.5.0': { ko: 'k', en: 'e' } }, 'luma-particles': { '0.1.3': { ko: 'mine', en: 'e', ja: 'j' } } }) });
  return { base, repoRoot };
}

test('notes come from the command line first, then tools/release-notes.json, then the plug-in\'s packaging file', async () => {
  const { loadNoteSources, resolveReleaseNotes } = await notesModule();
  const { base, repoRoot } = await sourcesFixture();
  const sources = loadNoteSources({ repoRoot, base });
  let r = resolveReleaseNotes({ id: 'luma-color', version: '1.0.17', cli: { ko: '명령줄' }, sources });
  assert.deepEqual(r.notes, { ...N('1.0.17'), ko: '명령줄' });
  assert.deepEqual(r.missing, []);
  assert.match(r.origin.en, /luma-color\/packaging\/release-notes\.json 1\.0\.17/);
  // A language one source lacks: the two files must agree where both have it.
  assert.throws(() => resolveReleaseNotes({ id: 'mykit', version: '0.5.0', sources }), /두 곳에서 다릅니다/);
  assert.throws(() => resolveReleaseNotes({ id: 'luma-particles', version: '0.1.3', sources }), /두 곳에서 다릅니다/);
  r = resolveReleaseNotes({ id: 'luma-color', version: '9.9.9', sources });
  assert.deepEqual(r.missing, ['ko', 'en', 'ja']);
  r = resolveReleaseNotes({ id: 'manager', version: '0.3.0', sources });
  assert.deepEqual(r.notes, N('0.3.0'));
});

test('sameAsPrevious catches a copied changelog, file or stale releaseNotes', async () => {
  const { loadNoteSources, sameAsPrevious } = await notesModule();
  const { base, repoRoot } = await sourcesFixture();
  const sources = loadNoteSources({ repoRoot, base });
  const entry = colorEntry({ changelog: { '1.0.16': N('1.0.16') } });
  assert.deepEqual(sameAsPrevious({ entry, id: 'luma-color', version: '1.0.17', notes: N('1.0.17'), sources }).same, []);
  const copied = sameAsPrevious({ entry, id: 'luma-color', version: '1.0.17', notes: { ...N('1.0.17'), ja: N('1.0.16').ja }, sources });
  assert.equal(copied.previous, '1.0.16');
  assert.deepEqual(copied.same.map((s) => s.lang), ['ja']);
  // Old catalog, no changelog: releaseNotes of the current headline.
  const stale = sameAsPrevious({ entry: { latestVersion: '0.2.2', releaseNotes: N('0.2.2') }, id: 'manager', version: '0.2.3', notes: N('0.2.2') });
  assert.deepEqual(stale.same.map((s) => s.lang), ['ko', 'en', 'ja']);
  assert.match(stale.same[0].where, /releaseNotes/);
});

test('tidyChangelog fills served versions from the note files without overwriting, and checkCatalogNotes reports', async () => {
  const { loadNoteSources, tidyChangelog, checkCatalogNotes } = await notesModule();
  const { base, repoRoot } = await sourcesFixture();
  const sources = loadNoteSources({ repoRoot, base });
  const entry = colorEntry({ changelog: { '1.0.16': { ko: 'catalog', en: 'catalog', ja: 'catalog' }, '1.0.1': N('1.0.1') } });
  const { added, differs } = tidyChangelog(entry, { id: 'luma-color', sources });
  assert.deepEqual(added, []);
  assert.deepEqual(differs.map((d) => d.version), ['1.0.16']);
  assert.deepEqual(Object.keys(entry.changelog), ['1.0.16']);
  assert.equal(entry.releaseNotes.ko, 'catalog');

  const fresh = colorEntry();
  delete fresh.releaseNotes;
  const result = tidyChangelog(fresh, { id: 'luma-color', sources });
  assert.deepEqual(result.added, ['1.0.16']);
  assert.deepEqual(fresh.releaseNotes, N('1.0.16'));

  const report = checkCatalogNotes({ schema: 1, plugins: [
    fresh,
    { ...colorEntry({ changelog: { '1.0.16': N('1.0.16'), '1.0.15': N('1.0.16') } }), id: 'dup' },
    { ...colorEntry({ changelog: { '1.0.16': N('1.0.16') }, releaseNotes: N('old') }), id: 'mismatch' },
    { ...colorEntry(), id: 'legacy' },
  ] });
  assert.deepEqual(report.errors, ['mismatch: releaseNotes 가 changelog 1.0.16 과 다릅니다']);
  assert.ok(report.warnings.some((w) => /^dup 1\.0\.16: 1\.0\.15 과 노트가 같습니다/.test(w)));
  assert.ok(report.warnings.some((w) => /^legacy 1\.0\.16: changelog 에 노트가 없습니다/.test(w)));
});

// ---- tools: release.mjs notes (the read-only review) ----

test('release.mjs notes shows the review and stops on missing languages or reused notes', async () => {
  const { base } = await sourcesFixture();
  const releases = path.join(base, 'luma-releases');
  await writeFiles(releases, { 'catalog.json': JSON.stringify({ schema: 1, plugins: [colorEntry({ changelog: { '1.0.16': N('1.0.16') } })], manager: { latestVersion: '0.2.2', releaseNotes: N('0.2.2') } }) });
  const run = (...args) => tool([path.join(TOOLS, 'release.mjs'), 'notes', '--releases', releases, '--base', base, ...args], base);
  let r = run('--id', 'luma-color', '--version', '1.0.17');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /LUMA Color 1\.0\.17 배포 노트 확인/);
  assert.match(r.out, /1\.0\.17 日本語/);
  assert.match(r.out, /직전 버전: 1\.0\.16/);
  r = run('--id', 'luma-color', '--version', '1.0.17', '--notes-en', N('1.0.16').en);
  assert.notEqual(r.code, 0); assert.match(r.out, /이전 버전과 같은 노트/);
  r = run('--id', 'luma-color', '--version', '1.0.17', '--notes-en', N('1.0.16').en, '--allow-same-notes');
  assert.equal(r.code, 0, r.out);
  r = run('--id', 'luma-color', '--version', '2.0.0', '--notes-ko', 'only');
  assert.notEqual(r.code, 0); assert.match(r.out, /en, ja 가 없습니다/);
  // The manager's notes live in luma-manager's own tools/release-notes.json.
  r = run('--id', 'manager', '--version', '0.2.3', ...notesArgs(N('0.2.2')));
  assert.notEqual(r.code, 0); assert.match(r.out, /이전 버전과 같은 노트/);
});

test('tools/release-notes.json: manager 0.3.0 has ko, en and ja, and no version repeats the one before', async () => {
  const notes = JSON.parse(fs.readFileSync(path.join(TOOLS, 'release-notes.json'), 'utf8'));
  const pkg = require('../package.json');
  for (const l of ['ko', 'en', 'ja']) assert.ok(notes.manager[pkg.version] && notes.manager[pkg.version][l].trim(), `manager ${pkg.version} ${l}`);
  const { compare } = require('../src/core/version');
  for (const [id, versions] of Object.entries(notes)) {
    const ordered = Object.keys(versions).sort(compare);
    for (let i = 1; i < ordered.length; i++) {
      for (const l of ['ko', 'en', 'ja']) assert.notEqual(versions[ordered[i]][l], versions[ordered[i - 1]][l], `${id} ${ordered[i]} ${l}`);
    }
  }
});
