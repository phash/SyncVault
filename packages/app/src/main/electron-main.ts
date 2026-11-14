// Review 2026-11-12 #19: before any other import — libuv sizes its pool once.
import './threadpool-size.js';
import { app, BrowserWindow, dialog, nativeImage, Notification, shell } from 'electron';
import path from 'node:path';
import { appendFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { Repositories } from '@syncvault/service';
import type { SyncEngineService } from '@syncvault/service';
import { ServiceManager } from './service-manager.js';
import { TrayManager, revealWindow } from './tray-manager.js';
import {
  registerIpcHandlers,
  forwardMaximizedState,
  removeIpcHandlers,
  ALLOWED_EXTERNAL_SCHEMES,
} from './ipc-handlers.js';
import { isUpdateInstallInProgress } from './update-state.js';
import {
  createStartupBreadcrumbs,
  createStartupTimer,
  watchMainThreadStalls,
} from './startup-timing.js';
import type { StartupBreadcrumbs } from './startup-timing.js';
import { setupDeepLinks, setPendingDeepLink, toDeepLinkPayload } from './deep-links.js';
import type { DeepLinkPayload } from './deep-links.js';
import { createRunFailureNotifier } from './run-failure-notifier.js';
import { takePreUpdateSnapshot as takePreUpdateSnapshotVia } from './pre-update-snapshot.js';
import { startEmbedded } from './embedded-start.js';
import { startFailureKeyFor, startupResultFor } from './startup-adoption.js';
import { reportServiceStartFailure } from './service-start-failure.js';
import { offerDatabaseRecovery, startFailureFromError, type StartResult } from './db-recovery.js';
import { createUnreachableGrace, trayStatusFor } from './tray-status.js';
import type { TrayStatus } from './tray-manager.js';
import {
  createQuitContinuation,
  decideSecondInstance,
  secondInstanceRelaunchArgs,
} from './second-instance.js';
import {
  clearEmbeddedAuthToken,
  getServiceLinkState,
  onServiceLinkStateChange,
  onUnreachableJobFoldersChange,
  setEmbeddedAuthToken,
  setServiceLinkState,
  setUnreachableJobFolders,
} from './auth-state.js';
import { connectToRunningService } from './service-pairing.js';
import type { ServiceLink } from './service-pairing.js';
import { createLinkSupervisor } from './service-link-supervisor.js';
import {
  createPairingDeps,
  currentServiceToken,
  findUnreachableAfterConnect,
  isServiceRegistered,
} from './service-pairing-deps.js';
import { markServiceIdentityUnverified, setPairedClient } from './service-identity.js';
import { setServiceReadyPromise, setStartupPhaseProvider } from './service-state.js';
import { mainLocaleFor, mt, setMainLocaleProvider } from './main-i18n.js';
import type { MainLocale } from './main-i18n.js';
import { isTrustedRendererUrl, rendererTrustFor } from './renderer-trust.js';
import { resolveRunMode } from './run-mode.js';
import { DEV_CSP, PROD_CSP } from '../shared/csp.js';
import { installPermissionLockdown } from './session-permissions.js';
import {
  createRendererRecovery,
  recoveryChoiceFor,
  recoveryDialogFor,
} from './renderer-recovery.js';
import {
  JobsRunningError,
  attachSessionEndHandlers,
  createShutdownDrain,
  waitForIdle,
} from './shutdown-drain.js';
import { runConfigRestore } from './restore-config.js';
import type { ConfigRestoreOutcome } from './restore-config.js';
import { lazyLogger, lineLogger, restoreLogger } from './lazy-logger.js';
import type { StructuredLogger } from '@syncvault/core';
import { confirmWhileJobsRunning } from './confirm-running.js';
import { migrateLegacyLoginItem, readStartupPrefs, shouldStartHidden } from './startup-mode.js';
import type { RunningConfirmKind } from './confirm-running.js';
import {
  SERVICE_BASE_URL as SERVICE_BASE,
  SERVICE_CLIENT_HOST,
  SERVICE_CLIENT_PORT,
} from '../shared/service-endpoint.js';

type EmbeddedFastify = FastifyInstance & {
  repos: Repositories;
  syncEngine: SyncEngineService;
};

let mainWindow: BrowserWindow | null = null;
let isQuitting = false;
let embeddedServer: EmbeddedFastify | null = null;

const serviceManager = new ServiceManager(SERVICE_BASE, () => currentServiceToken(SERVICE_BASE));
serviceManager.setDisconnectListener(markServiceIdentityUnverified);
// APP-30: tray "Quit" asks first while syncs run, then goes through
// app.quit() (→ before-quit drain) instead of destroying the window.
const trayManager = new TrayManager({
  onQuit: (): void => void requestQuit(),
  // Review 2026-11-12 #128: the red status line opens the failed runs.
  onShowProblems: (): void =>
    dispatchNavigation({ action: 'logs', params: { status: 'problems' } }),
});

// Review 2026-11-12 #43: developer flags count only in an unpackaged app.
const runMode = resolveRunMode({ isPackaged: app.isPackaged, env: process.env });
// Review 2026-11-12 #41: Windows shows toasts reliably only for an app with
// its AppUserModelID — the same value the installer's shortcut carries.
if (process.platform === 'win32') app.setAppUserModelId('com.syncvault.app');
const isDevMode = runMode.dev;
// SEC-16: the one document allowed to be shown in the window and to invoke
// the IPC bridge (prod: this exact index.html; dev: the Vite origin).
const RENDERER_INDEX_PATH = path.join(__dirname, '../renderer/index.html');
const rendererTrust = rendererTrustFor(isDevMode, RENDERER_INDEX_PATH);

// APP-29: main-process strings follow the persisted UI language, falling back
// to the OS locale (e.g. while the service — and its settings DB — is down).
// Review 2026-11-12 #54: without an embedded server (service mode) that is
// the language THIS user chose, kept in startup-prefs (read once, then
// updated by app:setUiLanguage).
let userUiLanguage: MainLocale | null | undefined;
function currentUserUiLanguage(): MainLocale | null {
  if (userUiLanguage === undefined) {
    userUiLanguage = readStartupPrefs(startupPrefsFile()).language ?? null;
  }
  return userUiLanguage;
}
setMainLocaleProvider(() => {
  let setting: string | null | undefined = null;
  try {
    setting = embeddedServer?.repos.settings.get('language');
  } catch {
    /* DB closed (restore / shutdown) → the user's choice, then the OS locale */
  }
  return mainLocaleFor(setting, currentUserUiLanguage(), app.getLocale());
});

/** Syncs + Sicherungen currently running (engine first, WS view in dev). */
function runningJobCount(): number {
  if (embeddedServer) {
    try {
      return embeddedServer.syncEngine.getRunningIds().length;
    } catch {
      /* engine stopped */
    }
  }
  return serviceManager.getActiveRunCount();
}

function confirmRunning(kind: RunningConfirmKind): Promise<boolean> {
  return confirmWhileJobsRunning(
    kind,
    runningJobCount(),
    (options) =>
      mainWindow && !mainWindow.isDestroyed()
        ? dialog.showMessageBox(mainWindow, options)
        : dialog.showMessageBox(options),
    // F6: in service mode a quit stops no sync — no false warning.
    getServiceLinkState(),
  );
}

/** APP-30: user-initiated quit (tray). */
async function requestQuit(): Promise<void> {
  if (await confirmRunning('quit')) app.quit();
}

// Set on the first before-quit pass (or by a Windows session end) so the
// re-triggered app.quit() after the drain falls straight through.
let isAsyncQuitInProgress = false;
let isSessionEnding = false;

// What happens once the drain is done: quit — and start again first when the
// user launched SyncVault while this instance was quitting. `app.relaunch()`
// only schedules the start; it runs after this process has really exited and
// released the single-instance lock.
const quitContinuation = createQuitContinuation({
  relaunch: (args) => {
    app.relaunch({ args });
  },
  quit: () => app.quit(),
  isUpdateInstall: isUpdateInstallInProgress,
  isSessionEnd: () => isSessionEnding,
});

// APP-4: one idempotent drain shared by before-quit and the Windows
// session-end handlers (see shutdown-drain.ts for the exact sequence).
/**
 * Review 2026-11-12 #192: a config snapshot before an update, labelled with
 * the RUNNING version and the target. `at` is when the last one finished.
 */
let preUpdateSnapshotAt = 0;
const PRE_UPDATE_SNAPSHOT_FRESH_MS = 60_000;

async function takePreUpdateSnapshot(targetVersion: string | undefined): Promise<void> {
  const server = embeddedServer;
  // Review 2026-11-12 #150: in service mode the service takes it; a snapshot
  // that cannot be made throws (→ update:backup-failed), never returns quietly.
  await takePreUpdateSnapshotVia(
    {
      embedded:
        server === null
          ? null
          : async (target): Promise<void> => {
              // Review 2026-11-12 #122: without credentials, like a manual
              // snapshot, and only pre-update snapshots are pruned (newest 3).
              const { createPreUpdateBackup } = await import('@syncvault/service');
              await createPreUpdateBackup({
                db: server.db,
                dataDir: app.getPath('userData'),
                destDir: path.join(app.getPath('userData'), 'backups'),
                appVersion: app.getVersion(),
                ...(target === undefined ? {} : { targetVersion: target }),
                logger: updaterLogger,
              });
            },
      serviceToken: () => currentServiceToken(SERVICE_BASE),
      baseUrl: SERVICE_BASE,
    },
    targetVersion,
  );
  preUpdateSnapshotAt = Date.now();
}

/**
 * The quit of an update install: wait for the snapshot the download started
 * (a quit right after the download closed the DB under it), then take a
 * fresh one unless that one just finished — the download may be days old.
 */
async function snapshotBeforeUpdateInstall(): Promise<void> {
  if (!isUpdateInstallInProgress()) return;
  const updater = await import('./auto-updater.js');
  await updater.awaitPreUpdateBackup();
  if (Date.now() - preUpdateSnapshotAt < PRE_UPDATE_SNAPSHOT_FRESH_MS) return;
  const status = updater.getUpdateStatus();
  try {
    await takePreUpdateSnapshot(status.kind === 'ready' ? status.version : undefined);
  } catch (err) {
    // A failed backup never blocks the update (existing policy) — but logged.
    logServiceError('Pre-update backup at install failed', err);
  }
}

const runShutdownDrain = createShutdownDrain({
  beforeClose: snapshotBeforeUpdateInstall,
  teardown: () => {
    // Review 2026-11-12 #113 (like #41): from the moment the quit is decided
    // no master token goes out. The drain below frees port 7432 while the
    // renderer still lives; whatever binds the port next must not receive
    // it. Nothing in the drain needs the token (in-process server + DB).
    clearEmbeddedAuthToken();
    // Tray + preload connection are sync — kill them immediately so the
    // user sees the window disappear even while we drain below.
    linkSupervisor.stop();
    try {
      serviceManager.disconnect();
    } catch {
      /* best-effort */
    }
    trayManager.destroy();
  },
  getServer: () => embeddedServer,
});

/**
 * Review 2026-11-12 #41: notifications still on screen. Windows drops the
 * click handler of a Notification that was garbage-collected.
 */
const shownNotifications = new Set<Notification>();
const notifyRunFailed = createRunFailureNotifier({
  isSupported: () => Notification.isSupported(),
  show: (options, onClick) => {
    const notification = new Notification(options);
    shownNotifications.add(notification);
    const forget = (): void => {
      shownNotifications.delete(notification);
    };
    notification.on('click', () => {
      forget();
      onClick();
    });
    notification.on('close', forget);
    notification.show();
  },
  onClick: () => dispatchNavigation({ action: 'logs', params: { status: 'problems' } }),
});

/** APP-22: how long a config restore waits for running syncs to finish. */
const RESTORE_IDLE_DEADLINE_MS = 30_000;

function logServiceError(message: string, err: unknown): void {
  const logPath = path.join(app.getPath('userData'), 'service-error.log');
  const timestamp = new Date().toISOString();
  const errorStr = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
  try {
    appendFileSync(logPath, `[${timestamp}] ${message}: ${errorStr}\n`);
  } catch {
    // Logging itself failed — nothing we can do
  }
}

/** The embedded server's file logger (app-*.log), once it exists. */
let fileLogger: StructuredLogger | null = null;
/** Review 2026-11-12 #19: what the auto-updater logs through, always current. */
const updaterLogger = lazyLogger(
  () => fileLogger ?? lineLogger((message, detail) => logServiceError(message, detail)),
);

/**
 * Review 2026-11-12 #73: true once an embedded server started in this
 * process. System-start jobs and Sicherungen run at that first start only —
 * not again when a config restore (or its rollback) restarts the engine. A
 * first start that failed (#99 recovery) leaves it false, so the recovered
 * start still fires them.
 */
let systemStartFired = false;

async function startEmbeddedService(): Promise<StartResult> {
  if (runMode.dev) return { success: true };
  // Playwright e2e mode: tests use a renderer-side fetch mock. Skipping the
  // real Fastify server avoids port conflicts AND prevents teardown hangs
  // caused by the service's long-lived scheduler + file-watcher event loops.
  if (runMode.e2e) return { success: true };
  // One line per phase, written synchronously BEFORE the phase runs: a start
  // that hangs or is killed still says where (userData/startup.log), and
  // `service:startupPhase` can name the phase while the renderer waits.
  const crumbs = createStartupBreadcrumbs({
    file: path.join(app.getPath('userData'), 'startup.log'),
  });
  setStartupPhaseProvider(crumbs.current);
  try {
    return await startEmbeddedServiceWith(crumbs);
  } finally {
    // Review 2026-11-12 #125: the file stays open for the start only.
    crumbs.end();
  }
}

async function startEmbeddedServiceWith(crumbs: StartupBreadcrumbs): Promise<StartResult> {
  const timer = createStartupTimer();
  // M14 (service-mode review): with the Windows Service installed the app
  // never starts its own server — not even while the service is down or
  // still starting. Winning the port would mean running the user's own
  // per-user database while the service, the real one, fails to bind.
  crumbs.begin('serviceCheck');
  let serviceRegistered: boolean;
  try {
    serviceRegistered = await isServiceRegistered();
    crumbs.ok('serviceCheck');
  } catch (err) {
    // sc.exe did not answer. "Unknown" must never read as "not registered"
    // (M14) — so no server of our own, and a start error that says why.
    crumbs.fail('serviceCheck', 'timeout');
    logServiceError('Could not find out whether the Windows Service is registered', err);
    return { success: false, error: mt('serviceError.serviceCheckTimeout') };
  }
  if (serviceRegistered) return adoptRunningService(true, crumbs);
  timer.mark('serviceCheck');
  // Watch from here: the module import below is the first suspect. Stalls are
  // held until the file logger exists (createServer initialises it).
  const earlyStalls: Array<{ blockedMs: number; atMs: number }> = [];
  let logStall: (stall: { blockedMs: number; atMs: number }) => void = (stall) => {
    earlyStalls.push(stall);
  };
  const stopStallWatch = watchMainThreadStalls({ onStall: (stall) => logStall(stall) });
  try {
    crumbs.begin('import');
    const { createServer, getFileLogger } = await import('@syncvault/service');
    crumbs.ok('import');
    timer.mark('import');
    const dbPath = path.join(app.getPath('userData'), 'syncvault.db');
    const logDir = path.join(app.getPath('userData'), 'logs');
    // STABILITY-H3 / ENGINE-B2 (v0.2.3): pass undoDir so the sync engine
    // actually writes undo backups AND populates the UndoRepository.
    // Before v0.2.3 the executor was instantiated without undoDir so
    // `backupIfExists` never ran at all — overwrites were unconditional.
    const undoDir = path.join(app.getPath('userData'), 'undo-trash');
    // `embeddedServer` is assigned only when the server really is up: a
    // server whose listen failed is closed again inside startEmbedded, so the
    // quit drain, the quit confirmation and the pre-update backup never see a
    // half-started one (open DB, engine never started).
    embeddedServer = await startEmbedded<EmbeddedFastify>({
      createServer: async () => {
        const server = await createServer({
          dbPath,
          logger: false,
          logDir,
          undoDir,
          enableDocs: false,
          appVersion: app.getVersion(),
        });
        // The file logger exists from here on — also for a start that fails
        // or hangs in a later phase.
        const startLogger = getFileLogger();
        fileLogger = startLogger;
        logStall = ({ blockedMs, atMs }): void => {
          startLogger.warn('Main process was blocked', { blockedMs, msSinceStartupBegan: atMs });
        };
        for (const stall of earlyStalls.splice(0)) logStall(stall);
        if (crumbs.previousUnfinished !== null) {
          startLogger.warn('Previous start did not finish', { phase: crumbs.previousUnfinished });
        }
        return server;
      },
      listen: { port: SERVICE_CLIENT_PORT, host: SERVICE_CLIENT_HOST },
      onToken: setEmbeddedAuthToken,
      fireSystemStart: !systemStartFired,
      trace: {
        begin: crumbs.begin,
        ok: (phase): void => {
          crumbs.ok(phase);
          timer.mark(phase);
        },
        fail: crumbs.fail,
      },
    });
    systemStartFired = true;
    // Field diagnostics: how long each phase took and whether the main
    // process — which also serves every IPC call of the UI — froze afterwards.
    getFileLogger().info('Embedded service started', timer.summary());
    return { success: true };
  } catch (err) {
    stopStallWatch();
    // Review 2026-11-12 #41: no server of ours runs — no token of ours goes out.
    clearEmbeddedAuthToken();
    const openPhase = crumbs.current();
    if (openPhase !== null) crumbs.fail(openPhase, 'error');
    // Check if port is already in use — another service instance may be running
    const isAddrInUse =
      err instanceof Error &&
      ('code' in err
        ? (err as NodeJS.ErrnoException).code === 'EADDRINUSE'
        : err.message.includes('EADDRINUSE'));

    if (isAddrInUse) return adoptRunningService(false, crumbs);

    logServiceError('Failed to start embedded service', err);
    // A failed start keeps its timings too.
    logServiceError(
      'Startup timings of the failed start',
      JSON.stringify({ phases: timer.summary(), stalls: earlyStalls }),
    );
    console.error('Failed to start embedded service:', err);
    // #99 / #194: a damaged or too-new database gets a text that names the
    // cause and the next step, and a code the recovery offer reacts to.
    return startFailureFromError(err, mt);
  }
}

async function connectLink(): Promise<ServiceLink> {
  return connectToRunningService(SERVICE_BASE, await createPairingDeps());
}

/**
 * Make `link` the app's link. The paired client is set BEFORE the state, so
 * a renderer that reacts to `service:link-changed` → 'paired' already gets
 * the token.
 */
function applyLink(link: ServiceLink): void {
  if (link.state === 'paired') {
    setPairedClient({ clientId: link.clientId, token: link.token });
    // SEC-6: background — the renderer lists what the service cannot reach.
    void findUnreachableAfterConnect(SERVICE_BASE)
      .then(setUnreachableJobFolders)
      .catch(() => undefined);
  }
  setServiceLinkState(link.state);
}

// H-2: an app started before the service (autostart at logon) or before an
// administrator paired it keeps trying instead of staying unusable until
// the next start.
const linkSupervisor = createLinkSupervisor({
  connect: connectLink,
  apply: applyLink,
  currentState: getServiceLinkState,
});

// H-2 / F4 / F8: every later change reaches the renderer, which asked once.
onServiceLinkStateChange((state) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('service:link-changed', state);
  }
});
onUnreachableJobFoldersChange((folders) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('service:unreachable-folders-changed', folders);
  }
});

/**
 * SVC-6 / SEC-10: use the Windows Service in our place — only with this
 * user's own client token, and only after it proved its identity, never
 * "whatever answers /health".
 *
 * `serviceRegistered` tells the two ways here apart (see startup-adoption.ts):
 * a registered service that does not answer is worth waiting for; with no
 * service registered, a port holder that does not answer is a foreign
 * program, and nothing will ever come up there.
 */
async function adoptRunningService(
  serviceRegistered: boolean,
  crumbs: StartupBreadcrumbs,
): Promise<StartResult> {
  crumbs.begin('adopt');
  let link: ServiceLink;
  try {
    link = await connectLink();
    crumbs.ok('adopt');
  } catch (err) {
    crumbs.fail('adopt', 'error');
    logServiceError('Could not ask the listener on port 7432', err);
    link = { state: 'unreachable' };
  }
  const outcome = startupResultFor(link.state, serviceRegistered);
  if (outcome === 'port-in-use') {
    // Only a listener that really answered as "not ours" becomes the link. A
    // silent port holder leaves it alone: the renderer must not show the
    // Windows-Service wording next to the start error.
    if (link.state === 'foreign') applyLink(link);
    const message = 'Port 7432 is used by another program or another SyncVault instance';
    logServiceError('Failed to start embedded service', new Error(`${message} (${link.state})`));
    // F11: localized — this text reaches the error box and the renderer.
    return { success: false, error: mt(startFailureKeyFor(link)) };
  }
  applyLink(link);
  // needs-pairing / unreachable: started, the renderer says what is missing,
  // and the supervisor keeps trying (H-2).
  if (outcome === 'wait-for-service') linkSupervisor.watch();
  return { success: true };
}

// ---------------------------------------------------------------------------
// Tray status: sync activity AND the state of the backend. After a start in
// the tray nobody sees the window — the icon must not read "Bereit" while no
// engine runs (start failed, service down, not paired).
// ---------------------------------------------------------------------------
let lastActivity: TrayStatus = 'idle';
let serviceStartFailed = false;
// A short "unreachable" at logon is normal; say so only when it lasts.
const unreachableGrace = createUnreachableGrace(() => refreshTray());

function refreshTray(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const { status, detailKey } = trayStatusFor({
    linkState: getServiceLinkState(),
    activity: lastActivity,
    startFailed: serviceStartFailed,
    unreachableForMs: unreachableGrace.unreachableForMs(),
  });
  // #165: the red tray names the job that failed, unless a backend problem
  // (detailKey) is what it reports.
  // #127: a paused tray names the paused job the same way.
  const owners =
    detailKey !== null
      ? null
      : status === 'error'
        ? serviceManager.failedSummary()
        : status === 'paused'
          ? serviceManager.pausedSummary()
          : null;
  trayManager.updateStatus(status, mainWindow, detailKey, owners);
}

onServiceLinkStateChange((state) => {
  unreachableGrace.onLinkState(state);
  refreshTray();
});

/**
 * Every service start — the first one and the one after a config restore —
 * ends here: tray, and the pushed `service:ready` for a renderer that is
 * already up (one that mounts later asks `service:waitReady`).
 */
function onServiceStartSettled(result: StartResult): void {
  serviceStartFailed = !result.success;
  // Review 2026-11-12 #93: the main-process socket may sit in a token
  // backoff of several seconds; the tray and the failed-run seed need it now.
  if (result.success) serviceManager.reconnectNow();
  refreshTray();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('service:ready', result);
  }
}

/**
 * Starts the embedded service and caches the promise in service-state.ts so
 * the `service:waitReady` IPC handler can await it. Calling this multiple
 * times is safe — the promise is only created once.
 */
function startEmbeddedServiceAsync(): Promise<StartResult> {
  const p = startEmbeddedService();
  setServiceReadyPromise(p);
  void p.then(onServiceStartSettled, () => onServiceStartSettled({ success: false }));
  return p;
}

/**
 * Config restore in embedded mode: from Settings (IPC) and from the offer
 * after a start that failed on a damaged database (#99).
 */
async function restoreConfigFrom(source: string): Promise<ConfigRestoreOutcome> {
  const { ConfigBackupService } = await import('@syncvault/core');
  const dbPath = path.join(app.getPath('userData'), 'syncvault.db');
  // APP-22: never swap the DB under a running sync. Wait (bounded) for
  // the engine to go idle; still busy → refuse with a stable code and
  // leave the service untouched.
  if (embeddedServer) {
    const server = embeddedServer;
    const idle = await waitForIdle(
      () => server.syncEngine.getRunningIds(),
      RESTORE_IDLE_DEADLINE_MS,
    );
    if (!idle) throw new JobsRunningError(server.syncEngine.getRunningIds().length);
  }
  // Release the live DB handle before swapping the file.
  const releaseServer = async (): Promise<void> => {
    // Review 2026-11-12 #41: while the port is free, nothing may send the
    // master token to whatever binds it next.
    clearEmbeddedAuthToken();
    if (!embeddedServer) return;
    try {
      embeddedServer.syncEngine.stop();
    } catch {
      /* best-effort */
    }
    try {
      await embeddedServer.close();
    } catch {
      /* best-effort */
    }
    embeddedServer = null;
  };
  // No WebSocket reconnect while the server is down (#41); connected
  // again once the restore settled, with the new server's token.
  serviceManager.disconnect();
  await releaseServer();
  // Review 2026-11-12 #76: on disk, not on a console nobody sees — the path
  // of a moved-aside database must survive a failed rollback.
  const logger = restoreLogger(
    () => fileLogger,
    (message, detail) => logServiceError(message, detail),
  );
  // Review 2026-11-12 #73: the service is brought back up in every case —
  // on a failed restore with the rolled-back data — and a start that
  // fails on the restored database puts the previous one back.
  //
  // Use the boot wrapper, not bare startEmbeddedService(): it also calls
  // setServiceReadyPromise() so a post-restore service:waitReady (Task
  // 14's reload) awaits the NEW startup, not a stale promise.
  try {
    return await runConfigRestore({
      restore: () => ConfigBackupService.restoreBackup({ source, dbPath, logger }),
      undoRestore: (preRestoreBackup) =>
        ConfigBackupService.undoRestore({ dbPath, preRestoreBackup, logger }),
      startServer: () => startEmbeddedServiceAsync(),
      stopServer: releaseServer,
      logError: logServiceError,
    });
  } finally {
    serviceManager.connectWebSocket();
  }
}

function startupPrefsFile(): string {
  return path.join(app.getPath('userData'), 'startup-prefs.json');
}

function createWindow(startHidden = false): void {
  mainWindow = new BrowserWindow({
    // Start in tray: a login launch stays in the tray; the tray or a second
    // start shows the window.
    show: !startHidden,
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    frame: false, // custom titlebar
    backgroundColor: '#151921', // Prevent white flash while renderer loads
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // SEC-16: the preload only requires 'electron' (contextBridge +
      // ipcRenderer), which is exactly what a sandboxed preload may load.
      sandbox: true,
    },
    icon: nativeImage.createFromPath(path.join(__dirname, '../assets/icon.png')),
  });

  // CSP.
  //
  // Review 2026-11-12 #42: the packaged renderer is a file:// document, and
  // Electron adds no response header to it — its policy is the <meta> in the
  // BUILT index.html, which the Vite build sets to PROD_CSP (shared/csp.ts,
  // prodCspPlugin). This header is the second layer for http loads, i.e. the
  // dev server, whose HMR client needs DEV_CSP: Vite creates <style>
  // elements at runtime (style-src 'unsafe-inline') and evaluates modules.
  //
  // H-1: connect-src names 127.0.0.1:7432 — the address the service binds —
  // never `localhost`, which Windows resolves to ::1 first, a port any local
  // process can take. Kept equal to shared/service-endpoint.ts by its spec.
  const csp = isDevMode ? DEV_CSP : PROD_CSP;
  // Review 2026-11-12 #148: no camera, microphone, location, notifications,
  // devices or external protocols for the renderer — dev and prod alike.
  installPermissionLockdown(mainWindow.webContents.session);
  mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [csp],
      },
    });
  });

  // SEC (v0.4.2 audit): lock down window creation and navigation.
  //
  // Without these, a `target="_blank"` link (the About page has a few) or any
  // future content injection could spawn a child BrowserWindow that INHERITS
  // this window's webPreferences — including the preload bridge `window.syncvault`
  // and the embedded-service auth token it can fetch — and point it at a remote
  // origin. We therefore NEVER create an in-app window: external links are
  // handed to the user's real browser through the same scheme allowlist the
  // shell:openExternal IPC uses, and everything else is denied. `will-navigate`
  // pins the top frame to its own origin (dev: Vite; prod: file://) so the app
  // can't be navigated off its trusted document while keeping the preload.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      if (ALLOWED_EXTERNAL_SCHEMES.has(new URL(url).protocol)) {
        void shell.openExternal(url);
      }
    } catch {
      /* invalid URL — fall through to deny */
    }
    return { action: 'deny' };
  });

  // SEC-16: pinned to the exact renderer document. `startsWith('file://')`
  // also admitted every other local file and UNC shares (file://host/…).
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isTrustedRendererUrl(url, rendererTrust)) event.preventDefault();
  });

  // Load renderer (in dev: localhost, in prod: file://). Also the way back
  // after a failed load or a dead renderer process (renderer-recovery.ts).
  const win = mainWindow;
  const loadRenderer = (): void => {
    if (win.isDestroyed()) return;
    const loading = isDevMode
      ? win.loadURL('http://localhost:5173')
      : win.loadFile(RENDERER_INDEX_PATH);
    loading.catch((err: unknown) => {
      // A load replaced by a newer one is not a failure.
      const aborted =
        typeof err === 'object' && err !== null && 'code' in err && err.code === 'ERR_ABORTED';
      if (!aborted) logServiceError('Renderer load rejected', err);
    });
  };

  // The window has no frame: without a living renderer it has no controls
  // at all. Notice a renderer that crashed, hangs or did not load, log it,
  // load it again (bounded) and only then ask the user.
  const recovery = createRendererRecovery({
    log: logServiceError,
    reload: loadRenderer,
    killRenderer: () => {
      if (!win.isDestroyed()) win.webContents.forcefullyCrashRenderer();
    },
    isQuitting: () => isQuitting,
    isWindowVisible: () => !win.isDestroyed() && win.isVisible(),
    ask: async (kind, signal) => {
      if (win.isDestroyed()) return 'wait';
      const logPath = path.join(app.getPath('userData'), 'service-error.log');
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        title: 'SyncVault',
        noLink: true,
        signal,
        ...recoveryDialogFor(kind, logPath),
      });
      return recoveryChoiceFor(kind, response);
    },
    // The normal way out: confirmation while jobs run, then the drain.
    quit: () => void requestQuit(),
    now: Date.now,
  });
  win.webContents.on('render-process-gone', (_event, details) => recovery.onGone(details));
  win.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) =>
    recovery.onLoadFailed(code, description, url, isMainFrame),
  );
  win.webContents.on('preload-error', (_event, preloadPath, error) =>
    recovery.onPreloadError(preloadPath, error),
  );
  win.on('unresponsive', recovery.onUnresponsive);
  win.on('responsive', recovery.onResponsive);
  win.on('show', recovery.onShow);

  loadRenderer();

  // Wire up IPC handlers
  registerIpcHandlers(mainWindow, serviceManager, {
    startupPrefsFile: startupPrefsFile(),
    onUiLanguage: (language) => {
      userUiLanguage = language;
    },
    // The folder GET /api/backup lists in embedded mode (<dataDir>/backups).
    backupsRoot: path.join(app.getPath('userData'), 'backups'),
    trust: rendererTrust,
    runMode,
    confirmInstall: () => confirmRunning('install'),
    restoreConfig: restoreConfigFrom,
  });

  // Connect service manager to window for WebSocket notifications
  serviceManager.setMainWindow(mainWindow);
  // FUNC-S-58/59: give the ServiceManager WS a real consumer — drive the tray
  // icon + status line from sync activity instead of dead-ending the events.
  // The activity never overwrites a backend problem with "idle" (refreshTray).
  serviceManager.setActivityListener((status) => {
    lastActivity = status;
    refreshTray();
  });
  // Review 2026-11-12 #41 (owner decision R3 #41): a failed or warned run
  // raises one desktop notification per job until it succeeds again. Not
  // in e2e runs, where jobs fail on purpose.
  if (!runMode.e2e) serviceManager.setRunFailedListener(notifyRunFailed);
  serviceManager.connectWebSocket();

  // Tray icon
  trayManager.create(mainWindow);
  // The service start may have settled (or the link changed) before the
  // window and the tray existed.
  refreshTray();

  // Auto-update (production only, and not during e2e tests where the 30s
  // startup timer would keep the event loop alive past teardown).
  // Review 2026-11-12 #19: the updater keeps its logger for the whole
  // process, so it gets one that forwards to the file logger once the
  // embedded server created it (service mode: service-error.log). The
  // `getFileLogger()` handed over here before was a silent logger.
  // #123: electron-updater is loaded here, after the window exists — never
  // at module load, where a second instance paid for it before quitting.
  if (!runMode.dev && !runMode.e2e) {
    const win = mainWindow;
    void import('./auto-updater.js').then(({ setupAutoUpdater }) => {
      if (win.isDestroyed()) return;
      setupAutoUpdater(win, updaterLogger, (version: string) => takePreUpdateSnapshot(version));
    });
  }

  // APP-4: Windows shutdown / restart / log-off never emits before-quit.
  // Run the same drain from the session-end events.
  attachSessionEndHandlers(mainWindow, {
    drain: runShutdownDrain,
    onStart: () => {
      isQuitting = true;
      isSessionEnding = true; // Windows is shutting down: never relaunch
      isAsyncQuitInProgress = true; // before-quit must fall straight through
    },
    onDrained: () => app.quit(),
  });

  forwardMaximizedState(mainWindow);

  // Minimize → hide to tray instead of minimizing to taskbar
  mainWindow.on('minimize', () => {
    mainWindow?.hide();
  });

  // Close button → hide to tray; only truly close when isQuitting
  mainWindow.on('close', (event: { preventDefault: () => void }) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    removeIpcHandlers();
    mainWindow = null;
  });
}

/**
 * FUNC-S-57: route a `syncvault://` URL into the renderer.
 *
 * `setupDeepLinks()` registers the protocol with the OS and
 * `handleDeepLink()` parses the URL, but until now nothing dispatched the
 * parsed result, so a deep link only focused the window. We now scan for a
 * `syncvault://` entry, parse it, and forward `{action, params}` to the
 * renderer over the whitelisted `deep-link:navigate` IPC channel. The
 * renderer maps the action to a page navigation.
 */
function findDeepLinkArg(argv: readonly string[]): string | undefined {
  return argv.find((a) => a.startsWith('syncvault://'));
}

function dispatchDeepLink(url: string): void {
  const payload = toDeepLinkPayload(url);
  if (!payload) return;
  dispatchNavigation(payload);
}

/** Open a page in the renderer, the way a deep link does. */
function dispatchNavigation(payload: DeepLinkPayload): void {
  // Kept until the renderer fetches it (`deep-link:consumePending`): a push
  // alone is lost when no listener is attached yet — on a cold start React
  // attaches its listener after `did-finish-load`, and on macOS `open-url`
  // can fire before a window exists.
  setPendingDeepLink(payload);
  if (mainWindow && !mainWindow.isDestroyed()) {
    revealWindow(mainWindow);
    mainWindow.webContents.send('deep-link:navigate', payload);
  }
}

// macOS delivers deep links via the `open-url` event rather than argv.
app.on('open-url', (event, url) => {
  event.preventDefault();
  dispatchDeepLink(url);
});

// Single instance lock
const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  // Deep links — before app.whenReady(), and only in the instance that holds
  // the lock: a second launch quits at once (review 2026-11-12 #126).
  setupDeepLinks();

  app.on('second-instance', (_event, argv) => {
    // This instance is on its way out and still holds the lock while it
    // drains: its window is about to close, so revealing it would leave the
    // user with no SyncVault at all. Start again once the quit is through.
    if (decideSecondInstance({ isQuitting }) === 'relaunch-after-quit') {
      quitContinuation.requestRelaunch(secondInstanceRelaunchArgs(process.argv, argv));
      logServiceError('Second launch while quitting', 'the app starts again after the quit');
      return;
    }
    if (mainWindow) revealWindow(mainWindow);
    // FUNC-S-57: Windows delivers the deep-link URL as an argv entry to the
    // already-running first instance. Parse it and route to the renderer.
    const deepLink = findDeepLinkArg(argv);
    if (deepLink) dispatchDeepLink(deepLink);
  });

  void app.whenReady().then(() => {
    // Review 2026-11-12 #125: the window first, then the service start in the
    // same tick (not awaited) — its synchronous first steps (startup.log,
    // sc.exe) no longer delay the window or the tray icon. The ready promise
    // is set before the event loop turns, so no IPC handler can miss it. The
    // splash screen stays until the renderer's bootstrap() awaits readiness.
    createWindow(shouldStartHidden(process.argv, readStartupPrefs(startupPrefsFile())));

    // Start the service — not awaited, so the window stays responsive.
    void startEmbeddedServiceAsync()
      .then(async (result) => {
        // #99: a damaged database with a snapshot beside it gets the offer to
        // restore that snapshot instead of the plain error box.
        const recovery = await offerDatabaseRecovery(result, {
          getWindow: () => mainWindow,
          revealWindow,
          showMessageBox: (parent, options) =>
            parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options),
          translate: mt,
          logPath: path.join(app.getPath('userData'), 'service-error.log'),
          logError: logServiceError,
          findSnapshot: async () => {
            const { ConfigBackupService } = await import('@syncvault/core');
            return ConfigBackupService.newestRestorableBackup(
              path.join(app.getPath('userData'), 'backups'),
            );
          },
          formatDate: (iso) => new Date(iso).toLocaleString(app.getLocale()),
          restore: restoreConfigFrom,
          onRestored: () => {
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
          },
        });
        if (recovery !== 'not-applicable') return;
        // APP-29: localized. Not awaited and not blocking: the main process
        // keeps answering IPC (service:waitReady → the renderer's own failure
        // screen) while the box is open, and a window hidden in the tray is
        // brought up first.
        reportServiceStartFailure(result, {
          getWindow: () => mainWindow,
          revealWindow,
          showMessageBox: (parent, options) =>
            parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options),
          translate: mt,
          logPath: path.join(app.getPath('userData'), 'service-error.log'),
          logError: logServiceError,
        });
      })
      .catch((err) => {
        // Defensive: startEmbeddedService() already wraps everything in
        // try/catch. Swallowing an unhandled rejection in the main process is
        // bad, so persist the error to the service-error.log for diagnostics.
        logServiceError('Unhandled error in service startup chain', err);
      });

    // A login item registered before "start in tray" carries no marker.
    try {
      migrateLegacyLoginItem(app, process.platform);
    } catch (err) {
      logServiceError('Could not update the login item', err);
    }

    // FUNC-S-57: cold start — a deep link that launched the app arrives in
    // process.argv. It is stored for the renderer to fetch once its listener
    // exists; `did-finish-load` does NOT mean that React has attached it.
    const coldStartLink = findDeepLinkArg(process.argv);
    if (coldStartLink) dispatchDeepLink(coldStartLink);

    app.on('activate', () => {
      // macOS: re-create window when dock icon is clicked
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });
}

app.on('window-all-closed', () => {
  // On macOS, keep app running until Cmd+Q
  if (process.platform !== 'darwin') {
    linkSupervisor.stop();
    serviceManager.disconnect();
    trayManager.destroy();
    app.quit();
  }
});

// STABILITY-H2 (v0.2.3): awaited before-quit.
//
// Before v0.2.3 this handler was synchronous and never awaited anything.
// `syncEngine.stop()` is sync and returns void, but the follow-up
// `embeddedServer.close()` returns a Promise which was fired-and-forgotten
// with `void`. That meant Fastify's async close (which flushes route
// handlers, drains pending WS messages, closes the HTTP server cleanly)
// never actually completed before Electron's process exit — any in-flight
// response was truncated mid-write.
//
// Combined with the STABILITY-H1 fix (AbortSignal in executor) the quit
// now has a predictable shape (implemented once in `runShutdownDrain`,
// shutdown-drain.ts, and shared with the Windows session-end path — APP-4):
//   1. runShutdownJobsWithDeadline() — SystemShutdown jobs, 13 s budget
//   2. syncEngine.stop() — cancels running jobs via AbortSignal, stops
//      cron + chokidar watchers
//   3. await embeddedServer.close()    — Fastify drain, 2 s cap
//   4. app.quit()                      — actual quit after the drain
//
// We use event.preventDefault() + a guarded re-call of app.quit() to
// turn the sync before-quit event into a proper async flow. The
// `isAsyncQuitInProgress` flag prevents infinite recursion when
// app.quit() fires before-quit a second time after the async work.

app.on('before-quit', (event) => {
  if (isAsyncQuitInProgress) {
    // Second pass — the async work is done, let the quit proceed.
    return;
  }

  // First pass — prevent the default sync quit and run the async drain.
  event.preventDefault();
  isAsyncQuitInProgress = true;
  isQuitting = true;

  // Re-trigger quit afterwards. Now isAsyncQuitInProgress is true so the
  // second before-quit pass falls through and Electron actually exits.
  // (A second launch during the drain is honoured here: relaunch, then quit.)
  void runShutdownDrain().then(() => quitContinuation.finish());
});
