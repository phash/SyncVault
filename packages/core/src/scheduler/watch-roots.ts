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

/** Runs async lookups with bounded concurrency (see {@link createDriveLimiter}). */
export interface DriveLimiter {
  run<T>(path: string, lookup: () => Promise<T>): Promise<T>;
}

/** Round 4, U1: a watch-root lookup that did not answer in time (or a drive in cooldown). */
export class WatchRootLookupTimeoutError extends Error {
  readonly code = 'WATCH_ROOT_LOOKUP_TIMEOUT';
  constructor(readonly path: string) {
    super(`Watch folder ${path} could not be checked in time — it is not watched`);
    this.name = 'WatchRootLookupTimeoutError';
  }
}

export interface DriveLimits {
  total: number;
  perDrive: number;
  /** U1: every `run` answers within this (from the call, queue wait included). */
  timeoutMs?: number;
  /** U1: after a timeout, lookups on that drive are rejected at once for this long. */
  cooldownMs?: number;
}

/**
 * Round 3, T5: every policy lookup is a chain of libuv thread-pool calls (4
 * threads for the whole process). Started all at once, lookups hanging on a
 * sleeping NAS behind a mapped drive took the whole pool, and every other fs
 * call of the app / service waited behind them. At most `total` lookups run
 * at a time, at most `perDrive` on one drive letter (POSIX paths share one
 * key); the rest wait in order (FIFO), a waiting lookup on a free drive going
 * first — with `perDrive` 1 that never delays a waiter blocked by its own
 * drive: the release of that drive frees a total slot, and the queue is served
 * in order.
 *
 * Round 4, U1: a hanging lookup held its slot forever (two sleeping drives
 * and no other root of the process was resolved again). Each `run` now
 * rejects with {@link WatchRootLookupTimeoutError} after `timeoutMs`; the
 * drive is skipped for `cooldownMs`. The total slot is freed at the timeout,
 * the drive's own slot only when the hung call really settles — it still
 * holds a thread, and a second one on the same drive must not join it.
 */
export function createDriveLimiter(limits: DriveLimits): DriveLimiter {
  const busy = new Map<string, number>();
  const cooledUntil = new Map<string, number>();
  let running = 0;
  const queue: Array<{ drive: string; start: () => void }> = [];
  const driveOf = (p: string): string => (/^[A-Za-z]:/.test(p) ? p.charAt(0).toUpperCase() : '/');
  const pump = (): void => {
    for (let i = 0; i < queue.length && running < limits.total;) {
      const next = queue[i];
      if (next === undefined || (busy.get(next.drive) ?? 0) >= limits.perDrive) {
        i += 1;
        continue;
      }
      queue.splice(i, 1);
      next.start();
    }
  };
  const coolDown = (drive: string): void => {
    if (limits.cooldownMs !== undefined) cooledUntil.set(drive, Date.now() + limits.cooldownMs);
  };
  const runOnce = <T>(p: string, drive: string, lookup: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let settled = false;
      let holdsTotal = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const entry = {
        drive,
        start: (): void => {
          running += 1;
          holdsTotal = true;
          busy.set(drive, (busy.get(drive) ?? 0) + 1);
          void (async (): Promise<void> => {
            try {
              const value = await lookup();
              if (!settled) resolve(value);
            } catch (err) {
              if (!settled) reject(err instanceof Error ? err : new Error(String(err)));
            } finally {
              settled = true;
              if (timer !== undefined) clearTimeout(timer);
              if (holdsTotal) running -= 1;
              holdsTotal = false;
              busy.set(drive, (busy.get(drive) ?? 1) - 1);
              pump();
            }
          })();
        },
      };
      if (limits.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          const queued = queue.indexOf(entry);
          if (queued >= 0) queue.splice(queued, 1);
          if (holdsTotal) running -= 1;
          holdsTotal = false;
          coolDown(drive);
          reject(new WatchRootLookupTimeoutError(p));
          pump();
        }, limits.timeoutMs);
      }
      queue.push(entry);
      pump();
    });
  return {
    run<T>(p: string, lookup: () => Promise<T>): Promise<T> {
      const drive = driveOf(p);
      const until = cooledUntil.get(drive);
      if (until !== undefined && Date.now() < until) {
        return Promise.reject(new WatchRootLookupTimeoutError(p));
      }
      return runOnce(p, drive, lookup);
    },
  };
}

/** T5: the one limiter every watch-root lookup of the process goes through (U1: 20 s, 60 s). */
const watchRootLookups = createDriveLimiter({
  total: 2,
  perDrive: 1,
  timeoutMs: 20_000,
  cooldownMs: 60_000,
});

/**
 * The path policy's async resolve of a watch root (or a folder compared with
 * one), through the process-wide limiter (T5).
 */
export const resolveWatchRootLimited: WatchRootResolver = (root) =>
  watchRootLookups.run(root, () => resolveSafePathAsync(root));

const policyResolve: WatchRootResolver = resolveWatchRootLimited;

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
