// ---------------------------------------------------------------------------
// SyncVault — LocalFsAdapter (node:fs/promises)
// ---------------------------------------------------------------------------

import { readdir, readFile, writeFile, unlink, stat, mkdir, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { FileSystemAdapter, FileEntry, FileStat } from './file-system-adapter.js';

/**
 * FileSystemAdapter backed by the local file system via `node:fs/promises`.
 *
 * `connect()` and `disconnect()` are intentionally omitted — they are not
 * required for local I/O.
 */
export class LocalFsAdapter implements FileSystemAdapter {
  async list(dirPath: string): Promise<FileEntry[]> {
    const entries = await readdir(dirPath, { withFileTypes: true });
    const results: FileEntry[] = [];

    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name);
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
      }
    }

    return results;
  }

  async read(filePath: string): Promise<Buffer> {
    return readFile(filePath);
  }

  async write(filePath: string, content: Buffer): Promise<void> {
    const dir = dirname(filePath);
    await mkdir(dir, { recursive: true });
    await writeFile(filePath, content);
  }

  async delete(filePath: string): Promise<void> {
    await unlink(filePath);
  }

  async stat(filePath: string): Promise<FileStat | null> {
    try {
      const info = await stat(filePath);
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
    await mkdir(dirPath, { recursive: true });
  }

  async exists(filePath: string): Promise<boolean> {
    try {
      await access(filePath);
      return true;
    } catch {
      return false;
    }
  }
}
