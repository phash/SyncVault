// ---------------------------------------------------------------------------
// SyncVault — update flags the quit path reads (review 2026-11-12 #123)
// ---------------------------------------------------------------------------
// No dependencies on purpose: electron-main and the IPC handlers import this
// at start-up, and electron-updater (fs-extra, js-yaml, semver, six updater
// classes) is loaded only once the updater is really set up.
// ---------------------------------------------------------------------------

let installInProgress = false;
let downloaded = false;
let autoInstallOnAppQuit = false;

/** "Install now": the quit that follows runs the installer. */
export function markUpdateInstallStarted(): void {
  installInProgress = true;
}

/** From `update-downloaded` on, a quit installs the update (autoInstallOnAppQuit). */
export function markUpdateDownloaded(): void {
  downloaded = true;
}

/** Mirrors `autoUpdater.autoInstallOnAppQuit` as configured in setupAutoUpdater. */
export function setAutoInstallOnAppQuit(value: boolean): void {
  autoInstallOnAppQuit = value;
}

/**
 * True when quitting this process runs the update installer: after an
 * explicit "install now", and also once an update is downloaded while
 * `autoInstallOnAppQuit` is on — electron-updater's own quit handler then
 * starts the silent installer on ANY quit. Either way, the quit must not be
 * followed by a relaunch (it would start the app under the running installer).
 */
export function isUpdateInstallInProgress(): boolean {
  return installInProgress || (downloaded && autoInstallOnAppQuit);
}

export function resetUpdateStateForTests(): void {
  installInProgress = false;
  downloaded = false;
  autoInstallOnAppQuit = false;
}
