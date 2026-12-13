'use strict';
// The app's side of licensing: talks to the license server, keeps the key
// and its signed token on disk (encrypted by the OS: macOS Keychain /
// Windows DPAPI through Electron safeStorage), and identifies this computer
// without sending anything readable about it.
//
// Off unless both a server URL and the server's token public key are set
// (package.json lumaManager.licenseUrl, LICENSE_PUBLIC_KEYS in trust.js).

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const os = require('node:os');

function fail(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

// Stable per computer, but only a hash leaves the machine: the server then
// keys it again with its own secret before storing it.
async function machineId(host) {
  try {
    if (host.key === 'mac') {
      const result = await host.exec('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']);
      const match = /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]{36})"/.exec(result.stdout || '');
      if (match) return match[1];
    } else if (host.key === 'win') {
      const reg = host.path.join(host.paths.systemRoot, 'System32', 'reg.exe');
      const result = await host.exec(reg, ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64']);
      const match = /MachineGuid\s+REG_SZ\s+([0-9A-Fa-f-]{36})/.exec(result.stdout || '');
      if (match) return match[1];
    }
  } catch { /* fall back below */ }
  return null;
}

function createLicenseClient({
  host, serverUrl, publicKeys = [], fetchImpl = globalThis.fetch, appVersion = '',
  storage, // { available(): boolean, encrypt(text): Buffer, decrypt(Buffer): string }
  deviceName = null, // () => string; default: the computer's model, never its name
  pollIntervalMs = 3000,
}) {
  const P = host.path;
  const file = P.join(host.paths.appData, 'license.dat');
  const fallbackIdFile = P.join(host.paths.appData, 'device-id');
  const enabled = Boolean(serverUrl && publicKeys.length);
  let memory = null; // used when the OS offers no encrypted storage
  let deviceId = null;

  async function getDeviceId() {
    if (deviceId) return deviceId;
    let raw = await machineId(host);
    if (!raw) {
      try { raw = (await fsp.readFile(fallbackIdFile, 'utf8')).trim(); } catch { /* first run */ }
      if (!raw) {
        raw = crypto.randomUUID();
        await fsp.mkdir(host.paths.appData, { recursive: true });
        await fsp.writeFile(fallbackIdFile, raw, { mode: 0o600 });
      }
    }
    deviceId = crypto.createHash('sha256').update(`luma-manager-device-v1:${raw}`).digest('hex');
    return deviceId;
  }

  async function load() {
    if (memory) return memory;
    if (!storage || !storage.available()) return null;
    try {
      return JSON.parse(storage.decrypt(await fsp.readFile(file)));
    } catch {
      return null;
    }
  }

  async function save(data) {
    if (!storage || !storage.available()) { memory = data; return; }
    await fsp.mkdir(host.paths.appData, { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(temporary, storage.encrypt(JSON.stringify(data)), { mode: 0o600 });
    await fsp.rename(temporary, file);
  }

  async function clear() {
    memory = null;
    await fsp.rm(file, { force: true });
  }

  async function call(method, route, body) {
    let response;
    try {
      response = await fetchImpl(new URL(route, serverUrl).href, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
        cache: 'no-store',
      });
    } catch (error) {
      throw fail('LICENSE_OFFLINE', `License server unreachable: ${error.message}`);
    }
    let json = null;
    try { json = await response.json(); } catch { /* not JSON */ }
    if (!response.ok) {
      const e = (json && json.error) || {};
      throw fail(e.code || 'LICENSE_SERVER_ERROR', e.message || `License server answered ${response.status}`, { devices: e.devices, maxDevices: e.maxDevices });
    }
    return json;
  }

  // The signed token lets the app trust its license while offline.
  function verifyToken(token) {
    if (typeof token !== 'string' || !token.includes('.')) return null;
    const [body, signature] = token.split('.');
    const ok = publicKeys.some((pem) => {
      try { return crypto.verify(null, Buffer.from(body), pem, Buffer.from(signature, 'base64url')); } catch { return false; }
    });
    if (!ok) return null;
    try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  }

  // What the device list shows. The computer's own name often holds the
  // owner's name ("Yoon's MacBook Pro"), so only the model is sent.
  async function modelName() {
    if (deviceName) return String(deviceName() || '');
    if (host.key === 'mac') {
      try {
        const result = await host.exec('/usr/sbin/sysctl', ['-n', 'hw.model']);
        const model = (result.stdout || '').trim();
        if (/^[A-Za-z0-9,]{2,40}$/.test(model)) return `Mac (${model})`;
      } catch { /* fall through */ }
      return 'Mac';
    }
    if (host.key === 'win') return `Windows PC (${os.arch()})`;
    return 'Computer';
  }

  const deviceBody = async () => ({
    deviceId: await getDeviceId(),
    deviceName: (await modelName()).slice(0, 80),
    platform: host.key || 'other',
    appVersion,
  });

  async function remember(key, result) {
    const claims = verifyToken(result.token);
    if (!claims) throw fail('LICENSE_TOKEN_INVALID', 'The license server answered with a token this app does not trust');
    const data = { key, token: result.token, license: result.license, devices: result.devices, checkedAt: Date.now() };
    await save(data);
    return data;
  }

  function view(data, extra = {}) {
    if (!data || !data.key) return { enabled, registered: false, ...extra };
    const claims = verifyToken(data.token);
    const now = Math.floor(Date.now() / 1000);
    return {
      enabled,
      registered: true,
      valid: Boolean(claims && claims.exp > now),
      key: data.key,
      plan: data.license.plan,
      maxDevices: data.license.maxDevices,
      devices: data.devices,
      expiresAt: claims ? claims.exp : null,
      persisted: !memory,
      ...extra,
    };
  }

  async function config() {
    try {
      return await call('GET', '/v1/config');
    } catch (error) {
      return { testKeys: false, payments: false, maxDevices: 2, error: { code: error.code, message: error.message } };
    }
  }

  // Status for the window. With refresh, also asks the server, so a device
  // freed from the other computer or a revoked key shows up.
  async function status({ refresh = false } = {}) {
    if (!enabled) return { enabled: false, registered: false };
    let data = await load();
    let notice = null;
    if (data && data.key && refresh) {
      try {
        data = await remember(data.key, await call('POST', '/v1/validate', { key: data.key, ...(await deviceBody()) }));
      } catch (error) {
        if (['NOT_ACTIVATED', 'REVOKED', 'UNKNOWN_KEY'].includes(error.code)) {
          await clear();
          data = null;
          notice = { code: error.code, message: error.message };
        } else {
          notice = { code: error.code, message: error.message }; // offline: keep the stored token
        }
      }
    }
    return view(data, { config: data && data.key ? undefined : await config(), notice });
  }

  // agreed: the version of the terms and privacy policy the user accepted
  // in the app (from legal()); the server records it.
  const agreement = (agreed) => (typeof agreed === 'string' && agreed ? { agreed: agreed.slice(0, 20) } : {});

  async function activate(keyInput, agreed) {
    if (!enabled) throw fail('LICENSE_DISABLED', 'Licensing is not enabled');
    const key = String(keyInput || '').trim();
    const result = await call('POST', '/v1/activate', { key, ...(await deviceBody()), ...agreement(agreed) });
    return view(await remember(normalize(key), result));
  }

  async function generateTestKey(agreed) {
    if (!enabled) throw fail('LICENSE_DISABLED', 'Licensing is not enabled');
    const { key } = await call('POST', '/v1/licenses/test', agreement(agreed));
    return { ...(await activate(key, agreed)), created: true };
  }

  // The terms of use and privacy policy, as plain text blocks to show in the app.
  async function legal() {
    if (!enabled) throw fail('LICENSE_DISABLED', 'Licensing is not enabled');
    return call('GET', '/v1/legal');
  }

  // Download level of each plug-in, for grouping the list. Not needed to
  // install anything: on failure the list is simply not grouped.
  async function plans() {
    if (!enabled) return { plugins: {} };
    const result = await call('GET', '/v1/plans');
    const plugins = {};
    if (result && result.plugins && typeof result.plugins === 'object') {
      for (const [id, level] of Object.entries(result.plugins)) {
        if (typeof id === 'string' && ['free', 'license', 'pro'].includes(level)) plugins[id] = level;
      }
    }
    return { plugins };
  }

  async function deactivate(activationId) {
    const data = await load();
    const key = data ? data.key : null;
    if (!key) throw fail('NOT_REGISTERED', 'No license on this computer');
    const result = await call('POST', '/v1/deactivate', activationId ? { key, activationId: String(activationId) } : { key, ...(await deviceBody()) });
    if (!result.devices.some((d) => d.current)) {
      await clear();
      return view(null, { config: await config() });
    }
    const updated = { ...data, devices: result.devices };
    await save(updated);
    return view(updated);
  }

  // Frees a slot of a key that is not registered here yet (the "already on
  // two computers" screen), then registers this computer.
  async function freeAndActivate(keyInput, activationId, agreed) {
    await call('POST', '/v1/deactivate', { key: String(keyInput || '').trim(), activationId: String(activationId) });
    return activate(keyInput, agreed);
  }

  // In-app purchase: open the returned URL in the browser, then poll claim().
  async function startCheckout(locale, agreed) {
    const claim = crypto.randomBytes(24).toString('base64url');
    const { url } = await call('POST', '/v1/checkout', { claim, locale });
    const data = (await load()) || {};
    await save({ ...data, pendingClaim: claim, pendingAgreed: agreement(agreed).agreed });
    return { url };
  }

  async function claimPurchase({ attempts = 100 } = {}) {
    const data = await load();
    const claim = data && data.pendingClaim;
    if (!claim) throw fail('NO_PURCHASE', 'No purchase in progress');
    for (let i = 0; i < attempts; i++) {
      const result = await call('POST', '/v1/claim', { claim });
      if (!result.pending) {
        const activated = await activate(result.key, data.pendingAgreed);
        return { ...activated, purchased: true };
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
    throw fail('PURCHASE_PENDING', 'The payment has not arrived yet');
  }

  // The license token for downloads from the license server itself.
  async function downloadHeaders(url, { kind } = {}) {
    if (!enabled) return {};
    let target;
    try { target = new URL(url); } catch { return {}; }
    if (target.origin !== new URL(serverUrl).origin) return {};
    const headers = { 'X-Luma-Kind': kind === 'update' ? 'update' : 'install' };
    let data = await load();
    const claims = data && verifyToken(data.token);
    // Renew a token that ends within a day; offline, the old one is tried.
    if (data && data.key && (!claims || claims.exp * 1000 - Date.now() < 86400000)) {
      try { await status({ refresh: true }); data = await load(); } catch { /* keep the old token */ }
    }
    if (data && data.token) headers.Authorization = `Bearer ${data.token}`;
    return headers;
  }

  // For the support report: never the key itself.
  async function summary() {
    if (!enabled) return { enabled: false };
    const data = await load();
    if (!data || !data.key) return { enabled: true, registered: false };
    const claims = verifyToken(data.token);
    return {
      enabled: true, registered: true, plan: data.license.plan, devices: `${data.devices.length}/${data.license.maxDevices}`,
      tokenValid: Boolean(claims && claims.exp > Date.now() / 1000), tokenExpires: claims ? new Date(claims.exp * 1000).toISOString().slice(0, 10) : null,
      persisted: !memory,
    };
  }

  return { enabled, status, activate, downloadHeaders, summary, legal, plans, generateTestKey, deactivate, freeAndActivate, startCheckout, claimPurchase, verifyToken, getDeviceId };
}

// Same rules as the server: case, spaces and dashes do not matter.
function normalize(input) {
  const raw = String(input || '').toUpperCase().replace(/[\s-]/g, '');
  const body = (raw.startsWith('LUMA') ? raw.slice(4) : raw).replace(/O/g, '0').replace(/[IL]/g, '1');
  return /^[0-9A-HJKMNP-TV-Z]{20}$/.test(body)
    ? `LUMA-${body.slice(0, 5)}-${body.slice(5, 10)}-${body.slice(10, 15)}-${body.slice(15, 20)}`
    : String(input || '').trim();
}

module.exports = { createLicenseClient, machineId };
