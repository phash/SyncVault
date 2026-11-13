import { createHash } from 'node:crypto';
import { stat, lstat, readdir } from 'node:fs/promises';
import { createReadStream, type Dirent, type Stats } from 'node:fs';
import { join, relative } from 'node:path';
import type { Minimatch } from 'minimatch';
import { compileScanPattern, wholeDirectoryExclude } from './scan-patterns.js';
import type { FileInfo, FileTree } from '../models/types.js';
import { createConsoleLogger, type StructuredLogger } from '../logging/structured-logger.js';
import { isAccessProbeName, isExecutorTempName } from './temp-files.js';

export type { FileInfo, FileTree };

export interface ScanOptions {
  includePatterns?: string[];
  excludePatterns?: string[];
  minSize?: number;
  maxSize?: number;
  includeHidden?: boolean;
  computeHash?: boolean;
  /**
   * PERF-03 (v0.5.x): maximum number of concurrent filesystem operations
   * (readdir / stat / hash) the walk may have in flight at once. The
   * recursive walk previously fanned out with an unbounded `Promise.all`,
   * so effective parallelism equalled the tree size — on a large tree that
   * opened thousands of simultaneous handles and risked `EMFILE` plus
   * random-I/O thrash. A bounded semaphore keeps the disk queue sane.
   * Defaults to {@link DEFAULT_SCAN_CONCURRENCY}.
   */
  concurrency?: number;
  /**
   * Review 2026-11-12 #47: cancels the scan. Checked before every directory
   * and file (and before each hash; a hash in flight is cut off). An aborted
   * scan REJECTS with the signal's reason — it never returns the part of the
   * tree it had seen, and the abort is never recorded as a scan issue: a
   * partial tree handed to the diff would plan the rest as orphans.
   */
  signal?: AbortSignal;
  /**
   * STABILITY-C1 (v0.2.2): optional sink for per-entry scanner errors.
   * When provided, the scanner calls `onError({ path, kind, message })`
   * for each directory it cannot read, file it cannot stat, or file it
   * cannot hash. The caller is responsible for routing these into the
   * runs table and the /ws event stream so the user actually sees
   * "14,782 of 15,000 files scanned, 218 skipped due to permissions"
   * instead of a silent Success.
   *
   * If this callback is NOT provided, errors are still routed through
   * the injected StructuredLogger (or a prefixed console logger as
   * fallback) — never silently dropped.
   */
  onError?: (error: ScanError) => void;
}

/**
 * Per-entry error surfaced by the file scanner.
 *
 * STABILITY-C1 (v0.2.2): pre-v0.2.2 these errors were swallowed into a
 * single `console.warn` line with no structured metadata. Now they are
 * both logged (via StructuredLogger) AND offered to the caller via
 * `ScanOptions.onError`. The full "bubble up to runs table + WS event"
 * wiring is tracked separately under the bigger stability follow-up.
 */
export interface ScanError {
  /** Filesystem path of the entry that could not be processed. */
  path: string;
  /**
   * CORE-1: the same entry relative to the scan root, forward slashes (`''`
   * for the root itself). This is the key the diff matches against.
   */
  relativePath: string;
  /**
   * Which scanner phase hit the error. `unsupported` (ENG-3): an entry that is
   * neither a regular file, a folder nor a link — a FIFO, socket or device —
   * which the engine cannot copy. Reported, never dropped silently.
   * `case-collision` (review 2026-11-12 #9): set by the diff, not the scan —
   * two names that differ only in upper/lower case, which a Windows folder
   * cannot hold side by side; neither is synced.
   */
  kind: 'readdir' | 'stat' | 'hash' | 'unsupported' | 'case-collision';
  /** Error message from the underlying `fs` call. */
  message: string;
}

/**
 * CORE-1: a {@link FileTree} that remembers what the scan could NOT see.
 *
 * Before CORE-1 a readdir failure on a source subfolder was logged and the
 * folder then looked empty; the service never passed `onError`, so a mirror
 * sync planned a delete for every destination file under that folder and the
 * run finished green. The errors now live on the tree itself, so they reach
 * {@link DiffCalculator} without the caller wiring anything — the safety does
 * not depend on someone remembering a callback.
 *
 * - `unscannedPaths` — relative paths (forward slashes, `''` = the root) of
 *   every directory that could not be listed and every file that could not
 *   be stat-ed. Nothing at or below them may be treated as absent.
 * - `scanErrors` — the full error records, for the run log / Warning status.
 */
export class ScannedFileTree extends Map<string, FileInfo> {
  readonly scanErrors: ScanError[] = [];
  readonly unscannedPaths: string[] = [];
  /**
   * ENG-2: relative paths of files that EXIST but were left out by the size
   * filter (`minSize` / `maxSize`). The size filter is the only one that can
   * decide differently for the two copies of one path — patterns and the
   * hidden rule look at the name, which both sides share. A file that grew
   * past `maxSize` on one side must not look ABSENT there: that made a mirror
   * delete the backup and a two-way sync copy the stale copy back over it.
   */
  readonly filteredPaths: string[] = [];
  /**
   * ENG-3: relative paths of symbolic links / junctions the scan did not
   * follow (deliberate policy: a link can lead out of the tree or into a
   * loop). Also recorded as unscanned, so nothing at or below them on the
   * other side is treated as gone.
   */
  readonly skippedLinks: string[] = [];
}

/** What a scan could not see. Empty for a plain `Map` (e.g. a test fixture). */
export interface ScanIssues {
  scanErrors: ScanError[];
  unscannedPaths: string[];
}

/** Read the scan issues a tree carries; a plain `FileTree` carries none. */
export function getScanIssues(tree: FileTree): ScanIssues {
  if (tree instanceof ScannedFileTree) {
    return { scanErrors: [...tree.scanErrors], unscannedPaths: [...tree.unscannedPaths] };
  }
  return { scanErrors: [], unscannedPaths: [] };
}

/** ENG-2: paths a scan left out by size only. Empty for a plain `Map`. */
export function getFilteredPaths(tree: FileTree): string[] {
  return tree instanceof ScannedFileTree ? [...tree.filteredPaths] : [];
}

/**
 * Filesystem seam for the scanner. Production uses `node:fs/promises`; tests
 * inject a failing `readdir` / `stat` so the unreadable-folder path is covered
 * on hosts where `chmod 000` denies nothing (Windows, root).
 */
export interface ScannerFsOps {
  readdir(dir: string): Promise<Dirent[]>;
  stat(path: string): Promise<Stats>;
  /** ENG-3: asks what an entry that is neither file nor folder really is. */
  lstat(path: string): Promise<Stats>;
}

const defaultScannerFs: ScannerFsOps = {
  readdir: (dir) => readdir(dir, { withFileTypes: true }),
  stat: (p) => stat(p),
  lstat: (p) => lstat(p),
};

/**
 * Recursively scans a directory tree and produces a map of relative file paths
 * to their metadata. Supports glob-based include/exclude filtering, size
 * filtering, hidden-file control, and optional SHA-256 hashing.
 */
export class FileScanner {
  private readonly logger: StructuredLogger;
  private readonly fs: ScannerFsOps;
  /**
   * Review 2026-11-12 #1: every pattern compiled once, not once per file.
   * Keyed by the option flavour and the pattern; a scanner only ever sees the
   * few patterns its jobs were saved with. `match` answers exactly as the
   * `minimatch` function did.
   */
  private readonly compiled = new Map<string, Minimatch>();

  constructor(logger?: StructuredLogger, fsOps: Partial<ScannerFsOps> = {}) {
    this.logger = logger ?? createConsoleLogger('file-scanner');
    this.fs = { ...defaultScannerFs, ...fsOps };
  }

  /**
   * Scan `rootPath` and return a `FileTree` (Map of relativePath -> FileInfo).
   *
   * Paths stored in the map always use forward slashes regardless of OS.
   * The returned tree also carries the CORE-1 scan issues — read them with
   * {@link getScanIssues}.
   */
  async scan(rootPath: string, options: ScanOptions = {}): Promise<ScannedFileTree> {
    options.signal?.throwIfAborted();
    // Verify the root exists and is a directory.
    let rootStat;
    try {
      rootStat = await this.fs.stat(rootPath);
    } catch (err) {
      // Say WHICH: a missing folder and a folder the (service) account may
      // not read need different fixes — with the virtual service account the
      // second one means "grant access", not "check the path".
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') {
        throw new Error(`Access denied to root path: ${rootPath}`, { cause: err });
      }
      throw new Error(`Root path does not exist: ${rootPath}`, { cause: err });
    }

    if (!rootStat.isDirectory()) {
      throw new Error(`Root path is not a directory: ${rootPath}`);
    }

    const result = new ScannedFileTree();
    const limiter = new Semaphore(Math.max(1, options.concurrency ?? DEFAULT_SCAN_CONCURRENCY));
    await this.walkDirectory(rootPath, rootPath, options, result, limiter);
    // The last word: whatever the walk did with an abort, a tree is only
    // ever handed out complete.
    options.signal?.throwIfAborted();
    this.logSummary(rootPath, result);
    return result;
  }

  /**
   * Review 2026-11-12 #102: ONE line per scan for what was skipped, not one
   * per entry. A source with 20 000 junctions or access-denied files wrote
   * 20 000 lines on every scan of both trees, which in service mode pushed
   * the start/stop lines out of the rotated winsw logs. Each entry is still
   * on the tree (`scanErrors`, `skippedLinks`), goes to `onError`, and is
   * named in the run log (STABILITY-C1: nothing is swallowed).
   */
  private logSummary(rootPath: string, result: ScannedFileTree): void {
    const links = result.skippedLinks.length;
    const errors = result.scanErrors.length;
    if (links === 0 && errors === 0) return;
    const firstError = result.scanErrors[0];
    const meta = {
      root: rootPath,
      links,
      errors,
      first: firstError?.path ?? result.skippedLinks[0],
      ...(firstError ? { firstKind: firstError.kind, firstError: firstError.message } : {}),
    };
    if (errors > 0) this.logger.warn('Scan finished with entries it could not read', meta);
    else this.logger.info('Scan finished; links and junctions were not followed', meta);
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private async walkDirectory(
    dir: string,
    rootPath: string,
    options: ScanOptions,
    result: ScannedFileTree,
    limiter: Semaphore,
  ): Promise<void> {
    options.signal?.throwIfAborted();
    let entries;
    try {
      // PERF-03: gate the readdir syscall through the shared limiter. The
      // permit is released as soon as the readdir resolves (before we
      // recurse into children), so a permit is never held across the
      // recursive await — that would dead-lock the semaphore.
      entries = await limiter.run(() => this.fs.readdir(dir));
    } catch (err) {
      // An error while the scan is being cancelled is the cancel (#47).
      options.signal?.throwIfAborted();
      // STABILITY-C1: permission denied or other read error. Must NOT be
      // silently swallowed: recorded on the tree, surfaced to the optional
      // per-scan error callback so the caller can bubble it to the runs
      // table, and counted in the scan's log summary (#102).
      const message = err instanceof Error ? err.message : String(err);
      this.recordError(result, rootPath, { path: dir, kind: 'readdir', message }, options);
      return;
    }

    options.signal?.throwIfAborted();
    // Review 2026-11-12 #24: the entries go to a small pool of workers, not
    // one task each. A folder of 150 000 files used to start 150 000
    // processFile calls in one loop — 150 000 pending frames parked on the
    // semaphore. Each worker finishes one entry (a subfolder walk included)
    // before it takes the next; no permit is held across that recursion
    // (PERF-03), so the pool cannot dead-lock the limiter.
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < entries.length) {
        const entry = entries[next++];
        if (entry === undefined) return;
        options.signal?.throwIfAborted();
        await this.processEntry(entry, dir, rootPath, options, result, limiter);
      }
    };
    const width = Math.min(entries.length, 2 * limiter.max);
    await Promise.all(Array.from({ length: width }, worker));
  }

  /** One readdir entry of `dir`: skipped, walked, scanned or looked at closer. */
  private async processEntry(
    entry: Dirent,
    dir: string,
    rootPath: string,
    options: ScanOptions,
    result: ScannedFileTree,
    limiter: Semaphore,
  ): Promise<void> {
    const name = entry.name;

    // Skip hidden files/directories unless explicitly included.
    if (!options.includeHidden && name.startsWith('.')) return;

    // CORE-22: the executor's own staging files are not user data — nor a
    // folder-check probe file that could not be removed (#115).
    if (isExecutorTempName(name) || isAccessProbeName(name)) return;

    const fullPath = join(dir, name);

    if (entry.isDirectory()) {
      // #32: a folder a `<dir>/**` exclude removes completely is not walked.
      if (this.excludesWholeDirectory(rootPath, fullPath, options)) return;
      await this.walkDirectory(fullPath, rootPath, options, result, limiter);
    } else if (entry.isFile()) {
      await this.processFile(fullPath, rootPath, options, result, limiter);
    } else {
      await this.processOtherEntry(fullPath, rootPath, options, result, limiter);
    }
  }

  /**
   * ENG-3: an entry readdir reported as neither file nor folder. These used
   * to be dropped without a word — but on Windows libuv types EVERY reparse
   * point as a link in readdir, including OneDrive placeholders and dedup
   * files, which are ordinary files to everything else (lstat says so). So:
   *
   * - lstat says file   → scanned like any other file;
   * - lstat says folder → walked (a non-link reparse folder, e.g. OneDrive);
   * - a real link / junction → NOT followed (it may lead out of the tree or
   *   into a loop — the long-standing policy), but recorded: as unscanned, so
   *   the other side's copy below it is never deleted or overwritten, and in
   *   `skippedLinks`, so the run log can name it;
   * - anything else (FIFO, socket, device) → a scan error, so the run ends as
   *   a Warning instead of a quiet Success.
   */
  private async processOtherEntry(
    fullPath: string,
    rootPath: string,
    options: ScanOptions,
    result: ScannedFileTree,
    limiter: Semaphore,
  ): Promise<void> {
    options.signal?.throwIfAborted();
    let st: Stats;
    try {
      st = await limiter.run(() => this.fs.lstat(fullPath));
    } catch (err) {
      options.signal?.throwIfAborted();
      const message = err instanceof Error ? err.message : String(err);
      this.recordError(result, rootPath, { path: fullPath, kind: 'stat', message }, options);
      return;
    }
    if (st.isFile()) {
      await this.processFile(fullPath, rootPath, options, result, limiter);
      return;
    }
    if (st.isDirectory()) {
      if (this.excludesWholeDirectory(rootPath, fullPath, options)) return; // #32
      await this.walkDirectory(fullPath, rootPath, options, result, limiter);
      return;
    }
    if (st.isSymbolicLink()) {
      const relativePath = relative(rootPath, fullPath).split('\\').join('/');
      result.skippedLinks.push(relativePath);
      result.unscannedPaths.push(relativePath);
      return;
    }
    const message = 'not a regular file, folder or link (FIFO, socket or device) — not copied';
    this.recordError(result, rootPath, { path: fullPath, kind: 'unsupported', message }, options);
  }

  /**
   * Process a single file: stat it, check filters, optionally hash, and add to
   * the result map.
   */
  private async processFile(
    filePath: string,
    rootPath: string,
    options: ScanOptions,
    result: ScannedFileTree,
    limiter: Semaphore,
  ): Promise<void> {
    options.signal?.throwIfAborted();
    // Build a forward-slash normalised relative path.
    const relPath = relative(rootPath, filePath).split('\\').join('/');

    // #32: the patterns look at the name only, so they are checked BEFORE the
    // stat — an excluded file costs no syscall (and no error if unreadable).
    if (!this.matchesPatterns(relPath, options)) {
      return;
    }

    let fileStat;
    try {
      fileStat = await limiter.run(() => this.fs.stat(filePath));
    } catch (err) {
      options.signal?.throwIfAborted();
      // STABILITY-C1: file exists in readdir() but we can't stat it —
      // likely permission-denied or the file was removed between the
      // readdir and the stat. Recorded, surfaced to the callback and
      // counted in the scan's log summary (#102).
      const message = err instanceof Error ? err.message : String(err);
      this.recordError(result, rootPath, { path: filePath, kind: 'stat', message }, options);
      return;
    }

    if (!this.matchesSize(fileStat.size, options)) {
      // ENG-2: remembered, so the diff leaves this path alone on BOTH sides.
      result.filteredPaths.push(relPath);
      return;
    }

    const info: FileInfo = {
      relativePath: relPath,
      size: fileStat.size,
      mtime: fileStat.mtimeMs,
    };

    if (options.computeHash) {
      const { signal } = options;
      try {
        info.hash = await limiter.run(() => {
          // Checked when the permit arrives: a hash can wait in the queue.
          signal?.throwIfAborted();
          return this.computeFileHash(filePath, signal);
        });
      } catch (err) {
        // A cancelled hash is the cancel, never "added without hash" (#47).
        signal?.throwIfAborted();
        // STABILITY-C1: hash computation failed. The file IS still added
        // to the result map (without a hash) — this is a degraded-mode
        // behaviour for backup-verification, not a skip. Recorded + surfaced.
        const message = err instanceof Error ? err.message : String(err);
        // A hash failure does not hide the file (it is in the tree), so it
        // is an error to report but NOT an unscanned path.
        const error: ScanError = { path: filePath, relativePath: relPath, kind: 'hash', message };
        result.scanErrors.push(error);
        options.onError?.(error);
      }
    }

    options.signal?.throwIfAborted();
    result.set(relPath, info);
  }

  /**
   * CORE-1: record a readdir / stat failure on the tree (so the diff can see
   * it) and forward it to the optional callback.
   */
  private recordError(
    result: ScannedFileTree,
    rootPath: string,
    raw: { path: string; kind: 'readdir' | 'stat' | 'unsupported'; message: string },
    options: ScanOptions,
  ): void {
    const relativePath = relative(rootPath, raw.path).split('\\').join('/');
    const error: ScanError = { ...raw, relativePath };
    result.scanErrors.push(error);
    result.unscannedPaths.push(relativePath);
    options.onError?.(error);
  }

  /**
   * Return `true` when a file passes the include / exclude patterns.
   *
   * - Include patterns: if any are specified, the file must match **at least
   *   one**.
   * - Exclude patterns: if **any** match, the file is excluded.
   * - Size is checked separately ({@link matchesSize}), see ENG-2.
   *
   * KNOWN DIVERGENCE from the workflow `filter` step (W2-7), stated rather
   * than quietly carried: that step also matches a pattern against each
   * ANCESTOR DIRECTORY of the relative path, so `node_modules` excludes the
   * folder's contents. Here `matchBase` matches the pattern against the
   * FILE's basename only, so `node_modules` — which is literally what the job
   * editor's placeholder tells users to type — excludes nothing.
   *
   * NOT fixed in the same pass on purpose. This matcher decides which files
   * exist as far as the sync engine is concerned, and a file that disappears
   * from the source tree is an ORPHAN at the destination: for a job with
   * `deleteOrphans`, widening these patterns would make the next scheduled
   * run DELETE the user's existing destination copy of everything newly
   * matched. Changing what an installed job's saved patterns mean is a
   * migration, not a bug fix, and it belongs in a change that can warn about
   * it. The Sicherung path has no such coupling — it writes a new artifact
   * each run and never prunes by file — which is why it was safe to fix
   * there first.
   *
   * Letter case is NOT a divergence (review 2026-11-12 #8): both read a
   * pattern with `nocase` ({@link compileScanPattern}).
   */
  private matchesPatterns(relativePath: string, options: ScanOptions): boolean {
    // Include patterns — file must match at least one.
    if (options.includePatterns && options.includePatterns.length > 0) {
      const matched = options.includePatterns.some((pattern) =>
        this.matcher(pattern, true).match(relativePath),
      );
      if (!matched) return false;
    }

    // Exclude patterns — any match means exclusion.
    if (options.excludePatterns && options.excludePatterns.length > 0) {
      const excluded = options.excludePatterns.some((pattern) =>
        this.matcher(pattern, true).match(relativePath),
      );
      if (excluded) return false;
    }

    return true;
  }

  /**
   * #32: true when an exclude pattern of the form `<dir-pattern>/**` (not
   * negated) matches this folder. Every file below it then matches that
   * exclude, so the folder is not walked at all — no readdir, no stat, and no
   * scan error for a subfolder the user excluded (`$RECYCLE.BIN/**` on a
   * drive root). Only this form prunes: a bare name (`node_modules`,
   * matchBase) or a file pattern (`skip/*.log`) is still applied per file, so
   * {@link matchesPatterns} keeps its exact meaning.
   */
  private excludesWholeDirectory(rootPath: string, dirPath: string, options: ScanOptions): boolean {
    const excludes = options.excludePatterns;
    if (!excludes || excludes.length === 0) return false;
    const dirRel = relative(rootPath, dirPath).split('\\').join('/');
    return excludes.some((pattern) => {
      const folder = wholeDirectoryExclude(pattern);
      return folder !== undefined && this.matcher(folder, false).match(dirRel);
    });
  }

  /** The compiled form of `pattern` (`dot`, `nocase`, plus `matchBase` when asked). */
  private matcher(pattern: string, matchBase: boolean): Minimatch {
    const key = `${matchBase ? 'b' : 'd'}\0${pattern}`;
    let m = this.compiled.get(key);
    if (m === undefined) {
      m = compileScanPattern(pattern, matchBase);
      this.compiled.set(key, m);
    }
    return m;
  }

  /** Size window [minSize, maxSize]; split from the patterns for ENG-2. */
  private matchesSize(size: number, options: ScanOptions): boolean {
    if (options.minSize !== undefined && size < options.minSize) return false;
    if (options.maxSize !== undefined && size > options.maxSize) return false;
    return true;
  }

  /**
   * Compute the SHA-256 hex digest of the file at `filePath`.
   *
   * PERF-02 (v0.5.x): streamed via `createReadStream` + incremental
   * `hash.update` instead of buffering the whole file with `readFile`.
   * The old approach allocated the entire file into one Buffer before
   * hashing — a 4 GB media file threw `ERR_FS_FILE_TOO_LARGE` outright
   * and anything below that spiked RSS by the full file size per
   * concurrent hash. Streaming keeps memory flat regardless of file size
   * and matches the other streaming SHA-256 helpers.
   */
  private computeFileHash(filePath: string, signal?: AbortSignal): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const hash = createHash('sha256');
      // `signal`: a cancel destroys the stream, which ends in 'error' with
      // the abort — a large file is not read to its end first (#47).
      const stream = createReadStream(filePath, signal ? { signal } : {});
      stream.on('error', reject);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
    });
  }
}

/** Default cap on concurrent filesystem operations during a scan (PERF-03). */
const DEFAULT_SCAN_CONCURRENCY = 32;

/**
 * Minimal counting semaphore used to bound the scanner's filesystem
 * concurrency (PERF-03). A permit is handed directly to the next waiter on
 * release, so at most `max` `run()` callbacks execute concurrently. Callers
 * must only hold a permit for the duration of a single leaf operation
 * (readdir / stat / hash) and never across the recursive walk, otherwise the
 * permits would dead-lock.
 */
class Semaphore {
  readonly max: number;
  private permits: number;
  /**
   * Review 2026-11-12 #24: a FIFO read from `head`, not `shift()`ed — on a
   * queue in V8's large-object space every shift moved the whole rest of the
   * array, so draining 150 000 waiters was quadratic.
   */
  private waiters: Array<(() => void) | undefined> = [];
  private head = 0;

  constructor(max: number) {
    this.max = max;
    this.permits = max;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.permits > 0) {
      this.permits--;
    } else {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
      // A permit was handed to us directly by release(); do not decrement.
    }
    try {
      return await fn();
    } finally {
      const next = this.dequeue();
      if (next) {
        next(); // hand our permit straight to the next waiter
      } else {
        this.permits++;
      }
    }
  }

  private dequeue(): (() => void) | undefined {
    if (this.head >= this.waiters.length) return undefined;
    const next = this.waiters[this.head];
    this.waiters[this.head++] = undefined;
    if (this.head === this.waiters.length) {
      this.waiters = [];
      this.head = 0;
    } else if (this.head > 1024 && this.head * 2 > this.waiters.length) {
      this.waiters = this.waiters.slice(this.head);
      this.head = 0;
    }
    return next;
  }
}
