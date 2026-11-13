// ---------------------------------------------------------------------------
// createBackup — review 2026-11-12 round 3 (#20, #21, #66, #68)
// ---------------------------------------------------------------------------
// Real temp folders; every test checks the destination on disk.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBackup, groupFilesByRoot } from './backup.js';
import { findSevenZip } from './sevenzip.js';
import type { BackupIoContext } from './backup.js';

let tmp: string;
let src: string;
let dest: string;

const AT = new Date(2026, 8, 5, 3, 0, 0);
const RUN_FOLDER = 'meinesicherung_20260905';

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'sv-backup-r3-'));
  src = path.join(tmp, 'src');
  dest = path.join(tmp, 'dest');
  await fsp.mkdir(src, { recursive: true });
  await fsp.mkdir(dest, { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fsp.rm(tmp, { recursive: true, force: true });
});

function options(
  over: Partial<Parameters<typeof createBackup>[1]> = {},
): Parameters<typeof createBackup>[1] {
  return {
    destDir: dest,
    nameTemplate: 'meinesicherung_%YYYY%MM%DD',
    packed: false,
    format: '7z',
    sourceRoots: [src],
    now: AT,
    ...over,
  };
}

async function makeFiles(n: number): Promise<string[]> {
  const files: string[] = [];
  for (let i = 0; i < n; i++) {
    const file = path.join(src, `d${i % 4}`, `f${String(i).padStart(2, '0')}.txt`);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, `inhalt ${i}`);
    files.push(file);
  }
  return files;
}

function ctxWith(over: Partial<BackupIoContext> = {}): BackupIoContext {
  return { onFileError: () => true, existsInLedger: () => false, ...over };
}

/** The file below the published run folder for a source file. */
function inRunFolder(file: string): string {
  return path.join(dest, RUN_FOLDER, 'src', path.relative(src, file));
}

function destEntries(): string[] {
  return fs.readdirSync(dest).sort();
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ── #20: the unpacked Sicherung copies several files at once ───────────────
describe('unpacked Sicherung copies in parallel (review 2026-11-12 #20)', () => {
  function trackCopies(failAt?: { file: string; err: Error }): {
    max: () => number;
    started: string[];
  } {
    let inFlight = 0;
    let max = 0;
    const started: string[] = [];
    const real = fsp.copyFile.bind(fsp);
    vi.spyOn(fsp, 'copyFile').mockImplementation(async (from, to, mode) => {
      started.push(String(from));
      inFlight++;
      max = Math.max(max, inFlight);
      try {
        await sleep(15);
        if (failAt !== undefined && String(from) === failAt.file) throw failAt.err;
        return await real(from, to, mode);
      } finally {
        inFlight--;
      }
    });
    return { max: () => max, started };
  }

  it('keeps 4 copies in flight and publishes every file with its bytes', async () => {
    const files = await makeFiles(40);
    const tracked = trackCopies();
    const indices: number[] = [];

    const result = await createBackup(
      files,
      options(),
      ctxWith({ onFile: (_f, index) => indices.push(index) }),
    );

    expect(tracked.max()).toBe(4);
    expect(result.path).toBe(path.join(dest, RUN_FOLDER));
    for (const [i, file] of files.entries()) {
      expect(fs.readFileSync(inRunFolder(file), 'utf8')).toBe(`inhalt ${i}`);
    }
    expect(destEntries()).toEqual([RUN_FOLDER]);
    expect(indices).toEqual(files.map((_f, i) => i));
  });

  it('a destination failure stops dispatch, waits for the copies in flight, and leaves nothing', async () => {
    const files = await makeFiles(40);
    const failing = files[9] ?? '';
    const tracked = trackCopies({
      file: failing,
      err: Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }),
    });
    const errors: string[] = [];

    await expect(
      createBackup(files, options(), ctxWith({ onFileError: (f) => (errors.push(f), true) })),
    ).rejects.toMatchObject({ code: 'BACKUP_WRITE_FAILED' });

    // The source is fine, so the destination is the suspect: never a skip.
    expect(errors).toEqual([]);
    expect(tracked.started.length).toBeLessThanOrEqual(9 + 4);
    expect(destEntries()).toEqual([]);
    await sleep(50);
    expect(destEntries()).toEqual([]);
  });

  it('a Stop during the copies ends the run and removes the run folder', async () => {
    const files = await makeFiles(40);
    const tracked = trackCopies();
    const controller = new AbortController();

    await expect(
      createBackup(
        files,
        options(),
        ctxWith({
          signal: controller.signal,
          onFile: (_f, index) => {
            if (index === 5) controller.abort();
          },
        }),
      ),
    ).rejects.toMatchObject({ code: 'BACKUP_ABORTED' });

    expect(tracked.started.length).toBeLessThanOrEqual(6 + 3);
    expect(destEntries()).toEqual([]);
  });
});

// ── Review of fix run 4: the worker pool settles before any cleanup ───────
describe('unpacked Sicherung: a stop reason never races copies in flight', () => {
  it('an onFile listener that throws ends the run after the copies in flight settle', async () => {
    const files = await makeFiles(40);
    let inFlight = 0;
    const real = fsp.copyFile.bind(fsp);
    vi.spyOn(fsp, 'copyFile').mockImplementation(async (from, to, mode) => {
      inFlight++;
      try {
        await sleep(20);
        return await real(from, to, mode);
      } finally {
        inFlight--;
      }
    });

    await expect(
      createBackup(
        files,
        options(),
        ctxWith({
          onFile: (_f, index) => {
            if (index === 5) throw new Error('listener failed');
          },
        }),
      ),
    ).rejects.toThrow('listener failed');

    expect(inFlight).toBe(0);
    await sleep(80);
    expect(destEntries()).toEqual([]);
  });

  it('a Stop while a failed copy re-reads its source is honoured', async () => {
    const files = await makeFiles(3);
    const failing = files[1] ?? '';
    const controller = new AbortController();
    let probing = false;
    const realCopy = fsp.copyFile.bind(fsp);
    vi.spyOn(fsp, 'copyFile').mockImplementation(async (from, to, mode) => {
      if (String(from) === failing) {
        probing = true;
        throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      }
      return realCopy(from, to, mode);
    });
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (p, flags, mode) => {
      if (probing && String(p) === failing) {
        // An endless (multi-GB, slow) source: every read returns data.
        return {
          // A regular file: the judgement asks the handle, not the path (#6).
          stat: async () => ({ isFile: () => true }),
          read: async (buf: Buffer) => {
            controller.abort();
            await sleep(1);
            return { bytesRead: buf.length, buffer: buf };
          },
          close: async () => undefined,
        } as unknown as Awaited<ReturnType<typeof fsp.open>>;
      }
      return realOpen(p, flags, mode);
    });

    await expect(
      createBackup(files, options(), ctxWith({ signal: controller.signal })),
    ).rejects.toMatchObject({ code: 'BACKUP_ABORTED' });
    expect(destEntries()).toEqual([]);
  }, 5000);
});

// ── Security review 2026-11-13 #6: a linked source is judged by its bytes ──
// The pre-flight follows links; the failure judgement used lstat, so a
// source that is a link to a readable file read as "unreadable" and a
// DESTINATION failure became a source skip — a short run folder, published.
describe('unpacked Sicherung: a linked source and a failing destination (#6)', () => {
  it('fails with BACKUP_WRITE_FAILED and records nothing', async () => {
    const files = await makeFiles(3);
    const target = path.join(tmp, 'outside.txt');
    await fsp.writeFile(target, 'linked bytes');
    const link = path.join(src, 'link.txt');
    await fsp.symlink(target, link);
    const real = fsp.copyFile.bind(fsp);
    vi.spyOn(fsp, 'copyFile').mockImplementation(async (from, to, mode) => {
      if (String(from) === link) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return real(from, to, mode);
    });
    const errors: string[] = [];

    await expect(
      createBackup(
        [...files, link],
        options(),
        ctxWith({ onFileError: (f) => (errors.push(f), true) }),
      ),
    ).rejects.toMatchObject({ code: 'BACKUP_WRITE_FAILED' });

    expect(errors).toEqual([]);
    expect(destEntries()).toEqual([]);
    expect(fs.readFileSync(target, 'utf8')).toBe('linked bytes');
  });
});

// ── #66: a source that vanishes after the pre-flight is a skip ────────────
describe('unpacked Sicherung: a source gone after the pre-flight (review 2026-11-12 #66)', () => {
  it('is reported as skipped, and the run folder holds the other files', async () => {
    const files = await makeFiles(3);
    const gone = files[1] ?? '';
    const skipped: Array<{ file: string; code: unknown }> = [];

    const result = await createBackup(
      files,
      options(),
      ctxWith({
        onFile: (f) => {
          if (f === files[0]) fs.rmSync(gone);
        },
        onFileError: (f, err) => {
          skipped.push({ file: f, code: (err as { code?: unknown }).code });
          return true;
        },
      }),
    );

    expect(skipped).toEqual([{ file: gone, code: 'BACKUP_SOURCE_SKIPPED' }]);
    expect(fs.existsSync(inRunFolder(files[0] ?? ''))).toBe(true);
    expect(fs.existsSync(inRunFolder(files[2] ?? ''))).toBe(true);
    expect(fs.existsSync(inRunFolder(gone))).toBe(false);
    expect(result.path).toBe(path.join(dest, RUN_FOLDER));
    expect(destEntries()).toEqual([RUN_FOLDER]);
  });

  it('a refused skip still fails the run and removes the folder', async () => {
    const files = await makeFiles(3);
    const gone = files[1] ?? '';
    let preflightDone = false;
    await expect(
      createBackup(
        files,
        options(),
        ctxWith({
          onFile: (f) => {
            preflightDone = true;
            if (f === files[0]) fs.rmSync(gone);
          },
          onFileError: () => !preflightDone,
        }),
      ),
    ).rejects.toMatchObject({ code: 'BACKUP_SOURCE_SKIPPED' });
    expect(destEntries()).toEqual([]);
  });

  it('every source gone is an empty backup, not a published folder', async () => {
    const files = await makeFiles(2);
    await expect(
      createBackup(
        files,
        options(),
        ctxWith({
          onFile: (_f, index) => {
            if (index === 0) for (const f of files) fs.rmSync(f, { force: true });
          },
        }),
      ),
    ).rejects.toMatchObject({ code: 'BACKUP_NO_FILES' });
    expect(destEntries()).toEqual([]);
  });
});

// ── #21: the pre-flight probes several inputs at once ─────────────────────
describe('Sicherung pre-flight runs in parallel, reports in input order (review 2026-11-12 #21)', () => {
  function trackOpens(inputs: ReadonlySet<string>): () => number {
    let inFlight = 0;
    let max = 0;
    const real = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (p, flags, mode) => {
      if (!inputs.has(String(p)) || flags !== 'r') return real(p, flags, mode);
      inFlight++;
      max = Math.max(max, inFlight);
      try {
        await sleep(5);
        return await real(p, flags, mode);
      } finally {
        inFlight--;
      }
    });
    return () => max;
  }

  it('opens several inputs at once, never more than the pool width', async () => {
    const files = await makeFiles(64);
    const max = trackOpens(new Set(files));
    await createBackup(files, options({ packed: true, format: 'zip' }), ctxWith());
    expect(max()).toBeGreaterThan(1);
    expect(max()).toBeLessThanOrEqual(16);
  });

  it('reports unreadable inputs in input order and keeps the order of the rest', async () => {
    const files = await makeFiles(48);
    const dir = files[10] ?? '';
    const missing = files[40] ?? '';
    fs.rmSync(dir);
    fs.mkdirSync(dir);
    fs.rmSync(missing);
    const errors: string[] = [];
    const seen: string[] = [];

    await createBackup(
      files,
      options(),
      ctxWith({
        onFileError: (f) => (errors.push(f), true),
        onFile: (f) => seen.push(f),
      }),
    );

    expect(errors).toEqual([dir, missing]);
    expect(seen).toEqual(files.filter((f) => f !== dir && f !== missing));
  });

  it('a refused error fails the run before anything is written', async () => {
    const files = await makeFiles(20);
    fs.rmSync(files[10] ?? '');
    await expect(
      createBackup(files, options(), ctxWith({ onFileError: () => false })),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(destEntries()).toEqual([]);
  });

  it('a Stop during the pre-flight ends it without starting further opens', async () => {
    const files = await makeFiles(64);
    const inputs = new Set(files);
    const controller = new AbortController();
    let opened = 0;
    let afterAbort = 0;
    const real = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (p, flags, mode) => {
      if (inputs.has(String(p)) && flags === 'r') {
        if (controller.signal.aborted) afterAbort++;
        opened++;
        if (opened === 8) controller.abort();
        await sleep(5);
      }
      return real(p, flags, mode);
    });
    await expect(
      createBackup(files, options(), ctxWith({ signal: controller.signal })),
    ).rejects.toMatchObject({ code: 'BACKUP_ABORTED' });
    expect(afterAbort).toBe(0);
    expect(destEntries()).toEqual([]);
  });
});

// ── #68: the 7z staging tree ───────────────────────────────────────────────
describe('7z Sicherung group names (review 2026-11-12 #68)', () => {
  it('a filesystem root gets a real group name, never "_"', () => {
    const root = path.parse(process.cwd()).root;
    const groups = groupFilesByRoot([path.join(root, 'x.txt')], [root]);
    const names = [...groups.keys()];
    expect(names).toHaveLength(1);
    expect(names[0]).not.toBe('_');
    expect(names[0]).toMatch(process.platform === 'win32' ? /^[A-Z]$/ : /^root$/);
  });
});

describe('7z Sicherung of two same-named folders (review 2026-11-12 #68)', () => {
  const hasSevenZip = findSevenZip() !== null;
  const it7z = hasSevenZip ? it : it.skip;

  async function twoDatenFolders(): Promise<{ roots: string[]; files: string[] }> {
    const a = path.join(tmp, 'a', 'Daten');
    const b = path.join(tmp, 'b', 'Daten');
    const files = [path.join(a, 'x.txt'), path.join(b, 'y.txt'), path.join(b, 'z.txt')];
    for (const f of files) {
      await fsp.mkdir(path.dirname(f), { recursive: true });
      await fsp.writeFile(f, path.basename(f));
    }
    return { roots: [a, b], files };
  }

  function stageDirsIn(dir: string): string[] {
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.startsWith('.sv-stage-')) : [];
  }

  function noHardlinks(): void {
    vi.spyOn(fsp, 'link').mockRejectedValue(
      Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' }),
    );
  }

  it7z('without hardlinks the copies go to the work folder, never into the source', async () => {
    const { roots, files } = await twoDatenFolders();
    noHardlinks();
    const staging = path.join(tmp, 'arbeitsordner');
    const seenStages: string[] = [];
    const realCopy = fsp.copyFile.bind(fsp);
    vi.spyOn(fsp, 'copyFile').mockImplementation(async (from, to, mode) => {
      if (String(to).includes('.sv-stage-')) seenStages.push(String(to));
      return realCopy(from, to, mode);
    });

    const result = await createBackup(
      files,
      options({ packed: true, format: '7z', sourceRoots: roots, stagingRoot: staging }),
      ctxWith(),
    );

    expect(fs.existsSync(result.path)).toBe(true);
    expect(seenStages.length).toBeGreaterThan(0);
    for (const to of seenStages) expect(to.startsWith(staging)).toBe(true);
    for (const root of roots) expect(stageDirsIn(root)).toEqual([]);
    expect(stageDirsIn(os.tmpdir())).toEqual([]);
  });

  it('a failing copy removes the half-built staging tree', async () => {
    const { roots, files } = await twoDatenFolders();
    noHardlinks();
    let calls = 0;
    const realCopy = fsp.copyFile.bind(fsp);
    vi.spyOn(fsp, 'copyFile').mockImplementation(async (from, to, mode) => {
      if (String(to).includes('.sv-stage-') && ++calls === 2) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return realCopy(from, to, mode);
    });
    const before = stageDirsIn(os.tmpdir());

    await expect(
      createBackup(files, options({ packed: true, format: '7z', sourceRoots: roots }), ctxWith()),
    ).rejects.toMatchObject({ code: hasSevenZip ? 'BACKUP_WRITE_FAILED' : 'SEVENZIP_NOT_FOUND' });

    for (const root of roots) expect(stageDirsIn(root)).toEqual([]);
    expect(stageDirsIn(os.tmpdir())).toEqual(before);
  });

  it7z('a Stop while the tree is built ends the run and removes the tree', async () => {
    const { roots, files } = await twoDatenFolders();
    noHardlinks();
    const controller = new AbortController();
    const realCopy = fsp.copyFile.bind(fsp);
    vi.spyOn(fsp, 'copyFile').mockImplementation(async (from, to, mode) => {
      if (String(to).includes('.sv-stage-')) controller.abort();
      return realCopy(from, to, mode);
    });

    await expect(
      createBackup(
        files,
        options({ packed: true, format: '7z', sourceRoots: roots }),
        ctxWith({ signal: controller.signal }),
      ),
    ).rejects.toMatchObject({ code: 'BACKUP_ABORTED' });

    for (const root of roots) expect(stageDirsIn(root)).toEqual([]);
    expect(destEntries()).toEqual([]);
  });
});
