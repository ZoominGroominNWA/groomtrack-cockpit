'use strict';

/**
 * Preload — the narrow IPC bridge. Exposes window.cockpit to the renderer.
 * No secrets, keys, or session cookies ever cross this boundary: the renderer
 * asks main for sanitized identity, sanitized companies, and lead data only.
 */

const { contextBridge, ipcRenderer } = require('electron');

const VERSION = '0.4.2'; // keep in sync with package.json + main.js meta:info

contextBridge.exposeInMainWorld('cockpit', {
  version: VERSION,

  auth: {
    login: (email, password) => ipcRenderer.invoke('auth:login', { email, password }),
    logout: () => ipcRenderer.invoke('auth:logout'),
    current: () => ipcRenderer.invoke('auth:current')
  },

  companies: {
    forUser: () => ipcRenderer.invoke('companies:forUser')
  },

  data: {
    leads: (companyId) => ipcRenderer.invoke('data:leads', { companyId })
  },

  notes: {
    list: (companyId) => ipcRenderer.invoke('notes:list', { companyId }),
    save: (companyId, note) => ipcRenderer.invoke('notes:save', { companyId, note }),
    remove: (companyId, id) => ipcRenderer.invoke('notes:delete', { companyId, id })
  },

  panes: {
    // Signal that a pane (webview) finished loading; main decides whether to
    // auto-fill the login. webContentsId comes from webview.getWebContentsId().
    ready: (companyId, webContentsId) => ipcRenderer.invoke('pane:ready', { companyId, webContentsId })
  },

  meta: {
    info: () => ipcRenderer.invoke('meta:info')
  },

  updates: {
    // Fires when a new version finished downloading (packaged builds only).
    onReady: (cb) => {
      const handler = (_e, version) => cb(version);
      ipcRenderer.on('update:ready', handler);
      return () => ipcRenderer.removeListener('update:ready', handler);
    },
    // Quit + install the downloaded update immediately.
    restart: () => ipcRenderer.invoke('update:restart')
  },

  win: {
    toggleFullScreen: () => ipcRenderer.invoke('window:toggleFullScreen'),
    setFullScreen: (on) => ipcRenderer.invoke('window:setFullScreen', on),
    isFullScreen: () => ipcRenderer.invoke('window:isFullScreen'),
    // Subscribe to OS-driven full-screen changes; returns an unsubscribe fn.
    onFullScreenChange: (cb) => {
      const handler = (_e, on) => cb(!!on);
      ipcRenderer.on('window:fullscreen-changed', handler);
      return () => ipcRenderer.removeListener('window:fullscreen-changed', handler);
    }
  }
});
