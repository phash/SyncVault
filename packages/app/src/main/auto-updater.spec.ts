// ---------------------------------------------------------------------------
// SyncVault — auto-updater tests
// ---------------------------------------------------------------------------

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoist mock — accessible in both vi.mock factory and test bodies
// ---------------------------------------------------------------------------

const mockAutoUpdater = vi.hoisted(() => {
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
  return {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      if (!listeners[event]) listeners[event] = [];
      listeners[event].push(fn);
    }),
    checkForUpdates: vi.fn().mockResolvedValue(undefined),
    downloadUpdate: vi.fn().mockResolvedValue(undefined),
    quitAndInstall: vi.fn(),
    /** Helper: invoke all handlers registered for an event. */
    emit(event: string, ...args: unknown[]): void {
      for (const fn of listeners[event] ?? []) fn(...args);
    },
    _listeners: listeners,
  };
});

vi.mock('electron-updater', () => ({
  autoUpdater: mockAutoUpdater,
}));

// Real temp dir as userData so the debounce stamp (last-update-check.json)
// is written and read for real.
const userData = vi.hoisted(() => ({ dir: '' }));

const openExternal = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('electron', () => ({
  app: {
    getPath: (): string => userData.dir,
    getVersion: (): string => '0.10.8',
  },
  shell: { openExternal },
}));

// ---------------------------------------------------------------------------
// Shared mock window
// ---------------------------------------------------------------------------

/** #123: the logger is required now (no core import for a default). */
function quietLogger(): { info: () => void; warn: () => void; error: () => void } {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

const mockWindow = {
  isDestroyed: vi.fn().mockReturnValue(false),
  webContents: { send: vi.fn() },
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

function readStamp(): string | undefined {
  try {
    return readFileSync(path.join(userData.dir, 'last-update-check.json'), 'utf-8');
  } catch {
    return undefined;
  }
}

const hostPlatform = process.platform;

describe('auto-updater', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The in-app install exists on Windows only (owner decision R3 #27);
    // the Linux behaviour has its own describe block below.
    Object.defineProperty(process, 'platform', { value: 'win32' });
    userData.dir = mkdtempSync(path.join(os.tmpdir(), 'sv-updater-'));
    vi.resetModules();
    mockAutoUpdater.checkForUpdates.mockResolvedValue(undefined);
    mockWindow.isDestroyed.mockReturnValue(false);
    // Clear accumulated event listeners between tests
    for (const key of Object.keys(mockAutoUpdater._listeners)) {
      mockAutoUpdater._listeners[key] = [];
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(process, 'platform', { value: hostPlatform });
    rmSync(userData.dir, { recursive: true, force: true });
  });

  // Review 2026-11-12 #27 (owner decision R3 #27): a .deb / AppImage update
  // was installed (dpkg -i as root) on the strength of a sha512 from the
  // same server. No in-app install on Linux: report it, open the website.
  describe('Linux: no unsigned in-app install (#27)', () => {
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'linux' });
    });

    it('never installs on quit', async () => {
      const updater = await import('./auto-updater.js');
      updater.setupAutoUpdater(mockWindow as never, quietLogger());
      expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(false);
      const state = await import('./update-state.js');
      state.markUpdateDownloaded();
      expect(updater.isUpdateInstallInProgress()).toBe(false);
    });

    it('still reports the new version, marked for the download page', async () => {
      const updater = await import('./auto-updater.js');
      updater.setupAutoUpdater(mockWindow as never, quietLogger());
      mockAutoUpdater.emit('update-available', { version: '2.0.0', releaseDate: '2026-01-01' });
      expect(updater.getUpdateStatus()).toEqual({
        kind: 'available',
        version: '2.0.0',
        releaseDate: '2026-01-01',
        manual: true,
      });
      expect(mockWindow.webContents.send).toHaveBeenCalledWith('update:available', {
        version: '2.0.0',
        releaseDate: '2026-01-01',
        manual: true,
      });
    });

    it('Download opens the download page instead of downloading', async () => {
      const updater = await import('./auto-updater.js');
      updater.setupAutoUpdater(mockWindow as never, quietLogger());
      await updater.triggerUpdateDownload();
      expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
      expect(openExternal).toHaveBeenCalledWith(
        'https://syncvault.mr-development.de/download.html',
      );
    });

    it('Install never runs the package installer', async () => {
      const updater = await import('./auto-updater.js');
      updater.triggerInstall();
      expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled();
      expect(updater.isUpdateInstallInProgress()).toBe(false);
    });
  });

  it('Windows keeps the in-app download and the install on quit (#27 guard)', async () => {
    const updater = await import('./auto-updater.js');
    updater.setupAutoUpdater(mockWindow as never, quietLogger());
    expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(true);
    await updater.triggerUpdateDownload();
    expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });

  // ── Exported helpers ───────────────────────────────────────────────────────

  it('getUpdateStatus returns an object with a kind property', async () => {
    const { getUpdateStatus } = await import('./auto-updater.js');
    expect(getUpdateStatus()).toHaveProperty('kind');
  });

  it('triggerUpdateCheck calls autoUpdater.checkForUpdates', async () => {
    const { triggerUpdateCheck } = await import('./auto-updater.js');
    await triggerUpdateCheck();
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalled();
  });

  it('triggerInstall calls autoUpdater.quitAndInstall', async () => {
    const { triggerInstall } = await import('./auto-updater.js');
    triggerInstall();
    expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalled();
  });

  // Review 2026-11-12 #88: a quit that installs an update must never be
  // followed by a relaunch — the app would start under the running installer.
  it('triggerInstall marks the quit as an update install before quitting', async () => {
    vi.resetModules();
    const updater = await import('./auto-updater.js');
    expect(updater.isUpdateInstallInProgress()).toBe(false);
    let seenDuringQuit = false;
    mockAutoUpdater.quitAndInstall.mockImplementationOnce(() => {
      seenDuringQuit = updater.isUpdateInstallInProgress();
    });
    updater.triggerInstall();
    expect(seenDuringQuit).toBe(true);
  });

  // Review of #88: with autoInstallOnAppQuit, a plain quit after a finished
  // download runs the silent installer too — a second launch during that
  // quit must not relaunch the app under it either.
  it('counts a downloaded update as an install on quit', async () => {
    vi.resetModules();
    const updater = await import('./auto-updater.js');
    updater.setupAutoUpdater(mockWindow as never, quietLogger());
    expect(updater.isUpdateInstallInProgress()).toBe(false);
    mockAutoUpdater.emit('update-downloaded', { version: '2.0.0' });
    // Synchronously: electron-updater's quit handler can install as soon as
    // the event fired, before any pre-install work has finished.
    expect(updater.isUpdateInstallInProgress()).toBe(true);
    // #123: the flag is mirrored in update-state.ts (no electron-updater there).
    const state = await import('./update-state.js');
    state.setAutoInstallOnAppQuit(false);
    expect(updater.isUpdateInstallInProgress()).toBe(false);
    state.setAutoInstallOnAppQuit(true);
  });

  it('triggerUpdateDownload calls autoUpdater.downloadUpdate', async () => {
    const { triggerUpdateDownload } = await import('./auto-updater.js');
    await triggerUpdateDownload();
    expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalled();
  });

  // ── setupAutoUpdater ──────────────────────────────────────────────────────

  // Review 2026-11-12 #150: a feed claiming 99.0.0 that points at a genuine,
  // signed OLD installer passed the signature check and rolled the machine
  // back to a release with known security holes.
  describe('installer version check (Windows)', () => {
    const platform = process.platform;
    let original: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      original = vi.fn().mockResolvedValue(null);
      Object.assign(mockAutoUpdater, { verifyUpdateCodeSignature: original });
    });
    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: platform });
      Reflect.deleteProperty(mockAutoUpdater, 'verifyUpdateCodeSignature');
    });

    async function verifyWith(
      fileVersion: string | null,
      offered = '0.11.0',
    ): Promise<string | null> {
      const updater = await import('./auto-updater.js');
      updater.setInstallerVersionReaderForTests(async () => fileVersion);
      updater.setupAutoUpdater(mockWindow as never, quietLogger());
      mockAutoUpdater.emit('update-available', { version: offered, releaseDate: '' });
      const verify = (
        mockAutoUpdater as unknown as {
          verifyUpdateCodeSignature: (n: string[], f: string) => Promise<string | null>;
        }
      ).verifyUpdateCodeSignature;
      return verify(['SyncVault'], 'C:\\tmp\\setup.exe');
    }

    it('accepts the installer of exactly the offered, newer version', async () => {
      expect(await verifyWith('0.11.0.0')).toBeNull();
      expect(original).toHaveBeenCalledWith(['SyncVault'], 'C:\\tmp\\setup.exe');
    });

    it('refuses an older installer behind a higher feed version', async () => {
      expect(await verifyWith('0.8.0.0', '99.0.0')).toMatch(/installer version/);
    });

    it('refuses when the installer version cannot be read (fails closed)', async () => {
      expect(await verifyWith(null)).toMatch(/installer version/);
    });

    it('keeps the signature verdict when the signature itself is bad', async () => {
      original.mockResolvedValue('not signed');
      expect(await verifyWith('0.11.0.0')).toBe('not signed');
    });
  });

  // Review 2026-11-12 #112: electron-updater hands back an installer cached by
  // an earlier launch without running the signature hook — so without the
  // #150 version check. A feed with that file's sha512 and a high version
  // installed an old release on the next quit.
  describe('cached installer (#112)', () => {
    let original: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      original = vi.fn().mockResolvedValue(null);
      Object.assign(mockAutoUpdater, { verifyUpdateCodeSignature: original });
    });
    afterEach(() => {
      Reflect.deleteProperty(mockAutoUpdater, 'verifyUpdateCodeSignature');
    });

    async function downloadCached(fileVersion: string | null) {
      const updater = await import('./auto-updater.js');
      updater.setInstallerVersionReaderForTests(async () => fileVersion);
      const backup = vi.fn().mockResolvedValue(undefined);
      updater.setupAutoUpdater(mockWindow as never, quietLogger(), backup);
      mockAutoUpdater.emit('update-available', { version: '99.0.0', releaseDate: '' });
      await updater.triggerUpdateDownload();
      // No hook call: the file came from the cache of an earlier launch.
      mockAutoUpdater.emit('update-downloaded', {
        version: '99.0.0',
        downloadedFile: 'C:\\x\\pending\\SyncVault Setup 0.10.9.exe',
      });
      await new Promise((r) => setTimeout(r, 0));
      await updater.awaitPreUpdateBackup();
      return { updater, backup };
    }

    it('refuses a cached installer that is not the offered newer version', async () => {
      const { updater, backup } = await downloadCached('0.10.9');
      expect(updater.isUpdateInstallInProgress()).toBe(false);
      expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(false);
      expect(updater.getUpdateStatus()).toMatchObject({ kind: 'error', category: 'signature' });
      expect(mockWindow.webContents.send).toHaveBeenCalledWith(
        'update:error',
        expect.objectContaining({ category: 'signature' }),
      );
      expect(mockWindow.webContents.send).not.toHaveBeenCalledWith(
        'update:downloaded',
        expect.anything(),
      );
      expect(backup).not.toHaveBeenCalled();
    });

    it('fails closed when the version cannot be read', async () => {
      const { updater } = await downloadCached(null);
      expect(updater.isUpdateInstallInProgress()).toBe(false);
      expect(updater.getUpdateStatus()).toMatchObject({ kind: 'error', category: 'signature' });
    });

    it('accepts a cached installer of the offered version', async () => {
      const { updater, backup } = await downloadCached('99.0.0.0');
      expect(updater.isUpdateInstallInProgress()).toBe(true);
      expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(true);
      expect(mockWindow.webContents.send).toHaveBeenCalledWith('update:downloaded', {
        version: '99.0.0',
      });
      expect(backup).toHaveBeenCalledWith('99.0.0');
    });

    it('does not read the version twice after a fresh, hook-checked download', async () => {
      const updater = await import('./auto-updater.js');
      const reader = vi.fn(async () => '99.0.0');
      updater.setInstallerVersionReaderForTests(reader);
      updater.setupAutoUpdater(mockWindow as never, quietLogger());
      mockAutoUpdater.emit('update-available', { version: '99.0.0', releaseDate: '' });
      await updater.triggerUpdateDownload();
      const verify = (
        mockAutoUpdater as unknown as {
          verifyUpdateCodeSignature: (n: string[], f: string) => Promise<string | null>;
        }
      ).verifyUpdateCodeSignature;
      expect(await verify(['SyncVault'], 'C:\\x\\temp-setup.exe')).toBeNull();
      mockAutoUpdater.emit('update-downloaded', {
        version: '99.0.0',
        downloadedFile: 'C:\\x\\pending\\setup.exe',
      });
      // Synchronously counted as downloaded, as before (#88).
      expect(updater.isUpdateInstallInProgress()).toBe(true);
      expect(reader).toHaveBeenCalledTimes(1);
    });
  });

  describe('isAcceptableInstallerVersion', () => {
    it('wants the offered version, newer than the running one', async () => {
      const { isAcceptableInstallerVersion: ok } = await import('./auto-updater.js');
      expect(ok('0.11.0.0', '0.11.0', '0.10.8')).toBe(true);
      expect(ok('0.11.0', 'v0.11.0', '0.10.8')).toBe(true);
      expect(ok('0.10.8.0', '0.10.8', '0.10.8')).toBe(false);
      expect(ok('0.10.7', '0.10.7', '0.10.8')).toBe(false);
      expect(ok('0.11.0', '0.12.0', '0.10.8')).toBe(false);
      expect(ok('1.0.0', '1.0.0', '0.10.8')).toBe(true);
      expect(ok(null, '0.11.0', '0.10.8')).toBe(false);
      expect(ok('0.11.0', null, '0.10.8')).toBe(false);
      expect(ok('garbage', 'garbage', '0.10.8')).toBe(false);
    });
  });

  // Review 2026-11-12 #192: the quit path waits for a snapshot still running.
  describe('awaitPreUpdateBackup', () => {
    it('resolves once the pre-update backup of the download finished', async () => {
      const updater = await import('./auto-updater.js');
      let finish!: () => void;
      const backup = vi.fn(
        () =>
          new Promise<void>((r) => {
            finish = r;
          }),
      );
      updater.setupAutoUpdater(mockWindow as never, quietLogger(), backup);
      mockAutoUpdater.emit('update-downloaded', { version: '2.0.0' });
      const settled = vi.fn();
      void updater.awaitPreUpdateBackup().then(settled);
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();
      finish();
      await vi.waitFor(() => expect(settled).toHaveBeenCalled());
    });

    it('never rejects, also when the backup failed or none ran', async () => {
      const updater = await import('./auto-updater.js');
      await expect(updater.awaitPreUpdateBackup()).resolves.toBeUndefined();
      updater.setupAutoUpdater(mockWindow as never, quietLogger(), () =>
        Promise.reject(new Error('disk full')),
      );
      mockAutoUpdater.emit('update-downloaded', { version: '2.0.0' });
      await expect(updater.awaitPreUpdateBackup()).resolves.toBeUndefined();
    });
  });

  describe('setupAutoUpdater', () => {
    it('keeps autoDownload = false (user-consent gate, SEC-C7) and sets autoInstallOnAppQuit = true', async () => {
      const { setupAutoUpdater } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      expect(mockAutoUpdater.autoDownload).toBe(false);
      expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(true);
    });

    it('registers all 6 event handlers', async () => {
      const { setupAutoUpdater } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      expect(mockAutoUpdater.on).toHaveBeenCalledWith('checking-for-update', expect.any(Function));
      expect(mockAutoUpdater.on).toHaveBeenCalledWith('update-not-available', expect.any(Function));
      expect(mockAutoUpdater.on).toHaveBeenCalledWith('update-available', expect.any(Function));
      expect(mockAutoUpdater.on).toHaveBeenCalledWith('download-progress', expect.any(Function));
      expect(mockAutoUpdater.on).toHaveBeenCalledWith('update-downloaded', expect.any(Function));
      expect(mockAutoUpdater.on).toHaveBeenCalledWith('error', expect.any(Function));
    });

    it('calls checkForUpdates after 30 s startup delay (debounced)', async () => {
      vi.useFakeTimers();
      const { setupAutoUpdater } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      // Not called immediately
      expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
      // Advance past the 30-second delay — last-check file throws ENOENT so
      // the interval guard passes and the check fires.
      vi.advanceTimersByTime(30_001);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledOnce();
    });

    // ── event handler: checking-for-update ──────────────────────────────────

    it('checking-for-update sets status to checking', async () => {
      const { setupAutoUpdater, getUpdateStatus } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      mockAutoUpdater.emit('checking-for-update');
      expect(getUpdateStatus()).toEqual({ kind: 'checking' });
    });

    // ── event handler: update-not-available ─────────────────────────────────

    it('update-not-available sets status and sends IPC', async () => {
      const { setupAutoUpdater, getUpdateStatus } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      mockAutoUpdater.emit('update-not-available');
      expect(getUpdateStatus()).toEqual({ kind: 'not-available' });
      expect(mockWindow.webContents.send).toHaveBeenCalledWith('update:not-available');
    });

    // ── event handler: update-available ─────────────────────────────────────

    it('update-available sets status and sends IPC', async () => {
      const { setupAutoUpdater, getUpdateStatus } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      mockAutoUpdater.emit('update-available', { version: '2.0.0', releaseDate: '2026-01-01' });
      expect(getUpdateStatus()).toEqual({
        kind: 'available',
        version: '2.0.0',
        releaseDate: '2026-01-01',
      });
      expect(mockWindow.webContents.send).toHaveBeenCalledWith('update:available', {
        version: '2.0.0',
        releaseDate: '2026-01-01',
      });
    });

    // ── event handler: download-progress ────────────────────────────────────

    it('download-progress sets status and sends IPC', async () => {
      const { setupAutoUpdater, getUpdateStatus } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      const progress = {
        percent: 50,
        transferred: 5_000_000,
        total: 10_000_000,
        bytesPerSecond: 1_000_000,
      };
      mockAutoUpdater.emit('download-progress', progress);
      expect(getUpdateStatus()).toEqual({ kind: 'downloading', ...progress });
      expect(mockWindow.webContents.send).toHaveBeenCalledWith(
        'update:download-progress',
        progress,
      );
    });

    // ── event handler: update-downloaded ────────────────────────────────────

    it('update-downloaded sets status and sends IPC', async () => {
      const { setupAutoUpdater, getUpdateStatus } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      mockAutoUpdater.emit('update-downloaded', { version: '2.0.0' });
      await Promise.resolve(); // handler is an async IIFE — let it settle
      expect(getUpdateStatus()).toEqual({ kind: 'ready', version: '2.0.0' });
      expect(mockWindow.webContents.send).toHaveBeenCalledWith('update:downloaded', {
        version: '2.0.0',
      });
    });

    // APP-21: the renderer can only say WHICH update lost its safety net if
    // the event carries the version and the reason.
    it('sends update:backup-failed with version + message when the pre-update backup throws', async () => {
      const { setupAutoUpdater } = await import('./auto-updater.js');
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
      setupAutoUpdater(mockWindow as never, logger, () => Promise.reject(new Error('disk full')));
      mockAutoUpdater.emit('update-downloaded', { version: '2.0.0' });
      await new Promise((r) => setTimeout(r, 0));
      expect(mockWindow.webContents.send).toHaveBeenCalledWith('update:backup-failed', {
        version: '2.0.0',
        message: 'disk full',
      });
      // The update itself still proceeds.
      expect(mockWindow.webContents.send).toHaveBeenCalledWith('update:downloaded', {
        version: '2.0.0',
      });
    });

    // ── event handler: error ─────────────────────────────────────────────────

    it('error handler sets status and sends a structured IPC payload (message + category)', async () => {
      const { setupAutoUpdater, getUpdateStatus } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      mockAutoUpdater.emit('error', new Error('Network failure'));
      expect(getUpdateStatus()).toEqual({
        kind: 'error',
        message: 'Network failure',
        category: 'network',
      });
      expect(mockWindow.webContents.send).toHaveBeenCalledWith('update:error', {
        message: 'Network failure',
        category: 'network',
      });
    });

    it('persists the failure via the injected logger (diagnosability)', async () => {
      const { setupAutoUpdater } = await import('./auto-updater.js');
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      setupAutoUpdater(mockWindow as never, logger);
      mockAutoUpdater.emit(
        'error',
        Object.assign(new Error('not signed by the application owner'), {
          code: 'ERR_UPDATER_INVALID_SIGNATURE',
        }),
      );
      expect(logger.error).toHaveBeenCalledWith(
        'Update failed',
        expect.objectContaining({
          category: 'signature',
          message: 'not signed by the application owner',
        }),
      );
    });

    // ── error categorisation ─────────────────────────────────────────────────
    // The category drives a friendly, actionable message in the renderer while
    // the raw message is kept as a technical detail line. This is what turns
    // "Update fehlgeschlagen" (no useful info) into "…not correctly signed,
    // download manually" — the whole point of the fix.

    describe('error categorisation', () => {
      type Case = { name: string; error: Error; expected: string };
      const cases: Case[] = [
        {
          name: 'electron-updater invalid-signature code',
          error: Object.assign(new Error('boom'), { code: 'ERR_UPDATER_INVALID_SIGNATURE' }),
          expected: 'signature',
        },
        {
          name: 'invalid-signature message text',
          error: new Error(
            'New version 0.8.0 is not signed by the application owner: publisherNames: SyncVault',
          ),
          expected: 'signature',
        },
        {
          name: 'sha512 checksum mismatch',
          error: new Error('sha512 checksum mismatch, expected abc, got def'),
          expected: 'checksum',
        },
        {
          name: 'DNS failure code',
          error: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }),
          expected: 'network',
        },
        {
          name: 'chromium net error message',
          error: new Error('net::ERR_INTERNET_DISCONNECTED'),
          expected: 'network',
        },
        {
          name: 'electron-updater latest-version-not-found code',
          error: Object.assign(new Error('not found'), {
            code: 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND',
          }),
          expected: 'not-found',
        },
        {
          name: 'HTTP 404 message',
          error: new Error('Cannot download "…/latest.yml", HTTP 404'),
          expected: 'not-found',
        },
        {
          name: 'anything else',
          error: new Error('some opaque failure'),
          expected: 'unknown',
        },
      ];

      it.each(cases)('classifies $name as $expected', async ({ error, expected }) => {
        const { setupAutoUpdater, getUpdateStatus } = await import('./auto-updater.js');
        setupAutoUpdater(mockWindow as never, quietLogger());
        mockAutoUpdater.emit('error', error);
        const status = getUpdateStatus();
        expect(status.kind).toBe('error');
        expect(status).toMatchObject({ category: expected, message: error.message });
        expect(mockWindow.webContents.send).toHaveBeenCalledWith('update:error', {
          message: error.message,
          category: expected,
        });
      });
    });

    // ── window destroyed guard ───────────────────────────────────────────────

    it('does not send IPC when window is destroyed', async () => {
      const { setupAutoUpdater } = await import('./auto-updater.js');
      mockWindow.isDestroyed.mockReturnValue(true);
      setupAutoUpdater(mockWindow as never, quietLogger());

      mockAutoUpdater.emit('update-not-available');
      mockAutoUpdater.emit('update-available', { version: '1.0.0', releaseDate: '2026-01-01' });
      mockAutoUpdater.emit('download-progress', {
        percent: 10,
        transferred: 100,
        total: 1000,
        bytesPerSecond: 100,
      });
      mockAutoUpdater.emit('update-downloaded', { version: '1.0.0' });
      await Promise.resolve(); // handler is an async IIFE — let it settle
      mockAutoUpdater.emit('error', new Error('fail'));

      expect(mockWindow.webContents.send).not.toHaveBeenCalled();
    });
  });

  // ── Background schedule + check timeout (0.10.8) ───────────────────────────
  // 0.10.4 checked exactly once, 30 s after start, and stamped the 6 h debounce
  // BEFORE the check ran. An app that lives in the tray for weeks never looked
  // again, and a check that failed at boot (network not up yet) blocked every
  // retry for 6 h. A manual check that never answered left "Suche…" forever.

  describe('background update schedule', () => {
    const lastCheckFile = (): string | undefined => readStamp();

    async function flush(): Promise<void> {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    }

    it('checks again every 6 h while the app keeps running', async () => {
      vi.useFakeTimers();
      const { setupAutoUpdater } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      await vi.advanceTimersByTimeAsync(30_001);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
    });

    it('does not stamp the debounce when the check fails, and retries after 5 min', async () => {
      vi.useFakeTimers();
      mockAutoUpdater.checkForUpdates.mockRejectedValueOnce(
        new Error('net::ERR_INTERNET_DISCONNECTED'),
      );
      const { setupAutoUpdater } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      await vi.advanceTimersByTimeAsync(30_001);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
      expect(lastCheckFile()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
      expect(lastCheckFile()).toBeDefined();
    });

    it('stamps the debounce only after a successful check', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-01T10:00:00Z'));
      const { setupAutoUpdater } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      await vi.advanceTimersByTimeAsync(30_001);
      const stamped = JSON.parse(lastCheckFile() ?? '{}') as { lastCheck?: number };
      expect(stamped.lastCheck).toBeGreaterThanOrEqual(new Date('2026-11-01T10:00:30Z').getTime());
    });

    it('skips the startup check after a recent successful check, then checks when due', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-01T10:00:00Z'));
      writeFileSync(
        path.join(userData.dir, 'last-update-check.json'),
        JSON.stringify({ lastCheck: Date.now() - 60 * 60 * 1000 }), // 1 h ago
      );
      const { setupAutoUpdater } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      await vi.advanceTimersByTimeAsync(30_001);
      expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
      // due 5 h after the recorded check — must fire without an app restart
      await vi.advanceTimersByTimeAsync(5 * 60 * 60 * 1000);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    });

    it('treats a last-check stamp in the future (clock change) as overdue', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-01T10:00:00Z'));
      writeFileSync(
        path.join(userData.dir, 'last-update-check.json'),
        JSON.stringify({ lastCheck: Date.now() + 30 * 24 * 60 * 60 * 1000 }),
      );
      const { setupAutoUpdater } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      await vi.advanceTimersByTimeAsync(30_001);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    });

    it('does not re-check while an update is downloading or ready to install', async () => {
      vi.useFakeTimers();
      const { setupAutoUpdater } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      await vi.advanceTimersByTimeAsync(30_001);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
      mockAutoUpdater.emit('update-downloaded', { version: '9.9.9' });
      await flush();
      await vi.advanceTimersByTimeAsync(7 * 60 * 60 * 1000);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    });

    it('a second setupAutoUpdater call replaces the schedule instead of doubling it', async () => {
      vi.useFakeTimers();
      const { setupAutoUpdater } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      setupAutoUpdater(mockWindow as never, quietLogger());
      await vi.advanceTimersByTimeAsync(30_001);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    });
  });

  // Review 2026-11-12 #153: an offline machine retried every 5 min forever
  // and wrote two log lines per attempt; a failed background check replaced
  // the "Update verfügbar" card with an error.
  describe('offline machines (#153)', () => {
    const MIN = 60 * 1000;
    function failOffline(): void {
      mockAutoUpdater.checkForUpdates.mockImplementation(async () => {
        mockAutoUpdater.emit('checking-for-update');
        const err = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
        mockAutoUpdater.emit('error', err);
        throw err;
      });
    }

    it('backs off 5, 15, 60 min, then waits 6 h', async () => {
      vi.useFakeTimers();
      failOffline();
      const { setupAutoUpdater } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      await vi.advanceTimersByTimeAsync(30_001);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5 * MIN);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(15 * MIN);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(60 * MIN);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(5 * 60 * MIN);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(60 * MIN + 1000);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(5);
    });

    it('logs a run of network failures once, and the recovery once', async () => {
      vi.useFakeTimers();
      failOffline();
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const { setupAutoUpdater } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, logger);
      await vi.advanceTimersByTimeAsync(30_001 + 80 * MIN);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(4);
      expect(logger.warn.mock.calls.length + logger.error.mock.calls.length).toBe(1);
      mockAutoUpdater.checkForUpdates.mockResolvedValue(undefined);
      await vi.advanceTimersByTimeAsync(6 * 60 * MIN + 1000);
      expect(logger.info).toHaveBeenCalledTimes(1);
    });

    it('a failed background check keeps "Update verfügbar"', async () => {
      vi.useFakeTimers();
      mockAutoUpdater.checkForUpdates.mockImplementationOnce(async () => {
        mockAutoUpdater.emit('checking-for-update');
        mockAutoUpdater.emit('update-available', { version: '2.0.0', releaseDate: '' });
      });
      const { setupAutoUpdater, getUpdateStatus } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      await vi.advanceTimersByTimeAsync(30_001);
      expect(getUpdateStatus()).toMatchObject({ kind: 'available', version: '2.0.0' });
      failOffline();
      await vi.advanceTimersByTimeAsync(6 * 60 * MIN + 1000);
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
      expect(getUpdateStatus()).toMatchObject({ kind: 'available', version: '2.0.0' });
      expect(mockWindow.webContents.send).not.toHaveBeenCalledWith(
        'update:error',
        expect.anything(),
      );
      // Review of fix run 4: a page that mounted during that check read
      // 'checking' — the kept status is sent again so it settles.
      const availableSends = mockWindow.webContents.send.mock.calls.filter(
        ([channel]: unknown[]) => channel === 'update:available',
      );
      expect(availableSends).toHaveLength(2);
      expect(availableSends[1]?.[1]).toMatchObject({ version: '2.0.0' });
    });

    it('a failed manual check still reports its error', async () => {
      failOffline();
      const { setupAutoUpdater, triggerUpdateCheck, getUpdateStatus } =
        await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      await expect(triggerUpdateCheck()).rejects.toThrow();
      expect(getUpdateStatus()).toMatchObject({ kind: 'error', category: 'network' });
      expect(mockWindow.webContents.send).toHaveBeenCalledWith(
        'update:error',
        expect.objectContaining({ category: 'network' }),
      );
    });

    it('checks nothing in the background while automatic checks are off', async () => {
      vi.useFakeTimers();
      const updater = await import('./auto-updater.js');
      updater.setAutoUpdateCheck(false);
      expect(updater.getAutoUpdateCheck()).toBe(false);
      updater.setupAutoUpdater(mockWindow as never, quietLogger());
      await vi.advanceTimersByTimeAsync(7 * 60 * MIN);
      expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
      // The manual check stays available.
      await updater.triggerUpdateCheck();
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
      // Switched on again: the schedule looks at once (after the start delay).
      updater.setAutoUpdateCheck(true);
      await vi.advanceTimersByTimeAsync(30_001);
      expect(updater.getAutoUpdateCheck()).toBe(true);
    });
  });

  describe('check timeout', () => {
    it('a manual check that never answers ends after 30 s with a network error', async () => {
      vi.useFakeTimers();
      mockAutoUpdater.checkForUpdates.mockReturnValueOnce(new Promise(() => {}));
      const { setupAutoUpdater, triggerUpdateCheck, getUpdateStatus } =
        await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      const result = triggerUpdateCheck().then(
        () => 'resolved',
        (e: unknown) => (e as { code?: string }).code,
      );
      await vi.advanceTimersByTimeAsync(30_001);
      expect(await result).toBe('ETIMEDOUT');
      expect(getUpdateStatus()).toMatchObject({ kind: 'error', category: 'network' });
      expect(mockWindow.webContents.send).toHaveBeenCalledWith(
        'update:error',
        expect.objectContaining({ category: 'network' }),
      );
    });

    it('a successful manual check stamps the debounce', async () => {
      const { setupAutoUpdater, triggerUpdateCheck } = await import('./auto-updater.js');
      setupAutoUpdater(mockWindow as never, quietLogger());
      await triggerUpdateCheck();
      expect(readStamp()).toBeDefined();
    });
  });
});
