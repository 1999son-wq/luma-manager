'use strict';
// Path checks for code running with administrator rights. A same-user
// attacker can plant symlinks (macOS) or junctions (Windows; Node reports
// them as symlinks) in any folder the user can write, so the elevated side
// only touches paths whose every component is a real folder it has checked.

const fsp = require('node:fs/promises');

// `reason` says why (see the reason codes below); callers that report to the
// UI pass it on, so a permission problem is not shown as a generic refusal.
function safetyError(message, reason = 'unsafe', target = null) {
  return Object.assign(new Error(message), { code: 'UNSAFE_PATH', reason, path: target });
}

// Reasons a folder is refused (also used in the UI contract):
//   not-root-owned, group-writable, other-writable, acl-writable,
//   linked, missing, changed, not-after-effects
const ADMIN_GID = 80; // macOS "admin" group


const same = (host, a, b) => (host.key === 'win' ? a.toLowerCase() === b.toLowerCase() : a === b);

// `target` must exist and resolve to itself: no symlink or junction anywhere
// along the path.
async function assertRealPath(host, target) {
  const P = host.path;
  const resolved = P.resolve(target);
  let real;
  try { real = await fsp.realpath(resolved); } catch { throw safetyError(`Missing folder: ${resolved}`, 'missing', resolved); }
  if (!same(host, real, resolved)) throw safetyError(`Folder is redirected by a link: ${resolved}`, 'linked', resolved);
  return resolved;
}

// No symlinks or junctions anywhere below `dir`.
async function assertNoLinks(host, dir) {
  const P = host.path;
  const walk = async (current) => {
    for (const entry of await fsp.readdir(current, { withFileTypes: true })) {
      const full = P.join(current, entry.name);
      if (entry.isSymbolicLink()) throw safetyError(`Unexpected link: ${full}`, 'linked', full);
      if (entry.isDirectory()) await walk(full);
    }
  };
  await walk(dir);
}

// Owner, group and mode of `target` for the ownership checks. On a real Mac
// this is lstat. A test host (host.root set) has no real root-owned files: it
// may describe them with host.safetyStat (see createHost's `ownership`);
// without one the ownership checks are skipped there, as before.
async function ownershipOf(host, target) {
  const stat = await fsp.lstat(target);
  if (!host.root) return { uid: stat.uid, gid: stat.gid, mode: stat.mode, dev: stat.dev, ino: stat.ino };
  if (typeof host.safetyStat !== 'function') return null;
  const fake = await host.safetyStat(target, stat);
  return fake ? { dev: stat.dev, ino: stat.ino, ...fake } : null;
}

// ACL entries that grant write-type access on top of the mode bits
// ("ls -lde": " 0: group:staff allow add_file,add_subdirectory,delete_child").
const ACL_WRITE = /\b(write|append|add_file|add_subdirectory|delete_child|writeattr|writeextattr|writesecurity|chown)\b/;
async function aclWriters(host, target) {
  if (host.root) return typeof host.safetyAcl === 'function' ? host.safetyAcl(target) : [];
  const result = await host.exec('/bin/ls', ['-lde', target]);
  if (result.code !== 0) throw safetyError(`Could not read permissions of ${target}`, 'acl-writable', target);
  const writers = [];
  for (const line of result.stdout.split('\n').slice(1)) {
    const match = /^\s*\d+:\s+(\S+)\s+(?:inherited\s+)?allow\s+(\S+)/.exec(line);
    if (match && ACL_WRITE.test(match[2])) writers.push(match[1]);
  }
  return writers;
}

// macOS: owned by root and not writable by group or others (mode bits or ACL).
//
// allowAdminGroupWrite (used only for an After Effects top folder): Adobe's
// installer leaves "/Applications/Adobe After Effects 20xx" as root:admin 775.
// Accepting that is a deliberate policy: members of the admin group are
// trusted here. They can already replace anything in that folder (the AE app
// itself included), so the helper refusing it protected nothing that was not
// already theirs, but it does let an admin-group process swap the Plug-ins
// folder between the check and the copy. The helper re-checks the folder
// right before every change (see verifyIdentity), which narrows that window
// but does not close it.
async function assertRootOwned(host, target, { allowAdminGroupWrite = false } = {}) {
  if (host.key !== 'mac') return;
  const stat = await ownershipOf(host, target);
  if (!stat) return;
  if (stat.uid !== 0) throw safetyError(`Not owned by root: ${target}`, 'not-root-owned', target);
  if (stat.mode & 0o002) throw safetyError(`Writable by all users: ${target}`, 'other-writable', target);
  const adminGroup = allowAdminGroupWrite && stat.gid === ADMIN_GID;
  if ((stat.mode & 0o020) && !adminGroup) throw safetyError(`Writable by other users: ${target}`, 'group-writable', target);
  const writers = (await aclWriters(host, target)).filter((who) => !(adminGroup && who === 'group:admin'));
  if (writers.length) throw safetyError(`Writable through an access list (${writers.join(', ')}): ${target}`, 'acl-writable', target);
}

// The identity of a checked folder, to see later that it is still the same.
async function folderIdentity(host, target) {
  const stat = await fsp.lstat(target);
  return { path: host.path.resolve(target), dev: stat.dev, ino: stat.ino };
}

// Right before a change: the folder still resolves to itself and is the same
// folder (device + inode) that was checked. Narrows, does not close, the
// window between check and use.
async function verifyIdentity(host, identity) {
  await assertRealPath(host, identity.path);
  const now = await folderIdentity(host, identity.path);
  if (now.dev !== identity.dev || now.ino !== identity.ino) {
    throw safetyError(`Folder changed after it was checked: ${identity.path}`, 'changed', identity.path);
  }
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
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw safetyError(`Unexpected item at ${dir}`, 'linked', dir);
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

module.exports = { assertRealPath, assertNoLinks, assertRootOwned, folderIdentity, verifyIdentity, secureSystemData, secureSubdir, safetyError, ADMIN_GID };
