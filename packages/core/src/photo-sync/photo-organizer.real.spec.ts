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

    const plan = await organizer.organize(src, '{year}/{filename}', dest);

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

  // Review 2026-11-12 #11: a re-run over the same card used to plan a full
  // second set of byte-identical copies as IMG-1.jpg, IMG-2.jpg, ...
  it('a re-run over photos already organised plans no copies', async () => {
    fs.writeFileSync(path.join(src, 'a', 'IMG.jpg'), 'one');
    fs.writeFileSync(path.join(src, 'b', 'X.jpg'), 'two');
    const organizer = new PhotoOrganizer({ exifReader: DATED });

    const first = await organizer.organize(src, '{year}/{filename}', dest);
    for (const m of first.moves) {
      fs.mkdirSync(path.dirname(m.to), { recursive: true });
      fs.copyFileSync(m.from, m.to);
    }
    const second = await organizer.organize(src, '{year}/{filename}', dest);

    expect(first.moves).toHaveLength(2);
    expect(second.moves).toEqual([]);
    expect(second.duplicates).toEqual([
      { file: path.join(src, 'a', 'IMG.jpg'), existingFile: path.join(dest, '2024', 'IMG.jpg') },
      { file: path.join(src, 'b', 'X.jpg'), existingFile: path.join(dest, '2024', 'X.jpg') },
    ]);
    expect(fs.readdirSync(path.join(dest, '2024')).sort()).toEqual(['IMG.jpg', 'X.jpg']);
  });

  // A re-scan of an organised library on a NAS read every same-named
  // destination file in full, one at a time. A file of another size cannot
  // hold the same bytes: it is taken without being read.
  it('reads an existing destination file only when its size matches', async () => {
    fs.writeFileSync(path.join(src, 'a', 'IMG.jpg'), 'one');
    fs.mkdirSync(path.join(dest, '2024'));
    fs.writeFileSync(path.join(dest, '2024', 'IMG.jpg'), 'a different, longer photo');
    const organizer = new PhotoOrganizer({ exifReader: DATED });
    const hashed: string[] = [];
    const unsafe = organizer as unknown as { hashFile: (p: string) => Promise<string> };
    const real = unsafe.hashFile.bind(organizer);
    unsafe.hashFile = (p: string): Promise<string> => {
      hashed.push(p);
      return real(p);
    };

    const plan = await organizer.organize(src, '{year}/{filename}', dest);

    expect(plan.moves).toEqual([
      { from: path.join(src, 'a', 'IMG.jpg'), to: path.join(dest, '2024', 'IMG-1.jpg') },
    ]);
    expect(hashed).not.toContain(path.join(dest, '2024', 'IMG.jpg'));
  });

  it('recognises a copy left at a -N name by an earlier run', async () => {
    fs.writeFileSync(path.join(src, 'a', 'IMG.jpg'), 'one');
    fs.mkdirSync(path.join(dest, '2024'));
    fs.writeFileSync(path.join(dest, '2024', 'IMG.jpg'), 'other');
    fs.writeFileSync(path.join(dest, '2024', 'IMG-1.jpg'), 'one');
    const organizer = new PhotoOrganizer({ exifReader: DATED });

    const plan = await organizer.organize(src, '{year}/{filename}', dest);

    expect(plan.moves).toEqual([]);
    expect(plan.duplicates).toEqual([
      { file: path.join(src, 'a', 'IMG.jpg'), existingFile: path.join(dest, '2024', 'IMG-1.jpg') },
    ]);
  });

  it('treats an existing destination it cannot hash as taken, never as equal', async () => {
    fs.writeFileSync(path.join(src, 'a', 'IMG.jpg'), 'one');
    // A folder named like the photo: exists, cannot be hashed.
    fs.mkdirSync(path.join(dest, '2024', 'IMG.jpg'), { recursive: true });
    const organizer = new PhotoOrganizer({ exifReader: DATED });

    const plan = await organizer.organize(src, '{year}/{filename}', dest);

    expect(plan.duplicates).toEqual([]);
    expect(plan.moves.map((m) => m.to)).toEqual([path.join(dest, '2024', 'IMG-1.jpg')]);
  });

  // Review 2026-11-12 #108: one unreadable subfolder (`System Volume
  // Information` on a drive root) used to reject the whole scan.
  const canDenyRead = process.platform !== 'win32' && process.getuid?.() !== 0;

  it.runIf(canDenyRead)(
    'lists an unreadable subfolder as failed and still plans the photos beside it',
    async () => {
      fs.writeFileSync(path.join(src, 'a', 'IMG.jpg'), 'one');
      const locked = path.join(src, 'locked');
      fs.mkdirSync(locked);
      fs.writeFileSync(path.join(locked, 'hidden.jpg'), 'hidden');
      fs.chmodSync(locked, 0o000);
      try {
        const organizer = new PhotoOrganizer({ exifReader: DATED });

        const plan = await organizer.organize(src, '{year}/{filename}', dest);

        expect(plan.moves.map((m) => m.from)).toEqual([path.join(src, 'a', 'IMG.jpg')]);
        expect(plan.failed).toEqual([{ file: locked, error: 'EACCES' }]);
      } finally {
        fs.chmodSync(locked, 0o755);
      }
    },
  );

  it.runIf(canDenyRead)('still rejects when the source folder itself cannot be read', async () => {
    fs.chmodSync(src, 0o000);
    try {
      const organizer = new PhotoOrganizer({ exifReader: DATED });
      await expect(organizer.organize(src, '{year}/{filename}', dest)).rejects.toMatchObject({
        code: 'EACCES',
      });
    } finally {
      fs.chmodSync(src, 0o755);
    }
  });

  it('finds nested photos in name order and does not follow a linked folder', async () => {
    fs.mkdirSync(path.join(src, 'DCIM', '101'), { recursive: true });
    fs.mkdirSync(path.join(src, 'DCIM', '100'), { recursive: true });
    fs.writeFileSync(path.join(src, 'DCIM', '101', 'B.jpg'), 'b');
    fs.writeFileSync(path.join(src, 'DCIM', '100', 'A.jpg'), 'a');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'OUT.jpg'), 'out');
    fs.symlinkSync(outside, path.join(src, 'link'), 'junction');
    const organizer = new PhotoOrganizer({ exifReader: DATED });

    const plan = await organizer.organize(src, '{year}/{filename}', dest);

    expect(plan.moves.map((m) => m.from)).toEqual([
      path.join(src, 'DCIM', '100', 'A.jpg'),
      path.join(src, 'DCIM', '101', 'B.jpg'),
    ]);
    expect(plan.failed).toEqual([]);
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
