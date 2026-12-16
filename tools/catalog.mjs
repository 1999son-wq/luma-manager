#!/usr/bin/env node
// Release tool for the LUMA catalog.
//
//   node tools/catalog.mjs keygen [--key FILE]
//       Create the Ed25519 signing key (kept OUTSIDE the repository) and add
//       its public key to src/core/trust.js. Run once.
//
//   node tools/catalog.mjs add --catalog FILE --plugin ID --platform mac|win
//       --version X.Y.Z --zip FILE --url HTTPS_URL [--notes-ko TEXT --notes-en TEXT --notes-ja TEXT]
//       [--template FILE]   (where to take a new plug-in's entry from; default catalog/catalog.example.json)
//       Record one built package: checks the ZIP, finds its top folder,
//       makes sure every component listed for the plug-in is inside, and
//       writes url, sha256, size and version for that platform. The build it
//       replaces moves into that platform's "previous" list, so the app can
//       still install it (newest first, up to 20).
//
//   node tools/catalog.mjs manager --catalog FILE --platform mac|win --version X.Y.Z
//       --file FILE --url HTTPS_URL [--notes-ko TEXT --notes-en TEXT --notes-ja TEXT]
//       Record a LUMA Manager build for self-update: the mac .zip (not the
//       .dmg) or the Windows setup .exe.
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

const require = createRequire(import.meta.url);
const { validateCatalog, verifySignature, makeCatalogBundle, readCatalogBundle } = require('../src/core/catalog.js');
const { listEntries, checkEntries } = require('../src/core/zip.js');
const { isValid } = require('../src/core/version.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const trustFile = path.join(here, '..', 'src', 'core', 'trust.js');
const defaultKey = path.join(os.homedir(), '.luma-manager', 'catalog-signing-key.pem');

function args(list) {
  const out = { _: [] };
  for (let i = 0; i < list.length; i++) {
    if (list[i].startsWith('--')) out[list[i].slice(2)] = list[i + 1], i++;
    else out._.push(list[i]);
  }
  return out;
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
  const notes = Object.fromEntries(['ko', 'en', 'ja'].filter((l) => opts[`notes-${l}`]).map((l) => [l, opts[`notes-${l}`]]));
  if (Object.keys(notes).length) plugin.releaseNotes = notes;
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
  catalog.manager = catalog.manager || { latestVersion: version };
  catalog.manager.platforms = catalog.manager.platforms || {};
  catalog.manager.platforms[platform] = {
    version, url, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), size: bytes.length,
  };
  const { compare } = require('../src/core/version.js');
  catalog.manager.latestVersion = Object.values(catalog.manager.platforms).map((b) => b.version).sort(compare).at(-1);
  const notes = Object.fromEntries(['ko', 'en', 'ja'].filter((l) => opts[`notes-${l}`]).map((l) => [l, opts[`notes-${l}`]]));
  if (Object.keys(notes).length) catalog.manager.releaseNotes = notes;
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
  if (ok) validateCatalog(JSON.parse(bytes.toString('utf8')));
  process.exit(ok ? 0 : 1);
}

const opts = args(process.argv.slice(2));
const commands = { keygen, add, manager, sign, verify };
const command = commands[opts._[0]];
if (!command) die(`usage: node tools/catalog.mjs ${Object.keys(commands).join('|')} [options]  (see the top of this file)`);
await command(opts);
