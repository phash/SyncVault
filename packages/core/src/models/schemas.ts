// ---------------------------------------------------------------------------
// SyncVault — Zod Validation Schemas
// ---------------------------------------------------------------------------

import { z } from 'zod';
import cron from 'node-cron';
import { JobType, TriggerType, RunStatus, LogLevel, ConflictStrategy } from './types.js';
import { resolveSafePath } from './file-path-policy.js';

// ── Enum Schemas ───────────────────────────────────────────────────────────

export const JobTypeSchema = z.nativeEnum(JobType);
export const TriggerTypeSchema = z.nativeEnum(TriggerType);
export const RunStatusSchema = z.nativeEnum(RunStatus);
export const LogLevelSchema = z.nativeEnum(LogLevel);
export const ConflictStrategySchema = z.nativeEnum(ConflictStrategy);

// ── Location Schemas (discriminated union on `type`) ───────────────────────

export const LocalLocationSchema = z.object({
  type: z.literal('local'),
  // Structural-only check (no allowlist — allowlist is enforced at runtime in the adapter).
  // Rejects UNC paths, device paths, null bytes, and OS-critical system directories.
  path: z
    .string()
    .min(1)
    .refine(
      (p) => {
        try {
          resolveSafePath(p);
          return true;
        } catch {
          return false;
        }
      },
      { message: 'Path failed safety policy (traversal, UNC, or protected system path)' },
    ),
});

export const FtpLocationSchema = z.object({
  type: z.literal('ftp'),
  host: z.string().min(1),
  port: z.number().int().positive(),
  username: z.string().min(1),
  password: z.string(),
  path: z.string().min(1),
  secure: z.boolean(),
});

export const SftpLocationSchema = z.object({
  type: z.literal('sftp'),
  host: z.string().min(1),
  port: z.number().int().positive(),
  username: z.string().min(1),
  password: z.string().optional(),
  privateKey: z.string().optional(),
  path: z.string().min(1),
});

export const LocationSchema = z.discriminatedUnion('type', [
  LocalLocationSchema,
  FtpLocationSchema,
  SftpLocationSchema,
]);

// ── Trigger Schemas (discriminated union on `type`) ────────────────────────

export const ManualTriggerSchema = z.object({
  type: z.literal(TriggerType.Manual),
});

export const ScheduleTriggerSchema = z.object({
  type: z.literal(TriggerType.Schedule),
  // Review 2026-11-12 #50: checked with the validator of the library that
  // arms it. A schedule that only fails when it is armed is saved, shown on
  // the card and never fires.
  cron: z
    .string()
    .min(1)
    .refine((expression) => cron.validate(expression), {
      message: 'Invalid schedule: not a cron expression the scheduler can run',
    }),
});

const fileWatcherDebounce = z.number().int().nonnegative().optional();

export const FileWatcherTriggerSchema = z.object({
  type: z.literal(TriggerType.FileWatcher),
  debounceMs: fileWatcherDebounce,
});

export const FileAddedTriggerSchema = z.object({
  type: z.literal(TriggerType.FileAdded),
  debounceMs: fileWatcherDebounce,
});

export const FileDeletedTriggerSchema = z.object({
  type: z.literal(TriggerType.FileDeleted),
  debounceMs: fileWatcherDebounce,
});

export const SystemStartTriggerSchema = z.object({
  type: z.literal(TriggerType.SystemStart),
});

// v0.2.3: run the job once on graceful shutdown (before-quit handler),
// bounded by a hard deadline (default 15 s).
export const SystemShutdownTriggerSchema = z.object({
  type: z.literal(TriggerType.SystemShutdown),
});

export const TriggerSchema = z.discriminatedUnion('type', [
  ManualTriggerSchema,
  ScheduleTriggerSchema,
  FileWatcherTriggerSchema,
  FileAddedTriggerSchema,
  FileDeletedTriggerSchema,
  SystemStartTriggerSchema,
  SystemShutdownTriggerSchema,
]);

// ── File Filter Schema ─────────────────────────────────────────────────────

export const FileFilterSchema = z.object({
  include: z.array(z.string()).optional(),
  exclude: z.array(z.string()).optional(),
  minSize: z.number().int().nonnegative().optional(),
  maxSize: z.number().int().nonnegative().optional(),
  includeHidden: z.boolean().optional(),
});

// ── Job Options Schema ─────────────────────────────────────────────────────

// Not `.strict()` on purpose: job rows and API requests written by versions
// before the dead job-level `retryCount` / `retryDelayMs` / `versionBackup`
// options were removed still carry those keys. A plain `z.object` strips
// unknown keys, so such payloads keep validating and the dead keys are
// dropped instead of 400ing. (Per-step retry on workflow steps is unrelated
// and lives in workflow-schemas.ts.)
export const JobOptionsSchema = z.object({
  conflictStrategy: ConflictStrategySchema,
  deleteOrphans: z.boolean(),
  // FIND-2: optional with a default so job rows persisted before this field
  // existed still validate (parse to `false`), while new jobs can opt in.
  verifyIntegrity: z.boolean().optional().default(false),
});

// ── Job Schema ─────────────────────────────────────────────────────────────

export const JobSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  type: JobTypeSchema,
  source: LocationSchema,
  destination: LocationSchema,
  triggers: z.array(TriggerSchema),
  filters: FileFilterSchema,
  options: JobOptionsSchema,
  enabled: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

// ── Run Schema ─────────────────────────────────────────────────────────────

export const RunSchema = z.object({
  id: z.string().min(1),
  jobId: z.string().min(1),
  status: RunStatusSchema,
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  filesScanned: z.number().int().nonnegative(),
  filesCopied: z.number().int().nonnegative(),
  filesDeleted: z.number().int().nonnegative(),
  filesSkipped: z.number().int().nonnegative(),
  bytesTotal: z.number().nonnegative(),
  errorMessage: z.string().nullable(),
});

// ── Log Entry Schema ───────────────────────────────────────────────────────

export const LogEntrySchema = z.object({
  id: z.number().int(),
  runId: z.string().min(1),
  level: LogLevelSchema,
  message: z.string(),
  filePath: z.string().nullable(),
  timestamp: z.number(),
});

// ── Undo Item Schema ───────────────────────────────────────────────────────

export const UndoItemSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  originalPath: z.string().min(1),
  backupPath: z.string().min(1),
  action: z.enum(['overwrite', 'delete']),
  size: z.number().nonnegative(),
  expiresAt: z.number(),
});

// ── File Info Schema ───────────────────────────────────────────────────────

export const FileInfoSchema = z.object({
  relativePath: z.string().min(1),
  size: z.number().nonnegative(),
  mtime: z.number(),
  hash: z.string().optional(),
});

// ── Sync Action Schema ─────────────────────────────────────────────────────
// v0.2.2 (ENGINE-B3 / B4): enum now includes `'skip'` and the `direction`
// field is allowed. The schema remains a single flat shape rather than a
// discriminated Zod union because nothing crosses a serialisation boundary
// for sync actions — they are in-memory only. The TypeScript type in
// `types.ts` IS properly discriminated for compile-time narrowing.

export const SyncActionSchema = z.object({
  type: z.enum(['copy', 'delete', 'skip', 'conflict']),
  sourcePath: z.string().optional(),
  destPath: z.string().optional(),
  fileInfo: FileInfoSchema,
  direction: z.enum(['forward', 'reverse']).optional(),
  // ENG-5: what the plan saw at the write target (null = absent).
  expectedTarget: z
    .object({ size: z.number().nonnegative(), mtime: z.number() })
    .nullable()
    .optional(),
  conflictInfo: z
    .object({
      sourceInfo: FileInfoSchema,
      destInfo: FileInfoSchema,
    })
    .optional(),
});

// ── Sync Plan Schema ───────────────────────────────────────────────────────

export const SyncPlanSchema = z.object({
  toCopy: z.array(SyncActionSchema),
  toDelete: z.array(SyncActionSchema),
  toSkip: z.array(SyncActionSchema),
  conflicts: z.array(SyncActionSchema),
});

// ── Sync Result Schema ─────────────────────────────────────────────────────

export const SyncResultSchema = z.object({
  runId: z.string().min(1),
  filesScanned: z.number().int().nonnegative(),
  filesCopied: z.number().int().nonnegative(),
  filesDeleted: z.number().int().nonnegative(),
  filesSkipped: z.number().int().nonnegative(),
  errors: z.array(
    z.object({
      path: z.string(),
      error: z.string(),
    }),
  ),
  bytesTotal: z.number().nonnegative(),
  startedAt: z.number(),
  finishedAt: z.number(),
});

// ── Sync Progress Schema ───────────────────────────────────────────────────

export const SyncProgressSchema = z.object({
  runId: z.string().min(1),
  currentFile: z.string(),
  filesTotal: z.number().int().nonnegative(),
  filesCopied: z.number().int().nonnegative(),
  bytesTotal: z.number().nonnegative(),
  bytesCopied: z.number().nonnegative(),
});
