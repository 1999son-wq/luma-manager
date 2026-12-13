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
    openNotes: new Set(),
    cepConsent: false,
    selectedTargets: null,
  };

  const detectLanguage = () => {
    const lang = (navigator.language || 'en').slice(0, 2);
    return STRINGS[lang] ? lang : 'en';
  };
  const t = () => STRINGS[ui.language] || STRINGS.en;
  const fill = (text, values) => text.replace(/\{(\w+)\}/g, (_m, key) => (values[key] ?? ''));
  const local = (value) => (value == null ? '' : typeof value === 'string' ? value : value[ui.language] || value.en || Object.values(value)[0] || '');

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

  function errorText(error) {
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
    render();
  }

  // ---------- actions ----------

  async function runInstall(plugin, aeTargets) {
    ui.working = plugin.id;
    ui.progress[plugin.id] = { phase: 'download', received: 0, total: plugin.size };
    render();
    let response = await api.install(plugin.id, { aeTargets, allowUnsignedCep: ui.cepConsent });
    if (response.error && response.error.code === 'CEP_CONSENT_REQUIRED') {
      const ok = await confirmDialog({
        title: t().cepTitle,
        body: fill(t().cepBody, { versions: (response.error.cepVersions || [11, 12]).join(', ') }),
        ok: t().allow,
      });
      if (ok) {
        ui.cepConsent = true;
        response = await api.install(plugin.id, { aeTargets, allowUnsignedCep: true });
      } else {
        response = null;
      }
    }
    ui.working = null;
    delete ui.progress[plugin.id];
    // Refresh first so the card already shows the new state when the toast appears.
    await load();
    if (response && response.error) { if (!(await licenseNeeded(response.error))) toast(errorText(response.error), 'error'); }
    else if (response) toast(fill(plugin.isApp && !plugin.touchesAe ? t().doneInstallApp : t().doneInstall, { name: local(plugin.name), v: plugin.latestVersion }), 'success');
    return Boolean(response && !response.error);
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
    if (response.error) toast(errorText(response.error), 'error');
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
    if (s.catalogError) {
      const { offline, cached } = s.catalogError;
      const text = offline ? t().offline : cached ? t().catalogStale : `${t().catalogFailed} ${errorText(s.catalogError)}`;
      box.append(banner(offline || cached ? 'warn' : 'error', text));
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
      box.append(banner('info', message, action));
    } else if (latest && compareVersions(latest.latestVersion, s.managerVersion) > 0) {
      box.append(banner('info', fill(t().managerUpdate, { v: latest.latestVersion }),
        latest.downloadUrl ? el('button', { class: 'link', type: 'button', onclick: () => api.open(latest.downloadUrl) }, t().download) : null));
    }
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
    if (!progress) return null;
    const label = t().phase[progress.phase] || '';
    const ratio = progress.phase === 'download' && progress.total ? progress.received / progress.total : null;
    const bar = el('div', { class: `bar${ratio == null ? ' indeterminate' : ''}` }, el('span'));
    if (ratio != null) bar.firstChild.style.width = `${Math.round(ratio * 100)}%`;
    return el('div', { class: 'progress' }, bar, el('span', { class: 'muted' },
      ratio != null ? `${label} ${Math.round(ratio * 100)}%` : label));
  }

  function renderPlugins() {
    const box = $('plugins');
    box.replaceChildren();
    for (const plugin of ui.status.plugins) {
      const versions = el('div', { class: 'versions' },
        el('span', {}, `${t().installed} `, el('b', {}, plugin.installedVersion || plugin.externalVersion || '—')),
        plugin.latestVersion ? el('span', {}, `${t().latest} `, el('b', {}, plugin.latestVersion)) : null);
      const notes = local(plugin.releaseNotes);
      const details = notes ? el('details', {
        open: ui.openNotes.has(plugin.id),
        ontoggle: (event) => { if (event.target.open) ui.openNotes.add(plugin.id); else ui.openNotes.delete(plugin.id); },
      }, el('summary', {}, t().releaseNotes), el('p', { class: 'notes' }, notes)) : null;
      let hint = null;
      if (plugin.status === 'external') hint = fill(t().externalNote, { v: plugin.externalVersion === 'unknown' ? '' : plugin.externalVersion });
      if (plugin.status === 'broken') hint = t().brokenNote;
      box.append(el('article', { class: `card status-${plugin.status}` },
        el('div', { class: 'card-main' },
          el('div', { class: 'title-row' },
            el('h3', {}, local(plugin.name)),
            el('span', { class: `badge ${plugin.status}` }, t().status[plugin.status] || plugin.status)),
          plugin.description ? el('p', { class: 'description' }, local(plugin.description)) : null,
          versions,
          hint ? el('p', { class: 'hint' }, hint) : null,
          details,
          progressView(plugin)),
        el('div', { class: 'card-actions' }, pluginActions(plugin))));
    }
  }

  function render() {
    if (!ui.status) return;
    const s = ui.status;
    document.documentElement.lang = ui.language;
    $('language').value = ui.language;
    $('refresh').textContent = t().refresh;
    $('targets-title').textContent = t().aeTargets;
    $('targets-note').textContent = t().targetsNote;
    $('open-backups').textContent = t().openBackups;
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
    if (lic.status) renderLicense();
  }

  // ---------- license ----------
  // Shown before anything else while licensing is on and this computer has
  // no key. Test phase: "Create license key" registers right away.

  // skipped: "나중에 등록" was pressed; the gate stays away until a download
  // needs a license or the footer button is pressed.
  const lic = { status: null, view: 'start', created: null, pendingKey: null, error: null, busy: false, skipped: false, help: false };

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
    if (lic.status.notice && ['REVOKED', 'NOT_ACTIVATED', 'UNKNOWN_KEY'].includes(lic.status.notice.code)) {
      toast(t().license.removed, 'error');
    }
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
    const legal = el('p', { class: 'gate-legal' },
      config.privacyUrl ? el('button', { type: 'button', class: 'link', onclick: () => api.open(config.privacyUrl) }, L.privacy) : null,
      config.privacyUrl && config.termsUrl ? ' · ' : null,
      config.termsUrl ? el('button', { type: 'button', class: 'link', onclick: () => api.open(config.termsUrl) }, L.terms) : null);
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
            const result = await licenseAction(() => api.license.free(lic.pendingKey, d.activationId));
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
        if (!lic.pendingKey) return;
        const result = await licenseAction(() => api.license.activate(lic.pendingKey));
        if (result) { lic.status = result; lic.view = 'start'; renderLicense(); toast(L.registered, 'success'); }
      };
      input.addEventListener('keydown', (event) => { if (event.key === 'Enter') submit(); });
      actions.append(input,
        el('button', { type: 'button', class: 'primary', disabled: lic.busy, onclick: submit }, lic.busy ? L.working : L.register),
        el('button', { type: 'button', class: 'ghost', disabled: lic.busy, onclick: () => { lic.view = 'start'; lic.error = null; renderLicense(); } }, L.back),
        lostKey);
      body.append(actions);
      setTimeout(() => input.focus(), 0);
      return;
    }
    if (config.testKeys) {
      actions.append(el('button', { type: 'button', class: 'primary', disabled: lic.busy, onclick: async () => {
        const result = await licenseAction(() => api.license.generate());
        if (result) { lic.status = result; lic.created = result.key; lic.view = 'created'; renderLicense(); }
      } }, lic.busy ? L.working : L.generate));
    }
    if (config.payments) {
      actions.append(el('button', { type: 'button', class: config.testKeys ? '' : 'primary', disabled: lic.busy, onclick: async () => {
        lic.view = 'purchasing'; lic.error = null; renderLicense();
        const result = await licenseAction(() => api.license.purchase(ui.language));
        if (result) { lic.status = result; lic.created = result.key; lic.view = 'created'; renderLicense(); }
      } }, L.buy));
    }
    actions.append(el('button', { type: 'button', class: 'link', disabled: lic.busy, onclick: () => { lic.view = 'enter'; lic.error = null; renderLicense(); } }, L.haveKey), later);
    body.append(actions, legal);
  }

  function renderLicenseDialog() {
    const s = lic.status;
    const L = t().license;
    $('license-title').textContent = L.manageTitle;
    $('license-close').textContent = L.close;
    const dialogBody = $('license-body');
    dialogBody.replaceChildren();
    const body = { append: (...nodes) => dialogBody.append(...nodes.filter(Boolean)) };
    if (!s || !s.registered) return;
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
          if (!lic.status.registered) $('license-dialog').close();
          renderLicense();
        } }, L.release)))),
      s.persisted === false ? el('p', { class: 'note' }, L.notPersisted) : null);
  }

  function renderLicense() {
    const s = lic.status;
    const button = $('open-license');
    button.hidden = !(s && s.enabled);
    button.textContent = s && s.registered ? t().license.footer : t().license.registerLater;
    renderGate();
    if ($('license-dialog').open) renderLicenseDialog();
  }

  // ---------- wiring ----------

  api.onProgress((progress) => {
    if (!ui.progress[progress.id]) return;
    ui.progress[progress.id] = progress;
    if (progress.id === '__manager__') renderBanners(); else renderPlugins();
  });
  $('refresh').addEventListener('click', () => load(true));
  $('update-all').addEventListener('click', updateAll);
  $('open-backups').addEventListener('click', () => api.revealBackups());
  $('copy-report').addEventListener('click', copyReport);
  $('open-license').addEventListener('click', () => {
    if (lic.status && !lic.status.registered) { lic.skipped = false; lic.view = 'start'; loadLicense(false); return; }
    lic.revealKey = false; renderLicenseDialog(); $('license-dialog').showModal();
  });
  $('license-dialog').addEventListener('close', () => { lic.revealKey = false; });
  $('language').addEventListener('change', async (event) => {
    ui.language = event.target.value;
    await api.saveSettings({ language: ui.language });
    render();
  });
  // Pick up AE being opened/closed and new installs without a manual refresh.
  setInterval(() => { if (!ui.working && document.visibilityState === 'visible') load(false); }, 8000);

  load(true);
  loadLicense(true);
})();
