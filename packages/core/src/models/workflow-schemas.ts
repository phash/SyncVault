// ---------------------------------------------------------------------------
// SyncVault — Workflow Step Schemas (SEC-C6)
// ---------------------------------------------------------------------------
// Replaces the permissive config: z.record(z.string(), z.unknown()) with a
// per-step-type discriminated Zod union. Each step type gets its own config
// schema with appropriate constraints:
//   - path fields validated via resolveSafePath (structural check, no allowlist)
//   - nameRegex limited to 100 chars
//   - waitMinutes clamped to 0–1440 (24 h)
//   - archiveName / message length-limited
//   - retryCount clamped to 0–10
// ---------------------------------------------------------------------------

import { z } from 'zod';
import { resolveSafePath } from './file-path-policy.js';

// ── Safe path validator (structural checks only, no allowlist) ─────────────

// Optional safe path — skips validation when undefined/empty
const OptionalSafePathSchema = z
  .string()
  .optional()
  .refine(
    (p) => {
      if (p === undefined || p === '') return true;
      try {
        resolveSafePath(p);
        return true;
      } catch {
        return false;
      }
    },
    { message: 'Path contains an unsafe sequence (UNC, device path, null byte, or empty)' },
  );

// ── Common fields shared by every step ────────────────────────────────────

const CommonStepFields = {
  id: z.string().min(1),
  retryCount: z.number().int().min(0).max(10).default(0),
  retryDelayMs: z.number().int().min(0).default(5000),
};

// ── Per-type config schemas ────────────────────────────────────────────────

const SourceConfigSchema = z.object({
  /** Source directory to scan. */
  path: OptionalSafePathSchema,
  /** Legacy alias for path. */
  localPath: OptionalSafePathSchema,
});

const DestinationConfigSchema = z.object({
  /** Destination directory for file output. */
  path: OptionalSafePathSchema,
});

const CopyConfigSchema = z.object({
  /** Optional inline destination (legacy). Preferred: use a destination step. */
  destPath: OptionalSafePathSchema,
});

const MoveConfigSchema = z.object({
  /** Optional inline destination (legacy). Preferred: use a destination step. */
  destPath: OptionalSafePathSchema,
});

const DeleteConfigSchema = z.object({});

const DeleteConditionConfigSchema = z.object({
  /** Delete files older than this many days. */
  olderThanDays: z.number().int().min(0).optional(),
  /** Delete files larger than this many kilobytes. */
  largerThanKb: z.number().int().min(0).optional(),
  /** Delete files whose name matches this regex. Max 100 chars to prevent ReDoS. */
  nameRegex: z.string().max(100).optional(),
});

const PackConfigSchema = z.object({
  /** Destination directory for the archive. */
  destDir: OptionalSafePathSchema,
  /** Archive file name (without extension). Max 255 chars. */
  archiveName: z.string().max(255).optional(),
  /** Archive format. */
  format: z.enum(['zip', '7z', 'tar.gz', 'tar.bz2']).optional(),
  /** Legacy: output name field used by some older workflows. */
  outputName: z.string().max(255).optional(),
});

const WaitConfigSchema = z.object({
  /** Minutes to sleep. Clamped to 0–1440 (24 h). Default 5. */
  waitMinutes: z.number().int().min(0).max(1440).optional(),
});

const FilterConfigSchema = z.object({
  /** Comma-separated glob patterns to include. */
  include: z.string().max(1024).optional(),
  /** Comma-separated glob patterns to exclude. */
  exclude: z.string().max(1024).optional(),
  /** Minimum file size in bytes. */
  minSize: z.number().int().min(0).optional(),
  /** Maximum file size in bytes. */
  maxSize: z.number().int().min(0).optional(),
  /** Include hidden files (starting with '.'). Default false. */
  includeHidden: z.boolean().optional(),
});

const CompareConfigSchema = z.object({});

const EncryptConfigSchema = z.object({});

const VersionBackupConfigSchema = z.object({});

const EmailConfigSchema = z.object({
  /** Email address to send notification to. */
  to: z.string().email().optional(),
  /** Email subject line. Max 255 chars. */
  subject: z.string().max(255).optional(),
  /** Email body / message. Max 4096 chars. */
  body: z.string().max(4096).optional(),
});

const NotifyConfigSchema = z.object({
  /** Notification message text. Max 1024 chars. */
  message: z.string().max(1024).optional(),
  /** Severity level for the notification. */
  severity: z.enum(['info', 'warning', 'error']).optional(),
});

// ── Discriminated union ────────────────────────────────────────────────────

export const WorkflowStepSchema = z.discriminatedUnion('type', [
  z.object({
    ...CommonStepFields,
    type: z.literal('source'),
    config: SourceConfigSchema.default({}),
  }),
  z.object({
    ...CommonStepFields,
    type: z.literal('destination'),
    config: DestinationConfigSchema.default({}),
  }),
  z.object({ ...CommonStepFields, type: z.literal('copy'), config: CopyConfigSchema.default({}) }),
  z.object({ ...CommonStepFields, type: z.literal('move'), config: MoveConfigSchema.default({}) }),
  z.object({
    ...CommonStepFields,
    type: z.literal('delete'),
    config: DeleteConfigSchema.default({}),
  }),
  z.object({
    ...CommonStepFields,
    type: z.literal('delete-condition'),
    config: DeleteConditionConfigSchema.default({}),
  }),
  z.object({ ...CommonStepFields, type: z.literal('pack'), config: PackConfigSchema.default({}) }),
  z.object({ ...CommonStepFields, type: z.literal('wait'), config: WaitConfigSchema.default({}) }),
  z.object({
    ...CommonStepFields,
    type: z.literal('filter'),
    config: FilterConfigSchema.default({}),
  }),
  z.object({
    ...CommonStepFields,
    type: z.literal('compare'),
    config: CompareConfigSchema.default({}),
  }),
  z.object({
    ...CommonStepFields,
    type: z.literal('encrypt'),
    config: EncryptConfigSchema.default({}),
  }),
  z.object({
    ...CommonStepFields,
    type: z.literal('version-backup'),
    config: VersionBackupConfigSchema.default({}),
  }),
  z.object({
    ...CommonStepFields,
    type: z.literal('email'),
    config: EmailConfigSchema.default({}),
  }),
  z.object({
    ...CommonStepFields,
    type: z.literal('notify'),
    config: NotifyConfigSchema.default({}),
  }),
]);

/** Inferred TypeScript type for a validated workflow step. */
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;
