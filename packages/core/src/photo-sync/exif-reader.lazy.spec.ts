// ---------------------------------------------------------------------------
// SyncVault — ExifReader lazy library load (review 2026-11-12 #90)
// ---------------------------------------------------------------------------
//
// The exifreader bundle (133 KB minified) used to load with the core barrel
// at every service/app start, although only a Photo-Sync plan parses EXIF.
// It is now imported on the first read.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const lib = vi.hoisted(() => ({ loaded: vi.fn(), load: vi.fn() }));

vi.mock('exifreader', () => {
  lib.loaded();
  return { default: { load: (...args: unknown[]) => lib.load(...args) } };
});

let dir = '';
let photo = '';

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sv-exif-lazy-'));
  photo = join(dir, 'a.jpg');
  await writeFile(photo, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('ExifReader loads exifreader lazily (#90)', () => {
  it('importing the core barrel does not load exifreader; the first read loads it once', async () => {
    const core = await import('../index.js');
    expect(lib.loaded).not.toHaveBeenCalled();

    lib.load.mockReturnValue({ DateTimeOriginal: { description: '2024:03:15 14:30:45' } });
    const reader = new core.ExifReader();
    await expect(reader.readExif(photo)).resolves.toMatchObject({
      dateTimeOriginal: '2024:03:15 14:30:45',
    });
    await reader.readExif(photo);
    expect(lib.loaded).toHaveBeenCalledTimes(1);
  });

  it('a failed library load rejects with PhotoSyncError, never "no EXIF"', async () => {
    vi.resetModules();
    vi.doMock('exifreader', () => {
      throw new Error('module broken');
    });
    const { ExifReader } = await import('./exif-reader.js');
    const { PhotoSyncError } = await import('../models/errors.js');
    const reader = new ExifReader();
    await expect(reader.readExif(photo)).rejects.toBeInstanceOf(PhotoSyncError);

    // A later read retries the import instead of caching the failure.
    vi.doMock('exifreader', () => ({ default: { load: () => ({}) } }));
    await expect(reader.readExif(photo)).resolves.toMatchObject({ dateTimeOriginal: undefined });
    vi.doUnmock('exifreader');
  });
});
