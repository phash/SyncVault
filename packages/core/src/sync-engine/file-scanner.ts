import { createHash } from 'node:crypto';
import { stat, readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import minimatch from 'minimatch';
import type { FileInfo, FileTree } from '../models/types.js';

export type { FileInfo, FileTree };

export interface ScanOptions {
  includePatterns?: string[];
  excludePatterns?: string[];
  minSize?: number;
  maxSize?: number;
  includeHidden?: boolean;
  computeHash?: boolean;
}

/**
 * Recursively scans a directory tree and produces a map of relative file paths
 * to their metadata. Supports glob-based include/exclude filtering, size
 * filtering, hidden-file control, and optional SHA-256 hashing.
 */
export class FileScanner {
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
      // Permission denied or other read error — skip this directory.
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[FileScanner] Skipping directory "${dir}": ${message}`);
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
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[FileScanner] Skipping file "${filePath}": ${message}`);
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
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[FileScanner] Could not hash "${filePath}": ${message}`);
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
  private matchesFilters(
    relativePath: string,
    size: number,
    options: ScanOptions,
  ): boolean {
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
