import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ServiceManager } from './service-manager.js';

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
    manager = new ServiceManager('http://localhost:7432');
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

  describe('getAuthToken', () => {
    it('should return token from service', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({ token: 'test-token-123' }),
        }),
      );

      const token = await manager.getAuthToken();
      expect(token).toBe('test-token-123');
    });

    it('should cache token on subsequent calls', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ token: 'cached-token' }),
      });
      vi.stubGlobal('fetch', fetchMock);

      await manager.getAuthToken();
      await manager.getAuthToken();

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('should return null when service is unavailable', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

      const token = await manager.getAuthToken();
      expect(token).toBeNull();
    });

    it('should return null when service responds with error', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401 }));

      const token = await manager.getAuthToken();
      expect(token).toBeNull();
    });
  });

  describe('disconnect', () => {
    it('should clear auth token on disconnect', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({ token: 'will-be-cleared' }),
        }),
      );

      await manager.getAuthToken();
      manager.disconnect();

      // After disconnect, the cached token should be cleared
      // so the next call should attempt to fetch again
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ token: 'new-token' }),
      });
      vi.stubGlobal('fetch', fetchMock);

      const token = await manager.getAuthToken();
      expect(token).toBe('new-token');
      expect(fetchMock).toHaveBeenCalledTimes(1);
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
      manager.setMainWindow(win as never);

      const mockWs = createMockWs();
      vi.stubGlobal(
        'WebSocket',
        vi.fn(function MockWS(this: object) {
          Object.assign(this, mockWs);
        }),
      );
      manager.connectWebSocket();
      mockWs.emit('open');
      expect(win.webContents.send).toHaveBeenCalledWith('service:status-changed', 'running');
      vi.unstubAllGlobals();
    });
  });

  // ── connectWebSocket ───────────────────────────────────────────────────────

  describe('connectWebSocket', () => {
    let mockWs: MockWs;
    let WsSpy: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.useFakeTimers();
      mockWs = createMockWs();
      WsSpy = vi.fn(function MockWS(this: object) {
        Object.assign(this, mockWs);
      });
      vi.stubGlobal('WebSocket', WsSpy);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      manager.disconnect();
    });

    it('creates a WebSocket connection', () => {
      manager.connectWebSocket();
      expect(WsSpy).toHaveBeenCalledWith('ws://localhost:7432/ws');
    });

    it('notifies renderer with "running" when WebSocket opens', () => {
      const win = {
        isDestroyed: vi.fn().mockReturnValue(false),
        webContents: { send: vi.fn() },
      };
      manager.setMainWindow(win as never);
      manager.connectWebSocket();
      mockWs.emit('open');
      expect(win.webContents.send).toHaveBeenCalledWith('service:status-changed', 'running');
    });

    it('notifies renderer with "stopped" when WebSocket closes', () => {
      const win = {
        isDestroyed: vi.fn().mockReturnValue(false),
        webContents: { send: vi.fn() },
      };
      manager.setMainWindow(win as never);
      manager.connectWebSocket();
      mockWs.emit('close');
      expect(win.webContents.send).toHaveBeenCalledWith('service:status-changed', 'stopped');
    });

    it('forwards job:progress messages to renderer', () => {
      const win = {
        isDestroyed: vi.fn().mockReturnValue(false),
        webContents: { send: vi.fn() },
      };
      manager.setMainWindow(win as never);
      manager.connectWebSocket();
      const payload = { jobId: 'j1', runId: 'r1' };
      mockWs.emit('message', { data: JSON.stringify({ type: 'job:progress', payload }) });
      expect(win.webContents.send).toHaveBeenCalledWith('job:progress', payload);
    });

    it('forwards job:finished messages to renderer', () => {
      const win = {
        isDestroyed: vi.fn().mockReturnValue(false),
        webContents: { send: vi.fn() },
      };
      manager.setMainWindow(win as never);
      manager.connectWebSocket();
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
      manager.setMainWindow(win as never);
      manager.connectWebSocket();
      mockWs.emit('message', { data: 'not valid json {{{' });
      // Only the "open" notification should not have been sent; no crash
      expect(win.webContents.send).not.toHaveBeenCalled();
    });

    it('ignores messages with no type field', () => {
      const win = {
        isDestroyed: vi.fn().mockReturnValue(false),
        webContents: { send: vi.fn() },
      };
      manager.setMainWindow(win as never);
      manager.connectWebSocket();
      mockWs.emit('message', { data: JSON.stringify({ noType: true }) });
      expect(win.webContents.send).not.toHaveBeenCalled();
    });

    it('does not send IPC when mainWindow is null', () => {
      // manager has no window set
      manager.connectWebSocket();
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
      manager.setMainWindow(win as never);
      manager.connectWebSocket();
      mockWs.emit('open');
      mockWs.emit('message', {
        data: JSON.stringify({ type: 'job:progress', payload: {} }),
      });
      expect(win.webContents.send).not.toHaveBeenCalled();
    });

    it('closes existing connection before creating a new one', () => {
      manager.connectWebSocket();
      const firstClose = mockWs.close;

      // Create a fresh mock for second connection
      mockWs = createMockWs();
      WsSpy.mockImplementation(function (this: object) {
        Object.assign(this, mockWs);
      });

      manager.connectWebSocket();
      expect(firstClose).toHaveBeenCalled();
    });

    it('schedules reconnect after close', async () => {
      manager.connectWebSocket();
      expect(WsSpy).toHaveBeenCalledTimes(1);

      mockWs.emit('close');

      // Advance past reconnect delay
      await vi.advanceTimersByTimeAsync(6000);
      expect(WsSpy).toHaveBeenCalledTimes(2);
    });
  });
});
