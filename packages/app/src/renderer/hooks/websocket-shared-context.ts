// ---------------------------------------------------------------------------
// SyncVault — shared WebSocket React context objects (UI-04)
// ---------------------------------------------------------------------------
// Lives in its own module to avoid a circular import between useWebSocket.ts
// (which consumes the context) and the WebSocketProvider (which supplies it).
// ---------------------------------------------------------------------------

import { createContext } from 'react';
import type { UseWebSocketReturn, WebSocketStatus } from './useWebSocket.js';
import type { WorkflowRunProgress } from './useWorkflowProgress.js';

/**
 * Holds the single shared WebSocket state when a `WebSocketProvider` is
 * mounted. `null` means no provider → `useWebSocket()` opens its own
 * connection (the standalone fallback used by unit tests).
 */
export const WebSocketSharedContext = createContext<UseWebSocketReturn | null>(null);

/**
 * The slow-changing part of the same state: connected, subscribe, and whether
 * anything runs (Review 2026-11-12 #24). Its value changes only when one of
 * those does, so the Sidebar and every `useServiceEvents` host no longer
 * re-render on each progress or log frame. `null` without a provider.
 */
export const WebSocketStatusContext = createContext<WebSocketStatus | null>(null);

/**
 * Review 2026-11-12 (3) #98: only the workflow runs. The map keeps its
 * identity across job progress frames, so a reader (the pipeline editor) is
 * not re-rendered by a plain job running in the background. `null` without a
 * provider.
 */
export const WebSocketWorkflowRunsContext = createContext<Map<string, WorkflowRunProgress> | null>(
  null,
);
