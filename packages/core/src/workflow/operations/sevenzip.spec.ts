// ---------------------------------------------------------------------------
// SyncVault — 7-Zip driver tests
// ---------------------------------------------------------------------------
// The archive cases run against the REAL 7-Zip binary when one is on PATH
// (this dev host has /usr/bin/7z). They short-circuit only where no binary
// exists at all — an unsigned skip is better than a green test that never
// spawned anything.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findSevenZip, appendGroupToArchive, SevenZipNotFoundError } from './sevenzip.js';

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

  it('reports a 7-Zip failure loudly', async () => {
    const binary = findSevenZip();
    if (!binary) return;

    const archive = path.join(tmp, 'bad.7z');
    // The listed path does not exist — 7-Zip exits non-zero.
    await expect(
      appendGroupToArchive(binary, archive, {
        cwd: tmp,
        relativePaths: ['does-not-exist.txt'],
      }),
    ).rejects.toMatchObject({ code: 'SEVENZIP_FAILED' });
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
    await expect(
      appendGroupToArchive(binary, archive, {
        cwd: path.join(tmp, 'src'),
        relativePaths: ['good.txt', 'missing.txt'],
      }),
    ).rejects.toMatchObject({ code: 'SEVENZIP_FAILED' });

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

    await expect(
      appendGroupToArchive(binary, archive, { cwd, relativePaths: ['does-not-exist.txt'] }),
    ).rejects.toMatchObject({ code: 'SEVENZIP_FAILED' });

    // The cleanup must never destroy groups that were already archived.
    expect(fs.existsSync(archive)).toBe(true);
    const { execFileSync } = await import('node:child_process');
    expect(execFileSync(binary, ['l', '-ba', archive], { encoding: 'utf8' })).toContain('one.txt');
  });
});
