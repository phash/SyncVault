// ---------------------------------------------------------------------------
// Engine review 2026-10-04 (ENG-2 … ENG-7) — scan → diff → execute on real
// folders, asserting what is ON DISK afterwards. Every case here was a run
// that reported success while it destroyed or skipped user data.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtemp,
  rm,
  mkdir,
  writeFile,
  readFile,
  readdir,
  utimes,
  symlink,
  lstat,
} from 'node:fs/promises';
import { existsSync, type Dirent, type Stats } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { FileScanner, getScanIssues, type ScanOptions } from './file-scanner.js';
import { DiffCalculator } from './diff-calculator.js';
import { SyncExecutor } from './sync-executor.js';
import { sweepExecutorTempFiles, isExecutorTempName } from './temp-files.js';
import { JobType, ConflictStrategy, type SyncPlan } from '../models/types.js';

let root: string;
let src: string;
let dst: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sv-eng-review-'));
  src = join(root, 'src');
  dst = join(root, 'dst');
  await mkdir(src);
  await mkdir(dst);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(base: string, rel: string, content: string, mtimeSec?: number): Promise<void> {
  const p = join(base, rel);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, content);
  if (mtimeSec !== undefined) await utimes(p, mtimeSec, mtimeSec);
}

async function run(
  type: JobType,
  opts: { scan?: ScanOptions; deleteOrphans?: boolean; scanner?: FileScanner } = {},
): Promise<{ plan: ReturnType<DiffCalculator['calculate']>; errors: unknown[] }> {
  const scanner = opts.scanner ?? new FileScanner();
  const plan = new DiffCalculator().calculate(
    await scanner.scan(src, opts.scan),
    await new FileScanner().scan(dst, opts.scan),
    type,
    ConflictStrategy.NewerWins,
    opts.deleteOrphans ?? true,
  );
  const result = await new SyncExecutor().execute(plan, src, dst, 'run-eng');
  return { plan, errors: result.errors };
}

// ── ENG-2 ───────────────────────────────────────────────────────────────────
// The size filter ran per side. A source file that grew past maxSize vanished
// from the source tree while its old, small destination copy stayed in the
// destination tree — so the diff saw a destination-only file.
describe('ENG-2 — a path filtered out on one side is left alone on both', () => {
  const now = Math.floor(Date.now() / 1000);

  it('two-way newer-wins does not copy the old small destination copy over the newer big source', async () => {
    await put(src, 'report.txt', 'twenty-two bytes here!', now); // 22 bytes, newer
    await put(dst, 'report.txt', 'old', now - 3600); // 3 bytes, older

    const { plan } = await run(JobType.SyncTwo, { scan: { maxSize: 10 } });

    expect(await readFile(join(src, 'report.txt'), 'utf-8')).toBe('twenty-two bytes here!');
    expect(await readFile(join(dst, 'report.txt'), 'utf-8')).toBe('old');
    expect(plan.toCopy).toEqual([]);
  });

  it('one-way mirror does not delete the backup copy of a source file that grew past maxSize', async () => {
    await put(src, 'video.mp4', 'twenty-two bytes here!');
    await put(dst, 'video.mp4', 'old');

    const { plan } = await run(JobType.SyncOne, { scan: { maxSize: 10 }, deleteOrphans: true });

    expect(plan.toDelete).toEqual([]);
    expect(await readFile(join(dst, 'video.mp4'), 'utf-8')).toBe('old');
  });

  it('one-way mirror does not delete the backup copy of a source file that shrank below minSize', async () => {
    await put(src, 'notes.txt', 'x');
    await put(dst, 'notes.txt', 'a longer previous version');

    await run(JobType.SyncOne, { scan: { minSize: 5 }, deleteOrphans: true });

    expect(await readFile(join(dst, 'notes.txt'), 'utf-8')).toBe('a longer previous version');
  });

  it('two-way does not push a small source copy over a destination file that grew past maxSize', async () => {
    await put(src, 'a.txt', 'old', now);
    await put(dst, 'a.txt', 'twenty-two bytes here!', now - 3600);

    await run(JobType.SyncTwo, { scan: { maxSize: 10 } });

    expect(await readFile(join(dst, 'a.txt'), 'utf-8')).toBe('twenty-two bytes here!');
  });

  it('still mirrors deletions of genuinely removed files', async () => {
    await put(src, 'keep.txt', 'k');
    await put(dst, 'keep.txt', 'k');
    await put(dst, 'gone.txt', 'g');

    await run(JobType.SyncOne, { scan: { maxSize: 10 }, deleteOrphans: true });

    expect(existsSync(join(dst, 'gone.txt'))).toBe(false);
    expect(existsSync(join(dst, 'keep.txt'))).toBe(true);
  });
});

// ── ENG-3 ───────────────────────────────────────────────────────────────────
// Dirents that are neither isFile() nor isDirectory() were dropped silently.
// On Windows libuv reports EVERY reparse point as a link in readdir — also
// OneDrive placeholders and dedup files, which lstat reports as plain files.
describe('ENG-3 — entries that are neither file nor directory are never dropped silently', () => {
  /** readdir that reports every entry as a link, like Windows for reparse points. */
  function asLinks(entries: Dirent[]): Dirent[] {
    return entries.map((e) =>
      Object.assign(Object.create(Object.getPrototypeOf(e) as object) as Dirent, e, {
        isFile: () => false,
        isDirectory: () => false,
        isSymbolicLink: () => true,
      }),
    );
  }

  it('scans a reparse-point FILE (readdir says link, lstat says file) like any other file', async () => {
    await put(src, 'OneDrive/report.docx', 'cloud file');
    const { readdir: realReaddir } = await import('node:fs/promises');
    const scanner = new FileScanner(undefined, {
      readdir: async (dir) =>
        dir.endsWith('OneDrive')
          ? asLinks(await realReaddir(dir, { withFileTypes: true }))
          : realReaddir(dir, { withFileTypes: true }),
    });

    const tree = await scanner.scan(src);

    expect(tree.has('OneDrive/report.docx')).toBe(true);
    expect(getScanIssues(tree).scanErrors).toEqual([]);
  });

  it('walks a reparse-point DIRECTORY that lstat reports as a directory', async () => {
    await put(src, 'Cloud/sub/a.txt', 'a');
    const { readdir: realReaddir } = await import('node:fs/promises');
    const scanner = new FileScanner(undefined, {
      readdir: async (dir) =>
        dir === src
          ? asLinks(await realReaddir(dir, { withFileTypes: true }))
          : realReaddir(dir, { withFileTypes: true }),
    });

    const tree = await scanner.scan(src);
    expect(tree.has('Cloud/sub/a.txt')).toBe(true);
  });

  it('reports a FIFO/socket/device as a scan error and never deletes its backup counterpart', async () => {
    await put(src, 'pipe', 'stand-in');
    await put(dst, 'pipe', 'backup copy');
    const { readdir: realReaddir, lstat: realLstat } = await import('node:fs/promises');
    const notAFile = (st: Stats): Stats =>
      Object.assign(Object.create(Object.getPrototypeOf(st) as object) as Stats, st, {
        isFile: () => false,
        isDirectory: () => false,
        isSymbolicLink: () => false,
      });
    const scanner = new FileScanner(undefined, {
      readdir: async (dir) => asLinks(await realReaddir(dir, { withFileTypes: true })),
      lstat: async (p) => notAFile(await realLstat(p)),
    });

    const { plan } = await run(JobType.SyncOne, { scanner, deleteOrphans: true });

    expect(plan.scanErrors).toHaveLength(1);
    expect(plan.scanErrors[0]).toMatchObject({ kind: 'unsupported', relativePath: 'pipe' });
    expect(await readFile(join(dst, 'pipe'), 'utf-8')).toBe('backup copy');
  });

  const itLink = process.platform !== 'win32' ? it : it.skip;
  itLink(
    'does not follow a real symlink, records it, and never deletes beneath it on the other side',
    async () => {
      await put(root, 'elsewhere/secret.txt', 'outside the source');
      await symlink(join(root, 'elsewhere'), join(src, 'linked'));
      await put(dst, 'linked/secret.txt', 'backup of an older real folder');

      const scanner = new FileScanner();
      const tree = await scanner.scan(src);
      expect([...tree.keys()]).toEqual([]);
      expect(tree.skippedLinks).toEqual(['linked']);

      await run(JobType.SyncOne, { deleteOrphans: true });
      expect(existsSync(join(dst, 'linked', 'secret.txt'))).toBe(true);
    },
  );
});

// ── ENG-4 ───────────────────────────────────────────────────────────────────
// An empty source (an unplugged drive whose mount point still exists, a
// OneDrive folder before sign-in) made a mirror delete the whole backup.
describe('ENG-4 — an empty source never empties the destination', () => {
  it('withholds every deletion and says so', async () => {
    await put(dst, 'a.txt', 'a');
    await put(dst, 'deep/b.txt', 'b');

    const { plan } = await run(JobType.SyncOne, { deleteOrphans: true });

    expect(plan.toDelete).toEqual([]);
    expect(plan.withheldDeletes).toBe(2);
    expect(await readFile(join(dst, 'a.txt'), 'utf-8')).toBe('a');
    expect(await readFile(join(dst, 'deep', 'b.txt'), 'utf-8')).toBe('b');
  });

  it('a non-empty source still mirrors deletions', async () => {
    await put(src, 'a.txt', 'a');
    await put(dst, 'a.txt', 'a');
    await put(dst, 'orphan.txt', 'o');

    const { plan } = await run(JobType.SyncOne, { deleteOrphans: true });

    expect(plan.withheldDeletes).toBe(0);
    expect(existsSync(join(dst, 'orphan.txt'))).toBe(false);
  });
});

// ── ENG-5 ───────────────────────────────────────────────────────────────────
// A reverse copy (two-way) renamed the destination's version over the SOURCE
// file without checking that the source was still what the plan had seen.
describe('ENG-5 — a reverse copy never replaces a source file edited after planning', () => {
  const now = Math.floor(Date.now() / 1000);

  async function planTwoWay(): Promise<SyncPlan> {
    const scanner = new FileScanner();
    return new DiffCalculator().calculate(
      await scanner.scan(src),
      await scanner.scan(dst),
      JobType.SyncTwo,
      ConflictStrategy.NewerWins,
    );
  }

  it('skips the overwrite when the source changed between planning and copying', async () => {
    await put(src, 'doc.txt', 'old', now - 3600);
    await put(dst, 'doc.txt', 'newer on dest', now);
    const plan = await planTwoWay();
    expect(plan.toCopy[0]?.direction).toBe('reverse');

    await writeFile(join(src, 'doc.txt'), 'user typed this just now');
    const result = await new SyncExecutor().execute(plan, src, dst, 'run-eng5');

    expect(await readFile(join(src, 'doc.txt'), 'utf-8')).toBe('user typed this just now');
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.error).toMatch(/changed since/i);
    expect(result.filesCopied).toBe(0);
  });

  it('does not overwrite a source file that appeared after planning', async () => {
    await put(dst, 'new.txt', 'from dest');
    const plan = await planTwoWay();

    await writeFile(join(src, 'new.txt'), 'created meanwhile');
    const result = await new SyncExecutor().execute(plan, src, dst, 'run-eng5');

    expect(await readFile(join(src, 'new.txt'), 'utf-8')).toBe('created meanwhile');
    expect(result.errors).toHaveLength(1);
  });

  it('still copies when nothing changed', async () => {
    await put(src, 'doc.txt', 'old', now - 3600);
    await put(dst, 'doc.txt', 'newer on dest', now);
    await put(dst, 'only-dest.txt', 'x');
    const plan = await planTwoWay();

    const result = await new SyncExecutor().execute(plan, src, dst, 'run-eng5');

    expect(result.errors).toEqual([]);
    expect(await readFile(join(src, 'doc.txt'), 'utf-8')).toBe('newer on dest');
    expect(await readFile(join(src, 'only-dest.txt'), 'utf-8')).toBe('x');
  });
});

// ── ENG-6 (executor half) ───────────────────────────────────────────────────
describe('ENG-6 — the staged temp file is flushed to disk before it replaces anything', () => {
  it('fdatasyncs the temp file, then renames it', async () => {
    await put(src, 'a.txt', 'content');
    const calls: string[] = [];
    const { rename: realRename } = await import('node:fs/promises');
    const exec = new SyncExecutor({
      fsOps: {
        datasync: async (_h, p: string) => {
          calls.push(`sync:${isExecutorTempName(p.split(/[\\/]/).pop()!) ? 'tmp' : p}`);
        },
        rename: async (from: string, to: string) => {
          calls.push('rename');
          await realRename(from, to);
        },
      },
    });

    const result = await exec.execute(
      {
        toCopy: [
          {
            type: 'copy',
            fileInfo: { relativePath: 'a.txt', size: 7, mtime: Date.now() },
          },
        ],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      },
      src,
      dst,
      '3f2c9a1e-0000-4000-8000-000000000000',
    );

    expect(result.errors).toEqual([]);
    expect(calls).toEqual(['sync:tmp', 'rename']);
  });

  it('a failed flush aborts the file and leaves the destination untouched', async () => {
    await put(src, 'a.txt', 'new');
    await put(dst, 'a.txt', 'previous');
    const exec = new SyncExecutor({
      fsOps: {
        datasync: async () => {
          throw Object.assign(new Error('EIO: flush failed'), { code: 'EIO' });
        },
      },
    });

    const result = await exec.execute(
      {
        toCopy: [{ type: 'copy', fileInfo: { relativePath: 'a.txt', size: 3, mtime: Date.now() } }],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      },
      src,
      dst,
      'run-eng6',
    );

    expect(result.errors).toHaveLength(1);
    expect(await readFile(join(dst, 'a.txt'), 'utf-8')).toBe('previous');
    expect((await readdir(dst)).filter((n) => n.includes('.svtmp-'))).toEqual([]);
  });
});

// ── ENG-7 ───────────────────────────────────────────────────────────────────
// The temp-file pattern matched ANY `*.svtmp-<word>`, so the sweep deleted —
// and the scanner hid — user files such as `notes.svtmp-draft`.
describe('ENG-7 — only the executor’s exact staging-file shape is engine debris', () => {
  const uuidTemp = 'a.txt.svtmp-3f2c9a1e-0000-4000-8000-000000000000';

  it('matches <name>.svtmp-<uuid> only', () => {
    expect(isExecutorTempName(uuidTemp)).toBe(true);
    expect(isExecutorTempName('notes.svtmp-draft')).toBe(false);
    expect(isExecutorTempName('a.svtmp-old')).toBe(false);
    expect(isExecutorTempName('a.txt.svtmp-3f2c9a1e')).toBe(false);
  });

  it('the sweep leaves a user file named notes.svtmp-draft alone', async () => {
    await put(src, 'notes.svtmp-draft', 'my draft');
    await put(src, uuidTemp, 'stale');
    const old = Date.now() / 1000 - 7200;
    await utimes(join(src, 'notes.svtmp-draft'), old, old);
    await utimes(join(src, uuidTemp), old, old);

    const result = await sweepExecutorTempFiles(src);

    expect(result.removed).toEqual([join(src, uuidTemp)]);
    expect(await readFile(join(src, 'notes.svtmp-draft'), 'utf-8')).toBe('my draft');
  });

  it('the scanner lists notes.svtmp-draft as user data', async () => {
    await put(src, 'notes.svtmp-draft', 'my draft');
    await put(src, uuidTemp, 'stale');
    const tree = await new FileScanner().scan(src);
    expect([...tree.keys()]).toEqual(['notes.svtmp-draft']);
    expect((await lstat(join(src, uuidTemp))).isFile()).toBe(true);
  });
});
