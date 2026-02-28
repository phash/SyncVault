// ---------------------------------------------------------------------------
// SyncVault — Workflow Move Operation
// ---------------------------------------------------------------------------

import fs from 'node:fs/promises';
import path from 'node:path';
import { copyFiles } from './copy.js';

/**
 * Move all files from `sourcePaths` to `destDir`.
 * Copies first, then deletes originals on success.
 * Returns the list of destination paths.
 */
export async function moveFiles(
  sourcePaths: string[],
  destDir: string,
  sourceRoot?: string,
): Promise<string[]> {
  const destPaths = await copyFiles(sourcePaths, destDir, sourceRoot);

  // Only delete originals after all copies succeed
  for (const src of sourcePaths) {
    await fs.unlink(src).catch(() => {
      // Best-effort: ignore errors on source deletion
    });
  }

  // Clean up empty directories under sourceRoot
  if (sourceRoot) {
    await removeEmptyDirs(sourceRoot).catch(() => undefined);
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
