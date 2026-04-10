// ---------------------------------------------------------------------------
// SyncVault — useWebSocket hook tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useWebSocket } from './useWebSocket.js';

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
    expect(WsSpy).toHaveBeenCalledWith('ws://localhost:7432/ws');
  });

  it('starts with isConnected=false', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());
    expect(result.current.isConnected).toBe(false);
  });

  it('sets isConnected=true when the open event fires', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.readyState = 1;
      mockWs.emit('open');
    });

    expect(result.current.isConnected).toBe(true);
  });

  it('sets isConnected=false when the close event fires', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.readyState = 1;
      mockWs.emit('open');
    });
    expect(result.current.isConnected).toBe(true);

    act(() => {
      mockWs.emit('close');
    });
    expect(result.current.isConnected).toBe(false);
  });

  it('handles job:progress message and populates jobProgress', async () => {
    const { result } = renderHook(() => useWebSocket());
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

    expect(result.current.lastEvent?.type).toBe('job:progress');
    expect(result.current.jobProgress.has('run-1')).toBe(true);
  });

  it('handles job:finished message and removes progress entry', async () => {
    const { result } = renderHook(() => useWebSocket());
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
    expect(result.current.lastEvent?.type).toBe('job:finished');
  });

  it('handles job:started message', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.emit('message', {
        data: JSON.stringify({ type: 'job:started', payload: { runId: 'run-1', jobId: 'job-1' } }),
      });
    });

    expect(result.current.lastEvent?.type).toBe('job:started');
  });

  it('handles job:error message', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'job:error',
          payload: { runId: 'run-1', jobId: 'job-1', message: 'disk full' },
        }),
      });
    });

    expect(result.current.lastEvent?.type).toBe('job:error');
  });

  it('handles service:status message', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.emit('message', {
        data: JSON.stringify({ type: 'service:status', payload: { status: 'running' } }),
      });
    });

    expect(result.current.lastEvent?.type).toBe('service:status');
  });

  it('ignores malformed (non-JSON) messages without throwing', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.emit('message', { data: 'not valid json {{{' });
    });

    expect(result.current.lastEvent).toBeNull();
  });

  it('ignores messages with no type field', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.emit('message', { data: JSON.stringify({ noType: true }) });
    });

    expect(result.current.lastEvent).toBeNull();
  });

  it('ignores non-string message data', async () => {
    const { result } = renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());

    act(() => {
      mockWs.emit('message', { data: 42 });
    });

    expect(result.current.lastEvent).toBeNull();
  });

  it('reconnects after close with a delay', async () => {
    renderHook(() => useWebSocket());
    await act(() => vi.runAllTimersAsync());
    expect(WsSpy).toHaveBeenCalledTimes(1);

    // Trigger close → hook schedules reconnect
    act(() => {
      mockWs.emit('close');
    });

    // Advance past reconnect delay (5000 ms default)
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(WsSpy).toHaveBeenCalledTimes(2);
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
  // Auth token — appended as ?token=... query param to the WebSocket URL
  // -------------------------------------------------------------------------

  describe('auth token', () => {
    afterEach(() => {
      // Remove the window.syncvault stub between tests
      // (vi.unstubAllGlobals() in the outer afterEach already handles this,
      //  but be explicit to guard against leakage.)
      delete (globalThis as unknown as { window?: unknown }).window;
    });

    it('appends token query param to WS URL when getAuthToken resolves', async () => {
      vi.stubGlobal('window', {
        syncvault: {
          service: {
            getAuthToken: vi.fn().mockResolvedValue('test-ws-token'),
          },
        },
      });

      renderHook(() => useWebSocket());
      await act(() => vi.runAllTimersAsync());

      expect(WsSpy).toHaveBeenCalledWith('ws://localhost:7432/ws?token=test-ws-token');
    });

    it('opens WS without token when getAuthToken returns null', async () => {
      vi.stubGlobal('window', {
        syncvault: {
          service: {
            getAuthToken: vi.fn().mockResolvedValue(null),
          },
        },
      });

      renderHook(() => useWebSocket());
      await act(() => vi.runAllTimersAsync());

      expect(WsSpy).toHaveBeenCalledWith('ws://localhost:7432/ws');
    });

    it('URL-encodes the token before appending', async () => {
      vi.stubGlobal('window', {
        syncvault: {
          service: {
            getAuthToken: vi.fn().mockResolvedValue('token with spaces&symbols'),
          },
        },
      });

      renderHook(() => useWebSocket());
      await act(() => vi.runAllTimersAsync());

      expect(WsSpy).toHaveBeenCalledWith(
        'ws://localhost:7432/ws?token=token%20with%20spaces%26symbols',
      );
    });
  });
});
