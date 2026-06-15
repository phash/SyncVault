// ---------------------------------------------------------------------------
// SyncVault — LocalFsAdapter (node:fs/promises)
// ---------------------------------------------------------------------------

import {
  readdir,
  readFile,
  writeFile,
  unlink,
  stat,
  mkdir,
  access,
  rename,
  rm,
} from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { FileSystemAdapter, FileEntry, FileStat } from './file-system-adapter.js';
import { resolveSafePath } from '../models/file-path-policy.js';
import { createConsoleLogger, type StructuredLogger } from '../logging/structured-logger.js';

/**
 * FileSystemAdapter backed by the local file system via `node:fs/promises`.
 *
 * `connect()` and `disconnect()` are intentionally omitted — they are not
 * required for local I/O.
 *
 * Constructor accepts an optional `allowedRoots` parameter:
 * - `undefined` (default): skip the allowlist check — structural policy still applies.
 * - `[]` (empty array): reject all paths.
 * - `[...roots]`: only allow paths inside one of the listed roots.
 *
 * Defense-in-depth: every method that accepts a path calls `checkPath()` which
 * runs `resolveSafePath()` before any I/O. This ensures the path policy is
 * enforced even if the Zod schema layer is bypassed.
 */
export class LocalFsAdapter implements FileSystemAdapter {
  private readonly logger: StructuredLogger;

  constructor(
    private readonly allowedRoots?: string[],
    logger?: StructuredLogger,
  ) {
    this.logger = logger ?? createConsoleLogger('local-fs-adapter');
  }

  /** Validate and canonicalise a path according to the path policy. */
  private checkPath(p: string): string {
    return resolveSafePath(p, { allowedRoots: this.allowedRoots });
  }

  async list(dirPath: string): Promise<FileEntry[]> {
    const safePath = this.checkPath(dirPath);
    const entries = await readdir(safePath, { withFileTypes: true });
    const results: FileEntry[] = [];
    let disappearedCount = 0;

    for (const entry of entries) {
      const fullPath = join(safePath, entry.name);
      try {
        const info = await stat(fullPath);
        results.push({
          name: entry.name,
          isDirectory: info.isDirectory(),
          size: info.size,
          mtime: info.mtimeMs,
        });
      } catch {
        // Entry disappeared between readdir and stat — skip it.
        disappearedCount++;
      }
    }

    // STABILITY-L3 (v0.2.3): surface the count so a racy filesystem (e.g. a
    // Dropbox folder during heavy write churn) becomes visible in logs
    // instead of being completely invisible.
    // CLEAN-01 (v0.5.x): routed through the injected StructuredLogger, the
    // same interface the rest of core uses, instead of a raw console.warn.
    if (disappearedCount > 0) {
      this.logger.warn('Entries disappeared between readdir and stat', {
        path: safePath,
        disappearedCount,
      });
    }

    return results;
  }

  async read(filePath: string): Promise<Buffer> {
    const safePath = this.checkPath(filePath);
    return readFile(safePath);
  }

  async write(filePath: string, content: Buffer): Promise<void> {
    const safePath = this.checkPath(filePath);
    const dir = dirname(safePath);
    await mkdir(dir, { recursive: true });
    // REL-10 / STABILITY-C2: atomic temp-file + rename, consistent with the
    // SyncExecutor write path. A direct writeFile opens with O_TRUNC, so a
    // crash mid-write leaves a truncated file at the real destination — a
    // covert data-loss vector for a backup tool. Stage to a temp sibling, then
    // rename into place (atomic per-file on POSIX and on same-volume NTFS).
    const tmpPath = `${safePath}.svtmp-${randomBytes(6).toString('hex')}`;
    try {
      await writeFile(tmpPath, content);
      await rename(tmpPath, safePath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async delete(filePath: string): Promise<void> {
    const safePath = this.checkPath(filePath);
    await unlink(safePath);
  }

  async stat(filePath: string): Promise<FileStat | null> {
    const safePath = this.checkPath(filePath);
    try {
      const info = await stat(safePath);
      return {
        size: info.size,
        mtime: info.mtimeMs,
        isDirectory: info.isDirectory(),
      };
    } catch {
      return null;
    }
  }

  async mkdir(dirPath: string): Promise<void> {
    const safePath = this.checkPath(dirPath);
    await mkdir(safePath, { recursive: true });
  }

  async exists(filePath: string): Promise<boolean> {
    const safePath = this.checkPath(filePath);
    try {
      await access(safePath);
      return true;
    } catch {
      return false;
    }
  }
}
