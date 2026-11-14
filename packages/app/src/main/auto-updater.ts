import { autoUpdater } from 'electron-updater';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { app, shell } from 'electron';
import type { BrowserWindow } from 'electron';
import type { UpdateInfo, ProgressInfo } from 'electron-updater';
import type { StructuredLogger } from '@syncvault/core';
import { PROJECT_DOWNLOAD_URL } from '../shared/project-links.js';
import {
  isUpdateInstallInProgress,
  markUpdateDownloaded,
  markUpdateInstallStarted,
  setAutoInstallOnAppQuit,
} from './update-state.js';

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
/**
 * Review 2026-11-12 #153: after consecutive failed background checks — an
 * offline domain controller or a blocking proxy retried every 5 min forever.
 * After the third retry the normal 6 h interval applies.
 */
const RETRY_DELAYS_MS = [5 * 60 * 1000, 15 * 60 * 1000, 60 * 60 * 1000];
const MAX_SLEEP_MS = 30 * 60 * 1000; // re-evaluate at least this often
/** A check that has not answered by then is reported as a network failure. */
export const CHECK_TIMEOUT_MS = 30_000;

function getAutoCheckFile(): string {
  return path.join(app.getPath('userData'), 'update-prefs.json');
}

/**
 * Review 2026-11-12 #153: whether the app looks for updates by itself
 * (default on). A per-user app preference next to the check stamp — the
 * service's settings are shared by every paired user. The manual check on
 * the Update page works either way.
 */
export function getAutoUpdateCheck(): boolean {
  try {
    const parsed = JSON.parse(readFileSync(getAutoCheckFile(), 'utf-8')) as { autoCheck?: unknown };
    return parsed.autoCheck !== false;
  } catch {
    return true;
  }
}

export function setAutoUpdateCheck(enabled: boolean): void {
  writeFileSync(getAutoCheckFile(), JSON.stringify({ autoCheck: enabled }));
  if (enabled && _scheduleLogger !== null) startCheckSchedule(_scheduleLogger);
}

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
  | {
      kind: 'available';
      version: string;
      releaseDate: string;
      /** #27: no in-app install here — the user downloads from the website. */
      manual?: true;
    }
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
let _window: BrowserWindow | null = null;
let _scheduleTimer: ReturnType<typeof setTimeout> | null = null;
let _scheduleLogger: StructuredLogger | null = null;
/** #153: background checks that failed in a row; reset on success and on a manual check. */
let consecutiveFailures = 0;
/** #153: no background check before this time (the back-off). */
let nextRetryAt = 0;
/**
 * #153: set while a SCHEDULED check runs, with the status before it. A
 * failure then keeps an 'available' / 'not-available' status instead of
 * replacing it with an error card the user did not ask for.
 */
let backgroundCheck: { before: UpdateStatus } | null = null;

/** #153: the status a failed background check falls back to, or null. */
function statusToKeep(): UpdateStatus | null {
  const before = backgroundCheck?.before;
  return before !== undefined && (before.kind === 'available' || before.kind === 'not-available')
    ? before
    : null;
}

export function getUpdateStatus(): UpdateStatus {
  return _status;
}

/**
 * #153: put a kept status back AND tell the window again — a page that
 * mounted during the background check read 'checking' and would otherwise
 * show "Suche…" with no end.
 */
function restoreKeptStatus(keep: UpdateStatus): void {
  _status = keep;
  if (!_window || _window.isDestroyed()) return;
  if (keep.kind === 'available') {
    _window.webContents.send('update:available', {
      version: keep.version,
      releaseDate: keep.releaseDate,
      ...(keep.manual === true ? { manual: true as const } : {}),
    });
  } else if (keep.kind === 'not-available') {
    _window.webContents.send('update:not-available');
  }
}

function reportError(message: string, category: UpdateErrorCategory): void {
  const keep = statusToKeep();
  if (keep !== null) {
    restoreKeptStatus(keep);
    return;
  }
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
  // #153: the user asked — a failure is reported, and the back-off restarts.
  backgroundCheck = null;
  consecutiveFailures = 0;
  nextRetryAt = 0;
  _status = { kind: 'checking' };
  await runCheck();
}

// ---------------------------------------------------------------------------
// Installer version check (review 2026-11-12 #150)
//
// The signature check proves only that SyncVault signed the file. A feed
// that claims `99.0.0` while pointing at a genuine, signed OLD installer (with
// its correct sha512) passed it and rolled the machine back to a release with
// fixed security holes. The downloaded installer must carry exactly the
// version the feed offered, and that version must be newer than this one.
// ---------------------------------------------------------------------------

/** The version the feed offered last (`update-available`). */
let offeredVersion: string | null = null;

/**
 * Review 2026-11-12 #112: true once the signature hook (and with it the
 * version check) passed for the download in progress. electron-updater
 * reuses an installer cached by an EARLIER launch without calling the hook;
 * such a file is checked in `update-downloaded` instead.
 */
let hookVerifiedThisDownload = false;

type Semver = { core: [number, number, number]; pre: string | null };

function parseVersion(v: string): Semver | null {
  // NSIS writes VIProductVersion with a 4th component (`0.11.0.0`).
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:\.0)?(?:-([0-9A-Za-z.-]+))?$/.exec(v.trim());
  if (!m) return null;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null };
}

function compareVersions(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i++) {
    const d = a.core[i]! - b.core[i]!;
    if (d !== 0) return d;
  }
  if (a.pre === b.pre) return 0;
  if (a.pre === null) return 1; // a release is newer than its pre-release
  if (b.pre === null) return -1;
  return a.pre < b.pre ? -1 : 1;
}

/** True iff the installer is the offered version and newer than `running`. */
export function isAcceptableInstallerVersion(
  fileVersion: string | null,
  offered: string | null,
  running: string,
): boolean {
  if (fileVersion === null || offered === null) return false;
  const file = parseVersion(fileVersion);
  const want = parseVersion(offered);
  const current = parseVersion(running);
  if (!file || !want || !current) return false;
  return compareVersions(file, want) === 0 && compareVersions(file, current) > 0;
}

/**
 * ProductVersion of the downloaded installer. The path goes in as an
 * environment variable, never as script text; anything but exit 0 and a
 * version-shaped line is "unknown", which fails the update closed.
 */
function readInstallerVersionWithPowerShell(file: string): Promise<string | null> {
  const root = process.env['SystemRoot'] ?? 'C:\\Windows';
  const powershell = path.win32.join(
    root,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  return new Promise((resolve) => {
    execFile(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-Item -LiteralPath $env:SV_INSTALLER_FILE).VersionInfo.ProductVersion',
      ],
      {
        windowsHide: true,
        timeout: 30_000,
        env: { ...process.env, SV_INSTALLER_FILE: file },
      },
      (err, stdout) => {
        if (err) return resolve(null);
        const line = String(stdout)
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => /^\d+\.\d+\.\d+/.test(l));
        resolve(line ?? null);
      },
    );
  });
}

let readInstallerVersion: (file: string) => Promise<string | null> =
  readInstallerVersionWithPowerShell;

/** Test seam: replaces the PowerShell read of the installer's version. */
export function setInstallerVersionReaderForTests(
  reader: (file: string) => Promise<string | null>,
): void {
  readInstallerVersion = reader;
}

type VerifyCodeSignature = (publisherNames: string[], file: string) => Promise<string | null>;

/** The NSIS updater's signature hook (Windows only; absent on the others). */
function signatureHookOf(
  updater: object,
): { get: () => VerifyCodeSignature; set: (v: VerifyCodeSignature) => void } | null {
  if (!('verifyUpdateCodeSignature' in updater)) return null;
  const current: unknown = updater.verifyUpdateCodeSignature;
  if (typeof current !== 'function') return null;
  // NsisUpdater declares exactly this signature for the property; the
  // typeof test above is what can be checked at run time.
  const target = updater as { verifyUpdateCodeSignature: VerifyCodeSignature };
  return {
    get: () => target.verifyUpdateCodeSignature,
    set: (v): void => {
      target.verifyUpdateCodeSignature = v;
    },
  };
}

function installVersionCheck(logger: StructuredLogger): void {
  if (process.platform !== 'win32') return;
  const hook = signatureHookOf(autoUpdater);
  if (!hook) return;
  const verifySignature = hook.get();
  hook.set(async (publisherNames, file) => {
    const verdict = await verifySignature(publisherNames, file);
    if (verdict !== null) return verdict;
    const fileVersion = await readInstallerVersion(file);
    if (isAcceptableInstallerVersion(fileVersion, offeredVersion, app.getVersion())) {
      hookVerifiedThisDownload = true;
      return null;
    }
    logger.error('Update installer refused', {
      installerVersion: fileVersion,
      offeredVersion,
      runningVersion: app.getVersion(),
    });
    // Ends as ERR_UPDATER_INVALID_SIGNATURE → category 'signature' in the UI.
    return `installer version ${fileVersion ?? 'unknown'} is not the offered newer version ${offeredVersion ?? 'unknown'}`;
  });
}

/** Review 2026-11-12 #192: the pre-update backup started by the download. */
let pendingPreUpdateBackup: Promise<void> = Promise.resolve();

/** Resolves once a running pre-update backup finished; never rejects. */
export function awaitPreUpdateBackup(): Promise<void> {
  return pendingPreUpdateBackup;
}

/**
 * Review 2026-11-12 #27 (owner decision R3 #27): only the Windows installer
 * is checked (Authenticode, CN, #150 version). A Linux .deb / AppImage would
 * be installed on the strength of a sha512 from the same server — as root,
 * for the .deb. There the app reports the update and opens the download
 * page; it never downloads or installs a package itself.
 */
function isManualInstallPlatform(): boolean {
  return process.platform !== 'win32';
}

export function triggerInstall(): void {
  if (isManualInstallPlatform()) return;
  // Set first: the quit that follows must not relaunch the app (a second
  // launch during the drain asks for that) under the running installer.
  markUpdateInstallStarted();
  autoUpdater.quitAndInstall();
}

export async function triggerUpdateDownload(): Promise<void> {
  if (isManualInstallPlatform()) {
    await shell.openExternal(PROJECT_DOWNLOAD_URL);
    return;
  }
  hookVerifiedThisDownload = false;
  // A refused cached installer (#112) switched the install on quit off; a
  // new download is checked again before it counts.
  autoUpdater.autoInstallOnAppQuit = true;
  setAutoInstallOnAppQuit(true);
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
  // OK on Windows — the user consented when they clicked Download. Never on
  // Linux (#27): nothing is installed in-app there.
  const installOnQuit = !isManualInstallPlatform();
  autoUpdater.autoInstallOnAppQuit = installOnQuit;
  setAutoInstallOnAppQuit(installOnQuit);

  installVersionCheck(logger);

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
    offeredVersion = info.version;
    const manual = isManualInstallPlatform() ? { manual: true as const } : {};
    _status = {
      kind: 'available',
      version: info.version,
      releaseDate: info.releaseDate,
      ...manual,
    };
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update:available', {
        version: info.version,
        releaseDate: info.releaseDate,
        ...manual,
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

  const acceptDownload = async (info: UpdateInfo): Promise<void> => {
    // Set synchronously: from this point on, a quit installs the update.
    markUpdateDownloaded();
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
  };

  /** #112: the #150 check for an installer the signature hook never saw. */
  const checkCachedInstaller = async (
    info: UpdateInfo,
    file: string | undefined,
  ): Promise<boolean> => {
    const fileVersion = file === undefined ? null : await readInstallerVersion(file);
    const offered = offeredVersion ?? info.version;
    if (isAcceptableInstallerVersion(fileVersion, offered, app.getVersion())) return true;
    logger.error('Update installer refused', {
      installerVersion: fileVersion,
      offeredVersion: offered,
      runningVersion: app.getVersion(),
      cached: true,
    });
    reportError(
      `installer version ${fileVersion ?? 'unknown'} is not the offered newer version ${offered}`,
      'signature',
    );
    return false;
  };

  autoUpdater.on('update-downloaded', (info: UpdateInfo & { downloadedFile?: string }) => {
    const unchecked =
      process.platform === 'win32' &&
      signatureHookOf(autoUpdater) !== null &&
      !hookVerifiedThisDownload;
    if (!unchecked) {
      pendingPreUpdateBackup = acceptDownload(info).catch(() => undefined);
      return;
    }
    // A cached installer from an earlier launch: no silent install on quit
    // until it passed the version check — electron-updater reads the flag at
    // quit time.
    autoUpdater.autoInstallOnAppQuit = false;
    setAutoInstallOnAppQuit(false);
    pendingPreUpdateBackup = (async (): Promise<void> => {
      if (!(await checkCachedInstaller(info, info.downloadedFile))) return;
      autoUpdater.autoInstallOnAppQuit = true;
      setAutoInstallOnAppQuit(true);
      await acceptDownload(info);
    })().catch(() => undefined);
  });

  autoUpdater.on('error', (error: Error) => {
    const category = categorizeUpdateError(error);
    const message = error.message;
    // #153: a scheduled check that cannot reach the server is logged once
    // per run of failures by the schedule — not twice per attempt here.
    const quietNetworkFailure = backgroundCheck !== null && category === 'network';
    // Persist the real failure — the UI may only show a friendly summary, so
    // without this the actual cause (e.g. signature rejection) was invisible in
    // app-*.log, which is what made this class of bug so hard to diagnose.
    if (!quietNetworkFailure) logger.error('Update failed', { category, message });
    const keep = statusToKeep();
    if (keep !== null) {
      restoreKeptStatus(keep);
      return;
    }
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
  _scheduleLogger = logger;
  const tick = (): void => {
    // #153: switched off — look again later; the manual check still works.
    if (!getAutoUpdateCheck()) {
      schedule(tick, MAX_SLEEP_MS);
      return;
    }
    const now = Date.now();
    const due = Math.max(getLastCheckTime() + CHECK_INTERVAL_MS, nextRetryAt);
    if (now < due) {
      schedule(tick, Math.min(due - now, MAX_SLEEP_MS));
      return;
    }
    // Re-checking mid-download would flip the UI back to "available".
    if (_status.kind === 'downloading' || _status.kind === 'ready') {
      schedule(tick, MAX_SLEEP_MS);
      return;
    }
    backgroundCheck = { before: _status };
    runCheck().then(
      () => {
        backgroundCheck = null;
        if (consecutiveFailures > 0) {
          logger.info('Scheduled update check works again', { failedBefore: consecutiveFailures });
        }
        consecutiveFailures = 0;
        nextRetryAt = 0;
        schedule(tick, MAX_SLEEP_MS);
      },
      (err: unknown) => {
        backgroundCheck = null;
        consecutiveFailures += 1;
        const delay = RETRY_DELAYS_MS[consecutiveFailures - 1] ?? CHECK_INTERVAL_MS;
        nextRetryAt = Date.now() + delay;
        // CODE-C2: routed through the injected logger so the failure lands in
        // app-*.log. #153: once per run of failures, not on every retry. The
        // user can still check manually on the Update page.
        if (consecutiveFailures === 1) {
          logger.warn('Scheduled update check failed — retrying with back-off', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        schedule(tick, Math.min(delay, MAX_SLEEP_MS));
      },
    );
  };
  schedule(tick, STARTUP_CHECK_DELAY_MS);
}
