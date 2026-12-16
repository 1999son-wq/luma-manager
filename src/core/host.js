'use strict';
// Everything that depends on the operating system: where Adobe looks for
// plug-ins and panels, where the manager keeps its own data, how to detect
// After Effects, and the few system commands the installer runs.
//
// `root` prefixes every system path so tests can build a fake macOS/Windows
// tree in a temporary folder. In the app it is always ''.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { exists } = require('./ops');

function run(file, args, options = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr), error });
    });
  });
}

// `ownership` / `acl` (tests only, ignored unless `root` is set): describe
// owner, group, mode and access lists of fake system folders, so the
// elevated side's ownership checks run in tests too (see safefs.js).
function createHost({ platform = process.platform, home = os.homedir(), env = process.env, root = '', exec = run, ownership = null, acl = null } = {}) {
  const key = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'win' : null;
  const P = platform === 'win32' && process.platform === 'win32' ? path.win32 : path.posix;
  const sys = (...parts) => (root ? P.join(root, ...parts) : P.join(...parts));
  const at = (base, ...parts) => (root ? P.join(root, base, ...parts) : P.join(base, ...parts));

  let paths;
  if (key === 'mac') {
    paths = {
      appData: at(home, 'Library/Application Support/LUMA Manager'),
      systemData: sys('/Library/Application Support/LUMA Manager'),
      cepExtensions: at(home, 'Library/Application Support/Adobe/CEP/extensions'),
      cepSystemExtensions: [sys('/Library/Application Support/Adobe/CEP/extensions')],
      aePreferences: at(home, 'Library/Preferences/Adobe/After Effects'),
      userFilesBase: at(home, 'Library/Application Support'),
      applications: sys('/Applications'),
      userApplications: at(home, 'Applications'),
    };
  } else if (key === 'win') {
    const appData = env.APPDATA || P.join(home, 'AppData', 'Roaming');
    const localAppData = env.LOCALAPPDATA || P.join(home, 'AppData', 'Local');
    paths = {
      appData: at(appData, 'LUMA Manager'),
      systemData: at(env.ProgramData || 'C:\\ProgramData', 'LUMA Manager'),
      cepExtensions: at(appData, 'Adobe', 'CEP', 'extensions'),
      cepSystemExtensions: [
        at(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Common Files', 'Adobe', 'CEP', 'extensions'),
        at(env.ProgramFiles || 'C:\\Program Files', 'Common Files', 'Adobe', 'CEP', 'extensions'),
      ],
      aePreferences: at(appData, 'Adobe', 'After Effects'),
      userFilesBase: at(appData),
      applications: at(env.ProgramFiles || 'C:\\Program Files', 'Adobe'),
      systemRoot: env.SystemRoot || 'C:\\Windows',
      // Standalone apps go where per-user installers (Electron's among them) put them.
      userPrograms: at(localAppData, 'Programs'),
      startMenu: at(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    };
  } else {
    paths = null;
  }

  const listDir = async (dir) => {
    try { return await fsp.readdir(dir, { withFileTypes: true }); } catch { return []; }
  };

  // Installed After Effects versions, newest first. `pluginDir` is the folder
  // that receives native effects for that version. `extraFolders` are
  // folders the user picked themselves (settings.aeFolders); those entries
  // carry `custom: true`.
  async function findAfterEffects({ extraFolders = [] } = {}) {
    if (!paths) return [];
    const found = [];
    const seen = new Set();
    const add = (ae, custom = false) => {
      const id = key === 'win' ? ae.pluginDir.toLowerCase() : ae.pluginDir;
      if (seen.has(id)) return;
      seen.add(id);
      found.push(custom ? { ...ae, custom: true } : ae);
    };
    for (const entry of await listDir(paths.applications)) {
      if (!entry.isDirectory() || !/^Adobe After Effects/.test(entry.name)) continue;
      const ae = await afterEffectsAt(P.join(paths.applications, entry.name));
      if (ae) add(ae);
    }
    // Creative Cloud can install AE anywhere (another drive, a custom
    // folder). Each version records its Plug-ins folder in HKLM, which only
    // administrators can write.
    if (key === 'win') {
      for (const pluginDir of await registryPluginDirs()) {
        const ae = await afterEffectsAt(P.dirname(P.dirname(pluginDir)));
        if (ae) add(ae);
      }
    }
    for (const folder of extraFolders) {
      const ae = typeof folder === 'string' && P.isAbsolute(folder) ? await inspectAfterEffectsFolder(folder) : null;
      if (ae) add(ae, true);
    }
    return found.sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }));
  }

  // The AE install whose top folder ("Adobe After Effects 2025") is `folder`.
  async function afterEffectsAt(folder) {
    if (key === 'mac') {
      const app = (await listDir(folder)).find((child) => child.isDirectory() && /^Adobe After Effects.*\.app$/.test(child.name));
      return app ? { name: P.basename(folder), app: P.join(folder, app.name), pluginDir: P.join(folder, 'Plug-ins') } : null;
    }
    if (key === 'win') {
      const support = P.join(folder, 'Support Files');
      if (!fs.existsSync(P.join(support, 'AfterFX.exe'))) return null;
      return { name: P.basename(folder), app: P.join(support, 'AfterFX.exe'), pluginDir: P.join(support, 'Plug-ins') };
    }
    return null;
  }

  // A folder the user picked: the AE top folder, or (where they went one
  // level too deep) its Plug-ins / Support Files folder or the .app itself.
  // The Plug-ins folder must already exist; nothing is created for a guess.
  async function inspectAfterEffectsFolder(folder) {
    const resolved = P.resolve(folder).replace(/[\\/]+$/, '') || P.resolve(folder);
    const base = P.basename(resolved).toLowerCase();
    const candidates = [resolved];
    if (base === 'plug-ins' || base === 'support files' || base.endsWith('.app')) candidates.push(P.dirname(resolved));
    if (key === 'win' && base === 'plug-ins') candidates.push(P.dirname(P.dirname(resolved)));
    for (const candidate of candidates) {
      const ae = await afterEffectsAt(candidate);
      if (!ae) continue;
      try {
        if ((await fsp.stat(ae.pluginDir)).isDirectory()) return ae;
      } catch { /* no Plug-ins folder */ }
    }
    return null;
  }

  // PluginInstallPath of every AE version under HKLM\SOFTWARE\Adobe\After Effects.
  async function registryPluginDirs() {
    const reg = P.join(paths.systemRoot, 'System32', 'reg.exe');
    const result = await exec(reg, ['query', 'HKLM\\SOFTWARE\\Adobe\\After Effects', '/s', '/v', 'PluginInstallPath', '/reg:64']);
    if (result.code !== 0) return [];
    return parseRegistryValues(result.stdout, 'PluginInstallPath')
      .map((value) => value.replace(/[\\/]+$/, ''))
      .filter((value) => !value.includes('%') && P.isAbsolute(value) && P.basename(value).toLowerCase() === 'plug-ins');
  }

  // Per-user AE preference folders ("24.0", "25.0", ...) for ScriptUI panels.
  async function findScriptPanelDirs() {
    if (!paths) return [];
    const dirs = [];
    for (const entry of await listDir(paths.aePreferences)) {
      if (!entry.isDirectory() || !/^\d+\.\d+$/.test(entry.name)) continue;
      dirs.push({ name: entry.name, dir: P.join(paths.aePreferences, entry.name, 'Scripts', 'ScriptUI Panels') });
    }
    return dirs.sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }));
  }

  async function isAfterEffectsRunning() {
    if (key === 'mac') {
      const result = await exec('/usr/bin/pgrep', ['-f', '/Adobe After Effects[^/]*\\.app/Contents/MacOS/']);
      return result.code === 0;
    }
    if (key === 'win') {
      const result = await exec('tasklist', ['/FI', 'IMAGENAME eq AfterFX.exe', '/NH']);
      return /AfterFX\.exe/i.test(result.stdout);
    }
    return false;
  }

  // Whether a standalone app installed at `dest` is running.
  async function isAppRunning(dest, exe) {
    if (key === 'mac') {
      const pattern = `${dest}/Contents/MacOS/`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return (await exec('/usr/bin/pgrep', ['-f', pattern])).code === 0;
    }
    if (key === 'win' && exe) {
      const result = await exec(P.join(paths.systemRoot, 'System32', 'tasklist.exe'), ['/FI', `IMAGENAME eq ${exe}`, '/NH', '/FO', 'CSV']);
      return result.stdout.toLowerCase().includes(`"${exe.toLowerCase()}"`);
    }
    return false;
  }

  // Windows Start Menu shortcut (.lnk) to `target`.
  async function createShortcut(link, target) {
    if (key !== 'win' || root) return false;
    const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
    const script = `$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${quote(link)}); $s.TargetPath = ${quote(target)}; ` +
      `$s.WorkingDirectory = ${quote(P.dirname(target))}; $s.Save()`;
    await fsp.mkdir(P.dirname(link), { recursive: true });
    const powershell = P.join(paths.systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = await exec(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]);
    return result.code === 0;
  }

  // Copy a file or folder. On macOS `ditto` keeps resource forks and extended
  // attributes, which AE effect bundles built with Rez depend on.
  async function copyTree(source, destination) {
    if (key === 'mac' && !root) {
      const result = await exec('/usr/bin/ditto', [source, destination]);
      if (result.code !== 0) throw new Error(`ditto failed: ${result.stderr.trim()}`);
      return;
    }
    await fsp.cp(source, destination, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false });
  }

  async function extractZip(zip, destination) {
    await fsp.mkdir(destination, { recursive: true });
    let result;
    if (key === 'mac' && !root) result = await exec('/usr/bin/ditto', ['-x', '-k', zip, destination]);
    else if (key === 'win') result = await exec(P.join(paths.systemRoot, 'System32', 'tar.exe'), ['-xf', zip, '-C', destination]);
    else result = await exec('unzip', ['-q', zip, '-d', destination]);
    if (result.code !== 0) throw Object.assign(new Error(`Could not extract package: ${result.stderr.trim()}`), { code: 'PACKAGE_INVALID' });
  }

  // CEP only loads unsigned panels with PlayerDebugMode=1 for that CSXS version.
  async function getCepDebugMode(version) {
    if (root) return null;
    if (key === 'mac') {
      const result = await exec('/usr/bin/defaults', ['read', `com.adobe.CSXS.${version}`, 'PlayerDebugMode']);
      return result.code === 0 ? result.stdout.trim() : null;
    }
    if (key === 'win') {
      const result = await exec('reg', ['query', `HKCU\\Software\\Adobe\\CSXS.${version}`, '/v', 'PlayerDebugMode']);
      const match = /PlayerDebugMode\s+REG_\w+\s+(\S+)/.exec(result.stdout);
      return match ? match[1] : null;
    }
    return null;
  }

  async function setCepDebugMode(version, value) {
    if (root) return;
    let result;
    if (key === 'mac') {
      result = value === null
        ? await exec('/usr/bin/defaults', ['delete', `com.adobe.CSXS.${version}`, 'PlayerDebugMode'])
        : await exec('/usr/bin/defaults', ['write', `com.adobe.CSXS.${version}`, 'PlayerDebugMode', '-string', value]);
    } else if (key === 'win') {
      result = value === null
        ? await exec('reg', ['delete', `HKCU\\Software\\Adobe\\CSXS.${version}`, '/v', 'PlayerDebugMode', '/f'])
        : await exec('reg', ['add', `HKCU\\Software\\Adobe\\CSXS.${version}`, '/v', 'PlayerDebugMode', '/t', 'REG_SZ', '/d', value, '/f']);
    } else return;
    if (result.code !== 0 && value !== null) throw new Error(`Could not change CEP setting CSXS.${version}`);
  }

  // CEP extensions in the user and system folders that have no ZXP signature
  // (META-INF/signatures.xml): each still needs PlayerDebugMode to load.
  async function findUnsignedCepExtensions() {
    const found = [];
    for (const dir of [paths.cepExtensions, ...(paths.cepSystemExtensions || [])]) {
      for (const entry of await listDir(dir)) {
        if (!entry.isDirectory()) continue;
        const ext = P.join(dir, entry.name);
        if (!(await exists(P.join(ext, 'CSXS', 'manifest.xml')))) continue;
        if (!(await exists(P.join(ext, 'META-INF', 'signatures.xml')))) found.push(ext);
      }
    }
    return found;
  }

  // Whether the current user can write into `dir` without administrator rights.
  async function canWrite(dir) {
    try { await fsp.access(dir, fs.constants.W_OK); } catch { return false; }
    if (key !== 'win') return true;
    // On Windows access() only looks at the read-only attribute, not the
    // folder's permissions (Program Files passes it), so try for real.
    try {
      const probe = await fsp.mkdtemp(P.join(dir, '.luma-probe-'));
      await fsp.rmdir(probe);
      return true;
    } catch { return false; }
  }

  return {
    platform, key, path: P, paths, root, exec,
    safetyStat: root && ownership ? ownership : undefined,
    safetyAcl: root && acl ? acl : undefined,
    findAfterEffects, inspectAfterEffectsFolder, findScriptPanelDirs, isAfterEffectsRunning, isAppRunning, createShortcut,
    copyTree, extractZip, getCepDebugMode, setCepDebugMode, findUnsignedCepExtensions, canWrite,
  };
}

// For the elevated helper. Environment variables come from the user (and on
// Windows HKCU\Environment can override ProgramFiles), so the elevated side
// reads system folders from HKLM and uses absolute system tool paths.
async function readRegistry(exec, key, value) {
  const result = await exec('reg.exe', ['query', key, '/v', value]);
  const match = new RegExp(`${value}\\s+REG_(?:EXPAND_)?SZ\\s+(.+)`).exec(result.stdout);
  return match ? match[1].trim() : null;
}

// Every `name  REG_SZ  value` line of `reg query` output.
function parseRegistryValues(stdout, name) {
  const pattern = new RegExp(`^\\s+${name}\\s+REG_(?:EXPAND_)?SZ\\s+(.+?)\\s*$`, 'i');
  return String(stdout).split(/\r?\n/).map((line) => pattern.exec(line)).filter(Boolean).map((match) => match[1]);
}

async function createTrustedHost({ platform = process.platform, exec = run, root = '', home, ownership = null, acl = null } = {}) {
  if (platform !== 'win32' || root) return createHost({ platform, exec, root, env: {}, home: home || os.homedir(), ownership, acl });
  const programFiles = await readRegistry(exec, 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion', 'ProgramFilesDir');
  const systemRoot = await readRegistry(exec, 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', 'SystemRoot');
  const programDataRaw = await readRegistry(exec, 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList', 'ProgramData');
  if (!programFiles || !systemRoot || !programDataRaw) throw new Error('Could not read system folders from the registry');
  const programData = programDataRaw.replace(/%SystemDrive%/i, programFiles.slice(0, 2));
  return createHost({ platform, exec, env: { ProgramFiles: programFiles, ProgramData: programData, SystemRoot: systemRoot }, home: home || os.homedir() });
}

module.exports = { createHost, createTrustedHost, run, parseRegistryValues };
