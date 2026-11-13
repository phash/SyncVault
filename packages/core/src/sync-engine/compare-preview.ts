// ---------------------------------------------------------------------------
// SyncVault — read-only preview of a sync job's plan
// ---------------------------------------------------------------------------
// Review 2026-11-12 #10 / #65: the compare view lists what the next run will
// do, file by file, and on which side. It is built from the very plan a run
// executes (same scan, same diff) and changes nothing. A plan can hold tens of
// thousands of actions, so the list is capped; the totals always count all.
// Browser-safe: no node:* imports (the renderer imports the types).
// ---------------------------------------------------------------------------

import type { FileTree, SyncPlan } from '../models/types.js';

/** What the run does with one file. */
export type ComparePreviewKind = 'new' | 'overwrite' | 'delete' | 'conflict';

/**
 * The side whose folder the run changes: `destination` for a normal copy or a
 * deletion, `source` for a two-way copy back, `both` for a conflict the run
 * leaves alone (it concerns both copies).
 */
export type ComparePreviewSide = 'source' | 'destination' | 'both';

export interface ComparePreviewItem {
  /** Relative path, `/`-separated. */
  path: string;
  kind: ComparePreviewKind;
  side: ComparePreviewSide;
  /** Size of the file that is copied, deleted or (conflict) of the source copy. */
  size: number;
}

export interface ComparePreviewTotals {
  /** Forward copies onto a free name in the destination. */
  new: number;
  /** Forward copies replacing a destination file. */
  overwrite: number;
  /** Destination files the run deletes. */
  delete: number;
  /** Two-way copies from the destination back into the source. */
  copyBack: number;
  /** Files changed on both sides that the run does not touch. */
  conflict: number;
  /** Files the run skips (identical, filtered, held back). */
  unchanged: number;
  /** ENG-4: deletions held back because the source folder is empty. */
  withheldDeletes: number;
  /** Paths the scan could not read (nothing is deleted below them). */
  scanErrors: number;
  /** Bytes the copies move. */
  bytesToCopy: number;
}

export interface ComparePreview {
  /** At most `maxItems` rows: deletions, then overwrites, conflicts, new files. */
  items: ComparePreviewItem[];
  /** True when the plan held more rows than `items`. */
  truncated: boolean;
  totals: ComparePreviewTotals;
  /**
   * The job verifies integrity, and the preview did NOT read the content of
   * the files present on both sides with the same size — the run does
   * (hashing them all made every preview of such a job read both folders in
   * full and run into the time limit). Such a pair shows as unchanged here
   * unless its size or time differs. Absent for jobs without the check.
   */
  contentCheckedAtRun?: true;
}

export interface ComparePreviewOptions {
  /** Folding rule of the trees (case-insensitive on win32), as DiffCalculator. */
  platform?: string;
  /** Row cap. Default {@link DEFAULT_COMPARE_PREVIEW_MAX_ITEMS}. */
  maxItems?: number;
}

export const DEFAULT_COMPARE_PREVIEW_MAX_ITEMS = 2000;

/** Order of the rows: what loses data first. */
const KIND_ORDER: Record<ComparePreviewKind, number> = {
  delete: 0,
  overwrite: 1,
  conflict: 2,
  new: 3,
};

/** The plan's actions as preview rows plus totals. Pure; touches no file. */
export function buildComparePreview(
  plan: SyncPlan & { scanErrors?: readonly unknown[]; withheldDeletes?: number },
  sourceTree: FileTree,
  destTree: FileTree,
  options: ComparePreviewOptions = {},
): ComparePreview {
  const platform = options.platform ?? 'linux';
  const fold =
    platform === 'win32' ? (p: string): string => p.toLowerCase() : (p: string): string => p;
  const keysOf = (tree: FileTree): Set<string> => new Set([...tree.keys()].map(fold));
  const sourceKeys = keysOf(sourceTree);
  const destKeys = keysOf(destTree);

  const totals: ComparePreviewTotals = {
    new: 0,
    overwrite: 0,
    delete: 0,
    copyBack: 0,
    conflict: 0,
    unchanged: plan.toSkip.length,
    withheldDeletes: plan.withheldDeletes ?? 0,
    scanErrors: plan.scanErrors?.length ?? 0,
    bytesToCopy: 0,
  };
  const rows: ComparePreviewItem[] = [];

  for (const action of plan.toCopy) {
    const reverse = action.direction === 'reverse';
    const path = (reverse ? action.sourcePath : action.destPath) ?? action.fileInfo.relativePath;
    // ENG-5: a two-way action knows what it saw at its target; a one-way
    // action does not, so ask the tree on the receiving side.
    const targetExists =
      action.expectedTarget !== undefined
        ? action.expectedTarget !== null
        : (reverse ? sourceKeys : destKeys).has(fold(path));
    const kind: ComparePreviewKind = targetExists ? 'overwrite' : 'new';
    if (reverse) totals.copyBack += 1;
    else totals[kind] += 1;
    totals.bytesToCopy += action.fileInfo.size;
    rows.push({ path, kind, side: reverse ? 'source' : 'destination', size: action.fileInfo.size });
  }

  for (const action of plan.toDelete) {
    totals.delete += 1;
    rows.push({
      path: action.destPath ?? action.fileInfo.relativePath,
      kind: 'delete',
      side: 'destination',
      size: action.fileInfo.size,
    });
  }

  for (const action of plan.conflicts) {
    totals.conflict += 1;
    rows.push({
      path: action.sourcePath ?? action.fileInfo.relativePath,
      kind: 'conflict',
      side: 'both',
      size: action.fileInfo.size,
    });
  }

  rows.sort((a, b) =>
    a.kind === b.kind
      ? a.path < b.path
        ? -1
        : a.path > b.path
          ? 1
          : 0
      : KIND_ORDER[a.kind] - KIND_ORDER[b.kind],
  );
  const maxItems = Math.max(0, options.maxItems ?? DEFAULT_COMPARE_PREVIEW_MAX_ITEMS);
  return {
    items: rows.slice(0, maxItems),
    truncated: rows.length > maxItems,
    totals,
  };
}
