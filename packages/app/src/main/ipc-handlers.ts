import { ipcMain, app, dialog, net, shell, BrowserWindow } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { isTrustedSender } from './renderer-trust.js';
import type { RendererTrust } from './renderer-trust.js';
import { JobsRunningError } from './shutdown-drain.js';
import { RestoreStartFailedError } from './restore-config.js';
import { isMainLocale, mt } from './main-i18n.js';
import type { MainLocale, MainStringKey } from './main-i18n.js';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync, existsSync, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { ServiceManager } from './service-manager.js';
import {
  getServiceLinkState,
  getUnreachableJobFolders,
  setServiceLinkState,
  setUnreachableJobFolders,
} from './auth-state.js';
import {
  pairWithService,
  PairingFailedError,
  PAIR_DIR_FOREIGN_EXIT,
  PAIR_HARDEN_FIRST_EXIT,
} from './service-pairing.js';
import { setPairedClient } from './service-identity.js';
import type { GrantRequest } from './service-folder-access.js';
import {
  RECONFIGURE_ACCOUNT_NOT_RESTORED_EXIT,
  RECONFIGURE_LEFT_STOPPED_EXIT,
} from './service-hardening.js';
import {
  createPairingDeps,
  currentHardeningStatus,
  currentHardeningOffer,
  currentServiceToken,
  runElevatedCli,
  findUnreachableAfterConnect,
  grantServiceAccess,
  isMappedNetworkDrive,
  UnsafeElevatedArgumentError,
} from './service-pairing-deps.js';
import { getStartupPhase, waitForService } from './service-state.js';
import { consumePendingDeepLink } from './deep-links.js';
import {
  isAutostartEnabled,
  loginItemSettingsFor,
  readStartupPrefs,
  relaunchArgs,
  updateStartupPrefs,
} from './startup-mode.js';
import { SERVICE_BASE_URL } from '../shared/service-endpoint.js';
import { loadInstallId, REPORT_CONFIG_FILE, resolveReportCredential } from './mrd-report/config.js';
import { REPORT_DEFAULT_BASE, REPORT_FALLBACK_BASE } from './mrd-report/send.js';
import { collectReportItems } from './error-report.js';
import {
  buildReportMeta,
  createReportServiceGet,
  createReportSession,
} from './error-report-session.js';
import { PRODUCTION_RUN_MODE } from './run-mode.js';
import type { RunMode } from './run-mode.js';
import { isUpdateInstallInProgress } from './update-state.js';

/** Review 2026-11-12 #123: electron-updater is loaded on first use only. */
const updater = (): Promise<typeof import('./auto-updater.js')> => import('./auto-updater.js');

/** Review 2026-11-12 #59: an elevated `service reconfigure` is running. */
let hardenInFlight = false;

// Allowlist for shell.openExternal — only safe URL schemes are permitted.
//
// SEC-H5 (audit v0.4.2): `http:` was previously allowed without further
// scrutiny. Removed by default: a compromised renderer that calls
// `ipcRenderer.invoke('shell:openExternal', 'http://attacker/x.exe')`
// could ask the default browser to open arbitrary content. The renderer
// fetches its own API over `http://127.0.0.1:7432` but that never goes
// through this IPC channel (it uses plain `fetch`). Real-world outbound
// links from the UI are https (GitHub docs, update server, ollama.com,
// etc.) + mailto — those stay.
//
// Callers that legitimately need http (e.g. plain-HTTP corporate intranet
// link) can still set `SYNCVAULT_ALLOW_HTTP_OPEN=1`. Default is off.
export const ALLOWED_EXTERNAL_SCHEMES = new Set(
  process.env['SYNCVAULT_ALLOW_HTTP_OPEN'] === '1'
    ? ['https:', 'http:', 'mailto:']
    : ['https:', 'mailto:'],
);

// Idempotent re-registration — safe to call multiple times.
const CHANNELS = [
  'window:minimize',
  'window:maximize',
  'window:close',
  'window:isMaximized',
  'service:status',
  'service:authToken',
  'service:link',
  'service:pair',
  'service:grant',
  'service:unreachableFolders',
  'service:recheckFolders',
  'service:hardening',
  'service:hardeningOffer',
  'service:installOffer',
  'service:harden',
  'service:waitReady',
  'service:startupPhase',
  'service:restart',
  'deep-link:consumePending',
  'app:version',
  'app:getDocsPath',
  'app:openDocs',
  'app:setAutostart',
  'app:getAutostart',
  'app:getStartInTray',
  'app:setStartInTray',
  'app:setUiLanguage',
  'shell:openExternal',
  'update:getStatus',
  'update:check',
  'update:download',
  'update:install',
  'update:getAutoCheck',
  'update:setAutoCheck',
  'dialog:openDirectory',
  'fs:existsForUser',
  'backup:restore',
  'report:collect',
  'report:preview',
  'report:send',
  'report:save',
] as const;

type Channel = (typeof CHANNELS)[number];

/**
 * How long `service:authToken` waits for the service start before it answers
 * with whatever there is. Bounded, so a start that hangs ends in the
 * renderer's error UI instead of an endless spinner.
 */
export const AUTH_TOKEN_START_WAIT_MS = 15_000;

/** Resolves when the service start finished — or after `ms`, whichever is first. */
async function waitForServiceWithin(ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      waitForService().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface IpcHooks {
  /** Where the "start in tray" choice is stored (see startup-mode.ts). */
  startupPrefsFile: string;
  /** #54: the user applied a UI language (already stored in startup-prefs). */
  onUiLanguage?: (language: MainLocale) => void;
  /** `trackingLost`: see `ConfigRestoreOutcome` (archives after the snapshot untracked). */
  restoreConfig: (source: string) => Promise<{ trackingLost: boolean } | void>;
  /**
   * Review 2026-11-12 #147: the folder config backups are listed from
   * (`<userData>/backups`). A restore source must lie inside it.
   */
  backupsRoot: string;
  /** SEC-16: which document may invoke the bridge (see renderer-trust.ts). */
  trust: RendererTrust;
  /**
   * APP-30: asked before `update:install` quits the app. Resolves false when
   * the user declined (e.g. syncs are running and they chose Cancel).
   */
  confirmInstall?: () => Promise<boolean>;
  /**
   * Review 2026-11-12 #43: developer flags, resolved once from
   * `app.isPackaged` (run-mode.ts). Production when left out.
   */
  runMode?: RunMode;
}

/**
 * Review 2026-11-12 #180: push the window's maximized state, so the
 * titlebar's middle button can say "Maximieren" or "Fenster
 * wiederherstellen" (the click toggles, see 'window:maximize'). Call once
 * per window — unlike registerIpcHandlers it is not re-registered.
 */
export function forwardMaximizedState(win: BrowserWindow): void {
  const send = (maximized: boolean): void => {
    if (win.isDestroyed()) return;
    win.webContents.send('window:maximized-changed', maximized);
  };
  win.on('maximize', () => send(true));
  win.on('unmaximize', () => send(false));
}

/** One `service:grant` entry, validated; null when it is not one (review B1). */
function grantRequestOf(entry: unknown): GrantRequest | null {
  const isFolder = (p: unknown): p is string => typeof p === 'string' && /^[A-Za-z]:[\\/]/.test(p);
  if (isFolder(entry)) return { path: entry, needsWrite: false };
  if (entry === null || typeof entry !== 'object') return null;
  const folder: unknown = Reflect.get(entry, 'path');
  const needsWrite: unknown = Reflect.get(entry, 'needsWrite');
  return isFolder(folder) && typeof needsWrite === 'boolean' ? { path: folder, needsWrite } : null;
}

export function registerIpcHandlers(
  mainWindow: BrowserWindow,
  serviceManager: ServiceManager,
  hooks: IpcHooks,
): void {
  // Remove any stale handlers first so re-registration never throws.
  for (const ch of CHANNELS) ipcMain.removeHandler(ch);
  const runMode = hooks.runMode ?? PRODUCTION_RUN_MODE;

  // SEC-16: every channel is registered through this wrapper, which refuses
  // an invocation whose frame is not the app's own renderer document (a
  // navigated-away top frame, an injected iframe). Throwing makes the
  // renderer's `invoke()` reject.
  const ipcMainHandle = <A extends unknown[], R>(
    channel: Channel,
    listener: (event: IpcMainInvokeEvent, ...args: A) => R,
  ): void => {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      if (!isTrustedSender(event, hooks.trust)) {
        console.warn(
          `Blocked IPC "${channel}" from untrusted frame: ${event.senderFrame?.url ?? '<none>'}`,
        );
        throw new Error(`Untrusted IPC sender for "${channel}"`);
      }
      // Electron never runtime-types invoke() arguments; each listener
      // declares (and where it matters validates) the shape it expects —
      // unchanged from the direct `ipcMain.handle` registrations before.
      return listener(event, ...(args as A));
    });
  };

  ipcMainHandle('window:minimize', () => {
    mainWindow.minimize();
  });

  ipcMainHandle('window:maximize', () => {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  });

  ipcMainHandle('window:close', () => {
    mainWindow.close();
  });

  ipcMainHandle('window:isMaximized', () => {
    return mainWindow.isMaximized();
  });

  ipcMainHandle('service:status', () => {
    return serviceManager.checkStatus();
  });

  ipcMainHandle('service:authToken', async () => {
    // The renderer asks for the token with its very first request, while the
    // embedded server may still be starting (DB migration, cold module load).
    // Answering `null` then made a healthy app look broken: wait for the
    // start. Dev and e2e resolve at once. What is returned afterwards is
    // unchanged — still only `currentServiceToken` (SEC-10).
    await waitForServiceWithin(AUTH_TOKEN_START_WAIT_MS);
    // Production: embedded server, or a paired Windows Service — the latter
    // only while its identity is verified (SEC-10).
    const current = await currentServiceToken(SERVICE_BASE_URL);
    if (current) return current;

    // Development (unpackaged only): sidecar file of the external dev service
    if (runMode.dev) {
      try {
        const tokenPath = path.join(app.getPath('userData'), 'dev-auth-token');
        return readFileSync(tokenPath, 'utf8').trim();
      } catch {
        return null;
      }
    }
    return null;
  });

  // SVC-6: how this app is connected to port 7432, so the renderer can offer
  // the one-time, administrator-approved pairing with the Windows Service.
  // F4: answered only after the startup adoption finished — before that the
  // state is the default 'embedded', and the renderer asks on mount, while
  // main is still adopting. Later changes arrive as `service:link-changed`.
  ipcMainHandle('service:link', async () => {
    await waitForService();
    return getServiceLinkState();
  });

  ipcMainHandle('service:pair', async () => {
    try {
      const link = await pairWithService(SERVICE_BASE_URL, await createPairingDeps());
      // The client first: a renderer reacting to `service:link-changed`
      // ('paired') must already get the token.
      if (link.state === 'paired') {
        setPairedClient({ clientId: link.clientId, token: link.token });
        void findUnreachableAfterConnect(SERVICE_BASE_URL)
          .then(setUnreachableJobFolders)
          .catch(() => undefined);
      }
      setServiceLinkState(link.state);
      return { state: link.state };
    } catch (err) {
      return { state: getServiceLinkState(), error: pairingError(err) };
    }
  });

  // SEC-6: let the service account reach a folder the user picked (UAC).
  // Review B1: an entry is a folder (its right follows its role in the jobs)
  // or `{ path, needsWrite }` from a folder notice (Modify when it writes).
  ipcMainHandle('service:grant', async (_event, entries: unknown) => {
    const requests = Array.isArray(entries) ? entries.map(grantRequestOf) : null;
    if (
      requests === null ||
      requests.length === 0 ||
      requests.length > 32 ||
      !requests.every((r): r is GrantRequest => r !== null)
    ) {
      return { ok: false, error: 'invalid' };
    }
    const folders = requests.map((r) => r.path);
    // Review 2026-11-12 #80: a drive letter mapped in this session does not
    // exist for the service — no icacls, no UAC prompt that cannot help.
    for (const folder of folders) {
      if (await isMappedNetworkDrive(folder)) return { ok: false, error: 'mapped-drive' };
    }
    try {
      const code = await grantServiceAccess(requests);
      if (code === 0) {
        const granted = new Set(folders.map((f) => f.toLowerCase()));
        setUnreachableJobFolders(
          getUnreachableJobFolders().filter((f) => !granted.has(f.toLowerCase())),
        );
        return { ok: true };
      }
      // Review 2026-11-12 #77: 1223 is the declined UAC prompt. Any other
      // code means the elevated grant ran and refused (a linked path, a
      // folder other users can replace, a missing or protected folder) —
      // retrying the prompt cannot change that.
      return { ok: false, error: code === 1223 ? 'cancelled' : 'refused' };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof UnsafeElevatedArgumentError ? 'unsupported-name' : 'failed',
      };
    }
  });

  ipcMainHandle('service:unreachableFolders', async () => {
    await waitForService();
    return getUnreachableJobFolders();
  });

  // Round 3, T2: the list counts switched-on entries only — the Jobs page
  // asks for a fresh one after switching an entry on. Paired app only; the
  // answer arrives as `service:unreachable-folders-changed`.
  ipcMainHandle('service:recheckFolders', async () => {
    if (getServiceLinkState() !== 'paired') return;
    try {
      setUnreachableJobFolders(await findUnreachableAfterConnect(SERVICE_BASE_URL));
    } catch {
      // A withheld token or a lost link: the list stays as it is.
    }
  });

  // "Dienst härten" (owner decision 2026-10-03): status, then the elevated
  // switch — which itself refuses (exit 3) while a folder is not ready.
  //
  // F10: only for a PAIRED app. The folder list needs the jobs, i.e. a client
  // token; unpaired, the offer came from the public /health alone and showed
  // an empty list. (The embedded server has no service account to harden.)
  ipcMainHandle('service:hardening', async () => {
    await waitForService();
    if (getServiceLinkState() !== 'paired') return { offer: false, folders: [] };
    return currentHardeningStatus(SERVICE_BASE_URL);
  });

  // Review 2026-11-12 #15: Settings shows "Dienst härten …" from the offer
  // alone; the full status runs a PowerShell probe per job folder.
  ipcMainHandle('service:hardeningOffer', async (): Promise<boolean> => {
    await waitForService();
    if (getServiceLinkState() !== 'paired') return false;
    return currentHardeningOffer(SERVICE_BASE_URL);
  });

  // WP8: the "backups only run while this app is open" notice and the
  // Settings section that leads to the service. No action here: the service
  // is installed by the setup or the elevated CLI (the app holds 7432, so
  // `service install` refuses while it runs).
  ipcMainHandle('service:installOffer', () =>
    serviceInstallOffer(process.platform, process.execPath),
  );

  ipcMainHandle('service:harden', async () => {
    // Review 2026-11-12 #59: one elevated switch at a time — two raced on
    // sc config / net stop / net start and on each one's rollback baseline.
    if (hardenInFlight) return { result: 'busy' };
    hardenInFlight = true;
    try {
      const code = await runElevatedCli(['service', 'reconfigure']);
      if (code === 0) return { result: 'done' };
      if (code === 3) return { result: 'not-ready' };
      // Only a subfolder with its own permissions blocks (#93 follow-up).
      if (code === 4) return { result: 'subfolders-not-ready' };
      if (code === 1223) return { result: 'cancelled' };
      // Review 2026-11-12 #58: never "unchanged" when the rollback was not clean.
      if (code === RECONFIGURE_LEFT_STOPPED_EXIT) return { result: 'left-stopped' };
      if (code === RECONFIGURE_ACCOUNT_NOT_RESTORED_EXIT) return { result: 'account-unknown' };
      return { result: 'failed' };
    } catch {
      return { result: 'failed' };
    } finally {
      hardenInFlight = false;
    }
  });

  ipcMainHandle('service:waitReady', async () => {
    return waitForService();
  });

  // Which start phase is running right now (null: none). Never waits for
  // the start — it exists to say something while the start takes long.
  ipcMainHandle('service:startupPhase', () => {
    return getStartupPhase();
  });

  // A deep link that arrived before the renderer listened. Exactly once.
  ipcMainHandle('deep-link:consumePending', () => {
    return consumePendingDeepLink();
  });

  // K2 (audit v0.4.2): relaunch the app. The embedded Fastify service
  // lives inside the Electron main process, so "restart service" without
  // closing the window is a no-op. Relaunching the app is the honest
  // implementation: it re-triggers startEmbeddedService on the fresh
  // process, which also recovers from a failed initial start.
  //
  // APP-3: `app.quit()`, never `app.exit(0)`. exit() skips `before-quit`, so
  // the drain (shutdown jobs, engine stop at a file boundary, Fastify close)
  // never ran and a running sync was killed mid-file. relaunch() only
  // schedules the new instance; it starts once this one has really quit.
  //
  // The relaunch drops `--autostart`: the user clicked "restart" in a visible
  // window and expects that window back, not an app hidden in the tray.
  //
  // Review 2026-11-12 #16: with a downloaded update every quit runs the
  // silent installer — a relaunch next to it started the app under the
  // running installer. Then "restart" installs the update (asked first while
  // syncs run, like update:install); the installer starts the new version.
  ipcMainHandle('service:restart', async () => {
    if (isUpdateInstallInProgress()) {
      if (hooks.confirmInstall && !(await hooks.confirmInstall())) return;
      (await updater()).triggerInstall();
      return;
    }
    app.relaunch({ args: relaunchArgs(process.argv) });
    app.quit();
  });

  ipcMainHandle('app:version', () => {
    return app.getVersion();
  });

  ipcMainHandle('update:getStatus', async () => {
    return (await updater()).getUpdateStatus();
  });

  ipcMainHandle('update:check', async () => {
    await (await updater()).triggerUpdateCheck();
  });

  ipcMainHandle('update:download', async () => {
    await (await updater()).triggerUpdateDownload();
  });

  // Review 2026-11-12 #153: automatic update checks can be switched off.
  ipcMainHandle('update:getAutoCheck', async () => {
    return (await updater()).getAutoUpdateCheck();
  });

  ipcMainHandle('update:setAutoCheck', async (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new TypeError('autoCheck must be a boolean');
    (await updater()).setAutoUpdateCheck(enabled);
  });

  ipcMainHandle('update:install', async () => {
    // APP-30: installing quits the app — ask first while syncs run.
    if (hooks.confirmInstall && !(await hooks.confirmInstall())) {
      return { installed: false };
    }
    (await updater()).triggerInstall();
    return { installed: true };
  });

  ipcMainHandle('app:setAutostart', (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new TypeError('autostart must be a boolean');
    app.setLoginItemSettings(loginItemSettingsFor(enabled));
  });

  ipcMainHandle('app:getAutostart', () => {
    return isAutostartEnabled(app);
  });

  ipcMainHandle('app:getStartInTray', () => {
    return readStartupPrefs(hooks.startupPrefsFile).startInTray;
  });

  ipcMainHandle('app:setStartInTray', (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new TypeError('startInTray must be a boolean');
    updateStartupPrefs(hooks.startupPrefsFile, { startInTray: enabled });
  });

  // Review 2026-11-12 #54 (owner decision): the UI language is per user. The
  // renderer reports every language it applies; the tray and the dialogs
  // follow it also where no embedded server holds a setting (service mode).
  ipcMainHandle('app:setUiLanguage', (_event, language: unknown): Promise<void> => {
    if (typeof language !== 'string' || !isMainLocale(language)) {
      return Promise.reject(new TypeError('unsupported UI language'));
    }
    updateStartupPrefs(hooks.startupPrefsFile, { language });
    hooks.onUiLanguage?.(language);
    return Promise.resolve();
  });

  ipcMainHandle('shell:openExternal', async (_event, url: string) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      console.warn(`Blocked shell.openExternal with invalid URL: ${url}`);
      return;
    }
    if (!ALLOWED_EXTERNAL_SCHEMES.has(parsed.protocol)) {
      console.warn(`Blocked shell.openExternal with disallowed scheme: ${parsed.protocol}`);
      return;
    }
    await shell.openExternal(parsed.toString());
  });

  // Resolve the absolute filesystem path (or file:// URL) of the manual.
  // With asar: true, app.getAppPath() returns `.../resources/app.asar`, but
  // docs/manual/** is declared in asarUnpack so the real file lives in
  // `.../resources/app.asar.unpacked/docs/manual/index.html`.
  function resolveManualPath(): string {
    const appPath = app.getAppPath();
    const base = appPath.endsWith('.asar') ? `${appPath}.unpacked` : appPath;
    return path.join(base, 'docs', 'manual', 'index.html');
  }

  ipcMainHandle('app:getDocsPath', () => {
    // Return a file:// URL for display / export purposes.
    return pathToFileURL(resolveManualPath()).toString();
  });

  // Dedicated channel for opening the manual in the user's default browser.
  // Uses shell.openPath (trusted internal filesystem path) rather than
  // shell.openExternal (which allowlists only https/http/mailto schemes for
  // security — SEC-H2). This lets Task 2.5's strict allowlist stay strict
  // while keeping the Help → "Benutzerhandbuch öffnen" button functional.
  ipcMainHandle('app:openDocs', async () => {
    const manualPath = resolveManualPath();
    // FUNC-S-60: verify the manual exists before claiming success. If
    // asarUnpack drift moved the file, shell.openPath returns '' on some
    // platforms even when nothing opened — a silent no-op. Check first and
    // return a distinct `code:'not-found'` so the Help page can surface it.
    if (!existsSync(manualPath)) {
      console.warn(`Manual not found at ${manualPath}`);
      return { success: false, code: 'not-found', error: `Manual not found at ${manualPath}` };
    }
    const err = await shell.openPath(manualPath);
    if (err) {
      console.warn(`Failed to open manual at ${manualPath}: ${err}`);
      return { success: false, error: err };
    }
    return { success: true };
  });

  // Electron 43: the dialog no longer remembers the last folder (it opens in
  // Downloads). Start in Documents, then in the folder picked last.
  let lastPickedFolder: string | null = null;
  ipcMainHandle('dialog:openDirectory', async (event: IpcMainInvokeEvent) => {
    if (runMode.skipDialogs) return null;
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory'],
      defaultPath: lastPickedFolder ?? app.getPath('documents'),
    });
    const picked = result.canceled ? null : (result.filePaths[0] ?? null);
    if (picked !== null) lastPickedFolder = picked;
    return picked;
  });

  // Review 2026-11-12 #78: in service mode the service cannot see a drive
  // letter the user mapped (M:). This process runs as the user and answers
  // only whether such a folder exists for them — a boolean, no listing. A
  // share or a relative path is never touched (no network logon is tried).
  ipcMainHandle('fs:existsForUser', async (_event, folder: unknown): Promise<boolean> => {
    if (typeof folder !== 'string' || folder.length === 0 || folder.length > 4096) return false;
    if (!isDriveLetterFolder(folder)) return false;
    try {
      return (await stat(folder)).isDirectory();
    } catch {
      return false;
    }
  });

  ipcMainHandle('backup:restore', async (_event, source: unknown) => {
    if (typeof source !== 'string' || source.length === 0) {
      return { success: false, error: 'Invalid backup source' };
    }
    // Review 2026-11-12 #147: never a share (no SMB logon), never a relative
    // path — before anything else happens.
    if (source.length > 4096 || !isDriveLetterFolder(source)) return invalidRestoreSource();
    // F3: restore swaps the APP's own database. Linked to the Windows Service
    // that database is not the one in use: the restore changed nothing the
    // service runs and still reported success. Refuse, and say why — after
    // the startup adoption, so the state is not the 'embedded' default.
    await waitForService();
    if (getServiceLinkState() !== 'embedded') {
      return { success: false, code: 'service-mode', error: mt('restore.serviceMode') };
    }
    // Only an entry of the backups folder, by its canonical path (SEC-M4):
    // any other SQLite file would become the live configuration.
    let canonical = await backupEntryWithin(source, hooks.backupsRoot);
    // Review 2026-11-12 #3: a folder written by "In Ordner exportieren …"
    // lies elsewhere. It is copied into the backups folder first — the
    // snapshot and its manifest, nothing else — and restored from there;
    // core then checks the manifest's hash and the content as for any entry.
    let imported: string | null = null;
    if (canonical === null) {
      imported = await importBackupFolder(source, hooks.backupsRoot);
      if (imported === null) return invalidRestoreSource();
      canonical = await backupEntryWithin(imported, hooks.backupsRoot);
      if (canonical === null) {
        await removeImported(imported);
        return invalidRestoreSource();
      }
    }
    const result = await restoreFrom(canonical);
    // A refused or failed attempt leaves no extra entry in the list — and
    // neither does a copy without our own manifest: core's delete (#151)
    // refuses such a folder, so "Löschen" could never remove it.
    if (imported !== null && (!result.success || !(await hasOwnManifest(imported)))) {
      await removeImported(imported);
    }
    return result;
  });

  // 0.11.2 "Fehler an den Entwickler schicken": main collects, scrubs and
  // sends; the renderer names only description, contact and item ids.
  const reportSession = createReportSession({
    collect: () =>
      collectReportItems({
        appLogDir: path.join(app.getPath('userData'), 'logs'),
        setupLogPath: setupLogPath(),
        serviceGet: createReportServiceGet(SERVICE_BASE_URL, () =>
          currentServiceToken(SERVICE_BASE_URL),
        ),
        meta: reportMeta,
        serviceLogDir: serviceLogDir(),
      }),
    meta: reportMeta,
    // net.fetch follows the system (Windows) proxy; Node's fetch does not.
    fetchImpl: (input, init) => net.fetch(input instanceof URL ? input.href : input, init),
    mrd: {
      // Baked in at build time (dist/report-config.json); an unpackaged app
      // also reads SYNCVAULT_REPORT_KEY. Never logged.
      credential: () =>
        resolveReportCredential({
          isPackaged: app.isPackaged,
          env: process.env,
          configFile: path.join(app.getAppPath(), 'dist', REPORT_CONFIG_FILE),
        }),
      installId: () => loadInstallId(path.join(app.getPath('userData'), 'report-install-id')),
      context: () => ({
        appVersion: app.getVersion(),
        platform: process.platform,
        osRelease: os.release(),
        arch: process.arch,
        mode: String(reportMeta()['mode'] ?? ''),
      }),
      // e2e: a loopback stub (unpackaged only, run-mode.ts); never a fallback then.
      base:
        runMode.reportUrl !== undefined ? new URL(runMode.reportUrl).origin : REPORT_DEFAULT_BASE,
      fallbackBase: runMode.reportUrl !== undefined ? null : REPORT_FALLBACK_BASE,
    },
    chooseSaveFile: async (defaultName) => {
      const result = await dialog.showSaveDialog(mainWindow, {
        defaultPath: path.join(app.getPath('documents'), defaultName),
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      return result.canceled || !result.filePath ? null : result.filePath;
    },
    writeFile: (file, text) => writeFile(file, text, 'utf8'),
  });

  ipcMainHandle('report:collect', () => reportSession.collect());
  ipcMainHandle('report:preview', (_event, input: unknown) => reportSession.preview(input));
  ipcMainHandle('report:send', (_event, input: unknown) => reportSession.send(input));
  ipcMainHandle('report:save', (_event, input: unknown) => reportSession.save(input));

  async function restoreFrom(canonical: string): Promise<RestoreAnswer> {
    try {
      const outcome = await hooks.restoreConfig(canonical);
      // Follow-up of #96: the live ledger could not be read — archives made
      // after the snapshot are untracked. Said, never only logged.
      if (outcome?.trackingLost === true) {
        return { success: true, trackingLost: true, notice: mt('restore.trackingLost') };
      }
      return { success: true };
    } catch (err) {
      // APP-22: syncs still running at the deadline → stable code so the
      // renderer can explain it instead of showing a raw message.
      if (err instanceof JobsRunningError) {
        return {
          success: false,
          code: err.code,
          count: err.count,
          error: mt(err.count === 1 ? 'restore.jobsRunningOne' : 'restore.jobsRunningMany', {
            count: err.count,
          }),
        };
      }
      // Review 2026-11-12 #73: the service did not start on the restored
      // database; the previous one is back. A stable code and a localized,
      // path-free text — the start error itself stays in service-error.log.
      if (err instanceof RestoreStartFailedError) {
        return { success: false, code: err.code, error: mt('restore.startFailed') };
      }
      // Review 2026-11-12 #97: the source was refused before anything moved.
      const refusal = restoreRefusal(err);
      if (refusal) {
        const { code, key } = RESTORE_REFUSALS[refusal];
        return { success: false, code, error: mt(key) };
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

type RestoreAnswer =
  | { success: true; trackingLost?: true; notice?: string }
  | { success: false; code?: string; count?: number; error: string };

const BACKUP_DB_FILE = 'syncvault.db';
const BACKUP_MANIFEST_FILE = 'manifest.json';

/**
 * Review 2026-11-12 #3: copies an exported backup folder into
 * `<root>/imported-<timestamp>` and returns that folder, or null when the
 * source is no backup folder. Only `syncvault.db` (required) and
 * `manifest.json` (optional) are copied, each only when it is a plain file —
 * never a link — and never over an existing file. A folder whose canonical
 * path leaves its drive (a link to a share) is refused.
 */
async function importBackupFolder(source: string, root: string): Promise<string | null> {
  let canonical: string;
  try {
    canonical = await realpath(source);
    if (!(await stat(canonical)).isDirectory()) return null;
  } catch {
    return null;
  }
  if (!(await staysOnItsDrive(source, canonical))) return null;
  const files = [BACKUP_DB_FILE];
  if (await isPlainFile(path.join(canonical, BACKUP_MANIFEST_FILE))) {
    files.push(BACKUP_MANIFEST_FILE);
  }
  if (!(await isPlainFile(path.join(canonical, BACKUP_DB_FILE)))) return null;
  await mkdir(root, { recursive: true });
  // `imported-YYYYMMDD-HHMMSS`: the shape of the snapshots SyncVault writes,
  // so the list's "Löschen" (#151) accepts the copy like any other.
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const dest = path.join(root, `imported-${stamp}`);
  try {
    // Not recursive: an existing folder of that name is an error, not a merge.
    await mkdir(dest);
  } catch {
    return null;
  }
  try {
    for (const name of files)
      await copyPlainFile(path.join(canonical, name), path.join(dest, name));
    return dest;
  } catch {
    await removeImported(dest);
    return null;
  }
}

/**
 * Whether `folder` carries a manifest of the shape core writes — what its
 * delete (#151, `isOwnBackup`) requires.
 */
async function hasOwnManifest(folder: string): Promise<boolean> {
  try {
    const raw: unknown = JSON.parse(
      await readFile(path.join(folder, BACKUP_MANIFEST_FILE), 'utf-8'),
    );
    if (typeof raw !== 'object' || raw === null) return false;
    const m = raw as Record<string, unknown>;
    const { KEYRING_NOTE } = await import('@syncvault/core');
    return (
      m['dbFileName'] === BACKUP_DB_FILE &&
      m['keyringNote'] === KEYRING_NOTE &&
      typeof m['sha256'] === 'string' &&
      /^[0-9a-f]{64}$/.test(m['sha256']) &&
      typeof m['createdAt'] === 'string'
    );
  } catch {
    return false;
  }
}

/**
 * True when `canonical` (links resolved) still lies on the drive `source`
 * names. A mapped network drive resolves to its share; comparing against the
 * drive root's own canonical form keeps it usable while a link from a local
 * folder to a share is refused (#147).
 */
async function staysOnItsDrive(source: string, canonical: string): Promise<boolean> {
  if (isDriveLetterFolder(canonical)) return true;
  try {
    const driveRoot = await realpath(path.parse(source).root);
    const rel = path.relative(driveRoot, canonical);
    return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

async function isPlainFile(p: string): Promise<boolean> {
  try {
    return (await lstat(p)).isFile();
  } catch {
    return false;
  }
}

/**
 * Copies one file through a handle that is checked to be the plain file
 * `lstat` saw (no link swapped in between); the target must not exist.
 */
async function copyPlainFile(from: string, to: string): Promise<void> {
  const before = await lstat(from);
  if (!before.isFile()) throw new Error('not a plain file');
  const handle = await open(from, 'r');
  try {
    const now = await handle.stat();
    if (!now.isFile() || now.ino !== before.ino || now.dev !== before.dev) {
      throw new Error('the file changed while it was opened');
    }
    await pipeline(
      handle.createReadStream({ autoClose: false }),
      createWriteStream(to, { flags: 'wx' }),
    );
  } finally {
    await handle.close();
  }
}

async function removeImported(folder: string): Promise<void> {
  try {
    await rm(folder, { recursive: true, force: true });
  } catch (err) {
    console.warn('Could not remove an imported backup copy', err);
  }
}

/**
 * Review 2026-11-12 #81: 1223 is the declined UAC prompt; -1 means no prompt
 * was shown (no SID). Any other exit code: the administrator approved and
 * the elevated `service pair` ran and failed — retrying the prompt cannot
 * change that, so it must not read "cancelled".
 */
function pairingError(
  err: unknown,
): 'cancelled' | 'refused' | 'failed' | 'harden-first' | 'dir-foreign' {
  if (!(err instanceof PairingFailedError)) return 'failed';
  if (err.exitCode === 1223) return 'cancelled';
  // Review 2026-11-12 #163: the pairing folder belongs to another user.
  if (err.exitCode === PAIR_DIR_FOREIGN_EXIT) return 'dir-foreign';
  // Review 2026-11-12 #1: the service still runs as LocalSystem.
  if (err.exitCode === PAIR_HARDEN_FIRST_EXIT) return 'harden-first';
  return err.exitCode === -1 ? 'failed' : 'refused';
}

function invalidRestoreSource(): { success: false; code: 'invalid-source'; error: string } {
  return { success: false, code: 'invalid-source', error: mt('restore.invalidSource') };
}

/**
 * The canonical path of `source` when it lies strictly inside `root` (both
 * with links resolved), else null — also when either does not exist.
 */
async function backupEntryWithin(source: string, root: string): Promise<string | null> {
  try {
    const [canonicalRoot, canonicalSource] = await Promise.all([realpath(root), realpath(source)]);
    const rel = path.relative(canonicalRoot, canonicalSource);
    if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return null;
    }
    return canonicalSource;
  } catch {
    return null;
  }
}

/**
 * Review 2026-11-12 #119: true only for a plain absolute folder path the
 * user's own process may stat without touching the network. On Windows that
 * is `X:\…` and nothing else: a prefix test let `\/host/share` (a UNC path
 * once the separators are normalised), device paths (`\\?\`, `\??\`,
 * GLOBALROOT) and alternate data streams through, and `stat()` then opened an
 * SMB session as the user.
 */
export function isDriveLetterFolder(
  folder: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') {
    return !folder.startsWith('//') && !folder.startsWith('\\') && path.isAbsolute(folder);
  }
  const raw = folder.replace(/\//g, '\\');
  if (!/^[A-Za-z]:\\/.test(raw)) return false;
  if (raw.slice(2).includes(':')) return false;
  if (/\\globalroot(\\|$)/i.test(raw)) return false;
  const resolved = path.win32.resolve(raw);
  return /^[A-Za-z]:\\/.test(resolved) && !resolved.startsWith('\\\\');
}

/**
 * Codes and texts for core's ConfigRestoreRefusedError reasons. Recognised
 * by its `code` field: core is loaded lazily in the main process and is not
 * imported here.
 */
const RESTORE_REFUSALS = {
  'not-a-syncvault-db': { code: 'restore-not-syncvault', key: 'restore.notSyncVault' },
  'schema-too-new': { code: 'restore-schema-too-new', key: 'restore.schemaTooNew' },
  'manifest-mismatch': { code: 'restore-manifest-mismatch', key: 'restore.manifestMismatch' },
} as const satisfies Record<string, { code: string; key: MainStringKey }>;

function restoreRefusal(err: unknown): keyof typeof RESTORE_REFUSALS | null {
  if (typeof err !== 'object' || err === null) return null;
  const { code, reason } = err as { code?: unknown; reason?: unknown };
  if (code !== 'CONFIG_RESTORE_REFUSED' || typeof reason !== 'string') return null;
  // The cast is checked by the hasOwn test right before it.
  return Object.hasOwn(RESTORE_REFUSALS, reason) ? (reason as keyof typeof RESTORE_REFUSALS) : null;
}

export function removeIpcHandlers(): void {
  // Single source of truth: iterate the CHANNELS array so new channels
  // only need to be added in one place. Fixes pattern 2F from the final
  // code review (parallel hand-maintained lists).
  for (const ch of CHANNELS) ipcMain.removeHandler(ch);
}

// ── Error report sources (0.11.2) ───────────────────────────────────────────

function reportMeta(): Record<string, string | number> {
  return buildReportMeta({
    version: app.getVersion(),
    platform: process.platform,
    osRelease: os.release(),
    arch: process.arch,
    electron: process.versions.electron ?? '',
    link: getServiceLinkState(),
    locale: app.getLocale(),
    uptimeSec: process.uptime(),
  });
}

/** Windows: the installer's own log (`installer.nsh`), null elsewhere. */
function setupLogPath(): string | null {
  if (process.platform !== 'win32') return null;
  const programFiles = process.env['ProgramFiles'] ?? 'C:\\Program Files';
  return path.win32.join(programFiles, 'SyncVault.setup-log', 'setup.log');
}

/**
 * Service mode on Windows: the service's log folder. It is usually
 * admin-only; the item then says "nicht lesbar".
 */
function serviceLogDir(): string | null {
  if (process.platform !== 'win32' || getServiceLinkState() === 'embedded') return null;
  const programData = process.env['ProgramData'] ?? 'C:\\ProgramData';
  return path.win32.join(programData, 'SyncVault', 'logs');
}

/**
 * WP8: whether this platform has a Windows service to set up, and the CLI
 * the instructions name (`syncvault.cmd` in the install root, next to the exe).
 */
export function serviceInstallOffer(
  platform: NodeJS.Platform,
  execPath: string,
): { available: boolean; cli: string | null } {
  if (platform !== 'win32') return { available: false, cli: null };
  return { available: true, cli: path.win32.join(path.win32.dirname(execPath), 'syncvault.cmd') };
}
