// ---------------------------------------------------------------------------
// copyIntoAllowedFolder — review 2026-11-12 #1 (defence in depth)
// ---------------------------------------------------------------------------
// The photo execute route validates the destination, then writes it by path.
// A parent folder swapped for a link in between carried the write out of the
// allowlist. The copy now lands in an exclusive temp file first, and only a
// temp file that still resolves inside the allowlist becomes the result.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { copyIntoAllowedFolder } from './verified-copy.js';

describe('copyIntoAllowedFolder', () => {
  let root: string;
  let allowed: string;
  let outside: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sv-vcopy-')));
    allowed = path.join(root, 'allowed');
    outside = path.join(root, 'outside');
    fs.mkdirSync(path.join(allowed, 'dest'), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(allowed, 'a.jpg'), 'photo');
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const opts = (over: Partial<Parameters<typeof copyIntoAllowedFolder>[2]> = {}) => ({
    allowedRoots: [allowed],
    overwrite: false,
    ...over,
  });

  it('copies the file and leaves no temp file behind', async () => {
    const dest = path.join(allowed, 'dest', 'a.jpg');
    expect(await copyIntoAllowedFolder(path.join(allowed, 'a.jpg'), dest, opts())).toBe('copied');
    expect(fs.readFileSync(dest, 'utf8')).toBe('photo');
    expect(fs.readdirSync(path.join(allowed, 'dest'))).toEqual(['a.jpg']);
  });

  it('skips an existing destination without overwrite, and replaces it with', async () => {
    const dest = path.join(allowed, 'dest', 'a.jpg');
    fs.writeFileSync(dest, 'mine');
    expect(await copyIntoAllowedFolder(path.join(allowed, 'a.jpg'), dest, opts())).toBe('exists');
    expect(fs.readFileSync(dest, 'utf8')).toBe('mine');
    expect(
      await copyIntoAllowedFolder(path.join(allowed, 'a.jpg'), dest, opts({ overwrite: true })),
    ).toBe('copied');
    expect(fs.readFileSync(dest, 'utf8')).toBe('photo');
    expect(fs.readdirSync(path.join(allowed, 'dest'))).toEqual(['a.jpg']);
  });

  it('writes nothing outside when the parent is swapped for a link before the write', async () => {
    const parent = path.join(allowed, 'dest');
    const dest = path.join(parent, 'a.jpg');
    const swap = (): void => {
      fs.renameSync(parent, `${parent}.old`);
      fs.symlinkSync(outside, parent, 'dir');
    };
    await expect(
      copyIntoAllowedFolder(path.join(allowed, 'a.jpg'), dest, opts({ beforeWrite: swap })),
    ).rejects.toMatchObject({ code: 'PATH_MOVED' });
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  // Fix run 5 (HIGH): the temp file swapped for a link after the write. The
  // cleanup used to unlink `realpath(temp)` — the link's TARGET — and the
  // placement moved whatever the link pointed at.
  const swapTempForLink = (target: string) => (temp: string) => {
    fs.unlinkSync(temp);
    fs.symlinkSync(target, temp);
  };

  it('never deletes the target when the temp file is swapped for a link to an outside file', async () => {
    const victim = path.join(outside, 'victim.txt');
    fs.writeFileSync(victim, 'keep me');
    const dest = path.join(allowed, 'dest', 'a.jpg');
    await expect(
      copyIntoAllowedFolder(
        path.join(allowed, 'a.jpg'),
        dest,
        opts({ beforeVerify: swapTempForLink(victim) }),
      ),
    ).rejects.toMatchObject({ code: 'PATH_MOVED' });
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep me');
    expect(fs.existsSync(dest)).toBe(false);
    // The planted link itself is gone — nothing of ours is left behind.
    expect(fs.readdirSync(path.join(allowed, 'dest'))).toEqual([]);
  });

  it('never moves or deletes a neighbour the swapped temp link points at', async () => {
    const neighbour = path.join(allowed, 'dest', 'other.txt');
    fs.writeFileSync(neighbour, 'neighbour');
    const dest = path.join(allowed, 'dest', 'a.jpg');
    for (const overwrite of [false, true]) {
      await expect(
        copyIntoAllowedFolder(
          path.join(allowed, 'a.jpg'),
          dest,
          opts({ overwrite, beforeVerify: swapTempForLink(neighbour) }),
        ),
      ).rejects.toMatchObject({ code: 'PATH_MOVED' });
      expect(fs.readFileSync(neighbour, 'utf8')).toBe('neighbour');
      expect(fs.existsSync(dest)).toBe(false);
      expect(fs.readdirSync(path.join(allowed, 'dest'))).toEqual(['other.txt']);
    }
  });

  it('refuses a temp file replaced by a different regular file', async () => {
    const dest = path.join(allowed, 'dest', 'a.jpg');
    const replace = (temp: string): void => {
      fs.unlinkSync(temp);
      fs.writeFileSync(temp, 'planted');
    };
    await expect(
      copyIntoAllowedFolder(path.join(allowed, 'a.jpg'), dest, opts({ beforeVerify: replace })),
    ).rejects.toMatchObject({ code: 'PATH_MOVED' });
    expect(fs.existsSync(dest)).toBe(false);
  });

  it('refuses a source that is a link', async () => {
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(allowed, 'link.jpg'));
    await expect(
      copyIntoAllowedFolder(
        path.join(allowed, 'link.jpg'),
        path.join(allowed, 'dest', 'x'),
        opts(),
      ),
    ).rejects.toThrow();
    expect(fs.existsSync(path.join(allowed, 'dest', 'x'))).toBe(false);
  });

  it('copies a source that has a second hard link (rsync --link-dest snapshots)', async () => {
    fs.linkSync(path.join(allowed, 'a.jpg'), path.join(allowed, 'a-second-name.jpg'));
    const dest = path.join(allowed, 'dest', 'a.jpg');
    expect(await copyIntoAllowedFolder(path.join(allowed, 'a.jpg'), dest, opts())).toBe('copied');
    expect(fs.readFileSync(dest, 'utf8')).toBe('photo');
  });

  it('keeps the source modification time, as CopyFileW did', async () => {
    const src = path.join(allowed, 'a.jpg');
    const taken = new Date('2019-06-01T12:00:00Z');
    fs.utimesSync(src, taken, taken);
    const dest = path.join(allowed, 'dest', 'a.jpg');
    expect(await copyIntoAllowedFolder(src, dest, opts())).toBe('copied');
    expect(fs.statSync(dest).mtime.getTime()).toBe(taken.getTime());
  });
});
