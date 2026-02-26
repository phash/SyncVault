// ---------------------------------------------------------------------------
// SyncVault — Backup Verifier
// Verifies backup integrity by comparing file hashes (SHA-256)
// ---------------------------------------------------------------------------

import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { VerificationError } from './verification-error.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type FileVerificationStatus = 'match' | 'mismatch' | 'missing' | 'error';

export interface FileVerificationResult {
  path: string;
  status: FileVerificationStatus;
  sourceHash?: string;
  destHash?: string;
}

export interface VerificationReport {
  runId: string;
  totalFiles: number;
  verified: number;
  mismatched: number;
  missing: number;
  errors: number;
  duration: number;
  files: FileVerificationResult[];
}

export interface VerificationProgress {
  runId: string;
  currentFile: string;
  filesTotal: number;
  filesProcessed: number;
}

export interface BackupVerifierEvents {
  progress: [VerificationProgress];
  'file-verified': [FileVerificationResult];
  error: [{ path: string; error: string }];
}

// ---------------------------------------------------------------------------
// BackupVerifier
// ---------------------------------------------------------------------------

export class BackupVerifier extends EventEmitter<BackupVerifierEvents> {
  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Verify an entire backup run by comparing all files at sourceRoot against
   * destRoot using SHA-256 hashes.
   */
  async verifyRun(
    runId: string,
    sourceRoot: string,
    destRoot: string,
  ): Promise<VerificationReport> {
    const startedAt = Date.now();

    // Collect all relative file paths from the source tree
    const relativePaths = await this.collectFiles(sourceRoot, sourceRoot);

    const report: VerificationReport = {
      runId,
      totalFiles: relativePaths.length,
      verified: 0,
      mismatched: 0,
      missing: 0,
      errors: 0,
      duration: 0,
      files: [],
    };

    for (let i = 0; i < relativePaths.length; i++) {
      const relPath = relativePaths[i]!;
      const sourcePath = join(sourceRoot, relPath);
      const destPath = join(destRoot, relPath);

      const result = await this.verifyFile(sourcePath, destPath);
      // Store the relative path for the report
      const fileResult: FileVerificationResult = { ...result, path: relPath };
      report.files.push(fileResult);

      switch (fileResult.status) {
        case 'match':
          report.verified++;
          break;
        case 'mismatch':
          report.mismatched++;
          break;
        case 'missing':
          report.missing++;
          break;
        case 'error':
          report.errors++;
          break;
      }

      this.emit('file-verified', fileResult);
      this.emit('progress', {
        runId,
        currentFile: relPath,
        filesTotal: relativePaths.length,
        filesProcessed: i + 1,
      });
    }

    report.duration = Date.now() - startedAt;
    return report;
  }

  /**
   * Verify a single file by comparing SHA-256 hashes of source and dest.
   */
  async verifyFile(
    sourcePath: string,
    destPath: string,
  ): Promise<FileVerificationResult> {
    try {
      // Check if source exists
      const sourceExists = await this.fileExists(sourcePath);
      if (!sourceExists) {
        return {
          path: sourcePath,
          status: 'error',
        };
      }

      // Check if dest exists
      const destExists = await this.fileExists(destPath);
      if (!destExists) {
        const sourceHash = await this.hashFile(sourcePath);
        return {
          path: sourcePath,
          status: 'missing',
          sourceHash,
        };
      }

      // Compare hashes
      const sourceHash = await this.hashFile(sourcePath);
      const destHash = await this.hashFile(destPath);

      if (sourceHash === destHash) {
        return {
          path: sourcePath,
          status: 'match',
          sourceHash,
          destHash,
        };
      }

      return {
        path: sourcePath,
        status: 'mismatch',
        sourceHash,
        destHash,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.emit('error', { path: sourcePath, error: message });
      return {
        path: sourcePath,
        status: 'error',
      };
    }
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Recursively collect all file paths relative to `root` starting from `dir`.
   */
  private async collectFiles(dir: string, root: string): Promise<string[]> {
    const results: string[] = [];

    try {
      const entries = await readdir(dir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = join(dir, entry.name);

        if (entry.isDirectory()) {
          const subFiles = await this.collectFiles(fullPath, root);
          results.push(...subFiles);
        } else if (entry.isFile()) {
          results.push(relative(root, fullPath));
        }
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new VerificationError('collectFiles', message);
    }

    return results;
  }

  /**
   * Compute the SHA-256 hash of a file.
   */
  private async hashFile(filePath: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const hash = createHash('sha256');
      const stream = createReadStream(filePath);

      stream.on('data', (chunk: Buffer | string) => {
        hash.update(chunk);
      });

      stream.on('end', () => {
        resolve(hash.digest('hex'));
      });

      stream.on('error', (err: Error) => {
        reject(new VerificationError('hashFile', `Failed to hash "${filePath}": ${err.message}`));
      });
    });
  }

  /**
   * Check if a file exists.
   */
  private async fileExists(filePath: string): Promise<boolean> {
    try {
      const s = await stat(filePath);
      return s.isFile();
    } catch {
      return false;
    }
  }
}
