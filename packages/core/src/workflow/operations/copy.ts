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
    const dest = path.join(destDir, relPath);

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

    results.push(dest);
  }

  return results;
}
