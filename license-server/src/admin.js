// Support and release tools, all behind Authorization: Bearer ADMIN_TOKEN
// (tools/admin.mjs on the developer's Mac sends it).

import { mac, open } from './crypto.js';
import { LicenseError, findLicense, activeDevices, createLicense, requireKey, normalizeEmail, now } from './licenses.js';
import { OBJECT_KEY } from './packages.js';

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const REQUIRES = ['free', 'license', 'pro'];
// 'none' was the first name for 'free'.
const requiresLevel = (value) => (value === 'none' ? 'free' : value);

async function describe(db, env, row) {
  const devices = (await activeDevices(db, env, row.id)).map(({ _mac, ...d }) => d);
  return {
    id: row.id, plan: row.plan, status: row.status, source: row.source, keyHint: row.key_hint,
    maxDevices: row.max_devices, createdAt: row.created_at,
    email: await open(env, 'licenses.email_enc', row.email_enc),
    devices,
  };
}

async function byIdOrKey(db, env, body) {
  if (body.licenseId) {
    const row = await db.prepare('SELECT * FROM licenses WHERE id = ?').bind(String(body.licenseId)).first();
    if (!row) throw new LicenseError('UNKNOWN_KEY', 'No such license', 404);
    return row;
  }
  const key = requireKey(body.key);
  const row = await db.prepare('SELECT * FROM licenses WHERE key_mac = ?').bind(await mac(env, 'license-key', key)).first();
  if (!row) throw new LicenseError('UNKNOWN_KEY', 'No such license', 404);
  return row;
}

export async function adminStats(db) {
  const all = async (sql) => (await db.prepare(sql).all()).results;
  return {
    licenses: await all('SELECT plan, source, status, COUNT(*) AS n FROM licenses GROUP BY plan, source, status'),
    activeDevices: await all(`SELECT l.plan, COUNT(*) AS n FROM activations a JOIN licenses l ON l.id = a.license_id
      WHERE a.deactivated_at IS NULL GROUP BY l.plan`),
    downloads: await all(`SELECT plugin_id AS plugin, kind, COALESCE(plan, 'unregistered') AS plan, COUNT(*) AS n
      FROM downloads GROUP BY plugin_id, kind, plan ORDER BY plugin_id, kind`),
    // Computers' licenses that installed each plug-in at least once: "how many people".
    installers: await all(`SELECT plugin_id AS plugin, COUNT(DISTINCT license_id) AS licenses
      FROM downloads WHERE kind = 'install' AND license_id IS NOT NULL GROUP BY plugin_id ORDER BY licenses DESC`),
  };
}

export async function adminLicense(db, env, body) {
  return describe(db, env, await byIdOrKey(db, env, body));
}

export async function adminFind(db, env, body) {
  const email = normalizeEmail(body.email);
  if (!email.includes('@')) throw new LicenseError('BAD_REQUEST', 'email is required');
  const { results } = await db.prepare('SELECT * FROM licenses WHERE email_mac = ? ORDER BY created_at').bind(await mac(env, 'email', email)).all();
  return { licenses: await Promise.all((results || []).map((row) => describe(db, env, row))) };
}

export async function adminRevoke(db, env, body) {
  const row = await byIdOrKey(db, env, body);
  await db.prepare("UPDATE licenses SET status = 'revoked' WHERE id = ?").bind(row.id).run();
  return { revoked: row.id };
}

export async function adminRelease(db, env, body) {
  const row = await byIdOrKey(db, env, body);
  const result = await db.prepare('UPDATE activations SET deactivated_at = ? WHERE id = ? AND license_id = ? AND deactivated_at IS NULL')
    .bind(now(env), String(body.activationId || ''), row.id).run();
  if (!result.meta || result.meta.changes !== 1) throw new LicenseError('NOT_ACTIVATED', 'No such registered computer', 404);
  return describe(db, env, row);
}

// Lost key: the old one stops working and a new one with the same plan,
// e-mail and device limit is returned (once) to send to the customer.
export async function adminReissue(db, env, body) {
  const row = await byIdOrKey(db, env, body);
  if (row.status !== 'active') throw new LicenseError('REVOKED', 'This license is already revoked', 409);
  const email = await open(env, 'licenses.email_enc', row.email_enc);
  await db.prepare("UPDATE licenses SET status = 'revoked' WHERE id = ?").bind(row.id).run();
  const created = await createLicense(db, env, { plan: row.plan, source: row.source, email, maxDevices: row.max_devices });
  return { revoked: row.id, licenseId: created.id, key: created.key };
}

// Called by release.mjs after the zip is in R2.
export async function adminPutPackage(db, env, body) {
  const objectKey = String(body.objectKey || '');
  if (!OBJECT_KEY.test(objectKey)) throw new LicenseError('BAD_REQUEST', 'Invalid objectKey');
  if (!ID.test(String(body.pluginId || ''))) throw new LicenseError('BAD_REQUEST', 'Invalid pluginId');
  if (!['mac', 'win'].includes(body.platform)) throw new LicenseError('BAD_REQUEST', 'Invalid platform');
  if (!/^[0-9a-f]{64}$/.test(String(body.sha256 || ''))) throw new LicenseError('BAD_REQUEST', 'Invalid sha256');
  if (!Number.isInteger(body.size) || body.size <= 0) throw new LicenseError('BAD_REQUEST', 'Invalid size');
  // Without a level, a new version keeps the plug-in's current one
  // (set with /v1/admin/requires); a new plug-in starts at 'license'.
  let requires = requiresLevel(body.requires);
  if (!requires) {
    const current = await db.prepare('SELECT requires FROM packages WHERE plugin_id = ? ORDER BY created_at DESC LIMIT 1').bind(body.pluginId).first();
    requires = requiresLevel(current ? current.requires : 'license');
  }
  if (!REQUIRES.includes(requires)) throw new LicenseError('BAD_REQUEST', 'Invalid requires');
  const version = String(body.version || '').slice(0, 40);
  if (!version) throw new LicenseError('BAD_REQUEST', 'Invalid version');
  const object = await env.PACKAGES.head(objectKey);
  if (!object) throw new LicenseError('NOT_FOUND', 'Upload the file to R2 first', 404);
  if (object.size !== body.size) throw new LicenseError('BAD_REQUEST', `R2 object is ${object.size} bytes, not ${body.size}`, 409);
  await db.prepare(`INSERT INTO packages (object_key, plugin_id, version, platform, requires, sha256, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(object_key) DO UPDATE SET plugin_id = excluded.plugin_id, version = excluded.version, platform = excluded.platform,
      requires = excluded.requires, sha256 = excluded.sha256, size = excluded.size`)
    .bind(objectKey, body.pluginId, version, body.platform, requires, body.sha256, body.size, now(env)).run();
  return { objectKey, requires };
}

// Later, to make a plug-in paid (or free): every package of it at once.
export async function adminSetRequires(db, env, body) {
  if (!ID.test(String(body.pluginId || ''))) throw new LicenseError('BAD_REQUEST', 'Invalid pluginId');
  const requires = requiresLevel(body.requires);
  if (!REQUIRES.includes(requires)) throw new LicenseError('BAD_REQUEST', 'Invalid requires');
  const result = await db.prepare('UPDATE packages SET requires = ? WHERE plugin_id = ?').bind(requires, body.pluginId).run();
  return { pluginId: body.pluginId, requires, packages: result.meta ? result.meta.changes : 0 };
}
