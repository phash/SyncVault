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

/**
 * Coarse classification of an update failure. The renderer maps this to a
 * friendly, actionable message (and shows the raw `message` as a technical
 * detail). Keeping the raw electron-updater message alone produced the
 * "Update fehlgeschlagen" with no useful hint the user reported.
 */
export type UpdateErrorCategory = 'signature' | 'checksum' | 'network' | 'not-found' | 'unknown';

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
  | { kind: 'error'; message: string; category: UpdateErrorCategory };

/**
 * Classify an electron-updater error so the UI can show actionable guidance.
 *
 * electron-updater attaches a stable `error.code` to most failures (via its
 * internal `newError(message, code)` helper); we match on that first and fall
 * back to message-text heuristics for the cases that only carry a message
 * (chromium `net::` errors, sha512 mismatches, raw HTTP statuses).
 */
export function categorizeUpdateError(error: unknown): UpdateErrorCategory {
  const code =
    typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : '';
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const msg = message.toLowerCase();

  // Signature verification (verifyUpdateCodeSignature: true) — the most likely
  // failure for a self-hosted, possibly-unsigned build. Surfaced AFTER download.
  if (
    code === 'ERR_UPDATER_INVALID_SIGNATURE' ||
    msg.includes('not signed') ||
    msg.includes('signature')
  ) {
    return 'signature';
  }
  // Corrupted / tampered download — hash in latest.yml does not match the file.
  if (msg.includes('sha512') || msg.includes('checksum')) {
    return 'checksum';
  }
  // Could not reach / read from the update server.
  if (
    code === 'ENOTFOUND' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EAI_AGAIN' ||
    msg.includes('net::') ||
    msg.includes('enotfound') ||
    msg.includes('etimedout') ||
    msg.includes('econnrefused') ||
    msg.includes('network')
  ) {
    return 'network';
  }
  // Feed or installer missing on the server (404 / no published version).
  if (
    code === 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND' ||
    code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' ||
    code === 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' ||
    msg.includes('404') ||
    msg.includes('not found')
  ) {
    return 'not-found';
  }
  return 'unknown';
}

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
          const message = err instanceof Error ? err.message : String(err);
          logger.warn('Pre-update backup failed', { error: message });
          if (!mainWindow.isDestroyed()) {
            mainWindow.webContents.send('update:backup-failed', {
              version: info.version,
              message,
            });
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
    const category = categorizeUpdateError(error);
    const message = error.message;
    // Persist the real failure — the UI may only show a friendly summary, so
    // without this the actual cause (e.g. signature rejection) was invisible in
    // app-*.log, which is what made this class of bug so hard to diagnose.
    logger.error('Update failed', { category, message });
    _status = { kind: 'error', message, category };
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update:error', { message, category });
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
