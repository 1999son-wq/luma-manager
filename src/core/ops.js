'use strict';
// File operations with backup and rollback. The same code runs in the app
// (per-user folders) and in the elevated helper (AE Plug-ins folders).
//
//   { kind: 'install', source, dest, backupDir, stageDir? }  replace dest with a copy of source
//   { kind: 'remove',  dest, backupDir }          move dest into backupDir
//
// An op may carry `verify` (async, throws to stop): the elevated helper uses
// it to re-check the destination folder right before the change and again
// right before the final rename.
//
// An existing dest is never deleted: it is moved into backupDir. New files are
// staged outside Adobe's scan folders first, so a failed copy cannot leave a
// half-written plug-in that AE would try to load.

const fsp = require('node:fs/promises');

async function exists(target) {
  try { await fsp.lstat(target); return true; } catch { return false; }
}

async function move(host, from, to) {
  try {
    await fsp.rename(from, to);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    await host.copyTree(from, to);
    await fsp.rm(from, { recursive: true, force: true });
  }
}

async function applyOne(host, op) {
  const P = host.path;
  const entry = { op, backup: null, created: false };
  if (op.verify) await op.verify();
  if (op.kind === 'install') {
    const parent = P.dirname(op.dest);
    await fsp.mkdir(parent, { recursive: true });
    // Staged beside the parent so Adobe never scans a half-copied plug-in;
    // an app is staged in its own folder (the parent of /Applications is
    // the read-only system root).
    const stage = await fsp.mkdtemp(P.join(op.stageDir || P.dirname(parent), '.luma-stage-'));
    try {
      await host.copyTree(op.source, P.join(stage, 'payload'));
      if (op.verify) await op.verify();
      if (await exists(op.dest)) {
        await fsp.mkdir(op.backupDir, { recursive: true });
        entry.backup = P.join(op.backupDir, P.basename(op.dest));
        await move(host, op.dest, entry.backup);
      }
      await fsp.rename(P.join(stage, 'payload'), op.dest);
      entry.created = true;
    } catch (error) {
      if (entry.backup && !(await exists(op.dest))) await move(host, entry.backup, op.dest).catch(() => {});
      throw error;
    } finally {
      await fsp.rm(stage, { recursive: true, force: true });
    }
  } else if (op.kind === 'remove') {
    if (await exists(op.dest)) {
      await fsp.mkdir(op.backupDir, { recursive: true });
      entry.backup = P.join(op.backupDir, P.basename(op.dest));
      await move(host, op.dest, entry.backup);
    }
  } else {
    throw new Error(`Unknown operation ${op.kind}`);
  }
  return entry;
}

// Undo applied operations, newest first. Errors are collected, not thrown,
// so one stuck file does not stop the rest from being restored.
async function rollback(host, journal) {
  const problems = [];
  for (const entry of [...journal].reverse()) {
    try {
      if (entry.created) await fsp.rm(entry.op.dest, { recursive: true, force: true });
      if (entry.backup) await move(host, entry.backup, entry.op.dest);
    } catch (error) {
      problems.push(`${entry.op.dest}: ${error.message}${entry.backup ? ` (backup: ${entry.backup})` : ''}`);
    }
  }
  return problems;
}

async function applyOps(host, ops, { onStep } = {}) {
  const journal = [];
  for (const op of ops) {
    try {
      journal.push(await applyOne(host, op));
      if (onStep) onStep(op);
    } catch (error) {
      const problems = await rollback(host, journal);
      error.rollbackProblems = problems;
      error.failedPath = op.dest;
      throw error;
    }
  }
  return journal;
}

// Keep the newest `keep` backup folders of one plug-in.
async function pruneBackups(host, dir, keep = 3) {
  let entries;
  // Links are never followed or deleted through (a planted link could point
  // anywhere); only real folders count as backups.
  try { entries = (await fsp.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name); } catch { return; }
  entries.sort().reverse();
  for (const name of entries.slice(keep)) await fsp.rm(host.path.join(dir, name), { recursive: true, force: true }).catch(() => {});
}

module.exports = { applyOps, rollback, pruneBackups, exists };
