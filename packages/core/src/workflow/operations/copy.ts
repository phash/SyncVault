// ---------------------------------------------------------------------------
// SyncVault — Workflow Copy Operation
// ---------------------------------------------------------------------------

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants as fsConstants, createReadStream } from 'node:fs';
import path from 'node:path';
import { SyncVaultError, WorkflowAbortedError } from '../../models/errors.js';
import { PathChangedError, claimNameExclusive } from './safe-fs.js';
import {
  EXECUTOR_TEMP_INFIX,
  executorTempPath,
  isExecutorTempName,
} from '../../sync-engine/temp-files.js';
import {
  PERMISSION_BITS,
  flushStagedFile,
  setPlainFileMode,
} from '../../sync-engine/plain-file.js';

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
   * with `src`. Without {@link backupBeforeReplace} the previous file is gone.
   */
  onFileReplaced?: (src: string, dest: string) => void;
  /**
   * Review 2026-11-12 #46: called when an overwrite is about to replace
   * `dest`, after the new bytes are staged and flushed and right before the
   * rename. It keeps the previous version (the workflow executor moves it
   * into the undo trash) and returns a function that puts it back, or
   * undefined when there was nothing to keep. A throw fails this file with
   * `dest` untouched; when the rename then fails, the previous version is put
   * back before the error is thrown.
   */
  backupBeforeReplace?: (dest: string) => Promise<(() => Promise<void>) | undefined>;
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
   * Review 2026-11-12 #2 (workflow half): the READ-path policy for every
   * source file that lies inside one of the source roots. In production
   * `resolveSafeReadPath(src, { allowedRoots, root })`: the parent resolved,
   * a link at the leaf refused, the canonical result required inside the
   * canonical root. A source folder swapped for a link after the scan used to
   * make the engine read — with its own rights — a file from outside the job.
   * Called before anything is created and again right before the read; only
   * the returned path is read. A file outside every root (another step's
   * product) is not judged here.
   */
  resolveSource?: (src: string, root: string) => string;
  /**
   * A staging file (`<dest>.svtmp-<uuid>`) of a copy that failed could not
   * be removed (a lock). Reporting only: the workflow executor passes it on,
   * so the service queues the folder for its start-up temp sweep.
   */
  onTempLeftBehind?: (tmp: string) => void;
  /**
   * Reporting only (review 2026-11-12 #100): the destination refused the
   * source's file times for `dest` (utimes failed). The copy stands, but
   * every later run compares that unchanged file by content — both sides
   * read in full. A throwing listener never fails the copy.
   */
  onTimesNotPreserved?: (dest: string, err: unknown) => void;
  /**
   * The id staging names carry (`<dest>.svtmp-<id>`): the workflow's RUN id.
   * The service's start-up sweep runs while the scheduler is live and, per
   * staging file, asks whether its run is still active — a random id never
   * matched, and the temp carries the SOURCE's (old) mtime from before its
   * flush, so the one-hour age guard alone let the sweep remove a live run's
   * temp mid-flush. Must be a UUID (the only shape the sweep and the scanner
   * recognise); anything else, or a name already taken, uses a random id.
   */
  tempId?: string;
  /**
   * Per-file failures go here instead of aborting the batch. Without it the
   * first failure throws, which is what `moveFiles` relies on: no original
   * may be unlinked after a copy that did not happen.
   */
  onFileError?: (file: string, err: unknown) => void;
  /**
   * Reporting only: a file is about to be copied. Not called for a copy onto
   * itself. May fire for a file `skipIdentical` then leaves alone (that one
   * then gets `onFileSkipped`).
   */
  onFileStart?: (src: string) => void;
  /**
   * Reporting only: bytes were actually written for `src` — never for a copy
   * onto itself or a `skipIdentical` skip. `sizeBytes` is the source size
   * `preserveTimes` already read (0 when that best-effort stat failed), so
   * reporting costs no extra filesystem call.
   */
  onFileCopied?: (src: string, sizeBytes: number) => void;
  /**
   * Reporting only (review 2026-11-12 #36): `src` needed no write — the
   * destination already holds it (`skipIdentical`) or keeps its own file
   * (`skipExisting`). Lets a progress bar move through an unchanged rerun
   * instead of standing at 0 until the step ends. No bytes are claimed.
   */
  onFileSkipped?: (src: string) => void;
  /**
   * Review 2026-11-12 #4: called with the canonical write target once it is
   * decided, before anything is created or written (not for a copy onto
   * itself), in input order. Throwing refuses the write —
   * the workflow executor uses it to keep a run-wide record of which input
   * wrote which target, so two inputs of ONE run mapping to the same name
   * fail loudly instead of the second silently replacing the first.
   */
  claimTarget?: (src: string, target: string) => void;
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
 * Two inputs of one run map to the same destination file (review 2026-11-12
 * #4): two source folders that both hold `Notizen.docx` at their root, both
 * feeding one copy or destination step. The second write would replace the
 * first one's file in the same run — a green run with one of the two files
 * missing. Refused whatever the conflict setting: those settings are about
 * files a PREVIOUS run left, not about two inputs of this one.
 */
export class CopyTargetCollisionError extends SyncVaultError {
  constructor(target: string, firstSource: string, secondSource: string) {
    super(
      `Refusing to copy "${secondSource}" to "${target}": "${firstSource}" was already copied there in this run — two inputs share this name`,
      'COPY_TARGET_COLLISION',
      { target, firstSource, secondSource },
    );
    this.name = 'CopyTargetCollisionError';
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
  const best = deepestRootOf(src, roots);
  return best === undefined ? path.basename(resolved) : path.relative(best, resolved);
}

/** The deepest root in `roots` that strictly contains `src` (resolved), if any. */
function deepestRootOf(src: string, roots: readonly string[]): string | undefined {
  const resolved = path.resolve(src);
  let best: string | undefined;
  for (const root of roots) {
    const rel = path.relative(path.resolve(root), resolved);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    if (best === undefined || root.length > best.length) best = path.resolve(root);
  }
  return best;
}

/**
 * #2: the path `src` is read from — {@link CopyOptions.resolveSource} against
 * the root it lies in, or `src` itself without a resolver or a root.
 */
export function readPathOf(
  src: string,
  sourceRoot: string | readonly string[] | undefined,
  options: CopyOptions,
): string {
  if (options.resolveSource === undefined || sourceRoot === undefined) return src;
  const root = deepestRootOf(src, typeof sourceRoot === 'string' ? [sourceRoot] : sourceRoot);
  return root === undefined ? src : options.resolveSource(src, root);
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
 * - A destination file that is already there is handled by the conflict
 *   options (`overwrite`, `overwriteIfNewer`, `skipExisting`); with none of
 *   them it fails loudly (EEXIST). Two inputs of one call (or one run) that
 *   map to the same name are refused through `claimTarget` (review
 *   2026-11-12 #4) — the conflict options do not apply to that case.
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

  // Review 2026-11-12 #29: a destination folder proved link-free once is not
  // lstat-ed again for every file below it. Only with a `resolveTarget`: its
  // second call after the mkdir re-derives the canonical target from disk,
  // so a folder swapped for a link after it was proved still changes the
  // answer and nothing is written. Without a resolver the full walk stays.
  const verifiedDirs = options.resolveTarget === undefined ? undefined : new Set<string>();
  const total = sourcePaths.length;
  const results = new Array<string | undefined>(total);
  // The first reason to stop dispatching: a cancel, or (without
  // `onFileError`) the first failure. Running files settle first.
  const stops: { error: unknown }[] = [];
  let next = 0;

  const worker = async (): Promise<void> => {
    while (stops.length === 0 && next < total) {
      if (options.signal?.aborted === true) {
        stops.push({ error: new WorkflowAbortedError(next, total) });
        return;
      }
      const index = next++;
      const src = sourcePaths[index] as string;
      try {
        results[index] = await copyOneConfined(src, destDir, sourceRoot, options, verifiedDirs);
      } catch (err) {
        if (options.onFileError === undefined) {
          stops.push({ error: err });
          return;
        }
        options.onFileError(src, err);
      }
    }
  };

  // #29: a few files in flight, so small files on a share are bound by its
  // bandwidth, not by one round trip after another. Dispatched in input
  // order; results kept in input order.
  const width = Math.max(1, Math.min(COPY_CONCURRENCY, total));
  await Promise.all(Array.from({ length: width }, () => worker()));
  const stop = stops[0];
  if (stop !== undefined) throw stop.error;
  return results.filter((r): r is string => r !== undefined);
}

/**
 * How many files one copy / move / destination step copies at once (review
 * 2026-11-12 #29). Small: the gain is overlapping the round trips of a
 * network share, not saturating a local disk.
 */
const COPY_CONCURRENCY = 4;

/**
 * Copy one file of a batch to its place under `destDir`, confined to it.
 *
 * The order is the mkdirAndReverify pattern (M3), per FILE: decide the
 * canonical target, create its parent folders one segment at a time refusing
 * any link on the way, decide AGAIN and require the same answer, then write
 * only that canonical path. A junction planted between the first check and
 * the write changes the second answer, and nothing is written.
 *
 * The target is claimed (`claimTarget`) right after the first decision and
 * before the first await, so with several files in flight the claims still
 * happen in input order.
 */
async function copyOneConfined(
  src: string,
  destDir: string,
  sourceRoot: string | readonly string[] | undefined,
  options: CopyOptions,
  verifiedDirs?: Set<string>,
): Promise<string> {
  const relPath =
    typeof sourceRoot === 'string'
      ? path.relative(sourceRoot, src)
      : sourceRoot !== undefined
        ? relativeToDeepestRoot(src, sourceRoot)
        : path.basename(src);
  // #2: the read side first, so a refused source leaves nothing behind.
  const readFrom = readPathOf(src, sourceRoot, options);
  const target = path.join(destDir, relPath);
  if (!isStrictlyInside(destDir, target)) {
    throw new CopyTargetOutsideDestError(src, target, 'it is not inside the destination folder');
  }
  const resolve = options.resolveTarget ?? ((t: string): string => t);
  const before = resolve(target, destDir);
  if (!isStrictlyInside(destDir, before)) {
    throw new CopyTargetOutsideDestError(src, before, 'it resolves outside the destination folder');
  }
  if (path.resolve(src) !== path.resolve(before)) options.claimTarget?.(src, before);
  await mkdirWithoutLinks(destDir, path.dirname(before), src, verifiedDirs);
  const after = resolve(before, destDir);
  if (after !== before) throw new PathChangedError(target, before, after);
  // Again right before the read: a folder swapped for a link during the
  // mkdir changes the answer, and nothing is read.
  const readNow = readPathOf(src, sourceRoot, options);
  if (readNow !== readFrom) throw new PathChangedError(src, readFrom, readNow);
  return copyFileToChecked(readNow, after, options, true);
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
async function mkdirWithoutLinks(
  root: string,
  dir: string,
  file: string,
  verified?: Set<string>,
): Promise<void> {
  const rel = path.relative(path.resolve(root), path.resolve(dir));
  if (rel === '') return;
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new CopyTargetOutsideDestError(file, dir, 'its folder is outside the destination');
  }
  let current = path.resolve(root);
  for (const segment of rel.split(path.sep)) {
    current = path.join(current, segment);
    if (verified?.has(current) === true) continue;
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
    verified?.add(current);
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
  return copyFileToChecked(src, dest, options, false);
}

/**
 * {@link copyFileTo}; `parentReady` when the caller already created (and
 * proved link-free) the parent folder — `copyOneConfined` — so the
 * recursive mkdir per file is skipped (review 2026-11-12 #29).
 */
async function copyFileToChecked(
  src: string,
  dest: string,
  options: CopyOptions,
  parentReady: boolean,
): Promise<string> {
  // A copy onto itself — a `destination` step fed by a `copy` step that
  // already wrote into the same folder. The file is exactly where it is
  // wanted; `copyFile` would either EEXIST (EXCL) or truncate it.
  if (path.resolve(src) === path.resolve(dest)) return dest;

  options.onFileStart?.(src);
  if (!parentReady) await fs.mkdir(path.dirname(dest), { recursive: true });

  // Identical stays identical whatever the conflict setting: `overwrite`
  // re-copying every unchanged file on every run is pure cost.
  if (options.skipIdentical === true && (await isSameFile(src, dest))) {
    options.onFileSkipped?.(src);
    return dest;
  }

  if (options.skipExisting === true && (await existsAsAnything(dest))) {
    options.onFileKept?.(src, dest);
    options.onFileSkipped?.(src);
    return dest;
  }

  if (options.overwrite || (options.overwriteIfNewer === true && (await isOlderFile(dest, src)))) {
    // ENG-8: overwrite through a sibling temp + rename. `copyFile` onto the
    // existing file truncates it first, so a copy failing halfway (full disk,
    // dropped share) destroyed the previous version AND left a torn file.
    // The temp name has the executor's staging shape, so neither the scanner
    // nor the workflow source walk lists it. The service's start-up sweep
    // walks the copy / move / destination folders of a workflow whose run
    // was cut short or reported a temp it could not remove.
    // #198: shortened when a long name would push it past the name limit.
    // Asked only when someone listens: one more stat per file otherwise.
    const replacing =
      (options.onFileReplaced !== undefined || options.backupBeforeReplace !== undefined) &&
      (await existsAsAnything(dest));
    let copiedSize: number | null;
    let putBack: (() => Promise<void>) | undefined;
    let tmp: string | undefined;
    try {
      ({ tmp, size: copiedSize } = await stageCopyFor(src, dest, options));
      if (replacing) putBack = await options.backupBeforeReplace?.(dest);
      await replaceWith(tmp, dest);
    } catch (err) {
      if (tmp !== undefined) await discardTemp(tmp, options);
      if (putBack !== undefined) {
        try {
          await putBack();
        } catch (restoreErr) {
          throw new SyncVaultError(
            `Could not replace "${dest}" (${errorText(err)}), and its previous version could not be put back (${errorText(restoreErr)}); it is kept in the undo trash`,
            'COPY_UNDO_RESTORE_FAILED',
            { path: dest },
          );
        }
      }
      throw err;
    }
    if (replacing) options.onFileReplaced?.(src, dest);
    options.onFileCopied?.(src, copiedSize ?? 0);
    return dest;
  }

  // Review 2026-11-12 #104: the name is taken by a file the mtimes do not
  // call identical and that is not older than the source. Same size and the
  // same bytes is still the file this copy would write — a FAT32 drive shows
  // every mtime an hour off after the DST change, a share may have refused
  // the earlier `utimes`. Only a real content difference stays the loud
  // EEXIST below.
  if (options.skipIdentical === true && (await sameSizeAndContent(src, dest))) {
    // Best-effort: with the source's mtime the next run takes the fast path.
    await preserveTimes(src, dest, timesReporter(dest, options));
    options.onFileSkipped?.(src);
    return dest;
  }

  // Review 2026-11-12 #105: a new file is staged under a temp name, flushed,
  // and only then claimed under its own name — exclusively, so a name taken
  // in the meantime is still an EEXIST and never overwritten. Written
  // straight to `dest`, a copy cut short by a crash or a power loss left a
  // torn file there that every later run refused with EEXIST (or, with
  // "skip", kept as if it were the user's file).
  let size: number | null;
  let tmp: string | undefined;
  try {
    ({ tmp, size } = await stageCopyFor(src, dest, options));
    await claimNameExclusive(tmp, dest);
  } catch (err) {
    if (tmp !== undefined) await discardTemp(tmp, options);
    throw err;
  }
  options.onFileCopied?.(src, size ?? 0);
  return dest;
}

/** Remove the staging file of a failed copy; a failure is reported, never thrown. */
async function discardTemp(tmp: string, options: CopyOptions): Promise<void> {
  try {
    await fs.rm(tmp, { force: true });
  } catch {
    options.onTempLeftBehind?.(tmp);
  }
}

/**
 * Copy `src` to the fresh temp `tmp`, give it the source's times and flush it
 * to the device (ENG-6: the bytes are on disk before a name points at them).
 * Returns the source size, or null when the best-effort stat failed.
 *
 * A read-only source gives a read-only temp (copyfile carries the mode /
 * FILE_ATTRIBUTE_READONLY over), and the write-access open the flush needs
 * fails on it. The temp is made writable for the flush and read-only again
 * afterwards, as in the sync engine (review 2026-11-12 #6) — through handles
 * proved to be the plain temp, never through its name (security follow-up:
 * a link planted at the name made the service change an outside file). A
 * failing chmod is not swallowed: the file is not committed unflushed.
 */
/**
 * Stage `src` next to `dest` under the run's staging name
 * ({@link CopyOptions.tempId}), or a random one when there is no usable run
 * id or that name is already taken (a temp of this run a failed copy could
 * not remove). A temp this call created and could not finish is removed
 * here; the caller owns the returned one.
 */
async function stageCopyFor(
  src: string,
  dest: string,
  options: CopyOptions,
): Promise<{ tmp: string; size: number | null }> {
  const runId =
    options.tempId !== undefined && isExecutorTempName(`x${EXECUTOR_TEMP_INFIX}${options.tempId}`)
      ? options.tempId
      : undefined;
  const ids = runId === undefined ? [randomUUID()] : [runId, randomUUID()];
  for (const [i, id] of ids.entries()) {
    const tmp = executorTempPath(dest, id);
    try {
      return { tmp, size: await stageCopy(src, tmp, timesReporter(dest, options)) };
    } catch (err) {
      const code = err instanceof Error && 'code' in err ? err.code : undefined;
      // EEXIST: `COPYFILE_EXCL` created nothing — the name is someone else's.
      if (code === 'EEXIST' && i < ids.length - 1) continue;
      if (code !== 'EEXIST') await discardTemp(tmp, options);
      throw err;
    }
  }
  /* c8 ignore next */
  throw new Error('unreachable');
}

async function stageCopy(
  src: string,
  tmp: string,
  onTimesRefused?: (err: unknown) => void,
): Promise<number | null> {
  await fs.copyFile(src, tmp, fsConstants.COPYFILE_EXCL);
  const srcStat = await preserveTimes(src, tmp, onTimesRefused);
  await flushStagedFile(tmp);
  return srcStat?.size ?? null;
}

/**
 * Rename `tmp` over `dest`.
 *
 * Review 2026-11-12 #106: Windows refuses to replace a read-only file (EPERM),
 * and the copy of a read-only source is one — so every later update of that
 * file failed until someone cleared the flag by hand. The rename is tried
 * first: POSIX replaces a read-only file anyway, and there a chmod could fail
 * on another user's file or leave its hard links writable. Only when it is
 * refused with EPERM / EACCES and `dest` is a read-only regular file (`lstat`:
 * a link is never followed) is the flag cleared and the rename tried again.
 * The flag is changed through a handle proved to be the plain file at that
 * name (no link, no other hard link — security follow-up): a destination
 * swapped for a link after the `lstat` fails the file instead.
 * When that still fails, the flag is put back; failing to put it back is
 * said in the error, never swallowed.
 */
async function replaceWith(tmp: string, dest: string): Promise<void> {
  let readOnlyMode: number;
  try {
    await fs.rename(tmp, dest);
    return;
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? err.code : undefined;
    if (code !== 'EPERM' && code !== 'EACCES') throw err;
    const st = await fs.lstat(dest).catch(() => null);
    if (st === null || !st.isFile() || (st.mode & 0o200) !== 0) throw err;
    readOnlyMode = st.mode & PERMISSION_BITS;
  }
  await setPlainFileMode(dest, readOnlyMode | 0o200);
  try {
    await fs.rename(tmp, dest);
  } catch (err) {
    try {
      await setPlainFileMode(dest, readOnlyMode);
    } catch (restoreErr) {
      throw new SyncVaultError(
        `Could not replace "${dest}" (${errorText(err)}), and its read-only flag could not be set back (${errorText(restoreErr)})`,
        'COPY_READONLY_RESTORE_FAILED',
        { path: dest },
      );
    }
    throw err;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Preserve the source mtime (and atime) on `dest`. Returns the size and mode
 * from the source stat it already makes, or null when that stat failed.
 */
async function preserveTimes(
  src: string,
  dest: string,
  onTimesRefused?: (err: unknown) => void,
): Promise<{ size: number; mode: number } | null> {
  let srcStat;
  try {
    srcStat = await fs.stat(src);
  } catch {
    // Best-effort; the copy itself already succeeded.
    return null;
  }
  try {
    await fs.utimes(dest, srcStat.atime, srcStat.mtime);
  } catch (err) {
    // mtime preservation is best-effort (some shares refuse it); the size
    // was still read, so the copy is still counted in full. #100: said, not
    // swallowed — the caller decides how loudly.
    onTimesRefused?.(err);
  }
  return { size: srcStat.size, mode: srcStat.mode };
}

/** {@link CopyOptions.onTimesNotPreserved} for `dest`, never throwing. */
function timesReporter(dest: string, options: CopyOptions): ((err: unknown) => void) | undefined {
  const hook = options.onTimesNotPreserved;
  if (hook === undefined) return undefined;
  return (err) => {
    try {
      hook(dest, err);
    } catch {
      // Reporting only: a throwing listener never fails the copy.
    }
  };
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

/**
 * How far from exactly one hour two mtimes may be and still be read as the
 * DST shift (review 2026-11-12 #104): FAT32 stores local time, so after the
 * change every file on it reads an hour off. The FAT granularity applies.
 */
const DST_SHIFT_MS = 3_600_000;

/**
 * True when `dest` already holds a file with `src`'s size and mtime — or, an
 * hour apart (the DST shift on FAT32), with `src`'s bytes (review 2026-11-12
 * #104: the content decides, never the hour alone).
 */
async function isSameFile(src: string, dest: string): Promise<boolean> {
  let destStat;
  try {
    destStat = await fs.stat(dest);
  } catch {
    return false;
  }
  if (!destStat.isFile()) return false;
  const srcStat = await fs.stat(src);
  if (srcStat.size !== destStat.size) return false;
  const delta = Math.abs(srcStat.mtimeMs - destStat.mtimeMs);
  if (delta < MTIME_TOLERANCE_MS) return true;
  if (Math.abs(delta - DST_SHIFT_MS) < MTIME_TOLERANCE_MS) return sameContent(src, dest);
  return false;
}

/** True when `dest` is a regular file with `src`'s size and bytes. */
async function sameSizeAndContent(src: string, dest: string): Promise<boolean> {
  let destStat;
  try {
    destStat = await fs.lstat(dest);
  } catch {
    return false;
  }
  if (!destStat.isFile()) return false;
  const srcStat = await fs.stat(src);
  return srcStat.size === destStat.size && sameContent(src, dest);
}

/** True when `a` and `b` have the same size and the same SHA-256. */
export async function sameContent(a: string, b: string): Promise<boolean> {
  const [sa, sb] = await Promise.all([fs.stat(a), fs.stat(b)]);
  if (sa.size !== sb.size) return false;
  const [ha, hb] = await Promise.all([sha256File(a), sha256File(b)]);
  return ha === hb;
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
