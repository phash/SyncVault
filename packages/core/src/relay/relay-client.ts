// ---------------------------------------------------------------------------
// SyncVault — RelayClient
// WebSocket relay client for connecting to the relay server.
// ---------------------------------------------------------------------------

import WebSocket from 'ws';
import { randomUUID } from 'crypto';
import type { RelayMessage } from './relay-server.js';
import { createConsoleLogger, type StructuredLogger } from '../logging/structured-logger.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type ForwardHandler = (
  sourcePeerId: string,
  method: string,
  path: string,
  body: unknown,
) => Promise<{ status: number; body: unknown }>;

interface PendingRequest {
  resolve: (value: { status: number; body: unknown }) => void;
  reject: (reason: Error) => void;
}

// ---------------------------------------------------------------------------
// RelayClient
// ---------------------------------------------------------------------------

export class RelayClient {
  private ws: WebSocket | null = null;
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private forwardHandler: ForwardHandler | null = null;
  private readonly logger: StructuredLogger;

  constructor(
    private readonly localPeerId: string,
    logger?: StructuredLogger,
  ) {
    this.logger = logger ?? createConsoleLogger('relay-client');
  }

  /** Connect to the relay server and register this peer. */
  async connect(relayUrl: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(relayUrl);
      this.ws = ws;

      ws.on('open', () => {
        // Send register message
        const registerMsg: RelayMessage = {
          type: 'register',
          peerId: this.localPeerId,
        };
        ws.send(JSON.stringify(registerMsg));
        resolve();
      });

      ws.on('error', (err: Error) => {
        reject(err);
      });

      ws.on('message', (data: WebSocket.Data) => {
        this.handleMessage(data);
      });

      ws.on('close', () => {
        // Reject all pending requests
        for (const [, pending] of this.pendingRequests) {
          pending.reject(new Error('Connection closed'));
        }
        this.pendingRequests.clear();
      });
    });
  }

  /** Send a request to a target peer via the relay. */
  request(
    targetPeerId: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('Not connected to relay'));
        return;
      }

      const requestId = randomUUID();
      this.pendingRequests.set(requestId, { resolve, reject });

      const msg: RelayMessage = {
        type: 'request',
        requestId,
        targetPeerId,
        method,
        path,
        body,
      };

      this.ws.send(JSON.stringify(msg));
    });
  }

  /** Register a handler for incoming forwarded requests. */
  onForward(handler: ForwardHandler): void {
    this.forwardHandler = handler;
  }

  /** Disconnect from the relay server. */
  disconnect(): void {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  // ── Private ─────────────────────────────────────────────────────────

  private handleMessage(data: WebSocket.Data): void {
    let msg: RelayMessage;
    try {
      const raw = typeof data === 'string' ? data : (data as Buffer).toString('utf8');
      msg = JSON.parse(raw) as RelayMessage;
    } catch {
      return;
    }

    switch (msg.type) {
      case 'response':
        this.handleResponse(msg);
        break;

      case 'error':
        this.handleError(msg);
        break;

      case 'forward':
        this.handleForward(msg);
        break;

      case 'pong':
        // Heartbeat response; no action needed
        break;

      default:
        break;
    }
  }

  private handleResponse(msg: Extract<RelayMessage, { type: 'response' }>): void {
    const pending = this.pendingRequests.get(msg.requestId);
    if (!pending) return;

    this.pendingRequests.delete(msg.requestId);
    pending.resolve({ status: msg.status, body: msg.body });
  }

  private handleError(msg: Extract<RelayMessage, { type: 'error' }>): void {
    if (msg.requestId) {
      const pending = this.pendingRequests.get(msg.requestId);
      if (pending) {
        this.pendingRequests.delete(msg.requestId);
        pending.reject(new Error(msg.message));
      }
    }
  }

  private handleForward(msg: Extract<RelayMessage, { type: 'forward' }>): void {
    if (!this.forwardHandler || !this.ws) return;

    this.forwardHandler(msg.sourcePeerId, msg.method, msg.path, msg.body)
      .then((result) => {
        const responseMsg: RelayMessage = {
          type: 'response',
          requestId: msg.requestId,
          status: result.status,
          body: result.body,
        };
        this.ws?.send(JSON.stringify(responseMsg));
      })
      .catch((err: unknown) => {
        // CLEAN-07: record the original cause before replying with a generic
        // 500 — a failing relay handler was previously invisible server-side.
        this.logger.warn('Relay forward handler failed', {
          requestId: msg.requestId,
          sourcePeerId: msg.sourcePeerId,
          error: err instanceof Error ? err.message : String(err),
        });
        const errorMsg: RelayMessage = {
          type: 'response',
          requestId: msg.requestId,
          status: 500,
          body: { error: 'Internal handler error' },
        };
        this.ws?.send(JSON.stringify(errorMsg));
      });
  }
}
