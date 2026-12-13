#!/usr/bin/env node
// Creates the license server's secrets on this computer and hands each one
// straight to Cloudflare (wrangler secret put reads it from stdin). Nothing
// is printed. Run once, from license-server/, after `wrangler login`:
//
//   node tools/setup-secrets.mjs
//
// Writes:
//   token-public-key.pem   public half of the token key (goes into the app)
//   ~/.luma-manager/license-secrets-backup.enc
//                          every secret, AES-256-GCM under a passphrase you
//                          type (scrypt). Copy it to the USB stick with the
//                          catalog backup key. Without HASH_PEPPER no
//                          existing key can be looked up, so do not lose it.
//   ~/.luma-manager/license-admin-token   for GET /v1/admin/stats (mode 600)
//
// Restore after losing the Cloudflare project:
//   node tools/setup-secrets.mjs --restore ~/.../license-secrets-backup.enc

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..');
const secretsDir = path.join(os.homedir(), '.luma-manager');
const backupFile = path.join(secretsDir, 'license-secrets-backup.enc');
const adminFile = path.join(secretsDir, 'license-admin-token');

function die(message) {
  console.error(`\n중단: ${message}`);
  process.exit(1);
}

function askHidden(question) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (char) => {
      if (char === '\r' || char === '\n') {
        stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData);
        process.stdout.write('\n');
        resolve(value);
      } else if (char === '\u0003') {
        process.stdout.write('\n'); process.exit(1);
      } else if (char === '\u007f' || char === '\b') {
        value = value.slice(0, -1);
      } else {
        value += char;
      }
    };
    stdin.on('data', onData);
  });
}

function seal(passphrase, data) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return JSON.stringify({ v: 1, kdf: 'scrypt', N: 2 ** 17, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') });
}

function unseal(passphrase, text) {
  const box = JSON.parse(text);
  const key = crypto.scryptSync(passphrase, Buffer.from(box.salt, 'base64'), 32, { N: box.N, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(box.ct, 'base64')), decipher.final()]).toString('utf8'));
}

function putSecret(name, value) {
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const result = spawnSync(npx, ['wrangler', 'secret', 'put', name], { cwd: serverDir, input: value, stdio: ['pipe', 'ignore', 'pipe'], encoding: 'utf8' });
  if (result.status !== 0) die(`${name} 를 Cloudflare 에 넣지 못했습니다.\n${(result.stderr || '').trim()}`);
  console.log(`  ${name} 저장됨`);
}

function publicPemFrom(pkcs8Base64) {
  const key = crypto.createPrivateKey({ key: Buffer.from(pkcs8Base64, 'base64'), format: 'der', type: 'pkcs8' });
  return crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' });
}

async function main() {
  if (!process.stdin.isTTY) die('터미널에서 직접 실행하세요 (비밀번호 입력이 필요합니다).');
  fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  const restoreIndex = process.argv.indexOf('--restore');
  let secrets;
  if (restoreIndex !== -1) {
    const file = process.argv[restoreIndex + 1];
    if (!file || !fs.existsSync(file)) die('복구할 백업 파일 경로를 주세요.');
    const passphrase = await askHidden('백업 비밀번호: ');
    try { secrets = unseal(passphrase, fs.readFileSync(file, 'utf8')); } catch { die('비밀번호가 맞지 않거나 파일이 손상되었습니다.'); }
  } else {
    if (fs.existsSync(backupFile)) die(`${backupFile} 이 이미 있습니다. 비밀값을 새로 만들면 기존 라이선스 키를 모두 못 쓰게 됩니다. 복구하려면 --restore 를 쓰세요.`);
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    secrets = {
      HASH_PEPPER: crypto.randomBytes(32).toString('base64'),
      DATA_KEY: crypto.randomBytes(32).toString('base64'),
      TOKEN_SIGNING_KEY: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
      ADMIN_TOKEN: crypto.randomBytes(32).toString('base64url'),
      createdAt: new Date().toISOString(),
    };
    console.log('백업 파일을 잠글 비밀번호를 정하세요. 카탈로그 서명 키와 다른 비밀번호를 쓰세요. (비밀번호는 Claude 에게 보내지 마세요)');
    const first = await askHidden('비밀번호: ');
    if (first.length < 12) die('비밀번호는 12자 이상으로 해 주세요.');
    const second = await askHidden('한 번 더: ');
    if (first !== second) die('두 비밀번호가 다릅니다.');
    fs.writeFileSync(backupFile, seal(first, secrets), { mode: 0o600 });
    console.log(`백업 저장: ${backupFile}`);
  }

  console.log('Cloudflare 에 비밀값 넣는 중…');
  for (const name of ['HASH_PEPPER', 'DATA_KEY', 'TOKEN_SIGNING_KEY', 'ADMIN_TOKEN']) putSecret(name, secrets[name]);
  fs.writeFileSync(path.join(serverDir, 'token-public-key.pem'), publicPemFrom(secrets.TOKEN_SIGNING_KEY));
  fs.writeFileSync(adminFile, secrets.ADMIN_TOKEN, { mode: 0o600 });
  console.log('\n완료. token-public-key.pem 의 내용을 앱 src/core/trust.js 의 LICENSE_PUBLIC_KEYS 에 넣으세요 (공개키라 보여줘도 됩니다).');
  console.log('백업 파일(license-secrets-backup.enc)은 USB 에도 복사해 두세요.');
}

main();
