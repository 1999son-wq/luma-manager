// Payments. Built but switched off: PAYMENT_PROVIDER must be "lemonsqueezy"
// and its secrets set before any of this runs.
//
// Flow (in-app purchase):
//   1. The app makes a random claim code and asks POST /v1/checkout for a
//      payment page. The code travels to the provider as custom data.
//   2. The buyer pays in the browser. The provider calls POST
//      /v1/webhooks/lemonsqueezy; the server checks the signature and
//      creates a 'pro' license under that claim code.
//   3. The app polls POST /v1/claim with its code, receives the key once,
//      and registers the computer like any other key.
//
// Settings (wrangler.toml vars / secrets):
//   PAYMENT_PROVIDER            "none" (default) or "lemonsqueezy"
//   LEMONSQUEEZY_API_KEY        secret
//   LEMONSQUEEZY_STORE_ID       var
//   LEMONSQUEEZY_VARIANT_ID     var (the product being sold)
//   LEMONSQUEEZY_WEBHOOK_SECRET secret (signing secret of the webhook)

import { hmacHex, sameBytes } from './crypto.js';
import { createLicense, revokeByOrder, LicenseError } from './licenses.js';

const enc = new TextEncoder();

export function paymentsEnabled(env) {
  return env.PAYMENT_PROVIDER === 'lemonsqueezy'
    && Boolean(env.LEMONSQUEEZY_API_KEY && env.LEMONSQUEEZY_STORE_ID && env.LEMONSQUEEZY_VARIANT_ID && env.LEMONSQUEEZY_WEBHOOK_SECRET);
}

function requireEnabled(env) {
  if (!paymentsEnabled(env)) throw new LicenseError('PAYMENTS_DISABLED', 'Purchases are not open yet', 503);
}

export async function createCheckout(env, { claim, locale }, fetchImpl = fetch) {
  requireEnabled(env);
  if (!/^[A-Za-z0-9_-]{32,64}$/.test(String(claim || ''))) throw new LicenseError('BAD_REQUEST', 'Invalid claim code');
  const response = await fetchImpl('https://api.lemonsqueezy.com/v1/checkouts', {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.api+json',
      'Content-Type': 'application/vnd.api+json',
      Authorization: `Bearer ${env.LEMONSQUEEZY_API_KEY}`,
    },
    body: JSON.stringify({
      data: {
        type: 'checkouts',
        attributes: {
          checkout_data: { custom: { claim } },
          checkout_options: { locale: typeof locale === 'string' ? locale.slice(0, 5) : undefined },
          product_options: { redirect_url: env.CHECKOUT_DONE_URL || undefined },
        },
        relationships: {
          store: { data: { type: 'stores', id: String(env.LEMONSQUEEZY_STORE_ID) } },
          variant: { data: { type: 'variants', id: String(env.LEMONSQUEEZY_VARIANT_ID) } },
        },
      },
    }),
  });
  if (!response.ok) throw new LicenseError('CHECKOUT_FAILED', `Payment provider answered ${response.status}`, 502);
  const json = await response.json();
  const url = json && json.data && json.data.attributes && json.data.attributes.url;
  if (typeof url !== 'string' || !url.startsWith('https://')) throw new LicenseError('CHECKOUT_FAILED', 'No checkout URL', 502);
  return { url };
}

// Lemon Squeezy signs the raw body: X-Signature = hex HMAC-SHA256.
export async function handleWebhook(db, env, request) {
  requireEnabled(env);
  const raw = new Uint8Array(await request.arrayBuffer());
  const given = enc.encode(String(request.headers.get('X-Signature') || '').toLowerCase());
  const expected = enc.encode(await hmacHex(env.LEMONSQUEEZY_WEBHOOK_SECRET, raw));
  if (!sameBytes(given, expected)) throw new LicenseError('BAD_SIGNATURE', 'Invalid webhook signature', 401);

  const event = JSON.parse(new TextDecoder().decode(raw));
  const name = event && event.meta && event.meta.event_name;
  const order = event && event.data;
  const orderId = order && order.id != null ? String(order.id) : null;
  if (!orderId) return { ignored: true };

  if (name === 'order_created') {
    const attributes = order.attributes || {};
    if (attributes.status !== 'paid') return { ignored: true };
    const custom = (event.meta && event.meta.custom_data) || {};
    const claimCode = /^[A-Za-z0-9_-]{32,64}$/.test(String(custom.claim || '')) ? custom.claim : null;
    try {
      await createLicense(db, env, { plan: 'pro', source: 'purchase', orderId, email: attributes.user_email || null, claim: claimCode });
    } catch (error) {
      // The provider retries webhooks: a second delivery of the same order
      // hits the UNIQUE order column and is not a new license.
      if (/UNIQUE/i.test(String(error && error.message))) return { duplicate: true };
      throw error;
    }
    return { created: true };
  }
  if (name === 'order_refunded') {
    await revokeByOrder(db, env, orderId);
    return { revoked: true };
  }
  return { ignored: true };
}
