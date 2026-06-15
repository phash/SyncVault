// ---------------------------------------------------------------------------
// SyncVault — moveFiles tests (FUNC-M-10 surface unlink errors, mtime, overwrite)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, writeFile, readFile, mkdir, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

describe('moveFiles', () => {
  let dir: string;
  let srcRoot: string;
  let destDir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syncvault-move-test-'));
    srcRoot = join(dir, 'src');
    destDir = join(dir, 'dest');
    await mkdir(srcRoot, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('copies then removes the source', async () => {
    const { moveFiles } = await import('./move.js');
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'content');

    const results = await moveFiles([f], destDir, srcRoot);

    expect(await readFile(results[0]!, 'utf8')).toBe('content');
    // Source should be gone.
    await expect(access(f)).rejects.toThrow();
  });

  // FUNC-M-10: a failed source unlink must be surfaced, not swallowed.
  // We make unlink fail portably by deleting the source out from under the
  // move AFTER the copy but engineering an EPERM is OS-specific, so instead we
  // force the failure by pointing the source at a path whose unlink fails: a
  // *directory* cannot be removed with fs.unlink (EPERM/EISDIR). To still let
  // the copy succeed first, we stub copyFiles via module mock.
  it('surfaces a source-unlink failure instead of swallowing it', async () => {
    // Mock ./copy.js so the copy phase succeeds without touching the FS, then
    // let the real fs.unlink fail because the "source" is a directory.
    vi.resetModules();
    vi.doMock('./copy.js', () => ({
      copyFiles: vi.fn().mockResolvedValue([join(destDir, 'a.txt')]),
    }));

    // The "source" is actually a non-empty directory → fs.unlink rejects.
    const srcAsDir = join(srcRoot, 'a.txt');
    await mkdir(srcAsDir, { recursive: true });
    await writeFile(join(srcAsDir, 'inner'), 'x'); // ensure non-empty

    const { moveFiles } = await import('./move.js');

    await expect(moveFiles([srcAsDir], destDir, srcRoot)).rejects.toThrow(
      /EPERM|EISDIR|ENOTEMPTY|remove|unlink|MOVE_UNLINK/i,
    );

    vi.doUnmock('./copy.js');
    vi.resetModules();
  });
});
