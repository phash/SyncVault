import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Infix of the staging files the {@link SyncExecutor} writes before the atomic
 * rename: `<file>.svtmp-<runId>`. Single source of truth for the executor (which
 * creates them), the scanner (which must never list them) and the sweep below.
 */
export const EXECUTOR_TEMP_INFIX = '.svtmp-';

const EXECUTOR_TEMP_PATTERN = /\.svtmp-[A-Za-z0-9_-]+$/;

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

export interface SweepTempFilesOptions {
  /**
   * Staging files belonging to these runs are left alone — they are being
   * written right now. The service passes the ids of every run still active.
   */
  activeRunIds?: Iterable<string>;
  /** Only remove staging files whose mtime is at least this old. Default 0. */
  minAgeMs?: number;
  /** Clock seam for tests. */
  now?: () => number;
}

export interface SweepTempFilesResult {
  removed: string[];
  errors: Array<{ path: string; error: string }>;
}

/**
 * CORE-22: remove stale executor staging files (`*.svtmp-<runId>`) below
 * `root`. Meant for service start, before any job runs, so the leftovers of a
 * crash / taskkill / power loss do not accumulate in the user's folders.
 *
 * Only regular files matching the exact staging pattern are touched; symlinks
 * are never followed. A failure on one entry is collected, not thrown — one
 * locked leftover must not stop the sweep (or the service start) for the rest.
 */
export async function sweepExecutorTempFiles(
  root: string,
  options: SweepTempFilesOptions = {},
): Promise<SweepTempFilesResult> {
  const active = new Set(options.activeRunIds ?? []);
  const minAgeMs = options.minAgeMs ?? 0;
  const now = options.now ?? Date.now;
  const result: SweepTempFilesResult = { removed: [], errors: [] };

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      result.errors.push({ path: dir, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isFile() || !isExecutorTempName(entry.name)) continue;
      const runId = runIdOf(entry.name);
      if (runId !== undefined && active.has(runId)) continue;
      try {
        const st = await lstat(full);
        if (!st.isFile() || now() - st.mtimeMs < minAgeMs) continue;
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
