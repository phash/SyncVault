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

export type RunningConfirmKind = 'quit' | 'install';

/** `dialog.showMessageBox` bound to a window — injected for testability. */
export type ShowMessageBox = (options: MessageBoxOptions) => Promise<{ response: number }>;

/** Resolves true when it is OK to proceed. Never asks when `runningCount` is 0. */
export async function confirmWhileJobsRunning(
  kind: RunningConfirmKind,
  runningCount: number,
  show: ShowMessageBox,
): Promise<boolean> {
  if (runningCount <= 0) return true;
  const isQuit = kind === 'quit';
  const { response } = await show({
    type: 'warning',
    title: mt(isQuit ? 'confirm.quitTitle' : 'confirm.installTitle'),
    message: mt(isQuit ? 'confirm.quitMessage' : 'confirm.installMessage', {
      count: runningCount,
    }),
    detail: mt(isQuit ? 'confirm.quitDetail' : 'confirm.installDetail'),
    buttons: [mt(isQuit ? 'confirm.quitAction' : 'confirm.installAction'), mt('common.cancel')],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  return response === 0;
}
