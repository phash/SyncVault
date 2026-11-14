// ---------------------------------------------------------------------------
// Review 2026-11-12 #134 — with integrity checking on, only pairs whose
// hashes can change the diff are hashed: present on both sides, same size.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, utimes, chmod } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { FileScanner } from './file-scanner.js';
import { DiffCalculator } from './diff-calculator.js';
import { hashEqualSizePairs, hashPairFile, isDstShiftedPair } from './pair-hasher.js';
import { JobType, ConflictStrategy } from '../models/types.js';

let root: string;
let src: string;
let dst: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sv-pair-hash-'));
  src = join(root, 'src');
  dst = join(root, 'dst');
  await mkdir(src);
  await mkdir(dst);
});

afterEach(async () => {
  await chmod(join(src, 'p0.txt'), 0o644).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

async function put(
  base: string,
  rel: string,
  content: string,
  mtimeSec = 1_700_000_000,
): Promise<void> {
  const p = join(base, rel);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, content);
  await utimes(p, mtimeSec, mtimeSec);
}

async function fixture(): Promise<void> {
  for (let i = 0; i < 10; i++) await put(src, `only-src/${i}.txt`, `s${i}`);
  // 5 equal-size pairs; p0 and p1 differ in content with the same mtime.
  for (let i = 0; i < 5; i++) {
    await put(src, `p${i}.txt`, `same${i}`);
    await put(dst, `p${i}.txt`, i < 2 ? `diff${i}` : `same${i}`);
  }
  for (let i = 0; i < 5; i++) {
    await put(src, `d${i}.txt`, `short${i}`);
    await put(dst, `d${i}.txt`, `much longer ${i}`);
  }
  for (let i = 0; i < 3; i++) await put(dst, `orphan${i}.txt`, `o${i}`);
}

describe('hashEqualSizePairs (#134)', () => {
  it('hashes exactly the equal-size pairs, both sides', async () => {
    await fixture();
    const scanner = new FileScanner();
    const srcTree = await scanner.scan(src);
    const dstTree = await scanner.scan(dst);
    const hashed: string[] = [];
    await hashEqualSizePairs(src, dst, srcTree, dstTree, {
      hash: async (p, signal) => {
        hashed.push(p);
        return hashPairFile(p, signal);
      },
    });
    expect(hashed).toHaveLength(10);
    const withHash = [...srcTree.values()]
      .filter((f) => f.hash !== undefined)
      .map((f) => f.relativePath);
    expect(withHash.sort()).toEqual(['p0.txt', 'p1.txt', 'p2.txt', 'p3.txt', 'p4.txt']);
    expect([...dstTree.values()].filter((f) => f.hash !== undefined)).toHaveLength(5);

    // The diff still sees the same-size, same-mtime edits.
    const plan = new DiffCalculator().calculate(
      srcTree,
      dstTree,
      JobType.Backup,
      ConflictStrategy.SourceWins,
    );
    const copied = plan.toCopy.map((a) => a.fileInfo.relativePath).sort();
    expect(copied).toContain('p0.txt');
    expect(copied).toContain('p1.txt');
    expect(copied).not.toContain('p2.txt');
  });

  it('a cancel rejects instead of handing out trees with missing hashes', async () => {
    await fixture();
    const scanner = new FileScanner();
    const srcTree = await scanner.scan(src);
    const dstTree = await scanner.scan(dst);
    const ctrl = new AbortController();
    await expect(
      hashEqualSizePairs(src, dst, srcTree, dstTree, {
        signal: ctrl.signal,
        hash: async (p, signal) => {
          ctrl.abort();
          return hashPairFile(p, signal);
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  const posix = process.platform !== 'win32' && process.getuid?.() !== 0;
  it.skipIf(!posix)(
    'a hash failure is a scan error on that tree; the file keeps no hash',
    async () => {
      await fixture();
      const scanner = new FileScanner();
      const srcTree = await scanner.scan(src);
      const dstTree = await scanner.scan(dst);
      await chmod(join(src, 'p0.txt'), 0o000);
      await hashEqualSizePairs(src, dst, srcTree, dstTree);
      expect(srcTree.scanErrors.map((e) => [e.relativePath, e.kind])).toEqual([['p0.txt', 'hash']]);
      expect(srcTree.get('p0.txt')?.hash).toBeUndefined();
      expect(dstTree.get('p0.txt')?.hash).toBeDefined();
      // Without a hash on both sides, p0 falls back to size + mtime.
      const plan = new DiffCalculator().calculate(
        srcTree,
        dstTree,
        JobType.Backup,
        ConflictStrategy.SourceWins,
      );
      expect(plan.toCopy.map((a) => a.fileInfo.relativePath)).not.toContain('p0.txt');
    },
  );
});

// Review 2026-11-12 #104 (rest): after the autumn DST change a FAT32
// destination reads every file an hour newer. Only such pairs are read when
// integrity checking is off — the content decides, never the hour alone.
describe('DST-shifted pairs (#104)', () => {
  const T = 1_700_000_000;

  it('recognises equal size at exactly one hour apart, within the FAT window', () => {
    const f = (mtime: number, size = 4) => ({ relativePath: 'a', size, mtime });
    expect(isDstShiftedPair(f(T * 1000), f(T * 1000 + 3_600_000))).toBe(true);
    expect(isDstShiftedPair(f(T * 1000 + 3_600_000), f(T * 1000))).toBe(true);
    expect(isDstShiftedPair(f(T * 1000), f(T * 1000 + 3_601_999))).toBe(true);
    expect(isDstShiftedPair(f(T * 1000), f(T * 1000 + 3_602_000))).toBe(false);
    expect(isDstShiftedPair(f(T * 1000), f(T * 1000))).toBe(false);
    expect(isDstShiftedPair(f(T * 1000), f(T * 1000 + 3_600_000, 5))).toBe(false);
  });

  it('hashes only the pairs `only` keeps, and the diff skips equal bytes an hour apart', async () => {
    await put(src, 'shifted-same.txt', 'same', T);
    await put(dst, 'shifted-same.txt', 'same', T + 3600);
    await put(src, 'shifted-diff.txt', 'old!', T);
    await put(dst, 'shifted-diff.txt', 'new!', T + 3600);
    await put(src, 'equal.txt', 'abcd', T);
    await put(dst, 'equal.txt', 'abcd', T);
    const scanner = new FileScanner();
    const srcTree = await scanner.scan(src);
    const dstTree = await scanner.scan(dst);
    const hashed: string[] = [];
    await hashEqualSizePairs(src, dst, srcTree, dstTree, {
      only: isDstShiftedPair,
      hash: async (p, signal) => {
        hashed.push(p);
        return hashPairFile(p, signal);
      },
    });
    expect(hashed.filter((p) => p.endsWith('equal.txt'))).toEqual([]);
    expect(hashed).toHaveLength(4);

    const plan = new DiffCalculator().calculate(
      srcTree,
      dstTree,
      JobType.SyncTwo,
      ConflictStrategy.NewerWins,
    );
    const copied = plan.toCopy.map((a) => a.fileInfo.relativePath);
    expect(copied).toEqual(['shifted-diff.txt']);
    expect(plan.toSkip.map((a) => a.fileInfo.relativePath).sort()).toEqual([
      'equal.txt',
      'shifted-same.txt',
    ]);
  });
});
