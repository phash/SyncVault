// ---------------------------------------------------------------------------
// SyncVault — Backup Verifier
// Verifies backup integrity by comparing file hashes (SHA-256)
// ---------------------------------------------------------------------------

import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { VerificationError } from './verification-error.js';
import {
  FileScanner,
  getScanIssues,
  type ScanOptions,
  type ScannedFileTree,
} from '../sync-engine/file-scanner.js';
import { JobType } from '../models/types.js';
import { createRunPathPolicy } from '../models/file-path-policy.js';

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
  /** CORE-24: true when the run was aborted before every file was checked. */
  cancelled?: boolean;
}

/**
 * CORE-24: what the verification must look at — the same file set the job
 * syncs. Without the job's filters every excluded file was reported "missing"
 * (noise that trains users to ignore the report), and SyncTwo destination-only
 * files were never checked at all.
 */
export interface VerifyRunOptions {
  /** The job's filters, applied exactly as the sync scanner applies them. */
  filters?: Pick<
    ScanOptions,
    'includePatterns' | 'excludePatterns' | 'minSize' | 'maxSize' | 'includeHidden'
  >;
  /** For `SyncTwo`, destination-only files are checked too. */
  jobType?: JobType;
  /** Stops at the next file boundary; the report comes back `cancelled`. */
  signal?: AbortSignal;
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
    options: VerifyRunOptions = {},
  ): Promise<VerificationReport> {
    const startedAt = Date.now();
    // Without job filters keep the historical "every file, hidden included".
    const scanOptions: ScanOptions = options.filters ?? { includeHidden: true };
    const scanner = new FileScanner();

    const sourceTree = await this.scanTree(scanner, sourceRoot, scanOptions);
    const unreadable = getScanIssues(sourceTree).scanErrors;
    const relativePaths = [...sourceTree.keys()].sort();

    // SyncTwo: the destination is a source too — a file that exists only
    // there has not been synced back.
    let destOnly: string[] = [];
    if (options.jobType === JobType.SyncTwo) {
      const destTree = await this.scanTree(scanner, destRoot, scanOptions);
      destOnly = [...destTree.keys()].filter((p) => !sourceTree.has(p)).sort();
      unreadable.push(...getScanIssues(destTree).scanErrors);
    }

    const report: VerificationReport = {
      runId,
      totalFiles: relativePaths.length + destOnly.length,
      verified: 0,
      mismatched: 0,
      missing: 0,
      errors: 0,
      duration: 0,
      files: [],
    };

    // A folder we could not read is not a pass: list it as an error entry.
    for (const err of unreadable) {
      const fileResult: FileVerificationResult = { path: err.relativePath, status: 'error' };
      report.files.push(fileResult);
      report.errors++;
      this.emitError(err.path, err.message);
    }

    const total = report.totalFiles;
    // #197: one path policy for this verification (roots resolved once).
    const policy = createRunPathPolicy();
    for (let i = 0; i < relativePaths.length; i++) {
      if (options.signal?.aborted) {
        report.cancelled = true;
        break;
      }
      const relPath = relativePaths[i]!;
      const sourcePath = join(sourceRoot, relPath);
      // #197: the destination copy is read the way the executor writes it —
      // parent resolved, a link at the leaf refused, the result inside the
      // canonical destination root. Following a destination folder that is a
      // link INTO the source hashed the source twice and reported "match"
      // for a backup that had no copy at all.
      let result: FileVerificationResult;
      try {
        const destPath = policy.resolveSafeReadPath(join(destRoot, relPath), { root: destRoot });
        result = await this.verifyFile(sourcePath, destPath);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.emitError(join(destRoot, relPath), message);
        result = { path: sourcePath, status: 'error' };
      }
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
        filesTotal: total,
        filesProcessed: i + 1,
      });
    }

    for (let i = 0; i < destOnly.length && !report.cancelled; i++) {
      if (options.signal?.aborted) {
        report.cancelled = true;
        break;
      }
      const relPath = destOnly[i]!;
      const fileResult: FileVerificationResult = { path: relPath, status: 'missing' };
      report.files.push(fileResult);
      report.missing++;
      this.emit('file-verified', fileResult);
      this.emit('progress', {
        runId,
        currentFile: relPath,
        filesTotal: total,
        filesProcessed: relativePaths.length + i + 1,
      });
    }

    report.duration = Date.now() - startedAt;
    return report;
  }

  /**
   * Verify a single file by comparing SHA-256 hashes of source and dest.
   */
  async verifyFile(sourcePath: string, destPath: string): Promise<FileVerificationResult> {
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
      this.emitError(sourcePath, message);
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
   * Node's EventEmitter THROWS on an `'error'` event nobody listens to. The
   * service route attaches no listener, so one unreadable file used to turn a
   * verification into a 500 instead of an `error` entry in the report. The
   * report already carries the failure; the event is a convenience.
   */
  private emitError(path: string, error: string): void {
    if (this.listenerCount('error') > 0) this.emit('error', { path, error });
  }

  /** Scan one root with the job's filters; a missing root is a hard error. */
  private async scanTree(
    scanner: FileScanner,
    root: string,
    scanOptions: ScanOptions,
  ): Promise<ScannedFileTree> {
    try {
      return await scanner.scan(root, scanOptions);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new VerificationError('collectFiles', message);
    }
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
