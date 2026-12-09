// packages/core/src/workflow/operations/backup-staging.spec.ts
// ---------------------------------------------------------------------------
// SyncVault — backup-staging primitives (0.10.4 §C)
// ---------------------------------------------------------------------------
// Real filesystem throughout: these helpers exist for what lands on disk, so a
// mocked fs would prove nothing.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { StatsFs } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SyncVaultError } from '../../models/errors.js';
import {
  BackupTransferFailedError,
  BackupVerifyMismatchError,
  copyVerified,
  hashFile,
  hashOpenFile,
  reserveStagingSpace,
  StagingSpaceError,
} from './backup-staging.js';

let tmp: string;

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'sv-staging-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fsp.rm(tmp, { recursive: true, force: true });
});

function sha256Of(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

describe('hashFile', () => {
  it('returns the SHA-256 of the bytes on disk, across the read-chunk boundary', async () => {
    // 2.5 MiB: more than two 1 MiB read chunks, last byte distinct.
    const content = Buffer.alloc(2.5 * 1024 * 1024, 7);
    content[content.length - 1] = 42;
    const file = path.join(tmp, 'big.bin');
    await fsp.writeFile(file, content);
    expect(await hashFile(file)).toBe(sha256Of(content));
  });

  it('hashes an empty file', async () => {
    const file = path.join(tmp, 'empty.bin');
    await fsp.writeFile(file, '');
    expect(await hashFile(file)).toBe(sha256Of(''));
  });

  it('reports cumulative bytes per chunk and a throwing hook aborts', async () => {
    const file = path.join(tmp, 'big.bin');
    await fsp.writeFile(file, Buffer.alloc(2.5 * 1024 * 1024, 1));
    const seen: number[] = [];
    await hashFile(file, (d) => seen.push(d));
    expect(seen).toEqual([1048576, 2097152, 2621440]);
    await expect(
      hashFile(file, () => {
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');
  });
});

describe('copyVerified', () => {
  it('copies the bytes and returns the hash of what was written and read back', async () => {
    const content = Buffer.alloc(1536 * 1024, 3);
    const src = path.join(tmp, 'archive.7z');
    const dest = path.join(tmp, 'dest.7z');
    await fsp.writeFile(src, content);

    const { sha256 } = await copyVerified(src, dest);

    expect(sha256).toBe(sha256Of(content));
    expect(sha256Of(await fsp.readFile(dest))).toBe(sha256);
  });

  it('reports copy progress, then verify start (0) and read-back progress', async () => {
    const src = path.join(tmp, 'archive.7z');
    const dest = path.join(tmp, 'dest.7z');
    await fsp.writeFile(src, Buffer.alloc(1536 * 1024, 3));
    const copy: number[] = [];
    const verify: number[] = [];
    await copyVerified(src, dest, {
      onCopy: (d) => copy.push(d),
      onVerify: (d) => verify.push(d),
    });
    expect(copy.at(-1)).toBe(1536 * 1024);
    expect(verify[0]).toBe(0);
    expect(verify.at(-1)).toBe(1536 * 1024);
  });

  it('copies through the open handle the caller hashed — one open, the bytes hashed are the bytes sent (S-2)', async () => {
    const content = Buffer.alloc(1536 * 1024, 9);
    content[content.length - 1] = 1;
    const src = path.join(tmp, 'archive.7z');
    const dest = path.join(tmp, 'dest.7z');
    await fsp.writeFile(src, content);
    const open = vi.spyOn(fsp, 'open');
    const handle = await fsp.open(src, 'r');
    try {
      const local = await hashOpenFile(handle);
      const { sha256 } = await copyVerified(handle, dest);
      expect(sha256).toBe(local);
      expect(sha256Of(await fsp.readFile(dest))).toBe(local);
      // The source was opened exactly once — by the caller.
      expect(open.mock.calls.filter(([p]) => String(p) === src)).toHaveLength(1);
    } finally {
      await handle.close();
    }
  });

  it('refuses to write over a file that is already there', async () => {
    const src = path.join(tmp, 'archive.7z');
    const dest = path.join(tmp, 'dest.7z');
    await fsp.writeFile(src, 'new');
    await fsp.writeFile(dest, 'somebody else');
    await expect(copyVerified(src, dest)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await fsp.readFile(dest, 'utf8')).toBe('somebody else');
  });

  it('throws BACKUP_VERIFY_MISMATCH when the destination reads back other bytes', async () => {
    const src = path.join(tmp, 'archive.7z');
    const dest = path.join(tmp, 'dest.7z');
    await fsp.writeFile(src, 'the archive as it was built');
    // A share that acknowledged the write and stored something else: the
    // read-back open of the destination finds a flipped byte.
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      if (String(file) === dest && flags === 'r') {
        const bytes = await fsp.readFile(dest);
        bytes[0] = (bytes[0] ?? 0) ^ 0xff;
        await fsp.writeFile(dest, bytes);
      }
      return realOpen(file, flags, mode);
    });

    const err: unknown = await copyVerified(src, dest).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackupVerifyMismatchError);
    expect(err).toBeInstanceOf(SyncVaultError);
    expect(err).toMatchObject({ code: 'BACKUP_VERIFY_MISMATCH' });
  });
});

describe('BackupTransferFailedError', () => {
  it('carries BACKUP_TRANSFER_FAILED and names the destination and cause', () => {
    const err = new BackupTransferFailedError('/dest/a.7z', new Error('share dropped'));
    expect(err).toBeInstanceOf(SyncVaultError);
    expect(err).toMatchObject({ code: 'BACKUP_TRANSFER_FAILED' });
    expect(err.message).toContain('/dest/a.7z');
    expect(err.message).toContain('share dropped');
  });
});

describe('reserveStagingSpace', () => {
  const withFree = (bytes: number): StatsFs => ({
    type: 0,
    bsize: 1,
    frsize: 1,
    blocks: bytes,
    bfree: bytes,
    bavail: bytes,
    files: 0,
    ffree: 0,
  });

  beforeEach(async () => {
    await fsp.mkdir(path.join(tmp, 'staging'));
  });

  it('passes when the sources fit', async () => {
    (await reserveStagingSpace(path.join(tmp, 'staging'), 10))();
  });

  it('creates nothing — the folder comes owner-checked from prepareStagingWorkRoot', async () => {
    const missing = path.join(tmp, 'staging', 'nested');
    await expect(reserveStagingSpace(missing, 10)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fs.existsSync(missing)).toBe(false);
  });

  it('accepts exactly the required amount', async () => {
    vi.spyOn(fsp, 'statfs').mockResolvedValue(withFree(100));
    await expect(reserveStagingSpace(path.join(tmp, 'staging'), 100)).resolves.toBeTypeOf(
      'function',
    );
  });

  it('throws BACKUP_STAGING_NO_SPACE naming the folder when the sources do not fit', async () => {
    const root = path.join(tmp, 'staging');
    vi.spyOn(fsp, 'statfs').mockResolvedValue(withFree(99));
    const err: unknown = await reserveStagingSpace(root, 100).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StagingSpaceError);
    expect(err).toMatchObject({
      code: 'BACKUP_STAGING_NO_SPACE',
      message: expect.stringContaining(root),
    });
  });

  // POSIX statvfs counts f_bavail in units of f_frsize, not f_bsize; on a
  // file system where they differ, bavail * bsize over-reports the room.
  it('counts free blocks in frsize units when the volume reports one', async () => {
    vi.spyOn(fsp, 'statfs').mockResolvedValue({ ...withFree(100), bsize: 4096, frsize: 1 });
    await expect(reserveStagingSpace(path.join(tmp, 'staging'), 101)).rejects.toMatchObject({
      code: 'BACKUP_STAGING_NO_SPACE',
    });
  });

  it('falls back to bsize when frsize is missing or zero', async () => {
    vi.spyOn(fsp, 'statfs').mockResolvedValue({ ...withFree(100), bsize: 2, frsize: 0 });
    (await reserveStagingSpace(path.join(tmp, 'staging'), 200))();
  });

  it('counts what a concurrent build in the same work folder has reserved', async () => {
    vi.spyOn(fsp, 'statfs').mockResolvedValue(withFree(150));
    const root = path.join(tmp, 'staging');
    const release = await reserveStagingSpace(root, 100);
    await expect(reserveStagingSpace(root, 100)).rejects.toMatchObject({
      code: 'BACKUP_STAGING_NO_SPACE',
    });
    release();
    const again = await reserveStagingSpace(root, 100);
    again();
  });
});
