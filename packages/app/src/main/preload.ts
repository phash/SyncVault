import { contextBridge, ipcRenderer } from 'electron';

const VALID_CHANNELS = [
  'service:status-changed',
  'job:progress',
  'job:finished',
  'update:available',
  'update:not-available',
  'update:download-progress',
  'update:downloaded',
  'update:error',
  // Task 10: emitted by auto-updater hook when pre-update backup fails.
  'update:backup-failed',
  // FUNC-S-57: main → renderer deep-link navigation (syncvault:// URLs).
  'deep-link:navigate',
] as const;

type ValidChannel = (typeof VALID_CHANNELS)[number];

function isValidChannel(channel: string): channel is ValidChannel {
  return (VALID_CHANNELS as readonly string[]).includes(channel);
}

contextBridge.exposeInMainWorld('syncvault', {
  // Window controls
  window: {
    minimize: (): Promise<void> => ipcRenderer.invoke('window:minimize'),
    maximize: (): Promise<void> => ipcRenderer.invoke('window:maximize'),
    close: (): Promise<void> => ipcRenderer.invoke('window:close'),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke('window:isMaximized'),
  },

  // Service connection
  service: {
    getStatus: (): Promise<'running' | 'stopped' | 'error'> => ipcRenderer.invoke('service:status'),
    getAuthToken: (): Promise<string | null> => ipcRenderer.invoke('service:authToken'),
    waitReady: (): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('service:waitReady'),
    /**
     * K2 (audit v0.4.2): relaunches the whole app, which re-runs the embedded
     * service startup path. The Settings page exposes this as "Restart service".
     */
    restart: (): Promise<void> => ipcRenderer.invoke('service:restart'),
  },

  // Update management
  update: {
    getStatus: () => ipcRenderer.invoke('update:getStatus'),
    checkForUpdates: (): Promise<void> => ipcRenderer.invoke('update:check'),
    downloadUpdate: (): Promise<void> => ipcRenderer.invoke('update:download'),
    installAndRestart: (): Promise<void> => ipcRenderer.invoke('update:install'),
  },

  // App info
  app: {
    getVersion: (): Promise<string> => ipcRenderer.invoke('app:version'),
    getDocsPath: (): Promise<string> => ipcRenderer.invoke('app:getDocsPath'),
    /** Open the bundled manual in the user's default browser. */
    openDocs: (): Promise<{ success: boolean; code?: string; error?: string }> =>
      ipcRenderer.invoke('app:openDocs'),
    /** Set whether SyncVault opens at Windows login. */
    setAutostart: (enabled: boolean): Promise<void> =>
      ipcRenderer.invoke('app:setAutostart', enabled),
    /** Read the current login-item state from the OS. */
    getAutostart: (): Promise<boolean> => ipcRenderer.invoke('app:getAutostart'),
  },

  // Shell integration
  shell: {
    openExternal: (url: string): Promise<void> => ipcRenderer.invoke('shell:openExternal', url),
  },

  // Native dialogs
  dialog: {
    openDirectory: (): Promise<string | null> => ipcRenderer.invoke('dialog:openDirectory'),
  },

  // Backup & restore
  backup: {
    restore: (source: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('backup:restore', source),
  },

  // Event listeners — only allow whitelisted channels
  on: (channel: string, callback: (...args: unknown[]) => void): void => {
    if (isValidChannel(channel)) {
      ipcRenderer.on(channel, (_event, ...args: unknown[]) => callback(...args));
    }
  },

  removeAllListeners: (channel: string): void => {
    if (isValidChannel(channel)) {
      ipcRenderer.removeAllListeners(channel);
    }
  },
});
