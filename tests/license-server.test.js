'use strict';
// The license server (license-server/src) against a real SQLite database
// through a minimal D1-compatible wrapper.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

process.removeAllListeners('warning'); // node:sqlite is experimental in Node 22
const { DatabaseSync } = require('node:sqlite');

const schema = fs.readFileSync(path.join(__dirname, '..', 'license-server', 'schema.sql'), 'utf8');

function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  const wrap = (sql, params = []) => ({
    bind: (...values) => wrap(sql, values),
    first: async () => db.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    run: async () => { const r = db.prepare(sql).run(...params); return { meta: { changes: Number(r.changes) } }; },
  });
  return { prepare: (sql) => wrap(sql), raw: db };
}

function secrets() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return {
    env: {
      HASH_PEPPER: crypto.randomBytes(32).toString('base64'),
      DATA_KEY: crypto.randomBytes(32).toString('base64'),
      TOKEN_SIGNING_KEY: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
      ADMIN_TOKEN: 'a'.repeat(40),
      ALLOW_TEST_KEYS: '1',
      PAYMENT_PROVIDER: 'none',
    },
    publicKey,
  };
}

async function server(extra = {}) {
  const { handle } = await import('../license-server/src/worker.js');
  const { env, publicKey } = secrets();
  const db = d1();
  Object.assign(env, { DB: db }, extra);
  const call = async (method, route, body, headers = {}) => {
    const response = await handle(new Request(`https://license.test${route}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.7', ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    }), env);
    return { status: response.status, body: await response.json() };
  };
  return { env, db, call, publicKey };
}

const device = (n, extra = {}) => ({ deviceId: `device-${n}-${'x'.repeat(24)}`, deviceName: `Studio Mac ${n}`, platform: 'mac', appVersion: '0.2.0', ...extra });

function verifyToken(token, publicKey) {
  const [body, signature] = token.split('.');
  const ok = crypto.verify(null, Buffer.from(body), publicKey, Buffer.from(signature, 'base64url'));
  return ok ? JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) : null;
}

test('test key: create, register two computers, refuse a third, free a slot', async () => {
  const { call, publicKey } = await server();
  assert.deepEqual((await call('GET', '/v1/config')).body, { testKeys: true, payments: false, maxDevices: 2 });

  const created = await call('POST', '/v1/licenses/test', {});
  assert.equal(created.status, 201);
  const { key } = created.body;
  assert.match(key, /^LUMA-[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);

  const first = await call('POST', '/v1/activate', { key, ...device(1) });
  assert.equal(first.status, 200);
  assert.equal(first.body.license.plan, 'test');
  assert.equal(first.body.license.keyHint, key.slice(-4));
  assert.equal(first.body.devices.length, 1);
  assert.equal(first.body.devices[0].current, true);
  const claims = verifyToken(first.body.token, publicKey);
  assert.equal(claims.plan, 'test');
  assert.ok(claims.exp > claims.iat);

  // The same computer again does not take a second slot; the key is
  // accepted in lower case without dashes.
  const again = await call('POST', '/v1/activate', { key: key.toLowerCase().replace(/-/g, ''), ...device(1) });
  assert.equal(again.body.devices.length, 1);

  assert.equal((await call('POST', '/v1/activate', { key, ...device(2, { platform: 'win' }) })).body.devices.length, 2);
  const third = await call('POST', '/v1/activate', { key, ...device(3) });
  assert.equal(third.status, 409);
  assert.equal(third.body.error.code, 'DEVICE_LIMIT');
  assert.deepEqual(third.body.error.devices.map((d) => d.name), ['Studio Mac 1', 'Studio Mac 2']);
  assert.ok(third.body.error.devices.every((d) => d.current === false));

  // Free computer 1 from computer 3 (the old one is gone), then register.
  const freed = await call('POST', '/v1/deactivate', { key, activationId: third.body.error.devices[0].activationId });
  assert.equal(freed.status, 200);
  assert.equal(freed.body.devices.length, 1);
  assert.equal((await call('POST', '/v1/activate', { key, ...device(3) })).status, 200);

  // Validate works only for a registered computer.
  assert.equal((await call('POST', '/v1/validate', { key, ...device(3) })).status, 200);
  assert.equal((await call('POST', '/v1/validate', { key, ...device(1) })).body.error.code, 'NOT_ACTIVATED');
  // A computer can also release itself.
  assert.equal((await call('POST', '/v1/deactivate', { key, ...device(3) })).body.devices.length, 1);
});

test('bad keys and bad requests', async () => {
  const { call } = await server();
  assert.equal((await call('POST', '/v1/activate', { key: 'hello', ...device(1) })).body.error.code, 'INVALID_KEY');
  assert.equal((await call('POST', '/v1/activate', { key: 'LUMA-00000-00000-00000-00000', ...device(1) })).status, 404);
  const { key } = (await call('POST', '/v1/licenses/test', {})).body;
  assert.equal((await call('POST', '/v1/activate', { key, deviceId: 'short' })).body.error.code, 'BAD_REQUEST');
  assert.equal((await call('POST', '/v1/activate', 'not json')).status, 400);
  assert.equal((await call('POST', '/v1/activate', { key }, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await call('POST', '/v1/activate', { key, ...device(1), pad: 'x'.repeat(20000) })).status, 413);
  assert.equal((await call('GET', '/v1/nothing')).status, 404);
});

test('test keys can be switched off and are rate limited per IP', async () => {
  const off = await server({ ALLOW_TEST_KEYS: '0' });
  assert.equal((await off.call('POST', '/v1/licenses/test', {})).body.error.code, 'TEST_KEYS_DISABLED');

  const { call } = await server({ TEST_KEYS_PER_HOUR: '2' });
  assert.equal((await call('POST', '/v1/licenses/test', {})).status, 201);
  assert.equal((await call('POST', '/v1/licenses/test', {})).status, 201);
  assert.equal((await call('POST', '/v1/licenses/test', {})).status, 429);
  assert.equal((await call('POST', '/v1/licenses/test', {}, { 'CF-Connecting-IP': '198.51.100.1' })).status, 201);
});

test('nothing readable is stored: keys, devices and IPs are hashed or encrypted', async () => {
  const { call, db } = await server();
  const { key } = (await call('POST', '/v1/licenses/test', {})).body;
  await call('POST', '/v1/activate', { key, ...device(1, { deviceName: 'Yoon’s MacBook Pro' }) });
  const dump = JSON.stringify([
    db.raw.prepare('SELECT * FROM licenses').all(),
    db.raw.prepare('SELECT * FROM activations').all(),
    db.raw.prepare('SELECT * FROM rate_events').all(),
  ]);
  for (const secret of [key, key.replace(/-/g, ''), device(1).deviceId, 'Yoon', 'MacBook', '203.0.113.7', '0.2.0', '"mac"']) {
    assert.ok(!dump.includes(secret), `stored in readable form: ${secret}`);
  }
  assert.match(db.raw.prepare('SELECT device_enc FROM activations').get().device_enc, /^k1\./);
});

test('a database copied without the server secrets is useless', async () => {
  const a = await server();
  const { key } = (await a.call('POST', '/v1/licenses/test', {})).body;
  await a.call('POST', '/v1/activate', { key, ...device(1) });
  // Same rows, different secrets: the key no longer matches anything and
  // the device data cannot be decrypted.
  const b = await server();
  for (const table of ['licenses', 'activations']) {
    for (const row of a.db.raw.prepare(`SELECT * FROM ${table}`).all()) {
      const cols = Object.keys(row);
      b.db.raw.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c]));
    }
  }
  assert.equal((await b.call('POST', '/v1/activate', { key, ...device(1) })).body.error.code, 'UNKNOWN_KEY');
  const { open } = await import('../license-server/src/crypto.js');
  const sealed = b.db.raw.prepare('SELECT device_enc FROM activations').get().device_enc;
  await assert.rejects(open(b.env, 'activations.device_enc', sealed));
  // And a value moved to another column does not decrypt either.
  await assert.rejects(open(a.env, 'licenses.email_enc', sealed));
});

test('two computers registering at once cannot both take the last slot', async () => {
  const { call } = await server();
  const { key } = (await call('POST', '/v1/licenses/test', {})).body;
  await call('POST', '/v1/activate', { key, ...device(1) });
  const results = await Promise.all([2, 3, 4].map((n) => call('POST', '/v1/activate', { key, ...device(n) })));
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  assert.equal(results.filter((r) => r.status === 409).length, 2);
});

test('admin stats need the token and show counts only', async () => {
  const { call } = await server();
  const { key } = (await call('POST', '/v1/licenses/test', {})).body;
  await call('POST', '/v1/activate', { key, ...device(1) });
  assert.equal((await call('GET', '/v1/admin/stats')).status, 404);
  assert.equal((await call('GET', '/v1/admin/stats', undefined, { Authorization: 'Bearer wrong' })).status, 404);
  const stats = await call('GET', '/v1/admin/stats', undefined, { Authorization: `Bearer ${'a'.repeat(40)}` });
  assert.deepEqual(stats.body, { licenses: [{ plan: 'test', source: 'test', status: 'active', n: 1 }], activeDevices: [{ plan: 'test', n: 1 }] });
});

test('payments: off by default, and when on the purchase reaches the app once', async () => {
  const off = await server();
  assert.equal((await off.call('POST', '/v1/checkout', { claim: 'c'.repeat(40) })).body.error.code, 'PAYMENTS_DISABLED');
  assert.equal((await off.call('POST', '/v1/webhooks/lemonsqueezy', {})).body.error.code, 'PAYMENTS_DISABLED');

  const config = {
    PAYMENT_PROVIDER: 'lemonsqueezy', LEMONSQUEEZY_API_KEY: 'test-api-key', LEMONSQUEEZY_STORE_ID: '1',
    LEMONSQUEEZY_VARIANT_ID: '2', LEMONSQUEEZY_WEBHOOK_SECRET: 'whsec-test',
  };
  const { call, db } = await server(config);
  assert.equal((await call('GET', '/v1/config')).body.payments, true);
  const claimCode = crypto.randomBytes(24).toString('base64url');
  assert.deepEqual((await call('POST', '/v1/claim', { claim: claimCode })).body, { pending: true });

  // The provider calls back with the order and our claim code.
  const event = JSON.stringify({ meta: { event_name: 'order_created', custom_data: { claim: claimCode } }, data: { id: 9001, attributes: { status: 'paid', user_email: 'buyer@example.com' } } });
  const sign = (body, secret = 'whsec-test') => crypto.createHmac('sha256', secret).update(body).digest('hex');
  assert.equal((await call('POST', '/v1/webhooks/lemonsqueezy', event, { 'X-Signature': sign(event, 'wrong') })).status, 401);
  assert.deepEqual((await call('POST', '/v1/webhooks/lemonsqueezy', event, { 'X-Signature': sign(event) })).body, { created: true });
  assert.deepEqual((await call('POST', '/v1/webhooks/lemonsqueezy', event, { 'X-Signature': sign(event) })).body, { duplicate: true });
  assert.ok(!JSON.stringify(db.raw.prepare('SELECT * FROM licenses').all()).includes('buyer@example.com'));

  const claimed = await call('POST', '/v1/claim', { claim: claimCode });
  assert.equal(claimed.body.pending, false);
  const key = claimed.body.key;
  assert.equal((await call('POST', '/v1/claim', { claim: claimCode })).body.error.code, 'ALREADY_CLAIMED');
  assert.equal(db.raw.prepare('SELECT key_enc FROM licenses').get().key_enc, null);
  const activated = await call('POST', '/v1/activate', { key, ...device(1) });
  assert.equal(activated.body.license.plan, 'pro');

  // A refund revokes the key.
  const refund = JSON.stringify({ meta: { event_name: 'order_refunded' }, data: { id: 9001, attributes: {} } });
  await call('POST', '/v1/webhooks/lemonsqueezy', refund, { 'X-Signature': sign(refund) });
  assert.equal((await call('POST', '/v1/validate', { key, ...device(1) })).body.error.code, 'REVOKED');
});

test('checkout asks the provider for a page that carries the claim code', async () => {
  const { handle } = await import('../license-server/src/worker.js');
  const { env } = secrets();
  Object.assign(env, { DB: d1(), PAYMENT_PROVIDER: 'lemonsqueezy', LEMONSQUEEZY_API_KEY: 'k', LEMONSQUEEZY_STORE_ID: '1', LEMONSQUEEZY_VARIANT_ID: '2', LEMONSQUEEZY_WEBHOOK_SECRET: 's' });
  let sent;
  const fetchImpl = async (url, options) => {
    sent = { url, body: JSON.parse(options.body), auth: options.headers.Authorization };
    return new Response(JSON.stringify({ data: { attributes: { url: 'https://luma.lemonsqueezy.com/checkout/abc' } } }), { status: 201 });
  };
  const claimCode = 'z'.repeat(40);
  const response = await handle(new Request('https://license.test/v1/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ claim: claimCode }) }), env, { fetchImpl });
  assert.deepEqual(await response.json(), { url: 'https://luma.lemonsqueezy.com/checkout/abc' });
  assert.equal(sent.url, 'https://api.lemonsqueezy.com/v1/checkouts');
  assert.equal(sent.auth, 'Bearer k');
  assert.equal(sent.body.data.attributes.checkout_data.custom.claim, claimCode);
  assert.equal(sent.body.data.relationships.variant.data.id, '2');
});

// ---------- the app side (src/core/license.js) against the same server ----------

const { createLicenseClient } = require('../src/core/license');
const { createHost } = require('../src/core/host');
const { tempDir } = require('./helpers');

async function client(srv, { root, storage, machine = 'C0FFEE00-1111-2222-3333-444455556666', name = 'Studio Mac' } = {}) {
  const { handle } = await import('../license-server/src/worker.js');
  const dir = root || await tempDir();
  const exec = async (file) => (file.endsWith('ioreg') ? { code: 0, stdout: `  "IOPlatformUUID" = "${machine}"\n`, stderr: '' } : { code: 1, stdout: '', stderr: '' });
  const host = createHost({ platform: 'darwin', home: '/Users/t', root: dir, exec });
  const fetchImpl = (url, options) => handle(new Request(url, { ...options, headers: { ...(options.headers || {}), 'CF-Connecting-IP': '203.0.113.9' } }), srv.env);
  const publicPem = srv.publicKey.export({ type: 'spki', format: 'pem' });
  const store = storage || {
    available: () => true,
    encrypt: (text) => Buffer.from(`sealed:${Buffer.from(text).toString('base64')}`),
    decrypt: (buffer) => Buffer.from(String(buffer).replace(/^sealed:/, ''), 'base64').toString('utf8'),
  };
  return { dir, host, license: createLicenseClient({ host, serverUrl: 'https://license.test', publicKeys: [publicPem], fetchImpl, appVersion: '0.2.0', storage: store, deviceName: () => name, pollIntervalMs: 0 }) };
}

test('app: off without a server or key, first run offers test keys', async () => {
  const off = createLicenseClient({ host: createHost({ platform: 'darwin', root: await tempDir() }), serverUrl: '', publicKeys: [] });
  assert.deepEqual(await off.status(), { enabled: false, registered: false });
  const srv = await server();
  const { license } = await client(srv);
  const first = await license.status({ refresh: true });
  assert.equal(first.registered, false);
  assert.deepEqual(first.config, { testKeys: true, payments: false, maxDevices: 2 });
});

test('app: create a key, register two computers, keep the key encrypted on disk', async () => {
  const srv = await server();
  const a = await client(srv);
  const created = await a.license.generateTestKey();
  assert.equal(created.created, true);
  assert.equal(created.registered, true);
  assert.equal(created.valid, true);
  assert.equal(created.plan, 'test');
  assert.equal(created.devices.length, 1);
  assert.equal(created.devices[0].current, true);

  const onDisk = fs.readFileSync(path.join(a.dir, 'Users/t/Library/Application Support/LUMA Manager/license.dat'), 'utf8');
  assert.ok(!onDisk.includes(created.key), 'the key is not stored in clear text');
  assert.equal((await a.license.status()).key, created.key, 'and it survives a restart');

  // The machine id itself never reaches the server.
  const deviceId = await a.license.getDeviceId();
  assert.match(deviceId, /^[0-9a-f]{64}$/);
  assert.ok(!deviceId.includes('C0FFEE00'));

  const b = await client(srv, { machine: 'BBBBBBBB-1111-2222-3333-444455556666', name: 'Windows PC' });
  const second = await b.license.activate(created.key.toLowerCase());
  assert.equal(second.devices.length, 2);
  assert.equal(second.key, created.key, 'the key is stored in its normal form');

  // A third computer sees both and can free one, then register.
  const c = await client(srv, { machine: 'CCCCCCCC-1111-2222-3333-444455556666', name: 'Laptop' });
  await assert.rejects(c.license.activate(created.key), (error) => error.code === 'DEVICE_LIMIT' && error.devices.length === 2);
  const freed = await c.license.freeAndActivate(created.key, second.devices.find((d) => d.name === 'Windows PC').activationId);
  assert.deepEqual(freed.devices.map((d) => d.name).sort(), ['Laptop', 'Studio Mac']);

  // The freed computer finds out on its next refresh and asks again.
  const gone = await b.license.status({ refresh: true });
  assert.equal(gone.registered, false);
  assert.equal(gone.notice.code, 'NOT_ACTIVATED');

  // Releasing this computer clears the stored key.
  const released = await c.license.deactivate();
  assert.equal(released.registered, false);
  assert.equal((await c.license.status()).registered, false);
});

test('app: a token signed by another server is not trusted', async () => {
  const real = await server();
  const other = await server();
  const { handle } = await import('../license-server/src/worker.js');
  const host = createHost({ platform: 'darwin', root: await tempDir(), exec: async () => ({ code: 1, stdout: '' }) });
  const license = createLicenseClient({
    host, serverUrl: 'https://license.test', publicKeys: [real.publicKey.export({ type: 'spki', format: 'pem' })],
    fetchImpl: (url, options) => handle(new Request(url, options), other.env),
    storage: { available: () => true, encrypt: (t) => Buffer.from(t), decrypt: (b) => String(b) },
  });
  await assert.rejects(license.generateTestKey(), { code: 'LICENSE_TOKEN_INVALID' });
  assert.equal((await license.status()).registered, false);
});

test('app: without OS encryption the key is kept in memory only', async () => {
  const srv = await server();
  const { dir, license } = await client(srv, { storage: { available: () => false } });
  const created = await license.generateTestKey();
  assert.equal(created.persisted, false);
  assert.ok(!fs.existsSync(path.join(dir, 'Users/t/Library/Application Support/LUMA Manager/license.dat')));
});

test('app: offline keeps the stored license, and in-app purchase picks up the key', async () => {
  const config = { PAYMENT_PROVIDER: 'lemonsqueezy', LEMONSQUEEZY_API_KEY: 'k', LEMONSQUEEZY_STORE_ID: '1', LEMONSQUEEZY_VARIANT_ID: '2', LEMONSQUEEZY_WEBHOOK_SECRET: 'whsec' };
  const srv = await server(config);
  const a = await client(srv);
  // Checkout: the server would call Lemon Squeezy; answer for it.
  const realFetch = globalThis.fetch;
  let claimCode;
  globalThis.fetch = async (url, options) => {
    claimCode = JSON.parse(options.body).data.attributes.checkout_data.custom.claim;
    return new Response(JSON.stringify({ data: { attributes: { url: 'https://pay.test/c' } } }), { status: 201 });
  };
  try {
    assert.deepEqual(await a.license.startCheckout('ko'), { url: 'https://pay.test/c' });
  } finally {
    globalThis.fetch = realFetch;
  }
  // Payment arrives.
  const event = JSON.stringify({ meta: { event_name: 'order_created', custom_data: { claim: claimCode } }, data: { id: 1, attributes: { status: 'paid', user_email: 'b@example.com' } } });
  await srv.call('POST', '/v1/webhooks/lemonsqueezy', event, { 'X-Signature': crypto.createHmac('sha256', 'whsec').update(event).digest('hex') });
  const bought = await a.license.claimPurchase({ attempts: 2 });
  assert.equal(bought.purchased, true);
  assert.equal(bought.plan, 'pro');

  // Server down: the stored, signed license still counts.
  const offline = createLicenseClient({ host: a.host, serverUrl: 'https://license.test', publicKeys: [srv.publicKey.export({ type: 'spki', format: 'pem' })], fetchImpl: async () => { throw new Error('ENOTFOUND'); }, storage: { available: () => true, encrypt: (t) => Buffer.from(`sealed:${Buffer.from(t).toString('base64')}`), decrypt: (b) => Buffer.from(String(b).replace(/^sealed:/, ''), 'base64').toString('utf8') } });
  const status = await offline.status({ refresh: true });
  assert.equal(status.registered, true);
  assert.equal(status.valid, true);
  assert.equal(status.notice.code, 'LICENSE_OFFLINE');
});
