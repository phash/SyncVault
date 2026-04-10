import { autoUpdater } from 'electron-updater';
import type { BrowserWindow } from 'electron';
import type { UpdateInfo, ProgressInfo } from 'electron-updater';

export type UpdateStatus =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'not-available' }
  | { kind: 'available'; version: string; releaseDate: string }
  | {
      kind: 'downloading';
      percent: number;
      transferred: number;
      total: number;
      bytesPerSecond: number;
    }
  | { kind: 'ready'; version: string }
  | { kind: 'error'; message: string };

let _status: UpdateStatus = { kind: 'idle' };

export function getUpdateStatus(): UpdateStatus {
  return _status;
}

export async function triggerUpdateCheck(): Promise<void> {
  await autoUpdater.checkForUpdates();
}

export function triggerInstall(): void {
  autoUpdater.quitAndInstall();
}

export async function triggerUpdateDownload(): Promise<void> {
  await autoUpdater.downloadUpdate();
}

export function setupAutoUpdater(mainWindow: BrowserWindow): void {
  // Intentional: renderer gates downloads behind a user-visible Download button
  // (defense-in-depth, Task 1.6). Code signing (Task 2.3 / SEC-C7) adds the
  // cryptographic layer — verifyUpdateCodeSignature: true in electron-builder.yml
  // ensures electron-updater rejects unsigned installers — but does not replace
  // the user-consent layer.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true; // OK — user already consented when they clicked Download

  autoUpdater.on('checking-for-update', () => {
    _status = { kind: 'checking' };
  });

  autoUpdater.on('update-not-available', () => {
    _status = { kind: 'not-available' };
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update:not-available');
    }
  });

  autoUpdater.on('update-available', (info: UpdateInfo) => {
    _status = { kind: 'available', version: info.version, releaseDate: info.releaseDate };
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update:available', {
        version: info.version,
        releaseDate: info.releaseDate,
      });
    }
  });

  autoUpdater.on('download-progress', (progress: ProgressInfo) => {
    _status = {
      kind: 'downloading',
      percent: progress.percent,
      transferred: progress.transferred,
      total: progress.total,
      bytesPerSecond: progress.bytesPerSecond,
    };
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update:download-progress', {
        percent: progress.percent,
        transferred: progress.transferred,
        total: progress.total,
        bytesPerSecond: progress.bytesPerSecond,
      });
    }
  });

  autoUpdater.on('update-downloaded', (info: UpdateInfo) => {
    _status = { kind: 'ready', version: info.version };
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update:downloaded', { version: info.version });
    }
  });

  autoUpdater.on('error', (error: Error) => {
    _status = { kind: 'error', message: error.message };
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update:error', error.message);
    }
  });

  // Check on startup (silent, non-blocking)
  autoUpdater.checkForUpdates().catch(() => {
    // Silent fail in production — user can check manually via UI
  });
}
