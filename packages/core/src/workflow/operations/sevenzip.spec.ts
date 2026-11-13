// ---------------------------------------------------------------------------
// SyncVault — 7-Zip driver tests
// ---------------------------------------------------------------------------
// The archive cases run against the REAL 7-Zip binary when one is on PATH
// (this dev host has /usr/bin/7z). They short-circuit only where no binary
// exists at all — an unsigned skip is better than a green test that never
// spawned anything.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  findSevenZip,
  findBundledSevenZip,
  appendGroupToArchive,
  parseSevenZipSkipped,
  SevenZipNotFoundError,
  SEVENZIP_MAX_BUFFER_BYTES,
} from './sevenzip.js';
import type { SevenZipProgress } from './sevenzip-progress.js';
import { SEVENZIP_LIST_FILE_NAME } from './backup-staging.js';

let tmp: string;

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'sv-7z-'));
});

afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
  // `restoreAllMocks` does NOT undo `stubGlobal`, and this config does not set
  // `unstubGlobals` — without this the stubbed `process` would leak into every
  // later case in this file.
  vi.unstubAllGlobals();
});

describe('findSevenZip', () => {
  it('prefers the bundled resource when it exists', () => {
    const bundled = path.join(tmp, process.platform === 'win32' ? '7za.exe' : '7za');
    fs.writeFileSync(bundled, '');
    vi.stubGlobal('process', { ...process, resourcesPath: tmp });
    expect(findSevenZip({})).toBe(bundled);
  });

  it('honours the SYNCVAULT_SEVENZIP_PATH override', () => {
    const custom = path.join(tmp, 'my7z');
    fs.writeFileSync(custom, '');
    expect(findSevenZip({ SYNCVAULT_SEVENZIP_PATH: custom })).toBe(custom);
  });

  it('ignores an override that points at nothing', () => {
    const bad = path.join(tmp, 'absent');
    const found = findSevenZip({ SYNCVAULT_SEVENZIP_PATH: bad });
    // Falls through to PATH — either a real binary or null, never the bad path.
    // `?? ''` because this env carries no PATH either, so `found` is null here
    // and `toContain` rejects null outright.
    expect(found).not.toBe(bad);
    expect(found ?? '').not.toContain('absent');
  });

  // ── M1 ────────────────────────────────────────────────────────────────
  // The bundled binary has to be reachable from a plain `node` process too.
  // `process.resourcesPath` exists ONLY under Electron, so before this the
  // Windows Service deployment could not see the signed, digest-pinned copy
  // at all and resolution fell through to `PATH`.
  it('finds the bundled binary through SYNCVAULT_RESOURCES_DIR (no Electron)', () => {
    const resources = path.join(tmp, 'resources');
    fs.mkdirSync(resources);
    const bundled = path.join(resources, process.platform === 'win32' ? '7za.exe' : '7z');
    fs.writeFileSync(bundled, '');
    // No `resourcesPath` anywhere — exactly what `node service-main.js` sees.
    expect(findBundledSevenZip({ SYNCVAULT_RESOURCES_DIR: resources })).toBe(bundled);
    expect(findSevenZip({ SYNCVAULT_RESOURCES_DIR: resources })).toBe(bundled);
  });

  it('finds the bundled binary next to process.execPath', () => {
    const home = path.join(tmp, 'app');
    const resources = path.join(home, 'resources');
    fs.mkdirSync(resources, { recursive: true });
    const bundled = path.join(resources, process.platform === 'win32' ? '7za.exe' : '7z');
    fs.writeFileSync(bundled, '');
    vi.stubGlobal('process', {
      ...process,
      resourcesPath: undefined,
      execPath: path.join(home, 'SyncVault'),
    });
    expect(findBundledSevenZip({})).toBe(bundled);
  });

  it('prefers the bundled copy over an explicit SYNCVAULT_SEVENZIP_PATH', () => {
    const resources = path.join(tmp, 'resources');
    fs.mkdirSync(resources);
    const bundled = path.join(resources, process.platform === 'win32' ? '7za.exe' : '7z');
    fs.writeFileSync(bundled, '');
    const other = path.join(tmp, 'other7z');
    fs.writeFileSync(other, '');
    expect(
      findSevenZip({ SYNCVAULT_RESOURCES_DIR: resources, SYNCVAULT_SEVENZIP_PATH: other }),
    ).toBe(bundled);
  });

  // ── M1, the security half ─────────────────────────────────────────────
  // The Windows Service runs as LocalSystem. A `PATH` scan there resolves
  // against the MACHINE PATH, so a non-admin who can write to any directory
  // on it plants a `7za.exe` and gets SYSTEM. Windows therefore refuses to
  // look at PATH at all: no bundled binary means SevenZipNotFoundError.
  it('never resolves a PATH-planted binary on Windows', () => {
    const planted = path.join(tmp, 'evil');
    fs.mkdirSync(planted);
    // BINARY_NAMES is captured at module load, so on a POSIX host the planted
    // name has to be a POSIX one. The branch under test is the PATH scan
    // itself, and that is what the stubbed platform selects.
    for (const name of ['7za.exe', '7z.exe', '7zz', '7z', '7za']) {
      fs.writeFileSync(path.join(planted, name), '');
    }
    // Sanity: without the platform stub this PATH *is* searched and found.
    expect(findSevenZip({ PATH: planted })).not.toBeNull();

    vi.stubGlobal('process', { ...process, platform: 'win32', resourcesPath: undefined });
    expect(findSevenZip({ PATH: planted })).toBeNull();
  });

  it('falls through to PATH when the override points at nothing', () => {
    // No argument: the real env, so PATH is searched.
    const real = findSevenZip();
    if (!real) return; // No 7-Zip on this host.

    const found = findSevenZip({
      SYNCVAULT_SEVENZIP_PATH: path.join(tmp, 'absent'),
      PATH: process.env['PATH'],
    });
    expect(found).toBe(real);
  });
});

describe('appendGroupToArchive', () => {
  it('throws SevenZipNotFoundError when the binary is missing', async () => {
    await expect(
      appendGroupToArchive('', path.join(tmp, 'a.7z'), { cwd: tmp, relativePaths: ['x.txt'] }),
    ).rejects.toBeInstanceOf(SevenZipNotFoundError);
  });

  // M2 / L4: the list file is newline-delimited, and POSIX filenames may
  // contain newlines. A `\n` splits one entry into two — the second is a path
  // 7-Zip cannot find, which fails the WHOLE group (exit 1) and so denies the
  // entire backup; an absolute fragment on a line WOULD be archived, pulling
  // a sibling of the source root into the artifact. The format cannot express
  // these, so they are refused rather than written and hoped for.
  // L5. 7-Zip writes a WARNING line per unreadable path to stderr and repeats
  // the whole list in a summary on stdout — ~163 bytes per entry on each
  // stream. At the old 8 MB ceiling, roughly 50 000 of them made Node kill
  // the child with "stdout maxBuffer length exceeded"; that error carries
  // `killed: true`, so the backup failed as SEVENZIP_KILLED — reported to the
  // user as a cancellation, for a reason nothing explains.
  //
  // Since B.3 the output is streamed: nothing is killed for its volume, and
  // stderr (where every skipped path is named) is kept up to
  // SEVENZIP_MAX_BUFFER_BYTES, so all 60 000 skips are still reported.
  it('survives a 7-Zip run whose output exceeds the old 8 MB ceiling', async () => {
    const binary = findSevenZip();
    if (!binary) return;
    expect(SEVENZIP_MAX_BUFFER_BYTES).toBeGreaterThan(8 * 1024 * 1024);

    fs.writeFileSync(path.join(tmp, 'real.txt'), 'a real file');
    // ~60 000 missing paths of ~110 bytes each: over 9 MB on stdout alone.
    const missing = Array.from({ length: 60_000 }, (_, i) => `${'m'.repeat(100)}${i}.txt`);

    const result = await appendGroupToArchive(binary, path.join(tmp, 'noisy.7z'), {
      cwd: tmp,
      relativePaths: ['real.txt', ...missing],
    });

    // 7-Zip exits 1 on the missing paths — a WARNING (CORE-6), reported per
    // file. What must NOT happen is a buffer kill.
    expect(result.skipped).toHaveLength(missing.length);
    expect(result.skipped).not.toContain('real.txt');
    // And the archive holding the one readable file really was written.
    expect(fs.existsSync(path.join(tmp, 'noisy.7z'))).toBe(true);
  }, 60_000);

  // Review 2026-11-12 #102: without -ssw, 7-Zip on Windows opens its inputs
  // with read sharing only, so a file another program holds open for writing
  // (an active log, an Access database in shared mode) was skipped by every
  // 7z Sicherung, while the zip/tar writers and the pre-flight read it fine.
  it('asks 7-Zip to read files other programs have open for writing (-ssw)', async () => {
    if (process.platform === 'win32') return; // the fake binary is a shell script
    const argvFile = path.join(tmp, 'argv.txt');
    const fake = path.join(tmp, 'fake7z.sh');
    await fsp.writeFile(fake, `#!/bin/sh\nfor a in "$@"; do echo "$a"; done > '${argvFile}'\n`);
    await fsp.chmod(fake, 0o755);
    const archive = path.join(tmp, 'shared.7z');

    await appendGroupToArchive(fake, archive, { cwd: tmp, relativePaths: ['x.txt'] });

    const argv = (await fsp.readFile(argvFile, 'utf8')).split('\n');
    expect(argv).toContain('-ssw');
    // A switch: before the archive path, not read as a file name after it.
    expect(argv.indexOf('-ssw')).toBeLessThan(argv.indexOf(archive));
  });

  it('refuses a relative path containing a line break', async () => {
    await expect(
      appendGroupToArchive(process.execPath, path.join(tmp, 'a.7z'), {
        cwd: tmp,
        relativePaths: ['ok.txt', 'two\nlines.txt'],
      }),
    ).rejects.toMatchObject({ code: 'SEVENZIP_UNSAFE_PATH' });

    await expect(
      appendGroupToArchive(process.execPath, path.join(tmp, 'a.7z'), {
        cwd: tmp,
        relativePaths: ['carriage\rreturn.txt'],
      }),
    ).rejects.toMatchObject({ code: 'SEVENZIP_UNSAFE_PATH' });

    // Nothing was spawned and nothing was written.
    expect(fs.existsSync(path.join(tmp, 'a.7z'))).toBe(false);
  });

  it('refuses an absolute path in the list file', async () => {
    await expect(
      appendGroupToArchive(process.execPath, path.join(tmp, 'a.7z'), {
        cwd: tmp,
        relativePaths: [path.join(tmp, 'elsewhere.txt')],
      }),
    ).rejects.toMatchObject({ code: 'SEVENZIP_UNSAFE_PATH' });
  });

  it('refuses a relative path that climbs out of the group cwd', async () => {
    // The absolute guard above and this one close the same hole from two
    // sides: entry names come from the WORKING DIRECTORY, so `../sibling`
    // archives a file outside the source group just as surely as an absolute
    // path does — and then restores to a place the user never backed up from.
    // `createBackup` only ever passes `path.relative(root, file)` for files
    // under `root`, so this is the backstop the module's header promises for
    // any other caller.
    for (const climb of ['../sibling.txt', 'sub/../../up.txt', '..']) {
      await expect(
        appendGroupToArchive(process.execPath, path.join(tmp, 'a.7z'), {
          cwd: tmp,
          relativePaths: ['ok.txt', climb],
        }),
        climb,
      ).rejects.toMatchObject({ code: 'SEVENZIP_UNSAFE_PATH' });
    }

    // A `..` INSIDE a name is a perfectly ordinary filename and must pass.
    // Refusing it would drop real files out of a backup, which is the failure
    // this whole module is built to avoid.
    await expect(
      appendGroupToArchive('/definitely/not/a/binary', path.join(tmp, 'a.7z'), {
        cwd: tmp,
        relativePaths: ['weird..name.txt', 'dir..with..dots/file.txt'],
      }),
    ).rejects.toMatchObject({ code: 'SEVENZIP_NOT_FOUND' });

    expect(fs.existsSync(path.join(tmp, 'a.7z'))).toBe(false);
  });

  it('creates an archive whose entry names come from the group cwd', async () => {
    // No argument: the real env, so PATH is searched. `findSevenZip({})`
    // would hand it an empty PATH and silently skip this test everywhere.
    const binary = findSevenZip();
    if (!binary) return; // No 7-Zip on this host — covered by the e2e run instead.

    await fsp.mkdir(path.join(tmp, 'src', 'a', 'sub'), { recursive: true });
    await fsp.writeFile(path.join(tmp, 'src', 'a', 'sub', 'f.txt'), 'hello');

    const archive = path.join(tmp, 'out.7z');
    await appendGroupToArchive(binary, archive, {
      cwd: path.join(tmp, 'src'),
      relativePaths: [path.join('a', 'sub', 'f.txt')],
    });

    expect(fs.existsSync(archive)).toBe(true);
    // Listing must show the path relative to cwd, not the absolute path.
    // `-ba` drops 7-Zip's banner/header block, which would otherwise echo the
    // archive's own absolute path (inside `tmp`) and defeat the assertion.
    const { execFileSync } = await import('node:child_process');
    const listing = execFileSync(binary, ['l', '-ba', archive], { encoding: 'utf8' });
    expect(listing).toContain(path.join('a', 'sub', 'f.txt'));
    expect(listing).not.toContain(tmp);
  });

  it('writes the list file into listDir under its fixed name and removes it by name (S-3)', async () => {
    const binary = findSevenZip();
    if (!binary) return; // No 7-Zip on this host — covered by the e2e run instead.
    await fsp.mkdir(path.join(tmp, 'src'), { recursive: true });
    await fsp.writeFile(path.join(tmp, 'src', 'f.txt'), 'hello');
    const listDir = path.join(tmp, 'private');
    await fsp.mkdir(listDir, { mode: 0o700 });
    const written: string[] = [];
    const realWrite = fsp.writeFile.bind(fsp);
    vi.spyOn(fsp, 'writeFile').mockImplementation(async (file, data, opts) => {
      if (typeof file === 'string') written.push(file);
      return realWrite(file, data, opts);
    });
    const mkdtemp = vi.spyOn(fsp, 'mkdtemp');

    await appendGroupToArchive(
      binary,
      path.join(tmp, 'out.7z'),
      { cwd: path.join(tmp, 'src'), relativePaths: ['f.txt'] },
      { listDir },
    );

    expect(written).toEqual([path.join(listDir, SEVENZIP_LIST_FILE_NAME)]);
    expect(mkdtemp).not.toHaveBeenCalled();
    expect(fs.readdirSync(listDir)).toEqual([]);
  });

  it('appends a second group to the same archive', async () => {
    const binary = findSevenZip();
    if (!binary) return;

    await fsp.mkdir(path.join(tmp, 'src', 'a'), { recursive: true });
    await fsp.mkdir(path.join(tmp, 'src', 'b'), { recursive: true });
    await fsp.writeFile(path.join(tmp, 'src', 'a', 'one.txt'), '1');
    await fsp.writeFile(path.join(tmp, 'src', 'b', 'two.txt'), '2');

    const archive = path.join(tmp, 'out.7z');
    const cwd = path.join(tmp, 'src');
    await appendGroupToArchive(binary, archive, {
      cwd,
      relativePaths: [path.join('a', 'one.txt')],
    });
    await appendGroupToArchive(binary, archive, {
      cwd,
      relativePaths: [path.join('b', 'two.txt')],
    });

    const { execFileSync } = await import('node:child_process');
    const listing = execFileSync(binary, ['l', '-ba', archive], { encoding: 'utf8' });
    expect(listing).toContain('one.txt');
    expect(listing).toContain('two.txt');
  });

  it('does nothing (and does not spawn) for an empty group', async () => {
    const binary = findSevenZip();
    if (!binary) return;

    const archive = path.join(tmp, 'empty.7z');
    await appendGroupToArchive(binary, archive, { cwd: tmp, relativePaths: [] });
    expect(fs.existsSync(archive)).toBe(false);
  });

  it('reports a fatal 7-Zip failure (exit 2) loudly', async () => {
    const binary = findSevenZip();
    if (!binary) return;

    await fsp.writeFile(path.join(tmp, 'in.txt'), 'x');
    await fsp.writeFile(path.join(tmp, 'not-a-dir'), 'a FILE where the archive folder should be');
    // The archive cannot be created at all — a destination fault, not a
    // skipped input. That stays a hard failure.
    await expect(
      appendGroupToArchive(binary, path.join(tmp, 'not-a-dir', 'bad.7z'), {
        cwd: tmp,
        relativePaths: ['in.txt'],
      }),
    ).rejects.toMatchObject({ code: 'SEVENZIP_FAILED' });
  });

  // ── CORE-6: exit code 1 is 7-Zip's WARNING, not a failure ────────────────
  // One file another process holds locked (Outlook's .pst, an open database)
  // made 7-Zip exit 1 and the whole Sicherung fail. 7-Zip had written every
  // other file; it was telling us about the skipped ones. Those come back as
  // per-file skips the caller routes to `onFileError`.
  it('returns the skipped list entries instead of failing on exit 1', async () => {
    const binary = findSevenZip();
    if (!binary) return;

    await fsp.mkdir(path.join(tmp, 'g', 'sub dir'), { recursive: true });
    await fsp.writeFile(path.join(tmp, 'g', 'ok.txt'), 'ok');
    await fsp.writeFile(path.join(tmp, 'g', 'sub dir', 'ä x.txt'), 'umlaut');

    const archive = path.join(tmp, 'warn.7z');
    const result = await appendGroupToArchive(binary, archive, {
      cwd: tmp,
      relativePaths: ['g/ok.txt', 'g/missing.txt', path.join('g', 'sub dir', 'ä x.txt')],
    });

    expect(result.skipped).toEqual(['g/missing.txt']);
    expect(result.warning).toMatch(/missing\.txt/);
    const { execFileSync } = await import('node:child_process');
    const listing = execFileSync(binary, ['l', '-ba', archive], { encoding: 'utf8' });
    expect(listing).toContain('ok.txt');
    expect(listing).toContain('ä x.txt');
  });

  it('reports a clean run as no skips and no warning', async () => {
    const binary = findSevenZip();
    if (!binary) return;

    await fsp.writeFile(path.join(tmp, 'clean.txt'), 'c');
    const result = await appendGroupToArchive(binary, path.join(tmp, 'clean.7z'), {
      cwd: tmp,
      relativePaths: ['clean.txt'],
    });
    expect(result).toEqual({ skipped: [], warning: null });
  });

  it('matches unreadable paths 7-Zip names in its own output, not substrings', () => {
    // 7-Zip prints a skipped path on a line of its own (stderr) and as
    // "<path> : <reason>" (stdout summary). A listed name that merely
    // appears INSIDE another line must not be reported as skipped.
    const output = [
      'WARNING: errno=13 : Permission denied',
      'a/locked.txt',
      '',
      'a/b.txt : errno=2 : No such file or directory',
      'Creating archive: a/ok.txt.7z',
    ].join('\n');
    expect(
      parseSevenZipSkipped(output, ['a/locked.txt', 'a/b.txt', 'a/ok.txt', 'a/fine.txt']),
    ).toEqual(['a/locked.txt', 'a/b.txt']);
  });

  it('matches Windows-style backslash output against the list entries', () => {
    const output = 'WARNING: The process cannot access the file\r\nfotos\\2026\\a.jpg\r\n';
    expect(parseSevenZipSkipped(output, [path.join('fotos', '2026', 'a.jpg')])).toEqual([
      path.join('fotos', '2026', 'a.jpg'),
    ]);
  });

  // ── IMPORTANT 11: the child process is killable ──────────────────────────
  //
  // `execFileAsync` was called with `cwd` and `maxBuffer` only: no timeout and
  // no signal. A wedged network share or a hung 7-Zip blocked the step, and
  // the whole run, forever, with no way to kill it short of restarting the
  // process — and the Stop button, once it worked at all, could not reach
  // INTO the invocation.

  it('kills the child and reports it when the signal aborts', async () => {
    const binary = findSevenZip();
    if (!binary) return;

    await fsp.mkdir(path.join(tmp, 'sig'), { recursive: true });
    await fsp.writeFile(path.join(tmp, 'sig', 'f.txt'), 'x');

    // Already aborted: `execFile` refuses to let the child run at all, which
    // is the same code path a mid-run abort takes and is fully deterministic.
    const controller = new AbortController();
    controller.abort();

    await expect(
      appendGroupToArchive(
        binary,
        path.join(tmp, 'aborted.7z'),
        { cwd: path.join(tmp, 'sig'), relativePaths: ['f.txt'] },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ code: 'SEVENZIP_KILLED' });
  });

  it('kills the child when it outlives the timeout', async () => {
    const binary = findSevenZip();
    if (!binary) return;

    await fsp.mkdir(path.join(tmp, 'slow'), { recursive: true });
    await fsp.writeFile(path.join(tmp, 'slow', 'f.txt'), 'x');

    // 1 ms is shorter than a process spawn, so this fires every time. The
    // real default is six hours (SEVENZIP_TIMEOUT_MS) — long enough that no
    // legitimate archive hits it.
    await expect(
      appendGroupToArchive(
        binary,
        path.join(tmp, 'slow.7z'),
        { cwd: path.join(tmp, 'slow'), relativePaths: ['f.txt'] },
        { timeoutMs: 1 },
      ),
    ).rejects.toMatchObject({ code: 'SEVENZIP_KILLED' });
  });

  // ── Why this module deletes nothing on failure ───────────────────────────
  // A MIXED group — one readable file plus one unreadable path — makes 7-Zip
  // exit 1, the SAME exit code as a total failure, while still writing a real,
  // listable archive containing the file it could read. Any "clean up the
  // failed archive" logic here would therefore throw away successfully packed
  // data on a single unreadable file, which is precisely what CLAUDE.md ("per-
  // file errors should not abort the entire job") and Sicherung §9 (log the
  // unreadable file, continue the backup) forbid.
  //
  // Artifact lifetime belongs one layer up: `createBackup` packs to
  // `<target>.tmp` and renames on success, removing the `.tmp` in its catch.
  // One owner, and it is not this module. Do not reinstate a delete here.
  it('leaves a partially successful archive on disk when one path in the group is unreadable', async () => {
    const binary = findSevenZip();
    if (!binary) return;

    await fsp.mkdir(path.join(tmp, 'src'), { recursive: true });
    await fsp.writeFile(path.join(tmp, 'src', 'good.txt'), 'real content');

    const archive = path.join(tmp, 'mixed.7z');
    const result = await appendGroupToArchive(binary, archive, {
      cwd: path.join(tmp, 'src'),
      relativePaths: ['good.txt', 'missing.txt'],
    });
    expect(result.skipped).toEqual(['missing.txt']);

    // The archive 7-Zip produced must survive this module untouched, with the
    // readable file still in it.
    expect(fs.existsSync(archive)).toBe(true);
    const { execFileSync } = await import('node:child_process');
    expect(execFileSync(binary, ['l', '-ba', archive], { encoding: 'utf8' })).toContain('good.txt');
  });

  it('leaves an already-existing archive intact when an append fails', async () => {
    const binary = findSevenZip();
    if (!binary) return;

    await fsp.mkdir(path.join(tmp, 'src'), { recursive: true });
    await fsp.writeFile(path.join(tmp, 'src', 'one.txt'), '1');
    const archive = path.join(tmp, 'out.7z');
    const cwd = path.join(tmp, 'src');
    await appendGroupToArchive(binary, archive, { cwd, relativePaths: ['one.txt'] });

    const result = await appendGroupToArchive(binary, archive, {
      cwd,
      relativePaths: ['does-not-exist.txt'],
    });
    expect(result.skipped).toEqual(['does-not-exist.txt']);

    // The cleanup must never destroy groups that were already archived.
    expect(fs.existsSync(archive)).toBe(true);
    const { execFileSync } = await import('node:child_process');
    expect(execFileSync(binary, ['l', '-ba', archive], { encoding: 'utf8' })).toContain('one.txt');
  });
});

// ── 0.10.4 §B.3: -bsp1 progress, streamed ──────────────────────────────────
// `-bd` printed no progress at all, so a Sicherung packing for an hour showed a
// card frozen at its last file count. The run is now streamed: frames go to
// `onProgress`, and only bounded tails of the output are kept.
describe('appendGroupToArchive — streamed progress (B.3)', () => {
  /** Random bytes, so 7-Zip cannot compress them away and prints several frames. */
  async function randomGroup(dir: string, count: number, bytes: number): Promise<string[]> {
    await fsp.mkdir(path.join(tmp, dir), { recursive: true });
    const relativePaths: string[] = [];
    for (let i = 0; i < count; i++) {
      const rel = `${dir}/f${i}.bin`;
      await fsp.writeFile(path.join(tmp, rel), crypto.randomBytes(bytes));
      relativePaths.push(rel);
    }
    return relativePaths;
  }

  it('reports -bsp1 frames while packing, naming only listed entries', async () => {
    const binary = findSevenZip();
    if (!binary) return;
    const relativePaths = await randomGroup('p', 8, 2_000_000);
    const frames: SevenZipProgress[] = [];
    const archive = path.join(tmp, 'progress.7z');

    const result = await appendGroupToArchive(
      binary,
      archive,
      { cwd: tmp, relativePaths },
      { onProgress: (p) => frames.push(p) },
    );

    expect(result).toEqual({ skipped: [], warning: null });
    const { execFileSync } = await import('node:child_process');
    expect(execFileSync(binary, ['l', '-ba', archive], { encoding: 'utf8' })).toContain(
      path.join('p', 'f7.bin'),
    );
    expect(frames.length).toBeGreaterThan(0);
    const percents = frames.map((f) => f.percent);
    expect([...percents].sort((a, b) => a - b)).toEqual(percents);
    expect(percents.every((p) => p >= 0 && p <= 100)).toBe(true);
    for (const f of frames) {
      if (f.current !== undefined) expect(relativePaths).toContain(f.current.replace(/\\/g, '/'));
    }
  }, 60_000);

  it('keeps the progress frames out of the warning text', async () => {
    const binary = findSevenZip();
    if (!binary) return;
    const relativePaths = await randomGroup('w', 3, 2_000_000);

    const result = await appendGroupToArchive(binary, path.join(tmp, 'warn.7z'), {
      cwd: tmp,
      relativePaths: [...relativePaths, 'w/missing.txt'],
    });

    expect(result.skipped).toEqual(['w/missing.txt']);
    expect(result.warning).toMatch(/missing\.txt/);
    expect(result.warning).not.toContain('\b');
  }, 60_000);

  it('kills 7-Zip when the signal aborts while it is packing', async () => {
    const binary = findSevenZip();
    if (!binary) return;
    const relativePaths = await randomGroup('k', 8, 3_000_000);
    const controller = new AbortController();

    await expect(
      appendGroupToArchive(
        binary,
        path.join(tmp, 'killed.7z'),
        { cwd: tmp, relativePaths },
        { signal: controller.signal, onProgress: () => controller.abort() },
      ),
    ).rejects.toMatchObject({ code: 'SEVENZIP_KILLED' });
  }, 60_000);

  it('stops 7-Zip and fails the call when the progress callback throws', async () => {
    const binary = findSevenZip();
    if (!binary) return;
    const relativePaths = await randomGroup('t', 8, 3_000_000);

    await expect(
      appendGroupToArchive(
        binary,
        path.join(tmp, 'thrown.7z'),
        { cwd: tmp, relativePaths },
        {
          onProgress: () => {
            throw new Error('progress sink broke');
          },
        },
      ),
    ).rejects.toThrow('progress sink broke');
  }, 60_000);
});
