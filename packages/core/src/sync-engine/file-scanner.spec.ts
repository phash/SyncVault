import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { FileScanner, getScanIssues, type ScanError } from './file-scanner.js';
import type { StructuredLogger } from '../logging/structured-logger.js';

describe('FileScanner', () => {
  let scanner: FileScanner;
  let tempDir: string;

  beforeEach(async () => {
    scanner = new FileScanner();
    tempDir = await mkdtemp(join(tmpdir(), 'syncvault-test-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------------------
  // Helper – create a file relative to tempDir
  // ---------------------------------------------------------------------------
  async function createFile(relativePath: string, content = ''): Promise<void> {
    const fullPath = join(tempDir, ...relativePath.split('/'));
    const dir = join(fullPath, '..');
    await mkdir(dir, { recursive: true });
    await writeFile(fullPath, content, 'utf-8');
  }

  function sha256(content: string): string {
    return createHash('sha256').update(content).digest('hex');
  }

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------

  it('should return an empty FileTree for an empty directory', async () => {
    const tree = await scanner.scan(tempDir);
    expect(tree.size).toBe(0);
  });

  it('should return correct FileInfo entries for files in a directory', async () => {
    await createFile('hello.txt', 'hello world');
    await createFile('data.json', '{"a":1}');

    const tree = await scanner.scan(tempDir);

    expect(tree.size).toBe(2);

    const hello = tree.get('hello.txt');
    expect(hello).toBeDefined();
    expect(hello!.relativePath).toBe('hello.txt');
    expect(hello!.size).toBe(Buffer.byteLength('hello world'));
    expect(hello!.mtime).toBeGreaterThan(0);

    const data = tree.get('data.json');
    expect(data).toBeDefined();
    expect(data!.relativePath).toBe('data.json');
    expect(data!.size).toBe(Buffer.byteLength('{"a":1}'));
  });

  it('should only include files matching include patterns', async () => {
    await createFile('app.ts', 'code');
    await createFile('readme.md', '# Readme');
    await createFile('lib/util.ts', 'util');

    const tree = await scanner.scan(tempDir, {
      includePatterns: ['**/*.ts'],
    });

    expect(tree.size).toBe(2);
    expect(tree.has('app.ts')).toBe(true);
    expect(tree.has('lib/util.ts')).toBe(true);
    expect(tree.has('readme.md')).toBe(false);
  });

  it('should exclude files matching exclude patterns', async () => {
    await createFile('app.ts', 'code');
    await createFile('app.spec.ts', 'test');
    await createFile('lib/util.ts', 'util');
    await createFile('lib/util.spec.ts', 'test');

    const tree = await scanner.scan(tempDir, {
      excludePatterns: ['**/*.spec.ts'],
    });

    expect(tree.size).toBe(2);
    expect(tree.has('app.ts')).toBe(true);
    expect(tree.has('lib/util.ts')).toBe(true);
    expect(tree.has('app.spec.ts')).toBe(false);
    expect(tree.has('lib/util.spec.ts')).toBe(false);
  });

  it('should exclude files outside size range (minSize)', async () => {
    await createFile('small.txt', 'hi');
    await createFile('big.txt', 'a'.repeat(1000));

    const tree = await scanner.scan(tempDir, { minSize: 100 });

    expect(tree.size).toBe(1);
    expect(tree.has('big.txt')).toBe(true);
    expect(tree.has('small.txt')).toBe(false);
  });

  it('should exclude files outside size range (maxSize)', async () => {
    await createFile('small.txt', 'hi');
    await createFile('big.txt', 'a'.repeat(1000));

    const tree = await scanner.scan(tempDir, { maxSize: 100 });

    expect(tree.size).toBe(1);
    expect(tree.has('small.txt')).toBe(true);
    expect(tree.has('big.txt')).toBe(false);
  });

  it('should exclude hidden files by default', async () => {
    await createFile('.hidden', 'secret');
    await createFile('visible.txt', 'public');

    const tree = await scanner.scan(tempDir);

    expect(tree.size).toBe(1);
    expect(tree.has('visible.txt')).toBe(true);
    expect(tree.has('.hidden')).toBe(false);
  });

  it('should include hidden files when includeHidden is true', async () => {
    await createFile('.hidden', 'secret');
    await createFile('visible.txt', 'public');

    const tree = await scanner.scan(tempDir, { includeHidden: true });

    expect(tree.size).toBe(2);
    expect(tree.has('.hidden')).toBe(true);
    expect(tree.has('visible.txt')).toBe(true);
  });

  it('should skip hidden directories by default', async () => {
    await createFile('.git/config', 'git config');
    await createFile('src/main.ts', 'code');

    const tree = await scanner.scan(tempDir);

    expect(tree.size).toBe(1);
    expect(tree.has('src/main.ts')).toBe(true);
    expect(tree.has('.git/config')).toBe(false);
  });

  it('should find all files in deeply nested directories', async () => {
    await createFile('a/b/c/d/deep.txt', 'deep content');
    await createFile('a/b/mid.txt', 'mid content');
    await createFile('top.txt', 'top content');

    const tree = await scanner.scan(tempDir);

    expect(tree.size).toBe(3);
    expect(tree.has('a/b/c/d/deep.txt')).toBe(true);
    expect(tree.has('a/b/mid.txt')).toBe(true);
    expect(tree.has('top.txt')).toBe(true);
  });

  it('should compute a consistent SHA-256 hash when computeHash is true', async () => {
    const content = 'hash me please';
    await createFile('hashable.txt', content);

    const tree = await scanner.scan(tempDir, { computeHash: true });

    const info = tree.get('hashable.txt');
    expect(info).toBeDefined();
    expect(info!.hash).toBe(sha256(content));
  });

  it('should not include hash when computeHash is false or omitted', async () => {
    await createFile('no-hash.txt', 'content');

    const tree = await scanner.scan(tempDir);

    const info = tree.get('no-hash.txt');
    expect(info).toBeDefined();
    expect(info!.hash).toBeUndefined();
  });

  it('should produce identical hashes for files with the same content', async () => {
    const content = 'duplicate content';
    await createFile('file1.txt', content);
    await createFile('file2.txt', content);

    const tree = await scanner.scan(tempDir, { computeHash: true });

    const hash1 = tree.get('file1.txt')!.hash;
    const hash2 = tree.get('file2.txt')!.hash;
    expect(hash1).toBe(hash2);
    expect(hash1).toBe(sha256(content));
  });

  it('should throw an error for a non-existent directory', async () => {
    await expect(scanner.scan(join(tempDir, 'does-not-exist'))).rejects.toThrow(
      'Root path does not exist',
    );
  });

  it('should throw an error when root path is a file, not a directory', async () => {
    await createFile('not-a-dir.txt', 'content');

    await expect(scanner.scan(join(tempDir, 'not-a-dir.txt'))).rejects.toThrow(
      'Root path is not a directory',
    );
  });

  it('should use forward slashes in relative paths on all platforms', async () => {
    await createFile('sub/dir/file.txt', 'content');

    const tree = await scanner.scan(tempDir);

    const info = tree.get('sub/dir/file.txt');
    expect(info).toBeDefined();
    expect(info!.relativePath).not.toContain('\\');
  });

  it('should combine include and exclude patterns correctly', async () => {
    await createFile('src/app.ts', 'code');
    await createFile('src/app.spec.ts', 'test');
    await createFile('src/util.ts', 'util');
    await createFile('docs/readme.md', '# Docs');

    const tree = await scanner.scan(tempDir, {
      includePatterns: ['**/*.ts'],
      excludePatterns: ['**/*.spec.ts'],
    });

    expect(tree.size).toBe(2);
    expect(tree.has('src/app.ts')).toBe(true);
    expect(tree.has('src/util.ts')).toBe(true);
    expect(tree.has('src/app.spec.ts')).toBe(false);
    expect(tree.has('docs/readme.md')).toBe(false);
  });

  it('should combine minSize and maxSize filters', async () => {
    await createFile('tiny.txt', 'x');
    await createFile('medium.txt', 'a'.repeat(500));
    await createFile('huge.txt', 'a'.repeat(5000));

    const tree = await scanner.scan(tempDir, { minSize: 100, maxSize: 1000 });

    expect(tree.size).toBe(1);
    expect(tree.has('medium.txt')).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // PERF-02 / PERF-03: streamed hashing + bounded concurrency
  // ---------------------------------------------------------------------------
  describe('PERF-02 streamed hashing + PERF-03 bounded concurrency', () => {
    it('computes a correct SHA-256 for a large multi-chunk file (streamed, not buffered)', async () => {
      // ~1 MB exercises many 64 KB read-stream chunks through the
      // incremental hash.update path (the old code read it all at once).
      const content = 'x'.repeat(1024 * 1024 + 7);
      await createFile('big.bin', content);

      const tree = await scanner.scan(tempDir, { computeHash: true });

      expect(tree.get('big.bin')!.hash).toBe(sha256(content));
    });

    it('finds every file and hashes correctly under a tight concurrency bound', async () => {
      for (let i = 0; i < 40; i++) {
        await createFile(`dir${i % 5}/file${i}.txt`, `content-${i}`);
      }

      const tree = await scanner.scan(tempDir, { computeHash: true, concurrency: 2 });

      expect(tree.size).toBe(40);
      for (let i = 0; i < 40; i++) {
        const info = tree.get(`dir${i % 5}/file${i}.txt`);
        expect(info, `file${i}`).toBeDefined();
        expect(info!.hash).toBe(sha256(`content-${i}`));
      }
    });

    it('clamps a non-positive concurrency to at least 1 and still completes', async () => {
      await createFile('a.txt', 'a');
      await createFile('b/c.txt', 'c');

      const tree = await scanner.scan(tempDir, { concurrency: 0 });

      expect(tree.size).toBe(2);
      expect(tree.has('a.txt')).toBe(true);
      expect(tree.has('b/c.txt')).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // STABILITY-C1: scanner errors are no longer silently swallowed
  // ---------------------------------------------------------------------------
  // Before v0.2.2, `readdir` / `stat` / hash errors were emitted as a single
  // `console.warn` line with no structured metadata and no way for the
  // caller to see them. A backup source with a permission-denied subtree
  // completed as Success with a falsely-low filesScanned count — silent
  // subset data loss.
  //
  // The fix: route errors through a StructuredLogger (the CODE-C2 pattern
  // used elsewhere in core) AND through an optional `onError` callback so
  // the sync engine service can bubble them into the runs table.
  // ---------------------------------------------------------------------------

  describe('STABILITY-C1 — error reporting', () => {
    function makeFakeLogger(): StructuredLogger & { calls: Array<[string, unknown]> } {
      const calls: Array<[string, unknown]> = [];
      return {
        calls,
        info(msg, ctx) {
          calls.push(['info', { msg, ctx }]);
        },
        warn(msg, ctx) {
          calls.push(['warn', { msg, ctx }]);
        },
        error(msg, ctx) {
          calls.push(['error', { msg, ctx }]);
        },
      };
    }

    it('routes readdir errors through the injected StructuredLogger (not console)', async () => {
      // Create an unreadable subdirectory. `chmod 000` on Linux/macOS
      // makes readdir throw EACCES. Windows cannot do this with chmod
      // alone so skip there.
      if (process.platform === 'win32') return;

      const denied = join(tempDir, 'denied');
      await mkdir(denied);
      await createFile('ok/file.txt', 'readable');
      await chmod(denied, 0o000);

      try {
        const logger = makeFakeLogger();
        const errors: ScanError[] = [];
        const s = new FileScanner(logger);

        const tree = await s.scan(tempDir, {
          onError: (e) => errors.push(e),
        });

        // The readable file must still be in the tree
        expect(tree.has('ok/file.txt')).toBe(true);

        // The denied dir must have surfaced at least one warn via logger
        const warnCalls = logger.calls.filter((c) => c[0] === 'warn');
        expect(warnCalls.length).toBeGreaterThan(0);

        // The onError callback must have been invoked with kind='readdir'
        const readdirErrors = errors.filter((e) => e.kind === 'readdir');
        expect(readdirErrors.length).toBeGreaterThan(0);
        expect(readdirErrors[0]?.path).toContain('denied');
        expect(readdirErrors[0]?.message).toBeDefined();
      } finally {
        // Restore permissions so rm(tempDir, { recursive: true }) works
        await chmod(denied, 0o755).catch(() => undefined);
      }
    });

    it('invokes onError for EVERY unreadable directory (not just the first)', async () => {
      if (process.platform === 'win32') return;

      const a = join(tempDir, 'a');
      const b = join(tempDir, 'b');
      await mkdir(a);
      await mkdir(b);
      await chmod(a, 0o000);
      await chmod(b, 0o000);

      try {
        const errors: ScanError[] = [];
        await scanner.scan(tempDir, { onError: (e) => errors.push(e) });

        const readdirErrors = errors.filter((e) => e.kind === 'readdir');
        expect(readdirErrors.length).toBe(2);
        expect(readdirErrors.map((e) => e.path).sort()).toEqual([a, b].sort());
      } finally {
        await chmod(a, 0o755).catch(() => undefined);
        await chmod(b, 0o755).catch(() => undefined);
      }
    });

    it('routes error through logger even when no onError callback is provided', async () => {
      if (process.platform === 'win32') return;

      const denied = join(tempDir, 'denied');
      await mkdir(denied);
      await chmod(denied, 0o000);

      try {
        const logger = makeFakeLogger();
        const s = new FileScanner(logger);

        await s.scan(tempDir); // no onError — logger is the only sink

        const warnCalls = logger.calls.filter((c) => c[0] === 'warn');
        expect(warnCalls.length).toBeGreaterThan(0);
      } finally {
        await chmod(denied, 0o755).catch(() => undefined);
      }
    });

    it('does not call onError when the scan succeeds', async () => {
      await createFile('a.txt', 'hello');
      await createFile('b.txt', 'world');

      const errors: ScanError[] = [];
      await scanner.scan(tempDir, { onError: (e) => errors.push(e) });

      expect(errors).toEqual([]);
    });

    it('continues scanning after an error is encountered', async () => {
      if (process.platform === 'win32') return;

      const denied = join(tempDir, 'denied');
      await mkdir(denied);
      await chmod(denied, 0o000);

      // Also create readable files alongside the unreadable dir
      await createFile('ok-a.txt', 'a');
      await createFile('ok-b.txt', 'b');
      await createFile('sub/ok-c.txt', 'c');

      try {
        const errors: ScanError[] = [];
        const tree = await scanner.scan(tempDir, { onError: (e) => errors.push(e) });

        // Readable files must all be present despite the error
        expect(tree.has('ok-a.txt')).toBe(true);
        expect(tree.has('ok-b.txt')).toBe(true);
        expect(tree.has('sub/ok-c.txt')).toBe(true);
        // The error must have been reported
        expect(errors.length).toBeGreaterThan(0);
      } finally {
        await chmod(denied, 0o755).catch(() => undefined);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // CORE-1: an unreadable folder must travel WITH the tree. Before this, the
  // scanner logged the readdir failure and returned the tree as if the folder
  // were empty; the service never passed onError, so a mirror sync planned a
  // delete for every destination file under that folder and finished green.
  // The tree now carries `scanErrors` + `unscannedPaths` (relative,
  // forward-slash) so DiffCalculator can refuse to delete under them without
  // the caller having to remember anything.
  // ---------------------------------------------------------------------------
  describe('CORE-1 — scan errors travel with the tree', () => {
    it('records an injected readdir failure as an unscanned relative path', async () => {
      await createFile('ok/a.txt', 'a');
      await createFile('broken/b.txt', 'b');
      const { readdir: realReaddir } = await import('node:fs/promises');
      const s = new FileScanner(undefined, {
        readdir: (dir) => {
          if (dir.endsWith('broken')) {
            return Promise.reject(Object.assign(new Error('EACCES: denied'), { code: 'EACCES' }));
          }
          return realReaddir(dir, { withFileTypes: true });
        },
      });

      const tree = await s.scan(tempDir);
      const issues = getScanIssues(tree);

      expect(tree.has('ok/a.txt')).toBe(true);
      expect(tree.has('broken/b.txt')).toBe(false);
      expect(issues.unscannedPaths).toEqual(['broken']);
      expect(issues.scanErrors).toHaveLength(1);
      expect(issues.scanErrors[0]).toMatchObject({ kind: 'readdir', relativePath: 'broken' });
    });

    it('records a file that cannot be stat-ed as unscanned (so it is never treated as gone)', async () => {
      await createFile('a.txt', 'a');
      await createFile('locked.txt', 'b');
      const { stat: realStat } = await import('node:fs/promises');
      const s = new FileScanner(undefined, {
        stat: (p) =>
          p.endsWith('locked.txt') ? Promise.reject(new Error('EBUSY: locked')) : realStat(p),
      });

      const tree = await s.scan(tempDir);
      expect(getScanIssues(tree).unscannedPaths).toEqual(['locked.txt']);
      expect(tree.has('a.txt')).toBe(true);
    });

    it('records the real unreadable directory (chmod 000)', async () => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      const denied = join(tempDir, 'deep', 'denied');
      await mkdir(denied, { recursive: true });
      await createFile('deep/denied/x.txt', 'x');
      await chmod(denied, 0o000);
      try {
        const tree = await scanner.scan(tempDir);
        expect(getScanIssues(tree).unscannedPaths).toEqual(['deep/denied']);
      } finally {
        await chmod(denied, 0o755).catch(() => undefined);
      }
    });

    it('reports a clean scan with no issues, and plain Maps as issue-free', async () => {
      await createFile('a.txt', 'a');
      const tree = await scanner.scan(tempDir);
      expect(getScanIssues(tree)).toEqual({ scanErrors: [], unscannedPaths: [] });
      expect(getScanIssues(new Map())).toEqual({ scanErrors: [], unscannedPaths: [] });
    });
  });

  // CORE-22: the executor stages every write as `<file>.svtmp-<runId>`. A crash
  // leaves those behind; if the scanner lists them they get synced to the other
  // side (SyncTwo) or reported as orphans and deleted, i.e. engine debris turns
  // into user data.
  describe('CORE-22 — executor temp files are invisible to the scanner', () => {
    it('skips *.svtmp-<runId> files', async () => {
      await createFile('a.txt', 'a');
      await createFile('sub/a.txt.svtmp-3f2c9a1e-0000-4000-8000-000000000000', 'partial');
      const tree = await scanner.scan(tempDir);
      expect([...tree.keys()]).toEqual(['a.txt']);
    });

    // Review 2026-11-12 #115: a folder check whose probe file could not be
    // removed (create-only share, AV lock) leaves it in the user's folder.
    // With dot files included it must still not be synced.
    it('skips a leftover folder-check probe file, even with dot files included', async () => {
      await createFile('.hidden', 'h');
      await createFile('sub/.syncvault-access-probe-3f2c9a1e-0000-4000-8000-000000000000', '');
      const tree = await scanner.scan(tempDir, { includeHidden: true });
      expect([...tree.keys()]).toEqual(['.hidden']);
    });
  });

  // Review 2026-11-12 #47: Stop during the scan phase was not looked at
  // until both trees had been walked (and, with integrity checking, every
  // file hashed). An aborted scan REJECTS — it never returns the part of the
  // tree it had seen: a partial tree handed to the diff plans orphan
  // deletions for everything it did not get to.
  describe('AbortSignal (#47)', () => {
    const realFs = async (): Promise<typeof import('node:fs/promises')> =>
      import('node:fs/promises');

    it('rejects without touching the filesystem when already aborted', async () => {
      await createFile('a.txt', 'a');
      const calls: string[] = [];
      const fs = await realFs();
      const s = new FileScanner(undefined, {
        readdir: (dir) => (calls.push(`readdir ${dir}`), fs.readdir(dir, { withFileTypes: true })),
        stat: (p) => (calls.push(`stat ${p}`), fs.stat(p)),
      });
      const controller = new AbortController();
      controller.abort();

      await expect(s.scan(tempDir, { signal: controller.signal })).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(calls).toEqual([]);
    });

    it('stops walking once aborted and reports the abort, not a scan error', async () => {
      await createFile('one/a.txt', 'a');
      await createFile('one/deep/b.txt', 'b');
      await createFile('two/c.txt', 'c');
      const fs = await realFs();
      const controller = new AbortController();
      const afterAbort: string[] = [];
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const note = (call: string): void => {
        if (controller.signal.aborted) afterAbort.push(call);
      };
      const s = new FileScanner(undefined, {
        readdir: async (dir) => {
          note(`readdir ${dir}`);
          const entries = await fs.readdir(dir, { withFileTypes: true });
          // Hold the ROOT listing until the test has aborted.
          if (dir === tempDir) await gate;
          return entries;
        },
        stat: (p) => (note(`stat ${p}`), fs.stat(p)),
      });
      const errors: ScanError[] = [];

      const scanning = s.scan(tempDir, {
        signal: controller.signal,
        onError: (e) => errors.push(e),
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      controller.abort();
      release();

      await expect(scanning).rejects.toMatchObject({ name: 'AbortError' });
      expect(afterAbort).toEqual([]);
      expect(errors).toEqual([]);
    });

    it('an fs error that coincides with the abort is the abort, not an unscanned folder', async () => {
      await createFile('sub/a.txt', 'a');
      const fs = await realFs();
      const controller = new AbortController();
      const s = new FileScanner(undefined, {
        readdir: (dir) => {
          if (dir.endsWith('sub')) {
            controller.abort();
            return Promise.reject(new Error('EIO: the drive went away'));
          }
          return fs.readdir(dir, { withFileTypes: true });
        },
      });
      const errors: ScanError[] = [];

      await expect(
        s.scan(tempDir, { signal: controller.signal, onError: (e) => errors.push(e) }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(errors).toEqual([]);
    });

    it('does not hash, and records no hash error, once aborted', async () => {
      await createFile('a.bin', 'a'.repeat(1000));
      await createFile('b.bin', 'b'.repeat(1000));
      const fs = await realFs();
      const controller = new AbortController();
      const s = new FileScanner(undefined, {
        stat: async (p) => {
          const st = await fs.stat(p);
          if (p.endsWith('.bin')) controller.abort();
          return st;
        },
      });
      const errors: ScanError[] = [];

      await expect(
        s.scan(tempDir, {
          signal: controller.signal,
          computeHash: true,
          onError: (e) => errors.push(e),
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(errors).toEqual([]);
    });

    it('a scan that is not aborted is unchanged by the signal', async () => {
      await createFile('a.txt', 'a');
      const tree = await scanner.scan(tempDir, {
        signal: new AbortController().signal,
        computeHash: true,
      });
      expect([...tree.keys()]).toEqual(['a.txt']);
      expect(tree.get('a.txt')?.hash).toBe(createHash('sha256').update('a').digest('hex'));
    });
  });
});
