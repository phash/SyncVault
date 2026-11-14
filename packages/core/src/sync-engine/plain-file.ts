// ---------------------------------------------------------------------------
// Mode changes and flushes that act on a HANDLE, never on a path.
// ---------------------------------------------------------------------------
// Follow-up to review 2026-11-12 #6 / #106 (security review of the fix run):
// `chmod(path)` and an `open(path, 'r+')` for the flush follow whatever sits
// at the name at that moment. Whoever can write into the destination folder
// swapped the staged temp (or the read-only destination) for a link between
// the check and the chmod, and a service running as LocalSystem / root then
// changed the mode of a file outside the job. Every function here opens the
// file once — without following a link where the platform can refuse one —
// proves the handle is the plain file at that name, and acts on the handle.
// ---------------------------------------------------------------------------

import fs, { type FileHandle } from 'node:fs/promises';
import { constants as fsConstants, type BigIntStats } from 'node:fs';
import { SyncVaultError } from '../models/errors.js';

/** The file at a path is not one SyncVault may change through that path. */
export class NotAPlainFileError extends SyncVaultError {
  constructor(path: string, reason: string) {
    super(`Refusing to change "${path}": ${reason}`, 'NOT_A_PLAIN_FILE', { path, reason });
    this.name = 'NotAPlainFileError';
  }
}

// POSIX: refuse a link at the leaf in the open itself. O_NONBLOCK keeps a
// FIFO planted at the name from hanging the open (no effect on a regular
// file). Windows has neither constant; the lstat comparison below guards it.
const NO_FOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const NON_BLOCK = fsConstants.O_NONBLOCK ?? 0;

/** Only the permission bits — never setuid, setgid or sticky. */
export const PERMISSION_BITS = 0o777;

export interface PlainFile {
  handle: FileHandle;
  stat: BigIntStats;
}

/**
 * Open `p` and prove that the handle is a plain file at that name: a regular
 * file, not reached through a link (`lstat` of the name has the handle's
 * device and inode — on Windows the open itself follows links), and with no
 * other hard link (a chmod on a second name of an outside file changes that
 * file). Anything else closes the handle and throws {@link NotAPlainFileError}.
 */
export interface OpenPlainFileOptions {
  /**
   * Accept a file with other hard links. Only for a read-only open: the
   * nlink rule protects a chmod / flush through the handle, a read changes
   * nothing a second name could expose (photo copy of a `--link-dest` file).
   */
  allowHardLinks?: boolean;
}

export async function openPlainFile(
  p: string,
  flags: number,
  options: OpenPlainFileOptions = {},
): Promise<PlainFile> {
  const handle = await fs.open(p, flags | NO_FOLLOW | NON_BLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    const atName = await fs.lstat(p, { bigint: true });
    const reason = !stat.isFile()
      ? 'it is not a regular file'
      : atName.isSymbolicLink()
        ? 'it is a link (symlink or junction)'
        : atName.ino !== stat.ino || atName.dev !== stat.dev
          ? 'it was replaced while it was being opened'
          : stat.nlink !== 1n && options.allowHardLinks !== true
            ? 'it has other hard links'
            : null;
    if (reason !== null) throw new NotAPlainFileError(p, reason);
    return { handle, stat };
  } catch (err) {
    await handle.close().catch(() => undefined);
    throw err;
  }
}

/** Mode change and flush on an open handle — a seam for tests. */
export interface HandleOps {
  chmod(handle: FileHandle, mode: number, path: string): Promise<void>;
  datasync(handle: FileHandle, path: string): Promise<void>;
}

export const defaultHandleOps: HandleOps = {
  chmod: (handle, mode) => handle.chmod(mode),
  datasync: (handle) => handle.datasync(),
};

function isAccessRefusal(err: unknown): boolean {
  const code = err instanceof Error && 'code' in err ? err.code : undefined;
  return code === 'EACCES' || code === 'EPERM';
}

/**
 * ENG-6 flush of a freshly staged copy, on handles only.
 *
 * The flush needs a handle with write access (FlushFileBuffers on Windows).
 * A staged copy of a read-only source is read-only too (#6), so then the
 * file is opened for reading, made writable THROUGH that handle, opened for
 * writing (the same file, proved by device + inode), flushed, and given its
 * read-only mode back through the first handle. setuid / setgid / sticky bits
 * the copy carried over are dropped: a privileged service must never mint a
 * set-id file from a user's source. Any failure throws — a file that was not
 * flushed is not committed.
 */
export async function flushStagedFile(p: string, ops: HandleOps = defaultHandleOps): Promise<void> {
  let writable: PlainFile | null;
  try {
    writable = await openPlainFile(p, fsConstants.O_RDWR);
  } catch (err) {
    if (!isAccessRefusal(err)) throw err;
    writable = null;
  }
  if (writable !== null) {
    try {
      const mode = Number(writable.stat.mode);
      if ((mode & 0o7000) !== 0) await ops.chmod(writable.handle, mode & PERMISSION_BITS, p);
      await ops.datasync(writable.handle, p);
    } finally {
      await writable.handle.close();
    }
    return;
  }

  const held = await openPlainFile(p, fsConstants.O_RDONLY);
  try {
    const mode = Number(held.stat.mode) & PERMISSION_BITS;
    await ops.chmod(held.handle, mode | 0o200, p);
    const w = await openPlainFile(p, fsConstants.O_RDWR);
    try {
      if (w.stat.ino !== held.stat.ino || w.stat.dev !== held.stat.dev) {
        throw new NotAPlainFileError(p, 'it was replaced while it was being flushed');
      }
      await ops.datasync(w.handle, p);
    } finally {
      await w.handle.close();
    }
    await ops.chmod(held.handle, mode, p);
  } finally {
    await held.handle.close();
  }
}

/**
 * Set the permission bits of the plain file `p` through a handle (see
 * {@link openPlainFile}). `mode` is masked to {@link PERMISSION_BITS}.
 */
export async function setPlainFileMode(p: string, mode: number): Promise<void> {
  const { handle } = await openPlainFile(p, fsConstants.O_RDONLY);
  try {
    await handle.chmod(mode & PERMISSION_BITS);
  } finally {
    await handle.close();
  }
}
