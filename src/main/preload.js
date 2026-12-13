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
  open: (url) => ipcRenderer.invoke('luma:open', { url }),
  revealBackups: () => ipcRenderer.invoke('luma:reveal-backups'),
  copyReport: (locale) => ipcRenderer.invoke('luma:report', { locale }),
  onProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('luma:progress', listener);
    return () => ipcRenderer.removeListener('luma:progress', listener);
  },
});
