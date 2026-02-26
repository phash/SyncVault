import { ipcMain } from 'electron';
import type { BrowserWindow } from 'electron';
import type { ServiceManager } from './service-manager.js';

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
}

export function removeIpcHandlers(): void {
  ipcMain.removeHandler('window:minimize');
  ipcMain.removeHandler('window:maximize');
  ipcMain.removeHandler('window:close');
  ipcMain.removeHandler('window:isMaximized');
  ipcMain.removeHandler('service:status');
  ipcMain.removeHandler('service:authToken');
}
