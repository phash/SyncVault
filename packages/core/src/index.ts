export const CORE_VERSION = '0.1.0';

export * from './models/index.js';

export { createConsoleLogger } from './logging/structured-logger.js';
export type { StructuredLogger } from './logging/structured-logger.js';

export {
  createDatabase,
  durableWrite,
  LATEST_SCHEMA_VERSION,
  markCleanShutdown,
  reclaimFreePages,
} from './db/index.js';
export type { AutoVacuumResult, CreateDatabaseOptions } from './db/index.js';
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
export {
  NetworkShareRepository,
  NetworkShareConflictError,
  InvalidShareRootError,
} from './db/repositories/index.js';
export type { NetworkShare, NewNetworkShare, NetworkShareUpdate } from './db/repositories/index.js';
export type {
  BackupArtifact,
  NewBackupArtifact,
  DamagedRowInfo,
  DamagedRowOptions,
} from './db/repositories/index.js';

export {
  FileScanner,
  ScannedFileTree,
  getScanIssues,
  getFilteredPaths,
  DiffCalculator,
  hashEqualSizePairs,
  isDstShiftedPair,
  sweepExecutorTempFiles,
  isExecutorTempName,
  EXECUTOR_TEMP_INFIX,
  isAccessProbeName,
  ACCESS_PROBE_PREFIX,
  findSyncRootOverlap,
  findUncAliasOverlap,
  assertSyncRootsDisjoint,
  describeOverlap,
  SyncRootsOverlapError,
  SYNC_ROOTS_OVERLAP_CODE,
  buildComparePreview,
  DEFAULT_COMPARE_PREVIEW_MAX_ITEMS,
} from './sync-engine/index.js';
export type {
  ComparePreview,
  ComparePreviewItem,
  ComparePreviewKind,
  ComparePreviewSide,
  ComparePreviewTotals,
  ComparePreviewOptions,
  ScanOptions,
  ScanError,
  ScanIssues,
  ScannerFsOps,
  DiffPlan,
  DiffCalculatorOptions,
  SweepTempFilesOptions,
  SweepTempFilesResult,
  SyncRootOverlap,
  ShareAddressResolver,
} from './sync-engine/index.js';

export { SyncExecutor, PauseController } from './sync-engine/index.js';
export {
  openPlainFile,
  setPlainFileMode,
  NotAPlainFileError,
  PERMISSION_BITS,
} from './sync-engine/plain-file.js';
export type { PlainFile, OpenPlainFileOptions } from './sync-engine/plain-file.js';
export type {
  SyncExecutorOptions,
  SyncExecutorResult,
  SyncExecutorFsOps,
} from './sync-engine/index.js';

export {
  JobScheduler,
  MISSED_RUN_TOLERANCE_MS,
  lateRunCronOptions,
  nextDstGapSlot,
  startDstGapGuard,
  createWorkflowWatchIgnore,
  watchSourceRoots,
  isNetworkPath,
  watchableRoot,
  resolveWatchRoots,
  resolveWatchRootLimited,
  createDriveLimiter,
  WatchRootLookupTimeoutError,
  networkWatchRoot,
  hasFileEventTrigger,
  WATCH_ON_NETWORK_SHARE_CODE,
} from './scheduler/index.js';
export type {
  SchedulerEvents,
  JobTriggerEvent,
  JobStartedEvent,
  JobFinishedEvent,
  JobErrorEvent,
  JobMissedEvent,
  DstGapGuard,
  DstGapGuardHandlers,
} from './scheduler/index.js';

export { ExifReader, PhotoOrganizer } from './photo-sync/index.js';
export type {
  ExifData,
  OrganizePlan,
  MoveEntry,
  DuplicateEntry,
  FailedPhotoEntry,
  PhotoExifSource,
  PhotoOrganizerOptions,
} from './photo-sync/index.js';

export {
  ConfigBackupService,
  KEYRING_NOTE,
  RESTORE_RESET_SETTINGS,
  sha256File,
  restoreJournalPath,
} from './backup/index.js';
export type { BackupManifest, BackupResult, BackupEntry, RestoreResult } from './backup/index.js';

export {
  WorkflowExecutor,
  copyFiles,
  moveFiles,
  deleteFilesConditionally,
  packFiles,
  packEntries,
} from './workflow/index.js';
export {
  PackTooLargeError,
  PackTooManyEntriesError,
  PackEntryIncompleteError,
} from './workflow/operations/pack.js';
export { DeleteFailedError } from './workflow/operations/delete-condition.js';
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
  BackupSourceSkippedError,
  stagingBytesNeeded,
  findNestedBackupPaths,
} from './workflow/operations/backup.js';
export type {
  TempSweepReport,
  TempSweepOptions,
  NestedBackupPathConflict,
  BackupOptions,
  BackupIoContext,
  BackupArtifactResult,
  BackupKind,
  BackupSourceGroup,
  TransferPhase,
} from './workflow/operations/backup.js';
export { system32Binary, windowsPowerShell } from './platform/windows-binaries.js';
export {
  BackupTransferFailedError,
  BackupVerifyMismatchError,
  copyVerified,
  createPrivateStagingDir,
  hashFile,
  prepareStagingWorkRoot,
  PRIVATE_STAGING_PREFIX,
  reserveStagingSpace,
  StagingLeftoverError,
  StagingNotPrivateError,
  StagingSpaceError,
  DestinationSpaceError,
  stagingWorkDirName,
  sweepOrphanPrivateStagingDirs,
} from './workflow/operations/backup-staging.js';
export type {
  PrivateStagingDir,
  StagingDirDeps,
  StagingWorkRoot,
} from './workflow/operations/backup-staging.js';
export type { WorkflowExecutorOptions } from './workflow/workflow-executor.js';

export {
  findSevenZip,
  findBundledSevenZip,
  findSevenZipInDir,
  SevenZipNotFoundError,
  parseSevenZipSkipped,
} from './workflow/operations/sevenzip.js';
export type { SevenZipGroup, SevenZipAppendResult } from './workflow/operations/sevenzip.js';
export { parseSevenZipProgress } from './workflow/operations/sevenzip-progress.js';
export type { SevenZipProgress } from './workflow/operations/sevenzip-progress.js';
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
