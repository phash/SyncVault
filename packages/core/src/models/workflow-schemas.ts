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
import { CONFLICT_RESOLUTIONS } from './types.js';
import { isSafeArchiveName } from './archive-name.js';
import { assertValidNameTemplate } from '../workflow/operations/backup-name.js';

// ── Safe path validator (structural checks only, no allowlist) ─────────────

// Optional safe path — skips validation when undefined/empty
const OptionalSafePathSchema = z
  .string()
  .optional()
  .refine(
    (p) => {
      if (p === undefined || p === '') return true;
      try {
        // Structural only (no I/O): a share path is judged at run time.
        resolveSafePath(p, { allowUnc: true });
        return true;
      } catch {
        return false;
      }
    },
    { error: 'Path contains an unsafe sequence (UNC, device path, null byte, or empty)' },
  );

/**
 * The schema of every path field in a step config. Exported so a spec can
 * enumerate the path-bearing keys of each step type (`STEP_PATH_FIELDS`,
 * which decides the folders a run connects and checks) from the union itself.
 */
export const STEP_PATH_SCHEMA = OptionalSafePathSchema;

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

/** See `CONFLICT_RESOLUTIONS` (review 2026-11-12 #69). */
const ConflictResolutionSchema = z.enum(CONFLICT_RESOLUTIONS).optional();

const DestinationConfigSchema = z
  .object({
    /** Destination directory for file output. */
    path: OptionalSafePathSchema,
    conflictResolution: ConflictResolutionSchema,
  })
  .strict();

const CopyConfigSchema = z
  .object({
    /** Optional inline destination (legacy). Preferred: use a destination step. */
    destPath: OptionalSafePathSchema,
    conflictResolution: ConflictResolutionSchema,
  })
  .strict();

const MoveConfigSchema = z
  .object({
    /** Optional inline destination (legacy). Preferred: use a destination step. */
    destPath: OptionalSafePathSchema,
    conflictResolution: ConflictResolutionSchema,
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

// Security review 2026-11-13 #5: the writer joins the name onto destDir —
// a path in it would carry the archive out of the validated folder.
const ArchiveNameSchema = z.string().max(255).refine(isSafeArchiveName, {
  message: 'must be a plain file name: no folder, drive or control character',
});

const PackConfigSchema = z
  .object({
    /** Destination directory for the archive. */
    destDir: OptionalSafePathSchema,
    /** Archive file name (without extension). Max 255 chars, a plain file name. */
    archiveName: ArchiveNameSchema.optional(),
    /** Archive format. */
    format: z.enum(['zip', '7z', 'tar.gz', 'tar.bz2']).optional(),
    /** Legacy: output name field used by some older workflows. */
    outputName: ArchiveNameSchema.optional(),
  })
  .strict();

// ── Sicherung (backup + retention) ─────────────────────────────────────────
// These two ship together with real executor branches in
// workflow-executor.ts. `backup` writes exactly one dated artifact per run,
// `retention` deletes the surplus ones through the artifact ledger.

const BackupConfigSchema = z
  .object({
    /** Destination directory the artifact is written into. */
    destDir: OptionalSafePathSchema,
    /** Filename pattern with date tokens, e.g. `meinesicherung_%YYYY%MM%DD`. */
    nameTemplate: z
      .string()
      .min(1)
      .max(200)
      .refine(
        (t) => {
          try {
            assertValidNameTemplate(t);
            return true;
          } catch {
            // The reason is already carried by the message below; re-throwing
            // here would surface an InvalidNameTemplateError from a Zod parse.
            return false;
          }
        },
        { error: 'Name template would not produce a safe filename' },
      ),
    /** false = a dated run folder instead of an archive. */
    packed: z.boolean().default(true),
    format: z.enum(['7z', 'zip', 'tar.gz']).default('7z'),
  })
  .strict();

const RetentionConfigSchema = z
  .object({
    destDir: OptionalSafePathSchema,
    /** How many of the newest to keep. 0 = unlimited. */
    keepCount: z.number().int().min(0).max(999).default(0),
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

// B4 (audit v0.4.2): CompareConfigSchema, EncryptConfigSchema,
// VersionBackupConfigSchema, EmailConfigSchema removed. The executor
// branches for these step types were pass-through stubs that silently
// did nothing — particularly dangerous for `encrypt`, which promised
// encryption-at-rest but copied files in clear. When real implementations
// ship, re-introduce the schemas along with the executor logic AND a
// real-run integration test that asserts the on-disk state.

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
  // NOTE: BackupConfigSchema gets NO `.default({})`. A backup step without a
  // name template is a configuration error, not something to fill in silently
  // — a user who never named their Sicherung must see a 400, not get a
  // surprise default folder name.
  z
    .object({
      ...CommonStepFields,
      type: z.literal('backup'),
      config: BackupConfigSchema,
    })
    .strict(),
  z
    .object({
      ...CommonStepFields,
      type: z.literal('retention'),
      // `.default({ keepCount: 0 })`, not `.default({})`: Zod 4 types a
      // schema default against the OUTPUT type, and `keepCount` is required
      // there because of its own inner `.default(0)`. Same runtime result,
      // spelled so the compiler agrees.
      config: RetentionConfigSchema.default({ keepCount: 0 }),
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
  // B4 (audit v0.4.2): `compare`, `encrypt`, `version-backup`, `email`
  // removed — see workflow-types.ts for rationale.
]);

/** Inferred TypeScript type for a validated workflow step. */
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

/**
 * Every step type the schema above accepts — DERIVED from the union, never
 * written out by hand.
 *
 * `workflow-routes.ts` reports any step type NOT in this set as
 * `legacyStepTypes`, which the pipeline editor turns into a "these step types
 * were removed" banner. It used to keep its own copy of this list, and that
 * copy went stale the moment the union grew: `backup` and `retention` were
 * reported as removed types on a working Sicherung workflow, telling the user
 * their backup was broken while it ran fine.
 *
 * Same lesson as `SENSITIVE_KEYS` in CLAUDE.md: one source of truth, derived,
 * so a new union member cannot be forgotten in a second place. The union here
 * is the right source because "legacy" means precisely "the schema will no
 * longer accept this".
 */
export const VALID_WORKFLOW_STEP_TYPES: ReadonlySet<string> = new Set(
  WorkflowStepSchema.options.map((member) => member.shape.type.value),
);

/**
 * CORE-10: the step ids of one cycle in a workflow graph, or `null` when the
 * graph is acyclic.
 *
 * A workflow is a DAG by contract — the executor's counting join starts a step
 * only once ALL of its incoming edges have resolved, and an edge from a step
 * that can only run after the step itself never resolves. Before this check a
 * cycle was accepted at save time and then silently never ran: the steps on it
 * were left out of the results, `results.every(r => r.success)` held over the
 * remainder, and a fully cyclic workflow was a green no-op.
 *
 * Exported for the workflow routes, which must refuse such a graph with a 400
 * (the executor also fails it at run time, as the backstop for rows written
 * before this check existed). Edges naming unknown steps are ignored, matching
 * `buildJoinState` in the executor.
 *
 * Iterative DFS with an explicit stack: a 500-step pipeline must not be one
 * crafted body away from a stack overflow in a request handler.
 */
export function findWorkflowCycle(
  steps: ReadonlyArray<{ id: string }>,
  edges: ReadonlyArray<{ from: string; to: string }>,
): string[] | null {
  const ids = new Set(steps.map((s) => s.id));
  const successors = new Map<string, string[]>();
  for (const id of ids) successors.set(id, []);
  for (const edge of edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) continue;
    successors.get(edge.from)?.push(edge.to);
  }

  // 0 = unvisited, 1 = on the current DFS path, 2 = fully explored.
  const state = new Map<string, 0 | 1 | 2>();
  for (const start of ids) {
    if ((state.get(start) ?? 0) !== 0) continue;
    const path: string[] = [];
    const stack: Array<{ id: string; next: number }> = [{ id: start, next: 0 }];
    state.set(start, 1);
    path.push(start);
    while (stack.length > 0) {
      // `noUncheckedIndexedAccess` — the loop condition guarantees both reads.
      const frame = stack[stack.length - 1] as { id: string; next: number };
      const succ = successors.get(frame.id) ?? [];
      if (frame.next >= succ.length) {
        state.set(frame.id, 2);
        stack.pop();
        path.pop();
        continue;
      }
      const to = succ[frame.next] as string;
      frame.next++;
      const s = state.get(to) ?? 0;
      if (s === 1) return path.slice(path.indexOf(to));
      if (s === 0) {
        state.set(to, 1);
        path.push(to);
        stack.push({ id: to, next: 0 });
      }
    }
  }
  return null;
}

interface ShapeStep {
  id: string;
  type: string;
  config: Readonly<Record<string, unknown>>;
}
type ShapeEdge = { from: string; to: string };

/**
 * Step types that write into the destination step DIRECTLY after them
 * (or into their own legacy `destPath` / `destDir`).
 */
const WRITES_INTO_NEXT_DESTINATION: ReadonlySet<string> = new Set(['copy', 'move', 'pack']);

/** Step types whose output paths are files they just wrote. */
const OUTPUT_PRODUCING_STEP_TYPES: ReadonlySet<string> = new Set([
  'copy',
  'move',
  'pack',
  'backup',
  'destination',
]);

function nonEmpty(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Review 2026-11-12 #11: whether a copy / move / pack step has nowhere to
 * write. It writes into its own legacy `destPath` (pack: `destDir`) or into
 * a `destination` step connected DIRECTLY after it. With a filter or a wait
 * in between, the step used to return its inputs unchanged and the run went
 * green — a "Packen" without an archive, a "Verschieben" that moved nothing.
 */
export function stepLacksDestination(
  step: ShapeStep,
  steps: ReadonlyArray<ShapeStep>,
  edges: ReadonlyArray<ShapeEdge>,
): boolean {
  if (!WRITES_INTO_NEXT_DESTINATION.has(step.type)) return false;
  if (nonEmpty(step.config['destPath'])) return false;
  if (step.type === 'pack' && nonEmpty(step.config['destDir'])) return false;
  const byId = new Map(steps.map((s) => [s.id, s]));
  return !edges.some((e) => {
    if (e.from !== step.id) return false;
    const next = byId.get(e.to);
    return next?.type === 'destination' && nonEmpty(next.config['path']);
  });
}

/**
 * Review 2026-11-12 #69: the step upstream of a `delete` / `delete-condition`
 * step whose OUTPUT the delete would receive — the copies, the archive or the
 * Sicherung just written — or `undefined`. "Back up, then clear the folder"
 * deleted the backup in a green run.
 */
export function deleteFedByStepOutput(
  stepId: string,
  steps: ReadonlyArray<ShapeStep>,
  edges: ReadonlyArray<ShapeEdge>,
): string | undefined {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const seen = new Set<string>([stepId]);
  const queue = [stepId];
  for (;;) {
    const current = queue.shift();
    if (current === undefined) return undefined;
    for (const e of edges) {
      if (e.to !== current || seen.has(e.from)) continue;
      seen.add(e.from);
      const up = byId.get(e.from);
      if (up === undefined) continue;
      if (OUTPUT_PRODUCING_STEP_TYPES.has(up.type)) return up.id;
      queue.push(up.id);
    }
  }
}

/**
 * The graph rules of #11 and #69 for a whole workflow, for the save routes
 * (the executor applies the same rules per step at run time, as the backstop
 * for rows saved before them). `null` when the shape is fine.
 */
export function findWorkflowShapeProblem(
  steps: ReadonlyArray<ShapeStep>,
  edges: ReadonlyArray<ShapeEdge>,
): { code: 'STEP_NO_DESTINATION' | 'DELETE_STEP_OUTPUT'; stepId: string } | null {
  for (const step of steps) {
    if (stepLacksDestination(step, steps, edges)) {
      return { code: 'STEP_NO_DESTINATION', stepId: step.id };
    }
    if (
      (step.type === 'delete' || step.type === 'delete-condition') &&
      deleteFedByStepOutput(step.id, steps, edges) !== undefined
    ) {
      return { code: 'DELETE_STEP_OUTPUT', stepId: step.id };
    }
  }
  return null;
}
