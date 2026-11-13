// ---------------------------------------------------------------------------
// SyncVault — Workflow Move Operation
// ---------------------------------------------------------------------------

import fs from 'node:fs/promises';
import path from 'node:path';
import { copyFiles, readPathOf, sameContent } from './copy.js';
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

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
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
  options: Pick<
    CopyOptions,
    | 'skipIdentical'
    | 'overwrite'
    | 'overwriteIfNewer'
    | 'skipExisting'
    | 'onFileKept'
    | 'onFileReplaced'
    | 'backupBeforeReplace'
    | 'signal'
    | 'onFileStart'
    | 'onFileCopied'
    | 'onFileSkipped'
    | 'resolveSource'
  > = {},
): Promise<string[]> {
  // A cancel during the copy phase throws before any original is removed, so
  // an aborted move leaves every source in place (plus some copies), never
  // a file that exists nowhere.
  const destPaths = await copyFiles(sourcePaths, destDir, sourceRoot, options);

  // Only delete originals after all copies succeed.
  const unlinkFailures: Array<{ path: string; message: string }> = [];
  // #165: the folders a removed original sat in — canonical, as checked.
  const emptiedDirs = new Set<string>();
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
    // #2: the read side was confined to the source root; the unlink must be
    // too. A subfolder swapped for a link after the copy would otherwise make
    // the hash and the unlink below follow it — and delete an outside file
    // that happens to hold the same bytes. Re-validate against the root the
    // file was found under and act ONLY on the path that check returns.
    let original: string;
    try {
      original = readPathOf(src, sourceRoot, options);
    } catch (err) {
      unlinkFailures.push({
        path: src,
        message: `the source changed after the copy (${err instanceof Error ? err.message : String(err)}); source kept`,
      });
      continue;
    }
    // The copy may have SKIPPED this file as "identical" on size and mtime
    // alone — metadata anyone with write access can forge. The source is
    // about to become the only copy that ever existed, so delete it only
    // when the destination provably holds the same bytes.
    let verified: boolean;
    try {
      verified = dest !== undefined && (await sameContent(original, dest));
    } catch (err) {
      // ENOENT on the SOURCE means it is already gone — that satisfies
      // "moved". Anything else (destination missing, unreadable) keeps it.
      if (!(await exists(original))) continue;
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
      await fs.unlink(original);
      emptiedDirs.add(path.dirname(original));
    } catch (err) {
      // ENOENT means the source is already gone — that satisfies "moved".
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') continue;
      const message = err instanceof Error ? err.message : String(err);
      unlinkFailures.push({ path: src, message });
    }
  }

  // Review 2026-11-12 #165: remove the folders the move left empty — for the
  // root arrays the executor passes as well (the cleanup used to run only for
  // a single-string root, so `2024/01..12` stayed behind after every move).
  // Best-effort and non-fatal. Never a configured source root (CORE-7), never
  // a folder that was empty before (it starts at parents of moved files).
  await pruneEmptiedDirs(emptiedDirs, rootsOf(sourceRoot));

  if (unlinkFailures.length > 0) {
    throw new MoveUnlinkError(unlinkFailures);
  }

  return destPaths;
}

function rootsOf(sourceRoot: string | readonly string[] | undefined): string[] {
  if (typeof sourceRoot === 'string') return sourceRoot === '' ? [] : [sourceRoot];
  return [...(sourceRoot ?? [])];
}

/** True when `dir` lies strictly below `root`. */
function strictlyInside(dir: string, root: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(dir));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Walk up from each emptied folder, deepest first, removing it while it is
 * empty and strictly inside the deepest root that contains it. `rmdir` never
 * recurses and fails on a non-empty folder; a link or junction ends the walk
 * (its target is never touched); the first error ends that walk.
 */
async function pruneEmptiedDirs(dirs: ReadonlySet<string>, roots: string[]): Promise<void> {
  const ordered = [...dirs].sort((a, b) => b.length - a.length);
  for (const start of ordered) {
    const root = roots
      .filter((r) => strictlyInside(start, r))
      .sort((a, b) => b.length - a.length)[0];
    if (root === undefined) continue;
    let dir = start;
    while (strictlyInside(dir, root)) {
      try {
        const st = await fs.lstat(dir);
        if (!st.isDirectory() || st.isSymbolicLink()) break;
        await fs.rmdir(dir);
      } catch {
        break;
      }
      dir = path.dirname(dir);
    }
  }
}
