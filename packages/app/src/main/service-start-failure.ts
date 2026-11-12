// ---------------------------------------------------------------------------
// SyncVault — telling the user that the service did not start
// ---------------------------------------------------------------------------
// Never `dialog.showErrorBox`: it is synchronous, so the main process — which
// answers every IPC call of the UI — stands still until the box is dismissed,
// and it has no parent, so after a start in the tray it stands alone or
// behind the window. The window is revealed first (a hidden start must not
// hide the problem), then an ordinary message box is attached to it and NOT
// awaited: `service:waitReady` resolves at once and the renderer shows its
// own failure screen behind the box.
// ---------------------------------------------------------------------------

import type { MainStringKey } from './main-i18n.js';

export interface StartFailureBoxOptions {
  type: 'error';
  title: string;
  message: string;
  buttons: string[];
  defaultId: number;
  noLink: boolean;
}

export interface StartFailureDeps<W extends { isDestroyed: () => boolean }> {
  getWindow: () => W | null;
  revealWindow: (window: W) => void;
  /** `parent` is null when there is no live window. */
  showMessageBox: (parent: W | null, options: StartFailureBoxOptions) => Promise<unknown>;
  translate: (key: MainStringKey, vars?: Record<string, string | number>) => string;
  logPath: string;
  logError: (message: string, err: unknown) => void;
}

export function reportServiceStartFailure<W extends { isDestroyed: () => boolean }>(
  result: { success: boolean; error?: string },
  deps: StartFailureDeps<W>,
): void {
  if (result.success) return;
  const candidate = deps.getWindow();
  const window = candidate !== null && !candidate.isDestroyed() ? candidate : null;
  try {
    if (window !== null) deps.revealWindow(window);
    deps
      .showMessageBox(window, {
        type: 'error',
        title: deps.translate('serviceError.title'),
        message: deps.translate('serviceError.body', {
          error: result.error ?? deps.translate('common.unknownError'),
          logPath: deps.logPath,
        }),
        buttons: [deps.translate('common.ok')],
        defaultId: 0,
        noLink: true,
      })
      .catch((err: unknown) => deps.logError('Could not show the service start error', err));
  } catch (err) {
    deps.logError('Could not show the service start error', err);
  }
}
