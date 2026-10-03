// ---------------------------------------------------------------------------
// SyncVault — Adapters barrel export
// ---------------------------------------------------------------------------
// CORE-29 (v0.10): the S3, OneDrive and SFTP adapters were removed. No
// production sync path ever constructed them — job routes refuse remote
// locations — so they were untested-in-practice code carrying latent bugs
// (SFTP stat mapped a dropped connection to "not found", non-atomic writes).
// FTP stays only because `POST /settings/test-ftp` connects with it.
// ---------------------------------------------------------------------------

// Type exports (cheap, no runtime cost)
export type { FileSystemAdapter, FileEntry, FileStat } from './file-system-adapter.js';

// Cheap always-loaded adapter
export { LocalFsAdapter } from './local-fs-adapter.js';

// Config types only — no runtime import cost
export type { FtpConfig } from './ftp-adapter.js';

import type { FileSystemAdapter } from './file-system-adapter.js';
import type { FtpConfig } from './ftp-adapter.js';

export type AdapterType = 'ftp';

/**
 * Lazy adapter factory.
 *
 * Loads the requested adapter via dynamic import so `basic-ftp` is NOT
 * parsed at module load time for users who only do local sync.
 */
export async function createAdapter(
  type: AdapterType,
  config: FtpConfig,
): Promise<FileSystemAdapter> {
  switch (type) {
    case 'ftp': {
      const { FtpAdapter } = await import('./ftp-adapter.js');
      return new FtpAdapter(config);
    }
  }
}
