import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { PAUSE_AUTO_LIFT_MS as CORE_PAUSE_AUTO_LIFT_MS } from '@syncvault/core';
import { PAUSE_AUTO_LIFT_MS, ServiceManager } from './service-manager.js';

// Mock electron
vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));

// ---------------------------------------------------------------------------
// WebSocket mock helpers (reused by connectWebSocket tests)
// ---------------------------------------------------------------------------

interface MockWs {
  addEventListener: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  readyState: number;
  emit: (type: string, event?: unknown) => void;
}

function createMockWs(): MockWs {
  const listeners: Record<string, Array<(e?: unknown) => void>> = {};
  return {
    addEventListener: vi.fn((type: string, fn: (e?: unknown) => void) => {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    }),
    close: vi.fn(),
    readyState: 0,
    emit(type: string, event?: unknown): void {
      for (const fn of listeners[type] ?? []) fn(event);
    },
  };
}

describe('ServiceManager', () => {
  let manager: ServiceManager;

  beforeEach(() => {
    manager = new ServiceManager('http://127.0.0.1:7432');
    vi.restoreAllMocks();
  });

  afterEach(() => {
    manager.disconnect();
  });

  describe('checkStatus', () => {
    it('should return "running" when service responds with OK', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));

      const status = await manager.checkStatus();
      expect(status).toBe('running');
    });

    it('should return "error" when service responds with non-OK', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 }));

      const status = await manager.checkStatus();
      expect(status).toBe('error');
    });

    it('should return "stopped" when fetch throws', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

      const status = await manager.checkStatus();
      expect(status).toBe('stopped');
    });
  });

  describe('tokenProvider', () => {
    it('should use the token from the provider when connecting WebSocket', () => {
      const tokenProvider = vi.fn().mockReturnValue('provider-token-123');
      const managerWithToken = new ServiceManager('http://127.0.0.1:7432', tokenProvider);

      const mockWs = createMockWs();
      const WsSpy = vi.fn(function MockWS(this: object) {
        Object.assign(this, mockWs);
      });
      vi.stubGlobal('WebSocket', WsSpy);

      managerWithToken.connectWebSocket();

      expect(WsSpy).toHaveBeenCalledWith('ws://127.0.0.1:7432/ws?token=provider-token-123');
      vi.unstubAllGlobals();
      managerWithToken.disconnect();
    });

    it('should defer connection (no WebSocket created) when provider returns null', () => {
      vi.useFakeTimers();
      const tokenProvider = vi.fn().mockReturnValue(null);
      const managerWithNullToken = new ServiceManager('http://127.0.0.1:7432', tokenProvider);

      const mockWs = createMockWs();
      const WsSpy = vi.fn(function MockWS(this: object) {
        Object.assign(this, mockWs);
      });
      vi.stubGlobal('WebSocket', WsSpy);

      managerWithNullToken.connectWebSocket();

      // No immediate connection — deferred until token is available
      expect(WsSpy).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
      vi.useRealTimers();
      managerWithNullToken.disconnect();
    });
  });

  describe('disconnect', () => {
    it('should close WebSocket and clear reconnect timer on disconnect', () => {
      const mockWs = createMockWs();
      vi.stubGlobal(
        'WebSocket',
        vi.fn(function MockWS(this: object) {
          Object.assign(this, mockWs);
        }),
      );

      // Use a manager with a token so the connection happens immediately
      const managerWithToken = new ServiceManager('http://127.0.0.1:7432', () => 'test-token');
      managerWithToken.connectWebSocket();
      managerWithToken.disconnect();

      expect(mockWs.close).toHaveBeenCalled();
      vi.unstubAllGlobals();
    });
  });

  describe('constructor', () => {
    it('should use default base URL', () => {
      const defaultManager = new ServiceManager();
      // Just verify it can be created without args
      expect(defaultManager).toBeInstanceOf(ServiceManager);
      defaultManager.disconnect();
    });

    it('should accept custom base URL', () => {
      const customManager = new ServiceManager('http://localhost:9999');
      expect(customManager).toBeInstanceOf(ServiceManager);
      customManager.disconnect();
    });
  });

  // ── setMainWindow ──────────────────────────────────────────────────────────

  describe('setMainWindow', () => {
    it('stores the window and allows IPC notifications', () => {
      const win = {
        isDestroyed: vi.fn().mockReturnValue(false),
        webContents: { send: vi.fn() },
      };
      // Use a manager with a token so the connection happens immediately
      const managerWithToken = new ServiceManager('http://127.0.0.1:7432', () => 'test-token');
      managerWithToken.setMainWindow(win as never);

      const mockWs = createMockWs();
      vi.stubGlobal(
        'WebSocket',
        vi.fn(function MockWS(this: object) {
          Object.assign(this, mockWs);
        }),
      );
      managerWithToken.connectWebSocket();
      mockWs.emit('open');
      expect(win.webContents.send).toHaveBeenCalledWith('service:status-changed', 'running');
      vi.unstubAllGlobals();
      managerWithToken.disconnect();
    });
  });

  // ── connectWebSocket ───────────────────────────────────────────────────────

  describe('connectWebSocket', () => {
    let mockWs: MockWs;
    let WsSpy: ReturnType<typeof vi.fn>;
    // Use a manager with a token so connections happen immediately (not deferred)
    let tokenManager: ServiceManager;

    beforeEach(() => {
      vi.useFakeTimers();
      mockWs = createMockWs();
      WsSpy = vi.fn(function MockWS(this: object) {
        Object.assign(this, mockWs);
      });
      vi.stubGlobal('WebSocket', WsSpy);
      tokenManager = new ServiceManager('http://127.0.0.1:7432', () => 'test-token');
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      manager.disconnect();
      tokenManager.disconnect();
    });

    it('defers connection and retries when token is not yet available (1D fix)', async () => {
      // manager has no token provider — token() returns null
      manager.connectWebSocket();
      // Should NOT connect immediately
      expect(WsSpy).not.toHaveBeenCalled();
      // After 100ms it retries; still no token → defers again
      await vi.advanceTimersByTimeAsync(100);
      expect(WsSpy).not.toHaveBeenCalled();
    });

    it('creates a WebSocket connection with token in URL', () => {
      tokenManager.connectWebSocket();
      expect(WsSpy).toHaveBeenCalledWith('ws://127.0.0.1:7432/ws?token=test-token');
    });

    it('notifies renderer with "running" when WebSocket opens', () => {
      const win = {
        isDestroyed: vi.fn().mockReturnValue(false),
        webContents: { send: vi.fn() },
      };
      tokenManager.setMainWindow(win as never);
      tokenManager.connectWebSocket();
      mockWs.emit('open');
      expect(win.webContents.send).toHaveBeenCalledWith('service:status-changed', 'running');
    });

    it('notifies renderer with "stopped" when WebSocket closes', () => {
      const win = {
        isDestroyed: vi.fn().mockReturnValue(false),
        webContents: { send: vi.fn() },
      };
      tokenManager.setMainWindow(win as never);
      tokenManager.connectWebSocket();
      mockWs.emit('close');
      expect(win.webContents.send).toHaveBeenCalledWith('service:status-changed', 'stopped');
    });

    it('forwards job:progress messages to renderer', () => {
      const win = {
        isDestroyed: vi.fn().mockReturnValue(false),
        webContents: { send: vi.fn() },
      };
      tokenManager.setMainWindow(win as never);
      tokenManager.connectWebSocket();
      const payload = { jobId: 'j1', runId: 'r1' };
      mockWs.emit('message', { data: JSON.stringify({ type: 'job:progress', payload }) });
      expect(win.webContents.send).toHaveBeenCalledWith('job:progress', payload);
    });

    it('forwards job:finished messages to renderer', () => {
      const win = {
        isDestroyed: vi.fn().mockReturnValue(false),
        webContents: { send: vi.fn() },
      };
      tokenManager.setMainWindow(win as never);
      tokenManager.connectWebSocket();
      const payload = { jobId: 'j1', runId: 'r1', status: 'success' };
      mockWs.emit('message', {
        data: JSON.stringify({ type: 'job:finished', payload }),
      });
      expect(win.webContents.send).toHaveBeenCalledWith('job:finished', payload);
    });

    it('ignores malformed (non-JSON) messages', () => {
      const win = {
        isDestroyed: vi.fn().mockReturnValue(false),
        webContents: { send: vi.fn() },
      };
      tokenManager.setMainWindow(win as never);
      tokenManager.connectWebSocket();
      mockWs.emit('message', { data: 'not valid json {{{' });
      // Only the "open" notification should not have been sent; no crash
      expect(win.webContents.send).not.toHaveBeenCalled();
    });

    it('ignores messages with no type field', () => {
      const win = {
        isDestroyed: vi.fn().mockReturnValue(false),
        webContents: { send: vi.fn() },
      };
      tokenManager.setMainWindow(win as never);
      tokenManager.connectWebSocket();
      mockWs.emit('message', { data: JSON.stringify({ noType: true }) });
      expect(win.webContents.send).not.toHaveBeenCalled();
    });

    it('does not send IPC when mainWindow is null', () => {
      // tokenManager has no window set
      tokenManager.connectWebSocket();
      mockWs.emit('open'); // no crash expected
      mockWs.emit('message', {
        data: JSON.stringify({ type: 'job:progress', payload: {} }),
      });
    });

    it('does not send IPC when mainWindow is destroyed', () => {
      const win = {
        isDestroyed: vi.fn().mockReturnValue(true),
        webContents: { send: vi.fn() },
      };
      tokenManager.setMainWindow(win as never);
      tokenManager.connectWebSocket();
      mockWs.emit('open');
      mockWs.emit('message', {
        data: JSON.stringify({ type: 'job:progress', payload: {} }),
      });
      expect(win.webContents.send).not.toHaveBeenCalled();
    });

    it('closes existing connection before creating a new one', () => {
      tokenManager.connectWebSocket();
      const firstClose = mockWs.close;

      // Create a fresh mock for second connection
      mockWs = createMockWs();
      WsSpy.mockImplementation(function (this: object) {
        Object.assign(this, mockWs);
      });

      tokenManager.connectWebSocket();
      expect(firstClose).toHaveBeenCalled();
    });

    // SEC-10 follow-up: a lost connection means the listener may be someone
    // else next time — the token must be re-verified before it is reused.
    it('reports every lost connection so the token is re-verified', () => {
      const lost = vi.fn();
      tokenManager.setDisconnectListener(lost);
      tokenManager.connectWebSocket();
      mockWs.emit('close');
      expect(lost).toHaveBeenCalledTimes(1);
    });

    // Review of fix run 4: the install-time pre-update snapshot runs after the
    // drain's disconnect(). That socket's close marked the identity
    // unverified mid-verification, and the snapshot failed for "service not
    // reachable". A socket WE closed says nothing about the listener.
    it('does not report the close of a socket disconnect() closed itself', () => {
      const lost = vi.fn();
      tokenManager.setDisconnectListener(lost);
      tokenManager.connectWebSocket();
      mockWs.emit('open');
      tokenManager.disconnect();
      mockWs.emit('close');
      expect(lost).not.toHaveBeenCalled();
    });

    it('waits for an async (verified) token before connecting', async () => {
      const asyncManager = new ServiceManager('http://127.0.0.1:7432', async () => 'verified-tok');
      asyncManager.connectWebSocket();
      await vi.advanceTimersByTimeAsync(0);
      expect(WsSpy).toHaveBeenCalledWith('ws://127.0.0.1:7432/ws?token=verified-tok');
      asyncManager.disconnect();
    });

    it('backs off instead of retrying every 100 ms forever without a token', async () => {
      const noToken = vi.fn().mockReturnValue(null);
      const idle = new ServiceManager('http://127.0.0.1:7432', noToken);
      idle.connectWebSocket();
      await vi.advanceTimersByTimeAsync(60_000);
      // 100, 200, 400 … capped at 5 s: about 16 attempts a minute, not 600.
      expect(noToken.mock.calls.length).toBeLessThan(25);
      idle.disconnect();
    });

    // Review 2026-11-12 #93: the embedded service became ready while the
    // socket sat in a token backoff — connect now, not seconds later.
    it('reconnectNow connects at once from a token backoff', async () => {
      let ready = false;
      const provider = vi.fn(() => (ready ? 'tok' : null));
      const waiting = new ServiceManager('http://127.0.0.1:7432', provider);
      WsSpy.mockClear();
      waiting.connectWebSocket();
      await vi.advanceTimersByTimeAsync(6_400);
      expect(WsSpy).not.toHaveBeenCalled();
      // The next backoff attempt is due at about 11.3 s.
      ready = true;
      waiting.reconnectNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(WsSpy).toHaveBeenCalledTimes(1);
      expect(WsSpy).toHaveBeenCalledWith('ws://127.0.0.1:7432/ws?token=tok');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(WsSpy).toHaveBeenCalledTimes(1);
      waiting.disconnect();
    });

    it('reconnectNow leaves an existing socket alone', () => {
      const lost = vi.fn();
      tokenManager.setDisconnectListener(lost);
      tokenManager.connectWebSocket();
      mockWs.emit('open');
      WsSpy.mockClear();
      tokenManager.reconnectNow();
      expect(WsSpy).not.toHaveBeenCalled();
      expect(mockWs.close).not.toHaveBeenCalled();
      expect(lost).not.toHaveBeenCalled();
    });

    it('reconnectNow does nothing after disconnect (quit)', async () => {
      tokenManager.disconnect();
      WsSpy.mockClear();
      tokenManager.reconnectNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(WsSpy).not.toHaveBeenCalled();
    });

    it('schedules reconnect after close', async () => {
      tokenManager.connectWebSocket();
      expect(WsSpy).toHaveBeenCalledTimes(1);

      mockWs.emit('close');

      // Advance past reconnect delay
      await vi.advanceTimersByTimeAsync(6000);
      expect(WsSpy).toHaveBeenCalledTimes(2);
    });

    // FUNC-S-58/59: the WS events drive a real consumer (the tray).
    it('drives the activity listener to "running" on job:progress', () => {
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      mockWs.emit('message', {
        data: JSON.stringify({ type: 'job:progress', payload: { runId: 'r1', jobId: 'j1' } }),
      });
      expect(activity).toHaveBeenCalledWith('running');
    });

    it('drives the activity listener to "idle" when a job finishes successfully', () => {
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'job:finished',
          payload: { runId: 'r1', jobId: 'j1', status: 'success' },
        }),
      });
      expect(activity).toHaveBeenCalledWith('idle');
    });

    it('drives the activity listener to "error" when a job finishes with a non-success status', () => {
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'job:finished',
          payload: { runId: 'r1', jobId: 'j1', status: 'error' },
        }),
      });
      expect(activity).toHaveBeenCalledWith('error');
    });

    it('drives the activity listener to "error" on job:error', () => {
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'job:error',
          payload: { runId: 'r1', jobId: 'j1', message: 'boom' },
        }),
      });
      expect(activity).toHaveBeenCalledWith('error');
    });
    // Review 2026-11-12 #165: the tray stayed red after the failed job was
    // deleted or switched off.
    it.each([
      [{ change: 'deleted' }, 'idle'],
      [{ change: 'updated', enabled: false }, 'idle'],
      [{ change: 'updated', enabled: true }, 'error'],
    ] as const)('owners:changed %j leaves the tray %s', (change, expected) => {
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'job:finished',
          payload: { runId: 'r1', jobId: 'j1', status: 'error' },
        }),
      });
      expect(activity).toHaveBeenLastCalledWith('error');
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'owners:changed',
          payload: { ownerId: 'j1', kind: 'job', ...change },
        }),
      });
      expect(activity).toHaveBeenLastCalledWith(expected);
    });

    // 0.10.4: a Sicherung sends no job:* events. Its steps carry the run id —
    // the first one makes the tray busy, `workflow:finished` ends it.
    it('drives the activity listener from a Sicherung run (step:started → workflow:finished)', () => {
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'step:started',
          payload: {
            runId: 'wr1',
            workflowId: 'wf1',
            stepId: 's1',
            stepType: 'source',
            stepIndex: 0,
            totalSteps: 2,
          },
        }),
      });
      expect(activity).toHaveBeenLastCalledWith('running');
      expect(tokenManager.getActiveRunCount()).toBe(1);

      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'workflow:finished',
          payload: { workflowId: 'wf1', runId: 'wr1', status: 'error', cancelled: false },
        }),
      });
      expect(activity).toHaveBeenLastCalledWith('error');
      expect(tokenManager.getActiveRunCount()).toBe(0);
    });

    // Review 2026-11-12 #12: busy from the moment the run is registered,
    // not only from its first step (the drive probe can take 30 s).
    it('workflow:started makes the tray busy before any step runs', () => {
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'workflow:started',
          payload: { workflowId: 'wf1', runId: 'wr1', origin: 'manual' },
        }),
      });
      expect(activity).toHaveBeenLastCalledWith('running');
      expect(tokenManager.getActiveRunCount()).toBe(1);

      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'workflow:finished',
          payload: { workflowId: 'wf1', runId: 'wr1', status: 'success', cancelled: false },
        }),
      });
      expect(tokenManager.getActiveRunCount()).toBe(0);
    });

    it('a cancelled Sicherung leaves the tray idle', () => {
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'step:started',
          payload: {
            runId: 'wr2',
            workflowId: 'wf1',
            stepId: 's1',
            stepType: 'wait',
            stepIndex: 0,
            totalSteps: 1,
          },
        }),
      });
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'workflow:finished',
          payload: { workflowId: 'wf1', runId: 'wr2', status: 'cancelled', cancelled: true },
        }),
      });
      expect(activity).toHaveBeenLastCalledWith('idle');
    });
    // APP-30: paused / skipped were ignored — a paused run left the tray on
    // "running" until the next unrelated event.
    // Review 2026-11-12 #127: no longer copying, but not "Bereit" either —
    // automatic runs of that job wait for up to 24 h.
    it('reports "paused" when the only running job is paused', () => {
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      mockWs.emit('message', {
        data: JSON.stringify({ type: 'job:started', payload: { runId: 'r1', jobId: 'j1' } }),
      });
      expect(activity).toHaveBeenLastCalledWith('running');
      mockWs.emit('message', {
        data: JSON.stringify({ type: 'job:paused', payload: { runId: 'r1', jobId: 'j1' } }),
      });
      expect(activity).toHaveBeenLastCalledWith('paused');
      expect(tokenManager.getActiveRunCount()).toBe(0);
    });

    it('stays "running" while another run is still active', () => {
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      for (const runId of ['r1', 'r2']) {
        mockWs.emit('message', {
          data: JSON.stringify({ type: 'job:started', payload: { runId, jobId: runId } }),
        });
      }
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'job:finished',
          payload: { runId: 'r1', jobId: 'r1', status: 'success' },
        }),
      });
      expect(activity).toHaveBeenLastCalledWith('running');
      expect(tokenManager.getActiveRunCount()).toBe(1);
    });

    it('re-reports the current state on job:skipped (no stale icon)', () => {
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'job:skipped',
          payload: { jobId: 'j1', reason: 'already-running' },
        }),
      });
      expect(activity).toHaveBeenLastCalledWith('idle');
    });

    // Review 2026-11-12 #7: a late progress frame of a cancelled run must not
    // turn the tray back to "running" (and count as an active sync at quit).
    it('ignores job:progress of a run that already finished', () => {
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      const send = (type: string, payload: Record<string, unknown>): void =>
        mockWs.emit('message', { data: JSON.stringify({ type, payload }) });
      send('job:progress', { runId: 'r1', jobId: 'j1' });
      send('job:finished', { runId: 'r1', jobId: 'j1', status: 'cancelled' });
      send('job:progress', { runId: 'r1', jobId: 'j1' });
      expect(activity).toHaveBeenLastCalledWith('idle');
      expect(tokenManager.getActiveRunCount()).toBe(0);
    });

    it('counts a resumed run as running again', () => {
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      const send = (type: string, payload: Record<string, unknown>): void =>
        mockWs.emit('message', { data: JSON.stringify({ type, payload }) });
      send('job:error', { runId: 'r1', jobId: 'j1', error: 'x' });
      send('job:started', { runId: 'r1', jobId: 'j1' });
      send('job:progress', { runId: 'r1', jobId: 'j1' });
      expect(tokenManager.getActiveRunCount()).toBe(1);
      send('job:paused', { runId: 'r1', jobId: 'j1' });
      send('job:resumed', { runId: 'r1', jobId: 'j1' });
      send('job:progress', { runId: 'r1', jobId: 'j1' });
      expect(activity).toHaveBeenLastCalledWith('running');
    });

    it('treats a cancelled run as idle, not as an error', () => {
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      mockWs.emit('message', {
        data: JSON.stringify({
          type: 'job:finished',
          payload: { runId: 'r1', jobId: 'j1', status: 'cancelled' },
        }),
      });
      expect(activity).toHaveBeenLastCalledWith('idle');
    });

    // Review 2026-11-12 #74: every progress frame rebuilt the tray (icon read
    // from disk, tooltip, context menu) although nothing changed.
    it('reports the activity only when it changes', () => {
      const win = { isDestroyed: vi.fn().mockReturnValue(false), webContents: { send: vi.fn() } };
      tokenManager.setMainWindow(win as never);
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      const send = (type: string, payload: Record<string, unknown>): void =>
        mockWs.emit('message', { data: JSON.stringify({ type, payload }) });
      send('job:started', { runId: 'r1', jobId: 'j1' });
      for (let i = 0; i < 50; i++) send('job:progress', { runId: 'r1', jobId: 'j1' });
      expect(activity).toHaveBeenCalledTimes(1);
      expect(activity).toHaveBeenLastCalledWith('running');
      // The renderer still gets every frame.
      const progressFrames = win.webContents.send.mock.calls.filter((c) => c[0] === 'job:progress');
      expect(progressFrames).toHaveLength(50);
      send('job:finished', { runId: 'r1', jobId: 'j1', status: 'success' });
      expect(activity).toHaveBeenCalledTimes(2);
      expect(activity).toHaveBeenLastCalledWith('idle');
    });

    it('a newly registered listener gets the current activity at the next event', () => {
      const first = vi.fn();
      tokenManager.setActivityListener(first);
      tokenManager.connectWebSocket();
      const send = (type: string, payload: Record<string, unknown>): void =>
        mockWs.emit('message', { data: JSON.stringify({ type, payload }) });
      send('job:started', { runId: 'r1', jobId: 'j1' });
      const second = vi.fn();
      tokenManager.setActivityListener(second);
      send('job:progress', { runId: 'r1', jobId: 'j1' });
      expect(second).toHaveBeenCalledWith('running');
    });

    it('leaves "running" when the connection to the service is lost', () => {
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      mockWs.emit('message', {
        data: JSON.stringify({ type: 'job:started', payload: { runId: 'r1', jobId: 'j1' } }),
      });
      mockWs.emit('close');
      expect(activity).toHaveBeenLastCalledWith('idle');
    });

    it('a late frame after workflow:finished does not make the tray busy again', () => {
      const activity = vi.fn();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
      const send = (type: string, payload: Record<string, unknown>): void =>
        mockWs.emit('message', { data: JSON.stringify({ type, payload }) });
      send('step:started', { runId: 'w1', stepId: 's1' });
      send('workflow:finished', { runId: 'w1', workflowId: 'wf1', status: 'cancelled' });
      send('step:started', { runId: 'w1', stepId: 's2' });
      expect(activity).toHaveBeenLastCalledWith('idle');
      expect(tokenManager.getActiveRunCount()).toBe(0);
    });
  });

  // Review 2026-11-12 #82: a failed backup kept the tray red only until the
  // next run of ANY job started, and never after a restart.
  describe('failed runs stay visible per owner', () => {
    let mockWs: MockWs;
    let tokenManager: ServiceManager;
    let fetchMock: Mock<(url: string, init?: RequestInit) => Promise<Response>>;
    let activity: Mock<(status: string) => void>;

    const send = (type: string, payload: Record<string, unknown>): void =>
      mockWs.emit('message', { data: JSON.stringify({ type, payload }) });

    function respond(body: unknown): Response {
      return new Response(JSON.stringify(body), { status: 200 });
    }

    function seed(
      latest: Array<{ jobId: string; status: string; pausedAt?: number }>,
      jobs: Array<{ id: string; enabled: boolean; name?: string }> = [],
      workflows: Array<{ id: string; enabled: boolean; name?: string }> = [],
    ): void {
      fetchMock.mockImplementation((url: string) => {
        if (url.endsWith('/api/runs/latest')) return Promise.resolve(respond({ data: latest }));
        if (url.endsWith('/api/jobs')) return Promise.resolve(respond({ data: jobs }));
        if (url.endsWith('/api/workflows')) return Promise.resolve(respond({ data: workflows }));
        return Promise.reject(new Error('unexpected ' + url));
      });
    }

    beforeEach(() => {
      mockWs = createMockWs();
      vi.stubGlobal(
        'WebSocket',
        vi.fn(function MockWS(this: object) {
          Object.assign(this, mockWs);
        }),
      );
      fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
      fetchMock.mockRejectedValue(new Error('offline'));
      vi.stubGlobal('fetch', fetchMock);
      tokenManager = new ServiceManager('http://127.0.0.1:7432', () => 'test-token');
      activity = vi.fn<(status: string) => void>();
      tokenManager.setActivityListener(activity);
      tokenManager.connectWebSocket();
    });

    afterEach(() => {
      tokenManager.disconnect();
      vi.unstubAllGlobals();
    });

    it('another job starting and succeeding does not clear a failed job', () => {
      send('job:error', { runId: 'r1', jobId: 'A', error: 'x' });
      expect(activity).toHaveBeenLastCalledWith('error');
      send('job:started', { runId: 'r2', jobId: 'B' });
      expect(activity).toHaveBeenLastCalledWith('running');
      send('job:finished', { runId: 'r2', jobId: 'B', status: 'success' });
      expect(activity).toHaveBeenLastCalledWith('error');
      // Only a success of the failed job itself clears it.
      send('job:started', { runId: 'r3', jobId: 'A' });
      send('job:finished', { runId: 'r3', jobId: 'A', status: 'success' });
      expect(activity).toHaveBeenLastCalledWith('idle');
    });

    it('works the same for a Sicherung', () => {
      send('workflow:finished', { runId: 'w1', workflowId: 'wf1', status: 'error' });
      send('step:started', { runId: 'w2', stepId: 's1' });
      send('workflow:finished', { runId: 'w2', workflowId: 'wf2', status: 'success' });
      expect(activity).toHaveBeenLastCalledWith('error');
      send('step:started', { runId: 'w3', stepId: 's1' });
      send('workflow:finished', { runId: 'w3', workflowId: 'wf1', status: 'success' });
      expect(activity).toHaveBeenLastCalledWith('idle');
    });

    it('a cancel neither sets nor clears a failure', () => {
      send('job:finished', { runId: 'r1', jobId: 'A', status: 'error' });
      send('job:finished', { runId: 'r2', jobId: 'A', status: 'cancelled' });
      expect(activity).toHaveBeenLastCalledWith('error');
      send('job:finished', { runId: 'r3', jobId: 'A', status: 'success' });
      send('job:finished', { runId: 'r4', jobId: 'B', status: 'cancelled' });
      expect(activity).toHaveBeenLastCalledWith('idle');
    });

    it('takes the last result of every enabled job from the service when connected', async () => {
      seed(
        [
          { jobId: 'A', status: 'error' },
          { jobId: 'B', status: 'success' },
        ],
        [
          { id: 'A', enabled: true },
          { id: 'B', enabled: true },
        ],
      );
      mockWs.emit('open');
      await vi.waitFor(() => expect(activity).toHaveBeenLastCalledWith('error'));
      const [url, init] = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/latest'))!;
      expect(url).toBe('http://127.0.0.1:7432/api/runs/latest');
      expect(init?.headers).toEqual({ Authorization: 'Bearer test-token' });
    });

    it('ignores the old failure of a disabled job and a warning-free history', async () => {
      seed(
        [
          { jobId: 'A', status: 'error' },
          { jobId: 'wf1', status: 'success' },
        ],
        [{ id: 'A', enabled: false }],
        [{ id: 'wf1', enabled: true }],
      );
      send('job:error', { runId: 'r1', jobId: 'A', error: 'x' });
      expect(activity).toHaveBeenLastCalledWith('error');
      // A reconnect reconciles what ended while disconnected.
      mockWs.emit('open');
      await vi.waitFor(() => expect(activity).toHaveBeenLastCalledWith('idle'));
    });

    it('keeps its state when the service cannot be asked', async () => {
      send('job:error', { runId: 'r1', jobId: 'A', error: 'x' });
      mockWs.emit('open');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(activity).toHaveBeenLastCalledWith('error');
    });

    // Review 2026-11-12 #165: the tray names the job that had problems.
    it('names the failed job from the connect snapshot (#165)', async () => {
      seed([{ jobId: 'A', status: 'error' }], [{ id: 'A', enabled: true, name: 'Praxisdaten' }]);
      mockWs.emit('open');
      await vi.waitFor(() =>
        expect(tokenManager.failedSummary()).toEqual({ name: 'Praxisdaten', count: 1 }),
      );
    });

    it('asks the service for the name of a job that fails later, newest first (#165)', async () => {
      seed([], [{ id: 'A', enabled: true, name: 'Praxisdaten' }]);
      mockWs.emit('open');
      // The snapshot has landed: it reports the (idle) state once.
      await vi.waitFor(() => expect(activity).toHaveBeenLastCalledWith('idle'));
      const seeded = fetchMock.getMockImplementation();
      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        if (url.endsWith('/api/workflows/wf9')) {
          return Promise.resolve(respond({ data: { id: 'wf9', name: 'Fotos sichern' } }));
        }
        return seeded ? seeded(url, init) : Promise.reject(new Error('unexpected'));
      });
      send('job:error', { runId: 'r1', jobId: 'A', error: 'x' });
      expect(tokenManager.failedSummary()).toEqual({ name: 'Praxisdaten', count: 1 });
      activity.mockClear();
      send('workflow:finished', { runId: 'w1', workflowId: 'wf9', status: 'error' });
      await vi.waitFor(() =>
        expect(tokenManager.failedSummary()).toEqual({ name: 'Fotos sichern', count: 2 }),
      );
      // The listener heard of the new name, so the tray can rebuild its text.
      expect(activity).toHaveBeenLastCalledWith('error');
    });

    it('a success of the named job drops its name (#165)', async () => {
      seed([{ jobId: 'A', status: 'error' }], [{ id: 'A', enabled: true, name: 'Praxisdaten' }]);
      mockWs.emit('open');
      await vi.waitFor(() => expect(tokenManager.failedSummary().count).toBe(1));
      send('job:finished', { runId: 'r2', jobId: 'A', status: 'success' });
      expect(tokenManager.failedSummary()).toEqual({ name: null, count: 0 });
    });

    // Review of #82: the snapshot is taken when the socket opens; an end
    // event that arrives while it is in flight is newer than the snapshot.
    function slowSeed(latest: Array<{ jobId: string; status: string }>): () => void {
      let release: () => void = () => {};
      fetchMock.mockImplementation((url: string) => {
        if (url.endsWith('/api/runs/latest')) {
          return new Promise<Response>((resolve) => {
            release = () => resolve(respond({ data: latest }));
          });
        }
        return Promise.resolve(
          respond({
            data: [
              { id: 'A', enabled: true },
              { id: 'B', enabled: true },
            ],
          }),
        );
      });
      return () => release();
    }

    it('a failure reported while the snapshot is loading is not lost', async () => {
      const release = slowSeed([{ jobId: 'A', status: 'running' }]);
      mockWs.emit('open');
      send('job:error', { runId: 'r1', jobId: 'A', error: 'x' });
      release();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(activity).toHaveBeenLastCalledWith('error');
    });

    it('a success reported while the snapshot is loading is not undone', async () => {
      const release = slowSeed([{ jobId: 'A', status: 'error' }]);
      mockWs.emit('open');
      send('job:finished', { runId: 'r1', jobId: 'A', status: 'success' });
      release();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(activity).toHaveBeenLastCalledWith('idle');
    });

    // Review 2026-11-12 #41 (owner decision R3 #41): a desktop notification
    // for a failed or warned run, once per owner until it succeeds again,
    // never for failures read from the history at connect.
    describe('run-failed listener (#41)', () => {
      let failed: Mock<(info: unknown) => void>;
      beforeEach(() => {
        failed = vi.fn<(info: unknown) => void>();
        tokenManager.setRunFailedListener(failed);
      });

      it('fires once per owner until that owner succeeds again', async () => {
        send('workflow:finished', { runId: 'w1', workflowId: 'wf1', status: 'error' });
        await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
        expect(failed).toHaveBeenLastCalledWith({
          ownerId: 'wf1',
          ownerName: null,
          kind: 'workflow',
          status: 'error',
        });
        send('workflow:finished', { runId: 'w2', workflowId: 'wf1', status: 'error' });
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(failed).toHaveBeenCalledTimes(1);
        send('workflow:finished', { runId: 'w3', workflowId: 'wf1', status: 'success' });
        send('workflow:finished', { runId: 'w4', workflowId: 'wf1', status: 'error' });
        await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(2));
      });

      it('fires for job:error and for a warning, not for a cancel', async () => {
        send('job:finished', { runId: 'r1', jobId: 'A', status: 'cancelled' });
        send('job:error', { runId: 'r2', jobId: 'B', error: 'x' });
        send('job:finished', { runId: 'r3', jobId: 'C', status: 'warning' });
        await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(2));
        expect(failed).toHaveBeenCalledWith(
          expect.objectContaining({ ownerId: 'B', kind: 'job', status: 'error' }),
        );
        expect(failed).toHaveBeenCalledWith(
          expect.objectContaining({ ownerId: 'C', kind: 'job', status: 'warning' }),
        );
      });

      it('names the owner it looked up', async () => {
        fetchMock.mockImplementation((url: string) =>
          url.endsWith('/api/jobs/A')
            ? Promise.resolve(respond({ data: { id: 'A', name: 'Praxisdaten' } }))
            : Promise.reject(new Error('offline')),
        );
        mockWs.emit('open');
        send('job:error', { runId: 'r1', jobId: 'A', error: 'x' });
        await vi.waitFor(() =>
          expect(failed).toHaveBeenCalledWith(
            expect.objectContaining({ ownerId: 'A', ownerName: 'Praxisdaten' }),
          ),
        );
      });

      it('replays nothing from the history at connect', async () => {
        seed([{ jobId: 'A', status: 'error' }], [{ id: 'A', enabled: true }]);
        mockWs.emit('open');
        await vi.waitFor(() => expect(activity).toHaveBeenLastCalledWith('error'));
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(failed).not.toHaveBeenCalled();
      });
    });

    // Review 2026-11-12 #127: a paused job shows in the tray until it runs again.
    it('paused → resumed → finished goes paused, running, idle', () => {
      send('job:started', { runId: 'r1', jobId: 'A' });
      send('job:paused', { runId: 'r1', jobId: 'A' });
      expect(activity).toHaveBeenLastCalledWith('paused');
      send('job:resumed', { runId: 'r1', jobId: 'A' });
      expect(activity).toHaveBeenLastCalledWith('running');
      send('job:finished', { runId: 'r1', jobId: 'A', status: 'success' });
      expect(activity).toHaveBeenLastCalledWith('idle');
    });

    it('an error of another owner ranks above a pause', () => {
      send('job:started', { runId: 'r1', jobId: 'A' });
      send('job:paused', { runId: 'r1', jobId: 'A' });
      send('job:error', { runId: 'r2', jobId: 'B', error: 'x' });
      expect(activity).toHaveBeenLastCalledWith('error');
      send('job:finished', { runId: 'r3', jobId: 'B', status: 'success' });
      expect(activity).toHaveBeenLastCalledWith('paused');
    });

    it('a deleted paused job no longer keeps the tray at "paused"', () => {
      send('job:paused', { runId: 'r1', jobId: 'A' });
      expect(activity).toHaveBeenLastCalledWith('paused');
      send('owners:changed', { ownerId: 'A', change: 'deleted' });
      expect(activity).toHaveBeenLastCalledWith('idle');
    });

    it('a cancelled paused run is no longer paused', () => {
      send('job:paused', { runId: 'r1', jobId: 'A' });
      send('job:finished', { runId: 'r1', jobId: 'A', status: 'cancelled' });
      expect(activity).toHaveBeenLastCalledWith('idle');
    });

    it('takes a paused run from the service when connected', async () => {
      seed(
        [{ jobId: 'A', status: 'paused', pausedAt: Date.now() - 60_000 }],
        [{ id: 'A', enabled: true, name: 'Praxisdaten' }],
      );
      mockWs.emit('open');
      await vi.waitFor(() => expect(activity).toHaveBeenLastCalledWith('paused'));
      expect(tokenManager.pausedSummary()).toEqual({ name: 'Praxisdaten', count: 1 });
    });

    // Review of fix run 4: a pause lifts itself after 24 h (#15), but the
    // paused run is ended only at the next automatic start. The tray said
    // "automatic runs wait" although nothing was held back any more.
    it('does not seed a pause that has already lifted itself', async () => {
      seed(
        [{ jobId: 'A', status: 'paused', pausedAt: Date.now() - PAUSE_AUTO_LIFT_MS - 60_000 }],
        [{ id: 'A', enabled: true, name: 'Praxisdaten' }],
      );
      mockWs.emit('open');
      await vi.waitFor(() => expect(activity).toHaveBeenLastCalledWith('idle'));
      expect(tokenManager.pausedSummary()).toEqual({ name: null, count: 0 });
    });

    it('a seeded pause leaves the tray when it lifts itself', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        seed(
          [{ jobId: 'A', status: 'paused', pausedAt: Date.now() - PAUSE_AUTO_LIFT_MS + 5_000 }],
          [{ id: 'A', enabled: true, name: 'Praxisdaten' }],
        );
        mockWs.emit('open');
        await vi.waitFor(() => expect(activity).toHaveBeenLastCalledWith('paused'));
        await vi.advanceTimersByTimeAsync(6_000);
        expect(activity).toHaveBeenLastCalledWith('idle');
      } finally {
        vi.useRealTimers();
      }
    });

    it('uses the same pause length as the service', () => {
      expect(PAUSE_AUTO_LIFT_MS).toBe(CORE_PAUSE_AUTO_LIFT_MS);
    });

    // Review 2026-11-12 #26: a closed socket's token is not reused for a
    // name lookup before the reconnect verified the listener again.
    it('sends no request with the token of a closed connection', async () => {
      seed([], [{ id: 'A', enabled: true }]);
      mockWs.emit('open');
      await vi.waitFor(() => expect(activity).toHaveBeenLastCalledWith('idle'));
      fetchMock.mockClear();
      mockWs.emit('close');
      send('job:error', { runId: 'r1', jobId: 'A', error: 'x' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('drops an answer that arrives after disconnect', async () => {
      let release: (r: Response) => void = () => {};
      fetchMock.mockImplementation(
        (url: string) =>
          new Promise<Response>((resolve) => {
            if (url.endsWith('/latest')) release = resolve;
            else resolve(respond({ data: [{ id: 'A', enabled: true }] }));
          }),
      );
      mockWs.emit('open');
      tokenManager.disconnect();
      release(respond({ data: [{ jobId: 'A', status: 'error' }] }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(activity).not.toHaveBeenCalledWith('error');
    });
  });
});

// M-2: disconnect() during quit must also cancel a token fetch still in
// flight — otherwise the resolved token opens a socket (and a reconnect timer)
// after the app has torn the connection down.
describe('ServiceManager.disconnect cancels an in-flight token fetch (M-2)', () => {
  let WsSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    WsSpy = vi.fn(function MockWS(this: object) {
      Object.assign(this, createMockWs());
    });
    vi.stubGlobal('WebSocket', WsSpy);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function deferredToken(): {
    provider: () => Promise<string | null>;
    resolve: (t: string | null) => void;
  } {
    let resolve!: (t: string | null) => void;
    const promise = new Promise<string | null>((r) => (resolve = r));
    return { provider: () => promise, resolve };
  }

  it('a token that resolves after disconnect opens no socket', async () => {
    const token = deferredToken();
    const m = new ServiceManager('http://127.0.0.1:7432', token.provider);
    m.connectWebSocket();
    m.disconnect();
    token.resolve('late-token');
    await vi.advanceTimersByTimeAsync(0);
    expect(WsSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a null token that resolves after disconnect schedules no retry timer', async () => {
    const token = deferredToken();
    const m = new ServiceManager('http://127.0.0.1:7432', token.provider);
    m.connectWebSocket();
    m.disconnect();
    token.resolve(null);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(WsSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('connects again after an explicit connectWebSocket following disconnect', async () => {
    const m = new ServiceManager('http://127.0.0.1:7432', async () => 'tok');
    m.connectWebSocket();
    m.disconnect();
    m.connectWebSocket();
    await vi.advanceTimersByTimeAsync(0);
    expect(WsSpy).toHaveBeenCalledTimes(1);
    m.disconnect();
  });
});
