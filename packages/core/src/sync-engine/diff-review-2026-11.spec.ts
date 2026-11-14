// ---------------------------------------------------------------------------
// Review 2026-11-12 — DiffCalculator findings (#9 case twins, #135 blind
// paths at scale).
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { DiffCalculator } from './diff-calculator.js';
import { ScannedFileTree } from './file-scanner.js';
import type { FileTree, FileInfo } from '../models/types.js';
import { JobType, ConflictStrategy } from '../models/types.js';

function tree(...files: Array<[string, number, number?]>): FileTree {
  return new Map(
    files.map(([rel, size, mtime]): [string, FileInfo] => [
      rel,
      { relativePath: rel, size, mtime: mtime ?? 1_000_000 },
    ]),
  );
}

// ── #9 ──────────────────────────────────────────────────────────────────────
// A case-sensitive share holding `Rechnung.pdf` and `rechnung.pdf`: on
// Windows both twins were copied onto ONE destination file, one replacing
// the other on every run, and the run was green.
describe('#9 — names that differ only in case (win32)', () => {
  const win = new DiffCalculator({ platform: 'win32' });

  it('copies neither source twin and reports both', () => {
    const plan = win.calculate(
      tree(['Rechnung.pdf', 1], ['rechnung.pdf', 2], ['other.txt', 3]),
      tree(),
      JobType.Backup,
      ConflictStrategy.SourceWins,
    );
    expect(plan.toCopy.map((a) => a.fileInfo.relativePath)).toEqual(['other.txt']);
    expect(plan.toSkip.map((a) => a.fileInfo.relativePath).sort()).toEqual([
      'Rechnung.pdf',
      'rechnung.pdf',
    ]);
    expect(plan.scanErrors.map((e) => e.relativePath).sort()).toEqual([
      'Rechnung.pdf',
      'rechnung.pdf',
    ]);
    expect(plan.scanErrors.every((e) => e.kind === 'case-collision')).toBe(true);
    expect(plan.scanErrors[0]!.message).toMatch(/upper\/lower case/);
  });

  it('neither copies nor deletes at that name in a mirror', () => {
    const plan = win.calculate(
      tree(['Rechnung.pdf', 1], ['rechnung.pdf', 2]),
      tree(['Rechnung.pdf', 1, 5_000_000]),
      JobType.SyncOne,
      ConflictStrategy.SourceWins,
      true,
    );
    expect(plan.toCopy).toEqual([]);
    expect(plan.toDelete).toEqual([]);
    expect(plan.scanErrors).toHaveLength(2);
  });

  it('does not copy back in a two-way sync with a newer destination', () => {
    const plan = win.calculate(
      tree(['Rechnung.pdf', 1], ['rechnung.pdf', 2]),
      tree(['rechnung.pdf', 9, 9_000_000]),
      JobType.SyncTwo,
      ConflictStrategy.NewerWins,
    );
    expect(plan.toCopy).toEqual([]);
  });

  it('catches folder twins', () => {
    const plan = win.calculate(
      tree(['Docs/a.txt', 1], ['docs/a.txt', 2]),
      tree(),
      JobType.Backup,
      ConflictStrategy.SourceWins,
    );
    expect(plan.toCopy).toEqual([]);
    expect(plan.scanErrors).toHaveLength(2);
  });

  it('reports destination twins it leaves alone', () => {
    const plan = win.calculate(
      tree(['Rechnung.pdf', 1]),
      tree(['Rechnung.pdf', 1], ['rechnung.pdf', 7]),
      JobType.SyncOne,
      ConflictStrategy.SourceWins,
    );
    expect(plan.toCopy).toEqual([]);
    expect(plan.toDelete).toEqual([]);
    expect(plan.scanErrors.map((e) => e.relativePath)).toEqual(['rechnung.pdf']);
  });

  it('does not copy two destination-only twins back onto one source file (two-way)', () => {
    const plan = win.calculate(
      tree(),
      tree(['Rechnung.pdf', 1], ['rechnung.pdf', 2]),
      JobType.SyncTwo,
      ConflictStrategy.NewerWins,
    );
    expect(plan.toCopy).toEqual([]);
    expect(plan.scanErrors).toHaveLength(2);
  });

  it('copies both twins normally on a case-sensitive platform', () => {
    const plan = new DiffCalculator({ platform: 'linux' }).calculate(
      tree(['Rechnung.pdf', 1], ['rechnung.pdf', 2]),
      tree(),
      JobType.Backup,
      ConflictStrategy.SourceWins,
    );
    expect(plan.toCopy).toHaveLength(2);
    expect(plan.scanErrors).toEqual([]);
  });

  it('keeps scan errors a scanned tree already carried', () => {
    const src = new ScannedFileTree([
      ['A.txt', { relativePath: 'A.txt', size: 1, mtime: 1 }],
      ['a.txt', { relativePath: 'a.txt', size: 1, mtime: 1 }],
    ]);
    src.scanErrors.push({ path: '/x', relativePath: 'x', kind: 'readdir', message: 'EACCES' });
    const plan = win.calculate(src, tree(), JobType.Backup, ConflictStrategy.SourceWins);
    expect(plan.scanErrors).toHaveLength(3);
  });
});

// ── #135 ────────────────────────────────────────────────────────────────────
// The blind-path check compared every destination-only file with every
// unscanned path: 20 000 × 20 000 checks froze the main process for seconds.
describe('#135 — blind paths at scale', () => {
  function blindSource(blind: string[]): ScannedFileTree {
    const t = new ScannedFileTree();
    t.set('keep.txt', { relativePath: 'keep.txt', size: 1, mtime: 1 });
    t.unscannedPaths.push(...blind);
    return t;
  }

  it('plans 20 000 destination-only files against 20 000 blind paths quickly', () => {
    const blind = Array.from({ length: 20_000 }, (_, i) => `pkgs/p${i}/node_modules/dep`);
    const dest = tree(
      ...Array.from({ length: 20_000 }, (_, i): [string, number] => [`old/f${i}.txt`, 1]),
    );
    const started = performance.now();
    const plan = new DiffCalculator({ platform: 'linux' }).calculate(
      blindSource(blind),
      dest,
      JobType.SyncOne,
      ConflictStrategy.SourceWins,
    );
    expect(performance.now() - started).toBeLessThan(300);
    expect(plan.toDelete).toHaveLength(20_000);
  });

  it('keeps the semantics: exact path or ancestor on a / boundary', () => {
    const plan = new DiffCalculator({ platform: 'linux' }).calculate(
      blindSource(['a/b']),
      tree(['a/b', 1], ['a/b/c/d.txt', 1], ['a/bc.txt', 1], ['a/b2/x', 1]),
      JobType.SyncOne,
      ConflictStrategy.SourceWins,
    );
    expect(plan.toDelete.map((a) => a.fileInfo.relativePath).sort()).toEqual([
      'a/b2/x',
      'a/bc.txt',
    ]);
  });

  it("treats '' as everything blind", () => {
    const plan = new DiffCalculator({ platform: 'linux' }).calculate(
      blindSource(['']),
      tree(['x/y.txt', 1]),
      JobType.SyncOne,
      ConflictStrategy.SourceWins,
    );
    expect(plan.toDelete).toEqual([]);
  });

  it('folds case on win32 only', () => {
    const dest = tree(['a/b/x.txt', 1]);
    const win = new DiffCalculator({ platform: 'win32' }).calculate(
      blindSource(['A/B']),
      dest,
      JobType.SyncOne,
      ConflictStrategy.SourceWins,
    );
    expect(win.toDelete).toEqual([]);
    const linux = new DiffCalculator({ platform: 'linux' }).calculate(
      blindSource(['A/B']),
      dest,
      JobType.SyncOne,
      ConflictStrategy.SourceWins,
    );
    expect(linux.toDelete).toHaveLength(1);
  });

  it('does not copy a source-only file under a blind destination folder (two-way)', () => {
    const dst = new ScannedFileTree();
    dst.unscannedPaths.push('docs');
    const plan = new DiffCalculator({ platform: 'linux' }).calculate(
      tree(['docs/new.txt', 1]),
      dst,
      JobType.SyncTwo,
      ConflictStrategy.NewerWins,
    );
    expect(plan.toCopy).toEqual([]);
  });
});

// ── Review 2026-11-12 #101 ──────────────────────────────────────────────────
// A large unchanged tree: the diff built a twin index (one array per source
// path, then emptied — off win32 a twin cannot exist), one array per
// destination file and a full set of folded keys, on every run.
describe('#101 — the diff of a large unchanged tree allocates per file once', () => {
  const N = 50_000;
  const big = (): FileTree => {
    const t: FileTree = new Map();
    for (let i = 0; i < N; i++) {
      const rel = `d${i % 100}/f${i}.txt`;
      t.set(rel, { relativePath: rel, size: 1, mtime: 1_000_000 });
    }
    return t;
  };

  it('off win32: one map entry per destination file, no twin index', () => {
    const source = big();
    const dest = big();
    const calc = new DiffCalculator({ platform: 'linux' });
    const setCalls = { n: 0 };
    const realSet = Map.prototype.set;
    Map.prototype.set = function <K, V>(this: Map<K, V>, k: K, v: V): Map<K, V> {
      setCalls.n++;
      return realSet.call(this, k, v) as Map<K, V>;
    };
    let plan;
    try {
      plan = calc.calculate(source, dest, JobType.SyncOne, ConflictStrategy.SourceWins, true);
    } finally {
      Map.prototype.set = realSet;
    }
    expect(plan.toSkip).toHaveLength(N);
    expect(plan.toCopy).toHaveLength(0);
    expect(plan.toDelete).toHaveLength(0);
    expect(setCalls.n).toBeLessThanOrEqual(N + 100);
  });

  it('on win32 the twins and the case-only rename still work', () => {
    const win = new DiffCalculator({ platform: 'win32' });
    const plan = win.calculate(
      tree(['Rechnung.pdf', 1], ['rechnung.pdf', 2], ['Neu.txt', 3]),
      tree(['neu.txt', 3], ['A.txt', 1], ['a.TXT', 1]),
      JobType.SyncOne,
      ConflictStrategy.SourceWins,
      true,
    );
    expect(plan.toCopy.map((a) => a.fileInfo.relativePath)).toEqual(['Neu.txt']);
    expect(plan.toSkip.map((a) => a.fileInfo.relativePath).sort()).toEqual([
      'Rechnung.pdf',
      'rechnung.pdf',
    ]);
    // Destination twins only there: a mirror deletes both, one by one.
    expect(plan.toDelete.map((a) => a.fileInfo.relativePath).sort()).toEqual(['A.txt', 'a.TXT']);
  });
});
