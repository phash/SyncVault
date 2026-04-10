import { app, BrowserWindow, dialog, nativeImage } from 'electron';
import path from 'node:path';
import { appendFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { Repositories } from '@syncvault/service';
import type { SyncEngineService } from '@syncvault/service';
import { ServiceManager } from './service-manager.js';
import { TrayManager } from './tray-manager.js';
import { registerIpcHandlers, removeIpcHandlers } from './ipc-handlers.js';
import { setupAutoUpdater } from './auto-updater.js';
import { setupDeepLinks } from './deep-links.js';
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
    embeddedServer = (await createServer({
      dbPath,
      logger: false,
      logDir,
      enableDocs: false,
    })) as EmbeddedFastify;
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

  // Load renderer (in dev: localhost, in prod: file://)
  if (process.env['NODE_ENV'] === 'development') {
    void mainWindow.loadURL('http://localhost:5173');
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  // Wire up IPC handlers
  registerIpcHandlers(mainWindow, serviceManager);

  // Connect service manager to window for WebSocket notifications
  serviceManager.setMainWindow(mainWindow);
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
        setupAutoUpdater(mainWindow, getFileLogger());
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

// Single instance lock
const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, _argv) => {
    if (mainWindow) {
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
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

app.on('before-quit', () => {
  isQuitting = true;
  serviceManager.disconnect();
  trayManager.destroy();
  if (embeddedServer) {
    // Stop the sync engine FIRST — cancels running jobs, stops the
    // cron scheduler, closes chokidar file watchers. Without this,
    // Fastify's close() returns but the Node event loop stays alive
    // from the scheduler timers, which hangs e2e test teardown
    // (test never sees the process exit, Playwright times out).
    try {
      embeddedServer.syncEngine.stop();
    } catch {
      /* best-effort — continue closing even if stop throws */
    }
    void embeddedServer.close();
  }
});
