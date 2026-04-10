// ---------------------------------------------------------------------------
// SyncVault — Adapters barrel export
// ---------------------------------------------------------------------------

export type { FileSystemAdapter, FileEntry, FileStat } from './file-system-adapter.js';

export { LocalFsAdapter } from './local-fs-adapter.js';
export { FtpAdapter } from './ftp-adapter.js';
export type { FtpConfig } from './ftp-adapter.js';
export { SftpAdapter, HostKeyUnknownError, HostKeyChangedError } from './sftp-adapter.js';
export type { SftpConfig } from './sftp-adapter.js';
export { S3FileSystemAdapter } from './s3-adapter.js';
export type { S3AdapterConfig } from './s3-adapter.js';
export { OneDriveFileSystemAdapter } from './onedrive-adapter.js';
export type { OneDriveAdapterConfig } from './onedrive-adapter.js';
