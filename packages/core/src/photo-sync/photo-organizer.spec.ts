// ---------------------------------------------------------------------------
// SyncVault — PhotoOrganizer Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { isAbsolute, join } from 'node:path';
import { PhotoOrganizer } from './photo-organizer.js';
import type { OrganizePlan } from './photo-organizer.js';
import type { ExifData } from './exif-reader.js';
import { ExifReader } from './exif-reader.js';

const DEST = '/photos/dest';

// ── Mock fs/promises ────────────────────────────────────────────────────────

const mockReaddir = vi.fn();
const mockStat = vi.fn();
const mockReadFile = vi.fn();

vi.mock('node:fs/promises', () => ({
  readdir: (...args: unknown[]) => mockReaddir(...args),
  stat: (...args: unknown[]) => mockStat(...args),
  readFile: (...args: unknown[]) => mockReadFile(...args),
  // CORE-23: destination existence probe — nothing exists in these fakes.
  lstat: () => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
}));

// ── Mock fs (createReadStream — PERF-07 streamed hashing) ─────────────────────

const mockCreateReadStream = vi.fn();

vi.mock('node:fs', () => ({
  createReadStream: (...args: unknown[]) => mockCreateReadStream(...args),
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
  // The streamed hash (PERF-07) calls `hash.update(chunk)` once per data
  // chunk and then `hash.digest('hex')` on end. The hash object therefore
  // exposes BOTH methods; `update` returns the same object so it stays
  // chainable as the real crypto Hash does.
  const hashObj = { update: mockUpdate, digest: mockDigest };
  mockUpdate.mockReturnValue(hashObj);
  mockCreateHash.mockReturnValue(hashObj);
}

/**
 * PERF-07: `hashFile` now streams via `createReadStream` + incremental
 * `hash.update`. The fake stream emits one `data` chunk then `end`, so the
 * crypto mock's `digest()` still drives the resulting hash value used by the
 * duplicate-detection tests.
 */
function setupStreamMock(): void {
  mockCreateReadStream.mockImplementation(() => {
    const handlers: Record<string, (arg?: unknown) => void> = {};
    const stream = {
      on(event: string, cb: (arg?: unknown) => void) {
        handlers[event] = cb;
        // Drive the stream asynchronously: one chunk, then end.
        if (event === 'end') {
          queueMicrotask(() => {
            handlers['data']?.(Buffer.from('file-content'));
            handlers['end']?.();
          });
        }
        return stream;
      },
    };
    return stream;
  });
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
    setupStreamMock();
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

      await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

      // Should only process image files (7 total), not pdf or txt
      expect(mockExifReadFn).toHaveBeenCalledTimes(7);
    });

    it('should not treat a directory as a photo (it is walked instead)', async () => {
      mockReaddir.mockImplementation((dir: string) =>
        Promise.resolve(
          dir === '/photos/source'
            ? [makeDirent('photo1.jpg'), makeDirent('subfolder.jpg', true)]
            : [],
        ),
      );

      mockExifReadFn.mockResolvedValue(makeExifData());

      await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

      // Should only process the file, not the directory
      expect(mockExifReadFn).toHaveBeenCalledTimes(1);
      expect(mockReaddir).toHaveBeenCalledWith(
        join('/photos/source', 'subfolder.jpg'),
        expect.objectContaining({ withFileTypes: true }),
      );
    });

    // FS1 (audit v0.4.2): nested files (DCIM/100MSDCF/IMG.jpg) are found
    // with their full path. Review 2026-11-12 #108: the walk lists one folder
    // at a time (no `recursive: true`), so one unreadable subfolder no longer
    // rejects the whole scan.
    it('finds nested files by walking each subfolder (FS1 regression guard)', async () => {
      const tree: Record<string, ReturnType<typeof makeDirent>[]> = {
        '/photos/source': [makeDirent('DCIM', true)],
        [join('/photos/source', 'DCIM')]: [
          makeDirent('100MSDCF', true),
          makeDirent('101MSDCF', true),
        ],
        [join('/photos/source', 'DCIM', '100MSDCF')]: [makeDirent('IMG_001.jpg')],
        [join('/photos/source', 'DCIM', '101MSDCF')]: [makeDirent('IMG_002.jpg')],
      };
      mockReaddir.mockImplementation((dir: string) => Promise.resolve(tree[dir] ?? []));
      mockExifReadFn.mockResolvedValue(makeExifData());
      // Distinct hashes per call → both files are unique, not dupes.
      let calls = 0;
      mockDigest.mockImplementation(() => `unique-hash-${calls++}`);

      const plan = await organizer.organize('/photos/source', '{year}/{filename}', DEST);

      expect(plan.moves).toHaveLength(2);
      expect(plan.moves[0]?.from).toBe(join('/photos/source/DCIM/100MSDCF', 'IMG_001.jpg'));
      expect(plan.moves[1]?.from).toBe(join('/photos/source/DCIM/101MSDCF', 'IMG_002.jpg'));
      for (const call of mockReaddir.mock.calls) {
        expect(call[1]).not.toHaveProperty('recursive', true);
      }
    });
  });

  describe('organize with EXIF dates', () => {
    it('should generate moves based on EXIF date and pattern', async () => {
      mockReaddir.mockResolvedValue([makeDirent('IMG_001.jpg')]);

      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:03:15 14:30:45' }));

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

      expect(plan.moves).toHaveLength(1);
      expect(plan.moves[0]).toEqual({
        from: join('/photos/source', 'IMG_001.jpg'),
        to: join(DEST, '2024/03/IMG_001.jpg'),
      });
    });

    it('should handle {year}/{month}/{day}/{filename} pattern', async () => {
      mockReaddir.mockResolvedValue([makeDirent('sunset.jpeg')]);

      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2023:12:25 18:00:00' }));

      const plan = await organizer.organize(
        '/photos/source',
        '{year}/{month}/{day}/{filename}',
        DEST,
      );

      expect(plan.moves).toHaveLength(1);
      expect(plan.moves[0]).toEqual({
        from: join('/photos/source', 'sunset.jpeg'),
        to: join(DEST, '2023/12/25/sunset.jpeg'),
      });
    });

    it('should handle {year}-{month}/{filename} pattern', async () => {
      mockReaddir.mockResolvedValue([makeDirent('beach.heic')]);

      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:07:04 12:00:00' }));

      const plan = await organizer.organize('/photos/source', '{year}-{month}/{filename}', DEST);

      expect(plan.moves).toHaveLength(1);
      expect(plan.moves[0]).toEqual({
        from: join('/photos/source', 'beach.heic'),
        to: join(DEST, '2024-07/beach.heic'),
      });
    });
  });

  describe('files without EXIF dates', () => {
    it('should add files without EXIF date to noExif list', async () => {
      mockReaddir.mockResolvedValue([makeDirent('screenshot.png')]);

      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: undefined }));

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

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

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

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

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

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

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

      expect(plan.moves).toHaveLength(2);
      expect(plan.duplicates).toHaveLength(0);
    });

    it('should use SHA-256 algorithm for hashing', async () => {
      mockReaddir.mockResolvedValue([makeDirent('photo.jpg')]);

      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:01:01 00:00:00' }));

      await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

      expect(mockCreateHash).toHaveBeenCalledWith('sha256');
    });
  });

  describe('plan structure', () => {
    it('should return a complete OrganizePlan object', async () => {
      mockReaddir.mockResolvedValue([]);

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

      expect(plan).toEqual<OrganizePlan>({
        moves: [],
        duplicates: [],
        noExif: [],
        failed: [],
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

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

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

    // Review 2026-11-12 #73: a plan without a destination produced relative
    // targets that /execute resolved against the process cwd.
    it('plans only absolute targets under destDir', async () => {
      mockReaddir.mockResolvedValue([makeDirent('IMG_001.jpg')]);
      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:03:15 14:30:45' }));

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

      expect(plan.moves).toHaveLength(1);
      for (const m of plan.moves) {
        expect(isAbsolute(m.to)).toBe(true);
        expect(m.to.startsWith(join(DEST, '/'))).toBe(true);
      }
    });

    it('refuses to plan without a destination folder', async () => {
      mockReaddir.mockResolvedValue([makeDirent('IMG_001.jpg')]);
      await expect(organizer.organize('/photos/source', '{year}/{filename}', '')).rejects.toThrow(
        /destination/i,
      );
      await expect(
        organizer.organize('/photos/source', '{year}/{filename}', '2024/sorted'),
      ).rejects.toThrow(/destination/i);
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

      await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

      expect(mockExifReadFn).toHaveBeenCalledTimes(7);
    });

    it('should ignore non-image files', async () => {
      mockReaddir.mockResolvedValue([
        makeDirent('document.pdf'),
        makeDirent('video.mp4'),
        makeDirent('music.mp3'),
        makeDirent('archive.zip'),
      ]);

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

      expect(mockExifReadFn).not.toHaveBeenCalled();
      expect(plan.moves).toHaveLength(0);
      expect(plan.noExif).toHaveLength(0);
      expect(plan.duplicates).toHaveLength(0);
    });
  });

  // ── FUNC-H-02: destination-path collision must not silently overwrite ──────
  describe('destination collision de-duplication (FUNC-H-02)', () => {
    it('disambiguates two distinct photos that map to the same destination', async () => {
      // Two cameras both emit IMG_0001.jpg on the same day → both resolve to
      // 2024/03/IMG_0001.jpg. Different bytes (distinct hashes) so they are
      // NOT duplicates — both must be kept, with distinct destinations.
      mockReaddir.mockResolvedValue([makeDirent('IMG_0001.jpg'), makeDirent('IMG_0001.jpg')]);
      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:03:15 14:30:45' }));

      let calls = 0;
      mockDigest.mockImplementation(() => `distinct-hash-${calls++}`);

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

      expect(plan.moves).toHaveLength(2);
      expect(plan.duplicates).toHaveLength(0);
      // The two destinations MUST be distinct — no silent overwrite.
      const dests = plan.moves.map((m) => m.to);
      expect(new Set(dests).size).toBe(2);
      // First keeps the natural name, second is disambiguated.
      expect(dests[0]).toBe(join(DEST, '2024/03/IMG_0001.jpg'));
      expect(dests[1]).not.toBe(dests[0]);
      // The disambiguated name preserves the original extension.
      expect(dests[1]).toMatch(/\.jpg$/);
    });

    it('keeps three colliding distinct photos all separate', async () => {
      mockReaddir.mockResolvedValue([
        makeDirent('A.png'),
        makeDirent('A.png'),
        makeDirent('A.png'),
      ]);
      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:01:01 00:00:00' }));
      let calls = 0;
      mockDigest.mockImplementation(() => `h-${calls++}`);

      const plan = await organizer.organize('/photos/source', '{year}/{filename}', DEST);

      expect(plan.moves).toHaveLength(3);
      expect(new Set(plan.moves.map((m) => m.to)).size).toBe(3);
    });
  });

  // ── FUNC-M-09: malformed EXIF dates must route to noExif, not garbage dirs ─
  describe('malformed EXIF date validation (FUNC-M-09)', () => {
    it('routes a garbage DateTimeOriginal to noExif, not moves', async () => {
      mockReaddir.mockResolvedValue([makeDirent('weird.jpg')]);
      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: 'garbage' }));

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

      expect(plan.moves).toHaveLength(0);
      expect(plan.noExif).toContain(join('/photos/source', 'weird.jpg'));
    });

    it('routes an out-of-range EXIF date (month 13) to noExif', async () => {
      mockReaddir.mockResolvedValue([makeDirent('bad.jpg')]);
      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:13:40 10:00:00' }));

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

      expect(plan.moves).toHaveLength(0);
      expect(plan.noExif).toContain(join('/photos/source', 'bad.jpg'));
    });

    it('routes a truncated EXIF date ("2024:03") to noExif', async () => {
      mockReaddir.mockResolvedValue([makeDirent('trunc.jpg')]);
      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:03' }));

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

      expect(plan.moves).toHaveLength(0);
      expect(plan.noExif).toContain(join('/photos/source', 'trunc.jpg'));
    });

    it('still accepts a well-formed EXIF date', async () => {
      mockReaddir.mockResolvedValue([makeDirent('good.jpg')]);
      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:03:15 14:30:45' }));

      const plan = await organizer.organize('/photos/source', '{year}/{month}/{filename}', DEST);

      expect(plan.moves).toHaveLength(1);
      expect(plan.moves[0]?.to).toBe(join(DEST, '2024/03/good.jpg'));
      expect(plan.noExif).toHaveLength(0);
    });
  });

  // ── PERF-07: hashing must stream, not buffer the whole image into RAM ──────
  describe('streamed hashing (PERF-07)', () => {
    it('hashes via createReadStream and does NOT readFile the whole image', async () => {
      mockReaddir.mockResolvedValue([makeDirent('big.cr2')]);
      mockExifReadFn.mockResolvedValue(makeExifData({ dateTimeOriginal: '2024:05:05 12:00:00' }));

      await organizer.organize('/photos/source', '{year}/{filename}', DEST);

      // PERF-07: hashing must go through the stream, never a whole-file read.
      expect(mockCreateReadStream).toHaveBeenCalledWith(join('/photos/source', 'big.cr2'));
      // The organizer must NOT readFile() the image for hashing — only EXIF
      // (which is mocked at the ExifReader boundary) may touch readFile.
      expect(mockReadFile).not.toHaveBeenCalled();
    });
  });
});
