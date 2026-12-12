'use strict';
// Reads a ZIP's central directory (no decompression) so a package can be
// checked before the system tool (ditto on macOS, tar on Windows) extracts it.

const fs = require('node:fs/promises');

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const CENTRAL = 0x02014b50;

async function readAt(handle, position, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

async function listEntries(file) {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const tailLength = Math.min(size, 0xffff + 22);
    const tail = await readAt(handle, size - tailLength, tailLength);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a ZIP file');
    let count = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locatorAt = size - tailLength + eocd - 20;
      const locator = await readAt(handle, locatorAt, 20);
      if (locator.length < 20 || locator.readUInt32LE(0) !== ZIP64_LOCATOR) throw new Error('Broken ZIP64 archive');
      const record = await readAt(handle, Number(locator.readBigUInt64LE(8)), 56);
      if (record.readUInt32LE(0) !== ZIP64_EOCD) throw new Error('Broken ZIP64 archive');
      count = Number(record.readBigUInt64LE(32));
      cdSize = Number(record.readBigUInt64LE(40));
      cdOffset = Number(record.readBigUInt64LE(48));
    }
    if (cdOffset + cdSize > size || count > 200000) throw new Error('Corrupt ZIP directory');
    const directory = await readAt(handle, cdOffset, cdSize);
    const entries = [];
    let at = 0;
    for (let i = 0; i < count; i++) {
      if (at + 46 > directory.length || directory.readUInt32LE(at) !== CENTRAL) throw new Error('Corrupt ZIP directory');
      const flags = directory.readUInt16LE(at + 8);
      const nameLength = directory.readUInt16LE(at + 28);
      const extraLength = directory.readUInt16LE(at + 30);
      const commentLength = directory.readUInt16LE(at + 32);
      const madeBy = directory.readUInt16LE(at + 4) >> 8;
      const mode = madeBy === 3 ? directory.readUInt32LE(at + 38) >>> 16 : 0;
      const raw = directory.subarray(at + 46, at + 46 + nameLength);
      const name = raw.toString(flags & 0x800 ? 'utf8' : 'latin1');
      entries.push({ name, isDirectory: name.endsWith('/'), isSymlink: (mode & 0o170000) === 0o120000 });
      at += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
  } finally {
    await handle.close();
  }
}

// Rejects anything that could land outside the extraction folder.
// allowSymlinks: only for the manager's own .app update, whose Electron
// frameworks contain symlinks; their targets are checked after extraction.
function checkEntries(entries, { allowSymlinks = false } = {}) {
  for (const entry of entries) {
    const name = entry.name;
    // ':' would address an NTFS alternate data stream or a drive on Windows.
    const bad = !name || name.includes('\\') || name.includes('\0') || name.includes(':') || name.startsWith('/') ||
      name.replace(/\/$/, '').split('/').some((segment) => segment === '..' || segment === '');
    if (bad) throw Object.assign(new Error(`Unsafe path in package: ${name}`), { code: 'PACKAGE_INVALID' });
    if (entry.isSymlink && !allowSymlinks && !name.startsWith('__MACOSX/')) {
      throw Object.assign(new Error(`Symbolic links are not allowed in packages: ${name}`), { code: 'PACKAGE_INVALID' });
    }
  }
  return entries;
}

module.exports = { listEntries, checkEntries };
