// ---------------------------------------------------------------------------
// SyncVault — EXIF Reader
// ---------------------------------------------------------------------------

import { readFile } from 'node:fs/promises';
import ExifReaderLib from 'exifreader';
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

// ── ExifReader ──────────────────────────────────────────────────────────────

/**
 * Reads EXIF metadata from JPEG, PNG, and HEIC image files.
 *
 * Uses the `exifreader` npm package to parse embedded EXIF tags.
 * Handles files without EXIF data gracefully by returning an ExifData object
 * with `undefined` fields rather than throwing.
 */
export class ExifReader {
  /**
   * Read EXIF metadata from an image file.
   *
   * @param filePath - Absolute path to the image file.
   * @returns Parsed EXIF data. Fields are `undefined` when not present.
   * @throws {PhotoSyncError} If the file cannot be read from disk.
   */
  async readExif(filePath: string): Promise<ExifData> {
    let buffer: Buffer;

    try {
      buffer = await readFile(filePath);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new PhotoSyncError('read', `Failed to read file "${filePath}": ${message}`);
    }

    try {
      const tags = ExifReaderLib.load(buffer);

      return {
        dateTimeOriginal: tags.DateTimeOriginal?.description,
        make: tags.Make?.description,
        model: tags.Model?.description,
        gpsLatitude: tags.GPSLatitude?.description,
        gpsLongitude: tags.GPSLongitude?.description,
      };
    } catch {
      // EXIF parsing failed — return empty data rather than throwing
      return {
        dateTimeOriginal: undefined,
        make: undefined,
        model: undefined,
        gpsLatitude: undefined,
        gpsLongitude: undefined,
      };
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
