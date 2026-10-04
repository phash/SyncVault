// ---------------------------------------------------------------------------
// SyncVault — FtpAdapter (basic-ftp)
// ---------------------------------------------------------------------------

import { Client } from 'basic-ftp';
import { Readable, Writable } from 'node:stream';
import { posix } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { FileSystemAdapter, FileEntry, FileStat } from './file-system-adapter.js';

export interface FtpConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  secure: boolean;
}

/**
 * FileSystemAdapter backed by an FTP connection via `basic-ftp`.
 *
 * Callers **must** invoke `connect()` before any other method and
 * `disconnect()` when finished.
 */
export class FtpAdapter implements FileSystemAdapter {
  private client: Client;

  constructor(private config: FtpConfig) {
    this.client = new Client();
  }

  // ── Connection lifecycle ──────────────────────────────────────────────────

  async connect(): Promise<void> {
    await this.client.access({
      host: this.config.host,
      port: this.config.port,
      user: this.config.user,
      password: this.config.password,
      secure: this.config.secure,
    });
  }

  disconnect(): void {
    this.client.close();
  }

  // ── FileSystemAdapter implementation ──────────────────────────────────────

  async list(dirPath: string): Promise<FileEntry[]> {
    const items = await this.client.list(dirPath);
    return items.map((item) => ({
      name: item.name,
      isDirectory: item.isDirectory,
      size: item.size,
      mtime: item.modifiedAt ? item.modifiedAt.getTime() : 0,
    }));
  }

  async read(filePath: string): Promise<Buffer> {
    const chunks: Buffer[] = [];

    const writable = new Writable({
      write(
        chunk: Buffer,
        _encoding: BufferEncoding,
        callback: (error?: Error | null) => void,
      ): void {
        chunks.push(chunk);
        callback();
      },
    });

    await this.client.downloadTo(writable, filePath);
    return Buffer.concat(chunks);
  }

  async write(filePath: string, content: Buffer): Promise<void> {
    // Ensure the parent directory exists on the remote side.
    const dir = posix.dirname(filePath);
    if (dir && dir !== '.' && dir !== '/') {
      await this.client.ensureDir(dir);
      // ensureDir changes the working directory — navigate back to root.
      await this.client.cd('/');
    }

    // CORE-29: upload under a temp name and rename over the target, so a
    // dropped connection leaves a stray temp file — never a truncated file
    // under the real name that the next comparison takes for a good copy.
    const tmpPath = `${filePath}.svtmp-${randomBytes(6).toString('hex')}`;
    try {
      await this.client.uploadFrom(Readable.from(content), tmpPath);
      await this.client.rename(tmpPath, filePath);
    } catch (err) {
      await this.client.remove(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  async delete(filePath: string): Promise<void> {
    await this.client.remove(filePath);
  }

  async stat(filePath: string): Promise<FileStat | null> {
    const dir = posix.dirname(filePath);
    const baseName = posix.basename(filePath);

    try {
      const items = await this.client.list(dir);
      const match = items.find((item) => item.name === baseName);
      if (!match) return null;

      return {
        size: match.size,
        mtime: match.modifiedAt ? match.modifiedAt.getTime() : 0,
        isDirectory: match.isDirectory,
      };
    } catch (err) {
      // CORE-29: only "550 no such directory" means absent. A dropped
      // connection, a timeout or a TLS failure used to come back as `null`
      // too — "the file does not exist" — which is the one answer a sync
      // must never infer from an error.
      if (isFtpNotFound(err)) return null;
      throw err;
    }
  }

  async mkdir(dirPath: string): Promise<void> {
    await this.client.ensureDir(dirPath);
    // ensureDir changes the working directory — navigate back to root.
    await this.client.cd('/');
  }

  async exists(filePath: string): Promise<boolean> {
    const result = await this.stat(filePath);
    return result !== null;
  }
}

/** FTP reply 550: "Requested action not taken. File unavailable". */
function isFtpNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 550;
}
