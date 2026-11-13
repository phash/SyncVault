// ---------------------------------------------------------------------------
// copyFileTo / copyFiles — review 2026-11-12 #36, #104, #105, #106
// ---------------------------------------------------------------------------
// Every test checks the destination ON DISK, not only the return value.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsp, {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { copyFiles, copyFileTo } from './copy.js';
import { isExecutorTempName } from '../../sync-engine/temp-files.js';

let dir: string;
let srcRoot: string;
let destDir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sv-copy-review-'));
  srcRoot = join(dir, 'src');
  destDir = join(dir, 'dest');
  await mkdir(srcRoot, { recursive: true });
  await mkdir(destDir, { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const name of await readdir(destDir).catch(() => [])) {
    await chmod(join(destDir, name), 0o644).catch(() => undefined);
  }
  await rm(dir, { recursive: true, force: true });
});

async function setMtime(p: string, ms: number): Promise<void> {
  await utimes(p, new Date(ms), new Date(ms));
}

/** The executor's default conflict options for a step without a setting. */
const DEFAULTS = { overwriteIfNewer: true, skipIdentical: true } as const;

function tempLeftovers(names: string[]): string[] {
  return names.filter((n) => isExecutorTempName(n));
}

// ── #36: a file left alone is still progress ─────────────────────────────

describe('onFileSkipped (review 2026-11-12 #36)', () => {
  it('fires once per identical file and never claims bytes for it', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'same');
    await copyFiles([f], destDir, srcRoot);
    const skipped = vi.fn();
    const copied = vi.fn();

    await copyFiles([f], destDir, srcRoot, {
      ...DEFAULTS,
      onFileSkipped: skipped,
      onFileCopied: copied,
    });

    expect(skipped).toHaveBeenCalledTimes(1);
    expect(skipped).toHaveBeenCalledWith(f);
    expect(copied).not.toHaveBeenCalled();
  });

  it('fires for a file skipExisting keeps', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'new');
    await writeFile(join(destDir, 'a.txt'), 'other');
    const skipped = vi.fn();

    await copyFiles([f], destDir, srcRoot, { skipExisting: true, onFileSkipped: skipped });

    expect(skipped).toHaveBeenCalledWith(f);
    expect(await readFile(join(destDir, 'a.txt'), 'utf8')).toBe('other');
  });
});

// ── #104: one hour apart is the DST shift on FAT32, not a different file ──

describe('identical files whose mtimes disagree (review 2026-11-12 #104)', () => {
  it('a destination exactly one hour newer with the same bytes is identical (autumn)', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'same bytes');
    await copyFiles([f], destDir, srcRoot, DEFAULTS);
    const t = (await stat(f)).mtimeMs;
    await setMtime(join(destDir, 'a.txt'), t + 3_600_000);
    const replaced = vi.fn();
    const copied = vi.fn();

    await copyFiles([f], destDir, srcRoot, {
      ...DEFAULTS,
      onFileReplaced: replaced,
      onFileCopied: copied,
    });

    expect(replaced).not.toHaveBeenCalled();
    expect(copied).not.toHaveBeenCalled();
    expect(await readFile(join(destDir, 'a.txt'), 'utf8')).toBe('same bytes');
  });

  it('a destination one hour older with the same bytes is not rewritten (spring)', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'same bytes');
    await copyFiles([f], destDir, srcRoot, DEFAULTS);
    const t = (await stat(f)).mtimeMs;
    await setMtime(join(destDir, 'a.txt'), t - 3_600_000);
    const replaced = vi.fn();
    const copied = vi.fn();

    await copyFiles([f], destDir, srcRoot, {
      ...DEFAULTS,
      onFileReplaced: replaced,
      onFileCopied: copied,
    });

    expect(replaced).not.toHaveBeenCalled();
    expect(copied).not.toHaveBeenCalled();
  });

  it('a destination with the copy time (utimes failed) and the same bytes is identical', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'same bytes');
    await setMtime(f, Date.now() - 86_400_000);
    await writeFile(join(destDir, 'a.txt'), 'same bytes');
    await setMtime(join(destDir, 'a.txt'), Date.now() + 600_000);

    await expect(copyFiles([f], destDir, srcRoot, DEFAULTS)).resolves.toHaveLength(1);
    expect(await readFile(join(destDir, 'a.txt'), 'utf8')).toBe('same bytes');
  });

  it('a destination one hour newer with DIFFERENT bytes still fails loudly', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'source ver');
    const d = join(destDir, 'a.txt');
    await writeFile(d, 'dest versn');
    const t = (await stat(f)).mtimeMs;
    await setMtime(d, t + 3_600_000);

    await expect(copyFiles([f], destDir, srcRoot, DEFAULTS)).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(await readFile(d, 'utf8')).toBe('dest versn');
  });
});

// ── #105: a new file reaches its name only complete ──────────────────────

describe('a new file is staged before it takes its name (review 2026-11-12 #105)', () => {
  it('an abandoned new-file copy never occupies the final name', async () => {
    const f = join(srcRoot, 'clip.bin');
    await writeFile(f, Buffer.alloc(4096, 7));
    const dest = join(destDir, 'clip.bin');
    vi.spyOn(fsp, 'copyFile').mockImplementationOnce(async (from, to) => {
      const data = await readFile(from);
      await writeFile(to, data.subarray(0, 2048));
      // The process dies here: the promise never settles.
      await new Promise<never>(() => undefined);
    });

    void copyFileTo(f, dest, DEFAULTS);
    await new Promise((r) => setTimeout(r, 50));

    const names = await readdir(destDir);
    expect(names).not.toContain('clip.bin');
    expect(tempLeftovers(names)).toHaveLength(1);
  });

  it('the next run after an abandoned copy lands the full file', async () => {
    const f = join(srcRoot, 'clip.bin');
    await writeFile(f, Buffer.alloc(4096, 7));
    const dest = join(destDir, 'clip.bin');
    vi.spyOn(fsp, 'copyFile').mockImplementationOnce(async (from, to) => {
      const data = await readFile(from);
      await writeFile(to, data.subarray(0, 2048));
      await new Promise<never>(() => undefined);
    });
    void copyFileTo(f, dest, DEFAULTS);
    await new Promise((r) => setTimeout(r, 50));
    vi.restoreAllMocks();

    await copyFiles([f], destDir, srcRoot, DEFAULTS);

    expect((await readFile(dest)).equals(await readFile(f))).toBe(true);
    expect(Math.abs((await stat(dest)).mtimeMs - (await stat(f)).mtimeMs)).toBeLessThan(2);
  });

  it('still refuses (EEXIST) a name that is taken, leaves it alone and no temp behind', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'new');
    await writeFile(join(destDir, 'a.txt'), 'PRECIOUS');

    await expect(copyFileTo(f, join(destDir, 'a.txt'))).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(join(destDir, 'a.txt'), 'utf8')).toBe('PRECIOUS');
    expect(tempLeftovers(await readdir(destDir))).toEqual([]);
  });

  it('lands the file on a volume without hard links, and never clobbers there', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'content');
    vi.spyOn(fsp, 'link').mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }));

    await copyFileTo(f, join(destDir, 'a.txt'));
    expect(await readFile(join(destDir, 'a.txt'), 'utf8')).toBe('content');

    await writeFile(join(destDir, 'b.txt'), 'PRECIOUS');
    await expect(copyFileTo(f, join(destDir, 'b.txt'))).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(join(destDir, 'b.txt'), 'utf8')).toBe('PRECIOUS');
    expect(tempLeftovers(await readdir(destDir))).toEqual([]);
  });

  it('flushes the staged copy before it takes the name', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'content');
    const opened: string[] = [];
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (p: unknown, flags?: unknown) => {
      if (typeof p === 'string' && flags === 'r+') opened.push(p);
      return realOpen(p as string, flags as string);
    });

    await copyFileTo(f, join(destDir, 'a.txt'));

    expect(opened.some((p) => isExecutorTempName(p.split(/[\\/]/).pop() ?? ''))).toBe(true);
  });

  it('copies a read-only source file (the flush needs write access to the temp)', async () => {
    const f = join(srcRoot, 'ro.txt');
    await writeFile(f, 'read only');
    await chmod(f, 0o444);
    try {
      await copyFileTo(f, join(destDir, 'ro.txt'));
      expect(await readFile(join(destDir, 'ro.txt'), 'utf8')).toBe('read only');
      expect(tempLeftovers(await readdir(destDir))).toEqual([]);
    } finally {
      await chmod(f, 0o644);
    }
  });
});

// ── #106: replacing a read-only destination file ─────────────────────────

describe('overwrite onto a read-only destination (review 2026-11-12 #106)', () => {
  /** Windows refuses to rename onto a read-only file; mimic that rule. */
  function renameLikeWindows(): void {
    const realRename = fsp.rename.bind(fsp);
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      const st = await lstat(to as string).catch(() => null);
      if (st !== null && st.isFile() && (st.mode & 0o200) === 0) {
        throw Object.assign(new Error(`EPERM: operation not permitted, rename`), {
          code: 'EPERM',
        });
      }
      return realRename(from, to);
    });
  }

  for (const mode of ['overwrite', 'overwriteIfNewer'] as const) {
    it(`replaces it with ${mode}`, async () => {
      const f = join(srcRoot, 'a.txt');
      const d = join(destDir, 'a.txt');
      await writeFile(d, 'old');
      await setMtime(d, Date.now() - 60_000);
      await chmod(d, 0o444);
      await writeFile(f, 'new and longer');
      renameLikeWindows();

      await copyFileTo(f, d, { [mode]: true, skipIdentical: true });

      expect(await readFile(d, 'utf8')).toBe('new and longer');
      expect(tempLeftovers(await readdir(destDir))).toEqual([]);
    });
  }

  it('never follows a link at the destination to change the mode of its target', async () => {
    const outside = join(dir, 'outside.txt');
    await writeFile(outside, 'outside');
    await chmod(outside, 0o444);
    const d = join(destDir, 'a.txt');
    await symlink(outside, d);
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'new');

    await copyFileTo(f, d, { overwrite: true });

    expect((await stat(outside)).mode & 0o777).toBe(0o444);
    expect(await readFile(outside, 'utf8')).toBe('outside');
    await chmod(outside, 0o644);
  });

  it('puts the read-only flag back when the replace still fails', async () => {
    const f = join(srcRoot, 'a.txt');
    const d = join(destDir, 'a.txt');
    await writeFile(d, 'old');
    await setMtime(d, Date.now() - 60_000);
    await chmod(d, 0o444);
    await writeFile(f, 'new');
    vi.spyOn(fsp, 'rename').mockRejectedValue(
      Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }),
    );

    await expect(copyFileTo(f, d, { overwrite: true })).rejects.toMatchObject({ code: 'EBUSY' });
    expect((await stat(d)).mode & 0o200).toBe(0);
    expect(await readFile(d, 'utf8')).toBe('old');
  });
});

// ── #4: two inputs of one run never share a target silently ──────────────

describe('claimTarget (review 2026-11-12 #4)', () => {
  it('is asked for every write target with the canonical target, before the write', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'a');
    const claims: Array<[string, string]> = [];

    await copyFiles([f], destDir, srcRoot, {
      claimTarget: (src, target) => {
        claims.push([src, target]);
        expect(existsSyncSafe(target)).toBe(false);
      },
    });

    expect(claims).toEqual([[f, join(destDir, 'a.txt')]]);
  });

  it('a refused claim is a per-file error and leaves the first file in place', async () => {
    const a = join(dir, 'A');
    const b = join(dir, 'B');
    await mkdir(a);
    await mkdir(b);
    await writeFile(join(a, 'x.txt'), 'from A');
    await writeFile(join(b, 'x.txt'), 'from B, newer');
    await setMtime(join(b, 'x.txt'), Date.now() + 60_000);
    const owner = new Map<string, string>();
    const errors: Array<[string, unknown]> = [];

    for (const policy of [
      { overwriteIfNewer: true },
      { overwrite: true },
      { skipExisting: true },
    ] as const) {
      owner.clear();
      errors.length = 0;
      await rm(destDir, { recursive: true, force: true });
      await copyFiles([join(a, 'x.txt'), join(b, 'x.txt')], destDir, [a, b], {
        ...policy,
        skipIdentical: true,
        claimTarget: (src, target) => {
          const prev = owner.get(target);
          if (prev !== undefined && prev !== src) throw new Error(`collision ${prev} ${src}`);
          owner.set(target, src);
        },
        onFileError: (file, err) => errors.push([file, err]),
      });
      expect(errors.map(([file]) => file)).toEqual([join(b, 'x.txt')]);
      expect(await readFile(join(destDir, 'x.txt'), 'utf8')).toBe('from A');
    }
  });

  it('is not asked for a copy onto itself', async () => {
    const f = join(destDir, 'a.txt');
    await writeFile(f, 'a');
    const claim = vi.fn();

    await copyFiles([f], destDir, destDir, { claimTarget: claim });

    expect(claim).not.toHaveBeenCalled();
  });
});

function existsSyncSafe(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}
