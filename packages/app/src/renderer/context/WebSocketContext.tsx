// ---------------------------------------------------------------------------
// SyncVault — WebSocket Provider (UI-04)
// ---------------------------------------------------------------------------
// Hoists a SINGLE WebSocket connection above the app so that DashboardPage,
// JobsPage and LogsPage no longer each open their own `ws://127.0.0.1:7432/ws`
// (three sockets + three reconnect loops for the whole app lifetime).
//
// Backward-compatible by design: `useWebSocket()` still works WITHOUT a
// provider (it falls back to opening its own connection), so existing unit
// tests that `renderHook(() => useWebSocket())` keep exercising the standalone
// path unchanged. In production, `main.tsx` wraps the app in
// <WebSocketProvider> so every consumer shares one connection.
// ---------------------------------------------------------------------------

import React from 'react';
import type { ReactNode } from 'react';
import { useWebSocketProviderValues } from '../hooks/useWebSocket.js';
import {
  WebSocketSharedContext,
  WebSocketStatusContext,
  WebSocketWorkflowRunsContext,
} from '../hooks/websocket-shared-context.js';

export interface WebSocketProviderProps {
  children: ReactNode;
}

/**
 * Owns the single shared WebSocket connection. Mount once near the app root.
 */
export function WebSocketProvider({ children }: WebSocketProviderProps): React.JSX.Element {
  const { full, status, workflowRuns } = useWebSocketProviderValues();
  // Three contexts (Review 2026-11-12 #24, (3) #98): the status one changes
  // only when the connection or "anything running" does, the runs one only
  // on workflow events — not on every job frame.
  return (
    <WebSocketStatusContext.Provider value={status}>
      <WebSocketWorkflowRunsContext.Provider value={workflowRuns}>
        <WebSocketSharedContext.Provider value={full}>{children}</WebSocketSharedContext.Provider>
      </WebSocketWorkflowRunsContext.Provider>
    </WebSocketStatusContext.Provider>
  );
}
