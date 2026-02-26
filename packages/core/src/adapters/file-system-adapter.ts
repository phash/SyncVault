// ---------------------------------------------------------------------------
// SyncVault — FileSystemAdapter interface
// ---------------------------------------------------------------------------

/**
 * A single entry returned by `list()`. Represents a file or directory within
 * a given parent path.
 */
export interface FileEntry {
  name: string;
  isDirectory: boolean;
  size: number;
  /** Modification time in milliseconds since epoch. */
  mtime: number;
}

/**
 * Stat information for a single path.
 */
export interface FileStat {
  size: number;
  /** Modification time in milliseconds since epoch. */
  mtime: number;
  isDirectory: boolean;
}

/**
 * Abstract contract for interacting with a file system — local or remote
 * (FTP / SFTP). Every adapter implements these methods so the sync engine can
 * work transparently with any storage backend.
 */
export interface FileSystemAdapter {
  /** List files in a directory (non-recursive). */
  list(dirPath: string): Promise<FileEntry[]>;

  /** Read file content. */
  read(filePath: string): Promise<Buffer>;

  /** Write file content (creates parent directories if needed). */
  write(filePath: string, content: Buffer): Promise<void>;

  /** Delete a file. */
  delete(filePath: string): Promise<void>;

  /** Get file / directory stats. Returns `null` when the path does not exist. */
  stat(filePath: string): Promise<FileStat | null>;

  /** Create a directory (recursive). */
  mkdir(dirPath: string): Promise<void>;

  /** Check whether a path exists. */
  exists(filePath: string): Promise<boolean>;

  /** Connect to the remote host (no-op for local adapters). */
  connect?(): Promise<void>;

  /** Disconnect from the remote host (no-op for local adapters). */
  disconnect?(): void | Promise<void>;
}
