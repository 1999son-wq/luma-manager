// Cryptography for the license server. Web Crypto only, so the same code
// runs in Cloudflare Workers and in Node (tests).
//
// Secrets (wrangler secret put …), never in the repository:
//   HASH_PEPPER          32+ random bytes, base64. Keys the one-way HMACs.
//   DATA_KEY             32 random bytes, base64. AES-256-GCM for *_enc columns.
//   TOKEN_SIGNING_KEY    Ed25519 private key, PKCS#8 base64. Signs license tokens.

const enc = new TextEncoder();
const dec = new TextDecoder();

export const b64 = {
  encode: (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))),
  decode: (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0)),
};
export const b64url = {
  encode: (bytes) => b64.encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  decode: (text) => b64.decode(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4)),
};

function secretBytes(env, name, min = 32) {
  const value = env[name];
  if (!value) throw Object.assign(new Error(`Server secret ${name} is not set`), { code: 'SERVER_MISCONFIGURED', status: 500 });
  const bytes = b64.decode(value);
  if (bytes.length < min) throw Object.assign(new Error(`Server secret ${name} is too short`), { code: 'SERVER_MISCONFIGURED', status: 500 });
  return bytes;
}

const keyCache = new WeakMap();
async function cached(env, name, make) {
  let entry = keyCache.get(env);
  if (!entry) keyCache.set(env, (entry = {}));
  if (!entry[name]) entry[name] = make();
  return entry[name];
}

// One-way, keyed: equal inputs give equal outputs, so values can be looked
// up, but without HASH_PEPPER nothing can be tested against the table.
export async function mac(env, purpose, value) {
  const key = await cached(env, 'mac', () => crypto.subtle.importKey('raw', secretBytes(env, 'HASH_PEPPER'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']));
  const signature = await crypto.subtle.sign('HMAC', key, enc.encode(`${purpose}\u0000${value}`));
  return b64url.encode(signature);
}

const dataKey = (env) => cached(env, 'data', () => crypto.subtle.importKey('raw', secretBytes(env, 'DATA_KEY'), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']));

// "k1.<iv>.<ciphertext>". The column name is bound in as associated data,
// so a value copied into another column does not decrypt.
export async function seal(env, column, value) {
  if (value == null) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = enc.encode(typeof value === 'string' ? value : JSON.stringify(value));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(column) }, await dataKey(env), data);
  return `k1.${b64url.encode(iv)}.${b64url.encode(ct)}`;
}

export async function open(env, column, sealed, { json = false } = {}) {
  if (sealed == null) return null;
  const [version, iv, ct] = String(sealed).split('.');
  if (version !== 'k1' || !iv || !ct) throw new Error('Unknown sealed value');
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64url.decode(iv), additionalData: enc.encode(column) }, await dataKey(env), b64url.decode(ct));
  const text = dec.decode(plain);
  return json ? JSON.parse(text) : text;
}

// License keys: LUMA-XXXXX-XXXXX-XXXXX-XXXXX, 100 random bits in Crockford
// base32 (no I, L, O, U, so nothing is misread when typed).
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export function newLicenseKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  const chars = Array.from(bytes, (b) => ALPHABET[b & 31]).join('');
  return `LUMA-${chars.slice(0, 5)}-${chars.slice(5, 10)}-${chars.slice(10, 15)}-${chars.slice(15, 20)}`;
}

// Accepts lower case, spaces, missing dashes and the usual look-alikes.
export function normalizeKey(input) {
  const raw = String(input || '').toUpperCase().replace(/[\s-]/g, '');
  const body = (raw.startsWith('LUMA') ? raw.slice(4) : raw).replace(/O/g, '0').replace(/[IL]/g, '1');
  if (!/^[0-9A-HJKMNP-TV-Z]{20}$/.test(body)) return null;
  return `LUMA-${body.slice(0, 5)}-${body.slice(5, 10)}-${body.slice(10, 15)}-${body.slice(15, 20)}`;
}

export const randomId = (prefix) => `${prefix}_${b64url.encode(crypto.getRandomValues(new Uint8Array(12)))}`;

// Signed license token: "<payload b64url>.<Ed25519 signature b64url>". The
// manager checks it with the public key it ships with, so it keeps working
// offline until `exp`.
const signingKey = (env) => cached(env, 'sign', () => crypto.subtle.importKey('pkcs8', b64.decode(env.TOKEN_SIGNING_KEY || ''), { name: 'Ed25519' }, false, ['sign']));

export async function signToken(env, payload) {
  if (!env.TOKEN_SIGNING_KEY) throw Object.assign(new Error('Server secret TOKEN_SIGNING_KEY is not set'), { code: 'SERVER_MISCONFIGURED', status: 500 });
  const body = b64url.encode(enc.encode(JSON.stringify(payload)));
  const signature = await crypto.subtle.sign({ name: 'Ed25519' }, await signingKey(env), enc.encode(body));
  return `${body}.${b64url.encode(signature)}`;
}

// Constant-time comparison for webhook signatures.
export function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function hmacHex(secret, body) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, typeof body === 'string' ? enc.encode(body) : body));
  return Array.from(signature, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Checks a token this server signed. TOKEN_PUBLIC_KEY (a plain var, SPKI
// base64) is the public half of TOKEN_SIGNING_KEY.
const verifyKey = (env) => cached(env, 'verify', () => crypto.subtle.importKey('spki', b64.decode(env.TOKEN_PUBLIC_KEY || ''), { name: 'Ed25519' }, false, ['verify']));

export async function verifyToken(env, token) {
  if (!env.TOKEN_PUBLIC_KEY || typeof token !== 'string') return null;
  const [body, signature] = token.split('.');
  if (!body || !signature) return null;
  try {
    const ok = await crypto.subtle.verify({ name: 'Ed25519' }, await verifyKey(env), b64url.decode(signature), enc.encode(body));
    return ok ? JSON.parse(dec.decode(b64url.decode(body))) : null;
  } catch {
    return null;
  }
}
