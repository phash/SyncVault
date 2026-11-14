// ---------------------------------------------------------------------------
// SyncVault — the cross-volume move into the undo trash (review 2026-11-12 #70)
// ---------------------------------------------------------------------------
// A mirror onto a NAS or USB drive with the trash on C: moves every
// overwritten or deleted file by copy + unlink. The copy was closed without a
// flush, and the original on the NAS was unlinked at once: a power cut before
// C:'s lazy writer ran left an empty trash file — the previous version gone
// although its undo row promised a restore.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, writeFile, readFile, open, stat, utimes, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { copyFileNoFollow, moveFileAcrossVolumes, type MoveFileOps } from './undo-move.js';

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** The prototype every `FileHandle` of `node:fs/promises` shares. */
async function fileHandlePrototype(path: string): Promise<{ datasync: () => Promise<void> }> {
  const h = await open(path, 'r');
  const proto: unknown = Object.getPrototypeOf(h);
  await h.close();
  if (typeof proto !== 'object' || proto === null || !('datasync' in proto)) {
    throw new Error('no FileHandle prototype');
  }
  // Checked just above: the prototype carries `datasync`.
  return proto as { datasync: () => Promise<void> };
}

describe('moving a file into the undo trash across volumes (#70)', () => {
  let root: string;
  let from: string;
  let to: string;
  const order: string[] = [];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'syncvault-undo-move-'));
    from = join(root, 'orig.txt');
    to = join(root, 'trash.txt');
    await writeFile(from, 'previous version');
    order.length = 0;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  function exdevOps(): MoveFileOps {
    return {
      rename: () => Promise.reject(Object.assign(new Error('EXDEV'), { code: 'EXDEV' })),
      copyNoFollow: (a, b) => copyFileNoFollow(a, b),
      unlink: async (p) => {
        order.push('unlink');
        await rm(p);
      },
    };
  }

  it('flushes the trash copy before the original is unlinked', async () => {
    const proto = await fileHandlePrototype(from);
    const realSync = proto.datasync;
    vi.spyOn(proto, 'datasync').mockImplementation(function (this: unknown) {
      order.push('datasync');
      return realSync.call(this);
    });

    await moveFileAcrossVolumes(from, to, exdevOps());

    expect(await readFile(to, 'utf-8')).toBe('previous version');
    expect(await exists(from)).toBe(false);
    expect(order).toEqual(['datasync', 'unlink']);
  });

  it('a failed flush leaves the original in place and removes the trash copy', async () => {
    const proto = await fileHandlePrototype(from);
    vi.spyOn(proto, 'datasync').mockRejectedValue(
      Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }),
    );

    await expect(moveFileAcrossVolumes(from, to, exdevOps())).rejects.toThrow(/EIO/);

    expect(order).not.toContain('unlink');
    expect(await readFile(from, 'utf-8')).toBe('previous version');
    expect(await exists(to)).toBe(false);
  });

  it('the trash copy keeps the original modification time', async () => {
    const old = new Date('2020-01-02T03:04:05Z');
    await utimes(from, old, old);
    await moveFileAcrossVolumes(from, to, exdevOps());
    expect((await stat(to)).mtimeMs).toBe(old.getTime());
  });
});
