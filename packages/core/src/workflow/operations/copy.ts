// ---------------------------------------------------------------------------
// SyncVault — Workflow Copy Operation
// ---------------------------------------------------------------------------

import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';

export interface CopyOptions {
  /**
   * FUNC-M-10: collision policy. By default a copy that would overwrite an
   * existing destination file FAILS LOUDLY (`COPYFILE_EXCL`) so a workflow can
   * never silently destroy a file that happens to share a relative path. Pass
   * `overwrite: true` to opt into replacing existing files.
   */
  overwrite?: boolean;
}

/**
 * Copy all files from `sourcePaths` to `destDir`.
 * Preserves relative paths within `sourceRoot` when provided.
 * Returns the list of destination paths on success.
 *
 * FUNC-M-10:
 * - Collisions fail loudly by default (no silent overwrite); opt in via
 *   `options.overwrite`.
 * - The destination's modification time is set to the source's, so a later
 *   diff/sync does not see the fresh copy as "newer" than the original.
 */
export async function copyFiles(
  sourcePaths: string[],
  destDir: string,
  sourceRoot?: string,
  options: CopyOptions = {},
): Promise<string[]> {
  await fs.mkdir(destDir, { recursive: true });

  const results: string[] = [];

  for (const src of sourcePaths) {
    const relPath = sourceRoot ? path.relative(sourceRoot, src) : path.basename(src);
    results.push(await copyFileTo(src, path.join(destDir, relPath), options));
  }

  return results;
}

/**
 * Copy ONE file to an exact destination path, creating its parent directory.
 *
 * L8: `copyFiles` derives the destination from `path.relative(sourceRoot, src)`
 * with no `..`/absolute fallback and no name sanitising, which is why the
 * backup run-folder writer must not use it — it would compute a SECOND,
 * unguarded answer to a question `planEntryNames` has already answered for
 * the archive writers. Callers that know the name they want say so here; the
 * collision, mtime and mkdir behaviour is identical either way, so there is
 * only ever one copy implementation.
 */
export async function copyFileTo(
  src: string,
  dest: string,
  options: CopyOptions = {},
): Promise<string> {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  // COPYFILE_EXCL makes copyFile reject with EEXIST when the destination
  // already exists, surfacing the collision instead of clobbering it.
  const mode = options.overwrite ? 0 : fsConstants.COPYFILE_EXCL;
  await fs.copyFile(src, dest, mode);

  // Preserve the source mtime (and atime) on the destination.
  try {
    const srcStat = await fs.stat(src);
    await fs.utimes(dest, srcStat.atime, srcStat.mtime);
  } catch {
    // mtime preservation is best-effort; the copy itself already succeeded.
  }

  return dest;
}
