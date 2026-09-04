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

/**
 * @param rows      Ledger rows for ONE workflow. Re-sorted defensively.
 * @param keepCount How many of the newest to keep. 0 (or negative) = unlimited.
 */
export function planRetention(
  rows: BackupArtifact[],
  keepCount: number,
  guards: RetentionGuards,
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

  return sorted.map((artifact, index) => {
    if (index < keepCount) {
      return { artifact, action: 'keep' as const };
    }
    if (!guards.isInsideDestDir(artifact.path, artifact.destDir)) {
      return {
        artifact,
        action: 'skip-guard' as const,
        reason: `path is outside its recorded destDir (${artifact.destDir})`,
      };
    }
    if (!path.basename(artifact.path).startsWith(artifact.namePrefix)) {
      return {
        artifact,
        action: 'skip-guard' as const,
        reason: `name does not start with the recorded prefix "${artifact.namePrefix}"`,
      };
    }
    if (!guards.existsOnDisk(artifact.path, artifact.kind)) {
      return { artifact, action: 'skip-missing' as const };
    }
    return { artifact, action: 'delete' as const };
  });
}
