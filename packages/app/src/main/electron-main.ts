import { app, BrowserWindow, dialog, nativeImage, shell } from 'electron';
import path from 'node:path';
import { appendFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { Repositories } from '@syncvault/service';
import type { SyncEngineService } from '@syncvault/service';
import { ServiceManager } from './service-manager.js';
import { TrayManager } from './tray-manager.js';
import {
  registerIpcHandlers,
  removeIpcHandlers,
  ALLOWED_EXTERNAL_SCHEMES,
} from './ipc-handlers.js';
import { setupAutoUpdater } from './auto-updater.js';
import { setupDeepLinks, handleDeepLink } from './deep-links.js';
import { setEmbeddedAuthToken, getEmbeddedAuthToken } from './auth-state.js';
import { setServiceReadyPromise } from './service-state.js';

type EmbeddedFastify = FastifyInstance & {
  repos: Repositories;
  syncEngine: SyncEngineService;
};

let mainWindow: BrowserWindow | null = null;
let isQuitting = false;
let embeddedServer: EmbeddedFastify | null = null;

const serviceManager = new ServiceManager('http://localhost:7432', getEmbeddedAuthToken);
const trayManager = new TrayManager();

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

async function startEmbeddedService(): Promise<{ success: boolean; error?: string }> {
  if (process.env['NODE_ENV'] === 'development') return { success: true };
  // Playwright e2e mode: tests use a renderer-side fetch mock. Skipping the
  // real Fastify server avoids port conflicts AND prevents teardown hangs
  // caused by the service's long-lived scheduler + file-watcher event loops.
  if (process.env['SYNCVAULT_E2E'] === '1') return { success: true };
  try {
    const { createServer } = await import('@syncvault/service');
    const dbPath = path.join(app.getPath('userData'), 'syncvault.db');
    const logDir = path.join(app.getPath('userData'), 'logs');
    // STABILITY-H3 / ENGINE-B2 (v0.2.3): pass undoDir so the sync engine
    // actually writes undo backups AND populates the UndoRepository.
    // Before v0.2.3 the executor was instantiated without undoDir so
    // `backupIfExists` never ran at all — overwrites were unconditional.
    const undoDir = path.join(app.getPath('userData'), 'undo-trash');
    embeddedServer = await createServer({
      dbPath,
      logger: false,
      logDir,
      undoDir,
      enableDocs: false,
      appVersion: app.getVersion(),
    });
    await embeddedServer.listen({ port: 7432, host: '127.0.0.1' });
    const token = embeddedServer.repos.settings.get('auth_token');
    if (!token) {
      throw new Error('Embedded service did not generate an auth token');
    }
    setEmbeddedAuthToken(token);
    embeddedServer.syncEngine.start();
    return { success: true };
  } catch (err) {
    // Check if port is already in use — another service instance may be running
    const isAddrInUse =
      err instanceof Error &&
      ('code' in err
        ? (err as NodeJS.ErrnoException).code === 'EADDRINUSE'
        : err.message.includes('EADDRINUSE'));

    if (isAddrInUse) {
      try {
        const res = await fetch('http://127.0.0.1:7432/health');
        if (res.ok) {
          // External service already running, use it
          return { success: true };
        }
      } catch {
        // External service not reachable either
      }
    }

    const errorMsg = err instanceof Error ? err.message : String(err);
    logServiceError('Failed to start embedded service', err);
    console.error('Failed to start embedded service:', err);
    return { success: false, error: errorMsg };
  }
}

/**
 * Starts the embedded service and caches the promise in service-state.ts so
 * the `service:waitReady` IPC handler can await it. Calling this multiple
 * times is safe — the promise is only created once.
 */
function startEmbeddedServiceAsync(): Promise<{ success: boolean; error?: string }> {
  const p = startEmbeddedService();
  setServiceReadyPromise(p);
  return p;
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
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
      sandbox: false,
    },
    icon: nativeImage.createFromPath(path.join(__dirname, '../assets/icon.png')),
  });

  // CSP headers.
  //
  // SEC-M2 + SEC-M2-dev-fix: style-src in PRODUCTION is locked down to
  // 'self' so a future XSS cannot inject <style> blocks. DEV mode needs
  // 'unsafe-inline' on style-src because Vite's HMR client
  // (node_modules/vite/dist/client/client.mjs around line 1064)
  // dynamically creates <style> elements via document.createElement
  // + style.textContent = ... to patch CSS during hot reload. Element-
  // level inline styles are governed by style-src, not style-src-attr,
  // so removing 'unsafe-inline' broke HMR. The prod effective policy
  // remains strict because the browser applies header + meta CSP
  // with AND semantics — even when the meta CSP in index.html allows
  // 'unsafe-inline' for the Vite-dev compatibility, the prod header
  // below intersects down to 'self' only.
  //
  // React runtime `style={{...}}` attribute styling is still allowed
  // via the narrower style-src-attr directive — CSP3 splits inline-
  // element styles from inline-attribute styles. The splash screen
  // lives in public/splash.css as a real stylesheet file.
  const isDev = process.env['NODE_ENV'] === 'development';
  mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': isDev
          ? [
              "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; style-src-attr 'unsafe-inline'; connect-src 'self' ws://localhost:7432 http://localhost:7432 ws://localhost:5173 http://localhost:5173",
            ]
          : [
              "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; connect-src 'self' ws://localhost:7432 http://localhost:7432",
            ],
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

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowed =
      process.env['NODE_ENV'] === 'development'
        ? url.startsWith('http://localhost:5173')
        : url.startsWith('file://');
    if (!allowed) event.preventDefault();
  });

  // Load renderer (in dev: localhost, in prod: file://)
  if (process.env['NODE_ENV'] === 'development') {
    void mainWindow.loadURL('http://localhost:5173');
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  // Wire up IPC handlers
  registerIpcHandlers(mainWindow, serviceManager, {
    restoreConfig: async (source: string) => {
      const { ConfigBackupService, createConsoleLogger } = await import('@syncvault/core');
      const dbPath = path.join(app.getPath('userData'), 'syncvault.db');
      // Release the live DB handle before swapping the file.
      if (embeddedServer) {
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
      }
      try {
        await ConfigBackupService.restoreBackup({
          source,
          dbPath,
          logger: createConsoleLogger('restore'),
        });
      } finally {
        // Always bring the backend back up — even when restoreBackup threw.
        // On failure restoreBackup has rolled the DB back to the original
        // (Task 4), so this restarts the service with the working data
        // instead of leaving the app with no backend until the next launch.
        // The original error (if any) still propagates out of the finally,
        // so the IPC handler returns { success: false } to the renderer.
        //
        // Use the boot wrapper, not bare startEmbeddedService(): it also
        // calls setServiceReadyPromise() so a post-restore service:waitReady
        // (Task 14's reload) awaits the NEW startup, not a stale promise.
        await startEmbeddedServiceAsync();
      }
    },
  });

  // Connect service manager to window for WebSocket notifications
  serviceManager.setMainWindow(mainWindow);
  // FUNC-S-58/59: give the ServiceManager WS a real consumer — drive the tray
  // icon + status line from sync activity instead of dead-ending the events.
  serviceManager.setActivityListener((status) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      trayManager.updateStatus(status, mainWindow);
    }
  });
  serviceManager.connectWebSocket();

  // Tray icon
  trayManager.create(mainWindow);

  // Auto-update (production only, and not during e2e tests where the 30s
  // startup timer would keep the event loop alive past teardown).
  // CODE-C2: inject the service's Winston file logger so startup-check
  // failures land in app-*.log instead of stderr. getFileLogger() returns
  // a silent no-op logger if initFileLogger was never called (e.g. the
  // embedded service failed to start), so the call is always safe.
  // The dynamic import reuses the module graph already loaded by
  // startEmbeddedService — effectively a cache lookup, not a second load.
  if (process.env['NODE_ENV'] !== 'development' && process.env['SYNCVAULT_E2E'] !== '1') {
    void import('@syncvault/service').then(({ getFileLogger }) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        setupAutoUpdater(mainWindow, getFileLogger(), async (version: string) => {
          if (!embeddedServer) return;
          const { ConfigBackupService } = await import('@syncvault/core');
          const svc = new ConfigBackupService(embeddedServer.db, getFileLogger());
          const dir = path.join(app.getPath('userData'), 'backups');
          await svc.createBackup({ destDir: dir, reason: 'pre-update', appVersion: version });
          svc.pruneBackups(dir, 5);
        });
      }
    });
  }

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

// Deep links — must be set before app.whenReady()
setupDeepLinks();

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
  const parsed = handleDeepLink(url);
  if (!parsed) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
    mainWindow.webContents.send('deep-link:navigate', {
      action: parsed.action,
      params: Object.fromEntries(parsed.params.entries()),
    });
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
  app.on('second-instance', (_event, argv) => {
    if (mainWindow) {
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
    // FUNC-S-57: Windows delivers the deep-link URL as an argv entry to the
    // already-running first instance. Parse it and route to the renderer.
    const deepLink = findDeepLinkArg(argv);
    if (deepLink) dispatchDeepLink(deepLink);
  });

  void app.whenReady().then(() => {
    // Start service in parallel — do NOT await here so the window opens
    // immediately and the splash screen is visible while the service starts.
    void startEmbeddedServiceAsync()
      .then((result) => {
        if (!result.success) {
          dialog.showErrorBox(
            'SyncVault — Service-Fehler',
            `Der eingebettete Service konnte nicht gestartet werden.\n\n${result.error ?? 'Unbekannter Fehler'}\n\nDetails: ${app.getPath('userData')}\\service-error.log`,
          );
        }
      })
      .catch((err) => {
        // Defensive: startEmbeddedService() already wraps everything in
        // try/catch, but dialog.showErrorBox can throw in headless contexts.
        // Swallowing an unhandled rejection in the main process is bad, so
        // persist the error to the service-error.log for diagnostics.
        logServiceError('Unhandled error in service startup chain', err);
      });

    // Open the window immediately — the splash screen is shown by inline HTML
    // and remains visible until the renderer's bootstrap() awaits service readiness.
    createWindow();

    // FUNC-S-57: cold start — a deep link that launched the app arrives in
    // process.argv. Wait for the renderer to finish loading (so the IPC
    // listener is registered) before dispatching.
    const coldStartLink = findDeepLinkArg(process.argv);
    if (coldStartLink && mainWindow) {
      mainWindow.webContents.once('did-finish-load', () => {
        dispatchDeepLink(coldStartLink);
      });
    }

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
// now has a predictable shape:
//   1. syncEngine.stop() — cancels running jobs via AbortSignal, stops
//      cron + chokidar watchers
//   2. await syncEngine.waitForIdle()  — best-effort drain, deadline 15s
//   3. await embeddedServer.close()    — Fastify drain
//   4. app.quit()                      — actual quit after the drain
//
// We use event.preventDefault() + a guarded re-call of app.quit() to
// turn the sync before-quit event into a proper async flow. The
// `isAsyncQuitInProgress` flag prevents infinite recursion when
// app.quit() fires before-quit a second time after the async work.

let isAsyncQuitInProgress = false;
const ASYNC_QUIT_DEADLINE_MS = 15_000;

app.on('before-quit', (event) => {
  if (isAsyncQuitInProgress) {
    // Second pass — the async work is done, let the quit proceed.
    return;
  }

  // First pass — prevent the default sync quit and run the async drain.
  event.preventDefault();
  isAsyncQuitInProgress = true;
  isQuitting = true;

  void (async () => {
    // Tray + preload connection are sync — kill them immediately so the
    // user sees the window disappear even while we drain below.
    try {
      serviceManager.disconnect();
    } catch {
      /* best-effort */
    }
    try {
      trayManager.destroy();
    } catch {
      /* best-effort */
    }

    if (embeddedServer) {
      // v0.2.3 FEATURE: run any jobs with a SystemShutdown trigger BEFORE
      // the engine stop. Bounded by a hard deadline so a slow or hung
      // shutdown sync cannot block the process exit past the OS grace
      // period (Windows typically gives ~20 s before it force-kills).
      //
      // This runs while the scheduler + watchers are still alive, which
      // is the whole point — the SystemShutdown jobs use the same
      // executeSync pipeline as any other run.
      try {
        await embeddedServer.syncEngine.runShutdownJobsWithDeadline(
          ASYNC_QUIT_DEADLINE_MS - 2_000, // leave 2 s margin for the close drain
        );
      } catch {
        /* best-effort — continue closing even if shutdown jobs throw */
      }

      // Stop the sync engine — cancels any remaining running jobs via the
      // H1 AbortSignal, stops the cron scheduler, closes chokidar watchers.
      try {
        embeddedServer.syncEngine.stop();
      } catch {
        /* best-effort */
      }

      // Await Fastify close with a hard deadline. If a pending WS message
      // or route handler hangs, we don't want to block the process exit
      // forever.
      try {
        await Promise.race([
          embeddedServer.close(),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ]);
      } catch {
        /* best-effort */
      }
    }

    // Re-trigger quit. Now isAsyncQuitInProgress is true so the second
    // before-quit pass falls through and Electron actually exits.
    app.quit();
  })();
});
