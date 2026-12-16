'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { createHost } = require('../src/core/host');

async function tempDir(prefix = 'luma-test-') {
  return fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
}

async function writeFiles(base, files) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(base, name);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, content);
  }
}

// Builds a ZIP from a {relativePath: content} map and returns its catalog fields.
async function makePackage(dir, name, files) {
  const source = path.join(dir, `${name}-src`);
  await writeFiles(source, files);
  const zip = path.join(dir, `${name}.zip`);
  execFileSync('zip', ['-qr', zip, '.'], { cwd: source });
  const bytes = fs.readFileSync(zip);
  return { url: pathToFileURL(zip).href, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), size: bytes.length, zip };
}

// A fake macOS: /Applications with AE versions and an empty home folder.
async function fakeMac(root, aeVersions = ['2024', '2025'], { running = false, ownership = null, acl = null } = {}) {
  for (const version of aeVersions) {
    await fsp.mkdir(path.join(root, `Applications/Adobe After Effects ${version}/Adobe After Effects ${version}.app/Contents`), { recursive: true });
    await fsp.mkdir(path.join(root, `Applications/Adobe After Effects ${version}/Plug-ins`), { recursive: true });
  }
  await fsp.mkdir(path.join(root, 'Library/Application Support'), { recursive: true });
  const calls = [];
  const exec = async (file, args) => {
    calls.push([file, ...args]);
    if (file.endsWith('pgrep')) return { code: running ? 0 : 1, stdout: '', stderr: '' };
    const { run } = require('../src/core/host');
    return run(file, args);
  };
  const host = createHost({ platform: 'darwin', home: '/Users/tester', root, exec, ownership, acl });
  host.calls = calls;
  return host;
}

function signingKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }),
    sign: (bytes) => crypto.sign(null, bytes, privateKey).toString('base64'),
  };
}

module.exports = { tempDir, writeFiles, makePackage, fakeMac, signingKeys };
