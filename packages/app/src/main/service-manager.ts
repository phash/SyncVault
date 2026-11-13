import type { BrowserWindow } from 'electron';
import { SERVICE_BASE_URL } from '../shared/service-endpoint.js';
import { EndedRuns } from '../shared/ended-runs.js';

/**
 * How long a pause holds back automatic starts — core's PAUSE_AUTO_LIFT_MS
 * (review 2026-11-12 #15), repeated here so the main process does not load
 * the core at start; service-manager.spec.ts checks the two agree.
 */
export const PAUSE_AUTO_LIFT_MS = 24 * 60 * 60 * 1000;

export type ServiceStatus = 'running' | 'stopped' | 'error';

/** Activity state derived from the WS job events (FUNC-S-59). */
export type ActivityStatus = 'idle' | 'running' | 'error' | 'paused';

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/**
 * The job or Sicherung a run event belongs to. Without one, a shared key —
 * never weaker than the old single flag.
 */
/**
 * Review 2026-11-12 #165: what the red tray says — the name of the job or
 * Sicherung that failed most recently (null while unknown) and how many
 * owners are failed in all.
 */
export interface FailedSummary {
  name: string | null;
  count: number;
}

/** Review 2026-11-12 #41: a live run end that should raise a desktop notification. */
export interface RunFailedInfo {
  ownerId: string;
  /** The job / Sicherung name, when the service told it; null otherwise. */
  ownerName: string | null;
  kind: 'job' | 'workflow';
  status: 'error' | 'warning';
}

/** How long a name lookup may take before the notification goes out without it. */
const NAME_LOOKUP_TIMEOUT_MS = 5_000;

function ownerOf(fields: Record<string, unknown>): string {
  const owner = fields['jobId'] ?? fields['workflowId'];
  return typeof owner === 'string' ? owner : '*';
}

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
  /** True after disconnect() until the next explicit connectWebSocket(). */
  private stopped = false;
  private mainWindow: BrowserWindow | null = null;
  // FUNC-S-58/59: a consumer for the forwarded job events. Wired to the tray
  // in electron-main so the tray icon + "Status" line actually update during
  // a sync (previously the WS forwarded to dead-ended renderer channels and
  // TrayManager.updateStatus was never called in production).
  private onActivityChange: ((status: ActivityStatus) => void) | null = null;
  /** Review 2026-11-12 #41: a live failure of an owner that was not failed yet. */
  private onRunFailed: ((info: RunFailedInfo) => void) | null = null;
  // APP-30: run ids currently active, so one finishing/paused run doesn't
  // flip the tray to idle while another is still copying.
  private readonly activeRuns = new Set<string>();
  // Review 2026-11-12 #7: runs whose job:finished / job:error arrived.
  private readonly endedRuns = new EndedRuns();
  /**
   * Review 2026-11-12 #82: owners (job or Sicherung id) whose last run failed
   * or ended with a warning. One global flag was cleared by the next start of
   * ANY job, so a failed nightly backup vanished from the tray by morning.
   * Only a success of the same owner clears its entry; a cancel changes
   * nothing. Rebuilt from the service's run history on every connect.
   */
  private readonly failedOwners = new Set<string>();
  /**
   * Review 2026-11-12 #127: owners with a paused run. Their automatic runs
   * are held back (up to 24 h); the tray says so instead of "Bereit".
   * Cleared when the owner runs again, ends, or is deleted / switched off.
   */
  private readonly pausedOwners = new Set<string>();
  /** A seeded pause leaves the tray when it lifts itself (#15). */
  private readonly pauseLiftTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** #165: job / Sicherung names by id, from the connect snapshot and lookups. */
  private readonly ownerNames = new Map<string, string>();
  /** #165: the token of the open connection, for name lookups. */
  private connection: { token: string; gen: number } | null = null;
  /**
   * Owners whose end the WebSocket reported while a seed snapshot was in
   * flight: newer than the snapshot, so the snapshot does not touch them.
   */
  private seedTouched: Set<string> | null = null;
  /**
   * Review 2026-11-12 #74: the last value handed to the listener. The tray is
   * rebuilt (icon from disk, tooltip, menu) per report, and a sync sends ~10
   * progress frames a second — report changes only.
   */
  private lastReported: string | null = null;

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

  /**
   * Review 2026-11-12 #41 (owner decision R3 #41): called for a live failed
   * or warned run end — once per owner until that owner succeeds again.
   * Failures read from the history at connect are never reported here.
   */
  setRunFailedListener(listener: (info: RunFailedInfo) => void): void {
    this.onRunFailed = listener;
  }

  private reportActivity(): void {
    const activity = this.currentActivity();
    // #165: a new name for the red tray is a change too.
    const summary =
      activity === 'error'
        ? this.failedSummary()
        : activity === 'paused'
          ? this.pausedSummary()
          : null;
    const key = summary ? `${activity}|${summary.count}|${summary.name ?? ''}` : activity;
    if (key === this.lastReported) return;
    this.lastReported = key;
    this.onActivityChange?.(activity);
  }

  /**
   * #165: the owner that failed most recently and has a known name, and the
   * number of failed owners. Owners are kept in the order they failed.
   */
  failedSummary(): FailedSummary {
    const owners = [...this.failedOwners];
    for (let i = owners.length - 1; i >= 0; i -= 1) {
      const name = this.ownerNames.get(owners[i] ?? '');
      if (name !== undefined) return { name, count: owners.length };
    }
    return { name: null, count: owners.length };
  }

  /** #127: the paused owner with a known name (most recent first) and the count. */
  pausedSummary(): FailedSummary {
    const owners = [...this.pausedOwners];
    for (let i = owners.length - 1; i >= 0; i -= 1) {
      const name = this.ownerNames.get(owners[i] ?? '');
      if (name !== undefined) return { name, count: owners.length };
    }
    return { name: null, count: owners.length };
  }

  /** Mark `owner` failed, as the most recent one. */
  private addFailed(owner: string, kind: 'job' | 'workflow', status: 'error' | 'warning'): void {
    // #41: only the first failure since the owner's last success notifies.
    const isNew = !this.failedOwners.has(owner);
    this.failedOwners.delete(owner);
    this.failedOwners.add(owner);
    const lookup = this.lookupName(owner, kind);
    const listener = this.onRunFailed;
    if (!isNew || listener === null) return;
    void lookup.then(() => {
      listener({ ownerId: owner, ownerName: this.ownerNames.get(owner) ?? null, kind, status });
    });
  }

  /**
   * #165: ask the service for the current name of a job / Sicherung that just
   * failed (it may be new, or renamed since the snapshot). Best effort: no
   * answer leaves the tray at its general text.
   */
  private async lookupName(owner: string, kind: 'job' | 'workflow'): Promise<void> {
    const connection = this.connection;
    if (connection === null || connection.gen !== this.generation || owner === '*') return;
    try {
      const path = kind === 'job' ? 'jobs' : 'workflows';
      const response = await fetch(`${this.baseUrl}/api/${path}/${encodeURIComponent(owner)}`, {
        headers: { Authorization: `Bearer ${connection.token}` },
        // #41: a notification waits for this answer — never for long.
        signal: AbortSignal.timeout(NAME_LOOKUP_TIMEOUT_MS),
      });
      if (!response.ok) return;
      const body: unknown = await response.json();
      const data = asRecord(body && typeof body === 'object' && 'data' in body ? body.data : body);
      if (connection.gen !== this.generation || typeof data['name'] !== 'string') return;
      this.ownerNames.set(owner, data['name']);
      this.reportActivity();
    } catch {
      // Unreachable or malformed: keep the general text.
    }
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

  /**
   * Review 2026-11-12 #93: the service just became ready. A socket waiting
   * out a token backoff (up to 5 s) connects now. An existing socket —
   * connecting or open — is left alone: replacing it would report a lost
   * connection. Nothing happens after disconnect() (quit, restore).
   */
  reconnectNow(): void {
    if (this.stopped || this.ws !== null) return;
    this.tokenRetries = 0;
    this.connectWebSocket();
  }

  connectWebSocket(): void {
    this.stopped = false;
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
        this.connection = { token, gen };
        this.notifyRenderer('service:status-changed', 'running');
        void this.seedFailedOwners(token, gen);
      });

      socket.addEventListener('message', (event: MessageEvent<unknown>) => {
        if (gen === this.generation) this.handleMessage(event.data);
      });

      socket.addEventListener('close', () => {
        if (this.ws === socket) this.ws = null;
        // Review 2026-11-12 #26: the token belonged to the verified listener
        // of this socket. Until the reconnect verifies again, no lookup may
        // send it to whatever listens on the port now.
        if (this.connection?.gen === gen) this.connection = null;
        // Whichever socket closed, the listener may have changed — except one
        // disconnect() closed itself (quit, update install): that close says
        // nothing about the listener, and marking it unverified then broke the
        // install-time pre-update snapshot's verification (#150).
        const closedByUs = this.stopped && gen !== this.generation;
        if (!closedByUs) this.onDisconnect?.();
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
          this.pausedOwners.delete(ownerOf(fields));
          if (runId) {
            this.endedRuns.delete(runId);
            this.activeRuns.add(runId);
          }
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
          this.recordEnd(ownerOf(fields), fields['status'], 'job');
          break;
        }
        case 'job:error':
          if (runId) {
            this.activeRuns.delete(runId);
            this.endedRuns.add(runId);
          }
          this.seedTouched?.add(ownerOf(fields));
          this.pausedOwners.delete(ownerOf(fields));
          this.addFailed(ownerOf(fields), 'job', 'error');
          break;
        case 'job:paused':
          // APP-30: a paused run is no longer copying.
          if (runId) this.activeRuns.delete(runId);
          // #127: … but its automatic runs wait — not "Bereit".
          this.seedTouched?.add(ownerOf(fields));
          {
            // A live pause starts its own 24 h: a seeded lift timer no longer applies.
            const owner = ownerOf(fields);
            const lift = this.pauseLiftTimers.get(owner);
            if (lift !== undefined) clearTimeout(lift);
            this.pauseLiftTimers.delete(owner);
            this.pausedOwners.add(owner);
          }
          break;
        case 'job:skipped':
          // Nothing started; re-report so the tray reflects the real state.
          break;
        case 'owners:changed': {
          // Review 2026-11-12 #165: a deleted or switched-off job / Sicherung
          // no longer keeps the tray at "last run had problems".
          const owner = fields['ownerId'];
          if (
            typeof owner === 'string' &&
            (fields['change'] === 'deleted' || fields['enabled'] === false)
          ) {
            this.seedTouched?.add(owner);
            this.failedOwners.delete(owner);
            this.pausedOwners.delete(owner);
          }
          break;
        }
        case 'workflow:started':
        // Review 2026-11-12 #12: busy from the registration on, before the
        // drive probe. Falls through to step:started.
        case 'step:started':
          // 0.10.4: a Sicherung sends no job:* events. Its steps carry the
          // run id (its `runs` row) — the first one makes the tray busy.
          if (runId && !this.endedRuns.has(runId)) this.activeRuns.add(runId);
          break;
        case 'workflow:finished': {
          if (runId) {
            this.activeRuns.delete(runId);
            this.endedRuns.add(runId);
          }
          // As for jobs: a user cancel is not a failure, anything else that
          // is not a clean success turns the tray red.
          this.recordEnd(ownerOf(fields), fields['status'], 'workflow');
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

  private recordEnd(owner: string, status: unknown, kind: 'job' | 'workflow'): void {
    // #127: an ended run (cancelled included) is no longer paused.
    if (kind === 'job') this.pausedOwners.delete(owner);
    if (status === undefined || status === 'cancelled') return;
    this.seedTouched?.add(owner);
    if (status === 'success') this.failedOwners.delete(owner);
    else this.addFailed(owner, kind, status === 'warning' ? 'warning' : 'error');
  }

  /**
   * #82: the last result of every enabled job and Sicherung, from the
   * service. Covers a restart, runs that ended while disconnected and the
   * startup sweep of crashed runs (which sends no event). A failed request
   * leaves the current state alone; an answer for an older connection is
   * dropped.
   */
  private async seedFailedOwners(token: string, gen: number): Promise<void> {
    const get = async (path: string): Promise<unknown[]> => {
      const response = await fetch(`${this.baseUrl}${path}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body: unknown = await response.json();
      const data = body && typeof body === 'object' && 'data' in body ? body.data : body;
      return Array.isArray(data) ? (data as unknown[]) : [];
    };
    const touched = new Set<string>();
    this.seedTouched = touched;
    let latest: unknown[];
    let owners: unknown[];
    try {
      const [runs, jobs, workflows] = await Promise.all([
        get('/api/runs/latest'),
        get('/api/jobs'),
        get('/api/workflows'),
      ]);
      latest = runs;
      owners = [...jobs, ...workflows];
    } catch {
      return;
    } finally {
      if (this.seedTouched === touched) this.seedTouched = null;
    }
    if (gen !== this.generation) return;
    const enabled = new Set<string>();
    for (const owner of owners) {
      const o = asRecord(owner);
      if (typeof o['id'] !== 'string') continue;
      if (typeof o['name'] === 'string') this.ownerNames.set(o['id'], o['name']);
      if (o['enabled'] !== false) enabled.add(o['id']);
    }
    // An owner the WebSocket reported on meanwhile keeps that newer state.
    for (const owner of [...this.failedOwners]) {
      if (!touched.has(owner)) this.failedOwners.delete(owner);
    }
    for (const owner of [...this.pausedOwners]) {
      if (!touched.has(owner)) this.pausedOwners.delete(owner);
    }
    for (const run of latest) {
      const r = asRecord(run);
      const owner = r['jobId'];
      if (typeof owner !== 'string' || !enabled.has(owner) || touched.has(owner)) continue;
      if (r['status'] === 'error' || r['status'] === 'warning') this.failedOwners.add(owner);
      else if (r['status'] === 'paused') this.seedPaused(owner, r['pausedAt']);
    }
    this.reportActivity();
  }

  /**
   * #127 / #15: a pause holds automatic runs back for 24 h only; the service
   * ends the paused run at the next automatic start. A lifted pause is not
   * "automatic runs wait" — not seeded, and dropped from the tray when it
   * lifts while the app runs.
   */
  private seedPaused(owner: string, pausedAt: unknown): void {
    const endsAt = (typeof pausedAt === 'number' ? pausedAt : 0) + PAUSE_AUTO_LIFT_MS;
    const left = endsAt - Date.now();
    if (left <= 0) return;
    this.pausedOwners.add(owner);
    const previous = this.pauseLiftTimers.get(owner);
    if (previous !== undefined) clearTimeout(previous);
    const timer = setTimeout(() => {
      this.pauseLiftTimers.delete(owner);
      if (this.pausedOwners.delete(owner)) this.reportActivity();
    }, left);
    timer.unref?.();
    this.pauseLiftTimers.set(owner, timer);
  }

  private currentActivity(): ActivityStatus {
    if (this.activeRuns.size > 0) return 'running';
    if (this.failedOwners.size > 0) return 'error';
    return this.pausedOwners.size > 0 ? 'paused' : 'idle';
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
    this.stopped = true;
    this.generation++;
    this.clearReconnectTimer();
    for (const timer of this.pauseLiftTimers.values()) clearTimeout(timer);
    this.pauseLiftTimers.clear();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
