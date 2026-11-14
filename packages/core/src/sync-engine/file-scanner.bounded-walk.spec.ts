// ---------------------------------------------------------------------------
// SyncVault — a huge flat folder does not queue one task per entry (review 2026-11-12 #24)
// ---------------------------------------------------------------------------
// walkDirectory used to start one processFile per readdir entry in a single
// synchronous loop: for a folder of 150 000 files that is 150 000 pending
// frames, all but 32 parked on the semaphore, whose `shift()` then memmoved
// the whole queue on every release. The walk now hands the entries to a small
// pool of workers, and the semaphore queue is O(1) per hand-off.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import type { Dirent, Stats } from 'node:fs';
import { join } from 'node:path';
import { FileScanner } from './file-scanner.js';

const ROOT = join('/', 'scan-root');

interface Probe {
  inspected: number;
  statsDone: number;
  maxInFlight: number;
}

function fakeDirent(name: string, kind: 'file' | 'dir', probe: Probe): Dirent {
  const entry = {
    name,
    isDirectory: (): boolean => {
      return kind === 'dir';
    },
    isFile: (): boolean => {
      if (kind === 'file') {
        probe.inspected++;
        probe.maxInFlight = Math.max(probe.maxInFlight, probe.inspected - probe.statsDone);
      }
      return kind === 'file';
    },
  };
  // A test double for the two Dirent methods the scanner reads.
  return entry as unknown as Dirent;
}

function fileStats(): Stats {
  // Only the fields the scanner reads.
  return { isDirectory: () => false, isFile: () => true, size: 1, mtimeMs: 1 } as unknown as Stats;
}

function dirStats(): Stats {
  return { isDirectory: () => true, isFile: () => false } as unknown as Stats;
}

function flatTreeFs(
  layout: Map<string, Array<{ name: string; kind: 'file' | 'dir' }>>,
  probe: Probe,
): {
  readdir: (dir: string) => Promise<Dirent[]>;
  stat: (p: string) => Promise<Stats>;
  lstat: (p: string) => Promise<Stats>;
} {
  return {
    readdir: (dir) =>
      Promise.resolve((layout.get(dir) ?? []).map((e) => fakeDirent(e.name, e.kind, probe))),
    stat: async (p) => {
      if (p === ROOT || layout.has(p)) return dirStats();
      await Promise.resolve();
      probe.statsDone++;
      return fileStats();
    },
    lstat: () => Promise.reject(new Error('not used')),
  };
}

describe('FileScanner walks a huge folder with bounded work in flight (#24)', () => {
  it('a flat folder of 150 000 files never has more than a small pool of entries in flight', async () => {
    const N = 150_000;
    const files = Array.from({ length: N }, (_, i) => ({
      name: `f${i}.dat`,
      kind: 'file' as const,
    }));
    const probe: Probe = { inspected: 0, statsDone: 0, maxInFlight: 0 };
    const scanner = new FileScanner(undefined, flatTreeFs(new Map([[ROOT, files]]), probe));

    const started = Date.now();
    const tree = await scanner.scan(ROOT, { concurrency: 32 });
    const elapsed = Date.now() - started;

    expect(tree.size).toBe(N);
    expect(probe.maxInFlight).toBeLessThanOrEqual(3 * 32);
    expect(elapsed).toBeLessThan(5_000);
  });

  it('a nested tree (100 folders x 100 files) yields exactly every file', async () => {
    const layout = new Map<string, Array<{ name: string; kind: 'file' | 'dir' }>>();
    const top: Array<{ name: string; kind: 'file' | 'dir' }> = [];
    for (let d = 0; d < 100; d++) {
      top.push({ name: `d${d}`, kind: 'dir' });
      layout.set(
        join(ROOT, `d${d}`),
        Array.from({ length: 100 }, (_, i) => ({ name: `f${i}.txt`, kind: 'file' as const })),
      );
    }
    layout.set(ROOT, top);
    const probe: Probe = { inspected: 0, statsDone: 0, maxInFlight: 0 };
    const tree = await new FileScanner(undefined, flatTreeFs(layout, probe)).scan(ROOT, {
      concurrency: 4,
    });
    expect(tree.size).toBe(10_000);
    expect(tree.has('d42/f99.txt')).toBe(true);
    expect(tree.has('d0/f0.txt')).toBe(true);
  });

  it('a cancel during the walk of a huge folder rejects instead of handing out a partial tree', async () => {
    const N = 50_000;
    const files = Array.from({ length: N }, (_, i) => ({
      name: `f${i}.dat`,
      kind: 'file' as const,
    }));
    const probe: Probe = { inspected: 0, statsDone: 0, maxInFlight: 0 };
    const fsOps = flatTreeFs(new Map([[ROOT, files]]), probe);
    const controller = new AbortController();
    const stat = fsOps.stat;
    fsOps.stat = async (p) => {
      if (probe.statsDone >= 1_000 && !controller.signal.aborted) controller.abort();
      return stat(p);
    };
    await expect(
      new FileScanner(undefined, fsOps).scan(ROOT, { signal: controller.signal }),
    ).rejects.toThrow(/abort/i);
    expect(probe.statsDone).toBeLessThan(N);
  });
});
