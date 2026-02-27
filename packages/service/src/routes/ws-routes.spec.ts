// ---------------------------------------------------------------------------
// SyncVault — WebSocket Routes Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { createTestServer } from '../test-helpers.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** WebSocket with message buffer attached at creation time. */
type BufWs = WebSocket & { _msgs: Array<Record<string, unknown>> };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const openSockets: BufWs[] = [];

async function startListening(app: FastifyInstance): Promise<number> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('Invalid address');
  return address.port;
}

/**
 * Connect a WebSocket client and immediately start buffering all incoming messages.
 * The buffer captures messages that arrive before any test listener is attached
 * (e.g. the initial service:status sent right on connect).
 */
function connectWs(port: number, path = '/ws'): Promise<BufWs> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`) as BufWs;
    ws._msgs = [];
    openSockets.push(ws);

    // Buffer messages from the very start (before 'open' fires).
    // This is necessary because the server sends service:status synchronously
    // in the connection handler — it may arrive in the same TCP segment as
    // the WebSocket handshake and therefore fire before any test-side listener
    // can be attached.
    ws.on('message', (raw) => {
      try {
        ws._msgs.push(JSON.parse((raw as Buffer).toString('utf8')) as Record<string, unknown>);
      } catch {
        /* ignore parse errors */
      }
    });

    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

/**
 * Wait for the next message of a specific type.
 * First checks the buffer (for messages that arrived before this call),
 * then waits for future messages.
 */
function waitForMessage<T = unknown>(ws: BufWs, type: string, timeoutMs = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    // Check buffer first
    const idx = ws._msgs.findIndex((m) => m['type'] === type);
    if (idx !== -1) {
      resolve(ws._msgs.splice(idx, 1)[0] as T);
      return;
    }

    const timer = setTimeout(
      () => reject(new Error(`Timeout: no '${type}' message within ${timeoutMs}ms`)),
      timeoutMs,
    );

    // Listen for future messages (the buffer listener already added messages;
    // this handler fires AFTER the buffer listener, so _msgs is already updated)
    const handler = () => {
      const i = ws._msgs.findIndex((m) => m['type'] === type);
      if (i !== -1) {
        clearTimeout(timer);
        ws.removeListener('message', handler);
        resolve(ws._msgs.splice(i, 1)[0] as T);
      }
    };

    ws.on('message', handler);
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('WebSocket Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
    openSockets.length = 0;
  });

  afterEach(async () => {
    // Terminate all sockets before closing the server to avoid hanging
    for (const ws of openSockets) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
    openSockets.length = 0;
    await app.close();
  });

  // ── HTTP fallback ─────────────────────────────────────────────────────────

  it('should respond to HTTP GET /ws (non-WebSocket)', async () => {
    const res = await app.inject({ method: 'GET', url: '/ws' });
    expect(res.statusCode).toBeDefined();
  });

  // ── WebSocket connection ──────────────────────────────────────────────────

  describe('WebSocket connection lifecycle', () => {
    it('should send service:status on connect', async () => {
      const port = await startListening(app);
      const ws = await connectWs(port);

      const msg = await waitForMessage<{
        type: string;
        payload: { running: boolean; activeJobs: string[] };
      }>(ws, 'service:status');
      expect(msg.type).toBe('service:status');
      expect(msg.payload.running).toBe(true);
      expect(Array.isArray(msg.payload.activeJobs)).toBe(true);
    });

    it('should respond to ping with pong', async () => {
      const port = await startListening(app);
      const ws = await connectWs(port);

      // Consume initial status
      await waitForMessage(ws, 'service:status');

      const pongPromise = waitForMessage<{ type: string }>(ws, 'pong');
      ws.send(JSON.stringify({ type: 'ping' }));
      const pong = await pongPromise;
      expect(pong.type).toBe('pong');
    });

    it('should ignore invalid JSON messages without crashing', async () => {
      const port = await startListening(app);
      const ws = await connectWs(port);

      await waitForMessage(ws, 'service:status');

      // Send invalid JSON
      ws.send('not valid json at all');

      // Server should still respond to ping
      const pongPromise = waitForMessage<{ type: string }>(ws, 'pong');
      ws.send(JSON.stringify({ type: 'ping' }));
      const pong = await pongPromise;
      expect(pong.type).toBe('pong');
    });

    it('should broadcast job:started event to connected clients', async () => {
      const port = await startListening(app);
      const ws = await connectWs(port);

      await waitForMessage(ws, 'service:status');

      const eventPromise = waitForMessage<{ type: string; payload: { jobId: string } }>(
        ws,
        'job:started',
      );
      app.syncEngine.emit('job:started', { jobId: 'job-1', runId: 'run-1' });
      const event = await eventPromise;

      expect(event.type).toBe('job:started');
      expect(event.payload.jobId).toBe('job-1');
    }, 10000);

    it('should broadcast job:progress event to connected clients', async () => {
      const port = await startListening(app);
      const ws = await connectWs(port);

      await waitForMessage(ws, 'service:status');

      const eventPromise = waitForMessage<{ type: string }>(ws, 'job:progress');
      app.syncEngine.emit('job:progress', {
        jobId: 'j1',
        runId: 'r1',
        filesProcessed: 5,
        filesTotal: 10,
        bytesProcessed: 512,
        bytesTotal: 1024,
        currentFile: 'file.txt',
      });
      const event = await eventPromise;
      expect(event.type).toBe('job:progress');
    }, 10000);

    it('should broadcast job:finished event to connected clients', async () => {
      const port = await startListening(app);
      const ws = await connectWs(port);

      await waitForMessage(ws, 'service:status');

      const eventPromise = waitForMessage<{ type: string }>(ws, 'job:finished');
      app.syncEngine.emit('job:finished', { jobId: 'j1', runId: 'r1', status: 'success' as never });
      const event = await eventPromise;
      expect(event.type).toBe('job:finished');
    }, 10000);

    it('should broadcast job:error event to connected clients', async () => {
      const port = await startListening(app);
      const ws = await connectWs(port);

      await waitForMessage(ws, 'service:status');

      const eventPromise = waitForMessage<{ type: string; payload: { error: string } }>(
        ws,
        'job:error',
      );
      app.syncEngine.emit('job:error', { jobId: 'j1', runId: 'r1', error: 'Something failed' });
      const event = await eventPromise;
      expect(event.type).toBe('job:error');
      expect(event.payload.error).toBe('Something failed');
    }, 10000);

    it('should broadcast service:status event via syncEngine', async () => {
      const port = await startListening(app);
      const ws = await connectWs(port);

      await waitForMessage(ws, 'service:status'); // consume initial

      const eventPromise = waitForMessage<{ type: string; payload: { running: boolean } }>(
        ws,
        'service:status',
      );
      app.syncEngine.emit('service:status', { running: false, activeJobs: [] });
      const event = await eventPromise;
      expect(event.type).toBe('service:status');
      expect(event.payload.running).toBe(false);
    }, 10000);

    it('should broadcast to multiple connected clients', async () => {
      const port = await startListening(app);
      const ws1 = await connectWs(port);
      const ws2 = await connectWs(port);

      await waitForMessage(ws1, 'service:status');
      await waitForMessage(ws2, 'service:status');

      const e1 = waitForMessage<{ type: string }>(ws1, 'job:started');
      const e2 = waitForMessage<{ type: string }>(ws2, 'job:started');

      app.syncEngine.emit('job:started', { jobId: 'j-x', runId: 'r-x' });

      const [m1, m2] = await Promise.all([e1, e2]);
      expect(m1.type).toBe('job:started');
      expect(m2.type).toBe('job:started');
    }, 10000);

    it('should handle client close gracefully', async () => {
      const port = await startListening(app);
      const ws = await connectWs(port);

      await waitForMessage(ws, 'service:status');

      // Terminate the client — server should handle the close event
      ws.terminate();

      // Give server a moment to process the close
      await new Promise((r) => setTimeout(r, 50));

      // Server should still be running (no crash)
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
    });

    it('should not broadcast to closed clients (no throw)', async () => {
      const port = await startListening(app);
      const ws = await connectWs(port);

      await waitForMessage(ws, 'service:status');

      // Terminate to remove socket from clients
      ws.terminate();
      await new Promise((r) => setTimeout(r, 50));

      // Emitting after client closed should not throw
      expect(() => {
        app.syncEngine.emit('job:started', { jobId: 'j1', runId: 'r1' });
      }).not.toThrow();
    });
  });
});
