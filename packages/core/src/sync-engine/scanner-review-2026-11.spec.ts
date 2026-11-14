// ---------------------------------------------------------------------------
// Review 2026-11-12 #32 — the scanner stats only files the patterns keep and
// never walks a folder a `<dir>/**` exclude removes completely.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readdir, stat, lstat } from 'node:fs/promises';
import { join, dirname, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { FileScanner, type ScanOptions } from './file-scanner.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sv-scan-review-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(rel: string, content = 'x'): Promise<void> {
  const p = join(root, rel);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, content);
}

function counting(fail?: (p: string) => boolean): {
  scanner: FileScanner;
  readdirs: string[];
  stats: string[];
} {
  const readdirs: string[] = [];
  const stats: string[] = [];
  const scanner = new FileScanner(undefined, {
    readdir: async (d) => {
      readdirs.push(d);
      if (fail?.(d)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return readdir(d, { withFileTypes: true });
    },
    stat: async (p) => {
      stats.push(p);
      return stat(p);
    },
    lstat: (p) => lstat(p),
  });
  return { scanner, readdirs, stats };
}

const under = (paths: string[], dir: string): string[] =>
  paths.filter((p) => p === join(root, dir) || p.startsWith(join(root, dir) + sep));

describe('#32 — excluded files are not stat-ed', () => {
  it('stats no *.tmp file when *.tmp is excluded', async () => {
    for (let i = 0; i < 10; i++) await put(`f${i}.tmp`);
    await put('a.txt');
    await put('b.txt');
    const { scanner, stats } = counting();
    const tree = await scanner.scan(root, { excludePatterns: ['*.tmp'] });
    expect([...tree.keys()].sort()).toEqual(['a.txt', 'b.txt']);
    expect(stats.filter((p) => p.endsWith('.tmp'))).toEqual([]);
    expect(tree.filteredPaths).toEqual([]);
  });

  it('keeps the size filter: an oversized kept file is filtered, an excluded one is not', async () => {
    await put('big.txt', 'x'.repeat(50));
    await put('big.tmp', 'x'.repeat(50));
    const { scanner } = counting();
    const tree = await scanner.scan(root, { excludePatterns: ['*.tmp'], maxSize: 10 });
    expect(tree.filteredPaths).toEqual(['big.txt']);
  });
});

describe('#32 — a folder excluded with <dir>/** is not walked', () => {
  beforeEach(async () => {
    for (let i = 0; i < 20; i++) await put(`skip/deep/n${i}/f.txt`);
    await put('keep/a.txt');
  });

  it('skip/** — no readdir or stat below skip', async () => {
    const { scanner, readdirs, stats } = counting();
    const tree = await scanner.scan(root, { excludePatterns: ['skip/**'] });
    expect([...tree.keys()]).toEqual(['keep/a.txt']);
    expect(under(readdirs, 'skip')).toEqual([]);
    expect(under(stats, 'skip')).toEqual([]);
  });

  it('**/node_modules/** prunes at any depth but not a similar name', async () => {
    await put('a/node_modules/x/y.js');
    await put('a/node_modules_backup/x.txt');
    const { scanner, readdirs } = counting();
    const tree = await scanner.scan(root, { excludePatterns: ['**/node_modules/**'] });
    expect(under(readdirs, 'a/node_modules')).toEqual([]);
    expect(tree.has('a/node_modules_backup/x.txt')).toBe(true);
  });

  it.each([['skip/*.log'], ['skip'], ['!skip/**']])(
    'does not prune for %s and keeps the old result',
    async (pattern) => {
      const opts: ScanOptions = { excludePatterns: [pattern] };
      const { scanner, readdirs } = counting();
      const tree = await scanner.scan(root, opts);
      expect(under(readdirs, 'skip').length).toBeGreaterThan(0);
      const plain = await new FileScanner().scan(root, opts);
      expect([...tree.keys()].sort()).toEqual([...plain.keys()].sort());
    },
  );

  it('reports no error for an unreadable folder inside an excluded one', async () => {
    const errors: unknown[] = [];
    const { scanner } = counting((d) => d.startsWith(join(root, 'skip', 'deep')));
    const tree = await scanner.scan(root, {
      excludePatterns: ['skip/**'],
      onError: (e) => errors.push(e),
    });
    expect(tree.scanErrors).toEqual([]);
    expect(tree.unscannedPaths).toEqual([]);
    expect(errors).toEqual([]);
  });
});
