// ---------------------------------------------------------------------------
// SyncVault — what a file watcher does not need to see (review 2026-11-12 #33)
// ---------------------------------------------------------------------------
// A watcher only starts runs; the scanner decides what is synced. Before,
// the watchers ignored only staging trees, so every write into `.git`, every
// Office lock file and every change to a file the job excludes started a
// full scan of both trees 30 s later — and copied nothing.
//
// The rule: ignore exactly what the scanner skips, decided by the same
// pattern reading (`scan-patterns.ts`), never more. A path is never ignored
// because an include pattern does not match it, and a file pattern is
// applied only once chokidar says the path is a file (it asks again with
// stats) — a folder named like a file pattern is still walked by the scanner.
// The root itself is never ignored.
// ---------------------------------------------------------------------------

import nodePath from 'node:path';
import type { Minimatch } from 'minimatch';
import type { FileFilter } from '../models/types.js';
import { isAccessProbeName, isExecutorTempName } from '../sync-engine/temp-files.js';
import { compileScanPattern, wholeDirectoryExclude } from '../sync-engine/scan-patterns.js';
import { isStagingWatchPath } from '../workflow/operations/backup.js';

/** What chokidar hands an `ignored` function as its second argument. */
export interface WatchEntryStats {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink?(): boolean;
}

export type WatchIgnore = (path: string, stats?: WatchEntryStats) => boolean;

type PathApi = Pick<typeof nodePath, 'relative' | 'isAbsolute'>;

function forwardSlashes(p: string): string {
  return p.split('\\').join('/');
}

/**
 * Staging trees (WATCHER-B1), the executor's temp files (CORE-22) and a
 * folder-check probe file left behind (#115).
 */
function isEngineOwnPath(path: string, segments: readonly string[]): boolean {
  return (
    isStagingWatchPath(forwardSlashes(path)) ||
    segments.some((s) => isExecutorTempName(s) || isAccessProbeName(s))
  );
}

/**
 * The `ignored` predicate for a sync job's watcher on `root`: hidden entries
 * (unless `includeHidden`), the engine's own temp files and staging trees,
 * and what the job's exclude patterns remove — as the scanner skips them.
 */
export function createJobWatchIgnore(
  root: string,
  filters: FileFilter,
  pathApi: PathApi = nodePath,
): WatchIgnore {
  const excludes = filters.exclude ?? [];
  const fileExcludes: Minimatch[] = excludes.map((p) => compileScanPattern(p, true));
  const folderExcludes: Minimatch[] = excludes.flatMap((p) => {
    const folder = wholeDirectoryExclude(p);
    return folder === undefined ? [] : [compileScanPattern(folder, false)];
  });
  const includeHidden = filters.includeHidden === true;

  return (path, stats) => {
    const rel = forwardSlashes(pathApi.relative(root, path));
    // The root itself, or something outside it (never handed over by
    // chokidar for this root): left to the scanner.
    if (rel === '' || rel === '..' || rel.startsWith('../') || pathApi.isAbsolute(rel)) {
      // A root that is itself a link is watched under its real path instead
      // (`watchSourceRoots`); the link entry would only report a new `add`.
      if (rel === '' && stats?.isSymbolicLink?.() === true) return true;
      return isStagingWatchPath(forwardSlashes(path));
    }
    const segments = rel.split('/');
    if (isEngineOwnPath(path, segments)) return true;
    // #23: a link or junction is not followed by the scanner (ENG-3). Not
    // walked here either — and with `followSymlinks: false` chokidar 5
    // reported every link as a new `add` right after start, one needless run
    // per engine start.
    if (stats?.isSymbolicLink?.() === true) return true;
    if (!includeHidden && segments.some((s) => s.startsWith('.'))) return true;
    // Below a folder a `<dir>/**` exclude removes: the scanner never walks it.
    for (let i = 1; i < segments.length; i++) {
      const ancestor = segments.slice(0, i).join('/');
      if (folderExcludes.some((m) => m.match(ancestor))) return true;
    }
    if (stats?.isDirectory() === true) return folderExcludes.some((m) => m.match(rel));
    if (stats?.isFile() === true) return fileExcludes.some((m) => m.match(rel));
    return false;
  };
}

/**
 * The `ignored` predicate for a Sicherung's watcher. A `source` step reads
 * every file, hidden ones too (filters are separate steps further down), so
 * only the engine's own temp files and staging trees are ignored — and links,
 * which the source step does not follow either (#23).
 */
export function createWorkflowWatchIgnore(
  ownWriteRoots: () => readonly string[] = () => [],
  pathApi: PathApi = nodePath,
): WatchIgnore {
  // Review 2026-11-12 #31: folders the workflow itself writes to that lie
  // INSIDE a watched source (in the watcher's spelling). Its own archive or
  // copy there is not a change the user made — counting it started the
  // Sicherung again after every run, for good.
  const inOwnWriteRoot = (path: string): boolean =>
    ownWriteRoots().some((root) => {
      const rel = pathApi.relative(root, path);
      return rel === '' || (!rel.startsWith('..') && !pathApi.isAbsolute(rel));
    });
  return (path, stats) =>
    isEngineOwnPath(path, forwardSlashes(path).split('/')) ||
    stats?.isSymbolicLink?.() === true ||
    inOwnWriteRoot(path);
}
