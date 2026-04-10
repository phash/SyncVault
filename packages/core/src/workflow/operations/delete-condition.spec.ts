// ---------------------------------------------------------------------------
// SyncVault — deleteFilesConditionally ReDoS guard tests (SEC-C6)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
});
