#!/usr/bin/env node
// Runs the license server on this computer for development, with SQLite
// (node:sqlite) in place of D1 and throwaway secrets in license-server/.local/.
//
//   node license-server/tools/local-server.mjs [port]
//
// Then start the app against it:
//   LUMA_LICENSE_URL=http://127.0.0.1:8787 LUMA_LICENSE_PUBLIC_KEY=license-server/.local/token-public-key.pem npm start

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.removeAllListeners('warning');
const { DatabaseSync } = await import('node:sqlite');
const { handle } = await import('../src/worker.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, '..', '.local');
fs.mkdirSync(dir, { recursive: true });
const secretsFile = path.join(dir, 'secrets.json');
if (!fs.existsSync(secretsFile)) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(secretsFile, JSON.stringify({
    HASH_PEPPER: crypto.randomBytes(32).toString('base64'),
    DATA_KEY: crypto.randomBytes(32).toString('base64'),
    TOKEN_SIGNING_KEY: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    ADMIN_TOKEN: crypto.randomBytes(32).toString('base64url'),
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'token-public-key.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
}
const db = new DatabaseSync(path.join(dir, 'license.sqlite'));
db.exec(fs.readFileSync(path.join(here, '..', 'schema.sql'), 'utf8'));
const wrap = (sql, params = []) => ({
  bind: (...values) => wrap(sql, values),
  first: async () => db.prepare(sql).get(...params) ?? null,
  all: async () => ({ results: db.prepare(sql).all(...params) }),
  run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...params).changes) } }),
});
const secrets = JSON.parse(fs.readFileSync(secretsFile, 'utf8'));
const tokenPublic = crypto.createPublicKey(crypto.createPrivateKey({ key: Buffer.from(secrets.TOKEN_SIGNING_KEY, 'base64'), format: 'der', type: 'pkcs8' }))
  .export({ type: 'spki', format: 'der' }).toString('base64');
// R2 stand-in: files under .local/packages/<plugin>/<file>.
const packagesDir = path.join(dir, 'packages');
const objectPath = (key) => path.join(packagesDir, ...key.split('/'));
const PACKAGES = {
  head: async (key) => (fs.existsSync(objectPath(key)) ? { size: fs.statSync(objectPath(key)).size } : null),
  get: async (key) => (fs.existsSync(objectPath(key)) ? { size: fs.statSync(objectPath(key)).size, body: fs.readFileSync(objectPath(key)) } : null),
};
const env = {
  ...secrets, TOKEN_PUBLIC_KEY: tokenPublic, DB: { prepare: (sql) => wrap(sql) }, PACKAGES,
  ALLOW_TEST_KEYS: process.env.ALLOW_TEST_KEYS ?? '1', PAYMENT_PROVIDER: 'none', TEST_KEYS_PER_HOUR: '50',
  SUPPORT_EMAIL: process.env.SUPPORT_EMAIL || 'support@example.com',
};

const port = Number(process.argv[2] || 8787);
http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const request = new Request(`http://127.0.0.1:${port}${req.url}`, { method: req.method, headers: { ...req.headers, 'CF-Connecting-IP': req.socket.remoteAddress }, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body });
  const response = await handle(request, env);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, '127.0.0.1', () => console.log(`license server: http://127.0.0.1:${port}  (public key: ${path.join(dir, 'token-public-key.pem')})`));
