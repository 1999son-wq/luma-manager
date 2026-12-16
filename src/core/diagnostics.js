'use strict';
// Error reports for customer support.
//
// The manager keeps a short activity log (installs, updates, errors) in
// <appData>/Logs/manager.log. "Copy error info" puts a plain-text report on
// the clipboard: versions, OS, After Effects installs, plug-in states and the
// last log lines. Nothing is sent anywhere; the customer pastes it themselves.
// The user's name is removed from paths before the text leaves the app.

const fsp = require('node:fs/promises');
const path = require('node:path');

const MAX_LOG_BYTES = 256 * 1024;
const REPORT_LINES = 60;

// Replace the home folder and the account name inside user paths.
function redact(text, { home, user } = {}) {
  let out = String(text);
  const homes = new Set();
  if (home) {
    homes.add(home);
    homes.add(home.replace(/\\/g, '/'));
    homes.add(home.replace(/\//g, '\\'));
  }
  for (const value of [...homes].sort((a, b) => b.length - a.length)) {
    if (value.length > 1) out = out.split(value).join('~');
  }
  // Other spellings of a user folder: /Users/<name>, C:\Users\<name>.
  out = out.replace(/([\\/]Users[\\/])(?!Shared\b|Public\b)[^\\/\s"']+/gi, '$1<user>');
  if (user && user.length > 2) out = out.replace(new RegExp(user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '<user>');
  return out;
}

function createLog(file, { maxBytes = MAX_LOG_BYTES, now = () => new Date() } = {}) {
  let queue = Promise.resolve();

  async function rotate() {
    try {
      const { size } = await fsp.stat(file);
      if (size > maxBytes) await fsp.rename(file, `${file}.1`);
    } catch { /* no log yet */ }
  }

  // Never throws: logging must not break an install.
  function write(event, details = {}) {
    const fields = Object.entries(details)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`);
    const line = `${now().toISOString()} ${event}${fields.length ? ` ${fields.join(' ')}` : ''}`.replace(/[\r\n]+/g, ' ');
    queue = queue.then(async () => {
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await rotate();
      await fsp.appendFile(file, `${line}\n`);
    }).catch(() => {});
    return queue;
  }

  async function tail(count = REPORT_LINES) {
    await queue;
    const read = async (name) => { try { return (await fsp.readFile(name, 'utf8')).split('\n').filter(Boolean); } catch { return []; } };
    const lines = [...(await read(`${file}.1`)), ...(await read(file))];
    return lines.slice(-count);
  }

  return { write, tail, file };
}

function errorDetails(error) {
  if (!error) return {};
  return {
    code: error.code || 'ERROR',
    message: error.message,
    rollback: error.rollbackProblems && error.rollbackProblems.length ? error.rollbackProblems.join(' | ') : undefined,
    ...(error.reason ? { reason: error.reason } : {}),
    ...(Array.isArray(error.folders) && error.folders.length
      ? { folders: error.folders.map((f) => `${f.name || '?'}: ${f.reason || '?'} ${f.path || ''}`.trim()).join(' | ') } : {}),
  };
}

// "After Effects 2026" from a Plug-ins folder path, for short log lines.
function aeLabel(pluginDir) {
  const match = /After Effects (?:\(Beta\)|Beta|\d{4}(?: \(Beta\))?)/i.exec(String(pluginDir));
  return match ? match[0] : String(pluginDir);
}

// The text the customer pastes into an email or message.
function buildReport({ app, os, status, statusError, logLines = [], lastError, redactWith, license }) {
  const lines = [];
  const add = (text = '') => lines.push(text);
  add('LUMA Manager 오류 정보 / error report');
  add(`Time: ${new Date().toISOString()}`);
  add(`LUMA Manager: ${app.version}${app.packaged ? '' : ' (development)'}`);
  add(`Electron: ${app.electron}`);
  add(`OS: ${os.platform} ${os.release} ${os.arch}${os.version ? ` (${os.version})` : ''}`);
  add(`Language: ${app.locale || '-'}`);
  if (lastError) {
    add(`Last error: ${lastError.code || 'ERROR'}${lastError.reason ? ` (${lastError.reason})` : ''}: ${lastError.message || ''}`);
    for (const f of Array.isArray(lastError.folders) ? lastError.folders : []) add(`  - ${f.name || '?'}: ${f.reason || '?'} at ${f.path || '-'}`);
  }
  // The license summary carries no key, only its state.
  if (license) {
    if (!license.enabled) add('License: off');
    else if (!license.registered) add('License: not registered');
    else add(`License: ${license.plan} plan, devices ${license.devices}, token ${license.tokenValid ? 'valid' : 'expired or invalid'} until ${license.tokenExpires || '-'}${license.persisted ? '' : ', not saved (no keychain)'}`);
  }
  add();
  if (status) {
    add(`Catalog serial: ${status.catalogSerial ?? '-'}${status.catalogError ? ` (error: ${status.catalogError.code || ''} ${status.catalogError.message || ''})` : ''}`);
    const cs = status.catalogStatus;
    if (cs) {
      add(`Catalog: ${cs.source || '-'} via ${cs.via || '-'}, verified ${cs.verifiedAt || '-'}, last check ${cs.lastAttemptAt || '-'}`);
      if (cs.error) add(`  last check problem: ${cs.error.code || ''} ${cs.error.message || ''}`);
      if (cs.retry) add(`  next check ${cs.retry.nextAt} (attempt ${cs.retry.attempt} of ${cs.retry.maxAttempts})`);
    }
    add(`After Effects running: ${status.aeRunning ? 'yes' : 'no'}`);
    add('After Effects:');
    if (!status.aeInstalls || !status.aeInstalls.length) add('  (none found)');
    for (const ae of status.aeInstalls || []) add(`  - ${ae.name}: ${ae.pluginDir}`);
    add('Plug-ins:');
    for (const plugin of status.plugins || []) {
      const name = typeof plugin.name === 'string' ? plugin.name : plugin.id;
      const installed = plugin.installedVersion || plugin.externalVersion || '-';
      const extra = plugin.missing && plugin.missing.length ? ` missing=${plugin.missing.length}` : '';
      add(`  - ${name} [${plugin.id}]: ${plugin.status} (installed ${installed}, latest ${plugin.latestVersion || '-'})${extra}`);
      for (const component of Array.isArray(plugin.components) ? plugin.components : []) {
        for (const found of component.found || []) add(`      ${component.name}: ${found.version || 'version unknown'} at ${found.path}`);
      }
      for (const dup of Array.isArray(plugin.duplicates) ? plugin.duplicates : []) add(`      duplicate ${dup.component}: ${dup.version || 'version unknown'} at ${dup.path}`);
    }
  } else if (statusError) {
    add(`Status unavailable: ${statusError.code || 'ERROR'}: ${statusError.message || ''}`);
  }
  add();
  add(`Recent activity (${logLines.length} lines):`);
  for (const line of logLines) add(`  ${line}`);
  const text = lines.join('\n');
  return redactWith ? redact(text, redactWith) : text;
}

module.exports = { createLog, buildReport, redact, errorDetails, aeLabel, MAX_LOG_BYTES };
