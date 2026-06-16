import type {
  FileTree,
  FileInfo,
  SyncPlan,
  SyncCopyAction,
  SyncDeleteAction,
  SyncSkipAction,
  SyncConflictAction,
} from '../models/types.js';
import { JobType, ConflictStrategy } from '../models/types.js';

/**
 * Compares source and destination file trees and produces a SyncPlan
 * describing which files need to be copied, deleted, skipped, or flagged
 * as conflicts.
 */
export class DiffCalculator {
  /**
   * Compare source and destination file trees and produce a SyncPlan.
   * @param source - FileTree from source location
   * @param dest - FileTree from destination location
   * @param jobType - backup, sync-one, or sync-two
   * @param conflictStrategy - how to resolve conflicts in bidirectional sync
   * @param deleteOrphans - for one-way sync (SyncOne), whether destination-only
   *   files are deleted to mirror the source. When `false`, orphans are kept
   *   (emitted as skips) instead. Defaults to `true` to preserve the historical
   *   mirror behaviour for direct callers; the service passes the job's
   *   `options.deleteOrphans` so the user-facing toggle is honoured (FIND-1).
   *   Has no effect on Backup (never deletes) or SyncTwo (copies back).
   */
  calculate(
    source: FileTree,
    dest: FileTree,
    jobType: JobType,
    conflictStrategy: ConflictStrategy,
    deleteOrphans = true,
  ): SyncPlan {
    const plan: SyncPlan = {
      toCopy: [],
      toDelete: [],
      toSkip: [],
      conflicts: [],
    };

    // Process all files present in the source tree.
    for (const [relativePath, sourceInfo] of source) {
      const destInfo = dest.get(relativePath);

      if (!destInfo) {
        // File only in source → copy to destination.
        plan.toCopy.push(this.makeCopyAction(sourceInfo));
      } else if (this.isSameFile(sourceInfo, destInfo)) {
        // File in both, identical → skip.
        plan.toSkip.push(this.makeSkipAction(sourceInfo));
      } else {
        // File in both, different → handle based on job type.
        this.handleModified(sourceInfo, destInfo, jobType, conflictStrategy, plan);
      }
    }

    // Process files only in the destination tree.
    for (const [relativePath, destInfo] of dest) {
      if (source.has(relativePath)) {
        continue; // Already handled above.
      }

      this.handleDestOnly(destInfo, jobType, deleteOrphans, plan);
    }

    return plan;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Decide whether two files are identical.
   *
   * FUNC-H-01 (v0.5.x): when BOTH sides carry a content hash (produced by
   * a `computeHash` scan) the hash is **authoritative** and short-circuits
   * the metadata heuristic. This closes two gaps in the size+mtime-only
   * comparison:
   *   - a same-size, same-mtime in-place edit (the charter's worst case,
   *     "reports success but didn't copy") is now detected as modified;
   *   - a file whose mtime merely drifted across a cross-filesystem backup
   *     (FAT32's 2 s rounding, REL-09) but whose bytes are provably
   *     identical is no longer needlessly re-copied — and, in sync-two
   *     newer-wins, no longer risks a spurious reverse-copy.
   * Before FUNC-H-01 `computeHash` was effectively dead for diffing: the
   * scanner spent the I/O to hash every file and the result was ignored.
   *
   * Metadata fallback (no hash on one/both sides):
   * STABILITY-M3 (v0.2.3): cross-filesystem backups fell apart without a
   * tolerance window. NTFS has 100 ns mtime resolution, ext4 nanoseconds,
   * older filesystems round to the nearest second. Before v0.2.3 we did
   * `a.mtime === b.mtime` on ms-precision floats — any cross-FS backup
   * where one side rounded to the nearest second almost never matched
   * exactly, so every run re-copied every file.
   *
   * The tolerance is kept at **1 s** on purpose: widening it would double
   * the window in which a same-size in-place edit is silently treated as
   * unchanged, which for a backup tool is worse than an occasional
   * needless re-copy (priority #3: a silent miss beats a loud one). A real
   * edit almost always changes the size too, caught by `a.size === b.size`.
   * Users on coarse-mtime filesystems (FAT32) should enable `computeHash`,
   * which takes the authoritative path above.
   */
  private isSameFile(a: FileInfo, b: FileInfo): boolean {
    if (a.hash !== undefined && b.hash !== undefined) {
      return a.hash === b.hash;
    }
    const MTIME_TOLERANCE_MS = 1_000;
    return Math.abs(a.mtime - b.mtime) < MTIME_TOLERANCE_MS && a.size === b.size;
  }

  /**
   * Handle a file that exists in both trees but has different metadata.
   */
  private handleModified(
    sourceInfo: FileInfo,
    destInfo: FileInfo,
    jobType: JobType,
    conflictStrategy: ConflictStrategy,
    plan: SyncPlan,
  ): void {
    switch (jobType) {
      case JobType.Backup:
      case JobType.SyncOne:
        // One-way modes: source always wins when files differ.
        plan.toCopy.push(this.makeCopyAction(sourceInfo));
        break;

      case JobType.SyncTwo:
        this.handleBidirectionalConflict(sourceInfo, destInfo, conflictStrategy, plan);
        break;
    }
  }

  /**
   * Resolve a bidirectional conflict according to the chosen strategy.
   */
  private handleBidirectionalConflict(
    sourceInfo: FileInfo,
    destInfo: FileInfo,
    conflictStrategy: ConflictStrategy,
    plan: SyncPlan,
  ): void {
    switch (conflictStrategy) {
      case ConflictStrategy.SourceWins:
        plan.toCopy.push(this.makeCopyAction(sourceInfo));
        break;

      case ConflictStrategy.NewerWins: {
        // STABILITY-M4 (v0.2.3): documented source-wins bias on equal
        // mtime. The `>=` is intentional: when two sides have the exact
        // same mtime but different sizes (a rare corner of "same second"
        // edits), source takes precedence. This is consistent with the
        // M3 2s tolerance — files within 2s of each other with equal
        // sizes never reach this branch at all (they're treated as
        // identical). So this path fires only when mtimes are close OR
        // equal AND sizes differ. The `>=` makes the handling
        // deterministic; changing to `>` would flip to dest-wins on
        // ties, equally arbitrary.
        if (sourceInfo.mtime >= destInfo.mtime) {
          plan.toCopy.push(this.makeCopyAction(sourceInfo));
        } else {
          // Destination is newer → copy dest back to source (reversed).
          plan.toCopy.push(this.makeReverseCopyAction(destInfo));
        }
        break;
      }

      case ConflictStrategy.Manual:
        plan.conflicts.push(this.makeConflictAction(sourceInfo, destInfo));
        break;
    }
  }

  /**
   * Handle a file that exists only in the destination tree.
   */
  private handleDestOnly(
    destInfo: FileInfo,
    jobType: JobType,
    deleteOrphans: boolean,
    plan: SyncPlan,
  ): void {
    switch (jobType) {
      case JobType.Backup:
        // Backup never deletes destination-only files.
        plan.toSkip.push(this.makeSkipAction(destInfo));
        break;

      case JobType.SyncOne:
        // One-way sync mirrors source → destination. FIND-1: only delete
        // destination-only files when the job opted into it. With
        // `deleteOrphans: false` the user wants a non-destructive one-way
        // copy, so keep the orphan (skip) instead of deleting it. Deleting
        // here regardless of the flag was a silent data-loss bug.
        if (deleteOrphans) {
          plan.toDelete.push(this.makeDeleteAction(destInfo));
        } else {
          plan.toSkip.push(this.makeSkipAction(destInfo));
        }
        break;

      case JobType.SyncTwo:
        // Bidirectional sync → copy destination file back to source.
        plan.toCopy.push(this.makeReverseCopyAction(destInfo));
        break;
    }
  }

  // ---------------------------------------------------------------------------
  // Action factory helpers
  // ---------------------------------------------------------------------------

  private makeCopyAction(fileInfo: FileInfo): SyncCopyAction {
    return {
      type: 'copy',
      sourcePath: fileInfo.relativePath,
      destPath: fileInfo.relativePath,
      fileInfo,
    };
  }

  private makeReverseCopyAction(destInfo: FileInfo): SyncCopyAction {
    return {
      type: 'copy',
      sourcePath: destInfo.relativePath,
      destPath: destInfo.relativePath,
      fileInfo: destInfo,
      // ENGINE-B1: the executor must read from the destination root and
      // write to the source root for this action. Used by sync-two's
      // dest-only merge (`handleDestOnly`) and by newer-wins conflict
      // resolution when dest has the higher mtime (`handleBidirectionalConflict`).
      direction: 'reverse',
    };
  }

  private makeDeleteAction(fileInfo: FileInfo): SyncDeleteAction {
    return {
      type: 'delete',
      destPath: fileInfo.relativePath,
      fileInfo,
    };
  }

  private makeSkipAction(fileInfo: FileInfo): SyncSkipAction {
    // ENGINE-B4 (v0.2.2): was mislabelled as `'copy'`. Skip actions are
    // counted in `plan.toSkip` but never executed — a future refactor
    // that iterated across `plan.toCopy.concat(plan.toSkip)` would have
    // silently copied skipped files. The narrowed `'skip'` type makes
    // that impossible by construction.
    return {
      type: 'skip',
      sourcePath: fileInfo.relativePath,
      destPath: fileInfo.relativePath,
      fileInfo,
    };
  }

  private makeConflictAction(sourceInfo: FileInfo, destInfo: FileInfo): SyncConflictAction {
    return {
      type: 'conflict',
      sourcePath: sourceInfo.relativePath,
      destPath: destInfo.relativePath,
      fileInfo: sourceInfo,
      conflictInfo: {
        sourceInfo,
        destInfo,
      },
    };
  }
}
