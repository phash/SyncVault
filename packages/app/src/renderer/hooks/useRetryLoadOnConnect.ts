// ---------------------------------------------------------------------------
// useRetryLoadOnConnect — repeat a page's first load when the service is there
// ---------------------------------------------------------------------------
// The window is up before the service. A page whose first load hit the port
// before anything listened showed its full-page "service unavailable" error
// until the user clicked Retry, although the service came up a moment later
// (Review 2026-11-12 #1). The WebSocket connecting is the signal that it is
// there: a page that has NOT loaded yet loads again at that moment.
//
// A page that already has its data is left alone — its refreshes follow the
// service events, and a reload on every reconnect would be a request burst.
// ---------------------------------------------------------------------------

import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { useWebSocketStatus } from './useWebSocket.js';

/**
 * @param loadedRef true once a load of the page succeeded
 * @param reload    the page's load function (the latest one is used)
 */
export function useRetryLoadOnConnect(loadedRef: RefObject<boolean>, reload: () => void): void {
  const { isConnected } = useWebSocketStatus();
  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
  });

  const wasConnectedRef = useRef(isConnected);
  useEffect(() => {
    const wasConnected = wasConnectedRef.current;
    wasConnectedRef.current = isConnected;
    if (isConnected && !wasConnected && !loadedRef.current) reloadRef.current();
  }, [isConnected, loadedRef]);
}
