// Release notes for the release tools (0.3.0+): where they come from, the
// catalog's per-version `changelog`, and the checks that stop a release
// whose notes are missing, incomplete or copied from the previous version.
//
// Sources, for an id and a version (the first that has the version wins;
// two that disagree stop the release):
//   tools/release-notes.json          { "<id or manager>": { "<version>": { ko, en, ja } } }
//   <base>/<folder>/packaging/release-notes.json   { "<version>": { ko, en, ja } }
//       <folder> is the plug-in id, or PLUGIN_FOLDERS[id].
//
// In the catalog, every plug-in, app and `manager` may carry
//   "changelog": { "<version>": { ko, en, ja } }
// for the versions it still serves, and "releaseNotes" (read by LUMA Manager
// 0.2.x and older) is always changelog[headline version], or absent.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { cleanNotes, changelogProblems } = require('../src/core/catalog.js');
const { isValid, compare } = require('../src/core/version.js');

export const LANGS = ['ko', 'en', 'ja'];
export const LANG_NAMES = { ko: '한국어', en: 'English', ja: '日本語' };
const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.join(here, '..');
// Plug-ins whose folder in the monorepo is not their catalog id.
export const PLUGIN_FOLDERS = { mykit: 'luma-toolkit' };

function readJson(file) {
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { throw new Error(`${file} 을 읽을 수 없습니다: ${error.message}`); }
}

const sameText = (a, b) => typeof a === 'string' && typeof b === 'string' && a.trim() === b.trim();
const sameNotes = (a, b) => LANGS.every((l) => (a?.[l] || '').trim() === (b?.[l] || '').trim());

// Every note file the tools read. `repoRoot` is luma-manager, `base` the
// folder holding the plug-in checkouts (default: luma-manager's parent).
export function loadNoteSources({ repoRoot = REPO_ROOT, base = path.join(repoRoot, '..'), folders = PLUGIN_FOLDERS } = {}) {
  const managerFile = path.join(repoRoot, 'tools', 'release-notes.json');
  const shared = readJson(managerFile) || {};
  const cache = new Map();
  const pluginFile = (id) => path.join(base, folders[id] || id, 'packaging', 'release-notes.json');
  const pluginNotes = (id) => {
    if (id === 'manager') return null;
    if (!cache.has(id)) cache.set(id, readJson(pluginFile(id)));
    return cache.get(id);
  };
  // { version: [{ notes, where }] } for one id, every source.
  function entries(id) {
    const out = new Map();
    const add = (map, file, prefix) => {
      for (const [version, notes] of Object.entries(map || {})) {
        if (!out.has(version)) out.set(version, []);
        out.get(version).push({ notes, where: `${path.relative(base, file)} ${prefix}${version}` });
      }
    };
    add(shared[id], managerFile, `${id} `);
    add(pluginNotes(id), pluginFile(id), '');
    return out;
  }
  // { notes, where } for one version, or null. Throws when two sources differ.
  function lookup(id, version) {
    const found = entries(id).get(version) || [];
    if (found.length > 1 && !found.every((f) => sameNotes(f.notes, found[0].notes))) {
      throw new Error(`${id} ${version} 노트가 두 곳에서 다릅니다: ${found.map((f) => f.where).join(', ')}. 하나만 남기세요.`);
    }
    return found[0] || null;
  }
  const versions = (id) => [...entries(id).keys()].filter(isValid);
  return { lookup, versions, files: { manager: managerFile, plugin: pluginFile } };
}

// Notes for a new release: the command line first (--notes-ko/en/ja), each
// missing language from the note files. `missing` lists languages still
// without text: a new release needs all three.
export function resolveReleaseNotes({ id, version, cli = {}, sources }) {
  const notes = {};
  const origin = {};
  const fromFile = sources ? sources.lookup(id, version) : null;
  for (const l of LANGS) {
    if (typeof cli[l] === 'string' && cli[l].trim()) { notes[l] = cli[l]; origin[l] = '명령줄 --notes-' + l; }
    else if (fromFile && typeof fromFile.notes?.[l] === 'string' && fromFile.notes[l].trim()) { notes[l] = fromFile.notes[l]; origin[l] = fromFile.where; }
  }
  return { notes, origin, missing: LANGS.filter((l) => !notes[l]) };
}

// Versions a catalog entry (plug-in, app or manager) still serves.
export function availableVersions(entry) {
  const out = new Set();
  if (!entry) return out;
  if (entry.latestVersion) {
    // catalog.manager: only the current installers.
    for (const build of Object.values(entry.platforms || {})) if (build?.version) out.add(build.version);
    out.add(entry.latestVersion);
    return out;
  }
  for (const build of Object.values(entry.platforms || {})) {
    if (!build) continue;
    out.add(build.version || entry.version);
    for (const old of build.previous || []) if (old?.version) out.add(old.version);
  }
  return out;
}

const headlineOf = (entry) => entry.latestVersion || entry.version;

// The newest version below `version` this entry serves or has notes for.
function previousVersion(entry, version, sources, id) {
  const candidates = new Set([...availableVersions(entry), ...Object.keys(entry?.changelog || {})]);
  if (sources && id) for (const v of sources.versions(id)) candidates.add(v);
  return [...candidates].filter((v) => isValid(v) && compare(v, version) < 0).sort(compare).at(-1) || null;
}

// Languages whose text equals the previous version's: in its changelog, in
// the note files, or in the catalog's current releaseNotes when that still
// describes an older headline (how 0.2.3 shipped with 0.2.2's notes).
export function sameAsPrevious({ entry, id, version, notes, sources }) {
  const previous = entry ? previousVersion(entry, version, sources, id) : null;
  const others = [];
  if (previous) {
    const logged = cleanNotes(entry.changelog?.[previous]);
    if (logged) others.push({ notes: logged, where: `카탈로그 changelog ${previous}` });
    const file = sources && id ? sources.lookup(id, previous) : null;
    if (file) others.push({ notes: file.notes, where: file.where });
  }
  if (entry && headlineOf(entry) && headlineOf(entry) !== version) {
    const legacy = cleanNotes(entry.releaseNotes);
    if (legacy) others.push({ notes: legacy, where: `카탈로그 releaseNotes (현재 ${headlineOf(entry)})` });
  }
  const same = [];
  for (const other of others) {
    for (const l of LANGS) if (sameText(notes[l], other.notes?.[l]) && !same.some((s) => s.lang === l)) same.push({ lang: l, where: other.where });
  }
  return { previous, same };
}

// After a release: keep changelog to the versions still served, fill the
// ones the note files know (never overwriting the catalog), and make
// releaseNotes match the headline version. Returns what it added and the
// versions whose catalog notes differ from the files.
export function tidyChangelog(entry, { id, sources } = {}) {
  const served = availableVersions(entry);
  const log = { ...(entry.changelog || {}) };
  const added = [];
  const differs = [];
  for (const version of Object.keys(log)) if (!served.has(version)) delete log[version];
  if (sources && id) {
    for (const version of served) {
      const file = sources.lookup(id, version);
      const notes = file && cleanNotes(file.notes);
      if (!notes) continue;
      if (!log[version]) { log[version] = pick(notes); added.push(version); }
      else if (!sameNotes(cleanNotes(log[version]), notes)) differs.push({ version, where: file.where });
    }
  }
  // Newest first, so the file reads like a changelog.
  const ordered = Object.fromEntries(Object.keys(log).filter(isValid).sort(compare).reverse().map((v) => [v, log[v]]));
  if (Object.keys(ordered).length) entry.changelog = ordered;
  else delete entry.changelog;
  const headline = headlineOf(entry);
  if (entry.changelog?.[headline]) entry.releaseNotes = structuredClone(entry.changelog[headline]);
  return { added, differs };
}

export const pick = (notes) => Object.fromEntries(LANGS.filter((l) => notes?.[l]).map((l) => [l, notes[l]]));

// Record a release's notes for `version`, before tidyChangelog.
export function recordNotes(entry, version, notes) {
  entry.changelog = { ...(entry.changelog || {}), [version]: pick(notes) };
}

// For catalog.mjs verify: errors stop, warnings are printed.
export function checkCatalogNotes(catalog) {
  const errors = [];
  const warnings = [];
  const items = [...(catalog.plugins || []), ...(catalog.apps || [])].map((p) => [p.id, p]);
  if (catalog.manager) items.push(['manager', catalog.manager]);
  for (const [id, entry] of items) {
    for (const problem of changelogProblems(entry)) errors.push(`${id}: ${problem}`);
    const headline = headlineOf(entry);
    const log = entry.changelog || {};
    if (!cleanNotes(log[headline])) {
      warnings.push(`${id} ${headline}: changelog 에 노트가 없습니다${entry.releaseNotes ? ' (releaseNotes 만 있음)' : ''}`);
    } else if (!sameNotes(cleanNotes(entry.releaseNotes), cleanNotes(log[headline]))) {
      errors.push(`${id}: releaseNotes 가 changelog ${headline} 과 다릅니다`);
    }
    for (const version of Object.keys(log)) if (isValid(version) && !availableVersions(entry).has(version)) warnings.push(`${id} ${version}: 더 이상 제공하지 않는 버전의 노트`);
    const ordered = Object.keys(log).filter(isValid).sort(compare);
    for (let i = 1; i < ordered.length; i++) {
      const a = cleanNotes(log[ordered[i - 1]]);
      const b = cleanNotes(log[ordered[i]]);
      const langs = LANGS.filter((l) => a && b && sameText(a[l], b[l]));
      if (langs.length) warnings.push(`${id} ${ordered[i]}: ${ordered[i - 1]} 과 노트가 같습니다 (${langs.join(', ')})`);
    }
  }
  return { errors, warnings };
}

// The review block printed before a release.
export function formatReview({ title, version, platforms, notes, origin, check }) {
  const lines = [`${title} ${version} 배포 노트 확인`, `  플랫폼: ${platforms.join(', ') || '-'}`];
  if (check.previous) lines.push(`  직전 버전: ${check.previous}`);
  for (const l of LANGS) {
    lines.push(`  [${LANG_NAMES[l]}] (${origin[l] || '없음'})`);
    for (const row of String(notes[l] || '(없음)').split('\n')) lines.push(`    ${row}`);
  }
  if (check.same.length) {
    lines.push('', `  경고: 이전 버전과 노트가 같습니다. 확인해 주세요.`);
    for (const s of check.same) lines.push(`    ${LANG_NAMES[s.lang]}: ${s.where} 과 같음`);
  } else lines.push('', '  이전 버전 노트와 겹치지 않습니다.');
  return lines.join('\n');
}
