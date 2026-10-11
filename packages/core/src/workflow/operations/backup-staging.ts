// ---------------------------------------------------------------------------
// SyncVault — work folder for packed backups (0.10.4 §C)
// ---------------------------------------------------------------------------
// A packed Sicherung used to be built by 7-Zip directly inside
// `<dest>/<name>.tmp/` — over a network drive that is thousands of small
// writes, repeated per source group. It is now built LOCALLY in a private
// per-run folder below the configured work folder, hashed, copied to the
// destination in ONE piece, read back FROM THE DESTINATION and compared. An
// archive counts as written only when the bytes on the destination hash to
// what was built (CLAUDE.md § Very stable: a backup that reports success
// without the file being right is worse than a loud error).
//
// This module holds the primitives; `backup.ts` owns the order they run in
// and the artifact lifetime.
//
// `hashFile` is new rather than reused: the two SHA-256 helpers that exist
// (`sha256File` in `move.ts`, `BackupVerifier.hashFile`) are module-private.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { SyncVaultError } from '../../models/errors.js';

/** Read size for hashing and copying — bounded memory for multi-GB archives. */
const CHUNK_BYTES = 1024 * 1024;

/**
 * The destination holds other bytes than the archive that was built.
 * Thrown BEFORE the archive takes its name: nothing is recorded, retention
 * does not run, older backups stay as they were.
 */
export class BackupVerifyMismatchError extends SyncVaultError {
  constructor(destPath: string, expected: string, actual: string) {
    super(
      `The backup copied to "${destPath}" does not match the archive that was built ` +
        `(SHA-256 ${expected} expected, ${actual} found). Nothing was recorded and older ` +
        'backups were not touched — check the destination drive or network share, then run ' +
        'the backup again.',
      'BACKUP_VERIFY_MISMATCH',
      { destPath, expected, actual },
    );
    this.name = 'BackupVerifyMismatchError';
  }
}

/** The archive was built locally but could not be copied after several attempts. */
export class BackupTransferFailedError extends SyncVaultError {
  constructor(destPath: string, cause: unknown) {
    super(
      `The backup was built locally but could not be copied to "${destPath}" (${cause instanceof Error ? cause.message : String(cause)}). Nothing was recorded and older backups were not touched.`,
      'BACKUP_TRANSFER_FAILED',
      { destPath },
    );
    this.name = 'BackupTransferFailedError';
  }
}

/** The work folder cannot hold the archive. Raised before anything is written. */
export class StagingSpaceError extends SyncVaultError {
  constructor(dir: string, requiredBytes: number, availableBytes: number) {
    super(
      `Not enough free space in the work folder for archives "${dir}": the backup needs up to ` +
        `${requiredBytes} bytes there and ${availableBytes} are free. Nothing was written. ` +
        'Free up space or choose another work folder under Settings › Folders & access.',
      'BACKUP_STAGING_NO_SPACE',
      { dir, requiredBytes, availableBytes },
    );
    this.name = 'StagingSpaceError';
  }
}

async function hashOpenFile(
  handle: FileHandle,
  onChunk?: (bytesDone: number) => void,
): Promise<string> {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let done = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, null);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    done += bytesRead;
    onChunk?.(done);
  }
  return hash.digest('hex');
}

/** SHA-256 (hex) of `file`, streamed. `onChunk` may throw to abort. */
export async function hashFile(
  file: string,
  onChunk?: (bytesDone: number) => void,
): Promise<string> {
  const handle = await fsp.open(file, 'r');
  try {
    return await hashOpenFile(handle, onChunk);
  } finally {
    await handle.close();
  }
}

/**
 * Copy `src` to `destPath` in one piece and prove the destination holds it.
 *
 * 1. Hash every chunk as it is written (`sent`).
 * 2. `datasync` before close — FlushFileBuffers on Windows, so the bytes have
 *    left this machine's cache for the share before they are read back.
 * 3. Re-open `destPath`, read it completely, hash it (`readBack`).
 * `sent !== readBack` → `BackupVerifyMismatchError`.
 *
 * `'wx'`: the destination is a fresh name inside this run's own `.tmp`
 * directory; anything already there was not written by us and is refused.
 *
 * Hooks report progress (`onVerify(0)` = read-back starts); a throwing hook
 * aborts the transfer.
 *
 * Honest limit: an SMB client may answer the read-back from its own cache.
 * The flush in step 2 is what makes the comparison meaningful anyway — it
 * catches a short write, a torn write and a share that dropped mid-copy.
 */
export async function copyVerified(
  src: string,
  destPath: string,
  hooks: {
    onCopy?: (bytesDone: number) => void;
    onVerify?: (bytesDone: number) => void;
  } = {},
): Promise<{ sha256: string }> {
  const sent = createHash('sha256');
  let copied = 0;
  const input = await fsp.open(src, 'r');
  try {
    const output = await fsp.open(destPath, 'wx');
    try {
      const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
      for (;;) {
        const { bytesRead } = await input.read(buffer, 0, CHUNK_BYTES, null);
        if (bytesRead === 0) break;
        sent.update(buffer.subarray(0, bytesRead));
        let offset = 0;
        while (offset < bytesRead) {
          const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset);
          offset += bytesWritten;
        }
        copied += bytesRead;
        hooks.onCopy?.(copied);
      }
      await output.datasync();
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
  const sha256 = sent.digest('hex');
  hooks.onVerify?.(0);
  const readBack = await hashFile(destPath, hooks.onVerify);
  if (readBack !== sha256) throw new BackupVerifyMismatchError(destPath, sha256, readBack);
  return { sha256 };
}

/** Bytes promised to builds in progress in THIS process, per canonical work folder. */
const reservedBytes = new Map<string, number>();

/**
 * §C.2 step 2: reserve `requiredBytes` in `root` (created on demand) or throw
 * BACKUP_STAGING_NO_SPACE before anything is written. Concurrent Sicherungen in
 * one process see each other's reservation. Returns the release function.
 */
export async function reserveStagingSpace(
  root: string,
  requiredBytes: number,
): Promise<() => void> {
  await fsp.mkdir(root, { recursive: true });
  const key = await fsp.realpath(root);
  const info = await fsp.statfs(key);
  const reserved = reservedBytes.get(key) ?? 0;
  const available = info.bavail * info.bsize - reserved;
  if (available < requiredBytes) {
    throw new StagingSpaceError(root, requiredBytes, Math.max(0, available));
  }
  reservedBytes.set(key, reserved + requiredBytes);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (reservedBytes.get(key) ?? requiredBytes) - requiredBytes;
    if (left > 0) reservedBytes.set(key, left);
    else reservedBytes.delete(key);
  };
}
