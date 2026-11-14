// ---------------------------------------------------------------------------
// SyncVault — a run status as glyph + words (never colour alone)
// ---------------------------------------------------------------------------
// Shared by the Verlauf table, the Dashboard rows and the run log header, so
// every place names a status the same way.
// ---------------------------------------------------------------------------

import { RunStatus } from '@syncvault/core';

/** The glyph shown (aria-hidden) before the status word. */
export function runStatusIcon(status: RunStatus): string {
  switch (status) {
    case RunStatus.Running:
      return '\u25B6';
    case RunStatus.Success:
      return '\u2713';
    case RunStatus.Warning:
      return '\u26A0';
    case RunStatus.Error:
      return '\u2717';
    case RunStatus.Cancelled:
      return '\u2014';
    case RunStatus.Skipped:
      return '\u21B7';
    case RunStatus.Paused:
      return '\u23F8';
    default:
      return '\u25CB';
  }
}

/** The last part of the `jobs.*` key that names the status. */
export function runStatusI18nKey(status: RunStatus): string {
  switch (status) {
    case RunStatus.Running:
      return 'running';
    case RunStatus.Success:
      return 'success';
    case RunStatus.Warning:
      return 'warning';
    case RunStatus.Error:
      return 'error';
    case RunStatus.Cancelled:
      return 'cancelled';
    case RunStatus.Skipped:
      return 'skipped';
    case RunStatus.Paused:
      return 'paused';
    default:
      return 'idle';
  }
}

/** The full i18n key of the status word, e.g. `jobs.warning`. */
export function runStatusLabelKey(status: RunStatus): string {
  return `jobs.${runStatusI18nKey(status)}`;
}
