// ---------------------------------------------------------------------------
// SyncVault — RelayServer Tests (SDD: written before implementation)
// WebSocket relay server for multi-computer sync.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RelayServer, RELAY_REQUEST_TIMEOUT_MS } from './relay-server.js';
import type { RelayMessage } from './relay-server.js';
import { EventEmitter } from 'events';

// ---------------------------------------------------------------------------
// Mock WebSocket
// ---------------------------------------------------------------------------

class MockWebSocket extends EventEmitter {
  readonly readyState = 1; // OPEN
  send = vi.fn();
  close = vi.fn();
  ping = vi.fn();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('RelayServer', () => {
  let server: RelayServer;

  beforeEach(() => {
    server = new RelayServer();
  });

  // ── handleConnection ──────────────────────────────────────────────────

  describe('handleConnection', () => {
    it('should register a peer on connection', () => {
      const ws = new MockWebSocket();
      server.handleConnection(ws as unknown as import('ws').WebSocket, 'peer-1');

      expect(server.getPeers()).toContain('peer-1');
    });

    it('should replace existing connection for same peerId', () => {
      const ws1 = new MockWebSocket();
      const ws2 = new MockWebSocket();

      server.handleConnection(ws1 as unknown as import('ws').WebSocket, 'peer-1');
      server.handleConnection(ws2 as unknown as import('ws').WebSocket, 'peer-1');

      expect(server.getPeers()).toEqual(['peer-1']);
      // Old socket should be closed
      expect(ws1.close).toHaveBeenCalled();
    });
  });

  // ── getPeers ──────────────────────────────────────────────────────────

  describe('getPeers', () => {
    it('should return empty array when no peers connected', () => {
      expect(server.getPeers()).toEqual([]);
    });

    it('should return all registered peer IDs', () => {
      const ws1 = new MockWebSocket();
      const ws2 = new MockWebSocket();

      server.handleConnection(ws1 as unknown as import('ws').WebSocket, 'peer-1');
      server.handleConnection(ws2 as unknown as import('ws').WebSocket, 'peer-2');

      expect(server.getPeers()).toEqual(expect.arrayContaining(['peer-1', 'peer-2']));
      expect(server.getPeers()).toHaveLength(2);
    });
  });

  // ── disconnect ────────────────────────────────────────────────────────

  describe('disconnect', () => {
    it('should remove a peer', () => {
      const ws = new MockWebSocket();
      server.handleConnection(ws as unknown as import('ws').WebSocket, 'peer-1');

      server.disconnect('peer-1');

      expect(server.getPeers()).toEqual([]);
      expect(ws.close).toHaveBeenCalled();
    });

    it('should be a no-op for unknown peerId', () => {
      expect(() => server.disconnect('unknown')).not.toThrow();
    });
  });

  // ── Message routing ───────────────────────────────────────────────────

  describe('message routing', () => {
    it('should forward request to existing peer as forward type', () => {
      const wsA = new MockWebSocket();
      const wsB = new MockWebSocket();

      server.handleConnection(wsA as unknown as import('ws').WebSocket, 'peer-a');
      server.handleConnection(wsB as unknown as import('ws').WebSocket, 'peer-b');

      const requestMsg: RelayMessage = {
        type: 'request',
        requestId: 'req-1',
        targetPeerId: 'peer-b',
        method: 'GET',
        path: '/api/peers/self/export',
      };

      // Simulate peer-a sending a request
      wsA.emit('message', JSON.stringify(requestMsg));

      // peer-b should receive a 'forward' message
      expect(wsB.send).toHaveBeenCalledTimes(1);
      const forwarded = JSON.parse(wsB.send.mock.calls[0]![0] as string) as RelayMessage;
      expect(forwarded.type).toBe('forward');
      if (forwarded.type === 'forward') {
        expect(forwarded.requestId).toBe('req-1');
        expect(forwarded.sourcePeerId).toBe('peer-a');
        expect(forwarded.method).toBe('GET');
        expect(forwarded.path).toBe('/api/peers/self/export');
      }
    });

    it('should send error when routing to non-existent peer', () => {
      const ws = new MockWebSocket();
      server.handleConnection(ws as unknown as import('ws').WebSocket, 'peer-a');

      const requestMsg: RelayMessage = {
        type: 'request',
        requestId: 'req-2',
        targetPeerId: 'peer-unknown',
        method: 'GET',
        path: '/api/jobs',
      };

      ws.emit('message', JSON.stringify(requestMsg));

      expect(ws.send).toHaveBeenCalledTimes(1);
      const errorMsg = JSON.parse(ws.send.mock.calls[0]![0] as string) as RelayMessage;
      expect(errorMsg.type).toBe('error');
      if (errorMsg.type === 'error') {
        expect(errorMsg.requestId).toBe('req-2');
        expect(errorMsg.message).toContain('peer-unknown');
      }
    });

    it('should forward response back to the source peer', () => {
      const wsA = new MockWebSocket();
      const wsB = new MockWebSocket();

      server.handleConnection(wsA as unknown as import('ws').WebSocket, 'peer-a');
      server.handleConnection(wsB as unknown as import('ws').WebSocket, 'peer-b');

      // First, peer-a sends request to peer-b
      const requestMsg: RelayMessage = {
        type: 'request',
        requestId: 'req-3',
        targetPeerId: 'peer-b',
        method: 'GET',
        path: '/api/jobs',
      };
      wsA.emit('message', JSON.stringify(requestMsg));
      wsB.send.mockClear();
      wsA.send.mockClear();

      // Then peer-b sends response back
      const responseMsg: RelayMessage = {
        type: 'response',
        requestId: 'req-3',
        status: 200,
        body: { data: [] },
      };
      wsB.emit('message', JSON.stringify(responseMsg));

      // peer-a should receive the response
      expect(wsA.send).toHaveBeenCalledTimes(1);
      const received = JSON.parse(wsA.send.mock.calls[0]![0] as string) as RelayMessage;
      expect(received.type).toBe('response');
      if (received.type === 'response') {
        expect(received.requestId).toBe('req-3');
        expect(received.status).toBe(200);
      }
    });
  });

  // ── Ping/pong ─────────────────────────────────────────────────────────

  describe('ping/pong', () => {
    it('should respond with pong when ping is received', () => {
      const ws = new MockWebSocket();
      server.handleConnection(ws as unknown as import('ws').WebSocket, 'peer-1');

      const pingMsg: RelayMessage = { type: 'ping' };
      ws.emit('message', JSON.stringify(pingMsg));

      expect(ws.send).toHaveBeenCalledTimes(1);
      const pong = JSON.parse(ws.send.mock.calls[0]![0] as string) as RelayMessage;
      expect(pong.type).toBe('pong');
    });
  });

  // ── Cleanup on close ──────────────────────────────────────────────────

  describe('cleanup', () => {
    it('should remove peer when WebSocket closes', () => {
      const ws = new MockWebSocket();
      server.handleConnection(ws as unknown as import('ws').WebSocket, 'peer-1');

      expect(server.getPeers()).toContain('peer-1');

      ws.emit('close');

      expect(server.getPeers()).not.toContain('peer-1');
    });

    it('should remove peer when WebSocket errors', () => {
      const ws = new MockWebSocket();
      server.handleConnection(ws as unknown as import('ws').WebSocket, 'peer-1');

      ws.emit('error', new Error('connection reset'));

      expect(server.getPeers()).not.toContain('peer-1');
    });
  });

  // ── Reconnect, response origin, timeout (review 2026-11-12 #202) ─────

  describe('reconnect of the same peer (review 2026-11-12 #202)', () => {
    type WS = import('ws').WebSocket;
    const asWs = (m: MockWebSocket): WS => m as unknown as WS;
    const lastSent = (m: MockWebSocket): RelayMessage =>
      JSON.parse(m.send.mock.calls.at(-1)![0] as string) as RelayMessage;

    for (const event of ['close', 'error'] as const) {
      it(`keeps the new socket when the replaced one emits '${event}'`, () => {
        const ws1 = new MockWebSocket();
        const ws2 = new MockWebSocket();
        const requester = new MockWebSocket();
        server.handleConnection(asWs(ws1), 'p');
        server.handleConnection(asWs(ws2), 'p');
        server.handleConnection(asWs(requester), 'r');

        if (event === 'error') ws1.emit('error', new Error('reset'));
        else ws1.emit('close');

        expect(server.getPeers()).toContain('p');
        requester.emit(
          'message',
          JSON.stringify({
            type: 'request',
            requestId: 'q1',
            targetPeerId: 'p',
            method: 'GET',
            path: '/x',
          }),
        );
        expect(ws2.send).toHaveBeenCalledTimes(1);
        expect(lastSent(ws2).type).toBe('forward');
      });
    }

    it("keeps the new socket's pending requests when the replaced one closes", () => {
      const ws1 = new MockWebSocket();
      const ws2 = new MockWebSocket();
      const target = new MockWebSocket();
      server.handleConnection(asWs(ws1), 'p');
      server.handleConnection(asWs(target), 't');
      server.handleConnection(asWs(ws2), 'p');
      ws2.emit(
        'message',
        JSON.stringify({
          type: 'request',
          requestId: 'q2',
          targetPeerId: 't',
          method: 'GET',
          path: '/',
        }),
      );
      ws1.emit('close');
      target.emit(
        'message',
        JSON.stringify({ type: 'response', requestId: 'q2', status: 200, body: 1 }),
      );
      expect(ws2.send).toHaveBeenCalledTimes(1);
      expect(lastSent(ws2).type).toBe('response');
    });

    it('ignores a response from a peer the request was not forwarded to', () => {
      const a = new MockWebSocket();
      const b = new MockWebSocket();
      const c = new MockWebSocket();
      server.handleConnection(asWs(a), 'a');
      server.handleConnection(asWs(b), 'b');
      server.handleConnection(asWs(c), 'c');
      a.emit(
        'message',
        JSON.stringify({
          type: 'request',
          requestId: 'r1',
          targetPeerId: 'b',
          method: 'GET',
          path: '/',
        }),
      );
      c.emit(
        'message',
        JSON.stringify({ type: 'response', requestId: 'r1', status: 200, body: 'fake' }),
      );
      expect(a.send).not.toHaveBeenCalled();

      b.emit(
        'message',
        JSON.stringify({ type: 'response', requestId: 'r1', status: 200, body: 'real' }),
      );
      expect(a.send).toHaveBeenCalledTimes(1);
      const got = lastSent(a);
      expect(got.type === 'response' && got.body).toBe('real');
    });

    // A second peer re-using a pending requestId took over the entry, and
    // the target's real answer went to it instead of the first peer.
    it('refuses a requestId that is pending for another peer and answers the first', () => {
      const a = new MockWebSocket();
      const b = new MockWebSocket();
      const c = new MockWebSocket();
      server.handleConnection(asWs(a), 'a');
      server.handleConnection(asWs(b), 'b');
      server.handleConnection(asWs(c), 'c');
      const request = JSON.stringify({
        type: 'request',
        requestId: 'r1',
        targetPeerId: 'b',
        method: 'GET',
        path: '/',
      });
      a.emit('message', request);
      c.emit('message', request);
      expect(c.send).toHaveBeenCalledTimes(1);
      expect(lastSent(c).type).toBe('error');
      expect(b.send).toHaveBeenCalledTimes(1);

      b.emit(
        'message',
        JSON.stringify({ type: 'response', requestId: 'r1', status: 200, body: 'for a' }),
      );
      expect(a.send).toHaveBeenCalledTimes(1);
      const got = lastSent(a);
      expect(got.type === 'response' && got.body).toBe('for a');
      expect(c.send).toHaveBeenCalledTimes(1);
    });

    describe('request timeout', () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it('answers the source with an error when the target never answers, and drops a late response', () => {
        const a = new MockWebSocket();
        const b = new MockWebSocket();
        server.handleConnection(asWs(a), 'a');
        server.handleConnection(asWs(b), 'b');
        a.emit(
          'message',
          JSON.stringify({
            type: 'request',
            requestId: 'r1',
            targetPeerId: 'b',
            method: 'GET',
            path: '/',
          }),
        );
        vi.advanceTimersByTime(RELAY_REQUEST_TIMEOUT_MS + 1);
        expect(a.send).toHaveBeenCalledTimes(1);
        const err = lastSent(a);
        expect(err.type).toBe('error');
        expect(err.type === 'error' && err.requestId).toBe('r1');

        b.emit(
          'message',
          JSON.stringify({ type: 'response', requestId: 'r1', status: 200, body: 1 }),
        );
        expect(a.send).toHaveBeenCalledTimes(1);
      });
    });
  });
});
