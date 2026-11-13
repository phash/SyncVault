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
// Pending request tracker (maps requestId → source and target peer)
// ---------------------------------------------------------------------------

/** How long the relay waits for the target's answer before it tells the source. */
export const RELAY_REQUEST_TIMEOUT_MS = 30_000;

type PendingRequest = {
  sourcePeerId: string;
  /** Only this peer may answer (review 2026-11-12 #202). */
  targetPeerId: string;
  timer: ReturnType<typeof setTimeout>;
};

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

    // Every handler checks that `ws` is still the peer's current socket: a
    // replaced socket's close handshake completes AFTER its successor was
    // stored, and must not unregister it (review 2026-11-12 #202).
    ws.on('message', (data: WebSocket.Data) => {
      if (this.peers.get(peerId) !== ws) return;
      this.handleMessage(peerId, data);
    });

    ws.on('close', () => {
      this.removePeer(peerId, ws);
    });

    ws.on('error', () => {
      this.removePeer(peerId, ws);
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
      this.removePeer(peerId, ws);
    }
  }

  // ── Private helpers ─────────────────────────────────────────────────

  /** Removes the peer only while `ws` is still its registered socket. */
  private removePeer(peerId: string, ws: WebSocket): void {
    if (this.peers.get(peerId) !== ws) return;
    this.peers.delete(peerId);
    // Clean up any pending requests from this peer
    for (const [reqId, pending] of this.pendingRequests) {
      if (pending.sourcePeerId === peerId) {
        clearTimeout(pending.timer);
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
    const previous = this.pendingRequests.get(msg.requestId);
    if (previous && previous.sourcePeerId !== fromPeerId) {
      // Pending for another peer: taking the entry over would hand that
      // peer's answer to this one. The newcomer picks another id.
      this.sendTo(fromPeerId, {
        type: 'error',
        requestId: msg.requestId,
        message: 'duplicate requestId',
      });
      return;
    }
    if (previous) clearTimeout(previous.timer);
    const requestId = msg.requestId;
    const timer = setTimeout(() => {
      const pending = this.pendingRequests.get(requestId);
      if (pending?.timer !== timer) return;
      this.pendingRequests.delete(requestId);
      this.sendTo(pending.sourcePeerId, { type: 'error', requestId, message: 'timeout' });
    }, RELAY_REQUEST_TIMEOUT_MS);
    timer.unref?.();
    this.pendingRequests.set(requestId, {
      sourcePeerId: fromPeerId,
      targetPeerId: msg.targetPeerId,
      timer,
    });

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
    fromPeerId: string,
    msg: Extract<RelayMessage, { type: 'response' }>,
  ): void {
    const pending = this.pendingRequests.get(msg.requestId);
    // Only the peer the request was forwarded to may answer it.
    if (!pending || pending.targetPeerId !== fromPeerId) return;

    clearTimeout(pending.timer);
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
