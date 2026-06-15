// ---------------------------------------------------------------------------
// SyncVault — Workflow Conditional Delete Operation
// ---------------------------------------------------------------------------

import fs from 'node:fs/promises';
import path from 'node:path';
import safeRegex from 'safe-regex2';
import { SyncVaultError } from '../../models/errors.js';

export interface DeleteConditionError {
  /** Path of the file that matched a condition but could not be deleted. */
  path: string;
  /** Error message from the failed `unlink`. */
  message: string;
}

export interface DeleteConditionOptions {
  /** Delete files older than this many days. */
  olderThanDays?: number;
  /** Delete files larger than this many kilobytes. */
  largerThanKb?: number;
  /** Delete files whose name matches this regex. */
  nameRegex?: string;
  /**
   * FUNC-L-11: called for each file that MATCHED a delete condition but whose
   * `unlink` failed (EACCES, read-only, etc.). Previously a single broad
   * `try` wrapped both `stat` and `unlink`, so a failed deletion was silently
   * dropped from the result and no error surfaced — the user believed the
   * cleanup ran while the targeted file still existed. Failures are now
   * distinct from "did not match" and are reported here.
   */
  onError?: (error: DeleteConditionError) => void;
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
    // Phase 1: evaluate the condition. A stat failure here means "couldn't
    // evaluate" (file vanished, permission denied) — that is NOT a failed
    // deletion, so it is skipped quietly as before.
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
    } catch {
      // Could not evaluate the condition for this file — skip.
      continue;
    }

    if (!matches) continue;

    // Phase 2: the file MATCHED — its deletion is now expected. FUNC-L-11: a
    // failure here is a real failed deletion and must be surfaced, not folded
    // into the "did not match" bucket.
    try {
      await fs.unlink(filePath);
      deleted.push(filePath);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      options.onError?.({ path: filePath, message });
    }
  }

  return deleted;
}
