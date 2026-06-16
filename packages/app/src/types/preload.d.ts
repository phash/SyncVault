export interface UpdateStatusResult {
  kind: 'idle' | 'checking' | 'not-available' | 'available' | 'downloading' | 'ready' | 'error';
  version?: string;
  releaseDate?: string;
  percent?: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
  message?: string;
}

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
    waitReady: () => Promise<{ success: boolean; error?: string }>;
    restart: () => Promise<void>;
  };
  update: {
    getStatus: () => Promise<UpdateStatusResult>;
    checkForUpdates: () => Promise<void>;
    downloadUpdate: () => Promise<void>;
    installAndRestart: () => Promise<void>;
  };
  app: {
    getVersion: () => Promise<string>;
    getDocsPath: () => Promise<string>;
    openDocs: () => Promise<{ success: boolean; code?: string; error?: string }>;
    setAutostart: (enabled: boolean) => Promise<void>;
    getAutostart: () => Promise<boolean>;
  };
  shell: {
    openExternal: (url: string) => Promise<void>;
  };
  dialog: {
    openDirectory: () => Promise<string | null>;
  };
  backup: {
    restore: (source: string) => Promise<{ success: boolean; error?: string }>;
  };
  on: (channel: string, callback: (...args: unknown[]) => void) => void;
  removeAllListeners: (channel: string) => void;
}

declare global {
  interface Window {
    syncvault: SyncVaultAPI;
  }
}
