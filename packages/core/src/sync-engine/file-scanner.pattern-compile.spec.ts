// ---------------------------------------------------------------------------
// FileScanner — include / exclude patterns are compiled once per scan
// (review 2026-11-12 #1, secondary item)
// ---------------------------------------------------------------------------
// `matchesPatterns` called `minimatch()` per file and pattern, which compiles
// the pattern again every time. The verdicts must stay exactly the same: what
// these patterns match decides which files exist for a `deleteOrphans` job.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const counters = vi.hoisted(() => ({ constructions: 0 }));

vi.mock('minimatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('minimatch')>();
  class CountingMinimatch extends actual.Minimatch {
    constructor(...args: ConstructorParameters<typeof actual.Minimatch>) {
      super(...args);
      counters.constructions++;
    }
  }
  const minimatch = (...args: Parameters<typeof actual.minimatch>): boolean => {
    counters.constructions++;
    return actual.minimatch(...args);
  };
  return { ...actual, Minimatch: CountingMinimatch, minimatch };
});

import { FileScanner } from './file-scanner.js';

let root: string;

beforeEach(async () => {
  counters.constructions = 0;
  root = await mkdtemp(join(tmpdir(), 'syncvault-scan-compile-'));
  for (let i = 0; i < 60; i++) {
    const dir = join(root, `d${i % 6}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `f${i}.${i % 3 === 0 ? 'tmp' : 'txt'}`), String(i));
  }
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('FileScanner pattern compilation', () => {
  it('compiles each include / exclude pattern a bounded number of times, not once per file', async () => {
    const scanner = new FileScanner();
    const tree = await scanner.scan(root, {
      includePatterns: ['*.txt', '*.tmp'],
      excludePatterns: ['*.tmp', '#comment'],
      includeHidden: true,
    });

    expect(tree.size).toBe(40);
    // 4 patterns (the '#' comment one may compile or not); far below 60 files.
    expect(counters.constructions).toBeLessThanOrEqual(8);
  });
});
