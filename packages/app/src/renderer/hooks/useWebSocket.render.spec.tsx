// ---------------------------------------------------------------------------
// SyncVault — how often the shared WebSocket state re-renders its consumers
// ---------------------------------------------------------------------------
// Review 2026-11-12 #24: one context value carried everything, so the
// Sidebar, the current page and every useServiceEvents host re-rendered on
// every progress/log frame, and a per-file step:log flood ran one render per
// frame. Review 2026-11-12 #130: a window hidden in the tray kept rendering
// every frame. The provider tree is rendered inline (no `wrapper`), so a
// re-render never remounts the probes.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act } from '@testing-library/react';
import { WebSocketProvider } from '../context/WebSocketContext.js';
import {
  useServiceEvents,
  useWebSocket,
  useWebSocketStatus,
  useWorkflowRuns,
  WS_COMMIT_INTERVAL_MS,
} from './useWebSocket.js';
import type { UseWebSocketReturn, WebSocketStatus } from './useWebSocket.js';

interface MockWs {
  addEventListener: (type: string, fn: (e?: unknown) => void) => void;
  close: () => void;
  emit: (type: string, event?: unknown) => void;
}

function createMockWs(): MockWs {
  const listeners: Record<string, Array<(e?: unknown) => void>> = {};
  return {
    addEventListener: (type, fn) => {
      (listeners[type] ??= []).push(fn);
    },
    close: () => {},
    emit(type, event) {
      for (const fn of listeners[type] ?? []) fn(event);
    },
  };
}

const msg = (type: string, payload: unknown): { data: string } => ({
  data: JSON.stringify({ type, payload }),
});

const progressFrame = (runId: string, filesCopied: number): { data: string } =>
  msg('job:progress', {
    runId,
    jobId: 'job-1',
    filesScanned: 10,
    filesCopied,
    filesDeleted: 0,
    filesTotal: 10,
    bytesTotal: 100,
    bytesCopied: filesCopied * 10,
    currentFile: `f${filesCopied}`,
    bytesPerSecond: 1,
    phase: 'syncing',
  });

const logFrame = (i: number): { data: string } =>
  msg('step:log', {
    runId: 'wr',
    workflowId: 'wf-1',
    stepId: 's1',
    timestamp: 1_000 + i,
    level: 'info',
    message: `Skipped file ${i}`,
  });

const stepStarted = msg('step:started', {
  runId: 'wr',
  workflowId: 'wf-1',
  stepId: 's1',
  stepType: 'copy',
  stepIndex: 0,
  totalSteps: 1,
});

let mockWs: MockWs;
let visibility: DocumentVisibilityState = 'visible';

function setVisibility(value: DocumentVisibilityState): void {
  visibility = value;
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  mockWs = createMockWs();
  vi.stubGlobal(
    'WebSocket',
    vi.fn(function MockWebSocket(this: object) {
      Object.assign(this, mockWs);
    }),
  );
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  // The own property shadows Document.prototype's getter; drop it again.
  Reflect.deleteProperty(document, 'visibilityState');
});

interface Harness {
  full: { current: UseWebSocketReturn | null; renders: number };
  status: { current: WebSocketStatus | null; renders: number };
  events: string[];
}

/** Mount the real provider with three probes and connect it. */
async function mountProvider(): Promise<Harness> {
  const h: Harness = {
    full: { current: null, renders: 0 },
    status: { current: null, renders: 0 },
    events: [],
  };
  // Render counters in the render body (no StrictMode here, so one call per render).
  function FullProbe(): null {
    h.full.current = useWebSocket();
    h.full.renders++;
    return null;
  }
  function StatusProbe(): null {
    h.status.current = useWebSocketStatus();
    h.status.renders++;
    return null;
  }
  function ListenerProbe(): null {
    useServiceEvents((e) => h.events.push(e.type));
    return null;
  }
  render(
    <WebSocketProvider>
      <FullProbe />
      <StatusProbe />
      <ListenerProbe />
    </WebSocketProvider>,
  );
  await act(() => vi.advanceTimersByTimeAsync(0));
  act(() => {
    mockWs.emit('open');
    mockWs.emit('message', msg('service:status', { running: true, activeJobs: [] }));
  });
  return h;
}

describe('WebSocket context split (Review 2026-11-12 #24)', () => {
  it('a status consumer does not re-render on progress and log frames', async () => {
    const h = await mountProvider();
    act(() => {
      mockWs.emit('message', msg('job:started', { runId: 'r1', jobId: 'job-1' }));
      mockWs.emit('message', stepStarted);
    });
    act(() => {
      vi.advanceTimersByTime(WS_COMMIT_INTERVAL_MS);
    });
    expect(h.status.current?.isConnected).toBe(true);
    expect(h.status.current?.anyRunActive).toBe(true);
    const before = h.status.renders;

    for (let i = 0; i < 100; i++) {
      act(() => mockWs.emit('message', progressFrame('r1', i % 10)));
      act(() => mockWs.emit('message', logFrame(i)));
    }
    act(() => {
      vi.advanceTimersByTime(WS_COMMIT_INTERVAL_MS);
    });

    expect(h.status.renders).toBe(before);
    // Listeners still see every single event, in order.
    expect(h.events.filter((t) => t === 'job:progress')).toHaveLength(100);
    expect(h.events.filter((t) => t === 'step:log')).toHaveLength(100);
  });

  it('a status consumer re-renders when the last run ends', async () => {
    const h = await mountProvider();
    act(() => mockWs.emit('message', msg('job:started', { runId: 'r1', jobId: 'job-1' })));
    act(() => mockWs.emit('message', progressFrame('r1', 1)));
    act(() => {
      vi.advanceTimersByTime(WS_COMMIT_INTERVAL_MS);
    });
    expect(h.status.current?.anyRunActive).toBe(true);
    act(() =>
      mockWs.emit(
        'message',
        msg('job:finished', { runId: 'r1', jobId: 'job-1', status: 'success' }),
      ),
    );
    expect(h.status.current?.anyRunActive).toBe(false);
  });

  it('coalesces a flood of step:log frames into a few renders, keeping the newest lines', async () => {
    const h = await mountProvider();
    act(() => mockWs.emit('message', stepStarted));
    const before = h.full.renders;

    for (let i = 0; i < 1000; i++) act(() => mockWs.emit('message', logFrame(i)));
    act(() => {
      vi.advanceTimersByTime(WS_COMMIT_INTERVAL_MS);
    });

    expect(h.full.renders - before).toBeLessThanOrEqual(2);
    const logs = h.full.current?.workflowRuns.get('wr')?.steps.get('s1')?.logs ?? [];
    expect(logs).toHaveLength(200);
    expect(logs[0]?.message).toBe('Skipped file 800');
    expect(logs.at(-1)?.message).toBe('Skipped file 999');
  });

  it('coalesces job:progress frames, the last frame wins', async () => {
    const h = await mountProvider();
    act(() => mockWs.emit('message', msg('job:started', { runId: 'r1', jobId: 'job-1' })));
    act(() => {
      vi.advanceTimersByTime(WS_COMMIT_INTERVAL_MS);
    });
    const before = h.full.renders;
    for (let i = 1; i <= 9; i++) act(() => mockWs.emit('message', progressFrame('r1', i)));
    act(() => {
      vi.advanceTimersByTime(WS_COMMIT_INTERVAL_MS);
    });
    expect(h.full.renders - before).toBe(1);
    expect(h.full.current?.jobProgress.get('r1')?.filesCopied).toBe(9);
  });

  it('a step end shows the log lines that came before it, without waiting', async () => {
    const h = await mountProvider();
    act(() => mockWs.emit('message', stepStarted));
    for (let i = 0; i < 3; i++) act(() => mockWs.emit('message', logFrame(i)));
    act(() =>
      mockWs.emit(
        'message',
        msg('step:completed', {
          runId: 'wr',
          workflowId: 'wf-1',
          stepId: 's1',
          status: 'success',
          durationMs: 5,
        }),
      ),
    );
    const step = h.full.current?.workflowRuns.get('wr')?.steps.get('s1');
    expect(step?.status).toBe('success');
    expect(step?.logs).toHaveLength(3);
  });

  it('a run end drops its live bar at once, even with a frame still pending (APP-5)', async () => {
    const h = await mountProvider();
    act(() => mockWs.emit('message', progressFrame('r1', 1)));
    act(() =>
      mockWs.emit(
        'message',
        msg('job:finished', { runId: 'r1', jobId: 'job-1', status: 'success' }),
      ),
    );
    expect(h.full.current?.jobProgress.has('r1')).toBe(false);
    act(() => {
      vi.advanceTimersByTime(WS_COMMIT_INTERVAL_MS);
    });
    expect(h.full.current?.jobProgress.has('r1')).toBe(false);
  });

  it('gives every step log line a stable id', async () => {
    const h = await mountProvider();
    act(() => mockWs.emit('message', stepStarted));
    for (let i = 0; i < 3; i++) act(() => mockWs.emit('message', logFrame(i)));
    act(() => {
      vi.advanceTimersByTime(WS_COMMIT_INTERVAL_MS);
    });
    const ids = (h.full.current?.workflowRuns.get('wr')?.steps.get('s1')?.logs ?? []).map(
      (l) => l.id,
    );
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(ids.every((id) => typeof id === 'number')).toBe(true);
  });
});

describe('hidden window (Review 2026-11-12 #130)', () => {
  it('renders nothing while hidden, and once with the latest state when shown', async () => {
    const h = await mountProvider();
    act(() => mockWs.emit('message', msg('job:started', { runId: 'r1', jobId: 'job-1' })));
    act(() => {
      vi.advanceTimersByTime(WS_COMMIT_INTERVAL_MS);
    });
    setVisibility('hidden');
    const before = h.full.renders;
    const eventsBefore = h.events.length;

    for (let i = 1; i <= 50; i++) act(() => mockWs.emit('message', progressFrame('r1', i % 10)));
    act(() => mockWs.emit('message', stepStarted));
    act(() =>
      mockWs.emit(
        'message',
        msg('step:progress', {
          runId: 'wr',
          workflowId: 'wf-1',
          stepId: 's1',
          filesCopied: 4,
          filesTotal: 9,
          currentFile: 'x',
        }),
      ),
    );
    act(() => {
      vi.advanceTimersByTime(5_000);
    });

    expect(h.full.renders).toBe(before);
    expect(h.events.length - eventsBefore).toBe(52);

    setVisibility('visible');
    expect(h.full.renders - before).toBe(1);
    expect(h.full.current?.jobProgress.get('r1')?.filesCopied).toBe(0);
    expect(h.full.current?.workflowRuns.get('wr')?.steps.get('s1')?.filesCopied).toBe(4);
  });

  it('a run that ended while hidden leaves no live bar behind', async () => {
    const h = await mountProvider();
    setVisibility('hidden');
    act(() => mockWs.emit('message', progressFrame('r1', 1)));
    act(() =>
      mockWs.emit(
        'message',
        msg('job:finished', { runId: 'r1', jobId: 'job-1', status: 'success' }),
      ),
    );
    setVisibility('visible');
    expect(h.full.current?.jobProgress.size).toBe(0);
  });

  it('a disconnect while hidden clears the bars and settles the runs', async () => {
    const h = await mountProvider();
    act(() => mockWs.emit('message', stepStarted));
    act(() => mockWs.emit('message', progressFrame('r1', 1)));
    act(() => {
      vi.advanceTimersByTime(WS_COMMIT_INTERVAL_MS);
    });
    setVisibility('hidden');
    act(() => mockWs.emit('message', progressFrame('r1', 2)));
    act(() => mockWs.emit('close'));
    setVisibility('visible');
    expect(h.full.current?.isConnected).toBe(false);
    expect(h.full.current?.jobProgress.size).toBe(0);
    expect(h.full.current?.workflowRuns.get('wr')?.isRunning).toBe(false);
  });
});

// Review 2026-11-12 (3) #98: the pipeline editor reads only the workflow runs.
describe('workflow runs context (#98)', () => {
  it('a runs consumer renders on step events, not on job progress frames', async () => {
    const probe = { renders: 0, current: null as Map<string, unknown> | null };
    function RunsProbe(): null {
      probe.current = useWorkflowRuns();
      probe.renders++;
      return null;
    }
    render(
      <WebSocketProvider>
        <RunsProbe />
      </WebSocketProvider>,
    );
    await act(() => vi.advanceTimersByTimeAsync(0));
    act(() => {
      mockWs.emit('open');
      mockWs.emit('message', msg('job:started', { runId: 'r1', jobId: 'job-1' }));
    });
    act(() => {
      vi.advanceTimersByTime(WS_COMMIT_INTERVAL_MS);
    });
    const before = probe.renders;
    const runsBefore = probe.current;

    for (let i = 0; i < 20; i++) {
      act(() => mockWs.emit('message', progressFrame('r1', i % 10)));
      act(() => {
        vi.advanceTimersByTime(WS_COMMIT_INTERVAL_MS);
      });
    }
    expect(probe.renders).toBe(before);
    expect(probe.current).toBe(runsBefore);

    act(() => mockWs.emit('message', stepStarted));
    act(() => {
      vi.advanceTimersByTime(WS_COMMIT_INTERVAL_MS);
    });
    expect(probe.renders).toBeGreaterThan(before);
    expect(probe.current?.has('wr')).toBe(true);
  });
});
