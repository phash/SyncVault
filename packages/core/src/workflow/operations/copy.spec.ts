// ---------------------------------------------------------------------------
// SyncVault — copyFiles tests (FUNC-M-10 overwrite policy + mtime preservation)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsp from 'node:fs/promises';
import { mkdtemp, rm, writeFile, readFile, stat, utimes, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { copyFiles, copyFileTo, relativeToDeepestRoot } from './copy.js';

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

// CORE-7: multi-root relative paths, idempotent reruns, copy-onto-self.
describe('copyFiles — tree preservation and reruns (CORE-7)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syncvault-copy-core7-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('keeps each file relative to the deepest root that contains it', () => {
    const root = join(dir, 'data');
    const sub = join(root, 'sub');
    expect(relativeToDeepestRoot(join(sub, 'x', 'f.txt'), [root, sub])).toBe(join('x', 'f.txt'));
    expect(relativeToDeepestRoot(join(root, 'g.txt'), [root, sub])).toBe('g.txt');
    // Outside every root: basename, never a `..` path.
    expect(relativeToDeepestRoot(join(dir, 'elsewhere', 'h.txt'), [root])).toBe('h.txt');
  });

  it('skips a destination that already holds the same file when skipIdentical is set', async () => {
    const src = join(dir, 'src');
    await mkdir(join(src, 'a'), { recursive: true });
    await writeFile(join(src, 'a', 'f.txt'), 'same');
    const dest = join(dir, 'dest');
    await copyFiles([join(src, 'a', 'f.txt')], dest, [src]);
    // Second run: no EEXIST.
    const again = await copyFiles([join(src, 'a', 'f.txt')], dest, [src], { skipIdentical: true });
    expect(again).toEqual([join(dest, 'a', 'f.txt')]);
    expect(await readFile(join(dest, 'a', 'f.txt'), 'utf8')).toBe('same');
  });

  it('still refuses a DIFFERENT destination file with skipIdentical set', async () => {
    const src = join(dir, 'src');
    await mkdir(src, { recursive: true });
    await writeFile(join(src, 'f.txt'), 'new');
    const dest = join(dir, 'dest');
    await mkdir(dest, { recursive: true });
    await writeFile(join(dest, 'f.txt'), 'somebody else');
    await expect(
      copyFiles([join(src, 'f.txt')], dest, [src], { skipIdentical: true }),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(join(dest, 'f.txt'), 'utf8')).toBe('somebody else');
  });

  it('treats a copy onto itself as done and leaves the file intact', async () => {
    const d = join(dir, 'd');
    await mkdir(d, { recursive: true });
    await writeFile(join(d, 'f.txt'), 'keep me');
    await copyFiles([join(d, 'f.txt')], d, [d]);
    expect(await readFile(join(d, 'f.txt'), 'utf8')).toBe('keep me');
  });

  it('stops at a file boundary once the signal aborts (CORE-9)', async () => {
    const src = join(dir, 'src');
    await mkdir(src, { recursive: true });
    await writeFile(join(src, 'f.txt'), 'x');
    const controller = new AbortController();
    controller.abort();
    await expect(
      copyFiles([join(src, 'f.txt')], join(dir, 'dest'), [src], { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_ABORTED' });
  });
});

describe('copyFiles — write-target confinement (CORE-7 security follow-up)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syncvault-copy-confine-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('refuses a source outside a string sourceRoot instead of writing to ../', async () => {
    const root = join(dir, 'root');
    await mkdir(root, { recursive: true });
    const stray = join(dir, 'stray.txt');
    await writeFile(stray, 'x');
    const dest = join(dir, 'deep', 'dest');
    await expect(copyFiles([stray], dest, root)).rejects.toMatchObject({
      code: 'COPY_TARGET_OUTSIDE_DEST',
    });
    await expect(stat(join(dir, 'deep', 'stray.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('routes refusals to onFileError and keeps copying the rest', async () => {
    const root = join(dir, 'root');
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'ok.txt'), 'ok');
    const stray = join(dir, 'stray.txt');
    await writeFile(stray, 'x');
    const errors: string[] = [];
    const dest = join(dir, 'dest');
    const out = await copyFiles([stray, join(root, 'ok.txt')], dest, root, {
      onFileError: (file) => errors.push(file),
    });
    expect(errors).toEqual([stray]);
    expect(out).toEqual([join(dest, 'ok.txt')]);
  });

  it('passes every write target through resolveTarget, pinned to destDir', async () => {
    const root = join(dir, 'root');
    await mkdir(join(root, 'a'), { recursive: true });
    await writeFile(join(root, 'a', 'f.txt'), 'x');
    const seen: Array<[string, string]> = [];
    const dest = join(dir, 'dest');
    await copyFiles([join(root, 'a', 'f.txt')], dest, [root], {
      resolveTarget: (t, r) => {
        seen.push([t, r]);
        return t;
      },
    });
    // Twice: once to decide, once AFTER the parent folders were created to
    // prove nothing was swapped for a junction in between.
    expect(seen).toEqual([
      [join(dest, 'a', 'f.txt'), dest],
      [join(dest, 'a', 'f.txt'), dest],
    ]);
  });

  it('refuses the write when the target resolves differently after mkdir', async () => {
    const root = join(dir, 'root');
    await mkdir(join(root, 'a'), { recursive: true });
    await writeFile(join(root, 'a', 'f.txt'), 'x');
    const dest = join(dir, 'dest');
    let calls = 0;
    await expect(
      copyFiles([join(root, 'a', 'f.txt')], dest, [root], {
        // The second answer models a junction planted between the check and
        // the write: the policy now resolves the same target elsewhere.
        resolveTarget: (t) => (++calls === 1 ? t : join(dir, 'elsewhere', 'f.txt')),
      }),
    ).rejects.toMatchObject({ code: 'PATH_CHANGED_DURING_PREPARE' });
    await expect(stat(join(dest, 'a', 'f.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  const itLinks = process.platform !== 'win32' ? it : it.skip;
  itLinks('refuses to create the file through a symlinked folder inside destDir', async () => {
    const { symlinkSync } = await import('node:fs');
    const root = join(dir, 'root');
    await mkdir(join(root, 'a'), { recursive: true });
    await writeFile(join(root, 'a', 'f.txt'), 'x');
    const outside = join(dir, 'outside');
    await mkdir(outside);
    const dest = join(dir, 'dest');
    await mkdir(dest);
    symlinkSync(outside, join(dest, 'a'), 'dir');
    await expect(copyFiles([join(root, 'a', 'f.txt')], dest, [root])).rejects.toMatchObject({
      code: 'COPY_TARGET_OUTSIDE_DEST',
    });
    await expect(stat(join(outside, 'f.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('copyFileTo transfer reporting', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syncvault-copy-report-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('copyFileTo reports the copied size without an extra stat', async () => {
    const src = join(dir, 'a.bin');
    await writeFile(src, Buffer.alloc(1234, 1));
    const statSpy = vi.spyOn(fsp, 'stat');
    const sizes: number[] = [];
    const started: string[] = [];

    await copyFileTo(src, join(dir, 'out', 'a.bin'), {
      onFileStart: (s) => started.push(s),
      onFileCopied: (_s, size) => sizes.push(size),
    });

    expect(sizes).toEqual([1234]);
    expect(started).toEqual([src]);
    expect(statSpy).toHaveBeenCalledTimes(1);
  });

  it('reports the size on the overwrite path too', async () => {
    const src = join(dir, 'a.bin');
    const dest = join(dir, 'b.bin');
    await writeFile(src, Buffer.alloc(77, 1));
    await writeFile(dest, 'old');
    const sizes: number[] = [];

    await copyFileTo(src, dest, { overwrite: true, onFileCopied: (_s, size) => sizes.push(size) });

    expect(sizes).toEqual([77]);
    expect((await stat(dest)).size).toBe(77);
  });

  it('overwrites a file whose name is 230 characters long (review 2026-11-12 #198)', async () => {
    const src = join(dir, 'a.bin');
    await mkdir(join(dir, 'out'));
    const dest = join(dir, 'out', `${'n'.repeat(230)}.txt`);
    await writeFile(src, 'new content');
    await writeFile(dest, 'old');

    await copyFileTo(src, dest, { overwrite: true });

    expect(await readFile(dest, 'utf-8')).toBe('new content');
    expect((await fsp.readdir(join(dir, 'out'))).filter((n) => n.includes('.svtmp-'))).toEqual([]);
  });

  it('still reports the real size when preserving the mtime fails', async () => {
    const src = join(dir, 'a.bin');
    const dest = join(dir, 'b.bin');
    await writeFile(src, Buffer.alloc(321, 1));
    vi.spyOn(fsp, 'utimes').mockRejectedValue(new Error('EPERM'));
    const sizes: number[] = [];

    await copyFileTo(src, dest, { onFileCopied: (_s, size) => sizes.push(size) });

    expect(sizes).toEqual([321]);
    expect((await stat(dest)).size).toBe(321);
  });

  it('skipIdentical reports no bytes', async () => {
    const src = join(dir, 'a.bin');
    const dest = join(dir, 'b.bin');
    await writeFile(src, Buffer.alloc(50, 1));
    await copyFileTo(src, dest);
    const sizes: number[] = [];

    await copyFileTo(src, dest, {
      skipIdentical: true,
      onFileCopied: (_s, size) => sizes.push(size),
    });

    expect(sizes).toEqual([]);
  });

  it('a copy onto itself reports no bytes', async () => {
    const src = join(dir, 'a.bin');
    await writeFile(src, Buffer.alloc(50, 1));
    const sizes: number[] = [];

    await copyFileTo(src, src, { onFileCopied: (_s, size) => sizes.push(size) });

    expect(sizes).toEqual([]);
  });
});

// Review 2026-11-12 #69: the workflow copy / move / destination steps can
// bring a file that was EDITED in the source up to date, without ever
// replacing a destination file that is newer than the source.
describe('copyFileTo — conflict settings (review 2026-11-12 #69)', () => {
  let dir: string;
  let src: string;
  let dest: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syncvault-copy-conflict-'));
    src = join(dir, 'src.txt');
    dest = join(dir, 'out', 'dest.txt');
    await mkdir(join(dir, 'out'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function setMtime(p: string, ms: number): Promise<void> {
    await utimes(p, new Date(ms), new Date(ms));
  }

  it('overwriteIfNewer replaces an older destination file', async () => {
    await writeFile(dest, 'old');
    await setMtime(dest, Date.now() - 60_000);
    await writeFile(src, 'new and longer');

    await copyFileTo(src, dest, { overwriteIfNewer: true, skipIdentical: true });

    expect(await readFile(dest, 'utf8')).toBe('new and longer');
  });

  it('overwriteIfNewer refuses (EEXIST) a destination newer than the source', async () => {
    await writeFile(src, 'source');
    await setMtime(src, Date.now() - 60_000);
    await writeFile(dest, 'edited at the destination');

    await expect(
      copyFileTo(src, dest, { overwriteIfNewer: true, skipIdentical: true }),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(dest, 'utf8')).toBe('edited at the destination');
  });

  it('overwrite with skipIdentical does not copy an identical file again', async () => {
    await writeFile(src, 'same');
    await copyFileTo(src, dest);
    const copied = vi.fn();

    await copyFileTo(src, dest, { overwrite: true, skipIdentical: true, onFileCopied: copied });

    expect(copied).not.toHaveBeenCalled();
  });

  // Review of #69: the destructive branch replaced files with no trace.
  it('reports a destination file it replaced, and only then', async () => {
    await writeFile(dest, 'old');
    await setMtime(dest, Date.now() - 60_000);
    await writeFile(src, 'new and longer');
    const replaced = vi.fn();

    await copyFileTo(src, dest, { overwriteIfNewer: true, onFileReplaced: replaced });
    expect(replaced).toHaveBeenCalledWith(src, dest);

    const fresh = `${dest}-fresh`;
    await copyFileTo(src, fresh, { overwrite: true, onFileReplaced: replaced });
    expect(replaced).toHaveBeenCalledTimes(1);
    await copyFileTo(src, fresh, { overwrite: true, onFileReplaced: replaced });
    expect(replaced).toHaveBeenCalledTimes(2);
  });

  it('skipExisting keeps any existing destination file and reports it', async () => {
    await writeFile(dest, 'old');
    await setMtime(dest, Date.now() - 60_000);
    await writeFile(src, 'new');
    const kept = vi.fn();

    await copyFileTo(src, dest, { skipExisting: true, onFileKept: kept });

    expect(await readFile(dest, 'utf8')).toBe('old');
    expect(kept).toHaveBeenCalledWith(src, dest);
  });
});

// Review 2026-11-12 #46: an overwrite asks for the previous version to be
// put into the undo trash right before the rename, and puts it back when the
// rename fails.
describe('copyFileTo — backupBeforeReplace (#46)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syncvault-copy-undo-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  async function pair(): Promise<{ src: string; dest: string; trash: string }> {
    const src = join(dir, 'src.txt');
    const dest = join(dir, 'dest.txt');
    const trash = join(dir, 'trash.txt');
    await writeFile(dest, 'old');
    await utimes(dest, 1_700_000_000, 1_700_000_000);
    await writeFile(src, 'new!');
    await utimes(src, 1_700_100_000, 1_700_100_000);
    return { src, dest, trash };
  }

  it('hands the existing file over before it is replaced, then writes the new one', async () => {
    const { src, dest, trash } = await pair();
    const seen: string[] = [];
    await copyFileTo(src, dest, {
      overwriteIfNewer: true,
      backupBeforeReplace: async (d) => {
        seen.push(await readFile(d, 'utf8'));
        await fsp.rename(d, trash);
        return async () => fsp.rename(trash, d);
      },
    });
    expect(seen).toEqual(['old']);
    expect(await readFile(trash, 'utf8')).toBe('old');
    expect(await readFile(dest, 'utf8')).toBe('new!');
  });

  it('is not asked for a new file', async () => {
    const src = join(dir, 'src.txt');
    await writeFile(src, 'x');
    const hook = vi.fn();
    await copyFileTo(src, join(dir, 'fresh.txt'), { overwrite: true, backupBeforeReplace: hook });
    expect(hook).not.toHaveBeenCalled();
  });

  it('a hook that throws fails the file, leaves the old bytes and no temp', async () => {
    const { src, dest } = await pair();
    await expect(
      copyFileTo(src, dest, {
        overwriteIfNewer: true,
        backupBeforeReplace: async () => {
          throw new Error('trash full');
        },
      }),
    ).rejects.toThrow('trash full');
    expect(await readFile(dest, 'utf8')).toBe('old');
    expect((await fsp.readdir(dir)).sort()).toEqual(['dest.txt', 'src.txt']);
  });

  it('puts the previous version back when the rename fails', async () => {
    const { src, dest, trash } = await pair();
    const realRename = fsp.rename;
    let calls = 0;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      calls += 1;
      // 1st: the hook's move into the trash; 2nd: the replace — refused.
      if (calls === 2) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      return realRename(from, to);
    });
    const restored = vi.fn();
    await expect(
      copyFileTo(src, dest, {
        overwriteIfNewer: true,
        backupBeforeReplace: async (d) => {
          await fsp.rename(d, trash);
          return async () => {
            await realRename(trash, d);
            restored();
          };
        },
      }),
    ).rejects.toThrow('EBUSY');
    expect(restored).toHaveBeenCalledOnce();
    expect(await readFile(dest, 'utf8')).toBe('old');
  });
});
