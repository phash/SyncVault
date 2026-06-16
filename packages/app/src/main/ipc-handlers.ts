import { ipcMain, app, dialog, shell, BrowserWindow } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync, existsSync } from 'node:fs';
import type { ServiceManager } from './service-manager.js';
import { getEmbeddedAuthToken } from './auth-state.js';
import { waitForService } from './service-state.js';
import {
  getUpdateStatus,
  triggerUpdateCheck,
  triggerInstall,
  triggerUpdateDownload,
} from './auto-updater.js';

// Allowlist for shell.openExternal — only safe URL schemes are permitted.
//
// SEC-H5 (audit v0.4.2): `http:` was previously allowed without further
// scrutiny. Removed by default: a compromised renderer that calls
// `ipcRenderer.invoke('shell:openExternal', 'http://attacker/x.exe')`
// could ask the default browser to open arbitrary content. The renderer
// fetches its own API over `http://localhost:7432` but that never goes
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
  'service:waitReady',
  'service:restart',
  'app:version',
  'app:getDocsPath',
  'app:openDocs',
  'app:setAutostart',
  'app:getAutostart',
  'shell:openExternal',
  'update:getStatus',
  'update:check',
  'update:download',
  'update:install',
  'dialog:openDirectory',
  'backup:restore',
] as const;

export function registerIpcHandlers(
  mainWindow: BrowserWindow,
  serviceManager: ServiceManager,
  hooks: { restoreConfig: (source: string) => Promise<void> },
): void {
  // Remove any stale handlers first so re-registration never throws.
  for (const ch of CHANNELS) ipcMain.removeHandler(ch);

  ipcMain.handle('window:minimize', () => {
    mainWindow.minimize();
  });

  ipcMain.handle('window:maximize', () => {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  });

  ipcMain.handle('window:close', () => {
    mainWindow.close();
  });

  ipcMain.handle('window:isMaximized', () => {
    return mainWindow.isMaximized();
  });

  ipcMain.handle('service:status', () => {
    return serviceManager.checkStatus();
  });

  ipcMain.handle('service:authToken', () => {
    // Production: embedded server
    const embedded = getEmbeddedAuthToken();
    if (embedded) return embedded;

    // Development: read sidecar file written by the external dev service
    if (process.env['NODE_ENV'] === 'development') {
      try {
        const tokenPath = path.join(app.getPath('userData'), 'dev-auth-token');
        return readFileSync(tokenPath, 'utf8').trim();
      } catch {
        return null;
      }
    }
    return null;
  });

  ipcMain.handle('service:waitReady', async () => {
    return waitForService();
  });

  // K2 (audit v0.4.2): relaunch the app. The embedded Fastify service
  // lives inside the Electron main process, so "restart service" without
  // closing the window is a no-op. Relaunching the app is the honest
  // implementation: it re-triggers startEmbeddedService on the fresh
  // process, which also recovers from a failed initial start.
  ipcMain.handle('service:restart', () => {
    app.relaunch();
    app.exit(0);
  });

  ipcMain.handle('app:version', () => {
    return app.getVersion();
  });

  ipcMain.handle('update:getStatus', () => {
    return getUpdateStatus();
  });

  ipcMain.handle('update:check', async () => {
    await triggerUpdateCheck();
  });

  ipcMain.handle('update:download', async () => {
    await triggerUpdateDownload();
  });

  ipcMain.handle('update:install', () => {
    triggerInstall();
  });

  ipcMain.handle('app:setAutostart', (_event, enabled: boolean) => {
    app.setLoginItemSettings({ openAtLogin: enabled });
  });

  ipcMain.handle('app:getAutostart', () => {
    return app.getLoginItemSettings().openAtLogin;
  });

  ipcMain.handle('shell:openExternal', async (_event, url: string) => {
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

  ipcMain.handle('app:getDocsPath', () => {
    // Return a file:// URL for display / export purposes.
    return pathToFileURL(resolveManualPath()).toString();
  });

  // Dedicated channel for opening the manual in the user's default browser.
  // Uses shell.openPath (trusted internal filesystem path) rather than
  // shell.openExternal (which allowlists only https/http/mailto schemes for
  // security — SEC-H2). This lets Task 2.5's strict allowlist stay strict
  // while keeping the Help → "Benutzerhandbuch öffnen" button functional.
  ipcMain.handle('app:openDocs', async () => {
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

  ipcMain.handle('dialog:openDirectory', async (event: IpcMainInvokeEvent) => {
    if (process.env['SYNCVAULT_SKIP_DIALOGS'] === '1') return null;
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory'],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  ipcMain.handle('backup:restore', async (_event, source: unknown) => {
    if (typeof source !== 'string' || source.length === 0) {
      return { success: false, error: 'Invalid backup source' };
    }
    try {
      await hooks.restoreConfig(source);
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

export function removeIpcHandlers(): void {
  // Single source of truth: iterate the CHANNELS array so new channels
  // only need to be added in one place. Fixes pattern 2F from the final
  // code review (parallel hand-maintained lists).
  for (const ch of CHANNELS) ipcMain.removeHandler(ch);
}
