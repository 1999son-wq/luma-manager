'use strict';
(() => {
  const api = window.luma;
  const STRINGS = window.LUMA_STRINGS;
  const $ = (id) => document.getElementById(id);
  document.documentElement.dataset.platform = api.platform || '';

  const ui = {
    status: null,
    language: null,
    progress: {},       // plug-in id -> { phase, received, total }
    working: null,      // plug-in id being changed
    openFiles: new Set(),
    errorDetails: false,
    cepConsent: false,
    selectedTargets: null,
    installError: null,
  };

  const detectLanguage = () => {
    const lang = (navigator.language || 'en').slice(0, 2);
    return STRINGS[lang] ? lang : 'en';
  };
  const t = () => STRINGS[ui.language] || STRINGS.en;
  const fill = (text, values) => text.replace(/\{(\w+)\}/g, (_m, key) => (values[key] ?? ''));
  const local = (value) => (value == null ? '' : typeof value === 'string' ? value : value[ui.language] || value.en || Object.values(value)[0] || '');

  const noteState = new Map();
  const sinceInstalled = new Set();
  const languageNames = { ko: '한국어', en: 'English', ja: '日本語' };
  const cachedCatalog = () => ['cache', 'cache-current'].includes(ui.status.catalogStatus?.source);
  function noteBody(notes, title) {
    const entries = Object.entries(notes || {}).filter(([, text]) => typeof text === 'string' && text.trim());
    const chosen = entries.find(([lang]) => lang === ui.language) || entries.find(([lang]) => lang === 'en') || entries[0];
    return el('div', { class: 'changelog-body', tabindex: '0' },
      el('strong', {}, title),
      cachedCatalog() ? el('span', { class: 'note cached-notes' }, t().cached) : null,
      chosen ? el('span', { class: 'note-language', lang: chosen[0] }, languageNames[chosen[0]] || chosen[0]) : null,
      el('p', { class: 'notes', lang: chosen?.[0] }, chosen ? chosen[1] : t().missingNotes));
  }
  function noteDetails(key, notes, title, defaultOpen = false) {
    const node = el('details', { class: 'changelog', 'data-note-key': key,
      open: noteState.has(key) ? noteState.get(key) : defaultOpen,
      ontoggle: e => { if (e.target.isConnected) noteState.set(key, e.target.open); },
    }, el('summary', { 'data-focus-key': key }, t().changelog), noteBody(notes, title));
    node.querySelector('.changelog-body').dataset.focusKey = key + ':body';
    return node;
  }
  // Replacing status DOM must not move keyboard focus or reset note scrolling.
  function preserveView(run) {
    const focus = document.activeElement?.getAttribute('data-focus-key');
    const scrolls = [...document.querySelectorAll('[data-note-key]')].map(node => {
      noteState.set(node.dataset.noteKey, node.open);
      return [node.dataset.noteKey, node.querySelector('.changelog-body')?.scrollTop || 0];
    });
    const y = window.scrollY;
    const mainTop = document.querySelector('main').scrollTop;
    run();
    if (focus) [...document.querySelectorAll('[data-focus-key]')].find(n => n.dataset.focusKey === focus)?.focus({ preventScroll: true });
    for (const [key, top] of scrolls) {
      const node = [...document.querySelectorAll('[data-note-key]')].find(n => n.dataset.noteKey === key);
      if (node) node.querySelector('.changelog-body').scrollTop = top;
    }
    window.scrollTo(0, y);
    document.querySelector('main').scrollTop = mainTop;
  }

  function el(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes)) {
      if (value === false || value == null) continue;
      if (key === 'class') node.className = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, value);
    }
    for (const child of children.flat()) if (child != null && child !== false) node.append(child);
    return node;
  }

  function toast(message, kind = 'info') {
    const box = $('toast');
    box.textContent = message;
    box.className = `toast ${kind}`;
    // Errors offer the support report right where the customer sees them.
    if (kind === 'error') box.append(el('button', { class: 'link toast-action', type: 'button', onclick: copyReport }, t().copyReport));
    box.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { box.hidden = true; }, kind === 'error' ? 15000 : 5000);
  }

  async function copyReport() {
    const response = await api.copyReport(ui.language);
    toast(response && response.result ? t().reportCopied : t().reportFailed, response && response.result ? 'success' : 'info');
  }

  async function manualGuide() {
    await confirmDialog({ title: t().manualGuide, body: t().manualBody, ok: t().license.close });
  }

  function diagnosticActions(withGuide = false) {
    return el('div', { class: 'banner-actions' },
      el('button', { type: 'button', class: 'link', onclick: copyReport }, t().diagnostics),
      withGuide ? el('button', { type: 'button', class: 'link', onclick: manualGuide }, t().manualGuide) : null);
  }

  function errorText(error) {
    if (error.code === 'AE_FOLDER_PERMISSIONS') return t().permissionUnsupported;
    if (error.code === 'AE_FOLDER_UNSAFE') return t().unsafeFolder;
    const errors = t().errors;
    let text = errors[error.code] || error.message;
    if (error.code === 'PRIVILEGED_FAILED' || error.code === 'ELEVATION_FAILED') text += ` (${error.message})`;
    if (error.rollbackProblems && error.rollbackProblems.length) text += `\n${errors.rollback}\n${error.rollbackProblems.join('\n')}`;
    return text;
  }

  function confirmDialog({ title, body, ok }) {
    const dialog = $('confirm');
    $('confirm-title').textContent = title;
    $('confirm-body').textContent = body;
    $('confirm-ok').textContent = ok;
    $('confirm-cancel').textContent = t().cancel;
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise((resolve) => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true }));
  }

  async function load(refresh = false) {
    const response = await api.status({ refresh });
    if (response.error) { toast(errorText(response.error), 'error'); return; }
    ui.status = response.result;
    if (!ui.language) ui.language = ui.status.settings.language || detectLanguage();
    const detected = ui.status.aeInstalls.map((ae) => ae.pluginDir);
    const saved = ui.status.settings.aeTargets;
    ui.selectedTargets = saved ? saved.filter((dir) => detected.includes(dir)) : detected;
    preserveView(render);
  }

  // ---------- actions ----------

  function replacementPaths(plugin, aeTargets) {
    return (plugin.components || []).flatMap(c => (c.replaceTargets || []).filter(path =>
      c.type !== 'ae-plugin' || !aeTargets || aeTargets.some(dir => { const normalized = path.replace(/\\/g, '/'); const parent = normalized.slice(0, normalized.lastIndexOf('/')); const target = dir.replace(/\\/g, '/'); return api.platform === 'win32' ? parent.toLowerCase() === target.toLowerCase() : parent === target; })));
  }

  async function runInstall(plugin, aeTargets, version) {
    if (plugin.status === 'external' || (plugin.duplicates || []).length) {
      const targets = replacementPaths(plugin, aeTargets);
      const copies = (plugin.duplicates || []).map(c => c.path);
      const body = [t().replacementBody, t().replacementTargets,
        targets.length ? targets.join('\n') : t().noKnownTargets,
        copies.length ? t().unmanagedCopies + '\n' + copies.join('\n') : ''].filter(Boolean).join('\n\n');
      if (!(await confirmDialog({ title: fill(t().replacementTitle, { name: local(plugin.name) }), body, ok: t().takeOver }))) return false;
    }
    ui.installError = null;
    ui.working = plugin.id;
    ui.progress[plugin.id] = { phase: 'download', received: 0, total: plugin.size };
    render();
    let response = await api.install(plugin.id, { aeTargets, allowUnsignedCep: ui.cepConsent, version });
    if (response.error && response.error.code === 'CEP_CONSENT_REQUIRED') {
      const ok = await confirmDialog({
        title: t().cepTitle,
        body: fill(t().cepBody, { versions: (response.error.cepVersions || [11, 12]).join(', ') }),
        ok: t().allow,
      });
      if (ok) {
        ui.cepConsent = true;
        response = await api.install(plugin.id, { aeTargets, allowUnsignedCep: true, version });
      } else {
        response = null;
      }
    }
    ui.working = null;
    delete ui.progress[plugin.id];
    // Refresh first so the card already shows the new state when the toast appears.
    await load();
    if (response && response.error) { if (!(await licenseNeeded(response.error))) { ui.installError = response.error; renderBanners(); toast(errorText(response.error), 'error'); } }
    else if (response) toast(fill(plugin.isApp && !plugin.touchesAe ? t().doneInstallApp : t().doneInstall, { name: local(plugin.name), v: version || plugin.latestVersion }), 'success');
    return Boolean(response && !response.error);
  }

  // "Other versions": every version the signed catalog still offers.
  function openVersions(plugin) {
    ui.versionsPlugin = plugin.id;
    if (!$('versions-dialog').open) ui.versionsTrigger = document.activeElement?.dataset.focusKey;
    $('versions-title').textContent = fill(t().otherVersionsTitle, { name: local(plugin.name) });
    $('versions-note').textContent = t().availableOnly;
    $('versions-close').textContent = t().license.close;
    const blocked = Boolean(ui.working) || (ui.status.aeRunning && plugin.touchesAe !== false);
    $('versions-list').replaceChildren(...plugin.versions.map((v, index) => {
      const installed = v.version === plugin.installedVersion;
      return el('li', {},
        el('div', { class: 'version-row' }, el('span', {}, el('b', {}, v.version),
          index === 0 ? el('span', { class: 'tag' }, t().versionLatest) : null,
          installed ? el('span', { class: 'tag installed' }, t().versionInstalled) : null,
          v.size ? el('span', { class: 'muted' }, v.size < 1e6 ? ` ${Math.max(1, Math.round(v.size / 1e3))} KB` : ` ${(v.size / 1e6).toFixed(1)} MB`) : null),
        el('button', { type: 'button', class: index === 0 ? 'primary' : 'ghost', 'data-focus-key': `install:${plugin.id}:${v.version}`, disabled: blocked || installed, onclick: (event) => {
          event.preventDefault();
          $('versions-dialog').close();
          runInstall(plugin, plugin.installedVersion ? undefined : ui.selectedTargets, index === 0 ? undefined : v.version);
        } }, t().installThis)), noteDetails(`version:${plugin.id}:${v.version}`, v.notes, v.version, index === 0));
    }));
    if (!$('versions-dialog').open) $('versions-dialog').showModal();
  }

  async function runUninstall(plugin) {
    const ok = await confirmDialog({
      title: fill(t().uninstallTitle, { name: local(plugin.name) }),
      body: t().uninstallBody,
      ok: t().confirmUninstall,
    });
    if (!ok) return;
    ui.working = plugin.id;
    ui.progress[plugin.id] = { phase: 'install' };
    render();
    const response = await api.uninstall(plugin.id);
    ui.working = null;
    delete ui.progress[plugin.id];
    await load();
    if (response.error) { ui.installError = response.error; renderBanners(); toast(errorText(response.error), 'error'); }
    else toast(fill(t().doneUninstall, { name: local(plugin.name) }), 'success');
  }

  async function runLaunch(plugin) {
    const response = await api.launch(plugin.id);
    if (response.error) toast(errorText(response.error), 'error');
  }

  async function runManagerUpdate() {
    const update = ui.status.managerUpdate;
    const ok = await confirmDialog({ title: fill(t().selfUpdateTitle, { v: update.version }), body: t().selfUpdateBody, ok: t().updateNow });
    if (!ok) return;
    ui.working = '__manager__';
    ui.progress.__manager__ = { phase: 'download', received: 0, total: update.size };
    render();
    const response = await api.updateManager();
    // On success the app exits and the new version starts.
    if (response.error) {
      ui.working = null;
      delete ui.progress.__manager__;
      await load();
      toast(errorText(response.error), 'error');
    }
  }

  async function updateAll() {
    for (const plugin of ui.status.plugins.filter((p) => p.status === 'update-available')) {
      if (!(await runInstall(plugin, undefined))) break;
    }
  }

  // ---------- rendering ----------

  function banner(kind, text, action) {
    return el('div', { class: `banner ${kind}` }, el('span', {}, text), action || null);
  }

  function renderBanners() {
    const s = ui.status;
    const box = $('banners');
    box.replaceChildren();
    if (s.aeRunning) box.append(banner('warn', t().aeRunning));
    if (ui.installError) {
      const error = ui.installError;
      const folders = (error.folders || []).map(f => el('li', {},
        el('strong', {}, f.name || 'After Effects'),
        el('code', {}, f.path || f.pluginDir || f.folder || ''),
        el('span', {}, t().reasonLabel + ': ' + (t().folderReasons[f.reason] || f.reason || error.reason || error.code))));
      box.append(el('div', { class: 'banner error', role: 'alert' },
        el('div', { class: 'banner-content' }, el('p', {}, errorText(error)),
          el('details', { open: ui.errorDetails, ontoggle: e => { ui.errorDetails = e.target.open; } }, el('summary', {}, t().detailsLabel),
            el('p', { class: 'note' }, error.code + (error.reason ? ' / ' + error.reason : '')),
            folders.length ? el('ul', { class: 'file-list' }, folders) : el('p', { class: 'notes' }, error.message || '')),
          diagnosticActions(true))));
    }
    const cs = s.catalogStatus;
    const error = cs && cs.error || s.catalogError;
    if (error || (cs && cs.source === 'cache')) {
      const signature = error && error.code === 'CATALOG_SIGNATURE';
      const offline = error && (error.offline || error.code === 'CATALOG_UNAVAILABLE');
      const message = error ? signature ? t().signatureFailed : offline ? t().offlineList : errorText(error) : '';
      const cached = cs ? cs.source === 'cache' : error && (error.cached || error.offline);
      const meta = cs ? fill(t().verifiedList, { time: formatTime(cs.verifiedAt), serial: cs.serial ?? '—' }) : '';
      const retry = cs && cs.retry;
      box.append(el('div', { class: 'banner warn' }, el('div', { class: 'banner-content' },
        el('p', {}, [message, cached ? t().cachedList : '', meta].filter(Boolean).join('\n')),
        retry && retry.nextAt ? el('p', { class: 'note' }, fill(t().nextCheck, { time: formatTime(retry.nextAt) })) : null,
        el('div', { class: 'banner-actions' },
          el('button', { type: 'button', class: 'link', disabled: Boolean(ui.working), onclick: () => load(true) }, t().retryCatalog),
          el('button', { type: 'button', class: 'link', onclick: copyReport }, t().diagnostics),
          retry && api.cancelCatalogRetry ? el('button', { type: 'button', class: 'link', onclick: async () => { await api.cancelCatalogRetry(); await load(); } }, t().cancelRetry) : null))));
    }
    const update = s.managerUpdate;
    const latest = s.latestManager;
    if (update) {
      const progress = ui.progress.__manager__;
      const text = fill(t().managerUpdate, { v: update.version });
      let action = null;
      if (progress) {
        const ratio = progress.phase === 'download' && progress.total ? ` ${Math.round((progress.received / progress.total) * 100)}%` : '';
        action = el('span', { class: 'muted' }, `${t().phase[progress.phase] || ''}${ratio}`);
      } else if (!update.blocked) {
        action = el('button', { class: 'primary', type: 'button', disabled: Boolean(ui.working), onclick: runManagerUpdate }, t().updateNow);
      } else if (latest && latest.downloadUrl) {
        action = el('button', { class: 'link', type: 'button', onclick: () => api.open(latest.downloadUrl) }, t().download);
      }
      const message = update.blocked === 'MOVE_TO_APPLICATIONS' ? `${text}\n${t().moveToApplications}` : text;
      box.append(banner('info', el('div', { class: 'banner-content' }, el('span', {}, message), noteDetails(`manager:${update.version}`, update.notes, `Manager ${update.version}`)), action));
    } else if (latest && compareVersions(latest.latestVersion, s.managerVersion) > 0) {
      box.append(banner('info', el('div', { class: 'banner-content' }, el('span', {}, fill(t().managerUpdate, { v: latest.latestVersion })), noteDetails(`manager:${latest.latestVersion}`, s.latestManagerNotes, `Manager ${latest.latestVersion}`)),
        latest.downloadUrl ? el('button', { class: 'link', type: 'button', onclick: () => api.open(latest.downloadUrl) }, t().download) : null));
    }
  }

  function formatTime(value) {
    if (!value || Number.isNaN(Date.parse(value))) return t().timeUnknown;
    return new Date(value).toLocaleString(ui.language);
  }

  function componentDetails(plugin) {
    const components = plugin.components || [];
    const duplicates = plugin.duplicates || [];
    const rows = components.flatMap(c => (c.found || []).map(f => el('li', {},
      el('strong', {}, c.name), ' · ' + (f.version || t().unknownVersion),
      f.aeName ? el('div', { class: 'note' }, f.aeName) : null,
      el('code', {}, f.path))));
    if (!rows.length && !duplicates.length) return null;
    return el('details', { class: 'file-details', open: ui.openFiles.has(plugin.id), ontoggle: e => { if (e.target.open) ui.openFiles.add(plugin.id); else ui.openFiles.delete(plugin.id); } }, el('summary', {}, t().componentDetails),
      el('ul', { class: 'file-list' }, rows),
      duplicates.length ? el('div', { class: 'duplicate-warning' }, t().duplicateWarning,
        el('ul', { class: 'file-list' }, duplicates.map(f => el('li', {}, f.component + ' · ' + (f.version || t().unknownVersion),
          f.aeName ? el('div', {}, f.aeName) : null, el('code', {}, f.path))))) : null);
  }

  function compareVersions(a, b) {
    const pa = String(a).split('-')[0].split('.').map(Number);
    const pb = String(b).split('-')[0].split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return Math.sign(d);
    }
    return 0;
  }

  function renderTargets() {
    const list = $('ae-list');
    list.replaceChildren();
    const installs = ui.status.aeInstalls;
    const pick = (label, cls) => el('button', { type: 'button', class: cls, disabled: Boolean(ui.working), onclick: pickAeFolder }, label);
    if (!installs.length) {
      list.append(el('p', { class: 'note' }, t().noAe), pick(t().pickAeButton, 'primary'));
      return;
    }
    for (const ae of installs) {
      const checked = ui.selectedTargets.includes(ae.pluginDir);
      list.append(el('label', { class: `chip${checked ? ' on' : ''}`, title: ae.pluginDir },
        el('input', {
          type: 'checkbox', checked, disabled: Boolean(ui.working),
          onchange: async (event) => {
            const set = new Set(ui.selectedTargets);
            if (event.target.checked) set.add(ae.pluginDir); else set.delete(ae.pluginDir);
            ui.selectedTargets = installs.map((x) => x.pluginDir).filter((dir) => set.has(dir));
            await api.saveSettings({ aeTargets: ui.selectedTargets });
            render();
          },
        }),
        ae.name.replace(/^Adobe /, ''),
        ae.custom ? el('button', {
          type: 'button', class: 'chip-remove', title: t().removeAeFolder, 'aria-label': t().removeAeFolder, disabled: Boolean(ui.working),
          onclick: async (event) => {
            event.preventDefault();
            const response = await api.removeAeFolder(ae.pluginDir);
            if (response.error) toast(errorText(response.error), 'error');
            await load();
          },
        }, '×') : null));
    }
    list.append(pick(t().pickAeMore, 'link ae-pick'));
  }

  // When AE was not found where Adobe puts it: let the user point at it.
  async function pickAeFolder() {
    const response = await api.pickAeFolder(t().pickAeTitle);
    if (response.error) { toast(errorText(response.error), 'error'); return; }
    if (!response.result) return;
    await load();
    const name = response.result.name.replace(/^Adobe /, '');
    toast(fill(response.result.added ? t().aeAdded : t().aeKnown, { name }), response.result.added ? 'success' : 'info');
  }

  const sameTargets = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

  function pluginActions(plugin) {
    const s = ui.status;
    // Standalone apps are not blocked by After Effects running.
    const blocked = Boolean(ui.working) || (s.aeRunning && plugin.touchesAe !== false);
    const button = (label, kind, onclick) => el('button', { class: kind, type: 'button', disabled: blocked, onclick }, label);
    const uninstall = button(t().uninstall, 'ghost danger', () => runUninstall(plugin));
    const open = plugin.isApp ? el('button', { class: 'ghost', type: 'button', disabled: Boolean(ui.working), onclick: () => runLaunch(plugin) }, t().openApp) : null;
    switch (plugin.status) {
      case 'not-installed': return [button(t().install, 'primary', () => runInstall(plugin, ui.selectedTargets))];
      case 'external': return [button(t().takeOver, 'primary', () => runInstall(plugin, ui.selectedTargets))];
      case 'update-available': return [uninstall, open, button(t().update, 'primary', () => runInstall(plugin, undefined))];
      case 'broken': return [uninstall, button(t().repair, 'primary', () => runInstall(plugin, undefined))];
      case 'installed': {
        const targetsChanged = plugin.needsAfterEffects && plugin.aeTargets && !sameTargets(plugin.aeTargets, ui.selectedTargets);
        return [uninstall, open, targetsChanged
          ? button(t().applyTargets, 'primary', () => runInstall(plugin, ui.selectedTargets))
          : button(t().reinstall, 'ghost', () => runInstall(plugin, undefined))];
      }
      case 'orphaned': return [uninstall];
      default: return [];
    }
  }

  function progressView(plugin) {
    const progress = ui.progress[plugin.id];
    if (!progress) { progressNodes.delete(plugin.id); return null; }
    const label = t().phase[progress.phase] || '';
    const ratio = progress.phase === 'download' && progress.total ? progress.received / progress.total : null;
    const bar = el('div', { class: `bar${ratio == null ? ' indeterminate' : ''}` }, el('span'));
    if (ratio != null) { bar.firstChild.style.width = '100%'; bar.firstChild.style.transform = `scaleX(${Math.max(0, Math.min(1, ratio))})`; };
    const text = ratio != null ? `${label} ${Math.round(ratio * 100)}%` : label;
    let node = progressNodes.get(plugin.id);
    if (!node) { node = el('div', { class: 'progress' }, bar, el('span', { class: 'muted' }, text)); progressNodes.set(plugin.id, node); }
    else { const current = node.firstChild; current.className = bar.className; current.firstChild.style.width = bar.firstChild.style.width; current.firstChild.style.transform = bar.firstChild.style.transform; node.lastChild.textContent = text; }
    return node;
  }

  const cardStates = new Map();
  const progressNodes = new Map();
  function renderPlugins() {
    const box = $('plugins');
    const before = LumaMotion.capture(box);
    box.replaceChildren();
    for (const plugin of ui.status.plugins) {
      const versions = el('div', { class: 'versions' },
        el('span', {}, `${t().installed} `, el('b', {}, plugin.installedVersion || (plugin.externalVersion === 'unknown' ? t().unknownVersion : plugin.externalVersion) || '—')),
        plugin.latestVersion ? el('span', {}, `${t().latest} `, el('b', {}, plugin.latestVersion)) : null,
        plugin.versions && plugin.versions.length > 1 && !['manager-too-old', 'unavailable', 'orphaned'].includes(plugin.status)
          ? el('button', { type: 'button', class: 'link other-versions', 'data-focus-key': `versions:${plugin.id}`, onclick: () => openVersions(plugin) }, t().otherVersions) : null);
      const offered = plugin.versions || [];
      const latest = offered[0];
      const canFilter = offered.some(v => v.installed) && offered.filter(v => v.newer).length > 1;
      const showSince = canFilter && sinceInstalled.has(plugin.id);
      const details = latest ? noteDetails(`card:${plugin.id}`, latest.notes,
        `${t().latest} ${latest.version}`) : null;
      if (details) {
        if (canFilter) details.append(el('label', { class: 'since-installed' },
          el('input', { type: 'checkbox', checked: showSince, 'data-focus-key': `since:${plugin.id}`,
            onchange: e => { if (e.target.checked) sinceInstalled.add(plugin.id); else sinceInstalled.delete(plugin.id); preserveView(renderPlugins); } }), t().sinceInstalled));
        if (showSince) details.querySelector('.changelog-body').replaceWith(
          el('div', { class: 'changelog-body changelog-group', tabindex: '0', 'data-focus-key': `card:${plugin.id}:body` }, offered.filter(v => v.newer).map(v => { const body = noteBody(v.notes, v.version); body.removeAttribute('tabindex'); return body; })));
        details.append(el('p', { class: 'note' }, t().availableOnly),
          el('button', { type: 'button', class: 'link', 'data-focus-key': `all:${plugin.id}`, onclick: () => openVersions(plugin) }, t().allVersions));
      }
      let hint = null;
      if (plugin.status === 'external') hint = fill(t().externalNote, { v: plugin.externalVersion === 'unknown' ? '' : plugin.externalVersion });
      if (plugin.status === 'broken') hint = t().brokenNote;
      box.append(el('article', { class: `card status-${plugin.status}`, 'data-motion-key': plugin.id },
        el('div', { class: 'card-main' },
          el('div', { class: 'title-row' },
            el('h3', {}, local(plugin.name)),
            el('span', { class: `badge ${plugin.status}` }, t().status[plugin.status] || plugin.status)),
          plugin.description ? el('p', { class: 'description' }, local(plugin.description)) : null,
          versions,
          hint ? el('p', { class: 'hint' }, hint) : null,
          (plugin.duplicates || []).length ? el('p', { class: 'duplicate-warning' }, t().duplicateWarning) : null,
          componentDetails(plugin),
          details,
          progressView(plugin)),
        el('div', { class: 'card-actions' }, pluginActions(plugin))));
    }
    LumaMotion.flip(box, before);
  }

  function render() {
    if (!ui.status) return;
    const s = ui.status;
    document.documentElement.lang = ui.language;
    $('refresh').textContent = t().refresh;
    $('targets-title').textContent = t().aeTargets;
    $('targets-note').textContent = t().targetsNote;
    $('open-settings').textContent = t().settings;
    $('copy-report').textContent = t().copyReport;
    $('version').textContent = `LUMA Manager ${s.managerVersion}`;
    const updates = s.plugins.filter((p) => p.status === 'update-available').length;
    const updateAllButton = $('update-all');
    updateAllButton.hidden = updates < 2;
    updateAllButton.textContent = fill(t().updateAllCount, { n: updates });
    updateAllButton.disabled = Boolean(ui.working) || (s.aeRunning && s.plugins.some((p) => p.status === 'update-available' && p.touchesAe !== false));
    $('refresh').disabled = Boolean(ui.working);
    renderBanners();
    renderTargets();
    renderPlugins();
    Array.from($('plugins').children).forEach((node, i) => { const p = s.plugins[i]; if (!p) return; if (cardStates.has(p.id) && cardStates.get(p.id) !== p.status) LumaMotion.enter(node.querySelector('.badge') || node); cardStates.set(p.id, p.status); });
    if ($('versions-dialog').open) {
      const plugin = s.plugins.find(p => p.id === ui.versionsPlugin);
      if (plugin?.versions) { const top = $('versions-dialog').scrollTop; openVersions(plugin); $('versions-dialog').scrollTop = top; }
    }
    if (lic.status) renderLicense();
  }

  // ---------- license ----------
  // Shown before anything else while licensing is on and this computer has
  // no key. Test phase: "Create license key" registers right away.

  // skipped: "나중에 등록" was pressed; the gate stays away until a download
  // needs a license or the footer button is pressed.
  const lic = { status: null, view: 'start', created: null, pendingKey: null, error: null, busy: false, skipped: false, help: false,
    agreed: false, legal: null, legalError: null, legalTab: 'terms' };

  // A download the license server refused: bring the gate back.
  const LICENSE_DOWNLOAD_CODES = ['LICENSE_REQUIRED', 'LICENSE_EXPIRED', 'NOT_ACTIVATED', 'REVOKED'];
  async function licenseNeeded(error) {
    if (!error || !LICENSE_DOWNLOAD_CODES.includes(error.code)) return false;
    lic.skipped = false; lic.view = 'start';
    lic.error = t().errors[error.code] || error.message;
    await loadLicense(true);
    return true;
  }

  async function loadLicense(refresh = false) {
    const response = await api.license.status(refresh);
    if (response.error) { lic.status = { enabled: false }; return; }
    lic.status = response.result;
    if (lic.status.enabled && !lic.status.registered && !lic.legal) loadLegal();
    if (lic.status.notice && ['REVOKED', 'NOT_ACTIVATED', 'UNKNOWN_KEY'].includes(lic.status.notice.code)) {
      toast(t().license.removed, 'error');
    }
    renderLicense();
  }

  async function loadLegal() {
    const response = await api.license.legal();
    if (response.error) lic.legalError = response.error; else { lic.legal = response.result; lic.legalError = null; }
    renderLicense();
  }

  const planName = (plan) => t().license.plans[plan] || plan;
  const deviceMeta = (d) => `${d.platform === 'win' ? 'Windows' : d.platform === 'mac' ? 'macOS' : ''} · ${new Date(d.createdAt * 1000).toLocaleDateString(ui.language)}`;

  // In the settings dialog the key is hidden until the eye button is pressed.
  const maskKey = (key) => `${key.slice(0, 5)}${key.slice(5, -4).replace(/[0-9A-Z]/g, '•')}${key.slice(-4)}`;
  function eyeIcon(open) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '16'); svg.setAttribute('height', '16'); svg.setAttribute('aria-hidden', 'true');
    const add = (tag, attrs) => { const n = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); svg.append(n); };
    const line = { fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
    add('path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z', ...line });
    add('circle', { cx: '12', cy: '12', r: '3', ...line });
    if (!open) add('path', { d: 'M4 4l16 16', ...line });
    return svg;
  }

  function keyBox(key, { hideable = false } = {}) {
    const shown = !hideable || lic.revealKey;
    const eye = hideable ? el('button', {
      type: 'button', class: 'ghost icon-button', title: shown ? t().license.hideKey : t().license.showKey, 'aria-label': shown ? t().license.hideKey : t().license.showKey, 'aria-pressed': shown ? 'true' : 'false',
      onclick: (event) => { event.preventDefault(); lic.revealKey = !lic.revealKey; renderLicenseDialog(); },
    }, eyeIcon(!shown)) : null;
    return el('div', { class: 'key-box' }, el('code', { class: shown ? '' : 'masked' }, shown ? key : maskKey(key)),
      el('span', { class: 'key-actions' }, eye,
        el('button', { type: 'button', class: 'ghost', onclick: async (event) => { event.preventDefault(); await api.copyText(key); toast(t().license.copied, 'success'); } }, t().license.copy)));
  }

  async function licenseAction(run) {
    lic.busy = true; lic.error = null; renderLicense();
    const response = await run();
    lic.busy = false;
    if (response.error) {
      if (response.error.code === 'DEVICE_LIMIT') {
        lic.view = 'limit';
        lic.limitDevices = response.error.devices || [];
      } else {
        lic.error = t().license.errors[response.error.code] || errorText(response.error);
      }
      renderLicense();
      return null;
    }
    return response.result;
  }

  function renderGate() {
    const gate = $('license-gate');
    const s = lic.status;
    const show = Boolean(s && s.enabled && ((!s.registered && !lic.skipped) || lic.view === 'created'));
    gate.hidden = !show;
    document.querySelector('main').inert = show;
    if (!show) return;
    const L = t().license;
    const gateBody = $('gate-body');
    gateBody.replaceChildren();
    const body = { append: (...nodes) => gateBody.append(...nodes.filter(Boolean)) };
    const error = lic.error ? el('p', { class: 'gate-error' }, lic.error) : null;
    const config = s.config || {};
    // Shown under every start screen: skip for now, lost key, legal pages.
    const later = el('button', { type: 'button', class: 'link', disabled: lic.busy, onclick: () => { lic.skipped = true; lic.error = null; lic.help = false; renderLicense(); } }, L.later);
    // Terms of use and privacy policy, readable here; creating, registering
    // or buying a key stays disabled until the box is ticked.
    const needsAgree = [];
    const gated = (button) => { button.disabled = button.disabled || !lic.agreed; needsAgree.push(button); return button; };
    const agreement = () => {
      const tabs = el('div', { class: 'legal-tabs', role: 'tablist' }, ['terms', 'privacy'].map((name) => el('button', {
        type: 'button', role: 'tab', class: lic.legalTab === name ? 'active' : '', 'aria-selected': lic.legalTab === name ? 'true' : 'false',
        onclick: () => { lic.legalTab = name; renderLicense(); },
      }, L[name])));
      const doc = lic.legal && lic.legal[lic.legalTab];
      const url = lic.legalTab === 'terms' ? config.termsUrl : config.privacyUrl;
      const text = el('div', { class: 'legal-text', tabindex: '0' });
      if (doc) {
        text.append(el('h4', {}, doc.title));
        for (const [type, ...rest] of doc.blocks || []) {
          if (type === 'h') text.append(el('h5', {}, rest[0]));
          else if (type === 'p') text.append(el('p', {}, rest[0]));
          else if (type === 'table') {
            const [header, ...rows] = rest;
            text.append(el('table', {}, el('tr', {}, header.map((c) => el('th', {}, c))), rows.map((r) => el('tr', {}, r.map((c) => el('td', {}, c))))));
          }
        }
      } else {
        text.append(el('p', {}, lic.legalError ? L.legalFailed : L.working));
      }
      const web = url ? el('button', { type: 'button', class: 'link legal-web', onclick: () => api.open(url) }, L.legalOpenWeb) : null;
      const box = el('input', { type: 'checkbox', id: 'agree-box', checked: lic.agreed, onchange: (event) => {
        lic.agreed = event.target.checked;
        for (const button of needsAgree) button.disabled = lic.busy || !lic.agreed;
        hint.hidden = lic.agreed;
      } });
      const hint = el('p', { class: 'gate-hint' }, L.agreeFirst);
      hint.hidden = lic.agreed;
      return el('div', { class: 'legal' }, tabs, text, web, el('label', { class: 'agree', for: 'agree-box' }, box, el('span', {}, L.agree)), hint);
    };
    const agreedVersion = () => (lic.legal && lic.legal.version) || config.legalVersion || undefined;
    const lostKey = lic.help
      ? el('p', { class: 'gate-help' }, config.supportEmail ? fill(L.lostKeyBody, { email: config.supportEmail }) : L.lostKeyNoEmail)
      : el('button', { type: 'button', class: 'link', onclick: () => { lic.help = true; renderLicense(); } }, L.lostKey);

    if (lic.view === 'created') {
      $('gate-title').textContent = L.createdTitle;
      body.append(el('p', {}, fill(L.createdBody, { n: s.maxDevices || 2 })), keyBox(lic.created),
        el('div', { class: 'gate-actions' }, el('button', { type: 'button', class: 'primary', onclick: () => { lic.view = 'start'; lic.created = null; renderLicense(); } }, L.start)));
      return;
    }
    if (lic.view === 'limit') {
      $('gate-title').textContent = L.limitTitle;
      body.append(el('p', {}, fill(L.limitBody, { n: (lic.limitDevices || []).length })), error,
        el('ul', { class: 'device-list' }, (lic.limitDevices || []).map((d) => el('li', {},
          el('span', {}, d.name, el('div', { class: 'meta' }, deviceMeta(d))),
          el('button', { type: 'button', disabled: lic.busy, onclick: async () => {
            const result = await licenseAction(() => api.license.free(lic.pendingKey, d.activationId, agreedVersion()));
            if (result) { lic.view = 'start'; lic.status = result; renderLicense(); toast(L.registered, 'success'); }
          } }, L.release)))),
        el('div', { class: 'gate-actions' }, el('button', { type: 'button', class: 'ghost', onclick: () => { lic.view = 'enter'; renderLicense(); } }, L.back)));
      return;
    }
    if (lic.view === 'purchasing') {
      $('gate-title').textContent = L.purchasingTitle;
      body.append(el('p', {}, L.purchasingBody), error,
        el('div', { class: 'gate-actions' }, el('button', { type: 'button', class: 'ghost', onclick: () => { lic.view = 'start'; lic.error = null; renderLicense(); } }, L.back)));
      return;
    }

    $('gate-title').textContent = L.title;
    if (config.error && !config.testKeys && !config.payments) {
      body.append(el('p', {}, L.offline), el('div', { class: 'gate-actions' },
        el('button', { type: 'button', class: 'primary', disabled: lic.busy, onclick: () => loadLicense(false) }, L.retry), later));
      return;
    }
    body.append(el('p', {}, fill(config.testKeys ? L.introTest : L.intro, { n: config.maxDevices || 2 })), error);
    const actions = el('div', { class: 'gate-actions' });
    if (lic.view === 'enter') {
      const input = el('input', { class: 'key-input', placeholder: 'LUMA-XXXXX-XXXXX-XXXXX-XXXXX', autocomplete: 'off', spellcheck: 'false', 'aria-label': L.keyLabel, value: lic.pendingKey || '' });
      const submit = async () => {
        lic.pendingKey = input.value.trim();
        if (!lic.pendingKey || !lic.agreed) return;
        const result = await licenseAction(() => api.license.activate(lic.pendingKey, agreedVersion()));
        if (result) { lic.status = result; lic.view = 'start'; renderLicense(); toast(L.registered, 'success'); }
      };
      input.addEventListener('keydown', (event) => { if (event.key === 'Enter') submit(); });
      body.append(agreement());
      actions.append(input,
        gated(el('button', { type: 'button', class: 'primary', disabled: lic.busy, onclick: submit }, lic.busy ? L.working : L.register)),
        el('button', { type: 'button', class: 'ghost', disabled: lic.busy, onclick: () => { lic.view = 'start'; lic.error = null; renderLicense(); } }, L.back),
        lostKey);
      body.append(actions);
      setTimeout(() => input.focus(), 0);
      return;
    }
    body.append(agreement());
    if (config.testKeys) {
      actions.append(gated(el('button', { type: 'button', class: 'primary', disabled: lic.busy, onclick: async () => {
        if (!lic.agreed) return;
        const result = await licenseAction(() => api.license.generate(agreedVersion()));
        if (result) { lic.status = result; lic.created = result.key; lic.view = 'created'; renderLicense(); }
      } }, lic.busy ? L.working : L.generate)));
    }
    if (config.payments) {
      actions.append(gated(el('button', { type: 'button', class: config.testKeys ? '' : 'primary', disabled: lic.busy, onclick: async () => {
        if (!lic.agreed) return;
        lic.view = 'purchasing'; lic.error = null; renderLicense();
        const result = await licenseAction(() => api.license.purchase(ui.language, agreedVersion()));
        if (result) { lic.status = result; lic.created = result.key; lic.view = 'created'; renderLicense(); }
      } }, L.buy)));
    }
    actions.append(el('button', { type: 'button', class: 'link', disabled: lic.busy, onclick: () => { lic.view = 'enter'; lic.error = null; renderLicense(); } }, L.haveKey), later);
    body.append(actions);
  }

  // 환경설정: language and license.
  function renderSettingsDialog() {
    const s = lic.status;
    const L = t().license;
    $('settings-title').textContent = t().settings;
    $('language-title').textContent = t().language;
    $('language').value = ui.language;
    $('license-title').textContent = L.manageTitle;
    $('license-close').textContent = L.close;
    $('license-section').hidden = !(s && s.enabled);
    const dialogBody = $('license-body');
    dialogBody.replaceChildren();
    const body = { append: (...nodes) => dialogBody.append(...nodes.filter(Boolean)) };
    if (!s || !s.enabled) return;
    if (!s.registered) {
      body.append(el('p', { class: 'note' }, L.noLicense), el('button', { type: 'button', class: 'primary', onclick: (event) => {
        event.preventDefault();
        $('settings-dialog').close();
        lic.skipped = false; lic.view = 'start'; lic.error = null;
        loadLicense(false);
      } }, L.registerLater));
      return;
    }
    body.append(
      el('div', { class: 'license-row' }, el('span', {}, L.plan), el('strong', {}, planName(s.plan))),
      keyBox(s.key, { hideable: true }),
      el('div', { class: 'license-row' }, el('span', {}, L.devices), el('strong', {}, `${s.devices.length} / ${s.maxDevices}`)),
      el('ul', { class: 'device-list' }, s.devices.map((d) => el('li', {},
        el('span', {}, d.name, d.current ? ` (${L.thisComputer})` : '', el('div', { class: 'meta' }, deviceMeta(d))),
        el('button', { type: 'button', class: 'danger', disabled: lic.busy, onclick: async (event) => {
          event.preventDefault();
          if (d.current && !window.confirm(L.releaseSelfConfirm)) return;
          const response = await api.license.deactivate(d.activationId);
          if (response.error) { toast(errorText(response.error), 'error'); return; }
          lic.status = response.result;
          if (!lic.status.registered) $('settings-dialog').close();
          renderLicense();
        } }, L.release)))),
      s.persisted === false ? el('p', { class: 'note' }, L.notPersisted) : null);
  }

  function renderLicense() {
    const s = lic.status;
    renderGate();
    if ($('settings-dialog').open) renderSettingsDialog();
  }

  // ---------- wiring ----------

  api.onProgress((progress) => {
    if (!ui.progress[progress.id]) return;
    ui.progress[progress.id] = progress;
    if (progress.id === '__manager__') { preserveView(renderBanners); return; }
    const node = progressNodes.get(progress.id);
    if (!node || !node.isConnected) { preserveView(renderPlugins); return; }
    const ratio = progress.phase === 'download' && progress.total ? Math.max(0, Math.min(1, progress.received / progress.total)) : null;
    node.firstChild.classList.toggle('indeterminate', ratio == null);
    node.firstChild.firstChild.style.width = ratio == null ? '35%' : '100%';
    node.firstChild.firstChild.style.transform = ratio == null ? '' : `scaleX(${ratio})`;
    LumaMotion.number(node.lastChild, ratio == null ? (t().phase[progress.phase] || '') : `${t().phase[progress.phase] || ''} ${Math.round(ratio * 100)}%`);
  });
  $('versions-dialog').addEventListener('close', () => {
    [...document.querySelectorAll('[data-focus-key]')].find(n => n.dataset.focusKey === ui.versionsTrigger)?.focus({ preventScroll: true });
  });
  $('refresh').addEventListener('click', () => load(true));
  $('update-all').addEventListener('click', updateAll);
  $('copy-report').addEventListener('click', copyReport);
  $('open-settings').addEventListener('click', () => { lic.revealKey = false; renderSettingsDialog(); $('settings-dialog').showModal(); });
  $('settings-dialog').addEventListener('close', () => { lic.revealKey = false; });
  $('language').addEventListener('change', async (event) => {
    ui.language = event.target.value;
    await api.saveSettings({ language: ui.language });
    preserveView(render);
    renderSettingsDialog();
  });
  // Pick up AE being opened/closed and new installs without a manual refresh.
  setInterval(() => { if (!ui.working && document.visibilityState === 'visible') load(false); }, 8000);

  if (api.onStatusChanged) api.onStatusChanged(() => { if (!ui.working) load(false); });
  load(true);
  loadLicense(true);
})();
