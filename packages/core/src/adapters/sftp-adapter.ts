// ---------------------------------------------------------------------------
// SyncVault — SftpAdapter (ssh2)
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { Client as SSHClient } from 'ssh2';
import type { SFTPWrapper } from 'ssh2';
import { posix } from 'node:path';
import type { FileSystemAdapter, FileEntry, FileStat } from './file-system-adapter.js';
import type { KnownHostsRepository } from '../db/repositories/known-hosts-repository.js';

export interface SftpConfig {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
}

// ---------------------------------------------------------------------------
// Error classes for TOFU host key verification (SEC-H1)
// ---------------------------------------------------------------------------

/**
 * Thrown when the server's host key has not been approved yet.
 * The `fingerprint` field contains the SHA-256 hex digest of the raw key data.
 * The caller should prompt the user to inspect and approve it via
 * POST /api/known-hosts, then retry the connection.
 */
export class HostKeyUnknownError extends Error {
  readonly code = 'HOST_KEY_UNKNOWN' as const;
  constructor(
    public readonly host: string,
    public readonly port: number,
    public readonly fingerprint: string,
  ) {
    super(
      `SSH host key for ${host}:${port} is not trusted. Fingerprint: ${fingerprint}. ` +
        'Approve it via POST /api/known-hosts before connecting.',
    );
    this.name = 'HostKeyUnknownError';
  }
}

/**
 * Thrown when the server presents a host key whose fingerprint differs from
 * the previously approved one — a potential MITM attack.
 */
export class HostKeyChangedError extends Error {
  readonly code = 'HOST_KEY_CHANGED' as const;
  constructor(
    public readonly host: string,
    public readonly port: number,
    public readonly expectedFingerprint: string,
    public readonly actualFingerprint: string,
  ) {
    super(
      `SSH host key for ${host}:${port} has CHANGED. ` +
        `Expected: ${expectedFingerprint}, got: ${actualFingerprint}. ` +
        'This may indicate a MITM attack. Remove the old entry via DELETE /api/known-hosts and re-approve if the change is expected.',
    );
    this.name = 'HostKeyChangedError';
  }
}

/**
 * FileSystemAdapter backed by an SFTP connection via `ssh2`.
 *
 * Callers **must** invoke `connect()` before any other method and
 * `disconnect()` when finished.
 *
 * When a `knownHosts` repository is provided the adapter performs TOFU
 * (Trust On First Use) host key verification:
 * - Unknown key → throws `HostKeyUnknownError`
 * - Key mismatch → throws `HostKeyChangedError`
 * - Matching approved key → connection proceeds normally
 *
 * When no repository is provided (legacy / test usage) the adapter falls back
 * to accepting any host key with a console warning.
 */
export class SftpAdapter implements FileSystemAdapter {
  private sshClient: SSHClient;
  private sftp: SFTPWrapper | null = null;

  constructor(
    private config: SftpConfig,
    private readonly knownHosts?: KnownHostsRepository,
  ) {
    this.sshClient = new SSHClient();
  }

  // ── Connection lifecycle ──────────────────────────────────────────────────

  async connect(): Promise<void> {
    // Capture a reference to `this` so the hostVerifier closure can access
    // the repository and config without capturing the mutable outer scope.
    const config = this.config;
    const knownHosts = this.knownHosts;

    // hostVerifier runs synchronously inside the ssh2 handshake. We must call
    // the callback before returning — throwing from here would be swallowed
    // by the ssh2 internals. Instead we stash any error so it can be re-thrown
    // once the ssh2 'error' event fires (which ssh2 emits when we call
    // callback(false)) or we re-throw it ourselves in the 'ready' path.
    let hostKeyError: HostKeyUnknownError | HostKeyChangedError | null = null;

    const hostVerifier = (keyHash: Buffer, callback: (ok: boolean) => void): void => {
      const fingerprint = createHash('sha256').update(keyHash).digest('hex');

      if (!knownHosts) {
        // No repository → legacy / test behaviour — accept with a warning.
        // Production code must always pass the repo.
        console.warn(
          `SFTP: no KnownHostsRepository provided for ${config.host}:${config.port}. ` +
            'Accepting host key without verification (INSECURE).',
        );
        callback(true);
        return;
      }

      const known = knownHosts.find(config.host, config.port);

      if (!known) {
        hostKeyError = new HostKeyUnknownError(config.host, config.port, fingerprint);
        callback(false);
        return;
      }

      if (known.fingerprint !== fingerprint) {
        hostKeyError = new HostKeyChangedError(
          config.host,
          config.port,
          known.fingerprint,
          fingerprint,
        );
        callback(false);
        return;
      }

      // Key matches the approved entry.
      callback(true);
    };

    return new Promise<void>((resolve, reject) => {
      this.sshClient
        .on('ready', () => {
          if (hostKeyError) {
            // Should not happen (ssh2 does not emit 'ready' after callback(false))
            // but guard just in case.
            reject(hostKeyError);
            return;
          }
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
          // Prefer the structured TOFU error over the raw ssh2 error message.
          reject(hostKeyError ?? err);
        })
        .connect({
          host: this.config.host,
          port: this.config.port,
          username: this.config.username,
          password: this.config.password,
          privateKey: this.config.privateKey,
          hostVerifier,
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
