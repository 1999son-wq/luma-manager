// License logic: create keys, register devices (at most max_devices each),
// release them, and hand out signed tokens. `db` is a Cloudflare D1
// database (or anything with the same prepare/bind/first/all/run API).

import { mac, seal, open, newLicenseKey, normalizeKey, randomId, signToken } from './crypto.js';

export const MAX_DEVICES = 2;
const TOKEN_DAYS = 30;
const DAY = 86400;

export class LicenseError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    Object.assign(this, { code, status, ...extra });
  }
}

const now = (env) => (env.NOW ? Number(env.NOW) : Math.floor(Date.now() / 1000));

// Device fields arrive from the app; keep them short and printable.
function cleanDevice(input = {}) {
  const text = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
  const id = text(input.deviceId, 128);
  if (id.length < 16) throw new LicenseError('BAD_REQUEST', 'deviceId is required');
  return {
    id,
    name: text(input.deviceName, 80) || 'Unknown device',
    platform: ['mac', 'win'].includes(input.platform) ? input.platform : 'other',
    appVersion: text(input.appVersion, 20),
  };
}

function requireKey(input) {
  const key = normalizeKey(input);
  if (!key) throw new LicenseError('INVALID_KEY', 'That is not a LUMA license key', 400);
  return key;
}

export async function findLicense(db, env, key) {
  const row = await db.prepare('SELECT * FROM licenses WHERE key_mac = ?').bind(await mac(env, 'license-key', key)).first();
  if (!row) throw new LicenseError('UNKNOWN_KEY', 'This license key does not exist', 404);
  if (row.status !== 'active') throw new LicenseError('REVOKED', 'This license key is no longer valid', 403);
  return row;
}

export async function activeDevices(db, env, licenseId) {
  const { results } = await db.prepare('SELECT * FROM activations WHERE license_id = ? AND deactivated_at IS NULL ORDER BY created_at').bind(licenseId).all();
  const devices = [];
  for (const row of results || []) {
    const info = await open(env, 'activations.device_enc', row.device_enc, { json: true });
    devices.push({ activationId: row.id, name: info.name, platform: info.platform, createdAt: row.created_at, lastSeenAt: row.last_seen_at, _mac: row.device_mac });
  }
  return devices;
}

const publicDevices = (devices, currentMac) => devices.map(({ _mac, ...d }) => ({ ...d, current: _mac === currentMac }));

async function tokenFor(env, license, deviceMac) {
  const issued = now(env);
  return signToken(env, { v: 1, lic: license.id, plan: license.plan, dev: deviceMac, iat: issued, exp: issued + TOKEN_DAYS * DAY });
}

async function summary(db, env, license, deviceMac) {
  const devices = await activeDevices(db, env, license.id);
  return {
    license: { id: license.id, plan: license.plan, keyHint: license.key_hint, maxDevices: license.max_devices },
    devices: publicDevices(devices, deviceMac),
  };
}

export const normalizeEmail = (email) => String(email || '').trim().toLowerCase();

export async function createLicense(db, env, { plan, source, orderId = null, email = null, claim = null, maxDevices = MAX_DEVICES }) {
  const key = newLicenseKey();
  const id = randomId('lic');
  await db.prepare(`INSERT INTO licenses (id, key_mac, key_hint, plan, status, max_devices, source, order_mac, order_enc, email_enc, email_mac, claim_mac, key_enc, created_at)
    VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
    id, await mac(env, 'license-key', key), key.slice(-4), plan, maxDevices, source,
    orderId ? await mac(env, 'order', orderId) : null,
    await seal(env, 'licenses.order_enc', orderId),
    await seal(env, 'licenses.email_enc', email),
    email ? await mac(env, 'email', normalizeEmail(email)) : null,
    claim ? await mac(env, 'claim', claim) : null,
    claim ? await seal(env, 'licenses.key_enc', key) : null,
    now(env),
  ).run();
  return { id, key };
}

// Register this device. The same device again is not a second slot.
export async function activate(db, env, body) {
  const key = requireKey(body.key);
  const device = cleanDevice(body);
  const license = await findLicense(db, env, key);
  const deviceMac = await mac(env, 'device', device.id);
  const devices = await activeDevices(db, env, license.id);
  const existing = devices.find((d) => d._mac === deviceMac);
  const t = now(env);
  const info = await seal(env, 'activations.device_enc', { name: device.name, platform: device.platform, appVersion: device.appVersion });
  if (existing) {
    await db.prepare('UPDATE activations SET last_seen_at = ?, device_enc = ? WHERE id = ?').bind(t, info, existing.activationId).run();
  } else {
    // The count is checked inside the INSERT, so two computers registering
    // at the same moment cannot both take the last slot.
    const activationId = randomId('act');
    const result = await db.prepare(`INSERT INTO activations (id, license_id, device_mac, device_enc, created_at, last_seen_at)
      SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM activations WHERE license_id = ? AND deactivated_at IS NULL) < ?`)
      .bind(activationId, license.id, deviceMac, info, t, t, license.id, license.max_devices).run();
    if (!result.meta || result.meta.changes !== 1) {
      throw new LicenseError('DEVICE_LIMIT', `This key is already registered on ${license.max_devices} devices`, 409, {
        maxDevices: license.max_devices, devices: publicDevices(await activeDevices(db, env, license.id), deviceMac),
      });
    }
    await recordConsent(db, env, license.id, activationId, body.agreed);
  }
  return { ...(await summary(db, env, license, deviceMac)), token: await tokenFor(env, license, deviceMac) };
}

// Refresh the token of a device that is still registered.
export async function validate(db, env, body) {
  const key = requireKey(body.key);
  const device = cleanDevice(body);
  const license = await findLicense(db, env, key);
  const deviceMac = await mac(env, 'device', device.id);
  const mine = (await activeDevices(db, env, license.id)).find((d) => d._mac === deviceMac);
  if (!mine) throw new LicenseError('NOT_ACTIVATED', 'This device is not registered for this key', 403);
  await db.prepare('UPDATE activations SET last_seen_at = ? WHERE id = ?').bind(now(env), mine.activationId).run();
  return { ...(await summary(db, env, license, deviceMac)), token: await tokenFor(env, license, deviceMac) };
}

// Free a slot. The key proves ownership; any of its devices can be released
// (to move to a new computer when the old one is gone).
export async function deactivate(db, env, body) {
  const key = requireKey(body.key);
  const license = await findLicense(db, env, key);
  const deviceMac = body.deviceId ? await mac(env, 'device', cleanDevice(body).id) : null;
  const devices = await activeDevices(db, env, license.id);
  const target = devices.find((d) => (body.activationId ? d.activationId === body.activationId : d._mac === deviceMac));
  if (!target) throw new LicenseError('NOT_ACTIVATED', 'That device is not registered for this key', 404);
  await db.prepare('UPDATE activations SET deactivated_at = ? WHERE id = ?').bind(now(env), target.activationId).run();
  return summary(db, env, license, deviceMac);
}

// Test keys: allowed only while ALLOW_TEST_KEYS is "1", a few per IP per hour.
export async function createTestLicense(db, env, { ip, agreed }) {
  if (env.ALLOW_TEST_KEYS !== '1') throw new LicenseError('TEST_KEYS_DISABLED', 'Test keys are not available', 403);
  await rateLimit(db, env, 'test-key', ip || 'unknown', Number(env.TEST_KEYS_PER_HOUR || 5));
  const { id, key } = await createLicense(db, env, { plan: 'test', source: 'test' });
  await recordConsent(db, env, id, null, agreed);
  return { key };
}

// Which version of the terms and privacy policy the user agreed to in the
// app (LUMA Manager 0.2.1+; older apps send nothing).
export async function recordConsent(db, env, licenseId, activationId, agreed) {
  if (typeof agreed !== 'string' || !/^[0-9A-Za-z.-]{1,20}$/.test(agreed)) return;
  await db.prepare('INSERT INTO consents (license_id, activation_id, legal_version, created_at) VALUES (?, ?, ?, ?)')
    .bind(licenseId, activationId, agreed, now(env)).run();
}

export async function rateLimit(db, env, bucket, subject, limit, windowSeconds = 3600) {
  const t = now(env);
  await db.prepare('DELETE FROM rate_events WHERE created_at < ?').bind(t - windowSeconds).run();
  const subjectMac = await mac(env, `rate:${bucket}`, subject);
  const row = await db.prepare('SELECT COUNT(*) AS n FROM rate_events WHERE bucket = ? AND subject_mac = ? AND created_at >= ?').bind(bucket, subjectMac, t - windowSeconds).first();
  if (row && row.n >= limit) throw new LicenseError('RATE_LIMITED', 'Too many requests, try again later', 429);
  await db.prepare('INSERT INTO rate_events (bucket, subject_mac, created_at) VALUES (?, ?, ?)').bind(bucket, subjectMac, t).run();
}

// In-app purchase: the app made a random claim code when it opened the
// checkout; the payment webhook created the license under that code. The
// key is handed over once, then its encrypted copy is deleted.
export async function claim(db, env, body) {
  const code = String(body.claim || '');
  if (!/^[A-Za-z0-9_-]{32,64}$/.test(code)) throw new LicenseError('BAD_REQUEST', 'Invalid claim code');
  await rateLimit(db, env, 'claim', body.ip || 'unknown', 120);
  const row = await db.prepare('SELECT * FROM licenses WHERE claim_mac = ?').bind(await mac(env, 'claim', code)).first();
  if (!row) return { pending: true };
  if (!row.key_enc) throw new LicenseError('ALREADY_CLAIMED', 'This purchase was already handed to an app', 410);
  const key = await open(env, 'licenses.key_enc', row.key_enc);
  await db.prepare('UPDATE licenses SET key_enc = NULL, claimed_at = ? WHERE id = ? AND key_enc IS NOT NULL').bind(now(env), row.id).run();
  return { pending: false, key };
}

export async function revokeByOrder(db, env, orderId) {
  await db.prepare("UPDATE licenses SET status = 'revoked' WHERE order_mac = ?").bind(await mac(env, 'order', orderId)).run();
}

// Counts only; nothing personal leaves the database.
export async function stats(db) {
  const licenses = (await db.prepare('SELECT plan, source, status, COUNT(*) AS n FROM licenses GROUP BY plan, source, status').all()).results;
  const devices = (await db.prepare(`SELECT l.plan, COUNT(*) AS n FROM activations a JOIN licenses l ON l.id = a.license_id
    WHERE a.deactivated_at IS NULL GROUP BY l.plan`).all()).results;
  return { licenses, activeDevices: devices };
}

export { now, requireKey };
