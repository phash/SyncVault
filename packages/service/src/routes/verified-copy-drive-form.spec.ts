// ---------------------------------------------------------------------------
// copyIntoAllowedFolder on a mapped network drive (review of fix run 4)
// ---------------------------------------------------------------------------
// On Windows `fs.promises.realpath` answers a file on a mapped drive
// (`net use M: \\nas\photos`) in UNC form, while the destination the route
// hands in comes from `resolveSafePath`, which keeps the drive form. The
// post-write check compared the two spellings and refused every photo copy
// to a NAS drive with PATH_MOVED. A real mapped drive exists only on
// Windows; this reproduces the essence: realpath answers the temp file in a
// foreign spelling. The check must go through the policy, not raw realpath.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const foreign = vi.hoisted(() => ({ on: false }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const promises = {
    ...actual.promises,
    realpath: async (p: Parameters<typeof actual.promises.realpath>[0]) =>
      foreign.on && String(p).endsWith('.part')
        ? `\\\\nas\\photos\\${path.basename(String(p))}`
        : actual.promises.realpath(p),
  };
  return { ...actual, default: { ...actual, promises }, promises };
});

const { copyIntoAllowedFolder } = await import('./verified-copy.js');

describe('copyIntoAllowedFolder — realpath spells the destination differently', () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sv-vcopy-drive-')));
    fs.mkdirSync(path.join(root, 'dest'));
    fs.writeFileSync(path.join(root, 'a.jpg'), 'photo');
    foreign.on = true;
  });
  afterEach(() => {
    foreign.on = false;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('still copies the file and leaves no temp file behind', async () => {
    const dest = path.join(root, 'dest', 'a.jpg');
    await expect(
      copyIntoAllowedFolder(path.join(root, 'a.jpg'), dest, {
        allowedRoots: [root],
        overwrite: false,
      }),
    ).resolves.toBe('copied');
    expect(fs.readFileSync(dest, 'utf8')).toBe('photo');
    expect(fs.readdirSync(path.join(root, 'dest'))).toEqual(['a.jpg']);
  });
});
