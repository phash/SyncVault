// ---------------------------------------------------------------------------
// SyncVault — what the tray icon says about the backend
// ---------------------------------------------------------------------------
// The tray only knew the sync activity (idle / running / error). An app that
// started hidden in the tray with no engine behind it — start failed, service
// down, not paired — therefore read "Bereit". This decides the status from
// the link as well; the link state itself stays owned by auth-state.
// ---------------------------------------------------------------------------

import type { ServiceLinkState } from './auth-state.js';
import type { MainStringKey } from './main-i18n.js';
import type { TrayStatus } from './tray-manager.js';

/**
 * How long the service may be unreachable before the tray says so. Covers
 * the supervisor's first retries (2 / 5 / 10 / 30 s): an app that autostarts
 * a moment before the service must not flash an error at every logon.
 */
export const UNREACHABLE_GRACE_MS = 60_000;

export interface TrayStatusInput {
  linkState: ServiceLinkState;
  /** What the sync activity alone would show. */
  activity: TrayStatus;
  /** The embedded start (or the adoption of port 7432) failed. */
  startFailed: boolean;
  /** How long the link has been `unreachable`; 0 otherwise. */
  unreachableForMs: number;
}

export interface TrayStatusResult {
  status: TrayStatus;
  /** A specific text in place of the plain status word, or null. */
  detailKey: MainStringKey | null;
}

export function trayStatusFor(input: TrayStatusInput): TrayStatusResult {
  if (input.startFailed || input.linkState === 'foreign') {
    return { status: 'error', detailKey: 'tray.statusStartFailed' };
  }
  if (input.linkState === 'needs-pairing') {
    return { status: 'error', detailKey: 'tray.statusNeedsPairing' };
  }
  if (input.linkState === 'unreachable' && input.unreachableForMs >= UNREACHABLE_GRACE_MS) {
    return { status: 'error', detailKey: 'tray.statusServiceUnreachable' };
  }
  return { status: input.activity, detailKey: null };
}
