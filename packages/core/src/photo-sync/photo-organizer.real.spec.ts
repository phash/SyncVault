// ---------------------------------------------------------------------------
// SyncVault — PhotoOrganizer against a real tmp tree (CORE-23)
// ---------------------------------------------------------------------------
// The main spec mocks fs + crypto wholesale, which is exactly why these three
// gaps survived: a destination name colliding only by case, a destination
// that already exists on disk, and one unreadable photo rejecting the whole
// plan. Real files here; only EXIF is injected.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PhotoOrganizer, type PhotoExifSource } from './photo-organizer.js';

const DATED: PhotoExifSource = {
  readExif: () =>
    Promise.resolve({
      dateTimeOriginal: '2024:03:15 10:00:00',
      make: undefined,
      model: undefined,
      gpsLatitude: undefined,
      gpsLongitude: undefined,
    }),
};

describe('PhotoOrganizer (real filesystem, CORE-23)', () => {
  let tmp: string;
  let src: string;
  let dest: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-photo-'));
    src = path.join(tmp, 'src');
    dest = path.join(tmp, 'dest');
    fs.mkdirSync(path.join(src, 'a'), { recursive: true });
    fs.mkdirSync(path.join(src, 'b'), { recursive: true });
    fs.mkdirSync(dest);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('on Windows, disambiguates destinations that differ only by case', async () => {
    fs.writeFileSync(path.join(src, 'a', 'IMG.jpg'), 'one');
    fs.writeFileSync(path.join(src, 'b', 'img.JPG'), 'two');
    const organizer = new PhotoOrganizer({ exifReader: DATED, platform: 'win32' });

    const plan = await organizer.organize(src, '{year}/{filename}');

    const keys = plan.moves.map((m) => m.to.toLowerCase());
    expect(new Set(keys).size).toBe(2);
  });

  it('never plans a move onto a file that already exists in the destination', async () => {
    fs.writeFileSync(path.join(src, 'a', 'IMG.jpg'), 'new photo');
    fs.mkdirSync(path.join(dest, '2024'));
    fs.writeFileSync(path.join(dest, '2024', 'IMG.jpg'), 'already organised last year');
    const organizer = new PhotoOrganizer({ exifReader: DATED });

    const plan = await organizer.organize(src, '{year}/{filename}', dest);

    expect(plan.moves).toHaveLength(1);
    expect(plan.moves[0]?.to).not.toBe(path.join(dest, '2024', 'IMG.jpg'));
    expect(plan.moves[0]?.to).toBe(path.join(dest, '2024', 'IMG-1.jpg'));
  });

  it('reports an unreadable photo as a per-file failure and still plans the rest', async () => {
    fs.writeFileSync(path.join(src, 'a', 'good.jpg'), 'good');
    fs.writeFileSync(path.join(src, 'b', 'bad.jpg'), 'bad');
    const flaky: PhotoExifSource = {
      readExif: (p) =>
        p.endsWith('bad.jpg')
          ? Promise.reject(Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' }))
          : DATED.readExif(p),
    };
    const organizer = new PhotoOrganizer({ exifReader: flaky });

    const plan = await organizer.organize(src, '{year}/{filename}', dest);

    expect(plan.moves.map((m) => path.basename(m.from))).toEqual(['good.jpg']);
    expect(plan.failed).toEqual([
      { file: path.join(src, 'b', 'bad.jpg'), error: expect.stringContaining('EBUSY') },
    ]);
  });
});
