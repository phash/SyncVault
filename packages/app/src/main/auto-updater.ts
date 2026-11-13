import { autoUpdater } from 'electron-updater';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import type { BrowserWindow } from 'electron';
import type { UpdateInfo, ProgressInfo } from 'electron-updater';
import type { StructuredLogger } from '@syncvault/core';
import {
  isUpdateInstallInProgress,
  markUpdateDownloaded,
  markUpdateInstallStarted,
  setAutoInstallOnAppQuit,
} from './update-state.js';
import { isPortableBuild } from './portable.js';

// Review 2026-11-12 #123: electron-main and the IPC handlers load this module
// only when the updater is used; the quit path reads update-state.ts.
export { isUpdateInstallInProgress };

// ---------------------------------------------------------------------------
// Check schedule
//
// 0.10.4 checked exactly once, 30 s after start, and wrote the 6 h debounce
// stamp BEFORE the check ran. An app that lives in the tray for weeks never
// looked again, and a check that failed at boot (network not up yet) blocked
// every retry for 6 h. Now: the stamp records the last SUCCESSFUL check, a
// failure retries after 5 min, and the schedule wakes at least every 30 min so
// a laptop resumed from standby does not wait out a 6 h timer.
// ---------------------------------------------------------------------------

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours between successful checks
const STARTUP_CHECK_DELAY_MS = 30_000; // 30 s after app ready
const RETRY_DELAY_MS = 5 * 60 * 1000; // after a failed check
const MAX_SLEEP_MS = 30 * 60 * 1000; // re-evaluate at least this often
/** A check that has not answered by then is reported as a network failure. */
export const CHECK_TIMEOUT_MS = 30_000;

function getLastCheckFile(): string {
  return path.join(app.getPath('userData'), 'last-update-check.json');
}

function getLastCheckTime(): number {
  try {
    const raw = readFileSync(getLastCheckFile(), 'utf-8');
    const parsed = JSON.parse(raw) as { lastCheck?: unknown };
    const last = typeof parsed.lastCheck === 'number' ? parsed.lastCheck : 0;
    // A stamp in the future (clock moved back) would suppress checks for as
    // long as the clock was off — treat it as "never checked".
    return last > Date.now() ? 0 : last;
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
  | { kind: 'error'; message: string; category: UpdateErrorCategory }
  /** Review 2026-11-12 #113: this build does not update itself. */
  | { kind: 'unsupported'; reason: 'portable' };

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
let _window: BrowserWindow | null = null;
let _scheduleTimer: ReturnType<typeof setTimeout> | null = null;

export function getUpdateStatus(): UpdateStatus {
  return _status;
}

function reportError(message: string, category: UpdateErrorCategory): void {
  _status = { kind: 'error', message, category };
  if (_window && !_window.isDestroyed()) {
    _window.webContents.send('update:error', { message, category });
  }
}

/**
 * Run one check, bounded by CHECK_TIMEOUT_MS. electron-updater has no timeout
 * of its own for the feed request: behind a stalled proxy / WPAD lookup the
 * UI showed "Suche…" with no end. The stamp is written only on success.
 */
async function runCheck(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        Object.assign(
          new Error(`Update check timed out after ${Math.round(CHECK_TIMEOUT_MS / 1000)} s`),
          { code: 'ETIMEDOUT' },
        ),
      );
    }, CHECK_TIMEOUT_MS);
  });
  try {
    await Promise.race([autoUpdater.checkForUpdates(), timeout]);
  } catch (err) {
    // electron-updater emits 'error' for its own failures; only our timeout
    // needs to be reported here.
    if ((err as { code?: unknown }).code === 'ETIMEDOUT' && _status.kind === 'checking') {
      reportError(err instanceof Error ? err.message : String(err), 'network');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
  setLastCheckTime(Date.now());
}

export async function triggerUpdateCheck(): Promise<void> {
  if (_status.kind === 'unsupported') return;
  _status = { kind: 'checking' };
  await runCheck();
}

export function triggerInstall(): void {
  if (_status.kind === 'unsupported') return;
  // Set first: the quit that follows must not relaunch the app (a second
  // launch during the drain asks for that) under the running installer.
  markUpdateInstallStarted();
  autoUpdater.quitAndInstall();
}

export async function triggerUpdateDownload(): Promise<void> {
  if (_status.kind === 'unsupported') return;
  await autoUpdater.downloadUpdate();
}

export function setupAutoUpdater(
  mainWindow: BrowserWindow,
  logger: StructuredLogger,
  onBeforeInstall?: (version: string) => Promise<void>,
): void {
  // Intentional: renderer gates downloads behind a user-visible Download button
  // (defense-in-depth, Task 1.6). Code signing (Task 2.3 / SEC-C7) adds the
  // cryptographic layer — verifyUpdateCodeSignature: true in electron-builder.yml
  // ensures electron-updater rejects unsigned installers — but does not replace
  // the user-consent layer.
  autoUpdater.autoDownload = false;
  // Review 2026-11-12 #113: the portable build runs from a temp folder; its
  // "update" was the per-machine NSIS setup, installed silently on quit next
  // to the portable exe, which stayed old. It never checks or installs.
  if (isPortableBuild()) {
    autoUpdater.autoInstallOnAppQuit = false;
    setAutoInstallOnAppQuit(false);
    _status = { kind: 'unsupported', reason: 'portable' };
    _window = mainWindow;
    logger.info('Auto-update is off in the portable build');
    return;
  }
  autoUpdater.autoInstallOnAppQuit = true; // OK — user already consented when they clicked Download
  setAutoInstallOnAppQuit(true);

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
    // Set synchronously: from this event on, a quit installs the update.
    markUpdateDownloaded();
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

  _window = mainWindow;
  startCheckSchedule(logger);
}

function schedule(fn: () => void, delayMs: number): void {
  if (_scheduleTimer) clearTimeout(_scheduleTimer);
  _scheduleTimer = setTimeout(fn, delayMs);
  // Never keep the process alive just to look for updates.
  _scheduleTimer.unref?.();
}

/**
 * First look 30 s after start, then whenever the last successful check is
 * 6 h old — for as long as the app runs. Calling it again replaces the
 * schedule rather than adding a second one.
 */
function startCheckSchedule(logger: StructuredLogger): void {
  const tick = (): void => {
    const now = Date.now();
    const due = getLastCheckTime() + CHECK_INTERVAL_MS;
    if (now < due) {
      schedule(tick, Math.min(due - now, MAX_SLEEP_MS));
      return;
    }
    // Re-checking mid-download would flip the UI back to "available".
    if (_status.kind === 'downloading' || _status.kind === 'ready') {
      schedule(tick, MAX_SLEEP_MS);
      return;
    }
    runCheck().then(
      () => schedule(tick, MAX_SLEEP_MS),
      (err: unknown) => {
        // CODE-C2: routed through the injected logger so the failure lands in
        // app-*.log. The user can still check manually on the Update page.
        logger.warn('Scheduled update check failed — retrying in 5 min', {
          error: err instanceof Error ? err.message : String(err),
        });
        schedule(tick, RETRY_DELAY_MS);
      },
    );
  };
  schedule(tick, STARTUP_CHECK_DELAY_MS);
}
