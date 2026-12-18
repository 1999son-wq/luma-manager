#!/usr/bin/env node
// One-command releases, run on the developer's Mac.
//
//   node tools/release.mjs plugin --id ID --version X.Y.Z [--mac ZIP] [--win ZIP]
//       [--notes-ko TEXT --notes-en TEXT --notes-ja TEXT] [--title TEXT]
//       [--requires free|license|pro]   (default: the plug-in's current level)
//       [--components FILE]   (JSON list: the new package's components, for
//                              a release that changes them, e.g. ScriptUI -> CEP;
//                              or {"mac": [...], "win": [...]} when they differ)
//       [--min-manager X.Y.Z] (the oldest LUMA Manager that may install it)
//       Publish a new version of a plug-in or app that is already in the
//       catalog (a brand-new one needs its entry first: catalog.mjs add --template).
//       The ZIPs go to Cloudflare R2 and are served by the license server
//       only to registered computers (license-server/tools/admin.mjs put).
//
//   node tools/release.mjs manager --version X.Y.Z [--notes-ko TEXT --notes-en TEXT --notes-ja TEXT]
//       Publish LUMA Manager X.Y.Z. Takes the installers from the GitHub Actions
//       build of that version; if the Mac build is missing (no runner), offers
//       to build it on this Mac instead.
//
//   node tools/release.mjs move-to-r2 [--requires free|license|pro]
//       Once: copy every plug-in ZIP the catalog still serves from GitHub
//       Releases into R2, point the catalog at the license server, and ship
//       it (serial +1). Release LUMA Manager 0.2.0 first: older managers
//       show "update LUMA Manager" for plug-ins served from R2.
//
//   node tools/release.mjs notes --id ID|manager --version X.Y.Z [--notes-ko ...] [--allow-same-notes]
//       Only show the notes a release would publish and check them against
//       the local ../luma-releases/catalog.json. Changes nothing; exits 1
//       when a release would stop. tools/release-all.sh runs it first.
//
// Release notes (plugin and manager): the version's notes in ko, en and ja.
// --notes-* on the command line win; a language they leave out comes from
// tools/release-notes.json ("manager" or the plug-in id -> version) or the
// plug-in's packaging/release-notes.json (../<id>/, ../luma-toolkit/ for
// mykit). A missing language, or no notes at all, stops before anything is
// uploaded. Before uploading it shows all three texts and where they came
// from, and stops when one is the same as the previous version's (as 0.2.3
// shipped with 0.2.2's notes); --allow-same-notes lets that through after a
// question (--yes alone does not). The catalog keeps every served version's
// notes in "changelog", filled from those files (see tools/notes.mjs).
//
//   node tools/release.mjs repair-previous
//       Give every "previous" build back the components it had while it was
//       current (from luma-releases' history of catalog.json), and ship the
//       catalog (serial +1). Releases with --components before this fix gave
//       the build they replaced the new list, so rolling back failed.
//
// Every step stops on the first problem, and the parts that reach customers
// wait for a "y": uploading, then merging. In between it signs the catalog,
// which asks for the signing key passphrase in this terminal.
//
// Steps: update ../luma-releases from GitHub, check the packages and record
// them in catalog.json (serial +1), upload them (plug-ins: R2; the manager:
// a GitHub Release, or reuse one whose files match), sign, open a pull
// request, merge, and check that the published catalog verifies.
//
// Options: --releases DIR (default ../luma-releases), --yes (no questions;
// only for scripts), --dry-run (stop after updating catalog.json locally).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { LANGS, loadNoteSources, resolveReleaseNotes, sameAsPrevious, tidyChangelog, formatReview } from './notes.mjs';

const require = createRequire(import.meta.url);
const { verifySignature, validateCatalog, readCatalogBundle } = require('../src/core/catalog.js');
const { isValid, compare } = require('../src/core/version.js');
const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));
// Managers older than this cannot send the license token R2 downloads need.
const R2_MIN_MANAGER = '0.2.0';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, '..');
const RELEASES_REPO = '1999son-wq/luma-releases';
const MANAGER_REPO = '1999son-wq/luma-manager';
const RAW = `https://raw.githubusercontent.com/${RELEASES_REPO}/main`;
const node = process.execPath;
const npm = path.join(path.dirname(node), 'npm');
// Use the gh login for git, whatever credential helper is configured.
const GIT_AUTH = ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential'];

function args(list) {
  const out = { _: [] };
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item.startsWith('--')) { out._.push(item); continue; }
    const key = item.slice(2);
    if (['yes', 'dry-run', 'allow-same-notes'].includes(key)) out[key] = true;
    else { out[key] = list[i + 1]; i++; }
  }
  return out;
}

// Set once ../luma-releases is on a release branch; cleared after the push.
let pending = null;

function die(message) {
  console.error(`\n중단: ${message}`);
  if (pending) {
    // Nothing reached GitHub yet: put ../luma-releases back on main.
    spawnSync('git', ['checkout', '--quiet', '-f', 'main'], { cwd: pending.dir });
    spawnSync('git', ['branch', '--quiet', '-D', pending.branch], { cwd: pending.dir });
    console.error('luma-releases 의 catalog.json 변경은 되돌렸습니다. 다시 실행하면 됩니다.');
  }
  process.exit(1);
}

const step = (text) => console.log(`\n== ${text}`);
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function run(command, list, { cwd = repoRoot, inherit = false, allowFail = false, env } = {}) {
  const result = spawnSync(command, list, {
    cwd, encoding: 'utf8', stdio: inherit ? 'inherit' : 'pipe', env: env ? { ...process.env, ...env } : process.env,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) die(`${command} 실행 실패: ${result.error.message}`);
  if (result.status !== 0 && !allowFail) {
    die(`${command} ${list.slice(0, 3).join(' ')} 실패\n${(result.stderr || result.stdout || '').trim()}`);
  }
  return { ok: result.status === 0, out: (result.stdout || '').trim(), err: (result.stderr || '').trim() };
}

const gh = (list, options) => run('gh', list, options);
const git = (dir, list, options) => run('git', [...GIT_AUTH, ...list], { cwd: dir, ...options });

let assumeYes = false;
async function confirm(question) {
  if (assumeYes) return true;
  if (!process.stdin.isTTY) die('터미널에서 실행해야 합니다 (확인 질문에 답할 수 없음).');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
  rl.close();
  // In Korean input mode the y key types ㅛ (and "yes" types ㅛㄷㄴ).
  return ['y', 'yes', 'ㅛ', 'ㅛㄷㄴ'].includes(answer);
}

// The note files (tools/release-notes.json, plug-ins' packaging/release-notes.json).
let noteSources = null;
function sources(opts) {
  if (!noteSources) {
    try { noteSources = loadNoteSources(opts.base ? { base: path.resolve(opts.base) } : {}); } catch (error) { die(error.message); }
  }
  return noteSources;
}

// The version's notes in ko, en and ja: --notes-* first, each missing
// language from the note files. Stops before anything is uploaded when one
// is missing. Sets opts['notes-*'] (passed on to catalog.mjs).
function fillNotes(opts, key, version) {
  const cli = Object.fromEntries(LANGS.map((l) => [l, opts[`notes-${l}`]]));
  let resolved;
  try { resolved = resolveReleaseNotes({ id: key, version, cli, sources: sources(opts) }); } catch (error) { die(error.message); }
  const { notes, origin, missing } = resolved;
  if (missing.length === LANGS.length) die(`${key} ${version} 릴리스 노트가 없습니다. ${key === 'manager' ? 'tools/release-notes.json' : `tools/release-notes.json 이나 ${path.relative(repoRoot, sources(opts).files.plugin(key))}`} 에 적거나 --notes-ko/en/ja 로 넘겨 주세요.`);
  if (missing.length) die(`${key} ${version} 릴리스 노트에 ${missing.join(', ')} 가 없습니다. 새 버전은 ko, en, ja 가 모두 있어야 합니다.`);
  for (const l of LANGS) opts[`notes-${l}`] = notes[l];
  opts.notesOrigin = origin;
  return { notes, origin };
}

// Show the notes about to be published and stop on ones copied from the
// previous version, unless --allow-same-notes and a "y" (also with --yes).
async function reviewNotes(opts, { key, title, version, platforms, entry }) {
  const notes = Object.fromEntries(LANGS.map((l) => [l, opts[`notes-${l}`]]));
  let check;
  try { check = sameAsPrevious({ entry, id: key, version, notes, sources: sources(opts) }); } catch (error) { die(error.message); }
  step(`${title} ${version} 배포 노트 확인`);
  console.log(formatReview({ title, version, platforms, notes, origin: opts.notesOrigin || {}, check }));
  if (check.same.length) {
    if (!opts['allow-same-notes']) die('이전 버전과 같은 노트입니다. 이 버전의 노트를 고치거나, 정말 같은 내용이면 --allow-same-notes 를 붙여 다시 실행하세요.');
    if (!(await confirmAlways('이전 버전과 같은 노트로 배포할까요? (영문 y)'))) die('노트를 확인하세요.');
  } else if (!(await confirm('이 노트로 배포할까요? (영문 y)'))) die('노트를 확인하세요.');
  return check;
}

// Like confirm, but --yes does not answer it.
async function confirmAlways(question) {
  const saved = assumeYes;
  assumeYes = false;
  try { return await confirm(question); } finally { assumeYes = saved; }
}

// After catalog.mjs: fill this entry's changelog for its served versions
// from the note files and keep releaseNotes on the headline version.
function syncChangelog(opts, key, entry) {
  let result;
  try { result = tidyChangelog(entry, { id: key, sources: sources(opts) }); } catch (error) { die(error.message); }
  if (result.added.length) console.log(`변경 내역 채움 (${key}): ${result.added.join(', ')}`);
  for (const d of result.differs) console.log(`참고: ${key} ${d.version} 카탈로그 노트가 ${d.where} 와 다릅니다 (카탈로그 것을 유지).`);
}

// release.mjs notes: the review alone, against the local luma-releases.
async function previewNotes(opts) {
  const key = opts.id || die('--id 가 필요합니다 (플러그인 id 또는 manager)');
  const version = opts.version || die('--version 이 필요합니다');
  if (!isValid(version)) die(`버전 형식이 잘못됐습니다: ${version}`);
  fillNotes(opts, key, version);
  const catalogFile = path.join(path.resolve(opts.releases || path.join(repoRoot, '..', 'luma-releases')), 'catalog.json');
  if (!fs.existsSync(catalogFile)) die(`${catalogFile} 이 없습니다 (--releases 로 지정).`);
  const catalog = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
  const entry = key === 'manager' ? catalog.manager : [...catalog.plugins, ...(catalog.apps || [])].find((p) => p.id === key);
  const title = key === 'manager' ? 'LUMA Manager' : (entry && typeof entry.name === 'string' ? entry.name : key);
  const notes = Object.fromEntries(LANGS.map((l) => [l, opts[`notes-${l}`]]));
  let check;
  try { check = sameAsPrevious({ entry, id: key, version, notes, sources: sources(opts) }); } catch (error) { die(error.message); }
  console.log(formatReview({ title, version, platforms: Object.keys(entry?.platforms || {}), notes, origin: opts.notesOrigin, check }));
  if (check.same.length && !opts['allow-same-notes']) die('이전 버전과 같은 노트입니다 (--allow-same-notes 로 허용).');
}

function notesArgs(opts) {
  return ['ko', 'en', 'ja'].flatMap((l) => (opts[`notes-${l}`] ? [`--notes-${l}`, opts[`notes-${l}`]] : []));
}

// ../luma-releases on a fresh branch from the published main.
function prepareReleases(opts, branch) {
  const dir = path.resolve(opts.releases || path.join(repoRoot, '..', 'luma-releases'));
  if (!fs.existsSync(path.join(dir, 'catalog.json'))) die(`${dir} 에 luma-releases 저장소가 없습니다 (--releases 로 지정).`);
  gh(['auth', 'status']);
  const dirty = git(dir, ['status', '--porcelain']).out;
  if (dirty) die(`${dir} 에 커밋하지 않은 변경이 있습니다:\n${dirty}\n지난 실행이 중간에 멈춘 것이면 다음으로 되돌리세요: git -C "${dir}" checkout -f main`);
  step('luma-releases 최신 상태로 맞추기');
  git(dir, ['fetch', '--quiet', 'origin', 'main']);
  git(dir, ['checkout', '--quiet', '-B', branch, 'origin/main']);
  pending = { dir, branch };
  return dir;
}

function catalogTool(list) {
  // sign asks for the passphrase in this terminal; the others are quiet.
  if (list[0] === 'sign') { run(node, [path.join(here, 'catalog.mjs'), ...list], { inherit: true }); return; }
  const { out } = run(node, [path.join(here, 'catalog.mjs'), ...list]);
  for (const line of out.split('\n')) if (line && !line.startsWith('Next:')) console.log(line);
}

// Create the Release, or reuse an existing one whose files are the same.
async function publishRelease({ tag, title, notes, files }) {
  const existing = gh(['api', `repos/${RELEASES_REPO}/releases/tags/${tag}`], { allowFail: true });
  const local = Object.fromEntries(files.map((f) => [path.basename(f), sha256(f)]));
  if (existing.ok) {
    const assets = Object.fromEntries(JSON.parse(existing.out).assets.map((a) => [a.name, (a.digest || '').replace(/^sha256:/, '')]));
    const same = Object.entries(local).every(([name, hash]) => assets[name] === hash);
    if (!same) die(`Release ${tag} 가 이미 있고 파일이 다릅니다. 버전을 올리거나 GitHub에서 그 Release를 지운 뒤 다시 실행하세요.`);
    console.log(`Release ${tag} 가 이미 있고 파일이 같아서 그대로 씁니다.`);
    return;
  }
  console.log(`\n올릴 파일 (${tag}):`);
  for (const f of files) console.log(`  ${path.basename(f)}  ${fs.statSync(f).size} bytes  sha256 ${local[path.basename(f)]}`);
  if (!(await confirm('GitHub Release를 만들고 위 파일을 공개로 올릴까요? (영문 y)'))) die('업로드를 취소했습니다.');
  step(`Release ${tag} 올리기`);
  gh(['release', 'create', tag, '-R', RELEASES_REPO, '--title', title, '--notes', notes, ...files], { inherit: true });
  const uploaded = JSON.parse(gh(['api', `repos/${RELEASES_REPO}/releases/tags/${tag}`]).out).assets;
  for (const [name, hash] of Object.entries(local)) {
    const asset = uploaded.find((a) => a.name === name);
    if (!asset || (asset.digest && asset.digest !== `sha256:${hash}`)) die(`올라간 ${name} 의 해시가 로컬 파일과 다릅니다.`);
  }
  console.log('업로드한 파일의 해시가 모두 일치합니다.');
}

// main's file straight from the GitHub API, without the CDN in front of
// raw.githubusercontent.com (which can serve the old file for ~5 minutes).
function publishedFile(name) {
  const result = spawnSync('gh', ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${RELEASES_REPO}/contents/${name}?ref=main`], { maxBuffer: 16 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(String(result.stderr));
  return result.stdout;
}

// Sign, open a PR, merge on "y", then wait until the published catalog verifies.
async function signAndShip({ dir, branch, title, body }) {
  const catalogFile = path.join(dir, 'catalog.json');
  const serial = JSON.parse(fs.readFileSync(catalogFile, 'utf8')).serial;
  step(`카탈로그 서명 (serial ${serial})`);
  catalogTool(['sign', '--catalog', catalogFile]);
  catalogTool(['verify', '--catalog', catalogFile]);

  step('PR 만들기');
  // catalog.bundle.json for 0.2.3+, the two files for 0.2.2 and older.
  git(dir, ['add', 'catalog.json', 'catalog.json.sig', 'catalog.bundle.json']);
  git(dir, ['commit', '--quiet', '-m', title]);
  git(dir, ['push', '--quiet', '-u', 'origin', branch]);
  pending = null;
  const pr = gh(['pr', 'create', '-R', RELEASES_REPO, '--base', 'main', '--head', branch, '--title', title, '--body', body], { cwd: dir }).out.split('\n').find((l) => l.includes('/pull/'));
  console.log(pr);
  if (!(await confirm('merge 해서 고객에게 배포할까요? (영문 y)'))) {
    console.log(`\nmerge 하지 않았습니다. 나중에 ${pr} 에서 merge 하면 배포됩니다.`);
    git(dir, ['checkout', '--quiet', 'main'], { allowFail: true });
    return;
  }
  step('merge');
  gh(['pr', 'merge', '-R', RELEASES_REPO, pr, '--squash'], { cwd: dir, inherit: true });
  gh(['api', '-X', 'DELETE', `repos/${RELEASES_REPO}/git/refs/heads/${branch}`], { allowFail: true });

  step('배포된 카탈로그 확인');
  for (let attempt = 1; attempt <= 20; attempt++) {
    try {
      const bytes = publishedFile('catalog.json');
      const signature = publishedFile('catalog.json.sig').toString('utf8');
      const live = JSON.parse(bytes.toString('utf8'));
      const bundle = readCatalogBundle(publishedFile('catalog.bundle.json'));
      const bundleOk = Buffer.compare(bundle.bytes, bytes) === 0 && verifySignature(bundle.bytes, bundle.signature);
      if (live.serial === serial && verifySignature(bytes, signature) && bundleOk) {
        validateCatalog(live);
        console.log(`배포 완료: serial ${serial}, 서명 확인됨. 고객 매니저에는 5~10분 안에 보입니다 (GitHub 캐시).`);
        git(dir, ['checkout', '--quiet', 'main'], { allowFail: true });
        git(dir, ['pull', '--quiet', '--ff-only', 'origin', 'main'], { allowFail: true });
        git(dir, ['branch', '--quiet', '-D', branch], { allowFail: true });
        return;
      }
    } catch { /* not there yet */ }
    await new Promise((resolve) => setTimeout(resolve, 6000));
  }
  die(`merge 는 됐지만 2분 안에 GitHub 에서 serial ${serial} 을 확인하지 못했습니다. ${RAW}/catalog.json 을 확인하세요.`);
}

async function releasePlugin(opts) {
  const id = opts.id || die('--id 가 필요합니다 (예: luma-cel-smear)');
  const version = opts.version || die('--version 이 필요합니다');
  if (!isValid(version)) die(`버전 형식이 잘못됐습니다: ${version}`);
  const packages = { mac: opts.mac, win: opts.win };
  if (!packages.mac && !packages.win) die('--mac 또는 --win 패키지 ZIP 을 주세요.');
  for (const file of Object.values(packages).filter(Boolean)) if (!fs.existsSync(file)) die(`파일이 없습니다: ${file}`);
  fillNotes(opts, id, version);
  const mismatched = Object.values(packages).filter((f) => f && !path.basename(f).includes(version));
  if (mismatched.length && !(await confirm(`파일 이름에 ${version} 이 없습니다 (${mismatched.map((f) => path.basename(f)).join(', ')}). 이 파일이 맞나요?`))) die('파일을 확인하세요.');

  const tag = `${id}-v${version}`;
  const branch = `release/${tag}`;
  const dir = prepareReleases(opts, branch);
  const catalogFile = path.join(dir, 'catalog.json');
  const catalog = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
  const entry = [...catalog.plugins, ...(catalog.apps || [])].find((p) => p.id === id);
  if (!entry) die(`${id} 가 카탈로그에 없습니다. 새 플러그인은 처음 한 번 catalog.mjs add --template 으로 항목을 만드세요.`);
  const name = typeof entry.name === 'string' ? entry.name : id;
  await reviewNotes(opts, { key: id, title: name, version, platforms: Object.keys(packages).filter((p) => packages[p]), entry });
  const sameFlag = opts['allow-same-notes'] ? ['--allow-same-notes'] : [];
  if (opts['min-manager'] !== undefined && !isValid(opts['min-manager'])) die(`--min-manager 버전 형식이 잘못됐습니다: ${opts['min-manager']}`);
  // What each platform's current build installs: once it moves into "previous"
  // it must keep that list, not the new release's (see restorePrevious).
  const replaced = Object.fromEntries(Object.entries(entry.platforms || {}).map(([platform, build]) => [platform, { version: build.version, components: build.components && structuredClone(build.components) }]));
  if (opts.components) {
    // The released platforms get the new component list before their packages are checked against it.
    // The file holds one list for every platform, or {"mac": [...], "win": [...]} when they differ.
    let components;
    try { components = JSON.parse(fs.readFileSync(opts.components, 'utf8')); } catch (error) { die(`--components 를 읽을 수 없습니다: ${error.message}`); }
    const validList = (list) => Array.isArray(list) && list.length && list.every((c) => c && typeof c.type === 'string' && typeof c.source === 'string');
    const perPlatform = !Array.isArray(components) && components && typeof components === 'object';
    if (perPlatform ? Object.keys(components).some((p) => !['mac', 'win'].includes(p) || !validList(components[p])) : !validList(components)) {
      die('--components 는 {"type", "source", ...} 항목의 JSON 배열, 또는 {"mac": [...], "win": [...]} 이어야 합니다.');
    }
    for (const platform of Object.keys(packages).filter((p) => packages[p])) {
      const list = perPlatform ? components[platform] : components;
      if (!list) die(`--components 에 ${platform} 목록이 없습니다.`);
      entry.platforms = entry.platforms || {};
      entry.platforms[platform] = Object.assign({}, entry.platforms[platform], { components: list });
      console.log(`구성 요소 변경 (${platform}): ${list.map((c) => `${c.type} ${c.source}${c.signed ? ' (서명)' : ''}`).join(', ')}`);
    }
    fs.writeFileSync(catalogFile, `${JSON.stringify(catalog, null, 2)}\n`);
  }

  const server = pkg.lumaManager.licenseUrl || die('package.json 에 lumaManager.licenseUrl 이 없습니다.');
  // Without --requires the plug-in keeps the level it has on the server.
  const requires = opts.requires === 'none' ? 'free' : opts.requires;
  if (requires !== undefined && !['free', 'license', 'pro'].includes(requires)) die('--requires 는 free, license, pro 중 하나입니다.');
  step(`${name} ${version} 패키지 확인과 카탈로그 기록`);
  const files = [];
  const before = catalog.serial || 0;
  const r2Url = (file) => `${server.replace(/\/$/, '')}/v1/packages/${id}/${encodeURIComponent(path.basename(file))}`;
  for (const [platform, file] of Object.entries(packages)) {
    if (!file) continue;
    const absolute = path.resolve(file);
    catalogTool(['add', '--catalog', catalogFile, '--plugin', id, '--platform', platform, '--version', version, '--zip', absolute, '--url', r2Url(absolute), ...notesArgs(opts), ...sameFlag]);
    files.push({ platform, absolute });
  }
  // One release raises the serial once, however many platforms it carries.
  const updated = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
  updated.serial = before + 1;
  const updatedEntry = [...updated.plugins, ...(updated.apps || [])].find((p) => p.id === id);
  restorePrevious(updatedEntry, replaced);
  syncChangelog(opts, id, updatedEntry);
  if (opts['min-manager'] && (!updatedEntry.minManagerVersion || compare(updatedEntry.minManagerVersion, opts['min-manager']) < 0)) {
    updatedEntry.minManagerVersion = opts['min-manager'];
  }
  if (!updatedEntry.minManagerVersion || compare(updatedEntry.minManagerVersion, R2_MIN_MANAGER) < 0) updatedEntry.minManagerVersion = R2_MIN_MANAGER;
  fs.writeFileSync(catalogFile, `${JSON.stringify(updated, null, 2)}\n`);
  if (opts['dry-run']) { pending = null; console.log(`\n--dry-run: ${catalogFile} 만 바꿨습니다 (serial ${updated.serial}). 되돌리려면: git -C "${dir}" checkout -f main`); return; }

  console.log('\n올릴 파일 (Cloudflare R2, 라이선스 등록한 컴퓨터만 받음):');
  for (const f of files) console.log(`  ${path.basename(f.absolute)}  ${fs.statSync(f.absolute).size} bytes  sha256 ${sha256(f.absolute)}`);
  if (!(await confirm('R2 에 올리고 라이선스 서버에 등록할까요? (영문 y)'))) die('업로드를 취소했습니다.');
  const { putPackage } = await import('../license-server/tools/admin.mjs');
  for (const f of files) {
    step(`R2 업로드: ${path.basename(f.absolute)}`);
    try {
      await putPackage({ server, pluginId: id, platform: f.platform, version, zip: f.absolute, requires });
    } catch (error) { die(error.message); }
  }
  await signAndShip({
    dir, branch,
    title: `Catalog serial ${updated.serial}: ${name} ${version}`,
    body: `${name} ${version} (${Object.keys(packages).filter((p) => packages[p]).join(' + ')}), Cloudflare R2. Published with tools/release.mjs.`,
  });
}

// The installers GitHub Actions built for this version, or a local Mac build.
async function managerInstallers(version, work) {
  step(`GitHub Actions 에서 ${version} 빌드 찾기`);
  const runs = JSON.parse(gh(['run', 'list', '-R', MANAGER_REPO, '--workflow', 'build.yml', '--branch', 'main', '--limit', '30', '--json', 'databaseId,headSha,status,conclusion']).out);
  let found = null;
  for (const item of runs) {
    const content = gh(['api', `repos/${MANAGER_REPO}/contents/package.json?ref=${item.headSha}`, '--jq', '.content'], { allowFail: true });
    if (!content.ok) continue;
    if (JSON.parse(Buffer.from(content.out, 'base64').toString('utf8')).version === version) { found = item; break; }
  }
  if (!found) die(`main 에 버전 ${version} 빌드가 없습니다. package.json 버전을 올린 PR 을 먼저 merge 하세요.`);
  if (found.status !== 'completed') die(`빌드가 아직 끝나지 않았습니다: https://github.com/${MANAGER_REPO}/actions/runs/${found.databaseId}`);
  console.log(`빌드 ${found.databaseId} (커밋 ${found.headSha.slice(0, 7)})`);

  console.log('설치 파일 내려받는 중 (약 540MB, 1~2분)...');
  const download = (name, dest) => gh(['run', 'download', String(found.databaseId), '-R', MANAGER_REPO, '-n', name, '-D', dest], { allowFail: true }).ok;
  const winDir = path.join(work, 'win');
  if (!download('luma-manager-windows-latest', winDir)) die('Windows 설치 파일이 빌드 결과에 없습니다. Actions 에서 Windows 작업을 다시 실행하세요.');
  const exe = path.join(winDir, `LUMA-Manager-Setup-${version}.exe`);
  if (!fs.existsSync(exe)) die(`${path.basename(exe)} 가 없습니다.`);

  const macDir = path.join(work, 'mac');
  let dmg = path.join(macDir, `LUMA-Manager-${version}-mac.dmg`);
  let zip = path.join(macDir, `LUMA-Manager-${version}-mac.zip`);
  if (!download('luma-manager-macos-latest', macDir) || !fs.existsSync(zip) || !fs.existsSync(dmg)) {
    console.log('GitHub 에 Mac 빌드가 없습니다 (Mac 서버를 못 받으면 생깁니다).');
    if (!(await confirm('이 Mac 에서 직접 빌드할까요? (5분 정도)'))) die('Mac 설치 파일이 없어 중단합니다.');
    ({ dmg, zip } = buildMacLocally(found.headSha, version, path.join(work, 'build')));
  }
  checkMacApp(zip, version, work);
  return { dmg, zip, exe };
}

function buildMacLocally(sha, version, dir) {
  if (process.platform !== 'darwin') die('Mac 빌드는 macOS 에서만 됩니다.');
  step(`Mac 빌드 (${sha.slice(0, 7)})`);
  git(path.dirname(dir), ['clone', '--quiet', `https://github.com/${MANAGER_REPO}.git`, dir]);
  git(dir, ['checkout', '--quiet', sha]);
  // CSC_LINK must be unset, not empty: electron-builder resolves an empty CSC_LINK to the
  // working folder and stops with "<folder> not a file". spawnSync drops undefined values.
  const env = { PATH: `${path.dirname(node)}:${process.env.PATH}`, CSC_IDENTITY_AUTO_DISCOVERY: 'false', CSC_LINK: undefined, CSC_KEY_PASSWORD: undefined };
  run(npm, ['ci', '--no-audit', '--no-fund'], { cwd: dir, env });
  // Unsigned release: ad-hoc signature, as in the GitHub workflow.
  run(npm, ['run', 'dist:mac', '--', '-c.mac.identity=-', '-c.mac.hardenedRuntime=false'], { cwd: dir, env, inherit: true });
  return { dmg: path.join(dir, 'dist', `LUMA-Manager-${version}-mac.dmg`), zip: path.join(dir, 'dist', `LUMA-Manager-${version}-mac.zip`) };
}

// The zip that self-update installs must hold a valid app of this version.
function checkMacApp(zip, version, work) {
  if (process.platform !== 'darwin') { console.log('(macOS 가 아니라 Mac 앱 서명 확인은 건너뜁니다)'); return; }
  console.log('Mac 앱 버전과 서명 검사 중 (1분 정도)...');
  const out = path.join(work, 'check');
  fs.mkdirSync(out, { recursive: true });
  run('/usr/bin/ditto', ['-x', '-k', zip, out]);
  const app = path.join(out, 'LUMA Manager.app');
  const found = run('/usr/libexec/PlistBuddy', ['-c', 'Print CFBundleShortVersionString', path.join(app, 'Contents', 'Info.plist')]).out;
  if (found !== version) die(`Mac 앱 버전이 ${found} 입니다 (기대: ${version}).`);
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  console.log(`Mac 앱 확인: 버전 ${found}, 서명 정상, ${run('/usr/bin/lipo', ['-archs', path.join(app, 'Contents', 'MacOS', 'LUMA Manager')]).out}`);
}

async function releaseManager(opts) {
  const version = opts.version || die('--version 이 필요합니다');
  if (!isValid(version)) die(`버전 형식이 잘못됐습니다: ${version}`);
  fillNotes(opts, 'manager', version);
  const tag = `manager-v${version}`;
  const branch = `release/${tag}`;
  const dir = prepareReleases(opts, branch);
  const current = JSON.parse(fs.readFileSync(path.join(dir, 'catalog.json'), 'utf8')).manager;
  await reviewNotes(opts, { key: 'manager', title: 'LUMA Manager', version, platforms: ['mac', 'win'], entry: current });
  const sameFlag = opts['allow-same-notes'] ? ['--allow-same-notes'] : [];
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'luma-release-'));
  try {
    const { dmg, zip, exe } = await managerInstallers(version, work);
    step('카탈로그에 매니저 기록');
    const catalogFile = path.join(dir, 'catalog.json');
    const before = JSON.parse(fs.readFileSync(catalogFile, 'utf8')).serial || 0;
    const base = `https://github.com/${RELEASES_REPO}/releases/download/${tag}/`;
    catalogTool(['manager', '--catalog', catalogFile, '--platform', 'mac', '--version', version, '--file', zip, '--url', base + path.basename(zip), ...notesArgs(opts), ...sameFlag]);
    catalogTool(['manager', '--catalog', catalogFile, '--platform', 'win', '--version', version, '--file', exe, '--url', base + path.basename(exe), ...notesArgs(opts), ...sameFlag]);
    const updated = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
    updated.serial = before + 1;
    // The manual download link goes to this release, not "latest" (which can be a plug-in).
    updated.manager.downloadUrl = `https://github.com/${RELEASES_REPO}/releases/tag/${tag}`;
    syncChangelog(opts, 'manager', updated.manager);
    fs.writeFileSync(catalogFile, `${JSON.stringify(updated, null, 2)}\n`);
    if (opts['dry-run']) { pending = null; console.log(`\n--dry-run: ${catalogFile} 만 바꿨습니다 (serial ${updated.serial}). 되돌리려면: git -C "${dir}" checkout -f main`); return; }

    const lines = ['ko', 'en'].map((l) => opts[`notes-${l}`]).filter(Boolean).map((t) => `- ${t}`);
    const notes = [`LUMA Manager ${version}`, '', ...lines, '', `macOS: ${path.basename(dmg)} / Windows: ${path.basename(exe)}`,
      `설치 안내: https://github.com/${RELEASES_REPO}/blob/main/INSTALL.md`].join('\n');
    await publishRelease({ tag, title: `LUMA Manager ${version}`, notes, files: [dmg, zip, exe] });
    await signAndShip({
      dir, branch,
      title: `Catalog serial ${updated.serial}: LUMA Manager ${version}`,
      body: `Points manager self-update to ${version} (Release ${tag}). Published with tools/release.mjs.`,
    });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// catalog.mjs add moves the build it replaces into "previous" as it is in
// catalog.json, which by then already carries the new --components list.
// Put back the list that build really installs.
function restorePrevious(entry, replaced) {
  for (const [platform, old] of Object.entries(replaced)) {
    const moved = entry.platforms && entry.platforms[platform] && (entry.platforms[platform].previous || [])[0];
    if (!moved || moved.version !== old.version) continue;
    if (old.components) moved.components = old.components;
    else delete moved.components;
  }
}

// Each previous build gets back the components it had while it was current,
// as luma-releases' history of catalog.json records them.
async function repairPrevious(opts) {
  const branch = `release/repair-previous-${Date.now()}`;
  const dir = prepareReleases(opts, branch);
  const catalogFile = path.join(dir, 'catalog.json');
  const catalog = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
  step('catalog.json 기록에서 버전별 구성 요소 찾기');
  const known = new Map();
  const commits = git(dir, ['log', '--reverse', '--format=%H', 'origin/main', '--', 'catalog.json']).out.split('\n').filter(Boolean);
  for (const commit of commits) {
    let old;
    try { old = JSON.parse(git(dir, ['show', `${commit}:catalog.json`], { allowFail: true }).out); } catch { continue; }
    for (const item of [...(old.plugins || []), ...(old.apps || [])]) {
      for (const [platform, build] of Object.entries(item.platforms || {})) {
        if (build && build.version) known.set(`${item.id}|${platform}|${build.version}`, build.components);
      }
    }
  }
  const fixes = [];
  for (const item of [...catalog.plugins, ...(catalog.apps || [])]) {
    for (const [platform, build] of Object.entries(item.platforms || {})) {
      for (const old of build.previous || []) {
        const key = `${item.id}|${platform}|${old.version}`;
        if (!known.has(key)) continue;
        const wanted = known.get(key);
        if (JSON.stringify(old.components) === JSON.stringify(wanted)) continue;
        fixes.push(`  ${item.id} ${platform} ${old.version}: ${(old.components || []).map((c) => c.type).join(', ') || '(없음)'} -> ${(wanted || []).map((c) => c.type).join(', ') || '(없음)'}`);
        if (wanted) old.components = wanted;
        else delete old.components;
      }
    }
  }
  if (!fixes.length) { pending = null; git(dir, ['checkout', '--quiet', 'main'], { allowFail: true }); git(dir, ['branch', '--quiet', '-D', branch], { allowFail: true }); console.log('이전 버전의 구성 요소가 모두 맞습니다. 할 일이 없습니다.'); return; }
  console.log('\n바로잡을 이전 버전:');
  for (const line of fixes) console.log(line);
  catalog.serial = (catalog.serial || 0) + 1;
  validateCatalog(catalog);
  fs.writeFileSync(catalogFile, `${JSON.stringify(catalog, null, 2)}\n`);
  if (opts['dry-run']) { pending = null; console.log(`\n--dry-run: ${catalogFile} 만 바꿨습니다 (serial ${catalog.serial}). 되돌리려면: git -C "${dir}" checkout -f main`); return; }
  if (!(await confirm(`위 ${fixes.length}개를 바로잡은 카탈로그(serial ${catalog.serial})를 서명해서 올릴까요? (영문 y)`))) die('취소했습니다.');
  await signAndShip({
    dir, branch,
    title: `Catalog serial ${catalog.serial}: previous builds keep their own components`,
    body: `Restores the components of ${fixes.length} previous build(s) from the catalog's history, so rolling back installs what that version contains. Published with tools/release.mjs repair-previous.`,
  });
}

// Plug-ins still downloaded from GitHub Releases move to R2.
async function moveToR2(opts) {
  const server = pkg.lumaManager.licenseUrl || die('package.json 에 lumaManager.licenseUrl 이 없습니다.');
  const requires = opts.requires === 'none' ? 'free' : (opts.requires || 'license');
  if (!['free', 'license', 'pro'].includes(requires)) die('--requires 는 free, license, pro 중 하나입니다.');
  const branch = `release/move-to-r2-${Date.now()}`;
  const dir = prepareReleases(opts, branch);
  const catalogFile = path.join(dir, 'catalog.json');
  const catalog = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
  const live = catalog.manager && catalog.manager.latestVersion;
  if (!live || compare(live, R2_MIN_MANAGER) < 0) {
    if (!(await confirm(`배포된 매니저가 ${live || "(없음)"} 입니다. ${R2_MIN_MANAGER} 이전 매니저는 R2 플러그인을 받지 못하고 "매니저 업데이트"만 보입니다. 계속할까요?`))) die('매니저 0.2.0 을 먼저 배포하세요.');
  }
  const github = `https://github.com/${RELEASES_REPO}/releases/download/`;
  const moves = [];
  for (const entry of [...catalog.plugins, ...(catalog.apps || [])]) {
    for (const [platform, build] of Object.entries(entry.platforms || {})) {
      if (build.url && build.url.startsWith(github)) moves.push({ entry, platform, build });
    }
  }
  if (!moves.length) { pending = null; git(dir, ['checkout', '--quiet', 'main'], { allowFail: true }); console.log('GitHub 에서 받는 플러그인이 없습니다. 할 일이 없습니다.'); return; }
  console.log('\nR2 로 옮길 패키지:');
  for (const m of moves) console.log(`  ${m.entry.id} ${m.platform} ${m.build.version || ''}  ${(m.build.size / 1e6).toFixed(1)} MB`);
  if (!(await confirm(`${moves.length}개를 GitHub 에서 받아 R2 에 올리고 카탈로그를 바꿀까요? (영문 y)`))) die('취소했습니다.');

  const { putPackage } = await import('../license-server/tools/admin.mjs');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'luma-r2-'));
  try {
    for (const m of moves) {
      const name = decodeURIComponent(m.build.url.split('/').pop());
      step(`${m.entry.id} ${m.platform}: ${name}`);
      const response = await fetch(m.build.url, { redirect: 'follow' });
      if (!response.ok) die(`${m.build.url} 받기 실패 (HTTP ${response.status})`);
      const file = path.join(work, name);
      fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
      if (sha256(file) !== m.build.sha256) die(`${name} 의 sha256 이 카탈로그와 다릅니다.`);
      try {
        const put = await putPackage({ server, pluginId: m.entry.id, platform: m.platform, version: m.build.version || '', zip: file, requires });
        m.build.url = put.url;
      } catch (error) { die(error.message); }
      fs.rmSync(file, { force: true });
      if (!m.entry.minManagerVersion || compare(m.entry.minManagerVersion, R2_MIN_MANAGER) < 0) m.entry.minManagerVersion = R2_MIN_MANAGER;
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  catalog.serial = (catalog.serial || 0) + 1;
  fs.writeFileSync(catalogFile, `${JSON.stringify(catalog, null, 2)}\n`);
  validateCatalog(catalog);
  await signAndShip({
    dir, branch,
    title: `Catalog serial ${catalog.serial}: plug-ins served from the license server`,
    body: `${moves.length} packages moved from GitHub Releases to Cloudflare R2 (requires ${requires}). Published with tools/release.mjs move-to-r2.`,
  });
  console.log('\n확인 후 GitHub Releases 의 예전 플러그인 ZIP 은 지워도 됩니다 (지우기 전까지는 누구나 받을 수 있음).');
}

const opts = args(process.argv.slice(2));
assumeYes = opts.yes === true;
const commands = { plugin: releasePlugin, manager: releaseManager, notes: previewNotes, 'move-to-r2': moveToR2, 'repair-previous': repairPrevious };
const command = commands[opts._[0]];
if (!command) die('사용법: node tools/release.mjs plugin|manager|notes|move-to-r2|repair-previous [옵션]  (파일 맨 위 설명 참고)');
await command(opts);
