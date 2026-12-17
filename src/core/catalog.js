'use strict';
// The catalog is the single list of what can be installed: one JSON file
// plus a detached Ed25519 signature (catalog.json.sig, base64). The app only
// trusts catalogs signed by a key in trust.js, so whoever can edit the
// download host still cannot make customers install something else.

const crypto = require('node:crypto');
const { compare, isValid } = require('./version');
const { TRUSTED_PUBLIC_KEYS } = require('./trust');

const PLATFORMS = ['mac', 'win'];
const COMPONENT_TYPES = ['ae-plugin', 'cep-extension', 'scriptui-panel', 'user-files', 'app'];
// A file or folder name with nothing that could address another folder.
const isSafeName = (value) => isSafeRelativePath(value) && !value.includes('/');
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

class CatalogError extends Error {
  constructor(message) { super(message); this.code = 'CATALOG_INVALID'; }
}

// Relative path inside a package or a per-user folder: forward slashes only,
// no absolute paths, no "..", no empty or "." segments.
function isSafeRelativePath(value) {
  if (typeof value !== 'string' || !value || value.length > 512) return false;
  if (value.startsWith('/') || value.includes('\\') || value.includes('\0') || /^[A-Za-z]:/.test(value)) return false;
  return value.split('/').every((segment) => segment && segment !== '.' && segment !== '..');
}

function isLocalized(value) {
  if (typeof value === 'string') return true;
  return value && typeof value === 'object' && Object.values(value).every((text) => typeof text === 'string');
}

function verifySignature(bytes, signatureBase64, keys = TRUSTED_PUBLIC_KEYS) {
  const signature = Buffer.from(String(signatureBase64 || '').trim(), 'base64');
  if (signature.length !== 64) return false;
  return keys.some((pem) => {
    try { return crypto.verify(null, bytes, crypto.createPublicKey(pem), signature); } catch { return false; }
  });
}

// Returns false for a component type this version does not know: the build
// is then marked unsupported (shown as "update LUMA Manager") instead of the
// whole catalog being rejected.
function validateComponent(component, where, platform) {
  const fail = (message) => { throw new CatalogError(`${where}: ${message}`); };
  if (!component || typeof component !== 'object' || typeof component.type !== 'string') fail('invalid component');
  if (!isSafeRelativePath(component.source)) fail('component source must be a safe relative path');
  if (!COMPONENT_TYPES.includes(component.type)) return false;
  if (component.type === 'app') {
    // A standalone application: a .app bundle on macOS, a folder with an
    // .exe on Windows. Installed per user, never with administrator rights.
    const name = component.source.split('/').pop();
    if (platform === 'mac' && !/\.app$/.test(name)) fail('a macOS app component must be an .app bundle');
    if (platform === 'win' && !(isSafeName(component.exe) && /\.exe$/i.test(component.exe))) fail('a Windows app component needs exe');
    if (component.shortcut !== undefined && typeof component.shortcut !== 'boolean') fail('shortcut must be true or false');
  }
  if (component.signed !== undefined && (component.type !== 'cep-extension' || typeof component.signed !== 'boolean')) {
    fail('signed is only for cep-extension and must be true or false');
  }
  if (component.type === 'cep-extension' && component.cepVersions !== undefined) {
    if (!Array.isArray(component.cepVersions) || !component.cepVersions.every((n) => Number.isInteger(n) && n >= 4 && n <= 30)) {
      fail('cepVersions must be a list of CSXS major versions');
    }
  }
  if (component.type === 'user-files' && !isSafeRelativePath(component.dest)) fail('user-files needs a safe relative dest');
  if (component.versionProbe !== undefined) {
    const probe = component.versionProbe;
    if (!probe || !isSafeRelativePath(probe.file) || typeof probe.pattern !== 'string') fail('versionProbe needs file and pattern');
    try { new RegExp(probe.pattern); } catch { fail('versionProbe pattern is not a valid regular expression'); }
    // 0.2.3+: read this key from a property list (binary or XML) instead of
    // the pattern. Older managers ignore it and use `pattern`.
    if (probe.plistKey !== undefined && !(typeof probe.plistKey === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(probe.plistKey))) fail('versionProbe plistKey must be a plain key name');
  }
  return true;
}

function validateEntries(list, label, seen, allowInsecureUrls) {
  if (!Array.isArray(list)) throw new CatalogError(`${label} must be a list`);
  for (const plugin of list) {
    const where = `plugin ${plugin && plugin.id}`;
    if (!plugin || !ID_PATTERN.test(plugin.id || '')) throw new CatalogError(`${where}: invalid id`);
    if (seen.has(plugin.id)) throw new CatalogError(`${where}: duplicate id`);
    seen.add(plugin.id);
    if (!isLocalized(plugin.name)) throw new CatalogError(`${where}: invalid name`);
    if (plugin.description !== undefined && !isLocalized(plugin.description)) throw new CatalogError(`${where}: invalid description`);
    if (plugin.releaseNotes !== undefined && !isLocalized(plugin.releaseNotes)) throw new CatalogError(`${where}: invalid releaseNotes`);
    if (!isValid(plugin.version)) throw new CatalogError(`${where}: invalid version`);
    if (plugin.minManagerVersion !== undefined && !isValid(plugin.minManagerVersion)) throw new CatalogError(`${where}: invalid minManagerVersion`);
    if (!plugin.platforms || typeof plugin.platforms !== 'object') throw new CatalogError(`${where}: platforms missing`);
    for (const [platform, build] of Object.entries(plugin.platforms)) {
      const at = `${where} (${platform})`;
      if (!PLATFORMS.includes(platform)) throw new CatalogError(`${at}: unknown platform`);
      validateBuild(build, at, platform, allowInsecureUrls);
      // Earlier versions the user can install instead (newest first).
      if (build.previous !== undefined) {
        if (!Array.isArray(build.previous) || build.previous.length > MAX_PREVIOUS) throw new CatalogError(`${at}: previous must be a list of at most ${MAX_PREVIOUS}`);
        build.previous.forEach((old, index) => {
          if (!old || old.previous !== undefined || old.version === undefined) throw new CatalogError(`${at} previous ${index}: needs a version and no nested list`);
          validateBuild(old, `${at} previous ${index}`, platform, allowInsecureUrls);
        });
      }
    }
  }
}

const MAX_PREVIOUS = 20;

function validateBuild(build, at, platform, allowInsecureUrls) {
  let url;
  try { url = new URL(build.url); } catch { throw new CatalogError(`${at}: invalid url`); }
  if (url.protocol !== 'https:' && !(allowInsecureUrls && ['http:', 'file:'].includes(url.protocol))) {
    throw new CatalogError(`${at}: downloads must use https`);
  }
  if (!/^[0-9a-f]{64}$/.test(build.sha256 || '')) throw new CatalogError(`${at}: sha256 must be 64 lowercase hex characters`);
  if (!Number.isSafeInteger(build.size) || build.size <= 0) throw new CatalogError(`${at}: size must be a positive integer`);
  if (build.version !== undefined && !isValid(build.version)) throw new CatalogError(`${at}: invalid version`);
  if (build.root !== undefined && !isSafeRelativePath(build.root)) throw new CatalogError(`${at}: invalid root`);
  if (!Array.isArray(build.components) || !build.components.length) throw new CatalogError(`${at}: components missing`);
  const known = build.components.map((component, index) => validateComponent(component, `${at} component ${index}`, platform));
  // Not enumerable: never written back into a catalog file by the release tool.
  if (known.includes(false)) Object.defineProperty(build, 'unsupported', { value: true, configurable: true });
}

// `apps` holds standalone software (component type "app"). It is a separate
// list because LUMA Manager 0.1.1 and older reject a catalog whose `plugins`
// contain a type they do not know, and they ignore unknown top-level keys.
const catalogEntries = (catalog) => (catalog ? [...catalog.plugins, ...(catalog.apps || [])] : []);

function validateCatalog(catalog, { allowInsecureUrls = false } = {}) {
  if (!catalog || catalog.schema !== 1) throw new CatalogError('Unsupported catalog schema');
  const seen = new Set();
  validateEntries(catalog.plugins, 'plugins', seen, allowInsecureUrls);
  if (catalog.apps !== undefined) validateEntries(catalog.apps, 'apps', seen, allowInsecureUrls);
  if (catalog.serial !== undefined && (!Number.isSafeInteger(catalog.serial) || catalog.serial < 0)) {
    throw new CatalogError('serial must be a non-negative integer');
  }
  if (catalog.manager !== undefined) {
    const manager = catalog.manager;
    if (!manager || !isValid(manager.latestVersion)) throw new CatalogError('manager.latestVersion is invalid');
    if (manager.downloadUrl !== undefined && !/^https:\/\//.test(manager.downloadUrl)) throw new CatalogError('manager.downloadUrl must use https');
    if (manager.releaseNotes !== undefined && !isLocalized(manager.releaseNotes)) throw new CatalogError('manager.releaseNotes is invalid');
    // Installers for the manager's own update: a .zip holding the .app on
    // macOS, the NSIS setup .exe on Windows.
    for (const [platform, build] of Object.entries(manager.platforms || {})) {
      const at = `manager (${platform})`;
      if (!PLATFORMS.includes(platform)) throw new CatalogError(`${at}: unknown platform`);
      if (!build || !isValid(build.version)) throw new CatalogError(`${at}: invalid version`);
      let url;
      try { url = new URL(build.url); } catch { throw new CatalogError(`${at}: invalid url`); }
      if (url.protocol !== 'https:' && !(allowInsecureUrls && ['http:', 'file:'].includes(url.protocol))) throw new CatalogError(`${at}: downloads must use https`);
      if (!/^[0-9a-f]{64}$/.test(build.sha256 || '')) throw new CatalogError(`${at}: invalid sha256`);
      if (!Number.isSafeInteger(build.size) || build.size <= 0) throw new CatalogError(`${at}: invalid size`);
    }
  }
  return catalog;
}

// Parse catalog bytes after checking the signature (unless explicitly allowed
// for local development).
function parseCatalog(bytes, signature, { allowUnsigned = false, allowInsecureUrls = false, keys } = {}) {
  if (!allowUnsigned && !verifySignature(bytes, signature, keys)) {
    const error = new Error('Catalog signature is missing or not trusted');
    error.code = 'CATALOG_SIGNATURE';
    throw error;
  }
  let catalog;
  try { catalog = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { throw new CatalogError('Catalog is not valid JSON'); }
  return validateCatalog(catalog, { allowInsecureUrls });
}

// catalog.bundle.json (0.2.3+): the signed catalog bytes and their detached
// signature in one file, so one HTTP answer always carries a matching pair
// (raw.githubusercontent.com caches catalog.json and catalog.json.sig
// separately, for up to 5 minutes each). The signature still covers exactly
// the catalog bytes, as in catalog.json.sig.
//   { "format": "luma-catalog-bundle", "version": 1, "catalog": "<base64 of catalog.json>", "signature": "<base64>" }
const BUNDLE_FORMAT = 'luma-catalog-bundle';
function makeCatalogBundle(catalogBytes, signature) {
  return `${JSON.stringify({ format: BUNDLE_FORMAT, version: 1, catalog: Buffer.from(catalogBytes).toString('base64'), signature: String(signature).trim() })}\n`;
}
function readCatalogBundle(bytes) {
  let data;
  try { data = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { data = null; }
  if (!data || data.format !== BUNDLE_FORMAT || data.version !== 1 || typeof data.catalog !== 'string' || typeof data.signature !== 'string') {
    throw new CatalogError('Not a catalog bundle');
  }
  return { bytes: Buffer.from(data.catalog, 'base64'), signature: data.signature };
}
// catalog.json URL → catalog.bundle.json next to it (null when the name differs).
function bundleUrlFor(catalogUrl) {
  return /\/catalog\.json$/.test(String(catalogUrl || '')) ? String(catalogUrl).replace(/catalog\.json$/, 'catalog.bundle.json') : null;
}

// Release notes, 0.3.0+. `changelog` maps a version to its notes, on a
// plug-in, an app or `manager`; `releaseNotes` stays for older managers and
// always describes the headline version. Neither is checked by
// validateCatalog: a bad note must not block installs, so it is skipped here.
//   { "version": "1.0.16", "releaseNotes": {...}, "changelog": { "1.0.16": {...}, "1.0.15": {...} } }

// { lang: non-empty text } or null. A bare string (allowed by older tools)
// counts as English.
function cleanNotes(value) {
  if (typeof value === 'string') return value.trim() ? { en: value } : null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const [lang, text] of Object.entries(value)) {
    if (/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(lang) && typeof text === 'string' && text.trim()) out[lang] = text;
  }
  return Object.keys(out).length ? out : null;
}

function changelogOf(entry) {
  const log = entry && entry.changelog;
  return log && typeof log === 'object' && !Array.isArray(log) ? log : null;
}

// The notes of one version: changelog[version]; for the headline version
// only, the older releaseNotes; otherwise null. Never another version's notes.
function notesFor(entry, version, headline = entry && (entry.latestVersion || entry.version)) {
  if (!entry || !isValid(version)) return null;
  const log = changelogOf(entry);
  const own = log && Object.prototype.hasOwnProperty.call(log, version) ? cleanNotes(log[version]) : null;
  if (own) return own;
  return version === headline ? cleanNotes(entry.releaseNotes) : null;
}

// Problems a release tool must not publish (the app only skips them).
function changelogProblems(entry) {
  if (!entry || entry.changelog === undefined) return [];
  const log = changelogOf(entry);
  if (!log) return ['changelog must be an object of version -> notes'];
  const problems = [];
  for (const [version, notes] of Object.entries(log)) {
    if (!isValid(version)) problems.push(`changelog key ${JSON.stringify(version)} is not a version`);
    else if (!isLocalized(notes) || !cleanNotes(notes)) problems.push(`changelog ${version} has no valid notes`);
  }
  return problems;
}

// A platform build may lag behind or lead the plug-in's headline version.
const buildVersion = (plugin, build) => (build && build.version) || plugin.version;

function isManagerTooOld(plugin, managerVersion, build) {
  if (build && build.unsupported) return true;
  return Boolean(plugin.minManagerVersion) && compare(managerVersion, plugin.minManagerVersion) < 0;
}

module.exports = {
  CatalogError, COMPONENT_TYPES, PLATFORMS,
  isSafeRelativePath, isSafeName, catalogEntries, verifySignature, validateCatalog, parseCatalog, isManagerTooOld, buildVersion,
  makeCatalogBundle, readCatalogBundle, bundleUrlFor, cleanNotes, notesFor, changelogProblems,
};
