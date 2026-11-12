// ---------------------------------------------------------------------------
// SyncVault — what the tray icon says about the backend
// ---------------------------------------------------------------------------
// Review 2026-11-12 #90: after a start in the tray the icon read "Bereit"
// while no engine ran — the explanation sat in a window nobody had opened.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { trayStatusFor, UNREACHABLE_GRACE_MS } from './tray-status.js';

const base = { startFailed: false, unreachableForMs: 0 } as const;

describe('trayStatusFor', () => {
  it.each(['embedded', 'paired'] as const)('%s passes the sync activity through', (linkState) => {
    for (const activity of ['idle', 'running', 'error'] as const) {
      expect(trayStatusFor({ ...base, linkState, activity })).toEqual({
        status: activity,
        detailKey: null,
      });
    }
  });

  it('a short "unreachable" at logon is not an error', () => {
    expect(
      trayStatusFor({
        linkState: 'unreachable',
        activity: 'idle',
        startFailed: false,
        unreachableForMs: UNREACHABLE_GRACE_MS - 1,
      }),
    ).toEqual({ status: 'idle', detailKey: null });
  });

  it('a service that stays unreachable is an error with its own text', () => {
    expect(
      trayStatusFor({
        linkState: 'unreachable',
        activity: 'idle',
        startFailed: false,
        unreachableForMs: UNREACHABLE_GRACE_MS,
      }),
    ).toEqual({ status: 'error', detailKey: 'tray.statusServiceUnreachable' });
  });

  it('needs-pairing is shown at once', () => {
    expect(trayStatusFor({ ...base, linkState: 'needs-pairing', activity: 'idle' })).toEqual({
      status: 'error',
      detailKey: 'tray.statusNeedsPairing',
    });
  });

  it('a failed start is an error even while the activity says idle', () => {
    expect(
      trayStatusFor({
        linkState: 'embedded',
        activity: 'idle',
        startFailed: true,
        unreachableForMs: 0,
      }),
    ).toEqual({ status: 'error', detailKey: 'tray.statusStartFailed' });
    expect(trayStatusFor({ ...base, linkState: 'foreign', activity: 'running' })).toEqual({
      status: 'error',
      detailKey: 'tray.statusStartFailed',
    });
  });
});
