// ---------------------------------------------------------------------------
// SyncVault — EXIF Reader
// ---------------------------------------------------------------------------

import { open, type FileHandle } from 'node:fs/promises';
import type ExifReaderLib from 'exifreader';
import { PhotoSyncError } from '../models/errors.js';

// ── Types ───────────────────────────────────────────────────────────────────

/**
 * Typed EXIF data extracted from an image file.
 * All fields are optional because not every image contains EXIF metadata.
 */
export interface ExifData {
  /** Original date/time (e.g. "2024:03:15 14:30:45") */
  dateTimeOriginal: string | undefined;
  /** Camera manufacturer (e.g. "Canon", "Apple") */
  make: string | undefined;
  /** Camera model (e.g. "EOS R5", "iPhone 15 Pro") */
  model: string | undefined;
  /** GPS latitude as a string (e.g. "37.7749") */
  gpsLatitude: string | undefined;
  /** GPS longitude as a string (e.g. "-122.4194") */
  gpsLongitude: string | undefined;
}

// ── Head reads (review 2026-11-12 #109) ─────────────────────────────────────

/** JPEG APP1 and the IFD0/ExifIFD of CR2/NEF sit well inside this window. */
const EXIF_HEAD_BYTES = 256 * 1024;
/** Second look when the head held no date (HEIC iloc can point further). */
const EXIF_RETRY_BYTES = 4 * 1024 * 1024;

/** Read the first `length` bytes (fewer only at end of file). */
async function readHead(handle: FileHandle, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buf, filled, length - filled, filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return filled === length ? buf : buf.subarray(0, filled);
}

// ── Lazy library load (review 2026-11-12 #90) ───────────────────────────────

/** The parser API this reader uses. */
interface ExifParser {
  load(data: Buffer): ExifReaderLib.Tags;
}

let parserPromise: Promise<ExifParser> | undefined;

/**
 * Import exifreader on the first read. Its 133 KB bundle used to load with
 * the core barrel at every start, although only a Photo-Sync plan parses
 * EXIF. A failed import is not cached, so a later read retries it.
 */
function loadParser(): Promise<ExifParser> {
  parserPromise ??= import('exifreader').then(
    (mod) => mod.default,
    (err: unknown) => {
      parserPromise = undefined;
      throw err;
    },
  );
  return parserPromise;
}

/** Parse EXIF tags; a parse error means "no EXIF here", never a failure. */
function parseTags(parser: ExifParser, buf: Buffer): ExifReaderLib.Tags | undefined {
  try {
    return parser.load(buf);
  } catch {
    return undefined;
  }
}

// ── ExifReader ──────────────────────────────────────────────────────────────

/**
 * Reads EXIF metadata from JPEG, PNG, and HEIC image files.
 *
 * Uses the `exifreader` npm package to parse embedded EXIF tags.
 * Handles files without EXIF data gracefully by returning an ExifData object
 * with `undefined` fields rather than throwing.
 */
/** exifreader describes a GPS coordinate as a decimal number; ExifData keeps text. */
function gpsText(description: number | string | undefined): string | undefined {
  return description === undefined ? undefined : String(description);
}

export class ExifReader {
  /**
   * Read EXIF metadata from an image file.
   *
   * @param filePath - Absolute path to the image file.
   * @returns Parsed EXIF data. Fields are `undefined` when not present.
   * @throws {PhotoSyncError} If the file cannot be read from disk.
   */
  async readExif(filePath: string): Promise<ExifData> {
    const readError = (err: unknown): PhotoSyncError => {
      const message = err instanceof Error ? err.message : String(err);
      return new PhotoSyncError('read', `Failed to read file "${filePath}": ${message}`);
    };

    // Review 2026-11-12 #109: read only the head of the file. A RAW of
    // 40 MB used to be buffered whole (8 at a time) just to find a date the
    // first few KB hold — and the plan then streamed it again for the hash.
    // A library that cannot load is a failure, never "this photo has no
    // EXIF" — that would silently sort it into the no-date bucket.
    let parser: ExifParser;
    try {
      parser = await loadParser();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new PhotoSyncError('read', `EXIF reader unavailable: ${message}`);
    }

    let handle: FileHandle;
    try {
      handle = await open(filePath, 'r');
    } catch (err: unknown) {
      throw readError(err);
    }
    try {
      let size: number;
      let tags: ExifReaderLib.Tags | undefined;
      try {
        size = (await handle.stat()).size;
        let window = Math.min(size, EXIF_HEAD_BYTES);
        tags = parseTags(parser, await readHead(handle, window));
        // HEIC (iloc) and some TIFF-based RAWs can point further in.
        if (tags?.DateTimeOriginal === undefined && size > window) {
          window = Math.min(size, EXIF_RETRY_BYTES);
          tags = parseTags(parser, await readHead(handle, window));
        }
      } catch (err: unknown) {
        throw readError(err);
      }
      return {
        dateTimeOriginal: tags?.DateTimeOriginal?.description,
        make: tags?.Make?.description,
        model: tags?.Model?.description,
        gpsLatitude: gpsText(tags?.GPSLatitude?.description),
        gpsLongitude: gpsText(tags?.GPSLongitude?.description),
      };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  /**
   * Check whether a file has an EXIF DateTimeOriginal tag.
   *
   * @param filePath - Absolute path to the image file.
   * @returns `true` if the file has a parseable DateTimeOriginal tag.
   */
  async hasExifDate(filePath: string): Promise<boolean> {
    const exif = await this.readExif(filePath);
    return exif.dateTimeOriginal !== undefined;
  }
}
