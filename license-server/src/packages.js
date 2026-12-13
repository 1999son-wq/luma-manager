// Plug-in downloads from the R2 bucket (binding PACKAGES). Each package has
// a row in `packages` that says who may download it; every download served
// is counted in `downloads` (install or update, plan, license id).

import { verifyToken } from './crypto.js';
import { LicenseError, now } from './licenses.js';

export const OBJECT_KEY = /^[a-z0-9][a-z0-9-]{0,62}\/[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/;
const DOWNLOADS_PER_HOUR = 60;

// Who is asking: a valid token for a computer that is still registered on
// an active license. Returns null when no token was sent.
async function caller(db, env, request) {
  const header = request.headers.get('Authorization') || '';
  if (!header.startsWith('Bearer ')) return null;
  const claims = await verifyToken(env, header.slice(7).trim());
  if (!claims || claims.v !== 1) throw new LicenseError('LICENSE_REQUIRED', 'Register this computer with a license key', 401);
  if (claims.exp < now(env)) throw new LicenseError('LICENSE_EXPIRED', 'Open LUMA Manager online once to renew the license', 401);
  const license = await db.prepare('SELECT id, plan, status FROM licenses WHERE id = ?').bind(claims.lic).first();
  if (!license) throw new LicenseError('LICENSE_REQUIRED', 'Register this computer with a license key', 401);
  if (license.status !== 'active') throw new LicenseError('REVOKED', 'This license key is no longer valid', 403);
  const device = await db.prepare('SELECT id FROM activations WHERE license_id = ? AND device_mac = ? AND deactivated_at IS NULL').bind(license.id, claims.dev).first();
  if (!device) throw new LicenseError('NOT_ACTIVATED', 'This computer is no longer registered for this key', 403);
  return license;
}

export async function servePackage(db, env, request, objectKey) {
  if (!OBJECT_KEY.test(objectKey)) throw new LicenseError('NOT_FOUND', 'Not found', 404);
  const pkg = await db.prepare('SELECT * FROM packages WHERE object_key = ?').bind(objectKey).first();
  if (!pkg) throw new LicenseError('NOT_FOUND', 'Not found', 404);
  const license = await caller(db, env, request);
  if (pkg.requires !== 'free' && pkg.requires !== 'none' && !license) throw new LicenseError('LICENSE_REQUIRED', 'Register this computer with a license key', 401);
  // While keys are given away (TEST_KEYS_GET_PRO=1) a test key opens pro plug-ins too.
  const paid = license && (license.plan === 'pro' || (license.plan === 'test' && env.TEST_KEYS_GET_PRO === '1'));
  if (pkg.requires === 'pro' && !paid) throw new LicenseError('PLAN_REQUIRED', 'This plug-in needs a paid license', 403);
  if (license) {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM downloads WHERE license_id = ? AND created_at >= ?').bind(license.id, now(env) - 3600).first();
    if (row && row.n >= DOWNLOADS_PER_HOUR) throw new LicenseError('RATE_LIMITED', 'Too many downloads, try again later', 429);
  }
  const object = await env.PACKAGES.get(objectKey);
  if (!object) throw new LicenseError('NOT_FOUND', 'Not found', 404);
  const kind = request.headers.get('X-Luma-Kind') === 'update' ? 'update' : 'install';
  await db.prepare('INSERT INTO downloads (object_key, plugin_id, version, platform, kind, plan, license_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(objectKey, pkg.plugin_id, pkg.version, pkg.platform, kind, license ? license.plan : null, license ? license.id : null, now(env)).run();
  return new Response(object.body, {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Length': String(object.size),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

// The download level of every plug-in (its newest package), so the app can
// group its list. Public: it is the same information the store page shows.
// 'none' is the old name of 'free'.
export async function planLevels(db) {
  const { results } = await db.prepare(`SELECT plugin_id, requires FROM packages p
    WHERE created_at = (SELECT MAX(created_at) FROM packages WHERE plugin_id = p.plugin_id)`).all();
  const plugins = {};
  for (const row of results || []) plugins[row.plugin_id] = row.requires === 'none' ? 'free' : row.requires;
  return { plugins };
}
