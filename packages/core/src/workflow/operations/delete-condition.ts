// ---------------------------------------------------------------------------
// SyncVault — Workflow Conditional Delete Operation
// ---------------------------------------------------------------------------

import fs from 'node:fs/promises';
import path from 'node:path';
import safeRegex from 'safe-regex2';
import { SyncVaultError, WorkflowAbortedError } from '../../models/errors.js';

/**
 * CORE-11: thrown AFTER a delete / delete-condition step has attempted every
 * file, naming the ones it could not remove. Same shape as `MoveUnlinkError`:
 * the step used to `unlink(...).catch(() => undefined)` and then log
 * "Deleted N file(s)" — a cleanup job that reported success while the files
 * it was meant to remove were all still there.
 */
export class DeleteFailedError extends SyncVaultError {
  constructor(failures: ReadonlyArray<DeleteConditionError>) {
    const shown = failures
      .slice(0, 5)
      .map((f) => `${f.path} (${f.message})`)
      .join('; ');
    const more = failures.length > 5 ? ` (and ${failures.length - 5} more)` : '';
    super(`Could not delete ${failures.length} file(s): ${shown}${more}`, 'DELETE_FAILED', {
      failures: failures.slice(0, 50),
    });
    this.name = 'DeleteFailedError';
  }
}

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
  /** CORE-9: checked before every file; a cancel stops at the next boundary. */
  signal?: AbortSignal;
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

  for (const [index, filePath] of sourcePaths.entries()) {
    if (options.signal?.aborted === true) {
      throw new WorkflowAbortedError(index, sourcePaths.length);
    }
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
