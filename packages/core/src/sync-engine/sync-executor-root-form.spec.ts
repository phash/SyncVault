// ---------------------------------------------------------------------------
// SyncVault — empty-folder cleanup must compare paths in ONE form
// ---------------------------------------------------------------------------
// The folders a mirror empties come from `assertWritable`, i.e. from the path
// policy. On a mapped network drive (`net use M: \\nas\backup`) the policy
// keeps the drive form `M:\vaultBackup\alt`, while `fs.promises.realpath`
// answers `\\nas\backup\vaultBackup`. With the cleanup root taken from
// `fs.realpath`, no emptied folder was "inside" the root and empty folder
// skeletons piled up in every mirror on a network drive.
//
// A real mapped drive exists only on Windows. This spec reproduces the
// essence on any host: `fs.promises.realpath` answers the destination root in
// a different spelling than the policy does.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { SyncPlan } from '../models/types.js';

/** The dest root whose realpath answers in a foreign spelling. */
const foreign = vi.hoisted(() => ({ root: '' }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    realpath: async (p: Parameters<typeof actual.realpath>[0]) =>
      foreign.root !== '' && resolve(String(p)) === foreign.root
        ? '\\\\nas\\backup\\vaultBackup'
        : actual.realpath(p),
  };
});

const { SyncExecutor } = await import('./sync-executor.js');

describe('SyncExecutor — empty-folder cleanup on a destination realpath spells differently', () => {
  let tempDir: string;
  let sourceDir: string;
  let destDir: string;

  beforeEach(async () => {
    tempDir = await fsp.realpath(await fsp.mkdtemp(join(tmpdir(), 'syncvault-root-form-')));
    sourceDir = join(tempDir, 'source');
    destDir = join(tempDir, 'dest');
    await fsp.mkdir(sourceDir, { recursive: true });
    await fsp.mkdir(join(destDir, 'alt'), { recursive: true });
    await fsp.writeFile(join(destDir, 'alt', 'old.txt'), 'old');
    foreign.root = resolve(destDir);
  });

  afterEach(async () => {
    foreign.root = '';
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('still removes the folder a mirror emptied', async () => {
    const plan: SyncPlan = {
      toCopy: [],
      toDelete: [
        {
          type: 'delete',
          destPath: 'alt/old.txt',
          fileInfo: { relativePath: 'alt/old.txt', size: 3, mtime: 0 },
        },
      ],
      toSkip: [],
      conflicts: [],
    };

    const result = await new SyncExecutor().execute(plan, sourceDir, destDir, 'run-root-form');

    expect(result.filesDeleted).toBe(1);
    await expect(fsp.access(join(destDir, 'alt', 'old.txt'))).rejects.toThrow();
    // The emptied folder is gone, the destination root itself stays.
    await expect(fsp.access(join(destDir, 'alt'))).rejects.toThrow();
    await expect(fsp.access(destDir)).resolves.toBeUndefined();
  });
});
