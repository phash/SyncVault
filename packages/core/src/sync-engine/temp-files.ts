import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Infix of the staging files the {@link SyncExecutor} writes before the atomic
 * rename: `<file>.svtmp-<runId>`. Single source of truth for the executor (which
 * creates them), the scanner (which must never list them) and the sweep below.
 */
export const EXECUTOR_TEMP_INFIX = '.svtmp-';

/**
 * ENG-7: the EXACT shape the executor writes — `.svtmp-` plus a run id, which
 * the service always mints with `crypto.randomUUID()`. The pattern used to be
 * `.svtmp-<any word>`, so the sweep deleted (and the scanner hid) user files
 * such as `notes.svtmp-draft` in every job root, sources included. A sweep
 * that runs unattended over the user's folders may only touch names nobody
 * but the engine produces.
 */
const EXECUTOR_TEMP_PATTERN =
  /\.svtmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * CORE-22: true for a basename the executor produced as a staging file. The
 * scanner skips these — a crash leaves them behind, and a listed temp file is
 * either synced to the other side (SyncTwo) or deleted as an orphan, i.e.
 * engine debris starts being treated as user data.
 */
export function isExecutorTempName(name: string): boolean {
  return EXECUTOR_TEMP_PATTERN.test(name);
}

/** Return the run id embedded in a staging-file name, or `undefined`. */
function runIdOf(name: string): string | undefined {
  const idx = name.lastIndexOf(EXECUTOR_TEMP_INFIX);
  return idx === -1 ? undefined : name.slice(idx + EXECUTOR_TEMP_INFIX.length);
}

/**
 * Default minimum age of a staging file before the sweep may remove it. A
 * run rewrites its staging file continuously (every write bumps the mtime),
 * so a file untouched for an hour is debris. Anything younger may belong to
 * a run the caller cannot see — a run may start while the sweep is walking.
 */
export const DEFAULT_TEMP_SWEEP_MIN_AGE_MS = 60 * 60 * 1000;

/**
 * Default ceiling on directory entries the sweep visits. The sweep runs at
 * service start over every job root; a root holding millions of files must
 * not turn it into minutes of disk churn. What is left over is swept at the
 * next start.
 */
export const DEFAULT_TEMP_SWEEP_MAX_ENTRIES = 200_000;

export interface SweepTempFilesOptions {
  /**
   * Staging files belonging to these runs are left alone — they are being
   * written right now. A SNAPSHOT: prefer {@link isRunActive} whenever runs
   * can start while the sweep is walking.
   */
  activeRunIds?: Iterable<string>;
  /**
   * Asked once per staging file, immediately before it would be removed, so
   * a run that started after the sweep began is still spared. Combined with
   * {@link activeRunIds} (either one marking a run active spares its file).
   */
  isRunActive?: (runId: string) => boolean;
  /**
   * Only remove staging files whose mtime is at least this old.
   * Default {@link DEFAULT_TEMP_SWEEP_MIN_AGE_MS}.
   */
  minAgeMs?: number;
  /**
   * Stop after visiting this many directory entries.
   * Default {@link DEFAULT_TEMP_SWEEP_MAX_ENTRIES}.
   */
  maxEntries?: number;
  /** Clock seam for tests. */
  now?: () => number;
}

export interface SweepTempFilesResult {
  removed: string[];
  errors: Array<{ path: string; error: string }>;
  /** True when {@link SweepTempFilesOptions.maxEntries} cut the walk short. */
  truncated: boolean;
}

/**
 * CORE-22: remove stale executor staging files (`*.svtmp-<uuid run id>`) below
 * `root`, so the leftovers of a crash / taskkill / power loss do not
 * accumulate in the user's folders.
 *
 * Only regular files matching the exact staging pattern AND older than
 * `minAgeMs` are touched; symlinks are never followed; a file whose run is
 * active (asked per file) is spared. A failure on one entry is collected, not
 * thrown — one locked leftover must not stop the sweep (or the service start)
 * for the rest.
 */
export async function sweepExecutorTempFiles(
  root: string,
  options: SweepTempFilesOptions = {},
): Promise<SweepTempFilesResult> {
  const snapshot = new Set(options.activeRunIds ?? []);
  const isActive = (runId: string): boolean =>
    snapshot.has(runId) || (options.isRunActive?.(runId) ?? false);
  const minAgeMs = options.minAgeMs ?? DEFAULT_TEMP_SWEEP_MIN_AGE_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_TEMP_SWEEP_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const result: SweepTempFilesResult = { removed: [], errors: [], truncated: false };
  let visited = 0;

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      result.errors.push({ path: dir, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    for (const entry of entries) {
      if (result.truncated) return;
      if (++visited > maxEntries) {
        result.truncated = true;
        return;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isFile() || !isExecutorTempName(entry.name)) continue;
      try {
        const st = await lstat(full);
        if (!st.isFile()) continue;
        // `> 0` guard: a fresh mtime can sit a hair ahead of `Date.now()`
        // (filesystem timestamp rounding), and 0 means "no age requirement".
        if (minAgeMs > 0 && now() - st.mtimeMs < minAgeMs) continue;
        // Asked last, right before the unlink: the narrowest window for a
        // run that started while the walk was busy elsewhere.
        const runId = runIdOf(entry.name);
        if (runId !== undefined && isActive(runId)) continue;
        await rm(full);
        result.removed.push(full);
      } catch (err) {
        result.errors.push({ path: full, error: err instanceof Error ? err.message : String(err) });
      }
    }
  };

  await walk(root);
  return result;
}
