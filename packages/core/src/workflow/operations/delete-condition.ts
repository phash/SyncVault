// ---------------------------------------------------------------------------
// SyncVault — Workflow Conditional Delete Operation
// ---------------------------------------------------------------------------

import fs from 'node:fs/promises';
import path from 'node:path';
import safeRegex from 'safe-regex2';
import { SyncVaultError } from '../../models/errors.js';

export interface DeleteConditionOptions {
  /** Delete files older than this many days. */
  olderThanDays?: number;
  /** Delete files larger than this many kilobytes. */
  largerThanKb?: number;
  /** Delete files whose name matches this regex. */
  nameRegex?: string;
}

/**
 * Delete files from `sourcePaths` that match the given conditions.
 * A file is deleted if it matches ANY of the specified conditions.
 * Returns the list of paths that were deleted.
 */
export async function deleteFilesConditionally(
  sourcePaths: string[],
  options: DeleteConditionOptions,
): Promise<string[]> {
  const now = Date.now();
  const olderThanMs =
    options.olderThanDays !== undefined ? options.olderThanDays * 24 * 60 * 60 * 1000 : undefined;
  const largerThanBytes =
    options.largerThanKb !== undefined ? options.largerThanKb * 1024 : undefined;
  // SEC-C6: Reject potentially catastrophic regexes before compiling
  if (options.nameRegex && !safeRegex(options.nameRegex)) {
    throw new SyncVaultError('Unsafe regex pattern (possible ReDoS)', 'UNSAFE_REGEX', {
      nameRegex: options.nameRegex,
    });
  }
  const regex = options.nameRegex ? new RegExp(options.nameRegex) : undefined;

  const deleted: string[] = [];

  for (const filePath of sourcePaths) {
    let matches = false;

    try {
      const stat = await fs.stat(filePath);

      if (olderThanMs !== undefined && now - stat.mtimeMs > olderThanMs) {
        matches = true;
      }
      if (largerThanBytes !== undefined && stat.size > largerThanBytes) {
        matches = true;
      }
      if (regex && regex.test(path.basename(filePath))) {
        matches = true;
      }

      if (matches) {
        await fs.unlink(filePath);
        deleted.push(filePath);
      }
    } catch {
      // Skip files that can't be stat'd or deleted
    }
  }

  return deleted;
}
