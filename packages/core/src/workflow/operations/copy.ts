// ---------------------------------------------------------------------------
// SyncVault — Workflow Copy Operation
// ---------------------------------------------------------------------------

import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Copy all files from `sourcePaths` to `destDir`.
 * Preserves relative paths within `sourceRoot` when provided.
 * Returns the list of destination paths on success.
 */
export async function copyFiles(
  sourcePaths: string[],
  destDir: string,
  sourceRoot?: string,
): Promise<string[]> {
  await fs.mkdir(destDir, { recursive: true });

  const results: string[] = [];

  for (const src of sourcePaths) {
    const relPath = sourceRoot ? path.relative(sourceRoot, src) : path.basename(src);
    const dest = path.join(destDir, relPath);

    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest);
    results.push(dest);
  }

  return results;
}
