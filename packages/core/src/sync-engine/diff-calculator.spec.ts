import { describe, it, expect } from 'vitest';
import { DiffCalculator } from './diff-calculator.js';
import { ScannedFileTree, type ScanError } from './file-scanner.js';
import type { FileTree, FileInfo } from '../models/types.js';
import { JobType, ConflictStrategy } from '../models/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// mtimes that should count as DIFFERENT are kept more than 2 s apart: the
// diff treats up to 2 s as equal (FAT32/exFAT store mtime in 2 s steps).

function makeFileInfo(relativePath: string, size: number, mtime: number): FileInfo {
  return { relativePath, size, mtime };
}

function buildTree(files: FileInfo[]): FileTree {
  const tree: FileTree = new Map();
  for (const f of files) {
    tree.set(f.relativePath, f);
  }
  return tree;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DiffCalculator', () => {
  const calc = new DiffCalculator();

  // =========================================================================
  // Backup mode
  // =========================================================================
  describe('Backup mode (JobType.Backup)', () => {
    const jobType = JobType.Backup;
    const strategy = ConflictStrategy.SourceWins; // irrelevant for backup

    it('should copy new files only in source → toCopy', () => {
      const source = buildTree([makeFileInfo('a.txt', 100, 1000)]);
      const dest: FileTree = new Map();

      const plan = calc.calculate(source, dest, jobType, strategy);

      expect(plan.toCopy).toHaveLength(1);
      expect(plan.toCopy[0]?.fileInfo.relativePath).toBe('a.txt');
      expect(plan.toDelete).toHaveLength(0);
      expect(plan.toSkip).toHaveLength(0);
      expect(plan.conflicts).toHaveLength(0);
    });

    it('should copy modified files (source newer mtime) → toCopy', () => {
      const source = buildTree([makeFileInfo('a.txt', 100, 4000)]);
      const dest = buildTree([makeFileInfo('a.txt', 100, 1000)]);

      const plan = calc.calculate(source, dest, jobType, strategy);

      expect(plan.toCopy).toHaveLength(1);
      expect(plan.toCopy[0]?.fileInfo.relativePath).toBe('a.txt');
      expect(plan.toCopy[0]?.fileInfo.mtime).toBe(4000);
      expect(plan.toSkip).toHaveLength(0);
    });

    it('should copy modified files (different size, same mtime) → toCopy', () => {
      const source = buildTree([makeFileInfo('a.txt', 200, 1000)]);
      const dest = buildTree([makeFileInfo('a.txt', 100, 1000)]);

      const plan = calc.calculate(source, dest, jobType, strategy);

      expect(plan.toCopy).toHaveLength(1);
      expect(plan.toCopy[0]?.fileInfo.size).toBe(200);
    });

    it('should skip unchanged files (same mtime and size) → toSkip', () => {
      const source = buildTree([makeFileInfo('a.txt', 100, 1000)]);
      const dest = buildTree([makeFileInfo('a.txt', 100, 1000)]);

      const plan = calc.calculate(source, dest, jobType, strategy);

      expect(plan.toSkip).toHaveLength(1);
      expect(plan.toSkip[0]?.fileInfo.relativePath).toBe('a.txt');
      expect(plan.toCopy).toHaveLength(0);
    });

    it('should skip files only in destination (backup never deletes)', () => {
      const source: FileTree = new Map();
      const dest = buildTree([makeFileInfo('orphan.txt', 50, 500)]);

      const plan = calc.calculate(source, dest, jobType, strategy);

      expect(plan.toSkip).toHaveLength(1);
      expect(plan.toSkip[0]?.fileInfo.relativePath).toBe('orphan.txt');
      expect(plan.toDelete).toHaveLength(0);
    });

    it('should return an empty plan when source is empty', () => {
      const source: FileTree = new Map();
      const dest: FileTree = new Map();

      const plan = calc.calculate(source, dest, jobType, strategy);

      expect(plan.toCopy).toHaveLength(0);
      expect(plan.toDelete).toHaveLength(0);
      expect(plan.toSkip).toHaveLength(0);
      expect(plan.conflicts).toHaveLength(0);
    });

    it('should copy all source files when destination is empty', () => {
      const source = buildTree([
        makeFileInfo('a.txt', 100, 1000),
        makeFileInfo('b.txt', 200, 2000),
        makeFileInfo('c.txt', 300, 3000),
      ]);
      const dest: FileTree = new Map();

      const plan = calc.calculate(source, dest, jobType, strategy);

      expect(plan.toCopy).toHaveLength(3);
      expect(plan.toSkip).toHaveLength(0);
    });
  });

  // =========================================================================
  // One-way sync mode
  // =========================================================================
  describe('One-way sync mode (JobType.SyncOne)', () => {
    const jobType = JobType.SyncOne;
    const strategy = ConflictStrategy.SourceWins; // irrelevant for one-way

    it('should copy new files only in source → toCopy', () => {
      const source = buildTree([makeFileInfo('new.txt', 100, 1000)]);
      const dest: FileTree = new Map();

      const plan = calc.calculate(source, dest, jobType, strategy);

      expect(plan.toCopy).toHaveLength(1);
      expect(plan.toCopy[0]?.fileInfo.relativePath).toBe('new.txt');
    });

    it('should copy modified files (source newer mtime) → toCopy', () => {
      const source = buildTree([makeFileInfo('a.txt', 100, 4000)]);
      const dest = buildTree([makeFileInfo('a.txt', 100, 1000)]);

      const plan = calc.calculate(source, dest, jobType, strategy);

      expect(plan.toCopy).toHaveLength(1);
      expect(plan.toCopy[0]?.fileInfo.mtime).toBe(4000);
    });

    it('should copy modified files (different size, same mtime) → toCopy', () => {
      const source = buildTree([makeFileInfo('a.txt', 999, 1000)]);
      const dest = buildTree([makeFileInfo('a.txt', 100, 1000)]);

      const plan = calc.calculate(source, dest, jobType, strategy);

      expect(plan.toCopy).toHaveLength(1);
      expect(plan.toCopy[0]?.fileInfo.size).toBe(999);
    });

    it('should skip unchanged files → toSkip', () => {
      const source = buildTree([makeFileInfo('same.txt', 100, 1000)]);
      const dest = buildTree([makeFileInfo('same.txt', 100, 1000)]);

      const plan = calc.calculate(source, dest, jobType, strategy);

      expect(plan.toSkip).toHaveLength(1);
      expect(plan.toCopy).toHaveLength(0);
    });

    it('should delete files only in destination (mirror behavior)', () => {
      // A non-empty source: an EMPTY one withholds every delete (ENG-4).
      const source = buildTree([makeFileInfo('keep.txt', 10, 100)]);
      const dest = buildTree([makeFileInfo('orphan.txt', 50, 500)]);

      const plan = calc.calculate(source, dest, jobType, strategy);

      expect(plan.toDelete).toHaveLength(1);
      expect(plan.toDelete[0]?.fileInfo.relativePath).toBe('orphan.txt');
      expect(plan.toDelete[0]?.type).toBe('delete');
      expect(plan.toDelete[0]?.destPath).toBe('orphan.txt');
    });

    // ENG-4: this used to assert that an empty source deletes the whole
    // destination. An empty source is usually an unplugged drive or a cloud
    // folder before sign-in — the deletes are withheld and reported instead.
    it('withholds every delete when the source is empty (ENG-4)', () => {
      const source: FileTree = new Map();
      const dest = buildTree([
        makeFileInfo('a.txt', 100, 1000),
        makeFileInfo('b.txt', 200, 2000),
        makeFileInfo('c.txt', 300, 3000),
      ]);

      const plan = calc.calculate(source, dest, jobType, strategy);

      expect(plan.toDelete).toHaveLength(0);
      expect(plan.withheldDeletes).toBe(3);
      expect(plan.toSkip).toHaveLength(3);
      expect(plan.toCopy).toHaveLength(0);
    });

    it('should copy all source files when destination is empty', () => {
      const source = buildTree([
        makeFileInfo('a.txt', 100, 1000),
        makeFileInfo('b.txt', 200, 2000),
      ]);
      const dest: FileTree = new Map();

      const plan = calc.calculate(source, dest, jobType, strategy);

      expect(plan.toCopy).toHaveLength(2);
      expect(plan.toDelete).toHaveLength(0);
    });

    // FIND-1: deleteOrphans=false must NOT delete destination-only files.
    it('should KEEP dest-only files (skip, not delete) when deleteOrphans=false', () => {
      const source = buildTree([makeFileInfo('a.txt', 100, 1000)]);
      const dest = buildTree([
        makeFileInfo('a.txt', 100, 1000),
        makeFileInfo('orphan.txt', 50, 500),
      ]);

      const plan = calc.calculate(source, dest, jobType, strategy, /* deleteOrphans */ false);

      expect(plan.toDelete).toHaveLength(0);
      expect(plan.toSkip.some((s) => s.fileInfo.relativePath === 'orphan.txt')).toBe(true);
    });

    it('should delete dest-only files when deleteOrphans=true (explicit)', () => {
      const source = buildTree([makeFileInfo('keep.txt', 10, 100)]);
      const dest = buildTree([makeFileInfo('orphan.txt', 50, 500)]);

      const plan = calc.calculate(source, dest, jobType, strategy, /* deleteOrphans */ true);

      expect(plan.toDelete).toHaveLength(1);
      expect(plan.toDelete[0]?.fileInfo.relativePath).toBe('orphan.txt');
    });
  });

  // =========================================================================
  // Bidirectional sync mode
  // =========================================================================
  describe('Bidirectional sync mode (JobType.SyncTwo)', () => {
    const jobType = JobType.SyncTwo;

    it('should copy files only in source → toCopy', () => {
      const source = buildTree([makeFileInfo('src-only.txt', 100, 1000)]);
      const dest: FileTree = new Map();

      const plan = calc.calculate(source, dest, jobType, ConflictStrategy.Manual);

      expect(plan.toCopy).toHaveLength(1);
      expect(plan.toCopy[0]?.fileInfo.relativePath).toBe('src-only.txt');
    });

    it('should copy files only in dest → toCopy (reversed)', () => {
      const source: FileTree = new Map();
      const dest = buildTree([makeFileInfo('dest-only.txt', 200, 2000)]);

      const plan = calc.calculate(source, dest, jobType, ConflictStrategy.Manual);

      expect(plan.toCopy).toHaveLength(1);
      expect(plan.toCopy[0]?.fileInfo.relativePath).toBe('dest-only.txt');
      expect(plan.toDelete).toHaveLength(0);
      // ENGINE-B1: dest-only files in sync-two mode must be flagged
      // as reverse-copy actions so the executor reads from destRoot
      // and writes to sourceRoot instead of silently no-op'ing.
      expect(plan.toCopy[0]?.direction).toBe('reverse');
    });

    it('should skip same files → toSkip', () => {
      const source = buildTree([makeFileInfo('same.txt', 100, 1000)]);
      const dest = buildTree([makeFileInfo('same.txt', 100, 1000)]);

      const plan = calc.calculate(source, dest, jobType, ConflictStrategy.Manual);

      expect(plan.toSkip).toHaveLength(1);
      expect(plan.toCopy).toHaveLength(0);
      expect(plan.conflicts).toHaveLength(0);
    });

    describe('newer-wins strategy', () => {
      const strategy = ConflictStrategy.NewerWins;

      it('should pick the source file when source is newer', () => {
        const source = buildTree([makeFileInfo('file.txt', 100, 4000)]);
        const dest = buildTree([makeFileInfo('file.txt', 100, 1000)]);

        const plan = calc.calculate(source, dest, jobType, strategy);

        expect(plan.toCopy).toHaveLength(1);
        expect(plan.toCopy[0]?.fileInfo.mtime).toBe(4000);
        expect(plan.conflicts).toHaveLength(0);
        // Forward direction — source → dest
        expect(plan.toCopy[0]?.direction ?? 'forward').toBe('forward');
      });

      it('should pick the dest file when dest is newer', () => {
        const source = buildTree([makeFileInfo('file.txt', 100, 1000)]);
        const dest = buildTree([makeFileInfo('file.txt', 100, 4000)]);

        const plan = calc.calculate(source, dest, jobType, strategy);

        expect(plan.toCopy).toHaveLength(1);
        expect(plan.toCopy[0]?.fileInfo.mtime).toBe(4000);
        expect(plan.conflicts).toHaveLength(0);
        // ENGINE-B1: dest newer means the winner is on the destination
        // side — the copy must travel back to source, hence reverse.
        expect(plan.toCopy[0]?.direction).toBe('reverse');
      });

      it('should pick the source file when mtimes are equal (source wins tie)', () => {
        const source = buildTree([makeFileInfo('file.txt', 200, 1000)]);
        const dest = buildTree([makeFileInfo('file.txt', 100, 1000)]);

        const plan = calc.calculate(source, dest, jobType, strategy);

        // Same mtime but different size → files differ; source mtime >= dest mtime
        expect(plan.toCopy).toHaveLength(1);
        expect(plan.toCopy[0]?.fileInfo.size).toBe(200);
      });
    });

    describe('source-wins strategy', () => {
      const strategy = ConflictStrategy.SourceWins;

      it('should always pick source file in conflicts', () => {
        const source = buildTree([makeFileInfo('file.txt', 100, 1000)]);
        const dest = buildTree([makeFileInfo('file.txt', 200, 2000)]);

        const plan = calc.calculate(source, dest, jobType, strategy);

        expect(plan.toCopy).toHaveLength(1);
        expect(plan.toCopy[0]?.fileInfo.relativePath).toBe('file.txt');
        expect(plan.toCopy[0]?.fileInfo.size).toBe(100);
        expect(plan.toCopy[0]?.fileInfo.mtime).toBe(1000);
        expect(plan.conflicts).toHaveLength(0);
      });

      it('should pick source even when dest is newer', () => {
        const source = buildTree([makeFileInfo('data.bin', 500, 1000)]);
        const dest = buildTree([makeFileInfo('data.bin', 600, 9000)]);

        const plan = calc.calculate(source, dest, jobType, strategy);

        expect(plan.toCopy).toHaveLength(1);
        expect(plan.toCopy[0]?.fileInfo.mtime).toBe(1000);
      });
    });

    describe('manual strategy', () => {
      const strategy = ConflictStrategy.Manual;

      it('should put conflicting files in conflicts array', () => {
        const source = buildTree([makeFileInfo('file.txt', 100, 2000)]);
        const dest = buildTree([makeFileInfo('file.txt', 200, 1000)]);

        const plan = calc.calculate(source, dest, jobType, strategy);

        expect(plan.conflicts).toHaveLength(1);
        expect(plan.toCopy).toHaveLength(0);

        const conflict = plan.conflicts[0]!;
        expect(conflict.type).toBe('conflict');
        expect(conflict.conflictInfo).toBeDefined();
        // v0.2.2: conflictInfo is now required on SyncConflictAction
        // so the non-null assertion is no longer needed.
        expect(conflict.conflictInfo.sourceInfo.size).toBe(100);
        expect(conflict.conflictInfo.destInfo.size).toBe(200);
      });

      it('should include both source and dest info in conflictInfo', () => {
        const source = buildTree([makeFileInfo('doc.md', 300, 5000)]);
        const dest = buildTree([makeFileInfo('doc.md', 400, 6000)]);

        const plan = calc.calculate(source, dest, jobType, strategy);

        expect(plan.conflicts).toHaveLength(1);
        const info = plan.conflicts[0]!.conflictInfo;
        expect(info.sourceInfo.mtime).toBe(5000);
        expect(info.sourceInfo.size).toBe(300);
        expect(info.destInfo.mtime).toBe(6000);
        expect(info.destInfo.size).toBe(400);
      });
    });
  });

  // =========================================================================
  // Edge cases
  // =========================================================================
  describe('Edge cases', () => {
    it('should return empty plan when both trees are empty', () => {
      const source: FileTree = new Map();
      const dest: FileTree = new Map();

      for (const jobType of [JobType.Backup, JobType.SyncOne, JobType.SyncTwo]) {
        const plan = calc.calculate(source, dest, jobType, ConflictStrategy.Manual);

        expect(plan.toCopy).toHaveLength(0);
        expect(plan.toDelete).toHaveLength(0);
        expect(plan.toSkip).toHaveLength(0);
        expect(plan.conflicts).toHaveLength(0);
      }
    });

    it('should treat files with same mtime but different size as modified', () => {
      const source = buildTree([makeFileInfo('a.txt', 999, 1000)]);
      const dest = buildTree([makeFileInfo('a.txt', 100, 1000)]);

      // Backup mode
      const backupPlan = calc.calculate(source, dest, JobType.Backup, ConflictStrategy.SourceWins);
      expect(backupPlan.toCopy).toHaveLength(1);
      expect(backupPlan.toSkip).toHaveLength(0);

      // One-way sync
      const syncOnePlan = calc.calculate(
        source,
        dest,
        JobType.SyncOne,
        ConflictStrategy.SourceWins,
      );
      expect(syncOnePlan.toCopy).toHaveLength(1);
      expect(syncOnePlan.toSkip).toHaveLength(0);

      // Bidirectional with manual → conflict
      const syncTwoPlan = calc.calculate(source, dest, JobType.SyncTwo, ConflictStrategy.Manual);
      expect(syncTwoPlan.conflicts).toHaveLength(1);
      expect(syncTwoPlan.toSkip).toHaveLength(0);
    });

    it('should handle very large file trees (100+ files) correctly', () => {
      const sourceFiles: FileInfo[] = [];
      const destFiles: FileInfo[] = [];

      // 50 files only in source
      for (let i = 0; i < 50; i++) {
        sourceFiles.push(makeFileInfo(`src-only/file${i}.txt`, 100 + i, 1000));
      }

      // 30 files only in dest
      for (let i = 0; i < 30; i++) {
        destFiles.push(makeFileInfo(`dest-only/file${i}.txt`, 200 + i, 2000));
      }

      // 40 files in both — same (unchanged)
      for (let i = 0; i < 40; i++) {
        const info = makeFileInfo(`shared/same${i}.txt`, 300, 3000);
        sourceFiles.push(info);
        destFiles.push(makeFileInfo(`shared/same${i}.txt`, 300, 3000));
      }

      // 20 files in both — modified (different mtime)
      for (let i = 0; i < 20; i++) {
        sourceFiles.push(makeFileInfo(`shared/mod${i}.txt`, 400, 8000));
        destFiles.push(makeFileInfo(`shared/mod${i}.txt`, 400, 4000));
      }

      const source = buildTree(sourceFiles);
      const dest = buildTree(destFiles);

      // One-way sync: 50 new + 20 modified = 70 copies, 30 deletes, 40 skips
      const plan = calc.calculate(source, dest, JobType.SyncOne, ConflictStrategy.SourceWins);

      expect(plan.toCopy).toHaveLength(70);
      expect(plan.toDelete).toHaveLength(30);
      expect(plan.toSkip).toHaveLength(40);
      expect(plan.conflicts).toHaveLength(0);
    });

    it('should handle large bidirectional tree with mixed strategies', () => {
      const sourceFiles: FileInfo[] = [];
      const destFiles: FileInfo[] = [];

      // 30 files only in source
      for (let i = 0; i < 30; i++) {
        sourceFiles.push(makeFileInfo(`src/f${i}.txt`, 100, 1000));
      }

      // 25 files only in dest
      for (let i = 0; i < 25; i++) {
        destFiles.push(makeFileInfo(`dst/f${i}.txt`, 200, 2000));
      }

      // 20 unchanged files
      for (let i = 0; i < 20; i++) {
        sourceFiles.push(makeFileInfo(`both/same${i}.txt`, 300, 3000));
        destFiles.push(makeFileInfo(`both/same${i}.txt`, 300, 3000));
      }

      // 15 conflicting files
      for (let i = 0; i < 15; i++) {
        sourceFiles.push(makeFileInfo(`both/diff${i}.txt`, 400, 4000));
        destFiles.push(makeFileInfo(`both/diff${i}.txt`, 500, 5000));
      }

      const source = buildTree(sourceFiles);
      const dest = buildTree(destFiles);

      // Bidirectional with manual: 30 source-only + 25 dest-only = 55 copies,
      // 20 skips, 15 conflicts
      const plan = calc.calculate(source, dest, JobType.SyncTwo, ConflictStrategy.Manual);

      expect(plan.toCopy).toHaveLength(55); // 30 + 25
      expect(plan.toSkip).toHaveLength(20);
      expect(plan.conflicts).toHaveLength(15);
      expect(plan.toDelete).toHaveLength(0);
    });

    it('should handle files with matching paths in nested directories', () => {
      const source = buildTree([
        makeFileInfo('a/b/c/deep.txt', 100, 1000),
        makeFileInfo('x/y.txt', 50, 500),
      ]);
      const dest = buildTree([
        makeFileInfo('a/b/c/deep.txt', 100, 1000),
        makeFileInfo('x/y.txt', 75, 500),
      ]);

      const plan = calc.calculate(source, dest, JobType.Backup, ConflictStrategy.SourceWins);

      // deep.txt is identical → skip; y.txt has different size → copy
      expect(plan.toSkip).toHaveLength(1);
      expect(plan.toCopy).toHaveLength(1);
      expect(plan.toCopy[0]?.fileInfo.relativePath).toBe('x/y.txt');
    });

    it('should not produce duplicates when a file is in both trees', () => {
      const source = buildTree([makeFileInfo('a.txt', 100, 1000)]);
      const dest = buildTree([makeFileInfo('a.txt', 100, 1000)]);

      const plan = calc.calculate(source, dest, JobType.SyncTwo, ConflictStrategy.Manual);

      const totalActions =
        plan.toCopy.length + plan.toDelete.length + plan.toSkip.length + plan.conflicts.length;
      expect(totalActions).toBe(1); // just one skip
    });

    it('should copy source file when dest has older mtime in backup mode', () => {
      const source = buildTree([makeFileInfo('report.pdf', 5000, 1000)]);
      const dest = buildTree([makeFileInfo('report.pdf', 5000, 4000)]);

      // Source is older but different mtime → still counts as modified in backup
      const plan = calc.calculate(source, dest, JobType.Backup, ConflictStrategy.SourceWins);

      expect(plan.toCopy).toHaveLength(1);
      expect(plan.toCopy[0]?.fileInfo.mtime).toBe(1000);
    });
  });

  // =========================================================================
  // Mixed scenario integration tests
  // =========================================================================
  describe('Mixed scenarios', () => {
    it('should handle a realistic backup scenario with mixed file states', () => {
      const source = buildTree([
        makeFileInfo('readme.md', 500, 1000), // unchanged
        makeFileInfo('src/app.ts', 1000, 2000), // modified (newer)
        makeFileInfo('src/new.ts', 300, 3000), // new
      ]);
      const dest = buildTree([
        makeFileInfo('readme.md', 500, 1000), // unchanged
        makeFileInfo('src/app.ts', 800, 1500), // older version
        makeFileInfo('old-file.txt', 100, 500), // orphan in dest
      ]);

      const plan = calc.calculate(source, dest, JobType.Backup, ConflictStrategy.SourceWins);

      expect(plan.toCopy).toHaveLength(2); // app.ts (modified) + new.ts
      expect(plan.toSkip).toHaveLength(2); // readme.md (unchanged) + old-file.txt (orphan)
      expect(plan.toDelete).toHaveLength(0); // backup never deletes
    });

    it('should handle a realistic one-way sync with deletions', () => {
      const source = buildTree([
        makeFileInfo('index.html', 200, 5000),
        makeFileInfo('style.css', 400, 5000),
      ]);
      const dest = buildTree([
        makeFileInfo('index.html', 200, 5000), // same
        makeFileInfo('style.css', 300, 4000), // outdated
        makeFileInfo('old-page.html', 100, 1000), // orphan → delete
      ]);

      const plan = calc.calculate(source, dest, JobType.SyncOne, ConflictStrategy.SourceWins);

      expect(plan.toCopy).toHaveLength(1); // style.css updated
      expect(plan.toSkip).toHaveLength(1); // index.html same
      expect(plan.toDelete).toHaveLength(1); // old-page.html orphan
      expect(plan.toDelete[0]?.fileInfo.relativePath).toBe('old-page.html');
    });

    it('should handle a realistic bidirectional sync with mixed conflict strategies', () => {
      const source = buildTree([
        makeFileInfo('shared.txt', 100, 3000), // conflict: source newer
        makeFileInfo('src-only.txt', 200, 1000), // new in source
        makeFileInfo('unchanged.txt', 300, 2000), // same
      ]);
      const dest = buildTree([
        makeFileInfo('shared.txt', 150, 2000), // conflict: dest older
        makeFileInfo('dest-only.txt', 250, 1500), // new in dest
        makeFileInfo('unchanged.txt', 300, 2000), // same
      ]);

      // newer-wins: source wins shared.txt (3000 > 2000)
      const plan = calc.calculate(source, dest, JobType.SyncTwo, ConflictStrategy.NewerWins);

      expect(plan.toCopy).toHaveLength(3); // shared.txt + src-only + dest-only
      expect(plan.toSkip).toHaveLength(1); // unchanged.txt
      expect(plan.conflicts).toHaveLength(0);
      expect(plan.toDelete).toHaveLength(0);

      // Verify the right version of shared.txt was picked
      const sharedAction = plan.toCopy.find((a) => a.fileInfo.relativePath === 'shared.txt');
      expect(sharedAction).toBeDefined();
      expect(sharedAction!.fileInfo.mtime).toBe(3000); // source is newer
    });
  });

  // =========================================================================
  // Hash-aware comparison (FUNC-H-01)
  // =========================================================================
  describe('hash-aware comparison (FUNC-H-01)', () => {
    function withHash(relativePath: string, size: number, mtime: number, hash: string): FileInfo {
      return { relativePath, size, mtime, hash };
    }

    it('treats same size+mtime but DIFFERENT hash as modified → copy (silent-edit detection)', () => {
      // The charter's worst case: an in-place edit that preserves byte size
      // AND mtime. With computeHash enabled this MUST be detected as changed,
      // otherwise the run reports success without copying the new content.
      const source = buildTree([withHash('a.txt', 100, 1000, 'aaaa')]);
      const dest = buildTree([withHash('a.txt', 100, 1000, 'bbbb')]);

      const plan = calc.calculate(source, dest, JobType.Backup, ConflictStrategy.SourceWins);

      expect(plan.toCopy).toHaveLength(1);
      expect(plan.toSkip).toHaveLength(0);
    });

    it('treats EQUAL hash as identical even when mtime drifts → skip (no needless re-copy)', () => {
      const source = buildTree([withHash('a.txt', 100, 9000, 'aaaa')]);
      const dest = buildTree([withHash('a.txt', 100, 1000, 'aaaa')]);

      const plan = calc.calculate(source, dest, JobType.Backup, ConflictStrategy.SourceWins);

      expect(plan.toSkip).toHaveLength(1);
      expect(plan.toCopy).toHaveLength(0);
    });

    it('detects a same-size content edit in one-way sync via hash → copy', () => {
      const source = buildTree([withHash('doc.bin', 2048, 5000, 'cafe')]);
      const dest = buildTree([withHash('doc.bin', 2048, 5000, 'beef')]);

      const plan = calc.calculate(source, dest, JobType.SyncOne, ConflictStrategy.SourceWins);

      expect(plan.toCopy).toHaveLength(1);
      expect(plan.toSkip).toHaveLength(0);
    });

    it('falls back to size+mtime when hash is absent on either side', () => {
      // Hash only on source (computeHash mid-rollout / hash failed on dest):
      // must not crash and must use the metadata heuristic.
      const source = buildTree([withHash('a.txt', 100, 1000, 'aaaa')]);
      const dest = buildTree([makeFileInfo('a.txt', 100, 1000)]);

      const plan = calc.calculate(source, dest, JobType.Backup, ConflictStrategy.SourceWins);

      expect(plan.toSkip).toHaveLength(1);
      expect(plan.toCopy).toHaveLength(0);
    });

    it('equal hash overrides a size difference (defensive: hash is authoritative)', () => {
      const source = buildTree([withHash('a.txt', 100, 1000, 'aaaa')]);
      const dest = buildTree([withHash('a.txt', 200, 1000, 'aaaa')]);

      const plan = calc.calculate(source, dest, JobType.Backup, ConflictStrategy.SourceWins);

      expect(plan.toSkip).toHaveLength(1);
      expect(plan.toCopy).toHaveLength(0);
    });
  });

  // =========================================================================
  // CORE-1 — never delete what the scan could not see
  // =========================================================================
  describe('CORE-1 — unscanned source folders block deletes', () => {
    function scannedTree(files: FileInfo[], unscanned: string[]): ScannedFileTree {
      const tree = new ScannedFileTree();
      for (const f of files) tree.set(f.relativePath, f);
      for (const rel of unscanned) {
        const err: ScanError = {
          path: `/abs/${rel}`,
          relativePath: rel,
          kind: 'readdir',
          message: 'EACCES',
        };
        tree.scanErrors.push(err);
        tree.unscannedPaths.push(rel);
      }
      return tree;
    }

    it('plans no delete under an unreadable source folder (and its subtree)', () => {
      const source = scannedTree([makeFileInfo('keep.txt', 1, 1000)], ['photos']);
      const dest = buildTree([
        makeFileInfo('keep.txt', 1, 1000),
        makeFileInfo('photos/a.jpg', 1, 1000),
        makeFileInfo('photos/2024/b.jpg', 1, 1000),
        makeFileInfo('photos-old/c.jpg', 1, 1000), // sibling with shared prefix
        makeFileInfo('orphan.txt', 1, 1000),
      ]);

      const plan = calc.calculate(source, dest, JobType.SyncOne, ConflictStrategy.SourceWins, true);

      expect(plan.toDelete.map((a) => a.destPath).sort()).toEqual([
        'orphan.txt',
        'photos-old/c.jpg',
      ]);
      expect(plan.scanErrors).toHaveLength(1);
      expect(plan.scanErrors[0]?.relativePath).toBe('photos');
    });

    it('plans no delete at all when the source root itself could not be listed', () => {
      const source = scannedTree([], ['']);
      const dest = buildTree([makeFileInfo('a.txt', 1, 1000), makeFileInfo('d/b.txt', 1, 1000)]);
      const plan = calc.calculate(source, dest, JobType.SyncOne, ConflictStrategy.SourceWins, true);
      expect(plan.toDelete).toEqual([]);
    });

    it('does not delete a destination file whose source twin could not be stat-ed', () => {
      const source = scannedTree([], ['locked.docx']);
      const dest = buildTree([makeFileInfo('locked.docx', 1, 1000)]);
      const plan = calc.calculate(source, dest, JobType.SyncOne, ConflictStrategy.SourceWins, true);
      expect(plan.toDelete).toEqual([]);
    });

    it('SyncTwo: no reverse copy into an unreadable source folder', () => {
      const source = scannedTree([], ['docs']);
      const dest = buildTree([
        makeFileInfo('docs/a.txt', 1, 1000),
        makeFileInfo('new.txt', 1, 1000),
      ]);
      const plan = calc.calculate(source, dest, JobType.SyncTwo, ConflictStrategy.NewerWins);
      expect(plan.toCopy.map((a) => a.destPath)).toEqual(['new.txt']);
    });

    it('SyncTwo: no forward copy into an unreadable destination folder', () => {
      const source = buildTree([
        makeFileInfo('docs/a.txt', 1, 1000),
        makeFileInfo('new.txt', 1, 1000),
      ]);
      const dest = scannedTree([], ['docs']);
      const plan = calc.calculate(source, dest, JobType.SyncTwo, ConflictStrategy.NewerWins);
      expect(plan.toCopy.map((a) => a.destPath)).toEqual(['new.txt']);
      expect(plan.scanErrors).toHaveLength(1);
    });

    it('exposes an empty scanErrors list for clean trees', () => {
      const plan = calc.calculate(
        buildTree([]),
        buildTree([]),
        JobType.SyncOne,
        ConflictStrategy.SourceWins,
      );
      expect(plan.scanErrors).toEqual([]);
    });
  });

  // =========================================================================
  // CORE-3 — case-only renames on a case-insensitive (Windows) filesystem
  // =========================================================================
  describe('CORE-3 — case-only rename on win32', () => {
    const winCalc = new DiffCalculator({ platform: 'win32' });

    it('does not delete the "orphan" old-case name (it is the same NTFS file)', () => {
      const source = buildTree([makeFileInfo('Docs/Foo.txt', 5, 1000)]);
      const dest = buildTree([makeFileInfo('docs/foo.txt', 5, 1000)]);

      const plan = winCalc.calculate(
        source,
        dest,
        JobType.SyncOne,
        ConflictStrategy.SourceWins,
        true,
      );

      expect(plan.toDelete).toEqual([]);
      // The new case is written so the destination ends up named like the source.
      expect(plan.toCopy.map((a) => a.destPath)).toEqual(['Docs/Foo.txt']);
    });

    it('skips an identically-cased identical file as before', () => {
      const source = buildTree([makeFileInfo('Foo.txt', 5, 1000)]);
      const dest = buildTree([makeFileInfo('Foo.txt', 5, 1000)]);
      const plan = winCalc.calculate(
        source,
        dest,
        JobType.SyncOne,
        ConflictStrategy.SourceWins,
        true,
      );
      expect(plan.toSkip).toHaveLength(1);
      expect(plan.toCopy).toHaveLength(0);
    });

    it('folds case when matching unscanned folders', () => {
      const tree = new ScannedFileTree();
      tree.unscannedPaths.push('Photos');
      const dest = buildTree([makeFileInfo('photos/a.jpg', 1, 1000)]);
      const plan = winCalc.calculate(
        tree,
        dest,
        JobType.SyncOne,
        ConflictStrategy.SourceWins,
        true,
      );
      expect(plan.toDelete).toEqual([]);
    });

    it('SyncTwo case-only difference never copies the dest name back as a second file', () => {
      const source = buildTree([makeFileInfo('Foo.txt', 5, 1000)]);
      const dest = buildTree([makeFileInfo('foo.txt', 5, 1000)]);
      const plan = winCalc.calculate(source, dest, JobType.SyncTwo, ConflictStrategy.NewerWins);
      expect(plan.toCopy.filter((a) => a.direction === 'reverse')).toEqual([]);
      expect(plan.toDelete).toEqual([]);
    });

    it('keeps case-sensitive behaviour on linux', () => {
      const linuxCalc = new DiffCalculator({ platform: 'linux' });
      const source = buildTree([makeFileInfo('Foo.txt', 5, 1000)]);
      const dest = buildTree([makeFileInfo('foo.txt', 5, 1000)]);
      const plan = linuxCalc.calculate(
        source,
        dest,
        JobType.SyncOne,
        ConflictStrategy.SourceWins,
        true,
      );
      expect(plan.toCopy.map((a) => a.destPath)).toEqual(['Foo.txt']);
      expect(plan.toDelete.map((a) => a.destPath)).toEqual(['foo.txt']);
    });
  });
});
