// ---------------------------------------------------------------------------
// SyncVault — path-guard tests (M3, L1)
// ---------------------------------------------------------------------------
// The attack these guard against happens BETWEEN two calls, so a test has to
// be able to act in that gap. `mkdirAndReverify` takes its `mkdir` as a
// dependency for exactly that reason: the spec substitutes a `mkdir` that
// plants the junction, which is a faithful reproduction of the race rather
// than a stand-in for it. Everything else — `resolveSafePath`, the real
// filesystem, real symlinks — is production code.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSafePath, PathNotAllowedError } from '../../models/file-path-policy.js';
import { assertPathUnchanged, mkdirAndReverify, PathChangedError } from './safe-fs.js';

const itPosix = process.platform !== 'win32' ? it : it.skip;

let tmp: string;
let allowed: string;
let outside: string;

beforeEach(async () => {
  // `realpath` because macOS maps /tmp through a symlink; the allowlist and
  // the paths under test have to agree about which one they mean.
  tmp = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'sv-safefs-')));
  allowed = path.join(tmp, 'allowed');
  outside = path.join(tmp, 'outside');
  await fsp.mkdir(allowed, { recursive: true });
  await fsp.mkdir(outside, { recursive: true });
});

afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
});

function resolver(): (p: string) => string {
  return (p) => resolveSafePath(p, { allowedRoots: [tmp] });
}

describe('mkdirAndReverify (M3)', () => {
  it('creates the directory and returns its canonical path', async () => {
    const dest = path.join(allowed, 'neu', 'tief');
    const result = await mkdirAndReverify(dest, {
      resolve: resolver(),
      mkdir: async (p) => {
        await fsp.mkdir(p, { recursive: true });
      },
    });
    expect(result).toBe(dest);
    expect(fs.statSync(dest).isDirectory()).toBe(true);
  });

  itPosix('refuses when the tail became a symlink to another allowed folder', async () => {
    // THE ATTACK. `resolveSafePath` canonicalises by realpath-ing the longest
    // EXISTING ancestor, so for a destination that does not exist yet the
    // final component is lexical — nothing has looked at it. Planting a
    // symlink there in the gap makes the recursive mkdir succeed ON the
    // symlink and every later write go through it. The target here is INSIDE
    // the allowlist on purpose: the policy is satisfied, so only the
    // before/after comparison can catch it.
    const dest = path.join(allowed, 'ziel');
    const elsewhere = path.join(allowed, 'ganz-woanders');
    await fsp.mkdir(elsewhere);

    await expect(
      mkdirAndReverify(dest, {
        resolve: resolver(),
        // The "mkdir" that resolves through a freshly-planted symlink.
        mkdir: async (p) => {
          await fsp.symlink(elsewhere, p);
        },
      }),
    ).rejects.toBeInstanceOf(PathChangedError);
  });

  itPosix('reports PATH_CHANGED_DURING_PREPARE with both resolutions', async () => {
    const dest = path.join(allowed, 'ziel');
    const elsewhere = path.join(allowed, 'woanders');
    await fsp.mkdir(elsewhere);
    await expect(
      mkdirAndReverify(dest, {
        resolve: resolver(),
        mkdir: async (p) => {
          await fsp.symlink(elsewhere, p);
        },
      }),
    ).rejects.toMatchObject({
      code: 'PATH_CHANGED_DURING_PREPARE',
      context: { before: dest, after: elsewhere },
    });
  });

  itPosix('refuses when the tail became a symlink OUT of the allowlist', async () => {
    // The other half: the junction points somewhere the policy would reject,
    // so the second `resolve` throws before the comparison is even reached.
    // Either refusal is correct; what must never happen is a write.
    const dest = path.join(allowed, 'ziel');
    await expect(
      mkdirAndReverify(dest, {
        resolve: (p) => resolveSafePath(p, { allowedRoots: [allowed] }),
        mkdir: async (p) => {
          await fsp.symlink(outside, p);
        },
      }),
    ).rejects.toBeInstanceOf(PathNotAllowedError);
  });
});

describe('assertPathUnchanged (L1)', () => {
  it('passes for a path that still resolves to itself', () => {
    const dir = path.join(allowed, 'stabil');
    fs.mkdirSync(dir);
    expect(() => assertPathUnchanged(dir, resolver())).not.toThrow();
  });

  itPosix('refuses when a PARENT component was swapped for a symlink', () => {
    // The retention delete path: `probeOnDisk` stat-ed `<parent>/backup-1`,
    // the whole plan was then walked, and `<parent>` became a junction before
    // the `rm`. Reproduced by swapping the parent for real.
    const parent = path.join(allowed, 'eltern');
    const decoy = path.join(allowed, 'attrappe');
    fs.mkdirSync(parent);
    fs.mkdirSync(decoy);
    const target = path.join(parent, 'sicherung-1');
    fs.mkdirSync(target);
    fs.mkdirSync(path.join(decoy, 'sicherung-1'));

    // Captured while the path was honest — this is the value the loop holds.
    const canonical = resolveSafePath(target, { allowedRoots: [tmp] });
    expect(canonical).toBe(target);

    fs.rmSync(target, { recursive: true });
    fs.rmSync(parent, { recursive: true });
    fs.symlinkSync(decoy, parent);

    expect(() => assertPathUnchanged(canonical, resolver())).toThrow(PathChangedError);
  });
});
