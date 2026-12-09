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
//
// Review N1: and every lookup is asynchronous (`resolveSafePathAsync`): the
// scheduler runs on the Electron main process in embedded mode, where a
// synchronous realpath on a sleeping NAS behind a mapped drive froze the app.
// ---------------------------------------------------------------------------

import { lstat } from 'node:fs/promises';
import nodePath from 'node:path';
import { watch, type ChokidarOptions, type FSWatcher } from 'chokidar';
import type { WatchIgnore } from './watch-ignore.js';
import { linkLeadsOntoShareAsync, resolveSafePathAsync } from '../models/file-path-policy.js';

/** Resolves a watch root through the path policy; rejects when it is refused. */
export type WatchRootResolver = (root: string) => Promise<string>;

const policyResolve: WatchRootResolver = (root) => resolveSafePathAsync(root);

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
export async function watchableRoot(
  root: string,
  resolve: WatchRootResolver = policyResolve,
): Promise<string | null> {
  if (isNetworkPath(root)) return null;
  let real: string;
  try {
    real = await resolve(root);
  } catch {
    return null;
  }
  return isNetworkPath(real) ? null : real;
}

/** {@link watchableRoot} of every path: the watchable ones, mapped to their real form. */
export async function resolveWatchRoots(
  paths: readonly string[],
  resolve: WatchRootResolver = policyResolve,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const reals = await Promise.all(paths.map((p) => watchableRoot(p, resolve)));
  paths.forEach((p, i) => {
    const real = reals[i];
    if (real !== null && real !== undefined) out.set(p, real);
  });
  return out;
}

/**
 * Review C1/D1: the stable code of a file-change trigger refused because a
 * folder it would watch is on a network share — the run row's `error_code`
 * (the API answers the same refusal at save time as `watch-on-network-share`).
 */
export const WATCH_ON_NETWORK_SHARE_CODE = 'WATCH_ON_NETWORK_SHARE';

const FILE_EVENT_TRIGGER_TYPES: ReadonlySet<string> = new Set([
  'file-watcher',
  'file-added',
  'file-deleted',
]);

/** True when `triggers` holds a file-change trigger (watch, added, deleted). */
export function hasFileEventTrigger(triggers: readonly { type: string }[] | undefined): boolean {
  return (triggers ?? []).some((t) => FILE_EVENT_TRIGGER_TYPES.has(t.type));
}

/**
 * Review C1/D1: the first of `roots` a watcher must never be put on — a UNC
 * spelling, or a local folder whose links lead onto a share (the policy's
 * link walk; no realpath). A walk that fails counts as a share (fails
 * closed). Undefined when every root is local.
 */
export async function networkWatchRoot(
  roots: readonly string[],
  leadsOntoShare: (p: string) => Promise<boolean> = linkLeadsOntoShareAsync,
): Promise<string | undefined> {
  for (const raw of roots) {
    const p = raw.trim();
    if (isNetworkPath(p)) return raw;
    try {
      if (await leadsOntoShare(p)) return raw;
    } catch {
      return raw;
    }
  }
  return undefined;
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
 * `realOf` holds the real form of every root {@link resolveWatchRoots} let
 * through; a root missing there is left out (callers report it).
 */
export function watchSourceRoots(
  paths: string | string[],
  options: Omit<ChokidarOptions, 'ignored'>,
  ignoreFor: (root: string) => WatchIgnore,
  realOf: ReadonlyMap<string, string>,
): FSWatcher {
  // Callers refuse network paths with a message; this is the backstop.
  const list = (Array.isArray(paths) ? paths : [paths]).filter((p) => realOf.has(p));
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
