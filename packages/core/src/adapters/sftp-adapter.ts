// ---------------------------------------------------------------------------
// SyncVault — SftpAdapter (ssh2)
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { Client as SSHClient } from 'ssh2';
import type { SFTPWrapper } from 'ssh2';
import { posix } from 'node:path';
import type { FileSystemAdapter, FileEntry, FileStat } from './file-system-adapter.js';
import type { KnownHostsRepository } from '../db/repositories/known-hosts-repository.js';
import { SyncVaultError } from '../models/errors.js';

/** SSH file-mode bit that identifies a directory entry (SFTP attrs.mode). */
const SSH_MODE_DIR = 0o40000;

export interface SftpConfig {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
}

// ---------------------------------------------------------------------------
// Minimal structured logger interface (CODE-C5)
// ---------------------------------------------------------------------------

/**
 * Minimal structural logger interface that is a subset of both winston.Logger
 * and console-shaped loggers.  Core does not depend on Winston directly
 * (layering rule) — callers inject their own implementation.
 *
 * A real `winston.Logger` instance satisfies this interface, as does any
 * test double that provides the three methods.
 */
export interface StructuredLogger {
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

// ---------------------------------------------------------------------------
// Fingerprint helper (SEC-H1)
// ---------------------------------------------------------------------------

/**
 * Format a raw SSH host key buffer as an OpenSSH SHA256 fingerprint.
 *
 * Output format matches `ssh-keygen -lf` / `ssh-keyscan | ssh-keygen -lf -`:
 *
 *   SHA256:<base64-without-padding>
 *
 * e.g. `SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s`
 *
 * This lets users verify fingerprints out-of-band with standard SSH tools
 * and paste the result directly into the known-hosts approval endpoint.
 */
export function formatSshFingerprint(rawKey: Buffer): string {
  const b64 = createHash('sha256').update(rawKey).digest('base64');
  return 'SHA256:' + b64.replace(/=+$/, '');
}

// ---------------------------------------------------------------------------
// Error classes for TOFU host key verification (SEC-H1)
// ---------------------------------------------------------------------------

/**
 * Thrown when the server's host key has not been approved yet.
 * The `fingerprint` field contains the OpenSSH-format SHA256 fingerprint
 * (`SHA256:<base64-nopad>`) of the raw key data. The caller should prompt
 * the user to verify it out-of-band (e.g. via ssh-keyscan) and approve
 * it via POST /api/known-hosts, then retry the connection.
 */
export class HostKeyUnknownError extends SyncVaultError {
  constructor(
    public readonly host: string,
    public readonly port: number,
    public readonly fingerprint: string,
  ) {
    super(
      `Unknown SSH host key for ${host}:${port} (fingerprint ${fingerprint}). The host must be approved before the first connection.`,
      'HOST_KEY_UNKNOWN',
      { host, port, fingerprint },
    );
    this.name = 'HostKeyUnknownError';
  }
}

/**
 * Thrown when the server presents a host key whose fingerprint differs from
 * the previously approved one — a potential MITM attack.
 */
export class HostKeyChangedError extends SyncVaultError {
  constructor(
    public readonly host: string,
    public readonly port: number,
    public readonly expectedFingerprint: string,
    public readonly actualFingerprint: string,
  ) {
    super(
      `SSH host key for ${host}:${port} has changed. Expected ${expectedFingerprint}, got ${actualFingerprint}. Possible MITM attack.`,
      'HOST_KEY_CHANGED',
      { host, port, expectedFingerprint, actualFingerprint },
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
 * The adapter always performs TOFU (Trust On First Use) host key verification
 * against the provided `KnownHostsRepository`:
 * - Unknown key → throws `HostKeyUnknownError`
 * - Key mismatch → throws `HostKeyChangedError`
 * - Matching approved key → connection proceeds normally
 *
 * A `KnownHostsRepository` is **mandatory** — passing `undefined` or omitting
 * the second argument causes the constructor to throw. This makes the SEC-H1
 * host key verification impossible to silently disable.
 */
export class SftpAdapter implements FileSystemAdapter {
  private sshClient: SSHClient;
  private sftp: SFTPWrapper | null = null;

  constructor(
    private config: SftpConfig,
    private readonly knownHosts: KnownHostsRepository,
    private readonly logger?: StructuredLogger,
  ) {
    if (!knownHosts) {
      throw new Error(
        'SftpAdapter was constructed without a KnownHostsRepository. ' +
          'Host key verification is required — pass the repo explicitly.',
      );
    }
    this.sshClient = new SSHClient();
  }

  // ── Connection lifecycle ──────────────────────────────────────────────────

  async connect(): Promise<void> {
    // Capture a reference to `this` so the hostVerifier closure can access
    // the repository, config and logger without capturing the mutable outer scope.
    const config = this.config;
    const knownHosts = this.knownHosts;
    const logger = this.logger;

    // hostVerifier runs synchronously inside the ssh2 handshake. We must call
    // the callback before returning — throwing from here would be swallowed
    // by the ssh2 internals. Instead we stash any error so it can be re-thrown
    // once the ssh2 'error' event fires (which ssh2 emits when we call
    // callback(false)) or we re-throw it ourselves in the 'ready' path.
    let hostKeyError: HostKeyUnknownError | HostKeyChangedError | null = null;

    const hostVerifier = (keyHash: Buffer, callback: (ok: boolean) => void): void => {
      // Use the standard OpenSSH SHA256 fingerprint format so users can verify
      // out-of-band via `ssh-keyscan | ssh-keygen -lf -` and paste the result
      // directly into the approval endpoint.
      const fingerprint = formatSshFingerprint(keyHash);

      const known = knownHosts.find(config.host, config.port);

      if (!known) {
        logger?.warn('SSH host key unknown — connection refused (TOFU: awaiting user approval)', {
          host: config.host,
          port: config.port,
          fingerprint,
        });
        hostKeyError = new HostKeyUnknownError(config.host, config.port, fingerprint);
        callback(false);
        return;
      }

      if (known.fingerprint !== fingerprint) {
        logger?.error('SSH host key MISMATCH — possible MITM attack', {
          host: config.host,
          port: config.port,
          expectedFingerprint: known.fingerprint,
          actualFingerprint: fingerprint,
        });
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
      logger?.info('SSH host key verified', {
        host: config.host,
        port: config.port,
        fingerprint,
      });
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
          isDirectory: ((item.attrs.mode ?? 0) & SSH_MODE_DIR) !== 0,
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
          isDirectory: ((stats.mode ?? 0) & SSH_MODE_DIR) !== 0,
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
