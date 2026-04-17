// ---------------------------------------------------------------------------
// SyncVault — PhotoOrganizer Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { join } from 'node:path';
import { PhotoOrganizer } from './photo-organizer.js';
import type { OrganizePlan } from './photo-organizer.js';
import type { ExifData } from './exif-reader.js';
import { ExifReader } from './exif-reader.js';

// ── Mock fs/promises ────────────────────────────────────────────────────────

const mockReaddir = vi.fn();
const mockStat = vi.fn();
const mockReadFile = vi.fn();

vi.mock('node:fs/promises', () => ({
  readdir: (...args: unknown[]) => mockReaddir(...args),
  stat: (...args: unknown[]) => mockStat(...args),
  readFile: (...args: unknown[]) => mockReadFile(...args),
}));

// ── Mock crypto ─────────────────────────────────────────────────────────────

const mockDigest = vi.fn();
const mockUpdate = vi.fn();
const mockCreateHash = vi.fn();

vi.mock('node:crypto', () => ({
  createHash: (...args: unknown[]) => mockCreateHash(...args),
}));

function setupCryptoMocks(): void {
  mockDigest.mockReturnValue('abc123hash');
  mockUpdate.mockReturnValue({ digest: mockDigest });
  mockCreateHash.mockReturnValue({ update: mockUpdate });
}

// ── Mock ExifReader ─────────────────────────────────────────────────────────

vi.mock('./exif-reader.js', () => {
  const MockExifReader = vi.fn();
  MockExifReader.prototype.readExif = vi.fn();
  return { ExifReader: MockExifReader };
});

// ── Helpers ─────────────────────────────────────────────────────────────────

function makeDirent(name: string, isDir: boolean = false) {
  return {
    name,
    isFile: () => !isDir,
    isDirectory: () => isDir,
  };
}

function makeExifData(overrides: Partial<ExifData> = {}): ExifData {
  return {
    dateTimeOriginal: '2024:03:15 14:30:45',
    make: 'Canon',
    model: 'EOS R5',
    gpsLatitude: undefined,
    gpsLongitude: undefined,
    ...overrides,
  };
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('PhotoOrganizer', () => {
  let organizer: PhotoOrganizer;
  let mockExifReadFn: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetAllMocks();
    setupCryptoMocks();
    organizer = new PhotoOrganizer();

    // Get reference to the mocked readExif method
    mockExifReadFn = ExifReader.prototype.readExif as ReturnType<typeof vi.fn>;

    // Default: stat returns a simple file stat
    mockStat.mockResolvedValue({ size: 1024 });

    // Default: readFile returns some buffer for hashing
    mockReadFile.mockResolvedValue(Buffer.from('file-content'));
  });

  describe('scan', () => {
    it('should find image files in source directory', async () => {
      mockReaddir.mockResolvedValue([
        makeDirent('photo1.jpg'),
        makeDirent('photo2.jpeg'),
        makeDirent('photo3.png'),
        makeDirent('document.pdf'),
        makeDirent('photo4.heic'),
        makeDirent('photo5.cr2'),
        makeDirent('photo6.nef'),
        makeDirent('photo7.raw'),
        makeDirent('readme.txt'),
      ]);

      mockExifReadFn.mockResolvedValue(makeExifData());

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}');

      // Should only process image files (7 total), not pdf or txt
      expect(mockExifReadFn).toHaveBeenCalledTimes(7);
    });

    it('should skip directories when scanning', async () => {
      mockReaddir.mockResolvedValue([makeDirent('photo1.jpg'), makeDirent('subfolder', true)]);

      mockExifReadFn.mockResolvedValue(makeExifData());

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}');

      // Should only process the file, not the directory
      expect(mockExifReadFn).toHaveBeenCalledTimes(1);
    });

    // FS1 (audit v0.4.2): readdir must be called with { recursive: true }
    // AND the handler must honour each Dirent's parentPath so a file under
    // DCIM/100MSDCF/IMG.jpg resolves to its full path, not just the name.
    it('should pass { recursive: true } to readdir (FS1 regression guard)', async () => {
      mockReaddir.mockResolvedValue([]);
      await organizer.organize('/photos/source', '{year}/{month}/{filename}');

      expect(mockReaddir).toHaveBeenCalledWith(
        '/photos/source',
        expect.objectContaining({ withFileTypes: true, recursive: true }),
      );
    });

    it('should build full paths from Dirent.parentPath (nested files)', async () => {
      // Simulate Node 20.12+ recursive readdir output: each Dirent carries
      // `parentPath` pointing at its containing directory.
      const makeNestedDirent = (name: string, parentPath: string) => ({
        name,
        parentPath,
        isFile: () => true,
        isDirectory: () => false,
      });
      mockReaddir.mockResolvedValue([
        makeNestedDirent('IMG_001.jpg', '/photos/source/DCIM/100MSDCF'),
        makeNestedDirent('IMG_002.jpg', '/photos/source/DCIM/101MSDCF'),
      ]);
      mockExifReadFn.mockResolvedValue(makeExifData());
      // Distinct hashes per call → both files are unique, not dupes.
      // Default setupCryptoMocks() makes digest() return a constant.
      let calls = 0;
      mockDigest.mockImplementation(() => `unique-hash-${calls++}`);

      const plan = await organizer.organize('/photos/source', '{year}/{filename}');

      expect(plan.moves).toHaveLength(2);
      // Platform-aware: path.join uses \ on Windows, / on POSIX.
      expect(plan.moves[0]?.from).toBe(join('/photos/source/DCIM/100MSDCF', 'IMG_001.jpg'));
      expect(plan.moves[1]?.from).toBe(join('/photos/source/DCIM/101MSDCF', 'IMG_002.jpg'));
    });
  });

  describe('organize with EXIF dates', () => {
    it('should generate moves based on EXIF date and pattern', async () => {
      mockReaddir.mockResolvedValue([makeDirent('IMG_001.jpg')]);

      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:03:15 14:30:45' }));

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}');

      expect(plan.moves).toHaveLength(1);
      expect(plan.moves[0]).toEqual({
        from: join('/photos/source', 'IMG_001.jpg'),
        to: '2024/03/IMG_001.jpg',
      });
    });

    it('should handle {year}/{month}/{day}/{filename} pattern', async () => {
      mockReaddir.mockResolvedValue([makeDirent('sunset.jpeg')]);

      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2023:12:25 18:00:00' }));

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{day}/{filename}');

      expect(plan.moves).toHaveLength(1);
      expect(plan.moves[0]).toEqual({
        from: join('/photos/source', 'sunset.jpeg'),
        to: '2023/12/25/sunset.jpeg',
      });
    });

    it('should handle {year}-{month}/{filename} pattern', async () => {
      mockReaddir.mockResolvedValue([makeDirent('beach.heic')]);

      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:07:04 12:00:00' }));

      const plan = await organizer.organize('/photos/source', '{year}-{month}/{filename}');

      expect(plan.moves).toHaveLength(1);
      expect(plan.moves[0]).toEqual({
        from: join('/photos/source', 'beach.heic'),
        to: '2024-07/beach.heic',
      });
    });
  });

  describe('files without EXIF dates', () => {
    it('should add files without EXIF date to noExif list', async () => {
      mockReaddir.mockResolvedValue([makeDirent('screenshot.png')]);

      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: undefined }));

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}');

      expect(plan.moves).toHaveLength(0);
      expect(plan.noExif).toContain(join('/photos/source', 'screenshot.png'));
    });

    it('should separate files with and without EXIF dates', async () => {
      mockReaddir.mockResolvedValue([
        makeDirent('photo_with_exif.jpg'),
        makeDirent('screenshot.png'),
      ]);

      mockExifReadFn
        .mockResolvedValueOnce(makeExifData({ dateTimeOriginal: '2024:01:01 00:00:00' }))
        .mockResolvedValueOnce(makeExifData({ dateTimeOriginal: undefined }));

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}');

      expect(plan.moves).toHaveLength(1);
      expect(plan.noExif).toHaveLength(1);
      expect(plan.noExif[0]).toBe(join('/photos/source', 'screenshot.png'));
    });
  });

  describe('duplicate detection', () => {
    it('should detect duplicate files by SHA-256 hash', async () => {
      mockReaddir.mockResolvedValue([makeDirent('photo_a.jpg'), makeDirent('photo_b.jpg')]);

      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:06:15 10:00:00' }));

      // Both files produce the same hash
      mockDigest.mockReturnValue('same-hash-value');

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}');

      // First file goes to moves, second is a duplicate
      expect(plan.moves).toHaveLength(1);
      expect(plan.duplicates).toHaveLength(1);
      expect(plan.duplicates[0]).toEqual({
        file: join('/photos/source', 'photo_b.jpg'),
        existingFile: join('/photos/source', 'photo_a.jpg'),
      });
    });

    it('should not flag unique files as duplicates', async () => {
      mockReaddir.mockResolvedValue([makeDirent('photo_a.jpg'), makeDirent('photo_b.jpg')]);

      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:06:15 10:00:00' }));

      // Different hashes
      mockDigest.mockReturnValueOnce('hash-1').mockReturnValueOnce('hash-2');

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}');

      expect(plan.moves).toHaveLength(2);
      expect(plan.duplicates).toHaveLength(0);
    });

    it('should use SHA-256 algorithm for hashing', async () => {
      mockReaddir.mockResolvedValue([makeDirent('photo.jpg')]);

      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:01:01 00:00:00' }));

      await organizer.organize('/photos/source', '{year}/{month}/{filename}');

      expect(mockCreateHash).toHaveBeenCalledWith('sha256');
    });
  });

  describe('plan structure', () => {
    it('should return a complete OrganizePlan object', async () => {
      mockReaddir.mockResolvedValue([]);

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}');

      expect(plan).toEqual<OrganizePlan>({
        moves: [],
        duplicates: [],
        noExif: [],
      });
    });

    it('should handle a mix of moves, duplicates, and noExif files', async () => {
      mockReaddir.mockResolvedValue([
        makeDirent('photo1.jpg'), // has EXIF, unique
        makeDirent('photo2.jpg'), // has EXIF, duplicate of photo1
        makeDirent('screenshot.png'), // no EXIF
      ]);

      mockExifReadFn
        .mockResolvedValueOnce(makeExifData({ dateTimeOriginal: '2024:01:15 10:00:00' }))
        .mockResolvedValueOnce(makeExifData({ dateTimeOriginal: '2024:01:15 10:00:00' }))
        .mockResolvedValueOnce(makeExifData({ dateTimeOriginal: undefined }));

      // photo1 and photo2 have same hash
      mockDigest.mockReturnValueOnce('same-hash').mockReturnValueOnce('same-hash');

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}');

      expect(plan.moves).toHaveLength(1);
      expect(plan.duplicates).toHaveLength(1);
      expect(plan.noExif).toHaveLength(1);
    });
  });

  describe('destDir parameter', () => {
    it('should prefix destination with destDir when provided', async () => {
      mockReaddir.mockResolvedValue([makeDirent('IMG_001.jpg')]);
      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:03:15 14:30:45' }));

      const plan = await organizer.organize(
        '/photos/source',
        '{year}/{month}/{filename}',
        '/photos/dest',
      );

      expect(plan.moves[0]).toEqual({
        from: join('/photos/source', 'IMG_001.jpg'),
        to: join('/photos/dest', '2024/03/IMG_001.jpg'),
      });
    });

    it('should use relative paths when destDir is not provided', async () => {
      mockReaddir.mockResolvedValue([makeDirent('IMG_001.jpg')]);
      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:03:15 14:30:45' }));

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}');

      expect(plan.moves[0]?.to).toBe('2024/03/IMG_001.jpg');
    });
  });

  describe('supported file extensions', () => {
    it('should support jpg, jpeg, png, heic, raw, cr2, nef (case-insensitive)', async () => {
      mockReaddir.mockResolvedValue([
        makeDirent('a.JPG'),
        makeDirent('b.Jpeg'),
        makeDirent('c.PNG'),
        makeDirent('d.HEIC'),
        makeDirent('e.RAW'),
        makeDirent('f.CR2'),
        makeDirent('g.NEF'),
      ]);

      mockExifReadFn.mockResolvedValue(makeExifData());
      mockDigest.mockReturnValue('unique-hash-' + Math.random());

      // Reset to give unique hashes per call
      let hashCount = 0;
      mockDigest.mockImplementation(() => `unique-hash-${hashCount++}`);

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}');

      expect(mockExifReadFn).toHaveBeenCalledTimes(7);
    });

    it('should ignore non-image files', async () => {
      mockReaddir.mockResolvedValue([
        makeDirent('document.pdf'),
        makeDirent('video.mp4'),
        makeDirent('music.mp3'),
        makeDirent('archive.zip'),
      ]);

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}');

      expect(mockExifReadFn).not.toHaveBeenCalled();
      expect(plan.moves).toHaveLength(0);
      expect(plan.noExif).toHaveLength(0);
      expect(plan.duplicates).toHaveLength(0);
    });
  });
});
