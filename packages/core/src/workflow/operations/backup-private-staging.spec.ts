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
import { PRIVATE_STAGING_MARKER, PRIVATE_STAGING_PREFIX } from './backup-staging.js';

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

function ownStagingEntries(): string[] {
  return fs.existsSync(staging)
    ? fs.readdirSync(staging).filter((n) => n.startsWith(PRIVATE_STAGING_PREFIX))
    : [];
}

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
    expect(fs.existsSync(staging)).toBe(true);
    expect(fs.readdirSync(staging)).toEqual([]);
  });

  it('does the same for a real 7-Zip archive', async () => {
    if (!findSevenZip()) return;
    const result = await createBackup(inputs(), options({ format: '7z' }), ctx);

    expect(fs.readdirSync(dest)).toEqual(['meinesicherung_20260905.7z']);
    expect(result.sha256).toBe(sha256Of(result.path));
    expect(fs.readdirSync(staging)).toEqual([]);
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

  it('collects a private folder a killed earlier run left behind', async () => {
    const orphan = path.join(staging, `${PRIVATE_STAGING_PREFIX}killed`);
    await fsp.mkdir(orphan, { recursive: true });
    await fsp.writeFile(
      path.join(orphan, PRIVATE_STAGING_MARKER),
      JSON.stringify({
        tool: 'SyncVault',
        purpose: 'private-staging',
        version: 1,
        pid: process.pid,
        createdAt: new Date(0).toISOString(),
      }),
    );
    await fsp.writeFile(path.join(orphan, 'half.zip'), 'partial');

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

    const result = await createBackup(inputs(), options(), ctx);

    expect(packCalls.n).toBe(1);
    expect(destWrites).toHaveLength(2);
    expect(result.sha256).toBe(sha256Of(result.path));
    expect(fs.readdirSync(dest)).toEqual(['meinesicherung_20260905.zip']);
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
