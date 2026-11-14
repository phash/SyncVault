// ---------------------------------------------------------------------------
// SyncVault — fake WebSocket provider for component tests
// ---------------------------------------------------------------------------
// Supplies the shared WebSocket context with a hand-driven event source, so a
// test can push service events through the REAL `useWebSocket()` /
// `useServiceEvents()` code path instead of mocking the module (an ESM module
// mock does not intercept calls made inside the module itself).
// ---------------------------------------------------------------------------

import React, { useMemo } from 'react';
import type { ReactNode } from 'react';
import { act } from '@testing-library/react';
import type { SyncProgress } from '@syncvault/core';
import {
  WebSocketSharedContext,
  WebSocketStatusContext,
  WebSocketWorkflowRunsContext,
} from '../hooks/websocket-shared-context.js';
import { anyRunActiveIn } from '../hooks/useWebSocket.js';
import type {
  ServiceEvent,
  ServiceEventListener,
  UseWebSocketReturn,
} from '../hooks/useWebSocket.js';
import type { WorkflowRunProgress } from '../hooks/useWorkflowProgress.js';

export interface FakeWebSocket {
  /** Context value — pass to `<FakeWebSocketProvider socket={…}>`. */
  value: UseWebSocketReturn;
  /** Deliver events to every subscriber, inside `act()`. */
  emit: (...events: ServiceEvent[]) => void;
  /** Number of live subscribers (to assert cleanup). */
  listenerCount: () => number;
}

export function createFakeWebSocket(
  overrides: {
    isConnected?: boolean;
    jobProgress?: Map<string, SyncProgress>;
    workflowRuns?: Map<string, WorkflowRunProgress>;
  } = {},
): FakeWebSocket {
  const listeners = new Set<ServiceEventListener>();
  const value: UseWebSocketReturn = {
    isConnected: overrides.isConnected ?? true,
    jobProgress: overrides.jobProgress ?? new Map<string, SyncProgress>(),
    workflowRuns: overrides.workflowRuns ?? new Map<string, WorkflowRunProgress>(),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    value,
    emit: (...events) => {
      act(() => {
        for (const event of events) {
          for (const listener of [...listeners]) listener(event);
        }
      });
    },
    listenerCount: () => listeners.size,
  };
}

export function FakeWebSocketProvider({
  socket,
  children,
}: {
  socket: FakeWebSocket;
  children: ReactNode;
}): React.JSX.Element {
  const { isConnected, subscribe, jobProgress, workflowRuns } = socket.value;
  const anyRunActive = anyRunActiveIn(jobProgress, workflowRuns);
  // All three contexts, like the real provider (Review 2026-11-12 #24, (3) #98).
  const status = useMemo(
    () => ({ isConnected, subscribe, anyRunActive }),
    [isConnected, subscribe, anyRunActive],
  );
  return (
    <WebSocketStatusContext.Provider value={status}>
      <WebSocketWorkflowRunsContext.Provider value={workflowRuns}>
        <WebSocketSharedContext.Provider value={socket.value}>
          {children}
        </WebSocketSharedContext.Provider>
      </WebSocketWorkflowRunsContext.Provider>
    </WebSocketStatusContext.Provider>
  );
}
