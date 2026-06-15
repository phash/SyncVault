import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalFsAdapter } from './local-fs-adapter.js';
import { PathNotAllowedError, PathTraversalError } from '../models/file-path-policy.js';

describe('LocalFsAdapter', () => {
  let adapter: LocalFsAdapter;
  let tempDir: string;

  beforeEach(async () => {
    adapter = new LocalFsAdapter();
    tempDir = await mkdtemp(join(tmpdir(), 'syncvault-localfs-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------------------
  // Helper — create a file relative to tempDir
  // ---------------------------------------------------------------------------
  async function createFile(relativePath: string, content = ''): Promise<string> {
    const fullPath = join(tempDir, ...relativePath.split('/'));
    const dir = join(fullPath, '..');
    await mkdir(dir, { recursive: true });
    await writeFile(fullPath, content, 'utf-8');
    return fullPath;
  }

  // ---------------------------------------------------------------------------
  // list()
  // ---------------------------------------------------------------------------
  describe('list()', () => {
    it('should list files and directories in a directory', async () => {
      await createFile('file1.txt', 'hello');
      await createFile('file2.txt', 'world');
      await mkdir(join(tempDir, 'subdir'));

      const entries = await adapter.list(tempDir);

      expect(entries).toHaveLength(3);

      const names = entries.map((e) => e.name).sort();
      expect(names).toEqual(['file1.txt', 'file2.txt', 'subdir']);

      const file1 = entries.find((e) => e.name === 'file1.txt')!;
      expect(file1.isDirectory).toBe(false);
      expect(file1.size).toBe(Buffer.byteLength('hello'));
      expect(file1.mtime).toBeGreaterThan(0);

      const subdir = entries.find((e) => e.name === 'subdir')!;
      expect(subdir.isDirectory).toBe(true);
    });

    it('should return an empty array for an empty directory', async () => {
      const entries = await adapter.list(tempDir);
      expect(entries).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // read()
  // ---------------------------------------------------------------------------
  describe('read()', () => {
    it('should read file content as a Buffer', async () => {
      const content = 'Hello, SyncVault!';
      const fullPath = await createFile('readme.txt', content);

      const result = await adapter.read(fullPath);

      expect(Buffer.isBuffer(result)).toBe(true);
      expect(result.toString('utf-8')).toBe(content);
    });

    it('should read binary content correctly', async () => {
      const binaryContent = Buffer.from([0x00, 0xff, 0x80, 0x7f]);
      const fullPath = join(tempDir, 'binary.bin');
      await writeFile(fullPath, binaryContent);

      const result = await adapter.read(fullPath);

      expect(result).toEqual(binaryContent);
    });
  });

  // ---------------------------------------------------------------------------
  // write()
  // ---------------------------------------------------------------------------
  describe('write()', () => {
    it('should write a new file', async () => {
      const filePath = join(tempDir, 'new-file.txt');
      const content = Buffer.from('new content');

      await adapter.write(filePath, content);

      const written = await readFile(filePath, 'utf-8');
      expect(written).toBe('new content');
    });

    it('should create parent directories when they do not exist', async () => {
      const filePath = join(tempDir, 'a', 'b', 'c', 'deep.txt');
      const content = Buffer.from('deeply nested');

      await adapter.write(filePath, content);

      const written = await readFile(filePath, 'utf-8');
      expect(written).toBe('deeply nested');
    });

    it('should overwrite an existing file', async () => {
      const fullPath = await createFile('existing.txt', 'old');

      await adapter.write(fullPath, Buffer.from('new'));

      const written = await readFile(fullPath, 'utf-8');
      expect(written).toBe('new');
    });

    it('leaves no temp file behind after an atomic write (REL-10)', async () => {
      const filePath = join(tempDir, 'atomic.txt');
      await adapter.write(filePath, Buffer.from('data'));

      const entries = await readdir(tempDir);
      expect(entries).toContain('atomic.txt');
      // The temp sibling used for the atomic rename must not linger.
      expect(entries.some((e) => e.includes('.svtmp-'))).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // delete()
  // ---------------------------------------------------------------------------
  describe('delete()', () => {
    it('should delete an existing file', async () => {
      const fullPath = await createFile('to-delete.txt', 'bye');

      await adapter.delete(fullPath);

      const stillExists = await adapter.exists(fullPath);
      expect(stillExists).toBe(false);
    });

    it('should throw when deleting a non-existent file', async () => {
      const fakePath = join(tempDir, 'no-such-file.txt');
      await expect(adapter.delete(fakePath)).rejects.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // stat()
  // ---------------------------------------------------------------------------
  describe('stat()', () => {
    it('should return stats for an existing file', async () => {
      const content = 'stat me';
      const fullPath = await createFile('stat-target.txt', content);

      const result = await adapter.stat(fullPath);

      expect(result).not.toBeNull();
      expect(result!.size).toBe(Buffer.byteLength(content));
      expect(result!.mtime).toBeGreaterThan(0);
      expect(result!.isDirectory).toBe(false);
    });

    it('should return stats for an existing directory', async () => {
      const dirPath = join(tempDir, 'mydir');
      await mkdir(dirPath);

      const result = await adapter.stat(dirPath);

      expect(result).not.toBeNull();
      expect(result!.isDirectory).toBe(true);
    });

    it('should return null for a non-existent path', async () => {
      const result = await adapter.stat(join(tempDir, 'does-not-exist'));
      expect(result).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // mkdir()
  // ---------------------------------------------------------------------------
  describe('mkdir()', () => {
    it('should create a single directory', async () => {
      const dirPath = join(tempDir, 'newdir');

      await adapter.mkdir(dirPath);

      const result = await adapter.stat(dirPath);
      expect(result).not.toBeNull();
      expect(result!.isDirectory).toBe(true);
    });

    it('should create nested directories recursively', async () => {
      const dirPath = join(tempDir, 'x', 'y', 'z');

      await adapter.mkdir(dirPath);

      const result = await adapter.stat(dirPath);
      expect(result).not.toBeNull();
      expect(result!.isDirectory).toBe(true);
    });

    it('should not throw when the directory already exists', async () => {
      const dirPath = join(tempDir, 'existing-dir');
      await mkdir(dirPath);

      await expect(adapter.mkdir(dirPath)).resolves.not.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // exists()
  // ---------------------------------------------------------------------------
  describe('exists()', () => {
    it('should return true for an existing file', async () => {
      const fullPath = await createFile('exists-file.txt', 'yes');
      expect(await adapter.exists(fullPath)).toBe(true);
    });

    it('should return true for an existing directory', async () => {
      const dirPath = join(tempDir, 'exists-dir');
      await mkdir(dirPath);
      expect(await adapter.exists(dirPath)).toBe(true);
    });

    it('should return false for a non-existent path', async () => {
      expect(await adapter.exists(join(tempDir, 'nope'))).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // allowedRoots enforcement
  // ---------------------------------------------------------------------------
  describe('allowedRoots enforcement', () => {
    it('allows read() on a file inside the specified root', async () => {
      const restrictedAdapter = new LocalFsAdapter([tempDir]);
      const filePath = await createFile('allowed-file.txt', 'hello');
      const result = await restrictedAdapter.read(filePath);
      expect(result.toString('utf-8')).toBe('hello');
    });

    it('throws PathNotAllowedError for read() on a file outside the specified root', async () => {
      const otherDir = await mkdtemp(join(tmpdir(), 'other-'));
      const restrictedAdapter = new LocalFsAdapter([tempDir]);
      try {
        await expect(restrictedAdapter.read(join(otherDir, 'file.txt'))).rejects.toThrow(
          PathNotAllowedError,
        );
      } finally {
        await rm(otherDir, { recursive: true, force: true });
      }
    });

    it('rejects UNC paths even when allowedRoots is undefined', async () => {
      const openAdapter = new LocalFsAdapter(undefined);
      // UNC path must be rejected by structural check regardless of allowedRoots
      await expect(openAdapter.read('\\\\server\\share\\file.txt')).rejects.toThrow(
        PathTraversalError,
      );
    });
  });
});
