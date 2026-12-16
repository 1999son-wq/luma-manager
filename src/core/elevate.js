'use strict';
// Runs privileged.js with administrator rights for one request.
//
// macOS: osascript "do shell script ... with administrator privileges" runs
//   the app binary in Node mode on privileged.js, through `env -i` so no
//   variable from the user's session (NODE_OPTIONS, DYLD_*, ...) reaches it.
// Windows: PowerShell Start-Process -Verb RunAs starts the app with
//   --luma-privileged-request; main.js handles it before any window opens.
//
// The request file only says what to do; the helper re-verifies everything
// in it. The result comes back through the helper's own secured folder
// (systemData/Results), named by a random nonce, never through a file the
// user could redirect.

const fsp = require('node:fs/promises');
const crypto = require('node:crypto');

function elevationError(code, message) {
  return Object.assign(new Error(message), { code });
}

async function readResult(host, nonce) {
  const dir = host.path.join(host.paths.systemData, 'Results');
  let names = [];
  try { names = await fsp.readdir(dir); } catch { return null; }
  const name = names.find((n) => n.endsWith(`-${nonce}.json`));
  if (!name) return null;
  try { return JSON.parse(await fsp.readFile(host.path.join(dir, name), 'utf8')); } catch { return null; }
}

async function runElevated(host, request, { execPath, helperPath, appArgs = [], prompt, workDir }) {
  const P = host.path;
  await fsp.mkdir(workDir, { recursive: true });
  const nonce = crypto.randomBytes(16).toString('hex');
  const requestFile = P.join(workDir, `request-${nonce}.json`);
  await fsp.writeFile(requestFile, JSON.stringify({ ...request, nonce }), { flag: 'wx', mode: 0o600 });
  try {
    let launched;
    if (host.key === 'mac') {
      const script = [
        'on run argv',
        'do shell script "/usr/bin/env -i ELECTRON_RUN_AS_NODE=1 " & quoted form of item 1 of argv & " " & quoted form of item 2 of argv & " " & quoted form of item 3 of argv with prompt (item 4 of argv) with administrator privileges',
        'end run',
      ];
      launched = await host.exec('/usr/bin/osascript', [...script.flatMap((line) => ['-e', line]), execPath, helperPath, requestFile, prompt]);
      if (launched.code !== 0 && /-128/.test(launched.stderr)) throw elevationError('USER_CANCELLED', 'Administrator authorization was cancelled');
    } else if (host.key === 'win') {
      const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
      const argumentList = [...appArgs, '--luma-privileged-request', requestFile].map((arg) => `"${arg}"`).join(' ');
      const command = `try { $p = Start-Process -FilePath ${quote(execPath)} -ArgumentList ${quote(argumentList)} -Verb RunAs -Wait -PassThru; exit $p.ExitCode } catch { exit 1223 }`;
      const powershell = P.join(host.paths.systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      launched = await host.exec(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')]);
      if (launched.code === 1223) throw elevationError('USER_CANCELLED', 'Administrator authorization was cancelled');
    } else {
      throw elevationError('UNSUPPORTED', 'Administrator installation is only available on macOS and Windows');
    }
    const result = await readResult(host, nonce);
    if (!result) throw elevationError('ELEVATION_FAILED', `Administrator step did not run. ${(launched.stderr || '').trim()}`.trim());
    if (!result.ok) {
      const passThrough = result.code === 'AE_FOLDER_PERMISSIONS' || result.code === 'AE_FOLDER_UNSAFE';
      const code = passThrough ? result.code : result.code === 'REFUSED' || result.code === 'UNSAFE_PATH' ? 'PRIVILEGED_REFUSED' : 'PRIVILEGED_FAILED';
      const error = elevationError(code, result.message);
      error.rollbackProblems = result.rollbackProblems;
      if (passThrough) {
        error.reason = typeof result.reason === 'string' ? result.reason : null;
        error.folders = Array.isArray(result.folders) ? result.folders : [];
      }
      throw error;
    }
    return result;
  } finally {
    await fsp.rm(requestFile, { force: true });
  }
}

module.exports = { runElevated, readResult };
