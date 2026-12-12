'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createLog, buildReport, redact, errorDetails, aeLabel } = require('../src/core/diagnostics');
const { tempDir } = require('./helpers');

test('user names are removed from paths', () => {
  const mac = redact('/Users/kim/Library/Application Support/LUMA Manager and /Users/Shared/x', { home: '/Users/kim', user: 'kim' });
  assert.equal(mac, '~/Library/Application Support/LUMA Manager and /Users/Shared/x');
  const win = redact('C:\\Users\\Kim Lee\\AppData\\Roaming x C:/Users/Kim Lee/y', { home: 'C:\\Users\\Kim Lee', user: 'Kim Lee' });
  assert.equal(win, '~\\AppData\\Roaming x ~/y');
  // A different account folder that is not the home folder.
  assert.equal(redact('D:\\Users\\other\\file', { home: 'C:\\Users\\me', user: 'me' }), 'D:\\Users\\<user>\\file');
  assert.equal(redact('C:\\Users\\Public\\Documents', {}), 'C:\\Users\\Public\\Documents');
});

test('log keeps recent lines, rotates and never throws', async () => {
  const dir = await tempDir();
  const file = path.join(dir, 'Logs', 'manager.log');
  const log = createLog(file, { maxBytes: 200 });
  for (let i = 0; i < 20; i += 1) log.write('install start', { id: `plugin-${i}`, note: 'two\nlines' });
  const lines = await log.tail(5);
  assert.equal(lines.length, 5);
  assert.match(lines.at(-1), /install start id=plugin-19 note=two lines$/);
  assert.ok(fs.existsSync(`${file}.1`), 'old lines moved aside');
  assert.ok(fs.statSync(file).size < 400);
  // An unwritable location is ignored.
  await createLog(path.join(dir, 'Logs', 'manager.log', 'nested.log')).write('x');
});

test('report lists versions, plug-ins and recent activity without the user name', () => {
  const error = Object.assign(new Error('EPERM C:\\Users\\kim\\AppData\\x'), { code: 'PRIVILEGED_FAILED', rollbackProblems: ['a'] });
  assert.deepEqual(errorDetails(error), { code: 'PRIVILEGED_FAILED', message: 'EPERM C:\\Users\\kim\\AppData\\x', rollback: 'a' });
  const text = buildReport({
    app: { version: '0.1.5', electron: '45.0.0', packaged: true, locale: 'ko' },
    os: { platform: 'win32', release: '10.0.26100', arch: 'x64', version: 'Windows 11 Pro' },
    status: {
      catalogSerial: 14, aeRunning: false,
      aeInstalls: [{ name: 'After Effects 2026', pluginDir: 'C:\\Program Files\\Adobe\\Adobe After Effects 2026\\Support Files\\Plug-ins' }],
      plugins: [{ id: 'luma-color', name: 'LUMA Color', status: 'installed', installedVersion: '1.0.13', latestVersion: '1.0.13' }],
    },
    lastError: { code: 'PRIVILEGED_FAILED', message: error.message },
    logLines: ['2026-12-12T00:00:00.000Z install start id=luma-color'],
    redactWith: { home: 'C:\\Users\\kim', user: 'kim' },
  });
  assert.match(text, /LUMA Manager: 0\.1\.5/);
  assert.match(text, /OS: win32 10\.0\.26100 x64 \(Windows 11 Pro\)/);
  assert.match(text, /Catalog serial: 14/);
  assert.match(text, /After Effects 2026: C:\\Program Files/);
  assert.match(text, /LUMA Color \[luma-color\]: installed \(installed 1\.0\.13, latest 1\.0\.13\)/);
  assert.match(text, /Last error: PRIVILEGED_FAILED: EPERM ~\\AppData\\x/);
  assert.match(text, /install start id=luma-color/);
  assert.doesNotMatch(text, /kim/);
});

test('log lines name After Effects by version', () => {
  assert.equal(aeLabel('C:\\Program Files\\Adobe\\Adobe After Effects 2026\\Support Files\\Plug-ins'), 'After Effects 2026');
  assert.equal(aeLabel('/Applications/Adobe After Effects (Beta)/Plug-ins'), 'After Effects (Beta)');
  assert.equal(aeLabel('/elsewhere/Plug-ins'), '/elsewhere/Plug-ins');
});
