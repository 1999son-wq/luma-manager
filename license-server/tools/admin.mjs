#!/usr/bin/env node
// License server admin, run on the developer's Mac from license-server/.
// Reads the admin token from ~/.luma-manager/license-admin-token (written by
// setup-secrets.mjs) and never prints it.
//
//   node tools/admin.mjs stats                       counts: licenses, devices, downloads
//   node tools/admin.mjs license <KEY>               one license, its email and devices
//   node tools/admin.mjs find <EMAIL>                licenses bought or registered with an email
//   node tools/admin.mjs reissue <KEY>               lost key: new key, the old one stops working
//   node tools/admin.mjs revoke <KEY>                turn a key off (refund, abuse)
//   node tools/admin.mjs release <KEY> <ACTIVATION>  free one computer slot
//   node tools/admin.mjs requires <PLUGIN> <free|license|pro>
//                                                    who may download a plug-in
//   node tools/admin.mjs put <PLUGIN> <mac|win> <VERSION> <ZIP> [--requires license]
//                                                    upload a package to R2 and register it
//
// Options: --server URL (default: lumaManager.licenseUrl in ../package.json).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..');
export const BUCKET = 'luma-packages';

export function defaultServer() {
  const pkg = JSON.parse(fs.readFileSync(path.join(serverDir, '..', 'package.json'), 'utf8'));
  return pkg.lumaManager.licenseUrl;
}

function adminToken() {
  const file = path.join(os.homedir(), '.luma-manager', 'license-admin-token');
  try { return fs.readFileSync(file, 'utf8').trim(); } catch {
    throw new Error(`${file} 이 없습니다. 이 Mac에서 setup-secrets.mjs 를 실행한 적이 있어야 합니다.`);
  }
}

export async function call(server, method, route, body) {
  const response = await fetch(new URL(route, server), {
    method,
    headers: { Authorization: `Bearer ${adminToken()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await response.json(); } catch { /* not JSON */ }
  if (!response.ok) {
    const e = (json && json.error) || {};
    throw new Error(`${route}: ${response.status} ${e.code || ''} ${e.message || ''}`.trim());
  }
  return json;
}

// The npx that sits next to this node (the Mac's node is not on PATH).
function wrangler(list) {
  const npx = path.join(path.dirname(process.execPath), 'npx');
  const result = spawnSync(fs.existsSync(npx) ? npx : 'npx', ['wrangler', ...list], {
    cwd: serverDir, stdio: 'inherit', env: { ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH}` },
  });
  if (result.status !== 0) throw new Error(`wrangler ${list.slice(0, 3).join(' ')} 실패`);
}

// Upload one plug-in ZIP to R2 and register it. Returns the catalog fields.
export async function putPackage({ server = defaultServer(), pluginId, platform, version, zip, requires = 'license' }) {
  const file = path.basename(zip);
  const objectKey = `${pluginId}/${file}`;
  const bytes = fs.readFileSync(zip);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  wrangler(['r2', 'object', 'put', `${BUCKET}/${objectKey}`, '--file', zip, '--content-type', 'application/zip', '--remote']);
  await call(server, 'POST', '/v1/admin/packages', { objectKey, pluginId, version, platform, sha256, size: bytes.length, requires });
  return { objectKey, url: `${server.replace(/\/$/, '')}/v1/packages/${objectKey.split('/').map(encodeURIComponent).join('/')}`, sha256, size: bytes.length };
}

async function confirm(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
  rl.close();
  return ['y', 'yes', 'ㅛ', 'ㅛㄷㄴ'].includes(answer);
}

async function main(argv) {
  const list = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) { opts[argv[i].slice(2)] = argv[i + 1]; i++; } else list.push(argv[i]);
  }
  const server = opts.server || defaultServer();
  const [command, a, b, c, d] = list;
  const show = (value) => console.log(JSON.stringify(value, null, 2));
  switch (command) {
    case 'stats': return show(await call(server, 'GET', '/v1/admin/stats'));
    case 'license': return show(await call(server, 'POST', '/v1/admin/license', { key: a }));
    case 'find': return show(await call(server, 'POST', '/v1/admin/find', { email: a }));
    case 'reissue': {
      show(await call(server, 'POST', '/v1/admin/license', { key: a }));
      if (!(await confirm('이 키를 끄고 새 키를 만들까요? (영문 y)'))) return console.log('취소했습니다.');
      const result = await call(server, 'POST', '/v1/admin/reissue', { key: a });
      console.log(`\n새 키: ${result.key}\n이 키를 고객에게 보내세요. 이전 키와 등록된 컴퓨터는 해제되었습니다.`);
      return;
    }
    case 'revoke': {
      if (!(await confirm(`${a} 를 사용 중지할까요? 되돌릴 수 없습니다. (영문 y)`))) return console.log('취소했습니다.');
      return show(await call(server, 'POST', '/v1/admin/revoke', { key: a }));
    }
    case 'release': return show(await call(server, 'POST', '/v1/admin/release', { key: a, activationId: b }));
    case 'requires': return show(await call(server, 'POST', '/v1/admin/requires', { pluginId: a, requires: b }));
    case 'put': {
      if (!a || !['mac', 'win'].includes(b) || !c || !d) throw new Error('사용법: put <PLUGIN> <mac|win> <VERSION> <ZIP>');
      return show(await putPackage({ server, pluginId: a, platform: b, version: c, zip: d, requires: opts.requires || 'license' }));
    }
    default:
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 17).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => { console.error(`중단: ${error.message}`); process.exit(1); });
}
