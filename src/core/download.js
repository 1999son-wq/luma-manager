'use strict';
// Downloads a package and checks its size and SHA-256 against the signed
// catalog. A cached file is reused only if its hash still matches.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const { fileURLToPath } = require('node:url');

async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function packageError(message) {
  return Object.assign(new Error(message), { code: 'DOWNLOAD_FAILED' });
}

async function download({ url, sha256, size, destination, fetchImpl, onProgress, signal }) {
  try {
    if ((await fsp.stat(destination)).size === size && (await hashFile(destination)) === sha256) return destination;
  } catch { /* not cached */ }
  const partial = `${destination}.part`;
  await fsp.rm(partial, { force: true });
  const hash = crypto.createHash('sha256');
  let received = 0;
  const parsed = new URL(url);
  if (parsed.protocol === 'file:') {
    await fsp.copyFile(fileURLToPath(parsed), partial);
    received = (await fsp.stat(partial)).size;
    hash.update(await fsp.readFile(partial));
  } else {
    const response = await fetchImpl(url, { signal, redirect: 'follow' });
    if (!response.ok || !response.body) throw packageError(`Download failed (HTTP ${response.status})`);
    const out = fs.createWriteStream(partial);
    try {
      for await (const chunk of response.body) {
        received += chunk.length;
        if (received > size) throw packageError('Download is larger than the catalog says');
        hash.update(chunk);
        if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
        if (onProgress) onProgress(received, size);
      }
    } finally {
      await new Promise((resolve) => out.end(resolve));
    }
  }
  const digest = hash.digest('hex');
  if (received !== size || digest !== sha256) {
    await fsp.rm(partial, { force: true });
    throw packageError('Downloaded file does not match the catalog checksum');
  }
  await fsp.rename(partial, destination);
  return destination;
}

module.exports = { download, hashFile };
