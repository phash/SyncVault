import { autoUpdater } from 'electron-updater';
import type { BrowserWindow } from 'electron';
import type { UpdateInfo } from 'electron-updater';

export function setupAutoUpdater(mainWindow: BrowserWindow): void {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('update-available', (info: UpdateInfo) => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update:available', {
        version: info.version,
        releaseDate: info.releaseDate,
      });
    }
  });

  autoUpdater.on('update-downloaded', (_info: UpdateInfo) => {
    // Update downloaded — will install on next app quit
  });

  autoUpdater.on('error', (_error: Error) => {
    // Silent fail — updates are optional
  });

  // Check for updates (silent, non-blocking)
  autoUpdater.checkForUpdates().catch(() => {
    // Silent fail — updates are optional
  });
}
