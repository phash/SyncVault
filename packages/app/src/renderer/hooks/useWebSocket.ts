// ---------------------------------------------------------------------------
// SyncVault — useWebSocket hook
// ---------------------------------------------------------------------------
// Auto-reconnecting WebSocket connection to the SyncVault service.
// Parses incoming events and exposes connection state + latest data.
// ---------------------------------------------------------------------------

import {
  use,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  SyncProgress,
  StepStartedEvent,
  StepProgressEvent,
  StepCompletedEvent,
  StepLogEvent,
  RunSummaryEvent,
} from '@syncvault/core';
import {
  WebSocketSharedContext,
  WebSocketStatusContext,
  WebSocketWorkflowRunsContext,
} from './websocket-shared-context.js';
import { SERVICE_WS_BASE_URL } from '../../shared/service-endpoint.js';
import { EndedRuns } from '../../shared/ended-runs.js';
import { markRunsDisconnected, reduceWorkflowEvent } from './useWorkflowProgress.js';
import type { WorkflowRunProgress } from './useWorkflowProgress.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Discriminated union for all events the service may push over WS. */
export type ServiceEvent =
  | { type: 'job:progress'; payload: SyncProgress }
  | {
      type: 'job:finished';
      payload: {
        runId: string;
        jobId: string;
        status: string;
        /** The engine's `JobFinishedResult` (counts only) — absent for a cancelled run. */
        result?: { filesCopied: number; startedAt: number; finishedAt: number };
      };
    }
  | { type: 'job:started'; payload: { runId: string; jobId: string } }
  // The service sends `error` (SyncEngineService); `message` is accepted for
  // older/companion payloads. Read it via `jobErrorText()`.
  | {
      type: 'job:error';
      payload: { runId: string; jobId: string; error?: string; message?: string };
    }
  | { type: 'service:status'; payload: { running: boolean; activeJobs: string[] } }
  | { type: 'step:started'; payload: StepStartedEvent }
  | { type: 'step:progress'; payload: StepProgressEvent }
  | { type: 'step:completed'; payload: StepCompletedEvent }
  | { type: 'step:log'; payload: StepLogEvent }
  | { type: 'run:summary'; payload: RunSummaryEvent }
  | {
      /**
       * Review 2026-11-12 #12: a workflow (Sicherung) run is registered —
       * sent before its drive probe, so it shows (with Stop) at once.
       */
      type: 'workflow:started';
      payload: { workflowId: string; runId: string; origin: string };
    }
  | {
      /**
       * A workflow (Sicherung) run ended and its `runs` row is final
       * (0.10.4). Workflows send no `job:*` events; this is their end.
       */
      type: 'workflow:finished';
      payload: {
        workflowId: string;
        runId: string;
        status: string;
        cancelled: boolean;
        summary: RunSummaryEvent;
      };
    }
  | { type: 'job:skipped'; payload: { jobId: string; reason: string } }
  | { type: 'job:paused'; payload: { jobId: string; runId: string } }
  | { type: 'job:resumed'; payload: { jobId: string; runId: string } };

export type ServiceEventListener = (event: ServiceEvent) => void;

export interface UseWebSocketReturn {
  /** Whether the WebSocket is currently connected. */
  isConnected: boolean;
  /** Progress state for currently running jobs, keyed by runId. */
  jobProgress: Map<string, SyncProgress>;
  /**
   * Workflow (Sicherung) step progress keyed by runId. Tracked here — in the
   * single connection — so leaving and re-entering a page keeps it (APP-18).
   */
  workflowRuns: Map<string, WorkflowRunProgress>;
  /**
   * APP-12: register a listener that is called SYNCHRONOUSLY for every
   * incoming event, in arrival order. Returns the unsubscribe function.
   *
   * Replaces the old single-slot `lastEvent` state: two messages arriving in
   * one React batch overwrote each other, so e.g. a `job:started` immediately
   * followed by `job:finished` was never seen by the page refreshing on it.
   */
  subscribe: (listener: ServiceEventListener) => () => void;
}

/**
 * The slow-changing part of the WebSocket state (Review 2026-11-12 #24). Read
 * it with `useWebSocketStatus()` wherever the progress maps are not needed:
 * it does not change on progress or log frames.
 */
export interface WebSocketStatus {
  isConnected: boolean;
  subscribe: (listener: ServiceEventListener) => () => void;
  /** True while any sync job or Sicherung is running (APP-3, APP-22). */
  anyRunActive: boolean;
}

/** Whether the live state shows any running sync job or Sicherung. */
export function anyRunActiveIn(
  jobProgress: Map<string, SyncProgress>,
  workflowRuns: Map<string, WorkflowRunProgress>,
): boolean {
  if (jobProgress.size > 0) return true;
  for (const run of workflowRuns.values()) if (run.isRunning) return true;
  return false;
}

/** Human-readable text of a `job:error` payload, whichever field carries it. */
export function jobErrorText(payload: { error?: string; message?: string }): string {
  return payload.error ?? payload.message ?? '';
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// H-1: the bind address, never `localhost` (::1 first on Windows).
const WS_URL = `${SERVICE_WS_BASE_URL}/ws`;
// The wait before a retry: one second, doubled per failed attempt, at most 30 s.
// It used to start at five seconds — a service that came up a moment after the
// app left the sidebar on "not reachable" for that long (Review 2026-11-12 #28).
const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
/**
 * Review 2026-11-12 #24: progress and log frames are folded into the state at
 * once but shown at most this often. Each WS message is its own task, so
 * React batched nothing, and a per-file step:log flood ran one render per
 * frame. Every other event (a step or run ending, a status) shows at once.
 */
export const WS_COMMIT_INTERVAL_MS = 100;

/** Frames that only move a figure or add a log line — their render can wait. */
function isHighFrequency(type: ServiceEvent['type']): boolean {
  return type === 'job:progress' || type === 'step:progress' || type === 'step:log';
}

/** Review 2026-11-12 #130: a window hidden in the tray renders nothing. */
function isPageHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

/**
 * UI-04: the actual connection-owning hook. When `enabled` is false it holds
 * inert state and never opens a socket — used so the public `useWebSocket()`
 * can call it unconditionally (rules-of-hooks) while a `WebSocketProvider`,
 * when present, owns the single live connection instead.
 */
export function useWebSocketConnection(enabled = true): UseWebSocketReturn {
  return useWebSocketState(enabled).full;
}

/** Both views of the connection: the full state and its slow-changing part. */
interface WebSocketState {
  full: UseWebSocketReturn;
  status: WebSocketStatus;
  workflowRuns: Map<string, WorkflowRunProgress>;
}

function useWebSocketState(enabled: boolean): WebSocketState {
  const [isConnected, setIsConnected] = useState(false);
  // Review 2026-11-12 #24/#130: every event is reduced into these refs at
  // once, in arrival order; `commit` hands them to React. The state is never
  // reduced lazily, so batching or a hidden window cannot reorder anything.
  const progressRef = useRef<Map<string, SyncProgress>>(new Map());
  const runsRef = useRef<Map<string, WorkflowRunProgress>>(new Map());
  const [jobProgress, setJobProgress] = useState<Map<string, SyncProgress>>(() => new Map());
  const [workflowRuns, setWorkflowRuns] = useState<Map<string, WorkflowRunProgress>>(
    () => new Map(),
  );
  const commitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listenersRef = useRef<Set<ServiceEventListener>>(new Set());

  /**
   * Show the reduced state now. While the window is hidden nothing renders;
   * the change to visible commits whatever came in meanwhile. Setting the
   * same Map again is a no-op for React.
   */
  const commit = useCallback((): void => {
    if (commitTimerRef.current !== null) {
      clearTimeout(commitTimerRef.current);
      commitTimerRef.current = null;
    }
    if (isPageHidden()) return;
    setJobProgress(progressRef.current);
    setWorkflowRuns(runsRef.current);
  }, []);

  /** Show the reduced state within {@link WS_COMMIT_INTERVAL_MS}. */
  const scheduleCommit = useCallback((): void => {
    if (commitTimerRef.current !== null || isPageHidden()) return;
    commitTimerRef.current = setTimeout(commit, WS_COMMIT_INTERVAL_MS);
  }, [commit]);

  const subscribe = useCallback((listener: ServiceEventListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  // F7: what the stream says beyond the run map, so a workflow run joined
  // mid-step can be attributed to its workflow (see reduceWorkflowEvent).
  const activeIdsRef = useRef<string[]>([]);
  const plainJobIdsRef = useRef<Set<string>>(new Set());
  // Review 2026-11-12 #7: a progress frame after its run's terminal event
  // (a copy in flight at Stop) must not re-create the live bar.
  const endedRunsRef = useRef(new EndedRuns());

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectDelayRef = useRef(INITIAL_RECONNECT_DELAY_MS);
  const mountedRef = useRef(true);

  // -- Parse incoming message -----------------------------------------------

  const handleMessage = useCallback(
    (data: unknown) => {
      try {
        const parsed =
          typeof data === 'string' ? (JSON.parse(data) as Record<string, unknown>) : null;
        if (!parsed || typeof parsed['type'] !== 'string') return;

        const event = parsed as unknown as ServiceEvent;

        // F7: keep the attribution context current before reducing.
        if (event.type === 'service:status') {
          activeIdsRef.current = Array.isArray(event.payload.activeJobs)
            ? [...event.payload.activeJobs]
            : [];
        } else if (
          event.type === 'job:started' ||
          event.type === 'job:finished' ||
          event.type === 'job:error' ||
          event.type === 'job:paused' ||
          event.type === 'job:resumed'
        ) {
          plainJobIdsRef.current.add(event.payload.jobId);
          if (event.type !== 'job:started' && event.type !== 'job:resumed') {
            activeIdsRef.current = activeIdsRef.current.filter((id) => id !== event.payload.jobId);
          }
        } else if (event.type === 'workflow:started') {
          if (!activeIdsRef.current.includes(event.payload.workflowId)) {
            activeIdsRef.current = [...activeIdsRef.current, event.payload.workflowId];
          }
        } else if (event.type === 'run:summary' || event.type === 'workflow:finished') {
          activeIdsRef.current = activeIdsRef.current.filter(
            (id) => id !== event.payload.workflowId,
          );
        }

        if (event.type === 'job:finished' || event.type === 'job:error') {
          endedRunsRef.current.add(event.payload.runId);
        } else if (event.type === 'job:started' || event.type === 'job:resumed') {
          endedRunsRef.current.delete(event.payload.runId);
        }

        if (event.type === 'job:progress') {
          if (endedRunsRef.current.has(event.payload.runId)) return;
          const next = new Map(progressRef.current);
          next.set(event.payload.runId, event.payload);
          progressRef.current = next;
        } else if (
          // APP-5: every terminal-or-suspended state ends the live bar, not
          // just `job:finished` — an errored or paused run otherwise left its
          // last progress frame on screen forever.
          event.type === 'job:finished' ||
          event.type === 'job:error' ||
          event.type === 'job:paused'
        ) {
          const { runId } = event.payload;
          if (progressRef.current.has(runId)) {
            const next = new Map(progressRef.current);
            next.delete(runId);
            progressRef.current = next;
          }
        } else if (
          event.type.startsWith('step:') ||
          event.type === 'run:summary' ||
          // #12: the run exists from its registration on.
          event.type === 'workflow:started' ||
          // The end on every path, also when no run:summary came (#46).
          event.type === 'workflow:finished' ||
          // Sent on every connect: settles workflow runs whose summary we
          // missed while disconnected (see `reduceWorkflowEvent`).
          event.type === 'service:status'
        ) {
          const ctx = {
            activeIds: activeIdsRef.current,
            nonWorkflowIds: new Set(plainJobIdsRef.current),
          };
          runsRef.current = reduceWorkflowEvent(runsRef.current, event, ctx);
        }

        // A figure or a log line waits for the next commit; anything else
        // shows at once, together with whatever was waiting before it.
        if (isHighFrequency(event.type)) scheduleCommit();
        else commit();

        // Snapshot so a listener that unsubscribes mid-dispatch can't skip
        // its neighbour; one throwing listener must not starve the others.
        for (const listener of [...listenersRef.current]) {
          try {
            listener(event);
          } catch (err) {
            console.error('[useWebSocket] event listener failed', err);
          }
        }
      } catch {
        // Ignore malformed messages
      }
    },
    [commit, scheduleCommit],
  );

  // -- Connect / reconnect -------------------------------------------------

  const connect = useCallback(() => {
    if (!mountedRef.current) return;

    // Clean up previous connection
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }

    // Inner function that opens the WebSocket with the resolved token
    const openWebSocket = (token: string | null): void => {
      if (!mountedRef.current) return;
      const url = token ? `${WS_URL}?token=${encodeURIComponent(token)}` : WS_URL;
      try {
        const ws = new WebSocket(url);
        // "Open" is not "connected": a revoked client is closed right after
        // the upgrade (4401; a bad token now gets 401 before it, review
        // 2026-11-12 #28 — older services checked afterwards). Counting `open` showed an
        // app without a valid token as connected for a moment on every retry
        // and reset the wait each time, so it never backed off. The service
        // sends `service:status` right after accepting the token — the first
        // message is the proof (Review 2026-11-12 #28/#101).
        let accepted = false;

        ws.addEventListener('open', () => {
          if (!mountedRef.current) ws.close();
        });

        ws.addEventListener('message', (event: MessageEvent<unknown>) => {
          if (!mountedRef.current) return;
          if (!accepted) {
            accepted = true;
            setIsConnected(true);
            reconnectDelayRef.current = INITIAL_RECONNECT_DELAY_MS; // reset backoff
          }
          handleMessage(event.data);
        });

        ws.addEventListener('close', () => {
          if (!mountedRef.current) return;
          wsRef.current = null;
          setIsConnected(false);
          // APP-5: whatever finished while we were away never sends us its
          // job:finished. Drop the live bars; the next job:progress after
          // the reconnect re-creates the ones that are really still running.
          if (progressRef.current.size > 0) progressRef.current = new Map();
          // Same for workflow runs: a lost run:summary must not leave a card
          // "running" with a Stop button forever. The connect snapshot
          // (`service:status`) and the next step event restore the live ones.
          runsRef.current = markRunsDisconnected(runsRef.current);
          commit();
          scheduleReconnect();
        });

        ws.addEventListener('error', () => {
          // The close handler will fire after error — it handles reconnect.
        });

        wsRef.current = ws;
      } catch {
        scheduleReconnect();
      }
    };

    // Fetch token from preload bridge; fall back to unauthenticated if unavailable

    const tokenPromise = window.syncvault?.service?.getAuthToken?.() ?? Promise.resolve(null);
    tokenPromise.then(openWebSocket).catch(() => {
      openWebSocket(null);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleMessage]);

  const scheduleReconnect = useCallback(() => {
    if (!mountedRef.current) return;
    if (reconnectTimerRef.current !== null) return;

    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null;
      // Exponential backoff capped at MAX_RECONNECT_DELAY_MS
      reconnectDelayRef.current = Math.min(reconnectDelayRef.current * 2, MAX_RECONNECT_DELAY_MS);
      connect();
    }, reconnectDelayRef.current);
  }, [connect]);

  /**
   * Skip the wait: the main process says the service is there (again). Acts
   * only while a retry is pending — with a socket open or being opened there
   * is nothing to do, and a second one would close the first.
   */
  const reconnectNow = useCallback(() => {
    if (!mountedRef.current || reconnectTimerRef.current === null) return;
    clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = null;
    reconnectDelayRef.current = INITIAL_RECONNECT_DELAY_MS;
    connect();
  }, [connect]);

  // -- Lifecycle ------------------------------------------------------------

  useEffect(() => {
    // UI-04: when disabled (a WebSocketProvider owns the live connection),
    // don't open a socket here.
    if (!enabled) return;

    mountedRef.current = true;

    // Defer the first connect by one tick so that React 18 StrictMode's
    // double-invoke cleanup can cancel the timer before any WebSocket is
    // created — avoiding the "closed before connection established" warning.
    const initTimer = setTimeout(connect, 0);

    // Wake-ups from the main process: the embedded service finished starting
    // (also after a config restore), or the link to the Windows service is
    // usable again. Without them the status and the live progress lagged up
    // to 30 s behind a service that was already back.
    const service = window.syncvault?.service;
    const offReady = service?.onReady?.((result) => {
      if (result.success) reconnectNow();
    });
    const offLink = service?.onLinkChanged?.((state) => {
      if (state === 'embedded' || state === 'paired') reconnectNow();
    });

    // #130: shown again — render what came in while hidden, once. `focus` is
    // a second door in case a host misses the visibility change.
    const onShown = (): void => {
      if (!isPageHidden()) commit();
    };
    document.addEventListener('visibilitychange', onShown);
    window.addEventListener('focus', onShown);

    return () => {
      mountedRef.current = false;
      clearTimeout(initTimer);
      offReady?.();
      offLink?.();
      document.removeEventListener('visibilitychange', onShown);
      window.removeEventListener('focus', onShown);
      if (commitTimerRef.current !== null) {
        clearTimeout(commitTimerRef.current);
        commitTimerRef.current = null;
      }
      if (reconnectTimerRef.current !== null) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [commit, connect, enabled, reconnectNow]);

  const full = useMemo(
    () => ({ isConnected, jobProgress, workflowRuns, subscribe }),
    [isConnected, jobProgress, workflowRuns, subscribe],
  );
  const anyRunActive = anyRunActiveIn(jobProgress, workflowRuns);
  const status = useMemo(
    () => ({ isConnected, subscribe, anyRunActive }),
    [isConnected, subscribe, anyRunActive],
  );
  return useMemo(() => ({ full, status, workflowRuns }), [full, status, workflowRuns]);
}

/**
 * Owns the single shared connection and supplies both contexts. Used by
 * `WebSocketProvider`.
 */
export function useWebSocketProviderValues(): WebSocketState {
  return useWebSocketState(true);
}

/**
 * Public hook. Returns the shared WebSocket state when a `WebSocketProvider`
 * is mounted (single connection for the whole app — UI-04); otherwise falls
 * back to opening its own connection so standalone usage (and unit tests that
 * `renderHook(() => useWebSocket())` without a provider) keep working.
 */
export function useWebSocket(): UseWebSocketReturn {
  const shared = useContext(WebSocketSharedContext);
  // Call the connection hook unconditionally to keep hook order stable, but
  // disable it when a provider already owns the live connection.
  const local = useWebSocketConnection(shared === null);
  return shared ?? local;
}

/**
 * Review 2026-11-12 #24: connected, subscribe and "anything running" — the
 * part of the WebSocket state that does not change on progress or log frames.
 * Use it wherever the progress maps are not read (Sidebar, event listeners,
 * the reload-on-connect hook, Settings).
 *
 * Without the status context (a test that supplies only the full context) it
 * derives the same value from the full one; without either it opens its own
 * connection, like `useWebSocket()`.
 */
export function useWebSocketStatus(): WebSocketStatus {
  const status = useContext(WebSocketStatusContext);
  // `use` may be called conditionally: with the status context present, the
  // full context is not read, so its per-frame changes do not re-render us.
  const shared = status === null ? use(WebSocketSharedContext) : null;
  const local = useWebSocketState(status === null && shared === null).status;
  const isConnected = shared?.isConnected ?? false;
  const subscribe = shared?.subscribe ?? null;
  const anyRunActive = shared !== null && anyRunActiveIn(shared.jobProgress, shared.workflowRuns);
  const derived = useMemo(
    () => (subscribe === null ? null : { isConnected, subscribe, anyRunActive }),
    [isConnected, subscribe, anyRunActive],
  );
  return status ?? derived ?? local;
}

/**
 * Review 2026-11-12 (3) #98: the workflow runs alone, for a component that
 * reads nothing else of the live state (the pipeline editor). Its value keeps
 * its identity across job progress frames. Falls back like
 * `useWebSocketStatus`: the full context, then an own connection.
 */
export function useWorkflowRuns(): Map<string, WorkflowRunProgress> {
  const runs = useContext(WebSocketWorkflowRunsContext);
  const shared = runs === null ? use(WebSocketSharedContext) : null;
  const local = useWebSocketState(runs === null && shared === null).workflowRuns;
  return runs ?? shared?.workflowRuns ?? local;
}

/**
 * Subscribe `listener` to every service event for the lifetime of the
 * calling component. The latest `listener` closure is always used, so callers
 * don't need to memoise it.
 *
 * Both effects are LAYOUT effects (APP-14): the component listens from the
 * commit that puts it on screen. As passive effects, the subscription ran in a
 * later Scheduler task, and an event delivered in between — the dashboard's
 * live log was already visible — never reached it. The same holds for the ref:
 * an event in that window must see the listener of the render on screen.
 */
export function useServiceEvents(listener: ServiceEventListener): void {
  const { subscribe } = useWebSocketStatus();
  const listenerRef = useRef(listener);
  useLayoutEffect(() => {
    listenerRef.current = listener;
  });
  useLayoutEffect(() => subscribe((event) => listenerRef.current(event)), [subscribe]);
}
