import { EventEmitter } from 'node:events';
import { copyFile, mkdir, rm, stat, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SyncPlan, SyncProgress, SyncResult } from '../models/types.js';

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
   * @param plan       — The plan produced by DiffCalculator.
   * @param sourceRoot — Absolute path to the source directory.
   * @param destRoot   — Absolute path to the destination directory.
   * @param runId      — Unique identifier for this run.
   * @returns A `SyncResult` summarising the run.
   */
  async execute(
    plan: SyncPlan,
    sourceRoot: string,
    destRoot: string,
    runId: string,
  ): Promise<SyncResult> {
    const startedAt = Date.now();
    const errors: Array<{ path: string; error: string }> = [];

    const filesTotal = plan.toCopy.length + plan.toDelete.length;
    let filesCopied = 0;
    let filesDeleted = 0;
    let bytesCopied = 0;

    // -- Copy actions -------------------------------------------------------

    for (const action of plan.toCopy) {
      const relPath = action.fileInfo.relativePath;
      const sourcePath = join(sourceRoot, relPath);
      const destPath = join(destRoot, relPath);

      try {
        if (!this.options.dryRun) {
          // Backup existing file at destination before overwrite.
          if (this.options.undoDir) {
            await this.backupIfExists(destPath, relPath, runId);
          }

          // Ensure target directory exists.
          await mkdir(dirname(destPath), { recursive: true });

          // Copy the file.
          await copyFile(sourcePath, destPath);
        }

        filesCopied++;
        bytesCopied += action.fileInfo.size;

        this.emit('file-copied', {
          source: sourcePath,
          dest: destPath,
          size: action.fileInfo.size,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push({ path: relPath, error: message });
        this.emit('file-error', { path: relPath, error: message });
      }

      this.emitProgress(runId, relPath, filesTotal, filesCopied, bytesCopied);
    }

    // -- Delete actions -----------------------------------------------------

    for (const action of plan.toDelete) {
      const relPath = action.fileInfo.relativePath;
      const destPath = join(destRoot, relPath);

      try {
        if (!this.options.dryRun) {
          // Backup before delete.
          if (this.options.undoDir) {
            await this.backupIfExists(destPath, relPath, runId);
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

      this.emitProgress(runId, relPath, filesTotal, filesCopied, bytesCopied);
    }

    // -- Build result -------------------------------------------------------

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
    };

    return result;
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * If a file exists at `filePath`, move it into `undoDir/<runId>/relativePath`
   * as a backup so that the operation can be undone.
   */
  private async backupIfExists(
    filePath: string,
    relativePath: string,
    runId: string,
  ): Promise<void> {
    try {
      await stat(filePath);
    } catch {
      // File doesn't exist — nothing to back up.
      return;
    }

    const backupPath = join(this.options.undoDir!, runId, relativePath);
    await mkdir(dirname(backupPath), { recursive: true });
    await rename(filePath, backupPath);
  }

  /** Emit a `progress` event. */
  private emitProgress(
    runId: string,
    currentFile: string,
    filesTotal: number,
    filesCopied: number,
    bytesCopied: number,
  ): void {
    const progress: SyncProgress = {
      runId,
      currentFile,
      filesTotal,
      filesCopied,
      bytesTotal: bytesCopied,
      bytesCopied,
    };
    this.emit('progress', progress);
  }
}
