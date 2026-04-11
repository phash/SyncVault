import { createHash } from 'node:crypto';
import { stat, readdir, readFile } from 'node:fs/promises';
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
    await this.walkDirectory(rootPath, rootPath, options, result);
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
  ): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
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
        tasks.push(this.walkDirectory(fullPath, rootPath, options, result));
      } else if (entry.isFile()) {
        tasks.push(this.processFile(fullPath, rootPath, options, result));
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
  ): Promise<void> {
    let fileStat;
    try {
      fileStat = await stat(filePath);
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
        info.hash = await this.computeFileHash(filePath);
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
   */
  private async computeFileHash(filePath: string): Promise<string> {
    const content = await readFile(filePath);
    return createHash('sha256').update(content).digest('hex');
  }
}
