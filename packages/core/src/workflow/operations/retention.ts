// ---------------------------------------------------------------------------
// SyncVault — Backup Retention Planner
// ---------------------------------------------------------------------------
// Decides which recorded backup artifacts a Sicherung job may delete. Pure:
// it takes ledger rows plus two injected predicates and returns decisions.
// The caller performs the deletions.
//
// This split exists because the delete path is the most dangerous code in the
// feature. Keeping the decision logic free of I/O means every guard can be
// tested exhaustively without a filesystem, and a bug here surfaces as a
// wrong DECISION in a unit test rather than as a missing backup on a user's
// disk.
//
// Guard 1 of the spec (a ledger row must exist) is structural: `rows` comes
// from `BackupArtifactRepository.listByWorkflow`, so a path with no row is
// never even considered.
// ---------------------------------------------------------------------------

import path from 'node:path';
import type { BackupArtifact } from '../../db/repositories/backup-artifact-repository.js';

export type RetentionAction = 'delete' | 'keep' | 'skip-missing' | 'skip-guard';

export interface RetentionDecision {
  artifact: BackupArtifact;
  action: RetentionAction;
  /** Why a guard rejected the deletion. Goes into the job log verbatim. */
  reason?: string;
}

export interface RetentionGuards {
  /** Guard 2: the canonical artifact path must sit inside its recorded destDir. */
  isInsideDestDir: (artifactPath: string, destDir: string) => boolean;
  /** Guard 5: the path must still exist AND be of the recorded kind. */
  existsOnDisk: (artifactPath: string, kind: BackupArtifact['kind']) => boolean;
}

export interface RetentionPlanOptions {
  /**
   * The run this pass belongs to. A ledger row written BY this run is never
   * deleted by it, whatever its `createdAt` says.
   *
   * Why this exists: the ordering is `createdAt` alone. A machine whose clock
   * ran ahead for `keepCount` runs and was then corrected leaves three
   * future-dated rows above the artifact this very run just wrote — so with
   * `keepCount: 3` the ONLY delete decision was the brand-new backup. The log
   * read `Created backup: X` and then `Removed old backup: X`, and the run was
   * green. Self-perpetuating, too: the future-dated rows never age out.
   *
   * Keyed on `runId` rather than on the artifact PATH because one workflow may
   * have several `backup` steps feeding one `retention` step, and because the
   * path can carry a `_2` suffix the caller would have to track. `runId` is
   * already recorded on every row. An empty id disables the exemption, which
   * is what the pure unit tests and any caller without a run id want.
   */
  currentRunId?: string;
}

/**
 * @param rows      Ledger rows for ONE workflow. Re-sorted defensively.
 * @param keepCount How many of the newest to keep. 0 (or negative) = unlimited.
 */
export function planRetention(
  rows: BackupArtifact[],
  keepCount: number,
  guards: RetentionGuards,
  options: RetentionPlanOptions = {},
): RetentionDecision[] {
  // Do not trust the caller's ordering — a wrong order here deletes the wrong
  // backup, and the repository's ORDER BY is one refactor away from changing.
  // Tiebreak on `id` ascending to match
  // `BackupArtifactRepository.listByWorkflow`'s
  // `ORDER BY created_at DESC, id ASC` exactly — two rows written in the
  // same millisecond must land on the same side of the keepCount cutoff
  // regardless of which order the caller happened to pass them in. Without
  // this, "which backup gets deleted" degenerates into a coin flip decided
  // by Array.prototype.sort's stability plus the caller's array order.
  const sorted = [...rows].sort(
    (a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  if (keepCount <= 0) {
    return sorted.map((artifact) => ({ artifact, action: 'keep' as const }));
  }

  const currentRunId = options.currentRunId ?? '';
  // Counted, not indexed. A row whose file is gone must not consume one of the
  // user's `keepCount` slots — see the skip-missing branch below.
  let kept = 0;
  const decisions: RetentionDecision[] = [];

  for (const artifact of sorted) {
    const inside = guards.isInsideDestDir(artifact.path, artifact.destDir);

    // A ledger row whose artifact is GONE is not a backup, wherever it sits in
    // the order. The existence check used to run only PAST the keepCount
    // cutoff, so rows inside the keep window were never validated: with
    // `keepCount: 3` and rows [B6 real, B5 gone, B4 gone, B3 real] the plan
    // came out keep/keep/keep/DELETE, and a user who deleted their two newest
    // backups in Explorer to free space lost the remaining real one on the
    // next run — ending with ONE backup after asking for three.
    //
    // Guarded by `inside`, because a row that failed the destDir guard cannot
    // be safely resolved to a path to stat, and must not have its bookkeeping
    // dropped on the strength of a check that never ran.
    if (inside && !guards.existsOnDisk(artifact.path, artifact.kind)) {
      decisions.push({ artifact, action: 'skip-missing' as const });
      continue;
    }

    if (kept < keepCount) {
      kept += 1;
      decisions.push({ artifact, action: 'keep' as const });
      continue;
    }

    // Never delete what this very run just created. See `currentRunId`.
    if (currentRunId !== '' && artifact.runId === currentRunId) {
      decisions.push({ artifact, action: 'keep' as const });
      continue;
    }

    if (!inside) {
      decisions.push({
        artifact,
        action: 'skip-guard' as const,
        reason: `path is outside its recorded destDir (${artifact.destDir})`,
      });
      continue;
    }
    // Guard 3 (name prefix). NOTE: this is a NO-OP for a name template that
    // begins with a date token — `nameTemplatePrefix('%YYYY%MM%DD')` is `''`
    // and `startsWith('')` is true for every string. That is not an escape:
    // guard 2 above has already confined the path to its recorded destDir and
    // the existence check above confirms it is still the recorded kind, so the
    // worst case is that this particular guard adds nothing rather than that
    // it lets something through. Stated plainly so nobody reads this line as
    // protection it does not provide for token-leading templates.
    if (!path.basename(artifact.path).startsWith(artifact.namePrefix)) {
      decisions.push({
        artifact,
        action: 'skip-guard' as const,
        reason: `name does not start with the recorded prefix "${artifact.namePrefix}"`,
      });
      continue;
    }
    decisions.push({ artifact, action: 'delete' as const });
  }

  return decisions;
}
