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
  // H-2 / F4: the link to port 7432 changed after startup (service came up,
  // pairing appeared) — the renderer asked once on mount.
  'service:link-changed',
  // F8: a background scan for unreachable job folders finished.
  'service:unreachable-folders-changed',
  // The service start (first, or after a config restore) finished.
  'service:ready',
  // Review 2026-11-12 #180: the window was maximized or restored.
  'window:maximized-changed',
] as const;

type ValidChannel = (typeof VALID_CHANNELS)[number];

function isValidChannel(channel: string): channel is ValidChannel {
  return (VALID_CHANNELS as readonly string[]).includes(channel);
}

/**
 * APP-21: subscribe to ONE main → renderer channel and get back an
 * unsubscribe that removes only this listener. The generic
 * `removeAllListeners(channel)` would also tear down the Update page's own
 * listener when an app-level (sidebar badge / toast) subscriber unmounts.
 */
function subscribe<T>(
  channel: ValidChannel,
  callback: (payload: T) => void,
  fallback: unknown = {},
): () => void {
  const listener = (_event: unknown, payload?: unknown): void => {
    // Payload shapes are produced by our own main process (auto-updater.ts);
    // an older sender may emit no payload at all → `fallback`.
    callback((payload ?? fallback) as T);
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

contextBridge.exposeInMainWorld('syncvault', {
  // Window controls
  window: {
    minimize: (): Promise<void> => ipcRenderer.invoke('window:minimize'),
    maximize: (): Promise<void> => ipcRenderer.invoke('window:maximize'),
    close: (): Promise<void> => ipcRenderer.invoke('window:close'),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke('window:isMaximized'),
    /** The window was maximized (true) or restored (false). Returns the unsubscribe. */
    onMaximizedChange: (callback: (maximized: boolean) => void): (() => void) =>
      subscribe('window:maximized-changed', callback, false),
  },

  // Service connection
  service: {
    getStatus: (): Promise<'running' | 'stopped' | 'error'> => ipcRenderer.invoke('service:status'),
    getAuthToken: (): Promise<string | null> => ipcRenderer.invoke('service:authToken'),
    /** SVC-6: 'embedded' | 'paired' | 'needs-pairing' | 'foreign' | 'unreachable'. */
    getLink: (): Promise<'embedded' | 'paired' | 'needs-pairing' | 'foreign' | 'unreachable'> =>
      ipcRenderer.invoke('service:link'),
    /** Ask an administrator (UAC) to pair this user with the Windows Service. */
    pair: (): Promise<{
      state: string;
      error?: 'cancelled' | 'refused' | 'failed';
    }> => ipcRenderer.invoke('service:pair'),
    /**
     * SEC-6: let the service account reach these folders (UAC). Review B1:
     * `{ path, needsWrite }` asks Modify where the folder is written.
     */
    grant: (
      folders: Array<string | { path: string; needsWrite: boolean }>,
    ): Promise<{
      ok: boolean;
      error?: 'invalid' | 'cancelled' | 'refused' | 'failed' | 'unsupported-name' | 'mapped-drive';
    }> => ipcRenderer.invoke('service:grant', folders),
    /** SEC-6: job folders the service cannot reach (found after connecting). */
    getUnreachableFolders: (): Promise<string[]> =>
      ipcRenderer.invoke('service:unreachableFolders'),
    /** Round 3, T2: scan the folders again (after switching an entry on). */
    recheckUnreachableFolders: (): Promise<void> => ipcRenderer.invoke('service:recheckFolders'),
    /** "Dienst härten": status of every job folder for the virtual account. */
    getHardening: (): Promise<{
      offer: boolean;
      folders: Array<{
        path: string;
        state:
          | 'granted'
          | 'needs-grant'
          | 'missing'
          | 'network'
          | 'network-share'
          | 'network-share-password'
          | 'mapped-drive';
      }>;
    }> => ipcRenderer.invoke('service:hardening'),
    /** Review 2026-11-12 #15: only whether "Dienst härten" is offered. */
    getHardeningOffer: (): Promise<boolean> => ipcRenderer.invoke('service:hardeningOffer'),
    /** WP8: a Windows service can be set up here (Windows only), and its CLI. */
    getInstallOffer: (): Promise<{ available: boolean; cli: string | null }> =>
      ipcRenderer.invoke('service:installOffer'),
    /** Switch the service to its virtual account (UAC). */
    harden: (): Promise<{
      result:
        | 'done'
        | 'not-ready'
        | 'subfolders-not-ready'
        | 'cancelled'
        | 'failed'
        | 'left-stopped'
        | 'account-unknown'
        | 'busy';
    }> => ipcRenderer.invoke('service:harden'),
    waitReady: (): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('service:waitReady'),
    /**
     * The start phase running right now (null: none). Answers at once, also
     * while `waitReady` is still pending — for a "start takes long" notice.
     */
    getStartupPhase: (): Promise<string | null> => ipcRenderer.invoke('service:startupPhase'),
    /**
     * K2 (audit v0.4.2): relaunches the whole app, which re-runs the embedded
     * service startup path. The Settings page exposes this as "Restart service".
     */
    restart: (): Promise<void> => ipcRenderer.invoke('service:restart'),
    /** H-2 / F4: the link changed after startup. Returns the unsubscribe. */
    onLinkChanged: (
      callback: (
        state: 'embedded' | 'paired' | 'needs-pairing' | 'foreign' | 'unreachable',
      ) => void,
    ): (() => void) => subscribe('service:link-changed', callback),
    /** F8: a background unreachable-folder scan finished. Returns the unsubscribe. */
    onUnreachableFoldersChanged: (callback: (folders: string[]) => void): (() => void) =>
      subscribe('service:unreachable-folders-changed', callback, []),
    /**
     * Pushed when a service start finished — the first one and every later
     * one (config restore). A listener attached afterwards misses it: ask
     * `waitReady()` as well. Returns the unsubscribe.
     */
    onReady: (callback: (result: { success: boolean; error?: string }) => void): (() => void) =>
      subscribe('service:ready', callback, { success: false }),
  },

  // Deep links (syncvault://…)
  deepLink: {
    /** The link that arrived before anyone listened, or null. Exactly once. */
    consumePending: (): Promise<{ action: string; params: Record<string, string> } | null> =>
      ipcRenderer.invoke('deep-link:consumePending'),
    /** A link arrived — fetch it with `consumePending`. Returns the unsubscribe. */
    onNavigate: (callback: () => void): (() => void) =>
      subscribe<unknown>('deep-link:navigate', () => callback()),
  },

  // Update management
  update: {
    getStatus: () => ipcRenderer.invoke('update:getStatus'),
    checkForUpdates: (): Promise<void> => ipcRenderer.invoke('update:check'),
    downloadUpdate: (): Promise<void> => ipcRenderer.invoke('update:download'),
    /** Review 2026-11-12 #153: whether the app looks for updates by itself. */
    getAutoCheck: (): Promise<boolean> => ipcRenderer.invoke('update:getAutoCheck'),
    setAutoCheck: (enabled: boolean): Promise<void> =>
      ipcRenderer.invoke('update:setAutoCheck', enabled),
    /**
     * APP-30: resolves `{ installed: false }` when the user declined the
     * "syncs are running" confirmation shown by the main process.
     */
    installAndRestart: (): Promise<{ installed: boolean }> => ipcRenderer.invoke('update:install'),
    /** APP-21: app-level "update available" subscription. */
    onAvailable: (callback: (info: { version: string; releaseDate?: string }) => void) =>
      subscribe('update:available', callback),
    /** APP-21: the pre-update config backup failed (the update still proceeds). */
    onBackupFailed: (callback: (info: { version?: string; message?: string }) => void) =>
      subscribe('update:backup-failed', callback),
    /** Subscribe to "update downloaded and ready to install". */
    onDownloaded: (callback: (info: { version: string }) => void) =>
      subscribe('update:downloaded', callback),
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
    /** Whether a launch at login opens in the tray instead of the window. */
    getStartInTray: (): Promise<boolean> => ipcRenderer.invoke('app:getStartInTray'),
    setStartInTray: (enabled: boolean): Promise<void> =>
      ipcRenderer.invoke('app:setStartInTray', enabled),
    /** Review 2026-11-12 #54: the UI language this user applied (per user). */
    setUiLanguage: (language: string): Promise<void> =>
      ipcRenderer.invoke('app:setUiLanguage', language),
  },

  // Shell integration
  shell: {
    openExternal: (url: string): Promise<void> => ipcRenderer.invoke('shell:openExternal', url),
  },

  // Native dialogs
  dialog: {
    openDirectory: (): Promise<string | null> => ipcRenderer.invoke('dialog:openDirectory'),
  },

  // Review 2026-11-12 #78: does the USER see this folder (a mapped drive the
  // service account cannot)? A boolean only.
  fs: {
    existsForUser: (path: string): Promise<boolean> => ipcRenderer.invoke('fs:existsForUser', path),
  },

  // Backup & restore
  backup: {
    /**
     * APP-22: `{ success:false, code:'jobs-running', count, error }` when syncs
     * were still running after the wait deadline — nothing was changed.
     * F3: `code:'service-mode'` while linked to the Windows Service.
     */
    restore: (
      source: string,
    ): Promise<{
      success: boolean;
      error?: string;
      code?: 'jobs-running' | 'service-mode';
      count?: number;
      trackingLost?: boolean;
      notice?: string;
    }> => ipcRenderer.invoke('backup:restore', source),
  },

  // 0.11.2 "Fehler an den Entwickler schicken": main collects and sends; the
  // renderer passes only the description, the reply address and item ids.
  report: {
    collect: (): Promise<
      Array<{
        id: string;
        title: string;
        available: boolean;
        text: string;
        truncated: boolean;
        note?: string;
      }>
    > => ipcRenderer.invoke('report:collect'),
    /** Every field as it would be sent (the report key masked); null: invalid input. */
    preview: (input: {
      description: string;
      contact?: string;
      includedIds: string[];
      kind?: 'bug' | 'feedback';
    }): Promise<string | null> => ipcRenderer.invoke('report:preview', input),
    send: (input: {
      description: string;
      contact?: string;
      includedIds: string[];
      kind?: 'bug' | 'feedback';
    }): Promise<
      | { ok: true; id: string | null }
      | {
          ok: false;
          reason:
            | 'offline'
            | 'timeout'
            | 'rate-limited'
            | 'too-large'
            | 'rejected'
            | 'server'
            | 'outdated'
            | 'not-configured';
          retryAfterSec?: number;
          detail?: string;
        }
    > => ipcRenderer.invoke('report:send', input),
    save: (input: {
      description: string;
      contact?: string;
      includedIds: string[];
      kind?: 'bug' | 'feedback';
    }): Promise<{ saved: true } | { saved: false; reason: 'cancelled' | 'invalid' }> =>
      ipcRenderer.invoke('report:save', input),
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
