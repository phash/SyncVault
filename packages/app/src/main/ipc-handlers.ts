import { ipcMain, app, dialog, shell, BrowserWindow } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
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
const ALLOWED_EXTERNAL_SCHEMES = new Set(['https:', 'http:', 'mailto:']);

// Idempotent re-registration — safe to call multiple times.
const CHANNELS = [
  'window:minimize',
  'window:maximize',
  'window:close',
  'window:isMaximized',
  'service:status',
  'service:authToken',
  'service:waitReady',
  'app:version',
  'app:getDocsPath',
  'shell:openExternal',
  'update:getStatus',
  'update:check',
  'update:download',
  'update:install',
  'dialog:openDirectory',
] as const;

export function registerIpcHandlers(
  mainWindow: BrowserWindow,
  serviceManager: ServiceManager,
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

  ipcMain.handle('app:getDocsPath', () => {
    // With asar: true, app.getAppPath() returns `.../resources/app.asar`, but
    // docs/manual/** is declared in asarUnpack so the real file lives in
    // `.../resources/app.asar.unpacked/docs/manual/index.html`. shell.openExternal
    // cannot resolve asar:// paths, so redirect to the unpacked location and
    // return a proper file:// URL.
    const appPath = app.getAppPath();
    const base = appPath.endsWith('.asar') ? `${appPath}.unpacked` : appPath;
    return pathToFileURL(path.join(base, 'docs', 'manual', 'index.html')).toString();
  });

  ipcMain.handle('dialog:openDirectory', async (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory'],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
}

export function removeIpcHandlers(): void {
  ipcMain.removeHandler('window:minimize');
  ipcMain.removeHandler('window:maximize');
  ipcMain.removeHandler('window:close');
  ipcMain.removeHandler('window:isMaximized');
  ipcMain.removeHandler('service:status');
  ipcMain.removeHandler('service:authToken');
  ipcMain.removeHandler('service:waitReady');
  ipcMain.removeHandler('app:version');
  ipcMain.removeHandler('app:getDocsPath');
  ipcMain.removeHandler('shell:openExternal');
  ipcMain.removeHandler('update:getStatus');
  ipcMain.removeHandler('update:check');
  ipcMain.removeHandler('update:download');
  ipcMain.removeHandler('update:install');
  ipcMain.removeHandler('dialog:openDirectory');
}
