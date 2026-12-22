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

/** 0.11.2: one entry of "Folgendes wird gesendet" (scrubbed preview text). */
export interface ReportItemView {
  id: string;
  title: string;
  available: boolean;
  text: string;
  truncated: boolean;
  /** Why an unavailable item is missing: 'missing' | 'unreadable' | 'unreachable'. */
  note?: string;
}

export interface ReportInput {
  description: string;
  contact?: string;
  includedIds: string[];
  /** mrd-report-1 `kind`; default `bug`. */
  kind?: 'bug' | 'feedback';
}

export type ReportSendResult =
  /** `id` null: received, but without a number. */
  | { ok: true; id: string | null }
  | {
      ok: false;
      reason:
        | 'offline'
        /** No answer in time — it may have arrived. */
        | 'timeout'
        | 'rate-limited'
        | 'too-large'
        | 'rejected'
        | 'server'
        | 'outdated'
        | 'not-configured';
      retryAfterSec?: number;
      detail?: string;
    };

export type ReportSaveResult = { saved: true } | { saved: false; reason: 'cancelled' | 'invalid' };

export interface SyncVaultAPI {
  window: {
    minimize: () => Promise<void>;
    maximize: () => Promise<void>;
    close: () => Promise<void>;
    isMaximized: () => Promise<boolean>;
    /** The window was maximized (true) or restored (false). Returns the unsubscribe. */
    onMaximizedChange: (callback: (maximized: boolean) => void) => () => void;
  };
  service: {
    getStatus: () => Promise<'running' | 'stopped' | 'error'>;
    getAuthToken: () => Promise<string | null>;
    /** SVC-6: how the app is connected to port 7432. */
    getLink: () => Promise<'embedded' | 'paired' | 'needs-pairing' | 'foreign' | 'unreachable'>;
    /** Ask an administrator (UAC) to pair this user with the Windows Service. */
    pair: () => Promise<{
      state: string;
      error?: 'cancelled' | 'refused' | 'failed' | 'harden-first' | 'dir-foreign';
    }>;
    /**
     * SEC-6: let the service account reach these folders (UAC). Review B1:
     * `{ path, needsWrite }` asks Modify where the folder is written.
     */
    grant: (folders: Array<string | { path: string; needsWrite: boolean }>) => Promise<{
      ok: boolean;
      error?: 'invalid' | 'cancelled' | 'refused' | 'failed' | 'unsupported-name' | 'mapped-drive';
    }>;
    /** SEC-6: job folders the service cannot reach (found after connecting). */
    getUnreachableFolders: () => Promise<string[]>;
    /** Round 3, T2: scan the folders again (after switching an entry on). */
    recheckUnreachableFolders: () => Promise<void>;
    /** "Dienst härten": status of every job folder for the virtual account. */
    getHardening: () => Promise<{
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
    }>;
    /** Review 2026-11-12 #15: only whether "Dienst härten" is offered. */
    getHardeningOffer: () => Promise<boolean>;
    /** WP8: a Windows service can be set up here (Windows only), and its CLI. */
    getInstallOffer: () => Promise<{ available: boolean; cli: string | null }>;
    /** Switch the service to its virtual account (UAC). */
    harden: () => Promise<{
      result:
        | 'done'
        | 'not-ready'
        | 'subfolders-not-ready'
        | 'cancelled'
        | 'failed'
        | 'left-stopped'
        | 'account-unknown'
        | 'busy';
    }>;
    /**
     * Resolves when the service start finished. `getAuthToken()` waits for the
     * same start itself (bounded), so a request made earlier is held, not
     * answered without a token.
     */
    waitReady: () => Promise<{ success: boolean; error?: string }>;
    /** The start phase running right now (null: none); never waits. */
    getStartupPhase: () => Promise<string | null>;
    restart: () => Promise<void>;
    /** H-2 / F4: the link changed after startup. Returns the unsubscribe. */
    onLinkChanged: (
      callback: (
        state: 'embedded' | 'paired' | 'needs-pairing' | 'foreign' | 'unreachable',
      ) => void,
    ) => () => void;
    /** F8: a background unreachable-folder scan finished. Returns the unsubscribe. */
    onUnreachableFoldersChanged: (callback: (folders: string[]) => void) => () => void;
    /**
     * Pushed when a service start finished (first start, and after a config
     * restore). A listener attached later misses it — ask `waitReady()` too.
     */
    onReady: (callback: (result: { success: boolean; error?: string }) => void) => () => void;
  };
  deepLink: {
    /** The link that arrived before anyone listened, or null. Exactly once. */
    consumePending: () => Promise<{ action: string; params: Record<string, string> } | null>;
    /** A link arrived — fetch it with `consumePending`. Returns the unsubscribe. */
    onNavigate: (callback: () => void) => () => void;
  };
  update: {
    getStatus: () => Promise<UpdateStatusResult>;
    checkForUpdates: () => Promise<void>;
    downloadUpdate: () => Promise<void>;
    /** Review 2026-11-12 #153: whether the app looks for updates by itself. */
    getAutoCheck: () => Promise<boolean>;
    setAutoCheck: (enabled: boolean) => Promise<void>;
    /** Resolves `{ installed: false }` when the user declined the confirmation (APP-30). */
    installAndRestart: () => Promise<{ installed: boolean }>;
    /** APP-21: returns an unsubscribe that removes only this listener. */
    onAvailable: (
      callback: (info: { version: string; releaseDate?: string }) => void,
    ) => () => void;
    /** APP-21: the pre-update config backup failed; the update still proceeds. */
    onBackupFailed: (
      callback: (info: { version?: string; message?: string }) => void,
    ) => () => void;
    onDownloaded: (callback: (info: { version: string }) => void) => () => void;
  };
  app: {
    getVersion: () => Promise<string>;
    getDocsPath: () => Promise<string>;
    openDocs: () => Promise<{ success: boolean; code?: string; error?: string }>;
    setAutostart: (enabled: boolean) => Promise<void>;
    getAutostart: () => Promise<boolean>;
    getStartInTray: () => Promise<boolean>;
    setStartInTray: (enabled: boolean) => Promise<void>;
    /** Review 2026-11-12 #54: the UI language this user applied (per user). */
    setUiLanguage: (language: string) => Promise<void>;
  };
  shell: {
    openExternal: (url: string) => Promise<void>;
  };
  dialog: {
    openDirectory: () => Promise<string | null>;
  };
  /** Review 2026-11-12 #78: whether the user (not the service) sees a folder. */
  fs: {
    existsForUser: (path: string) => Promise<boolean>;
  };
  backup: {
    /** APP-22: `code: 'jobs-running'` when syncs were still running at the deadline. */
    restore: (source: string) => Promise<{
      success: boolean;
      error?: string;
      /**
       * F3: `service-mode` — linked to the Windows Service, nothing was changed.
       * #73: `restore-start-failed` — the service did not start on the restored
       * database; the previous one is back in place.
       */
      code?: 'jobs-running' | 'service-mode' | 'restore-start-failed';
      count?: number;
      /**
       * Success, but the live backup ledger could not be read: archives made
       * after the snapshot are untracked. `notice` says so, localized.
       */
      trackingLost?: boolean;
      notice?: string;
    }>;
  };
  /** 0.11.2 "Fehler an den Entwickler schicken" — main collects and sends. */
  report: {
    collect: () => Promise<ReportItemView[]>;
    /** Every field as it would be sent (the report key masked); null: invalid input. */
    preview: (input: ReportInput) => Promise<string | null>;
    send: (input: ReportInput) => Promise<ReportSendResult>;
    /** `invalid`: main refused the input (e.g. the reply address). */
    save: (input: ReportInput) => Promise<ReportSaveResult>;
  };
  on: (channel: string, callback: (...args: unknown[]) => void) => void;
  removeAllListeners: (channel: string) => void;
}

declare global {
  interface Window {
    syncvault: SyncVaultAPI;
  }
}
