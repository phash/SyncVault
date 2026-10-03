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
import { getScanIssues, type ScanError } from './file-scanner.js';

/**
 * CORE-1: the plan plus every scan error from either tree. A run whose plan
 * carries scan errors did not see the whole tree and must not be reported as
 * a plain Success — the service marks it Warning.
 */
export interface DiffPlan extends SyncPlan {
  scanErrors: ScanError[];
}

export interface DiffCalculatorOptions {
  /**
   * CORE-3: the platform whose filesystem semantics the trees follow.
   * Injectable so the Windows case-folding path is tested on Linux.
   * Defaults to `process.platform`.
   */
  platform?: NodeJS.Platform;
}

/** True when `rel` is `prefix` itself or lies below it (`''` = everything). */
function isAtOrBelow(rel: string, prefix: string): boolean {
  return prefix === '' || rel === prefix || rel.startsWith(`${prefix}/`);
}

function basenameOf(rel: string): string {
  const idx = rel.lastIndexOf('/');
  return idx === -1 ? rel : rel.slice(idx + 1);
}

/**
 * Compares source and destination file trees and produces a SyncPlan
 * describing which files need to be copied, deleted, skipped, or flagged
 * as conflicts.
 */
export class DiffCalculator {
  /**
   * CORE-3: on win32 relative paths are compared case-insensitively — NTFS
   * treats `foo.txt` and `Foo.txt` as ONE file. Comparing them as two made a
   * case-only rename copy `Foo.txt` and then delete the "orphan" `foo.txt`,
   * which was the very same file: the user's file was gone. Real names are
   * kept on every action for the actual I/O.
   */
  private readonly fold: (rel: string) => string;

  constructor(options: DiffCalculatorOptions = {}) {
    const platform = options.platform ?? process.platform;
    this.fold =
      platform === 'win32'
        ? (rel: string): string => rel.toLowerCase()
        : (rel: string): string => rel;
  }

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
  ): DiffPlan {
    const sourceIssues = getScanIssues(source);
    const destIssues = getScanIssues(dest);
    const plan: DiffPlan = {
      toCopy: [],
      toDelete: [],
      toSkip: [],
      conflicts: [],
      scanErrors: [...sourceIssues.scanErrors, ...destIssues.scanErrors],
    };

    // CORE-1: folders/files a scan could not see. Nothing at or below them may
    // be treated as "absent on that side": that is how an unreadable source
    // folder used to turn into a delete of every destination file under it.
    const sourceBlind = sourceIssues.unscannedPaths.map(this.fold);
    const destBlind = destIssues.unscannedPaths.map(this.fold);
    const inBlind = (rel: string, blind: string[]): boolean => {
      const key = this.fold(rel);
      return blind.some((prefix) => isAtOrBelow(key, prefix));
    };

    // CORE-3: index the destination by folded key (identity off win32). A
    // case-sensitive share mounted on Windows can hold two names that fold to
    // one key, hence the list.
    const destByKey = new Map<string, FileInfo[]>();
    for (const info of dest.values()) {
      const key = this.fold(info.relativePath);
      const bucket = destByKey.get(key);
      if (bucket) bucket.push(info);
      else destByKey.set(key, [info]);
    }
    const sourceKeys = new Set<string>();

    // Process all files present in the source tree.
    for (const [relativePath, sourceInfo] of source) {
      const key = this.fold(relativePath);
      sourceKeys.add(key);
      const bucket = destByKey.get(key);
      const destInfo = bucket?.find((d) => d.relativePath === relativePath) ?? bucket?.[0];

      if (!destInfo) {
        // File only in source → copy to destination — unless, in a two-way
        // sync, the destination folder could not be read: we cannot tell
        // whether a newer copy sits there, so we do not overwrite it blind.
        if (jobType === JobType.SyncTwo && inBlind(relativePath, destBlind)) continue;
        plan.toCopy.push(this.makeCopyAction(sourceInfo));
      } else if (this.isSameFile(sourceInfo, destInfo)) {
        if (
          jobType !== JobType.SyncTwo &&
          basenameOf(destInfo.relativePath) !== basenameOf(relativePath)
        ) {
          // CORE-3: case-only rename of the file itself. Writing the source
          // name replaces the old-case file in place (the executor moves the
          // old one to the undo trash first), so the destination converges to
          // the new name. Folder-case differences are NOT re-copied — the
          // executor cannot rename a folder, so that would recopy forever.
          plan.toCopy.push(this.makeCopyAction(sourceInfo));
        } else {
          // File in both, identical → skip.
          plan.toSkip.push(this.makeSkipAction(sourceInfo));
        }
      } else {
        // File in both, different → handle based on job type.
        this.handleModified(sourceInfo, destInfo, jobType, conflictStrategy, plan);
      }
    }

    // Process files only in the destination tree.
    for (const [key, bucket] of destByKey) {
      if (sourceKeys.has(key)) {
        continue; // Already handled above (other same-key names are left alone).
      }
      for (const destInfo of bucket) {
        if (inBlind(destInfo.relativePath, sourceBlind)) {
          // CORE-1: the source side of this path was never seen. Neither a
          // delete (mirror) nor a reverse copy (two-way, which would overwrite
          // a source file we could not compare) is safe — keep it untouched.
          plan.toSkip.push(this.makeSkipAction(destInfo));
          continue;
        }
        this.handleDestOnly(destInfo, jobType, deleteOrphans, plan);
      }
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
    // 2 s: FAT32/exFAT destinations store mtime in 2-second steps, so a 1 s
    // window re-copied files on every run (same value as the workflow copy).
    const MTIME_TOLERANCE_MS = 2_000;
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
