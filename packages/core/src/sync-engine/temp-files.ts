import { createHash } from 'node:crypto';
import { lstat, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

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

/**
 * Review 2026-11-12 #115: prefix of the probe file the service's folder check
 * creates and removes (`<folder>/.syncvault-access-probe-<uuid>`). When the
 * removal fails (create-only share, AV lock) the file stays behind; it is
 * engine debris, never user data.
 */
export const ACCESS_PROBE_PREFIX = '.syncvault-access-probe-';

/** Exactly the shape the folder check writes — a uuid after the prefix (ENG-7). */
const ACCESS_PROBE_PATTERN =
  /^\.syncvault-access-probe-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * True for a basename the folder check produced as its probe file. The
 * scanner, the workflow source walk and the watchers skip these.
 */
export function isAccessProbeName(name: string): boolean {
  return ACCESS_PROBE_PATTERN.test(name);
}

/** Name limit of NTFS (255 UTF-16 units) and of SMB / ext4 shares (255 bytes). */
const MAX_NAME_UNITS = 255;
const MAX_NAME_BYTES = 255;

function nameFits(name: string): boolean {
  return name.length <= MAX_NAME_UNITS && Buffer.byteLength(name, 'utf8') <= MAX_NAME_BYTES;
}

/**
 * Review 2026-11-12 #198: the staging path for `targetPath` —
 * `<target>.svtmp-<id>`, in the exact shape {@link isExecutorTempName}
 * recognises. The suffix adds 43 characters, so a valid file name longer than
 * ~212 characters (fewer with umlauts on a byte-limited share) could never be
 * staged. Such a name is shortened at a code-point boundary until it fits, and
 * a short hash of the full name keeps two long names that start alike (staged
 * concurrently in one run) from sharing a temp file. The temp is only ever
 * renamed onto `targetPath`, so the shortened name never surfaces.
 */
export function executorTempPath(targetPath: string, id: string): string {
  const suffix = `${EXECUTOR_TEMP_INFIX}${id}`;
  const base = basename(targetPath);
  if (nameFits(base + suffix)) return `${targetPath}${suffix}`;
  const tag = `~${createHash('sha256').update(base).digest('hex').slice(0, 8)}`;
  const chars = Array.from(base); // code points: never splits a surrogate pair
  while (chars.length > 0 && !nameFits(chars.join('') + tag + suffix)) chars.pop();
  return join(dirname(targetPath), chars.join('') + tag + suffix);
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
 * Default ceiling on directory entries the sweep visits. The service sweeps
 * the folders of jobs whose run was cut short (review 2026-11-12 #13); a
 * root holding millions of files must not turn that into minutes of disk
 * churn. The walk stops at the same place every time, so staging files
 * beyond the limit are NOT reached by a later start either — the service
 * logs it and keeps the job queued.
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
  /**
   * Review 2026-11-12 #29: folders BELOW the root that could not be listed
   * (`System Volume Information`, a share folder the account was not
   * granted). Not a failure to come back for — they stay unlistable. A root
   * that cannot be listed is an `errors` entry (a share still waking up).
   */
  unreadableDirs: Array<{ path: string; error: string }>;
  /** True when {@link SweepTempFilesOptions.maxEntries} cut the walk short. */
  truncated: boolean;
  /**
   * Staging files the walk saw but left: younger than `minAgeMs` (a copy cut
   * off mid-write keeps a fresh mtime) or belonging to an active run. A caller
   * that sweeps only once must come back for these (review 2026-11-12 #13).
   */
  skipped: number;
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
  const result: SweepTempFilesResult = {
    removed: [],
    errors: [],
    unreadableDirs: [],
    truncated: false,
    skipped: 0,
  };
  let visited = 0;

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      const failure = { path: dir, error: err instanceof Error ? err.message : String(err) };
      (dir === root ? result.errors : result.unreadableDirs).push(failure);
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
        if (minAgeMs > 0 && now() - st.mtimeMs < minAgeMs) {
          result.skipped++;
          continue;
        }
        // Asked last, right before the unlink: the narrowest window for a
        // run that started while the walk was busy elsewhere.
        const runId = runIdOf(entry.name);
        if (runId !== undefined && isActive(runId)) {
          result.skipped++;
          continue;
        }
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
