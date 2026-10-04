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
import { useWebSocketConnection } from '../hooks/useWebSocket.js';
import { WebSocketSharedContext } from '../hooks/websocket-shared-context.js';

export interface WebSocketProviderProps {
  children: ReactNode;
}

/**
 * Owns the single shared WebSocket connection. Mount once near the app root.
 */
export function WebSocketProvider({ children }: WebSocketProviderProps): React.JSX.Element {
  const value = useWebSocketConnection(true);
  return (
    <WebSocketSharedContext.Provider value={value}>{children}</WebSocketSharedContext.Provider>
  );
}
