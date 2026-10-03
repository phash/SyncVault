// ---------------------------------------------------------------------------
// SyncVault — deleteFilesConditionally ReDoS guard tests (SEC-C6)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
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
