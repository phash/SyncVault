// ---------------------------------------------------------------------------
// SyncVault — shared WebSocket React context object (UI-04)
// ---------------------------------------------------------------------------
// Lives in its own module to avoid a circular import between useWebSocket.ts
// (which consumes the context) and the WebSocketProvider (which supplies it).
// ---------------------------------------------------------------------------

import { createContext } from 'react';
import type { UseWebSocketReturn } from './useWebSocket.js';

/**
 * Holds the single shared WebSocket state when a `WebSocketProvider` is
 * mounted. `null` means no provider → `useWebSocket()` opens its own
 * connection (the standalone fallback used by unit tests).
 */
export const WebSocketSharedContext = createContext<UseWebSocketReturn | null>(null);
