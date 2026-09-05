// ---------------------------------------------------------------------------
// SyncVault — Backup Operation tests
// ---------------------------------------------------------------------------
// The packed cases run against the REAL 7-Zip binary when one is on PATH
// (this dev host has /usr/bin/7z). `findSevenZip()` is called with NO
// argument on purpose — `findSevenZip({})` hands it an empty PATH and would
// silently skip every archive case on every host.
//
// `./sevenzip.js` is mocked with a pass-through that delegates to the real
// module unless a test arms `hooks.beforeAppend`. That hook is the only way
// to reach the failure paths that matter here: 7-Zip writing real bytes and
// then exiting non-zero, and a source file vanishing between the readability
// pre-flight and the archiver actually reading it.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SevenZipGroup, SevenZipRunOptions } from './sevenzip.js';
import {
  createBackup,
  groupFilesByRoot,
  relativeEntry,
  sweepOrphanTempArtifacts,
  type BackupIoContext,
} from './backup.js';

const hooks = vi.hoisted(() => ({
  beforeAppend: null as null | ((archivePath: string, group: SevenZipGroup) => void),
}));

vi.mock('./sevenzip.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sevenzip.js')>();
  return {
    ...actual,
    // W2-5: the fourth argument is FORWARDED. It used to be dropped here, so
    // the `signal` `createBackup` passes into every 7-Zip invocation reached
    // nothing in this suite — deleting that argument from the production call
    // site left the whole core suite green, and the one test that looked like
    // it covered cancellation was really measuring the mock.
    appendGroupToArchive: async (
      binary: string,
      archivePath: string,
      group: SevenZipGroup,
      options?: SevenZipRunOptions,
    ): Promise<void> => {
      hooks.beforeAppend?.(archivePath, group);
      return actual.appendGroupToArchive(binary, archivePath, group, options);
    },
  };
});

let tmp: string;
let src: string;
let dest: string;

const AT = new Date(2026, 8, 5, 3, 0, 0);

const ctx: BackupIoContext = {
  onFileError: () => true,
  existsInLedger: () => false,
};

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'sv-backup-'));
  src = path.join(tmp, 'src');
  dest = path.join(tmp, 'dest');
  await fsp.mkdir(path.join(src, 'a', 'sub'), { recursive: true });
  await fsp.mkdir(path.join(src, 'b'), { recursive: true });
  await fsp.mkdir(dest, { recursive: true });
  await fsp.writeFile(path.join(src, 'a', 'sub', 'one.txt'), 'one');
  await fsp.writeFile(path.join(src, 'b', 'two.txt'), 'two');
});

afterEach(async () => {
  hooks.beforeAppend = null;
  // BEFORE the cleanup below — two tests replace `fsp.rm` / `fsp.rename`.
  vi.restoreAllMocks();
  await fsp.rm(tmp, { recursive: true, force: true });
});

function roots(): string[] {
  return [path.join(src, 'a'), path.join(src, 'b')];
}

function inputs(): string[] {
  return [path.join(src, 'a', 'sub', 'one.txt'), path.join(src, 'b', 'two.txt')];
}

/** Options for the common case; spread + override per test. */
function options(
  over: Partial<Parameters<typeof createBackup>[1]> = {},
): Parameters<typeof createBackup>[1] {
  return {
    destDir: dest,
    nameTemplate: 'meinesicherung_%YYYY%MM%DD',
    packed: false,
    format: '7z',
    sourceRoots: roots(),
    now: AT,
    ...over,
  };
}

/** Collects every path reported through `onFileError`. */
function collectingCtx(
  errors: string[],
  keepGoing = true,
  over: Partial<BackupIoContext> = {},
): BackupIoContext {
  return {
    onFileError: (p) => {
      errors.push(p);
      return keepGoing;
    },
    existsInLedger: () => false,
    ...over,
  };
}

describe('groupFilesByRoot', () => {
  it('assigns each file to its root and names the group after the basename', () => {
    const groups = groupFilesByRoot(inputs(), roots());
    expect([...groups.keys()].sort()).toEqual(['a', 'b']);
    expect(groups.get('a')?.files).toEqual([path.join(src, 'a', 'sub', 'one.txt')]);
  });

  it('picks the longest matching root when one nests inside another', () => {
    const nested = [src, path.join(src, 'a')];
    const groups = groupFilesByRoot([path.join(src, 'a', 'sub', 'one.txt')], nested);
    expect(groups.get('a')?.files).toHaveLength(1);
  });

  it('disambiguates two roots with the same basename', () => {
    const dup = [path.join(tmp, 'x', 'data'), path.join(tmp, 'y', 'data')];
    const groups = groupFilesByRoot(
      [path.join(tmp, 'x', 'data', 'f.txt'), path.join(tmp, 'y', 'data', 'g.txt')],
      dup,
    );
    expect([...groups.keys()].sort()).toEqual(['data', 'data_2']);
  });

  it('parks an unmatched file under _unzugeordnet instead of dropping it', () => {
    const groups = groupFilesByRoot([path.join(tmp, 'stray.txt')], roots());
    expect(groups.get('_unzugeordnet')?.files).toEqual([path.join(tmp, 'stray.txt')]);
  });

  it('leaves the unassigned bucket without a root so entries fall back to the basename', () => {
    const groups = groupFilesByRoot([path.join(tmp, 'stray.txt')], roots());
    // A root of `''` would make `path.relative('', file)` resolve against the
    // process cwd and escape the artifact with `../../…`.
    expect(groups.get('_unzugeordnet')?.root).toBe('');
  });

  it('does not let a source root named _unzugeordnet claim the unassigned bucket', () => {
    // The reserved key must belong to the fallback bucket alone. A real root
    // that happens to carry that basename gets the counter instead, or an
    // unmatched file joins a group whose root does not contain it — and the
    // entry name becomes `../../…`.
    const trap = path.join(src, '_unzugeordnet');
    const groups = groupFilesByRoot(
      [path.join(trap, 'inside.txt'), path.join(tmp, 'stray.txt')],
      [trap],
    );

    expect([...groups.keys()].sort()).toEqual(['_unzugeordnet', '_unzugeordnet_2']);
    expect(groups.get('_unzugeordnet')?.root).toBe('');
    expect(groups.get('_unzugeordnet')?.files).toEqual([path.join(tmp, 'stray.txt')]);
    expect(groups.get('_unzugeordnet_2')?.root).toBe(trap);
  });

  it('tolerates a trailing separator on a source root', () => {
    const groups = groupFilesByRoot(
      [path.join(src, 'b', 'two.txt')],
      [path.join(src, 'b') + path.sep],
    );
    expect(groups.get('b')?.files).toHaveLength(1);
  });
});

describe('relativeEntry', () => {
  it('keeps an ordinary path relative to the group root', () => {
    expect(
      relativeEntry(
        { root: path.join(src, 'a'), files: [] },
        path.join(src, 'a', 'sub', 'one.txt'),
      ),
    ).toBe(path.join('sub', 'one.txt'));
  });

  it('falls back to the basename when the relative path would escape the group', () => {
    // Defence in depth: even if a group is ever built again with a root that
    // does not contain the file, the entry name must not leave the group
    // folder. `..` here means writing outside the artifact entirely.
    const escaped = relativeEntry(
      { root: path.join(tmp, 'src', 'deep', 'root'), files: [] },
      path.join(tmp, 'stray.txt'),
    );
    expect(escaped).toBe('stray.txt');
    expect(escaped.startsWith('..')).toBe(false);
  });
});

describe('createBackup — unpacked', () => {
  it('creates <dest>/<name>/<group>/<rel> and reports the artifact', async () => {
    const result = await createBackup(inputs(), options(), ctx);

    expect(result.kind).toBe('directory');
    expect(result.namePrefix).toBe('meinesicherung_');
    expect(path.basename(result.path)).toBe('meinesicherung_20260905');
    expect(fs.readFileSync(path.join(result.path, 'a', 'sub', 'one.txt'), 'utf8')).toBe('one');
    expect(fs.readFileSync(path.join(result.path, 'b', 'two.txt'), 'utf8')).toBe('two');
    expect(result.size).toBe(6);
  });

  it('appends _2 for a second run on the same day', async () => {
    const first = await createBackup(inputs(), options(), ctx);
    const second = await createBackup(inputs(), options(), ctx);
    expect(path.basename(second.path)).toBe('meinesicherung_20260905_2');
    expect(fs.existsSync(path.join(first.path, 'a', 'sub', 'one.txt'))).toBe(true);
  });

  it('writes nothing when onFileError refuses a missing input', async () => {
    // NOTE: this does NOT exercise the run-folder cleanup — the missing input
    // is rejected by the pre-flight before `writeRunFolder` runs, so no folder
    // is ever created. The cleanup coverage is the next test, where the file
    // survives the pre-flight and disappears during the copy.
    const failing: BackupIoContext = { ...ctx, onFileError: () => false };
    await expect(
      createBackup([...inputs(), path.join(src, 'does-not-exist.txt')], options(), failing),
    ).rejects.toThrow();
    expect(fs.existsSync(path.join(dest, 'meinesicherung_20260905'))).toBe(false);
  });

  it('removes the run folder when a source vanishes AFTER the pre-flight', async () => {
    // The residual race the pre-flight narrows but cannot close: the file was
    // readable when checked and gone when copied. The artifact must not
    // survive half-written.
    let sawFolder = false;
    const target = path.join(dest, 'meinesicherung_20260905');
    const vanishing: BackupIoContext = {
      onFileError: () => false,
      existsInLedger: () => false,
      onFile: (_p, index) => {
        if (index === 0) {
          sawFolder = fs.existsSync(target);
          fs.rmSync(path.join(src, 'b', 'two.txt'));
        }
      },
    };

    await expect(createBackup(inputs(), options(), vanishing)).rejects.toThrow();
    expect(sawFolder).toBe(true);
    expect(fs.existsSync(target)).toBe(false);
  });

  // ── W2-13: a cleanup that itself fails must not leave a fake backup ──────
  //
  // The run folder carries the artifact's REAL name and has no ledger row, so
  // a leftover looks exactly like last night's backup while holding an
  // arbitrary subset of the files — and nothing in the product will ever
  // list, count or remove it. Invariant 1 in this module's header did not
  // hold on that path.

  /** A context that makes the copy fail on the first file. */
  function vanishingCtx(): BackupIoContext {
    return {
      onFileError: () => false,
      existsInLedger: () => false,
      onFile: (_p, index) => {
        if (index === 0) fs.rmSync(path.join(src, 'b', 'two.txt'));
      },
    };
  }

  it('parks the folder as .tmp when it cannot be removed, so it cannot pass for a backup', async () => {
    const target = path.join(dest, 'meinesicherung_20260905');
    // The folder is locked, so removing it fails under either name — which
    // is why the rename is what saves this case.
    const realRm = fsp.rm.bind(fsp);
    vi.spyOn(fsp, 'rm').mockImplementation(async (p, opts) => {
      if (String(p).startsWith(target)) {
        throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      }
      return realRm(p, opts);
    });

    await expect(createBackup(inputs(), options(), vanishingCtx())).rejects.toThrow();

    // Nothing under the artifact's own name…
    expect(fs.existsSync(target)).toBe(false);
    // …and what is left is unmistakably staging, which the next run's
    // `sweepOrphanTempArtifacts` collects.
    expect(fs.readdirSync(dest)).toEqual(['meinesicherung_20260905.tmp']);
  });

  it('fails loudly and names the path when the partial folder cannot even be renamed', async () => {
    const target = path.join(dest, 'meinesicherung_20260905');
    vi.spyOn(fsp, 'rm').mockRejectedValue(
      Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }),
    );
    vi.spyOn(fsp, 'rename').mockRejectedValue(
      Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }),
    );

    // One run only: `vanishingCtx` deletes a source file, so a second call
    // would fail in the pre-flight and never reach the cleanup.
    const failure: unknown = await createBackup(inputs(), options(), vanishingCtx()).then(
      () => null,
      (err: unknown) => err,
    );
    expect(failure).toMatchObject({ code: 'BACKUP_PARTIAL_LEFT_BEHIND' });
    // The user's only route to this folder is the message naming it.
    expect(failure instanceof Error ? failure.message : '').toContain(target);
    expect(failure instanceof Error ? failure.message : '').toContain('NOT a usable backup');
  });

  it('fails the run even when onFileError says "continue", and leaves no folder', async () => {
    // THE REGRESSION THIS PINS. The copy loop used to ask `onFileError`
    // whether to carry on, and the executor answers `true` unconditionally.
    // `copyFiles` throws on ANY failure — ENOSPC, EACCES on the destination,
    // an unplugged drive, a dropped share — so all of those were recorded as
    // "skipped files", the run needed only one successful copy to declare the
    // artifact good, wrote a ledger row, reported success, and the on-success
    // edge fired retention, which pruned a COMPLETE backup to make room for
    // the partial one.
    //
    // Reverting the fix makes this test RESOLVE with a one-file artifact.
    const errors: string[] = [];
    const tolerant: BackupIoContext = {
      ...collectingCtx(errors, true),
      onFile: (_p, index) => {
        if (index === 0) fs.rmSync(path.join(src, 'b', 'two.txt'));
      },
    };

    await expect(createBackup(inputs(), options(), tolerant)).rejects.toMatchObject({
      code: 'BACKUP_WRITE_FAILED',
    });
    // `onFileError` is not even consulted in the write loop any more —
    // tolerance lives in `collectReadableInputs` and nowhere else.
    expect(errors).toEqual([]);
    // No partial artifact, so nothing for retention to count as a backup.
    expect(fs.existsSync(path.join(dest, 'meinesicherung_20260905'))).toBe(false);
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  it('stops at a file boundary when the signal aborts', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      createBackup(inputs(), options({ nameTemplate: 'x_%DD' }), {
        ...ctx,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_ABORTED' });
  });

  it('aborts between files mid-run and removes the run folder', async () => {
    const controller = new AbortController();
    const target = path.join(dest, 'meinesicherung_20260905');
    const aborting: BackupIoContext = {
      ...ctx,
      signal: controller.signal,
      onFile: (_p, index) => {
        if (index === 0) controller.abort();
      },
    };

    await expect(createBackup(inputs(), options(), aborting)).rejects.toMatchObject({
      code: 'BACKUP_ABORTED',
    });
    expect(fs.existsSync(target)).toBe(false);
  });

  it('copies an unmatched file into _unzugeordnet by its basename', async () => {
    await fsp.writeFile(path.join(tmp, 'stray.txt'), 'stray');
    const result = await createBackup([...inputs(), path.join(tmp, 'stray.txt')], options(), ctx);
    expect(fs.readFileSync(path.join(result.path, '_unzugeordnet', 'stray.txt'), 'utf8')).toBe(
      'stray',
    );
  });

  it('keeps a stray file inside the artifact when a root is named _unzugeordnet', async () => {
    const trap = path.join(src, '_unzugeordnet');
    await fsp.mkdir(trap, { recursive: true });
    await fsp.writeFile(path.join(trap, 'inside.txt'), 'inside');
    await fsp.writeFile(path.join(tmp, 'stray.txt'), 'stray');

    const result = await createBackup(
      [path.join(trap, 'inside.txt'), path.join(tmp, 'stray.txt')],
      options({ sourceRoots: [trap] }),
      ctx,
    );

    // Before the fix the stray joined the REAL root's group, `relativeEntry`
    // returned `../../stray.txt`, and the copy landed in destDir — outside the
    // artifact (and above it for a deeper root).
    expect(fs.existsSync(path.join(dest, 'stray.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(result.path, '_unzugeordnet', 'stray.txt'), 'utf8')).toBe(
      'stray',
    );
    expect(fs.existsSync(path.join(result.path, '_unzugeordnet_2', 'inside.txt'))).toBe(true);
  });

  it('fails on the FIRST unwritable file rather than emptying the artifact out', async () => {
    // Realistic on Windows: `access(R_OK)` passes on a file held under an
    // exclusive share lock and `copyFile` then fails EBUSY. That is a write
    // failure, so the run stops at the first one — it no longer walks the
    // whole list collecting "skips" and then decides whether what is left is
    // worth calling a backup.
    const errors: string[] = [];
    const vanishing: BackupIoContext = {
      ...collectingCtx(errors, true),
      onFile: (p) => fs.rmSync(p),
    };

    await expect(createBackup(inputs(), options(), vanishing)).rejects.toMatchObject({
      code: 'BACKUP_WRITE_FAILED',
    });
    expect(errors).toEqual([]);
    expect(fs.existsSync(path.join(dest, 'meinesicherung_20260905'))).toBe(false);
  });

  it('yields an absolute artifact path for a relative destDir', async () => {
    const relative = path.relative(process.cwd(), dest);
    expect(path.isAbsolute(relative)).toBe(false);

    const result = await createBackup(inputs(), options({ destDir: relative }), ctx);
    expect(path.isAbsolute(result.path)).toBe(true);
    expect(result.path).toBe(path.join(dest, 'meinesicherung_20260905'));
    expect(fs.existsSync(path.join(result.path, 'a', 'sub', 'one.txt'))).toBe(true);
  });

  it('groups a relative input path by its resolved location', async () => {
    const relativeInput = path.relative(process.cwd(), path.join(src, 'a', 'sub', 'one.txt'));
    expect(path.isAbsolute(relativeInput)).toBe(false);

    const result = await createBackup([relativeInput], options(), ctx);
    // Characterisation, not a guard: several helpers resolve independently, so
    // no single line owns this. It pins the behaviour — a relative input is
    // grouped by where it really is, never parked in the unassigned bucket
    // with a `..`-laden entry name.
    expect(fs.existsSync(path.join(result.path, 'a', 'sub', 'one.txt'))).toBe(true);
    expect(fs.existsSync(path.join(result.path, '_unzugeordnet'))).toBe(false);
  });

  it('refuses to produce an empty artifact', async () => {
    await expect(createBackup([], options(), ctx)).rejects.toMatchObject({
      code: 'BACKUP_NO_FILES',
    });
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  it('reports a directory handed in as an input file and excludes it', async () => {
    const errors: string[] = [];
    const result = await createBackup(
      [...inputs(), path.join(src, 'a', 'sub')],
      options(),
      collectingCtx(errors),
    );
    expect(errors).toEqual([path.join(src, 'a', 'sub')]);
    expect(fs.existsSync(path.join(result.path, 'a', 'sub', 'one.txt'))).toBe(true);
  });
});

describe('createBackup — packed', () => {
  it('writes a .7z whose entries keep the group level', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    const binary = findSevenZip();
    if (!binary) return; // no 7-Zip here — the e2e run covers it

    const result = await createBackup(inputs(), options({ packed: true, format: '7z' }), ctx);

    expect(result.kind).toBe('archive');
    expect(path.basename(result.path)).toBe('meinesicherung_20260905.7z');
    expect(result.size).toBeGreaterThan(0);

    const { execFileSync } = await import('node:child_process');
    const listing = execFileSync(binary, ['l', result.path], { encoding: 'utf8' });
    expect(listing).toContain(path.join('a', 'sub', 'one.txt'));
    expect(listing).toContain(path.join('b', 'two.txt'));
  });

  it('leaves no .tmp file behind on success', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    if (!findSevenZip()) return;

    await createBackup(inputs(), options({ packed: true, format: '7z' }), ctx);
    expect(fs.readdirSync(dest).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('writes a zip when the format says zip', async () => {
    const result = await createBackup(inputs(), options({ packed: true, format: 'zip' }), ctx);
    expect(path.basename(result.path)).toBe('meinesicherung_20260905.zip');
    expect(fs.existsSync(result.path)).toBe(true);
    expect(fs.readdirSync(dest)).toEqual(['meinesicherung_20260905.zip']);
  });

  it('writes a tar.gz when the format says tar.gz', async () => {
    const result = await createBackup(inputs(), options({ packed: true, format: 'tar.gz' }), ctx);
    expect(path.basename(result.path)).toBe('meinesicherung_20260905.tar.gz');
    expect(result.size).toBeGreaterThan(0);
    expect(fs.readdirSync(dest)).toEqual(['meinesicherung_20260905.tar.gz']);
  });

  it('excludes an unreadable source from the archive and reports it once', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    const binary = findSevenZip();
    if (!binary) return;

    const errors: string[] = [];
    const missing = path.join(src, 'a', 'gone.txt');
    const result = await createBackup(
      [...inputs(), missing],
      options({ packed: true, format: '7z' }),
      collectingCtx(errors),
    );

    expect(errors).toEqual([missing]);
    const { execFileSync } = await import('node:child_process');
    const listing = execFileSync(binary, ['l', result.path], { encoding: 'utf8' });
    expect(listing).toContain(path.join('a', 'sub', 'one.txt'));
    expect(listing).not.toContain('gone.txt');
  });

  it('leaves no artifact at all when onFileError refuses the unreadable source', async () => {
    const missing = path.join(src, 'a', 'gone.txt');
    await expect(
      createBackup([...inputs(), missing], options({ packed: true, format: '7z' }), {
        ...ctx,
        onFileError: () => false,
      }),
    ).rejects.toThrow();
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  it('removes the .tmp when the archiver fails after writing real bytes', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    if (!findSevenZip()) return;

    // The exact scenario sevenzip.ts refuses to clean up itself: group `a` is
    // archived fine, then `b`'s only file vanishes, 7-Zip exits non-zero — with
    // a real, listable archive already on disk holding `a`. Artifact lifetime
    // is owned here, so the whole `.tmp` goes and nothing partial survives.
    hooks.beforeAppend = (_archivePath, group) => {
      if (group.relativePaths.some((p) => p.includes('two.txt'))) {
        fs.rmSync(path.join(src, 'b', 'two.txt'));
      }
    };

    await expect(
      createBackup(inputs(), options({ packed: true, format: '7z' }), ctx),
    ).rejects.toThrow();
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  // ── W2-5: the signal reaches INTO the 7-Zip child ────────────────────────
  //
  // `createBackup` passes `ctx.signal` to every `appendGroupToArchive` call so
  // a Stop pressed during a multi-GB group kills the child instead of waiting
  // the invocation out. Nothing tested it: this file's mock dropped the
  // argument, so removing it from the production call site left the entire
  // core suite green.
  //
  // The case below used to be that green test. It aborted from
  // `beforeAppend` — i.e. while the FIRST invocation was about to run — and
  // asserted `BACKUP_ABORTED`, which is what you get only when the child
  // survives the abort and the loop notices at the NEXT group. That was the
  // mock's behaviour, not the executor's: it asserted the harness, and its
  // "one `7z` invocation cannot be interrupted from Node" rationale was
  // wrong. Rewritten to the real contract, not deleted.
  it('kills the running 7-Zip child when the signal aborts mid-group', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    if (!findSevenZip()) return;

    const controller = new AbortController();
    const spawned: string[][] = [];
    hooks.beforeAppend = (_archivePath, group) => {
      spawned.push(group.relativePaths);
      controller.abort();
    };

    await expect(
      createBackup(inputs(), options({ packed: true, format: '7z' }), {
        ...ctx,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 'SEVENZIP_KILLED' });

    // The run stopped inside the first group; the second was never reached.
    expect(spawned).toHaveLength(1);
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  it('stops a single-group backup the moment the signal aborts, instead of finishing it', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    if (!findSevenZip()) return;

    // ONE group, so nothing downstream can catch the abort for us: the group
    // loop's own `throwIfAborted` has already run for this group, and there is
    // no next iteration. If the signal does not reach `execFileAsync`, this
    // backup COMPLETES and is handed back as a finished artifact — which is a
    // cancelled Sicherung that wrote its backup anyway.
    const controller = new AbortController();
    const onlyA = path.join(src, 'a');
    await expect(
      createBackup(
        [path.join(onlyA, 'sub', 'one.txt')],
        options({ packed: true, format: '7z', sourceRoots: [onlyA] }),
        {
          ...ctx,
          // Fires immediately before the group is handed to 7-Zip.
          onFile: () => controller.abort(),
          signal: controller.signal,
        },
      ),
    ).rejects.toMatchObject({ code: 'SEVENZIP_KILLED' });

    expect(fs.readdirSync(dest)).toEqual([]);
  });

  it('keeps two same-named source roots apart inside the archive', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    const binary = findSevenZip();
    if (!binary) return;

    await fsp.mkdir(path.join(tmp, 'x', 'data'), { recursive: true });
    await fsp.mkdir(path.join(tmp, 'y', 'data'), { recursive: true });
    await fsp.writeFile(path.join(tmp, 'x', 'data', 'f.txt'), 'x');
    await fsp.writeFile(path.join(tmp, 'y', 'data', 'f.txt'), 'y');

    const result = await createBackup(
      [path.join(tmp, 'x', 'data', 'f.txt'), path.join(tmp, 'y', 'data', 'f.txt')],
      options({
        packed: true,
        format: '7z',
        sourceRoots: [path.join(tmp, 'x', 'data'), path.join(tmp, 'y', 'data')],
      }),
      ctx,
    );

    const { execFileSync } = await import('node:child_process');
    const listing = execFileSync(binary, ['l', result.path], { encoding: 'utf8' });
    expect(listing).toContain(path.join('data', 'f.txt'));
    expect(listing).toContain(path.join('data_2', 'f.txt'));
    // The hardlink staging tree must not outlive the run.
    expect(fs.readdirSync(path.join(tmp, 'x')).filter((e) => e.startsWith('.sv-stage-'))).toEqual(
      [],
    );
  });

  it('packs an unmatched file under _unzugeordnet', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    const binary = findSevenZip();
    if (!binary) return;

    await fsp.writeFile(path.join(tmp, 'stray.txt'), 'stray');
    const result = await createBackup(
      [...inputs(), path.join(tmp, 'stray.txt')],
      options({ packed: true, format: '7z' }),
      ctx,
    );

    const { execFileSync } = await import('node:child_process');
    const listing = execFileSync(binary, ['l', result.path], { encoding: 'utf8' });
    expect(listing).toContain(path.join('_unzugeordnet', 'stray.txt'));
  });

  it('reports a file the zip writer had to skip through onFileError', async () => {
    // Same input, same channel, whatever the format: the 7z path fails loudly
    // on an unreadable file, so the zip path must not finish one file short in
    // silence. The pre-flight cannot catch this one — the file disappears
    // after it, in the window before the writer stats it.
    const errors: string[] = [];
    const vanishing: BackupIoContext = {
      ...collectingCtx(errors, true),
      onFile: (_p, index) => {
        if (index === 0) fs.rmSync(path.join(src, 'b', 'two.txt'));
      },
    };

    const result = await createBackup(
      inputs(),
      options({ packed: true, format: 'zip' }),
      vanishing,
    );

    expect(errors).toEqual([path.join(src, 'b', 'two.txt')]);
    expect(fs.existsSync(result.path)).toBe(true);
  });

  it('discards the artifact when onFileError refuses a skipped zip entry', async () => {
    const refusing: BackupIoContext = {
      onFileError: () => false,
      existsInLedger: () => false,
      onFile: (_p, index) => {
        if (index === 0) fs.rmSync(path.join(src, 'b', 'two.txt'));
      },
    };

    await expect(
      createBackup(inputs(), options({ packed: true, format: 'zip' }), refusing),
    ).rejects.toThrow();
    // Nothing partial reaches the caller — not even the archive holding the
    // one file that did make it.
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  it('refuses an empty archive when every file fails after the pre-flight', async () => {
    const errors: string[] = [];
    const vanishing: BackupIoContext = {
      ...collectingCtx(errors, true),
      onFile: (p) => fs.rmSync(p),
    };

    await expect(
      createBackup(inputs(), options({ packed: true, format: 'zip' }), vanishing),
    ).rejects.toMatchObject({ code: 'BACKUP_NO_FILES' });
    // Not even a 22-byte zero-entry zip may reach the destination.
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  it('does not overwrite a target that appeared during the build', async () => {
    // The build window is minutes for a large backup. Invariant 2 has to hold
    // across it, exactly as the run-folder branch enforces with a
    // non-recursive mkdir.
    const target = path.join(dest, 'meinesicherung_20260905.zip');
    const intruder: BackupIoContext = {
      ...ctx,
      onFile: (_p, index) => {
        if (index === 0) fs.writeFileSync(target, 'someone else got here first');
      },
    };

    await expect(
      createBackup(inputs(), options({ packed: true, format: 'zip' }), intruder),
    ).rejects.toThrow();
    expect(fs.readFileSync(target, 'utf8')).toBe('someone else got here first');
    expect(fs.readdirSync(dest)).toEqual(['meinesicherung_20260905.zip']);
  });

  it('fails the backup on a staging collision instead of archiving a short list', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    const binary = findSevenZip();
    if (!binary) return;

    // Two unmatched files share a basename, so both map to `_unzugeordnet/
    // dup.txt` in the staging tree. `planGroupForSevenZip` used to drop the
    // loser and continue, so 7-Zip was handed a shorter list than the user
    // selected and the archive was silently one file short. Same class as the
    // run-folder bug, lower blast radius, same remedy: fail loudly.
    //
    // Reverting the fix makes this test RESOLVE with a one-entry archive.
    await fsp.mkdir(path.join(tmp, 'x'), { recursive: true });
    await fsp.mkdir(path.join(tmp, 'y'), { recursive: true });
    await fsp.writeFile(path.join(tmp, 'x', 'dup.txt'), 'from-x');
    await fsp.writeFile(path.join(tmp, 'y', 'dup.txt'), 'from-y');
    const errors: string[] = [];

    await expect(
      createBackup(
        [path.join(tmp, 'x', 'dup.txt'), path.join(tmp, 'y', 'dup.txt')],
        options({ packed: true, format: '7z' }),
        collectingCtx(errors),
      ),
    ).rejects.toMatchObject({ code: 'BACKUP_WRITE_FAILED' });

    expect(errors).toEqual([]);
    // Not even the `.tmp` staging directory survives.
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  it('never overwrites an existing archive', async () => {
    const first = await createBackup(inputs(), options({ packed: true, format: 'zip' }), ctx);
    const second = await createBackup(inputs(), options({ packed: true, format: 'zip' }), ctx);
    expect(path.basename(second.path)).toBe('meinesicherung_20260905_2.zip');
    expect(fs.existsSync(first.path)).toBe(true);
  });
});

describe('sweepOrphanTempArtifacts', () => {
  it('removes leftover .tmp artifacts of this job and nothing else', async () => {
    await fsp.mkdir(path.join(dest, 'meinesicherung_20260904.7z.tmp'), { recursive: true });
    await fsp.writeFile(path.join(dest, 'meinesicherung_20260903.7z'), 'keep');
    await fsp.writeFile(path.join(dest, 'other_20260904.7z.tmp'), 'not ours');

    await sweepOrphanTempArtifacts(dest, 'meinesicherung_');

    expect(fs.readdirSync(dest).sort()).toEqual([
      'meinesicherung_20260903.7z',
      'other_20260904.7z.tmp',
    ]);
  });

  it('refuses to sweep on an empty prefix instead of matching everything', async () => {
    // `nameTemplatePrefix('%YYYY%MM%DD')` is `''`. Sweeping on that would take
    // another job's in-flight staging directory with it.
    await fsp.mkdir(path.join(dest, '20260904.7z.tmp'), { recursive: true });
    await sweepOrphanTempArtifacts(dest, '');
    expect(fs.readdirSync(dest)).toEqual(['20260904.7z.tmp']);
  });

  it('is a no-op for a destination that does not exist yet', async () => {
    await expect(
      sweepOrphanTempArtifacts(path.join(tmp, 'nope'), 'meinesicherung_'),
    ).resolves.toBeUndefined();
  });
});
