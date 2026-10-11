// ---------------------------------------------------------------------------
// SyncVault — useServiceEvents: when does a listener start listening?
// ---------------------------------------------------------------------------
// A component that shows a live view (the dashboard's LogConsole) must be
// listening the moment its DOM is committed. Subscribing in a passive effect
// left a window between "the log is on screen" and "the log hears events":
// the passive flush is a separate Scheduler task, and an event delivered in
// between was dropped (the APP-14 gate failure on a loaded host).
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import type { ReactNode } from 'react';
import { useServiceEvents } from './useWebSocket.js';
import type { ServiceEvent, ServiceEventListener, UseWebSocketReturn } from './useWebSocket.js';
import { WebSocketSharedContext } from './websocket-shared-context.js';

/** A context value whose events are dispatched by hand, without `act()`. */
function createSource(): { value: UseWebSocketReturn; dispatch: (e: ServiceEvent) => void } {
  const listeners = new Set<ServiceEventListener>();
  return {
    value: {
      isConnected: true,
      jobProgress: new Map(),
      workflowRuns: new Map(),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    dispatch: (event) => {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

const STARTED: ServiceEvent = { type: 'job:started', payload: { runId: 'r', jobId: 'job-1' } };

describe('useServiceEvents', () => {
  it('listens from the commit that puts the component on screen (APP-14)', () => {
    const source = createSource();
    const received: string[] = [];

    function Listener(): ReactNode {
      useServiceEvents((event) => received.push(event.type));
      return <p>live</p>;
    }
    // Committed in the same pass, after Listener: its layout effect runs when
    // the DOM is on screen and before any passive effect — the window in
    // which a WebSocket message used to reach a not-yet-subscribed listener.
    function DeliverOnCommit(): null {
      useLayoutEffect(() => source.dispatch(STARTED), []);
      return null;
    }

    render(
      <WebSocketSharedContext.Provider value={source.value}>
        <Listener />
        <DeliverOnCommit />
      </WebSocketSharedContext.Provider>,
    );

    expect(received).toEqual(['job:started']);
  });

  it('calls the listener of the latest render, and stops listening on unmount', () => {
    const source = createSource();
    const received: string[] = [];

    function Listener({ tag }: { tag: string }): ReactNode {
      useServiceEvents((event) => received.push(`${tag}:${event.type}`));
      return null;
    }
    const tree = (tag: string): ReactNode => (
      <WebSocketSharedContext.Provider value={source.value}>
        <Listener tag={tag} />
      </WebSocketSharedContext.Provider>
    );

    const { rerender, unmount } = render(tree('a'));
    rerender(tree('b'));
    source.dispatch(STARTED);
    unmount();
    source.dispatch(STARTED);

    expect(received).toEqual(['b:job:started']);
  });
});
