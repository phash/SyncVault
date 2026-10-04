// ---------------------------------------------------------------------------
// ENG-8: a failed workflow copy must not leave a partial file at the
// destination name. With COPYFILE_EXCL the leftover made every later run fail
// with EEXIST — forever, for a file that was never completely copied.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsp, { mkdtemp, rm, writeFile, readFile, readdir, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { copyFiles, copyFileTo } from './copy.js';

let dir: string;
let srcRoot: string;
let destDir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sv-copy-partial-'));
  srcRoot = join(dir, 'src');
  destDir = join(dir, 'dest');
  await mkdir(srcRoot, { recursive: true });
  await mkdir(destDir, { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/** copyFile that writes half the bytes to its target, then fails like a full disk. */
function failHalfway(): void {
  vi.spyOn(fsp, 'copyFile').mockImplementationOnce(async (from, to) => {
    const data = await readFile(from);
    await writeFile(to, data.subarray(0, Math.floor(data.length / 2)));
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  });
}

describe('ENG-8 — no partial file survives a failed copy', () => {
  it('removes the partial file it created, so the retry succeeds', async () => {
    const f = join(srcRoot, 'big.bin');
    await writeFile(f, 'x'.repeat(4096));
    failHalfway();

    await expect(copyFiles([f], destDir, srcRoot)).rejects.toThrow(/ENOSPC/);
    expect(await readdir(destDir)).toEqual([]);

    // The next run is not blocked by EEXIST.
    const [out] = await copyFiles([f], destDir, srcRoot);
    expect(await readFile(out!, 'utf8')).toBe('x'.repeat(4096));
  });

  it('never removes a file that was already there (EEXIST is not ours)', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'new');
    await writeFile(join(destDir, 'a.txt'), 'PRECIOUS');

    await expect(copyFiles([f], destDir, srcRoot)).rejects.toThrow();
    expect(await readFile(join(destDir, 'a.txt'), 'utf8')).toBe('PRECIOUS');
  });

  it('never removes a file that was already there when the SOURCE is missing', async () => {
    await writeFile(join(destDir, 'a.txt'), 'PRECIOUS');

    await expect(
      copyFileTo(join(srcRoot, 'missing.txt'), join(destDir, 'a.txt')),
    ).rejects.toThrow();
    expect(await readFile(join(destDir, 'a.txt'), 'utf8')).toBe('PRECIOUS');
  });

  it('overwrite mode: a failed copy leaves the previous file intact and no temp behind', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'new content that fails halfway');
    await writeFile(join(destDir, 'a.txt'), 'previous version');
    failHalfway();

    await expect(copyFileTo(f, join(destDir, 'a.txt'), { overwrite: true })).rejects.toThrow(
      /ENOSPC/,
    );
    expect(await readFile(join(destDir, 'a.txt'), 'utf8')).toBe('previous version');
    expect(await readdir(destDir)).toEqual(['a.txt']);

    await copyFileTo(f, join(destDir, 'a.txt'), { overwrite: true });
    expect(await readFile(join(destDir, 'a.txt'), 'utf8')).toBe('new content that fails halfway');
    expect(existsSync(join(destDir, 'a.txt'))).toBe(true);
    expect(await readdir(destDir)).toEqual(['a.txt']);
  });
});
