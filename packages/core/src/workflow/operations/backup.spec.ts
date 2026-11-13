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
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { PathLike } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { SevenZipAppendResult, SevenZipGroup, SevenZipRunOptions } from './sevenzip.js';
import {
  createBackup,
  groupFilesByRoot,
  isInsideOwnStagingTree,
  isOwnStagingDir,
  isStagingWatchPath,
  relativeEntry,
  sevenZipBatches,
  stagingBytesNeeded,
  STAGING_MARKER_NAME,
  sweepOrphanStagingDirs,
  sweepOrphanTempArtifacts,
  type BackupIoContext,
  type BackupSourceGroup,
} from './backup.js';
import { findNestedBackupPaths } from './backup-paths-pure.js';

const hooks = vi.hoisted(() => ({
  // `unknown`, not `void`: several hooks are one-liners like `seen.push(…)`, and
  // an async hook is awaited before the real 7-Zip call runs.
  beforeAppend: null as null | ((archivePath: string, group: SevenZipGroup) => unknown),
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
    ): Promise<SevenZipAppendResult> => {
      await hooks.beforeAppend?.(archivePath, group);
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

/**
 * The two default groups under DIFFERENT parent folders (`src/a` and
 * `elsewhere/b`), so a 7z Sicherung needs one 7-Zip invocation per group
 * (review 2026-11-12 #133 merges sibling folders into one).
 */
async function separateParents(): Promise<{ roots: string[]; files: string[] }> {
  const other = path.join(tmp, 'elsewhere', 'b');
  await fsp.mkdir(other, { recursive: true });
  await fsp.writeFile(path.join(other, 'two.txt'), 'two');
  return {
    roots: [path.join(src, 'a'), other],
    files: [path.join(src, 'a', 'sub', 'one.txt'), path.join(other, 'two.txt')],
  };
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
      onEntryRenamed: (_file, entryName, reason) => renamed.push(`${entryName}:${reason}`),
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

  // ── S1 ────────────────────────────────────────────────────────────────
  // The SAME finding as the backslash above, in a different spelling. Win32
  // trims trailing dots and spaces off every path component, so a real POSIX
  // directory called `.. ` (or `...`) reduces to `..` the moment a Windows
  // extractor writes it: `Fotos/.. /.. /evil2.exe` lands ONE LEVEL ABOVE the
  // extraction directory. The pre-S1 guard compared against the literal `..`
  // and let every one of those spellings straight through into the ZIP
  // headers, the TAR name field and 7-Zip's own listing.
  //
  // These use the real directory names on disk and read the entry names back
  // out of the produced archives — no mock stands between the fixture and the
  // assertion.

  /** `fotos/.. /.. /evil2.exe` and `fotos/.../evil3.exe`, really on disk. */
  async function plantTrailingDotEscape(): Promise<string[]> {
    const base = path.join(src, 'fotos');
    const dotSpace = path.join(base, '.. ', '.. ');
    const threeDots = path.join(base, '...');
    await fsp.mkdir(dotSpace, { recursive: true });
    await fsp.mkdir(threeDots, { recursive: true });
    const a = path.join(dotSpace, 'evil2.exe');
    const b = path.join(threeDots, 'evil3.exe');
    await fsp.writeFile(a, 'payload');
    await fsp.writeFile(b, 'payload');
    return [a, b];
  }

  /** Every spelling Win32 folds back to `.` or `..`. */
  function assertNoTraversalAfterWin32Trim(names: string[]): void {
    for (const name of names) {
      for (const component of name.split('/')) {
        const trimmed = component.replace(/[. ]+$/, '');
        expect(trimmed).not.toBe('.');
        expect(trimmed).not.toBe('..');
      }
    }
  }

  itPosix('never lets `.. ` or `...` become a traversal step in a ZIP', async () => {
    const files = await plantTrailingDotEscape();
    const result = await createBackup(files, evilOptions({ packed: true, format: 'zip' }), ctx);
    const names = zipEntryNames(result.path).sort();
    expect(names).toEqual(['fotos/___/___/evil2.exe', 'fotos/___/evil3.exe']);
    // The exact regression: these are the names the pre-S1 code produced.
    expect(names).not.toContain('fotos/.. /.. /evil2.exe');
    expect(names).not.toContain('fotos/.../evil3.exe');
    assertNoTraversalAfterWin32Trim(names);
  });

  itPosix('never lets `.. ` or `...` become a traversal step in a tar.gz', async () => {
    const files = await plantTrailingDotEscape();
    const result = await createBackup(files, evilOptions({ packed: true, format: 'tar.gz' }), ctx);
    const names = tarGzEntryNames(result.path).sort();
    expect(names).toEqual(['fotos/___/___/evil2.exe', 'fotos/___/evil3.exe']);
    assertNoTraversalAfterWin32Trim(names);
  });

  itPosix('never lets `.. ` or `...` become a traversal step in a 7z', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    if (!findSevenZip()) return;
    const files = await plantTrailingDotEscape();
    const result = await createBackup(files, evilOptions({ packed: true, format: '7z' }), ctx);
    const names = (await sevenZipEntryNames(result.path)).sort();
    // 7-Zip records the intermediate directories as entries of their own.
    expect(names).toContain('fotos/___/___/evil2.exe');
    expect(names).toContain('fotos/___/evil3.exe');
    assertNoTraversalAfterWin32Trim(names);
  });

  itPosix('writes the folded `.. ` name into the run folder too', async () => {
    const files = await plantTrailingDotEscape();
    const result = await createBackup(files, evilOptions({ packed: false }), ctx);
    const fotos = path.join(result.path, 'fotos');
    expect(fs.readdirSync(fotos)).toEqual(['___']);
    expect(fs.readdirSync(path.join(fotos, '___')).sort()).toEqual(['___', 'evil3.exe']);
    expect(fs.readdirSync(path.join(fotos, '___', '___'))).toEqual(['evil2.exe']);
  });

  itPosix('keeps both `report.pdf.` and `report.pdf` in the archive', async () => {
    // On a Windows restore target these are ONE name, so writing both
    // verbatim loses one of them at extraction time — silently, inside an
    // artifact the ledger calls complete.
    const dir = path.join(src, 'fotos');
    await fsp.mkdir(dir, { recursive: true });
    const dotted = path.join(dir, 'report.pdf.');
    const plain = path.join(dir, 'report.pdf');
    await fsp.writeFile(dotted, 'eins');
    await fsp.writeFile(plain, 'zwei');

    const result = await createBackup(
      [dotted, plain],
      evilOptions({ packed: true, format: 'zip' }),
      ctx,
    );
    const names = zipEntryNames(result.path).sort();
    expect(names).toEqual(['fotos/report.pdf', 'fotos/report_2.pdf']);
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
      return realOpen(p, ...rest);
    });

    await expect(
      createBackup(inputs(), options({ packed: true, format: 'zip' }), ctx),
    ).rejects.toMatchObject({ code: 'BACKUP_TARGET_EXISTS' });
    expect(fs.readFileSync(target, 'utf8')).toBe('jemand anderes war schneller');
  });
});

// ---------------------------------------------------------------------------
// L9 / S6 / S7 — hardlink staging trees inside the user's SOURCE
// ---------------------------------------------------------------------------
// L9 gave the trees a sweep. S6 is what that sweep, and the input-side skip
// next to it, decided by FILENAME: a user's own hidden directory called
// `.sv-stage-etwas` was silently left out of their backup AND, once a day
// old, recursively deleted. Both halves now demand the owner marker this
// module writes into its own trees. S7 is where those trees live: the anchor
// was `dirname(<allowed root>)`, one level ABOVE the path policy, and the L9
// sweep put an `fs.rm(…, { recursive: true })` on it.
// ---------------------------------------------------------------------------

/** A staging tree exactly as `makeStagingDir` leaves it: marked. */
async function makeMarkedStagingDir(full: string): Promise<string> {
  await fsp.mkdir(full, { recursive: true });
  await fsp.writeFile(
    path.join(full, STAGING_MARKER_NAME),
    JSON.stringify({ tool: 'SyncVault', purpose: 'backup-staging', version: 1 }),
    'utf8',
  );
  return full;
}

async function ageTo(dir: string, when: number): Promise<void> {
  const at = new Date(when);
  await fsp.utimes(dir, at, at);
}

describe('orphan staging trees (L9/S6/S7)', () => {
  it('recognises a path inside one of OUR staging trees by its marker', async () => {
    const mine = await makeMarkedStagingDir(path.join(src, '.sv-stage-abc123'));
    await fsp.mkdir(path.join(mine, 'a'), { recursive: true });
    expect(await isInsideOwnStagingTree(path.join(mine, 'a', 'x.txt'))).toBe(true);
    expect(await isInsideOwnStagingTree(path.join(src, 'a', 'x.txt'))).toBe(false);
    // Not a false positive on a name that merely starts similarly.
    expect(await isInsideOwnStagingTree(path.join(src, '.sv-staged', 'x.txt'))).toBe(false);
  });

  it('does NOT claim a same-named directory that is not ours', async () => {
    // S6: the whole point. The name is a name; the marker is the proof.
    const theirs = path.join(src, '.sv-stage-fotos');
    await fsp.mkdir(theirs, { recursive: true });
    await fsp.writeFile(path.join(theirs, 'urlaub.jpg'), 'jpeg');
    expect(await isOwnStagingDir(theirs)).toBe(false);
    expect(await isInsideOwnStagingTree(path.join(theirs, 'urlaub.jpg'))).toBe(false);
  });

  it('rejects a marker file whose content is not ours', async () => {
    const dir = path.join(src, '.sv-stage-fake');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, STAGING_MARKER_NAME), 'nicht unser marker', 'utf8');
    expect(await isOwnStagingDir(dir)).toBe(false);
    await fsp.writeFile(path.join(dir, STAGING_MARKER_NAME), '{"tool":"etwas"}', 'utf8');
    expect(await isOwnStagingDir(dir)).toBe(false);
  });

  it('never backs up a leftover staging tree of ours', async () => {
    // The scenario: a run was killed, its `.sv-stage-*` tree survived inside
    // the source, and a PARENT of that source is also configured — so the
    // scan hands its contents to the next backup, which then archives a
    // second copy of part of itself.
    const tree = await makeMarkedStagingDir(path.join(src, '.sv-stage-deadbeef'));
    const orphan = path.join(tree, 'a');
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

  it('DOES back up a user folder that merely looks like a staging tree (S6)', async () => {
    // Reverting the marker check makes this file vanish from the artifact —
    // silently, because the skip is deliberately not reported. That is the
    // exact misbehaviour this module's header forbids.
    const theirs = path.join(src, '.sv-stage-fotos');
    await fsp.mkdir(theirs, { recursive: true });
    const kept = path.join(theirs, 'urlaub.jpg');
    await fsp.writeFile(kept, 'jpeg');

    const result = await createBackup(
      [...inputs(), kept],
      options({ packed: true, format: 'zip', sourceRoots: [src] }),
      ctx,
    );
    expect(zipEntryNames(result.path).sort()).toEqual([
      'src/.sv-stage-fotos/urlaub.jpg',
      'src/a/sub/one.txt',
      'src/b/two.txt',
    ]);
  });

  it('sweeps a stale staging tree of ours and leaves a fresh one alone', async () => {
    const stale = await makeMarkedStagingDir(path.join(src, '.sv-stage-alt'));
    const fresh = await makeMarkedStagingDir(path.join(src, '.sv-stage-neu'));
    const notOurs = path.join(src, 'echter-ordner');
    await fsp.mkdir(notOurs, { recursive: true });
    const now = Date.now();
    await ageTo(stale, now - 2 * 24 * 60 * 60 * 1000);

    await sweepOrphanStagingDirs([src], now);

    expect(fs.existsSync(stale)).toBe(false);
    // A CONCURRENT run's tree — two workflows can share a source root, and
    // only same-workflow runs are serialised — must survive.
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(notOurs)).toBe(true);
  });

  it('never deletes an unmarked directory that has content (S6)', async () => {
    // A user's hidden folder, two days old, named exactly like our trees.
    // The pre-S6 sweep recursively deleted it.
    const theirs = path.join(src, '.sv-stage-fotos');
    await fsp.mkdir(theirs, { recursive: true });
    const kept = path.join(theirs, 'urlaub.jpg');
    await fsp.writeFile(kept, 'jpeg');
    const now = Date.now();
    await ageTo(theirs, now - 2 * 24 * 60 * 60 * 1000);

    await sweepOrphanStagingDirs([src], now);

    expect(fs.existsSync(theirs)).toBe(true);
    expect(fs.readFileSync(kept, 'utf8')).toBe('jpeg');
  });

  it('still collects the empty shell of a run killed before the marker landed', async () => {
    // The one tree of ours that can exist unmarked: `mkdtemp` succeeded and
    // the process died before the marker write. It is necessarily EMPTY, and
    // `rmdir` cannot take content with it — so orphans do not accumulate.
    const shell = path.join(src, '.sv-stage-halbfertig');
    await fsp.mkdir(shell, { recursive: true });
    const now = Date.now();
    await ageTo(shell, now - 2 * 24 * 60 * 60 * 1000);

    await sweepOrphanStagingDirs([src], now);

    expect(fs.existsSync(shell)).toBe(false);
  });

  it('does not follow a symlink named like a staging tree', async () => {
    const victim = path.join(src, 'wichtig');
    await fsp.mkdir(victim, { recursive: true });
    await fsp.writeFile(path.join(victim, 'datei.txt'), 'inhalt');
    const link = path.join(src, '.sv-stage-link');
    await fsp.symlink(victim, link, 'dir');
    const now = Date.now();
    await fsp.lutimes(link, new Date(now - 2 * 86_400_000), new Date(now - 2 * 86_400_000));

    await sweepOrphanStagingDirs([src], now);

    expect(fs.existsSync(path.join(victim, 'datei.txt'))).toBe(true);
  });

  it('sweeps INSIDE the source roots as part of a real backup run (S7)', async () => {
    // Pins the CALL SITE, not just the helper: `sweepOrphanTempArtifacts`
    // only ever looked at the destination, so nothing collected this side.
    // S7: the anchor is now the validated source ROOT, not `dirname(root)`,
    // so both the creation and this recursive delete stay inside the path
    // policy's allowlist.
    const stale = await makeMarkedStagingDir(path.join(src, 'a', '.sv-stage-alt'));
    await ageTo(stale, AT.getTime() - 2 * 24 * 60 * 60 * 1000);
    // One level ABOVE the roots — where the sweep used to reach, and must not.
    const abovePolicy = await makeMarkedStagingDir(path.join(src, '.sv-stage-daneben'));
    await ageTo(abovePolicy, AT.getTime() - 2 * 24 * 60 * 60 * 1000);

    await createBackup(inputs(), options({ packed: true, format: 'zip' }), ctx);

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(abovePolicy)).toBe(true);
  });

  it('builds its staging tree inside the source root and marks it (S6/S7)', async () => {
    // The group name (`_unzugeordnet`) differs from the folder on disk, so
    // `planGroupForSevenZip` takes the staging branch. The tree is caught
    // while 7-Zip is running.
    const { findSevenZip } = await import('./sevenzip.js');
    if (!findSevenZip()) return;

    const seen: Array<{ cwd: string; marked: boolean }> = [];
    hooks.beforeAppend = (_archive, group) =>
      seen.push({
        cwd: group.cwd,
        // The marker is on disk BEFORE the first file is linked in, which is
        // what makes "content but no marker" a state we never produce.
        marked: fs.existsSync(path.join(group.cwd, STAGING_MARKER_NAME)),
      });

    const stray = path.join(src, 'b', 'two.txt');
    await createBackup([stray], options({ packed: true, format: '7z', sourceRoots: [] }), ctx);

    expect(seen).toHaveLength(1);
    const staging = seen[0];
    expect(staging?.marked).toBe(true);
    expect(path.basename(staging?.cwd ?? '').startsWith('.sv-stage-')).toBe(true);
    // The unassigned bucket anchors on the directory holding its first file —
    // itself a validated path — never on `dirname` of anything.
    expect(path.dirname(staging?.cwd ?? '')).toBe(path.join(src, 'b'));
  });

  it('anchors a named group’s staging tree in the ROOT, not above it (S7)', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    if (!findSevenZip()) return;

    // A file whose safe entry name differs from its on-disk name forces the
    // staging branch for a NAMED group.
    const root = path.join(src, 'a');
    const odd = path.join(root, 'zwei\nzeilen.txt');
    await fsp.writeFile(odd, 'inhalt');

    const seen: string[] = [];
    hooks.beforeAppend = (_archive, group) => seen.push(group.cwd);
    await createBackup([odd], options({ packed: true, format: '7z', sourceRoots: [root] }), ctx);

    expect(seen).toHaveLength(1);
    // Inside the allowlisted root. `dirname(root)` — the pre-S7 anchor, and
    // the path the sweep then recursively deleted from — is not used.
    expect(path.dirname(seen[0] ?? '')).toBe(root);
  });
});

describe('isStagingWatchPath (WATCHER-B1)', () => {
  it('flags a top-level staging directory itself', () => {
    expect(isStagingWatchPath('/home/user/Fotos/.sv-stage-abc123')).toBe(true);
  });

  it('flags anything nested inside a staging directory', () => {
    expect(isStagingWatchPath('/home/user/Fotos/.sv-stage-abc123/.syncvault-staging.json')).toBe(
      true,
    );
    expect(isStagingWatchPath('/home/user/Fotos/.sv-stage-abc123/a/sub/one.txt')).toBe(true);
  });

  it('does not flag an ordinary path in the same watched tree', () => {
    expect(isStagingWatchPath('/home/user/Fotos/a/sub/one.txt')).toBe(false);
    expect(isStagingWatchPath('/home/user/Fotos')).toBe(false);
  });

  it('does not flag a name that only starts similarly', () => {
    // Same trap as isInsideOwnStagingTree — a prefix match, not a substring
    // match, or `.sv-staged` (no trailing dash) would also be ignored.
    expect(isStagingWatchPath('/home/user/Fotos/.sv-staged/one.txt')).toBe(false);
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

  // Review 2026-11-12 #8: the run folder used to be written under its REAL
  // name from the first file on. A reboot, a power loss or a killed service
  // mid-run left a dated folder holding a subset of the files — looking
  // exactly like a complete backup in Explorer, with no ledger row, never
  // swept. It is now built as `<name>.tmp` (owner-marked) and renamed when
  // every file is in.
  describe('built under a .tmp name and renamed when complete (#8)', () => {
    const target = (): string => path.join(dest, 'meinesicherung_20260905');

    it('holds no folder under the real name while files are still being copied', async () => {
      const seen: Array<{ final: boolean; marker: boolean }> = [];
      await createBackup(inputs(), options(), {
        ...ctx,
        onFile: (_p, index) => {
          if (index === 1) {
            seen.push({
              final: fs.existsSync(target()),
              marker: fs.existsSync(path.join(`${target()}.tmp`, STAGING_MARKER_NAME)),
            });
          }
        },
      });
      expect(seen).toEqual([{ final: false, marker: true }]);
    });

    it('ends with every file under the real name, no marker and no .tmp', async () => {
      const result = await createBackup(inputs(), options(), ctx);

      expect(result.path).toBe(target());
      expect(fs.readdirSync(dest)).toEqual(['meinesicherung_20260905']);
      expect(fs.readdirSync(result.path).sort()).toEqual(['a', 'b']);
      expect(fs.readFileSync(path.join(result.path, 'a', 'sub', 'one.txt'), 'utf8')).toBe('one');
      expect(fs.readFileSync(path.join(result.path, 'b', 'two.txt'), 'utf8')).toBe('two');
      expect(result.size).toBe(6);
    });

    it('a killed run leaves only a marked .tmp, which the sweep reports and never deletes as a tree', async () => {
      // What a run killed after its first file leaves behind, copied out
      // under another day's name while this run is in flight.
      const leftover = path.join(dest, 'meinesicherung_20260904.tmp');
      await createBackup(inputs(), options(), {
        ...ctx,
        onFile: (_p, index) => {
          if (index === 1) fs.cpSync(`${target()}.tmp`, leftover, { recursive: true });
        },
      });
      expect(fs.existsSync(path.join(leftover, STAGING_MARKER_NAME))).toBe(true);
      expect(fs.existsSync(path.join(dest, 'meinesicherung_20260904'))).toBe(false);

      const warnings: string[] = [];
      await sweepOrphanTempArtifacts(dest, 'meinesicherung_', {
        onWarning: (p) => warnings.push(p),
      });
      // B-2 unchanged: loud every run, named as staging, content kept.
      expect(warnings).toEqual([leftover]);
      expect(fs.readFileSync(path.join(leftover, 'a', 'sub', 'one.txt'), 'utf8')).toBe('one');
    });

    it('refuses a folder that took the real name mid-run, and leaves it alone', async () => {
      await expect(
        createBackup(inputs(), options(), {
          ...ctx,
          onFile: (_p, index) => {
            if (index === 1) fs.mkdirSync(target());
          },
        }),
      ).rejects.toMatchObject({ code: 'BACKUP_TARGET_EXISTS' });

      // The stranger's (empty) folder is untouched, our .tmp is gone.
      expect(fs.readdirSync(dest)).toEqual(['meinesicherung_20260905']);
      expect(fs.readdirSync(target())).toEqual([]);
    });

    it('keeps the owner marker until the folder has its real name (#8 follow-up)', async () => {
      // A kill between "marker removed" and "renamed" left an UNMARKED .tmp
      // the sweep only rmdir's, silently. The marker now outlives the rename.
      const realRename = fsp.rename.bind(fsp);
      const markerAtRename: boolean[] = [];
      vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
        if (String(from) === `${target()}.tmp`) {
          markerAtRename.push(fs.existsSync(path.join(String(from), STAGING_MARKER_NAME)));
        }
        return realRename(from, to);
      });
      const result = await createBackup(inputs(), options(), ctx);
      expect(markerAtRename).toEqual([true]);
      expect(fs.existsSync(path.join(result.path, STAGING_MARKER_NAME))).toBe(false);
    });

    it('retries the publishing rename while a scanner holds a file below it (#8 follow-up)', async () => {
      // Windows: MoveFileEx on a directory fails with EPERM while AV / the
      // indexer / a sync client holds a freshly written file below it.
      const realRename = fsp.rename.bind(fsp);
      let refusals = 3;
      vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
        if (String(from) === `${target()}.tmp` && refusals > 0) {
          refusals -= 1;
          throw Object.assign(new Error('EPERM: operation not permitted, rename'), {
            code: 'EPERM',
          });
        }
        return realRename(from, to);
      });
      const result = await createBackup(inputs(), options(), ctx);
      expect(refusals).toBe(0);
      expect(result.path).toBe(target());
      expect(fs.readFileSync(path.join(result.path, 'b', 'two.txt'), 'utf8')).toBe('two');
      expect(fs.existsSync(`${target()}.tmp`)).toBe(false);
    });

    it('a concurrent sweep with the same prefix leaves the in-flight .tmp alone', async () => {
      let sweep: Promise<unknown> = Promise.resolve();
      const result = await createBackup(inputs(), options(), {
        ...ctx,
        onFile: (_p, index) => {
          if (index === 1) sweep = sweepOrphanTempArtifacts(dest, 'meinesicherung_');
        },
      });
      await sweep;
      expect(fs.readFileSync(path.join(result.path, 'b', 'two.txt'), 'utf8')).toBe('two');
    });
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
          // #8: the folder being written is `<target>.tmp`.
          sawFolder = fs.existsSync(`${target}.tmp`);
          fs.rmSync(path.join(src, 'b', 'two.txt'));
        }
      },
    };

    await expect(createBackup(inputs(), options(), vanishing)).rejects.toThrow();
    expect(sawFolder).toBe(true);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readdirSync(dest)).toEqual([]);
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

  it('leaves the folder as a marked .tmp when it cannot be removed, so it cannot pass for a backup', async () => {
    const target = path.join(dest, 'meinesicherung_20260905');
    // The folder is locked, so removing it fails. Since #8 it never carried
    // the real name in the first place.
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
    // …and what is left is unmistakably staging, marked as ours, which the
    // next run's `sweepOrphanTempArtifacts` reports.
    expect(fs.readdirSync(dest)).toEqual(['meinesicherung_20260905.tmp']);
    expect(fs.existsSync(path.join(dest, 'meinesicherung_20260905.tmp', STAGING_MARKER_NAME))).toBe(
      true,
    );
  });

  it('fails loudly and names the path when the partial folder cannot be removed', async () => {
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

  // Review 2026-11-12 #63: the zip / tar.gz path announced every file before
  // its single archive call and handed it no signal — Stop waited for the
  // whole archive, and the bar read "N of N" from the first second.
  it.each(['zip', 'tar.gz'] as const)(
    'a Stop during %s packing ends at the next entry and leaves nothing',
    async (format) => {
      await fsp.writeFile(path.join(src, 'a', 'three.txt'), 'three');
      const controller = new AbortController();
      const announced: number[] = [];
      const aborting: BackupIoContext = {
        ...ctx,
        signal: controller.signal,
        onFile: (_p, index) => {
          announced.push(index);
          if (index === 0) controller.abort();
        },
      };

      await expect(
        createBackup(
          [...inputs(), path.join(src, 'a', 'three.txt')],
          options({ packed: true, format }),
          aborting,
        ),
      ).rejects.toMatchObject({ code: 'BACKUP_ABORTED' });
      // Announced as packing reaches each entry — not all up front.
      expect(announced).toEqual([0]);
      expect(fs.readdirSync(dest)).toEqual([]);
    },
  );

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
    // archived fine, then the invocation for `b` fails hard — with a real,
    // listable archive already on disk holding `a`. Artifact lifetime is
    // owned here, so the whole `.tmp` goes and nothing partial survives.
    // Under different parents, so `a` and `b` are two invocations (#133).
    const { roots: apart, files } = await separateParents();
    let firstArchived = false;
    hooks.beforeAppend = (archivePath, group) => {
      if (group.relativePaths.some((p) => p.includes('two.txt'))) {
        firstArchived = fs.existsSync(archivePath);
        throw Object.assign(new Error('7-Zip failed: fatal'), { code: 'SEVENZIP_FAILED' });
      }
    };

    await expect(
      createBackup(files, options({ packed: true, format: '7z', sourceRoots: apart }), ctx),
    ).rejects.toThrow();
    expect(firstArchived).toBe(true);
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  // ── CORE-6: a file 7-Zip skips is a per-file error, not a failed backup ──
  // A file that vanishes (or gets locked) between the pre-flight and the
  // archiver makes 7-Zip exit 1 — its WARNING code — after archiving every
  // other file. That used to fail the whole Sicherung.
  it('reports a file 7-Zip skipped through onFileError and keeps the rest (7z)', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    const binary = findSevenZip();
    if (!binary) return;
    const two = path.join(src, 'b', 'two.txt');
    hooks.beforeAppend = (_archivePath, group) => {
      if (group.relativePaths.some((p) => p.includes('two.txt'))) fs.rmSync(two);
    };
    const errors: string[] = [];

    const result = await createBackup(
      inputs(),
      options({ packed: true, format: '7z' }),
      collectingCtx(errors),
    );

    expect(errors).toEqual([two]);
    const { execFileSync } = await import('node:child_process');
    const listing = execFileSync(binary, ['l', result.path], { encoding: 'utf8' });
    expect(listing).toContain(path.join('a', 'sub', 'one.txt'));
    expect(listing).not.toContain('two.txt');
  });

  it('discards the archive when onFileError refuses a file 7-Zip skipped', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    if (!findSevenZip()) return;
    hooks.beforeAppend = (_archivePath, group) => {
      if (group.relativePaths.some((p) => p.includes('two.txt'))) {
        fs.rmSync(path.join(src, 'b', 'two.txt'));
      }
    };

    await expect(
      createBackup(inputs(), options({ packed: true, format: '7z' }), collectingCtx([], false)),
    ).rejects.toMatchObject({ code: 'BACKUP_SOURCE_SKIPPED' });
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  for (const format of ['7z', 'zip', 'tar.gz'] as const) {
    it(`pre-flight OPENS each input, so a locked file is skipped per file (${format})`, async () => {
      if (format === '7z') {
        const { findSevenZip } = await import('./sevenzip.js');
        if (!findSevenZip()) return;
      }
      // `stat` and `access(R_OK)` both succeed on a file another process
      // holds open without read sharing (Windows); only opening it tells.
      const locked = path.join(src, 'a', 'outlook.pst');
      await fsp.writeFile(locked, 'locked by another process');
      const realOpen = fsp.open.bind(fsp);
      vi.spyOn(fsp, 'open').mockImplementation(async (p, flags, mode) => {
        if (String(p) === locked) {
          throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
        }
        return realOpen(p, flags, mode);
      });
      const errors: string[] = [];

      const result = await createBackup(
        [...inputs(), locked],
        options({ packed: true, format }),
        collectingCtx(errors),
      );

      expect(errors).toEqual([locked]);
      expect(fs.existsSync(result.path)).toBe(true);
    });
  }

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

    // Under different parents, so there IS a second invocation (#133).
    const { roots: apart, files } = await separateParents();
    const controller = new AbortController();
    const spawned: string[][] = [];
    hooks.beforeAppend = (_archivePath, group) => {
      spawned.push(group.relativePaths);
      controller.abort();
    };

    await expect(
      createBackup(files, options({ packed: true, format: '7z', sourceRoots: apart }), {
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
    // Same input, same channel, whatever the format: the 7z path reports an
    // unreadable file per file, so the zip path must not finish one file
    // short in silence. The pre-flight cannot catch this one — the file disappears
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
        onEntryRenamed: (_file, entryName, reason) => renamed.push(`${entryName}:${reason}`),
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

// Review 2026-11-12 #133: every source group was its own `7z a` on the same
// archive, and from the second one on 7-Zip rewrote the whole archive built
// so far — extra writes, and a space reservation that refused disks the
// finished archive would fit. Sibling folders now share one invocation.
describe('createBackup — 7z invocations per Sicherung (#133)', () => {
  async function sevenZipHere(): Promise<boolean> {
    const { findSevenZip } = await import('./sevenzip.js');
    return findSevenZip() !== null && findSevenZip() !== '';
  }

  it('packs sibling source folders in ONE 7-Zip invocation, entries unchanged', async () => {
    if (!(await sevenZipHere())) return;
    const calls: SevenZipGroup[] = [];
    hooks.beforeAppend = (_archive, group) => calls.push(group);

    const result = await createBackup(inputs(), options({ packed: true, format: '7z' }), ctx);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.cwd).toBe(src);
    expect((await sevenZipEntryNames(result.path)).sort()).toEqual([
      path.join('a', 'sub', 'one.txt'),
      path.join('b', 'two.txt'),
    ]);
    expect(result.files).toBe(2);
  });

  it('keeps one invocation per group for folders under different parents', async () => {
    if (!(await sevenZipHere())) return;
    const { roots: apart, files } = await separateParents();
    const calls: SevenZipGroup[] = [];
    hooks.beforeAppend = (_archive, group) => calls.push(group);

    const result = await createBackup(
      files,
      options({ packed: true, format: '7z', sourceRoots: apart }),
      ctx,
    );

    expect(calls.map((c) => c.cwd)).toEqual([src, path.join(tmp, 'elsewhere')]);
    expect((await sevenZipEntryNames(result.path)).sort()).toEqual([
      path.join('a', 'sub', 'one.txt'),
      path.join('b', 'two.txt'),
    ]);
  });

  it('a renamed duplicate keeps its own staged invocation', async () => {
    if (!(await sevenZipHere())) return;
    const first = path.join(tmp, 'x', 'data');
    const second = path.join(tmp, 'y', 'data');
    await fsp.mkdir(first, { recursive: true });
    await fsp.mkdir(second, { recursive: true });
    await fsp.writeFile(path.join(first, 'eins.txt'), '1');
    await fsp.writeFile(path.join(second, 'zwei.txt'), '2');
    const calls: SevenZipGroup[] = [];
    hooks.beforeAppend = (_archive, group) => calls.push(group);

    const result = await createBackup(
      [path.join(first, 'eins.txt'), path.join(second, 'zwei.txt')],
      options({ packed: true, format: '7z', sourceRoots: [first, second] }),
      ctx,
    );

    expect(calls).toHaveLength(2);
    expect((await sevenZipEntryNames(result.path)).sort()).toEqual([
      path.join('data', 'eins.txt'),
      path.join('data_2', 'zwei.txt'),
    ]);
  });

  it('maps a skip inside a merged invocation back to the right source file', async () => {
    if (!(await sevenZipHere())) return;
    const two = path.join(src, 'b', 'two.txt');
    hooks.beforeAppend = () => fs.rmSync(two);
    const errors: string[] = [];

    const result = await createBackup(
      inputs(),
      options({ packed: true, format: '7z' }),
      collectingCtx(errors),
    );

    expect(errors).toEqual([two]);
    expect(result.files).toBe(1);
    expect(await sevenZipEntryNames(result.path)).toEqual([path.join('a', 'sub', 'one.txt')]);
  });

  it('reserves room for the rewrite only between separate invocations', () => {
    const g = (root: string, bytes: number): BackupSourceGroup => ({ root, files: ['x'], bytes });
    const siblings = new Map([
      ['docs', g('/data/docs', 100)],
      ['fotos', g('/data/fotos', 50)],
    ]);
    expect(stagingBytesNeeded(siblings, '7z', sevenZipBatches(siblings, new Map()))).toBe(150);
    const apart = new Map([
      ['docs', g('/a/docs', 100)],
      ['fotos', g('/b/fotos', 50)],
    ]);
    expect(stagingBytesNeeded(apart, '7z', sevenZipBatches(apart, new Map()))).toBe(250);
  });
});

describe('sweepOrphanTempArtifacts', () => {
  /**
   * A staging directory exactly as `createBackup` marks and fills it: the
   * half-built archive under its own name and 7-Zip's `<archive>.tmp`.
   */
  async function markedArtifactStaging(
    name: string,
    marker: Partial<{ pid: number; createdAt: string }> = {},
  ): Promise<string> {
    const dir = path.join(dest, name);
    const archive = name.slice(0, -'.tmp'.length);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, archive), 'partial archive bytes');
    await fsp.writeFile(path.join(dir, `${archive}.tmp`), '7-Zip rewrite in progress');
    await fsp.writeFile(
      path.join(dir, STAGING_MARKER_NAME),
      JSON.stringify({
        tool: 'SyncVault',
        purpose: 'artifact-staging',
        version: 1,
        pid: marker.pid ?? 2 ** 22 + 12345, // far above any default pid_max
        createdAt: marker.createdAt ?? new Date(0).toISOString(),
      }),
    );
    return dir;
  }

  it('removes a leftover marked staging dir of this job and nothing else', async () => {
    const orphan = await markedArtifactStaging('meinesicherung_20260904.7z.tmp');
    await fsp.writeFile(path.join(dest, 'meinesicherung_20260903.7z'), 'keep');
    await fsp.writeFile(path.join(dest, 'other_20260904.7z.tmp'), 'not ours');

    await sweepOrphanTempArtifacts(dest, 'meinesicherung_');

    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.readdirSync(dest).sort()).toEqual([
      'meinesicherung_20260903.7z',
      'other_20260904.7z.tmp',
    ]);
  });

  // CORE-12: the prefix is a NAME, and a recursive delete decided by name
  // took a stranger's folder (or a file) that happened to match it.
  it('never deletes an UNMARKED directory with content, nor a plain file, that matches the prefix', async () => {
    const stranger = path.join(dest, 'meinesicherung_fotos.tmp');
    await fsp.mkdir(stranger);
    await fsp.writeFile(path.join(stranger, 'urlaub.jpg'), 'user data');
    const strangerFile = path.join(dest, 'meinesicherung_notizen.tmp');
    await fsp.writeFile(strangerFile, 'user data');

    await sweepOrphanTempArtifacts(dest, 'meinesicherung_');

    expect(fs.readFileSync(path.join(stranger, 'urlaub.jpg'), 'utf8')).toBe('user data');
    expect(fs.readFileSync(strangerFile, 'utf8')).toBe('user data');
  });

  // Security review B-2: by name only, never `rm -r` — this runs as
  // LocalSystem against shared destinations, with a predictable name and a
  // forgeable marker.
  it('leaves a marked staging dir that holds anything it did not write, and reports it', async () => {
    const odd = await markedArtifactStaging('meinesicherung_20260904.7z.tmp');
    await fsp.writeFile(path.join(odd, 'urlaub.jpg'), 'user data');
    const warnings: string[] = [];
    const rm = vi.spyOn(fsp, 'rm');

    const report = await sweepOrphanTempArtifacts(dest, 'meinesicherung_', {
      onWarning: (p) => warnings.push(p),
    });

    expect(fs.readFileSync(path.join(odd, 'urlaub.jpg'), 'utf8')).toBe('user data');
    expect(fs.existsSync(path.join(odd, 'meinesicherung_20260904.7z'))).toBe(true);
    expect(warnings).toEqual([odd]);
    expect(report.failed[0]?.error).toMatchObject({ code: 'BACKUP_STAGING_LEFTOVER' });
    expect(rm).not.toHaveBeenCalled();
  });

  it('still collects an unmarked EMPTY directory (a run killed before its marker landed)', async () => {
    await fsp.mkdir(path.join(dest, 'meinesicherung_20260904.7z.tmp'), { recursive: true });
    await sweepOrphanTempArtifacts(dest, 'meinesicherung_');
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  it('leaves a fresh staging dir of another LIVE process alone', async () => {
    // `process.ppid` is alive by definition while this test runs.
    const live = await markedArtifactStaging('meinesicherung_20260905.7z.tmp', {
      pid: process.ppid,
      createdAt: new Date().toISOString(),
    });
    await sweepOrphanTempArtifacts(dest, 'meinesicherung_');
    expect(fs.existsSync(live)).toBe(true);
  });

  it('does not delete the staging dir of a backup that is running right now', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    if (!findSevenZip()) return;
    // A second job with the same prefix starts while this one is archiving:
    // its sweep must not take this run's staging directory away.
    let swept = false;
    hooks.beforeAppend = async (archivePath) => {
      if (swept) return;
      swept = true;
      await sweepOrphanTempArtifacts(dest, 'meinesicherung_');
      // The staging directory 7-Zip is about to write into must still exist.
      expect(fs.existsSync(path.dirname(archivePath))).toBe(true);
    };
    const result = await createBackup(inputs(), options({ packed: true, format: '7z' }), ctx);
    expect(swept).toBe(true);
    expect(fs.existsSync(result.path)).toBe(true);
  });

  it('parks a failed run folder under a marker — and the sweep reports it instead of deleting a tree', async () => {
    const target = path.join(dest, 'meinesicherung_20260905');
    const realRm = fsp.rm.bind(fsp);
    let blockRm = true;
    vi.spyOn(fsp, 'rm').mockImplementation(async (p, o) => {
      if (blockRm && String(p).startsWith(target)) {
        throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      }
      return realRm(p, o);
    });
    await expect(
      createBackup(inputs(), options(), {
        onFileError: () => false,
        existsInLedger: () => false,
        onFile: (_p, index) => {
          if (index === 0) fs.rmSync(path.join(src, 'b', 'two.txt'));
        },
      }),
    ).rejects.toThrow();
    expect(fs.readdirSync(dest)).toEqual(['meinesicherung_20260905.tmp']);

    blockRm = false;
    const warnings: string[] = [];
    await sweepOrphanTempArtifacts(dest, 'meinesicherung_', {
      onWarning: (p) => warnings.push(p),
    });
    // B-2: a whole tree is never deleted in the destination. The user is told
    // every run until it is removed by hand.
    expect(fs.readdirSync(dest)).toEqual(['meinesicherung_20260905.tmp']);
    expect(warnings).toEqual([path.join(dest, 'meinesicherung_20260905.tmp')]);
  });

  it('reports a staging dir it could not remove instead of failing', async () => {
    const orphan = await markedArtifactStaging('meinesicherung_20260904.7z.tmp');
    const realRmdir = fsp.rmdir.bind(fsp);
    vi.spyOn(fsp, 'rmdir').mockImplementation(async (p: PathLike) => {
      if (p === orphan) {
        throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      }
      return realRmdir(p);
    });
    const warnings: string[] = [];

    const report = await sweepOrphanTempArtifacts(dest, 'meinesicherung_', {
      onWarning: (p) => warnings.push(p),
    });

    expect(warnings).toEqual([orphan]);
    expect(report.failed.map((f) => f.path)).toEqual([orphan]);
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
    ).resolves.toMatchObject({ removed: [], failed: [] });
  });
});

// ── CORE-20: a destination inside a source ─────────────────────────────────
// With the backup folder inside the folder being backed up, every run packed
// all previous archives into the new one — each backup roughly the size of all
// earlier ones combined.
describe('destination inside a source (CORE-20)', () => {
  it('never packs earlier artifacts from a destination nested in the source', async () => {
    const nestedDest = path.join(src, 'a', 'backups');
    await fsp.mkdir(nestedDest, { recursive: true });
    const previous = path.join(nestedDest, 'meinesicherung_20260904.zip');
    await fsp.writeFile(previous, 'PK previous backup');
    const errors: string[] = [];

    const result = await createBackup(
      [...inputs(), previous],
      options({ destDir: nestedDest, packed: true, format: 'zip' }),
      collectingCtx(errors),
    );

    expect(zipEntryNames(result.path).sort()).toEqual(['a/sub/one.txt', 'b/two.txt']);
    // Our own output is not a user file the run failed to read.
    expect(errors).toEqual([]);
  });

  it('excludes it through a symlinked spelling of the destination too', async () => {
    const nestedDest = path.join(src, 'a', 'backups');
    await fsp.mkdir(nestedDest, { recursive: true });
    const alias = path.join(tmp, 'dest-alias');
    try {
      await fsp.symlink(nestedDest, alias, 'dir');
    } catch {
      return; // no symlink privilege (Windows without developer mode)
    }
    const previous = path.join(nestedDest, 'old.zip');
    await fsp.writeFile(previous, 'PK previous backup');

    const result = await createBackup(
      [...inputs(), previous],
      options({ destDir: alias, packed: false }),
      ctx,
    );

    expect(fs.existsSync(path.join(result.path, 'a', 'backups'))).toBe(false);
  });
});

// Review 2026-11-12 #35: the pre-flight realpath-ed every input although the
// executor hands canonical paths, and the zip writer stat-ed every input a
// second time. On a NAS that is two SMB round trips per file, serially.
describe('createBackup pre-flight cost (#35)', () => {
  it('canonicalises per folder, measures each input once and lets the zip writer reuse it', async () => {
    const files: string[] = [];
    for (let d = 0; d < 5; d++) {
      for (let f = 0; f < 10; f++) {
        const file = path.join(src, 'a', `d${d}`, `f${f}.txt`);
        await fsp.mkdir(path.dirname(file), { recursive: true });
        await fsp.writeFile(file, `${d}-${f}`);
        files.push(file);
      }
    }
    const inputSet = new Set(files);
    const realpaths: string[] = [];
    const measured: string[] = [];
    const realRealpath = fsp.realpath.bind(fsp);
    const realStat = fsp.stat.bind(fsp);
    const realLstat = fsp.lstat.bind(fsp);
    vi.spyOn(fsp, 'realpath').mockImplementation(async (p, o) => {
      realpaths.push(String(p));
      return realRealpath(p, o);
    });
    vi.spyOn(fsp, 'stat').mockImplementation(async (p, o) => {
      if (inputSet.has(String(p))) measured.push(String(p));
      return realStat(p, o);
    });
    vi.spyOn(fsp, 'lstat').mockImplementation(async (p, o) => {
      if (inputSet.has(String(p))) measured.push(String(p));
      return realLstat(p, o);
    });

    const result = await createBackup(
      files,
      options({ packed: true, format: 'zip', sourceRoots: [path.join(src, 'a')] }),
      ctx,
    );

    expect(zipEntryNames(result.path)).toHaveLength(50);
    // Five folders, one root, the destination — never one per file.
    expect(realpaths.filter((p) => inputSet.has(p))).toEqual([]);
    expect(realpaths.length).toBeLessThanOrEqual(10);
    // Exactly one metadata call per input, from the pre-flight.
    expect(measured.length).toBe(50);
  });

  it('a leaf symlink into the destination is still excluded (CORE-20)', async () => {
    const nestedDest = path.join(src, 'a', 'backups');
    await fsp.mkdir(nestedDest, { recursive: true });
    const previous = path.join(nestedDest, 'old.zip');
    await fsp.writeFile(previous, 'PK previous backup');
    const link = path.join(src, 'a', 'looks-harmless.zip');
    try {
      await fsp.symlink(previous, link, 'file');
    } catch {
      return; // no symlink privilege (Windows without developer mode)
    }
    const errors: string[] = [];

    const result = await createBackup(
      [...inputs(), link],
      options({ destDir: nestedDest, packed: true, format: 'zip' }),
      collectingCtx(errors),
    );

    expect(zipEntryNames(result.path).sort()).toEqual(['a/sub/one.txt', 'b/two.txt']);
    expect(errors).toEqual([]);
  });
});

describe('findNestedBackupPaths (CORE-20 validator)', () => {
  it('flags a destination inside a source, and the same folder', () => {
    expect(findNestedBackupPaths(['/home/u/Dokumente'], '/home/u/Dokumente/Backups')).toEqual([
      { sourceRoot: '/home/u/Dokumente', destDir: '/home/u/Dokumente/Backups' },
    ]);
    expect(findNestedBackupPaths(['/home/u/Dokumente/'], '/home/u/Dokumente')).toHaveLength(1);
  });

  it('accepts siblings and look-alike prefixes', () => {
    expect(findNestedBackupPaths(['/home/u/Dokumente'], '/home/u/Dokumente-Backup')).toEqual([]);
    expect(findNestedBackupPaths(['/home/u/Dokumente'], '/mnt/usb/Backup')).toEqual([]);
    // A source INSIDE the destination does not make archives grow.
    expect(findNestedBackupPaths(['/mnt/usb/Backup/x'], '/mnt/usb/Backup')).toEqual([]);
  });

  it('compares Windows paths case-insensitively and across separators', () => {
    expect(
      findNestedBackupPaths(['C:\\Users\\Anna\\Documents'], 'c:/users/anna/documents/Sicherung'),
    ).toHaveLength(1);
    expect(findNestedBackupPaths(['C:\\Daten'], 'D:\\Daten\\Backup')).toEqual([]);
  });

  it('resolves dot segments before comparing', () => {
    expect(findNestedBackupPaths(['/data/src'], '/data/other/../src/bak')).toHaveLength(1);
  });
});

// 0.10.4 §A.3: the run row of a Sicherung says how many files went INTO the
// artifact. Counting the inputs would overstate it whenever a file was
// skipped, which is exactly the run a user needs the true number for.
describe('createBackup — files written (0.10.4)', () => {
  it('counts the files that went into a zip', async () => {
    const result = await createBackup(inputs(), options({ packed: true, format: 'zip' }), ctx);
    expect(result.files).toBe(2);
  });

  it('counts the files that went into a run folder', async () => {
    const result = await createBackup(inputs(), options(), ctx);
    expect(result.files).toBe(2);
  });

  it('counts the files that went into a .7z', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    if (!findSevenZip()) return; // no 7-Zip here — the e2e run covers it
    const result = await createBackup(inputs(), options({ packed: true, format: '7z' }), ctx);
    expect(result.files).toBe(2);
  });

  it('does not count an input that never reached the artifact', async () => {
    const missing = path.join(src, 'a', 'gone.txt');
    const result = await createBackup(
      [...inputs(), missing],
      options({ packed: true, format: 'zip' }),
      ctx,
    );
    expect(result.files).toBe(2);
  });
});

// ── 0.10.4 §B.3: a 7z backup reports a real, byte-weighted percent ─────────
describe('createBackup — 7z percent (B.3)', () => {
  async function randomFiles(dir: string, prefix: string, count: number): Promise<string[]> {
    await fsp.mkdir(dir, { recursive: true });
    const files: string[] = [];
    for (let i = 0; i < count; i++) {
      const file = path.join(dir, `${prefix}${i}.bin`);
      await fsp.writeFile(file, crypto.randomBytes(2_000_000));
      files.push(file);
    }
    return files;
  }

  it('reports a rising percent, weighted by bytes per source, ending at 100', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    if (!findSevenZip()) return;
    // a: 12 MB, b: 36 MB; group `a` is a quarter of the bytes. Under
    // different parents, so they are two invocations and the weighting
    // across them is what is tested (#133 merges sibling folders).
    const { roots: apart, files } = await separateParents();
    const a = await randomFiles(path.join(src, 'a'), 'a', 6);
    const b = await randomFiles(path.join(tmp, 'elsewhere', 'b'), 'b', 18);
    const seen: Array<{ percent: number; current: string | undefined }> = [];

    const result = await createBackup(
      [...files, ...a, ...b],
      options({
        packed: true,
        format: '7z',
        sourceRoots: apart,
        onPercent: (percent, current) => seen.push({ percent, current }),
      }),
      ctx,
    );

    // On the disk, complete, not just in the callback.
    const entries = await sevenZipEntryNames(result.path);
    expect(entries).toContain(path.join('a', 'a0.bin'));
    expect(entries).toContain(path.join('b', 'b17.bin'));

    const percents = seen.map((s) => s.percent);
    expect(percents.length).toBeGreaterThan(2);
    expect([...percents].sort((x, y) => x - y)).toEqual(percents);
    expect(percents.at(-1)).toBe(100);
    expect(percents.some((p) => p > 0 && p < 100)).toBe(true);
    // Weighted: while group `a` is packed the WHOLE backup is at most a
    // quarter done. Unweighted, 7-Zip's own 0-99 % for that group shows here.
    const duringA = seen.filter(
      (s) => s.current?.replace(/\\/g, '/').startsWith('a/') === true && s.percent < 100,
    );
    expect(duringA.length).toBeGreaterThan(0);
    for (const s of duringA) expect(s.percent).toBeLessThanOrEqual(25);
  }, 60_000);

  it('reports no percent for zip, nothing measures one', async () => {
    const seen: number[] = [];
    const result = await createBackup(
      inputs(),
      options({ packed: true, format: 'zip', onPercent: (percent) => seen.push(percent) }),
      ctx,
    );
    expect(fs.existsSync(result.path)).toBe(true);
    expect(seen).toEqual([]);
  });
});
