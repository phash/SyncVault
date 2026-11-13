// ---------------------------------------------------------------------------
// SyncVault — moving a file into (and out of) the undo trash
// ---------------------------------------------------------------------------
// Shared by the sync engine (`SyncExecutor`) and the workflow copy / move /
// destination steps (review 2026-11-12 #46): both put the previous version of
// a destination file into `<undo dir>/<run id>/…` before replacing it.

import { constants as fsConstants } from 'node:fs';
import { lstat, open, rm } from 'node:fs/promises';

/**
 * Copy `from` to a NEW file `to` without following a link at either end.
 *
 * Security review of CORE-4: the EXDEV fallback runs in the (privileged)
 * service, so a plain `copyFile` there would read whatever a link planted at
 * `from` points to and copy it into the trash. The source is opened with
 * `O_NOFOLLOW` where the platform has it (POSIX; on Windows the constant is
 * absent and the caller's `lstat` refusal is the guard) and the target with
 * `O_EXCL`, which refuses to open through an existing link.
 */
export async function copyFileNoFollow(from: string, to: string): Promise<void> {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const src = await open(from, fsConstants.O_RDONLY | noFollow);
  try {
    const srcStat = await src.stat();
    if (!srcStat.isFile()) {
      throw new Error(`refusing to copy ${from}: not a regular file`);
    }
    const dst = await open(to, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL);
    let complete = false;
    try {
      // Plain read/write loop on the two handles: bounded memory, and the
      // handles stay ours to close (no stream auto-close interplay).
      const buf = Buffer.allocUnsafe(1024 * 1024);
      for (;;) {
        const { bytesRead } = await src.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        let off = 0;
        while (off < bytesRead) {
          const { bytesWritten } = await dst.write(buf, off, bytesRead - off);
          off += bytesWritten;
        }
      }
      // The copy keeps the original's modification time, as a same-volume
      // rename does — a restored file is not "newer" than it was. Cosmetic,
      // so a volume that refuses timestamps does not fail the move.
      await dst.utimes(srcStat.atime, srcStat.mtime).catch(() => undefined);
      // Review 2026-11-12 #70: the bytes reach the device before the caller
      // unlinks the original. Without it a power cut after the unlink left
      // an empty trash file — the only copy left — behind an undo row.
      await dst.datasync();
      complete = true;
    } finally {
      await dst.close();
      // We created `to` (O_EXCL): a copy that did not complete is ours to
      // remove, so nobody takes a partial file for the previous version.
      if (!complete) await rm(to, { force: true }).catch(() => undefined);
    }
  } finally {
    await src.close();
  }
}

/** The file operations {@link moveFileAcrossVolumes} uses (test seams). */
export interface MoveFileOps {
  rename(from: string, to: string): Promise<void>;
  copyNoFollow(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

function errorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

/**
 * Move a file, falling back to copy + verify + unlink across volumes.
 *
 * CORE-4: the undo trash lives under the app data dir (C:), so for every
 * destination on another drive `rename` throws `EXDEV` — before this every
 * overwrite and delete on a D:/USB/NAS destination failed. The fallback
 * never loses the original: it is unlinked only after the copy exists with
 * the same size, and a short copy is removed again and reported.
 */
export async function moveFileAcrossVolumes(
  from: string,
  to: string,
  ops: MoveFileOps,
): Promise<void> {
  try {
    await ops.rename(from, to);
    return;
  } catch (err) {
    if (errorCode(err) !== 'EXDEV') throw err;
  }
  // Security review: the fallback copies bytes, so it must not be steered
  // through a link (rename above moves a link itself, harmlessly).
  const before = await lstat(from);
  if (before.isSymbolicLink() || !before.isFile()) {
    throw new Error(`refusing cross-volume move of ${from}: not a regular file`);
  }
  await ops.copyNoFollow(from, to);
  const [src, copied] = await Promise.all([lstat(from), lstat(to)]);
  if (src.size !== copied.size) {
    await rm(to, { force: true }).catch(() => undefined);
    throw new Error(
      `cross-volume move of ${from} failed verification: ${src.size} bytes, copied ${copied.size}; original left in place`,
    );
  }
  try {
    await ops.unlink(from);
  } catch (err) {
    // The copy is good but the original cannot be removed: drop the copy so
    // the caller does not proceed as if the move happened.
    await rm(to, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * CORE-3: hand out a backup path no other backup uses. Two originals whose
 * names differ only in case (a case-sensitive share seen from Windows) map
 * to one NTFS path; `rename` onto it would REPLACE the first backup — a
 * silently lost undo. Same for a second backup of one path in one run.
 * Candidates are checked against `reserved` (keys made by `fold`, so
 * concurrent workers cannot pick the same name) and the disk.
 */
export async function reserveFreePath(
  base: string,
  reserved: Set<string>,
  fold: (p: string) => string,
): Promise<string> {
  for (let i = 0; ; i++) {
    const candidate = i === 0 ? base : `${base}~${i}`;
    const key = fold(candidate);
    if (reserved.has(key)) continue;
    reserved.add(key);
    try {
      await lstat(candidate);
      continue; // taken on disk (case-insensitively on NTFS)
    } catch {
      return candidate;
    }
  }
}
