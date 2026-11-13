// ---------------------------------------------------------------------------
// SyncVault — deleteFilesConditionally ReDoS guard tests (SEC-C6)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, mkdir, utimes, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deleteFilesConditionally } from './delete-condition.js';

describe('deleteFilesConditionally — ReDoS guard', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'syncvault-delcond-test-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('rejects a pathological regex pattern (catastrophic backtracking)', async () => {
    // `^(a+)+$` is a textbook ReDoS pattern — safe-regex2 should flag it.
    const dummy = join(tempDir, 'dummy.log');
    await writeFile(dummy, '');

    await expect(deleteFilesConditionally([dummy], { nameRegex: '^(a+)+$' })).rejects.toThrow(
      /UNSAFE_REGEX|unsafe|ReDoS/i,
    );
  });

  it('rejects another ReDoS-prone pattern with nested quantifiers', async () => {
    const dummy = join(tempDir, 'dummy.log');
    await writeFile(dummy, '');

    await expect(deleteFilesConditionally([dummy], { nameRegex: '(x+x+)+y' })).rejects.toThrow(
      /UNSAFE_REGEX|unsafe|ReDoS/i,
    );
  });

  it('accepts a benign regex pattern without throwing UNSAFE_REGEX', async () => {
    // Empty input list is fine — function should short-circuit before any
    // filesystem I/O but still validate the regex on the way in.
    await expect(
      deleteFilesConditionally([], { nameRegex: '^tmp_.*\\.log$' }),
    ).resolves.not.toThrow();
  });

  it('accepts a simple anchored pattern on a real file', async () => {
    const keeper = join(tempDir, 'keeper.txt');
    await writeFile(keeper, 'keep me');

    // Benign pattern that does NOT match — file should remain + no throw.
    const deleted = await deleteFilesConditionally([keeper], {
      nameRegex: '^\\.log$',
    });
    expect(deleted).toEqual([]);
  });

  it('accepts undefined nameRegex (no regex check path)', async () => {
    // When nameRegex is omitted, the guard is a no-op — must not throw.
    await expect(deleteFilesConditionally([], { olderThanDays: 30 })).resolves.not.toThrow();
  });

  // ── FUNC-L-11: a failed unlink on a MATCHED file must be surfaced ──────────
  describe('failed-deletion surfacing (FUNC-L-11)', () => {
    it('reports a matched file whose unlink fails via onError, not a silent skip', async () => {
      // A non-empty DIRECTORY named `old.log` matches the `\.log$` name
      // condition (stat succeeds), but `fs.unlink` on a directory rejects
      // (EPERM / EISDIR / ENOTEMPTY) — a portable way to force a deletion
      // failure on a matched entry without spying on the ESM fs module.
      const target = join(tempDir, 'old.log');
      await mkdir(target, { recursive: true });
      await writeFile(join(target, 'inner'), 'x');

      const errors: Array<{ path: string; message: string }> = [];
      const deleted = await deleteFilesConditionally([target], {
        nameRegex: '\\.log$',
        onError: (e) => errors.push(e),
      });

      // The entry matched but could NOT be deleted → it must NOT be reported
      // as deleted, and the failure must be surfaced.
      expect(deleted).not.toContain(target);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.path).toBe(target);
      expect(errors[0]?.message).toMatch(/EPERM|EISDIR|ENOTEMPTY|operation not permitted/i);
    });

    it('does not surface an error for a file that simply did not match', async () => {
      const f = join(tempDir, 'keep.txt');
      await writeFile(f, 'data');

      const errors: Array<{ path: string; message: string }> = [];
      const deleted = await deleteFilesConditionally([f], {
        nameRegex: '\\.log$', // does not match keep.txt
        onError: (e) => errors.push(e),
      });

      expect(deleted).toEqual([]);
      expect(errors).toHaveLength(0);
    });
  });
});

// Review 2026-11-12 #6 (owner decision R3 #6): the set conditions are ANDed,
// 0 or less is "not set", the name pattern ignores case on Windows, and the
// caller can put each file somewhere (the undo trash) instead of unlinking it.
describe('deleteFilesConditionally — semantics (review 2026-11-12 #6)', () => {
  let dir: string;
  const DAY = 24 * 60 * 60 * 1000;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syncvault-delcond-and-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function file(name: string, ageDays: number, bytes = 'x'): Promise<string> {
    const p = join(dir, name);
    await writeFile(p, bytes);
    const t = new Date(Date.now() - ageDays * DAY);
    await utimes(p, t, t);
    return p;
  }

  async function exists(p: string): Promise<boolean> {
    return access(p).then(
      () => true,
      () => false,
    );
  }

  it('deletes only the files that meet EVERY set condition', async () => {
    const oldPdf = await file('old.pdf', 40);
    const oldTmp = await file('old.tmp', 40);
    const newTmp = await file('new.tmp', 1);

    const deleted = await deleteFilesConditionally([oldPdf, oldTmp, newTmp], {
      olderThanDays: 30,
      nameRegex: '\\.tmp$',
    });

    expect(deleted).toEqual([oldTmp]);
    expect(await exists(oldPdf)).toBe(true);
    expect(await exists(newTmp)).toBe(true);
    expect(await exists(oldTmp)).toBe(false);
  });

  it('treats 0 (or less) as "not set", never as "every file"', async () => {
    const a = await file('a.txt', 2, 'some bytes');
    const b = await file('b.tmp', 2, 'some bytes');

    expect(await deleteFilesConditionally([a, b], { largerThanKb: 0 })).toEqual([]);
    expect(await deleteFilesConditionally([a, b], { olderThanDays: -1 })).toEqual([]);
    expect(await exists(a)).toBe(true);

    const deleted = await deleteFilesConditionally([a, b], {
      olderThanDays: 0,
      nameRegex: '\\.tmp$',
    });
    expect(deleted).toEqual([b]);
    expect(await exists(a)).toBe(true);
  });

  it('deletes nothing when no condition is set', async () => {
    const a = await file('a.txt', 400);
    expect(await deleteFilesConditionally([a], {})).toEqual([]);
    expect(await exists(a)).toBe(true);
  });

  it('matches the name pattern without regard to case when asked (Windows)', async () => {
    const upper = await file('X.TMP', 1);
    expect(await deleteFilesConditionally([upper], { nameRegex: '\\.tmp$' })).toEqual([]);
    expect(
      await deleteFilesConditionally([upper], { nameRegex: '\\.tmp$', ignoreCase: true }),
    ).toEqual([upper]);
  });

  it('hands each matched file to `remove` instead of unlinking it', async () => {
    const t = await file('a.tmp', 1);
    const removed: string[] = [];
    const deleted = await deleteFilesConditionally([t], {
      nameRegex: '\\.tmp$',
      remove: async (p) => {
        removed.push(p);
      },
    });
    expect(deleted).toEqual([t]);
    expect(removed).toEqual([t]);
    // `remove` decided what happens to it; nothing else touched the file.
    expect(await exists(t)).toBe(true);
  });
});

describe('deleteFilesConditionally — cancellation (CORE-9)', () => {
  it('throws WORKFLOW_ABORTED before touching a file once the signal aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      deleteFilesConditionally(['/nonexistent/a.txt'], {
        olderThanDays: 0,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_ABORTED' });
  });
});
