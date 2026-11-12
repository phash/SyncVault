// ---------------------------------------------------------------------------
// SyncVault — recovery for a renderer that fails to load, crashes or hangs
// ---------------------------------------------------------------------------
// The window is frameless: minimize, maximize, close and the drag region are
// drawn by the renderer. When the renderer process died (out of memory, a
// GPU/driver fault in a remote-desktop session, a scanner killing it), hung,
// or `index.html` did not load, the main process did not notice — no
// listener, nothing in the log. What stayed was a dark rectangle without
// controls that the tray re-showed as it was (Review 2026-11-12 #18, #27).
//
// Now: the failure is logged (service-error.log), the window is loaded again
// by itself — at most three times a minute, never in an endless loop — and
// after that the user is asked. A dialog never appears while the window is
// hidden (start in the tray): the window is loaded again when it is shown.
//
// The dialog's wording and the meaning of its buttons live here as well
// (`recoveryDialogFor`, `recoveryChoiceFor`).
//
// No Electron import: the caller wires the returned handlers to the window
// and passes the effects, so the rules are testable without a browser.
// ---------------------------------------------------------------------------

import { mt } from './main-i18n.js';

/** `failed`: it does not come back by itself. `unresponsive`: it hangs. */
export type RecoveryKind = 'failed' | 'unresponsive';
export type RecoveryChoice = 'reload' | 'wait' | 'quit';

export interface RendererRecoveryDeps {
  /** Persist one line (service-error.log). */
  log: (message: string, detail: string) => void;
  /** Load the renderer document again — the same call as at start. */
  reload: () => void;
  /** End a hung renderer process; `render-process-gone` follows. */
  killRenderer: () => void;
  isQuitting: () => boolean;
  isWindowVisible: () => boolean;
  /** Non-blocking dialog on the window; aborting `signal` closes it ('wait'). */
  ask: (kind: RecoveryKind, signal: AbortSignal) => Promise<RecoveryChoice>;
  /** The normal quit path (confirmation, drain) — never a hard exit. */
  quit: () => void;
  now: () => number;
}

/** What the caller wires to the window's and the webContents' events. */
export interface RendererRecovery {
  /** webContents `render-process-gone`. */
  onGone: (details: { reason?: string; exitCode?: number }) => void;
  /** webContents `did-fail-load`. */
  onLoadFailed: (
    errorCode: number,
    errorDescription: string,
    validatedURL: string,
    isMainFrame: boolean,
  ) => void;
  /** webContents `preload-error`. */
  onPreloadError: (preloadPath: string, error: unknown) => void;
  /** window `unresponsive` / `responsive` / `show`. */
  onUnresponsive: () => void;
  onResponsive: () => void;
  onShow: () => void;
}

export const MAX_AUTO_RELOADS = 3;
export const AUTO_RELOAD_WINDOW_MS = 60_000;
/** A failed load is repeated after a breath, not in the same tick. */
export const LOAD_RETRY_DELAY_MS = 500;
/** Chromium's ERR_ABORTED: a load replaced by another one, not a failure. */
const ERR_ABORTED = -3;

export function createRendererRecovery(deps: RendererRecoveryDeps): RendererRecovery {
  /** Times of the automatic reloads inside the sliding window. */
  let reloads: number[] = [];
  /** The open dialog, if any. */
  let dialog: AbortController | null = null;
  /** The window is dead and nobody was asked, because it was hidden. */
  let deadWhileHidden = false;

  const mayReloadAutomatically = (): boolean => {
    const now = deps.now();
    reloads = reloads.filter((at) => now - at < AUTO_RELOAD_WINDOW_MS);
    if (reloads.length >= MAX_AUTO_RELOADS) return false;
    reloads.push(now);
    return true;
  };

  const ask = (kind: RecoveryKind): void => {
    if (dialog !== null) return;
    const controller = new AbortController();
    dialog = controller;
    void deps
      .ask(kind, controller.signal)
      .catch((): RecoveryChoice => 'wait')
      .then((choice) => {
        if (dialog === controller) dialog = null;
        if (deps.isQuitting()) return;
        if (choice === 'quit') deps.quit();
        else if (choice === 'reload') {
          if (kind === 'unresponsive') deps.killRenderer();
          else deps.reload();
        } else if (kind === 'failed') {
          // Left as it is — but not for good: opening the window the next
          // time loads it again instead of showing the same dead page.
          deadWhileHidden = true;
        }
      });
  };

  /** The window shows nothing usable: reload it, or ask once that is used up. */
  const recover = (reloadDelayMs: number): void => {
    if (mayReloadAutomatically()) {
      if (reloadDelayMs === 0) {
        deps.reload();
        return;
      }
      const timer = setTimeout(() => {
        if (!deps.isQuitting()) deps.reload();
      }, reloadDelayMs);
      timer.unref?.();
      return;
    }
    if (deps.isWindowVisible()) ask('failed');
    else deadWhileHidden = true;
  };

  return {
    onGone(details): void {
      if (deps.isQuitting() || details.reason === 'clean-exit') return;
      deps.log(
        'Renderer gone',
        `reason=${details.reason ?? 'unknown'} exitCode=${details.exitCode ?? ''}`,
      );
      recover(0);
    },

    onLoadFailed(errorCode, errorDescription, validatedURL, isMainFrame): void {
      if (!isMainFrame || errorCode === ERR_ABORTED || deps.isQuitting()) return;
      deps.log('Renderer load failed', `${errorDescription} (${errorCode}) ${validatedURL}`);
      recover(LOAD_RETRY_DELAY_MS);
    },

    onPreloadError(preloadPath, error): void {
      deps.log(
        'Preload failed',
        `${preloadPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    },

    onUnresponsive(): void {
      if (deps.isQuitting()) return;
      const visible = deps.isWindowVisible();
      deps.log('Renderer unresponsive', visible ? 'window visible' : 'window hidden');
      if (visible) ask('unresponsive');
    },

    onResponsive(): void {
      deps.log('Renderer responsive again', '');
      // Nothing to decide any more.
      dialog?.abort();
      dialog = null;
    },

    onShow(): void {
      if (!deadWhileHidden || deps.isQuitting()) return;
      deadWhileHidden = false;
      reloads = [deps.now()];
      deps.reload();
    },
  };
}

// ---------------------------------------------------------------------------
// The dialog
// ---------------------------------------------------------------------------

export interface RecoveryDialog {
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
}

/** Wording and buttons; `recoveryChoiceFor` reads the answer. */
export function recoveryDialogFor(kind: RecoveryKind, logPath: string): RecoveryDialog {
  if (kind === 'unresponsive') {
    return {
      message: mt('renderer.unresponsiveMessage'),
      detail: mt('renderer.unresponsiveDetail'),
      buttons: [mt('renderer.wait'), mt('renderer.reload')],
      defaultId: 0,
      cancelId: 0,
    };
  }
  return {
    message: mt('renderer.failedMessage'),
    detail: mt('renderer.failedDetail', { logPath }),
    buttons: [mt('renderer.reload'), mt('renderer.quit'), mt('common.cancel')],
    defaultId: 0,
    cancelId: 2,
  };
}

/** The button index of `recoveryDialogFor(kind, …)` as a choice. */
export function recoveryChoiceFor(kind: RecoveryKind, response: number): RecoveryChoice {
  if (kind === 'unresponsive') return response === 1 ? 'reload' : 'wait';
  if (response === 0) return 'reload';
  return response === 1 ? 'quit' : 'wait';
}
