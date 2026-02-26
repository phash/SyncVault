// ---------------------------------------------------------------------------
// SyncVault — ExifReader Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ExifReader } from './exif-reader.js';
import type { ExifData } from './exif-reader.js';
import { PhotoSyncError } from '../models/errors.js';

// ── Mock fs/promises ────────────────────────────────────────────────────────

const mockReadFile = vi.fn();

vi.mock('node:fs/promises', () => ({
  readFile: (...args: unknown[]) => mockReadFile(...args),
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
    reader = new ExifReader();
  });

  describe('readExif', () => {
    it('should extract DateTimeOriginal, Make, and Model from EXIF data', async () => {
      mockReadFile.mockResolvedValue(Buffer.from('fake-jpeg-data'));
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
      mockReadFile.mockResolvedValue(Buffer.from('fake-jpeg-data'));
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

    it('should return null fields for missing EXIF tags', async () => {
      mockReadFile.mockResolvedValue(Buffer.from('fake-png-data'));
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
      mockReadFile.mockResolvedValue(Buffer.from('fake-data'));
      mockExifReaderLoad.mockReturnValue({
        DateTimeOriginal: { description: '2023:12:25 08:00:00' },
      });

      const result = await reader.readExif('/photos/old-photo.jpg');

      expect(result.dateTimeOriginal).toBe('2023:12:25 08:00:00');
      expect(result.make).toBeUndefined();
      expect(result.model).toBeUndefined();
    });

    it('should throw PhotoSyncError when file cannot be read', async () => {
      mockReadFile.mockRejectedValue(new Error('ENOENT: file not found'));

      await expect(reader.readExif('/photos/missing.jpg')).rejects.toThrow(
        PhotoSyncError,
      );
      await expect(reader.readExif('/photos/missing.jpg')).rejects.toThrow(
        /read/i,
      );
    });

    it('should return empty ExifData when EXIF parsing fails', async () => {
      mockReadFile.mockResolvedValue(Buffer.from('corrupted-data'));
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

    it('should pass the file buffer to ExifReader.load', async () => {
      const fakeBuffer = Buffer.from('test-buffer-content');
      mockReadFile.mockResolvedValue(fakeBuffer);
      mockExifReaderLoad.mockReturnValue({});

      await reader.readExif('/photos/test.jpg');

      expect(mockExifReaderLoad).toHaveBeenCalledWith(fakeBuffer);
    });
  });

  describe('hasExifDate', () => {
    it('should return true when DateTimeOriginal is present', async () => {
      mockReadFile.mockResolvedValue(Buffer.from('fake-data'));
      mockExifReaderLoad.mockReturnValue({
        DateTimeOriginal: { description: '2024:01:01 00:00:00' },
      });

      const result = await reader.hasExifDate('/photos/dated.jpg');
      expect(result).toBe(true);
    });

    it('should return false when DateTimeOriginal is missing', async () => {
      mockReadFile.mockResolvedValue(Buffer.from('fake-data'));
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
