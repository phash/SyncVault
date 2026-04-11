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
//
// NOTE: `notify` step type is deliberately NOT in the schema yet.
// When the feature is implemented in the executor, add it back alongside
// a case 'notify' branch in workflow-executor.ts. Schema and executor
// MUST ship together to avoid silent pass-through.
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
  // Cap at 10 minutes to prevent pathological retry-delay hangs.
  retryDelayMs: z
    .number()
    .int()
    .min(0)
    .max(10 * 60 * 1000)
    .default(5000),
};

// ── Per-type config schemas ────────────────────────────────────────────────
// CODE-C4: every config schema uses `.strict()` to reject unknown keys
// rather than silently stripping them (Zod's default). This catches UI
// typos at the 400-response boundary and prevents an attacker with a
// valid auth token from piggybacking extra fields into a workflow config.

const SourceConfigSchema = z
  .object({
    /** Source directory to scan. */
    path: OptionalSafePathSchema,
    /** Legacy alias for path. */
    localPath: OptionalSafePathSchema,
  })
  .strict();

const DestinationConfigSchema = z
  .object({
    /** Destination directory for file output. */
    path: OptionalSafePathSchema,
  })
  .strict();

const CopyConfigSchema = z
  .object({
    /** Optional inline destination (legacy). Preferred: use a destination step. */
    destPath: OptionalSafePathSchema,
  })
  .strict();

const MoveConfigSchema = z
  .object({
    /** Optional inline destination (legacy). Preferred: use a destination step. */
    destPath: OptionalSafePathSchema,
  })
  .strict();

const DeleteConfigSchema = z.object({}).strict();

const DeleteConditionConfigSchema = z
  .object({
    /** Delete files older than this many days. */
    olderThanDays: z.number().int().min(0).optional(),
    /** Delete files larger than this many kilobytes. */
    largerThanKb: z.number().int().min(0).optional(),
    /** Delete files whose name matches this regex. Max 100 chars to prevent ReDoS. */
    nameRegex: z.string().max(100).optional(),
  })
  .strict();

const PackConfigSchema = z
  .object({
    /** Destination directory for the archive. */
    destDir: OptionalSafePathSchema,
    /** Archive file name (without extension). Max 255 chars. */
    archiveName: z.string().max(255).optional(),
    /** Archive format. */
    format: z.enum(['zip', '7z', 'tar.gz', 'tar.bz2']).optional(),
    /** Legacy: output name field used by some older workflows. */
    outputName: z.string().max(255).optional(),
  })
  .strict();

const WaitConfigSchema = z
  .object({
    /** Minutes to sleep. Clamped to 0–1440 (24 h). Default 5. */
    waitMinutes: z.number().int().min(0).max(1440).optional(),
  })
  .strict();

const FilterConfigSchema = z
  .object({
    /** Comma-separated glob patterns to include. */
    include: z.string().max(1024).optional(),
    /** Comma-separated glob patterns to exclude. */
    exclude: z.string().max(1024).optional(),
    /** Minimum file size in bytes. Capped at MAX_SAFE_INTEGER to avoid edge cases. */
    minSize: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    /** Maximum file size in bytes. Capped at MAX_SAFE_INTEGER to avoid edge cases. */
    maxSize: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    /** Include hidden files (starting with '.'). Default false. */
    includeHidden: z.boolean().optional(),
  })
  .strict();

const CompareConfigSchema = z.object({}).strict();

const EncryptConfigSchema = z.object({}).strict();

const VersionBackupConfigSchema = z.object({}).strict();

const EmailConfigSchema = z
  .object({
    /** Email address to send notification to. */
    to: z.string().email().optional(),
    /** Email subject line. Max 255 chars. */
    subject: z.string().max(255).optional(),
    /** Email body / message. Max 4096 chars. */
    body: z.string().max(4096).optional(),
  })
  .strict();

// ── Discriminated union ────────────────────────────────────────────────────
//
// CODE-C4 (v0.2.1) added `.strict()` on each inner `*ConfigSchema` to reject
// unknown keys inside the `config` object.
//
// CODE-C4-GAP (v0.2.2) closes the remaining half: each discriminated-union
// MEMBER now also uses `.strict()`. Without this, Zod default-strips unknown
// top-level keys like a hypothetical `webhook` / `onError` / `next` field —
// the stated goal of "reject unknown keys at the 400 boundary" was only
// half-met. Now a workflow config with an undocumented top-level field
// gets a 400 instead of silently succeeding with the field stripped.

export const WorkflowStepSchema = z.discriminatedUnion('type', [
  z
    .object({
      ...CommonStepFields,
      type: z.literal('source'),
      config: SourceConfigSchema.default({}),
    })
    .strict(),
  z
    .object({
      ...CommonStepFields,
      type: z.literal('destination'),
      config: DestinationConfigSchema.default({}),
    })
    .strict(),
  z
    .object({
      ...CommonStepFields,
      type: z.literal('copy'),
      config: CopyConfigSchema.default({}),
    })
    .strict(),
  z
    .object({
      ...CommonStepFields,
      type: z.literal('move'),
      config: MoveConfigSchema.default({}),
    })
    .strict(),
  z
    .object({
      ...CommonStepFields,
      type: z.literal('delete'),
      config: DeleteConfigSchema.default({}),
    })
    .strict(),
  z
    .object({
      ...CommonStepFields,
      type: z.literal('delete-condition'),
      config: DeleteConditionConfigSchema.default({}),
    })
    .strict(),
  z
    .object({
      ...CommonStepFields,
      type: z.literal('pack'),
      config: PackConfigSchema.default({}),
    })
    .strict(),
  z
    .object({
      ...CommonStepFields,
      type: z.literal('wait'),
      config: WaitConfigSchema.default({}),
    })
    .strict(),
  z
    .object({
      ...CommonStepFields,
      type: z.literal('filter'),
      config: FilterConfigSchema.default({}),
    })
    .strict(),
  z
    .object({
      ...CommonStepFields,
      type: z.literal('compare'),
      config: CompareConfigSchema.default({}),
    })
    .strict(),
  z
    .object({
      ...CommonStepFields,
      type: z.literal('encrypt'),
      config: EncryptConfigSchema.default({}),
    })
    .strict(),
  z
    .object({
      ...CommonStepFields,
      type: z.literal('version-backup'),
      config: VersionBackupConfigSchema.default({}),
    })
    .strict(),
  z
    .object({
      ...CommonStepFields,
      type: z.literal('email'),
      config: EmailConfigSchema.default({}),
    })
    .strict(),
]);

/** Inferred TypeScript type for a validated workflow step. */
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;
