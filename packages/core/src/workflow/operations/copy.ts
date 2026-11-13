// ---------------------------------------------------------------------------
// SyncVault — Workflow Copy Operation
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { SyncVaultError, WorkflowAbortedError } from '../../models/errors.js';
import { PathChangedError } from './safe-fs.js';
import { executorTempPath } from '../../sync-engine/temp-files.js';

/**
 * How far apart two mtimes may be and still count as "the same file".
 *
 * 2 s is FAT/exFAT's timestamp granularity — the USB sticks and external
 * drives this tool is pointed at most often. A tighter bound made every
 * rerun of a copy onto such a drive a "collision", which is the exact
 * failure (CORE-7) this tolerance exists to remove.
 */
const MTIME_TOLERANCE_MS = 2000;

export interface CopyOptions {
  /**
   * FUNC-M-10: collision policy. By default a copy that would overwrite an
   * existing destination file FAILS LOUDLY (`COPYFILE_EXCL`) so a workflow can
   * never silently destroy a file that happens to share a relative path. Pass
   * `overwrite: true` to opt into replacing existing files.
   */
  overwrite?: boolean;
  /**
   * CORE-7: treat a destination that already holds THIS file — same size,
   * same mtime (which `copyFileTo` itself preserves) — as done instead of as
   * a collision. This is what makes a copy step rerunnable: without it the
   * second run of every scheduled copy workflow failed with `EEXIST` on the
   * first file. A destination that differs is still a collision and still
   * fails loudly unless `overwrite` is set.
   */
  skipIdentical?: boolean;
  /**
   * Review 2026-11-12 #69: replace an existing destination file only when the
   * SOURCE is newer (beyond the mtime tolerance) — a file edited in the
   * source since the last run. A destination that is as new or newer holds
   * someone else's content and still fails loudly (EEXIST). The replace goes
   * through the same temp + rename as `overwrite` (ENG-8).
   */
  overwriteIfNewer?: boolean;
  /**
   * Review 2026-11-12 #69 ("skip" in the editor): leave ANY existing
   * destination file alone. Never silent — each one is handed to
   * `onFileKept`.
   */
  skipExisting?: boolean;
  /** Reporting: `skipExisting` left an existing `dest` in place for `src`. */
  onFileKept?: (src: string, dest: string) => void;
  /**
   * Reporting: `overwrite` / `overwriteIfNewer` replaced an existing `dest`
   * with `src`. Never silent: the previous file is gone (no undo copy).
   */
  onFileReplaced?: (src: string, dest: string) => void;
  /**
   * CORE-9: checked before every file. A cancelled run stops at the next file
   * boundary with a {@link WorkflowAbortedError} instead of copying the rest.
   */
  signal?: AbortSignal;
  /**
   * The write-path policy for every computed target (CORE-7 / CORE-16). In
   * production `resolveSafeWritePath(target, { allowedRoots, root })`: it
   * resolves the PARENT only, refuses a leaf link, applies the deny- and
   * allowlist and refuses a canonical target outside the canonical `root`.
   * Called twice per file — before and after the parent folders are created
   * — and only its returned canonical path is written to. Omitted, the
   * structural confinement below (no `..`, no link inside `destDir`) still
   * applies.
   */
  resolveTarget?: (target: string, root: string) => string;
  /**
   * Per-file failures go here instead of aborting the batch. Without it the
   * first failure throws, which is what `moveFiles` relies on: no original
   * may be unlinked after a copy that did not happen.
   */
  onFileError?: (file: string, err: unknown) => void;
  /**
   * Reporting only: a file is about to be copied. Not called for a copy onto
   * itself. May fire for a file `skipIdentical` then leaves alone.
   */
  onFileStart?: (src: string) => void;
  /**
   * Reporting only: bytes were actually written for `src` — never for a copy
   * onto itself or a `skipIdentical` skip. `sizeBytes` is the source size
   * `preserveTimes` already read (0 when that best-effort stat failed), so
   * reporting costs no extra filesystem call.
   */
  onFileCopied?: (src: string, sizeBytes: number) => void;
}

/**
 * A computed copy target would land outside the destination folder — a
 * source outside its root (`../`), or a symlink / junction inside the
 * destination that leads elsewhere. Preserving the source TREE (CORE-7) made
 * the target a function of attacker-influenced folder names and of whatever
 * sits inside the destination; this is the refusal for both.
 */
export class CopyTargetOutsideDestError extends SyncVaultError {
  constructor(file: string, target: string, reason: string) {
    super(`Refusing to copy "${file}" to "${target}": ${reason}`, 'COPY_TARGET_OUTSIDE_DEST', {
      file,
      target,
    });
    this.name = 'CopyTargetOutsideDestError';
  }
}

/**
 * A copy / move / destination step whose target folder lies inside (or is)
 * one of the source folders feeding it. With the source tree preserved
 * (CORE-7) every run copies the previous run's output again one level deeper
 * — `Data\copy\copy\copy\…` — and reports success each time until the
 * disk is full. Refused before anything is written; a source INSIDE the
 * target is fine (nothing grows).
 */
export class CopyDestInsideSourceError extends SyncVaultError {
  constructor(stepType: string, destDir: string, sourceRoot: string) {
    super(
      `Refusing the ${stepType} step: its target "${destDir}" lies inside its source "${sourceRoot}" — every run would copy the previous output again`,
      'COPY_DEST_INSIDE_SOURCE',
      { destDir, sourceRoot },
    );
    this.name = 'CopyDestInsideSourceError';
  }
}

/**
 * Thrown after a copy / destination step tried every file, naming the ones
 * it could not copy. Per-file errors do not abort the batch (the other files
 * still arrive), but they do fail the step — a copy that silently left files
 * behind is the misbehaviour this tool must not have.
 */
export class CopyFailedError extends SyncVaultError {
  constructor(failures: ReadonlyArray<{ path: string; message: string }>) {
    const shown = failures
      .slice(0, 5)
      .map((f) => `${f.path} (${f.message})`)
      .join('; ');
    const more = failures.length > 5 ? ` (and ${failures.length - 5} more)` : '';
    super(`Could not copy ${failures.length} file(s): ${shown}${more}`, 'COPY_FAILED', {
      failures: failures.slice(0, 50),
    });
    this.name = 'CopyFailedError';
  }
}

/**
 * `src`'s path relative to the deepest root in `roots` that contains it, or
 * its basename when none does.
 *
 * Deepest wins for the same reason `groupFilesByRoot` picks the longest
 * matching root: with `/data` and `/data/sub` both configured, a file under
 * `sub` belongs to `sub`. Containment is decided here, so the result can
 * never start with `..` or be absolute.
 */
export function relativeToDeepestRoot(src: string, roots: readonly string[]): string {
  const resolved = path.resolve(src);
  let best: string | null = null;
  for (const root of roots) {
    const rel = path.relative(path.resolve(root), resolved);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    if (best === null || root.length > best.length) best = path.resolve(root);
  }
  return best === null ? path.basename(resolved) : path.relative(best, resolved);
}

/**
 * Copy all files from `sourcePaths` to `destDir`.
 * Preserves relative paths within `sourceRoot` when provided. Several roots
 * may be passed: each file then keeps its path relative to the deepest root
 * that contains it (CORE-7 — the workflow copy/move/destination steps used
 * to flatten every tree to basenames, so `a/x.txt` and `b/x.txt` collided).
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
  sourceRoot?: string | readonly string[],
  options: CopyOptions = {},
): Promise<string[]> {
  await fs.mkdir(destDir, { recursive: true });

  const results: string[] = [];

  for (const [index, src] of sourcePaths.entries()) {
    if (options.signal?.aborted === true) {
      throw new WorkflowAbortedError(index, sourcePaths.length);
    }
    try {
      results.push(await copyOneConfined(src, destDir, sourceRoot, options));
    } catch (err) {
      if (options.onFileError === undefined) throw err;
      options.onFileError(src, err);
    }
  }

  return results;
}

/**
 * Copy one file of a batch to its place under `destDir`, confined to it.
 *
 * The order is the mkdirAndReverify pattern (M3), per FILE: decide the
 * canonical target, create its parent folders one segment at a time refusing
 * any link on the way, decide AGAIN and require the same answer, then write
 * only that canonical path. A junction planted between the first check and
 * the write changes the second answer, and nothing is written.
 */
async function copyOneConfined(
  src: string,
  destDir: string,
  sourceRoot: string | readonly string[] | undefined,
  options: CopyOptions,
): Promise<string> {
  const relPath =
    typeof sourceRoot === 'string'
      ? path.relative(sourceRoot, src)
      : sourceRoot !== undefined
        ? relativeToDeepestRoot(src, sourceRoot)
        : path.basename(src);
  const target = path.join(destDir, relPath);
  if (!isStrictlyInside(destDir, target)) {
    throw new CopyTargetOutsideDestError(src, target, 'it is not inside the destination folder');
  }
  const resolve = options.resolveTarget ?? ((t: string): string => t);
  const before = resolve(target, destDir);
  if (!isStrictlyInside(destDir, before)) {
    throw new CopyTargetOutsideDestError(src, before, 'it resolves outside the destination folder');
  }
  await mkdirWithoutLinks(destDir, path.dirname(before), src);
  const after = resolve(before, destDir);
  if (after !== before) throw new PathChangedError(target, before, after);
  return copyFileTo(src, after, options);
}

/** True when `child` lies strictly below `root` (lexically). */
function isStrictlyInside(root: string, child: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Create `dir` below `root` one segment at a time, refusing any existing
 * segment that is a symlink / junction or not a folder.
 *
 * `mkdir(..., { recursive: true })` walks straight through a link, so a
 * `dest/a → C:\Windows\…` junction planted inside the destination would
 * receive every file of `a/` — as SYSTEM in service mode. `lstat` does not
 * dereference (Node reports junctions as symbolic links), so each segment is
 * judged as what it IS. `root` itself was validated by the caller.
 */
async function mkdirWithoutLinks(root: string, dir: string, file: string): Promise<void> {
  const rel = path.relative(path.resolve(root), path.resolve(dir));
  if (rel === '') return;
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new CopyTargetOutsideDestError(file, dir, 'its folder is outside the destination');
  }
  let current = path.resolve(root);
  for (const segment of rel.split(path.sep)) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      try {
        await fs.mkdir(current);
      } catch (mkErr) {
        // Created concurrently — judged by the lstat below like any other.
        if ((mkErr as NodeJS.ErrnoException).code !== 'EEXIST') throw mkErr;
      }
      stat = await fs.lstat(current);
    }
    if (stat.isSymbolicLink()) {
      throw new CopyTargetOutsideDestError(
        file,
        current,
        'a folder inside the destination is a link (symlink or junction)',
      );
    }
    if (!stat.isDirectory()) {
      throw new CopyTargetOutsideDestError(file, current, 'a path segment is not a folder');
    }
  }
}

/**
 * Copy ONE file to an exact destination path, creating its parent directory.
 *
 * L8: `copyFiles` derives the destination from `path.relative(sourceRoot, src)`
 * with no `..`/absolute fallback and no name sanitising, which is why the
 * backup run-folder writer must not use it — it would compute a SECOND,
 * unguarded answer to a question `planEntryNames` has already answered for
 * the archive writers. Callers that know the name they want say so here; the
 * collision, mtime and mkdir behaviour is identical either way, so there is
 * only ever one copy implementation.
 */
export async function copyFileTo(
  src: string,
  dest: string,
  options: CopyOptions = {},
): Promise<string> {
  // A copy onto itself — a `destination` step fed by a `copy` step that
  // already wrote into the same folder. The file is exactly where it is
  // wanted; `copyFile` would either EEXIST (EXCL) or truncate it.
  if (path.resolve(src) === path.resolve(dest)) return dest;

  options.onFileStart?.(src);
  await fs.mkdir(path.dirname(dest), { recursive: true });

  // Identical stays identical whatever the conflict setting: `overwrite`
  // re-copying every unchanged file on every run is pure cost.
  if (options.skipIdentical === true && (await isSameFile(src, dest))) {
    return dest;
  }

  if (options.skipExisting === true && (await existsAsAnything(dest))) {
    options.onFileKept?.(src, dest);
    return dest;
  }

  if (options.overwrite || (options.overwriteIfNewer === true && (await isOlderFile(dest, src)))) {
    // ENG-8: overwrite through a sibling temp + rename. `copyFile` onto the
    // existing file truncates it first, so a copy failing halfway (full disk,
    // dropped share) destroyed the previous version AND left a torn file.
    // The temp name has the executor's staging shape, so the scanner never
    // lists it and the startup sweep collects it after a crash.
    // #198: shortened when a long name would push it past the name limit.
    const tmp = executorTempPath(dest, randomUUID());
    // Asked only when someone listens: one more stat per file otherwise.
    const replacing = options.onFileReplaced !== undefined && (await existsAsAnything(dest));
    let copiedSize: number | null = null;
    try {
      await fs.copyFile(src, tmp, fsConstants.COPYFILE_EXCL);
      copiedSize = await preserveTimes(src, tmp);
      await fs.rename(tmp, dest);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
    if (replacing) options.onFileReplaced?.(src, dest);
    options.onFileCopied?.(src, copiedSize ?? 0);
    return dest;
  }

  // ENG-8: remember whether the name was free BEFORE the copy. A copy failing
  // halfway (full disk, dropped share) leaves a partial file at `dest`, and
  // with COPYFILE_EXCL every later run then failed with EEXIST — forever. Only
  // a file THIS call created may be removed: if the name was taken, the copy
  // fails with EEXIST and whatever is there belongs to someone else.
  const wasFree = await fs.lstat(dest).then(
    () => false,
    (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
  );

  // COPYFILE_EXCL makes copyFile reject with EEXIST when the destination
  // already exists, surfacing the collision instead of clobbering it.
  try {
    await fs.copyFile(src, dest, fsConstants.COPYFILE_EXCL);
  } catch (err) {
    if (wasFree && (err as NodeJS.ErrnoException).code !== 'EEXIST') {
      // The source side failing BEFORE anything was created (ENOENT, EACCES)
      // leaves the name free; rm with force is then a no-op.
      await fs.rm(dest, { force: true }).catch(() => undefined);
    }
    throw err;
  }

  const size = await preserveTimes(src, dest);
  options.onFileCopied?.(src, size ?? 0);
  return dest;
}

/**
 * Preserve the source mtime (and atime) on `dest`. Returns the source size
 * from the stat it already makes, or null when that stat failed.
 */
async function preserveTimes(src: string, dest: string): Promise<number | null> {
  let srcStat;
  try {
    srcStat = await fs.stat(src);
  } catch {
    // Best-effort; the copy itself already succeeded.
    return null;
  }
  try {
    await fs.utimes(dest, srcStat.atime, srcStat.mtime);
  } catch {
    // mtime preservation is best-effort (some shares refuse it); the size
    // was still read, so the copy is still counted in full.
  }
  return srcStat.size;
}

/** True when something (file, folder, link) already occupies `p`. */
async function existsAsAnything(p: string): Promise<boolean> {
  return fs.lstat(p).then(
    () => true,
    () => false,
  );
}

/**
 * True when `dest` is a regular file whose mtime is older than `src`'s by more
 * than the tolerance — the previous run's copy of a file edited since.
 */
async function isOlderFile(dest: string, src: string): Promise<boolean> {
  let destStat;
  try {
    destStat = await fs.lstat(dest);
  } catch {
    return false;
  }
  if (!destStat.isFile()) return false;
  const srcStat = await fs.stat(src);
  return srcStat.mtimeMs > destStat.mtimeMs + MTIME_TOLERANCE_MS;
}

/** True when `dest` already holds a file with `src`'s size and mtime. */
async function isSameFile(src: string, dest: string): Promise<boolean> {
  let destStat;
  try {
    destStat = await fs.stat(dest);
  } catch {
    return false;
  }
  if (!destStat.isFile()) return false;
  const srcStat = await fs.stat(src);
  return (
    srcStat.size === destStat.size &&
    Math.abs(srcStat.mtimeMs - destStat.mtimeMs) < MTIME_TOLERANCE_MS
  );
}
