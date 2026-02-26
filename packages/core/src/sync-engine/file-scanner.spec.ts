import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { FileScanner } from './file-scanner.js';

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
    await expect(
      scanner.scan(join(tempDir, 'does-not-exist')),
    ).rejects.toThrow('Root path does not exist');
  });

  it('should throw an error when root path is a file, not a directory', async () => {
    await createFile('not-a-dir.txt', 'content');

    await expect(
      scanner.scan(join(tempDir, 'not-a-dir.txt')),
    ).rejects.toThrow('Root path is not a directory');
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
});
