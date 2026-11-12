// ---------------------------------------------------------------------------
// SyncVault — Workflow Move Operation
// ---------------------------------------------------------------------------

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFiles } from './copy.js';
import type { CopyOptions } from './copy.js';
import { SyncVaultError, WorkflowAbortedError } from '../../models/errors.js';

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
/** Byte-for-byte equality via streamed SHA-256 (bounded memory). */
async function sameContent(a: string, b: string): Promise<boolean> {
  const [sa, sb] = await Promise.all([fs.stat(a), fs.stat(b)]);
  if (sa.size !== sb.size) return false;
  const [ha, hb] = await Promise.all([sha256File(a), sha256File(b)]);
  return ha === hb;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export async function moveFiles(
  sourcePaths: string[],
  destDir: string,
  sourceRoot?: string | readonly string[],
  options: Pick<
    CopyOptions,
    | 'skipIdentical'
    | 'overwrite'
    | 'overwriteIfNewer'
    | 'skipExisting'
    | 'onFileKept'
    | 'onFileReplaced'
    | 'signal'
    | 'onFileStart'
    | 'onFileCopied'
  > = {},
): Promise<string[]> {
  // A cancel during the copy phase throws before any original is removed, so
  // an aborted move leaves every source in place (plus some copies), never
  // a file that exists nowhere.
  const destPaths = await copyFiles(sourcePaths, destDir, sourceRoot, options);

  // Only delete originals after all copies succeed.
  const unlinkFailures: Array<{ path: string; message: string }> = [];
  for (const [index, src] of sourcePaths.entries()) {
    // Review 2026-11-12 #105: this loop reads every file twice (both hashes)
    // before removing its original — for a large move, minutes after the
    // step's bar is already full — and Stop was not looked at once. Checked
    // at the file boundary, like the copy phase (CORE-9): the files handled
    // so far are moved, the rest stay at both places. Nothing is removed
    // after this point, so a cancel can never lose a file.
    if (options.signal?.aborted === true) {
      throw new WorkflowAbortedError(index, sourcePaths.length);
    }
    // A file "moved" onto itself (its relative path maps back to where it
    // already is) was left alone by the copy — unlinking it now would delete
    // the only copy there is.
    const dest = destPaths[index];
    if (dest !== undefined && path.resolve(dest) === path.resolve(src)) continue;
    // The copy may have SKIPPED this file as "identical" on size and mtime
    // alone — metadata anyone with write access can forge. The source is
    // about to become the only copy that ever existed, so delete it only
    // when the destination provably holds the same bytes.
    let verified: boolean;
    try {
      verified = dest !== undefined && (await sameContent(src, dest));
    } catch (err) {
      // ENOENT on the SOURCE means it is already gone — that satisfies
      // "moved". Anything else (destination missing, unreadable) keeps it.
      if (!(await exists(src))) continue;
      verified = false;
      unlinkFailures.push({
        path: src,
        message: `could not verify the destination (${err instanceof Error ? err.message : String(err)}); source kept`,
      });
      continue;
    }
    if (!verified) {
      unlinkFailures.push({
        path: src,
        message: 'destination does not hold the same content; source kept',
      });
      continue;
    }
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
