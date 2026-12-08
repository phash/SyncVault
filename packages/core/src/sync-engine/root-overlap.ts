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
import { isUncPathWithin, parseUncPath } from '../models/unc-path.js';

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

/**
 * The addresses a share's server name resolves to (any canonical spelling,
 * compared as strings); undefined when the name does not resolve.
 */
export type ShareAddressResolver = (uncRoot: string) => Promise<readonly string[] | undefined>;

/**
 * Review A5: two UNC roots on DIFFERENT server names (`\\nas\s` and
 * `\\192.168.1.5\s`) can be one share — the lexical check above sees two
 * shares, and a mirror from one into the other deleted its own source.
 * When both are UNC with different server names and the same share name,
 * the names are resolved; sharing an address, they are compared as if both
 * used the source's server name. `unresolved`: a name did not resolve — the
 * caller decides (a run that can delete refuses). Nothing is resolved for
 * any other pair.
 */
export async function findUncAliasOverlap(
  sourceRoot: string,
  destRoot: string,
  resolve: ShareAddressResolver,
): Promise<SyncRootOverlap | 'unresolved' | undefined> {
  const source = parseUncPath(sourceRoot);
  const dest = parseUncPath(destRoot);
  if (!source.ok || !dest.ok) return undefined;
  const s = source.value;
  const d = dest.value;
  if (s.server.toLowerCase() === d.server.toLowerCase()) return undefined;
  if (s.share.toLowerCase() !== d.share.toLowerCase()) return undefined;
  const [sourceAddrs, destAddrs] = await Promise.all([resolve(s.root), resolve(d.root)]);
  if (sourceAddrs === undefined || destAddrs === undefined) return 'unresolved';
  if (!sourceAddrs.some((a) => destAddrs.includes(a))) return undefined;
  // The destination spelt with the source's server name: compared lexically.
  const destAsSource = `\\\\${s.server}${d.path.slice(2 + d.server.length)}`;
  const destInSource = isUncPathWithin(destAsSource, s.path);
  const sourceInDest = isUncPathWithin(s.path, destAsSource);
  if (destInSource && sourceInDest) return 'same';
  if (sourceInDest) return 'source-inside-dest';
  if (destInSource) return 'dest-inside-source';
  return undefined;
}
