// ---------------------------------------------------------------------------
// Review 2026-11-12 — legacy SyncExecutor on real folders. Every case asserts
// what is ON DISK afterwards, not only the counters.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import {
  mkdtemp,
  rm,
  mkdir,
  writeFile,
  readFile,
  readdir,
  chmod,
  stat,
  rename as fsRename,
  appendFile,
  copyFile as fsCopyFile,
  symlink,
} from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { SyncExecutor } from './sync-executor.js';
import type { SyncCopyAction, SyncPlan } from '../models/types.js';

let root: string;
let src: string;
let dst: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sv-exec-review-'));
  src = join(root, 'src');
  dst = join(root, 'dst');
  await mkdir(src);
  await mkdir(dst);
});

afterEach(async () => {
  // Read-only files and folders must not stop the cleanup.
  await chmodTree(root).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

async function chmodTree(dir: string): Promise<void> {
  await chmod(dir, 0o755).catch(() => undefined);
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await chmodTree(p);
    else if (e.isFile()) await chmod(p, 0o644).catch(() => undefined);
  }
}

async function put(base: string, rel: string, content: string): Promise<void> {
  const p = join(base, rel);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, content);
}

function copyAction(rel: string, size: number, direction?: 'forward' | 'reverse'): SyncCopyAction {
  return {
    type: 'copy',
    sourcePath: rel,
    destPath: rel,
    fileInfo: { relativePath: rel, size, mtime: Date.now() },
    ...(direction ? { direction } : {}),
  };
}

function plan(...toCopy: SyncCopyAction[]): SyncPlan {
  return { toCopy, toDelete: [], toSkip: [], conflicts: [] };
}

async function leftovers(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true })).filter((n) => String(n).includes('.svtmp-'));
}

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

// ── #6 ──────────────────────────────────────────────────────────────────────
// The staged temp inherits the source's read-only attribute; the 'r+' open
// for the ENG-6 flush then failed with EACCES / EPERM on every run.
describe.skipIf(isRoot)('#6 — a read-only source file is copied', () => {
  it('copies it forward and keeps the destination read-only', async () => {
    await put(src, 'final.pdf', 'final version');
    await chmod(join(src, 'final.pdf'), 0o444);

    const result = await new SyncExecutor({ undoDir: join(root, 'undo') }).execute(
      plan(copyAction('final.pdf', 13)),
      src,
      dst,
      'run-ro',
    );

    expect(result.errors).toEqual([]);
    expect(result.filesCopied).toBe(1);
    expect(await readFile(join(dst, 'final.pdf'), 'utf-8')).toBe('final version');
    expect((await stat(join(dst, 'final.pdf'))).mode & 0o200).toBe(0);
    expect(await leftovers(dst)).toEqual([]);
  });

  it('replaces a read-only destination from an earlier run (old one goes to undo)', async () => {
    await put(src, 'final.pdf', 'version two!!');
    await chmod(join(src, 'final.pdf'), 0o444);
    await put(dst, 'final.pdf', 'version one');
    await chmod(join(dst, 'final.pdf'), 0o444);

    const result = await new SyncExecutor({ undoDir: join(root, 'undo') }).execute(
      plan(copyAction('final.pdf', 13)),
      src,
      dst,
      'run-ro2',
    );

    expect(result.errors).toEqual([]);
    expect(await readFile(join(dst, 'final.pdf'), 'utf-8')).toBe('version two!!');
    expect(await readFile(join(root, 'undo', 'run-ro2', 'final.pdf'), 'utf-8')).toBe('version one');
  });

  it('copies a read-only file in the reverse direction too', async () => {
    await put(dst, 'only-dest.txt', 'from the NAS');
    await chmod(join(dst, 'only-dest.txt'), 0o444);

    const result = await new SyncExecutor().execute(
      plan(copyAction('only-dest.txt', 12, 'reverse')),
      src,
      dst,
      'run-ro3',
    );

    expect(result.errors).toEqual([]);
    expect(await readFile(join(src, 'only-dest.txt'), 'utf-8')).toBe('from the NAS');
    expect(await leftovers(src)).toEqual([]);
  });

  it('makes the temp writable before the flush and read-only again before the rename', async () => {
    await put(src, 'a.txt', 'abc');
    await chmod(join(src, 'a.txt'), 0o444);
    const calls: string[] = [];
    const exec = new SyncExecutor({
      fsOps: {
        chmod: async (h, mode) => {
          calls.push(`chmod:${(mode & 0o200) !== 0 ? 'w' : 'ro'}`);
          await h.chmod(mode);
        },
        datasync: async () => {
          calls.push('datasync');
        },
        rename: async (from, to) => {
          if (from.includes('.svtmp-')) calls.push('rename');
          await fsRename(from, to);
        },
      },
    });
    const result = await exec.execute(plan(copyAction('a.txt', 3)), src, dst, 'run-ro4');
    expect(result.errors).toEqual([]);
    expect(calls).toEqual(['chmod:w', 'datasync', 'chmod:ro', 'rename']);
  });

  it('a failing chmod is a loud per-file error; nothing lands, no temp is left', async () => {
    await put(src, 'a.txt', 'abc');
    await chmod(join(src, 'a.txt'), 0o444);
    const exec = new SyncExecutor({
      fsOps: {
        chmod: async () => {
          throw Object.assign(new Error('EPERM: chmod'), { code: 'EPERM' });
        },
      },
    });
    const result = await exec.execute(plan(copyAction('a.txt', 3)), src, dst, 'run-ro5');
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.error).toMatch(/EPERM/);
    expect(await readdir(dst)).toEqual([]);
  });
});

// ── #6 follow-up (security review): mode changes act on a handle ────────────
// chmod(path) followed a link planted at the temp's name between the copy and
// the chmod: a privileged service made a file outside the job writable.
describe.skipIf(isRoot || process.platform === 'win32')(
  '#6 follow-up — the staged temp is changed through a handle, never through its name',
  () => {
    let outside: string;
    beforeEach(async () => {
      outside = join(root, 'outside.txt');
      await writeFile(outside, 'not yours');
      await chmod(outside, 0o444);
      await put(src, 'a.txt', 'abc');
      await chmod(join(src, 'a.txt'), 0o444);
    });

    /** utimes runs right before the flush: swap the temp there. */
    function swapTempBeforeFlush(how: 'symlink' | 'hardlink') {
      return async (p: string, atime: Date, mtime: Date): Promise<void> => {
        await fs.promises.utimes(p, atime, mtime);
        if (!p.includes('.svtmp-')) return;
        await rm(p, { force: true });
        if (how === 'symlink') await symlink(outside, p);
        else await fs.promises.link(outside, p);
      };
    }

    for (const how of ['symlink', 'hardlink'] as const) {
      it(`a temp swapped for a ${how} to an outside file: its mode stays, the file fails`, async () => {
        const result = await new SyncExecutor({
          fsOps: { utimes: swapTempBeforeFlush(how) },
        }).execute(plan(copyAction('a.txt', 3)), src, dst, `run-swap-${how}`);

        expect(result.filesCopied).toBe(0);
        expect(result.errors).toHaveLength(1);
        expect((await stat(outside)).mode & 0o777).toBe(0o444);
        expect(await readFile(outside, 'utf-8')).toBe('not yours');
        await expect(stat(join(dst, 'a.txt'))).rejects.toThrow();
      });
    }

    it('never carries setuid / setgid / sticky over into the destination', async () => {
      await put(src, 'tool', '#!/bin/sh\n');
      await chmod(join(src, 'tool'), 0o6755);
      const result = await new SyncExecutor().execute(
        plan(copyAction('tool', 10)),
        src,
        dst,
        'run-setid',
      );
      expect(result.errors).toEqual([]);
      expect((await stat(join(dst, 'tool'))).mode & 0o7777).toBe(0o755);
    });
  },
);

// ── fix-up of run 3: a temp the executor could not remove is reported ──────
// The catch path's rm(tmp) failing on a lock left the temp behind after a run
// that ended normally — and only interrupted runs were queued for the sweep.
describe('a staging file the executor could not remove is reported', () => {
  it('emits temp-left-behind with the temp path; the destination is untouched', async () => {
    await put(src, 'a.txt', 'new');
    await put(dst, 'a.txt', 'previous');
    const left: string[] = [];
    const exec = new SyncExecutor({
      fsOps: {
        datasync: async () => {
          throw Object.assign(new Error('EIO: flush failed'), { code: 'EIO' });
        },
        removeTemp: async () => {
          throw Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' });
        },
      },
    });
    exec.on('temp-left-behind', (e: { path: string }) => left.push(e.path));

    const result = await exec.execute(plan(copyAction('a.txt', 3)), src, dst, 'run-left');

    expect(result.errors).toHaveLength(1);
    expect(left).toHaveLength(1);
    expect(left[0]).toContain('.svtmp-');
    expect(await readFile(join(dst, 'a.txt'), 'utf-8')).toBe('previous');
  });

  it('says nothing when the temp is removed', async () => {
    await put(src, 'a.txt', 'new');
    const left: string[] = [];
    const exec = new SyncExecutor({
      fsOps: {
        datasync: async () => {
          throw Object.assign(new Error('EIO: flush failed'), { code: 'EIO' });
        },
      },
    });
    exec.on('temp-left-behind', (e: { path: string }) => left.push(e.path));
    await exec.execute(plan(copyAction('a.txt', 3)), src, dst, 'run-clean');
    expect(left).toEqual([]);
    expect(await leftovers(dst)).toEqual([]);
  });
});

// ── #103 ────────────────────────────────────────────────────────────────────
// verifyAfterWrite compared the staged copy with the SCAN-time size, so a
// file that grew between scan and copy (a log, a mailbox) failed every run.
describe('#103 — verify-after-write judges the bytes against the source at copy time', () => {
  it('a file that grew since the scan is copied whole', async () => {
    await put(src, 'app.log', 'line one\n'); // 9 bytes, plan still says 5
    const exec = new SyncExecutor({ verifyAfterWrite: true });
    const result = await exec.execute(plan(copyAction('app.log', 5)), src, dst, 'run-grow');
    expect(result.errors).toEqual([]);
    expect(result.filesCopied).toBe(1);
    expect(result.bytesTotal).toBe(9);
    expect(await readFile(join(dst, 'app.log'), 'utf-8')).toBe('line one\n');
  });

  it('a file that shrank since the scan is copied too', async () => {
    await put(src, 'app.log', 'abc');
    const exec = new SyncExecutor({ verifyAfterWrite: true });
    const result = await exec.execute(plan(copyAction('app.log', 8)), src, dst, 'run-shrink');
    expect(result.errors).toEqual([]);
    expect(await readFile(join(dst, 'app.log'), 'utf-8')).toBe('abc');
  });

  it('a real short write is still refused and the old destination stays', async () => {
    await put(src, 'a.txt', 'hello world');
    await put(dst, 'a.txt', 'previous good version');
    const undoEvents: unknown[] = [];
    const exec = new SyncExecutor({
      undoDir: join(root, 'undo'),
      verifyAfterWrite: true,
      fsOps: {
        copyFile: async (_from, to) => {
          await writeFile(to, 'hel', { flag: 'wx' });
        },
      },
    });
    exec.on('undo-backup-created', (e) => undoEvents.push(e));
    const result = await exec.execute(plan(copyAction('a.txt', 11)), src, dst, 'run-short');
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.error).toMatch(/verification failed/);
    expect(await readFile(join(dst, 'a.txt'), 'utf-8')).toBe('previous good version');
    expect(undoEvents).toEqual([]);
    expect(await leftovers(dst)).toEqual([]);
  });

  it('a file that keeps changing during the copy is a clear error, old destination kept', async () => {
    await put(src, 'mail.pst', 'v1');
    await put(dst, 'mail.pst', 'old copy');
    const exec = new SyncExecutor({
      verifyAfterWrite: true,
      fsOps: {
        copyFile: async (from, to, mode) => {
          await fsCopyFile(from, to, mode);
          await appendFile(from, '+more');
        },
      },
    });
    const result = await exec.execute(plan(copyAction('mail.pst', 2)), src, dst, 'run-busy');
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.error).toMatch(/changed while it was being copied/);
    expect(result.errors[0]!.error).not.toMatch(/verification failed/);
    expect(await readFile(join(dst, 'mail.pst'), 'utf-8')).toBe('old copy');
    expect(await leftovers(dst)).toEqual([]);
  });

  it('a file that changed once during the copy is copied again and lands complete', async () => {
    await put(src, 'mail.pst', 'v1');
    let appended = false;
    const exec = new SyncExecutor({
      verifyAfterWrite: true,
      fsOps: {
        copyFile: async (from, to, mode) => {
          await fsCopyFile(from, to, mode);
          if (!appended) {
            appended = true;
            await appendFile(from, '+more');
          }
        },
      },
    });
    const result = await exec.execute(plan(copyAction('mail.pst', 2)), src, dst, 'run-once');
    expect(result.errors).toEqual([]);
    expect(await readFile(join(dst, 'mail.pst'), 'utf-8')).toBe('v1+more');
  });
});

// ── #2 ──────────────────────────────────────────────────────────────────────
// The write side was link-hardened, the read side was not: a folder swapped
// for a link between scan and copy made the (possibly privileged) engine copy
// a file from outside the job's source into the destination.
const posix = process.platform !== 'win32';
describe.skipIf(!posix)('#2 — the copy never reads through a link planted after the scan', () => {
  let outside: string;
  beforeEach(async () => {
    outside = join(root, 'outside');
    await put(outside, 'f.xlsx', 'ADMIN ONLY');
  });

  it('refuses a source folder swapped for a link to outside', async () => {
    await put(src, 'x/f.xlsx', 'dummy-bytes');
    // Scan happened; now the folder is swapped for a link.
    await rm(join(src, 'x'), { recursive: true });
    await symlink(outside, join(src, 'x'));

    const result = await new SyncExecutor({ verifyAfterWrite: true }).execute(
      plan(copyAction('x/f.xlsx', 10)),
      src,
      dst,
      'run-link-dir',
    );
    expect(result.filesCopied).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.error).toMatch(/leaves the folder it is read from/);
    await expect(readFile(join(dst, 'x', 'f.xlsx'), 'utf-8')).rejects.toThrow();
  });

  it('refuses a source file swapped for a link', async () => {
    await symlink(join(outside, 'f.xlsx'), join(src, 'f.xlsx'));
    const result = await new SyncExecutor().execute(
      plan(copyAction('f.xlsx', 10)),
      src,
      dst,
      'run-link-leaf',
    );
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.error).toMatch(/read through a symbolic link/);
    expect(await readdir(dst)).toEqual([]);
  });

  it('refuses a link planted in the destination for a reverse copy', async () => {
    await symlink(outside, join(dst, 'x'));
    const result = await new SyncExecutor().execute(
      plan(copyAction('x/f.xlsx', 10, 'reverse')),
      src,
      dst,
      'run-link-rev',
    );
    expect(result.errors).toHaveLength(1);
    expect(await readdir(src)).toEqual([]);
  });
});

// ── #198 ────────────────────────────────────────────────────────────────────
// `.svtmp-<runId>` added 43 characters to the name, so a file whose name was
// longer than ~212 characters could never be staged (ENAMETOOLONG).
describe('#198 — a file with a very long name is copied', () => {
  const RUN = '0b9d6a3c-1f2e-4c5d-8e7f-1234567890ab';
  const longName = `${'b'.repeat(230)}.txt`;

  it('forward', async () => {
    await put(src, longName, 'long');
    const result = await new SyncExecutor({ verifyAfterWrite: true }).execute(
      plan(copyAction(longName, 4)),
      src,
      dst,
      RUN,
    );
    expect(result.errors).toEqual([]);
    expect(await readFile(join(dst, longName), 'utf-8')).toBe('long');
    expect(await leftovers(dst)).toEqual([]);
  });

  it('reverse, over an existing file', async () => {
    await put(dst, longName, 'from dest');
    await put(src, longName, 'old');
    const result = await new SyncExecutor({ undoDir: join(root, 'undo') }).execute(
      plan(copyAction(longName, 9, 'reverse')),
      src,
      dst,
      RUN,
    );
    expect(result.errors).toEqual([]);
    expect(await readFile(join(src, longName), 'utf-8')).toBe('from dest');
    expect(await leftovers(src)).toEqual([]);
  });
});

// ── #199 ────────────────────────────────────────────────────────────────────
// Windows antivirus opens a freshly closed file without delete sharing; the
// single rename then failed with EPERM, the old version made a round trip
// through the undo trash and the file failed for this run.
describe('#199 — a transient rename lock on Windows is retried', () => {
  const eperm = (): Error =>
    Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });

  function lockedRename(
    times: number,
    code = 'EPERM',
  ): {
    rename: (from: string, to: string) => Promise<void>;
    tempCalls: () => number;
  } {
    let tempCalls = 0;
    return {
      rename: async (from, to) => {
        if (from.includes('.svtmp-')) {
          tempCalls++;
          if (tempCalls <= times) {
            throw code === 'EPERM' ? eperm() : Object.assign(new Error(code), { code });
          }
        }
        await fsRename(from, to);
      },
      tempCalls: () => tempCalls,
    };
  }

  async function runWith(
    rename: (from: string, to: string) => Promise<void>,
    platform: NodeJS.Platform,
    signal?: AbortSignal,
  ): Promise<{ result: Awaited<ReturnType<SyncExecutor['execute']>>; events: string[] }> {
    await put(src, 'a.txt', 'new bytes');
    await put(dst, 'a.txt', 'old');
    const events: string[] = [];
    const exec = new SyncExecutor({
      undoDir: join(root, 'undo'),
      platform,
      renameRetryDelaysMs: [0, 0, 0, 0, 0],
      fsOps: { rename },
    });
    exec.on('undo-backup-created', () => events.push('created'));
    exec.on('undo-backup-restored', () => events.push('restored'));
    const result = await exec.execute(
      plan(copyAction('a.txt', 9)),
      src,
      dst,
      'run-av',
      undefined,
      signal,
    );
    return { result, events };
  }

  it('commits after two EPERM answers (win32)', async () => {
    const lock = lockedRename(2);
    const { result, events } = await runWith(lock.rename, 'win32');
    expect(result.errors).toEqual([]);
    expect(result.filesCopied).toBe(1);
    expect(await readFile(join(dst, 'a.txt'), 'utf-8')).toBe('new bytes');
    expect(events).toEqual(['created']);
    expect(lock.tempCalls()).toBe(3);
  });

  it('gives up after the last retry and rolls back as before', async () => {
    const lock = lockedRename(99);
    const { result, events } = await runWith(lock.rename, 'win32');
    expect(result.errors).toHaveLength(1);
    expect(await readFile(join(dst, 'a.txt'), 'utf-8')).toBe('old');
    expect(events).toEqual(['restored']);
    expect(lock.tempCalls()).toBe(6);
  });

  it('does not retry off Windows', async () => {
    const lock = lockedRename(1);
    const { result } = await runWith(lock.rename, 'linux');
    expect(result.errors).toHaveLength(1);
    expect(lock.tempCalls()).toBe(1);
  });

  it('does not retry ENOENT', async () => {
    const lock = lockedRename(1, 'ENOENT');
    const { result } = await runWith(lock.rename, 'win32');
    expect(result.errors).toHaveLength(1);
    expect(lock.tempCalls()).toBe(1);
  });

  it('stops retrying once the run is cancelled', async () => {
    const ctrl = new AbortController();
    let tempCalls = 0;
    const rename = async (from: string, to: string): Promise<void> => {
      if (from.includes('.svtmp-')) {
        tempCalls++;
        ctrl.abort();
        throw eperm();
      }
      await fsRename(from, to);
    };
    const { result } = await runWith(rename, 'win32', ctrl.signal);
    expect(tempCalls).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(await readFile(join(dst, 'a.txt'), 'utf-8')).toBe('old');
  });
  // A cancel stops new work; it must not cut short the restore of the
  // original that was already moved into the undo trash.
  it('restores the original with the full retry schedule after a cancel', async () => {
    const ctrl = new AbortController();
    let restoreCalls = 0;
    const rename = async (from: string, to: string): Promise<void> => {
      if (from.includes('.svtmp-')) {
        ctrl.abort();
        throw eperm();
      }
      if (to.endsWith('a.txt') && from.includes(join(root, 'undo'))) {
        restoreCalls++;
        if (restoreCalls <= 2) throw eperm();
      }
      await fsRename(from, to);
    };
    const { result, events } = await runWith(rename, 'win32', ctrl.signal);
    expect(result.errors).toHaveLength(1);
    expect(restoreCalls).toBe(3);
    expect(await readFile(join(dst, 'a.txt'), 'utf-8')).toBe('old');
    expect(events).toEqual(['restored']);
  });
});

// ── #28 ─────────────────────────────────────────────────────────────────────
// Each copied file re-canonicalised every allowed root four times (plus the
// leaf and the write root) — about forty blocking realpaths per file.
describe('#28 — the path checks of one run resolve the roots once', () => {
  it('stays well below one realpath per root per check', async () => {
    const roots = ['r1', 'r2', 'r3', 'r4', 'r5'].map((r) => join(root, r));
    for (const r of roots) await mkdir(r);
    const actions: SyncCopyAction[] = [];
    for (let i = 0; i < 50; i++) {
      await put(src, `sub/f${i}.txt`, 'x');
      actions.push(copyAction(`sub/f${i}.txt`, 1));
    }
    const spy = vi.spyOn(fs.realpathSync, 'native');
    try {
      const result = await new SyncExecutor({ allowedRoots: [...roots, src, dst] }).execute(
        plan(...actions),
        src,
        dst,
        'run-perf',
      );
      expect(result.errors).toEqual([]);
      expect(result.filesCopied).toBe(50);
      // 5 checks per file (read + 4 write), one parent realpath each, plus
      // the roots once. Before: ~10 per check.
      expect(spy.mock.calls.length).toBeLessThanOrEqual(50 * 6 + 20);
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(join(dst, 'sub', 'f49.txt'), 'utf-8')).toBe('x');
  });
});

// ── Review 2026-11-12 #25 ───────────────────────────────────────────────────
// The temp file's path was checked once more, although it sits in the
// canonical folder the check before it returned. On a NAS each check is a
// blocking realpath + lstat on the main thread.
describe('#25 (review 2026-11-12) — four blocking path checks per copied file', () => {
  it('makes one read and three write checks per file, not one more for the temp', async () => {
    const actions: SyncCopyAction[] = [];
    for (let i = 0; i < 50; i++) {
      await put(src, `sub/f${i}.txt`, 'x');
      actions.push(copyAction(`sub/f${i}.txt`, 1));
    }
    const realpaths = vi.spyOn(fs.realpathSync, 'native');
    const lstats = vi.spyOn(fs, 'lstatSync');
    try {
      const result = await new SyncExecutor({ allowedRoots: [src, dst] }).execute(
        plan(...actions),
        src,
        dst,
        'run-perf-25',
      );
      expect(result.errors).toEqual([]);
      expect(result.filesCopied).toBe(50);
      expect(realpaths.mock.calls.length).toBeLessThanOrEqual(50 * 4 + 10);
      expect(lstats.mock.calls.length).toBeLessThanOrEqual(50 * 4 + 10);
    } finally {
      realpaths.mockRestore();
      lstats.mockRestore();
    }
    expect(await readFile(join(dst, 'sub', 'f49.txt'), 'utf-8')).toBe('x');
  });

  it('a link planted at the temp name is removed, its target untouched', async () => {
    await put(src, 'a.txt', 'new');
    const outside = join(root, 'outside.txt');
    await writeFile(outside, 'outside');
    await symlink(outside, join(dst, `a.txt.svtmp-run-link`));
    const result = await new SyncExecutor({ allowedRoots: [src, dst] }).execute(
      plan(copyAction('a.txt', 3)),
      src,
      dst,
      'run-link',
    );
    expect(result.errors).toEqual([]);
    expect(await readFile(join(dst, 'a.txt'), 'utf-8')).toBe('new');
    expect(await readFile(outside, 'utf-8')).toBe('outside');
  });
});

// ── Review 2026-11-12 #172 ──────────────────────────────────────────────────
// A destination that refuses timestamps (a CIFS or FUSE mount on Linux): the
// failed utimes was swallowed, every copy landed with mtime = now, and every
// later run copied the whole tree again — green, without a word.
describe('#172 (review 2026-11-12) — a destination that does not keep modification times', () => {
  it('copies every file, and says once how many kept no modification time', async () => {
    for (const rel of ['a.txt', 'b.txt', 'c.txt']) await put(src, rel, rel);
    const eperm = Object.assign(new Error('EPERM: operation not permitted, utime'), {
      code: 'EPERM',
    });
    const result = await new SyncExecutor({
      fsOps: { utimes: () => Promise.reject(eperm) },
    }).execute(
      plan(copyAction('a.txt', 5), copyAction('b.txt', 5), copyAction('c.txt', 5)),
      src,
      dst,
      'run-utimes',
    );
    expect(result.errors).toEqual([]);
    expect(result.filesCopied).toBe(3);
    for (const rel of ['a.txt', 'b.txt', 'c.txt']) {
      expect(await readFile(join(dst, rel), 'utf-8')).toBe(rel);
    }
    expect(result.timestampsNotKept).toMatchObject({ count: 3, code: 'EPERM' });
    expect(['a.txt', 'b.txt', 'c.txt']).toContain(result.timestampsNotKept?.firstPath);
  });

  it('reports nothing when the destination keeps them', async () => {
    await put(src, 'a.txt', 'a');
    const result = await new SyncExecutor().execute(
      plan(copyAction('a.txt', 1)),
      src,
      dst,
      'run-ok',
    );
    expect(result.errors).toEqual([]);
    expect(result.timestampsNotKept).toBeUndefined();
  });
});

// ── #9 (executor safety net) ────────────────────────────────────────────────
describe('#9 — two copies onto one Windows name in one run', () => {
  it('runs the first and refuses the second', async () => {
    await put(src, 'Rechnung.pdf', 'A');
    await put(src, 'rechnung.pdf', 'B');
    const result = await new SyncExecutor({ platform: 'win32', concurrency: 4 }).execute(
      plan(copyAction('Rechnung.pdf', 1), copyAction('rechnung.pdf', 1)),
      src,
      dst,
      'run-twins',
    );
    expect(result.filesCopied).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.path).toBe('rechnung.pdf');
    expect(result.errors[0]!.error).toMatch(/upper\/lower case/);
    expect(await readdir(dst)).toEqual(['Rechnung.pdf']);
  });
});

// ── #95 ─────────────────────────────────────────────────────────────────────
// A user who can write the destination swapped the file for a link between
// the lstat in backupIfExists and the rename into the undo trash. The link
// landed in <data>\undo-trash, and the service refused to start from then on.
describe('#95 — the undo trash never keeps a link', () => {
  async function linksBelow(dir: string): Promise<string[]> {
    const found: string[] = [];
    let names: string[];
    try {
      names = (await readdir(dir, { recursive: true })).map(String);
    } catch {
      return found;
    }
    for (const name of names) {
      if ((await fs.promises.lstat(join(dir, name))).isSymbolicLink()) found.push(name);
    }
    return found;
  }

  /** rename that swaps the source for a link right before moving it to the trash. */
  function swapToLinkOnTrashMove(undoDir: string, outside: string) {
    return async (from: string, to: string): Promise<void> => {
      if (to.startsWith(undoDir)) {
        await rm(from, { force: true });
        await symlink(outside, from);
      }
      await fsRename(from, to);
    };
  }

  it('an overwrite reports the file and keeps no link in the trash', async () => {
    const undoDir = join(root, 'undo');
    const outside = join(root, 'outside.txt');
    await writeFile(outside, 'someone else');
    await put(src, 'a.txt', 'new');
    await put(dst, 'a.txt', 'old');
    const moved: unknown[] = [];
    const exec = new SyncExecutor({
      undoDir,
      fsOps: { rename: swapToLinkOnTrashMove(undoDir, outside) },
    });
    exec.on('undo-backup-moved', (e) => moved.push(e));

    const result = await exec.execute(plan(copyAction('a.txt', 3)), src, dst, 'run-link');

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.error).toMatch(/symbolic link/);
    expect(moved).toEqual([]);
    expect(await linksBelow(undoDir)).toEqual([]);
    expect(await readFile(outside, 'utf-8')).toBe('someone else');
    // Not overwritten: what the user put there is still there.
    expect((await fs.promises.lstat(join(dst, 'a.txt'))).isSymbolicLink()).toBe(true);
  });

  it('a delete reports the file and keeps no link in the trash', async () => {
    const undoDir = join(root, 'undo');
    const outside = join(root, 'outside.txt');
    await writeFile(outside, 'someone else');
    await put(dst, 'gone.txt', 'old');
    const moved: unknown[] = [];
    const exec = new SyncExecutor({
      undoDir,
      fsOps: { rename: swapToLinkOnTrashMove(undoDir, outside) },
    });
    exec.on('undo-backup-moved', (e) => moved.push(e));

    const result = await exec.execute(
      {
        toCopy: [],
        toDelete: [
          {
            type: 'delete',
            destPath: 'gone.txt',
            fileInfo: { relativePath: 'gone.txt', size: 3, mtime: Date.now() },
          },
        ],
        toSkip: [],
        conflicts: [],
      },
      src,
      dst,
      'run-link-del',
    );

    expect(result.errors).toHaveLength(1);
    expect(moved).toEqual([]);
    expect(await linksBelow(undoDir)).toEqual([]);
    expect(await readFile(outside, 'utf-8')).toBe('someone else');
  });
});
