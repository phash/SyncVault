// ---------------------------------------------------------------------------
// SyncVault — useWebSocket hook tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useWebSocket, WS_COMMIT_INTERVAL_MS } from './useWebSocket.js';
import type { ServiceEvent } from './useWebSocket.js';

/** Render the hook and record every event delivered to a subscriber. */
function renderRecording(): {
  result: { current: ReturnType<typeof useWebSocket> };
  events: ServiceEvent[];
  unmount: () => void;
} {
  const events: ServiceEvent[] = [];
  const rendered = renderHook(() => useWebSocket());
  rendered.result.current.subscribe((e) => events.push(e));
  return { result: rendered.result, events, unmount: rendered.unmount };
}

// ---------------------------------------------------------------------------
// WebSocket mock helpers
// ---------------------------------------------------------------------------

interface MockWs {
  addEventListener: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  readyState: number;
  emit: (type: string, event?: unknown) => void;
}

function createMockWs(): MockWs {
  const listeners: Record<string, Array<(e?: unknown) => void>> = {};
  return {
    addEventListener: vi.fn((type: string, fn: (e?: unknown) => void) => {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    }),
    close: vi.fn(),
    readyState: 0,
    emit(type: string, event?: unknown): void {
      for (const fn of listeners[type] ?? []) fn(event);
    },
  };
}

/**
 * Review 2026-11-12 #24: progress and log frames render within
 * WS_COMMIT_INTERVAL_MS, not per frame. Advance past it before asserting.
 */
function flushFrames(): void {
  act(() => {
    vi.advanceTimersByTime(WS_COMMIT_INTERVAL_MS);
  });
}

/** What the service sends right after it accepted the token. */
const STATUS_MESSAGE = {
  data: JSON.stringify({ type: 'service:status', payload: { running: true, activeJobs: [] } }),
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('useWebSocket', () => {
  let mockWs: MockWs;
  let WsSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    mockWs = createMockWs();

    // Must use a named regular function (not arrow) so Vitest allows `new`
    WsSpy = vi.fn(function MockWebSocket(this: object) {
      Object.assign(this, mockWs);
    });
    vi.stubGlobal('WebSocket', WsSpy);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('does not create a WebSocket immediately (deferred connect)', () => {
    renderHook(() => useWebSocket());
    expect(WsSpy).not.toHaveBeenCalled();
  });

  it('creates a WebSocket after the initial timer fires', async () => {
    renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());
    expect(WsSpy).toHaveBeenCalledWith('ws://127.0.0.1:7432/ws');
  });

  it('starts with isConnected=false', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());
    expect(result.current.isConnected).toBe(false);
  });

  // Review 2026-11-12 #28/#101: the server accepts the upgrade first and only
  // then checks the token (close 4401). "Connected" is the first message.
  it('does not report connected before the first message of the server', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.readyState = 1;
      mockWs.emit('open');
    });
    expect(result.current.isConnected).toBe(false);

    act(() => mockWs.emit('message', STATUS_MESSAGE));
    expect(result.current.isConnected).toBe(true);
  });

  it('sets isConnected=false when the close event fires', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.readyState = 1;
      mockWs.emit('open');
      mockWs.emit('message', STATUS_MESSAGE);
    });
    expect(result.current.isConnected).toBe(true);

    act(() => {
      mockWs.emit('close');
    });
    expect(result.current.isConnected).toBe(false);
  });

  it('handles job:progress message and populates jobProgress', async () => {
    const { result, events } = renderRecording();
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'job:progress',
          payload: {
            runId: 'run-1',
            jobId: 'job-1',
            filesScanned: 10,
            filesCopied: 5,
            filesDeleted: 0,
            filesSkipped: 5,
            bytesTotal: 1000,
            bytesCopied: 500,
            currentFile: 'test.txt',
            estimatedSecondsRemaining: 10,
          },
        }),
      });
    });

    expect(events.at(-1)?.type).toBe('job:progress');
    flushFrames();
    expect(result.current.jobProgress.has('run-1')).toBe(true);
  });

  it('handles job:finished message and removes progress entry', async () => {
    const { result, events } = renderRecording();
    await act(() => vi.runAllTimersAsync());

    // Seed a progress entry
    act(() => {
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'job:progress',
          payload: {
            runId: 'run-1',
            jobId: 'job-1',
            filesScanned: 10,
            filesCopied: 5,
            filesDeleted: 0,
            filesSkipped: 5,
            bytesTotal: 1000,
            bytesCopied: 500,
            currentFile: '',
            estimatedSecondsRemaining: 0,
          },
        }),
      });
    });
    flushFrames();
    expect(result.current.jobProgress.has('run-1')).toBe(true);

    act(() => {
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'job:finished',
          payload: { runId: 'run-1', jobId: 'job-1', status: 'success' },
        }),
      });
    });

    expect(result.current.jobProgress.has('run-1')).toBe(false);
    expect(events.at(-1)?.type).toBe('job:finished');
  });

  it('handles job:started message', async () => {
    const { events } = renderRecording();
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.emit('message', {
        data: JSON.stringify({ type: 'job:started', payload: { runId: 'run-1', jobId: 'job-1' } }),
      });
    });

    expect(events.at(-1)?.type).toBe('job:started');
  });

  it('handles job:error message', async () => {
    const { events } = renderRecording();
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'job:error',
          payload: { runId: 'run-1', jobId: 'job-1', message: 'disk full' },
        }),
      });
    });

    expect(events.at(-1)?.type).toBe('job:error');
  });

  it('handles service:status message', async () => {
    const { events } = renderRecording();
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.emit('message', {
        data: JSON.stringify({ type: 'service:status', payload: { status: 'running' } }),
      });
    });

    expect(events.at(-1)?.type).toBe('service:status');
  });

  it('ignores malformed (non-JSON) messages without throwing', async () => {
    const { events } = renderRecording();
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.emit('message', { data: 'not valid json {{{' });
    });

    expect(events).toHaveLength(0);
  });

  it('ignores messages with no type field', async () => {
    const { events } = renderRecording();
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.emit('message', { data: JSON.stringify({ noType: true }) });
    });

    expect(events).toHaveLength(0);
  });

  it('ignores non-string message data', async () => {
    const { events } = renderRecording();
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.emit('message', { data: 42 });
    });

    expect(events).toHaveLength(0);
  });

  it('reconnects after close with a delay', async () => {
    renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());
    expect(WsSpy).toHaveBeenCalledTimes(1);

    // Trigger close → hook schedules reconnect
    act(() => {
      mockWs.emit('close');
    });

    // The first retry comes after one second, not five (#28).
    await act(() => vi.advanceTimersByTimeAsync(900));
    expect(WsSpy).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(WsSpy).toHaveBeenCalledTimes(2);
  });

  describe('reconnect (Review 2026-11-12 #28/#101)', () => {
    it('a socket the server rejects (open, then close 4401) never reports connected', async () => {
      const seen: boolean[] = [];
      renderHook(() => {
        const value = useWebSocket();
        seen.push(value.isConnected);
        return value;
      });
      await act(() => vi.runAllTimersAsync());

      act(() => {
        mockWs.emit('open');
        mockWs.emit('close', { code: 4401 });
      });

      expect(seen).not.toContain(true);
    });

    it('backs off while connects are rejected', async () => {
      renderHook(() => useWebSocket());
      await act(() => vi.runAllTimersAsync());
      const reject = (): void => {
        act(() => {
          mockWs.emit('open');
          mockWs.emit('close', { code: 4401 });
        });
      };

      reject();
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(WsSpy).toHaveBeenCalledTimes(2);

      // Second rejection: the wait has doubled.
      reject();
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(WsSpy).toHaveBeenCalledTimes(2);
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(WsSpy).toHaveBeenCalledTimes(3);
    });

    it('never waits longer than 30 seconds', async () => {
      renderHook(() => useWebSocket());
      await act(() => vi.runAllTimersAsync());
      for (let i = 0; i < 12; i++) {
        act(() => mockWs.emit('close'));
        await act(() => vi.advanceTimersByTimeAsync(30_000));
      }
      expect(WsSpy).toHaveBeenCalledTimes(13);
    });

    it('starts again at one second after a real connection', async () => {
      renderHook(() => useWebSocket());
      await act(() => vi.runAllTimersAsync());
      // Two rejected connects push the wait up to four seconds …
      for (let i = 0; i < 2; i++) {
        act(() => mockWs.emit('close'));
        await act(() => vi.advanceTimersByTimeAsync(2_000));
      }
      expect(WsSpy).toHaveBeenCalledTimes(3);

      // … a connection that carries a message resets it.
      act(() => {
        mockWs.emit('open');
        mockWs.emit('message', STATUS_MESSAGE);
        mockWs.emit('close');
      });
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(WsSpy).toHaveBeenCalledTimes(4);
    });

    it('reconnects at once when the service reports that it started', async () => {
      let ready: (result: { success: boolean }) => void = () => undefined;
      vi.stubGlobal('syncvault', {
        service: {
          getAuthToken: vi.fn().mockResolvedValue(null),
          onReady: (cb: (result: { success: boolean }) => void) => {
            ready = cb;
            return (): void => undefined;
          },
        },
      });
      renderHook(() => useWebSocket());
      await act(() => vi.runAllTimersAsync());
      // Push the wait up so that "at once" cannot be the timer.
      for (let i = 0; i < 3; i++) {
        act(() => mockWs.emit('close'));
        await act(() => vi.advanceTimersByTimeAsync(4_000));
      }
      expect(WsSpy).toHaveBeenCalledTimes(4);
      act(() => mockWs.emit('close'));

      await act(async () => {
        ready({ success: true });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(WsSpy).toHaveBeenCalledTimes(5);

      // The pending timer is gone: no second socket for the same wait.
      await act(() => vi.advanceTimersByTimeAsync(8_000));
      expect(WsSpy).toHaveBeenCalledTimes(5);
    });

    it('does not reconnect when the start failed', async () => {
      let ready: (result: { success: boolean }) => void = () => undefined;
      vi.stubGlobal('syncvault', {
        service: {
          getAuthToken: vi.fn().mockResolvedValue(null),
          onReady: (cb: (result: { success: boolean }) => void) => {
            ready = cb;
            return (): void => undefined;
          },
        },
      });
      renderHook(() => useWebSocket());
      await act(() => vi.runAllTimersAsync());
      act(() => mockWs.emit('close'));

      await act(async () => {
        ready({ success: false });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(WsSpy).toHaveBeenCalledTimes(1);
    });

    it('reconnects at once when the link to the service is back', async () => {
      let linkChanged: (state: string) => void = () => undefined;
      const off = vi.fn();
      vi.stubGlobal('syncvault', {
        service: {
          getAuthToken: vi.fn().mockResolvedValue('tok'),
          onLinkChanged: (cb: (state: string) => void) => {
            linkChanged = cb;
            return off;
          },
        },
      });
      const { unmount } = renderHook(() => useWebSocket());
      await act(() => vi.runAllTimersAsync());
      act(() => mockWs.emit('close'));

      // Still unusable: nothing to connect to.
      await act(async () => {
        linkChanged('needs-pairing');
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(WsSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        linkChanged('paired');
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(WsSpy).toHaveBeenCalledTimes(2);

      unmount();
      expect(off).toHaveBeenCalled();
    });

    it('opens no second socket while one is connected or connecting', async () => {
      let linkChanged: (state: string) => void = () => undefined;
      vi.stubGlobal('syncvault', {
        service: {
          getAuthToken: vi.fn().mockResolvedValue('tok'),
          onLinkChanged: (cb: (state: string) => void) => {
            linkChanged = cb;
            return (): void => undefined;
          },
        },
      });
      renderHook(() => useWebSocket());
      await act(() => vi.runAllTimersAsync());
      act(() => {
        mockWs.emit('open');
        mockWs.emit('message', STATUS_MESSAGE);
      });

      await act(async () => {
        linkChanged('paired');
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(WsSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('closes the WebSocket on unmount', async () => {
    const { unmount } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.readyState = 1;
      mockWs.emit('open');
    });

    unmount();
    expect(mockWs.close).toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // APP-12 — synchronous subscriber API (no single-slot lastEvent)
  // -------------------------------------------------------------------------

  it('delivers EVERY event of a batch to subscribers, in order (APP-12)', async () => {
    const { events } = renderRecording();
    await act(() => vi.runAllTimersAsync());

    // Two messages in the same act() → React batches the state updates. A
    // single `lastEvent` slot only ever showed the second one.
    act(() => {
      mockWs.emit('message', {
        data: JSON.stringify({ type: 'job:started', payload: { runId: 'r1', jobId: 'j1' } }),
      });
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'job:finished',
          payload: { runId: 'r1', jobId: 'j1', status: 'success' },
        }),
      });
    });

    expect(events.map((e) => e.type)).toEqual(['job:started', 'job:finished']);
  });

  it('stops delivering after unsubscribe', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());
    const listener = vi.fn();
    const unsubscribe = result.current.subscribe(listener);
    unsubscribe();
    act(() => {
      mockWs.emit('message', {
        data: JSON.stringify({ type: 'job:started', payload: { runId: 'r1', jobId: 'j1' } }),
      });
    });
    expect(listener).not.toHaveBeenCalled();
  });

  it('a throwing subscriber does not starve the others', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());
    const good = vi.fn();
    result.current.subscribe(() => {
      throw new Error('boom');
    });
    result.current.subscribe(good);
    act(() => {
      mockWs.emit('message', {
        data: JSON.stringify({ type: 'job:started', payload: { runId: 'r1', jobId: 'j1' } }),
      });
    });
    expect(good).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // APP-5 — progress entries must not outlive their run
  // -------------------------------------------------------------------------

  function progressMessage(runId: string): { data: string } {
    return {
      data: JSON.stringify({
        type: 'job:progress',
        payload: {
          runId,
          currentFile: 'a.txt',
          filesTotal: 2,
          filesCopied: 1,
          bytesTotal: 10,
          bytesCopied: 5,
          bytesPerSecond: 0,
        },
      }),
    };
  }

  it.each([
    ['job:error', { runId: 'run-1', jobId: 'job-1', error: 'disk full' }],
    ['job:paused', { runId: 'run-1', jobId: 'job-1' }],
  ])('removes the progress entry on %s (APP-5)', async (type, payload) => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());
    act(() => mockWs.emit('message', progressMessage('run-1')));
    flushFrames();
    expect(result.current.jobProgress.has('run-1')).toBe(true);

    act(() => mockWs.emit('message', { data: JSON.stringify({ type, payload }) }));
    expect(result.current.jobProgress.has('run-1')).toBe(false);
  });

  // Review 2026-11-12 #7: a progress frame that arrives after the run ended
  // (a copy in flight at the cancel) brought the run back as "running".
  it('ignores job:progress of a run that already finished', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());
    act(() => mockWs.emit('message', progressMessage('run-1')));
    act(() =>
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'job:finished',
          payload: { runId: 'run-1', jobId: 'job-1', status: 'cancelled' },
        }),
      }),
    );
    act(() => mockWs.emit('message', progressMessage('run-1')));
    flushFrames();
    expect(result.current.jobProgress.size).toBe(0);
  });

  it('shows progress again for a run that was paused and resumed', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());
    const send = (type: string): void =>
      mockWs.emit('message', {
        data: JSON.stringify({ type, payload: { runId: 'run-1', jobId: 'job-1' } }),
      });
    act(() => mockWs.emit('message', progressMessage('run-1')));
    act(() => send('job:paused'));
    act(() => send('job:resumed'));
    act(() => mockWs.emit('message', progressMessage('run-1')));
    flushFrames();
    expect(result.current.jobProgress.has('run-1')).toBe(true);
  });

  it('clears stale progress when the connection drops (APP-5)', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());
    act(() => {
      mockWs.readyState = 1;
      mockWs.emit('open');
    });
    act(() => mockWs.emit('message', progressMessage('run-1')));
    flushFrames();
    expect(result.current.jobProgress.size).toBe(1);

    // A run that finished while we were disconnected never sends its
    // job:finished to us — the bar would spin forever.
    act(() => mockWs.emit('close'));
    expect(result.current.jobProgress.size).toBe(0);
  });

  // -------------------------------------------------------------------------
  // APP-18 — workflow tracker lives in the connection (survives navigation)
  // -------------------------------------------------------------------------

  it('tracks workflow step events in workflowRuns', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());
    act(() => {
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'step:started',
          payload: {
            runId: 'wf-run-1',
            workflowId: 'wf-1',
            stepId: 's1',
            stepType: 'source',
            stepIndex: 0,
            totalSteps: 1,
          },
        }),
      });
    });
    expect(result.current.workflowRuns.get('wf-run-1')?.workflowId).toBe('wf-1');
  });

  // F7: a reload during a long copy step joins the run mid-step; the connect
  // snapshot names the workflow, a running sync job is told apart by its
  // job:* events.
  it('attributes a workflow run joined mid-step from the connect snapshot', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());
    act(() => {
      mockWs.emit('open');
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'service:status',
          payload: { running: true, activeJobs: ['job-1', 'wf-1'] },
        }),
      });
      mockWs.emit('message', {
        data: JSON.stringify({ type: 'job:started', payload: { runId: 'jr', jobId: 'job-1' } }),
      });
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'step:progress',
          payload: { runId: 'wr', stepId: 'copy', filesCopied: 1, filesTotal: 9, currentFile: 'x' },
        }),
      });
    });
    flushFrames();
    expect(result.current.workflowRuns.get('wr')?.workflowId).toBe('wf-1');
    expect(result.current.workflowRuns.get('wr')?.isRunning).toBe(true);
  });

  // Review 2026-11-12 #46: an executor that threw sends only workflow:finished.
  it('ends a workflow run on workflow:finished without run:summary', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());
    const msg = (type: string, payload: unknown): { data: string } => ({
      data: JSON.stringify({ type, payload }),
    });
    const summary = {
      runId: 'wr',
      workflowId: 'wf-1',
      success: false,
      durationMs: 1,
      filesScanned: 0,
      filesCopied: 0,
      bytesTransferred: 0,
      throughputBytes: 0,
      errors: 1,
      skipped: 0,
      stepResults: [],
    };
    act(() => {
      mockWs.emit('open');
      mockWs.emit('message', msg('service:status', { running: true, activeJobs: ['wf-1'] }));
      mockWs.emit(
        'message',
        msg('step:started', {
          runId: 'wr',
          workflowId: 'wf-1',
          stepId: 's1',
          stepType: 'source',
          stepIndex: 0,
          totalSteps: 1,
        }),
      );
      mockWs.emit(
        'message',
        msg('workflow:finished', {
          workflowId: 'wf-1',
          runId: 'wr',
          status: 'error',
          cancelled: false,
          summary,
        }),
      );
      // An orphan step event afterwards is no longer attributed to wf-1.
      mockWs.emit(
        'message',
        msg('step:progress', {
          runId: 'other',
          stepId: 'x',
          filesCopied: 0,
          filesTotal: 1,
          currentFile: '',
        }),
      );
    });
    flushFrames();
    expect(result.current.workflowRuns.get('wr')?.isRunning).toBe(false);
    expect(result.current.workflowRuns.get('wr')?.summary).toEqual(summary);
    expect(result.current.workflowRuns.get('other')?.workflowId).toBe('');
  });

  // A workflow whose run:summary was lost while disconnected must not show
  // "running" (and a Stop button) forever; the service's connect snapshot
  // (`service:status`) decides what is really still running.
  it('settles workflow runs on close and re-syncs them from the connect snapshot', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());
    const startedMsg = (runId: string, workflowId: string): { data: string } => ({
      data: JSON.stringify({
        type: 'step:started',
        payload: {
          runId,
          workflowId,
          stepId: 's1',
          stepType: 'source',
          stepIndex: 0,
          totalSteps: 1,
        },
      }),
    });
    act(() => {
      mockWs.emit('open');
      mockWs.emit('message', startedMsg('run-a', 'wf-a'));
      mockWs.emit('message', startedMsg('run-b', 'wf-b'));
    });
    expect(result.current.workflowRuns.get('run-a')?.isRunning).toBe(true);

    act(() => mockWs.emit('close'));
    expect(result.current.workflowRuns.get('run-a')?.isRunning).toBe(false);
    expect(result.current.workflowRuns.get('run-b')?.isRunning).toBe(false);

    // Reconnect: the service says only wf-b is still executing.
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    act(() => {
      mockWs.emit('open');
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'service:status',
          payload: { running: true, activeJobs: ['wf-b'] },
        }),
      });
    });
    expect(result.current.workflowRuns.get('run-a')?.isRunning).toBe(false);
    expect(result.current.workflowRuns.get('run-b')?.isRunning).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Auth token — appended as ?token=... query param to the WebSocket URL
  // -------------------------------------------------------------------------

  describe('auth token', () => {
    // TST-29: stub the preload bridge, never `window` itself — replacing
    // jsdom's window with a plain object drops `document` and breaks every
    // testing-library query. The outer `vi.unstubAllGlobals()` removes it.

    it('appends token query param to WS URL when getAuthToken resolves', async () => {
      vi.stubGlobal('syncvault', {
        service: {
          getAuthToken: vi.fn().mockResolvedValue('test-ws-token'),
        },
      });

      renderHook(() => useWebSocket());
      await act(() => vi.runAllTimersAsync());

      expect(WsSpy).toHaveBeenCalledWith('ws://127.0.0.1:7432/ws?token=test-ws-token');
    });

    it('opens WS without token when getAuthToken returns null', async () => {
      vi.stubGlobal('syncvault', {
        service: {
          getAuthToken: vi.fn().mockResolvedValue(null),
        },
      });

      renderHook(() => useWebSocket());
      await act(() => vi.runAllTimersAsync());

      expect(WsSpy).toHaveBeenCalledWith('ws://127.0.0.1:7432/ws');
    });

    it('URL-encodes the token before appending', async () => {
      vi.stubGlobal('syncvault', {
        service: {
          getAuthToken: vi.fn().mockResolvedValue('token with spaces&symbols'),
        },
      });

      renderHook(() => useWebSocket());
      await act(() => vi.runAllTimersAsync());

      expect(WsSpy).toHaveBeenCalledWith(
        'ws://127.0.0.1:7432/ws?token=token%20with%20spaces%26symbols',
      );
    });
  });
});
