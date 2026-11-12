import type { BrowserWindow } from 'electron';
import { SERVICE_BASE_URL } from '../shared/service-endpoint.js';
import { EndedRuns } from '../shared/ended-runs.js';

export type ServiceStatus = 'running' | 'stopped' | 'error';

/** Activity state derived from the WS job events (FUNC-S-59). */
export type ActivityStatus = 'idle' | 'running' | 'error';

export class ServiceManager {
  private readonly baseUrl: string;
  private readonly wsUrl: string;
  private readonly tokenProvider: () => string | null | Promise<string | null>;
  /** Called whenever the connection drops (the listener may change). */
  private onDisconnect: (() => void) | null = null;
  /** Consecutive token-less retries, for the backoff below. */
  private tokenRetries = 0;
  private ws: WebSocket | null = null;
  /**
   * M-2: bumped by every connect attempt and by disconnect(). A token fetch,
   * a retry or a socket event that belongs to an older generation is
   * stale — after disconnect() (quit) nothing may revive the connection.
   */
  private generation = 0;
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
  // Review 2026-11-12 #7: runs whose job:finished / job:error arrived.
  private readonly endedRuns = new EndedRuns();
  private lastRunFailed = false;
  /**
   * Review 2026-11-12 #74: the last value handed to the listener. The tray is
   * rebuilt (icon from disk, tooltip, menu) per report, and a sync sends ~10
   * progress frames a second — report changes only.
   */
  private lastReported: ActivityStatus | null = null;

  constructor(
    baseUrl = SERVICE_BASE_URL,
    tokenProvider: () => string | null | Promise<string | null> = () => null,
  ) {
    this.baseUrl = baseUrl;
    this.wsUrl = baseUrl.replace(/^http/, 'ws') + '/ws';
    this.tokenProvider = tokenProvider;
  }

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window;
  }

  /** SEC-10: called on every lost connection, so the token is re-verified. */
  setDisconnectListener(listener: () => void): void {
    this.onDisconnect = listener;
  }

  /** Register a callback invoked when sync activity transitions. */
  setActivityListener(listener: (status: ActivityStatus) => void): void {
    this.onActivityChange = listener;
    // A new listener has seen nothing yet: the next event reports.
    this.lastReported = null;
  }

  private reportActivity(): void {
    const activity = this.currentActivity();
    if (activity === this.lastReported) return;
    this.lastReported = activity;
    this.onActivityChange?.(activity);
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
    this.clearReconnectTimer();
    const gen = ++this.generation;
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }

    // If no token is available yet — the embedded service still starting, or
    // a Windows Service this user is not paired with / could not verify —
    // retry instead of connecting without one (a 4401 and a 5 s delay). Fast
    // at first, then backing off: a user who never pairs must not cost a
    // retry every 100 ms forever.
    const provided = this.tokenProvider();
    // A synchronous provider connects synchronously, as before.
    if (provided instanceof Promise) {
      void provided.then(
        (token) => this.connectWith(token, gen),
        () => this.connectWith(null, gen),
      );
    } else this.connectWith(provided, gen);
  }

  private connectWith(token: string | null, gen: number): void {
    // M-2: disconnected (or superseded) while the token was being fetched.
    if (gen !== this.generation) return;
    if (!token) {
      const delay = Math.min(100 * 2 ** this.tokenRetries, 5000);
      this.tokenRetries++;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connectWebSocket();
      }, delay);
      return;
    }
    this.tokenRetries = 0;
    this.openSocket(token, gen);
  }

  private openSocket(token: string, gen: number): void {
    try {
      const wsUrl = `${this.wsUrl}?token=${encodeURIComponent(token)}`;
      const socket = new WebSocket(wsUrl);
      this.ws = socket;

      socket.addEventListener('open', () => {
        if (gen !== this.generation) {
          socket.close();
          return;
        }
        this.clearReconnectTimer();
        this.notifyRenderer('service:status-changed', 'running');
      });

      socket.addEventListener('message', (event: MessageEvent<unknown>) => {
        if (gen === this.generation) this.handleMessage(event.data);
      });

      socket.addEventListener('close', () => {
        if (this.ws === socket) this.ws = null;
        // Always: whichever socket closed, the listener may have changed.
        this.onDisconnect?.();
        // A socket closed by disconnect() or superseded by a newer connect
        // must not schedule a reconnect of its own.
        if (gen !== this.generation) return;
        // Whatever ended while disconnected never reports back to us.
        this.activeRuns.clear();
        this.reportActivity();
        this.notifyRenderer('service:status-changed', 'stopped');
        this.scheduleReconnect();
      });

      socket.addEventListener('error', () => {
        // Error will trigger close, which handles reconnect
      });
    } catch {
      if (gen === this.generation) this.scheduleReconnect();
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
        case 'job:resumed':
          if (runId) {
            this.endedRuns.delete(runId);
            this.activeRuns.add(runId);
          }
          this.lastRunFailed = false;
          break;
        case 'job:progress':
          this.notifyRenderer('job:progress', payload);
          // #7: a frame after the run's end (a copy in flight at Stop) must
          // not make the tray busy again.
          if (runId && !this.endedRuns.has(runId)) this.activeRuns.add(runId);
          break;
        case 'job:finished': {
          this.notifyRenderer('job:finished', payload);
          if (runId) {
            this.activeRuns.delete(runId);
            this.endedRuns.add(runId);
          }
          // FUNC-S-59: a non-success finish drives the tray to the error
          // icon. A user cancel is not a failure.
          const status = fields['status'];
          this.lastRunFailed =
            status !== undefined && status !== 'success' && status !== 'cancelled';
          break;
        }
        case 'job:error':
          if (runId) {
            this.activeRuns.delete(runId);
            this.endedRuns.add(runId);
          }
          this.lastRunFailed = true;
          break;
        case 'job:paused':
          // APP-30: a paused run is no longer copying.
          if (runId) this.activeRuns.delete(runId);
          break;
        case 'job:skipped':
          // Nothing started; re-report so the tray reflects the real state.
          break;
        case 'step:started':
          // 0.10.4: a Sicherung sends no job:* events. Its steps carry the
          // run id (its `runs` row) — the first one makes the tray busy.
          if (runId && !this.endedRuns.has(runId)) this.activeRuns.add(runId);
          this.lastRunFailed = false;
          break;
        case 'workflow:finished': {
          if (runId) {
            this.activeRuns.delete(runId);
            this.endedRuns.add(runId);
          }
          // As for jobs: a user cancel is not a failure, anything else that
          // is not a clean success turns the tray red.
          const status = fields['status'];
          this.lastRunFailed =
            status !== undefined && status !== 'success' && status !== 'cancelled';
          break;
        }
        default:
          return;
      }
      this.reportActivity();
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
    this.generation++;
    this.clearReconnectTimer();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
