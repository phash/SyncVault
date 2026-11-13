// ---------------------------------------------------------------------------
// SyncVault — ExifReader against real files (review 2026-11-12 #109)
// ---------------------------------------------------------------------------
// The reader reads only the head of a photo. These tests use a minimal JPEG
// with a real EXIF DateTimeOriginal and the real `exifreader` parser, so a
// window that is too small (or a read past the end of a short file) shows.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExifReader } from './exif-reader.js';
import { PhotoSyncError } from '../models/errors.js';

/** SOI + APP1(Exif: IFD0 → ExifIFD → DateTimeOriginal) — no image data. */
function exifJpegHead(date: string): Buffer {
  const tiff = Buffer.alloc(64);
  tiff.write('II', 0, 'ascii');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8); // IFD0: one entry
  tiff.writeUInt16LE(0x8769, 10); // ExifIFDPointer
  tiff.writeUInt16LE(4, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt32LE(26, 18);
  tiff.writeUInt32LE(0, 22);
  tiff.writeUInt16LE(1, 26); // ExifIFD: one entry
  tiff.writeUInt16LE(0x9003, 28); // DateTimeOriginal, ASCII, 20 bytes
  tiff.writeUInt16LE(2, 30);
  tiff.writeUInt32LE(20, 32);
  tiff.writeUInt32LE(44, 36);
  tiff.writeUInt32LE(0, 40);
  tiff.write(`${date}\0`, 44, 'ascii');
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff]);
  const marker = Buffer.alloc(4);
  marker.writeUInt16BE(0xffe1, 0);
  marker.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), marker, payload]);
}

describe('ExifReader (real files, #109)', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-exif-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads the date of a photo followed by 10 MB of image data', async () => {
    const file = path.join(tmp, 'IMG.jpg');
    fs.writeFileSync(
      file,
      Buffer.concat([exifJpegHead('2024:03:15 14:30:45'), Buffer.alloc(10 * 1024 * 1024)]),
    );

    const exif = await new ExifReader().readExif(file);

    expect(exif.dateTimeOriginal).toBe('2024:03:15 14:30:45');
  });

  it('reads the date of a photo smaller than the read window', async () => {
    const file = path.join(tmp, 'small.jpg');
    fs.writeFileSync(
      file,
      Buffer.concat([exifJpegHead('2021:12:24 18:00:00'), Buffer.from([0xff, 0xd9])]),
    );

    const exif = await new ExifReader().readExif(file);

    expect(exif.dateTimeOriginal).toBe('2021:12:24 18:00:00');
  });

  it('returns no date for an empty file', async () => {
    const file = path.join(tmp, 'empty.jpg');
    fs.writeFileSync(file, '');

    const exif = await new ExifReader().readExif(file);

    expect(exif.dateTimeOriginal).toBeUndefined();
  });

  it('throws PhotoSyncError for a missing file', async () => {
    await expect(new ExifReader().readExif(path.join(tmp, 'nope.jpg'))).rejects.toBeInstanceOf(
      PhotoSyncError,
    );
  });
});
