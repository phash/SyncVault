import type { BrowserWindow } from 'electron';

export type ServiceStatus = 'running' | 'stopped' | 'error';

export class ServiceManager {
  private readonly baseUrl: string;
  private readonly wsUrl: string;
  private ws: WebSocket | null = null;
  private authToken: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private mainWindow: BrowserWindow | null = null;

  constructor(baseUrl = 'http://localhost:7432') {
    this.baseUrl = baseUrl;
    this.wsUrl = baseUrl.replace(/^http/, 'ws') + '/ws';
  }

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window;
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

  async getAuthToken(): Promise<string | null> {
    if (this.authToken) {
      return this.authToken;
    }

    try {
      const response = await fetch(`${this.baseUrl}/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });

      if (response.ok) {
        const data = (await response.json()) as { token: string };
        this.authToken = data.token;
        return this.authToken;
      }
      return null;
    } catch {
      return null;
    }
  }

  connectWebSocket(): void {
    if (this.ws) {
      this.ws.close();
    }

    try {
      this.ws = new WebSocket(this.wsUrl);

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
      const message = typeof data === 'string' ? (JSON.parse(data) as Record<string, unknown>) : null;
      if (!message || typeof message['type'] !== 'string') return;

      const type = message['type'];

      if (type === 'job:progress') {
        this.notifyRenderer('job:progress', message['payload']);
      } else if (type === 'job:finished') {
        this.notifyRenderer('job:finished', message['payload']);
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
    this.authToken = null;
  }
}
