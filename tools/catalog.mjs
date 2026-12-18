#!/usr/bin/env node
// Release tool for the LUMA catalog.
//
//   node tools/catalog.mjs keygen [--key FILE]
//       Create the Ed25519 signing key (kept OUTSIDE the repository) and add
//       its public key to src/core/trust.js. Run once.
//
//   node tools/catalog.mjs add --catalog FILE --plugin ID --platform mac|win
//       --version X.Y.Z --zip FILE --url HTTPS_URL --notes-ko TEXT --notes-en TEXT --notes-ja TEXT
//       [--allow-same-notes] [--no-notes]
//       [--template FILE]   (where to take a new plug-in's entry from; default catalog/catalog.example.json)
//       Record one built package: checks the ZIP, finds its top folder,
//       makes sure every component listed for the plug-in is inside, and
//       writes url, sha256, size and version for that platform. The build it
//       replaces moves into that platform's "previous" list, so the app can
//       still install it (newest first, up to 20).
//
//   node tools/catalog.mjs manager --catalog FILE --platform mac|win --version X.Y.Z
//       --file FILE --url HTTPS_URL --notes-ko TEXT --notes-en TEXT --notes-ja TEXT
//       [--allow-same-notes] [--no-notes]
//       Record a LUMA Manager build for self-update: the mac .zip (not the
//       .dmg) or the Windows setup .exe.
//
//   Release notes (0.3.0+): add and manager need the notes of the version in
//   all three languages, and stop when a language has the same text as the
//   previous version's (--allow-same-notes when that is really intended).
//   They go into the entry's "changelog" (version -> notes, kept for the
//   versions still served) and into "releaseNotes", which LUMA Manager 0.2.x
//   and older show; that always describes the headline version. --no-notes
//   records a build without notes (releaseNotes is then dropped rather than
//   left describing another version).
//
//   node tools/catalog.mjs changelog --catalog FILE [--base DIR]
//       Fill each entry's changelog from tools/release-notes.json and the
//       plug-ins' packaging/release-notes.json (in DIR, default the folder
//       holding luma-manager) for the versions still served, never
//       overwriting the catalog, and raise the serial when something changed.
//
//   Both add and manager raise the catalog's "serial" by one. The app refuses
//   a catalog whose serial is lower than one it has already seen.
//
//   node tools/catalog.mjs sign --catalog FILE [--key FILE] [--offline]
//       Validate the catalog and write FILE.sig. Refuses a serial that is not
//       higher than the published catalog's (skip that check with --offline).
//
//   The private key is stored encrypted with a passphrase you choose at
//   keygen. It is asked for when signing (or read from
//   LUMA_SIGNING_PASSPHRASE when there is no terminal).
//
//   node tools/catalog.mjs verify --catalog FILE
//       Check FILE.sig against the keys in src/core/trust.js.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { LANGS, resolveReleaseNotes, sameAsPrevious, recordNotes, tidyChangelog, loadNoteSources, checkCatalogNotes, LANG_NAMES } from './notes.mjs';

const require = createRequire(import.meta.url);
const { validateCatalog, verifySignature, makeCatalogBundle, readCatalogBundle, changelogProblems } = require('../src/core/catalog.js');
const { listEntries, checkEntries } = require('../src/core/zip.js');
const { isValid } = require('../src/core/version.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const trustFile = path.join(here, '..', 'src', 'core', 'trust.js');
const defaultKey = path.join(os.homedir(), '.luma-manager', 'catalog-signing-key.pem');

// Flags without a value.
const FLAGS = ['offline', 'allow-same-notes', 'no-notes'];
function args(list) {
  const out = { _: [] };
  for (let i = 0; i < list.length; i++) {
    const key = list[i].startsWith('--') ? list[i].slice(2) : null;
    if (key === null) out._.push(list[i]);
    else if (FLAGS.includes(key)) out[key] = true;
    else out[key] = list[i + 1], i++;
  }
  return out;
}

// The notes of the version being recorded: all three languages, not copied
// from the previous version. null with --no-notes.
function releaseNotesFrom(opts, entry, id, version) {
  if (opts['no-notes']) {
    if (LANGS.some((l) => opts[`notes-${l}`])) die('--no-notes and --notes-* together');
    console.log(`warning: ${id} ${version} is recorded without release notes (--no-notes).`);
    return null;
  }
  const cli = Object.fromEntries(LANGS.map((l) => [l, opts[`notes-${l}`]]));
  const { notes, missing } = resolveReleaseNotes({ id, version, cli });
  if (missing.length === LANGS.length) die(`release notes for ${id} ${version} are missing: pass --notes-ko, --notes-en and --notes-ja (or --no-notes).`);
  if (missing.length) die(`release notes for ${id} ${version} lack ${missing.map((l) => `--notes-${l}`).join(', ')}: a new release needs ko, en and ja.`);
  const check = sameAsPrevious({ entry, id, version, notes });
  if (check.same.length && !opts['allow-same-notes']) {
    die(`the notes for ${id} ${version} are the same as the previous version's (${check.same.map((s) => `${LANG_NAMES[s.lang]}: ${s.where}`).join('; ')}). Write this version's notes, or pass --allow-same-notes if that is intended.`);
  }
  return notes;
}

// After a build is recorded: notes into changelog (or none), changelog kept to
// the versions served, releaseNotes = the headline version's notes or absent.
function applyNotes(entry, version, notes, headlineBefore) {
  if (notes) recordNotes(entry, version, notes);
  tidyChangelog(entry);
  const headline = entry.latestVersion || entry.version;
  if (!entry.changelog?.[headline] && headline !== headlineBefore) delete entry.releaseNotes;
  const problems = changelogProblems(entry);
  if (problems.length) die(problems.join('; '));
}

function die(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

// Ask for a passphrase without echoing it.
async function passphrase(prompt) {
  if (process.env.LUMA_SIGNING_PASSPHRASE) return process.env.LUMA_SIGNING_PASSPHRASE;
  if (!process.stdin.isTTY) die('No terminal: set LUMA_SIGNING_PASSPHRASE');
  process.stdout.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  let value = '';
  await new Promise((resolve) => {
    process.stdin.on('data', function onData(chunk) {
      for (const char of chunk.toString('utf8')) {
        if (char === '\u0003') { process.stdout.write('\n'); process.exit(130); }
        if (char === '\r' || char === '\n') { process.stdin.off('data', onData); resolve(); return; }
        if (char === '\u007f') value = value.slice(0, -1);
        else value += char;
      }
    });
  });
  process.stdin.setRawMode(false);
  process.stdin.pause();
  process.stdout.write('\n');
  return value;
}

const need = (opts, name) => opts[name] || die(`--${name} is required`);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

async function keygen(opts) {
  const keyFile = opts.key || defaultKey;
  if (fs.existsSync(keyFile)) die(`${keyFile} already exists. Delete it only if you really want a new key.`);
  const secret = await passphrase('New passphrase for the signing key (12+ characters): ');
  if (secret.length < 12) die('Use at least 12 characters.');
  if (!process.env.LUMA_SIGNING_PASSPHRASE && (await passphrase('Repeat it: ')) !== secret) die('The passphrases differ.');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: secret }), { mode: 0o600, flag: 'wx' });
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).trim();
  const trust = fs.readFileSync(trustFile, 'utf8');
  const entry = `  ${JSON.stringify(`${pem}\n`)},\n  // END TRUSTED KEYS`;
  fs.writeFileSync(trustFile, trust.replace('  // END TRUSTED KEYS', entry));
  console.log(`Private key: ${keyFile}  (back it up somewhere safe; never commit it)`);
  console.log(`Public key added to ${path.relative(process.cwd(), trustFile)}. Commit that file and rebuild the app.`);
}

const MAX_PREVIOUS = 20;

async function add(opts) {
  const catalogFile = need(opts, 'catalog');
  const id = need(opts, 'plugin');
  const platform = need(opts, 'platform');
  const version = need(opts, 'version');
  const zip = need(opts, 'zip');
  const url = need(opts, 'url');
  if (!['mac', 'win'].includes(platform)) die('--platform must be mac or win');
  if (!isValid(version)) die(`invalid version ${version}`);
  const catalog = readJson(catalogFile);
  // Standalone software (component type "app") lives in catalog.apps, which
  // LUMA Manager 0.1.1 and older skip instead of rejecting the catalog.
  const isApp = (entry) => Object.values(entry.platforms || {}).some((b) => (b.components || []).some((c) => c.type === 'app'));
  let plugin = [...catalog.plugins, ...(catalog.apps || [])].find((p) => p.id === id);
  // First release of a plug-in or platform: take name, description and
  // components from the template (catalog/catalog.example.json by default).
  const template = () => {
    const file = opts.template || path.join(here, '..', 'catalog', 'catalog.example.json');
    const source = readJson(file);
    const entry = [...(source.plugins || []), ...(source.apps || [])].find((p) => p.id === id) || die(`${id} is not in the catalog or in ${file}. Add its entry (name, components) first.`);
    if (!entry.platforms[platform]) die(`${id} has no ${platform} entry in ${file}.`);
    return structuredClone(entry);
  };
  if (!plugin) {
    plugin = template();
    plugin.platforms = { [platform]: plugin.platforms[platform] };
    if (isApp(plugin)) (catalog.apps ||= []).push(plugin);
    else catalog.plugins.push(plugin);
    console.log(`Added ${id} to the catalog from the template.`);
  }
  if (!plugin.platforms[platform]) plugin.platforms[platform] = template().platforms[platform];
  const build = plugin.platforms[platform];
  const headlineBefore = plugin.version;
  const notes = releaseNotesFrom(opts, plugin, id, version);

  const allowSymlinks = build.components.some((c) => c.type === 'app');
  const entries = checkEntries(await listEntries(zip), { allowSymlinks }).filter((e) => !e.name.startsWith('__MACOSX/'));
  const tops = new Set(entries.map((e) => e.name.split('/')[0]));
  const single = tops.size === 1 && entries.some((e) => e.name.includes('/')) ? [...tops][0] : null;
  const root = opts.root !== undefined ? (opts.root || undefined) : single && !build.components.some((c) => c.source.split('/')[0] === single) ? single : undefined;
  const names = new Set(entries.map((e) => e.name.replace(/\/$/, '')));
  for (const component of build.components) {
    const wanted = root ? `${root}/${component.source}` : component.source;
    if (!names.has(wanted) && ![...names].some((n) => n.startsWith(`${wanted}/`))) die(`ZIP does not contain ${wanted}`);
  }
  // The version being replaced stays installable ("other versions" in the
  // app): newest first, at most MAX_PREVIOUS, one entry per version.
  if (build.url && build.sha256 && build.version && build.version !== version) {
    const { previous = [], ...old } = structuredClone(build);
    build.previous = [old, ...previous.filter((p) => p.version !== old.version && p.version !== version)].slice(0, MAX_PREVIOUS);
  }
  const bytes = fs.readFileSync(zip);
  Object.assign(build, {
    version, url,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
  });
  if (root) build.root = root; else delete build.root;
  // The headline version is the newest of the platform builds.
  const versions = Object.values(plugin.platforms).map((b) => b.version || plugin.version);
  const { compare } = require('../src/core/version.js');
  plugin.version = versions.sort(compare).at(-1);
  applyNotes(plugin, version, notes, headlineBefore);
  catalog.serial = (catalog.serial || 0) + 1;
  validateCatalog(catalog);
  writeJson(catalogFile, catalog);
  console.log(`${id} ${platform} ${version}: ${build.size} bytes, sha256 ${build.sha256}${root ? `, root "${root}"` : ''}`);
  console.log('Next: upload the ZIP to that URL, then run "sign".');
}

async function manager(opts) {
  const catalogFile = need(opts, 'catalog');
  const platform = need(opts, 'platform');
  const version = need(opts, 'version');
  const file = need(opts, 'file');
  const url = need(opts, 'url');
  if (!['mac', 'win'].includes(platform)) die('--platform must be mac or win');
  if (!isValid(version)) die(`invalid version ${version}`);
  if (platform === 'mac') {
    if (!file.endsWith('.zip')) die('use the mac .zip (the .dmg is for first installs)');
    const entries = checkEntries(await listEntries(file), { allowSymlinks: true });
    if (!entries.some((e) => e.name === 'LUMA Manager.app/Contents/Info.plist')) die('the ZIP must contain "LUMA Manager.app" at its top level');
  } else if (!file.endsWith('.exe')) {
    die('use the Windows setup .exe');
  }
  const catalog = readJson(catalogFile);
  const bytes = fs.readFileSync(file);
  const headlineBefore = catalog.manager && catalog.manager.latestVersion;
  const notes = releaseNotesFrom(opts, catalog.manager, 'manager', version);
  catalog.manager = catalog.manager || { latestVersion: version };
  catalog.manager.platforms = catalog.manager.platforms || {};
  catalog.manager.platforms[platform] = {
    version, url, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), size: bytes.length,
  };
  const { compare } = require('../src/core/version.js');
  catalog.manager.latestVersion = Object.values(catalog.manager.platforms).map((b) => b.version).sort(compare).at(-1);
  applyNotes(catalog.manager, version, notes, headlineBefore);
  catalog.serial = (catalog.serial || 0) + 1;
  validateCatalog(catalog);
  writeJson(catalogFile, catalog);
  console.log(`LUMA Manager ${platform} ${version}: ${bytes.length} bytes, sha256 ${catalog.manager.platforms[platform].sha256}`);
  console.log('Next: upload the file to that URL, then run "sign".');
}

async function sign(opts) {
  const catalogFile = need(opts, 'catalog');
  const keyFile = opts.key || defaultKey;
  const bytes = fs.readFileSync(catalogFile);
  const catalog = validateCatalog(JSON.parse(bytes.toString('utf8'))) || JSON.parse(bytes.toString('utf8'));
  if (!opts.offline) {
    // Customers refuse a catalog whose serial is below one they have seen,
    // so a new one must be above the published one.
    const url = require('../package.json').lumaManager.catalogUrl;
    const response = await fetch(url, { cache: 'no-store' }).catch((error) => die(`Could not read the published catalog (${error.message}); use --offline to skip this check.`));
    if (response.ok) {
      const live = (await response.json()).serial || 0;
      if ((catalog.serial || 0) <= live) die(`serial ${catalog.serial || 0} is not higher than the published ${live}. Run "add" or "manager" first, or raise "serial".`);
    } else if (response.status !== 404) die(`Could not read the published catalog (HTTP ${response.status}); use --offline to skip this check.`);
  }
  const pem = fs.readFileSync(keyFile);
  let key;
  try {
    key = crypto.createPrivateKey(pem.includes('ENCRYPTED') ? { key: pem, passphrase: await passphrase('Signing key passphrase: ') } : pem);
  } catch { die('Could not open the signing key (wrong passphrase?)'); }
  const signature = crypto.sign(null, bytes, key).toString('base64');
  if (!verifySignature(bytes, signature)) die('The signing key is not listed in src/core/trust.js; the app would reject this catalog.');
  fs.writeFileSync(`${catalogFile}.sig`, `${signature}\n`);
  // 0.2.3+: the same bytes and signature in one file (catalog.bundle.json),
  // so one download always has a matching pair. catalog.json and .sig stay
  // for LUMA Manager 0.2.2 and older.
  const bundleFile = path.join(path.dirname(catalogFile), 'catalog.bundle.json');
  fs.writeFileSync(bundleFile, makeCatalogBundle(bytes, signature));
  console.log(`Signed: ${catalogFile}.sig and ${bundleFile}`);
}

function changelog(opts) {
  const catalogFile = need(opts, 'catalog');
  const catalog = readJson(catalogFile);
  const sources = loadNoteSources(opts.base ? { base: path.resolve(opts.base) } : {});
  const before = JSON.stringify(catalog);
  const items = [...catalog.plugins, ...(catalog.apps || [])].map((p) => [p.id, p]);
  if (catalog.manager) items.push(['manager', catalog.manager]);
  for (const [id, entry] of items) {
    const { added, differs } = tidyChangelog(entry, { id, sources });
    if (added.length) console.log(`${id}: notes added for ${added.join(', ')}`);
    for (const d of differs) console.log(`warning: ${id} ${d.version}: the catalog's notes differ from ${d.where} (the catalog's are kept)`);
  }
  if (JSON.stringify(catalog) === before) { console.log('Nothing to change.'); return; }
  catalog.serial = (catalog.serial || 0) + 1;
  validateCatalog(catalog);
  const { errors } = checkCatalogNotes(catalog);
  if (errors.length) die(errors.join('\n'));
  writeJson(catalogFile, catalog);
  console.log(`Changelog updated (serial ${catalog.serial}). Next: run "sign".`);
}

function verify(opts) {
  const catalogFile = need(opts, 'catalog');
  const bytes = fs.readFileSync(catalogFile);
  let ok = verifySignature(bytes, fs.readFileSync(`${catalogFile}.sig`, 'utf8'));
  console.log(ok ? 'Signature OK' : 'Signature INVALID');
  const bundleFile = path.join(path.dirname(catalogFile), 'catalog.bundle.json');
  if (fs.existsSync(bundleFile)) {
    let bundle = null;
    try { bundle = readCatalogBundle(fs.readFileSync(bundleFile)); } catch { /* reported below */ }
    const same = Boolean(bundle) && Buffer.compare(bundle.bytes, bytes) === 0 && verifySignature(bundle.bytes, bundle.signature);
    console.log(same ? 'Bundle OK (same catalog, signature valid)' : 'Bundle INVALID or out of date: run "sign" again');
    ok = ok && same;
  } else {
    console.log('Bundle missing (catalog.bundle.json): run "sign" again');
    ok = false;
  }
  if (ok) {
    const catalog = validateCatalog(JSON.parse(bytes.toString('utf8')));
    // Release notes: broken ones stop the release, gaps are only reported.
    const { errors, warnings } = checkCatalogNotes(catalog);
    for (const line of warnings) console.log(`Notes warning: ${line}`);
    for (const line of errors) console.log(`Notes INVALID: ${line}`);
    ok = !errors.length;
  }
  process.exit(ok ? 0 : 1);
}

const opts = args(process.argv.slice(2));
const commands = { keygen, add, manager, changelog, sign, verify };
const command = commands[opts._[0]];
if (!command) die(`usage: node tools/catalog.mjs ${Object.keys(commands).join('|')} [options]  (see the top of this file)`);
await command(opts);
