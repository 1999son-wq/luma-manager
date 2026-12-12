'use strict';
// Path checks for code running with administrator rights. A same-user
// attacker can plant symlinks (macOS) or junctions (Windows; Node reports
// them as symlinks) in any folder the user can write, so the elevated side
// only touches paths whose every component is a real folder it has checked.

const fsp = require('node:fs/promises');

function safetyError(message) {
  return Object.assign(new Error(message), { code: 'UNSAFE_PATH' });
}

const same = (host, a, b) => (host.key === 'win' ? a.toLowerCase() === b.toLowerCase() : a === b);

// `target` must exist and resolve to itself: no symlink or junction anywhere
// along the path.
async function assertRealPath(host, target) {
  const P = host.path;
  const resolved = P.resolve(target);
  let real;
  try { real = await fsp.realpath(resolved); } catch { throw safetyError(`Missing folder: ${resolved}`); }
  if (!same(host, real, resolved)) throw safetyError(`Folder is redirected by a link: ${resolved}`);
  return resolved;
}

// No symlinks or junctions anywhere below `dir`.
async function assertNoLinks(host, dir) {
  const P = host.path;
  const walk = async (current) => {
    for (const entry of await fsp.readdir(current, { withFileTypes: true })) {
      const full = P.join(current, entry.name);
      if (entry.isSymbolicLink()) throw safetyError(`Unexpected link: ${full}`);
      if (entry.isDirectory()) await walk(full);
    }
  };
  await walk(dir);
}

// macOS: owned by root and not writable by group or others.
async function assertRootOwned(host, target, { allowGroupWrite = false } = {}) {
  if (host.key !== 'mac' || host.root) return;
  const stat = await fsp.lstat(target);
  if (stat.uid !== 0) throw safetyError(`Not owned by root: ${target}`);
  if (stat.mode & (allowGroupWrite ? 0o002 : 0o022)) throw safetyError(`Writable by other users: ${target}`);
}

// The manager's system folder (backups, work files, results). Created by the
// elevated helper itself and locked down before anything is written into it.
async function secureSystemData(host) {
  const P = host.path;
  const dir = P.resolve(host.paths.systemData);
  await assertRealPath(host, P.dirname(dir));
  let exists = true;
  try {
    const stat = await fsp.lstat(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw safetyError(`Unexpected item at ${dir}`);
  } catch (error) {
    if (error.code === 'UNSAFE_PATH') throw error;
    exists = false;
  }
  if (!exists) await fsp.mkdir(dir, { mode: 0o755 });
  if (host.key === 'mac') {
    await assertRootOwned(host, dir);
  } else if (host.key === 'win' && !host.root) {
    // %ProgramData% lets Users create folders and inherit write access.
    // Refuse anything an attacker could have prepared, then reset the ACL:
    // Administrators and SYSTEM full control, Users read only.
    await assertNoLinks(host, dir);
    const icacls = P.join(host.paths.systemRoot, 'System32', 'icacls.exe');
    const owner = await host.exec(icacls, [dir, '/setowner', '*S-1-5-32-544', '/T', '/C', '/Q']);
    const acl = await host.exec(icacls, [dir, '/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-545:(OI)(CI)RX', '/T', '/C', '/Q']);
    if (owner.code !== 0 || acl.code !== 0) throw safetyError(`Could not secure ${dir}`);
  }
  await assertRealPath(host, dir);
  return dir;
}

// A subfolder of a secured folder, created if missing, never a link.
async function secureSubdir(host, parent, name) {
  const P = host.path;
  const dir = P.join(parent, name);
  try {
    const stat = await fsp.lstat(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw safetyError(`Unexpected item at ${dir}`);
  } catch (error) {
    if (error.code === 'UNSAFE_PATH') throw error;
    await fsp.mkdir(dir, { mode: 0o755 });
  }
  return dir;
}

module.exports = { assertRealPath, assertNoLinks, assertRootOwned, secureSystemData, secureSubdir, safetyError };
