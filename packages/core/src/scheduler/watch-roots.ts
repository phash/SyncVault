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
// Review A2: every root goes through the path policy first (its link walk
// refuses a local link onto `\\server\share` before any realpath). A root the
// policy refuses, or one that resolves onto a share, is never watched — a
// watcher there would hold an SMB session open as the process identity.
// ---------------------------------------------------------------------------

import { lstat } from 'node:fs/promises';
import nodePath from 'node:path';
import { watch, type ChokidarOptions, type FSWatcher } from 'chokidar';
import type { WatchIgnore } from './watch-ignore.js';
import { resolveSafePath } from '../models/file-path-policy.js';

/** Resolves a watch root through the path policy; throws when it is refused. */
export type WatchRootResolver = (root: string) => string;

const policyResolve: WatchRootResolver = (root) => resolveSafePath(root);

/**
 * WP10 10c: `\\server\share\…` (or `//…`). Never watched: a watcher's SMB
 * session would be opened as the process identity — the computer account —
 * because no credentialed connection exists outside a run.
 */
export function isNetworkPath(p: string): boolean {
  return p.startsWith('\\\\') || p.startsWith('//');
}

/**
 * Review A2: the canonical form of `root` when it may be watched, else null —
 * a UNC spelling, a root the path policy refuses (a local link onto a share,
 * an unreadable link, a protected location) and a root that resolves onto a
 * share are never watched.
 */
export function watchableRoot(
  root: string,
  resolve: WatchRootResolver = policyResolve,
): string | null {
  if (isNetworkPath(root)) return null;
  let real: string;
  try {
    real = resolve(root);
  } catch {
    return null;
  }
  return isNetworkPath(real) ? null : real;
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
 * A root {@link watchableRoot} refuses is left out (callers report it).
 */
export function watchSourceRoots(
  paths: string | string[],
  options: Omit<ChokidarOptions, 'ignored'>,
  ignoreFor: (root: string) => WatchIgnore,
  resolve: WatchRootResolver = policyResolve,
): FSWatcher {
  // Callers refuse network paths with a message; this is the backstop.
  const realOf = new Map<string, string>();
  for (const p of Array.isArray(paths) ? paths : [paths]) {
    const real = watchableRoot(p, resolve);
    if (real !== null) realOf.set(p, real);
  }
  const list = [...realOf.keys()];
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
      const real = realOf.get(root);
      if (real === undefined || watcher.closed || roots.has(real)) return;
      roots.set(real, ignoreFor(real));
      watcher.add(real);
    })().catch(() => undefined);
  }
  return watcher;
}
