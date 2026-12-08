// ---------------------------------------------------------------------------
// SyncVault — ExifReader Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ExifReader } from './exif-reader.js';
import type { ExifData } from './exif-reader.js';
import { PhotoSyncError } from '../models/errors.js';

// ── Mock fs/promises ────────────────────────────────────────────────────────
// Review 2026-11-12 #109: the reader opens the file and reads only its head.
// `fakeFile` serves `content` and pretends the file is `size` bytes long
// (zero-filled past the content), recording every byte count asked for.

const mockOpen = vi.fn();
let requestedBytes: number[] = [];
let closed = 0;

function fakeFile(content: Buffer, size = content.length): void {
  mockOpen.mockResolvedValue({
    stat: () => Promise.resolve({ size }),
    read: (buf: Buffer, offset: number, length: number, position: number) => {
      requestedBytes.push(length);
      const end = Math.min(size, position + length);
      const n = Math.max(0, end - position);
      buf.fill(0, offset, offset + n);
      if (position < content.length) {
        content.copy(buf, offset, position, Math.min(content.length, end));
      }
      return Promise.resolve({ bytesRead: n, buffer: buf });
    },
    close: () => {
      closed++;
      return Promise.resolve();
    },
  });
}

vi.mock('node:fs/promises', () => ({
  open: (...args: unknown[]) => mockOpen(...args),
}));

// ── Mock ExifReader npm package ─────────────────────────────────────────────

const mockExifReaderLoad = vi.fn();

vi.mock('exifreader', () => ({
  default: {
    load: (...args: unknown[]) => mockExifReaderLoad(...args),
  },
}));

// ── Tests ───────────────────────────────────────────────────────────────────

describe('ExifReader', () => {
  let reader: ExifReader;

  beforeEach(() => {
    vi.resetAllMocks();
    requestedBytes = [];
    closed = 0;
    reader = new ExifReader();
  });

  describe('readExif', () => {
    it('should extract DateTimeOriginal, Make, and Model from EXIF data', async () => {
      fakeFile(Buffer.from('fake-jpeg-data'));
      mockExifReaderLoad.mockReturnValue({
        DateTimeOriginal: { description: '2024:03:15 14:30:45' },
        Make: { description: 'Canon' },
        Model: { description: 'EOS R5' },
      });

      const result = await reader.readExif('/photos/IMG_001.jpg');

      expect(result).toEqual<ExifData>({
        dateTimeOriginal: '2024:03:15 14:30:45',
        make: 'Canon',
        model: 'EOS R5',
        gpsLatitude: undefined,
        gpsLongitude: undefined,
      });
    });

    it('should extract GPS coordinates when present', async () => {
      fakeFile(Buffer.from('fake-jpeg-data'));
      mockExifReaderLoad.mockReturnValue({
        DateTimeOriginal: { description: '2024:06:20 10:00:00' },
        Make: { description: 'Apple' },
        Model: { description: 'iPhone 15 Pro' },
        GPSLatitude: { description: '37.7749' },
        GPSLongitude: { description: '-122.4194' },
      });

      const result = await reader.readExif('/photos/IMG_002.heic');

      expect(result).toEqual<ExifData>({
        dateTimeOriginal: '2024:06:20 10:00:00',
        make: 'Apple',
        model: 'iPhone 15 Pro',
        gpsLatitude: '37.7749',
        gpsLongitude: '-122.4194',
      });
    });

    // exifreader 4.57 types GPS descriptions as the decimal NUMBER they
    // always were at runtime; ExifData keeps its string contract.
    it('turns numeric GPS descriptions into strings', async () => {
      fakeFile(Buffer.from('fake-jpeg-data'));
      mockExifReaderLoad.mockReturnValue({
        GPSLatitude: { description: 37.7749 },
        GPSLongitude: { description: -122.4194 },
      });

      const result = await reader.readExif('/photos/IMG_003.jpg');

      expect(result.gpsLatitude).toBe('37.7749');
      expect(result.gpsLongitude).toBe('-122.4194');
    });

    it('should return null fields for missing EXIF tags', async () => {
      fakeFile(Buffer.from('fake-png-data'));
      mockExifReaderLoad.mockReturnValue({});

      const result = await reader.readExif('/photos/screenshot.png');

      expect(result).toEqual<ExifData>({
        dateTimeOriginal: undefined,
        make: undefined,
        model: undefined,
        gpsLatitude: undefined,
        gpsLongitude: undefined,
      });
    });

    it('should handle partial EXIF data (only date present)', async () => {
      fakeFile(Buffer.from('fake-data'));
      mockExifReaderLoad.mockReturnValue({
        DateTimeOriginal: { description: '2023:12:25 08:00:00' },
      });

      const result = await reader.readExif('/photos/old-photo.jpg');

      expect(result.dateTimeOriginal).toBe('2023:12:25 08:00:00');
      expect(result.make).toBeUndefined();
      expect(result.model).toBeUndefined();
    });

    it('should throw PhotoSyncError when file cannot be read', async () => {
      mockOpen.mockRejectedValue(new Error('ENOENT: file not found'));

      await expect(reader.readExif('/photos/missing.jpg')).rejects.toThrow(PhotoSyncError);
      await expect(reader.readExif('/photos/missing.jpg')).rejects.toThrow(/read/i);
    });

    it('should return empty ExifData when EXIF parsing fails', async () => {
      fakeFile(Buffer.from('corrupted-data'));
      mockExifReaderLoad.mockImplementation(() => {
        throw new Error('Invalid EXIF data');
      });

      const result = await reader.readExif('/photos/corrupted.jpg');

      expect(result).toEqual<ExifData>({
        dateTimeOriginal: undefined,
        make: undefined,
        model: undefined,
        gpsLatitude: undefined,
        gpsLongitude: undefined,
      });
    });

    it('should pass the file content to ExifReader.load', async () => {
      const fakeBuffer = Buffer.from('test-buffer-content');
      fakeFile(fakeBuffer);
      mockExifReaderLoad.mockReturnValue({});

      await reader.readExif('/photos/test.jpg');

      expect(mockExifReaderLoad).toHaveBeenCalledWith(fakeBuffer);
      expect(closed).toBe(1);
    });

    it('reads only the head of a large file, never the whole of it (#109)', async () => {
      fakeFile(Buffer.from('raw-header'), 50 * 1024 * 1024);
      mockExifReaderLoad.mockReturnValue({
        DateTimeOriginal: { description: '2024:03:15 14:30:45' },
      });

      const result = await reader.readExif('/photos/big.nef');

      expect(result.dateTimeOriginal).toBe('2024:03:15 14:30:45');
      expect(requestedBytes.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(256 * 1024);
      expect(closed).toBe(1);
    });

    it('looks further (at most 4 MiB) when the head holds no date (#109)', async () => {
      fakeFile(Buffer.from('heic-header'), 50 * 1024 * 1024);
      mockExifReaderLoad
        .mockImplementationOnce(() => {
          throw new Error('offset out of range');
        })
        .mockReturnValueOnce({ DateTimeOriginal: { description: '2023:01:02 03:04:05' } });

      const result = await reader.readExif('/photos/late.heic');

      expect(result.dateTimeOriginal).toBe('2023:01:02 03:04:05');
      const loaded = mockExifReaderLoad.mock.calls.map((c) => (c[0] as Buffer).length);
      expect(loaded).toEqual([256 * 1024, 4 * 1024 * 1024]);
      expect(requestedBytes.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(
        256 * 1024 + 4 * 1024 * 1024,
      );
    });

    it('does not look further in a file the head already covers', async () => {
      fakeFile(Buffer.from('small-png'));
      mockExifReaderLoad.mockReturnValue({});

      await reader.readExif('/photos/small.png');

      expect(mockExifReaderLoad).toHaveBeenCalledTimes(1);
    });
  });

  describe('hasExifDate', () => {
    it('should return true when DateTimeOriginal is present', async () => {
      fakeFile(Buffer.from('fake-data'));
      mockExifReaderLoad.mockReturnValue({
        DateTimeOriginal: { description: '2024:01:01 00:00:00' },
      });

      const result = await reader.hasExifDate('/photos/dated.jpg');
      expect(result).toBe(true);
    });

    it('should return false when DateTimeOriginal is missing', async () => {
      fakeFile(Buffer.from('fake-data'));
      mockExifReaderLoad.mockReturnValue({});

      const result = await reader.hasExifDate('/photos/undated.png');
      expect(result).toBe(false);
    });
  });

  describe('error type', () => {
    it('PhotoSyncError should have correct properties', () => {
      const error = new PhotoSyncError('readExif', 'test reason');
      expect(error.name).toBe('PhotoSyncError');
      expect(error.code).toBe('PHOTO_SYNC_ERROR');
      expect(error.context).toEqual({ operation: 'readExif' });
    });
  });
});
