import { EventEmitter } from 'node:events';
import {
  copyFile,
  lstat,
  mkdir,
  open,
  rm,
  rmdir,
  stat,
  rename,
  unlink,
  utimes,
} from 'node:fs/promises';
import { constants as fsConstants, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join, relative, isAbsolute, resolve } from 'node:path';
import type {
  SyncPlan,
  SyncProgress,
  SyncResult,
  SyncCopyAction,
  SyncDeleteAction,
} from '../models/types.js';
import {
  createRunPathPolicy,
  resolveSafePath,
  type PathPolicy,
} from '../models/file-path-policy.js';
import type { PauseController } from './pause-controller.js';
import { executorTempPath } from './temp-files.js';
import { SPEED_WINDOW_MS } from '../models/transfer-speed.js';
import { defaultHandleOps, flushStagedFile, type HandleOps } from './plain-file.js';

/**
 * Filesystem seam for the executor's commit path. Production uses
 * `node:fs/promises`; tests inject an `EXDEV`-throwing `rename` or a failing
 * commit to cover the cross-volume and rollback branches on any host.
 */
export interface SyncExecutorFsOps {
  rename(from: string, to: string): Promise<void>;
  copyFile(from: string, to: string, mode?: number): Promise<void>;
  /**
   * Cross-volume copy used by the EXDEV fallback. Must not follow a link at
   * either end — see {@link copyFileNoFollow}.
   */
  copyNoFollow(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
  stat(path: string): Promise<Stats>;
  utimes(path: string, atime: Date, mtime: Date): Promise<void>;
  /**
   * ENG-6: flush a staged file's data to the device before it is renamed
   * over the destination. Without it a power loss shortly after the rename
   * can leave the NEW name pointing at a zero-length or partly written file
   * on filesystems that commit the rename before the data (ext4 without
   * auto_da_alloc, NTFS write-back) — while the previous version already
   * sits in the undo trash. Acts on a handle {@link flushStagedFile} opened
   * and proved to be the plain staged file; `path` is for reporting.
   */
  datasync(handle: FileHandle, path: string): Promise<void>;
  /**
   * Review 2026-11-12 #6: a staged copy of a read-only source is read-only
   * too (copyfile carries the mode / FILE_ATTRIBUTE_READONLY over), and the
   * write-access open the flush needs fails on it. The temp is made writable
   * for the flush and given its mode back before the rename — through a
   * handle, never through the name (security follow-up: a link planted at
   * the name made the service change an outside file's mode).
   */
  chmod(handle: FileHandle, mode: number, path: string): Promise<void>;
  /**
   * Remove a staging file after a failed copy. A failure (a lock held by an
   * antivirus scanner, say) is reported as `temp-left-behind`, so the service
   * queues the folder for its start-up sweep.
   */
  removeTemp(path: string): Promise<void>;
}

const defaultExecutorFs: SyncExecutorFsOps = {
  rename: (from, to) => rename(from, to),
  copyFile: (from, to, mode) => copyFile(from, to, mode),
  copyNoFollow: (from, to) => copyFileNoFollow(from, to),
  unlink: (p) => unlink(p),
  stat: (p) => stat(p),
  utimes: (p, atime, mtime) => utimes(p, atime, mtime),
  datasync: (h, p) => defaultHandleOps.datasync(h, p),
  chmod: (h, mode, p) => defaultHandleOps.chmod(h, mode, p),
  removeTemp: (p) => rm(p, { force: true }),
};

/**
 * TST-9: the executor result plus the relative paths of every conflict the
 * plan left unresolved (manual strategy). They are still counted in
 * `filesSkipped` for compatibility, but a conflict is NOT a skip — the user
 * has two diverging versions and has to be told.
 */
export interface SyncExecutorResult extends SyncResult {
  conflicts: string[];
}

/**
 * Copy `from` to a NEW file `to` without following a link at either end.
 *
 * Security review of CORE-4: the EXDEV fallback runs in the (privileged)
 * service, so a plain `copyFile` there would read whatever a link planted at
 * `from` points to and copy it into the trash. The source is opened with
 * `O_NOFOLLOW` where the platform has it (POSIX; on Windows the constant is
 * absent and the caller's `lstat` refusal is the guard) and the target with
 * `O_EXCL`, which refuses to open through an existing link.
 */
async function copyFileNoFollow(from: string, to: string): Promise<void> {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const src = await open(from, fsConstants.O_RDONLY | noFollow);
  try {
    if (!(await src.stat()).isFile()) {
      throw new Error(`refusing to copy ${from}: not a regular file`);
    }
    const dst = await open(to, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL);
    try {
      // Plain read/write loop on the two handles: bounded memory, and the
      // handles stay ours to close (no stream auto-close interplay).
      const buf = Buffer.allocUnsafe(1024 * 1024);
      for (;;) {
        const { bytesRead } = await src.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        let off = 0;
        while (off < bytesRead) {
          const { bytesWritten } = await dst.write(buf, off, bytesRead - off);
          off += bytesWritten;
        }
      }
    } finally {
      await dst.close();
    }
  } finally {
    await src.close();
  }
}

function errorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface SyncExecutorOptions {
  /** Path to the .syncvault-trash directory for undo backups. */
  undoDir?: string;
  /** When true, no files are actually copied or deleted. */
  dryRun?: boolean;
  /**
   * PERF-01 (v0.5.x): maximum number of file copies/deletes processed
   * concurrently. Defaults to 1, which is byte-for-byte equivalent to the
   * historical serial loop (one in-flight op, dispatched in index order).
   * The production caller raises this to overlap per-file syscall latency
   * and saturate the disk on many-small-file backups.
   */
  concurrency?: number;
  /**
   * REL-03 (v0.5.x): when true, re-`stat` each freshly written destination
   * file and compare its size against the planned size. Turns a silent bad
   * write (AV quarantine, a network FS that lies about `rename`) into a loud
   * per-file error instead of a falsely-successful run. Cheap (one stat per
   * file); off by default to preserve the historical behaviour for callers
   * that have not opted in.
   */
  verifyAfterWrite?: boolean;
  /**
   * REL-01 / audit A-1 (v0.5.x): when set, every per-file write/delete target
   * is re-validated through {@link resolveSafeWritePath} against these roots
   * *after* the recursive `mkdir` and the canonical result is used for the
   * actual fs op. Closes the symlink/junction TOCTOU the routes were already
   * hardened against but the engine's own (higher-volume) write loop was not.
   * Optional so existing unit-test call sites keep working without it
   * (defense-in-depth).
   */
  allowedRoots?: string[];
  /**
   * CORE-3: platform whose filesystem semantics apply to undo-backup names.
   * On win32 two backup paths that differ only in case are the SAME file, so
   * the second backup would replace the first. Injectable for tests; defaults
   * to `process.platform`.
   */
  platform?: NodeJS.Platform;
  /**
   * Start of the RUN (the `runs` row's `started_at`, ms epoch) — before the
   * scan and the plan, and the original start on a resumed run. Carried on
   * every progress sample as `runStartedAt`, so the live run average divides
   * by the same wall time as the stored one. Defaults to the start of this
   * `execute()` pass. Display-only.
   */
  runStartedAt?: number;
  /** Test seam — see {@link SyncExecutorFsOps}. */
  fsOps?: Partial<SyncExecutorFsOps>;
  /**
   * Review 2026-11-12 #199: waits between the attempts of a rename that
   * Windows refused with EPERM / EACCES / EBUSY (antivirus or the indexer
   * holding a freshly closed file). Test seam; defaults to
   * {@link RENAME_RETRY_DELAYS_MS}.
   */
  renameRetryDelaysMs?: readonly number[];
}

/** #199: about 1.9 s in all — bounded, so a cancel is never held up long. */
export const RENAME_RETRY_DELAYS_MS: readonly number[] = [50, 100, 250, 500, 1000];

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

// ---------------------------------------------------------------------------
// SyncExecutor
// ---------------------------------------------------------------------------

/** A file at least this large gets a progress sample before its copy starts. */
export const BIG_FILE_BYTES = 64 * 1024 * 1024;

/**
 * Executes a `SyncPlan` by physically copying and deleting files on disk.
 *
 * - Emits `'progress'`    — {@link SyncProgress} after each file operation.
 * - Emits `'file-error'`  — `{ path: string; error: string }` on per-file errors.
 * - Emits `'file-copied'` — `{ source: string; dest: string; size: number }` after a copy.
 * - Emits `'file-deleted'` — `{ path: string }` after a delete.
 * - Emits `'undo-backup-moved'` — `{ runId, originalPath, backupPath, action,
 *   size }` the moment a file has been moved into the undo trash, BEFORE the
 *   operation it backs commits (ENG-6). A listener that persists the undo row
 *   synchronously here leaves no window in which a crash strands a file in
 *   the trash with no row pointing at it.
 * - Emits `'temp-left-behind'` — `{ path }` when the staging file of a copy
 *   that did not commit could not be removed (the service queues the folder
 *   for its start-up temp sweep).
 * - Emits `'undo-backup-restored'` — `{ backupPath }` when a failed overwrite
 *   moved that backup back into place: the row from `undo-backup-moved` is
 *   void.
 * - Emits `'undo-backup-created'` — as `undo-backup-moved`, but only once the
 *   operation committed (or, as `action: 'delete'`, when a rollback failed and
 *   the trash copy is the only one left).
 *
 * Per-file errors are recorded but do **not** abort the run.
 */
export class SyncExecutor extends EventEmitter {
  private readonly fs: SyncExecutorFsOps;
  private readonly fold: (p: string) => string;
  private readonly platform: NodeJS.Platform;
  /** Backup paths handed out by this executor (folded on win32). */
  private readonly reservedBackups = new Set<string>();

  constructor(private options: SyncExecutorOptions = {}) {
    super();
    this.fs = { ...defaultExecutorFs, ...options.fsOps };
    const platform = options.platform ?? process.platform;
    this.platform = platform;
    this.fold =
      platform === 'win32' ? (p: string): string => p.toLowerCase() : (p: string): string => p;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Execute the given sync plan.
   *
   * @param plan            — The plan produced by DiffCalculator.
   * @param sourceRoot      — Absolute path to the source directory.
   * @param destRoot        — Absolute path to the destination directory.
   * @param runId           — Unique identifier for this run.
   * @param pauseController — Optional controller to pause execution after the current file.
   * @param signal          — Optional AbortSignal. When aborted mid-plan, the
   *                          executor stops at the next file boundary and
   *                          returns a partial result with `result.cancelled === true`.
   *                          This is the STABILITY-H1 fix (v0.2.3) — before
   *                          v0.2.3 the for-loop ran to completion regardless
   *                          of `SyncEngineService.cancelJob`, so a cancel on
   *                          a 10k-file plan took as long as the run itself.
   * @returns A `SyncResult` summarising the run. If paused, `result.paused` is true
   *          and `result.remainingPlan` contains the unfinished work. If
   *          cancelled mid-run, `result.cancelled` is true and
   *          `result.remainingPlan` contains what was NOT executed.
   */
  async execute(
    plan: SyncPlan,
    sourceRoot: string,
    destRoot: string,
    runId: string,
    pauseController?: PauseController,
    signal?: AbortSignal,
  ): Promise<SyncExecutorResult> {
    const startedAt = Date.now();
    // #28: one path policy per run — the roots are canonicalised once, every
    // checked path's parent fresh on each call (see createRunPathPolicy).
    const policy = createRunPathPolicy();
    /** Display-only: the run's start for the live average (see options). */
    const runStartedAt = this.options.runStartedAt ?? startedAt;
    const errors: Array<{ path: string; error: string }> = [];

    const filesTotal = plan.toCopy.length + plan.toDelete.length;
    // v0.3.0: planned total bytes for the whole run, computed once and
    // held constant. Before v0.3.0 the progress emission used the
    // running `bytesCopied` counter for BOTH sides, which made the UI
    // display `X / X MB` (same number both sides) for every running job.
    const bytesPlanned = plan.toCopy.reduce((sum, a) => sum + a.fileInfo.size, 0);
    let filesCopied = 0;
    let filesDeleted = 0;
    let bytesCopied = 0;
    let nextCopyIndex = 0;
    let nextDeleteIndex = 0;
    let cancelled = false;

    // v0.3.0: rolling-window samples for the 3s average copy speed in
    // `SyncProgress.bytesPerSecond`. Each sample is `{ ts, bytes }`
    // captured at the moment emitProgress() runs. Trimmed to SPEED_WINDOW_MS
    // of history on every emission; oldest-sample bytes subtracted from
    // newest-sample bytes gives throughput over a real observed window.
    // Kept on the call stack so multiple concurrent execute() calls do
    // not share state (the executor instance itself may be reused).
    const speedSamples: Array<{ ts: number; bytes: number }> = [];

    // PERF-01 (v0.5.x): cap on concurrent file operations. Defaults to 1, so
    // the behaviour is byte-for-byte identical to the historical serial loop
    // (one in-flight op, dispatched in index order, abort/pause checked
    // between dispatches); the service raises it for throughput.
    const concurrency = Math.max(1, this.options.concurrency ?? 1);

    // FUNC-M-05: directories that lose a file to a delete — candidates for
    // empty-directory cleanup once the delete phase finishes.
    const emptiedDirs = new Set<string>();

    // -- Copy actions: bounded-concurrency pool -----------------------------
    // Files are dispatched strictly in index order, so the un-dispatched tail
    // is always a clean suffix slice for the remaining-plan / cancel
    // accounting. Already-dispatched files are awaited to completion even
    // after an abort/pause (they stop at their own boundary), exactly as the
    // serial loop let the current in-flight file finish. The ENGINE-B1
    // reverse-direction handling and the STABILITY-C2 atomic temp+rename now
    // live in copyOne().
    {
      const inFlight = new Set<Promise<void>>();
      // #9 safety net: two copies in one run whose targets are ONE file on
      // this platform (names differing only in case, on win32) would replace
      // each other — or, running concurrently, share one temp file. The diff
      // already refuses such twins; a plan built elsewhere is caught here.
      const targets = new Set<string>();
      const runCopy = async (action: SyncCopyAction): Promise<void> => {
        const relPath = action.fileInfo.relativePath;
        const targetKey = `${action.direction === 'reverse' ? 'r' : 'f'}:${this.fold(relPath)}`;
        if (targets.has(targetKey)) {
          const message =
            `${relPath}: another file in this run has the same name apart from upper/lower ` +
            'case; Windows keeps only one of them, so this one was not copied';
          errors.push({ path: relPath, error: message });
          this.emit('file-error', { path: relPath, error: message });
          return;
        }
        targets.add(targetKey);
        // Reporting only: tell listeners a large file is about to take a
        // while, before its bytes count. Never alters the copy itself.
        if (action.fileInfo.size >= BIG_FILE_BYTES) {
          this.emitProgress(
            runId,
            relPath,
            filesTotal,
            filesCopied,
            filesDeleted,
            bytesCopied,
            bytesPlanned,
            speedSamples,
            runStartedAt,
            action.fileInfo.size,
          );
        }
        try {
          // #103: the bytes actually copied, not the scan-time size.
          const { source, dest, size } = await this.copyOne(
            action,
            sourceRoot,
            destRoot,
            runId,
            policy,
            signal,
          );
          filesCopied++;
          bytesCopied += size;
          this.emit('file-copied', { source, dest, size });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          errors.push({ path: relPath, error: message });
          this.emit('file-error', { path: relPath, error: message });
        }
        this.emitProgress(
          runId,
          relPath,
          filesTotal,
          filesCopied,
          filesDeleted,
          bytesCopied,
          bytesPlanned,
          speedSamples,
          runStartedAt,
        );
      };

      while (nextCopyIndex < plan.toCopy.length) {
        // STABILITY-H1: stop *dispatching* new copies at the next file
        // boundary once aborted or paused.
        if (signal?.aborted) {
          cancelled = true;
          break;
        }
        if (pauseController?.isPaused) break;

        while (
          inFlight.size < concurrency &&
          nextCopyIndex < plan.toCopy.length &&
          !signal?.aborted &&
          !pauseController?.isPaused
        ) {
          const action = plan.toCopy[nextCopyIndex++]!;
          const p = runCopy(action).finally(() => {
            inFlight.delete(p);
          });
          inFlight.add(p);
        }

        if (inFlight.size === 0) break;
        await Promise.race(inFlight);
      }
      await Promise.all(inFlight);
    }

    if (signal?.aborted) cancelled = true;

    // -- Delete actions: bounded-concurrency pool ---------------------------
    if (!pauseController?.isPaused && !cancelled) {
      const inFlight = new Set<Promise<void>>();
      const runDelete = async (action: SyncDeleteAction): Promise<void> => {
        const relPath = action.fileInfo.relativePath;
        try {
          const destPath = await this.deleteOne(action, destRoot, runId, policy);
          emptiedDirs.add(dirname(destPath));
          filesDeleted++;
          this.emit('file-deleted', { path: destPath });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          errors.push({ path: relPath, error: message });
          this.emit('file-error', { path: relPath, error: message });
        }
        this.emitProgress(
          runId,
          relPath,
          filesTotal,
          filesCopied,
          filesDeleted,
          bytesCopied,
          bytesPlanned,
          speedSamples,
          runStartedAt,
        );
      };

      while (nextDeleteIndex < plan.toDelete.length) {
        // STABILITY-H1: abort check in the delete loop too.
        if (signal?.aborted) {
          cancelled = true;
          break;
        }
        if (pauseController?.isPaused) break;

        while (
          inFlight.size < concurrency &&
          nextDeleteIndex < plan.toDelete.length &&
          !signal?.aborted &&
          !pauseController?.isPaused
        ) {
          const action = plan.toDelete[nextDeleteIndex++]!;
          const p = runDelete(action).finally(() => {
            inFlight.delete(p);
          });
          inFlight.add(p);
        }

        if (inFlight.size === 0) break;
        await Promise.race(inFlight);
      }
      await Promise.all(inFlight);
    }

    if (signal?.aborted) cancelled = true;

    // FUNC-M-05 (STABILITY-M2): remove directories the delete phase left
    // empty so a mirror sync does not accumulate ghost folders. `rmdir` fails
    // (and we stop climbing) on any directory that still holds an entry, so
    // this can never delete a non-empty tree; skipped in dry-run.
    if (!this.options.dryRun && emptiedDirs.size > 0) {
      await this.removeEmptyDirs(emptiedDirs, destRoot);
    }

    // -- Build result -------------------------------------------------------

    const paused =
      pauseController?.isPaused === true &&
      (nextCopyIndex < plan.toCopy.length || nextDeleteIndex < plan.toDelete.length);

    // STABILITY-H1 (v0.2.3): if the plan was cancelled mid-run, surface a
    // `cancelled` flag + the remainingPlan so the service can mark the run
    // as Cancelled AND preserve what wasn't executed (useful for audit).
    const hasUnfinished =
      nextCopyIndex < plan.toCopy.length || nextDeleteIndex < plan.toDelete.length;
    const cancelledMidRun = cancelled && hasUnfinished;

    const finishedAt = Date.now();

    const result: SyncExecutorResult = {
      runId,
      filesScanned: filesTotal + plan.toSkip.length + plan.conflicts.length,
      filesCopied,
      filesDeleted,
      filesSkipped: plan.toSkip.length + plan.conflicts.length,
      conflicts: plan.conflicts.map((c) => c.fileInfo.relativePath),
      errors,
      bytesTotal: bytesCopied,
      startedAt,
      finishedAt,
      paused,
      cancelled: cancelledMidRun,
      remainingPlan:
        paused || cancelledMidRun
          ? {
              toCopy: plan.toCopy.slice(nextCopyIndex),
              toDelete: plan.toDelete.slice(nextDeleteIndex),
              toSkip: [],
              conflicts: [],
            }
          : undefined,
    };

    return result;
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Copy a single file action, honouring the ENGINE-B1 `direction`, the
   * STABILITY-C2 atomic temp+rename, REL-02 (stage-before-backup so a copy
   * failure never destroys the existing destination), REL-01 (canonical
   * write-target re-validation), and REL-03 (verify-after-write).
   *
   * @returns the resolved `{ source, dest }` paths and the bytes copied for
   *          the `file-copied` event. Throws on any failure (recorded as a per-file error).
   */
  private async copyOne(
    action: SyncCopyAction,
    sourceRoot: string,
    destRoot: string,
    runId: string,
    policy: PathPolicy,
    signal?: AbortSignal,
  ): Promise<{ source: string; dest: string; size: number }> {
    const relPath = action.fileInfo.relativePath;

    // ENGINE-B1: a 'reverse' action reads from the destination root and
    // writes to the source root (sync-two dest-only merge / newer-wins with
    // the winner on the dest side). The default (undefined) is 'forward'.
    const isReverse = action.direction === 'reverse';
    let readPath = isReverse ? join(destRoot, relPath) : join(sourceRoot, relPath);
    let writePath = isReverse ? join(sourceRoot, relPath) : join(destRoot, relPath);

    if (this.options.dryRun) {
      return { source: readPath, dest: writePath, size: action.fileInfo.size };
    }

    // CORE-16: every write target is validated against the WRITE root of this
    // action (destRoot forward, sourceRoot reverse): parent resolved, a link at
    // the leaf refused, canonical result required inside the canonical root.
    const writeRoot = isReverse ? sourceRoot : destRoot;

    // FIND-4: pre-validate the target BEFORE creating any directories, so a
    // write that the policy will reject cannot leave empty directories
    // littered outside the allowed roots (or below a symlinked subfolder that
    // leads out of the write root).
    this.assertWritable(policy, writePath, writeRoot);

    // #2: the READ side gets the same rules as the write side — parent
    // resolved, a link at the leaf refused, canonical result inside the
    // canonical root it is read from (destRoot for a reverse action). The plan
    // holds relative paths re-joined at copy time, so a folder swapped for a
    // link after the scan used to make the engine read (with its own rights)
    // a file from outside the job and copy it into the destination. Checked
    // before the mkdir, so a refusal leaves nothing behind; the canonical
    // path is used for every read below.
    readPath = policy.resolveSafeReadPath(readPath, {
      allowedRoots: this.options.allowedRoots,
      root: isReverse ? destRoot : sourceRoot,
    });

    await mkdir(dirname(writePath), { recursive: true });

    // REL-01 / audit A-1: re-validate the canonical write target AFTER the
    // recursive mkdir (which can resolve through a freshly-planted symlink or
    // NTFS junction) and use the canonical value for every subsequent fs op.
    writePath = this.assertWritable(policy, writePath, writeRoot);

    // REL-02 / STABILITY-C2: stage the new content into a temp file FIRST.
    // Only once the copy fully succeeds do we move the existing destination
    // aside for undo and rename the temp into place. A copy failure therefore
    // aborts the file with the original still present — closing the window
    // where a failed overwrite left the destination (or, for a reverse
    // action, the SOURCE) holding nothing but a 30-day-expiry trash copy.
    const tmpPath = this.assertWritable(policy, executorTempPath(writePath, runId), writeRoot);
    let copiedBytes = 0;
    try {
      // CORE-15: stat the source BEFORE copying so its mtime can be carried
      // over. `copyFile` does not preserve mtime on Linux; without this every
      // run saw a "newer" destination, recopied everything, and a SyncTwo
      // newer-wins job copied the fresh-mtime destination back over the
      // source. Taking the stat before the copy means a file modified during
      // the copy gets the OLDER mtime and is simply recopied next run.
      //
      // #103: the staged bytes are judged against THIS stat, not against the
      // scan-time size in the plan — a log or mailbox that grew between scan
      // and copy is a normal file, not a failed write. With verification on,
      // a source that changed DURING the copy is copied once more, and if it
      // changes again the file is reported as such (not as a bad write); the
      // previous destination stays untouched either way.
      let srcStat: Stats | undefined;
      for (let attempt = 1; srcStat === undefined; attempt++) {
        const before = await this.fs.stat(readPath);
        // A leftover temp of the same run (resume) is removed first; `rm` on
        // a link removes the link, never its target. COPYFILE_EXCL then
        // refuses to create the temp through anything planted at that name.
        await rm(tmpPath, { force: true });
        await this.fs.copyFile(readPath, tmpPath, fsConstants.COPYFILE_EXCL);
        if (!this.options.verifyAfterWrite) {
          srcStat = before;
          break;
        }
        const after = await this.fs.stat(readPath);
        if (after.size === before.size && after.mtimeMs === before.mtimeMs) {
          srcStat = before;
        } else if (attempt >= 2) {
          throw new Error(
            `${relPath} changed while it was being copied; it was left as it was and will be copied again on the next run`,
          );
        }
      }
      copiedBytes = srcStat.size;
      try {
        await this.fs.utimes(tmpPath, srcStat.atime, srcStat.mtime);
      } catch {
        // Best-effort (same posture as workflow copy.ts): the bytes are
        // staged correctly; a lost mtime costs one needless recopy next run.
      }
      // TST-26 / REL-03: verify the STAGED bytes before they replace anything.
      // Verifying only after the rename meant a short copy had already pushed
      // the good destination into the trash by the time it was caught.
      if (this.options.verifyAfterWrite) {
        const staged = await this.fs.stat(tmpPath);
        if (staged.size !== srcStat.size) {
          throw new Error(
            `post-write verification failed for ${relPath}: expected ${srcStat.size} bytes, staged ${staged.size}`,
          );
        }
      }
      // ENG-6: the staged bytes reach the device before the rename makes them
      // the destination (one flush per file — the price of a backup tool that
      // never trades the previous version for a zero-length file).
      // #6: the flush opens the temp for writing, which a read-only copy
      // refuses (EACCES / EPERM) — so it is made writable for the flush and
      // read-only again afterwards: the destination keeps the source's mode.
      // Everything acts on handles proved to be the plain temp (no link, no
      // second hard link): a temp swapped for a link to an outside file
      // fails this file and leaves the outside file's mode alone.
      // A chmod failure is not swallowed: without write access there is no
      // flush, and the file must not be committed unflushed.
      const handleOps: HandleOps = {
        chmod: (h, mode, p) => this.fs.chmod(h, mode, p),
        datasync: (h, p) => this.fs.datasync(h, p),
      };
      await flushStagedFile(tmpPath, handleOps);
    } catch (err) {
      await this.discardTemp(tmpPath);
      throw err;
    }

    let backup: { backupPath: string; originalPath: string; size: number } | undefined;
    try {
      // CORE-16: last check immediately before the destination is touched.
      writePath = this.assertWritable(policy, writePath, writeRoot);
      // ENG-5: the target must still be what the plan saw. Checked as late as
      // possible — right before it is moved aside.
      if (action.expectedTarget !== undefined) {
        await this.assertTargetUnchanged(writePath, action.expectedTarget, relPath);
      }
      if (this.options.undoDir) {
        backup = await this.backupIfExists(writePath, relPath, runId, 'overwrite', signal);
      }
      await this.renameWithRetry(tmpPath, writePath, signal);
    } catch (err) {
      // The new content never committed. Clean up the temp file and, if the
      // original was already moved into the trash, restore it so the
      // destination is never left empty.
      await this.discardTemp(tmpPath);
      if (backup) {
        try {
          // No signal: a cancel stops new work, never the restore of the
          // original already moved aside — it gets the full retry schedule.
          await this.moveFile(backup.backupPath, writePath);
          // ENG-6: the trash copy is back in place — its row is void.
          this.emit('undo-backup-restored', { backupPath: backup.backupPath });
        } catch (restoreErr) {
          // TST-12: the rollback itself failed. The original now exists ONLY
          // in the trash. Swallowing this (the pre-fix `.catch(() => undefined)`)
          // left the user with an empty destination, a green-looking per-file
          // error and no undo row. Emit the undo row so the Undo page can
          // restore it (as a 'delete': the destination is empty, and restore
          // refuses to clobber anything the user puts there meanwhile), and
          // say in the error exactly where the file is.
          this.emit('undo-backup-created', {
            runId,
            originalPath: backup.originalPath,
            backupPath: backup.backupPath,
            action: 'delete',
            size: backup.size,
          });
          throw new Error(
            `${relPath}: overwrite failed (${messageOf(err)}) and restoring the original failed ` +
              `(${messageOf(restoreErr)}); the original is preserved at ${backup.backupPath} ` +
              `and can be restored from Undo`,
            { cause: restoreErr },
          );
        }
      }
      throw err;
    }

    // STABILITY-H3 / ENGINE-B2: surface the undo backup only now that the
    // overwrite has actually committed, so the service never persists an
    // undo_items row for a backup that was rolled back.
    if (backup) {
      this.emit('undo-backup-created', {
        runId,
        originalPath: backup.originalPath,
        backupPath: backup.backupPath,
        action: 'overwrite',
        size: backup.size,
      });
    }

    // REL-03: post-commit re-check of the destination itself. The staged
    // bytes were already verified above; this catches a filesystem that lies
    // about the rename (AV quarantine, some network shares). If it fires the
    // previous version is already in the trash WITH its undo row (emitted
    // just above), so the error is loud and the old content restorable.
    if (this.options.verifyAfterWrite) {
      const written = await this.fs.stat(writePath);
      if (written.size !== copiedBytes) {
        throw new Error(
          `post-write verification failed for ${relPath}: expected ${copiedBytes} bytes, found ${written.size}`,
        );
      }
    }

    return { source: readPath, dest: writePath, size: copiedBytes };
  }

  /**
   * Remove the staging file of a copy that did not commit. When that fails
   * (a lock), the temp stays — and a run that otherwise ends normally is not
   * one the service's start-up sweep would look at. `temp-left-behind` tells
   * it to queue this folder (fix-up of review 2026-11-12 run 3).
   */
  private async discardTemp(tmpPath: string): Promise<void> {
    try {
      await this.fs.removeTemp(tmpPath);
    } catch {
      this.emit('temp-left-behind', { path: tmpPath });
    }
  }

  /**
   * Delete a single file action. Honours REL-01 canonical re-validation and
   * the undo-backup move (which, for a delete, IS the backup).
   *
   * @returns the resolved destination path for the `file-deleted` event.
   */
  private async deleteOne(
    action: SyncDeleteAction,
    destRoot: string,
    runId: string,
    policy: PathPolicy,
  ): Promise<string> {
    const relPath = action.fileInfo.relativePath;
    let destPath = join(destRoot, relPath);

    if (this.options.dryRun) {
      return destPath;
    }

    // CORE-16: validated against destRoot immediately before the delete; a
    // symlinked subfolder or a link at the leaf is refused, never followed.
    destPath = this.assertWritable(policy, destPath, destRoot);

    if (this.options.undoDir) {
      const backup = await this.backupIfExists(destPath, relPath, runId, 'delete');
      if (backup) {
        this.emit('undo-backup-created', {
          runId,
          originalPath: backup.originalPath,
          backupPath: backup.backupPath,
          action: 'delete',
          size: backup.size,
        });
      }
    }
    await rm(destPath, { force: true });
    return destPath;
  }

  /**
   * REL-01 / CORE-16: validate a write / rename / unlink target and return the
   * canonical path to use for the fs op. `resolveSafeWritePath` resolves the
   * PARENT only, refuses a link at the leaf, applies the deny- and allowlist
   * and requires the result inside the canonical `root`. Before CORE-16 the
   * leaf was resolved like any other path, so a symlink planted at a
   * destination file name sent the write wherever it pointed.
   *
   * The root-containment and leaf-link checks run even without allowedRoots
   * (unit tests, direct callers): they do not depend on configuration.
   */
  private assertWritable(policy: PathPolicy, p: string, root: string): string {
    return policy.resolveSafeWritePath(p, { allowedRoots: this.options.allowedRoots, root });
  }

  /**
   * If a file exists at `filePath`, move it into `undoDir/<runId>/relativePath`
   * as a backup so that the operation can be undone, and return the backup
   * metadata. Returns `undefined` when there was nothing to back up.
   *
   * STABILITY-H3 / ENGINE-B2 (v0.2.3): the caller emits `undo-backup-created`
   * with this metadata — but only AFTER the operation it backs commits, so a
   * rolled-back overwrite (REL-02) never persists a stale undo_items row.
   */
  private async backupIfExists(
    filePath: string,
    relativePath: string,
    runId: string,
    action: 'overwrite' | 'delete',
    signal?: AbortSignal,
  ): Promise<{ backupPath: string; originalPath: string; size: number } | undefined> {
    let fileStat: Stats;
    try {
      // lstat, not stat: a link here must be seen as a link (below), not as
      // the file it points to.
      fileStat = await lstat(filePath);
    } catch {
      // File doesn't exist — nothing to back up.
      return undefined;
    }
    if (fileStat.isSymbolicLink()) {
      throw new Error(`refusing to back up ${filePath}: it is a symbolic link`);
    }
    const size = fileStat.size;

    const backupPath = await this.reserveBackupPath(
      join(this.options.undoDir!, runId, relativePath),
    );
    await mkdir(dirname(backupPath), { recursive: true });
    await this.moveFile(filePath, backupPath, signal);
    // Review 2026-11-12 #95: the lstat above and the rename are two steps. A
    // user who can write the destination could swap the file for a link in
    // between, and the link would sit in the service's undo trash. It is put
    // back where it came from (or removed from the trash) and the file fails.
    const moved = await lstat(backupPath);
    if (moved.isSymbolicLink() || !moved.isFile()) {
      try {
        await this.fs.rename(backupPath, filePath);
      } catch {
        // rm without `recursive` removes a link itself, never its target.
        await rm(backupPath, { force: true }).catch(() => undefined);
      }
      throw new Error(`refusing to back up ${filePath}: it is a symbolic link`);
    }
    // ENG-6: announced synchronously, the moment the file is in the trash —
    // not later, when the operation commits. The service persists the undo
    // row in this listener, so no crash can leave a trashed file unlisted.
    this.emit('undo-backup-moved', {
      runId,
      originalPath: filePath,
      backupPath,
      action,
      size,
    });
    return { backupPath, originalPath: filePath, size };
  }

  /**
   * ENG-5: refuse to replace a write target that changed since the scan.
   * `expected === null` means the plan saw nothing there. lstat, not stat: a
   * link at the target is a change too (and is refused later anyway).
   */
  private async assertTargetUnchanged(
    target: string,
    expected: { size: number; mtime: number } | null,
    relPath: string,
  ): Promise<void> {
    let current: Stats | undefined;
    try {
      current = await lstat(target);
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
    }
    const unchanged =
      expected === null
        ? current === undefined
        : current !== undefined &&
          current.isFile() &&
          current.size === expected.size &&
          current.mtimeMs === expected.mtime;
    if (!unchanged) {
      throw new Error(
        `${relPath}: skipped — the file at the target changed since the scan ` +
          `(${expected === null ? 'it was created meanwhile' : 'it was edited, replaced or removed meanwhile'}); ` +
          'it was left untouched and will be compared again on the next run',
      );
    }
  }

  /**
   * CORE-3: hand out a backup path no other backup uses. Two originals whose
   * names differ only in case (a case-sensitive share seen from Windows) map
   * to one NTFS path; `rename` onto it would REPLACE the first backup — a
   * silently lost undo. Same for a second backup of one path in one run.
   * Candidates are checked against this executor's reservations (folded on
   * win32, so concurrent workers cannot pick the same name) and the disk.
   */
  private async reserveBackupPath(base: string): Promise<string> {
    for (let i = 0; ; i++) {
      const candidate = i === 0 ? base : `${base}~${i}`;
      const key = this.fold(candidate);
      if (this.reservedBackups.has(key)) continue;
      this.reservedBackups.add(key);
      try {
        await lstat(candidate);
        continue; // taken on disk (case-insensitively on NTFS)
      } catch {
        return candidate;
      }
    }
  }

  /**
   * Move a file, falling back to copy + verify + unlink across volumes.
   *
   * CORE-4: the undo trash lives under the app data dir (C:), so for every
   * destination on another drive `rename` throws `EXDEV` — before this every
   * overwrite and delete on a D:/USB/NAS destination failed. The fallback
   * never loses the original: it is unlinked only after the copy exists with
   * the same size, and a short copy is removed again and reported.
   */
  private async moveFile(from: string, to: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.renameWithRetry(from, to, signal);
      return;
    } catch (err) {
      if (errorCode(err) !== 'EXDEV') throw err;
    }
    // Security review: the fallback copies bytes, so it must not be steered
    // through a link (rename above moves a link itself, harmlessly).
    const before = await lstat(from);
    if (before.isSymbolicLink() || !before.isFile()) {
      throw new Error(`refusing cross-volume move of ${from}: not a regular file`);
    }
    await this.fs.copyNoFollow(from, to);
    const [src, copied] = await Promise.all([lstat(from), lstat(to)]);
    if (src.size !== copied.size) {
      await rm(to, { force: true }).catch(() => undefined);
      throw new Error(
        `cross-volume move of ${from} failed verification: ${src.size} bytes, copied ${copied.size}; original left in place`,
      );
    }
    try {
      await this.fs.unlink(from);
    } catch (err) {
      // The copy is good but the original cannot be removed: drop the copy so
      // the caller does not proceed as if the move happened.
      await rm(to, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Review 2026-11-12 #199: `rename`, retried a few times on Windows when it
   * fails with EPERM / EACCES / EBUSY. Antivirus and the search indexer open
   * a freshly closed file without delete sharing for a moment; a single
   * attempt turned that into a failed file, after the old version had already
   * made a (cross-volume) round trip through the undo trash. Any other error
   * (ENOENT, EXDEV, EEXIST …) and every error off Windows is thrown at once,
   * and no retry starts once the run is cancelled.
   */
  private async renameWithRetry(from: string, to: string, signal?: AbortSignal): Promise<void> {
    const delays = this.options.renameRetryDelaysMs ?? RENAME_RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.fs.rename(from, to);
        return;
      } catch (err) {
        const code = errorCode(err);
        const delay = delays[attempt];
        if (
          this.platform !== 'win32' ||
          code === undefined ||
          !TRANSIENT_RENAME_CODES.has(code) ||
          delay === undefined ||
          signal?.aborted
        ) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  /**
   * FUNC-M-05 (STABILITY-M2): remove directories left empty by the delete
   * phase. Walks each emptied directory upward toward (but never including)
   * `destRoot`, removing empty directories; `rmdir` throwing on a non-empty
   * directory is the natural stop condition, so a directory that still holds
   * any entry — and `destRoot` itself — is never removed.
   */
  private async removeEmptyDirs(dirs: Set<string>, destRoot: string): Promise<void> {
    // The emptied dirs come from `assertWritable`, i.e. they are CANONICAL
    // (links / junctions in the parent chain dereferenced). Comparing them
    // with the RAW `destRoot` cleaned nothing when the root was reached
    // through a link — and when the real root's name merely extended the
    // link's (`dst` → `dst-real`) a raw prefix test took the real root for a
    // subfolder and climbed right past it. Compare against the canonical root,
    // case-folded on Windows where NTFS spells one folder several ways.
    //
    // Canonical in the POLICY's form, the one `assertWritable` gave the dirs:
    // `fs.realpath` answers a mapped network drive in UNC form while the
    // policy keeps `M:\…`, and a root in one form contains no dir in the
    // other — nothing was ever cleaned on a network drive.
    let root: string;
    try {
      root = resolveSafePath(resolve(destRoot));
    } catch {
      return; // Refused now — nothing here is ours to touch.
    }
    const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
    const rootKey = fold(root);
    const strictlyInside = (dir: string): boolean => {
      const rel = relative(rootKey, fold(dir));
      return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
    };

    // Deepest paths first so children are removed before their parents.
    const sorted = [...dirs].sort((a, b) => b.length - a.length);
    for (const start of sorted) {
      let dir = start;
      while (strictlyInside(dir)) {
        try {
          await rmdir(dir);
        } catch {
          break; // non-empty, already gone, or denied — stop climbing.
        }
        dir = dirname(dir);
      }
    }
  }

  /** Emit a `progress` event.
   *
   * v0.3.0: `bytesTotal` now carries the planned-total figure from
   * `execute()` (constant for the run) instead of the running
   * `bytesCopied` counter. The speed calculation uses a rolling window
   * of samples trimmed to `SPEED_WINDOW_MS` of history. `speedSamples`
   * is mutated in place (caller keeps the reference). */
  private emitProgress(
    runId: string,
    currentFile: string,
    filesTotal: number,
    filesCopied: number,
    filesDeleted: number,
    bytesCopied: number,
    bytesTotal: number,
    speedSamples: Array<{ ts: number; bytes: number }>,
    runStartedAt: number,
    currentFileBytes?: number,
  ): void {
    const now = Date.now();
    speedSamples.push({ ts: now, bytes: bytesCopied });
    // Trim samples older than the rolling window so the throughput
    // calc reflects *recent* speed, not the whole-run average.
    const cutoff = now - SPEED_WINDOW_MS;
    while (speedSamples.length > 0 && speedSamples[0]!.ts < cutoff) {
      speedSamples.shift();
    }

    let bytesPerSecond = 0;
    if (speedSamples.length >= 2) {
      const oldest = speedSamples[0]!;
      const newest = speedSamples[speedSamples.length - 1]!;
      const dtMs = newest.ts - oldest.ts;
      const dBytes = newest.bytes - oldest.bytes;
      // Guard against a zero or tiny window (first few samples within
      // the same millisecond, or clock drift). Returning 0 in that case
      // is better than NaN / Infinity reaching the renderer.
      if (dtMs > 0 && dBytes > 0) {
        bytesPerSecond = (dBytes / dtMs) * 1000;
      }
    }

    const progress: SyncProgress = {
      runId,
      currentFile,
      filesTotal,
      filesCopied,
      filesDeleted,
      bytesTotal,
      bytesCopied,
      bytesPerSecond,
      runStartedAt,
      ...(currentFileBytes !== undefined ? { currentFileBytes } : {}),
    };
    this.emit('progress', progress);
  }
}
