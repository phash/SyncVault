// ---------------------------------------------------------------------------
// SyncVault — desktop notification for a failed or warned run
// ---------------------------------------------------------------------------
// Review 2026-11-12 #41 (owner decision R3 #41): a red tray icon alone sat in
// the Windows overflow flyout, so a failed nightly backup went unnoticed for
// days. ServiceManager decides WHEN (a live end, once per owner until it
// succeeds again, never a replay at start); this module only says it. Only
// the main process notifies — the renderer's notification permission stays
// denied.
// ---------------------------------------------------------------------------

import { mt } from './main-i18n.js';
import type { RunFailedInfo } from './service-manager.js';

export interface RunFailureNotifierDeps {
  isSupported: () => boolean;
  /** Show one notification; `onClick` runs when the user clicks it. */
  show: (options: { title: string; body: string }, onClick: () => void) => void;
  /** What a click does: open the Verlauf with the problems. */
  onClick: () => void;
}

export function createRunFailureNotifier(
  deps: RunFailureNotifierDeps,
): (info: RunFailedInfo) => void {
  return (info) => {
    try {
      if (!deps.isSupported()) return;
      const warning = info.status === 'warning';
      const title =
        info.ownerName === null
          ? mt(warning ? 'notify.warningTitleUnnamed' : 'notify.errorTitleUnnamed')
          : mt(warning ? 'notify.warningTitle' : 'notify.errorTitle', { name: info.ownerName });
      deps.show({ title, body: mt('notify.body') }, deps.onClick);
    } catch {
      // A missing notification server must never disturb the sync events.
    }
  };
}
