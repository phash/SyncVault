// ---------------------------------------------------------------------------
// Review 2026-11-12 #10 / #65: the read-only preview of a sync job's plan.
// Every row says what the run will do and on which side, and the list is
// bounded while the totals always count the whole plan.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { DiffCalculator } from './diff-calculator.js';
import { buildComparePreview } from './compare-preview.js';
import type { FileInfo, FileTree } from '../models/types.js';
import { JobType, ConflictStrategy } from '../models/types.js';

function tree(files: Array<[string, number, number]>): FileTree {
  const t: FileTree = new Map();
  for (const [rel, size, mtime] of files) {
    const info: FileInfo = { relativePath: rel, size, mtime };
    t.set(rel, info);
  }
  return t;
}

const calc = new DiffCalculator({ platform: 'linux' });

describe('buildComparePreview (#10, #65)', () => {
  it('mirror: a new file, an overwrite and an orphan each say what happens on the destination', () => {
    const source = tree([
      ['neu.txt', 3, 10_000],
      ['geaendert.txt', 9, 50_000],
      ['gleich.txt', 4, 10_000],
    ]);
    const dest = tree([
      ['geaendert.txt', 2, 10_000],
      ['gleich.txt', 4, 10_000],
      ['waise.txt', 5, 10_000],
    ]);
    const plan = calc.calculate(source, dest, JobType.SyncOne, ConflictStrategy.SourceWins, true);

    const preview = buildComparePreview(plan, source, dest, { platform: 'linux' });

    expect(preview.items).toEqual([
      { path: 'waise.txt', kind: 'delete', side: 'destination', size: 5 },
      { path: 'geaendert.txt', kind: 'overwrite', side: 'destination', size: 9 },
      { path: 'neu.txt', kind: 'new', side: 'destination', size: 3 },
    ]);
    expect(preview.totals).toEqual({
      new: 1,
      overwrite: 1,
      delete: 1,
      copyBack: 0,
      conflict: 0,
      unchanged: 1,
      withheldDeletes: 0,
      scanErrors: 0,
      bytesToCopy: 12,
    });
    expect(preview.truncated).toBe(false);
  });

  it('two-way: a file only in the destination is copied back into the source', () => {
    const source = tree([['a.txt', 1, 10_000]]);
    const dest = tree([
      ['a.txt', 1, 10_000],
      ['nur-im-ziel.txt', 7, 10_000],
    ]);
    const plan = calc.calculate(source, dest, JobType.SyncTwo, ConflictStrategy.NewerWins, false);

    const preview = buildComparePreview(plan, source, dest, { platform: 'linux' });

    expect(preview.items).toEqual([
      { path: 'nur-im-ziel.txt', kind: 'new', side: 'source', size: 7 },
    ]);
    expect(preview.totals.copyBack).toBe(1);
    expect(preview.totals.new).toBe(0);
  });

  it('two-way: a newer destination file overwrites the source copy', () => {
    const source = tree([['b.txt', 1, 10_000]]);
    const dest = tree([['b.txt', 2, 90_000]]);
    const plan = calc.calculate(source, dest, JobType.SyncTwo, ConflictStrategy.NewerWins, false);

    const preview = buildComparePreview(plan, source, dest, { platform: 'linux' });

    expect(preview.items).toEqual([{ path: 'b.txt', kind: 'overwrite', side: 'source', size: 2 }]);
    expect(preview.totals.copyBack).toBe(1);
    expect(preview.totals.overwrite).toBe(0);
  });

  it('a conflict the run leaves alone is listed on both sides', () => {
    const source = tree([['c.txt', 1, 10_000]]);
    const dest = tree([['c.txt', 2, 90_000]]);
    const plan = calc.calculate(source, dest, JobType.SyncTwo, ConflictStrategy.Manual, false);

    const preview = buildComparePreview(plan, source, dest, { platform: 'linux' });

    expect(preview.items).toEqual([{ path: 'c.txt', kind: 'conflict', side: 'both', size: 1 }]);
    expect(preview.totals.conflict).toBe(1);
  });

  it('an empty source withholds the deletions — the preview shows none and counts them', () => {
    const source = tree([]);
    const dest = tree([['keep.txt', 1, 10_000]]);
    const plan = calc.calculate(source, dest, JobType.SyncOne, ConflictStrategy.SourceWins, true);

    const preview = buildComparePreview(plan, source, dest, { platform: 'linux' });

    expect(preview.items).toEqual([]);
    expect(preview.totals.delete).toBe(0);
    expect(preview.totals.withheldDeletes).toBe(1);
  });

  it('on Windows a destination file in another case counts as an overwrite, not a new file', () => {
    const winCalc = new DiffCalculator({ platform: 'win32' });
    const source = tree([['Bericht.txt', 3, 90_000]]);
    const dest = tree([['bericht.txt', 1, 10_000]]);
    const plan = winCalc.calculate(
      source,
      dest,
      JobType.Backup,
      ConflictStrategy.SourceWins,
      false,
    );

    const preview = buildComparePreview(plan, source, dest, { platform: 'win32' });

    expect(preview.items[0]).toMatchObject({ kind: 'overwrite', side: 'destination' });
  });

  it('caps the list but keeps counting, deletions first', () => {
    const files: Array<[string, number, number]> = [];
    for (let i = 0; i < 5; i++) files.push([`n${i}.txt`, 1, 10_000]);
    const source = tree(files);
    const dest = tree([
      ['z-orphan.txt', 1, 10_000],
      ['y-orphan.txt', 1, 10_000],
    ]);
    const plan = calc.calculate(source, dest, JobType.SyncOne, ConflictStrategy.SourceWins, true);

    const preview = buildComparePreview(plan, source, dest, { platform: 'linux', maxItems: 3 });

    expect(preview.items.map((i) => i.path)).toEqual(['y-orphan.txt', 'z-orphan.txt', 'n0.txt']);
    expect(preview.truncated).toBe(true);
    expect(preview.totals.new).toBe(5);
    expect(preview.totals.delete).toBe(2);
  });
});
