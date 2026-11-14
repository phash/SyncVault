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

// CORE-7: the executor passes root ARRAYS; neither the source root nor a file
// that maps back onto itself may ever be deleted.
describe('moveFiles — multi-root safety (CORE-7)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syncvault-move-core7-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('does not unlink a file that was moved onto itself', async () => {
    const { moveFiles } = await import('./move.js');
    const d = join(dir, 'd');
    await mkdir(d, { recursive: true });
    await writeFile(join(d, 'f.txt'), 'only copy');
    await moveFiles([join(d, 'f.txt')], d, [d]);
    expect(await readFile(join(d, 'f.txt'), 'utf8')).toBe('only copy');
  });

  it('keeps the tree and never removes the (now empty) source root given as an array', async () => {
    const { moveFiles } = await import('./move.js');
    const src = join(dir, 'src');
    await mkdir(join(src, 'a'), { recursive: true });
    await writeFile(join(src, 'a', 'f.txt'), 'x');
    const dest = join(dir, 'dest');
    await moveFiles([join(src, 'a', 'f.txt')], dest, [src]);
    expect(await readFile(join(dest, 'a', 'f.txt'), 'utf8')).toBe('x');
    await expect(access(src)).resolves.toBeUndefined();
  });
});

// Security review of the CORE-7 rerun idempotence: copy skips a destination
// whose size and mtime match the source. Size and mtime are metadata anyone
// with write access can forge — `move` must never delete the only real copy
// of a file because a different file LOOKS identical at the destination.
describe('moveFiles — never deletes a source the destination does not really hold', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syncvault-move-forge-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('keeps the source when a same-size, same-mtime destination has other bytes', async () => {
    const { moveFiles, MoveUnlinkError } = await import('./move.js');
    const { utimes } = await import('node:fs/promises');
    const src = join(dir, 'src');
    const dest = join(dir, 'dest');
    await mkdir(src, { recursive: true });
    await mkdir(dest, { recursive: true });
    const original = join(src, 'report.docx');
    const forged = join(dest, 'report.docx');
    await writeFile(original, 'the real report');
    await writeFile(forged, 'a forged report'); // same length on purpose
    const t = new Date('2026-01-01T00:00:00Z');
    await utimes(original, t, t);
    await utimes(forged, t, t);

    await expect(moveFiles([original], dest, src, { skipIdentical: true })).rejects.toBeInstanceOf(
      MoveUnlinkError,
    );
    expect(await readFile(original, 'utf8')).toBe('the real report');
  });
});

// Review 2026-11-12 #105: after the copy phase the step's bar is full, and
// every file is then read twice (SHA-256 of both sides) before its original
// is removed. Stop was ignored for that whole phase.
describe('moveFiles — cancel during the verify-and-remove phase (#105)', () => {
  let dir: string;
  let srcRoot: string;
  let destDir: string;
  let files: string[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syncvault-move-abort-'));
    srcRoot = join(dir, 'src');
    destDir = join(dir, 'dest');
    await mkdir(srcRoot, { recursive: true });
    files = ['a.txt', 'b.txt', 'c.txt'].map((name) => join(srcRoot, name));
    for (const f of files) await writeFile(f, `content of ${f}`);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  const present = async (p: string): Promise<boolean> =>
    access(p).then(
      () => true,
      () => false,
    );

  it('removes no original when cancelled right after the last copy', async () => {
    const { moveFiles } = await import('./move.js');
    const { WorkflowAbortedError } = await import('../../models/errors.js');
    const controller = new AbortController();
    let copied = 0;

    const moving = moveFiles(files, destDir, [srcRoot], {
      signal: controller.signal,
      onFileCopied: () => {
        copied++;
        if (copied === files.length) controller.abort();
      },
    });

    await expect(moving).rejects.toBeInstanceOf(WorkflowAbortedError);
    // Every file is at both places: nothing lost, nothing half-moved.
    for (const f of files) expect(await present(f)).toBe(true);
    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
      expect(await present(join(destDir, name))).toBe(true);
    }
  });

  it('stops at the next file when cancelled after the first original was removed', async () => {
    const { moveFiles } = await import('./move.js');
    const { WorkflowAbortedError } = await import('../../models/errors.js');
    const fsp = (await import('node:fs/promises')).default;
    const controller = new AbortController();
    const realUnlink = fsp.unlink.bind(fsp);
    vi.spyOn(fsp, 'unlink').mockImplementation(async (target) => {
      await realUnlink(target);
      // An ORIGINAL was removed (the copy phase unlinks its own staged temps).
      if (files.includes(String(target))) controller.abort();
    });

    const moving = moveFiles(files, destDir, [srcRoot], { signal: controller.signal });

    await expect(moving).rejects.toBeInstanceOf(WorkflowAbortedError);
    expect(await Promise.all(files.map(present))).toEqual([false, true, true]);
    expect(await readFile(join(destDir, 'a.txt'), 'utf8')).toBe(`content of ${files[0]}`);
  });
});

// Review follow-up of #2: the read side of a move was confined, but the
// unlink phase hashed and removed the RAW source path — a subfolder swapped
// for a link between the copy and the unlink made the (privileged) service
// delete an outside file with the same bytes.
describe.skipIf(process.platform === 'win32')('moveFiles unlink phase (#2)', () => {
  let dir: string;
  let srcRoot: string;
  let destDir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syncvault-move-unlink-'));
    srcRoot = join(dir, 'src');
    destDir = join(dir, 'dest');
    await mkdir(join(srcRoot, 'x'), { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('a source subfolder swapped for a link after the copy never removes the outside file', async () => {
    const { moveFiles, MoveUnlinkError } = await import('./move.js');
    const { resolveSafeReadPath } = await import('../../models/file-path-policy.js');
    const { symlinkSync, rmSync } = await import('node:fs');
    const outside = join(dir, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'sys.dll'), 'SAME BYTES');
    const f = join(srcRoot, 'x', 'sys.dll');
    await writeFile(f, 'SAME BYTES');

    const moving = moveFiles([f], destDir, [srcRoot], {
      resolveSource: (src, root) => resolveSafeReadPath(src, { root }),
      onFileCopied: () => {
        // The copy is done; before the unlink, x becomes a link to outside.
        rmSync(join(srcRoot, 'x'), { recursive: true, force: true });
        symlinkSync(outside, join(srcRoot, 'x'));
      },
    });

    await expect(moving).rejects.toBeInstanceOf(MoveUnlinkError);
    expect(await readFile(join(outside, 'sys.dll'), 'utf8')).toBe('SAME BYTES');
    expect(await readFile(join(destDir, 'x', 'sys.dll'), 'utf8')).toBe('SAME BYTES');
  });
});

// Review 2026-11-12 #165: the cleanup of emptied folders ran only for a
// single-string root, which the executor never passes — `2024/01..12` stayed
// behind as empty folders after every move.
describe('moveFiles — prunes emptied subfolders, never roots (#165)', () => {
  let dir: string;
  let src: string;
  let dest: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syncvault-move-prune-'));
    src = join(dir, 'src');
    dest = join(dir, 'dest');
    await mkdir(src, { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function present(p: string): Promise<boolean> {
    return access(p).then(
      () => true,
      () => false,
    );
  }

  it.each([
    ['an array', (s: string): string[] => [s]],
    ['a string', (s: string): string => s],
  ])('removes the folders a moved file left empty (root given as %s)', async (_n, rootOf) => {
    const { moveFiles } = await import('./move.js');
    await mkdir(join(src, 'a', 'b'), { recursive: true });
    await writeFile(join(src, 'a', 'b', 'x.txt'), 'x');
    await moveFiles([join(src, 'a', 'b', 'x.txt')], dest, rootOf(src));
    expect(await readFile(join(dest, 'a', 'b', 'x.txt'), 'utf8')).toBe('x');
    expect(await present(join(src, 'a'))).toBe(false);
    expect(await present(src)).toBe(true);
  });

  it('keeps a folder that still holds a file the move did not take', async () => {
    const { moveFiles } = await import('./move.js');
    await mkdir(join(src, 'a', 'keep'), { recursive: true });
    await writeFile(join(src, 'a', 'x.txt'), 'x');
    await writeFile(join(src, 'a', 'keep', 'y.txt'), 'y');
    await moveFiles([join(src, 'a', 'x.txt')], dest, [src]);
    expect(await present(join(src, 'a', 'keep', 'y.txt'))).toBe(true);
  });

  it('keeps a folder that was empty before the move', async () => {
    const { moveFiles } = await import('./move.js');
    await mkdir(join(src, 'empty'), { recursive: true });
    await mkdir(join(src, 'a'), { recursive: true });
    await writeFile(join(src, 'a', 'x.txt'), 'x');
    await moveFiles([join(src, 'a', 'x.txt')], dest, [src]);
    expect(await present(join(src, 'empty'))).toBe(true);
    expect(await present(join(src, 'a'))).toBe(false);
  });

  it('leaves the folders alone when the move was cancelled', async () => {
    const { moveFiles } = await import('./move.js');
    await mkdir(join(src, 'a'), { recursive: true });
    await writeFile(join(src, 'a', 'x.txt'), 'x');
    const controller = new AbortController();
    await expect(
      moveFiles([join(src, 'a', 'x.txt')], dest, [src], {
        signal: controller.signal,
        onFileCopied: () => controller.abort(),
      }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_ABORTED' });
    expect(await present(join(src, 'a'))).toBe(true);
  });
});
