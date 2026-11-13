import { join } from 'node:path';
import type { FileTree } from '../models/types.js';
import { hashFile } from '../workflow/operations/backup-staging.js';
import { ScannedFileTree, type ScanError } from './file-scanner.js';

/**
 * SHA-256 hex digest of a file, read sequentially in large blocks (the
 * backup-staging reader). `signal` is honoured between blocks, so a cancel
 * never waits for a large file's end.
 */
export function hashPairFile(filePath: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  return hashFile(filePath, () => signal?.throwIfAborted());
}

export interface PairHashOptions {
  signal?: AbortSignal;
  /** Files hashed at once. Default 2: sequential streams on a disk or share. */
  concurrency?: number;
  /** Test seam. */
  hash?: (filePath: string, signal?: AbortSignal) => Promise<string>;
}

/**
 * Review 2026-11-12 #134: integrity checking ("verifyIntegrity") used to hash
 * EVERY file on both sides during the scan, 32 at a time in 64 KiB chunks —
 * including files present on one side only and pairs whose sizes differ,
 * whose hashes the diff never looks at. On a first run to an empty NAS the
 * whole source was read twice.
 *
 * This hashes only what can change the diff: a path present in BOTH trees
 * with the SAME size. Both sides get `info.hash`, and the diff treats the
 * pair's hashes as authoritative (FUNC-H-01). A file that cannot be read is
 * left without a hash (the diff falls back to size + mtime) and reported as
 * a `hash` scan error on its tree — never swallowed. A cancel rejects: trees
 * with hashes missing because of a Stop are never planned (#47).
 *
 * Paths are matched exactly; a pair whose names differ only in case (win32)
 * keeps the size + mtime comparison.
 */
export async function hashEqualSizePairs(
  sourceRoot: string,
  destRoot: string,
  source: FileTree,
  dest: FileTree,
  options: PairHashOptions = {},
): Promise<void> {
  const { signal } = options;
  const hash = options.hash ?? hashPairFile;
  const tasks: Array<() => Promise<void>> = [];

  const hashInto = async (tree: FileTree, root: string, rel: string): Promise<void> => {
    const info = tree.get(rel);
    if (!info) return;
    const full = join(root, rel);
    try {
      info.hash = await hash(full, signal);
    } catch (err) {
      signal?.throwIfAborted();
      if (tree instanceof ScannedFileTree) {
        const error: ScanError = {
          path: full,
          relativePath: rel,
          kind: 'hash',
          message: err instanceof Error ? err.message : String(err),
        };
        tree.scanErrors.push(error);
      }
    }
  };

  for (const [rel, srcInfo] of source) {
    const dstInfo = dest.get(rel);
    if (!dstInfo || dstInfo.size !== srcInfo.size) continue;
    tasks.push(() => hashInto(source, sourceRoot, rel));
    tasks.push(() => hashInto(dest, destRoot, rel));
  }

  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      signal?.throwIfAborted();
      const task = tasks[next++]!;
      await task();
    }
  };
  const width = Math.max(1, Math.min(options.concurrency ?? 2, tasks.length));
  await Promise.all(Array.from({ length: width }, () => worker()));
}
