// LUMA license server, a Cloudflare Worker with a D1 database (binding DB).
//
//   GET  /v1/config                  what the app may show (test keys, purchase)
//   GET  /v1/plans                   download level of each plug-in (free/license/pro)
//   POST /v1/licenses/test           new test key (only while ALLOW_TEST_KEYS=1)
//   POST /v1/activate                register this computer for a key
//   POST /v1/validate                refresh the signed token of a registered computer
//   POST /v1/deactivate              free one of the key's slots
//   POST /v1/checkout                payment page for an in-app purchase
//   POST /v1/claim                   pick up the key of a finished purchase
//   POST /v1/webhooks/lemonsqueezy   payment provider callback
//   GET  /v1/packages/<plugin>/<file> plug-in package from R2 (Bearer <license token>)
//   GET  /privacy, /terms            privacy policy and terms (Korean)
//   GET  /v1/admin/stats             counts only            } Authorization:
//   POST /v1/admin/license|find|revoke|release|reissue      }   Bearer ADMIN_TOKEN
//   POST /v1/admin/packages, /v1/admin/requires             } (tools/admin.mjs)
//
// The app calls this from its main process, never from a web page, so no
// CORS headers are sent and browsers cannot call it cross-site.

import { activate, validate, deactivate, createTestLicense, claim, LicenseError, MAX_DEVICES } from './licenses.js';
import { servePackage, planLevels } from './packages.js';
import { adminStats, adminLicense, adminFind, adminRevoke, adminRelease, adminReissue, adminPutPackage, adminSetRequires } from './admin.js';
import { privacyPage, termsPage, legalData, LEGAL_VERSION } from './pages.js';
import { paymentsEnabled, createCheckout, handleWebhook } from './payments.js';
import { sameBytes } from './crypto.js';

const MAX_BODY = 16 * 1024;

const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

const html = (body) => new Response(body, {
  headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'X-Content-Type-Options': 'nosniff' },
});

async function readJson(request) {
  const type = request.headers.get('Content-Type') || '';
  if (!type.startsWith('application/json')) throw new LicenseError('BAD_REQUEST', 'Expected JSON', 415);
  const text = await request.text();
  if (text.length > MAX_BODY) throw new LicenseError('BAD_REQUEST', 'Request too large', 413);
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
    return body;
  } catch {
    throw new LicenseError('BAD_REQUEST', 'Invalid JSON', 400);
  }
}

function adminAllowed(request, env) {
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 32) return false;
  const given = new TextEncoder().encode(request.headers.get('Authorization') || '');
  return sameBytes(given, new TextEncoder().encode(`Bearer ${env.ADMIN_TOKEN}`));
}

export async function handle(request, env, { fetchImpl } = {}) {
  const url = new URL(request.url);
  const route = `${request.method} ${url.pathname}`;
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const db = env.DB;
  try {
    if (request.method === 'GET' && url.pathname.startsWith('/v1/packages/')) {
      return await servePackage(db, env, request, decodeURIComponent(url.pathname.slice('/v1/packages/'.length)));
    }
    if (url.pathname.startsWith('/v1/admin/')) {
      if (!adminAllowed(request, env)) return json(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
      const admin = {
        'GET /v1/admin/stats': () => adminStats(db),
        'POST /v1/admin/license': async () => adminLicense(db, env, await readJson(request)),
        'POST /v1/admin/find': async () => adminFind(db, env, await readJson(request)),
        'POST /v1/admin/revoke': async () => adminRevoke(db, env, await readJson(request)),
        'POST /v1/admin/release': async () => adminRelease(db, env, await readJson(request)),
        'POST /v1/admin/reissue': async () => adminReissue(db, env, await readJson(request)),
        'POST /v1/admin/packages': async () => adminPutPackage(db, env, await readJson(request)),
        'POST /v1/admin/requires': async () => adminSetRequires(db, env, await readJson(request)),
      }[route];
      if (!admin) return json(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
      return json(200, await admin());
    }
    switch (route) {
      case 'GET /privacy':
        return html(privacyPage(env));
      case 'GET /terms':
        return html(termsPage(env));
      case 'GET /v1/config':
        return json(200, {
          testKeys: env.ALLOW_TEST_KEYS === '1', payments: paymentsEnabled(env), maxDevices: MAX_DEVICES,
          supportEmail: env.SUPPORT_EMAIL || null, privacyUrl: `${url.origin}/privacy`, termsUrl: `${url.origin}/terms`,
          legalVersion: LEGAL_VERSION,
        });
      case 'POST /v1/licenses/test': {
        const body = await readJson(request);
        return json(201, await createTestLicense(db, env, { ip, agreed: body && body.agreed }));
      }
      case 'GET /v1/plans':
        return json(200, await planLevels(db));
      case 'GET /v1/legal':
        return json(200, legalData(env));
      case 'POST /v1/activate':
        return json(200, await activate(db, env, await readJson(request)));
      case 'POST /v1/validate':
        return json(200, await validate(db, env, await readJson(request)));
      case 'POST /v1/deactivate':
        return json(200, await deactivate(db, env, await readJson(request)));
      case 'POST /v1/checkout':
        return json(200, await createCheckout(env, await readJson(request), fetchImpl));
      case 'POST /v1/claim':
        return json(200, await claim(db, env, { ...(await readJson(request)), ip }));
      case 'POST /v1/webhooks/lemonsqueezy':
        return json(200, await handleWebhook(db, env, request));
      default:
        return json(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
    }
  } catch (error) {
    if (error instanceof LicenseError || (error && error.code === 'SERVER_MISCONFIGURED')) {
      const { code, message, status = 500, maxDevices, devices } = error;
      return json(status, { error: { code, message, maxDevices, devices } });
    }
    console.error(route, error && error.stack ? error.stack : error);
    return json(500, { error: { code: 'SERVER_ERROR', message: 'Something went wrong' } });
  }
}

export default { fetch: (request, env) => handle(request, env) };
