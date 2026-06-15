// ---------------------------------------------------------------------------
// SyncVault — useWebSocket hook
// ---------------------------------------------------------------------------
// Auto-reconnecting WebSocket connection to the SyncVault service.
// Parses incoming events and exposes connection state + latest data.
// ---------------------------------------------------------------------------

import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import type {
  SyncProgress,
  StepStartedEvent,
  StepProgressEvent,
  StepCompletedEvent,
  StepLogEvent,
  RunSummaryEvent,
} from '@syncvault/core';
import { WebSocketSharedContext } from './websocket-shared-context.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Discriminated union for all events the service may push over WS. */
export type ServiceEvent =
  | { type: 'job:progress'; payload: SyncProgress }
  | { type: 'job:finished'; payload: { runId: string; jobId: string; status: string } }
  | { type: 'job:started'; payload: { runId: string; jobId: string } }
  | { type: 'job:error'; payload: { runId: string; jobId: string; message: string } }
  | { type: 'service:status'; payload: { running: boolean; activeJobs: string[] } }
  | { type: 'step:started'; payload: StepStartedEvent }
  | { type: 'step:progress'; payload: StepProgressEvent }
  | { type: 'step:completed'; payload: StepCompletedEvent }
  | { type: 'step:log'; payload: StepLogEvent }
  | { type: 'run:summary'; payload: RunSummaryEvent }
  | { type: 'job:skipped'; payload: { jobId: string; reason: string } }
  | { type: 'job:paused'; payload: { jobId: string; runId: string } }
  | { type: 'job:resumed'; payload: { jobId: string; runId: string } };

export interface UseWebSocketReturn {
  /** Most recently received event (null until first message). */
  lastEvent: ServiceEvent | null;
  /** Whether the WebSocket is currently connected. */
  isConnected: boolean;
  /** Progress state for currently running jobs, keyed by runId. */
  jobProgress: Map<string, SyncProgress>;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const WS_URL = 'ws://localhost:7432/ws';
const RECONNECT_DELAY_MS = 5_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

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
  const [lastEvent, setLastEvent] = useState<ServiceEvent | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [jobProgress, setJobProgress] = useState<Map<string, SyncProgress>>(new Map());

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectDelayRef = useRef(RECONNECT_DELAY_MS);
  const mountedRef = useRef(true);

  // -- Parse incoming message -----------------------------------------------

  const handleMessage = useCallback((data: unknown) => {
    try {
      const parsed =
        typeof data === 'string' ? (JSON.parse(data) as Record<string, unknown>) : null;
      if (!parsed || typeof parsed['type'] !== 'string') return;

      const event = parsed as unknown as ServiceEvent;
      setLastEvent(event);

      if (event.type === 'job:progress') {
        setJobProgress((prev) => {
          const next = new Map(prev);
          next.set(event.payload.runId, event.payload);
          return next;
        });
      } else if (event.type === 'job:finished') {
        setJobProgress((prev) => {
          const next = new Map(prev);
          next.delete(event.payload.runId);
          return next;
        });
      }
    } catch {
      // Ignore malformed messages
    }
  }, []);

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

        ws.addEventListener('open', () => {
          if (!mountedRef.current) {
            ws.close();
            return;
          }
          setIsConnected(true);
          reconnectDelayRef.current = RECONNECT_DELAY_MS; // reset backoff
        });

        ws.addEventListener('message', (event: MessageEvent<unknown>) => {
          if (mountedRef.current) {
            handleMessage(event.data);
          }
        });

        ws.addEventListener('close', () => {
          if (!mountedRef.current) return;
          wsRef.current = null;
          setIsConnected(false);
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
      reconnectDelayRef.current = Math.min(reconnectDelayRef.current * 1.5, MAX_RECONNECT_DELAY_MS);
      connect();
    }, reconnectDelayRef.current);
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

    return () => {
      mountedRef.current = false;
      clearTimeout(initTimer);
      if (reconnectTimerRef.current !== null) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [connect, enabled]);

  return { lastEvent, isConnected, jobProgress };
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
