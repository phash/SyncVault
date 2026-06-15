import type { BrowserWindow } from 'electron';

export type ServiceStatus = 'running' | 'stopped' | 'error';

/** Activity state derived from the WS job events (FUNC-S-59). */
export type ActivityStatus = 'idle' | 'running' | 'error';

export class ServiceManager {
  private readonly baseUrl: string;
  private readonly wsUrl: string;
  private readonly tokenProvider: () => string | null;
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private mainWindow: BrowserWindow | null = null;
  // FUNC-S-58/59: a consumer for the forwarded job events. Wired to the tray
  // in electron-main so the tray icon + "Status" line actually update during
  // a sync (previously the WS forwarded to dead-ended renderer channels and
  // TrayManager.updateStatus was never called in production).
  private onActivityChange: ((status: ActivityStatus) => void) | null = null;

  constructor(baseUrl = 'http://localhost:7432', tokenProvider: () => string | null = () => null) {
    this.baseUrl = baseUrl;
    this.wsUrl = baseUrl.replace(/^http/, 'ws') + '/ws';
    this.tokenProvider = tokenProvider;
  }

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window;
  }

  /** Register a callback invoked when sync activity transitions. */
  setActivityListener(listener: (status: ActivityStatus) => void): void {
    this.onActivityChange = listener;
  }

  async checkStatus(): Promise<ServiceStatus> {
    try {
      const response = await fetch(`${this.baseUrl}/health`);
      if (response.ok) {
        return 'running';
      }
      return 'error';
    } catch {
      return 'stopped';
    }
  }

  connectWebSocket(): void {
    if (this.ws) {
      this.ws.close();
    }

    // If the auth token is not yet cached, the embedded service may still be
    // starting up.  Rather than connecting without a token (which would cause a
    // 4401 rejection and a 5s reconnect delay), retry quickly until the token
    // becomes available.
    const token = this.tokenProvider();
    if (!token) {
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connectWebSocket();
      }, 100);
      return;
    }

    try {
      const wsUrl = `${this.wsUrl}?token=${encodeURIComponent(token)}`;
      this.ws = new WebSocket(wsUrl);

      this.ws.addEventListener('open', () => {
        this.clearReconnectTimer();
        this.notifyRenderer('service:status-changed', 'running');
      });

      this.ws.addEventListener('message', (event: MessageEvent<unknown>) => {
        this.handleMessage(event.data);
      });

      this.ws.addEventListener('close', () => {
        this.ws = null;
        this.notifyRenderer('service:status-changed', 'stopped');
        this.scheduleReconnect();
      });

      this.ws.addEventListener('error', () => {
        // Error will trigger close, which handles reconnect
      });
    } catch {
      this.scheduleReconnect();
    }
  }

  private handleMessage(data: unknown): void {
    try {
      const message =
        typeof data === 'string' ? (JSON.parse(data) as Record<string, unknown>) : null;
      if (!message || typeof message['type'] !== 'string') return;

      const type = message['type'];

      if (type === 'job:progress') {
        this.notifyRenderer('job:progress', message['payload']);
        this.onActivityChange?.('running');
      } else if (type === 'job:finished') {
        this.notifyRenderer('job:finished', message['payload']);
        // FUNC-S-59: a finished job with a non-success status drives the tray
        // to the error icon; otherwise back to idle.
        const payload = message['payload'];
        const status =
          payload &&
          typeof payload === 'object' &&
          (payload as Record<string, unknown>)['status'] !== 'success' &&
          (payload as Record<string, unknown>)['status'] !== undefined
            ? 'error'
            : 'idle';
        this.onActivityChange?.(status);
      } else if (type === 'job:error') {
        this.onActivityChange?.('error');
      }
    } catch {
      // Ignore malformed messages
    }
  }

  private notifyRenderer(channel: string, ...args: unknown[]): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(channel, ...args);
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.connectWebSocket();
    }, 5000);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  disconnect(): void {
    this.clearReconnectTimer();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
