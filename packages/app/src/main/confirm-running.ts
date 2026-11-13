// ---------------------------------------------------------------------------
// SyncVault — confirm a quit / update install while syncs run (APP-30)
// ---------------------------------------------------------------------------
// Quitting (tray) or installing an update both run the before-quit drain,
// which aborts running syncs at the next file boundary. Nothing is lost, but
// a user who clicks Quit in the middle of a long backup should know that the
// run will be cut short — so we ask, with Cancel as the safe default.
// ---------------------------------------------------------------------------

import type { MessageBoxOptions } from 'electron';
import { mt } from './main-i18n.js';
import type { ServiceLinkState } from './auth-state.js';

export type RunningConfirmKind = 'quit' | 'install';

/** `dialog.showMessageBox` bound to a window — injected for testability. */
export type ShowMessageBox = (options: MessageBoxOptions) => Promise<{ response: number }>;

/**
 * Resolves true when it is OK to proceed. Never asks when `runningCount` is 0.
 *
 * F6: never asks before a QUIT while the Windows Service owns port 7432
 * (`link` other than 'embedded') — the service keeps syncing after the app
 * is gone, so "running syncs will be stopped" was simply false. An update
 * install still asks: the installer stops the service itself.
 */
export async function confirmWhileJobsRunning(
  kind: RunningConfirmKind,
  runningCount: number,
  show: ShowMessageBox,
  link: ServiceLinkState = 'embedded',
): Promise<boolean> {
  if (runningCount <= 0) return true;
  if (kind === 'quit' && link !== 'embedded') return true;
  const isQuit = kind === 'quit';
  const { response } = await show({
    type: 'warning',
    title: mt(isQuit ? 'confirm.quitTitle' : 'confirm.installTitle'),
    // Review 2026-11-12 #169: one job or several — no "Synchronisierung(en)".
    message: mt(
      runningCount === 1
        ? isQuit
          ? 'confirm.quitMessageOne'
          : 'confirm.installMessageOne'
        : isQuit
          ? 'confirm.quitMessageMany'
          : 'confirm.installMessageMany',
      { count: runningCount },
    ),
    detail: mt(isQuit ? 'confirm.quitDetail' : 'confirm.installDetail'),
    buttons: [mt(isQuit ? 'confirm.quitAction' : 'confirm.installAction'), mt('common.cancel')],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  return response === 0;
}
