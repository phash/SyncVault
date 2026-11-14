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
import { getScanIssues, getFilteredPaths, type ScanError } from './file-scanner.js';

/**
 * CORE-1: the plan plus every scan error from either tree. A run whose plan
 * carries scan errors did not see the whole tree and must not be reported as
 * a plain Success — the service marks it Warning.
 */
export interface DiffPlan extends SyncPlan {
  scanErrors: ScanError[];
  /**
   * ENG-4: destination deletions the plan REFUSED because the source tree was
   * empty. An empty source is far more often an unplugged drive whose mount
   * point still exists, or a cloud folder before sign-in, than a user who
   * really deleted everything — and mirroring it would wipe the backup. The
   * files are kept (as skips) and the service reports the run as a Warning.
   */
  withheldDeletes: number;
}

export interface DiffCalculatorOptions {
  /**
   * CORE-3: the platform whose filesystem semantics the trees follow.
   * Injectable so the Windows case-folding path is tested on Linux.
   * Defaults to `process.platform`.
   */
  platform?: NodeJS.Platform;
}

/** #9: the scan issue reported for each name of a case-twin set. */
function caseCollision(rel: string, names: string[]): ScanError {
  return {
    path: rel,
    relativePath: rel,
    kind: 'case-collision',
    message:
      `names differ only in upper/lower case (${names.join(', ')}) — ` +
      'Windows cannot keep both in one folder; not synced. Rename one of them.',
  };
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
  /** Review 2026-11-12 #101: off win32 `fold` is the identity — no twins. */
  private readonly folds: boolean;

  constructor(options: DiffCalculatorOptions = {}) {
    const platform = options.platform ?? process.platform;
    this.folds = platform === 'win32';
    this.fold = this.folds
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
      withheldDeletes: 0,
    };

    // ENG-2: a path the size filter left out on EITHER side is left alone on
    // BOTH. Filtering per side made a source file that grew past `maxSize`
    // look deleted: a mirror then deleted its backup copy, and a two-way sync
    // copied the stale small destination copy back over the newer source.
    const filtered = new Set(
      [...getFilteredPaths(source), ...getFilteredPaths(dest)].map(this.fold),
    );

    // CORE-1: folders/files a scan could not see. Nothing at or below them may
    // be treated as "absent on that side": that is how an unreadable source
    // folder used to turn into a delete of every destination file under it.
    // #135: a set of folded prefixes, looked up per ancestor of the path —
    // O(depth) per file instead of O(blind paths). With 20 000 junctions in a
    // pnpm tree and as many destination-only files, the old `some()` scan
    // froze the main process for seconds on every run.
    const sourceBlind = new Set(sourceIssues.unscannedPaths.map(this.fold));
    const destBlind = new Set(destIssues.unscannedPaths.map(this.fold));
    const inBlind = (rel: string, blind: Set<string>): boolean => {
      if (blind.size === 0) return false;
      if (blind.has('')) return true; // the whole root was unreadable
      let key = this.fold(rel);
      for (;;) {
        if (blind.has(key)) return true;
        const cut = key.lastIndexOf('/');
        if (cut === -1) return false;
        key = key.slice(0, cut);
      }
    };

    // CORE-3: index the destination by folded key (identity off win32). A
    // case-sensitive share mounted on Windows can hold two names that fold to
    // one key, hence the list.
    // Review 2026-11-12 #101: one entry per file, and a list only for a key
    // that really has twins — not a one-element array per destination file.
    const destByKey = new Map<string, FileInfo>();
    const destTwins = new Map<string, FileInfo[]>();
    for (const info of dest.values()) {
      const key = this.fold(info.relativePath);
      const first = destByKey.get(key);
      if (first === undefined) {
        destByKey.set(key, info);
        continue;
      }
      const twins = destTwins.get(key);
      if (twins) twins.push(info);
      else destTwins.set(key, [first, info]);
    }
    // Folded source keys; off win32 the source tree itself answers (#101).
    const sourceKeys = new Set<string>();
    const inSource = this.folds
      ? (key: string): boolean => sourceKeys.has(key)
      : (key: string): boolean => source.has(key);

    // #9: on win32 two SOURCE names can fold to one key too (`Rechnung.pdf` +
    // `rechnung.pdf` on a case-sensitive share). Both would be written onto
    // ONE destination file — each run replacing the other, the run green.
    // Neither is synced and both are reported; nothing at that key is copied
    // or deleted on either side.
    const sourceTwins = this.twinKeys(source.keys());
    for (const [key, names] of sourceTwins) {
      sourceKeys.add(key);
      for (const rel of names) {
        plan.toSkip.push(this.makeSkipAction(source.get(rel)!));
        plan.scanErrors.push(caseCollision(rel, names));
      }
    }

    // Process all files present in the source tree.
    for (const [relativePath, sourceInfo] of source) {
      const key = this.fold(relativePath);
      if (sourceTwins.has(key)) continue;
      if (this.folds) sourceKeys.add(key);
      if (filtered.has(key)) {
        plan.toSkip.push(this.makeSkipAction(sourceInfo));
        continue;
      }
      const twins = destTwins.get(key);
      const destInfo = twins
        ? (twins.find((d) => d.relativePath === relativePath) ?? twins[0])
        : destByKey.get(key);

      if (!destInfo) {
        // File only in source → copy to destination — unless, in a two-way
        // sync, the destination folder could not be read: we cannot tell
        // whether a newer copy sits there, so we do not overwrite it blind.
        if (jobType === JobType.SyncTwo && inBlind(relativePath, destBlind)) continue;
        // ENG-5: in a two-way sync the plan promises "nothing is there yet".
        plan.toCopy.push(
          this.makeCopyAction(sourceInfo, jobType === JobType.SyncTwo ? null : undefined),
        );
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
    const destOnly = (destInfo: FileInfo, key: string): void => {
      if (filtered.has(key)) {
        // ENG-2: present on the source side but outside the size window.
        plan.toSkip.push(this.makeSkipAction(destInfo));
        return;
      }
      if (inBlind(destInfo.relativePath, sourceBlind)) {
        // CORE-1: the source side of this path was never seen. Neither a
        // delete (mirror) nor a reverse copy (two-way, which would overwrite
        // a source file we could not compare) is safe — keep it untouched.
        plan.toSkip.push(this.makeSkipAction(destInfo));
        return;
      }
      this.handleDestOnly(destInfo, jobType, deleteOrphans, plan);
    };
    for (const [key, first] of destByKey) {
      const bucket = destTwins.get(key);
      if (inSource(key)) {
        // Already handled above. #9: other same-key names on the destination
        // are left alone — and said so, not silently.
        if (bucket && !sourceTwins.has(key)) {
          const names = bucket.map((d) => d.relativePath);
          const handled = bucket.find((d) => source.has(d.relativePath)) ?? bucket[0];
          for (const d of bucket) {
            if (d !== handled) plan.scanErrors.push(caseCollision(d.relativePath, names));
          }
        }
        continue;
      }
      if (!bucket) {
        destOnly(first, key);
        continue;
      }
      if (jobType === JobType.SyncTwo) {
        // #9: two destination-only twins would be copied back onto ONE source
        // file. Left alone on both sides and reported.
        const names = bucket.map((d) => d.relativePath);
        for (const d of bucket) {
          plan.toSkip.push(this.makeSkipAction(d));
          plan.scanErrors.push(caseCollision(d.relativePath, names));
        }
        continue;
      }
      for (const destInfo of bucket) destOnly(destInfo, key);
    }

    // ENG-4: an empty source never empties the destination. Only deletions
    // are held back; copies (two-way sync filling the source) are harmless.
    if (source.size === 0 && plan.toDelete.length > 0) {
      plan.withheldDeletes = plan.toDelete.length;
      for (const action of plan.toDelete) plan.toSkip.push(this.makeSkipAction(action.fileInfo));
      plan.toDelete = [];
    }

    return plan;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /** #9: folded keys shared by two or more names (only ever on win32). */
  private twinKeys(names: Iterable<string>): Map<string, string[]> {
    const twins = new Map<string, string[]>();
    // #101: off win32 two names never fold to one key.
    if (!this.folds) return twins;
    // The first name per key, and a list only once a second one turns up.
    const firstByKey = new Map<string, string>();
    for (const rel of names) {
      const key = this.fold(rel);
      const first = firstByKey.get(key);
      if (first === undefined) {
        firstByKey.set(key, rel);
        continue;
      }
      const list = twins.get(key);
      if (list) list.push(rel);
      else twins.set(key, [first, rel]);
    }
    return twins;
  }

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
   * The tolerance is **2 s** (it was 1 s): FAT32/exFAT store mtime in
   * 2-second steps, so a 1 s window re-copied every file on every run to
   * such a destination — the same value the workflow copy uses. The cost is
   * a 2 s window in which a same-size in-place edit is treated as unchanged;
   * a real edit almost always changes the size too, caught by
   * `a.size === b.size`, and users who need certainty enable `computeHash`,
   * which takes the authoritative path above.
   *
   * Review 2026-11-12 #104: equal-size pairs exactly one hour apart (the DST
   * shift of a FAT32 destination) are hashed before the diff even without
   * integrity checking (`isDstShiftedPair`), so their content decides here.
   * A pair whose hash could not be read falls back to size + mtime — it is
   * copied, never skipped on the hour alone.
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
        plan.toCopy.push(this.makeCopyAction(sourceInfo, this.seen(destInfo)));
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
          plan.toCopy.push(this.makeCopyAction(sourceInfo, this.seen(destInfo)));
        } else {
          // Destination is newer → copy dest back to source (reversed).
          plan.toCopy.push(this.makeReverseCopyAction(destInfo, this.seen(sourceInfo)));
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
        // Bidirectional sync → copy destination file back to source. ENG-5:
        // the plan promises the source has nothing at this path.
        plan.toCopy.push(this.makeReverseCopyAction(destInfo, null));
        break;
    }
  }

  // ---------------------------------------------------------------------------
  // Action factory helpers
  // ---------------------------------------------------------------------------

  /** ENG-5: the write-target snapshot a two-way copy is checked against. */
  private seen(info: FileInfo): { size: number; mtime: number } {
    return { size: info.size, mtime: info.mtime };
  }

  private makeCopyAction(
    fileInfo: FileInfo,
    expectedTarget?: SyncCopyAction['expectedTarget'],
  ): SyncCopyAction {
    return {
      type: 'copy',
      sourcePath: fileInfo.relativePath,
      destPath: fileInfo.relativePath,
      fileInfo,
      ...(expectedTarget !== undefined ? { expectedTarget } : {}),
    };
  }

  private makeReverseCopyAction(
    destInfo: FileInfo,
    expectedTarget: SyncCopyAction['expectedTarget'],
  ): SyncCopyAction {
    return {
      expectedTarget,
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
