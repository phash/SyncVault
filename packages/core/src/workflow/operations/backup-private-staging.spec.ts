// packages/core/src/workflow/operations/backup-private-staging.spec.ts
// ---------------------------------------------------------------------------
// SyncVault — createBackup through the work folder (0.10.4 §C.2)
// ---------------------------------------------------------------------------
// Asserts against the destination ON DISK and the hash of the file there.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createBackup,
  stagingBytesNeeded,
  type BackupIoContext,
  type BackupOptions,
  type BackupSourceGroup,
} from './backup.js';
import { findSevenZip } from './sevenzip.js';
import {
  PRIVATE_STAGING_MARKER,
  PRIVATE_STAGING_PREFIX,
  prepareStagingWorkRoot,
  SEVENZIP_LIST_FILE_NAME,
  stagingWorkDirName,
} from './backup-staging.js';

const packCalls = vi.hoisted(() => ({ n: 0 }));
vi.mock('./pack.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./pack.js')>();
  return {
    ...actual,
    packEntries: async (...args: Parameters<typeof actual.packEntries>) => {
      packCalls.n++;
      return actual.packEntries(...args);
    },
  };
});

const AT = new Date(2026, 8, 5, 3, 0, 0);
const ctx: BackupIoContext = { onFileError: () => true, existsInLedger: () => false };

let tmp: string;
let src: string;
let dest: string;
let staging: string;

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'sv-private-staging-'));
  src = path.join(tmp, 'src');
  dest = path.join(tmp, 'dest');
  staging = path.join(tmp, 'arbeitsordner');
  await fsp.mkdir(path.join(src, 'sub'), { recursive: true });
  await fsp.mkdir(dest);
  await fsp.writeFile(path.join(src, 'sub', 'one.txt'), 'one');
  await fsp.writeFile(path.join(src, 'two.txt'), Buffer.alloc(300 * 1024, 2));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fsp.rm(tmp, { recursive: true, force: true });
});

function inputs(): string[] {
  return [path.join(src, 'sub', 'one.txt'), path.join(src, 'two.txt')];
}

function options(over: Partial<BackupOptions> = {}): BackupOptions {
  return {
    destDir: dest,
    nameTemplate: 'meinesicherung_%YYYY%MM%DD',
    packed: true,
    format: 'zip',
    sourceRoots: [src],
    now: AT,
    stagingRoot: staging,
    ...over,
  };
}

function sha256Of(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** SyncVault's own locked folder below the configured work folder (S-1 / S-2). */
function workDir(): string {
  return path.join(staging, stagingWorkDirName());
}

function ownStagingEntries(): string[] {
  return fs.existsSync(workDir())
    ? fs.readdirSync(workDir()).filter((n) => n.startsWith(PRIVATE_STAGING_PREFIX))
    : [];
}

/** The work folder holds only SyncVault's own folder, and that is empty again. */
function expectWorkFolderEmptied(): void {
  expect(fs.readdirSync(staging)).toEqual([stagingWorkDirName()]);
  expect(fs.readdirSync(workDir())).toEqual([]);
}

/** Every `fs.rm(…, { recursive: true })` this test saw, by path. */
function recordRecursiveRm(): string[] {
  const seen: string[] = [];
  const realRm = fsp.rm.bind(fsp);
  vi.spyOn(fsp, 'rm').mockImplementation(async (p, o) => {
    if (o?.recursive === true) seen.push(String(p));
    return realRm(p, o);
  });
  return seen;
}

const DEAD_PID = 2 ** 22 + 12345;

/** The read-back of the destination copy finds a flipped byte — a share that stored other bytes. */
function corruptDestinationReadBack(ext: string): void {
  const realOpen = fsp.open.bind(fsp);
  vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
    const p = String(file);
    if (flags === 'r' && p.includes(`${ext}.tmp${path.sep}`)) {
      const bytes = await fsp.readFile(p);
      bytes[0] = (bytes[0] ?? 0) ^ 0xff;
      await fsp.writeFile(p, bytes);
    }
    return realOpen(file, flags, mode);
  });
}

describe('createBackup with a work folder (0.10.4 §C)', () => {
  it('puts the zip at the destination, returns the hash of the file on disk, empties the work folder', async () => {
    const result = await createBackup(inputs(), options(), ctx);

    expect(result.path).toBe(path.join(dest, 'meinesicherung_20260905.zip'));
    expect(fs.readdirSync(dest)).toEqual(['meinesicherung_20260905.zip']);
    expect(result.sha256).toBe(sha256Of(result.path));
    // Created on demand, used, and emptied again.
    expectWorkFolderEmptied();
  });

  it('does the same for a real 7-Zip archive', async () => {
    if (!findSevenZip()) return;
    const result = await createBackup(inputs(), options({ format: '7z' }), ctx);

    expect(fs.readdirSync(dest)).toEqual(['meinesicherung_20260905.7z']);
    expect(result.sha256).toBe(sha256Of(result.path));
    expectWorkFolderEmptied();
  });

  it('writes the 7-Zip list file inside the private folder, never into the OS temp folder (S-3)', async () => {
    if (!findSevenZip()) return;
    const lists: string[] = [];
    const realWrite = fsp.writeFile.bind(fsp);
    vi.spyOn(fsp, 'writeFile').mockImplementation(async (file, data, opts) => {
      if (typeof file === 'string' && file.endsWith(SEVENZIP_LIST_FILE_NAME)) lists.push(file);
      return realWrite(file, data, opts);
    });
    const mkdtemp = vi.spyOn(fsp, 'mkdtemp');

    await createBackup(inputs(), options({ format: '7z' }), ctx);

    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) {
      expect(path.dirname(path.dirname(list))).toBe(fs.realpathSync(workDir()));
      expect(path.basename(path.dirname(list)).startsWith(PRIVATE_STAGING_PREFIX)).toBe(true);
    }
    expect(mkdtemp.mock.calls.some(([prefix]) => String(prefix).includes('sv-7zlist-'))).toBe(
      false,
    );
    expectWorkFolderEmptied();
  });

  it('a corrupted destination copy fails with BACKUP_VERIFY_MISMATCH and leaves the destination as it was', async () => {
    const older = path.join(dest, 'meinesicherung_20260904.zip');
    await fsp.writeFile(older, 'yesterday, complete');
    corruptDestinationReadBack('.zip');

    await expect(createBackup(inputs(), options(), ctx)).rejects.toMatchObject({
      code: 'BACKUP_VERIFY_MISMATCH',
    });

    // No new artifact, no `.tmp`, the older backup byte-identical.
    expect(fs.readdirSync(dest)).toEqual(['meinesicherung_20260904.zip']);
    expect(fs.readFileSync(older, 'utf8')).toBe('yesterday, complete');
    expect(ownStagingEntries()).toEqual([]);
  });

  it('too little space in the work folder fails before anything is written', async () => {
    vi.spyOn(fsp, 'statfs').mockResolvedValue({
      type: 0,
      bsize: 1,
      frsize: 1,
      blocks: 10,
      bfree: 10,
      bavail: 10,
      files: 0,
      ffree: 0,
    });

    await expect(createBackup(inputs(), options(), ctx)).rejects.toMatchObject({
      code: 'BACKUP_STAGING_NO_SPACE',
    });

    expect(fs.readdirSync(dest)).toEqual([]);
    expect(ownStagingEntries()).toEqual([]);
  });

  it('collects a private folder a killed earlier run left behind — by name, in its own folder', async () => {
    await prepareStagingWorkRoot(staging);
    const orphan = path.join(workDir(), `${PRIVATE_STAGING_PREFIX}killed`);
    await fsp.mkdir(orphan, { mode: 0o700 });
    await fsp.writeFile(
      path.join(orphan, PRIVATE_STAGING_MARKER),
      JSON.stringify({
        tool: 'SyncVault',
        purpose: 'private-staging',
        version: 1,
        pid: DEAD_PID,
        createdAt: new Date(0).toISOString(),
        artifact: 'meinesicherung_20260904.zip',
      }),
    );
    await fsp.writeFile(path.join(orphan, 'meinesicherung_20260904.zip'), 'partial');

    await createBackup(inputs(), options(), ctx);

    expect(fs.existsSync(orphan)).toBe(false);
  });

  it('a Stop during the copy to the destination ends the backup at once and leaves nothing behind', async () => {
    await fsp.writeFile(path.join(src, 'big.bin'), Buffer.alloc(3 * 1024 * 1024, 5));
    const controller = new AbortController();
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      if (flags === 'wx' && String(file).includes(`.zip.tmp${path.sep}`)) controller.abort();
      return realOpen(file, flags, mode);
    });

    await expect(
      createBackup([...inputs(), path.join(src, 'big.bin')], options(), {
        ...ctx,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_ABORTED' });

    expect(fs.readdirSync(dest)).toEqual([]);
    expect(ownStagingEntries()).toEqual([]);
  });

  it('re-copies from the local archive after a bad read-back instead of packing again', async () => {
    packCalls.n = 0;
    let corrupted = false;
    const destWrites: string[] = [];
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      const p = String(file);
      if (p.includes(`.zip.tmp${path.sep}`)) {
        if (flags === 'wx') destWrites.push(p);
        if (flags === 'r' && !corrupted) {
          corrupted = true;
          const bytes = await fsp.readFile(p);
          bytes[0] = (bytes[0] ?? 0) ^ 0xff;
          await fsp.writeFile(p, bytes);
        }
      }
      return realOpen(file, flags, mode);
    });

    const retries: Array<{ attempt: number; of: number; code: unknown }> = [];
    const result = await createBackup(inputs(), options(), {
      ...ctx,
      onTransferRetry: (attempt, of, err) =>
        retries.push({ attempt, of, code: (err as { code?: unknown }).code }),
    });

    expect(packCalls.n).toBe(1);
    expect(destWrites).toHaveLength(2);
    expect(result.sha256).toBe(sha256Of(result.path));
    expect(fs.readdirSync(dest)).toEqual(['meinesicherung_20260905.zip']);
    // I-6: the recovered mismatch is reported, never swallowed.
    expect(retries).toEqual([{ attempt: 1, of: 3, code: 'BACKUP_VERIFY_MISMATCH' }]);
    expect(result.recoveredMismatches).toBe(1);
  });

  // Review 2026-11-12 #34: the built archive used to be read twice before a
  // byte reached the destination — once to hash it, once to send it, both
  // giving the same digest. For a 300 GB archive on a disk that is half an
  // hour of pure local reading.
  it('reads the locally built archive exactly once on a clean transfer', async () => {
    await fsp.writeFile(path.join(src, 'big.bin'), Buffer.alloc(2 * 1024 * 1024, 7));
    const ownRoot = path.join(fs.realpathSync(tmp), path.basename(staging));
    let bytesFromBuilt = 0;
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await realOpen(file, flags, mode);
      const p = String(file);
      if (flags === 'r' && p.startsWith(ownRoot) && p.endsWith('.zip')) {
        const realRead = handle.read.bind(handle) as (...a: unknown[]) => Promise<{
          bytesRead: number;
        }>;
        Object.assign(handle, {
          read: async (...a: unknown[]) => {
            const r = await realRead(...a);
            bytesFromBuilt += r.bytesRead;
            return r;
          },
        });
      }
      return handle;
    });

    const result = await createBackup([...inputs(), path.join(src, 'big.bin')], options(), ctx);

    expect(result.sha256).toBe(sha256Of(result.path));
    expect(bytesFromBuilt).toBe(fs.statSync(result.path).size);
  });

  it('a local archive that changed between two attempts is still a mismatch (#34)', async () => {
    const ownRoot = path.join(fs.realpathSync(tmp), path.basename(staging));
    let passes = 0;
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      const p = String(file);
      // Attempt 1: the destination's read-back meets other bytes.
      if (flags === 'r' && p.includes(`.zip.tmp${path.sep}`) && passes === 1) {
        const bytes = await fsp.readFile(p);
        bytes[0] = (bytes[0] ?? 0) ^ 0xff;
        await fsp.writeFile(p, bytes);
      }
      const handle = await realOpen(file, flags, mode);
      if (flags === 'r' && p.startsWith(ownRoot) && p.endsWith('.zip')) {
        const realRead = handle.read.bind(handle) as (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => Promise<{ bytesRead: number; buffer: Buffer }>;
        Object.assign(handle, {
          read: async (buffer: Buffer, offset: number, length: number, position: number) => {
            if (position === 0) passes += 1;
            const r = await realRead(buffer, offset, length, position);
            // From the second pass on, the local archive reads differently.
            if (passes >= 2 && position === 0 && r.bytesRead > 0) {
              buffer[offset] = (buffer[offset] ?? 0) ^ 0xff;
            }
            return r;
          },
        });
      }
      return handle;
    });

    await expect(createBackup(inputs(), options(), ctx)).rejects.toMatchObject({
      code: 'BACKUP_VERIFY_MISMATCH',
    });
    expect(passes).toBeGreaterThanOrEqual(2);
    expect(fs.readdirSync(dest)).toEqual([]);
    expect(ownStagingEntries()).toEqual([]);
  });

  it('a clean transfer reports no retry and no recovered mismatch', async () => {
    const retries: number[] = [];
    const result = await createBackup(inputs(), options(), {
      ...ctx,
      onTransferRetry: (attempt) => retries.push(attempt),
    });
    expect(retries).toEqual([]);
    expect(result.recoveredMismatches).toBeUndefined();
  });

  it('three failed copies end as BACKUP_TRANSFER_FAILED after two reported retries, nothing at the destination', async () => {
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      if (flags === 'wx' && String(file).includes(`.zip.tmp${path.sep}`)) {
        throw Object.assign(new Error('EIO: i/o error, the share dropped'), { code: 'EIO' });
      }
      return realOpen(file, flags, mode);
    });
    const retries: Array<{ attempt: number; message: string }> = [];

    await expect(
      createBackup(inputs(), options(), {
        ...ctx,
        onTransferRetry: (attempt, _of, err) =>
          retries.push({ attempt, message: err instanceof Error ? err.message : String(err) }),
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_TRANSFER_FAILED' });

    expect(retries.map((r) => r.attempt)).toEqual([1, 2]);
    expect(retries[0]?.message).toContain('the share dropped');
    expect(fs.readdirSync(dest)).toEqual([]);
    expect(ownStagingEntries()).toEqual([]);
  });

  it('a copy swapped on the destination after its read-back is caught under its FINAL name and rolled back (B-1)', async () => {
    const older = path.join(dest, 'meinesicherung_20260904.zip');
    await fsp.writeFile(older, 'yesterday, complete');
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      const p = String(file);
      // `moveIntoPlace` flushes the staged copy ('r+') right before it takes
      // the artifact's name: the window after the read-back.
      if (flags === 'r+' && p.includes(`.zip.tmp${path.sep}`)) {
        await fsp.writeFile(p, "somebody else's bytes");
      }
      return realOpen(file, flags, mode);
    });

    await expect(createBackup(inputs(), options(), ctx)).rejects.toMatchObject({
      code: 'BACKUP_VERIFY_MISMATCH',
    });

    expect(fs.readdirSync(dest)).toEqual(['meinesicherung_20260904.zip']);
    expect(fs.readFileSync(older, 'utf8')).toBe('yesterday, complete');
    expect(ownStagingEntries()).toEqual([]);
  });

  it('takes the recorded hash from the file under its final name', async () => {
    const opened: string[] = [];
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      if (flags === 'r') opened.push(String(file));
      return realOpen(file, flags, mode);
    });
    const phases: string[] = [];

    const result = await createBackup(inputs(), options(), {
      ...ctx,
      onTransfer: (phase, done) => {
        if (done === 0) phases.push(phase);
      },
    });

    expect(opened).toContain(result.path);
    expect(result.sha256).toBe(sha256Of(result.path));
    expect(phases).toEqual(['copy', 'verify', 'confirm']);
  });

  it('a Stop while the published archive is re-checked removes it again — nothing is left', async () => {
    await fsp.writeFile(path.join(src, 'big.bin'), Buffer.alloc(3 * 1024 * 1024, 5));
    const controller = new AbortController();

    await expect(
      createBackup([...inputs(), path.join(src, 'big.bin')], options(), {
        ...ctx,
        signal: controller.signal,
        onTransfer: (phase, done) => {
          if (phase === 'confirm' && done > 0) controller.abort();
        },
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_ABORTED' });

    expect(fs.readdirSync(dest)).toEqual([]);
    expect(ownStagingEntries()).toEqual([]);
  });

  it('a Stop right after the read-back never publishes', async () => {
    const controller = new AbortController();

    await expect(
      createBackup(inputs(), options(), {
        ...ctx,
        signal: controller.signal,
        onTransfer: (phase, done, total) => {
          if (phase === 'verify' && total > 0 && done === total) controller.abort();
        },
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_ABORTED' });

    expect(fs.readdirSync(dest)).toEqual([]);
  });

  it("removes the destination .tmp by name: a stranger's file dropped into it stays and is reported (B-2)", async () => {
    const realOpen = fsp.open.bind(fsp);
    let tmpDir = '';
    vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      const p = String(file);
      if (flags === 'wx' && p.includes(`.zip.tmp${path.sep}`) && tmpDir === '') {
        tmpDir = path.dirname(p);
        await fsp.writeFile(path.join(tmpDir, 'fremd.txt'), 'not ours');
      }
      return realOpen(file, flags, mode);
    });
    const leftovers: Array<{ dir: string; code: unknown }> = [];

    const result = await createBackup(inputs(), options(), {
      ...ctx,
      onStagingLeftover: (dir, err) =>
        leftovers.push({ dir, code: (err as { code?: unknown }).code }),
    });

    expect(result.sha256).toBe(sha256Of(result.path));
    expect(fs.readFileSync(path.join(tmpDir, 'fremd.txt'), 'utf8')).toBe('not ours');
    expect(leftovers).toEqual([{ dir: tmpDir, code: 'BACKUP_STAGING_LEFTOVER' }]);
  });

  it('never deletes recursively in the destination or the work folder (S-1 / B-2)', async () => {
    const recursive = recordRecursiveRm();
    await createBackup(inputs(), options(), ctx);
    corruptDestinationReadBack('.zip');
    await expect(
      createBackup(inputs(), options({ now: new Date(2026, 8, 6, 3) }), ctx),
    ).rejects.toMatchObject({ code: 'BACKUP_VERIFY_MISMATCH' });

    const underUs = recursive.filter((p) => p.startsWith(dest) || p.startsWith(staging));
    expect(underUs).toEqual([]);
  });

  it('asks for room for 7-Zip rewriting the archive on every append', () => {
    const g = (bytes: number): BackupSourceGroup => ({ root: '/r', files: ['x'], bytes });
    expect(stagingBytesNeeded(new Map([['a', g(100)]]), '7z')).toBe(100);
    expect(
      stagingBytesNeeded(
        new Map([
          ['a', g(100)],
          ['b', g(50)],
        ]),
        '7z',
      ),
    ).toBe(250);
    expect(
      stagingBytesNeeded(
        new Map([
          ['a', g(100)],
          ['b', g(50)],
        ]),
        'zip',
      ),
    ).toBe(150);
  });

  it('without a work folder the legacy path reports no hash and touches no work folder', async () => {
    const result = await createBackup(inputs(), options({ stagingRoot: undefined }), ctx);
    expect(result.sha256).toBeUndefined();
    expect(fs.existsSync(staging)).toBe(false);
  });
});
