'use strict';
// The catalog is the single list of what can be installed: one JSON file
// plus a detached Ed25519 signature (catalog.json.sig, base64). The app only
// trusts catalogs signed by a key in trust.js, so whoever can edit the
// download host still cannot make customers install something else.

const crypto = require('node:crypto');
const { compare, isValid } = require('./version');
const { TRUSTED_PUBLIC_KEYS } = require('./trust');

const PLATFORMS = ['mac', 'win'];
const COMPONENT_TYPES = ['ae-plugin', 'cep-extension', 'scriptui-panel', 'user-files'];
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

function validateComponent(component, where) {
  const fail = (message) => { throw new CatalogError(`${where}: ${message}`); };
  if (!component || !COMPONENT_TYPES.includes(component.type)) fail(`unknown component type ${component && component.type}`);
  if (!isSafeRelativePath(component.source)) fail('component source must be a safe relative path');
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
  }
}

function validateCatalog(catalog, { allowInsecureUrls = false } = {}) {
  if (!catalog || catalog.schema !== 1) throw new CatalogError('Unsupported catalog schema');
  if (!Array.isArray(catalog.plugins)) throw new CatalogError('plugins must be a list');
  const seen = new Set();
  for (const plugin of catalog.plugins) {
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
      build.components.forEach((component, index) => validateComponent(component, `${at} component ${index}`));
    }
  }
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

// A platform build may lag behind or lead the plug-in's headline version.
const buildVersion = (plugin, build) => (build && build.version) || plugin.version;

function isManagerTooOld(plugin, managerVersion) {
  return Boolean(plugin.minManagerVersion) && compare(managerVersion, plugin.minManagerVersion) < 0;
}

module.exports = {
  CatalogError, COMPONENT_TYPES, PLATFORMS,
  isSafeRelativePath, verifySignature, validateCatalog, parseCatalog, isManagerTooOld, buildVersion,
};
