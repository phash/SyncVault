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
  app.get('/relay', { websocket: true }, (socket, request: FastifyRequest) => {
    const peerId = (request.query as Record<string, string>)['peerId'] ?? '';
    if (!peerId) {
      socket.close(1008, 'peerId required');
      return;
    }
    relayServer.handleConnection(socket, peerId);
  });

  // ── GET /api/relay/status ─────────────────────────────────────────────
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
