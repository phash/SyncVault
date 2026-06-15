// ---------------------------------------------------------------------------
// SyncVault — copyFiles tests (FUNC-M-10 overwrite policy + mtime preservation)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, readFile, stat, utimes, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { copyFiles } from './copy.js';

describe('copyFiles', () => {
  let dir: string;
  let srcRoot: string;
  let destDir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syncvault-copy-test-'));
    srcRoot = join(dir, 'src');
    destDir = join(dir, 'dest');
    await mkdir(srcRoot, { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('copies a file and returns the destination path', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'content');

    const results = await copyFiles([f], destDir, srcRoot);

    expect(results).toHaveLength(1);
    expect(await readFile(results[0]!, 'utf8')).toBe('content');
  });

  // FUNC-M-10: must not silently overwrite an existing destination file.
  it('rejects when the destination already exists (no silent overwrite)', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'new content');
    // Pre-populate the destination with a DIFFERENT file at the same rel path.
    await mkdir(destDir, { recursive: true });
    await writeFile(join(destDir, 'a.txt'), 'PRECIOUS existing data');

    await expect(copyFiles([f], destDir, srcRoot)).rejects.toThrow();

    // The existing destination data must be intact (not clobbered).
    expect(await readFile(join(destDir, 'a.txt'), 'utf8')).toBe('PRECIOUS existing data');
  });

  // FUNC-M-10: preserve source mtime so a later diff doesn't see "newer".
  it('preserves the source modification time on the copy', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'content');
    // Set a known, old mtime on the source.
    const past = new Date('2020-01-01T00:00:00Z');
    await utimes(f, past, past);

    const results = await copyFiles([f], destDir, srcRoot);

    const destStat = await stat(results[0]!);
    const srcStat = await stat(f);
    // Within 1s tolerance (FS mtime granularity).
    expect(Math.abs(destStat.mtimeMs - srcStat.mtimeMs)).toBeLessThan(1000);
  });
});
