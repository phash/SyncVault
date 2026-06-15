// ---------------------------------------------------------------------------
// SyncVault — S3FileSystemAdapter (S3 / MinIO / B2 S3-compatible)
// ---------------------------------------------------------------------------

import {
  S3Client,
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import type { FileSystemAdapter, FileEntry, FileStat } from './file-system-adapter.js';
import { CloudStorageError } from '../models/errors.js';
import { createConsoleLogger, type StructuredLogger } from '../logging/structured-logger.js';

export interface S3AdapterConfig {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Optional custom endpoint for B2 / MinIO / other S3-compatible services. */
  endpoint?: string;
}

/**
 * FileSystemAdapter backed by an S3-compatible object store.
 *
 * Paths are normalized to forward-slash object keys with no leading slash.
 * Directories are emulated via trailing-slash prefixes — `mkdir()` creates a
 * zero-byte marker object.
 */
export class S3FileSystemAdapter implements FileSystemAdapter {
  private client: S3Client;
  private bucket: string;
  private readonly logger: StructuredLogger;

  constructor(config: S3AdapterConfig, logger?: StructuredLogger) {
    this.logger = logger ?? createConsoleLogger('s3-adapter');
    this.bucket = config.bucket;
    this.client = new S3Client({
      region: config.region,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      ...(config.endpoint ? { endpoint: config.endpoint, forcePathStyle: true } : {}),
    });
  }

  // ── FileSystemAdapter implementation ──────────────────────────────────────

  async list(dirPath: string): Promise<FileEntry[]> {
    const prefix = this.toPrefix(dirPath);
    const entries: FileEntry[] = [];
    let continuationToken: string | undefined;

    try {
      do {
        const command = new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          Delimiter: '/',
          ContinuationToken: continuationToken,
        });
        const response = await this.client.send(command);

        // Subdirectories (common prefixes)
        if (response.CommonPrefixes) {
          for (const cp of response.CommonPrefixes) {
            if (cp.Prefix) {
              const name = this.prefixToName(cp.Prefix, prefix);
              if (name) {
                entries.push({
                  name,
                  isDirectory: true,
                  size: 0,
                  mtime: 0,
                });
              }
            }
          }
        }

        // Files (objects)
        if (response.Contents) {
          for (const obj of response.Contents) {
            if (!obj.Key || obj.Key === prefix) continue; // skip the directory marker itself
            const name = this.prefixToName(obj.Key, prefix);
            if (name && !name.includes('/')) {
              entries.push({
                name,
                isDirectory: false,
                size: obj.Size ?? 0,
                mtime: obj.LastModified ? obj.LastModified.getTime() : 0,
              });
            }
          }
        }

        continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
      } while (continuationToken);
    } catch (err) {
      throw new CloudStorageError('S3', 'list', err instanceof Error ? err.message : String(err));
    }

    return entries;
  }

  async read(filePath: string): Promise<Buffer> {
    const key = this.toKey(filePath);
    try {
      const command = new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      });
      const response = await this.client.send(command);
      if (!response.Body) {
        throw new CloudStorageError('S3', 'read', `Empty body for key "${key}"`);
      }
      // Body is a Readable stream — collect into a Buffer.
      const bytes = await response.Body.transformToByteArray();
      return Buffer.from(bytes);
    } catch (err) {
      if (err instanceof CloudStorageError) throw err;
      throw new CloudStorageError('S3', 'read', err instanceof Error ? err.message : String(err));
    }
  }

  async write(filePath: string, content: Buffer): Promise<void> {
    const key = this.toKey(filePath);
    try {
      const command = new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: content,
      });
      await this.client.send(command);
    } catch (err) {
      throw new CloudStorageError('S3', 'write', err instanceof Error ? err.message : String(err));
    }
  }

  async delete(filePath: string): Promise<void> {
    const key = this.toKey(filePath);
    try {
      const command = new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      });
      await this.client.send(command);
    } catch (err) {
      throw new CloudStorageError('S3', 'delete', err instanceof Error ? err.message : String(err));
    }
  }

  async stat(filePath: string): Promise<FileStat | null> {
    const key = this.toKey(filePath);
    try {
      const command = new HeadObjectCommand({
        Bucket: this.bucket,
        Key: key,
      });
      const response = await this.client.send(command);
      return {
        size: response.ContentLength ?? 0,
        mtime: response.LastModified ? response.LastModified.getTime() : 0,
        isDirectory: false,
      };
    } catch {
      // Check if this is a "directory" (prefix with children).
      const prefix = this.toPrefix(filePath);
      try {
        const listCmd = new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          MaxKeys: 1,
        });
        const listResp = await this.client.send(listCmd);
        if (listResp.Contents && listResp.Contents.length > 0) {
          return { size: 0, mtime: 0, isDirectory: true };
        }
      } catch (err) {
        // CLEAN-07: do not silently swallow — a permission/credential failure
        // on the prefix-list path is otherwise indistinguishable from "object
        // does not exist". Log the cause, then fall through to null.
        this.logger.warn('S3 stat prefix-list fallback failed', {
          path: filePath,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return null;
    }
  }

  async mkdir(dirPath: string): Promise<void> {
    // S3 does not have real directories. Create a zero-byte marker object.
    const prefix = this.toPrefix(dirPath);
    try {
      const command = new PutObjectCommand({
        Bucket: this.bucket,
        Key: prefix,
        Body: Buffer.alloc(0),
      });
      await this.client.send(command);
    } catch (err) {
      throw new CloudStorageError('S3', 'mkdir', err instanceof Error ? err.message : String(err));
    }
  }

  async exists(filePath: string): Promise<boolean> {
    const result = await this.stat(filePath);
    return result !== null;
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  /**
   * Convert a file path to an S3 object key (no leading slash).
   */
  private toKey(filePath: string): string {
    return filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  }

  /**
   * Convert a directory path to an S3 prefix ending with `/`.
   */
  private toPrefix(dirPath: string): string {
    const key = this.toKey(dirPath);
    if (key === '') return '';
    return key.endsWith('/') ? key : key + '/';
  }

  /**
   * Extract the immediate child name from a full key given a parent prefix.
   */
  private prefixToName(key: string, parentPrefix: string): string {
    const relative = key.slice(parentPrefix.length);
    // Strip trailing slash for directories.
    return relative.replace(/\/$/, '');
  }
}
