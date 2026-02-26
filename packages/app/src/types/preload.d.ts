export interface SyncVaultAPI {
  window: {
    minimize: () => Promise<void>;
    maximize: () => Promise<void>;
    close: () => Promise<void>;
    isMaximized: () => Promise<boolean>;
  };
  service: {
    getStatus: () => Promise<'running' | 'stopped' | 'error'>;
    getAuthToken: () => Promise<string | null>;
  };
  on: (channel: string, callback: (...args: unknown[]) => void) => void;
  removeAllListeners: (channel: string) => void;
}

declare global {
  interface Window {
    syncvault: SyncVaultAPI;
  }
}
