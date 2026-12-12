'use strict';
// Operations that need administrator rights (AE's own Plug-ins folders).
//
// The app writes a plan file and starts this module elevated, once per
// install: macOS asks for the password via osascript, Windows shows UAC.
// The elevated side does not trust the plan's paths: it re-detects After
// Effects itself and only accepts destinations directly inside a detected
// Plug-ins folder and backups inside the manager's system data folder.

const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHost } = require('./host');
const { applyOps, pruneBackups } = require('./ops');

function isInside(P, parent, child) {
  const relative = P.relative(parent, child);
  return Boolean(relative) && !relative.startsWith('..') && !P.isAbsolute(relative);
}

async function validatePlan(host, plan) {
  const P = host.path;
  if (!plan || !Array.isArray(plan.ops) || !plan.ops.length) throw new Error('Empty plan');
  const pluginDirs = (await host.findAfterEffects()).map((ae) => P.resolve(ae.pluginDir));
  const backupRoot = P.join(host.paths.systemData, 'Backups');
  for (const op of plan.ops) {
    if (!['install', 'remove'].includes(op.kind)) throw new Error(`Refused operation ${op.kind}`);
    const dest = P.resolve(String(op.dest || ''));
    const name = P.basename(dest);
    if (!pluginDirs.includes(P.dirname(dest)) || !name || name.startsWith('.')) throw new Error(`Refused destination ${op.dest}`);
    if (!isInside(P, backupRoot, P.resolve(String(op.backupDir || '')))) throw new Error(`Refused backup folder ${op.backupDir}`);
    if (op.kind === 'install') {
      const stat = await fsp.lstat(op.source);
      if (stat.isSymbolicLink()) throw new Error(`Refused source ${op.source}`);
    }
  }
}

async function runPlanFile(planFile, hostOptions) {
  const resultFile = `${planFile}.result.json`;
  let result;
  try {
    const host = createHost(hostOptions);
    const plan = JSON.parse(await fsp.readFile(planFile, 'utf8'));
    await validatePlan(host, plan);
    await applyOps(host, plan.ops);
    // Backups are <systemData>/Backups/<plug-in id>/<stamp>/<n>: keep the newest few per plug-in.
    const P = host.path;
    for (const dir of new Set(plan.ops.map((op) => P.dirname(P.dirname(P.resolve(op.backupDir)))))) {
      if (P.dirname(dir) === P.join(host.paths.systemData, 'Backups')) await pruneBackups(host, dir);
    }
    result = { ok: true };
  } catch (error) {
    result = { ok: false, message: error.message, rollbackProblems: error.rollbackProblems || [] };
  }
  await fsp.writeFile(resultFile, JSON.stringify(result));
  return result;
}

module.exports = { runPlanFile, validatePlan };

// Entry point when started as `ELECTRON_RUN_AS_NODE=1 <app> privileged.js <plan>`.
if (require.main === module) {
  const planFile = process.argv[2];
  if (!planFile || !path.isAbsolute(planFile)) process.exit(2);
  runPlanFile(planFile).then((result) => process.exit(result.ok ? 0 : 1), () => process.exit(1));
}
