export const CORE_VERSION = '0.1.0';

export * from './models/index.js';

export { createConsoleLogger } from './logging/structured-logger.js';
export type { StructuredLogger } from './logging/structured-logger.js';

export { createDatabase } from './db/index.js';
export type { Database } from './db/index.js';
export {
  JobRepository,
  RunRepository,
  LogRepository,
  UndoRepository,
  SettingsRepository,
  WorkflowRepository,
  KnownHostsRepository,
} from './db/index.js';
export type { CreateWorkflowData, UpdateWorkflowData, KnownHost } from './db/index.js';
export { BackupArtifactRepository } from './db/repositories/index.js';
export type { BackupArtifact } from './db/repositories/index.js';

export { FileScanner, DiffCalculator } from './sync-engine/index.js';
export type { ScanOptions } from './sync-engine/index.js';

export { SyncExecutor, PauseController } from './sync-engine/index.js';
export type { SyncExecutorOptions } from './sync-engine/index.js';

export {
  createAdapter,
  LocalFsAdapter,
  HostKeyUnknownError,
  HostKeyChangedError,
} from './adapters/index.js';
export type {
  AdapterType,
  CreateAdapterOptions,
  FileSystemAdapter,
  FileEntry,
  FileStat,
  FtpConfig,
  SftpConfig,
  S3AdapterConfig,
  OneDriveAdapterConfig,
} from './adapters/index.js';

export { JobScheduler } from './scheduler/index.js';
export type {
  SchedulerEvents,
  JobTriggerEvent,
  JobStartedEvent,
  JobFinishedEvent,
  JobErrorEvent,
} from './scheduler/index.js';

export { VSSProvider } from './vss/index.js';
export type { ShadowCopyInfo } from './vss/index.js';

export { ExifReader, PhotoOrganizer } from './photo-sync/index.js';
export type { ExifData, OrganizePlan, MoveEntry, DuplicateEntry } from './photo-sync/index.js';

export { BackupVerifier } from './verification/index.js';
export type {
  FileVerificationStatus,
  FileVerificationResult,
  VerificationReport,
  VerificationProgress,
  BackupVerifierEvents,
} from './verification/index.js';

export { CryptoProvider } from './encryption/index.js';

export { SyncConfigManager, SyncConfigError } from './multi-sync/index.js';
export type {
  PortableJobConfig,
  ExportedConfig,
  ImportConflict,
  ImportResult,
} from './multi-sync/index.js';

export { RelayServer, RelayClient } from './relay/index.js';
export type { RelayMessage } from './relay/index.js';

export { ConfigBackupService, KEYRING_NOTE } from './backup/index.js';
export type { BackupManifest, BackupResult, BackupEntry, RestoreResult } from './backup/index.js';

export {
  WorkflowExecutor,
  copyFiles,
  moveFiles,
  deleteFilesConditionally,
  packFiles,
  packEntries,
} from './workflow/index.js';
export type {
  Workflow,
  WorkflowStep,
  WorkflowEdge,
  WorkflowStepType,
  EdgeCondition,
  StepResult,
  WorkflowRunResult,
  WorkflowProgressEvent,
  WorkflowFinishedEvent,
  WorkflowExecutorEvents,
  StepStartedEvent,
  StepProgressEvent,
  StepCompletedEvent,
  StepLogEvent,
  RunSummaryEvent,
  DeleteConditionOptions,
  PackEntry,
  PackOptions,
} from './workflow/index.js';

export {
  expandNameTemplate,
  nameTemplatePrefix,
  assertValidNameTemplate,
  resolveArtifactName,
  InvalidNameTemplateError,
  BackupNameExhaustedError,
  NAME_TOKENS,
} from './workflow/operations/backup-name.js';
export type { ResolveNameOptions } from './workflow/operations/backup-name.js';

export { planRetention } from './workflow/operations/retention.js';
export type {
  RetentionAction,
  RetentionDecision,
  RetentionGuards,
} from './workflow/operations/retention.js';

export {
  createBackup,
  groupFilesByRoot,
  isInsideOwnStagingTree,
  isOwnStagingDir,
  isStagingWatchPath,
  STAGING_MARKER_NAME,
  sweepOrphanStagingDirs,
  sweepOrphanTempArtifacts,
  BackupAbortedError,
  BackupEmptyError,
  BackupSourceNotAFileError,
  BackupTargetExistsError,
  BackupWriteFailedError,
} from './workflow/operations/backup.js';
export type {
  BackupOptions,
  BackupIoContext,
  BackupArtifactResult,
  BackupKind,
  BackupSourceGroup,
} from './workflow/operations/backup.js';

export {
  findSevenZip,
  findBundledSevenZip,
  findSevenZipInDir,
  SevenZipNotFoundError,
} from './workflow/operations/sevenzip.js';
export type { SevenZipGroup } from './workflow/operations/sevenzip.js';
export {
  planEntryNames,
  sanitiseComponent,
  sanitiseEntryPath,
} from './workflow/operations/entry-name.js';
export type { EntryRewriteReason, PlannedEntry } from './workflow/operations/entry-name.js';
export {
  assertPathUnchanged,
  mkdirAndReverify,
  PathChangedError,
} from './workflow/operations/safe-fs.js';
