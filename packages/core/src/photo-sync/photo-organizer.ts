// ---------------------------------------------------------------------------
// SyncVault — Photo Organizer
// ---------------------------------------------------------------------------

import { readdir, readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { createHash } from 'node:crypto';
import { ExifReader } from './exif-reader.js';

// ── Types ───────────────────────────────────────────────────────────────────

export interface MoveEntry {
  from: string;
  to: string;
}

export interface DuplicateEntry {
  file: string;
  existingFile: string;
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
}

// ── Constants ───────────────────────────────────────────────────────────────

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.heic', '.raw', '.cr2', '.nef']);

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
  private readonly exifReader: ExifReader;

  constructor() {
    this.exifReader = new ExifReader();
  }

  /**
   * Scan a source directory and generate an organization plan.
   *
   * @param sourceDir  - Absolute path to the source directory.
   * @param pattern    - Destination pattern, e.g. `"{year}/{month}/{filename}"`.
   * @returns An {@link OrganizePlan} describing the proposed moves, duplicates,
   *   and files without EXIF dates.
   */
  async organize(sourceDir: string, pattern: string, destDir?: string): Promise<OrganizePlan> {
    const moves: MoveEntry[] = [];
    const duplicates: DuplicateEntry[] = [];
    const noExif: string[] = [];

    // Hash → first file path (for duplicate detection)
    const hashMap = new Map<string, string>();

    // FS1 (audit v0.4.2): recurse into subdirectories. A typical camera
    // import puts files under DCIM/100MSDCF/... ; the pre-fix flat scan
    // silently skipped every nested file. `readdir({ recursive: true })`
    // yields Dirents with a `parentPath` field (Node 20.12+). The existing
    // `IMAGE_EXTENSIONS` filter still guards non-image files inside those
    // subdirs (e.g. `.thm`, `.xmp`, DCIM's `MEDIA` metadata folder).
    const entries = await readdir(sourceDir, {
      withFileTypes: true,
      recursive: true,
    });

    for (const entry of entries) {
      if (!entry.isFile()) continue;

      const ext = extname(entry.name).toLowerCase();
      if (!IMAGE_EXTENSIONS.has(ext)) continue;

      // parentPath is the containing dir (absolute for absolute sourceDir).
      // Older Node returns `path` instead; guard both for safety.
      const parent =
        (entry as { parentPath?: string; path?: string }).parentPath ??
        (entry as { parentPath?: string; path?: string }).path ??
        sourceDir;
      const filePath = join(parent, entry.name);

      // Read EXIF data
      const exif = await this.exifReader.readExif(filePath);

      if (!exif.dateTimeOriginal) {
        noExif.push(filePath);
        continue;
      }

      // Compute file hash for duplicate detection
      const fileHash = await this.hashFile(filePath);
      const existingFile = hashMap.get(fileHash);

      if (existingFile) {
        duplicates.push({ file: filePath, existingFile });
        continue;
      }

      hashMap.set(fileHash, filePath);

      // Parse the EXIF date ("2024:03:15 14:30:45")
      const parsed = this.parseExifDate(exif.dateTimeOriginal);
      const relPath = this.applyPattern(pattern, {
        year: parsed.year,
        month: parsed.month,
        day: parsed.day,
        filename: entry.name,
      });
      const destination = destDir ? join(destDir, relPath) : relPath;

      moves.push({ from: filePath, to: destination });
    }

    return { moves, duplicates, noExif };
  }

  // ── Private helpers ─────────────────────────────────────────────────────

  private async hashFile(filePath: string): Promise<string> {
    const data = await readFile(filePath);
    return createHash('sha256').update(data).digest('hex');
  }

  private parseExifDate(dateStr: string): {
    year: string;
    month: string;
    day: string;
  } {
    // EXIF format: "2024:03:15 14:30:45"
    const parts = dateStr.split(/[:\s]/);
    return {
      year: parts[0] ?? '0000',
      month: parts[1] ?? '00',
      day: parts[2] ?? '00',
    };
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
