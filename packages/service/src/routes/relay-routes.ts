// ---------------------------------------------------------------------------
// SyncVault — Relay Routes
// WebSocket relay endpoint + REST status for multi-computer sync.
//
// Routes:
//   GET /relay              WebSocket endpoint for peer connections
//   GET /api/relay/status   Relay server status (connected peers, uptime)
//   GET /api/relay/peers    List connected peer IDs
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { RelayServer } from '@syncvault/core';

const relayServer = new RelayServer();

export default function relayRoutes(app: FastifyInstance): void {
  // ── GET /relay — WebSocket endpoint ───────────────────────────────────
  // Auth: relay WebSocket accepts auth token via `?token=` query parameter,
  // matching the REST API bearer auth mechanism.
  app.get('/relay', { websocket: true }, (socket, request: FastifyRequest) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const token = url.searchParams.get('token');
    const currentToken = app.repos.settings.get('auth_token');

    if (currentToken && (!token || token !== currentToken)) {
      socket.close(4401, 'Unauthorized');
      return;
    }

    const peerId = (request.query as Record<string, string>)['peerId'] ?? '';
    if (!peerId) {
      socket.close(1008, 'peerId required');
      return;
    }
    relayServer.handleConnection(socket, peerId);
  });

  // ── GET /relay/status ──────────────────────────────────────────────────
  // Note: These REST routes are registered without a prefix in server.ts
  // because the /relay WS endpoint must be at the root. The /api prefix is
  // added by server.ts via `{ prefix: '/api' }` for a separate plugin
  // instance, or hardcoded here. We keep them under /api via explicit path
  // since the WS route needs to stay at /relay (no prefix).
  app.get('/api/relay/status', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.send({
      data: {
        connectedPeers: relayServer.getPeers().length,
        uptime: process.uptime(),
      },
    });
  });

  // ── GET /api/relay/peers ──────────────────────────────────────────────
  app.get('/api/relay/peers', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.send({ data: relayServer.getPeers() });
  });
}

export { relayServer };
