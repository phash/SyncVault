// ---------------------------------------------------------------------------
// SyncVault — WebSocket Routes Tests
// ---------------------------------------------------------------------------

import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { createAuthTestServer, createTestServer } from '../test-helpers.js';
import { RunStatus } from '@syncvault/core';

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
 * Review 2026-11-12 #28: a refused upgrade is answered with HTTP 401 BEFORE
 * the 101 — no socket ever opens, so nothing can be streamed into it. Resolves
 * with the error text the client sees and whether it ever opened.
 */
function refusedUpgrade(port: number, path: string): Promise<{ opened: boolean; error: string }> {
  return new Promise((resolve) => {
    let opened = false;
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    ws.on('open', () => {
      opened = true;
    });
    ws.on('error', (err) => resolve({ opened, error: err.message }));
    ws.on('close', () => resolve({ opened, error: '' }));
  });
}

/**
 * Connect a WebSocket client and immediately start buffering all incoming messages.
 * The buffer captures messages that arrive before any test listener is attached
 * (e.g. the initial service:status sent right on connect).
 */
// SEC-C3 (v0.4.2): /ws is fail-closed. Tests that want a successful
// connection must seed `auth_token` AND pass `?token=<value>` on the URL.
// Fail-closed tests (missing/wrong token, missing server-side token) don't
// need the seed but must expect a 401 before the upgrade (#28).
const TEST_TOKEN = 'test-auth-token-for-ws-specs';

function enableAuthToken(app: FastifyInstance, token = TEST_TOKEN): void {
  app.repos.settings.set('auth_token', token);
}

function connectWs(port: number, path = `/ws?token=${TEST_TOKEN}`): Promise<BufWs> {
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
      enableAuthToken(app);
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
      enableAuthToken(app);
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
      enableAuthToken(app);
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
      enableAuthToken(app);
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
      enableAuthToken(app);
      const port = await startListening(app);
      const ws = await connectWs(port);

      await waitForMessage(ws, 'service:status');

      const eventPromise = waitForMessage<{ type: string }>(ws, 'job:progress');
      app.syncEngine.emit('job:progress', {
        runId: 'r1',
        filesCopied: 5,
        filesTotal: 10,
        bytesCopied: 512,
        bytesTotal: 1024,
        bytesPerSecond: 0,
        currentFile: 'file.txt',
      });
      const event = await eventPromise;
      expect(event.type).toBe('job:progress');
    }, 10000);

    it('should broadcast job:finished event to connected clients', async () => {
      enableAuthToken(app);
      const port = await startListening(app);
      const ws = await connectWs(port);

      await waitForMessage(ws, 'service:status');

      const eventPromise = waitForMessage<{ type: string }>(ws, 'job:finished');
      app.syncEngine.emit('job:finished', { jobId: 'j1', runId: 'r1', status: 'success' as never });
      const event = await eventPromise;
      expect(event.type).toBe('job:finished');
    }, 10000);

    it('should broadcast job:error event to connected clients', async () => {
      enableAuthToken(app);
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

    // Review 2026-11-12 #12: a workflow run is shown before its drive probe.
    it('should broadcast workflow:started to connected clients', async () => {
      enableAuthToken(app);
      const port = await startListening(app);
      const ws = await connectWs(port);
      await waitForMessage(ws, 'service:status');

      const eventPromise = waitForMessage<{
        type: string;
        payload: { workflowId: string; runId: string; origin: string };
      }>(ws, 'workflow:started');
      app.syncEngine.emit('workflow:started', {
        workflowId: 'wf-1',
        runId: 'run-1',
        origin: 'manual',
      });
      const event = await eventPromise;
      expect(event.payload).toEqual({ workflowId: 'wf-1', runId: 'run-1', origin: 'manual' });
    }, 10000);

    // 0.10.4: a Sicherung sends no job:* events — this is its terminal one.
    it('should broadcast workflow:finished to connected clients', async () => {
      enableAuthToken(app);
      const port = await startListening(app);
      const ws = await connectWs(port);
      await waitForMessage(ws, 'service:status');

      const eventPromise = waitForMessage<{
        type: string;
        payload: { workflowId: string; runId: string; status: string };
      }>(ws, 'workflow:finished');
      app.syncEngine.emit('workflow:finished', {
        workflowId: 'wf-1',
        runId: 'run-1',
        status: RunStatus.Error,
        cancelled: false,
        summary: {
          runId: 'run-1',
          workflowId: 'wf-1',
          success: false,
          durationMs: 5,
          filesScanned: 1,
          filesCopied: 0,
          bytesTransferred: 0,
          errors: 1,
          throughputBytes: 0,
          skipped: 0,
          stepResults: [],
        },
      });
      const event = await eventPromise;
      expect(event.payload).toMatchObject({ workflowId: 'wf-1', runId: 'run-1', status: 'error' });
    }, 10000);

    it('should broadcast service:status event via syncEngine', async () => {
      enableAuthToken(app);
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
      enableAuthToken(app);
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
      enableAuthToken(app);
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
      enableAuthToken(app);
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

  // ── SEC-C3 (v0.4.2): fail-closed auth ─────────────────────────────────────
  // Before v0.4.2 the check was `if (currentToken && ...)` — if the server
  // had no auth_token stored, the entire check was skipped and /ws accepted
  // anyone. Mirrors the SEC-L12 v0.2.2 fix that was only applied to /relay.

  describe('WebSocket auth (SEC-C3)', () => {
    it('refuses the upgrade with 401 when server has NO auth_token stored (fail-closed)', async () => {
      // Deliberately DO NOT call enableAuthToken() — simulates DB wipe
      // / first-boot race / future bug where settings.get returns empty.
      app.repos.settings.set('auth_token', '');

      const port = await startListening(app);

      expect(await refusedUpgrade(port, `/ws?token=anything`)).toEqual({
        opened: false,
        error: 'Unexpected server response: 401',
      });
    });

    it('refuses the upgrade with 401 when client token does not match server token', async () => {
      enableAuthToken(app);
      const port = await startListening(app);

      expect(await refusedUpgrade(port, `/ws?token=wrong-token`)).toEqual({
        opened: false,
        error: 'Unexpected server response: 401',
      });
    });

    // Service-mode review: a paired desktop app authenticates with its own
    // CLIENT token — /ws compared only against the master token, so a paired
    // app never received live progress and reconnected every 5 s forever.
    it('accepts a paired client token, like the REST API does', async () => {
      enableAuthToken(app);
      const clientToken = 'paired-client-token-0123456789abcdef';
      const hash = createHash('sha256').update(clientToken, 'utf8').digest('hex');
      app.repos.settings.set(
        'auth_clients',
        JSON.stringify([{ id: 'c1', name: 'manuel', hash, createdAt: new Date().toISOString() }]),
      );
      const port = await startListening(app);

      const ws = await connectWs(port, `/ws?token=${clientToken}`);
      const status = await waitForMessage<{ type: string }>(ws, 'service:status');
      expect(status.type).toBe('service:status');
    });

    it('cuts off a paired client the moment it is revoked', async () => {
      // The client-management routes exist only with auth enabled.
      await app.close();
      app = await createAuthTestServer();
      enableAuthToken(app);
      const clientToken = 'paired-client-token-revoked-0123456789';
      const hash = createHash('sha256').update(clientToken, 'utf8').digest('hex');
      app.repos.settings.set(
        'auth_clients',
        JSON.stringify([{ id: 'c9', name: 'x', hash, createdAt: new Date().toISOString() }]),
      );
      const port = await startListening(app);
      const ws = await connectWs(port, `/ws?token=${clientToken}`);
      const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));

      const res = await app.inject({
        method: 'DELETE',
        url: '/api/auth/clients/c9',
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
      });
      expect(res.statusCode).toBe(204);
      expect(await closed).toBe(4401);
    });

    it('refuses the upgrade with 401 when no token at all is provided', async () => {
      enableAuthToken(app);
      const port = await startListening(app);

      expect(await refusedUpgrade(port, `/ws`)).toEqual({
        opened: false,
        error: 'Unexpected server response: 401',
      });
    });

    it('refuses the upgrade with 401 when client token has different length than server token', async () => {
      // Guards the `provided.length !== actual.length` early-out before
      // timingSafeEqual (which throws on unequal lengths).
      enableAuthToken(app, 'long-server-token-64chars');
      const port = await startListening(app);

      expect(await refusedUpgrade(port, `/ws?token=short`)).toEqual({
        opened: false,
        error: 'Unexpected server response: 401',
      });
    });

    // Review 2026-11-12 #28: the only frame a client sends is a ping. ws's
    // default accepted 100 MiB per frame and parsed it on the event loop.
    it('closes a socket that sends an oversized frame with 1009, and keeps serving', async () => {
      enableAuthToken(app);
      const port = await startListening(app);
      const ws = await connectWs(port);
      const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
      ws.send('x'.repeat(128 * 1024));
      expect(await closed).toBe(1009);
      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);
    });

    // Review 2026-11-12 #28: a peer that never answers the close frame held
    // its socket (and whatever it streamed into it) for ws's 30 s default.
    it('drops a socket that never answers the close within a few seconds', async () => {
      await app.close();
      app = await createAuthTestServer();
      enableAuthToken(app);
      const clientToken = 'paired-client-token-silent-0123456789';
      const hash = createHash('sha256').update(clientToken, 'utf8').digest('hex');
      app.repos.settings.set(
        'auth_clients',
        JSON.stringify([{ id: 'c7', name: 'x', hash, createdAt: new Date().toISOString() }]),
      );
      const port = await startListening(app);
      const raw = net.connect(port, '127.0.0.1');
      const upgraded = new Promise<void>((resolve) => {
        raw.once('data', (chunk: Buffer) => {
          if (chunk.toString('latin1').startsWith('HTTP/1.1 101')) resolve();
        });
      });
      const ended = new Promise<number>((resolve) => raw.on('close', () => resolve(Date.now())));
      raw.write(
        `GET /ws?token=${clientToken} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
          'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n` +
          'Sec-WebSocket-Version: 13\r\n\r\n',
      );
      await upgraded;
      // Revoking closes the socket with 4401; the raw peer never answers.
      const revokedAt = Date.now();
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/auth/clients/c7',
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
      });
      expect(res.statusCode).toBe(204);
      expect((await ended) - revokedAt).toBeLessThan(4000);
    }, 10_000);

    it('should accept the connection when token matches server token', async () => {
      enableAuthToken(app);
      const port = await startListening(app);
      const ws = await connectWs(port); // default path uses ?token=TEST_TOKEN

      const msg = await waitForMessage<{
        type: string;
        payload: { running: boolean };
      }>(ws, 'service:status');
      expect(msg.type).toBe('service:status');
      expect(msg.payload.running).toBe(true);
    });
  });
});
