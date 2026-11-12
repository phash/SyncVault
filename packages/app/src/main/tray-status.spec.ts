// ---------------------------------------------------------------------------
// SyncVault — what the tray icon says about the backend
// ---------------------------------------------------------------------------
// Review 2026-11-12 #90: after a start in the tray the icon read "Bereit"
// while no engine ran — the explanation sat in a window nobody had opened.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, afterEach } from 'vitest';
import { createUnreachableGrace, trayStatusFor, UNREACHABLE_GRACE_MS } from './tray-status.js';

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

// Review of #90: the grace timer re-derived the elapsed time from Date.now()
// and could fire at 59 99x ms — the one-shot timer then said "Bereit" for
// good while the service stayed down.
describe('createUnreachableGrace', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports the grace as over when its timer fires, even if the clock reads less', () => {
    vi.useFakeTimers();
    let fired = 0;
    const grace = createUnreachableGrace(() => fired++);
    grace.onLinkState('unreachable');
    expect(grace.unreachableForMs()).toBe(0);
    // The timer fires a little before the wall clock says 60 s have passed.
    vi.setSystemTime(Date.now() - 5);
    vi.advanceTimersByTime(UNREACHABLE_GRACE_MS);
    expect(fired).toBe(1);
    expect(
      trayStatusFor({
        linkState: 'unreachable',
        activity: 'idle',
        startFailed: false,
        unreachableForMs: grace.unreachableForMs(),
      }).detailKey,
    ).toBe('tray.statusServiceUnreachable');
  });

  it('starts over on every link change and stops on a reachable link', () => {
    vi.useFakeTimers();
    let fired = 0;
    const grace = createUnreachableGrace(() => fired++);
    grace.onLinkState('unreachable');
    vi.advanceTimersByTime(UNREACHABLE_GRACE_MS);
    expect(grace.unreachableForMs()).toBe(UNREACHABLE_GRACE_MS);
    grace.onLinkState('paired');
    expect(grace.unreachableForMs()).toBe(0);
    grace.onLinkState('unreachable');
    vi.advanceTimersByTime(UNREACHABLE_GRACE_MS - 1);
    grace.onLinkState('paired');
    vi.advanceTimersByTime(10);
    expect(fired).toBe(1);
    expect(grace.unreachableForMs()).toBe(0);
  });
});
