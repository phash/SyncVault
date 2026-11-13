// ---------------------------------------------------------------------------
// ownWriteRootsInside — the folders a Sicherung writes INTO its own watched
// source (review 2026-11-12 #31, review of fix run 4)
// ---------------------------------------------------------------------------
// A write folder inside a watched source restarts the workflow after every
// run (a green-run loop). Two gaps: the legacy `pack` step's own `destDir`
// was not looked at, and a destination the first run has yet to create was
// dropped for the whole session.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ownWriteRootsInside } from './sync-engine-service.js';

describe('ownWriteRootsInside', () => {
  let tmp: string;
  let src: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sv-own-write-')));
    src = path.join(tmp, 'src');
    fs.mkdirSync(src);
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("finds a pack step's destDir inside the watched source", async () => {
    const out = path.join(src, 'archive');
    fs.mkdirSync(out);
    const found = await ownWriteRootsInside(
      [src],
      [{ type: 'pack', config: { destDir: out, format: 'zip' } }],
    );
    expect(found).toContain(out);
  });

  it('finds a destination that does not exist yet, through a link above it', async () => {
    // `alias` names the source under another path (a junction / subst drive).
    const alias = path.join(tmp, 'alias');
    fs.symlinkSync(src, alias, 'dir');
    const target = path.join(alias, 'sicherung', 'neu');
    const found = await ownWriteRootsInside(
      [src],
      [{ type: 'backup', config: { destDir: target } }],
    );
    expect(found).toContain(path.join(src, 'sicherung', 'neu'));
  });

  it('leaves out a destination outside every source', async () => {
    const found = await ownWriteRootsInside(
      [src],
      [{ type: 'backup', config: { destDir: path.join(tmp, 'elsewhere', 'x') } }],
    );
    expect(found).toEqual([]);
  });
});
