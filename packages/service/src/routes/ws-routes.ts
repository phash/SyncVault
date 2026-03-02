// ---------------------------------------------------------------------------
// SyncVault — WebSocket Routes
// ---------------------------------------------------------------------------

import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';

// ---------------------------------------------------------------------------
// WebSocket message types
// ---------------------------------------------------------------------------

interface WsMessage {
  type: string;
  payload: unknown;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function wsRoutes(app: FastifyInstance): void {
  const syncEngine = app.syncEngine;
  const clients = new Set<WebSocket>();

  /**
   * Broadcast a JSON message to all connected WebSocket clients.
   */
  function broadcast(message: WsMessage): void {
    const data = JSON.stringify(message);
    for (const client of clients) {
      if (client.readyState === 1 /* WebSocket.OPEN */) {
        client.send(data);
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

  // Register WebSocket endpoint
  app.get('/ws', { websocket: true }, (socket: WebSocket) => {
    clients.add(socket);

    app.log.info(`WebSocket client connected (total: ${clients.size})`);

    // Send current status on connect
    socket.send(
      JSON.stringify({
        type: 'service:status',
        payload: {
          running: true,
          activeJobs: syncEngine.getRunningJobs(),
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
      app.log.info(`WebSocket client disconnected (total: ${clients.size})`);
    });

    socket.on('error', (err: Error) => {
      app.log.error({ err }, 'WebSocket error');
      clients.delete(socket);
    });
  });
}
