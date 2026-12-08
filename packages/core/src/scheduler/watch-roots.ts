// ---------------------------------------------------------------------------
// SyncVault — watch source folders that may themselves be links
// ---------------------------------------------------------------------------
// The watchers run with `followSymlinks: false` (#23: the scanner and the
// source step do not follow links below the root). chokidar applies that to
// the watched ROOT as well: a job or source step whose folder is itself a
// symlink or a Windows junction was watched only as the link entry, so no
// change inside it ever started a run — while the sync itself, which
// canonicalises the root, worked. The root is therefore resolved and watched
// under its real path; the link entry itself is ignored.
//
// The resolution is asynchronous on purpose: a mapped NAS drive still waking
// up must not block the event loop (the scheduler runs in the Electron main
// process in embedded mode).
// ---------------------------------------------------------------------------

import { lstat, realpath } from 'node:fs/promises';
import nodePath from 'node:path';
import { watch, type ChokidarOptions, type FSWatcher } from 'chokidar';
import type { WatchIgnore } from './watch-ignore.js';

/**
 * WP10 10c: `\\server\share\…` (or `//…`). Never watched: a watcher's SMB
 * session would be opened as the process identity — the computer account —
 * because no credentialed connection exists outside a run.
 */
export function isNetworkPath(p: string): boolean {
  return p.startsWith('\\\\') || p.startsWith('//');
}

function isWithin(root: string, p: string): boolean {
  const rel = nodePath.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !nodePath.isAbsolute(rel));
}

/**
 * `watch(paths, options)` with `ignored` built per root by `ignoreFor`. A root
 * that is a link is additionally watched under its real path once that is
 * known; `ignoreFor` must ignore the link root itself (a symbolic-link stat at
 * the root), or chokidar reports it as a new entry right after start.
 */
export function watchSourceRoots(
  paths: string | string[],
  options: Omit<ChokidarOptions, 'ignored'>,
  ignoreFor: (root: string) => WatchIgnore,
): FSWatcher {
  // Callers refuse network paths with a message; this is the backstop.
  const list = (Array.isArray(paths) ? paths : [paths]).filter((p) => !isNetworkPath(p));
  const roots = new Map<string, WatchIgnore>(list.map((p) => [p, ignoreFor(p)]));
  const ignored = (p: string, stats?: Parameters<WatchIgnore>[1]): boolean => {
    let best: [string, WatchIgnore] | undefined;
    for (const entry of roots) {
      if (isWithin(entry[0], p) && (best === undefined || entry[0].length > best[0].length)) {
        best = entry;
      }
    }
    return best === undefined ? false : best[1](p, stats);
  };
  const watcher = watch(typeof paths === 'string' && list.length === 1 ? paths : list, {
    ...options,
    ignored,
  });
  for (const root of list) {
    void (async (): Promise<void> => {
      if (!(await lstat(root)).isSymbolicLink()) return;
      const real = await realpath(root);
      if (watcher.closed || roots.has(real)) return;
      roots.set(real, ignoreFor(real));
      watcher.add(real);
    })().catch(() => undefined);
  }
  return watcher;
}
