// ---------------------------------------------------------------------------
// SyncVault — Workflow Move Operation
// ---------------------------------------------------------------------------

import fs from 'node:fs/promises';
import path from 'node:path';
import { copyFiles } from './copy.js';
import type { CopyOptions } from './copy.js';
import { SyncVaultError } from '../../models/errors.js';

/**
 * Thrown when a move copied a source to the destination but could not remove
 * the original — the file is now DUPLICATED, not moved. FUNC-M-10: this must
 * be surfaced, never swallowed, so the caller knows the source still exists.
 */
export class MoveUnlinkError extends SyncVaultError {
  constructor(failures: Array<{ path: string; message: string }>) {
    super(
      `Move copied ${failures.length} file(s) but failed to remove the ` +
        `original(s): ${failures.map((f) => `${f.path} (${f.message})`).join('; ')}`,
      'MOVE_UNLINK_FAILED',
      { failures },
    );
    this.name = 'MoveUnlinkError';
  }
}

/**
 * Move all files from `sourcePaths` to `destDir`.
 * Copies first, then deletes originals on success.
 * Returns the list of destination paths.
 *
 * FUNC-M-10: a failure to remove an original after a successful copy is
 * collected and thrown as a {@link MoveUnlinkError} — the previous
 * `.catch(() => {})` silently hid the "copied but not removed" case, leaving a
 * duplicate while reporting success.
 */
export async function moveFiles(
  sourcePaths: string[],
  destDir: string,
  sourceRoot?: string | readonly string[],
  options: Pick<CopyOptions, 'skipIdentical' | 'signal'> = {},
): Promise<string[]> {
  // A cancel during the copy phase throws before any original is removed, so
  // an aborted move leaves every source in place (plus some copies), never
  // a file that exists nowhere.
  const destPaths = await copyFiles(sourcePaths, destDir, sourceRoot, options);

  // Only delete originals after all copies succeed.
  const unlinkFailures: Array<{ path: string; message: string }> = [];
  for (const [index, src] of sourcePaths.entries()) {
    // A file "moved" onto itself (its relative path maps back to where it
    // already is) was left alone by the copy — unlinking it now would delete
    // the only copy there is.
    const dest = destPaths[index];
    if (dest !== undefined && path.resolve(dest) === path.resolve(src)) continue;
    try {
      await fs.unlink(src);
    } catch (err) {
      // ENOENT means the source is already gone — that satisfies "moved".
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') continue;
      const message = err instanceof Error ? err.message : String(err);
      unlinkFailures.push({ path: src, message });
    }
  }

  // Clean up empty directories under sourceRoot (best-effort, non-fatal).
  // Single-root legacy callers only: `removeEmptyDirs` also removes the root
  // itself once it is empty, and the workflow executor passes the user's
  // configured SOURCE FOLDERS as roots — deleting those is not part of
  // "move these files".
  if (typeof sourceRoot === 'string' && sourceRoot !== '') {
    await removeEmptyDirs(sourceRoot).catch(() => undefined);
  }

  if (unlinkFailures.length > 0) {
    throw new MoveUnlinkError(unlinkFailures);
  }

  return destPaths;
}

async function removeEmptyDirs(dir: string): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await removeEmptyDirs(path.join(dir, entry.name));
    }
  }
  const remaining = await fs.readdir(dir);
  if (remaining.length === 0) {
    await fs.rmdir(dir).catch(() => undefined);
  }
}
