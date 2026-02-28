import { ipcMain, app, dialog, BrowserWindow } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import type { ServiceManager } from './service-manager.js';
import { getUpdateStatus, triggerUpdateCheck, triggerInstall } from './auto-updater.js';

export function registerIpcHandlers(
  mainWindow: BrowserWindow,
  serviceManager: ServiceManager,
): void {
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
    return serviceManager.getAuthToken();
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

  ipcMain.handle('update:install', () => {
    triggerInstall();
  });

  ipcMain.handle('dialog:openDirectory', async (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    win.focus();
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
  ipcMain.removeHandler('app:version');
  ipcMain.removeHandler('update:getStatus');
  ipcMain.removeHandler('update:check');
  ipcMain.removeHandler('update:install');
  ipcMain.removeHandler('dialog:openDirectory');
}
