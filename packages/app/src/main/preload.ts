import { contextBridge, ipcRenderer } from 'electron';

const VALID_CHANNELS = [
  'service:status-changed',
  'job:progress',
  'job:finished',
  'update:available',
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
    getStatus: (): Promise<'running' | 'stopped' | 'error'> =>
      ipcRenderer.invoke('service:status'),
    getAuthToken: (): Promise<string | null> => ipcRenderer.invoke('service:authToken'),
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
