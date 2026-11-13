// ---------------------------------------------------------------------------
// SyncVault — WebSocket Routes
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import {
  authenticateToken,
  clientTokensSuspended,
  HARDEN_FIRST_REFUSAL,
  onClientRevoked,
} from '../auth.js';

// ---------------------------------------------------------------------------
// WebSocket message types
// ---------------------------------------------------------------------------

interface WsMessage {
  type: string;
  payload: unknown;
}

// ---------------------------------------------------------------------------
// Frame and close limits (review 2026-11-12 #28) — passed to the ws server in
// `server.ts`. A client sends only `{type:'ping'}`.
// ---------------------------------------------------------------------------

export const WS_MAX_PAYLOAD = 64 * 1024;
export const WS_CLOSE_TIMEOUT_MS = 2000;

// ---------------------------------------------------------------------------
// Backpressure (review 2026-11-12 #201)
// ---------------------------------------------------------------------------
// A client that stops reading (renderer hung, paused in DevTools) used to
// make `ws` queue every frame in this process for the life of the socket —
// tens to hundreds of MB over a long run. Above a soft cap the frames that
// only animate (progress, live log lines) are dropped for that client; the
// run log keeps every line and the pages reload over REST on the terminal
// events, which are always sent. Above a hard cap the socket is closed; the
// renderer reconnects and gets a `service:status` snapshot.

export const WS_SOFT_BUFFER_CAP = 1024 * 1024;
export const WS_HARD_BUFFER_CAP = 16 * 1024 * 1024;
const DROPPABLE = new Set(['job:progress', 'step:progress', 'step:log']);

/** The part of a `ws` socket the delivery decision needs. */
interface FrameTarget {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code: number, reason: string): void;
}

export function deliverFrame(
  client: FrameTarget,
  type: string,
  data: string,
): 'sent' | 'dropped' | 'closed' | 'skipped' {
  if (client.readyState !== 1 /* WebSocket.OPEN */) return 'skipped';
  if (client.bufferedAmount > WS_HARD_BUFFER_CAP) {
    client.close(1013, 'Slow consumer');
    return 'closed';
  }
  if (client.bufferedAmount > WS_SOFT_BUFFER_CAP && DROPPABLE.has(type)) return 'dropped';
  client.send(data);
  return 'sent';
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export interface WsRoutesOptions {
  /** The Windows account the service runs as (service mode only). */
  serviceAccount?: 'localsystem' | 'virtual' | 'other';
}

export default function wsRoutes(app: FastifyInstance, options: WsRoutesOptions = {}): void {
  const syncEngine = app.syncEngine;
  const clients = new Set<WebSocket>();
  /** Which paired client opened a socket — to cut it off when revoked. */
  const socketClients = new Map<WebSocket, string>();
  const stopListening = onClientRevoked((clientId) => {
    for (const [socket, owner] of socketClients) {
      if (owner !== clientId) continue;
      socketClients.delete(socket);
      clients.delete(socket);
      socket.close(4401, 'Revoked');
    }
  });
  app.addHook('onClose', () => {
    stopListening();
  });

  /**
   * Broadcast a JSON message to all connected WebSocket clients.
   */
  function broadcast(message: WsMessage): void {
    const data = JSON.stringify(message);
    for (const client of clients) {
      if (deliverFrame(client, message.type, data) === 'closed') {
        clients.delete(client);
        socketClients.delete(client);
        app.log.warn('WebSocket client closed: it stopped reading (slow consumer)');
      }
    }
  }

  // Subscribe to sync engine events
  syncEngine.on('job:started', (event) => {
    broadcast({ type: 'job:started', payload: event });
  });

  syncEngine.on('job:progress', (progress) => {
    broadcast({ type: 'job:progress', payload: progress });
  });

  syncEngine.on('job:finished', (event) => {
    broadcast({ type: 'job:finished', payload: event });
  });

  syncEngine.on('job:error', (event) => {
    broadcast({ type: 'job:error', payload: event });
  });

  syncEngine.on('job:skipped', (event) => {
    broadcast({ type: 'job:skipped', payload: event });
  });

  // #165: the app's tray forgets a deleted or switched-off failed owner.
  syncEngine.on('owners:changed', (event) => {
    broadcast({ type: 'owners:changed', payload: event });
  });

  syncEngine.on('job:paused', (event) => {
    broadcast({ type: 'job:paused', payload: event });
  });

  syncEngine.on('job:resumed', (event) => {
    broadcast({ type: 'job:resumed', payload: event });
  });

  syncEngine.on('service:status', (status) => {
    broadcast({ type: 'service:status', payload: status });
  });

  // Forward step-level workflow events
  syncEngine.on('step:started', (event) => {
    broadcast({ type: 'step:started', payload: event });
  });
  syncEngine.on('step:progress', (event) => {
    broadcast({ type: 'step:progress', payload: event });
  });
  syncEngine.on('step:completed', (event) => {
    broadcast({ type: 'step:completed', payload: event });
  });
  syncEngine.on('step:log', (event) => {
    broadcast({ type: 'step:log', payload: event });
  });
  syncEngine.on('run:summary', (event) => {
    broadcast({ type: 'run:summary', payload: event });
  });
  // Review 2026-11-12 #12: a workflow run is registered — shown at once,
  // before its drive probe. Never droppable (not in DROPPABLE).
  syncEngine.on('workflow:started', (event) => {
    broadcast({ type: 'workflow:started', payload: event });
  });
  // 0.10.4: a Sicherung's terminal event; its `runs` row is final by now.
  // Workflows send no job:* events, so the tray and the pages need this one.
  syncEngine.on('workflow:finished', (event) => {
    broadcast({ type: 'workflow:finished', payload: event });
  });

  // Register WebSocket endpoint
  // Auth: WebSocket connections cannot pass custom headers easily, so we
  // accept the auth token via the `?token=` query parameter. The token is
  // validated against the same value used by the REST API bearer auth.
  //
  // SEC-C3 (v0.4.2): fail closed on missing server token. The old check
  // was `if (currentToken && ...)` — if `settings.get('auth_token')`
  // ever returned `null`/`undefined` (test DB wipe, future bug, race on
  // first boot), the entire check was skipped and /ws accepted anyone.
  // Same pattern as /relay's SEC-L12 v0.2.2 fix. timingSafeEqual matches
  // the REST auth plugin so token comparison is constant-time.
  //
  // Review 2026-11-12 #28: the token is checked BEFORE the upgrade
  // (`preValidation` on this route — the matched route, SEC-1). A refused
  // client gets HTTP 401 and never a socket it could stream into. The check
  // in the handler stays as defence in depth; a socket refused there is
  // terminated, not closed (a graceful close waits for the peer).
  const identityOf = (rawUrl: string | undefined): ReturnType<typeof authenticateToken> => {
    if (!app.repos.settings.get('auth_token')) return null;
    const token = new URL(rawUrl ?? '/', 'http://127.0.0.1').searchParams.get('token');
    // Same decision as the REST hook — master OR a paired client token.
    return authenticateToken(app.repos, token ?? '');
  };

  // Fix run 5: a client token is no credential while the service runs as
  // LocalSystem — the same rule as the REST hook (auth.ts).
  const suspended = (identity: ReturnType<typeof authenticateToken>): boolean =>
    identity?.kind === 'client' && clientTokensSuspended(options.serviceAccount);

  const preValidation = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const identity = identityOf(request.url);
    if (identity === null) {
      await reply.code(401).send({ error: 'Unauthorized' });
    } else if (suspended(identity)) {
      await reply.code(401).send(HARDEN_FIRST_REFUSAL);
    }
  };

  app.get('/ws', { websocket: true, preValidation }, (socket: WebSocket, request) => {
    const identity = identityOf(request.url);
    if (identity === null || suspended(identity)) {
      socket.terminate();
      return;
    }
    if (identity.kind === 'client') socketClients.set(socket, identity.clientId);

    clients.add(socket);

    app.log.info(`WebSocket client connected (total: ${clients.size})`);

    // Send current status on connect
    socket.send(
      JSON.stringify({
        type: 'service:status',
        payload: {
          running: true,
          activeJobs: syncEngine.getRunningIds(),
        },
      }),
    );

    socket.on('message', (raw: Buffer) => {
      try {
        const message = JSON.parse(raw.toString()) as { type?: string };
        // Handle ping/pong
        if (message.type === 'ping') {
          socket.send(JSON.stringify({ type: 'pong' }));
        }
      } catch {
        // Ignore invalid messages
      }
    });

    socket.on('close', () => {
      clients.delete(socket);
      socketClients.delete(socket);
      app.log.info(`WebSocket client disconnected (total: ${clients.size})`);
    });

    socket.on('error', (err: Error) => {
      app.log.error({ err }, 'WebSocket error');
      clients.delete(socket);
      socketClients.delete(socket);
    });
  });
}
