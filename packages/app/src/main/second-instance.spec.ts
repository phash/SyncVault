// ---------------------------------------------------------------------------
// SyncVault — a second launch while the first instance is quitting
// ---------------------------------------------------------------------------
// Review 2026-11-12 #88: the quitting instance still holds the single-instance
// lock while it drains (up to 15 s). A launch in that window exited silently,
// the old instance revealed a window that was about to close — and afterwards
// SyncVault was not running although the user had just started it.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import {
  createQuitContinuation,
  decideSecondInstance,
  secondInstanceRelaunchArgs,
} from './second-instance.js';

describe('decideSecondInstance', () => {
  it('reveals the window of a running app', () => {
    expect(decideSecondInstance({ isQuitting: false })).toBe('reveal');
  });

  it('starts again after the quit when the app is on its way out', () => {
    expect(decideSecondInstance({ isQuitting: true })).toBe('relaunch-after-quit');
  });
});

describe('secondInstanceRelaunchArgs', () => {
  it('drops the autostart marker so the new app shows its window', () => {
    expect(secondInstanceRelaunchArgs(['SyncVault.exe', '--autostart', '--x'], [])).toEqual([
      '--x',
    ]);
  });

  it('carries the deep link of the SECOND launch, not the one that started the old app', () => {
    expect(
      secondInstanceRelaunchArgs(
        ['SyncVault.exe', '--autostart', 'syncvault://open/old'],
        ['SyncVault.exe', 'syncvault://open/jobs'],
      ),
    ).toEqual(['syncvault://open/jobs']);
  });
});

describe('createQuitContinuation', () => {
  function harness(over: { update?: boolean; sessionEnd?: boolean } = {}) {
    const order: string[] = [];
    const relaunch = vi.fn(() => order.push('relaunch'));
    const quit = vi.fn(() => order.push('quit'));
    const continuation = createQuitContinuation({
      relaunch,
      quit,
      isUpdateInstall: () => over.update ?? false,
      isSessionEnd: () => over.sessionEnd ?? false,
    });
    return { continuation, relaunch, quit, order };
  }

  it('just quits when nobody asked for the app again', () => {
    const h = harness();
    h.continuation.finish();
    expect(h.order).toEqual(['quit']);
  });

  it('schedules the relaunch before the quit', () => {
    const h = harness();
    h.continuation.requestRelaunch(['--x']);
    h.continuation.finish();
    expect(h.relaunch).toHaveBeenCalledWith(['--x']);
    expect(h.order).toEqual(['relaunch', 'quit']);
  });

  it('never relaunches under a running installer', () => {
    const h = harness({ update: true });
    h.continuation.requestRelaunch([]);
    h.continuation.finish();
    expect(h.order).toEqual(['quit']);
  });

  it('never relaunches while Windows ends the session', () => {
    const h = harness({ sessionEnd: true });
    h.continuation.requestRelaunch([]);
    h.continuation.finish();
    expect(h.order).toEqual(['quit']);
  });

  it('a relaunch that throws does not stop the quit', () => {
    const quit = vi.fn();
    const continuation = createQuitContinuation({
      relaunch: () => {
        throw new Error('x');
      },
      quit,
      isUpdateInstall: () => false,
      isSessionEnd: () => false,
    });
    continuation.requestRelaunch([]);
    continuation.finish();
    expect(quit).toHaveBeenCalled();
  });
});
