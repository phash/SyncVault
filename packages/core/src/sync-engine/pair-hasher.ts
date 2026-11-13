import { join } from 'node:path';
import type { FileInfo, FileTree } from '../models/types.js';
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
  /**
   * Hash only the equal-size pairs this keeps (default: every one). Without
   * integrity checking the service hashes the DST-shifted pairs alone
   * ({@link isDstShiftedPair}, review 2026-11-12 #104).
   */
  only?: (source: FileInfo, dest: FileInfo) => boolean;
}

/** One hour: the shift FAT32 shows after a DST change (it stores local time). */
const DST_SHIFT_MS = 3_600_000;
/** FAT32's 2 s mtime steps — the diff's own tolerance window. */
const MTIME_TOLERANCE_MS = 2_000;

/**
 * Review 2026-11-12 #104: equal size and mtimes exactly one hour apart (within
 * the 2 s FAT window). After the autumn DST change every file on a FAT32
 * destination reads like this; a two-way newer-wins job then copied every
 * one back over its source. Such a pair is decided by its content — hashed
 * before the diff, never skipped (or copied) on the hour alone.
 */
export function isDstShiftedPair(a: FileInfo, b: FileInfo): boolean {
  if (a.size !== b.size) return false;
  return Math.abs(Math.abs(a.mtime - b.mtime) - DST_SHIFT_MS) < MTIME_TOLERANCE_MS;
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
    if (options.only && !options.only(srcInfo, dstInfo)) continue;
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
