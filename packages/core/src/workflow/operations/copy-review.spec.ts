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
import {
  constants as fsConstants,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { copyFiles, copyFileTo } from './copy.js';
import { isExecutorTempName } from '../../sync-engine/temp-files.js';
import { resolveSafeReadPath } from '../../models/file-path-policy.js';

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
  for (const e of await readdir(destDir, { withFileTypes: true }).catch(() => [])) {
    if (e.isFile()) await chmod(join(destDir, e.name), 0o644).catch(() => undefined);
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
      // The flush opens the temp for writing (numeric O_RDWR since the
      // handle-only follow-up; 'r+' before).
      const forWrite =
        flags === 'r+' || (typeof flags === 'number' && (flags & fsConstants.O_RDWR) !== 0);
      if (typeof p === 'string' && forWrite) opened.push(p);
      return realOpen(p as string, flags as number);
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

  // POSIX renames over a read-only file (only the folder's write bit
  // counts). There the flag is not touched: a file owned by another user
  // cannot be chmod'ed, and hard links of it would stay writable.
  it('does not touch the flag where the rename succeeds anyway', async () => {
    const f = join(srcRoot, 'a.txt');
    const d = join(destDir, 'a.txt');
    await writeFile(d, 'old');
    await setMtime(d, Date.now() - 60_000);
    await chmod(d, 0o444);
    await writeFile(f, 'new');
    const chmodSpy = vi.spyOn(fsp, 'chmod');

    await copyFileTo(f, d, { overwrite: true });

    expect(await readFile(d, 'utf8')).toBe('new');
    expect(chmodSpy.mock.calls.filter(([p]) => p === d)).toEqual([]);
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

// ── #6 / #106 follow-up (security review): modes change through a handle ──

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

describe.skipIf(isRoot || process.platform === 'win32')(
  'mode changes never follow a link planted at the name (security follow-up)',
  () => {
    let outside: string;
    beforeEach(async () => {
      outside = join(dir, 'outside.txt');
      await writeFile(outside, 'not yours');
      await chmod(outside, 0o444);
    });
    afterEach(async () => {
      await chmod(outside, 0o644).catch(() => undefined);
    });

    for (const how of ['symlink', 'hardlink'] as const) {
      it(`a staged temp swapped for a ${how} before the chmod: the copy fails, the outside file keeps its mode`, async () => {
        const f = join(srcRoot, 'ro.txt');
        await writeFile(f, 'read only');
        await chmod(f, 0o444);
        const realUtimes = fsp.utimes.bind(fsp);
        vi.spyOn(fsp, 'utimes').mockImplementation(async (p, a, m) => {
          await realUtimes(p, a, m);
          if (typeof p === 'string' && isExecutorTempName(basename(p))) {
            await rm(p, { force: true });
            if (how === 'symlink') await symlink(outside, p);
            else await fsp.link(outside, p);
          }
        });
        try {
          await expect(copyFileTo(f, join(destDir, 'ro.txt'))).rejects.toThrow();
          expect((await stat(outside)).mode & 0o777).toBe(0o444);
          expect(await readFile(outside, 'utf8')).toBe('not yours');
          await expect(lstat(join(destDir, 'ro.txt'))).rejects.toThrow();
        } finally {
          await chmod(f, 0o644);
        }
      });
    }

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

    it('a read-only destination that is a hard link of an outside file is not made writable', async () => {
      const d = join(destDir, 'a.txt');
      await fsp.link(outside, d);
      await writeFile(join(srcRoot, 'a.txt'), 'new');
      renameLikeWindows();

      await expect(copyFileTo(join(srcRoot, 'a.txt'), d, { overwrite: true })).rejects.toThrow();

      expect((await stat(outside)).mode & 0o777).toBe(0o444);
      expect(await readFile(outside, 'utf8')).toBe('not yours');
    });

    it('a read-only destination swapped for a link after the lstat is not followed', async () => {
      const d = join(destDir, 'a.txt');
      await writeFile(d, 'old');
      await chmod(d, 0o444);
      await writeFile(join(srcRoot, 'a.txt'), 'new');
      renameLikeWindows();
      const realLstat = fsp.lstat.bind(fsp);
      let swapped = false;
      vi.spyOn(fsp, 'lstat').mockImplementation((async (p: string, opts?: unknown) => {
        const st = await realLstat(p, opts as undefined);
        if (p === d && !swapped) {
          swapped = true;
          await rm(d, { force: true });
          await symlink(outside, d);
        }
        return st;
      }) as typeof fsp.lstat);

      await expect(copyFileTo(join(srcRoot, 'a.txt'), d, { overwrite: true })).rejects.toThrow();

      expect((await stat(outside)).mode & 0o777).toBe(0o444);
      expect(await readFile(outside, 'utf8')).toBe('not yours');
    });
  },
);

// ── #2 (workflow half): the read side is confined to its source root ─────

describe.skipIf(process.platform === 'win32')('resolveSource (review 2026-11-12 #2)', () => {
  it('a source subfolder swapped for a link to outside copies nothing from outside', async () => {
    const outside = join(dir, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'f.xlsx'), 'ADMIN ONLY');
    await mkdir(join(srcRoot, 'x'));
    await writeFile(join(srcRoot, 'x', 'f.xlsx'), 'dummy');
    await writeFile(join(srcRoot, 'keep.txt'), 'mine');
    // The scan listed src/x/f.xlsx; now the folder is a link.
    await rm(join(srcRoot, 'x'), { recursive: true });
    await symlink(outside, join(srcRoot, 'x'));
    const failed: string[] = [];

    const out = await copyFiles(
      [join(srcRoot, 'keep.txt'), join(srcRoot, 'x', 'f.xlsx')],
      destDir,
      [srcRoot],
      {
        resolveSource: (src, root) => resolveSafeReadPath(src, { root }),
        onFileError: (file) => failed.push(file),
      },
    );

    expect(out).toEqual([join(destDir, 'keep.txt')]);
    expect(failed).toEqual([join(srcRoot, 'x', 'f.xlsx')]);
    expect(await readFile(join(destDir, 'keep.txt'), 'utf8')).toBe('mine');
    await expect(lstat(join(destDir, 'x'))).rejects.toThrow();
  });

  it('a file swapped for a link is refused too', async () => {
    const outside = join(dir, 'outside.txt');
    await writeFile(outside, 'ADMIN ONLY');
    await symlink(outside, join(srcRoot, 'f.txt'));

    await expect(
      copyFiles([join(srcRoot, 'f.txt')], destDir, srcRoot, {
        resolveSource: (src, root) => resolveSafeReadPath(src, { root }),
      }),
    ).rejects.toThrow(/symbolic link/);
    expect(readdirSync(destDir)).toEqual([]);
  });
});

// ── fix-up of run 3: a temp that could not be removed is reported ────────

describe('onTempLeftBehind', () => {
  it('is told the temp a failed replace could not remove', async () => {
    const f = join(srcRoot, 'a.txt');
    const d = join(destDir, 'a.txt');
    await writeFile(d, 'old');
    await writeFile(f, 'new');
    vi.spyOn(fsp, 'rename').mockRejectedValue(
      Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }),
    );
    const realRm = fsp.rm.bind(fsp);
    vi.spyOn(fsp, 'rm').mockImplementation(async (p, o) => {
      if (typeof p === 'string' && isExecutorTempName(basename(p))) {
        throw Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' });
      }
      return realRm(p, o);
    });
    const left: string[] = [];

    await expect(
      copyFileTo(f, d, { overwrite: true, onTempLeftBehind: (t) => left.push(t) }),
    ).rejects.toMatchObject({ code: 'EBUSY' });

    expect(left).toHaveLength(1);
    expect(isExecutorTempName(basename(left[0] ?? ''))).toBe(true);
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

// ── #29: folders checked once per batch, a few files in flight ───────────

describe('copyFiles throughput (review 2026-11-12 #29)', () => {
  /** A resolver that dereferences the parent like the real write policy. */
  const realParent = (t: string): string => {
    const parent = realpathSyncSafe(dirname(t));
    return join(parent, basename(t));
  };

  async function deepFiles(count: number): Promise<string[]> {
    const deep = join(srcRoot, 'a', 'b', 'c', 'd', 'e');
    await mkdir(deep, { recursive: true });
    const files: string[] = [];
    for (let i = 0; i < count; i++) {
      const f = join(deep, `f${i}.txt`);
      await writeFile(f, `file ${i}`);
      files.push(f);
    }
    return files;
  }

  it('checks each destination folder once per batch, not once per file', async () => {
    const files = await deepFiles(100);
    const lstatSpy = vi.spyOn(fsp, 'lstat');
    const mkdirSpy = vi.spyOn(fsp, 'mkdir');

    await copyFiles(files, destDir, srcRoot, { resolveTarget: realParent });

    const deepDir = join(destDir, 'a', 'b', 'c', 'd', 'e');
    const folderLstats = lstatSpy.mock.calls.filter((c) => {
      const p = String(c[0]);
      return p.startsWith(join(destDir, 'a')) && !p.startsWith(join(deepDir, 'f'));
    });
    // Five folder segments, a few concurrent first visits — never 5 × 100.
    expect(folderLstats.length).toBeLessThan(50);
    // No recursive mkdir of the parent per file.
    const recursive = mkdirSpy.mock.calls.filter(
      (c) => String(c[0]) === deepDir && (c[1] as { recursive?: boolean } | undefined)?.recursive,
    );
    expect(recursive.length).toBe(0);
    for (const f of files) {
      expect(await readFile(join(deepDir, basename(f)), 'utf8')).toBe(await readFile(f, 'utf8'));
    }
  });

  it('keeps a few copies in flight, never more than four', async () => {
    const files = await deepFiles(12);
    const realCopy = fsp.copyFile.bind(fsp);
    let inFlight = 0;
    let max = 0;
    vi.spyOn(fsp, 'copyFile').mockImplementation(async (from, to, mode) => {
      inFlight++;
      max = Math.max(max, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      try {
        return await realCopy(from, to, mode);
      } finally {
        inFlight--;
      }
    });

    const out = await copyFiles(files, destDir, srcRoot, { resolveTarget: realParent });

    expect(max).toBeGreaterThan(1);
    expect(max).toBeLessThanOrEqual(4);
    // Results stay in input order.
    expect(out.map((p) => basename(p))).toEqual(files.map((f) => basename(f)));
  });

  it('dispatches nothing after a cancel and lets the running files finish whole', async () => {
    const files = await deepFiles(12);
    const controller = new AbortController();
    const started: string[] = [];
    const realCopy = fsp.copyFile.bind(fsp);
    vi.spyOn(fsp, 'copyFile').mockImplementation(async (from, to, mode) => {
      await new Promise((r) => setTimeout(r, 10));
      return realCopy(from, to, mode);
    });

    await expect(
      copyFiles(files, destDir, srcRoot, {
        signal: controller.signal,
        onFileStart: (src) => {
          started.push(src);
          if (started.length === 2) controller.abort();
        },
      }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_ABORTED' });

    expect(started.length).toBeLessThanOrEqual(4);
    const deepDir = join(destDir, 'a', 'b', 'c', 'd', 'e');
    const names = await readdir(deepDir).catch(() => [] as string[]);
    expect(tempLeftovers(names)).toEqual([]);
    for (const n of names) {
      expect(await readFile(join(deepDir, n), 'utf8')).toBe(
        await readFile(join(srcRoot, 'a', 'b', 'c', 'd', 'e', n), 'utf8'),
      );
    }
  });

  it('refuses a folder swapped for a link after an earlier file of the batch checked it', async () => {
    const files = await deepFiles(6);
    const outside = join(dir, 'outside');
    await mkdir(outside);
    let swapped = false;
    const errors: string[] = [];
    await copyFiles(files, destDir, srcRoot, {
      resolveTarget: realParent,
      onFileCopied: () => {
        if (swapped) return;
        swapped = true;
        // dest/a is replaced by a link to a folder outside the destination.
        renameSync(join(destDir, 'a'), join(dir, 'moved-a'));
        symlinkSync(outside, join(destDir, 'a'), 'dir');
      },
      onFileError: (file) => errors.push(file),
    });

    expect(errors.length).toBeGreaterThan(0);
    expect(readdirSync(outside)).toEqual([]);
  });
});

function realpathSyncSafe(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

// ── security follow-up: the live start-up sweep never takes a live temp ──
// The service sweeps workflow write folders while the scheduler is live and
// asks per staging file whether its RUN is active. The temp carries the
// source's (old) mtime from `preserveTimes` until it is renamed, so with a
// random id the hour-old-looking temp of a running copy was removed mid-flush.

describe('tempId (live sweep race)', () => {
  const RUN = '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b';

  it('a sweep during the flush of a run-named temp leaves it alone; the copy lands', async () => {
    const { sweepExecutorTempFiles } = await import('../../sync-engine/temp-files.js');
    const f = join(srcRoot, 'big.bin');
    await writeFile(f, 'payload');
    await setMtime(f, Date.now() - 2 * 60 * 60 * 1000);
    const realUtimes = fsp.utimes.bind(fsp);
    let swept: string[] | undefined;
    vi.spyOn(fsp, 'utimes').mockImplementation(async (p, a, m) => {
      await realUtimes(p, a, m);
      if (swept === undefined && basename(String(p)).includes('.svtmp-')) {
        const r = await sweepExecutorTempFiles(destDir, { isRunActive: (id) => id === RUN });
        swept = r.removed;
      }
    });

    const out = await copyFiles([f], destDir, srcRoot, { ...DEFAULTS, tempId: RUN });

    expect(swept).toEqual([]);
    expect(out).toEqual([join(destDir, 'big.bin')]);
    expect(await readFile(join(destDir, 'big.bin'), 'utf8')).toBe('payload');
  });

  it('a leftover temp of the same run under that name does not fail the copy and is not overwritten', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'new');
    const { executorTempPath } = await import('../../sync-engine/temp-files.js');
    const leftover = executorTempPath(join(destDir, 'a.txt'), RUN);
    await writeFile(leftover, 'LEFTOVER');

    await copyFiles([f], destDir, srcRoot, { ...DEFAULTS, tempId: RUN });

    expect(await readFile(join(destDir, 'a.txt'), 'utf8')).toBe('new');
    expect(await readFile(leftover, 'utf8')).toBe('LEFTOVER');
  });

  it('a tempId that is not a UUID is not used for the name', async () => {
    const f = join(srcRoot, 'a.txt');
    await writeFile(f, 'x');
    const seen: string[] = [];
    const realCopy = fsp.copyFile.bind(fsp);
    vi.spyOn(fsp, 'copyFile').mockImplementation(async (s, d, m) => {
      seen.push(basename(String(d)));
      await realCopy(s, d, m);
    });

    await copyFiles([f], destDir, srcRoot, { ...DEFAULTS, tempId: 'not-a-uuid' });

    expect(seen).toHaveLength(1);
    expect(isExecutorTempName(seen[0] ?? '')).toBe(true);
    expect(seen[0]).not.toContain('not-a-uuid');
  });
});

// Review 2026-11-12 #100: a destination that refuses file times made every
// later run hash both copies of every unchanged file, and the refusal was
// swallowed — the user never learned why a no-op run read the tree twice.
describe('a destination that refuses file times is reported (#100)', () => {
  const refuse = (): void => {
    vi.spyOn(fsp, 'utimes').mockRejectedValue(
      Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }),
    );
  };

  it('reports each fresh copy whose times could not be kept', async () => {
    for (const n of ['a', 'b', 'c']) await writeFile(join(srcRoot, `${n}.txt`), `inhalt ${n}`);
    refuse();
    const reported: string[] = [];
    const out = await copyFiles(
      ['a', 'b', 'c'].map((n) => join(srcRoot, `${n}.txt`)),
      destDir,
      srcRoot,
      { ...DEFAULTS, onTimesNotPreserved: (dest) => reported.push(dest) },
    );
    expect(out).toHaveLength(3);
    expect(reported.sort()).toEqual(['a', 'b', 'c'].map((n) => join(destDir, `${n}.txt`)));
    for (const n of ['a', 'b', 'c']) {
      expect(await readFile(join(destDir, `${n}.txt`), 'utf8')).toBe(`inhalt ${n}`);
    }
    expect((await readdir(destDir)).sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);
  });

  it('reports the content-match skip of an unchanged file, and leaves it as it is', async () => {
    const src = join(srcRoot, 'a.txt');
    await writeFile(src, 'gleich');
    await writeFile(join(destDir, 'a.txt'), 'gleich');
    await setMtime(src, Date.now() - 86_400_000);
    await setMtime(join(destDir, 'a.txt'), Date.now());
    refuse();
    const reported: string[] = [];
    const skipped: string[] = [];
    await copyFiles([src], destDir, srcRoot, {
      ...DEFAULTS,
      onTimesNotPreserved: (dest) => reported.push(dest),
      onFileSkipped: (s) => skipped.push(s),
    });
    expect(skipped).toEqual([src]);
    expect(reported).toEqual([join(destDir, 'a.txt')]);
    expect(await readFile(join(destDir, 'a.txt'), 'utf8')).toBe('gleich');
  });

  it('a throwing report never fails the copy', async () => {
    await writeFile(join(srcRoot, 'a.txt'), 'x');
    refuse();
    await copyFiles([join(srcRoot, 'a.txt')], destDir, srcRoot, {
      ...DEFAULTS,
      onTimesNotPreserved: () => {
        throw new Error('listener');
      },
    });
    expect(await readFile(join(destDir, 'a.txt'), 'utf8')).toBe('x');
  });
});
