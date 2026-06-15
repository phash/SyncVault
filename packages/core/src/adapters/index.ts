// ---------------------------------------------------------------------------
// SyncVault — Adapters barrel export
// ---------------------------------------------------------------------------

// Type exports (cheap, no runtime cost)
export type { FileSystemAdapter, FileEntry, FileStat } from './file-system-adapter.js';

// Cheap always-loaded adapter
export { LocalFsAdapter } from './local-fs-adapter.js';

// Error classes — re-exported from the dependency-free host-key-errors module
// (START-01) so importing this barrel does NOT eager-load sftp-adapter → ssh2.
export { HostKeyUnknownError, HostKeyChangedError } from './host-key-errors.js';
export type { StructuredLogger } from '../logging/structured-logger.js';

// Config types only — no runtime import cost
export type { S3AdapterConfig } from './s3-adapter.js';
export type { SftpConfig } from './sftp-adapter.js';
export type { FtpConfig } from './ftp-adapter.js';
export type { OneDriveAdapterConfig } from './onedrive-adapter.js';

import type { KnownHostsRepository } from '../db/repositories/known-hosts-repository.js';
import type { StructuredLogger } from '../logging/structured-logger.js';
import type { FileSystemAdapter } from './file-system-adapter.js';
import { AdapterConfigError } from '../models/errors.js';

export type AdapterType = 's3' | 'sftp' | 'ftp' | 'onedrive';

export interface CreateAdapterOptions {
  /** Required for sftp adapter (per SEC-H1) */
  knownHosts?: KnownHostsRepository;
  /** Optional structured logger for audit events (CODE-C5). */
  logger?: StructuredLogger;
}

/**
 * Lazy adapter factory.
 *
 * Loads the requested adapter via dynamic import so the heavy SDKs
 * (@aws-sdk/client-s3, ssh2, basic-ftp) are NOT parsed at module load
 * time. Cold-start savings ~200-600 ms for users who only do local sync.
 */
export async function createAdapter(
  type: AdapterType,
  config: unknown,
  options: CreateAdapterOptions = {},
): Promise<FileSystemAdapter> {
  switch (type) {
    case 's3': {
      const { S3FileSystemAdapter } = await import('./s3-adapter.js');
      return new S3FileSystemAdapter(config as never);
    }
    case 'sftp': {
      const { SftpAdapter } = await import('./sftp-adapter.js');
      if (!options.knownHosts) {
        throw new AdapterConfigError('createAdapter("sftp") requires options.knownHosts (SEC-H1)', {
          adapter: 'sftp',
        });
      }
      return new SftpAdapter(config as never, options.knownHosts, options.logger);
    }
    case 'ftp': {
      const { FtpAdapter } = await import('./ftp-adapter.js');
      return new FtpAdapter(config as never);
    }
    case 'onedrive': {
      const { OneDriveFileSystemAdapter } = await import('./onedrive-adapter.js');
      return new OneDriveFileSystemAdapter(config as never);
    }
  }
}
