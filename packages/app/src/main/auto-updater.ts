import { autoUpdater } from 'electron-updater';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import type { BrowserWindow } from 'electron';
import type { UpdateInfo, ProgressInfo } from 'electron-updater';
import { createConsoleLogger, type StructuredLogger } from '@syncvault/core';

// ---------------------------------------------------------------------------
// Startup check debouncing — skip if we checked within the last 6 hours
// ---------------------------------------------------------------------------

const MIN_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const STARTUP_CHECK_DELAY_MS = 30_000; // 30 s after app ready

function getLastCheckFile(): string {
  return path.join(app.getPath('userData'), 'last-update-check.json');
}

function getLastCheckTime(): number {
  try {
    const raw = readFileSync(getLastCheckFile(), 'utf-8');
    const parsed = JSON.parse(raw) as { lastCheck?: unknown };
    return typeof parsed.lastCheck === 'number' ? parsed.lastCheck : 0;
  } catch {
    return 0;
  }
}

function setLastCheckTime(t: number): void {
  try {
    writeFileSync(getLastCheckFile(), JSON.stringify({ lastCheck: t }));
  } catch {
    // best-effort — a missing userData dir is non-fatal
  }
}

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

export function setupAutoUpdater(
  mainWindow: BrowserWindow,
  logger: StructuredLogger = createConsoleLogger('auto-updater'),
  onBeforeInstall?: (version: string) => Promise<void>,
): void {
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
    void (async () => {
      if (onBeforeInstall) {
        try {
          await onBeforeInstall(info.version);
        } catch (err) {
          // Backup must NOT block the update — log loudly, surface to UI, continue.
          logger.warn('Pre-update backup failed', {
            error: err instanceof Error ? err.message : String(err),
          });
          if (!mainWindow.isDestroyed()) {
            mainWindow.webContents.send('update:backup-failed');
          }
        }
      }
      _status = { kind: 'ready', version: info.version };
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update:downloaded', { version: info.version });
      }
    })();
  });

  autoUpdater.on('error', (error: Error) => {
    _status = { kind: 'error', message: error.message };
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update:error', error.message);
    }
  });

  // Delayed + debounced startup check — fires 30 s after setup, skipped if
  // we already checked within the last 6 hours. The user can always trigger
  // an immediate check via the Update page.
  setTimeout(() => {
    const now = Date.now();
    if (now - getLastCheckTime() < MIN_CHECK_INTERVAL_MS) {
      // Checked recently — skip to avoid unnecessary network traffic
      return;
    }
    setLastCheckTime(now);
    void autoUpdater.checkForUpdates().catch((err: unknown) => {
      // Silent fail in production — user can check manually via UI.
      // CODE-C2: routed through the injected logger so when electron-main
      // passes getFileLogger() the warning lands in app-*.log alongside
      // every other service message.
      logger.warn('Startup update check failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }, STARTUP_CHECK_DELAY_MS);
}
