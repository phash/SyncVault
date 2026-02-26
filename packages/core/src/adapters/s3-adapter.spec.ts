// ---------------------------------------------------------------------------
// SyncVault — S3FileSystemAdapter tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { S3FileSystemAdapter } from './s3-adapter.js';
import { CloudStorageError } from '../models/errors.js';

// ── Mock the @aws-sdk/client-s3 module ────────────────────────────────────

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-s3', () => {
  class MockS3Client {
    send = mockSend;
    constructor(_config: unknown) {}
  }
  return {
    S3Client: MockS3Client,
    ListObjectsV2Command: class { constructor(public input: unknown) {} },
    GetObjectCommand: class { constructor(public input: unknown) {} },
    PutObjectCommand: class { constructor(public input: unknown) {} },
    DeleteObjectCommand: class { constructor(public input: unknown) {} },
    HeadObjectCommand: class { constructor(public input: unknown) {} },
  };
});

// ── Helpers ─────────────────────────────────────────────────────────────────

const defaultConfig = {
  bucket: 'test-bucket',
  region: 'us-east-1',
  accessKeyId: 'AKIATEST',
  secretAccessKey: 'secret123',
};

function createAdapter(overrides?: Partial<typeof defaultConfig>): S3FileSystemAdapter {
  return new S3FileSystemAdapter({ ...defaultConfig, ...overrides });
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('S3FileSystemAdapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should be instantiable with required config', () => {
    const adapter = createAdapter();
    expect(adapter).toBeInstanceOf(S3FileSystemAdapter);
  });

  it('should be instantiable with a custom endpoint for B2/MinIO', () => {
    const adapter = createAdapter({ endpoint: 'https://s3.us-west-000.backblazeb2.com' } as never);
    expect(adapter).toBeInstanceOf(S3FileSystemAdapter);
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
  });

  // ── list() ──────────────────────────────────────────────────────────────

  describe('list()', () => {
    it('should return file and directory entries', async () => {
      const adapter = createAdapter();
      mockSend.mockResolvedValueOnce({
        IsTruncated: false,
        CommonPrefixes: [{ Prefix: 'photos/vacation/' }],
        Contents: [
          { Key: 'photos/image.jpg', Size: 1024, LastModified: new Date('2024-01-01') },
        ],
      });

      const entries = await adapter.list('photos');

      expect(entries).toHaveLength(2);
      expect(entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'vacation', isDirectory: true }),
          expect.objectContaining({ name: 'image.jpg', isDirectory: false, size: 1024 }),
        ]),
      );
    });

    it('should handle pagination for large directories', async () => {
      const adapter = createAdapter();
      mockSend
        .mockResolvedValueOnce({
          IsTruncated: true,
          NextContinuationToken: 'token-1',
          Contents: [
            { Key: 'data/file1.txt', Size: 100, LastModified: new Date() },
          ],
        })
        .mockResolvedValueOnce({
          IsTruncated: false,
          Contents: [
            { Key: 'data/file2.txt', Size: 200, LastModified: new Date() },
          ],
        });

      const entries = await adapter.list('data');

      expect(entries).toHaveLength(2);
      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('should return empty array for empty directory', async () => {
      const adapter = createAdapter();
      mockSend.mockResolvedValueOnce({
        IsTruncated: false,
        Contents: [],
      });

      const entries = await adapter.list('empty');
      expect(entries).toEqual([]);
    });

    it('should throw CloudStorageError on failure', async () => {
      const adapter = createAdapter();
      mockSend.mockRejectedValueOnce(new Error('Access Denied'));

      await expect(adapter.list('secret')).rejects.toThrow(CloudStorageError);
    });
  });

  // ── read() ──────────────────────────────────────────────────────────────

  describe('read()', () => {
    it('should return file content as a Buffer', async () => {
      const adapter = createAdapter();
      const content = Buffer.from('hello world');
      mockSend.mockResolvedValueOnce({
        Body: {
          transformToByteArray: vi.fn().mockResolvedValue(new Uint8Array(content)),
        },
      });

      const result = await adapter.read('test.txt');
      expect(Buffer.isBuffer(result)).toBe(true);
      expect(result.toString()).toBe('hello world');
    });

    it('should throw CloudStorageError on empty body', async () => {
      const adapter = createAdapter();
      mockSend.mockResolvedValueOnce({ Body: null });

      await expect(adapter.read('missing.txt')).rejects.toThrow(CloudStorageError);
    });

    it('should throw CloudStorageError on S3 error', async () => {
      const adapter = createAdapter();
      mockSend.mockRejectedValueOnce(new Error('NoSuchKey'));

      await expect(adapter.read('missing.txt')).rejects.toThrow(CloudStorageError);
    });
  });

  // ── write() ─────────────────────────────────────────────────────────────

  describe('write()', () => {
    it('should write content to the given key', async () => {
      const adapter = createAdapter();
      mockSend.mockResolvedValueOnce({});

      await adapter.write('output/file.txt', Buffer.from('data'));
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should throw CloudStorageError on failure', async () => {
      const adapter = createAdapter();
      mockSend.mockRejectedValueOnce(new Error('Bucket not found'));

      await expect(adapter.write('x.txt', Buffer.from('d'))).rejects.toThrow(CloudStorageError);
    });
  });

  // ── delete() ────────────────────────────────────────────────────────────

  describe('delete()', () => {
    it('should delete the given key', async () => {
      const adapter = createAdapter();
      mockSend.mockResolvedValueOnce({});

      await adapter.delete('old-file.txt');
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should throw CloudStorageError on failure', async () => {
      const adapter = createAdapter();
      mockSend.mockRejectedValueOnce(new Error('AccessDenied'));

      await expect(adapter.delete('secret.txt')).rejects.toThrow(CloudStorageError);
    });
  });

  // ── stat() ──────────────────────────────────────────────────────────────

  describe('stat()', () => {
    it('should return stats for an existing file', async () => {
      const adapter = createAdapter();
      const date = new Date('2024-06-01T12:00:00Z');
      mockSend.mockResolvedValueOnce({
        ContentLength: 2048,
        LastModified: date,
      });

      const result = await adapter.stat('file.txt');
      expect(result).toEqual({
        size: 2048,
        mtime: date.getTime(),
        isDirectory: false,
      });
    });

    it('should return directory stat when prefix has children', async () => {
      const adapter = createAdapter();
      // HeadObject fails (not a file)
      mockSend.mockRejectedValueOnce(new Error('NotFound'));
      // ListObjectsV2 succeeds (has children → it is a "directory")
      mockSend.mockResolvedValueOnce({
        Contents: [{ Key: 'mydir/child.txt' }],
      });

      const result = await adapter.stat('mydir');
      expect(result).toEqual({ size: 0, mtime: 0, isDirectory: true });
    });

    it('should return null for non-existent path', async () => {
      const adapter = createAdapter();
      mockSend.mockRejectedValueOnce(new Error('NotFound'));
      mockSend.mockResolvedValueOnce({ Contents: [] });

      const result = await adapter.stat('ghost');
      expect(result).toBeNull();
    });
  });

  // ── mkdir() ─────────────────────────────────────────────────────────────

  describe('mkdir()', () => {
    it('should create a zero-byte directory marker', async () => {
      const adapter = createAdapter();
      mockSend.mockResolvedValueOnce({});

      await adapter.mkdir('new-folder');
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should throw CloudStorageError on failure', async () => {
      const adapter = createAdapter();
      mockSend.mockRejectedValueOnce(new Error('AccessDenied'));

      await expect(adapter.mkdir('forbidden')).rejects.toThrow(CloudStorageError);
    });
  });

  // ── exists() ────────────────────────────────────────────────────────────

  describe('exists()', () => {
    it('should return true for existing file', async () => {
      const adapter = createAdapter();
      mockSend.mockResolvedValueOnce({
        ContentLength: 100,
        LastModified: new Date(),
      });

      const result = await adapter.exists('file.txt');
      expect(result).toBe(true);
    });

    it('should return false for non-existent path', async () => {
      const adapter = createAdapter();
      mockSend.mockRejectedValueOnce(new Error('NotFound'));
      mockSend.mockResolvedValueOnce({ Contents: [] });

      const result = await adapter.exists('nope');
      expect(result).toBe(false);
    });
  });
});
