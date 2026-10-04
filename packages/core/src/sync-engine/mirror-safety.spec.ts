import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readdir, chmod, access, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FileScanner } from './file-scanner.js';
import { DiffCalculator } from './diff-calculator.js';
import { SyncExecutor } from './sync-executor.js';
import { sweepExecutorTempFiles } from './temp-files.js';
import { JobType, ConflictStrategy } from '../models/types.js';

// End-to-end through the three engine stages (scan → diff → execute) on a real
// tmp tree, asserting the DESTINATION ON DISK — the CLAUDE.md stability rule
// for anything that can delete user files.

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe('mirror safety (CORE-1) — scan → diff → execute', () => {
  let root: string;
  let src: string;
  let dst: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'syncvault-mirror-'));
    src = join(root, 'src');
    dst = join(root, 'dst');
    for (const rel of ['photos/a.jpg', 'photos/2024/b.jpg', 'notes.txt']) {
      for (const base of [src, dst]) {
        await mkdir(join(base, rel, '..'), { recursive: true });
        await writeFile(join(base, rel), rel);
      }
    }
    await writeFile(join(dst, 'orphan.txt'), 'orphan');
  });

  afterEach(async () => {
    await chmod(join(src, 'photos'), 0o755).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  async function mirror(scanner: FileScanner): Promise<{ scanErrors: number; errors: number }> {
    const sourceTree = await scanner.scan(src);
    const destTree = await new FileScanner().scan(dst);
    const plan = new DiffCalculator().calculate(
      sourceTree,
      destTree,
      JobType.SyncOne,
      ConflictStrategy.SourceWins,
      true,
    );
    const result = await new SyncExecutor().execute(plan, src, dst, 'run-mirror');
    return { scanErrors: plan.scanErrors.length, errors: result.errors.length };
  }

  it('keeps every destination file under a source folder that fails to list (injected)', async () => {
    const { readdir: realReaddir } = await import('node:fs/promises');
    const scanner = new FileScanner(undefined, {
      readdir: (dir) =>
        dir === join(src, 'photos')
          ? Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
          : realReaddir(dir, { withFileTypes: true }),
    });

    const outcome = await mirror(scanner);

    expect(outcome.scanErrors).toBe(1);
    expect(await exists(join(dst, 'photos/a.jpg'))).toBe(true);
    expect(await exists(join(dst, 'photos/2024/b.jpg'))).toBe(true);
    // The real orphan outside the blind folder is still mirrored away.
    expect(await exists(join(dst, 'orphan.txt'))).toBe(false);
  });

  it('keeps every destination file under a really unreadable source folder (chmod 000)', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    await chmod(join(src, 'photos'), 0o000);

    const outcome = await mirror(new FileScanner());

    expect(outcome.scanErrors).toBeGreaterThan(0);
    expect(await exists(join(dst, 'photos/a.jpg'))).toBe(true);
    expect(await exists(join(dst, 'photos/2024/b.jpg'))).toBe(true);
  });

  it('a second run after a clean scan copies nothing (mtime preserved, CORE-15)', async () => {
    await writeFile(join(src, 'new.txt'), 'n');
    const past = new Date('2021-05-05T00:00:00Z');
    await utimes(join(src, 'new.txt'), past, past);
    await mirror(new FileScanner());

    const second = new DiffCalculator().calculate(
      await new FileScanner().scan(src),
      await new FileScanner().scan(dst),
      JobType.SyncOne,
      ConflictStrategy.SourceWins,
      true,
    );
    expect(second.toCopy.map((a) => a.destPath)).not.toContain('new.txt');
  });
});

// ENG-7: the sweep only recognises the executor's exact `<name>.svtmp-<uuid>`.
const DEAD = '00000000-0000-4000-8000-00000000dead';
const LIVE = '00000000-0000-4000-8000-0000000011fe';
const UNKNOWN = '00000000-0000-4000-8000-00000000abcd';
const RUN1 = '00000000-0000-4000-8000-000000000001';
const RUN2 = '00000000-0000-4000-8000-000000000002';
const OLD = '00000000-0000-4000-8000-000000000003';

describe('sweepExecutorTempFiles (CORE-22)', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'syncvault-sweep-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('removes stale staging files, keeps user files and active runs', async () => {
    await mkdir(join(root, 'sub'), { recursive: true });
    await writeFile(join(root, 'keep.txt'), 'user');
    await writeFile(join(root, 'notes.svtmp.txt'), 'user file with a similar name');
    await writeFile(join(root, 'sub', `a.txt.svtmp-${DEAD}`), 'stale');
    await writeFile(join(root, `b.txt.svtmp-${LIVE}`), 'in flight');

    const result = await sweepExecutorTempFiles(root, { activeRunIds: [LIVE], minAgeMs: 0 });

    expect(result.errors).toEqual([]);
    expect(result.removed).toEqual([join(root, 'sub', `a.txt.svtmp-${DEAD}`)]);
    expect((await readdir(root)).sort()).toEqual([
      `b.txt.svtmp-${LIVE}`,
      'keep.txt',
      'notes.svtmp.txt',
      'sub',
    ]);
  });

  it('honours minAgeMs', async () => {
    await writeFile(join(root, `a.svtmp-${OLD}`), 'x');
    const result = await sweepExecutorTempFiles(root, { minAgeMs: 60_000 });
    expect(result.removed).toEqual([]);
  });

  // A staging file is rewritten (mtime bumped) while its run writes it, so
  // only a file untouched for a long time can be debris. The default must
  // spare anything fresh: a run the caller does not know about (another
  // process, a run that is just starting) cannot be matched by id.
  it('spares a fresh staging file by default', async () => {
    await writeFile(join(root, `a.txt.svtmp-${UNKNOWN}`), 'in flight');
    const old = join(root, `b.txt.svtmp-${DEAD}`);
    await writeFile(old, 'stale');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(old, twoHoursAgo, twoHoursAgo);

    const result = await sweepExecutorTempFiles(root);

    expect(result.removed).toEqual([old]);
    expect(await readdir(root)).toEqual([`a.txt.svtmp-${UNKNOWN}`]);
  });

  // The service sweeps while the scheduler is already live. A snapshot of
  // the active ids taken before the walk misses a run that starts during it.
  it('asks isRunActive per file, at the moment it is about to delete', async () => {
    await writeFile(join(root, `a.txt.svtmp-${RUN1}`), 'x');
    await writeFile(join(root, `b.txt.svtmp-${RUN2}`), 'x');
    const active = new Set<string>();
    const asked: string[] = [];
    const result = await sweepExecutorTempFiles(root, {
      minAgeMs: 0,
      isRunActive: (runId) => {
        asked.push(runId);
        // run2 starts while the sweep is busy with run1's file.
        active.add(RUN2);
        return active.has(runId);
      },
    });

    expect(asked.sort()).toEqual([RUN1, RUN2]);
    expect(result.removed).toEqual([join(root, `a.txt.svtmp-${RUN1}`)]);
    expect(await readdir(root)).toEqual([`b.txt.svtmp-${RUN2}`]);
  });

  it('stops after maxEntries and reports the sweep as truncated', async () => {
    for (let i = 0; i < 10; i++) await writeFile(join(root, `f${i}.txt`), 'x');
    const result = await sweepExecutorTempFiles(root, { minAgeMs: 0, maxEntries: 3 });
    expect(result.truncated).toBe(true);
    const full = await sweepExecutorTempFiles(root, { minAgeMs: 0 });
    expect(full.truncated).toBe(false);
  });
});
