// ---------------------------------------------------------------------------
// SyncVault — copyFiles tests (FUNC-M-10 overwrite policy + mtime preservation)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, readFile, stat, utimes, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { copyFiles, relativeToDeepestRoot } from './copy.js';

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
