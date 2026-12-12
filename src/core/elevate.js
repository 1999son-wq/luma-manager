'use strict';
// Runs privileged.js with administrator rights for one plan.
//
// macOS: osascript "do shell script ... with administrator privileges" runs
//   the app binary in Node mode (ELECTRON_RUN_AS_NODE) on privileged.js.
// Windows: PowerShell Start-Process -Verb RunAs starts the app with
//   --luma-privileged-plan; main.js runs the plan and exits before any window.

const fsp = require('node:fs/promises');
const crypto = require('node:crypto');

function elevationError(code, message) {
  return Object.assign(new Error(message), { code });
}

async function runElevated(host, ops, { execPath, helperPath, appArgs = [], prompt, workDir }) {
  const P = host.path;
  await fsp.mkdir(workDir, { recursive: true });
  const planFile = P.join(workDir, `plan-${crypto.randomBytes(6).toString('hex')}.json`);
  const resultFile = `${planFile}.result.json`;
  await fsp.writeFile(planFile, JSON.stringify({ ops }));
  try {
    let launched;
    if (host.key === 'mac') {
      const script = [
        'on run argv',
        'do shell script "ELECTRON_RUN_AS_NODE=1 " & quoted form of item 1 of argv & " " & quoted form of item 2 of argv & " " & quoted form of item 3 of argv with prompt (item 4 of argv) with administrator privileges',
        'end run',
      ];
      launched = await host.exec('/usr/bin/osascript', [...script.flatMap((line) => ['-e', line]), execPath, helperPath, planFile, prompt]);
      if (launched.code !== 0 && /-128/.test(launched.stderr)) throw elevationError('USER_CANCELLED', 'Administrator authorization was cancelled');
    } else if (host.key === 'win') {
      const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
      const argumentList = [...appArgs, '--luma-privileged-plan', planFile].map((arg) => `"${arg}"`).join(' ');
      const command = `try { $p = Start-Process -FilePath ${quote(execPath)} -ArgumentList ${quote(argumentList)} -Verb RunAs -Wait -PassThru; exit $p.ExitCode } catch { exit 1223 }`;
      launched = await host.exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')]);
      if (launched.code === 1223) throw elevationError('USER_CANCELLED', 'Administrator authorization was cancelled');
    } else {
      throw elevationError('UNSUPPORTED', 'Administrator installation is only available on macOS and Windows');
    }
    let result;
    try { result = JSON.parse(await fsp.readFile(resultFile, 'utf8')); } catch {
      throw elevationError('ELEVATION_FAILED', `Administrator step did not run. ${launched.stderr.trim()}`.trim());
    }
    if (!result.ok) {
      const error = elevationError('PRIVILEGED_FAILED', result.message);
      error.rollbackProblems = result.rollbackProblems;
      throw error;
    }
  } finally {
    await fsp.rm(planFile, { force: true });
    await fsp.rm(resultFile, { force: true });
  }
}

module.exports = { runElevated };
