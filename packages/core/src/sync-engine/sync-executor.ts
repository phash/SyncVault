import { EventEmitter } from 'node:events';
import { copyFile, mkdir, rm, stat, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SyncPlan, SyncProgress, SyncResult } from '../models/types.js';
import type { PauseController } from './pause-controller.js';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface SyncExecutorOptions {
  /** Path to the .syncvault-trash directory for undo backups. */
  undoDir?: string;
  /** When true, no files are actually copied or deleted. */
  dryRun?: boolean;
}

// ---------------------------------------------------------------------------
// SyncExecutor
// ---------------------------------------------------------------------------

/**
 * Executes a `SyncPlan` by physically copying and deleting files on disk.
 *
 * - Emits `'progress'`    — {@link SyncProgress} after each file operation.
 * - Emits `'file-error'`  — `{ path: string; error: string }` on per-file errors.
 * - Emits `'file-copied'` — `{ source: string; dest: string; size: number }` after a copy.
 * - Emits `'file-deleted'` — `{ path: string }` after a delete.
 *
 * Per-file errors are recorded but do **not** abort the run.
 */
export class SyncExecutor extends EventEmitter {
  constructor(private options: SyncExecutorOptions = {}) {
    super();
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
  ): Promise<SyncResult> {
    const startedAt = Date.now();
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
    let copyIndex = 0;
    let deleteIndex = 0;
    let cancelled = false;

    // v0.3.0: rolling-window samples for the 3s average copy speed in
    // `SyncProgress.bytesPerSecond`. Each sample is `{ ts, bytes }`
    // captured at the moment emitProgress() runs. Trimmed to SPEED_WINDOW_MS
    // of history on every emission; oldest-sample bytes subtracted from
    // newest-sample bytes gives throughput over a real observed window.
    // Kept on the call stack so multiple concurrent execute() calls do
    // not share state (the executor instance itself may be reused).
    const speedSamples: Array<{ ts: number; bytes: number }> = [];

    // -- Copy actions -------------------------------------------------------

    for (; copyIndex < plan.toCopy.length; copyIndex++) {
      // STABILITY-H1 (v0.2.3): check abort signal BEFORE starting the next
      // file. Combined with the pause check, this ensures an in-flight plan
      // terminates at the next file boundary rather than running to end.
      if (signal?.aborted) {
        cancelled = true;
        break;
      }
      // Check pause signal before starting next file
      if (pauseController?.isPaused) break;

      const action = plan.toCopy[copyIndex]!;
      const relPath = action.fileInfo.relativePath;

      // ENGINE-B1 fix: honour the per-action direction field.
      // A 'reverse' action (sync-two dest-only merge, or newer-wins
      // with dest newer than source) reads from the destination root
      // and writes to the source root. Without this branch, every
      // reverse action silently becomes a forward copy, which loses
      // data for any file that only exists on the destination side.
      // The default (undefined) is treated as 'forward' so older
      // call sites and pre-ENGINE-B1 test fixtures keep working.
      const isReverse = action.direction === 'reverse';
      const readPath = isReverse ? join(destRoot, relPath) : join(sourceRoot, relPath);
      const writePath = isReverse ? join(sourceRoot, relPath) : join(destRoot, relPath);

      try {
        if (!this.options.dryRun) {
          if (this.options.undoDir) {
            await this.backupIfExists(writePath, relPath, runId, 'overwrite');
          }
          await mkdir(dirname(writePath), { recursive: true });

          // STABILITY-C2 (v0.2.2): atomic temp-file + rename.
          // Writing directly to `writePath` with `copyFile` left a half-
          // file with a fresh mtime if the process was killed mid-copy
          // (crash, OOM, power loss, SIGKILL during stop()). On the next
          // sync-two run with newer-wins the half-file was "newer" than
          // both sides and silently reverse-overwrote the good source —
          // a covert data-loss vector for a backup tool.
          //
          // Fix: copy to `writePath + .svtmp-<runId>` first, then
          // `rename()` into place. Both fs.copyFile + fs.rename are
          // atomic per-file on POSIX; rename is also atomic on NTFS
          // same-volume (MoveFileExW). If rename crosses a filesystem
          // boundary (rare for normal backup targets) rename falls
          // back to copy+unlink which is not atomic — but the user
          // still sees either the old file or the complete new file,
          // never a truncated tail.
          const tmpPath = `${writePath}.svtmp-${runId}`;
          try {
            await copyFile(readPath, tmpPath);
            await rename(tmpPath, writePath);
          } catch (copyErr) {
            // Best-effort cleanup of the temp file. If this fails too we
            // accept the orphan — a stray .svtmp-<runId> file is visible
            // to the user in the next run's scanner output, which is
            // strictly better than a half-file at the real destination.
            await rm(tmpPath, { force: true }).catch(() => undefined);
            throw copyErr;
          }
        }

        filesCopied++;
        bytesCopied += action.fileInfo.size;

        this.emit('file-copied', {
          source: readPath,
          dest: writePath,
          size: action.fileInfo.size,
        });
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
        bytesCopied,
        bytesPlanned,
        speedSamples,
      );
    }

    // -- Delete actions -----------------------------------------------------

    if (!pauseController?.isPaused && !cancelled) {
      for (; deleteIndex < plan.toDelete.length; deleteIndex++) {
        // STABILITY-H1 (v0.2.3): abort check also in delete loop.
        if (signal?.aborted) {
          cancelled = true;
          break;
        }
        if (pauseController?.isPaused) break;

        const action = plan.toDelete[deleteIndex]!;
        const relPath = action.fileInfo.relativePath;
        const destPath = join(destRoot, relPath);

        try {
          if (!this.options.dryRun) {
            if (this.options.undoDir) {
              await this.backupIfExists(destPath, relPath, runId, 'delete');
            }
            await rm(destPath, { force: true });
          }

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
          bytesCopied,
          bytesPlanned,
          speedSamples,
        );
      }
    }

    // -- Build result -------------------------------------------------------

    const paused =
      pauseController?.isPaused === true &&
      (copyIndex < plan.toCopy.length || deleteIndex < plan.toDelete.length);

    // STABILITY-H1 (v0.2.3): if the plan was cancelled mid-run, surface a
    // `cancelled` flag + the remainingPlan so the service can mark the run
    // as Cancelled AND preserve what wasn't executed (useful for audit).
    const hasUnfinished = copyIndex < plan.toCopy.length || deleteIndex < plan.toDelete.length;
    const cancelledMidRun = cancelled && hasUnfinished;

    const finishedAt = Date.now();

    const result: SyncResult = {
      runId,
      filesScanned: filesTotal + plan.toSkip.length + plan.conflicts.length,
      filesCopied,
      filesDeleted,
      filesSkipped: plan.toSkip.length + plan.conflicts.length,
      errors,
      bytesTotal: bytesCopied,
      startedAt,
      finishedAt,
      paused,
      cancelled: cancelledMidRun,
      remainingPlan:
        paused || cancelledMidRun
          ? {
              toCopy: plan.toCopy.slice(copyIndex),
              toDelete: plan.toDelete.slice(deleteIndex),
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
   * If a file exists at `filePath`, move it into `undoDir/<runId>/relativePath`
   * as a backup so that the operation can be undone.
   *
   * STABILITY-H3 / ENGINE-B2 (v0.2.3): after a successful rename, the
   * executor now emits an `undo-backup-created` event with the metadata
   * the `UndoRepository` needs to persist the entry. Before v0.2.3 the
   * backup was written to disk but never tracked in the DB, so the Undo
   * page was effectively a no-op. The service now listens for this
   * event and inserts an `undo_items` row. `action` is set by the
   * caller (copy → 'overwrite', delete → 'delete').
   */
  private async backupIfExists(
    filePath: string,
    relativePath: string,
    runId: string,
    action: 'overwrite' | 'delete',
  ): Promise<void> {
    let size = 0;
    try {
      const fileStat = await stat(filePath);
      size = fileStat.size;
    } catch {
      // File doesn't exist — nothing to back up.
      return;
    }

    const backupPath = join(this.options.undoDir!, runId, relativePath);
    await mkdir(dirname(backupPath), { recursive: true });
    await rename(filePath, backupPath);

    this.emit('undo-backup-created', {
      runId,
      originalPath: filePath,
      backupPath,
      action,
      size,
    });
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
    bytesCopied: number,
    bytesTotal: number,
    speedSamples: Array<{ ts: number; bytes: number }>,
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
      bytesTotal,
      bytesCopied,
      bytesPerSecond,
    };
    this.emit('progress', progress);
  }
}

/** Rolling-window size for the `bytesPerSecond` calculation. 3 seconds
 *  — matches what the UI shows, small enough to react to slowdowns
 *  (e.g. a large file starting) but large enough to smooth out a single
 *  fast file's spike. */
const SPEED_WINDOW_MS = 3000;
