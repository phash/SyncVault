// ---------------------------------------------------------------------------
// SyncVault — BackupVerifier Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BackupVerifier } from './backup-verifier.js';
import type { FileVerificationResult, VerificationProgress } from './backup-verifier.js';

describe('BackupVerifier', () => {
  let tempDir: string;
  let sourceDir: string;
  let destDir: string;
  let verifier: BackupVerifier;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'syncvault-verify-test-'));
    sourceDir = join(tempDir, 'source');
    destDir = join(tempDir, 'dest');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(destDir, { recursive: true });
    verifier = new BackupVerifier();
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  async function createFile(dir: string, relativePath: string, content: string): Promise<void> {
    const fullPath = join(dir, ...relativePath.split('/'));
    await mkdir(join(fullPath, '..'), { recursive: true });
    await writeFile(fullPath, content, 'utf-8');
  }

  // ---------------------------------------------------------------------------
  // verifyFile
  // ---------------------------------------------------------------------------

  describe('verifyFile', () => {
    it('should return match for identical files', async () => {
      const content = 'hello world';
      await createFile(sourceDir, 'test.txt', content);
      await createFile(destDir, 'test.txt', content);

      const result = await verifier.verifyFile(
        join(sourceDir, 'test.txt'),
        join(destDir, 'test.txt'),
      );

      expect(result.status).toBe('match');
      expect(result.sourceHash).toBeDefined();
      expect(result.destHash).toBeDefined();
      expect(result.sourceHash).toBe(result.destHash);
    });

    it('should return mismatch for different files', async () => {
      await createFile(sourceDir, 'test.txt', 'content A');
      await createFile(destDir, 'test.txt', 'content B');

      const result = await verifier.verifyFile(
        join(sourceDir, 'test.txt'),
        join(destDir, 'test.txt'),
      );

      expect(result.status).toBe('mismatch');
      expect(result.sourceHash).toBeDefined();
      expect(result.destHash).toBeDefined();
      expect(result.sourceHash).not.toBe(result.destHash);
    });

    it('should return missing when dest file does not exist', async () => {
      await createFile(sourceDir, 'test.txt', 'content');

      const result = await verifier.verifyFile(
        join(sourceDir, 'test.txt'),
        join(destDir, 'test.txt'),
      );

      expect(result.status).toBe('missing');
      expect(result.sourceHash).toBeDefined();
      expect(result.destHash).toBeUndefined();
    });

    it('should return error when source file does not exist', async () => {
      const result = await verifier.verifyFile(
        join(sourceDir, 'nonexistent.txt'),
        join(destDir, 'nonexistent.txt'),
      );

      expect(result.status).toBe('error');
    });
  });

  // ---------------------------------------------------------------------------
  // verifyRun
  // ---------------------------------------------------------------------------

  describe('verifyRun', () => {
    it('should verify all matching files and return a correct report', async () => {
      await createFile(sourceDir, 'a.txt', 'aaa');
      await createFile(sourceDir, 'b.txt', 'bbb');
      await createFile(sourceDir, 'sub/c.txt', 'ccc');

      await createFile(destDir, 'a.txt', 'aaa');
      await createFile(destDir, 'b.txt', 'bbb');
      await createFile(destDir, 'sub/c.txt', 'ccc');

      const report = await verifier.verifyRun('run-1', sourceDir, destDir);

      expect(report.runId).toBe('run-1');
      expect(report.totalFiles).toBe(3);
      expect(report.verified).toBe(3);
      expect(report.mismatched).toBe(0);
      expect(report.missing).toBe(0);
      expect(report.errors).toBe(0);
      expect(report.duration).toBeGreaterThanOrEqual(0);
      expect(report.files).toHaveLength(3);
    });

    it('should detect mismatched content', async () => {
      await createFile(sourceDir, 'file.txt', 'original');
      await createFile(destDir, 'file.txt', 'corrupted');

      const report = await verifier.verifyRun('run-2', sourceDir, destDir);

      expect(report.totalFiles).toBe(1);
      expect(report.verified).toBe(0);
      expect(report.mismatched).toBe(1);
      expect(report.files[0]!.status).toBe('mismatch');
    });

    it('should detect missing files in destination', async () => {
      await createFile(sourceDir, 'exists.txt', 'content');
      await createFile(sourceDir, 'missing.txt', 'content');
      await createFile(destDir, 'exists.txt', 'content');

      const report = await verifier.verifyRun('run-3', sourceDir, destDir);

      expect(report.totalFiles).toBe(2);
      expect(report.verified).toBe(1);
      expect(report.missing).toBe(1);

      const missingFile = report.files.find((f) => f.path === 'missing.txt');
      expect(missingFile).toBeDefined();
      expect(missingFile!.status).toBe('missing');
    });

    it('should handle mixed results (match, mismatch, missing)', async () => {
      await createFile(sourceDir, 'match.txt', 'same');
      await createFile(sourceDir, 'mismatch.txt', 'original');
      await createFile(sourceDir, 'missing.txt', 'only-source');

      await createFile(destDir, 'match.txt', 'same');
      await createFile(destDir, 'mismatch.txt', 'different');

      const report = await verifier.verifyRun('run-4', sourceDir, destDir);

      expect(report.totalFiles).toBe(3);
      expect(report.verified).toBe(1);
      expect(report.mismatched).toBe(1);
      expect(report.missing).toBe(1);
      expect(report.errors).toBe(0);
    });

    it('should return empty report for empty source directory', async () => {
      const report = await verifier.verifyRun('run-empty', sourceDir, destDir);

      expect(report.totalFiles).toBe(0);
      expect(report.verified).toBe(0);
      expect(report.mismatched).toBe(0);
      expect(report.missing).toBe(0);
      expect(report.errors).toBe(0);
      expect(report.files).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Progress events
  // ---------------------------------------------------------------------------

  describe('progress events', () => {
    it('should emit progress events for each file', async () => {
      await createFile(sourceDir, 'a.txt', 'aaa');
      await createFile(sourceDir, 'b.txt', 'bbb');
      await createFile(destDir, 'a.txt', 'aaa');
      await createFile(destDir, 'b.txt', 'bbb');

      const progressEvents: VerificationProgress[] = [];
      verifier.on('progress', (p) => {
        progressEvents.push(p);
      });

      await verifier.verifyRun('run-progress', sourceDir, destDir);

      expect(progressEvents).toHaveLength(2);
      expect(progressEvents[0]!.runId).toBe('run-progress');
      expect(progressEvents[0]!.filesTotal).toBe(2);
      expect(progressEvents[0]!.filesProcessed).toBe(1);
      expect(progressEvents[1]!.filesProcessed).toBe(2);
    });

    it('should emit file-verified events for each file', async () => {
      await createFile(sourceDir, 'ok.txt', 'ok');
      await createFile(destDir, 'ok.txt', 'ok');

      const fileEvents: FileVerificationResult[] = [];
      verifier.on('file-verified', (result) => {
        fileEvents.push(result);
      });

      await verifier.verifyRun('run-events', sourceDir, destDir);

      expect(fileEvents).toHaveLength(1);
      expect(fileEvents[0]!.status).toBe('match');
    });
  });
});
