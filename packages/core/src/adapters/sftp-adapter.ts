// ---------------------------------------------------------------------------
// SyncVault — SftpAdapter (ssh2)
// ---------------------------------------------------------------------------

import { Client as SSHClient } from 'ssh2';
import type { SFTPWrapper } from 'ssh2';
import { posix } from 'node:path';
import type { FileSystemAdapter, FileEntry, FileStat } from './file-system-adapter.js';

export interface SftpConfig {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
}

/**
 * FileSystemAdapter backed by an SFTP connection via `ssh2`.
 *
 * Callers **must** invoke `connect()` before any other method and
 * `disconnect()` when finished.
 */
export class SftpAdapter implements FileSystemAdapter {
  private sshClient: SSHClient;
  private sftp: SFTPWrapper | null = null;

  constructor(private config: SftpConfig) {
    this.sshClient = new SSHClient();
  }

  // ── Connection lifecycle ──────────────────────────────────────────────────

  async connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.sshClient
        .on('ready', () => {
          this.sshClient.sftp((err, sftp) => {
            if (err) {
              reject(err);
              return;
            }
            this.sftp = sftp;
            resolve();
          });
        })
        .on('error', (err) => {
          reject(err);
        })
        .connect({
          host: this.config.host,
          port: this.config.port,
          username: this.config.username,
          password: this.config.password,
          privateKey: this.config.privateKey,
        });
    });
  }

  disconnect(): void {
    this.sftp = null;
    this.sshClient.end();
  }

  // ── FileSystemAdapter implementation ──────────────────────────────────────

  private getSftp(): SFTPWrapper {
    if (!this.sftp) {
      throw new Error('SFTP session is not connected. Call connect() first.');
    }
    return this.sftp;
  }

  async list(dirPath: string): Promise<FileEntry[]> {
    const sftp = this.getSftp();
    return new Promise<FileEntry[]>((resolve, reject) => {
      sftp.readdir(dirPath, (err, list) => {
        if (err) {
          reject(err);
          return;
        }
        const entries: FileEntry[] = list.map((item) => ({
          name: item.filename,
          isDirectory: ((item.attrs.mode ?? 0) & 0o40000) !== 0,
          size: item.attrs.size ?? 0,
          mtime: (item.attrs.mtime ?? 0) * 1000,
        }));
        resolve(entries);
      });
    });
  }

  async read(filePath: string): Promise<Buffer> {
    const sftp = this.getSftp();
    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const stream = sftp.createReadStream(filePath);
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', (err: Error) => reject(err));
    });
  }

  async write(filePath: string, content: Buffer): Promise<void> {
    // Ensure the parent directory exists.
    const dir = posix.dirname(filePath);
    if (dir && dir !== '.' && dir !== '/') {
      await this.mkdirRecursive(dir);
    }

    const sftp = this.getSftp();
    return new Promise<void>((resolve, reject) => {
      const stream = sftp.createWriteStream(filePath);
      stream.on('close', () => resolve());
      stream.on('error', (err: Error) => reject(err));
      stream.end(content);
    });
  }

  async delete(filePath: string): Promise<void> {
    const sftp = this.getSftp();
    return new Promise<void>((resolve, reject) => {
      sftp.unlink(filePath, (err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  async stat(filePath: string): Promise<FileStat | null> {
    const sftp = this.getSftp();
    return new Promise<FileStat | null>((resolve) => {
      sftp.stat(filePath, (err, stats) => {
        if (err) {
          // ENOENT or similar — path does not exist.
          resolve(null);
          return;
        }
        resolve({
          size: stats.size ?? 0,
          mtime: (stats.mtime ?? 0) * 1000,
          isDirectory: ((stats.mode ?? 0) & 0o40000) !== 0,
        });
      });
    });
  }

  async mkdir(dirPath: string): Promise<void> {
    await this.mkdirRecursive(dirPath);
  }

  async exists(filePath: string): Promise<boolean> {
    const result = await this.stat(filePath);
    return result !== null;
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  /**
   * Recursively create directories from root to leaf, tolerating segments
   * that already exist.
   */
  private async mkdirRecursive(dirPath: string): Promise<void> {
    const sftp = this.getSftp();
    const segments = dirPath.split('/').filter(Boolean);
    let current = dirPath.startsWith('/') ? '/' : '';

    for (const segment of segments) {
      current = current ? posix.join(current, segment) : segment;
      await new Promise<void>((resolve) => {
        sftp.mkdir(current, (err) => {
          // Ignore errors — the directory may already exist.
          if (err && (err as NodeJS.ErrnoException).code !== '4') {
            // SSH2 error code 4 is SSH_FX_FAILURE, commonly "directory exists".
            // We swallow it and continue.
          }
          resolve();
        });
      });
    }
  }
}
