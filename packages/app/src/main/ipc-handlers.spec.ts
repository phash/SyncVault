// ---------------------------------------------------------------------------
// SyncVault — ipc-handlers tests
// ---------------------------------------------------------------------------

import { mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll, beforeAll } from 'vitest';
import { rendererTrustFor } from './renderer-trust.js';

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn(),
    removeHandler: vi.fn(),
  },
  app: {
    relaunch: vi.fn(),
    quit: vi.fn(),
    exit: vi.fn(),
    getVersion: vi.fn().mockReturnValue('1.0.0'),
    getLocale: vi.fn().mockReturnValue('de-DE'),
    getAppPath: vi.fn().mockReturnValue('/mock/app/path'),
    getPath: vi.fn(),
    setLoginItemSettings: vi.fn(),
    getLoginItemSettings: vi.fn().mockReturnValue({ openAtLogin: false }),
  },
  shell: {
    openExternal: vi.fn().mockResolvedValue(undefined),
    openPath: vi.fn().mockResolvedValue(''),
  },
  BrowserWindow: { fromWebContents: vi.fn().mockReturnValue(null) },
  dialog: {
    showOpenDialog: vi.fn().mockResolvedValue({ canceled: false, filePaths: ['/selected/path'] }),
    showSaveDialog: vi.fn().mockResolvedValue({ canceled: true }),
  },
  net: { fetch: vi.fn() },
}));

vi.mock('./update-state.js', () => ({
  isUpdateInstallInProgress: vi.fn().mockReturnValue(false),
}));

vi.mock('./auto-updater.js', () => ({
  getUpdateStatus: vi.fn().mockReturnValue({ kind: 'idle' }),
  triggerUpdateCheck: vi.fn().mockResolvedValue(undefined),
  triggerUpdateDownload: vi.fn().mockResolvedValue(undefined),
  triggerInstall: vi.fn(),
  getAutoUpdateCheck: vi.fn().mockReturnValue(true),
  setAutoUpdateCheck: vi.fn(),
}));

vi.mock('./auth-state.js', () => ({
  getEmbeddedAuthToken: vi.fn().mockReturnValue('test-token'),
  setEmbeddedAuthToken: vi.fn(),
  getServiceLinkState: vi.fn().mockReturnValue('needs-pairing'),
  setServiceLinkState: vi.fn(),
  getUnreachableJobFolders: vi.fn().mockReturnValue([]),
  setUnreachableJobFolders: vi.fn(),
}));

const pairing = vi.hoisted(() => ({ pairWithService: vi.fn() }));
vi.mock('./service-pairing.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./service-pairing.js')>()),
  pairWithService: pairing.pairWithService,
}));
vi.mock('./service-identity.js', () => ({ setPairedClient: vi.fn() }));
vi.mock('./service-pairing-deps.js', () => ({
  currentServiceToken: vi.fn().mockResolvedValue('test-token'),
  currentHardeningStatus: vi.fn().mockResolvedValue({ offer: false, folders: [] }),
  currentHardeningOffer: vi.fn().mockResolvedValue(false),
  runElevatedCli: vi.fn().mockResolvedValue(0),
  createPairingDeps: vi.fn().mockResolvedValue({}),
  grantServiceAccess: vi.fn().mockResolvedValue(0),
  findUnreachableAfterConnect: vi.fn().mockResolvedValue([]),
  UnsafeElevatedArgumentError: class extends Error {},
  isMappedNetworkDrive: vi.fn().mockResolvedValue(false),
}));

vi.mock('./service-state.js', () => ({
  waitForService: vi.fn().mockResolvedValue({ success: true }),
  getStartupPhase: vi.fn().mockReturnValue('listen'),
}));

// FUNC-S-60: app:openDocs now checks existsSync before claiming success.
// Mock node:fs so tests control whether the manual "exists". Spread the real
// module so all other fs exports keep working; only override existsSync (and
// keep readFileSync, used by the dev-auth-token path).
const mockExistsSync = vi.fn().mockReturnValue(true);
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: { ...(actual as { default?: object }).default, existsSync: mockExistsSync },
    existsSync: mockExistsSync,
  };
});

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const mockWindow = {
  minimize: vi.fn(),
  maximize: vi.fn(),
  unmaximize: vi.fn(),
  isMaximized: vi.fn(),
  close: vi.fn(),
};

const mockServiceManager = {
  checkStatus: vi.fn(),
};

// SEC-16: every handler checks `event.senderFrame.url` against the app's own
// renderer document. Tests run as that document unless they say otherwise.
const RENDERER_INDEX = path.resolve('/opt/SyncVault/dist/renderer/index.html');
const TRUSTED_EVENT = { senderFrame: { url: pathToFileURL(RENDERER_INDEX).href } };

// node:fs is mocked above; node:fs/promises is not, so the prefs file is
// handled through it.
const startupPrefsDir = path.join(tmpdir(), `sv-ipc-startup-${process.pid}-${Date.now()}`);
beforeAll(() => mkdir(startupPrefsDir, { recursive: true }));
afterAll(() => rm(startupPrefsDir, { recursive: true, force: true }));

// Review 2026-11-12 #147: a restore source must lie in the backups folder.
const backupsRoot = path.join(startupPrefsDir, 'backups');
const BACKUP_ENTRY = path.join(backupsRoot, 'syncvault-backup-x');
beforeAll(() => mkdir(BACKUP_ENTRY, { recursive: true }));

const stubHooks = {
  startupPrefsFile: path.join(startupPrefsDir, 'startup-prefs.json'),
  backupsRoot,
  restoreConfig: vi
    .fn<(source: string) => Promise<{ trackingLost: boolean } | void>>()
    .mockResolvedValue(undefined),
  trust: rendererTrustFor(false, RENDERER_INDEX),
  confirmInstall: vi.fn<() => Promise<boolean>>().mockResolvedValue(true),
};

/**
 * Return the callback registered for the given IPC channel. A call without
 * an event (or with `undefined`) is made as the trusted renderer.
 */
async function getHandler(channel: string): Promise<(...args: unknown[]) => unknown> {
  const { ipcMain } = await import('electron');
  const call = vi.mocked(ipcMain.handle).mock.calls.find((c) => c[0] === channel);
  if (!call) throw new Error(`No handler registered for channel: ${channel}`);
  const handler = call[1] as (...args: unknown[]) => unknown;
  return (...args: unknown[]) => handler(args[0] ?? TRUSTED_EVENT, ...args.slice(1));
}

/** Like getHandler, for the most recent registration of `channel`. */
async function getHandlerLatest(channel: string): Promise<(...args: unknown[]) => unknown> {
  const { ipcMain } = await import('electron');
  const call = vi
    .mocked(ipcMain.handle)
    .mock.calls.filter((c) => c[0] === channel)
    .at(-1);
  if (!call) throw new Error(`No handler registered for channel: ${channel}`);
  const handler = call[1] as (...args: unknown[]) => unknown;
  return (...args: unknown[]) => handler(args[0] ?? TRUSTED_EVENT, ...args.slice(1));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('registerIpcHandlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockWindow.isMaximized.mockReturnValue(false);
    mockServiceManager.checkStatus.mockResolvedValue('running');
    stubHooks.restoreConfig.mockResolvedValue(undefined);
    stubHooks.confirmInstall.mockResolvedValue(true);
  });

  // APP-3: app.exit(0) skipped the before-quit drain (running syncs killed
  // mid-file, shutdown jobs never ran, Fastify never closed).
  it('service:restart relaunches through app.quit(), never app.exit()', async () => {
    const { app } = await import('electron');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    await (
      await getHandler('service:restart')
    )();
    expect(app.relaunch).toHaveBeenCalled();
    expect(app.quit).toHaveBeenCalled();
    expect(app.exit).not.toHaveBeenCalled();
  });

  // Review 2026-11-12 #60: a login-started app that restarts must come back
  // with its window, not hidden in the tray again.
  it('service:restart does not hand --autostart to the relaunched app', async () => {
    const originalArgv = process.argv;
    process.argv = ['SyncVault.exe', '--autostart', '--keep'];
    try {
      const { app } = await import('electron');
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      await (
        await getHandler('service:restart')
      )();
      expect(app.relaunch).toHaveBeenCalledWith({ args: ['--keep'] });
      expect(app.quit).toHaveBeenCalled();
    } finally {
      process.argv = originalArgv;
    }
  });

  // Review 2026-11-12 #16: with a downloaded update, a quit runs the silent
  // installer; a relaunch next to it started the app under the installer.
  describe('service:restart with a downloaded update', () => {
    afterEach(async () => {
      const state = await import('./update-state.js');
      vi.mocked(state.isUpdateInstallInProgress).mockReturnValue(false);
    });

    it('installs the update instead of relaunching', async () => {
      const { app } = await import('electron');
      const updater = await import('./auto-updater.js');
      const state = await import('./update-state.js');
      vi.mocked(state.isUpdateInstallInProgress).mockReturnValue(true);
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      await (
        await getHandler('service:restart')
      )();
      expect(app.relaunch).not.toHaveBeenCalled();
      expect(app.exit).not.toHaveBeenCalled();
      expect(updater.triggerInstall).toHaveBeenCalledTimes(1);
    });

    it('does nothing when the user declines while syncs run', async () => {
      const { app } = await import('electron');
      const updater = await import('./auto-updater.js');
      const state = await import('./update-state.js');
      vi.mocked(state.isUpdateInstallInProgress).mockReturnValue(true);
      stubHooks.confirmInstall.mockResolvedValue(false);
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      await (
        await getHandler('service:restart')
      )();
      expect(app.relaunch).not.toHaveBeenCalled();
      expect(app.quit).not.toHaveBeenCalled();
      expect(updater.triggerInstall).not.toHaveBeenCalled();
    });

    it('relaunches as before when no update waits', async () => {
      const { app } = await import('electron');
      const updater = await import('./auto-updater.js');
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      await (
        await getHandler('service:restart')
      )();
      expect(app.relaunch).toHaveBeenCalled();
      expect(app.quit).toHaveBeenCalled();
      expect(updater.triggerInstall).not.toHaveBeenCalled();
    });
  });

  // SEC-16: a frame that is not the app's own renderer document gets nothing.
  describe('sender validation (SEC-16)', () => {
    it.each(['service:authToken', 'backup:restore', 'shell:openExternal', 'service:restart'])(
      '%s rejects an untrusted senderFrame',
      async (channel) => {
        const { registerIpcHandlers } = await import('./ipc-handlers.js');
        registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
        const handler = await getHandler(channel);
        await expect(
          Promise.resolve().then(() =>
            handler({ senderFrame: { url: 'https://evil.example/' } }, '/x'),
          ),
        ).rejects.toThrow(/untrusted/i);
        expect(stubHooks.restoreConfig).not.toHaveBeenCalled();
      },
    );

    it('rejects an event without a senderFrame', async () => {
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const handler = await getHandler('app:version');
      await expect(Promise.resolve().then(() => handler({ senderFrame: null }))).rejects.toThrow(
        /untrusted/i,
      );
    });
  });

  // APP-30: installing an update quits the app — ask first while jobs run.
  it('update:install does not install when the confirmation is declined', async () => {
    const { triggerInstall } = await import('./auto-updater.js');
    stubHooks.confirmInstall.mockResolvedValue(false);
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const result = await (await getHandler('update:install'))();
    expect(triggerInstall).not.toHaveBeenCalled();
    expect(result).toEqual({ installed: false });
  });

  it('registers all IPC channels', async () => {
    const { ipcMain } = await import('electron');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    // K2 (audit v0.4.2) added 'service:restart'; Task 11 added 'backup:restore';
    // SVC-6 added service:link + service:pair, SEC-6 service:grant — update count when channels change.
    // Review 2026-11-12: + service:startupPhase (#22), deep-link:consumePending (#92),
    // update:getAutoCheck + update:setAutoCheck (#153), service:hardeningOffer (#15),
    // app:setUiLanguage (#54). 0.11.2: report:collect, report:send, report:save.
    // Review 2026-12-22: report:preview.
    // WP8: service:installOffer.
    expect(ipcMain.handle).toHaveBeenCalledTimes(41);
  });

  // WP8: the "backups only run while this app is open" notice and the
  // Settings section exist only where a Windows service can be installed.
  it('service:installOffer offers the service only on Windows, with the CLI next to the exe', async () => {
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const offer = (await (
      await getHandler('service:installOffer')
    )()) as {
      available: boolean;
      cli: string | null;
    };
    if (process.platform === 'win32') {
      expect(offer.available).toBe(true);
      expect(offer.cli).toMatch(/syncvault\.cmd$/);
    } else {
      expect(offer).toEqual({ available: false, cli: null });
    }
  });

  it('serviceInstallOffer: Windows only; syncvault.cmd sits next to SyncVault.exe', async () => {
    const { serviceInstallOffer } = await import('./ipc-handlers.js');
    expect(serviceInstallOffer('win32', 'C:\\Program Files\\SyncVault\\SyncVault.exe')).toEqual({
      available: true,
      cli: 'C:\\Program Files\\SyncVault\\syncvault.cmd',
    });
    expect(serviceInstallOffer('linux', '/opt/SyncVault/syncvault')).toEqual({
      available: false,
      cli: null,
    });
    expect(serviceInstallOffer('darwin', '/Applications/SyncVault.app/x')).toEqual({
      available: false,
      cli: null,
    });
  });

  // Review 2026-11-12 #54: the per-user UI language goes to startup-prefs,
  // next to startInTray, and neither write drops the other.
  it('app:setUiLanguage stores a supported language and keeps startInTray', async () => {
    const { readStartupPrefs } = await import('./startup-mode.js');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    await (
      await getHandler('app:setStartInTray')
    )(undefined, false);
    await (
      await getHandler('app:setUiLanguage')
    )(undefined, 'en');
    expect(readStartupPrefs(stubHooks.startupPrefsFile)).toEqual({
      startInTray: false,
      language: 'en',
    });
    await (
      await getHandler('app:setStartInTray')
    )(undefined, true);
    expect(readStartupPrefs(stubHooks.startupPrefsFile)).toEqual({
      startInTray: true,
      language: 'en',
    });
    await expect((await getHandler('app:setUiLanguage'))(undefined, 'xx')).rejects.toThrow();
    await expect((await getHandler('app:setUiLanguage'))(undefined, 42)).rejects.toThrow();
    expect(readStartupPrefs(stubHooks.startupPrefsFile).language).toBe('en');
  });

  // SVC-6: the renderer asks how it is connected and can request pairing.
  it('service:link reports the pairing state', async () => {
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    expect(await (await getHandler('service:link'))()).toBe('needs-pairing');
  });

  // F4: the renderer mounts while main is still adopting the service — the
  // answer before that finished was the default 'embedded', for the session.
  it('service:link answers only after the startup adoption finished', async () => {
    const auth = await import('./auth-state.js');
    const state = await import('./service-state.js');
    let ready!: (v: { success: boolean }) => void;
    vi.mocked(state.waitForService).mockReturnValueOnce(
      new Promise((r) => {
        ready = r;
      }),
    );
    vi.mocked(auth.getServiceLinkState).mockReturnValue('embedded');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const answer = Promise.resolve((await getHandler('service:link'))());
    // Adoption completes: the link is now known.
    vi.mocked(auth.getServiceLinkState).mockReturnValue('paired');
    ready({ success: true });
    expect(await answer).toBe('paired');
    vi.mocked(auth.getServiceLinkState).mockReturnValue('needs-pairing');
  });

  // Round 3, T2: the unreachable-folder list counts switched-on entries only,
  // so switching a job on asks for a fresh list (paired app only).
  it('service:recheckFolders scans again when paired, and does nothing otherwise', async () => {
    const deps = await import('./service-pairing-deps.js');
    const auth = await import('./auth-state.js');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    vi.mocked(deps.findUnreachableAfterConnect).mockClear();
    vi.mocked(auth.getServiceLinkState).mockReturnValue('embedded');
    await (
      await getHandler('service:recheckFolders')
    )();
    expect(deps.findUnreachableAfterConnect).not.toHaveBeenCalled();
    vi.mocked(deps.findUnreachableAfterConnect).mockResolvedValueOnce(['D:\\Neu']);
    vi.mocked(auth.getServiceLinkState).mockReturnValue('paired');
    await (
      await getHandler('service:recheckFolders')
    )();
    expect(deps.findUnreachableAfterConnect).toHaveBeenCalledTimes(1);
    expect(auth.setUnreachableJobFolders).toHaveBeenCalledWith(['D:\\Neu']);
    vi.mocked(auth.getServiceLinkState).mockReturnValue('needs-pairing');
  });

  it('service:unreachableFolders waits for the startup adoption too', async () => {
    const state = await import('./service-state.js');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    await (
      await getHandler('service:unreachableFolders')
    )();
    expect(state.waitForService).toHaveBeenCalled();
  });

  // F10: hardening needs the job list, i.e. a client token — only a paired
  // app has one in service mode. Unpaired, the offer came from the public
  // /health and showed an empty folder list.
  // Review 2026-11-12 #15: Settings asks only whether to offer the switch.
  it('service:hardeningOffer answers false unless paired, and never lists folders', async () => {
    const deps = await import('./service-pairing-deps.js');
    const auth = await import('./auth-state.js');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const offer = await getHandler('service:hardeningOffer');
    vi.mocked(auth.getServiceLinkState).mockReturnValue('needs-pairing');
    expect(await offer()).toBe(false);
    expect(deps.currentHardeningOffer).not.toHaveBeenCalled();
    vi.mocked(auth.getServiceLinkState).mockReturnValue('paired');
    vi.mocked(deps.currentHardeningOffer).mockResolvedValueOnce(true);
    expect(await offer()).toBe(true);
    expect(deps.currentHardeningStatus).not.toHaveBeenCalled();
    vi.mocked(auth.getServiceLinkState).mockReturnValue('needs-pairing');
  });

  it('service:hardening offers nothing unless paired', async () => {
    const deps = await import('./service-pairing-deps.js');
    const auth = await import('./auth-state.js');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const hardening = await getHandler('service:hardening');
    for (const link of ['embedded', 'needs-pairing', 'unreachable', 'foreign'] as const) {
      vi.mocked(auth.getServiceLinkState).mockReturnValue(link);
      expect(await hardening()).toEqual({ offer: false, folders: [] });
    }
    expect(deps.currentHardeningStatus).not.toHaveBeenCalled();
    vi.mocked(auth.getServiceLinkState).mockReturnValue('paired');
    vi.mocked(deps.currentHardeningStatus).mockResolvedValueOnce({
      offer: true,
      folders: [{ path: 'D:\\X', state: 'granted' }],
    });
    expect(await hardening()).toEqual({
      offer: true,
      folders: [{ path: 'D:\\X', state: 'granted' }],
    });
    vi.mocked(auth.getServiceLinkState).mockReturnValue('needs-pairing');
  });

  it('service:pair adopts the client token once paired', async () => {
    const identity = await import('./service-identity.js');
    pairing.pairWithService.mockResolvedValueOnce({
      state: 'paired',
      clientId: 'c1',
      token: 'client-tok',
    });
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    expect(await (await getHandler('service:pair'))()).toEqual({ state: 'paired' });
    expect(identity.setPairedClient).toHaveBeenCalledWith({ clientId: 'c1', token: 'client-tok' });
  });

  it('service:pair says "cancelled" when the UAC prompt was declined', async () => {
    const { PairingFailedError } = await import('./service-pairing.js');
    pairing.pairWithService.mockRejectedValueOnce(new PairingFailedError(1223));
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    expect(await (await getHandler('service:pair'))()).toMatchObject({ error: 'cancelled' });
  });

  // SEC-6: folder paths cross into an elevated process — validate first.
  // Review 2026-11-12 #81: the elevated pair ran and failed — not "cancelled".
  it.each([
    [1, 'refused'],
    [2, 'refused'],
    [-1, 'failed'],
    // Review 2026-11-12 #1: the service still runs as LocalSystem.
    [7, 'harden-first'],
    // Review 2026-11-12 #163: the pairing folder belongs to another user.
    [6, 'dir-foreign'],
  ] as const)('service:pair maps exit code %s to "%s"', async (code, error) => {
    const { PairingFailedError } = await import('./service-pairing.js');
    pairing.pairWithService.mockRejectedValueOnce(new PairingFailedError(code));
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    expect(await (await getHandler('service:pair'))()).toMatchObject({ error });
  });

  // Review 2026-11-12 #80: a mapped drive letter cannot be granted to the
  // service — no icacls, no UAC prompt, and no fake success.
  it('service:grant refuses a mapped network drive without any prompt', async () => {
    const deps = await import('./service-pairing-deps.js');
    vi.mocked(deps.isMappedNetworkDrive).mockImplementation(async (f: string) =>
      f.startsWith('M:'),
    );
    try {
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const result = await (
        await getHandler('service:grant')
      )(undefined, ['D:\\Daten', 'M:\\Backup']);
      expect(result).toEqual({ ok: false, error: 'mapped-drive' });
      expect(deps.grantServiceAccess).not.toHaveBeenCalled();
    } finally {
      vi.mocked(deps.isMappedNetworkDrive).mockResolvedValue(false);
    }
  });

  it('service:grant refuses anything but absolute local folder paths', async () => {
    const deps = await import('./service-pairing-deps.js');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const grant = await getHandler('service:grant');
    for (const bad of [undefined, [], ['relative'], ['\\\\nas\\share'], [42]]) {
      // First argument is the event slot (undefined = trusted sender).
      expect(await grant(undefined, bad)).toEqual({ ok: false, error: 'invalid' });
    }
    expect(deps.grantServiceAccess).not.toHaveBeenCalled();
    for (const bad of [
      [{ path: 'C:\\x', needsWrite: 'yes' }],
      [{ path: 'rel', needsWrite: true }],
    ]) {
      expect(await grant(undefined, bad)).toEqual({ ok: false, error: 'invalid' });
    }
    expect(deps.grantServiceAccess).not.toHaveBeenCalled();
    expect(await grant(undefined, ['C:\\Users\\m\\Fotos'])).toEqual({ ok: true });
    expect(deps.grantServiceAccess).toHaveBeenCalledWith([
      { path: 'C:\\Users\\m\\Fotos', needsWrite: false },
    ]);
  });

  // Review B1: the notice says which right the folder needs; main grants
  // max(role, need) — a photo destination is no job folder.
  it('service:grant passes the needed right per folder on to the grant', async () => {
    const deps = await import('./service-pairing-deps.js');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const grant = await getHandler('service:grant');
    expect(await grant(undefined, [{ path: 'E:\\Fotos', needsWrite: true }, 'D:\\Quelle'])).toEqual(
      { ok: true },
    );
    expect(deps.grantServiceAccess).toHaveBeenCalledWith([
      { path: 'E:\\Fotos', needsWrite: true },
      { path: 'D:\\Quelle', needsWrite: false },
    ]);
  });

  // Review 2026-11-12 #77: only a declined UAC prompt is "cancelled". An
  // elevated grant that ran and refused (exit 1) was reported as cancelled
  // too, and the user retried a prompt that could never succeed.
  it('service:grant reports only a declined UAC prompt as cancelled', async () => {
    const deps = await import('./service-pairing-deps.js');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const grant = await getHandler('service:grant');
    vi.mocked(deps.grantServiceAccess).mockResolvedValueOnce(1223);
    expect(await grant(undefined, ['C:\\Daten'])).toEqual({ ok: false, error: 'cancelled' });
    vi.mocked(deps.grantServiceAccess).mockResolvedValueOnce(1);
    expect(await grant(undefined, ['C:\\Daten'])).toEqual({ ok: false, error: 'refused' });
  });

  // "Dienst härten": exit 3 = folders not ready — told apart from a failure.
  it('service:harden maps the reconfigure exit code', async () => {
    const deps = await import('./service-pairing-deps.js');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const harden = await getHandler('service:harden');
    vi.mocked(deps.runElevatedCli).mockResolvedValueOnce(0);
    expect(await harden()).toEqual({ result: 'done' });
    vi.mocked(deps.runElevatedCli).mockResolvedValueOnce(3);
    expect(await harden()).toEqual({ result: 'not-ready' });
    // Only a subfolder with its own permissions blocks: said apart (#93).
    vi.mocked(deps.runElevatedCli).mockResolvedValueOnce(4);
    expect(await harden()).toEqual({ result: 'subfolders-not-ready' });
    vi.mocked(deps.runElevatedCli).mockResolvedValueOnce(1223);
    expect(await harden()).toEqual({ result: 'cancelled' });
    // Review 2026-11-12 #58: what a failed rollback left behind is said.
    vi.mocked(deps.runElevatedCli).mockResolvedValueOnce(8);
    expect(await harden()).toEqual({ result: 'left-stopped' });
    vi.mocked(deps.runElevatedCli).mockResolvedValueOnce(9);
    expect(await harden()).toEqual({ result: 'account-unknown' });
    vi.mocked(deps.runElevatedCli).mockResolvedValueOnce(1);
    expect(await harden()).toEqual({ result: 'failed' });
    expect(deps.runElevatedCli).toHaveBeenCalledWith(['service', 'reconfigure']);
  });

  // Review 2026-11-12 #59: a second click while an elevated reconfigure
  // still runs started a second one; both raced on sc config / net start.
  it('service:harden refuses a second switch while one is still running', async () => {
    const deps = await import('./service-pairing-deps.js');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const harden = await getHandler('service:harden');
    let finish: (code: number) => void = () => {};
    vi.mocked(deps.runElevatedCli).mockClear();
    vi.mocked(deps.runElevatedCli).mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          finish = resolve;
        }),
    );
    const first = harden();
    expect(await harden()).toEqual({ result: 'busy' });
    expect(deps.runElevatedCli).toHaveBeenCalledTimes(1);
    finish(0);
    expect(await first).toEqual({ result: 'done' });
    vi.mocked(deps.runElevatedCli).mockResolvedValueOnce(0);
    expect(await harden()).toEqual({ result: 'done' });
  });

  it('window:minimize calls mainWindow.minimize', async () => {
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    await (
      await getHandler('window:minimize')
    )();
    expect(mockWindow.minimize).toHaveBeenCalled();
  });

  it('window:maximize calls maximize when not maximized', async () => {
    mockWindow.isMaximized.mockReturnValue(false);
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    await (
      await getHandler('window:maximize')
    )();
    expect(mockWindow.maximize).toHaveBeenCalled();
    expect(mockWindow.unmaximize).not.toHaveBeenCalled();
  });

  it('window:maximize calls unmaximize when already maximized', async () => {
    mockWindow.isMaximized.mockReturnValue(true);
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    await (
      await getHandler('window:maximize')
    )();
    expect(mockWindow.unmaximize).toHaveBeenCalled();
    expect(mockWindow.maximize).not.toHaveBeenCalled();
  });

  it('window:close calls mainWindow.close', async () => {
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    await (
      await getHandler('window:close')
    )();
    expect(mockWindow.close).toHaveBeenCalled();
  });

  it('window:isMaximized returns current maximized state', async () => {
    mockWindow.isMaximized.mockReturnValue(true);
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const result = await (await getHandler('window:isMaximized'))();
    expect(result).toBe(true);
  });

  it('service:status delegates to serviceManager.checkStatus', async () => {
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    await (
      await getHandler('service:status')
    )();
    expect(mockServiceManager.checkStatus).toHaveBeenCalled();
  });

  it('service:authToken returns the auth token', async () => {
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const result = await (await getHandler('service:authToken'))();
    expect(result).toBe('test-token');
  });

  // Review 2026-11-12 #43: a packaged app with NODE_ENV=development in the
  // user's environment must not read a token file or skip the folder picker.
  describe('developer flags follow the run mode, not the environment', () => {
    const saved = { ...process.env };
    afterEach(() => {
      process.env = { ...saved };
    });

    it('service:authToken reads no dev token file in production mode', async () => {
      process.env['NODE_ENV'] = 'development';
      const { app } = await import('electron');
      await writeFile(path.join(startupPrefsDir, 'dev-auth-token'), 'planted-token');
      vi.mocked(app.getPath).mockReturnValue(startupPrefsDir);
      const deps = await import('./service-pairing-deps.js');
      vi.mocked(deps.currentServiceToken).mockResolvedValueOnce(null);
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, {
        ...stubHooks,
        runMode: { dev: false, e2e: false, skipDialogs: false },
      });
      expect(await (await getHandler('service:authToken'))()).toBeNull();
    });

    it('dialog:openDirectory shows the picker unless the run mode skips dialogs', async () => {
      process.env['SYNCVAULT_SKIP_DIALOGS'] = '1';
      const { dialog } = await import('electron');
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, {
        ...stubHooks,
        runMode: { dev: false, e2e: false, skipDialogs: false },
      });
      expect(await (await getHandler('dialog:openDirectory'))()).toBe('/selected/path');
      expect(dialog.showOpenDialog).toHaveBeenCalled();

      vi.mocked(dialog.showOpenDialog).mockClear();
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, {
        ...stubHooks,
        runMode: { dev: false, e2e: true, skipDialogs: true },
      });
      expect(await (await getHandlerLatest('dialog:openDirectory'))()).toBeNull();
      expect(dialog.showOpenDialog).not.toHaveBeenCalled();
    });

    // Electron 43: the open dialog no longer remembers the last folder and
    // starts in Downloads. The picker starts in Documents, then in the folder
    // picked last.
    it('dialog:openDirectory starts in Documents, then in the folder picked last', async () => {
      const { app, dialog } = await import('electron');
      vi.mocked(app.getPath).mockImplementation((name: string) =>
        name === 'documents' ? '/home/u/Documents' : '/tmp',
      );
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, {
        ...stubHooks,
        runMode: { dev: false, e2e: false, skipDialogs: false },
      });
      const pick = await getHandlerLatest('dialog:openDirectory');
      const show = vi.mocked(dialog.showOpenDialog);
      show.mockClear();
      show.mockResolvedValueOnce({ canceled: false, filePaths: ['/data/projects'] });
      expect(await pick()).toBe('/data/projects');
      expect(show).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        expect.objectContaining({ defaultPath: '/home/u/Documents' }),
      );

      show.mockResolvedValueOnce({ canceled: true, filePaths: [] });
      expect(await pick()).toBeNull();
      expect(show).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        expect.objectContaining({ defaultPath: '/data/projects' }),
      );

      show.mockResolvedValueOnce({ canceled: false, filePaths: ['/data/other'] });
      await pick();
      expect(show).toHaveBeenNthCalledWith(
        3,
        expect.anything(),
        expect.objectContaining({ defaultPath: '/data/projects' }),
      );
    });
  });

  // Review 2026-11-12 #1: the renderer's first requests asked for the token
  // before the embedded server listened and got `null` — the Dashboard then
  // showed "Service nicht verfügbar" for a service that came up a moment later.
  describe('service:authToken waits for the service start', () => {
    afterEach(() => vi.useRealTimers());

    it('answers only once the start has finished', async () => {
      const state = await import('./service-state.js');
      const deps = await import('./service-pairing-deps.js');
      let ready!: (v: { success: boolean }) => void;
      vi.mocked(state.waitForService).mockReturnValueOnce(
        new Promise((r) => {
          ready = r;
        }),
      );
      vi.mocked(deps.currentServiceToken).mockResolvedValueOnce(null);
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const settled = vi.fn();
      const answer = Promise.resolve((await getHandler('service:authToken'))()).then(settled);
      await Promise.resolve();
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();
      expect(deps.currentServiceToken).not.toHaveBeenCalled();
      // The server listens now and has its token.
      vi.mocked(deps.currentServiceToken).mockReset().mockResolvedValue('test-token');
      ready({ success: true });
      await answer;
      expect(settled).toHaveBeenCalledWith('test-token');
    });

    it('gives up waiting after a bound — a hung start ends in the error UI, not a spinner', async () => {
      vi.useFakeTimers();
      const state = await import('./service-state.js');
      const deps = await import('./service-pairing-deps.js');
      vi.mocked(state.waitForService).mockReturnValueOnce(new Promise(() => undefined));
      vi.mocked(deps.currentServiceToken).mockResolvedValue(null);
      const { registerIpcHandlers, AUTH_TOKEN_START_WAIT_MS } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const settled = vi.fn();
      void Promise.resolve((await getHandler('service:authToken'))()).then(settled);
      await vi.advanceTimersByTimeAsync(AUTH_TOKEN_START_WAIT_MS - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith(null);
      vi.mocked(deps.currentServiceToken).mockResolvedValue('test-token');
    });
  });

  // Review 2026-11-12 #22: answered at once, also while the start hangs.
  it('service:startupPhase names the running phase without waiting for the start', async () => {
    const state = await import('./service-state.js');
    vi.mocked(state.waitForService).mockClear();
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    expect(await (await getHandler('service:startupPhase'))()).toBe('listen');
    expect(state.waitForService).not.toHaveBeenCalled();
  });

  // Review 2026-11-12 #92
  it('deep-link:consumePending hands a stored link over exactly once', async () => {
    const { setPendingDeepLink } = await import('./deep-links.js');
    setPendingDeepLink({ action: 'open/job', params: { id: 'j1' } });
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const handler = await getHandler('deep-link:consumePending');
    expect(await handler()).toEqual({ action: 'open/job', params: { id: 'j1' } });
    expect(await handler()).toBeNull();
  });

  describe('service:waitReady', () => {
    it('returns the waitForService() result', async () => {
      const { waitForService } = await import('./service-state.js');
      vi.mocked(waitForService).mockResolvedValue({ success: true });
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const result = await (await getHandler('service:waitReady'))();
      expect(result).toEqual({ success: true });
      expect(waitForService).toHaveBeenCalled();
    });

    it('propagates failure result from waitForService()', async () => {
      const { waitForService } = await import('./service-state.js');
      vi.mocked(waitForService).mockResolvedValue({ success: false, error: 'port in use' });
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const result = await (await getHandler('service:waitReady'))();
      expect(result).toEqual({ success: false, error: 'port in use' });
    });
  });

  // Review 2026-11-12 #78: in service mode the service cannot see a drive the
  // user mapped (M:). Main runs as the user and answers only "is it there".
  describe('fs:existsForUser', () => {
    let dir: string;
    beforeEach(async () => {
      dir = path.join(tmpdir(), `sv-exists-${process.pid}-${Date.now()}`);
      await mkdir(dir, { recursive: true });
    });
    afterEach(() => rm(dir, { recursive: true, force: true }));

    async function existsForUser(p: unknown): Promise<unknown> {
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      return (await getHandler('fs:existsForUser'))(undefined, p);
    }

    it('is true for a folder the user sees', async () => {
      expect(await existsForUser(dir)).toBe(true);
    });

    it('is false for a missing folder', async () => {
      expect(await existsForUser(path.join(dir, 'nope'))).toBe(false);
    });

    it('is false for a file, a relative path, a share and a non-string, without touching them', async () => {
      await writeFile(path.join(dir, 'x.txt'), 'x');
      expect(await existsForUser(path.join(dir, 'x.txt'))).toBe(false);
      expect(await existsForUser('relative/dir')).toBe(false);
      expect(await existsForUser('\\\\nas\\share')).toBe(false);
      expect(await existsForUser('//nas/share')).toBe(false);
      expect(await existsForUser(42)).toBe(false);
    });
    // Review 2026-11-12 #119: mixed separators, device and stream forms
    // passed the old prefix test on Windows and stat() opened an SMB session.
    it.each([
      '\\/attacker.example/x',
      '/\\attacker.example\\x',
      '\\\\?\\UNC\\h\\s',
      '\\??\\UNC\\h\\s',
      '/\\.\\pipe\\x',
      'C:\\x::$DATA',
      'C:\\GLOBALROOT\\x',
      'C:relative',
      '\\x',
    ])('on Windows, %s is no folder of a drive letter', async (input) => {
      const { isDriveLetterFolder } = await import('./ipc-handlers.js');
      expect(isDriveLetterFolder(input, 'win32')).toBe(false);
    });

    it('on Windows, a drive-letter folder (also with forward slashes) passes', async () => {
      const { isDriveLetterFolder } = await import('./ipc-handlers.js');
      expect(isDriveLetterFolder('M:\\Sicherung', 'win32')).toBe(true);
      expect(isDriveLetterFolder('m:/Sicherung/2026', 'win32')).toBe(true);
    });

    it('elsewhere, only an absolute path passes', async () => {
      const { isDriveLetterFolder } = await import('./ipc-handlers.js');
      expect(isDriveLetterFolder('/home/u/x', 'linux')).toBe(true);
      expect(isDriveLetterFolder('//nas/share', 'linux')).toBe(false);
      expect(isDriveLetterFolder('rel/x', 'linux')).toBe(false);
    });
  });

  it('app:version returns the application version', async () => {
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const result = await (await getHandler('app:version'))();
    expect(result).toBe('1.0.0');
  });

  it('app:getDocsPath returns file:// URL in .asar.unpacked when packaged', async () => {
    const { app } = await import('electron');
    vi.mocked(app.getAppPath).mockReturnValue('C:/Program Files/SyncVault/resources/app.asar');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const result = (await (await getHandler('app:getDocsPath'))()) as string;
    expect(result).toContain('app.asar.unpacked');
    expect(result).toMatch(/^file:\/\//);
    expect(result).toContain('docs/manual/index.html');
  });

  it('app:getDocsPath returns file:// URL in app dir when unpackaged (dev mode)', async () => {
    const { app } = await import('electron');
    vi.mocked(app.getAppPath).mockReturnValue('E:/claude/fileSync/packages/app');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const result = (await (await getHandler('app:getDocsPath'))()) as string;
    expect(result).not.toContain('app.asar');
    expect(result).toMatch(/^file:\/\//);
    expect(result).toContain('docs/manual/index.html');
  });

  describe('app:openDocs', () => {
    it('opens the manual via shell.openPath and returns success', async () => {
      const { app, shell } = await import('electron');
      mockExistsSync.mockReturnValue(true);
      vi.mocked(app.getAppPath).mockReturnValue('C:/Program Files/SyncVault/resources/app.asar');
      vi.mocked(shell.openPath).mockResolvedValue('');
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const result = (await (
        await getHandler('app:openDocs')
      )()) as {
        success: boolean;
        error?: string;
      };
      expect(result.success).toBe(true);
      // Path is passed as a filesystem path (not file:// URL) to shell.openPath
      expect(vi.mocked(shell.openPath)).toHaveBeenCalledWith(
        expect.stringContaining('app.asar.unpacked'),
      );
      expect(vi.mocked(shell.openPath)).toHaveBeenCalledWith(expect.stringContaining('docs'));
    });

    it('returns { success: false, error } when shell.openPath fails', async () => {
      const { app, shell } = await import('electron');
      mockExistsSync.mockReturnValue(true);
      vi.mocked(app.getAppPath).mockReturnValue('C:/Program Files/SyncVault/resources/app.asar');
      vi.mocked(shell.openPath).mockResolvedValue('No application associated with .html');
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const result = (await (
        await getHandler('app:openDocs')
      )()) as {
        success: boolean;
        error?: string;
      };
      expect(result.success).toBe(false);
      expect(result.error).toContain('No application');
    });

    // FUNC-S-60: don't claim success (and don't even call openPath) when the
    // manual file is missing — return a distinct code so the Help page can
    // surface it.
    it('returns { success: false, code: "not-found" } and skips openPath when the manual is missing', async () => {
      const { app, shell } = await import('electron');
      mockExistsSync.mockReturnValue(false);
      vi.mocked(app.getAppPath).mockReturnValue('C:/Program Files/SyncVault/resources/app.asar');
      vi.mocked(shell.openPath).mockClear();
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const result = (await (
        await getHandler('app:openDocs')
      )()) as {
        success: boolean;
        code?: string;
        error?: string;
      };
      expect(result.success).toBe(false);
      expect(result.code).toBe('not-found');
      expect(vi.mocked(shell.openPath)).not.toHaveBeenCalled();
    });
  });

  it('app:setAutostart registers the login item with the autostart marker', async () => {
    const { app: electronApp } = await import('electron');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    await (
      await getHandler('app:setAutostart')
    )(undefined, true);
    expect(electronApp.setLoginItemSettings).toHaveBeenCalledWith({
      openAtLogin: true,
      args: ['--autostart'],
    });
    vi.mocked(electronApp.setLoginItemSettings).mockClear();
    await (
      await getHandler('app:setAutostart')
    )(undefined, false);
    expect(electronApp.setLoginItemSettings).toHaveBeenCalledWith({
      openAtLogin: false,
      args: ['--autostart'],
    });
  });

  it('app:setAutostart refuses a non-boolean and leaves the login item alone', async () => {
    const { app: electronApp } = await import('electron');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    vi.mocked(electronApp.setLoginItemSettings).mockClear();
    await expect(
      (async () => (await getHandler('app:setAutostart'))(undefined, 'yes'))(),
    ).rejects.toThrow();
    expect(electronApp.setLoginItemSettings).not.toHaveBeenCalled();
  });

  it('app:getStartInTray defaults to true and app:setStartInTray persists the choice', async () => {
    await rm(stubHooks.startupPrefsFile, { force: true });
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    expect(await (await getHandler('app:getStartInTray'))()).toBe(true);
    await (
      await getHandler('app:setStartInTray')
    )(undefined, false);
    expect(JSON.parse(await readFile(stubHooks.startupPrefsFile, 'utf8'))).toEqual({
      startInTray: false,
    });
    expect(await (await getHandler('app:getStartInTray'))()).toBe(false);
  });

  it('app:setStartInTray refuses a non-boolean', async () => {
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    await expect(
      (async () => (await getHandler('app:setStartInTray'))(undefined, 'yes'))(),
    ).rejects.toThrow();
  });

  it('app:getAutostart reads the marked login item', async () => {
    const { app: electronApp } = await import('electron');
    // Electron 44 removed the macOS-12-only openAsHidden / wasOpenedAsHidden /
    // restoreState fields from LoginItemSettings.
    vi.mocked(electronApp.getLoginItemSettings).mockReturnValue({
      openAtLogin: true,
      wasOpenedAtLogin: false,
      status: 'enabled',
      executableWillLaunchAtLogin: true,
      launchItems: [],
    });
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const result = await (await getHandler('app:getAutostart'))();
    expect(result).toBe(true);
    expect(electronApp.getLoginItemSettings).toHaveBeenCalledWith({ args: ['--autostart'] });
  });

  it('update:getStatus calls getUpdateStatus', async () => {
    const { getUpdateStatus } = await import('./auto-updater.js');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    await (
      await getHandler('update:getStatus')
    )();
    expect(getUpdateStatus).toHaveBeenCalled();
  });

  it('update:check calls triggerUpdateCheck', async () => {
    const { triggerUpdateCheck } = await import('./auto-updater.js');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    await (
      await getHandler('update:check')
    )();
    expect(triggerUpdateCheck).toHaveBeenCalled();
  });

  describe('update:download', () => {
    it('calls triggerUpdateDownload from auto-updater', async () => {
      const { triggerUpdateDownload } = await import('./auto-updater.js');
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      await (
        await getHandler('update:download')
      )();
      expect(triggerUpdateDownload).toHaveBeenCalled();
    });
  });

  // Review 2026-11-12 #153: automatic update checks can be switched off.
  it('update:getAutoCheck / update:setAutoCheck read and store the preference', async () => {
    const { getAutoUpdateCheck, setAutoUpdateCheck } = await import('./auto-updater.js');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    expect(await (await getHandler('update:getAutoCheck'))()).toBe(true);
    expect(getAutoUpdateCheck).toHaveBeenCalled();
    await (
      await getHandler('update:setAutoCheck')
    )(undefined, false);
    expect(setAutoUpdateCheck).toHaveBeenCalledWith(false);
    await expect((await getHandler('update:setAutoCheck'))(undefined, 'no')).rejects.toThrow(
      TypeError,
    );
  });

  it('update:install calls triggerInstall', async () => {
    const { triggerInstall } = await import('./auto-updater.js');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    await (
      await getHandler('update:install')
    )();
    expect(triggerInstall).toHaveBeenCalled();
  });

  describe('backup:restore', () => {
    beforeEach(async () => {
      const auth = await import('./auth-state.js');
      vi.mocked(auth.getServiceLinkState).mockReturnValue('embedded');
    });
    afterEach(async () => {
      const auth = await import('./auth-state.js');
      vi.mocked(auth.getServiceLinkState).mockReturnValue('needs-pairing');
    });

    // F3: with the Windows Service the app's own %APPDATA% database is not
    // the one in use — "restoring" it changed nothing and reported success.
    it.each(['paired', 'needs-pairing', 'unreachable', 'foreign'] as const)(
      'refuses with code "service-mode" while linked to the Windows Service (%s)',
      async (link) => {
        const auth = await import('./auth-state.js');
        vi.mocked(auth.getServiceLinkState).mockReturnValue(link);
        const { registerIpcHandlers } = await import('./ipc-handlers.js');
        registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
        const result = await (await getHandler('backup:restore'))(undefined, BACKUP_ENTRY);
        expect(result).toEqual({ success: false, code: 'service-mode', error: expect.any(String) });
        expect(stubHooks.restoreConfig).not.toHaveBeenCalled();
      },
    );

    it('calls hooks.restoreConfig and returns { success: true } on success', async () => {
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      stubHooks.restoreConfig.mockResolvedValue(undefined);
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const result = await (await getHandler('backup:restore'))(undefined, BACKUP_ENTRY);
      expect(stubHooks.restoreConfig).toHaveBeenCalledWith(await realpath(BACKUP_ENTRY));
      expect(result).toEqual({ success: true });
    });

    // Follow-up of #96: archives made after the snapshot are untracked when
    // the live ledger could not be read — the success says so.
    it('returns trackingLost with a localized notice when the snapshot ledger was kept', async () => {
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      stubHooks.restoreConfig.mockResolvedValue({ trackingLost: true });
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const result = await (await getHandler('backup:restore'))(undefined, BACKUP_ENTRY);
      expect(result).toEqual({
        success: true,
        trackingLost: true,
        notice: expect.stringMatching(/\S/),
      });
    });

    it('returns a plain success when the ledger was carried over', async () => {
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      stubHooks.restoreConfig.mockResolvedValue({ trackingLost: false });
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const result = await (await getHandler('backup:restore'))(undefined, BACKUP_ENTRY);
      expect(result).toEqual({ success: true });
    });

    // APP-22: a restore while jobs run is refused with a stable code.
    it('returns { success: false, code: "jobs-running", count } when jobs are still running', async () => {
      const { JobsRunningError } = await import('./shutdown-drain.js');
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      stubHooks.restoreConfig.mockRejectedValue(new JobsRunningError(3));
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const result = await (await getHandler('backup:restore'))(undefined, BACKUP_ENTRY);
      expect(result).toEqual({
        success: false,
        code: 'jobs-running',
        count: 3,
        error: expect.any(String),
      });
      // Review 2026-11-12 #133: a real plural, no "Synchronisierung(en)".
      expect((result as { error: string }).error).toContain('3 Jobs laufen');
    });

    it('names a single running job in the singular', async () => {
      const { JobsRunningError } = await import('./shutdown-drain.js');
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      stubHooks.restoreConfig.mockRejectedValue(new JobsRunningError(1));
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const result = await (await getHandler('backup:restore'))(undefined, BACKUP_ENTRY);
      const text = (result as { error: string }).error;
      expect(text).toContain('noch ein Job läuft');
      expect(text).not.toContain('{count}');
    });

    // Review 2026-11-12 #73: the service did not start on the restored DB.
    it('returns code "restore-start-failed" with a localized text when the restore was taken back', async () => {
      const { RestoreStartFailedError } = await import('./restore-config.js');
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      stubHooks.restoreConfig.mockRejectedValue(new RestoreStartFailedError());
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const result = await (await getHandler('backup:restore'))(undefined, BACKUP_ENTRY);
      expect(result).toEqual({
        success: false,
        code: 'restore-start-failed',
        error: expect.stringMatching(/\S/),
      });
      expect(JSON.stringify(result)).not.toContain('did not start on the restored');
    });

    // Review 2026-11-12 #97: a refused source gets a stable code and a
    // localized, path-free text instead of the raw core message.
    it.each([
      ['not-a-syncvault-db', 'restore-not-syncvault'],
      ['schema-too-new', 'restore-schema-too-new'],
      ['manifest-mismatch', 'restore-manifest-mismatch'],
    ] as const)('maps a %s refusal to code %s with a localized text', async (reason, code) => {
      // Shape of core's ConfigRestoreRefusedError (the app's test build maps
      // @syncvault/core to its types module, so the class is not loadable here).
      const refused = Object.assign(new Error(`Config restore refused: ${reason}`), {
        name: 'ConfigRestoreRefusedError',
        code: 'CONFIG_RESTORE_REFUSED',
        reason,
      });
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      stubHooks.restoreConfig.mockRejectedValue(refused);
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const result = await (await getHandler('backup:restore'))(undefined, BACKUP_ENTRY);
      expect(result).toEqual({ success: false, code, error: expect.stringMatching(/\S/) });
      expect(JSON.stringify(result)).not.toContain('Config restore refused');
    });

    it('returns { success: false, error } when restoreConfig throws', async () => {
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      stubHooks.restoreConfig.mockRejectedValue(new Error('DB locked'));
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const result = await (await getHandler('backup:restore'))(undefined, BACKUP_ENTRY);
      expect(result).toEqual({ success: false, error: 'DB locked' });
    });

    it('returns { success: false, error: "Invalid backup source" } for empty string', async () => {
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const result = await (await getHandler('backup:restore'))(undefined, '');
      expect(result).toEqual({ success: false, error: 'Invalid backup source' });
      expect(stubHooks.restoreConfig).not.toHaveBeenCalled();
    });

    it('returns { success: false, error: "Invalid backup source" } for non-string input', async () => {
      const { registerIpcHandlers } = await import('./ipc-handlers.js');
      registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
      const result = await (await getHandler('backup:restore'))(undefined, 42);
      expect(result).toEqual({ success: false, error: 'Invalid backup source' });
      expect(stubHooks.restoreConfig).not.toHaveBeenCalled();
    });
    // Review 2026-11-12 #147: any renderer-supplied path (a share, any SQLite
    // file) became the live database.
    describe('refuses a source outside the backups folder', () => {
      const outside = path.join(startupPrefsDir, 'elsewhere');
      const link = path.join(backupsRoot, 'link-out');
      beforeAll(async () => {
        await mkdir(outside, { recursive: true });
        await symlink(outside, link, 'dir').catch(() => undefined);
      });

      it.each([
        ['a UNC share', '\\\\h\\s\\x'],
        ['a // share', '//h/s/x'],
        ['a relative path', 'backups/x'],
        ['a folder elsewhere', outside],
        ['a link out of the folder', link],
        ['the folder itself', backupsRoot],
        ['a missing entry', path.join(backupsRoot, 'gone')],
        ['an overlong path', `/${'a'.repeat(5000)}`],
      ])('%s', async (_label, source) => {
        const { registerIpcHandlers } = await import('./ipc-handlers.js');
        registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
        const result = await (await getHandler('backup:restore'))(undefined, source);
        expect(result).toEqual({
          success: false,
          code: 'invalid-source',
          error: expect.stringMatching(/\S/),
        });
        expect(stubHooks.restoreConfig).not.toHaveBeenCalled();
      });
    });

    // Review 2026-11-12 #3: "In Ordner exportieren …" writes outside the
    // backups folder and "Aus Ordner wiederherstellen …" was refused for
    // exactly that folder. Such a folder is now copied into the backups
    // folder first (two plain files, nothing else) and restored from there.
    describe('imports an exported backup folder', () => {
      let exportRoot: string;
      let exported: string;
      const importedEntries = async (): Promise<string[]> => {
        const { readdir } = await import('node:fs/promises');
        return (await readdir(backupsRoot)).filter((n) => n.startsWith('imported-'));
      };
      beforeEach(async () => {
        exportRoot = path.join(startupPrefsDir, `usb-${Math.random().toString(36).slice(2)}`);
        exported = path.join(exportRoot, 'syncvault-backup-2026');
        await mkdir(exported, { recursive: true });
        await writeFile(path.join(exported, 'syncvault.db'), 'db-bytes');
        await writeFile(path.join(exported, 'manifest.json'), '{"reason":"manual"}');
        await writeFile(path.join(exported, 'stray.txt'), 'not copied');
        for (const n of await importedEntries()) {
          await rm(path.join(backupsRoot, n), { recursive: true, force: true });
        }
      });

      it('restores from a copy inside the backups folder and leaves the source untouched', async () => {
        const { registerIpcHandlers } = await import('./ipc-handlers.js');
        let seen = '';
        let copied: string[] = [];
        stubHooks.restoreConfig.mockImplementation(async (src) => {
          seen = src;
          expect(await readFile(path.join(src, 'syncvault.db'), 'utf-8')).toBe('db-bytes');
          expect(await readFile(path.join(src, 'manifest.json'), 'utf-8')).toBe(
            '{"reason":"manual"}',
          );
          const { readdir } = await import('node:fs/promises');
          copied = (await readdir(src)).sort();
        });
        registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
        const result = await (await getHandler('backup:restore'))(undefined, exported);
        expect(result).toEqual({ success: true });
        expect(path.dirname(seen)).toBe(await realpath(backupsRoot));
        // The shape core's own snapshots have, so it can be deleted from the list.
        expect(path.basename(seen)).toMatch(/^imported-\d{8}-\d{6}$/);
        const { readdir } = await import('node:fs/promises');
        expect(copied).toEqual(['manifest.json', 'syncvault.db']);
        expect((await readdir(exported)).sort()).toEqual([
          'manifest.json',
          'stray.txt',
          'syncvault.db',
        ]);
      });

      // Review of fix run 4: core's delete (#151) accepts only a folder with
      // its own manifest. A copy without one was listed, and "Löschen"
      // failed on it every time. Such a copy is not kept after the restore.
      it('imports a folder without a manifest and keeps no undeletable copy', async () => {
        await rm(path.join(exported, 'manifest.json'));
        const { registerIpcHandlers } = await import('./ipc-handlers.js');
        stubHooks.restoreConfig.mockResolvedValue(undefined);
        registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
        const result = await (await getHandler('backup:restore'))(undefined, exported);
        expect(result).toEqual({ success: true });
        expect(await importedEntries()).toEqual([]);
      });

      it('keeps an imported copy whose manifest is one of our own', async () => {
        const { KEYRING_NOTE } = await import('@syncvault/core');
        await writeFile(
          path.join(exported, 'manifest.json'),
          JSON.stringify({
            appVersion: '0.10.8',
            schemaVersion: 1,
            createdAt: '2026-11-01T10:00:00.000Z',
            reason: 'manual',
            dbFileName: 'syncvault.db',
            sha256: 'a'.repeat(64),
            keyringNote: KEYRING_NOTE,
          }),
        );
        const { registerIpcHandlers } = await import('./ipc-handlers.js');
        stubHooks.restoreConfig.mockResolvedValue(undefined);
        registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
        const result = await (await getHandler('backup:restore'))(undefined, exported);
        expect(result).toEqual({ success: true });
        expect(await importedEntries()).toHaveLength(1);
      });

      it('removes the copy again when the restore is refused', async () => {
        const refused = Object.assign(new Error('Config restore refused: manifest-mismatch'), {
          code: 'CONFIG_RESTORE_REFUSED',
          reason: 'manifest-mismatch',
        });
        const { registerIpcHandlers } = await import('./ipc-handlers.js');
        stubHooks.restoreConfig.mockRejectedValue(refused);
        registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
        const result = await (await getHandler('backup:restore'))(undefined, exported);
        expect(result).toEqual({
          success: false,
          code: 'restore-manifest-mismatch',
          error: expect.stringMatching(/\S/),
        });
        expect(await importedEntries()).toEqual([]);
      });

      it('refuses a folder whose syncvault.db is a link, and copies nothing', async () => {
        const target = path.join(exportRoot, 'elsewhere.db');
        await writeFile(target, 'x');
        await rm(path.join(exported, 'syncvault.db'));
        await symlink(target, path.join(exported, 'syncvault.db'));
        const { registerIpcHandlers } = await import('./ipc-handlers.js');
        registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
        const result = await (await getHandler('backup:restore'))(undefined, exported);
        expect(result).toEqual({
          success: false,
          code: 'invalid-source',
          error: expect.stringMatching(/\S/),
        });
        expect(stubHooks.restoreConfig).not.toHaveBeenCalled();
        expect(await importedEntries()).toEqual([]);
      });

      it('refuses a folder without syncvault.db', async () => {
        await rm(path.join(exported, 'syncvault.db'));
        const { registerIpcHandlers } = await import('./ipc-handlers.js');
        registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
        const result = await (await getHandler('backup:restore'))(undefined, exported);
        expect(result).toMatchObject({ success: false, code: 'invalid-source' });
        expect(stubHooks.restoreConfig).not.toHaveBeenCalled();
        expect(await importedEntries()).toEqual([]);
      });
    });
  });
});

// Review 2026-11-12 #180: the titlebar's middle button follows the window.
describe('forwardMaximizedState', () => {
  it('sends window:maximized-changed on maximize and unmaximize', async () => {
    const { EventEmitter } = await import('node:events');
    const win = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      webContents: { send: vi.fn() },
    });
    const { forwardMaximizedState } = await import('./ipc-handlers.js');
    forwardMaximizedState(win as never);
    win.emit('maximize');
    expect(win.webContents.send).toHaveBeenLastCalledWith('window:maximized-changed', true);
    win.emit('unmaximize');
    expect(win.webContents.send).toHaveBeenLastCalledWith('window:maximized-changed', false);
  });

  it('sends nothing to a destroyed window', async () => {
    const { EventEmitter } = await import('node:events');
    const win = Object.assign(new EventEmitter(), {
      isDestroyed: () => true,
      webContents: { send: vi.fn() },
    });
    const { forwardMaximizedState } = await import('./ipc-handlers.js');
    forwardMaximizedState(win as never);
    win.emit('maximize');
    expect(win.webContents.send).not.toHaveBeenCalled();
  });
});

describe('shell:openExternal allowlist', () => {
  let consoleWarnSpy: { mockRestore: () => void; mock: any };

  beforeEach(async () => {
    vi.clearAllMocks();
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleWarnSpy.mockRestore();
  });

  it('allows https URLs', async () => {
    const { shell } = await import('electron');
    const spy = vi.spyOn(shell, 'openExternal').mockResolvedValue();
    await (
      await getHandler('shell:openExternal')
    )(undefined, 'https://github.com/phash/SyncVault');
    expect(spy).toHaveBeenCalledWith('https://github.com/phash/SyncVault');
  });

  // SEC-H5 (audit v0.4.2): http URLs no longer allowed by default.
  // A compromised renderer can no longer force the OS to open arbitrary
  // plain-HTTP content (e.g. attacker-controlled downloadable payload).
  it('blocks http URLs by default (SEC-H5)', async () => {
    const { shell } = await import('electron');
    const spy = vi.spyOn(shell, 'openExternal').mockResolvedValue();
    await (
      await getHandler('shell:openExternal')
    )(undefined, 'http://example.com/');
    expect(spy).not.toHaveBeenCalled();
    expect(consoleWarnSpy).toHaveBeenCalledWith(expect.stringContaining('disallowed scheme'));
  });

  it('allows mailto URLs', async () => {
    const { shell } = await import('electron');
    const spy = vi.spyOn(shell, 'openExternal').mockResolvedValue();
    await (
      await getHandler('shell:openExternal')
    )(undefined, 'mailto:contact@example.com');
    expect(spy).toHaveBeenCalledWith('mailto:contact@example.com');
  });

  it('blocks file:// URLs', async () => {
    const { shell } = await import('electron');
    const spy = vi.spyOn(shell, 'openExternal').mockResolvedValue();
    await (
      await getHandler('shell:openExternal')
    )(undefined, 'file:///C:/Users/victim/evil.exe');
    expect(spy).not.toHaveBeenCalled();
    expect(consoleWarnSpy).toHaveBeenCalledWith(expect.stringContaining('disallowed scheme'));
  });

  it('blocks javascript: URLs', async () => {
    const { shell } = await import('electron');
    const spy = vi.spyOn(shell, 'openExternal').mockResolvedValue();
    await (
      await getHandler('shell:openExternal')
    )(undefined, 'javascript:alert(1)');
    expect(spy).not.toHaveBeenCalled();
  });

  it('blocks ms-settings: URLs', async () => {
    const { shell } = await import('electron');
    const spy = vi.spyOn(shell, 'openExternal').mockResolvedValue();
    await (
      await getHandler('shell:openExternal')
    )(undefined, 'ms-settings:privacy');
    expect(spy).not.toHaveBeenCalled();
  });

  it('blocks invalid URLs', async () => {
    const { shell } = await import('electron');
    const spy = vi.spyOn(shell, 'openExternal').mockResolvedValue();
    await (
      await getHandler('shell:openExternal')
    )(undefined, 'not a url at all');
    expect(spy).not.toHaveBeenCalled();
    expect(consoleWarnSpy).toHaveBeenCalledWith(expect.stringContaining('invalid URL'));
  });
});

describe('removeIpcHandlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('removes all IPC channels', async () => {
    const { ipcMain } = await import('electron');
    const { removeIpcHandlers } = await import('./ipc-handlers.js');
    removeIpcHandlers();
    // K2 (audit v0.4.2) added 'service:restart'; Task 11 added 'backup:restore' — update count when channels change.
    expect(ipcMain.removeHandler).toHaveBeenCalledTimes(41);
  });

  it('removes each expected channel', async () => {
    const { ipcMain } = await import('electron');
    const { removeIpcHandlers } = await import('./ipc-handlers.js');
    removeIpcHandlers();
    const channels = vi.mocked(ipcMain.removeHandler).mock.calls.map((c) => c[0]);
    const expected = [
      'window:minimize',
      'window:maximize',
      'window:close',
      'window:isMaximized',
      'service:status',
      'service:authToken',
      'service:waitReady',
      'app:version',
      'app:getDocsPath',
      'app:openDocs',
      'app:setAutostart',
      'app:getAutostart',
      'app:getStartInTray',
      'app:setStartInTray',
      'shell:openExternal',
      'update:getStatus',
      'update:check',
      'update:download',
      'update:install',
      'update:getAutoCheck',
      'update:setAutoCheck',
      'dialog:openDirectory',
      'backup:restore',
      'report:collect',
      'report:preview',
      'report:send',
      'report:save',
    ];
    for (const ch of expected) {
      expect(channels).toContain(ch);
    }
  });
});

// 0.11.2: "Fehler an den Entwickler schicken". Main collects, scrubs and
// sends; the renderer only names the description, the contact and the ids.
describe('report channels', () => {
  const REPORT_INPUT = { description: 'Das Update bricht ab.', includedIds: ['meta'] };

  beforeEach(async () => {
    vi.clearAllMocks();
    const { app, net } = await import('electron');
    vi.mocked(app.getPath).mockReturnValue(startupPrefsDir);
    vi.mocked(net.fetch).mockResolvedValue(
      new Response(JSON.stringify({ id: 'uuid', ref: 'syncvault-7', status: 'received' }), {
        status: 201,
      }),
    );
    // Never reach a real service on 7432 from a unit test.
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no service in unit tests')));
    vi.stubEnv('SYNCVAULT_REPORT_KEY', 'mrk_syncvault_abcdefghijklmnopqrstuvwxyz012345');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('report:collect answers the preview items, meta first', async () => {
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const items = (await (
      await getHandler('report:collect')
    )()) as Array<{
      id: string;
      text: string;
    }>;
    expect(items.map((i) => i.id)).toEqual([
      'meta',
      'app-log',
      'setup-log',
      'service-health',
      'recent-runs',
      'service-log',
    ]);
    expect(JSON.parse(items[0]!.text)).toMatchObject({ version: '1.0.0', mode: 'needs-pairing' });
  });

  it('report:send posts through net.fetch to the MRD report intake in production', async () => {
    const { net } = await import('electron');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, {
      ...stubHooks,
      runMode: { dev: false, e2e: false, skipDialogs: false },
    });
    expect(await (await getHandler('report:send'))(undefined, REPORT_INPUT)).toEqual({
      ok: true,
      id: 'syncvault-7',
    });
    expect(vi.mocked(net.fetch).mock.calls[0]![0]).toBe(
      'https://report.mr-development.de/v1/reports',
    );
  });

  it('report:preview shows the fields without the report key and sends nothing', async () => {
    const { net } = await import('electron');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const text = await (await getHandler('report:preview'))(undefined, REPORT_INPUT);
    expect(text).toContain('title: Das Update bricht ab.');
    expect(text).not.toContain('mrk_syncvault_');
    expect(net.fetch).not.toHaveBeenCalled();
  });

  it('report:send sends nothing without a report key', async () => {
    vi.unstubAllEnvs();
    vi.stubEnv('SYNCVAULT_REPORT_KEY', '');
    const { net } = await import('electron');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    expect(await (await getHandler('report:send'))(undefined, REPORT_INPUT)).toEqual({
      ok: false,
      reason: 'not-configured',
    });
    expect(net.fetch).not.toHaveBeenCalled();
  });

  it('report:send uses the run mode override (unpackaged, loopback only)', async () => {
    const { net } = await import('electron');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, {
      ...stubHooks,
      runMode: {
        dev: false,
        e2e: false,
        skipDialogs: false,
        reportUrl: 'http://127.0.0.1:4555/api/report',
      },
    });
    await (
      await getHandler('report:send')
    )(undefined, REPORT_INPUT);
    expect(vi.mocked(net.fetch).mock.calls[0]![0]).toBe('http://127.0.0.1:4555/v1/reports');
  });

  it('report:send refuses a malformed input without a request', async () => {
    const { net } = await import('electron');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    expect(await (await getHandler('report:send'))(undefined, { description: 42 })).toEqual({
      ok: false,
      reason: 'rejected',
    });
    expect(net.fetch).not.toHaveBeenCalled();
  });

  it('report:save writes the payload where the user chose, saved:false on cancel', async () => {
    const { dialog } = await import('electron');
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const save = await getHandler('report:save');
    expect(await save(undefined, REPORT_INPUT)).toEqual({ saved: false, reason: 'cancelled' });

    const target = path.join(startupPrefsDir, 'bericht.json');
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: target });
    expect(await save(undefined, REPORT_INPUT)).toEqual({ saved: true });
    const written = JSON.parse(await readFile(target, 'utf8')) as { schema: number };
    expect(written.schema).toBe(1);
    expect(vi.mocked(dialog.showSaveDialog).mock.calls[1]!.at(-1)).toMatchObject({
      defaultPath: expect.stringMatching(/syncvault-bericht-\d{4}-\d{2}-\d{2}\.json$/),
    });
  });

  it('an untrusted frame cannot collect a report', async () => {
    const { registerIpcHandlers } = await import('./ipc-handlers.js');
    registerIpcHandlers(mockWindow as never, mockServiceManager as never, stubHooks);
    const collect = await getHandler('report:collect');
    expect(() => collect({ senderFrame: { url: 'https://evil.example/' } })).toThrow(/Untrusted/);
  });
});
