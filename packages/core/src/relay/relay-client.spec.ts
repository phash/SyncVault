// ---------------------------------------------------------------------------
// SyncVault — RelayClient Tests (SDD: written before implementation)
// WebSocket relay client for multi-computer sync.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoist mock class so vi.mock can reference it
// ---------------------------------------------------------------------------

const { getMockWsInstance, MockWS } = vi.hoisted(() => {
  let instance: InstanceType<typeof _MockWS> | null = null;

  class _MockWS {
    static OPEN = 1;
    static CLOSED = 3;
    OPEN = 1;
    CLOSED = 3;
    readyState = 1;

    sendCalls: string[] = [];
    closeCalled = false;
    private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

    // vi.fn() not available inside hoisted, so we use plain tracking
    send(data: string): void {
      this.sendCalls.push(data);
    }

    close(): void {
      this.closeCalled = true;
    }

    on(event: string, fn: (...args: unknown[]) => void): this {
      if (!this.listeners.has(event)) this.listeners.set(event, []);
      this.listeners.get(event)!.push(fn);
      return this;
    }

    emit(event: string, ...args: unknown[]): boolean {
      const fns = this.listeners.get(event);
      if (!fns) return false;
      for (const fn of fns) fn(...args);
      return true;
    }

    constructor(_url: string) {
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      instance = this;
      setTimeout(() => this.emit('open'), 0);
    }
  }

  return {
    MockWS: _MockWS,
    getMockWsInstance: () => instance,
    resetMockWsInstance: () => {
      instance = null;
    },
  };
});

vi.mock('ws', () => ({
  default: MockWS,
  WebSocket: MockWS,
}));

// Import after mock
import { RelayClient } from './relay-client.js';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('RelayClient', () => {
  let client: RelayClient;

  beforeEach(() => {
    client = new RelayClient('local-peer-1');
  });

  afterEach(() => {
    client.disconnect();
  });

  // ── connect ───────────────────────────────────────────────────────────

  describe('connect', () => {
    it('should send register message after connection', async () => {
      await client.connect('ws://localhost:7432/relay');

      const ws = getMockWsInstance()!;
      expect(ws.sendCalls).toHaveLength(1);

      const sentMsg = JSON.parse(ws.sendCalls[0]!) as {
        type: string;
        peerId: string;
      };
      expect(sentMsg.type).toBe('register');
      expect(sentMsg.peerId).toBe('local-peer-1');
    });
  });

  // ── request ───────────────────────────────────────────────────────────

  describe('request', () => {
    it('should resolve when response arrives with matching requestId', async () => {
      await client.connect('ws://localhost:7432/relay');

      const ws = getMockWsInstance()!;
      const requestPromise = client.request('peer-2', 'GET', '/api/jobs');

      // Extract the requestId from the sent request message (last send call)
      const sentMsg = JSON.parse(ws.sendCalls.at(-1)!) as {
        requestId: string;
      };

      // Simulate server response
      ws.emit(
        'message',
        JSON.stringify({
          type: 'response',
          requestId: sentMsg.requestId,
          status: 200,
          body: { data: [] },
        }),
      );

      const result = await requestPromise;
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ data: [] });
    });

    it('should reject on error message', async () => {
      await client.connect('ws://localhost:7432/relay');

      const ws = getMockWsInstance()!;
      const requestPromise = client.request('peer-2', 'GET', '/api/jobs');

      const sentMsg = JSON.parse(ws.sendCalls.at(-1)!) as {
        requestId: string;
      };

      // Simulate server error response
      ws.emit(
        'message',
        JSON.stringify({
          type: 'error',
          requestId: sentMsg.requestId,
          message: 'Target peer not found',
        }),
      );

      await expect(requestPromise).rejects.toThrow('Target peer not found');
    });
  });

  // ── disconnect ────────────────────────────────────────────────────────

  describe('disconnect', () => {
    it('should close the websocket', async () => {
      await client.connect('ws://localhost:7432/relay');

      const ws = getMockWsInstance()!;
      client.disconnect();

      expect(ws.closeCalled).toBe(true);
    });
  });

  // ── onForward ─────────────────────────────────────────────────────────

  describe('onForward', () => {
    it('should call handler on forward message and send response back', async () => {
      await client.connect('ws://localhost:7432/relay');

      const ws = getMockWsInstance()!;

      let handlerCalledWith: unknown[] | null = null;
      const handler = (
        sourcePeerId: string,
        method: string,
        path: string,
        body: unknown,
      ): Promise<{ status: number; body: unknown }> => {
        handlerCalledWith = [sourcePeerId, method, path, body];
        return Promise.resolve({ status: 200, body: { ok: true } });
      };
      client.onForward(handler);

      // Clear send history
      ws.sendCalls.length = 0;

      // Simulate incoming forward message
      ws.emit(
        'message',
        JSON.stringify({
          type: 'forward',
          requestId: 'req-42',
          sourcePeerId: 'peer-remote',
          method: 'GET',
          path: '/api/peers/self/export',
        }),
      );

      // Wait for async handler to complete
      await vi.waitFor(() => {
        expect(handlerCalledWith).toEqual([
          'peer-remote',
          'GET',
          '/api/peers/self/export',
          undefined,
        ]);
      });

      // Should have sent response back
      await vi.waitFor(() => {
        expect(ws.sendCalls).toHaveLength(1);
        const response = JSON.parse(ws.sendCalls[0]!) as {
          type: string;
          requestId: string;
          status: number;
        };
        expect(response.type).toBe('response');
        expect(response.requestId).toBe('req-42');
        expect(response.status).toBe(200);
      });
    });
  });
});
