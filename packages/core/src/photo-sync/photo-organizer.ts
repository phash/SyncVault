// ---------------------------------------------------------------------------
// SyncVault — Photo Organizer
// ---------------------------------------------------------------------------

import { readdir, lstat } from 'node:fs/promises';
import { createReadStream, type Dirent } from 'node:fs';
import { join, extname, isAbsolute, posix } from 'node:path';
import { createHash } from 'node:crypto';
import { ExifReader, type ExifData } from './exif-reader.js';
import { PhotoSyncError } from '../models/errors.js';

// ── Types ───────────────────────────────────────────────────────────────────

export interface MoveEntry {
  from: string;
  to: string;
}

export interface DuplicateEntry {
  file: string;
  existingFile: string;
}

/** A photo that could not be read (EXIF or hash) — reported, never fatal. */
export interface FailedPhotoEntry {
  file: string;
  error: string;
}

/** The part of `ExifReader` the organizer uses; injectable for tests. */
export interface PhotoExifSource {
  readExif(filePath: string): Promise<ExifData>;
}

export interface PhotoOrganizerOptions {
  exifReader?: PhotoExifSource;
  /** Decides case folding of destination keys; defaults to the process. */
  platform?: NodeJS.Platform;
}

/**
 * The result of organizing photos — a plan of moves, duplicates, and
 * files that lack EXIF date information.
 */
export interface OrganizePlan {
  /** Files to be moved/copied to their organized destination. */
  moves: MoveEntry[];
  /** Files detected as duplicates (same SHA-256 hash). */
  duplicates: DuplicateEntry[];
  /** Files that have no EXIF DateTimeOriginal tag. */
  noExif: string[];
  /**
   * CORE-23: files that could not be read (locked, permission denied). One
   * such file used to reject the whole plan; now it is listed here and the
   * other photos are still planned.
   */
  failed: FailedPhotoEntry[];
}

// ── Constants ───────────────────────────────────────────────────────────────

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.heic', '.raw', '.cr2', '.nef']);

/**
 * PERF-07: maximum number of images hashed concurrently. Hashing is I/O bound
 * and parallelises well; an unbounded loop would either run strictly serial
 * (slow on a large library) or, if naively parallelised, open thousands of
 * file handles at once. A small bounded pool keeps the disk queue sane while
 * still overlapping reads. Mirrors `FileScanner`'s `DEFAULT_SCAN_CONCURRENCY`.
 */
const DEFAULT_HASH_CONCURRENCY = 8;

// ── PhotoOrganizer ──────────────────────────────────────────────────────────

/**
 * Scans a source directory for image files, reads their EXIF data, and
 * generates an organization plan based on a destination pattern.
 *
 * Supported pattern tokens: `{year}`, `{month}`, `{day}`, `{filename}`.
 *
 * Detects duplicate files by comparing SHA-256 hashes.
 */
export class PhotoOrganizer {
  private readonly exifReader: PhotoExifSource;
  private readonly foldCase: boolean;

  constructor(options: PhotoOrganizerOptions = {}) {
    this.exifReader = options.exifReader ?? new ExifReader();
    const platform = options.platform ?? process.platform;
    // NTFS / default APFS: `IMG.jpg` and `img.JPG` are the SAME destination.
    this.foldCase = platform === 'win32' || platform === 'darwin';
  }

  /**
   * Scan a source directory and generate an organization plan.
   *
   * @param sourceDir  - Absolute path to the source directory.
   * @param pattern    - Destination pattern, e.g. `"{year}/{month}/{filename}"`.
   * @param destDir    - Absolute destination folder; every planned target lies below it.
   * @returns An {@link OrganizePlan} describing the proposed moves, duplicates,
   *   and files without EXIF dates.
   */
  async organize(sourceDir: string, pattern: string, destDir: string): Promise<OrganizePlan> {
    // Review 2026-11-12 #73: without an absolute destination the plan held
    // relative targets, which /execute resolved against the process's
    // working folder (System32 for the service) — never what the user meant.
    if (!destDir || !isAbsolute(destDir)) {
      throw new PhotoSyncError('organize', 'An absolute destination folder is required');
    }
    const moves: MoveEntry[] = [];
    const duplicates: DuplicateEntry[] = [];
    const noExif: string[] = [];
    const failed: FailedPhotoEntry[] = [];

    // Hash → first file path (for duplicate detection)
    const hashMap = new Map<string, string>();
    // FUNC-H-02: track every destination already assigned so two DISTINCT
    // photos that resolve to the same `{year}/{month}/{filename}` never plan
    // two writes to one path (the executor would clobber the first). The set
    // is keyed on a normalised (forward-slash) destination so it matches
    // regardless of OS separator.
    const assignedDests = new Set<string>();

    // FS1 (audit v0.4.2): recurse into subdirectories — a camera import puts
    // files under DCIM/100MSDCF/... The `IMAGE_EXTENSIONS` filter still
    // guards non-image files inside them (`.thm`, `.xmp`, ...).
    const candidates = await this.collectCandidates(sourceDir, failed);

    // PERF-07: read EXIF + hash through a bounded pool so a large library is
    // not processed strictly serially, while never opening an unbounded number
    // of file handles. Results are gathered back in input order so the plan is
    // deterministic (duplicate / collision resolution depends on order).
    const probed = await mapWithConcurrency(
      candidates,
      DEFAULT_HASH_CONCURRENCY,
      async ({ filePath }) => {
        // CORE-23: a per-file failure is a result, not a rejection —
        // mapWithConcurrency is Promise.all underneath, so one locked photo
        // used to throw away the plan for the entire library.
        try {
          const exif = await this.exifReader.readExif(filePath);
          // Only hash files that have a usable date — files routed to noExif
          // never enter duplicate detection, so their hash is wasted work.
          const hasValidDate = !!exif.dateTimeOriginal && this.parseExifDate(exif.dateTimeOriginal);
          const hashed = hasValidDate ? await this.hashWithSize(filePath) : undefined;
          return { exif, hash: hashed?.hash, size: hashed?.size, error: undefined };
        } catch (err) {
          return {
            exif: undefined,
            hash: undefined,
            size: undefined,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
    );

    // Assemble the plan serially in input order (cheap, in-memory).
    for (let i = 0; i < candidates.length; i++) {
      const { filePath, filename } = candidates[i]!;
      const { exif, hash, size, error } = probed[i]!;
      if (error !== undefined || exif === undefined) {
        failed.push({ file: filePath, error: error ?? 'unreadable' });
        continue;
      }

      // FUNC-M-09: reject malformed / out-of-range EXIF dates. Anything that
      // does not parse into a valid Y-M-D is routed to noExif instead of
      // building a nonsense destination folder (e.g. "garbage/00/IMG.jpg").
      const parsed = exif.dateTimeOriginal ? this.parseExifDate(exif.dateTimeOriginal) : undefined;
      if (!parsed) {
        noExif.push(filePath);
        continue;
      }

      // Content-hash duplicate detection (hash is always present here because
      // a valid date implies it was computed above).
      const fileHash = hash!;
      const existingFile = hashMap.get(fileHash);
      if (existingFile) {
        duplicates.push({ file: filePath, existingFile });
        continue;
      }
      hashMap.set(fileHash, filePath);

      const relPath = this.applyPattern(pattern, {
        year: parsed.year,
        month: parsed.month,
        day: parsed.day,
        filename,
      });
      // FUNC-H-02: ensure no two distinct photos share a destination.
      const target = await this.disambiguateDestination(
        relPath,
        fileHash,
        size,
        assignedDests,
        destDir,
      );
      if (target.kind === 'duplicate') {
        duplicates.push({ file: filePath, existingFile: target.existing });
        continue;
      }
      const destination = join(destDir, target.rel);

      moves.push({ from: filePath, to: destination });
    }

    return { moves, duplicates, noExif, failed };
  }

  // ── Private helpers ─────────────────────────────────────────────────────

  /**
   * Review 2026-11-12 #108: walk the source one folder at a time. A single
   * `readdir({ recursive: true })` rejected the whole scan on the first
   * subfolder it could not list (`System Volume Information` on a drive
   * root) — and it followed linked folders out of the source. Now:
   * - an unreadable SUBfolder is listed in `failed` and the walk goes on;
   *   the source folder itself still rejects, loudly;
   * - only real folders are entered (Dirents carry lstat semantics, so a
   *   symlink or junction is neither `isDirectory()` nor `isFile()`);
   * - order is deterministic: depth-first, each folder's entries sorted by
   *   name (duplicate and collision resolution depend on input order).
   */
  private async collectCandidates(
    sourceDir: string,
    failed: FailedPhotoEntry[],
  ): Promise<Array<{ filePath: string; filename: string }>> {
    const candidates: Array<{ filePath: string; filename: string }> = [];
    const stack: string[] = [sourceDir];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (dir === sourceDir) throw err;
        const code = (err as NodeJS.ErrnoException).code;
        failed.push({
          file: dir,
          error: code ?? (err instanceof Error ? err.message : String(err)),
        });
        continue;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const subdirs: string[] = [];
      for (const entry of entries) {
        if (entry.isDirectory()) {
          subdirs.push(join(dir, entry.name));
          continue;
        }
        if (!entry.isFile()) continue;
        if (!IMAGE_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
        candidates.push({ filePath: join(dir, entry.name), filename: entry.name });
      }
      // Reverse so the first subfolder by name is popped (walked) first.
      for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i]!);
    }
    return candidates;
  }

  /**
   * PERF-07: SHA-256 the file via `createReadStream` + incremental
   * `hash.update`, mirroring `BackupVerifier.hashFile` and the scanner's
   * `computeFileHash`. The previous `readFile` buffered the entire image into
   * one Buffer — a 30–80 MB RAW per concurrent hash spiked RSS, and a file
   * over Node's buffer ceiling threw `ERR_FS_FILE_TOO_LARGE` outright.
   * Streaming keeps memory flat regardless of image size.
   */
  private hashFile(filePath: string): Promise<string> {
    return this.hashWithSize(filePath).then((r) => r.hash);
  }

  /** {@link hashFile}, plus the number of bytes it read. */
  private hashWithSize(filePath: string): Promise<{ hash: string; size: number }> {
    return new Promise((resolve, reject) => {
      const hash = createHash('sha256');
      let size = 0;
      const stream = createReadStream(filePath);
      stream.on('error', reject);
      stream.on('data', (chunk) => {
        size += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
        hash.update(chunk);
      });
      stream.on('end', () => resolve({ hash: hash.digest('hex'), size }));
    });
  }

  /**
   * FUNC-H-02: if `relPath` is already assigned to another (distinct) photo,
   * append a `-1`, `-2`, … counter before the extension until the destination
   * is unique. The set is updated with whichever destination is finally
   * chosen. Comparison is done on a forward-slash-normalised key so the guard
   * holds on both Windows and POSIX.
   *
   * CORE-23: the key is case-folded where the filesystem folds case, and a
   * candidate that already exists under `destDir` counts as taken — the
   * executor would otherwise overwrite last year's organised photo of the
   * same name.
   */
  private async disambiguateDestination(
    relPath: string,
    fileHash: string,
    fileSize: number | undefined,
    assigned: Set<string>,
    destDir: string,
  ): Promise<{ kind: 'move'; rel: string } | { kind: 'duplicate'; existing: string }> {
    const norm = (p: string): string => p.replace(/\\/g, '/');
    const key = (p: string): string => (this.foldCase ? norm(p).toLowerCase() : norm(p));
    // Review 2026-11-12 #11: an existing destination file with the SAME
    // content is this photo, organised by an earlier run — report it as a
    // duplicate instead of planning another copy at the next `-N` name.
    // Walking the whole chain also finds the `-1`/`-2` copies earlier runs
    // left behind. Anything that is not a regular file, or cannot be hashed,
    // counts as taken: never equal, never overwritten. An lstat that fails
    // (missing, a parent that is not a folder or cannot be read) answers
    // "free", as `access` did before — it would fail the same way for every
    // `-N` name, and the copy's COPYFILE_EXCL is the last guard against
    // overwriting anyway.
    const probe = async (p: string): Promise<'free' | 'taken' | 'same'> => {
      if (assigned.has(key(p))) return 'taken';
      const target = join(destDir, p);
      let st: Awaited<ReturnType<typeof lstat>>;
      try {
        st = await lstat(target);
      } catch {
        return 'free';
      }
      if (!st.isFile()) return 'taken';
      // Another size cannot be the same bytes: taken, without reading the
      // file (a re-scan of a NAS library read every same-named photo).
      if (fileSize !== undefined && st.size !== fileSize) return 'taken';
      try {
        return (await this.hashFile(target)) === fileHash ? 'same' : 'taken';
      } catch {
        return 'taken';
      }
    };

    const ext = posix.extname(norm(relPath));
    const base = norm(relPath).slice(0, norm(relPath).length - ext.length);
    // The first candidate keeps relPath's own form; `-N` names are built from
    // the forward-slash form `applyPattern` produced.
    for (let counter = 0; ; counter++) {
      const candidate = counter === 0 ? relPath : `${base}-${counter}${ext}`;
      const state = await probe(candidate);
      if (state === 'same') return { kind: 'duplicate', existing: join(destDir, candidate) };
      if (state === 'free') {
        assigned.add(key(candidate));
        return { kind: 'move', rel: candidate };
      }
    }
  }

  /**
   * Parse the EXIF `DateTimeOriginal` field ("2024:03:15 14:30:45").
   *
   * FUNC-M-09: returns `undefined` for any value that is not a well-formed,
   * in-range date. The caller routes those to `noExif` rather than building a
   * garbage destination folder. Previously this blindly split on `[:\s]` and
   * fell back to `'0000'/'00'/'00'`, so a vendor string or truncated value
   * scattered photos into nonsense directories.
   */
  private parseExifDate(dateStr: string):
    | {
        year: string;
        month: string;
        day: string;
      }
    | undefined {
    // EXIF format: "YYYY:MM:DD HH:MM:SS". We only require the date portion.
    const match = /^(\d{4}):(\d{2}):(\d{2})(?:[\sT]|$)/.exec(dateStr);
    if (!match) return undefined;

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);

    // Range-check. Year 0000 is not a real capture date; cap to a sane window.
    if (year < 1000 || year > 9999) return undefined;
    if (month < 1 || month > 12) return undefined;
    if (day < 1 || day > 31) return undefined;

    return { year: match[1]!, month: match[2]!, day: match[3]! };
  }

  private applyPattern(
    pattern: string,
    values: {
      year: string;
      month: string;
      day: string;
      filename: string;
    },
  ): string {
    return pattern
      .replace(/\{year\}/g, values.year)
      .replace(/\{month\}/g, values.month)
      .replace(/\{day\}/g, values.day)
      .replace(/\{filename\}/g, values.filename);
  }
}

/**
 * PERF-07: run `fn` over `items` with at most `concurrency` in flight at once,
 * returning the results in the same order as the input. A bounded pool keeps
 * the disk queue and open-handle count sane on a large photo library while
 * still overlapping the I/O-bound EXIF reads and stream hashes.
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));

  async function worker(): Promise<void> {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]!, i);
    }
  }

  const workers: Promise<void>[] = [];
  for (let w = 0; w < limit; w++) workers.push(worker());
  await Promise.all(workers);
  return results;
}
