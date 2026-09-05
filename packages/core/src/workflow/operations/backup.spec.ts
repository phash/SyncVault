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
import zlib from 'node:zlib';
import type { SevenZipGroup, SevenZipRunOptions } from './sevenzip.js';
import {
  createBackup,
  groupFilesByRoot,
  isInsideStagingTree,
  relativeEntry,
  sweepOrphanStagingDirs,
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

/**
 * Entry names out of a ZIP central directory.
 *
 * Deliberately naive (same reasoning as `pack.spec.ts`): this writer stores
 * entries uncompressed, so a file whose CONTENT held the central-directory
 * signature could produce a phantom name. Every fixture here is a few bytes
 * of ASCII, so that cannot happen.
 */
function zipEntryNames(archivePath: string): string[] {
  const buf = fs.readFileSync(archivePath);
  const CENTRAL_SIG = 0x02014b50;
  const names: string[] = [];
  for (let i = 0; i + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(i) !== CENTRAL_SIG) continue;
    const nameLen = buf.readUInt16LE(i + 28);
    if (i + 46 + nameLen > buf.length) continue;
    names.push(buf.toString('utf8', i + 46, i + 46 + nameLen));
  }
  return names;
}

/** Entry names 7-Zip itself reports, so the assertion is on the real archive. */
async function sevenZipEntryNames(archivePath: string): Promise<string[]> {
  const { findSevenZip } = await import('./sevenzip.js');
  const binary = findSevenZip();
  if (!binary) return [];
  const { execFileSync } = await import('node:child_process');
  const listing = execFileSync(binary, ['l', '-slt', archivePath], { encoding: 'utf8' });
  return listing
    .split(/\r?\n/)
    .filter((line) => line.startsWith('Path = '))
    .map((line) => line.slice('Path = '.length))
    .filter((name) => name !== archivePath);
}

/** Entry names out of a gzipped TAR, straight from the 512-byte headers. */
function tarGzEntryNames(archivePath: string): string[] {
  const buf = zlib.gunzipSync(fs.readFileSync(archivePath));
  const names: string[] = [];
  for (let off = 0; off + 512 <= buf.length; ) {
    const block = buf.subarray(off, off + 512);
    if (block.every((b) => b === 0)) break;
    const raw = block.subarray(0, 100);
    const end = raw.indexOf(0);
    const name = raw.toString('utf8', 0, end === -1 ? raw.length : end);
    const sizeField = block.toString('ascii', 124, 135).replace(/\0/g, '').trim();
    const size = parseInt(sizeField, 8) || 0;
    const typeflag = String.fromCharCode(block[156] ?? 48);
    if (typeflag === 'L') {
      // GNU long name: the NEXT header's name is carried in this entry's body.
      const body = buf.subarray(off + 512, off + 512 + size);
      const zero = body.indexOf(0);
      names.push(body.toString('utf8', 0, zero === -1 ? body.length : zero));
      off += 512 + Math.ceil(size / 512) * 512;
      // Skip the real header that follows — its truncated name is redundant.
      const realSizeField = buf
        .toString('ascii', off + 124, off + 135)
        .replace(/\0/g, '')
        .trim();
      off += 512 + Math.ceil((parseInt(realSizeField, 8) || 0) / 512) * 512;
      continue;
    }
    names.push(name);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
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

// ---------------------------------------------------------------------------
// M2 — zip-slip in the archives this feature PRODUCES
// ---------------------------------------------------------------------------
// The attack string is used literally. On Linux and macOS `path.sep` is `/`
// and a backslash is a LEGAL filename character, so
// `..\..\..\Startup\evil.exe` is ONE path component: the old guard split on
// `path.sep`, saw a single segment that is not `..`, and let it through into
// the ZIP local/central headers, the TAR name field and 7-Zip's own listing.
// Any Windows extractor treats `\` as a separator and writes two levels ABOVE
// the extraction directory.
//
// These run against the real writers and assert the name that actually LANDS
// in the archive, read back out of the archive bytes (or out of 7-Zip's own
// listing) rather than out of a mock.
// ---------------------------------------------------------------------------

const itPosix = process.platform !== 'win32' ? it : it.skip;

describe('zip-slip in produced archives (M2)', () => {
  const EVIL = '..\\..\\..\\Startup\\evil.exe';

  async function plantEvil(): Promise<string[]> {
    const dir = path.join(src, 'fotos');
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, EVIL);
    await fsp.writeFile(file, 'payload');
    return [file];
  }

  function evilOptions(over: Partial<Parameters<typeof createBackup>[1]> = {}) {
    return options({ sourceRoots: [path.join(src, 'fotos')], ...over });
  }

  itPosix('never lets a backslash-bearing filename become a path in a ZIP', async () => {
    const files = await plantEvil();
    const renamed: string[] = [];
    const result = await createBackup(files, evilOptions({ packed: true, format: 'zip' }), {
      ...ctx,
      onEntryRenamed: (file, entryName, reason) => renamed.push(`${entryName}:${reason}`),
    });

    const names = zipEntryNames(result.path);
    expect(names).toEqual(['fotos/.._.._.._Startup_evil.exe']);
    // The exact regression: this is the name the pre-fix code produced.
    expect(names).not.toContain('fotos/..\\..\\..\\Startup\\evil.exe');
    for (const name of names) {
      expect(name).not.toContain('\\');
      expect(name.split('/')).not.toContain('..');
    }
    expect(renamed).toEqual(['fotos/.._.._.._Startup_evil.exe:unsafe-characters']);
  });

  itPosix('never lets a backslash-bearing filename become a path in a tar.gz', async () => {
    const files = await plantEvil();
    const result = await createBackup(files, evilOptions({ packed: true, format: 'tar.gz' }), ctx);
    const names = tarGzEntryNames(result.path);
    expect(names).toEqual(['fotos/.._.._.._Startup_evil.exe']);
    expect(names[0]).not.toContain('\\');
  });

  itPosix('never lets a backslash-bearing filename become a path in a 7z', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    if (!findSevenZip()) return;
    const files = await plantEvil();
    const result = await createBackup(files, evilOptions({ packed: true, format: '7z' }), ctx);
    const names = await sevenZipEntryNames(result.path);
    expect(names).toEqual(['fotos/.._.._.._Startup_evil.exe']);
    for (const name of names) expect(name).not.toContain('\\');
  });

  itPosix('writes the folded name into the run folder too (L8)', async () => {
    const files = await plantEvil();
    const result = await createBackup(files, evilOptions({ packed: false }), ctx);
    expect(fs.readdirSync(path.join(result.path, 'fotos'))).toEqual(['.._.._.._Startup_evil.exe']);
  });

  itPosix('folds a drive-letter prefix and a newline out of an entry name', async () => {
    const dir = path.join(src, 'fotos');
    await fsp.mkdir(dir, { recursive: true });
    const drive = path.join(dir, 'C:evil.exe');
    const newline = path.join(dir, 'two\nlines.txt');
    await fsp.writeFile(drive, 'a');
    await fsp.writeFile(newline, 'b');

    const result = await createBackup(
      [drive, newline],
      evilOptions({ packed: true, format: 'zip' }),
      ctx,
    );
    expect(zipEntryNames(result.path).sort()).toEqual(['fotos/C_evil.exe', 'fotos/two_lines.txt']);
  });

  // ── L4 ────────────────────────────────────────────────────────────────
  // The 7-Zip list file is NEWLINE-DELIMITED, and POSIX filenames may
  // contain newlines. Such a name split one entry into two: the second was a
  // path 7-Zip could not find, which fails the WHOLE group with exit 1 — so
  // ONE oddly-named file was a reliable denial of the entire backup. The
  // group now goes through the hardlink staging tree under a sanitised name,
  // so the list only ever holds paths the format can express.
  itPosix('backs up a file whose name contains a newline (7z)', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    if (!findSevenZip()) return;

    const dir = path.join(src, 'a');
    const evil = path.join(dir, ['zwei', String.fromCharCode(10), 'zeilen.txt'].join(''));
    await fsp.writeFile(evil, 'inhalt');

    const result = await createBackup(
      [path.join(dir, 'sub', 'one.txt'), evil],
      options({ packed: true, format: '7z', sourceRoots: [dir] }),
      ctx,
    );

    const names = await sevenZipEntryNames(result.path);
    // Both files are in the archive — the odd name did not take the good one
    // down with it — and the odd one is stored under a name the list file
    // (and every extractor) can express.
    expect(names).toContain('a/sub/one.txt');
    expect(names).toContain('a/zwei_zeilen.txt');
    for (const name of names) {
      expect(name).not.toContain(String.fromCharCode(10));
    }
  });

  itPosix('folds a separator out of the GROUP name as well', async () => {
    const root = path.join(src, 'we\\ird');
    await fsp.mkdir(root, { recursive: true });
    await fsp.writeFile(path.join(root, 'x.txt'), 'x');
    const result = await createBackup(
      [path.join(root, 'x.txt')],
      options({ sourceRoots: [root], packed: true, format: 'zip' }),
      ctx,
    );
    expect(zipEntryNames(result.path)).toEqual(['we_ird/x.txt']);
  });
});

// ---------------------------------------------------------------------------
// L6 — the `.tmp` staging name, and the rename fallback
// ---------------------------------------------------------------------------

describe('artifact lifetime (L6)', () => {
  it('never destroys a user folder that happens to be named <artifact>.tmp', async () => {
    // `resolveArtifactName` proved `<name>.zip` free and said nothing about
    // `<name>.zip.tmp`; `writePackedArtifact` then `rm -rf`-ed exactly that
    // path. A folder of the user's carrying that name was destroyed on every
    // run, silently.
    const decoy = path.join(dest, 'meinesicherung_20260905.zip.tmp');
    await fsp.mkdir(decoy, { recursive: true });
    await fsp.writeFile(path.join(decoy, 'wichtig.txt'), 'nicht loeschen');

    const result = await createBackup(inputs(), options({ packed: true, format: 'zip' }), ctx);

    // The user's folder and its content are untouched...
    expect(fs.readFileSync(path.join(decoy, 'wichtig.txt'), 'utf8')).toBe('nicht loeschen');
    // ...and the backup took the next free name rather than failing.
    expect(path.basename(result.path)).toBe('meinesicherung_20260905_2.zip');
  });

  it('does not let a crashed run’s leftover .tmp block the name forever', async () => {
    // The leftover reserves ONE name; the counter moves past it, run after
    // run. Without the `.tmp` check the first run would delete the leftover
    // and claim the base name instead.
    await fsp.mkdir(path.join(dest, 'meinesicherung_20260905.zip.tmp'), { recursive: true });
    const first = await createBackup(inputs(), options({ packed: true, format: 'zip' }), ctx);
    const second = await createBackup(inputs(), options({ packed: true, format: 'zip' }), ctx);
    expect(path.basename(first.path)).toBe('meinesicherung_20260905_2.zip');
    expect(path.basename(second.path)).toBe('meinesicherung_20260905_3.zip');
    expect(fs.existsSync(path.join(dest, 'meinesicherung_20260905.zip.tmp'))).toBe(true);
  });

  it('refuses instead of silently replacing a target that appeared mid-run', async () => {
    // The `link` path is unavailable (mocked to fail with a NON-EEXIST code,
    // as it does on exFAT/FAT32), so the writer falls back to `rename` —
    // which REPLACES its destination. The old code checked `fileExists` and
    // then renamed; a file created in that window was destroyed without a
    // word. The exclusive reservation turns that into a clean error.
    const target = path.join(dest, 'meinesicherung_20260905.zip');
    vi.spyOn(fsp, 'link').mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (p, ...rest) => {
      // Someone takes the name in the instant before the reservation.
      if (p === target) await fsp.writeFile(target, 'jemand anderes war schneller');
      // @ts-expect-error — forwarding the original variadic signature.
      return realOpen(p, ...rest);
    });

    await expect(
      createBackup(inputs(), options({ packed: true, format: 'zip' }), ctx),
    ).rejects.toMatchObject({ code: 'BACKUP_TARGET_EXISTS' });
    expect(fs.readFileSync(target, 'utf8')).toBe('jemand anderes war schneller');
  });
});

// ---------------------------------------------------------------------------
// L9 — hardlink staging trees left beside the user's SOURCE
// ---------------------------------------------------------------------------

describe('orphan staging trees (L9)', () => {
  it('recognises a path inside a staging tree', () => {
    expect(isInsideStagingTree(path.join(src, '.sv-stage-abc123', 'a', 'x.txt'))).toBe(true);
    expect(isInsideStagingTree(path.join(src, 'a', 'x.txt'))).toBe(false);
    // Not a false positive on a name that merely starts similarly.
    expect(isInsideStagingTree(path.join(src, '.sv-staged', 'x.txt'))).toBe(false);
  });

  it('never backs up a leftover staging tree', async () => {
    // The scenario: a run was killed, its `.sv-stage-*` tree survived beside
    // the source, and a PARENT of that source is also configured — so the
    // scan hands its contents to the next backup, which then archives a
    // second copy of part of itself.
    const orphan = path.join(src, '.sv-stage-deadbeef', 'a');
    await fsp.mkdir(orphan, { recursive: true });
    await fsp.writeFile(path.join(orphan, 'one.txt'), 'one');

    const result = await createBackup(
      [...inputs(), path.join(orphan, 'one.txt')],
      options({ packed: true, format: 'zip', sourceRoots: [src] }),
      ctx,
    );
    const names = zipEntryNames(result.path);
    expect(names.some((n) => n.includes('.sv-stage-'))).toBe(false);
    expect(names.sort()).toEqual(['src/a/sub/one.txt', 'src/b/two.txt']);
  });

  it('sweeps a stale staging tree and leaves a fresh one alone', async () => {
    const stale = path.join(src, '.sv-stage-alt');
    const fresh = path.join(src, '.sv-stage-neu');
    const notOurs = path.join(src, 'echter-ordner');
    for (const d of [stale, fresh, notOurs]) await fsp.mkdir(d, { recursive: true });
    const now = Date.now();
    const twoDaysAgo = new Date(now - 2 * 24 * 60 * 60 * 1000);
    await fsp.utimes(stale, twoDaysAgo, twoDaysAgo);

    await sweepOrphanStagingDirs([src], now);

    expect(fs.existsSync(stale)).toBe(false);
    // A CONCURRENT run's tree — two workflows can share a source root, and
    // only same-workflow runs are serialised — must survive.
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(notOurs)).toBe(true);
  });

  it('sweeps beside the sources as part of a real backup run', async () => {
    // Pins the CALL SITE, not just the helper: `sweepOrphanTempArtifacts`
    // only ever looked at the destination, so nothing collected this side.
    // `makeStagingDir` anchors on `dirname(sourceRoot)`, so for roots
    // `src/a` and `src/b` the trees land in `src` — and that is where the
    // sweep has to look.
    const stale = path.join(src, '.sv-stage-alt');
    await fsp.mkdir(stale, { recursive: true });
    const old = new Date(AT.getTime() - 2 * 24 * 60 * 60 * 1000);
    await fsp.utimes(stale, old, old);

    await createBackup(inputs(), options({ packed: true, format: 'zip' }), ctx);

    expect(fs.existsSync(stale)).toBe(false);
  });
});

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

  // L7. Rewritten in place, not deleted: this case used to assert that a
  // staging collision FAILED the backup (`BACKUP_WRITE_FAILED`), which was the
  // best available answer while the two files genuinely had one name. They no
  // longer do — `planEntryNames` gives the second one a `_2` suffix — so the
  // right assertion is that BOTH survive. Failing the run every time on a
  // pair of files called `dup.txt` was a Sicherung that could never succeed.
  it('keeps both files when two unmatched inputs share a basename (7z)', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    const binary = findSevenZip();
    if (!binary) return;

    await fsp.mkdir(path.join(tmp, 'x'), { recursive: true });
    await fsp.mkdir(path.join(tmp, 'y'), { recursive: true });
    await fsp.writeFile(path.join(tmp, 'x', 'dup.txt'), 'from-x');
    await fsp.writeFile(path.join(tmp, 'y', 'dup.txt'), 'from-y');
    const errors: string[] = [];
    const renamed: string[] = [];

    const result = await createBackup(
      [path.join(tmp, 'x', 'dup.txt'), path.join(tmp, 'y', 'dup.txt')],
      options({ packed: true, format: '7z' }),
      {
        ...collectingCtx(errors),
        onEntryRenamed: (file, entryName, reason) => renamed.push(`${entryName}:${reason}`),
      },
    );

    expect(errors).toEqual([]);
    expect(renamed).toEqual(['_unzugeordnet/dup_2.txt:duplicate']);
    const names = await sevenZipEntryNames(result.path);
    expect(names.sort()).toEqual(['_unzugeordnet/dup.txt', '_unzugeordnet/dup_2.txt']);
  });

  // L7, the format that actually LOST the file. `packEntries` never
  // de-duplicated, so the ZIP writer wrote two entries with one name and the
  // extractor kept whichever it saw last.
  it('keeps both files when two unmatched inputs share a basename (zip)', async () => {
    await fsp.mkdir(path.join(tmp, 'x'), { recursive: true });
    await fsp.mkdir(path.join(tmp, 'y'), { recursive: true });
    await fsp.writeFile(path.join(tmp, 'x', 'dup.txt'), 'from-x');
    await fsp.writeFile(path.join(tmp, 'y', 'dup.txt'), 'from-y');

    const result = await createBackup(
      [path.join(tmp, 'x', 'dup.txt'), path.join(tmp, 'y', 'dup.txt')],
      options({ packed: true, format: 'zip' }),
      ctx,
    );
    const names = zipEntryNames(result.path);
    expect(names.sort()).toEqual(['_unzugeordnet/dup.txt', '_unzugeordnet/dup_2.txt']);
    expect(new Set(names).size).toBe(2);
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
