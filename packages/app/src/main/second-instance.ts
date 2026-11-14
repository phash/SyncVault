// ---------------------------------------------------------------------------
// SyncVault — a second launch while the first instance is quitting
// ---------------------------------------------------------------------------
// A quitting instance keeps the single-instance lock until its drain is done
// (shutdown jobs, engine stop, Fastify close — up to 15 s). A launch in that
// window loses the lock and exits; revealing the old window is pointless, it
// closes a moment later. Instead the old instance remembers the wish and
// starts the app again once it has really quit.
// ---------------------------------------------------------------------------

import { relaunchArgs } from './startup-mode.js';

const DEEP_LINK_PREFIX = 'syncvault://';

export type SecondInstanceDecision = 'reveal' | 'relaunch-after-quit';

export function decideSecondInstance(state: { isQuitting: boolean }): SecondInstanceDecision {
  return state.isQuitting ? 'relaunch-after-quit' : 'reveal';
}

/**
 * Arguments for the app that replaces a quitting one: this process's own,
 * without the autostart marker (the user started it by hand — show the
 * window), plus the deep link the SECOND launch carried, if any.
 */
export function secondInstanceRelaunchArgs(
  ownArgv: readonly string[],
  secondArgv: readonly string[],
): string[] {
  const link = secondArgv.find((arg) => arg.startsWith(DEEP_LINK_PREFIX));
  return link === undefined ? relaunchArgs(ownArgv) : [...relaunchArgs(ownArgv), link];
}

export interface QuitContinuationDeps {
  /** `app.relaunch({ args })` — only schedules the start after the real exit. */
  relaunch: (args: string[]) => void;
  quit: () => void;
  /** An update is being installed: a relaunch would run under the installer. */
  isUpdateInstall: () => boolean;
  /** Windows is shutting down / logging off. */
  isSessionEnd: () => boolean;
}

export interface QuitContinuation {
  requestRelaunch: (args: string[]) => void;
  /** Called once the drain is done. */
  finish: () => void;
}

export function createQuitContinuation(deps: QuitContinuationDeps): QuitContinuation {
  let pending: string[] | null = null;
  return {
    requestRelaunch: (args): void => {
      pending = args;
    },
    finish: (): void => {
      if (pending !== null && !deps.isUpdateInstall() && !deps.isSessionEnd()) {
        try {
          deps.relaunch(pending);
        } catch {
          /* the quit itself must still happen */
        }
      }
      deps.quit();
    },
  };
}
