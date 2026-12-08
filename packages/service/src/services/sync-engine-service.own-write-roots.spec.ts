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

  // Review A2: the folders were realpath'ed without the policy's link walk —
  // a local folder that is a link onto \\server\share opened an SMB session
  // as the process identity (the computer account in service mode), outside
  // any credentialed connection. They now go through the path policy; a
  // refused or network result is left out.
  it('resolves through the path policy and leaves out refused and network results', async () => {
    const asked: string[] = [];
    const resolve = (p: string): string => {
      asked.push(p);
      if (p.endsWith('via-link')) throw new Error('Path resolves to a network share (UNC)');
      if (p.endsWith('unc-result')) return '\\\\nas\\share\\x';
      return p;
    };
    const found = await ownWriteRootsInside(
      [src],
      [
        { type: 'backup', config: { destDir: path.join(src, 'via-link') } },
        { type: 'copy', config: { destPath: path.join(src, 'unc-result') } },
        { type: 'destination', config: { path: path.join(src, 'plain') } },
      ],
      resolve,
    );
    expect(found).toEqual([path.join(src, 'plain')]);
    expect(asked).toContain(src);
    expect(asked).toContain(path.join(src, 'via-link'));
  });

  it('watches nothing below a source that resolves onto a share', async () => {
    const found = await ownWriteRootsInside(
      [src],
      [{ type: 'destination', config: { path: path.join(src, 'plain') } }],
      (p) => (p === src ? '\\\\nas\\share' : p),
    );
    expect(found).toEqual([]);
  });
});
