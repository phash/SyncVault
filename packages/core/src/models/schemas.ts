// ---------------------------------------------------------------------------
// SyncVault — Zod Validation Schemas
// ---------------------------------------------------------------------------

import { z } from 'zod';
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

// ── Trigger Schema ─────────────────────────────────────────────────────────

export const TriggerSchema = z.object({
  type: TriggerTypeSchema,
  cron: z.string().optional(),
  debounceMs: z.number().int().nonnegative().optional(),
});

// ── File Filter Schema ─────────────────────────────────────────────────────

export const FileFilterSchema = z.object({
  include: z.array(z.string()).optional(),
  exclude: z.array(z.string()).optional(),
  minSize: z.number().int().nonnegative().optional(),
  maxSize: z.number().int().nonnegative().optional(),
  includeHidden: z.boolean().optional(),
});

// ── Job Options Schema ─────────────────────────────────────────────────────

export const JobOptionsSchema = z.object({
  conflictStrategy: ConflictStrategySchema,
  retryCount: z.number().int().nonnegative(),
  retryDelayMs: z.number().int().nonnegative(),
  versionBackup: z.boolean(),
  deleteOrphans: z.boolean(),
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

export const SyncActionSchema = z.object({
  type: z.enum(['copy', 'delete', 'conflict']),
  sourcePath: z.string().optional(),
  destPath: z.string().optional(),
  fileInfo: FileInfoSchema,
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
