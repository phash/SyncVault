// ---------------------------------------------------------------------------
// SyncVault — Workflow Move Operation
// ---------------------------------------------------------------------------

import fs from 'node:fs/promises';
import path from 'node:path';
import { copyFiles } from './copy.js';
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
  sourceRoot?: string,
): Promise<string[]> {
  const destPaths = await copyFiles(sourcePaths, destDir, sourceRoot);

  // Only delete originals after all copies succeed.
  const unlinkFailures: Array<{ path: string; message: string }> = [];
  for (const src of sourcePaths) {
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
  if (sourceRoot) {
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
