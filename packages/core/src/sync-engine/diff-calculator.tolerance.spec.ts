// ---------------------------------------------------------------------------
// SyncVault — mtime tolerance matches FAT32/exFAT's 2-second resolution
// ---------------------------------------------------------------------------
// Regression review 2026-10-03: with mtime now preserved by the executor, a
// 1-second window still re-copied files to FAT32/exFAT destinations on every
// run — those filesystems store modification times in 2-second steps.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { DiffCalculator } from './diff-calculator.js';
import type { FileTree } from '../models/types.js';
import { JobType, ConflictStrategy } from '../models/types.js';

function tree(relativePath: string, size: number, mtime: number): FileTree {
  return new Map([[relativePath, { relativePath, size, mtime }]]);
}

describe('DiffCalculator — mtime tolerance', () => {
  const calc = new DiffCalculator();

  it('treats a FAT32-rounded mtime (1.5 s off, same size) as the same file', () => {
    const plan = calc.calculate(
      tree('a.txt', 10, 1_000_000),
      tree('a.txt', 10, 1_001_500),
      JobType.Backup,
      ConflictStrategy.SourceWins,
    );
    expect(plan.toCopy).toHaveLength(0);
  });

  it('still copies a file whose mtime differs by more than the tolerance', () => {
    const plan = calc.calculate(
      tree('a.txt', 10, 1_000_000),
      tree('a.txt', 10, 1_002_500),
      JobType.Backup,
      ConflictStrategy.SourceWins,
    );
    expect(plan.toCopy).toHaveLength(1);
  });
});
