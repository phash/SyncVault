// ---------------------------------------------------------------------------
// SyncVault — copy a file into a folder that must still be allowed AFTER the write
// ---------------------------------------------------------------------------
// Review 2026-11-12 #1 (owner decision R3 #1, defence in depth): a route
// validates a destination with `resolveSafePath`, then writes it by PATH.
// Whoever can write into the destination's parent could swap it for a link
// between the two (an oplock makes that window as wide as needed), and the
// service wrote wherever the link pointed. Node has no handle-relative
// create, so the window cannot be shut entirely; this narrows it:
//
// - the source is opened once, without following a link at its name;
// - the copy goes into an exclusive temp file (random name, `wx`), so a
//   redirected write can only CREATE a file nobody else knows about —
//   never overwrite one;
// - that temp file is resolved again after the write and must still sit in
//   the destination's canonical folder inside the allowlist — else it is
//   removed (at the place it really landed) and the copy fails;
// - only then is it put in place (link for "no overwrite", rename otherwise).
//
// A swap between the verification and the final rename stays possible; it
// needs a second, exactly timed swap, and the account the service runs as
// bounds it (pairing needs the virtual account — review 2026-11-12 #1).
// ---------------------------------------------------------------------------

import crypto from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { openPlainFile, resolveSafePath } from '@syncvault/core';

export interface VerifiedCopyOptions {
  allowedRoots: readonly string[];
  overwrite: boolean;
  /** Test seam: runs after the source is open, before the temp file is created. */
  beforeWrite?: () => void | Promise<void>;
}

/** Thrown when the destination folder resolved elsewhere after the write. */
export class PathMovedError extends Error {
  readonly code = 'PATH_MOVED';
  constructor() {
    super('The destination folder changed while the file was being written');
    this.name = 'PathMovedError';
  }
}

/** Link, or copy where the volume has no hard links. */
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS', 'EINVAL']);

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Copy `src` to `dest` (both already canonical from `resolveSafePath`).
 * Resolves 'exists' when `dest` exists and `overwrite` is false.
 */
export async function copyIntoAllowedFolder(
  src: string,
  dest: string,
  options: VerifiedCopyOptions,
): Promise<'copied' | 'exists'> {
  const parent = path.dirname(dest);
  const temp = path.join(parent, `.syncvault-${crypto.randomBytes(8).toString('hex')}.part`);
  // Reading changes nothing through a second hard link — accept one.
  const source = await openPlainFile(src, fsConstants.O_RDONLY, { allowHardLinks: true });
  let landed: string | null = null;
  try {
    await options.beforeWrite?.();
    const out = await fs.open(temp, 'wx');
    try {
      // Written through the handle (not a stream that closes it), so the
      // timestamps below are set on the very file we wrote.
      const input = source.handle.createReadStream({ autoClose: false });
      for await (const chunk of input as AsyncIterable<Buffer>) {
        for (let off = 0; off < chunk.length; ) {
          off += (await out.write(chunk, off, chunk.length - off)).bytesWritten;
        }
      }
      // Keep the capture date: CopyFileW carried the last-write time over.
      await out.utimes(source.stat.atime, source.stat.mtime);
    } finally {
      await out.close().catch(() => undefined);
    }
    // Re-resolve through the policy, not raw realpath: on a mapped network
    // drive realpath answers in UNC form while `dest` (from the policy) keeps
    // the drive form — the policy must accept its own output (CLAUDE.md).
    let safe: string | null;
    try {
      safe = resolveSafePath(temp, { allowedRoots: [...options.allowedRoots] });
    } catch {
      safe = null;
    }
    if (safe === null || !samePath(path.dirname(safe), parent)) {
      landed = await fs.realpath(temp).catch(() => null);
      throw new PathMovedError();
    }
    landed = safe;
  } catch (err) {
    // Remove our own temp file where it really is — the random name was
    // created exclusively by us, so this deletes nothing of anyone else's.
    if (landed !== null) await fs.unlink(landed).catch(() => undefined);
    else await fs.unlink(temp).catch(() => undefined);
    throw err;
  } finally {
    await source.handle.close().catch(() => undefined);
  }

  try {
    if (options.overwrite) {
      await fs.rename(landed, dest);
      return 'copied';
    }
    try {
      await fs.link(landed, dest);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (code === 'EEXIST') return 'exists';
      if (!LINK_UNSUPPORTED.has(code)) throw err;
      try {
        await fs.copyFile(landed, dest, fsConstants.COPYFILE_EXCL);
      } catch (copyErr) {
        if ((copyErr as NodeJS.ErrnoException).code === 'EEXIST') return 'exists';
        throw copyErr;
      }
    }
    return 'copied';
  } finally {
    await fs.unlink(landed).catch(() => undefined);
  }
}
