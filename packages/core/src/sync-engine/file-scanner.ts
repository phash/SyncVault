import { createHash } from 'node:crypto';
import { stat, readdir } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join, relative } from 'node:path';
import { minimatch } from 'minimatch';
import type { FileInfo, FileTree } from '../models/types.js';
import { createConsoleLogger, type StructuredLogger } from '../logging/structured-logger.js';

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
  /** Which scanner phase hit the error. */
  kind: 'readdir' | 'stat' | 'hash';
  /** Error message from the underlying `fs` call. */
  message: string;
}

/**
 * Recursively scans a directory tree and produces a map of relative file paths
 * to their metadata. Supports glob-based include/exclude filtering, size
 * filtering, hidden-file control, and optional SHA-256 hashing.
 */
export class FileScanner {
  private readonly logger: StructuredLogger;

  constructor(logger?: StructuredLogger) {
    this.logger = logger ?? createConsoleLogger('file-scanner');
  }

  /**
   * Scan `rootPath` and return a `FileTree` (Map of relativePath -> FileInfo).
   *
   * Paths stored in the map always use forward slashes regardless of OS.
   */
  async scan(rootPath: string, options: ScanOptions = {}): Promise<FileTree> {
    // Verify the root exists and is a directory.
    let rootStat;
    try {
      rootStat = await stat(rootPath);
    } catch {
      throw new Error(`Root path does not exist: ${rootPath}`);
    }

    if (!rootStat.isDirectory()) {
      throw new Error(`Root path is not a directory: ${rootPath}`);
    }

    const result: FileTree = new Map();
    const limiter = new Semaphore(Math.max(1, options.concurrency ?? DEFAULT_SCAN_CONCURRENCY));
    await this.walkDirectory(rootPath, rootPath, options, result, limiter);
    return result;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private async walkDirectory(
    dir: string,
    rootPath: string,
    options: ScanOptions,
    result: FileTree,
    limiter: Semaphore,
  ): Promise<void> {
    let entries;
    try {
      // PERF-03: gate the readdir syscall through the shared limiter. The
      // permit is released as soon as the readdir resolves (before we
      // recurse into children), so a permit is never held across the
      // recursive await — that would dead-lock the semaphore.
      entries = await limiter.run(() => readdir(dir, { withFileTypes: true }));
    } catch (err) {
      // STABILITY-C1: permission denied or other read error. Must NOT be
      // silently swallowed. Route through the structured logger and surface
      // to the optional per-scan error callback so the caller can bubble
      // the error to the runs table.
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn('Skipping directory — cannot read', {
        path: dir,
        kind: 'readdir',
        error: message,
      });
      options.onError?.({ path: dir, kind: 'readdir', message });
      return;
    }

    const tasks: Promise<void>[] = [];

    for (const entry of entries) {
      const name = entry.name;

      // Skip hidden files/directories unless explicitly included.
      if (!options.includeHidden && name.startsWith('.')) {
        continue;
      }

      const fullPath = join(dir, name);

      if (entry.isDirectory()) {
        tasks.push(this.walkDirectory(fullPath, rootPath, options, result, limiter));
      } else if (entry.isFile()) {
        tasks.push(this.processFile(fullPath, rootPath, options, result, limiter));
      }
      // Symlinks and other entry types are intentionally ignored.
    }

    await Promise.all(tasks);
  }

  /**
   * Process a single file: stat it, check filters, optionally hash, and add to
   * the result map.
   */
  private async processFile(
    filePath: string,
    rootPath: string,
    options: ScanOptions,
    result: FileTree,
    limiter: Semaphore,
  ): Promise<void> {
    let fileStat;
    try {
      fileStat = await limiter.run(() => stat(filePath));
    } catch (err) {
      // STABILITY-C1: file exists in readdir() but we can't stat it —
      // likely permission-denied or the file was removed between the
      // readdir and the stat. Log structured and surface to the callback.
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn('Skipping file — cannot stat', {
        path: filePath,
        kind: 'stat',
        error: message,
      });
      options.onError?.({ path: filePath, kind: 'stat', message });
      return;
    }

    // Build a forward-slash normalised relative path.
    const relPath = relative(rootPath, filePath).split('\\').join('/');

    if (!this.matchesFilters(relPath, fileStat.size, options)) {
      return;
    }

    const info: FileInfo = {
      relativePath: relPath,
      size: fileStat.size,
      mtime: fileStat.mtimeMs,
    };

    if (options.computeHash) {
      try {
        info.hash = await limiter.run(() => this.computeFileHash(filePath));
      } catch (err) {
        // STABILITY-C1: hash computation failed. The file IS still added
        // to the result map (without a hash) — this is a degraded-mode
        // behaviour for backup-verification, not a skip. Log + surface.
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn('Hash computation failed — file added without hash', {
          path: filePath,
          kind: 'hash',
          error: message,
        });
        options.onError?.({ path: filePath, kind: 'hash', message });
      }
    }

    result.set(relPath, info);
  }

  /**
   * Return `true` when a file passes all configured filters.
   *
   * - Include patterns: if any are specified, the file must match **at least
   *   one**.
   * - Exclude patterns: if **any** match, the file is excluded.
   * - Size: must be within [minSize, maxSize] when specified.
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
   */
  private matchesFilters(relativePath: string, size: number, options: ScanOptions): boolean {
    // Include patterns — file must match at least one.
    if (options.includePatterns && options.includePatterns.length > 0) {
      const matched = options.includePatterns.some((pattern) =>
        minimatch(relativePath, pattern, { dot: true, matchBase: true }),
      );
      if (!matched) return false;
    }

    // Exclude patterns — any match means exclusion.
    if (options.excludePatterns && options.excludePatterns.length > 0) {
      const excluded = options.excludePatterns.some((pattern) =>
        minimatch(relativePath, pattern, { dot: true, matchBase: true }),
      );
      if (excluded) return false;
    }

    // Size filters.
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
   * and matches the pattern already used by `BackupVerifier`.
   */
  private computeFileHash(filePath: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const hash = createHash('sha256');
      const stream = createReadStream(filePath);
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
  private permits: number;
  private readonly waiters: Array<() => void> = [];

  constructor(max: number) {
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
      const next = this.waiters.shift();
      if (next) {
        next(); // hand our permit straight to the next waiter
      } else {
        this.permits++;
      }
    }
  }
}
