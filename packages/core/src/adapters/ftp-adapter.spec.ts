// ---------------------------------------------------------------------------
// SyncVault — FtpAdapter Tests (full mock-based)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const mockFtpClient = {
  access: vi.fn(),
  close: vi.fn(),
  list: vi.fn(),
  downloadTo: vi.fn(),
  uploadFrom: vi.fn(),
  remove: vi.fn(),
  ensureDir: vi.fn(),
  cd: vi.fn(),
};

vi.mock('basic-ftp', () => {
  class MockFtpClient {
    access = mockFtpClient.access;
    close = mockFtpClient.close;
    list = mockFtpClient.list;
    downloadTo = mockFtpClient.downloadTo;
    uploadFrom = mockFtpClient.uploadFrom;
    remove = mockFtpClient.remove;
    ensureDir = mockFtpClient.ensureDir;
    cd = mockFtpClient.cd;
  }
  return { Client: MockFtpClient };
});

import { FtpAdapter } from './ftp-adapter.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeConfig(
  overrides?: Partial<{
    host: string;
    port: number;
    user: string;
    password: string;
    secure: boolean;
  }>,
) {
  return {
    host: 'ftp.example.com',
    port: 21,
    user: 'ftpuser',
    password: 'ftppass',
    secure: false,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('FtpAdapter', () => {
  let adapter: FtpAdapter;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = new FtpAdapter(makeConfig());
  });

  // ── Constructor ──────────────────────────────────────────────────────────

  describe('constructor', () => {
    it('should instantiate with a config object', () => {
      expect(adapter).toBeInstanceOf(FtpAdapter);
    });

    it('should instantiate with secure=true', () => {
      const secureAdapter = new FtpAdapter(makeConfig({ secure: true }));
      expect(secureAdapter).toBeInstanceOf(FtpAdapter);
    });
  });

  // ── connect() ────────────────────────────────────────────────────────────

  describe('connect()', () => {
    it('should call client.access with config parameters', async () => {
      mockFtpClient.access.mockResolvedValueOnce(undefined);
      await adapter.connect();
      expect(mockFtpClient.access).toHaveBeenCalledWith({
        host: 'ftp.example.com',
        port: 21,
        user: 'ftpuser',
        password: 'ftppass',
        secure: false,
      });
    });

    it('should reject when access fails', async () => {
      mockFtpClient.access.mockRejectedValueOnce(new Error('Connection refused'));
      await expect(adapter.connect()).rejects.toThrow('Connection refused');
    });
  });

  // ── disconnect() ─────────────────────────────────────────────────────────

  describe('disconnect()', () => {
    it('should call client.close()', () => {
      adapter.disconnect();
      expect(mockFtpClient.close).toHaveBeenCalledOnce();
    });
  });

  // ── list() ───────────────────────────────────────────────────────────────

  describe('list()', () => {
    it('should map FTP items to FileEntry objects', async () => {
      const modDate = new Date('2024-01-15T10:00:00Z');
      mockFtpClient.list.mockResolvedValueOnce([
        { name: 'file.txt', isDirectory: false, size: 1024, modifiedAt: modDate },
        { name: 'folder', isDirectory: true, size: 0, modifiedAt: null },
      ]);

      const entries = await adapter.list('/remote');
      expect(entries).toHaveLength(2);
      expect(entries[0]).toMatchObject({
        name: 'file.txt',
        isDirectory: false,
        size: 1024,
        mtime: modDate.getTime(),
      });
      expect(entries[1]).toMatchObject({
        name: 'folder',
        isDirectory: true,
        mtime: 0,
      });
    });

    it('should use mtime=0 when modifiedAt is null', async () => {
      mockFtpClient.list.mockResolvedValueOnce([
        { name: 'x.txt', isDirectory: false, size: 0, modifiedAt: null },
      ]);
      const entries = await adapter.list('/');
      expect(entries[0]?.mtime).toBe(0);
    });
  });

  // ── read() ───────────────────────────────────────────────────────────────

  describe('read()', () => {
    it('should download file and return Buffer', async () => {
      mockFtpClient.downloadTo.mockImplementationOnce((writable: NodeJS.WritableStream) => {
        writable.write(Buffer.from('file content'));
        return Promise.resolve();
      });

      const result = await adapter.read('/file.txt');
      expect(result.toString()).toBe('file content');
    });

    it('should reject when download fails', async () => {
      mockFtpClient.downloadTo.mockRejectedValueOnce(new Error('Download failed'));
      await expect(adapter.read('/file.txt')).rejects.toThrow('Download failed');
    });
  });

  // ── write() ──────────────────────────────────────────────────────────────

  describe('write()', () => {
    it('should ensure dir and upload when path has parent directory', async () => {
      mockFtpClient.ensureDir.mockResolvedValueOnce(undefined);
      mockFtpClient.cd.mockResolvedValueOnce(undefined);
      mockFtpClient.uploadFrom.mockResolvedValueOnce(undefined);

      await adapter.write('/remote/subdir/file.txt', Buffer.from('data'));

      expect(mockFtpClient.ensureDir).toHaveBeenCalledWith('/remote/subdir');
      expect(mockFtpClient.cd).toHaveBeenCalledWith('/');
      expect(mockFtpClient.uploadFrom).toHaveBeenCalled();
    });

    it('should skip ensureDir for root-level files', async () => {
      mockFtpClient.uploadFrom.mockResolvedValueOnce(undefined);

      await adapter.write('/file.txt', Buffer.from('data'));

      expect(mockFtpClient.ensureDir).not.toHaveBeenCalled();
      expect(mockFtpClient.cd).not.toHaveBeenCalled();
    });

    it('should skip ensureDir when dir is "."', async () => {
      mockFtpClient.uploadFrom.mockResolvedValueOnce(undefined);

      // filename only (no parent dir)
      await adapter.write('file.txt', Buffer.from('data'));

      expect(mockFtpClient.ensureDir).not.toHaveBeenCalled();
    });
  });

  // ── delete() ─────────────────────────────────────────────────────────────

  describe('delete()', () => {
    it('should call client.remove with the file path', async () => {
      mockFtpClient.remove.mockResolvedValueOnce(undefined);
      await adapter.delete('/remote/file.txt');
      expect(mockFtpClient.remove).toHaveBeenCalledWith('/remote/file.txt');
    });

    it('should reject when remove fails', async () => {
      mockFtpClient.remove.mockRejectedValueOnce(new Error('File not found'));
      await expect(adapter.delete('/missing.txt')).rejects.toThrow('File not found');
    });
  });

  // ── stat() ───────────────────────────────────────────────────────────────

  describe('stat()', () => {
    it('should return FileStat for an existing file', async () => {
      const modDate = new Date('2024-03-01T12:00:00Z');
      mockFtpClient.list.mockResolvedValueOnce([
        { name: 'file.txt', isDirectory: false, size: 512, modifiedAt: modDate },
        { name: 'other.txt', isDirectory: false, size: 100, modifiedAt: null },
      ]);

      const result = await adapter.stat('/dir/file.txt');
      expect(result).toMatchObject({
        size: 512,
        mtime: modDate.getTime(),
        isDirectory: false,
      });
    });

    it('should return null when file is not found in directory listing', async () => {
      mockFtpClient.list.mockResolvedValueOnce([
        { name: 'other.txt', isDirectory: false, size: 100, modifiedAt: null },
      ]);

      const result = await adapter.stat('/dir/missing.txt');
      expect(result).toBeNull();
    });

    it('should return null when list() throws', async () => {
      mockFtpClient.list.mockRejectedValueOnce(new Error('Directory not found'));

      const result = await adapter.stat('/nonexistent/file.txt');
      expect(result).toBeNull();
    });

    it('should return mtime=0 when modifiedAt is null', async () => {
      mockFtpClient.list.mockResolvedValueOnce([
        { name: 'file.txt', isDirectory: false, size: 10, modifiedAt: null },
      ]);
      const result = await adapter.stat('/dir/file.txt');
      expect(result?.mtime).toBe(0);
    });
  });

  // ── mkdir() ──────────────────────────────────────────────────────────────

  describe('mkdir()', () => {
    it('should call ensureDir and then cd to root', async () => {
      mockFtpClient.ensureDir.mockResolvedValueOnce(undefined);
      mockFtpClient.cd.mockResolvedValueOnce(undefined);

      await adapter.mkdir('/remote/newdir');

      expect(mockFtpClient.ensureDir).toHaveBeenCalledWith('/remote/newdir');
      expect(mockFtpClient.cd).toHaveBeenCalledWith('/');
    });
  });

  // ── exists() ─────────────────────────────────────────────────────────────

  describe('exists()', () => {
    it('should return true when file exists', async () => {
      mockFtpClient.list.mockResolvedValueOnce([
        { name: 'file.txt', isDirectory: false, size: 1, modifiedAt: null },
      ]);
      expect(await adapter.exists('/dir/file.txt')).toBe(true);
    });

    it('should return false when file does not exist', async () => {
      mockFtpClient.list.mockResolvedValueOnce([]);
      expect(await adapter.exists('/dir/missing.txt')).toBe(false);
    });
  });

  // ── public API ───────────────────────────────────────────────────────────

  describe('public API', () => {
    it('should expose all FileSystemAdapter methods', () => {
      expect(typeof adapter.connect).toBe('function');
      expect(typeof adapter.disconnect).toBe('function');
      expect(typeof adapter.list).toBe('function');
      expect(typeof adapter.read).toBe('function');
      expect(typeof adapter.write).toBe('function');
      expect(typeof adapter.delete).toBe('function');
      expect(typeof adapter.stat).toBe('function');
      expect(typeof adapter.mkdir).toBe('function');
      expect(typeof adapter.exists).toBe('function');
    });
  });
});
