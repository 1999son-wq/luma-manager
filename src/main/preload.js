'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('luma', {
  platform: process.platform,
  status: (options) => ipcRenderer.invoke('luma:status', options || {}),
  install: (id, options) => ipcRenderer.invoke('luma:install', { id, ...(options || {}) }),
  uninstall: (id) => ipcRenderer.invoke('luma:uninstall', { id }),
  launch: (id) => ipcRenderer.invoke('luma:launch', { id }),
  updateManager: () => ipcRenderer.invoke('luma:self-update'),
  saveSettings: (settings) => ipcRenderer.invoke('luma:settings', settings),
  pickAeFolder: (title) => ipcRenderer.invoke('luma:pick-ae-folder', { title }),
  removeAeFolder: (pluginDir) => ipcRenderer.invoke('luma:remove-ae-folder', { pluginDir }),
  license: {
    status: (refresh) => ipcRenderer.invoke('luma:license', { refresh: refresh === true }),
    legal: () => ipcRenderer.invoke('luma:license-legal'),
    plans: () => ipcRenderer.invoke('luma:license-plans'),
    generate: (agreed) => ipcRenderer.invoke('luma:license-generate', { agreed }),
    activate: (key, agreed) => ipcRenderer.invoke('luma:license-activate', { key, agreed }),
    deactivate: (activationId) => ipcRenderer.invoke('luma:license-deactivate', { activationId }),
    free: (key, activationId, agreed) => ipcRenderer.invoke('luma:license-free', { key, activationId, agreed }),
    purchase: (locale, agreed) => ipcRenderer.invoke('luma:license-purchase', { locale, agreed }),
  },
  copyText: (text) => ipcRenderer.invoke('luma:copy', { text }),
  open: (url) => ipcRenderer.invoke('luma:open', { url }),
  copyReport: (locale) => ipcRenderer.invoke('luma:report', { locale }),
  onProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('luma:progress', listener);
    return () => ipcRenderer.removeListener('luma:progress', listener);
  },
});
