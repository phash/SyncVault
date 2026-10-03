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
  // APP-30: run ids currently active, so one finishing/paused run doesn't
  // flip the tray to idle while another is still copying.
  private readonly activeRuns = new Set<string>();
  private lastRunFailed = false;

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
        // Whatever ended while disconnected never reports back to us.
        this.activeRuns.clear();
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
      const payload = message['payload'];
      const fields =
        payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
      const runId = typeof fields['runId'] === 'string' ? fields['runId'] : null;

      switch (type) {
        case 'job:started':
          if (runId) this.activeRuns.add(runId);
          this.lastRunFailed = false;
          break;
        case 'job:progress':
          this.notifyRenderer('job:progress', payload);
          if (runId) this.activeRuns.add(runId);
          break;
        case 'job:finished': {
          this.notifyRenderer('job:finished', payload);
          if (runId) this.activeRuns.delete(runId);
          // FUNC-S-59: a non-success finish drives the tray to the error
          // icon. A user cancel is not a failure.
          const status = fields['status'];
          this.lastRunFailed =
            status !== undefined && status !== 'success' && status !== 'cancelled';
          break;
        }
        case 'job:error':
          if (runId) this.activeRuns.delete(runId);
          this.lastRunFailed = true;
          break;
        case 'job:paused':
          // APP-30: a paused run is no longer copying.
          if (runId) this.activeRuns.delete(runId);
          break;
        case 'job:skipped':
          // Nothing started; re-report so the tray reflects the real state.
          break;
        default:
          return;
      }
      this.onActivityChange?.(this.currentActivity());
    } catch {
      // Ignore malformed messages
    }
  }

  private currentActivity(): ActivityStatus {
    if (this.activeRuns.size > 0) return 'running';
    return this.lastRunFailed ? 'error' : 'idle';
  }

  /**
   * Runs currently active as seen over the WebSocket. Used for the quit /
   * install confirmations when there is no embedded engine to ask (dev).
   */
  getActiveRunCount(): number {
    return this.activeRuns.size;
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
