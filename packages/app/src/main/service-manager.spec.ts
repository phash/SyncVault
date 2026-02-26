import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ServiceManager } from './service-manager.js';

// Mock electron
vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));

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
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: true }),
      );

      const status = await manager.checkStatus();
      expect(status).toBe('running');
    });

    it('should return "error" when service responds with non-OK', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: false, status: 500 }),
      );

      const status = await manager.checkStatus();
      expect(status).toBe('error');
    });

    it('should return "stopped" when fetch throws', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      );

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
      vi.stubGlobal(
        'fetch',
        vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      );

      const token = await manager.getAuthToken();
      expect(token).toBeNull();
    });

    it('should return null when service responds with error', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: false, status: 401 }),
      );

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
});
