// ---------------------------------------------------------------------------
// SyncVault — Data Model Types & Enums
// ---------------------------------------------------------------------------

// ── Enums ──────────────────────────────────────────────────────────────────

export enum JobType {
  Backup = 'backup',
  SyncOne = 'sync-one',
  SyncTwo = 'sync-two',
}

export enum TriggerType {
  Schedule = 'schedule',
  FileWatcher = 'file-watcher',
  FileAdded = 'file-added',
  FileDeleted = 'file-deleted',
  DriveConnect = 'drive-connect',
  SystemStart = 'system-start',
  Manual = 'manual',
}

export enum RunStatus {
  Running = 'running',
  Success = 'success',
  Warning = 'warning',
  Error = 'error',
  Cancelled = 'cancelled',
  Skipped = 'skipped',
  Paused = 'paused',
}

export enum LogLevel {
  Debug = 'debug',
  Info = 'info',
  Warn = 'warn',
  Error = 'error',
}

export enum ConflictStrategy {
  NewerWins = 'newer-wins',
  SourceWins = 'source-wins',
  Manual = 'manual',
}

// ── Location (discriminated union on `type`) ───────────────────────────────

export interface LocalLocation {
  type: 'local';
  path: string;
}

export interface FtpLocation {
  type: 'ftp';
  host: string;
  port: number;
  username: string;
  password: string;
  path: string;
  secure: boolean;
}

export interface SftpLocation {
  type: 'sftp';
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  path: string;
}

export type Location = LocalLocation | FtpLocation | SftpLocation;

// ── Trigger (discriminated union on `type`) ────────────────────────────────

export interface ManualTrigger {
  type: TriggerType.Manual;
}

export interface ScheduleTrigger {
  type: TriggerType.Schedule;
  cron: string;
}

export interface FileWatcherTrigger {
  type: TriggerType.FileWatcher;
  debounceMs?: number;
}

export interface FileAddedTrigger {
  type: TriggerType.FileAdded;
  debounceMs?: number;
}

export interface FileDeletedTrigger {
  type: TriggerType.FileDeleted;
  debounceMs?: number;
}

export interface DriveConnectTrigger {
  type: TriggerType.DriveConnect;
}

export interface SystemStartTrigger {
  type: TriggerType.SystemStart;
}

export type Trigger =
  | ManualTrigger
  | ScheduleTrigger
  | FileWatcherTrigger
  | FileAddedTrigger
  | FileDeletedTrigger
  | DriveConnectTrigger
  | SystemStartTrigger;

// ── File Filter ────────────────────────────────────────────────────────────

export interface FileFilter {
  include?: string[];
  exclude?: string[];
  minSize?: number;
  maxSize?: number;
  includeHidden?: boolean;
}

// ── Job Options ────────────────────────────────────────────────────────────

export interface JobOptions {
  conflictStrategy: ConflictStrategy;
  retryCount: number;
  retryDelayMs: number;
  versionBackup: boolean;
  deleteOrphans: boolean;
}

// ── Job ────────────────────────────────────────────────────────────────────

export interface Job {
  id: string;
  name: string;
  description: string;
  type: JobType;
  source: Location;
  destination: Location;
  triggers: Trigger[];
  filters: FileFilter;
  options: JobOptions;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

// ── Run ────────────────────────────────────────────────────────────────────

export interface Run {
  id: string;
  jobId: string;
  status: RunStatus;
  startedAt: number;
  finishedAt: number | null;
  filesScanned: number;
  filesCopied: number;
  filesDeleted: number;
  filesSkipped: number;
  bytesTotal: number;
  errorMessage: string | null;
  remainingPlan: string | null;
}

// ── Log Entry ──────────────────────────────────────────────────────────────

export interface LogEntry {
  id: number;
  runId: string;
  level: LogLevel;
  message: string;
  filePath: string | null;
  timestamp: number;
}

// ── Undo Item ──────────────────────────────────────────────────────────────

export interface UndoItem {
  id: string;
  runId: string;
  originalPath: string;
  backupPath: string;
  action: 'overwrite' | 'delete';
  size: number;
  expiresAt: number;
}

// ── File Info & Tree ───────────────────────────────────────────────────────

export interface FileInfo {
  relativePath: string;
  size: number;
  mtime: number;
  hash?: string;
}

export type FileTree = Map<string, FileInfo>;

// ── Sync Action ────────────────────────────────────────────────────────────

export interface SyncAction {
  type: 'copy' | 'delete' | 'conflict';
  sourcePath?: string;
  destPath?: string;
  fileInfo: FileInfo;
  /**
   * Direction of the action relative to the job's declared source /
   * destination directories.
   *
   * - `'forward'` (default): copy reads from the source root and writes
   *   to the destination root — the standard backup / sync-one flow.
   * - `'reverse'`: copy reads from the destination root and writes to
   *   the source root. Used by sync-two's bidirectional merge for
   *   dest-only files, and by newer-wins conflict resolution when the
   *   destination side has the higher mtime.
   *
   * Executors that do not honour this field will silently treat reverse
   * actions as forward and lose data (ENGINE-B1 in the Phase 3 backlog).
   */
  direction?: 'forward' | 'reverse';
  conflictInfo?: {
    sourceInfo: FileInfo;
    destInfo: FileInfo;
  };
}

// ── Sync Plan ──────────────────────────────────────────────────────────────

export interface SyncPlan {
  toCopy: SyncAction[];
  toDelete: SyncAction[];
  toSkip: SyncAction[];
  conflicts: SyncAction[];
}

// ── Sync Result ────────────────────────────────────────────────────────────

export interface SyncResult {
  runId: string;
  filesScanned: number;
  filesCopied: number;
  filesDeleted: number;
  filesSkipped: number;
  errors: Array<{ path: string; error: string }>;
  bytesTotal: number;
  startedAt: number;
  finishedAt: number;
  paused?: boolean;
  remainingPlan?: SyncPlan;
}

// ── Sync Progress ──────────────────────────────────────────────────────────

export interface SyncProgress {
  runId: string;
  currentFile: string;
  filesTotal: number;
  filesCopied: number;
  bytesTotal: number;
  bytesCopied: number;
}
