// ---------------------------------------------------------------------------
// SyncVault — useEventRefresh: coalesced, retried refresh on service events
// ---------------------------------------------------------------------------
// Review 2026-11-12 #58: every event started a full 4-request reload. A batch
// of runs used up the app's own 100/min bucket, and the last refresh failed
// with 429 — silently, so the page kept the pre-finish state.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import React from 'react';
import { useEventRefresh, isRunListRefreshEvent } from './useEventRefresh.js';
import type { ServiceEvent } from './useWebSocket.js';
import {
  createFakeWebSocket,
  FakeWebSocketProvider,
  type FakeWebSocket,
} from '../test-utils/fake-web-socket.js';

let socket: FakeWebSocket;

function Probe({
  load,
  opts,
}: {
  load: () => Promise<boolean>;
  opts?: Parameters<typeof useEventRefresh>[2];
}): React.JSX.Element {
  useEventRefresh(load, isRunListRefreshEvent, opts);
  return <div />;
}

function renderProbe(
  load: () => Promise<boolean>,
  opts?: Parameters<typeof useEventRefresh>[2],
): { unmount: () => void } {
  return render(
    <FakeWebSocketProvider socket={socket}>
      <Probe load={load} opts={opts} />
    </FakeWebSocketProvider>,
  );
}

const finished = (runId: string): ServiceEvent => ({
  type: 'job:finished',
  payload: { runId, jobId: 'j', status: 'success' },
});

const summary = {
  runId: 'wr',
  workflowId: 'wf',
  success: true,
  durationMs: 1,
  filesScanned: 0,
  filesCopied: 0,
  bytesTransferred: 0,
  throughputBytes: 0,
  errors: 0,
  skipped: 0,
  stepResults: [],
};

/** Advance fake time and let resolved promises settle in between. */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('useEventRefresh (#58)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    socket = createFakeWebSocket();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('merges the events of one moment into one load', async () => {
    const load = vi.fn(() => Promise.resolve(true));
    renderProbe(load);
    socket.emit(
      { type: 'run:summary', payload: summary },
      {
        type: 'workflow:finished',
        payload: { workflowId: 'wf', runId: 'wr', status: 'success', cancelled: false, summary },
      },
    );
    expect(load).not.toHaveBeenCalled();
    await advance(250);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('ignores events that do not make the run list stale', async () => {
    const load = vi.fn(() => Promise.resolve(true));
    renderProbe(load);
    socket.emit({
      type: 'job:progress',
      payload: {
        runId: 'r',
        currentFile: '',
        filesTotal: 1,
        filesCopied: 0,
        bytesTotal: 1,
        bytesCopied: 0,
        bytesPerSecond: 0,
      },
    });
    await advance(1_000);
    expect(load).not.toHaveBeenCalled();
  });

  it('a burst of events gives few loads, and the last one starts after the last event', async () => {
    const starts: number[] = [];
    const load = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          starts.push(Date.now());
          setTimeout(() => resolve(true), 400);
        }),
    );
    renderProbe(load);
    let lastEventAt = 0;
    for (let i = 0; i < 20; i++) {
      socket.emit(finished(`r${i}`));
      lastEventAt = Date.now();
      await advance(50);
    }
    await advance(2_000);
    expect(load.mock.calls.length).toBeLessThanOrEqual(3);
    expect(starts[starts.length - 1]).toBeGreaterThan(lastEventAt);
  });

  it('an event during a load gives exactly one follow-up load', async () => {
    let release: (ok: boolean) => void = () => {};
    const load = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    );
    // The gap between loads (#17) has its own tests below.
    renderProbe(load, { minIntervalMs: 0 });
    socket.emit(finished('a'));
    await advance(250);
    expect(load).toHaveBeenCalledTimes(1);
    socket.emit(finished('b'));
    socket.emit(finished('c'));
    await advance(1_000);
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => {
      release(true);
      await Promise.resolve();
    });
    await advance(250);
    expect(load).toHaveBeenCalledTimes(2);
    await act(async () => {
      release(true);
      await Promise.resolve();
    });
    await advance(5_000);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('retries a failed load, stops once it succeeds, and gives up after maxRetries', async () => {
    const results = [false, true];
    const load = vi.fn(() => Promise.resolve(results.shift() ?? true));
    renderProbe(load, { retryMs: 5_000, maxRetries: 3 });
    socket.emit(finished('a'));
    await advance(250);
    expect(load).toHaveBeenCalledTimes(1);
    await advance(5_000);
    expect(load).toHaveBeenCalledTimes(2);
    await advance(30_000);
    expect(load).toHaveBeenCalledTimes(2);

    const failing = vi.fn(() => Promise.resolve(false));
    socket = createFakeWebSocket();
    renderProbe(failing, { retryMs: 5_000, maxRetries: 3 });
    socket.emit(finished('x'));
    await advance(250 + 4 * 5_000 + 1_000);
    expect(failing).toHaveBeenCalledTimes(4);
  });

  it('a rejected load counts as failed', async () => {
    const load = vi
      .fn<() => Promise<boolean>>()
      .mockRejectedValueOnce(new Error('429'))
      .mockResolvedValue(true);
    renderProbe(load, { retryMs: 1_000, minIntervalMs: 0 });
    socket.emit(finished('a'));
    await advance(250);
    await advance(1_000);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('does not load after unmount', async () => {
    const load = vi.fn(() => Promise.resolve(true));
    const { unmount } = renderProbe(load);
    socket.emit(finished('a'));
    unmount();
    await advance(1_000);
    expect(load).not.toHaveBeenCalled();
  });
});

// Review 2026-11-12 #12: a Sicherung appears in the run lists the moment the
// service registered it, not after its drive probe.
describe('isRunListRefreshEvent — workflow:started (#12)', () => {
  it('reloads the run list when a workflow run starts', () => {
    expect(
      isRunListRefreshEvent({
        type: 'workflow:started',
        payload: { workflowId: 'wf', runId: 'r', origin: 'manual' },
      }),
    ).toBe(true);
  });
});

// Review 2026-11-12 #17: events spread out over a minute each started their
// own 4-request reload — the shared 100/min bucket ran out. Loads now keep a
// minimum gap, and a hidden window only notes that it is stale.
describe('useEventRefresh — spread events and a hidden window (#17)', () => {
  function setVisibility(state: 'visible' | 'hidden'): void {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    socket = createFakeWebSocket();
    setVisibility('visible');
  });
  afterEach(() => {
    vi.useRealTimers();
    setVisibility('visible');
  });

  it('events 400 ms apart are throttled, and the last load follows the last event', async () => {
    const starts: number[] = [];
    const load = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          starts.push(Date.now());
          setTimeout(() => resolve(true), 50);
        }),
    );
    renderProbe(load);
    let lastEventAt = 0;
    for (let i = 0; i < 20; i++) {
      socket.emit(finished(`r${i}`));
      lastEventAt = Date.now();
      await advance(400);
    }
    await advance(5_000);
    expect(load.mock.calls.length).toBeLessThanOrEqual(Math.ceil(8_000 / 2_000) + 1);
    expect(starts[starts.length - 1]).toBeGreaterThan(lastEventAt);
  });

  it('a hidden window does not load; showing it loads once', async () => {
    const load = vi.fn(() => Promise.resolve(true));
    renderProbe(load);
    setVisibility('hidden');
    for (let i = 0; i < 10; i++) {
      socket.emit(finished(`r${i}`));
      await advance(400);
    }
    await advance(5_000);
    expect(load).not.toHaveBeenCalled();
    setVisibility('visible');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await advance(5_000);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('showing the window without a missed event loads nothing', async () => {
    const load = vi.fn(() => Promise.resolve(true));
    renderProbe(load);
    setVisibility('hidden');
    await advance(1_000);
    setVisibility('visible');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await advance(5_000);
    expect(load).not.toHaveBeenCalled();
  });

  it('after unmount, showing the window loads nothing', async () => {
    const load = vi.fn(() => Promise.resolve(true));
    const { unmount } = renderProbe(load);
    setVisibility('hidden');
    socket.emit(finished('r1'));
    unmount();
    setVisibility('visible');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    await advance(5_000);
    expect(load).not.toHaveBeenCalled();
  });
});
