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
   */
  calculate(
    source: FileTree,
    dest: FileTree,
    jobType: JobType,
    conflictStrategy: ConflictStrategy,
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

      this.handleDestOnly(destInfo, jobType, plan);
    }

    return plan;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Two files are considered identical when they share the same mtime and size.
   */
  private isSameFile(a: FileInfo, b: FileInfo): boolean {
    return a.mtime === b.mtime && a.size === b.size;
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
  private handleDestOnly(destInfo: FileInfo, jobType: JobType, plan: SyncPlan): void {
    switch (jobType) {
      case JobType.Backup:
        // Backup never deletes destination-only files.
        plan.toSkip.push(this.makeSkipAction(destInfo));
        break;

      case JobType.SyncOne:
        // One-way sync mirrors source → delete orphans in destination.
        plan.toDelete.push(this.makeDeleteAction(destInfo));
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
