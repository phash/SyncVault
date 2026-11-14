import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtemp,
  rm,
  mkdir,
  writeFile,
  readFile,
  access,
  readdir,
  stat,
  utimes,
  symlink,
  lstat,
  truncate,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type {
  SyncPlan,
  SyncCopyAction,
  SyncDeleteAction,
  FileInfo,
  SyncProgress,
} from '../models/types.js';
import { SyncExecutor, BIG_FILE_BYTES } from './sync-executor.js';

describe('SyncExecutor', () => {
  let tempDir: string;
  let sourceDir: string;
  let destDir: string;
  let undoDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'syncvault-exec-test-'));
    sourceDir = join(tempDir, 'source');
    destDir = join(tempDir, 'dest');
    undoDir = join(tempDir, 'undo');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(destDir, { recursive: true });
    await mkdir(undoDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  async function createSourceFile(relativePath: string, content = ''): Promise<void> {
    const fullPath = join(sourceDir, ...relativePath.split('/'));
    await mkdir(join(fullPath, '..'), { recursive: true });
    await writeFile(fullPath, content, 'utf-8');
  }

  async function createDestFile(relativePath: string, content = ''): Promise<void> {
    const fullPath = join(destDir, ...relativePath.split('/'));
    await mkdir(join(fullPath, '..'), { recursive: true });
    await writeFile(fullPath, content, 'utf-8');
  }

  async function fileExists(filePath: string): Promise<boolean> {
    try {
      await access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  function makeFileInfo(relativePath: string, size = 0, mtime = Date.now()): FileInfo {
    return { relativePath, size, mtime };
  }

  function makeCopyAction(relativePath: string, size = 0): SyncCopyAction {
    return {
      type: 'copy',
      sourcePath: relativePath,
      destPath: relativePath,
      fileInfo: makeFileInfo(relativePath, size),
    };
  }

  function makeDeleteAction(relativePath: string, size = 0): SyncDeleteAction {
    return {
      type: 'delete',
      destPath: relativePath,
      fileInfo: makeFileInfo(relativePath, size),
    };
  }

  function emptyPlan(): SyncPlan {
    return { toCopy: [], toDelete: [], toSkip: [], conflicts: [] };
  }

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------

  it('should return SyncResult with all zeros for an empty plan', async () => {
    const executor = new SyncExecutor();
    const result = await executor.execute(emptyPlan(), sourceDir, destDir, 'run-empty');

    expect(result.runId).toBe('run-empty');
    expect(result.filesCopied).toBe(0);
    expect(result.filesDeleted).toBe(0);
    expect(result.filesSkipped).toBe(0);
    expect(result.errors).toHaveLength(0);
    expect(result.bytesTotal).toBe(0);
    expect(result.startedAt).toBeLessThanOrEqual(result.finishedAt);
  });

  it('should copy new files to the destination', async () => {
    await createSourceFile('hello.txt', 'hello world');
    await createSourceFile('data.json', '{"key":"value"}');

    const plan: SyncPlan = {
      toCopy: [
        makeCopyAction('hello.txt', Buffer.byteLength('hello world')),
        makeCopyAction('data.json', Buffer.byteLength('{"key":"value"}')),
      ],
      toDelete: [],
      toSkip: [],
      conflicts: [],
    };

    const executor = new SyncExecutor();
    const result = await executor.execute(plan, sourceDir, destDir, 'run-copy');

    expect(result.filesCopied).toBe(2);
    expect(result.errors).toHaveLength(0);

    const helloContent = await readFile(join(destDir, 'hello.txt'), 'utf-8');
    expect(helloContent).toBe('hello world');

    const dataContent = await readFile(join(destDir, 'data.json'), 'utf-8');
    expect(dataContent).toBe('{"key":"value"}');
  });

  it('should create nested directories when copying files', async () => {
    await createSourceFile('a/b/c/deep.txt', 'deep content');

    const plan: SyncPlan = {
      toCopy: [makeCopyAction('a/b/c/deep.txt', Buffer.byteLength('deep content'))],
      toDelete: [],
      toSkip: [],
      conflicts: [],
    };

    const executor = new SyncExecutor();
    const result = await executor.execute(plan, sourceDir, destDir, 'run-mkdir');

    expect(result.filesCopied).toBe(1);
    expect(result.errors).toHaveLength(0);

    const content = await readFile(join(destDir, 'a', 'b', 'c', 'deep.txt'), 'utf-8');
    expect(content).toBe('deep content');
  });

  it('should delete files from the destination', async () => {
    await createDestFile('old.txt', 'old content');
    await createDestFile('stale.log', 'stale log');

    const plan: SyncPlan = {
      toCopy: [],
      toDelete: [makeDeleteAction('old.txt'), makeDeleteAction('stale.log')],
      toSkip: [],
      conflicts: [],
    };

    const executor = new SyncExecutor();
    const result = await executor.execute(plan, sourceDir, destDir, 'run-delete');

    expect(result.filesDeleted).toBe(2);
    expect(result.errors).toHaveLength(0);

    expect(await fileExists(join(destDir, 'old.txt'))).toBe(false);
    expect(await fileExists(join(destDir, 'stale.log'))).toBe(false);
  });

  it('should create undo backup before overwriting an existing file', async () => {
    const originalContent = 'original content';
    const newContent = 'new content';

    await createSourceFile('overwrite-me.txt', newContent);
    await createDestFile('overwrite-me.txt', originalContent);

    const plan: SyncPlan = {
      toCopy: [makeCopyAction('overwrite-me.txt', Buffer.byteLength(newContent))],
      toDelete: [],
      toSkip: [],
      conflicts: [],
    };

    const executor = new SyncExecutor({ undoDir });
    const result = await executor.execute(plan, sourceDir, destDir, 'run-undo-copy');

    expect(result.filesCopied).toBe(1);
    expect(result.errors).toHaveLength(0);

    // The destination should have the new content.
    const destContent = await readFile(join(destDir, 'overwrite-me.txt'), 'utf-8');
    expect(destContent).toBe(newContent);

    // The backup should have the original content.
    const backupPath = join(undoDir, 'run-undo-copy', 'overwrite-me.txt');
    expect(await fileExists(backupPath)).toBe(true);
    const backupContent = await readFile(backupPath, 'utf-8');
    expect(backupContent).toBe(originalContent);
  });

  it('should create undo backup before deleting a file', async () => {
    const content = 'will be deleted';
    await createDestFile('delete-me.txt', content);

    const plan: SyncPlan = {
      toCopy: [],
      toDelete: [makeDeleteAction('delete-me.txt')],
      toSkip: [],
      conflicts: [],
    };

    const executor = new SyncExecutor({ undoDir });
    const result = await executor.execute(plan, sourceDir, destDir, 'run-undo-del');

    expect(result.filesDeleted).toBe(1);
    expect(result.errors).toHaveLength(0);

    // The destination file should be gone.
    expect(await fileExists(join(destDir, 'delete-me.txt'))).toBe(false);

    // The backup should exist with the original content.
    const backupPath = join(undoDir, 'run-undo-del', 'delete-me.txt');
    expect(await fileExists(backupPath)).toBe(true);
    const backupContent = await readFile(backupPath, 'utf-8');
    expect(backupContent).toBe(content);
  });

  it('should record per-file errors and continue processing remaining files', async () => {
    // Create only the second source file; the first will cause an error.
    await createSourceFile('good.txt', 'good content');

    const plan: SyncPlan = {
      toCopy: [
        makeCopyAction('missing-source.txt', 10),
        makeCopyAction('good.txt', Buffer.byteLength('good content')),
      ],
      toDelete: [],
      toSkip: [],
      conflicts: [],
    };

    const executor = new SyncExecutor();
    const errorEvents: Array<{ path: string; error: string }> = [];
    executor.on('file-error', (evt: { path: string; error: string }) => {
      errorEvents.push(evt);
    });

    const result = await executor.execute(plan, sourceDir, destDir, 'run-error');

    // The good file should still have been copied.
    expect(result.filesCopied).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.path).toBe('missing-source.txt');
    // Review 2026-11-12 #40: the cause as a code, for the UI to explain.
    expect(result.errors[0]?.code).toBe('ENOENT');

    // file-error event should have been emitted.
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0]?.path).toBe('missing-source.txt');

    // Verify the good file made it.
    const goodContent = await readFile(join(destDir, 'good.txt'), 'utf-8');
    expect(goodContent).toBe('good content');
  });

  // Review 2026-11-12 #105: a run that only deletes showed "0 / N" and 0 %
  // until it ended — the progress sample had no count of deleted files.
  it('counts deleted files in the progress sample (delete-only run)', async () => {
    await createDestFile('x.txt', 'x');
    await createDestFile('y.txt', 'y');
    await createDestFile('z.txt', 'z');
    const plan: SyncPlan = {
      toCopy: [],
      toDelete: [makeDeleteAction('x.txt'), makeDeleteAction('y.txt'), makeDeleteAction('z.txt')],
      toSkip: [],
      conflicts: [],
    };
    const executor = new SyncExecutor({ concurrency: 1 });
    const samples: SyncProgress[] = [];
    executor.on('progress', (p: SyncProgress) => samples.push(p));

    await executor.execute(plan, sourceDir, destDir, 'run-delete-only');

    expect(samples.map((p) => p.filesDeleted)).toEqual([1, 2, 3]);
    expect(samples.at(-1)).toMatchObject({ filesTotal: 3, filesCopied: 0, filesDeleted: 3 });
    expect(await readdir(destDir)).toEqual([]);
  });

  it('carries the deleted count on copy samples too (0 until deletes start)', async () => {
    await createSourceFile('a.txt', 'aaa');
    await createDestFile('c.txt', 'ccc');
    const plan: SyncPlan = {
      toCopy: [makeCopyAction('a.txt', 3)],
      toDelete: [makeDeleteAction('c.txt')],
      toSkip: [],
      conflicts: [],
    };
    const executor = new SyncExecutor();
    const samples: SyncProgress[] = [];
    executor.on('progress', (p: SyncProgress) => samples.push(p));

    await executor.execute(plan, sourceDir, destDir, 'run-mixed');

    expect(samples.map((p) => [p.filesCopied, p.filesDeleted])).toEqual([
      [1, 0],
      [1, 1],
    ]);
  });

  it('should emit the correct number of progress events', async () => {
    await createSourceFile('a.txt', 'aaa');
    await createSourceFile('b.txt', 'bbb');
    await createDestFile('c.txt', 'ccc');

    const plan: SyncPlan = {
      toCopy: [makeCopyAction('a.txt', 3), makeCopyAction('b.txt', 3)],
      toDelete: [makeDeleteAction('c.txt')],
      toSkip: [],
      conflicts: [],
    };

    const executor = new SyncExecutor();
    const progressEvents: SyncProgress[] = [];
    executor.on('progress', (p: SyncProgress) => {
      progressEvents.push(p);
    });

    await executor.execute(plan, sourceDir, destDir, 'run-progress');

    // One progress event per file action (2 copies + 1 delete = 3).
    expect(progressEvents).toHaveLength(3);

    // All events reference the same run.
    for (const p of progressEvents) {
      expect(p.runId).toBe('run-progress');
      expect(p.filesTotal).toBe(3);
    }

    // After the second copy, filesCopied should be 2.
    expect(progressEvents[1]?.filesCopied).toBe(2);

    // v0.3.0: bytesTotal is the PLANNED total (sum of toCopy sizes),
    // fixed for the whole run. bytesCopied increases monotonically.
    // Before v0.3.0 emitProgress wrote bytesTotal: bytesCopied on both
    // sides, which made the Dashboard display `X / X MB` (same number
    // both sides) for every running job. Regression guard.
    const plannedBytes = 6; // 'a.txt' (3) + 'b.txt' (3)
    for (const p of progressEvents) {
      expect(p.bytesTotal).toBe(plannedBytes);
    }
    // After the first copy: 3 bytes copied, 6 planned.
    expect(progressEvents[0]?.bytesCopied).toBe(3);
    expect(progressEvents[0]?.bytesTotal).toBe(6);
    // After both copies: 6 of 6 copied. The delete event follows and
    // does not increase bytesCopied.
    expect(progressEvents[1]?.bytesCopied).toBe(6);
    expect(progressEvents[2]?.bytesCopied).toBe(6);

    // v0.3.0: bytesPerSecond is a non-negative finite number on every
    // emission. Value may be 0 when the window is too narrow or no
    // byte delta was observed in the window.
    for (const p of progressEvents) {
      expect(typeof p.bytesPerSecond).toBe('number');
      expect(Number.isFinite(p.bytesPerSecond)).toBe(true);
      expect(p.bytesPerSecond).toBeGreaterThanOrEqual(0);
    }
  });

  it('should not copy or delete files in dry run mode but report correct counts', async () => {
    await createSourceFile('new.txt', 'new file');
    await createDestFile('old.txt', 'old file');

    const plan: SyncPlan = {
      toCopy: [makeCopyAction('new.txt', Buffer.byteLength('new file'))],
      toDelete: [makeDeleteAction('old.txt')],
      toSkip: [],
      conflicts: [],
    };

    const executor = new SyncExecutor({ dryRun: true });
    const result = await executor.execute(plan, sourceDir, destDir, 'run-dry');

    // Counts should be reported as if the operations happened.
    expect(result.filesCopied).toBe(1);
    expect(result.filesDeleted).toBe(1);
    expect(result.errors).toHaveLength(0);

    // But no actual files should have been created or removed.
    expect(await fileExists(join(destDir, 'new.txt'))).toBe(false);
    expect(await fileExists(join(destDir, 'old.txt'))).toBe(true);
  });

  it('should handle a large plan with many files', async () => {
    const fileCount = 100;
    const plan: SyncPlan = {
      toCopy: [],
      toDelete: [],
      toSkip: [],
      conflicts: [],
    };

    for (let i = 0; i < fileCount; i++) {
      const relPath = `file-${String(i).padStart(4, '0')}.txt`;
      const content = `content-${i}`;
      await createSourceFile(relPath, content);
      plan.toCopy.push(makeCopyAction(relPath, Buffer.byteLength(content)));
    }

    const executor = new SyncExecutor();
    const result = await executor.execute(plan, sourceDir, destDir, 'run-large');

    expect(result.filesCopied).toBe(fileCount);
    expect(result.errors).toHaveLength(0);

    // Spot-check a few files.
    const first = await readFile(join(destDir, 'file-0000.txt'), 'utf-8');
    expect(first).toBe('content-0');

    const last = await readFile(
      join(destDir, `file-${String(fileCount - 1).padStart(4, '0')}.txt`),
      'utf-8',
    );
    expect(last).toBe(`content-${fileCount - 1}`);
  });

  it('should emit file-copied and file-deleted events', async () => {
    await createSourceFile('copied.txt', 'data');
    await createDestFile('deleted.txt', 'old');

    const plan: SyncPlan = {
      toCopy: [makeCopyAction('copied.txt', Buffer.byteLength('data'))],
      toDelete: [makeDeleteAction('deleted.txt')],
      toSkip: [],
      conflicts: [],
    };

    const executor = new SyncExecutor();
    const copiedEvents: Array<{ source: string; dest: string; size: number }> = [];
    const deletedEvents: Array<{ path: string }> = [];

    executor.on('file-copied', (evt: { source: string; dest: string; size: number }) => {
      copiedEvents.push(evt);
    });
    executor.on('file-deleted', (evt: { path: string }) => {
      deletedEvents.push(evt);
    });

    await executor.execute(plan, sourceDir, destDir, 'run-events');

    expect(copiedEvents).toHaveLength(1);
    expect(copiedEvents[0]?.source).toBe(join(sourceDir, 'copied.txt'));
    expect(copiedEvents[0]?.dest).toBe(join(destDir, 'copied.txt'));
    expect(copiedEvents[0]?.size).toBe(Buffer.byteLength('data'));

    expect(deletedEvents).toHaveLength(1);
    expect(deletedEvents[0]?.path).toBe(join(destDir, 'deleted.txt'));
  });

  it('should include skipped and conflict counts in filesScanned and filesSkipped', async () => {
    const plan: SyncPlan = {
      toCopy: [],
      toDelete: [],
      toSkip: [{ type: 'skip', fileInfo: makeFileInfo('skipped.txt') }],
      conflicts: [
        {
          type: 'conflict',
          fileInfo: makeFileInfo('conflict.txt'),
          conflictInfo: {
            sourceInfo: makeFileInfo('conflict.txt', 100, 2000),
            destInfo: makeFileInfo('conflict.txt', 200, 1000),
          },
        },
      ],
    };

    const executor = new SyncExecutor();
    const result = await executor.execute(plan, sourceDir, destDir, 'run-skip');

    expect(result.filesScanned).toBe(2);
    expect(result.filesSkipped).toBe(2);
    expect(result.filesCopied).toBe(0);
    expect(result.filesDeleted).toBe(0);
  });

  it('should not create undo backup when undoDir is not set', async () => {
    const original = 'original';
    const updated = 'updated';

    await createSourceFile('update.txt', updated);
    await createDestFile('update.txt', original);

    const plan: SyncPlan = {
      toCopy: [makeCopyAction('update.txt', Buffer.byteLength(updated))],
      toDelete: [],
      toSkip: [],
      conflicts: [],
    };

    // No undoDir
    const executor = new SyncExecutor();
    const result = await executor.execute(plan, sourceDir, destDir, 'run-no-undo');

    expect(result.filesCopied).toBe(1);
    expect(result.errors).toHaveLength(0);

    // Destination should be overwritten.
    const content = await readFile(join(destDir, 'update.txt'), 'utf-8');
    expect(content).toBe(updated);

    // No backup should exist.
    expect(await fileExists(join(undoDir, 'run-no-undo', 'update.txt'))).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // Pause support
  // ---------------------------------------------------------------------------

  it('should stop after current file when paused and return remaining plan', async () => {
    // Create 5 files
    for (let i = 0; i < 5; i++) {
      await createSourceFile(`file${i}.txt`, `content-${i}`);
    }

    const plan: SyncPlan = {
      toCopy: Array.from({ length: 5 }, (_, i) => makeCopyAction(`file${i}.txt`, 10)),
      toDelete: [],
      toSkip: [],
      conflicts: [],
    };

    const { PauseController } = await import('./pause-controller.js');
    const pc = new PauseController();
    const executor = new SyncExecutor({ dryRun: false });

    let filesCopiedBeforePause = 0;
    executor.on('file-copied', () => {
      filesCopiedBeforePause++;
      // Pause after copying 2 files
      if (filesCopiedBeforePause === 2) {
        pc.pause();
      }
    });

    const result = await executor.execute(plan, sourceDir, destDir, 'run-pause', pc);

    expect(result.paused).toBe(true);
    expect(result.filesCopied).toBe(2);
    expect(result.remainingPlan).toBeDefined();
    expect(result.remainingPlan!.toCopy).toHaveLength(3);
  });

  it('should complete normally when not paused', async () => {
    await createSourceFile('a.txt', 'hello');

    const plan: SyncPlan = {
      toCopy: [makeCopyAction('a.txt', 5)],
      toDelete: [],
      toSkip: [],
      conflicts: [],
    };

    const { PauseController } = await import('./pause-controller.js');
    const pc = new PauseController();
    const executor = new SyncExecutor({ dryRun: false });

    const result = await executor.execute(plan, sourceDir, destDir, 'run-no-pause', pc);

    expect(result.paused).toBe(false);
    expect(result.filesCopied).toBe(1);
    expect(result.remainingPlan).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // ENGINE-B1: reverse-direction copy actions (sync-two bidirectional merge
  // and newer-wins conflict resolution when the winner lives on the dest
  // side). Before the fix, SyncExecutor hard-coded sourceRoot→destRoot and
  // silently turned every reverse action into a forward no-op.
  // ---------------------------------------------------------------------------

  describe('reverse-direction actions (ENGINE-B1)', () => {
    function makeReverseCopyAction(relativePath: string, size = 0): SyncCopyAction {
      return {
        type: 'copy',
        sourcePath: relativePath,
        destPath: relativePath,
        fileInfo: makeFileInfo(relativePath, size),
        direction: 'reverse',
      };
    }

    it('copies dest-only file back to source (reverse direction)', async () => {
      await createDestFile('dest-only.txt', 'dest-content');
      const plan: SyncPlan = {
        toCopy: [makeReverseCopyAction('dest-only.txt', 12)],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      const executor = new SyncExecutor();
      const result = await executor.execute(plan, sourceDir, destDir, 'run-reverse-1');

      expect(result.filesCopied).toBe(1);
      expect(result.errors).toEqual([]);

      const sourceContent = await readFile(join(sourceDir, 'dest-only.txt'), 'utf-8');
      expect(sourceContent).toBe('dest-content');
      // Original dest file is untouched
      const destContent = await readFile(join(destDir, 'dest-only.txt'), 'utf-8');
      expect(destContent).toBe('dest-content');
    });

    it('reverse copy creates nested directories on the source side', async () => {
      await createDestFile('deep/nested/path/file.txt', 'from-dest');
      const plan: SyncPlan = {
        toCopy: [makeReverseCopyAction('deep/nested/path/file.txt', 9)],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      const executor = new SyncExecutor();
      await executor.execute(plan, sourceDir, destDir, 'run-reverse-2');

      const sourceContent = await readFile(
        join(sourceDir, 'deep', 'nested', 'path', 'file.txt'),
        'utf-8',
      );
      expect(sourceContent).toBe('from-dest');
    });

    it('newer-wins with dest newer: reverse copy overwrites source file', async () => {
      // Source has an older version; dest has the winner
      await createSourceFile('x.txt', 'old-source');
      await createDestFile('x.txt', 'new-dest');

      const plan: SyncPlan = {
        toCopy: [makeReverseCopyAction('x.txt', 8)],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      const executor = new SyncExecutor();
      await executor.execute(plan, sourceDir, destDir, 'run-reverse-3');

      const sourceContent = await readFile(join(sourceDir, 'x.txt'), 'utf-8');
      expect(sourceContent).toBe('new-dest');
    });

    it('mixes forward and reverse copies in the same plan', async () => {
      await createSourceFile('forward.txt', 'fwd');
      await createDestFile('reverse.txt', 'rev');

      const plan: SyncPlan = {
        toCopy: [makeCopyAction('forward.txt', 3), makeReverseCopyAction('reverse.txt', 3)],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      const executor = new SyncExecutor();
      const result = await executor.execute(plan, sourceDir, destDir, 'run-reverse-mixed');

      expect(result.filesCopied).toBe(2);

      // forward.txt appeared in dest
      expect(await readFile(join(destDir, 'forward.txt'), 'utf-8')).toBe('fwd');
      // reverse.txt appeared in source
      expect(await readFile(join(sourceDir, 'reverse.txt'), 'utf-8')).toBe('rev');
    });

    it('treats missing direction as forward (backwards compat)', async () => {
      await createSourceFile('compat.txt', 'compat');
      const plan: SyncPlan = {
        // No direction field at all
        toCopy: [makeCopyAction('compat.txt', 6)],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      const executor = new SyncExecutor();
      await executor.execute(plan, sourceDir, destDir, 'run-reverse-compat');

      // Landed in dest (forward default)
      expect(await readFile(join(destDir, 'compat.txt'), 'utf-8')).toBe('compat');
    });

    it('reverse copy with undoDir: backs up the source-side file before overwrite', async () => {
      // This is the corner case flagged by the PR #73 deep review: a
      // reverse copy action with undoDir set must back up the SOURCE
      // file (which is about to be overwritten) before writing, not
      // the dest file (which is the source-of-truth here).
      //
      // Scenario: sync-two + newer-wins resolves in favour of dest.
      // The executor copies dest → source. If a future refactor ever
      // hard-codes the backup path to destRoot again, this test fails
      // and catches the regression before data is lost.
      await createSourceFile('x.txt', 'source-old-to-be-backed-up');
      await createDestFile('x.txt', 'dest-new-winner');

      const plan: SyncPlan = {
        toCopy: [makeReverseCopyAction('x.txt', 27)],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      const executor = new SyncExecutor({ undoDir });
      await executor.execute(plan, sourceDir, destDir, 'run-reverse-undo');

      // Source was overwritten with the dest content (the winner)
      expect(await readFile(join(sourceDir, 'x.txt'), 'utf-8')).toBe('dest-new-winner');
      // Dest is untouched
      expect(await readFile(join(destDir, 'x.txt'), 'utf-8')).toBe('dest-new-winner');
      // The SOURCE-side pre-overwrite content must be in the undo store.
      // SyncExecutor writes undo backups as
      // <undoDir>/<runId>/<relativePath> (mkdir -p style).
      const undoBackupPath = join(undoDir, 'run-reverse-undo', 'x.txt');
      expect(await fileExists(undoBackupPath), 'undo backup exists').toBe(true);
      expect(await readFile(undoBackupPath, 'utf-8')).toBe('source-old-to-be-backed-up');
    });
  });

  // ---------------------------------------------------------------------------
  // STABILITY-H1 (v0.2.3): AbortSignal stops the executor at file boundaries
  // ---------------------------------------------------------------------------
  // Before v0.2.3, `SyncExecutor.execute` did not accept a signal parameter.
  // `SyncEngineService.cancelJob` set an internal abortController but the
  // for-loop over `plan.toCopy` ran to completion regardless — for a 10k-file
  // plan a cancel took as long as the run. These tests lock in the new
  // signal-driven early-exit.
  // ---------------------------------------------------------------------------

  describe('AbortSignal (STABILITY-H1)', () => {
    it('exits before the first copy when the signal is already aborted', async () => {
      for (let i = 0; i < 5; i++) {
        await createSourceFile(`f${i}.txt`, `content-${i}`);
      }
      const plan: SyncPlan = {
        toCopy: [
          makeCopyAction('f0.txt', 9),
          makeCopyAction('f1.txt', 9),
          makeCopyAction('f2.txt', 9),
          makeCopyAction('f3.txt', 9),
          makeCopyAction('f4.txt', 9),
        ],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      const controller = new AbortController();
      controller.abort(); // abort BEFORE starting

      const exec = new SyncExecutor();
      const result = await exec.execute(
        plan,
        sourceDir,
        destDir,
        'run-abort-before',
        undefined,
        controller.signal,
      );

      expect(result.filesCopied).toBe(0);
      expect(result.cancelled).toBe(true);
      expect(result.remainingPlan).toBeDefined();
      expect(result.remainingPlan?.toCopy.length).toBe(5);
      // No destination files at all
      for (let i = 0; i < 5; i++) {
        expect(await fileExists(join(destDir, `f${i}.txt`))).toBe(false);
      }
    });

    it('stops mid-plan when the signal is aborted between files', async () => {
      for (let i = 0; i < 10; i++) {
        await createSourceFile(`f${i}.txt`, `content-${i}`);
      }
      const plan: SyncPlan = {
        toCopy: Array.from({ length: 10 }, (_, i) => makeCopyAction(`f${i}.txt`, 9)),
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      const controller = new AbortController();
      const exec = new SyncExecutor();

      // Abort after the third file-copied event.
      let copied = 0;
      exec.on('file-copied', () => {
        copied++;
        if (copied === 3) controller.abort();
      });

      const result = await exec.execute(
        plan,
        sourceDir,
        destDir,
        'run-abort-mid',
        undefined,
        controller.signal,
      );

      // Between 3 and 9 files should have been copied — strictly less than
      // all 10 (otherwise the signal was ignored), and at least 3 (the
      // abort fires AFTER the 3rd copy completes).
      expect(result.filesCopied).toBeGreaterThanOrEqual(3);
      expect(result.filesCopied).toBeLessThan(10);
      expect(result.cancelled).toBe(true);
      expect(result.remainingPlan).toBeDefined();
      const remaining = result.remainingPlan!.toCopy.length;
      expect(remaining + result.filesCopied).toBe(10);

      // TST-25: the counters must match the disk. Every reported copy is a
      // real file, every file still in the remaining plan is absent, and no
      // staging file survives the cancel.
      const onDisk = await readdir(destDir);
      expect(onDisk.filter((n) => n.includes('.svtmp-'))).toEqual([]);
      expect(onDisk).toHaveLength(result.filesCopied);
      for (const action of result.remainingPlan!.toCopy) {
        expect(await fileExists(join(destDir, action.fileInfo.relativePath))).toBe(false);
      }
    });

    it('stops the delete loop when the signal is aborted', async () => {
      // 5 dest files queued for delete
      for (let i = 0; i < 5; i++) {
        await createDestFile(`del-${i}.txt`, 'x');
      }
      const plan: SyncPlan = {
        toCopy: [],
        toDelete: [
          makeDeleteAction('del-0.txt', 1),
          makeDeleteAction('del-1.txt', 1),
          makeDeleteAction('del-2.txt', 1),
          makeDeleteAction('del-3.txt', 1),
          makeDeleteAction('del-4.txt', 1),
        ],
        toSkip: [],
        conflicts: [],
      };

      const controller = new AbortController();
      const exec = new SyncExecutor();
      let deleted = 0;
      exec.on('file-deleted', () => {
        deleted++;
        if (deleted === 2) controller.abort();
      });

      const result = await exec.execute(
        plan,
        sourceDir,
        destDir,
        'run-abort-del',
        undefined,
        controller.signal,
      );

      expect(result.filesDeleted).toBeGreaterThanOrEqual(2);
      expect(result.filesDeleted).toBeLessThan(5);
      expect(result.cancelled).toBe(true);

      // TST-25: what was not deleted is still on disk.
      const left = await readdir(destDir);
      expect(left).toHaveLength(5 - result.filesDeleted);
      for (const action of result.remainingPlan!.toDelete) {
        expect(await fileExists(join(destDir, action.fileInfo.relativePath))).toBe(true);
      }
    });

    it('does not set cancelled when the signal is never aborted (control)', async () => {
      for (let i = 0; i < 3; i++) {
        await createSourceFile(`f${i}.txt`, `x-${i}`);
      }
      const plan: SyncPlan = {
        toCopy: Array.from({ length: 3 }, (_, i) => makeCopyAction(`f${i}.txt`, 3)),
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      const controller = new AbortController();
      const exec = new SyncExecutor();
      const result = await exec.execute(
        plan,
        sourceDir,
        destDir,
        'run-abort-control',
        undefined,
        controller.signal,
      );

      expect(result.filesCopied).toBe(3);
      expect(result.cancelled).toBeFalsy();
      expect(result.remainingPlan).toBeUndefined();
    });

    it('undo-backup-created event fires with overwrite action on copy', async () => {
      // STABILITY-H3 / ENGINE-B2 (v0.2.3): verify the executor emits the
      // new `undo-backup-created` event with a correct payload. Before
      // v0.2.3 the backup was written to disk but NOT surfaced via an
      // event, so the service never knew to persist an undo_items row.
      await createSourceFile('target.txt', 'new');
      await createDestFile('target.txt', 'old-to-be-backed-up');

      const plan: SyncPlan = {
        toCopy: [makeCopyAction('target.txt', 3)],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      const events: Array<{
        runId: string;
        originalPath: string;
        backupPath: string;
        action: string;
        size: number;
      }> = [];
      const exec = new SyncExecutor({ undoDir });
      exec.on('undo-backup-created', (e) => {
        events.push(e as (typeof events)[number]);
      });

      await exec.execute(plan, sourceDir, destDir, 'run-undo-evt');

      expect(events).toHaveLength(1);
      expect(events[0]?.runId).toBe('run-undo-evt');
      expect(events[0]?.action).toBe('overwrite');
      expect(events[0]?.originalPath).toBe(join(destDir, 'target.txt'));
      expect(events[0]?.backupPath).toBe(join(undoDir, 'run-undo-evt', 'target.txt'));
      expect(events[0]?.size).toBe(Buffer.byteLength('old-to-be-backed-up'));
    });

    it('undo-backup-created event fires with delete action on delete', async () => {
      await createDestFile('rm-me.txt', 'bye');

      const plan: SyncPlan = {
        toCopy: [],
        toDelete: [makeDeleteAction('rm-me.txt', 3)],
        toSkip: [],
        conflicts: [],
      };

      const events: Array<{ action: string; originalPath: string; size: number }> = [];
      const exec = new SyncExecutor({ undoDir });
      exec.on('undo-backup-created', (e) => {
        events.push(e as (typeof events)[number]);
      });

      await exec.execute(plan, sourceDir, destDir, 'run-undo-del-evt');

      expect(events).toHaveLength(1);
      expect(events[0]?.action).toBe('delete');
      expect(events[0]?.originalPath).toBe(join(destDir, 'rm-me.txt'));
      expect(events[0]?.size).toBe(3);
    });

    it('undo-backup-created event does NOT fire when undoDir is not set', async () => {
      await createSourceFile('x.txt', 'new');
      await createDestFile('x.txt', 'old');

      const plan: SyncPlan = {
        toCopy: [makeCopyAction('x.txt', 3)],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      const events: unknown[] = [];
      const exec = new SyncExecutor(); // no undoDir
      exec.on('undo-backup-created', (e) => events.push(e));

      await exec.execute(plan, sourceDir, destDir, 'run-no-undo-evt');

      expect(events).toHaveLength(0);
      // The overwrite still happens — just without the backup.
      expect(await readFile(join(destDir, 'x.txt'), 'utf-8')).toBe('new');
    });

    it('remains backwards-compatible when execute() is called with no signal', async () => {
      await createSourceFile('a.txt', 'hi');
      const plan: SyncPlan = {
        toCopy: [makeCopyAction('a.txt', 2)],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };
      const exec = new SyncExecutor();
      // No signal passed — must still complete.
      const result = await exec.execute(plan, sourceDir, destDir, 'run-no-signal');
      expect(result.filesCopied).toBe(1);
      expect(result.cancelled).toBeFalsy();
    });
  });

  // ---------------------------------------------------------------------------
  // Data-integrity & concurrency hardening (v0.5.x review)
  //   REL-02 backup-after-stage · REL-01 canonical re-validation ·
  //   REL-03 verify-after-write · FUNC-M-05 empty-dir cleanup · PERF-01 pool
  // ---------------------------------------------------------------------------

  describe('REL-02 — copy failure must not destroy the existing destination', () => {
    it('leaves the original dest file in place when the copy source is unreadable (overwrite)', async () => {
      // Source file is intentionally NOT created → copyFile throws ENOENT.
      await createDestFile('keep.txt', 'precious original');

      const plan: SyncPlan = {
        toCopy: [makeCopyAction('keep.txt', 5)],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      const executor = new SyncExecutor({ undoDir });
      const result = await executor.execute(plan, sourceDir, destDir, 'run-rel02');

      expect(result.filesCopied).toBe(0);
      expect(result.errors).toHaveLength(1);
      // The original destination content MUST still be there — not moved to trash.
      expect(await fileExists(join(destDir, 'keep.txt'))).toBe(true);
      expect(await readFile(join(destDir, 'keep.txt'), 'utf-8')).toBe('precious original');
    });

    it('leaves the source file in place when a reverse copy fails', async () => {
      // Reverse copy reads dest → writes source. Dest (read side) is missing.
      await createSourceFile('keep.txt', 'source original');

      const plan: SyncPlan = {
        toCopy: [
          {
            type: 'copy',
            sourcePath: 'keep.txt',
            destPath: 'keep.txt',
            fileInfo: makeFileInfo('keep.txt', 5),
            direction: 'reverse',
          },
        ],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      const executor = new SyncExecutor({ undoDir });
      const result = await executor.execute(plan, sourceDir, destDir, 'run-rel02-rev');

      expect(result.errors).toHaveLength(1);
      expect(await readFile(join(sourceDir, 'keep.txt'), 'utf-8')).toBe('source original');
    });

    it('still creates the undo backup and overwrites on a successful copy', async () => {
      await createSourceFile('x.txt', 'NEW');
      await createDestFile('x.txt', 'OLD');

      const plan: SyncPlan = {
        toCopy: [makeCopyAction('x.txt', 3)],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      const executor = new SyncExecutor({ undoDir });
      await executor.execute(plan, sourceDir, destDir, 'run-rel02-ok');

      expect(await readFile(join(destDir, 'x.txt'), 'utf-8')).toBe('NEW');
      const backup = join(undoDir, 'run-rel02-ok', 'x.txt');
      expect(await readFile(backup, 'utf-8')).toBe('OLD');
    });
  });

  describe('REL-01 — per-file canonical re-validation against allowedRoots', () => {
    it('rejects a copy whose write target is outside allowedRoots', async () => {
      await createSourceFile('a.txt', 'data');

      const plan: SyncPlan = {
        toCopy: [makeCopyAction('a.txt', 4)],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      // allowedRoots includes the SOURCE but not the DEST → the forward
      // write target (under destDir) must be rejected per-file.
      const executor = new SyncExecutor({ allowedRoots: [sourceDir] });
      const result = await executor.execute(plan, sourceDir, destDir, 'run-rel01');

      expect(result.filesCopied).toBe(0);
      expect(result.errors).toHaveLength(1);
      expect(await fileExists(join(destDir, 'a.txt'))).toBe(false);
    });

    it('allows the write when the dest root is in allowedRoots', async () => {
      await createSourceFile('a.txt', 'data');

      const plan: SyncPlan = {
        toCopy: [makeCopyAction('a.txt', 4)],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      const executor = new SyncExecutor({ allowedRoots: [sourceDir, destDir] });
      const result = await executor.execute(plan, sourceDir, destDir, 'run-rel01-ok');

      expect(result.filesCopied).toBe(1);
      expect(await readFile(join(destDir, 'a.txt'), 'utf-8')).toBe('data');
    });
  });

  describe('REL-03 — verify-after-write', () => {
    it('flags a per-file error when the staged copy is shorter than the source', async () => {
      await createSourceFile('a.txt', 'hello'); // 5 bytes on disk

      const plan: SyncPlan = {
        toCopy: [makeCopyAction('a.txt', 5)],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      // Review 2026-11-12 #103: the reference is the source at copy time, so
      // a short write is injected instead of a wrong planned size.
      const executor = new SyncExecutor({
        verifyAfterWrite: true,
        fsOps: { copyFile: (_from, to) => writeFile(to, 'he', { flag: 'wx' }) },
      });
      const result = await executor.execute(plan, sourceDir, destDir, 'run-rel03');

      expect(result.filesCopied).toBe(0);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.error).toMatch(/verification failed/i);
    });

    it('passes verification when the written size matches', async () => {
      await createSourceFile('a.txt', 'hello');

      const plan: SyncPlan = {
        toCopy: [makeCopyAction('a.txt', 5)],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };

      const executor = new SyncExecutor({ verifyAfterWrite: true });
      const result = await executor.execute(plan, sourceDir, destDir, 'run-rel03-ok');

      expect(result.filesCopied).toBe(1);
      expect(result.errors).toHaveLength(0);
    });
  });

  describe('FUNC-M-05 — directories emptied by deletes are removed', () => {
    it('removes a directory left empty after its files are deleted', async () => {
      await createDestFile('sub/a.txt', 'a');
      await createDestFile('sub/b.txt', 'b');

      const plan: SyncPlan = {
        toCopy: [],
        toDelete: [makeDeleteAction('sub/a.txt'), makeDeleteAction('sub/b.txt')],
        toSkip: [],
        conflicts: [],
      };

      const executor = new SyncExecutor();
      await executor.execute(plan, sourceDir, destDir, 'run-m05');

      expect(await fileExists(join(destDir, 'sub'))).toBe(false);
    });

    it('removes nested empty parents but keeps directories that still hold files', async () => {
      await createDestFile('x/y/z/gone.txt', '1');
      await createDestFile('x/keep.txt', 'k');

      const plan: SyncPlan = {
        toCopy: [],
        toDelete: [makeDeleteAction('x/y/z/gone.txt')],
        toSkip: [],
        conflicts: [],
      };

      const executor = new SyncExecutor();
      await executor.execute(plan, sourceDir, destDir, 'run-m05-nested');

      // x/y/z and x/y are now empty → removed; x still has keep.txt → kept.
      expect(await fileExists(join(destDir, 'x', 'y'))).toBe(false);
      expect(await fileExists(join(destDir, 'x'))).toBe(true);
      expect(await fileExists(join(destDir, 'x', 'keep.txt'))).toBe(true);
    });

    // The delete paths are canonical (CORE-16) while `destRoot` is what the
    // user configured. A destination reached through a link / junction must
    // still be cleaned — and its REAL root must never be climbed past.
    async function linkedDest(linkName: string, realName: string): Promise<string> {
      const real = join(tempDir, realName);
      await mkdir(real, { recursive: true });
      const link = join(tempDir, linkName);
      await symlink(real, link, process.platform === 'win32' ? 'junction' : 'dir');
      return real;
    }

    it('cleans emptied folders when the destination root is a link', async () => {
      const real = await linkedDest('dest-link', 'elsewhere');
      await mkdir(join(real, 'sub'), { recursive: true });
      await writeFile(join(real, 'sub', 'a.txt'), 'a');

      const plan: SyncPlan = {
        toCopy: [],
        toDelete: [makeDeleteAction('sub/a.txt')],
        toSkip: [],
        conflicts: [],
      };
      await new SyncExecutor().execute(plan, sourceDir, join(tempDir, 'dest-link'), 'run-m05-l');

      expect(await fileExists(join(real, 'sub'))).toBe(false);
      expect(await fileExists(real)).toBe(true);
    });

    it('never removes the real destination root, even when its name extends the link name', async () => {
      // `dst` → `dst-real`: the canonical root starts with the raw root's
      // spelling, so a raw-prefix test took the real root for a subfolder.
      const real = await linkedDest('dst', 'dst-real');
      await writeFile(join(real, 'only.txt'), 'x');

      const plan: SyncPlan = {
        toCopy: [],
        toDelete: [makeDeleteAction('only.txt')],
        toSkip: [],
        conflicts: [],
      };
      await new SyncExecutor().execute(plan, sourceDir, join(tempDir, 'dst'), 'run-m05-p');

      expect(await fileExists(join(real, 'only.txt'))).toBe(false);
      expect(await fileExists(real)).toBe(true);
    });
  });

  describe('PERF-01 — bounded concurrency preserves correctness', () => {
    it('copies every file with concurrency > 1', async () => {
      const n = 25;
      const plan: SyncPlan = { toCopy: [], toDelete: [], toSkip: [], conflicts: [] };
      for (let i = 0; i < n; i++) {
        await createSourceFile(`f${i}.txt`, `content-${i}`);
        plan.toCopy.push(makeCopyAction(`f${i}.txt`, Buffer.byteLength(`content-${i}`)));
      }

      const executor = new SyncExecutor({ concurrency: 6 });
      const result = await executor.execute(plan, sourceDir, destDir, 'run-perf01');

      expect(result.filesCopied).toBe(n);
      expect(result.errors).toHaveLength(0);
      for (let i = 0; i < n; i++) {
        expect(await readFile(join(destDir, `f${i}.txt`), 'utf-8')).toBe(`content-${i}`);
      }
    });

    it('honours abort with concurrency > 1 and keeps remaining + processed === total', async () => {
      const n = 30;
      const plan: SyncPlan = { toCopy: [], toDelete: [], toSkip: [], conflicts: [] };
      for (let i = 0; i < n; i++) {
        await createSourceFile(`f${i}.txt`, `c-${i}`);
        plan.toCopy.push(makeCopyAction(`f${i}.txt`, Buffer.byteLength(`c-${i}`)));
      }

      const controller = new AbortController();
      const executor = new SyncExecutor({ concurrency: 4 });
      let copied = 0;
      executor.on('file-copied', () => {
        copied++;
        if (copied === 5) controller.abort();
      });

      const result = await executor.execute(
        plan,
        sourceDir,
        destDir,
        'run-perf01-abort',
        undefined,
        controller.signal,
      );

      expect(result.cancelled).toBe(true);
      expect(result.filesCopied).toBeLessThan(n);
      const remaining = result.remainingPlan?.toCopy.length ?? 0;
      expect(remaining + result.filesCopied).toBe(n);
    });
  });

  // ---------------------------------------------------------------------------
  // CORE-4 — undo trash on another volume (EXDEV)
  // ---------------------------------------------------------------------------
  describe('CORE-4 — EXDEV fallback when the undo trash is on another volume', () => {
    /** rename that refuses any move INTO the undo dir like a cross-volume move. */
    function exdevIntoUndo(): (from: string, to: string) => Promise<void> {
      return async (from, to) => {
        if (to.startsWith(undoDir)) {
          throw Object.assign(new Error('EXDEV: cross-device link not permitted'), {
            code: 'EXDEV',
          });
        }
        const { rename } = await import('node:fs/promises');
        return rename(from, to);
      };
    }

    it('overwrite still succeeds and the original lands in the trash', async () => {
      await createSourceFile('doc.txt', 'NEW');
      await createDestFile('doc.txt', 'OLD-ORIGINAL');
      const events: Array<{ backupPath: string; action: string }> = [];
      const exec = new SyncExecutor({ undoDir, fsOps: { rename: exdevIntoUndo() } });
      exec.on('undo-backup-created', (e: { backupPath: string; action: string }) => events.push(e));

      const result = await exec.execute(
        { ...emptyPlan(), toCopy: [makeCopyAction('doc.txt', 3)] as SyncPlan['toCopy'] },
        sourceDir,
        destDir,
        'run-exdev',
      );

      expect(result.errors).toEqual([]);
      expect(await readFile(join(destDir, 'doc.txt'), 'utf-8')).toBe('NEW');
      expect(events).toHaveLength(1);
      expect(await readFile(events[0]!.backupPath, 'utf-8')).toBe('OLD-ORIGINAL');
    });

    it('delete still succeeds via copy+unlink and is restorable', async () => {
      await createDestFile('gone.txt', 'KEEP-ME-IN-TRASH');
      const events: Array<{ backupPath: string; action: string }> = [];
      const exec = new SyncExecutor({ undoDir, fsOps: { rename: exdevIntoUndo() } });
      exec.on('undo-backup-created', (e: { backupPath: string; action: string }) => events.push(e));

      const result = await exec.execute(
        { ...emptyPlan(), toDelete: [makeDeleteAction('gone.txt', 16)] as SyncPlan['toDelete'] },
        sourceDir,
        destDir,
        'run-exdev-del',
      );

      expect(result.errors).toEqual([]);
      expect(await fileExists(join(destDir, 'gone.txt'))).toBe(false);
      expect(events[0]?.action).toBe('delete');
      expect(await readFile(events[0]!.backupPath, 'utf-8')).toBe('KEEP-ME-IN-TRASH');
    });

    it('never loses the original when the cross-volume copy comes up short', async () => {
      await createDestFile('gone.txt', 'PRECIOUS');
      const { copyFile: realCopy } = await import('node:fs/promises');
      const exec = new SyncExecutor({
        undoDir,
        fsOps: {
          rename: exdevIntoUndo(),
          copyNoFollow: async (from: string, to: string) => {
            await realCopy(from, to);
            await writeFile(to, 'PRE'); // truncated cross-volume copy
          },
        },
      });

      const result = await exec.execute(
        { ...emptyPlan(), toDelete: [makeDeleteAction('gone.txt', 8)] as SyncPlan['toDelete'] },
        sourceDir,
        destDir,
        'run-exdev-short',
      );

      expect(result.errors).toHaveLength(1);
      expect(await readFile(join(destDir, 'gone.txt'), 'utf-8')).toBe('PRECIOUS');
    });
  });

  describe('CORE-4 — real cross-device undo trash (skips without a second device)', () => {
    it('overwrites with the undo trash on another filesystem', async () => {
      const candidates = ['/dev/shm', join(process.cwd(), '..')];
      const here = (await stat(tempDir)).dev;
      let otherRoot: string | undefined;
      for (const c of candidates) {
        try {
          if ((await stat(c)).dev !== here) {
            otherRoot = c;
            break;
          }
        } catch {
          // candidate not present on this host
        }
      }
      if (!otherRoot) return;
      const crossUndo = await mkdtemp(join(otherRoot, 'syncvault-xdev-undo-'));
      try {
        await createSourceFile('x.txt', 'NEW');
        await createDestFile('x.txt', 'OLD');
        const exec = new SyncExecutor({ undoDir: crossUndo });
        const backups: string[] = [];
        exec.on('undo-backup-created', (e: { backupPath: string }) => backups.push(e.backupPath));
        const result = await exec.execute(
          { ...emptyPlan(), toCopy: [makeCopyAction('x.txt', 3)] as SyncPlan['toCopy'] },
          sourceDir,
          destDir,
          'run-xdev',
        );
        expect(result.errors).toEqual([]);
        expect(await readFile(join(destDir, 'x.txt'), 'utf-8')).toBe('NEW');
        expect(await readFile(backups[0]!, 'utf-8')).toBe('OLD');
      } finally {
        await rm(crossUndo, { recursive: true, force: true });
      }
    });
  });

  // ---------------------------------------------------------------------------
  // TST-12 — a failed commit whose rollback also fails must be loud + restorable
  // ---------------------------------------------------------------------------
  describe('TST-12 — rollback failure after the original went to the trash', () => {
    it('reports where the original is and still emits an undo row', async () => {
      await createSourceFile('a.txt', 'NEW');
      await createDestFile('a.txt', 'ORIGINAL');
      const { rename: realRename } = await import('node:fs/promises');
      const exec = new SyncExecutor({
        undoDir,
        fsOps: {
          rename: async (from: string, to: string) => {
            // backup move works; committing the temp fails; restoring fails.
            if (from.includes('.svtmp-'))
              throw Object.assign(new Error('EPERM: commit'), { code: 'EPERM' });
            if (from.startsWith(undoDir))
              throw Object.assign(new Error('EPERM: restore'), { code: 'EPERM' });
            return realRename(from, to);
          },
        },
      });
      const events: Array<{ backupPath: string; action: string; originalPath: string }> = [];
      exec.on(
        'undo-backup-created',
        (e: { backupPath: string; action: string; originalPath: string }) => events.push(e),
      );

      const result = await exec.execute(
        { ...emptyPlan(), toCopy: [makeCopyAction('a.txt', 3)] as SyncPlan['toCopy'] },
        sourceDir,
        destDir,
        'run-tst12',
      );

      expect(result.errors).toHaveLength(1);
      const backupPath = join(undoDir, 'run-tst12', 'a.txt');
      expect(result.errors[0]!.error).toContain(backupPath);
      expect(await readFile(backupPath, 'utf-8')).toBe('ORIGINAL');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ backupPath, originalPath: join(destDir, 'a.txt') });
      expect((await readdir(destDir)).filter((n) => n.includes('.svtmp-'))).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // TST-26 — verify the staged bytes BEFORE they replace the destination
  // ---------------------------------------------------------------------------
  describe('TST-26 — verification happens before the destination is replaced', () => {
    it('a short staged copy leaves the existing destination untouched and no undo row', async () => {
      await createSourceFile('a.txt', 'hello'); // 5 bytes
      await createDestFile('a.txt', 'previous good version');
      const events: unknown[] = [];
      // Review 2026-11-12 #103: a real short write, not a wrong planned size.
      const exec = new SyncExecutor({
        undoDir,
        verifyAfterWrite: true,
        fsOps: { copyFile: (_from, to) => writeFile(to, 'he', { flag: 'wx' }) },
      });
      exec.on('undo-backup-created', (e) => events.push(e));

      const result = await exec.execute(
        { ...emptyPlan(), toCopy: [makeCopyAction('a.txt', 5)] as SyncPlan['toCopy'] },
        sourceDir,
        destDir,
        'run-tst26',
      );

      expect(result.errors).toHaveLength(1);
      expect(await readFile(join(destDir, 'a.txt'), 'utf-8')).toBe('previous good version');
      expect(events).toEqual([]);
      expect((await readdir(destDir)).filter((n) => n.includes('.svtmp-'))).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // CORE-15 — preserve the source mtime so the next run does not recopy
  // ---------------------------------------------------------------------------
  describe('CORE-15 — mtime is preserved on copy', () => {
    it('destination mtime equals the source mtime', async () => {
      await createSourceFile('old.txt', 'abc');
      const past = new Date('2020-01-02T03:04:05Z');
      await utimes(join(sourceDir, 'old.txt'), past, past);

      await new SyncExecutor().execute(
        { ...emptyPlan(), toCopy: [makeCopyAction('old.txt', 3)] as SyncPlan['toCopy'] },
        sourceDir,
        destDir,
        'run-mtime',
      );

      const d = await stat(join(destDir, 'old.txt'));
      expect(Math.abs(d.mtimeMs - past.getTime())).toBeLessThan(1000);
    });
  });

  // ---------------------------------------------------------------------------
  // TST-9 — manual-strategy conflicts are listed, not folded into "skipped"
  // ---------------------------------------------------------------------------
  describe('TST-9 — conflicts are exposed explicitly', () => {
    it('returns the relative paths of every unresolved conflict', async () => {
      const info = makeFileInfo('both.txt', 1);
      const plan: SyncPlan = {
        ...emptyPlan(),
        conflicts: [
          {
            type: 'conflict',
            sourcePath: 'both.txt',
            destPath: 'both.txt',
            fileInfo: info,
            conflictInfo: { sourceInfo: info, destInfo: makeFileInfo('both.txt', 2) },
          },
        ],
      };
      const result = await new SyncExecutor().execute(plan, sourceDir, destDir, 'run-conf');
      expect(result.conflicts).toEqual(['both.txt']);
    });
  });

  // ---------------------------------------------------------------------------
  // CORE-3 — undo backups must not collide case-insensitively
  // ---------------------------------------------------------------------------
  describe('CORE-3 — undo backup paths never overwrite each other', () => {
    it('two names that fold to one on win32 get distinct backup paths', async () => {
      await createDestFile('dir/Foo.txt', 'upper');
      await createDestFile('dir/foo.txt', 'lower');
      const exec = new SyncExecutor({ undoDir, platform: 'win32' });
      const backups: string[] = [];
      exec.on('undo-backup-created', (e: { backupPath: string }) => backups.push(e.backupPath));

      await exec.execute(
        {
          ...emptyPlan(),
          toDelete: [
            makeDeleteAction('dir/Foo.txt', 5),
            makeDeleteAction('dir/foo.txt', 5),
          ] as SyncPlan['toDelete'],
        },
        sourceDir,
        destDir,
        'run-fold',
      );

      expect(backups).toHaveLength(2);
      expect(backups[0]!.toLowerCase()).not.toBe(backups[1]!.toLowerCase());
      const contents = await Promise.all(backups.map((b) => readFile(b, 'utf-8')));
      expect(contents.sort()).toEqual(['lower', 'upper']);
    });

    it('a second backup of the same path in the same run does not replace the first', async () => {
      await createDestFile('x.txt', 'first');
      const exec = new SyncExecutor({ undoDir });
      const backups: string[] = [];
      exec.on('undo-backup-created', (e: { backupPath: string }) => backups.push(e.backupPath));
      await exec.execute(
        { ...emptyPlan(), toDelete: [makeDeleteAction('x.txt', 5)] as SyncPlan['toDelete'] },
        sourceDir,
        destDir,
        'run-same',
      );
      await createDestFile('x.txt', 'second');
      await exec.execute(
        { ...emptyPlan(), toDelete: [makeDeleteAction('x.txt', 6)] as SyncPlan['toDelete'] },
        sourceDir,
        destDir,
        'run-same',
      );
      expect(backups).toHaveLength(2);
      expect(backups[0]).not.toBe(backups[1]);
      expect(await readFile(backups[0]!, 'utf-8')).toBe('first');
      expect(await readFile(backups[1]!, 'utf-8')).toBe('second');
    });
  });

  // ---------------------------------------------------------------------------
  // CORE-16 — never write through a link that leads out of the write root
  // ---------------------------------------------------------------------------
  describe('CORE-16 — links in the write root are refused', () => {
    const posixOnly = process.platform === 'win32';
    let outside: string;

    beforeEach(async () => {
      outside = join(tempDir, 'outside');
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, 'target.txt'), 'OUTSIDE-UNTOUCHED');
    });

    for (const withRoots of [false, true]) {
      const label = withRoots ? 'with allowedRoots' : 'without allowedRoots';

      it(`refuses a symlink planted at the destination leaf (${label})`, async () => {
        if (posixOnly) return;
        await createSourceFile('a.txt', 'NEW');
        await symlink(join(outside, 'target.txt'), join(destDir, 'a.txt'));
        const exec = new SyncExecutor({
          undoDir,
          allowedRoots: withRoots ? [tempDir] : undefined,
        });

        const result = await exec.execute(
          { ...emptyPlan(), toCopy: [makeCopyAction('a.txt', 3)] as SyncPlan['toCopy'] },
          sourceDir,
          destDir,
          'run-leaf-link',
        );

        expect(result.errors).toHaveLength(1);
        expect(result.filesCopied).toBe(0);
        expect(await readFile(join(outside, 'target.txt'), 'utf-8')).toBe('OUTSIDE-UNTOUCHED');
        expect((await lstat(join(destDir, 'a.txt'))).isSymbolicLink()).toBe(true);
      });

      it(`refuses a symlinked subfolder that points outside the destination (${label})`, async () => {
        if (posixOnly) return;
        await createSourceFile('sub/x.txt', 'NEW');
        await symlink(outside, join(destDir, 'sub'));
        const exec = new SyncExecutor({ allowedRoots: withRoots ? [tempDir] : undefined });

        const result = await exec.execute(
          { ...emptyPlan(), toCopy: [makeCopyAction('sub/x.txt', 3)] as SyncPlan['toCopy'] },
          sourceDir,
          destDir,
          'run-dir-link',
        );

        expect(result.errors).toHaveLength(1);
        expect(await fileExists(join(outside, 'x.txt'))).toBe(false);
        expect(await readdir(outside)).toEqual(['target.txt']);
      });
    }

    it('refuses a reverse copy through a symlink at the SOURCE leaf', async () => {
      if (posixOnly) return;
      await createDestFile('r.txt', 'FROM-DEST');
      await symlink(join(outside, 'target.txt'), join(sourceDir, 'r.txt'));
      const plan: SyncPlan = {
        ...emptyPlan(),
        toCopy: [
          {
            type: 'copy',
            sourcePath: 'r.txt',
            destPath: 'r.txt',
            fileInfo: makeFileInfo('r.txt', 9),
            direction: 'reverse',
          },
        ],
      };

      const result = await new SyncExecutor({ undoDir }).execute(
        plan,
        sourceDir,
        destDir,
        'run-rev-link',
      );

      expect(result.errors).toHaveLength(1);
      expect(await readFile(join(outside, 'target.txt'), 'utf-8')).toBe('OUTSIDE-UNTOUCHED');
    });

    it('refuses to delete through a symlinked subfolder', async () => {
      if (posixOnly) return;
      await symlink(outside, join(destDir, 'sub'));
      const result = await new SyncExecutor({ undoDir }).execute(
        {
          ...emptyPlan(),
          toDelete: [makeDeleteAction('sub/target.txt', 17)] as SyncPlan['toDelete'],
        },
        sourceDir,
        destDir,
        'run-del-link',
      );
      expect(result.errors).toHaveLength(1);
      expect(await readFile(join(outside, 'target.txt'), 'utf-8')).toBe('OUTSIDE-UNTOUCHED');
    });

    it('cross-volume trash move never copies through a symlinked file (security review)', async () => {
      if (posixOnly) return;
      await symlink(join(outside, 'target.txt'), join(destDir, 'link.txt'));
      const { rename: realRename } = await import('node:fs/promises');
      const exec = new SyncExecutor({
        undoDir,
        fsOps: {
          rename: async (from: string, to: string) => {
            if (to.startsWith(undoDir)) {
              throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
            }
            return realRename(from, to);
          },
        },
      });

      const result = await exec.execute(
        { ...emptyPlan(), toDelete: [makeDeleteAction('link.txt', 17)] as SyncPlan['toDelete'] },
        sourceDir,
        destDir,
        'run-xdev-link',
      );

      expect(result.errors).toHaveLength(1);
      expect(await readFile(join(outside, 'target.txt'), 'utf-8')).toBe('OUTSIDE-UNTOUCHED');
      // Nothing of the link target was copied into the trash.
      expect(await fileExists(join(undoDir, 'run-xdev-link'))).toBe(false);
    });
  });

  describe('transfer speed (sync)', () => {
    async function run(plan: SyncPlan): Promise<SyncProgress[]> {
      const executor = new SyncExecutor();
      const events: SyncProgress[] = [];
      executor.on('progress', (p: SyncProgress) => events.push(p));
      await executor.execute(plan, sourceDir, destDir, 'run-speed');
      return events;
    }

    it('emits before a large file', async () => {
      await createSourceFile('big.bin');
      await truncate(join(sourceDir, 'big.bin'), BIG_FILE_BYTES); // sparse
      const plan: SyncPlan = {
        toCopy: [makeCopyAction('big.bin', BIG_FILE_BYTES)],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };
      const events = await run(plan);
      expect(events).toHaveLength(2);
      const pre = events[0]!;
      expect(pre.currentFileBytes).toBe(BIG_FILE_BYTES);
      expect(pre.currentFile).toBe('big.bin');
      expect(pre.bytesCopied).toBe(0);
      expect(events[1]!.currentFileBytes).toBeUndefined();
      expect(events[1]!.bytesCopied).toBe(BIG_FILE_BYTES);
    });

    it('small files emit no pre-copy sample', async () => {
      const names = ['a.txt', 'b.txt', 'c.txt'];
      for (const n of names) await createSourceFile(n, '0123456789');
      const plan: SyncPlan = {
        toCopy: names.map((n) => makeCopyAction(n, 10)),
        toDelete: [],
        toSkip: [],
        conflicts: [],
      };
      const events = await run(plan);
      expect(events).toHaveLength(3);
      for (const e of events) expect(e.currentFileBytes).toBeUndefined();
    });

    it('every sample carries the same runStartedAt', async () => {
      await createSourceFile('a.txt', 'aaa');
      await createSourceFile('b.txt', 'bbb');
      await createDestFile('c.txt', 'ccc');
      const plan: SyncPlan = {
        toCopy: [makeCopyAction('a.txt', 3), makeCopyAction('b.txt', 3)],
        toDelete: [makeDeleteAction('c.txt')],
        toSkip: [],
        conflicts: [],
      };
      const before = Date.now();
      const events = await run(plan);
      expect(events).toHaveLength(3);
      const first = events[0]!.runStartedAt;
      expect(first).toBeGreaterThanOrEqual(before);
      for (const e of events) expect(e.runStartedAt).toBe(first);
    });

    it('runStartedAt is the run row start when the caller passes one (scan included)', async () => {
      await createSourceFile('a.txt', 'aaa');
      const runRowStart = Date.now() - 60_000; // the run row, before the scan
      const executor = new SyncExecutor({ runStartedAt: runRowStart });
      const events: SyncProgress[] = [];
      executor.on('progress', (p: SyncProgress) => events.push(p));

      await executor.execute(
        { toCopy: [makeCopyAction('a.txt', 3)], toDelete: [], toSkip: [], conflicts: [] },
        sourceDir,
        destDir,
        'run-rowstart',
      );

      expect(events.length).toBeGreaterThan(0);
      for (const e of events) expect(e.runStartedAt).toBe(runRowStart);
    });
  });
});
