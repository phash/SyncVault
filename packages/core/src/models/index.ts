// ---------------------------------------------------------------------------
// SyncVault — Models barrel export
// ---------------------------------------------------------------------------

// Types & Enums
export {
  JobType,
  TriggerType,
  RunStatus,
  LogLevel,
  ConflictStrategy,
  LOCATION_TYPE_UNSUPPORTED_CODE,
} from './types.js';

export type {
  LocalLocation,
  UnsupportedLocation,
  Location,
  ManualTrigger,
  ScheduleTrigger,
  FileWatcherTrigger,
  FileAddedTrigger,
  FileDeletedTrigger,
  SystemStartTrigger,
  Trigger,
  FileFilter,
  JobOptions,
  Job,
  Run,
  RunKind,
  RunOwner,
  LogEntry,
  LogParams,
  UndoItem,
  UndoListItem,
  UndoFilter,
  UndoOwner,
  FileInfo,
  FileTree,
  SyncAction,
  SyncCopyAction,
  SyncDeleteAction,
  SyncSkipAction,
  SyncConflictAction,
  SyncPlan,
  SyncResult,
  SyncProgress,
} from './types.js';

// Zod schemas
export {
  JobTypeSchema,
  TriggerTypeSchema,
  RunStatusSchema,
  LogLevelSchema,
  ConflictStrategySchema,
  LocalLocationSchema,
  LocationSchema,
  ManualTriggerSchema,
  ScheduleTriggerSchema,
  FileWatcherTriggerSchema,
  FileAddedTriggerSchema,
  FileDeletedTriggerSchema,
  SystemStartTriggerSchema,
  TriggerSchema,
  FileFilterSchema,
  JobOptionsSchema,
  JobSchema,
  RunSchema,
  LogEntrySchema,
  UndoItemSchema,
  FileInfoSchema,
  SyncActionSchema,
  SyncPlanSchema,
  SyncResultSchema,
  SyncProgressSchema,
} from './schemas.js';

// Error classes
export {
  SyncVaultError,
  InvalidPathError,
  JobNotFoundError,
  SyncAbortedError,
  DatabaseError,
  VSSError,
  PhotoSyncError,
  EmailError,
  CloudStorageError,
  EncryptionError,
  VerificationError,
  RegistryError,
  ConfigBackupError,
  ConfigRestoreRefusedError,
  DamagedRecordError,
  DatabaseAccessError,
  DatabaseCorruptError,
  DatabaseTooNewError,
  WorkflowAbortedError,
  StepNoDestinationError,
  DeleteStepOutputError,
} from './errors.js';
export type { ConfigRestoreRefusal, DatabaseAccessCode } from './errors.js';

// File path policy (SEC-C2, FILE-POLICY-H1, SEC-M4)
export {
  resolveSafePath,
  resolveSafeWritePath,
  resolveSafeReadPath,
  createPathPolicy,
  createRunPathPolicy,
  nodePathPolicyHost,
  getDefaultAllowedRoots,
  parseAllowedRootsFromSettings,
  resolveAllowedRootsForSync,
  isPathWithinRoot,
  isCanonicalPathWithin,
  isNetworkSharePath,
  linkLeadsOntoShare,
  linkLeadsOntoShareAsync,
  resolveSafePathAsync,
  nodeAsyncPathPolicyHost,
  PathTraversalError,
  PathNotAllowedError,
} from './file-path-policy.js';
export type {
  PathPolicyOptions,
  WritePathPolicyOptions,
  PathPolicyHost,
  AsyncPathPolicyHost,
  PathPolicy,
} from './file-path-policy.js';

// Plain UNC paths — registered network shares (WP10)
export { parseUncPath, parseUncRoot, isUncPathWithin, findShareFor } from './unc-path.js';
export type { UncPath, UncParse, UncRefusal } from './unc-path.js';
export { createUncConnectionGate, uncConnections, uncAccessPermitted } from './unc-connections.js';
export type { UncConnectionGate } from './unc-connections.js';

// Is the drive behind a folder answering? (review 2026-11-12 #0)
export {
  probeRoots,
  probePolicyRoots,
  createRootProber,
  probeUnlessAborted,
  volumeRootOf,
  RootUnreachableError,
  ROOT_UNREACHABLE_CODE,
  DEFAULT_ROOT_PROBE_TIMEOUT_MS,
  DEFAULT_OPTIONAL_PROBE_TIMEOUT_MS,
} from './root-reachability.js';
export type {
  RootProber,
  RootProbeRequest,
  RootProbeResult,
  RootProberOptions,
} from './root-reachability.js';

// Workflow step schemas (SEC-C6)
export {
  WorkflowStepSchema,
  VALID_WORKFLOW_STEP_TYPES,
  findWorkflowCycle,
  findWorkflowShapeProblem,
  stepLacksDestination,
  deleteFedByStepOutput,
} from './workflow-schemas.js';
export { CONFLICT_RESOLUTIONS } from './types.js';
export { PAUSE_AUTO_LIFT_MS, pauseEndsAt } from './pause.js';
export { isSafeArchiveName } from './archive-name.js';
export {
  HISTORY_RETENTION_DAYS_KEY,
  DEFAULT_HISTORY_RETENTION_DAYS,
  MIN_HISTORY_RETENTION_DAYS,
  MAX_HISTORY_RETENTION_DAYS,
  isValidHistoryRetentionValue,
  parseHistoryRetentionDays,
  historyCutoff,
} from './history-retention.js';
export type { ConflictResolution } from './types.js';

// Local path collection (allowed-roots UI)
export {
  collectWorkflowLocalPaths,
  collectJobLocalPaths,
  STEP_PATH_FIELDS,
  sourceStepPath,
} from './local-paths.js';

// Transfer speed maths (browser-safe — no node:* imports)
export {
  SPEED_WINDOW_MS,
  SpeedMeter,
  CoarseSpeedMeter,
  averageBytesPerSecond,
  formatPhaseSummary,
  BYTE_MOVING_PHASES,
} from './transfer-speed.js';
export type { TransferPhaseLabel } from './transfer-speed.js';

// Undo retention settings (review 2026-11-12 #13)
export {
  UNDO_AGE_LIMIT_KEY,
  UNDO_SIZE_LIMIT_KEY,
  DEFAULT_UNDO_AGE_DAYS,
  MIN_UNDO_AGE_DAYS,
  MAX_UNDO_AGE_DAYS,
  MIN_UNDO_SIZE_MB,
  MAX_UNDO_SIZE_MB,
  parseUndoRetention,
  isValidUndoRetentionValue,
} from './undo-retention.js';
export type { UndoRetention } from './undo-retention.js';

// Defaults of a new job — app builder and `syncvault job add` (field feedback 2026-12)
export {
  NEW_JOB_DEFAULTS,
  newJobDeleteOrphans,
  newJobFilters,
  triggersForWatchEvents,
} from './types.js';
export type { WatchEvents } from './types.js';
