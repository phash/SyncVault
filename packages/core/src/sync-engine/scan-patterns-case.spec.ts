// ---------------------------------------------------------------------------
// SyncVault — include / exclude patterns ignore letter case (review 2026-11-12 #8)
// ---------------------------------------------------------------------------
// Scanners and cameras name files `SCAN0001.PDF` and `IMG_1234.JPG`. A copy
// job with include `*.pdf` dropped both on the source side and ended green
// with nothing copied, while the same pattern in a Sicherung (workflow filter,
// `nocase`) matched them. One reading for both job kinds, the scanner's folder
// pruning and the job's watcher.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FileScanner } from './file-scanner.js';
import { DiffCalculator } from './diff-calculator.js';
import { SyncExecutor } from './sync-executor.js';
import { compileScanPattern } from './scan-patterns.js';
import { createJobWatchIgnore } from '../scheduler/watch-ignore.js';
import { JobType, ConflictStrategy } from '../models/types.js';

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe('scan patterns ignore letter case (#8)', () => {
  let root: string;
  let src: string;
  let dst: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'syncvault-case-'));
    src = join(root, 'src');
    dst = join(root, 'dst');
    await mkdir(src, { recursive: true });
    await mkdir(dst, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function put(base: string, rel: string, content = rel): Promise<void> {
    await mkdir(join(base, rel, '..'), { recursive: true });
    await writeFile(join(base, rel), content);
  }

  it('an include *.pdf picks up SCAN0001.PDF as well as b.pdf', async () => {
    await put(src, 'SCAN0001.PDF');
    await put(src, 'b.pdf');
    await put(src, 'notes.txt');
    const tree = await new FileScanner().scan(src, { includePatterns: ['*.pdf'] });
    expect([...tree.keys()].sort()).toEqual(['SCAN0001.PDF', 'b.pdf']);
  });

  it('an exclude *.tmp drops ~WRL0001.TMP', async () => {
    await put(src, '~WRL0001.TMP');
    await put(src, 'keep.docx');
    const tree = await new FileScanner().scan(src, { excludePatterns: ['*.tmp'] });
    expect([...tree.keys()]).toEqual(['keep.docx']);
  });

  it('an exclude $Recycle.Bin/** prunes $RECYCLE.BIN without walking it', async () => {
    await put(src, '$RECYCLE.BIN/S-1-5/x.dat');
    await put(src, 'doc.txt');
    const walked: string[] = [];
    const { readdir } = await import('node:fs/promises');
    const scanner = new FileScanner(undefined, {
      readdir: (dir) => {
        walked.push(dir);
        return readdir(dir, { withFileTypes: true });
      },
    });
    const tree = await scanner.scan(src, { excludePatterns: ['$Recycle.Bin/**'] });
    expect([...tree.keys()]).toEqual(['doc.txt']);
    expect(walked).not.toContain(join(src, '$RECYCLE.BIN'));
  });

  it('the job watcher ignores X.TMP for an exclude *.tmp, like the scanner', () => {
    const file = { isFile: (): boolean => true, isDirectory: (): boolean => false };
    const dir = { isFile: (): boolean => false, isDirectory: (): boolean => true };
    const ignore = createJobWatchIgnore(src, { exclude: ['*.tmp', '$Recycle.Bin/**'] });
    expect(ignore(join(src, 'X.TMP'), file)).toBe(true);
    expect(ignore(join(src, '$RECYCLE.BIN'), dir)).toBe(true);
    expect(ignore(join(src, 'X.TXT'), file)).toBe(false);
  });

  it('reads a pattern the way the Sicherung filter does (nocase, dot, matchBase)', () => {
    const table: Array<[string, string, boolean]> = [
      ['*.pdf', 'SCAN0001.PDF', true],
      ['*.PDF', 'scan.pdf', true],
      ['*.jpg', 'fotos/IMG_1234.JPG', true],
      ['Thumbs.db', 'a/THUMBS.DB', true],
      ['*.pdf', 'scan.pdfx', false],
      ['*.tmp', '.hidden.TMP', true],
    ];
    for (const [pattern, rel, expected] of table) {
      expect(compileScanPattern(pattern, true).match(rel), `${pattern} vs ${rel}`).toBe(expected);
    }
  });

  it('a mirror with exclude *.TMP keeps a destination keep.tmp (both trees read alike)', async () => {
    await put(src, 'doc.txt');
    await put(dst, 'doc.txt');
    await put(dst, 'keep.tmp', 'user data');
    const opts = { excludePatterns: ['*.TMP'] };
    const sourceTree = await new FileScanner().scan(src, opts);
    const destTree = await new FileScanner().scan(dst, opts);
    const plan = new DiffCalculator().calculate(
      sourceTree,
      destTree,
      JobType.SyncOne,
      ConflictStrategy.SourceWins,
      true,
    );
    expect(plan.toDelete).toHaveLength(0);
    await new SyncExecutor().execute(plan, src, dst, 'run-case');
    expect(await exists(join(dst, 'keep.tmp'))).toBe(true);
  });
});
