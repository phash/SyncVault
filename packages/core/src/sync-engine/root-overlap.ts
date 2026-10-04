// ---------------------------------------------------------------------------
// SyncVault — sync job source/destination overlap check (ENG-1)
// ---------------------------------------------------------------------------
// A sync job whose destination contains its source (or the other way round)
// destroys data:
//
// - source `<x>/Docs`, destination `<x>`: the destination scan lists
//   `Docs/thesis.docx` — the SOURCE file — finds no `Docs/Docs/thesis.docx` in
//   the source tree and, under a mirror with deleteOrphans, deletes it as an
//   orphan. The run is green and the user's source is gone.
// - destination inside the source: every run copies the previous mirror into
//   itself (`Mirror/Mirror/Mirror/...`) until the disk is full.
//
// The check compares CANONICAL paths (symlinks / junctions dereferenced along
// the longest existing ancestor, case-folded on Windows) through the same
// containment helper the allowlist uses, so a link pointing into the source
// is caught as well as a plain nested path. It is run at save time (job
// routes) AND at run time (sync engine), because a job saved before this check
// existed — or a link created after saving — must still never run.
// ---------------------------------------------------------------------------

import { isPathWithinRoot } from '../models/file-path-policy.js';
import { SyncVaultError } from '../models/errors.js';

/** How a job's two roots overlap. */
export type SyncRootOverlap = 'same' | 'source-inside-dest' | 'dest-inside-source';

/** Stable code for the API / run log. */
export const SYNC_ROOTS_OVERLAP_CODE = 'nested-sync-roots';

/** Thrown when a job's source and destination are the same or nested. */
export class SyncRootsOverlapError extends SyncVaultError {
  constructor(
    readonly overlap: SyncRootOverlap,
    sourceRoot: string,
    destRoot: string,
  ) {
    super(describeOverlap(overlap), SYNC_ROOTS_OVERLAP_CODE, { sourceRoot, destRoot, overlap });
    this.name = 'SyncRootsOverlapError';
  }
}

/** User-facing sentence for an overlap. Carries no paths (logs may be shared). */
export function describeOverlap(overlap: SyncRootOverlap): string {
  switch (overlap) {
    case 'same':
      return 'Source and destination are the same folder. Choose a different destination.';
    case 'source-inside-dest':
      return 'The source folder lies inside the destination folder. A sync would treat the source files as extra files in the destination and could delete them. Choose a destination outside the source.';
    case 'dest-inside-source':
      return 'The destination folder lies inside the source folder. Every run would copy the previous copy into itself. Choose a destination outside the source.';
  }
}

/**
 * How `sourceRoot` and `destRoot` overlap, or `undefined` when they are
 * disjoint. Never throws; works for roots that do not exist yet.
 */
export function findSyncRootOverlap(
  sourceRoot: string,
  destRoot: string,
): SyncRootOverlap | undefined {
  const destInSource = isPathWithinRoot(destRoot, sourceRoot);
  const sourceInDest = isPathWithinRoot(sourceRoot, destRoot);
  if (destInSource && sourceInDest) return 'same';
  if (sourceInDest) return 'source-inside-dest';
  if (destInSource) return 'dest-inside-source';
  return undefined;
}

/** Throw {@link SyncRootsOverlapError} when the roots overlap. */
export function assertSyncRootsDisjoint(sourceRoot: string, destRoot: string): void {
  const overlap = findSyncRootOverlap(sourceRoot, destRoot);
  if (overlap !== undefined) throw new SyncRootsOverlapError(overlap, sourceRoot, destRoot);
}
