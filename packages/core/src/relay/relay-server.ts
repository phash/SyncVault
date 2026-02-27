// ---------------------------------------------------------------------------
// SyncVault — RelayServer
// WebSocket relay server for multi-computer sync across NAT boundaries.
// Peers connect via WebSocket and the relay forwards messages between them.
// ---------------------------------------------------------------------------

import type WebSocket from 'ws';

// ---------------------------------------------------------------------------
// Message types
// ---------------------------------------------------------------------------

export type RelayMessage =
  | { type: 'register'; peerId: string }
  | {
      type: 'request';
      requestId: string;
      targetPeerId: string;
      method: string;
      path: string;
      body?: unknown;
    }
  | {
      type: 'forward';
      requestId: string;
      sourcePeerId: string;
      method: string;
      path: string;
      body?: unknown;
    }
  | { type: 'response'; requestId: string; status: number; body: unknown }
  | { type: 'error'; requestId?: string; message: string }
  | { type: 'ping' }
  | { type: 'pong' };

// ---------------------------------------------------------------------------
// Pending request tracker (maps requestId → source peerId)
// ---------------------------------------------------------------------------

type PendingRequest = { sourcePeerId: string };

// ---------------------------------------------------------------------------
// RelayServer
// ---------------------------------------------------------------------------

export class RelayServer {
  private readonly peers = new Map<string, WebSocket>();
  private readonly pendingRequests = new Map<string, PendingRequest>();

  /**
   * Handle a new WebSocket connection for the given peer.
   * If a connection already exists for this peerId, the old one is closed.
   */
  handleConnection(ws: WebSocket, peerId: string): void {
    // Close existing connection for same peer
    const existing = this.peers.get(peerId);
    if (existing) {
      existing.close(1000, 'replaced');
    }

    this.peers.set(peerId, ws);

    ws.on('message', (data: WebSocket.Data) => {
      this.handleMessage(peerId, data);
    });

    ws.on('close', () => {
      this.removePeer(peerId);
    });

    ws.on('error', () => {
      this.removePeer(peerId);
    });
  }

  /** Returns list of connected peer IDs. */
  getPeers(): string[] {
    return Array.from(this.peers.keys());
  }

  /** Disconnect and remove a peer. */
  disconnect(peerId: string): void {
    const ws = this.peers.get(peerId);
    if (ws) {
      ws.close(1000, 'disconnected');
      this.peers.delete(peerId);
    }
  }

  // ── Private helpers ─────────────────────────────────────────────────

  private removePeer(peerId: string): void {
    this.peers.delete(peerId);
    // Clean up any pending requests from this peer
    for (const [reqId, pending] of this.pendingRequests) {
      if (pending.sourcePeerId === peerId) {
        this.pendingRequests.delete(reqId);
      }
    }
  }

  private handleMessage(fromPeerId: string, data: WebSocket.Data): void {
    let msg: RelayMessage;
    try {
      const raw = typeof data === 'string' ? data : (data as Buffer).toString('utf8');
      msg = JSON.parse(raw) as RelayMessage;
    } catch {
      this.sendTo(fromPeerId, { type: 'error', message: 'Invalid JSON' });
      return;
    }

    switch (msg.type) {
      case 'register':
        // Already registered via handleConnection; acknowledge silently
        break;

      case 'request':
        this.handleRequest(fromPeerId, msg);
        break;

      case 'response':
        this.handleResponse(fromPeerId, msg);
        break;

      case 'ping':
        this.sendTo(fromPeerId, { type: 'pong' });
        break;

      default:
        // Ignore unknown message types
        break;
    }
  }

  private handleRequest(fromPeerId: string, msg: Extract<RelayMessage, { type: 'request' }>): void {
    const targetWs = this.peers.get(msg.targetPeerId);

    if (!targetWs) {
      this.sendTo(fromPeerId, {
        type: 'error',
        requestId: msg.requestId,
        message: `Peer not found: ${msg.targetPeerId}`,
      });
      return;
    }

    // Track pending request so we can route the response back
    this.pendingRequests.set(msg.requestId, { sourcePeerId: fromPeerId });

    // Forward to target as 'forward' type
    const forwardMsg: RelayMessage = {
      type: 'forward',
      requestId: msg.requestId,
      sourcePeerId: fromPeerId,
      method: msg.method,
      path: msg.path,
      body: msg.body,
    };

    targetWs.send(JSON.stringify(forwardMsg));
  }

  private handleResponse(
    _fromPeerId: string,
    msg: Extract<RelayMessage, { type: 'response' }>,
  ): void {
    const pending = this.pendingRequests.get(msg.requestId);
    if (!pending) return;

    this.pendingRequests.delete(msg.requestId);
    this.sendTo(pending.sourcePeerId, msg);
  }

  private sendTo(peerId: string, msg: RelayMessage): void {
    const ws = this.peers.get(peerId);
    if (ws) {
      ws.send(JSON.stringify(msg));
    }
  }
}
