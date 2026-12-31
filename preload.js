'use strict';
/* ARJO Rename preload. Narrow, explicit bridge only. */
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('arjoRename', {
  pickFiles: () => ipcRenderer.invoke('ar:pick-files'),
  pickFolder: options => ipcRenderer.invoke('ar:pick-folder', options),
  preview: (entries, rules) => ipcRenderer.invoke('ar:preview', { entries, rules }),
  apply: (entries, rules) => ipcRenderer.invoke('ar:apply', { entries, rules }),
  undo: id => ipcRenderer.invoke('ar:undo', { id }),
  history: () => ipcRenderer.invoke('ar:history'),
  presets: () => ipcRenderer.invoke('ar:presets'),
  presetSave: preset => ipcRenderer.invoke('ar:preset-save', preset),
  presetDelete: name => ipcRenderer.invoke('ar:preset-delete', { name }),
  exportPlan: (entries, rules, format) => ipcRenderer.invoke('ar:export', { entries, rules, format }),
});
