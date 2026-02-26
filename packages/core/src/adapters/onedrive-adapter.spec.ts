// ---------------------------------------------------------------------------
// SyncVault — OneDriveFileSystemAdapter tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OneDriveFileSystemAdapter } from './onedrive-adapter.js';
import { CloudStorageError } from '../models/errors.js';

// ── Mock global fetch ───────────────────────────────────────────────────────

const mockFetch = vi.fn();

// ── Helpers ─────────────────────────────────────────────────────────────────

const defaultConfig = {
  clientId: 'test-client-id',
  clientSecret: 'test-client-secret',
  refreshToken: 'test-refresh-token',
  driveId: 'test-drive-id',
};

function createAdapter(): OneDriveFileSystemAdapter {
  return new OneDriveFileSystemAdapter({ ...defaultConfig });
}

/**
 * Helper that sets up the mock to return a successful token response for
 * the first call, then delegates to a provided handler for subsequent calls.
 */
function mockTokenThen(handler: (url: string | URL | Request, init?: RequestInit) => Promise<Response>): void {
  mockFetch.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
    if (urlStr.includes('login.microsoftonline.com')) {
      return new Response(
        JSON.stringify({
          access_token: 'mock-access-token',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return handler(urlStr, init);
  });
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('OneDriveFileSystemAdapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('should be instantiable with required config', () => {
    const adapter = createAdapter();
    expect(adapter).toBeInstanceOf(OneDriveFileSystemAdapter);
  });

  it('should expose all FileSystemAdapter methods', () => {
    const adapter = createAdapter();

    expect(typeof adapter.list).toBe('function');
    expect(typeof adapter.read).toBe('function');
    expect(typeof adapter.write).toBe('function');
    expect(typeof adapter.delete).toBe('function');
    expect(typeof adapter.stat).toBe('function');
    expect(typeof adapter.mkdir).toBe('function');
    expect(typeof adapter.exists).toBe('function');
    expect(typeof adapter.connect).toBe('function');
    expect(typeof adapter.disconnect).toBe('function');
  });

  // ── connect() ─────────────────────────────────────────────────────────

  describe('connect()', () => {
    it('should refresh the OAuth2 token', async () => {
      const adapter = createAdapter();
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ access_token: 'tok', expires_in: 3600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      await adapter.connect();

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const call = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(call[0]).toContain('login.microsoftonline.com');
    });

    it('should throw CloudStorageError on token refresh failure', async () => {
      const adapter = createAdapter();
      mockFetch.mockResolvedValueOnce(
        new Response('Unauthorized', { status: 401, statusText: 'Unauthorized' }),
      );

      await expect(adapter.connect()).rejects.toThrow(CloudStorageError);
    });
  });

  // ── list() ──────────────────────────────────────────────────────────────

  describe('list()', () => {
    it('should return file and directory entries', async () => {
      const adapter = createAdapter();
      mockTokenThen(async () =>
        new Response(
          JSON.stringify({
            value: [
              {
                id: '1', name: 'photo.jpg', size: 5000,
                lastModifiedDateTime: '2024-01-15T10:00:00Z',
                file: { mimeType: 'image/jpeg' },
              },
              {
                id: '2', name: 'subfolder', size: 0,
                lastModifiedDateTime: '2024-01-10T08:00:00Z',
                folder: { childCount: 3 },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const entries = await adapter.list('Documents');

      expect(entries).toHaveLength(2);
      expect(entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'photo.jpg', isDirectory: false, size: 5000 }),
          expect.objectContaining({ name: 'subfolder', isDirectory: true }),
        ]),
      );
    });

    it('should handle pagination via @odata.nextLink', async () => {
      const adapter = createAdapter();
      let callCount = 0;
      mockTokenThen(async () => {
        callCount++;
        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              value: [{ id: '1', name: 'a.txt', size: 10, file: {} }],
              '@odata.nextLink': 'https://graph.microsoft.com/next-page',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            value: [{ id: '2', name: 'b.txt', size: 20, file: {} }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const entries = await adapter.list('docs');
      expect(entries).toHaveLength(2);
    });

    it('should throw CloudStorageError on HTTP error', async () => {
      const adapter = createAdapter();
      mockTokenThen(async () =>
        new Response('Forbidden', { status: 403, statusText: 'Forbidden' }),
      );

      await expect(adapter.list('secret')).rejects.toThrow(CloudStorageError);
    });
  });

  // ── read() ──────────────────────────────────────────────────────────────

  describe('read()', () => {
    it('should return file content as a Buffer', async () => {
      const adapter = createAdapter();
      const content = 'hello onedrive';
      mockTokenThen(async () =>
        new Response(content, { status: 200 }),
      );

      const result = await adapter.read('test.txt');
      expect(Buffer.isBuffer(result)).toBe(true);
      expect(result.toString()).toBe(content);
    });

    it('should throw CloudStorageError on HTTP error', async () => {
      const adapter = createAdapter();
      mockTokenThen(async () =>
        new Response('Not Found', { status: 404, statusText: 'Not Found' }),
      );

      await expect(adapter.read('missing.txt')).rejects.toThrow(CloudStorageError);
    });
  });

  // ── write() ─────────────────────────────────────────────────────────────

  describe('write()', () => {
    it('should upload content via PUT', async () => {
      const adapter = createAdapter();
      mockTokenThen(async (_url, init) => {
        if (init?.method === 'PUT') {
          return new Response(JSON.stringify({ id: 'new' }), { status: 201 });
        }
        // mkdir POST for parent directory
        return new Response(JSON.stringify({}), { status: 201 });
      });

      await adapter.write('docs/report.txt', Buffer.from('report data'));
      // Should have called: token, mkdir POST, token (cached), PUT
      expect(mockFetch).toHaveBeenCalled();
    });

    it('should throw CloudStorageError on failure', async () => {
      const adapter = createAdapter();
      mockTokenThen(async (_url, init) => {
        if (init?.method === 'PUT') {
          return new Response('Server Error', { status: 500, statusText: 'Server Error' });
        }
        return new Response(JSON.stringify({}), { status: 201 });
      });

      await expect(
        adapter.write('fail.txt', Buffer.from('data')),
      ).rejects.toThrow(CloudStorageError);
    });
  });

  // ── delete() ────────────────────────────────────────────────────────────

  describe('delete()', () => {
    it('should send a DELETE request', async () => {
      const adapter = createAdapter();
      mockTokenThen(async () =>
        new Response(null, { status: 204 }),
      );

      await adapter.delete('old-file.txt');
      expect(mockFetch).toHaveBeenCalled();
    });

    it('should not throw when file is already gone (404)', async () => {
      const adapter = createAdapter();
      mockTokenThen(async () =>
        new Response('Not Found', { status: 404, statusText: 'Not Found' }),
      );

      await expect(adapter.delete('ghost.txt')).resolves.toBeUndefined();
    });
  });

  // ── stat() ──────────────────────────────────────────────────────────────

  describe('stat()', () => {
    it('should return stats for an existing file', async () => {
      const adapter = createAdapter();
      mockTokenThen(async () =>
        new Response(
          JSON.stringify({
            id: 'abc',
            name: 'file.txt',
            size: 4096,
            lastModifiedDateTime: '2024-03-20T15:30:00Z',
            file: { mimeType: 'text/plain' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const result = await adapter.stat('file.txt');
      expect(result).toEqual({
        size: 4096,
        mtime: new Date('2024-03-20T15:30:00Z').getTime(),
        isDirectory: false,
      });
    });

    it('should return stats for a directory', async () => {
      const adapter = createAdapter();
      mockTokenThen(async () =>
        new Response(
          JSON.stringify({
            id: 'def', name: 'pics', size: 0,
            lastModifiedDateTime: '2024-01-01T00:00:00Z',
            folder: { childCount: 5 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const result = await adapter.stat('pics');
      expect(result).toEqual(expect.objectContaining({ isDirectory: true }));
    });

    it('should return null for non-existent path', async () => {
      const adapter = createAdapter();
      mockTokenThen(async () =>
        new Response('Not Found', { status: 404, statusText: 'Not Found' }),
      );

      const result = await adapter.stat('nope');
      expect(result).toBeNull();
    });
  });

  // ── mkdir() ─────────────────────────────────────────────────────────────

  describe('mkdir()', () => {
    it('should create directories recursively', async () => {
      const adapter = createAdapter();
      mockTokenThen(async () =>
        new Response(JSON.stringify({ id: 'new-dir' }), { status: 201 }),
      );

      await adapter.mkdir('a/b/c');
      // 3 POST calls to Graph API (one per segment), excluding token refresh POSTs.
      const graphPostCalls = mockFetch.mock.calls.filter(
        (c: unknown[]) =>
          (c[1] as RequestInit | undefined)?.method === 'POST' &&
          !(c[0] as string).includes('login.microsoftonline.com'),
      );
      expect(graphPostCalls.length).toBe(3);
    });

    it('should tolerate 409 Conflict (already exists)', async () => {
      const adapter = createAdapter();
      mockTokenThen(async () =>
        new Response('Conflict', { status: 409, statusText: 'Conflict' }),
      );

      await expect(adapter.mkdir('existing')).resolves.toBeUndefined();
    });
  });

  // ── exists() ────────────────────────────────────────────────────────────

  describe('exists()', () => {
    it('should return true for existing item', async () => {
      const adapter = createAdapter();
      mockTokenThen(async () =>
        new Response(
          JSON.stringify({ id: '1', name: 'x', size: 100, file: {} }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      expect(await adapter.exists('x')).toBe(true);
    });

    it('should return false for missing item', async () => {
      const adapter = createAdapter();
      mockTokenThen(async () =>
        new Response('Not Found', { status: 404, statusText: 'Not Found' }),
      );

      expect(await adapter.exists('nope')).toBe(false);
    });
  });

  // ── disconnect() ──────────────────────────────────────────────────────

  describe('disconnect()', () => {
    it('should clear the access token', async () => {
      const adapter = createAdapter();
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ access_token: 'tok', expires_in: 3600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await adapter.connect();

      adapter.disconnect();

      // After disconnect, the next call should re-fetch a token.
      mockFetch.mockReset();
      mockTokenThen(async () =>
        new Response(
          JSON.stringify({ value: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      await adapter.list('/');
      // A token call should have been made after disconnect.
      const tokenCalls = mockFetch.mock.calls.filter(
        (c: unknown[]) => (c[0] as string).includes('login.microsoftonline.com'),
      );
      expect(tokenCalls.length).toBeGreaterThan(0);
    });
  });
});
