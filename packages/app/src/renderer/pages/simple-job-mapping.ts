// ---------------------------------------------------------------------------
// SyncVault — Simple Job Builder ⇄ API payload mapping (pure, React-free)
// ---------------------------------------------------------------------------
// Translates the sentence-style SimpleJobForm into the existing REST payloads:
//   • one source folder  → CreateJobPayload      (createJob)
//   • many source folders → CreateWorkflowPayload (createWorkflow)
//   • mode 'backup' (Sicherung) → CreateWorkflowPayload with `backup` +
//     `retention` steps, joined by an on-success edge
// Keeping this logic React-free makes it unit-testable in isolation.
// ---------------------------------------------------------------------------

import type {
  Job,
  Location,
  Trigger,
  FileFilter,
  JobOptions,
  Workflow,
  WatchEvents,
} from '@syncvault/core';
import {
  JobType,
  TriggerType,
  ConflictStrategy,
  assertValidNameTemplate,
  expandNameTemplate,
  NEW_JOB_DEFAULTS,
  newJobDeleteOrphans,
  newJobFilters,
  triggersForWatchEvents,
} from '@syncvault/core';
import type { CreateJobPayload, CreateWorkflowPayload } from '../hooks/useServiceApi.js';
import { isRunnableCron } from '../utils/cron-utils.js';
import { DEFAULT_KEEP_COUNT } from '../utils/backup-retention.js';

export type SimpleMode = 'copy' | 'mirror' | 'two-way' | 'backup';
export type SimpleWhen = 'auto' | 'schedule' | 'manual';

/** Which file-system events wake an `auto` job. */
export type TriggerEvents = WatchEvents;

export interface SimpleJobForm {
  name: string;
  /** Local folder paths, >= 1 when valid. */
  sources: string[];
  /** Local destination folder path. */
  destination: string;
  mode: SimpleMode;
  when: SimpleWhen;
  /** Selected file events for `when === 'auto'`. */
  events: TriggerEvents;
  /** Cron expression, only used when `when === 'schedule'`. */
  cron: string;
  include: string[];
  exclude: string[];
  includeHidden: boolean;
  conflict: ConflictStrategy;
  /** Backup mode: pack the sources into one archive (false = dated folder). */
  packed: boolean;
  packFormat: '7z' | 'zip' | 'tar.gz';
  /** Filename pattern with date tokens. */
  nameTemplate: string;
  /** Backups to keep. 0 = unlimited. */
  keepCount: number;
}

export function defaultSimpleForm(): SimpleJobForm {
  return {
    name: '',
    sources: [],
    destination: '',
    mode: 'copy',
    // Field feedback 2026-12 (WP5): the defaults `syncvault job add` uses
    // too — decided once, in core (`models/types.ts`, NEW_JOB_DEFAULTS).
    when: 'auto',
    events: { ...NEW_JOB_DEFAULTS.watchEvents },
    cron: NEW_JOB_DEFAULTS.cron,
    include: [],
    exclude: [],
    // Review 2026-11-12 #50: names starting with a dot (.git, .ssh, .env)
    // are copied by default — see dotFilesDefaultForMode.
    includeHidden: dotFilesDefaultForMode('copy'),
    conflict: NEW_JOB_DEFAULTS.conflictStrategy,
    packed: true,
    packFormat: '7z',
    nameTemplate: '',
    keepCount: DEFAULT_KEEP_COUNT,
  };
}

const MODE_TO_TYPE: Record<'copy' | 'mirror' | 'two-way', JobType> = {
  copy: JobType.Backup,
  mirror: JobType.SyncOne,
  'two-way': JobType.SyncTwo,
};

/**
 * Review 2026-11-12 #50: whether a NEW job of `mode` includes files and
 * folders whose name starts with a dot. Copy includes them (a green run used
 * to leave out .git, .ssh and .env). A mirror skips them: on both sides, so
 * it never deletes destination-only dot-folders such as a NAS's .@__thumb or
 * .snapshot as orphans. Two-way skips them for the same reason the other way
 * round: it copies every destination-only path back into the source, so a
 * NAS's thumbnail trees or a whole .snapshot history would land in the
 * user's local folder on the first run. A Sicherung always includes them
 * (its own branch). Stored jobs keep the value they were saved with; the
 * user can still switch it on per job.
 */
export function dotFilesDefaultForMode(mode: SimpleMode): boolean {
  return mode === 'backup' || newJobFilters(MODE_TO_TYPE[mode]).includeHidden === true;
}

/** Default orphan-deletion behaviour implied by a sync mode (mirror only). */
export function orphanDefaultForMode(mode: SimpleMode): boolean {
  return mode !== 'backup' && newJobDeleteOrphans(MODE_TO_TYPE[mode]);
}

function buildTriggers(f: SimpleJobForm): Trigger[] {
  if (f.when === 'schedule') return [{ type: TriggerType.Schedule, cron: f.cron }];
  if (f.when === 'manual') return [{ type: TriggerType.Manual }];
  // auto: one trigger per selected event (validation prevents none; core then
  // falls back to manual).
  return triggersForWatchEvents(f.events);
}

function buildFilters(f: SimpleJobForm): FileFilter {
  const filters: FileFilter = {};
  if (f.include.length > 0) filters.include = f.include;
  if (f.exclude.length > 0) filters.exclude = f.exclude;
  if (f.includeHidden) filters.includeHidden = true;
  return filters;
}

function buildOptions(f: SimpleJobForm, preserved?: PreservedFields): JobOptions {
  return {
    conflictStrategy: f.conflict,
    // Deletion semantics are fully implied by the chosen mode: mirror makes the
    // destination an exact image (delete orphans); copy and two-way never delete.
    deleteOrphans: orphanDefaultForMode(f.mode),
    ...(preserved?.verifyIntegrity !== undefined
      ? { verifyIntegrity: preserved.verifyIntegrity }
      : {}),
  };
}

/**
 * Stored fields the form has no control for. An edit carries them through
 * unchanged (review 2026-11-12 #3): before, every save wrote `description: ''`
 * and `enabled: true`, so editing a paused job switched it back on, and a job
 * that hashed every file (`verifyIntegrity`) quietly stopped doing so.
 */
export interface PreservedFields {
  description: string;
  enabled: boolean;
  /** Jobs only; a Sicherung has no such option. */
  verifyIntegrity?: boolean;
}

/** A stored job or Sicherung the builder can edit without changing it. */
export interface EditableEntity {
  form: SimpleJobForm;
  preserved: PreservedFields;
}

export type BuildResult =
  { kind: 'job'; payload: CreateJobPayload } | { kind: 'workflow'; payload: CreateWorkflowPayload };

function cleanSourcesOf(f: SimpleJobForm): string[] {
  // De-duplicated: the same folder listed twice produces two `source` steps
  // that scan it twice and hand the backup every file twice.
  return [...new Set(f.sources.map((s) => s.trim()).filter(Boolean))];
}

// ── Folder comparison for the self-backup guards ────────────────────────────
//
// The guards below decide whether a destination sits inside a source. Getting
// that wrong is not cosmetic: a `false` where `true` belonged means every run
// archives the previous run's artifact, and the backup folder grows
// exponentially until the disk is full.
//
// The previous implementation compared with `dest.startsWith(s + '\\')` and
// exact `===`, which missed two ordinary spellings on the PRIMARY TARGET
// PLATFORM: a source with a trailing separator (`C:\\Data\\` builds
// `C:\\Data\\\\`, which nothing starts with) and a case difference
// (`C:\\Data` vs `c:\\data\\Backups`).

/** True for a path that looks like Windows — a drive letter or a backslash. */
function looksLikeWindowsPath(p: string): boolean {
  return p.includes('\\') || /^[a-z]:/i.test(p);
}

/**
 * Separator- and trailing-slash-normalised folder path.
 *
 * Case is folded only for Windows-shaped paths. SyncVault also ships an
 * AppImage and a .deb, where `/data` and `/DATA` are genuinely different
 * folders — folding case there would REJECT a legal configuration, and a
 * guard that blocks valid input is its own kind of defect.
 */
function normalizeFolder(p: string, foldCase: boolean): string {
  const unified = p.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return foldCase ? unified.toLowerCase() : unified;
}

function comparableFolders(a: string, b: string): [string, string] {
  const foldCase = looksLikeWindowsPath(a) || looksLikeWindowsPath(b);
  return [normalizeFolder(a, foldCase), normalizeFolder(b, foldCase)];
}

/** True when `a` and `b` name the same folder. */
export function isSameFolder(a: string, b: string): boolean {
  const [x, y] = comparableFolders(a, b);
  return x !== '' && x === y;
}

/** True when `child` lies strictly below `parent`. */
export function isInsideFolder(child: string, parent: string): boolean {
  const [c, p] = comparableFolders(child, parent);
  return p !== '' && c !== p && c.startsWith(p + '/');
}

/**
 * Build a `source` workflow step for a local path.
 *
 * NO `type: 'local'` in the config. `SourceConfigSchema` in
 * `core/src/models/workflow-schemas.ts` is `.strict()` and accepts only
 * `path` / `localPath`, so an extra key is not stripped — the whole POST
 * comes back 400 `Unrecognized key: "type"`. This step builder feeds every
 * workflow the simple builder can produce (a multi-source copy AND every
 * Sicherung), so the stray key meant none of them could be saved at all.
 * The decompiler reads `config.type` with a `'local'` fallback
 * (`pipeline/compiler.ts` → `mapStepTypeToNodeType`), so omitting it
 * round-trips unchanged. Guarded by the schema round-trip test in
 * `simple-job-mapping.spec.ts`.
 */
function sourceStep(id: string, path: string): CreateWorkflowPayload['steps'][number] {
  return { id, type: 'source', config: { path }, retryCount: 0, retryDelayMs: 5000 };
}

const EXTENSION: Record<SimpleJobForm['packFormat'], string> = {
  '7z': '.7z',
  zip: '.zip',
  'tar.gz': '.tar.gz',
};

/**
 * The three formats the builder itself can produce. Checked with `.has()`,
 * not a `switch`/literal comparison, because a value read back through
 * `workflowToSimpleForm`'s legacy branch can hold a string outside the
 * `SimpleJobForm['packFormat']` union at runtime (e.g. the old `pack` step's
 * `'tar.bz2'`) even though the type checker believes it can't.
 */
const PACK_FORMATS = new Set<SimpleJobForm['packFormat']>(['7z', 'zip', 'tar.gz']);

/** The path the next run would write. Drives the live preview line. */
export function previewBackupPath(f: SimpleJobForm, at: Date): string {
  const template = f.nameTemplate.trim() || f.name.trim() || 'backup';
  const expanded = expandNameTemplate(template, at);
  const ext = f.packed ? EXTENSION[f.packFormat] : '';
  const dest = f.destination.trim().replace(/[\\/]+$/, '');
  const sep = dest.includes('\\') ? '\\' : '/';
  return `${dest}${sep}${expanded}${ext}`;
}

/**
 * How far back `keepCount` Sicherungen reach, for a schedule that runs once
 * a day or once a week (review 2026-11-12 (2) #159): "3 behalten" of a
 * nightly run is three days of history, not more. Null for any other
 * schedule, and for 0 (everything is kept).
 */
export function keepSpanHint(
  cron: string,
  keepCount: number,
): { key: 'simpleJob.previewKeepDays' | 'simpleJob.previewKeepWeeks'; count: number } | null {
  if (!Number.isInteger(keepCount) || keepCount < 1) return null;
  const c = cron.trim();
  if (/^\d{1,2}\s+\d{1,2}\s+\*\s+\*\s+\*$/.test(c)) {
    return { key: 'simpleJob.previewKeepDays', count: keepCount };
  }
  if (/^\d{1,2}\s+\d{1,2}\s+\*\s+\*\s+[0-6]$/.test(c)) {
    return { key: 'simpleJob.previewKeepWeeks', count: keepCount };
  }
  return null;
}

/**
 * Form → REST payload. `preserved` comes from the entity being edited; a new
 * job has none and gets the defaults (empty description, enabled).
 */
export function buildJobPayload(f: SimpleJobForm, preserved?: PreservedFields): BuildResult {
  const triggers = buildTriggers(f);
  const filters = buildFilters(f);
  const options = buildOptions(f, preserved);
  const description = preserved?.description ?? '';
  const enabled = preserved?.enabled ?? true;
  const name = f.name.trim();
  const sources = cleanSourcesOf(f);
  const destPath = f.destination.trim();

  // ── Sicherung → workflow: source(s) → backup → retention ──────────────────
  if (f.mode === 'backup') {
    const backupId = 'backup-1';
    const retentionId = 'retention-1';
    const steps: CreateWorkflowPayload['steps'] = [];
    const edges: CreateWorkflowPayload['edges'] = [];
    const srcList = sources.length > 0 ? sources : [''];

    // The include / exclude fields in "Erweiterte Optionen" used to be computed
    // and then thrown away in this branch: no `filter` step was emitted, so a
    // user who excluded `node_modules, *.iso` got all of it backed up and was
    // told nothing. The step goes BETWEEN the sources and the backup, which is
    // the only place it can act — `backup` consumes the file list whole.
    const filterId = 'filter-1';
    const hasPatterns = f.include.length > 0 || f.exclude.length > 0;
    const backupInput = hasPatterns ? filterId : backupId;

    srcList.forEach((p, i) => {
      const id = `source-${i + 1}`;
      steps.push(sourceStep(id, p));
      edges.push({
        id: `e-${id}-${backupInput}`,
        from: id,
        to: backupInput,
        condition: 'always',
      });
    });

    if (hasPatterns) {
      steps.push({
        id: filterId,
        type: 'filter',
        config: {
          ...(f.include.length > 0 ? { include: f.include.join(',') } : {}),
          ...(f.exclude.length > 0 ? { exclude: f.exclude.join(',') } : {}),
          // ALWAYS true for a Sicherung, and not read from the form.
          //
          // The filter step drops dot-files when `includeHidden` is false, so
          // passing the form's default (false) through would mean that typing
          // one exclude pattern silently removed every hidden file from the
          // backup — `.env`, `.ssh`, `.gitignore`. That is the same class of
          // silent loss this whole fix is about, in the opposite direction. A
          // backup contains everything the user did not explicitly exclude, so
          // the builder hides the "include hidden files" checkbox in Sicherung
          // mode rather than offering a switch that must not be turned off.
          includeHidden: true,
        },
        retryCount: 0,
        retryDelayMs: 5000,
      });
      edges.push({
        id: `e-${filterId}-${backupId}`,
        from: filterId,
        to: backupId,
        condition: 'always',
      });
    }

    steps.push({
      id: backupId,
      type: 'backup',
      config: {
        destDir: destPath,
        nameTemplate: f.nameTemplate.trim() || name || 'backup',
        packed: f.packed,
        format: f.packFormat,
      },
      retryCount: 3,
      retryDelayMs: 5000,
    });

    steps.push({
      id: retentionId,
      type: 'retention',
      config: { destDir: destPath, keepCount: f.keepCount },
      retryCount: 0,
      retryDelayMs: 5000,
    });

    // on-success, NOT always: a failed pack must never trigger a prune.
    edges.push({
      id: `e-${backupId}-${retentionId}`,
      from: backupId,
      to: retentionId,
      condition: 'on-success',
    });

    return {
      kind: 'workflow',
      payload: { name, description, steps, edges, triggers, enabled },
    };
  }

  // ── Single source → simple Job ─────────────────────────────────────────────
  if (sources.length <= 1) {
    const source: Location = { type: 'local', path: sources[0] ?? '' };
    const destination: Location = { type: 'local', path: destPath };
    const payload: CreateJobPayload = {
      name,
      description,
      type: MODE_TO_TYPE[f.mode],
      source,
      destination,
      triggers,
      filters,
      options,
      enabled,
    };
    return { kind: 'job', payload };
  }

  // ── Multiple sources with a sync mode: refused (CORE-7) ───────────────────
  // This branch used to compile to source(s) → copy → destination with a
  // `copy` config carrying conflictStrategy/deleteOrphans/filters and a
  // `destination` config carrying `type`. Both schemas are `.strict()`, so
  // every such workflow was rejected with a 400 on save — and the workflow
  // `copy` step reads none of those options anyway, so even a "valid"
  // spelling would have silently dropped the user's mirror/conflict/filter
  // choices. Several folders are a Sicherung feature; `validateSimpleForm`
  // reports this to the user before a save can get here.
  throw new Error('Multiple source folders are only supported for a Sicherung (mode "backup")');
}

/** Validation key for "several folders, but not a Sicherung" (CORE-7). */
export const MULTI_SOURCE_BACKUP_ONLY = 'simpleJob.error.multiSourceBackupOnly';

/** True when the form has several (non-blank) source folders but a sync mode. */
export function hasMultiSourceSync(f: SimpleJobForm): boolean {
  return f.mode !== 'backup' && cleanSourcesOf(f).length > 1;
}

// Characters Windows forbids in a file name, plus C0 control characters —
// the same set `assertValidNameTemplate` refuses.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_NAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g;

/**
 * Review 2026-11-12 #84: the job name as the literal start of a Sicherung's
 * name pattern. Characters a file name cannot hold become `_` (runs of them
 * one `_`); leading/trailing blanks and underscores and trailing dots go.
 * `''` when nothing is left. Only for the auto-fill — a pattern the user types
 * is still refused, never repaired.
 */
export function templateBaseFromName(name: string): string {
  return name
    .trim()
    .replace(FORBIDDEN_NAME_CHARS, '_')
    .replace(/_+/g, '_')
    .replace(/^[\s_]+/, '')
    .replace(/[\s_.]+$/, '');
}

/** The pattern a new Sicherung starts with for `name`; `''` for no name. */
export function defaultNameTemplate(name: string): string {
  if (name.trim() === '') return '';
  const base = templateBaseFromName(name);
  const template = `${base || 'backup'}_%YYYY%MM%DD`;
  try {
    assertValidNameTemplate(template);
    return template;
  } catch {
    // A name the cleanup cannot rescue (a device name such as `CON.x`).
    return 'backup_%YYYY%MM%DD';
  }
}

/**
 * Review C1/D1: true when a source is a UNC path (`\\server\share`, `//…`).
 * No watcher is ever put on a share (the scheduler refuses it, the service
 * refuses to save it), so "Automatisch" is not offered for such a source.
 * Lexical only — the service also refuses a local link onto a share.
 */
export function hasNetworkShareSource(f: Pick<SimpleJobForm, 'sources'>): boolean {
  return f.sources.some((s) => {
    const p = s.trim();
    return p.startsWith('\\\\') || p.startsWith('//');
  });
}

export function validateSimpleForm(f: SimpleJobForm): Partial<Record<keyof SimpleJobForm, string>> {
  const e: Partial<Record<keyof SimpleJobForm, string>> = {};
  if (!f.name.trim()) e.name = 'simpleJob.error.name';
  const sources = cleanSourcesOf(f);
  if (sources.length === 0) e.sources = 'simpleJob.error.sources';
  else if (sources.length > 1 && f.mode !== 'backup') {
    // CORE-7: see the refusal at the end of `buildJobPayload`.
    e.sources = MULTI_SOURCE_BACKUP_ONLY;
  }
  if (!f.destination.trim()) {
    e.destination = 'simpleJob.error.destination';
  } else if (sources.some((s) => isSameFolder(s, f.destination.trim()))) {
    e.destination = 'simpleJob.error.sameAsSource';
  }
  if (f.when === 'auto' && hasNetworkShareSource(f)) {
    e.events = 'simpleJob.error.watchOnNetworkShare';
  } else if (f.when === 'auto' && !f.events.changed && !f.events.added && !f.events.deleted) {
    e.events = 'simpleJob.error.events';
  }
  if (f.when === 'schedule') {
    if (!f.cron.trim()) e.cron = 'simpleJob.error.cron';
    // Review 2026-11-12 #50: a schedule that cannot be armed was saved, shown
    // on the card and never fired.
    else if (!isRunnableCron(f.cron)) e.cron = 'simpleJob.error.cronInvalid';
  }

  if (f.mode === 'backup') {
    const template = f.nameTemplate.trim();
    if (!template) {
      e.nameTemplate = 'simpleJob.error.nameTemplate';
    } else {
      try {
        assertValidNameTemplate(template);
      } catch {
        e.nameTemplate = 'simpleJob.error.nameTemplateInvalid';
      }
    }
    if (!Number.isInteger(f.keepCount) || f.keepCount < 0 || f.keepCount > 999) {
      e.keepCount = 'simpleJob.error.keepCount';
    }
    // Only matters when packed: an unpacked backup never reads packFormat,
    // so a stale value sitting in the field must not block saving it.
    if (f.packed && !PACK_FORMATS.has(f.packFormat)) {
      e.packFormat = 'simpleJob.error.packFormat';
    }
    const dest = f.destination.trim();
    if (dest && sources.some((s) => isInsideFolder(dest, s))) {
      // Otherwise run 2 backs up run 1's backup, and so on — exponential
      // growth to ENOSPC. See `isInsideFolder` for why the naive
      // `startsWith(s + sep)` this replaced missed the common spellings.
      e.destination = 'simpleJob.error.destInsideSource';
    }
  } else if (e.destination === undefined) {
    // Review 2026-11-12 #119: the service refuses a sync job whose folders
    // nest (`nested-sync-roots`). Said here, at the field, before the mirror
    // question — a structural pre-check only: the service, which follows
    // links, stays the authority.
    const dest = f.destination.trim();
    if (sources.some((s) => isInsideFolder(dest, s))) {
      e.destination = 'simpleJob.error.syncDestInsideSource';
    } else if (sources.some((s) => isInsideFolder(s, dest))) {
      e.destination = 'simpleJob.error.sourceInsideDest';
    }
  }

  return e;
}

export function jobToSimpleForm(job: Job): SimpleJobForm | null {
  if (job.source.type !== 'local' || job.destination.type !== 'local') return null;

  const hasEvent = (tt: TriggerType): boolean => job.triggers.some((t) => t.type === tt);
  const isAuto =
    hasEvent(TriggerType.FileWatcher) ||
    hasEvent(TriggerType.FileAdded) ||
    hasEvent(TriggerType.FileDeleted);
  const when: SimpleWhen = isAuto ? 'auto' : hasEvent(TriggerType.Schedule) ? 'schedule' : 'manual';

  const schedule = job.triggers.find((t) => t.type === TriggerType.Schedule);
  // Review 2026-11-12 #2: a one-way sync job that never deletes (older
  // wizards, the REST API and the AI creator write it) is a COPY — the engine
  // treats `sync-one` + `deleteOrphans: false` exactly like `backup`. Reading
  // it as a mirror meant a rename + Save turned on orphan deletion.
  const mode: SimpleMode =
    job.type === JobType.SyncTwo
      ? 'two-way'
      : job.type === JobType.SyncOne && job.options.deleteOrphans
        ? 'mirror'
        : 'copy';

  return {
    ...defaultSimpleForm(),
    name: job.name,
    sources: [job.source.path],
    destination: job.destination.path,
    mode,
    when,
    events: {
      changed: hasEvent(TriggerType.FileWatcher),
      added: hasEvent(TriggerType.FileAdded),
      deleted: hasEvent(TriggerType.FileDeleted),
    },
    cron: schedule && schedule.type === TriggerType.Schedule ? schedule.cron : '0 2 * * *',
    include: job.filters.include ?? [],
    exclude: job.filters.exclude ?? [],
    includeHidden: job.filters.includeHidden ?? false,
    conflict: job.options.conflictStrategy,
  };
}

/**
 * Read a stored job back for EDITING. Returns `null` — the hand-off to the
 * advanced editor — unless a save without any change would give the job back
 * as it runs today (review 2026-11-12 #3): a second trigger kind, a start-up
 * or shutdown trigger, a debounce or a size limit has no control in this
 * form, and rewriting the job from the form alone silently dropped them.
 */
export function jobToEditableForm(job: Job): EditableEntity | null {
  const form = jobToSimpleForm(job);
  if (!form) return null;
  const preserved: PreservedFields = {
    description: job.description ?? '',
    enabled: job.enabled,
    ...(job.options.verifyIntegrity !== undefined
      ? { verifyIntegrity: job.options.verifyIntegrity }
      : {}),
  };
  const rebuilt = rebuild(form, preserved);
  if (rebuilt?.kind !== 'job') return null;
  if (!sameTriggers(job.triggers, rebuilt.payload.triggers)) return null;
  if (
    stableJson(jobFilterShape(job.filters)) !== stableJson(jobFilterShape(rebuilt.payload.filters))
  )
    return null;
  return { form, preserved };
}

/**
 * Read a stored Sicherung back for EDITING. Same contract as
 * `jobToEditableForm` (review 2026-11-12 #30): the builder regenerates the
 * whole graph on save, so a workflow is editable here only when that graph
 * equals the stored one step for step — config, retries, edges and
 * triggers. Step and edge ids may differ (the pipeline editor names them
 * differently); nothing else may. A legacy `pack` Sicherung is never
 * editable here: saving it would turn one archive replaced on every run into
 * a new archive per run.
 */
export function workflowToEditableForm(w: Workflow): EditableEntity | null {
  const form = workflowToSimpleForm(w);
  if (!form) return null;
  const preserved: PreservedFields = { description: w.description ?? '', enabled: w.enabled };
  const rebuilt = rebuild(form, preserved);
  if (rebuilt?.kind !== 'workflow') return null;
  if (!sameTriggers(w.triggers, rebuilt.payload.triggers)) return null;
  if (
    graphSignature(w.steps, w.edges) !==
    graphSignature(rebuilt.payload.steps, rebuilt.payload.edges)
  )
    return null;
  return { form, preserved };
}

function rebuild(form: SimpleJobForm, preserved: PreservedFields): BuildResult | null {
  try {
    return buildJobPayload(form, preserved);
  } catch {
    // e.g. several sources with a sync mode: not something this form saves.
    return null;
  }
}

/** Key-order independent JSON, so `{a, b}` and `{b, a}` compare equal. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const entries = Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${stableJson(x)}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/** A job without any trigger runs only by hand, like `[Manual]`. */
function sameTriggers(stored: readonly Trigger[], rebuilt: readonly Trigger[]): boolean {
  const canon = (list: readonly Trigger[]): string =>
    stableJson(
      (list.length === 0 ? [{ type: TriggerType.Manual }] : list).map((t) => stableJson(t)).sort(),
    );
  return canon(stored) === canon(rebuilt);
}

/** A job filter as it acts: empty lists and `includeHidden: false` are no filter. */
function jobFilterShape(f: FileFilter): Record<string, unknown> {
  return {
    ...f,
    include: f.include && f.include.length > 0 ? f.include : undefined,
    exclude: f.exclude && f.exclude.length > 0 ? f.exclude : undefined,
    includeHidden: f.includeHidden === true ? true : undefined,
  };
}

interface GraphStep {
  id: string;
  type: string;
  config: Record<string, unknown>;
  retryCount: number;
  retryDelayMs: number;
}
interface GraphEdge {
  from: string;
  to: string;
  condition: string;
  trigger?: unknown;
}

/** A filter step's pattern lists as the filter reads them (`a, b` = `a,b`). */
function stepConfigShape(step: GraphStep): Record<string, unknown> {
  if (step.type !== 'filter') return step.config;
  const csv = (v: unknown): string | undefined => {
    const list = csvConfigToList(v);
    return list.length > 0 ? list.join(',') : undefined;
  };
  return {
    ...step.config,
    include: csv(step.config['include']),
    exclude: csv(step.config['exclude']),
  };
}

/** The graph without its ids: steps by content, edges by the steps they join. */
function graphSignature(steps: readonly GraphStep[], edges: readonly GraphEdge[]): string {
  const name = new Map(
    steps.map((s) => [
      s.id,
      s.type === 'source' ? `source:${cfgString(s.config['path'])}` : s.type,
    ]),
  );
  const stepSigs = steps
    .map((s) =>
      stableJson({
        type: s.type,
        config: stepConfigShape(s),
        retryCount: s.retryCount,
        retryDelayMs: s.retryDelayMs,
      }),
    )
    .sort();
  const edgeSigs = edges
    .map((e) =>
      stableJson({
        from: name.get(e.from) ?? `?${e.from}`,
        to: name.get(e.to) ?? `?${e.to}`,
        condition: e.condition,
        trigger: e.trigger,
      }),
    )
    .sort();
  return stableJson({ steps: stepSigs, edges: edgeSigs });
}

/**
 * Read a stored workflow back into the builder form.
 *
 * Handles two shapes: the current `backup` + `retention` pair, and the legacy
 * `pack` + `destination` pair written by the pre-v0.9 "Zip-Backup" mode. The
 * legacy shape maps to an unlimited-retention backup whose name template is
 * the old static output name. That reading serves the job card only: saving
 * it would change what the Sicherung does, so `workflowToEditableForm`
 * refuses it and the builder hands it to the advanced editor.
 */
/**
 * A Sicherung the simple builder can show (review 2026-11-12 #99): its badge
 * says "Sicherung"; only a pipeline it cannot show is a "Workflow". A read
 * that fails is a pipeline.
 */
export function isSimpleBackup(workflow: Workflow): boolean {
  try {
    return workflowToSimpleForm(workflow)?.mode === 'backup';
  } catch {
    return false;
  }
}

export function workflowToSimpleForm(w: Workflow): SimpleJobForm | null {
  const sources = w.steps
    .filter((s) => s.type === 'source')
    .map((s) => cfgString(s.config['path']))
    .filter(Boolean);
  if (sources.length === 0) return null;

  const backup = w.steps.find((s) => s.type === 'backup');
  const retention = w.steps.find((s) => s.type === 'retention');
  const filter = w.steps.find((s) => s.type === 'filter');
  const pack = w.steps.find((s) => s.type === 'pack');
  const destination = w.steps.find((s) => s.type === 'destination');

  const schedule = w.triggers.find((t) => t.type === TriggerType.Schedule);
  // The three file-event triggers have to be reconstructed, exactly as
  // `jobToSimpleForm` does. Without this, `when` collapsed to
  // `schedule ? 'schedule' : 'manual'` — so opening an automatic Sicherung and
  // pressing Save rewrote it as a MANUAL job. The card still showed it as
  // enabled and the backup simply stopped happening.
  const hasEvent = (tt: TriggerType): boolean => w.triggers.some((t) => t.type === tt);
  const isAuto =
    hasEvent(TriggerType.FileWatcher) ||
    hasEvent(TriggerType.FileAdded) ||
    hasEvent(TriggerType.FileDeleted);
  const base: SimpleJobForm = {
    ...defaultSimpleForm(),
    name: w.name,
    sources,
    // Without this the patterns would round-trip to empty and a re-save would
    // silently drop the filter step the user configured.
    include: csvConfigToList(filter?.config['include']),
    exclude: csvConfigToList(filter?.config['exclude']),
    mode: 'backup',
    when: isAuto ? 'auto' : schedule ? 'schedule' : 'manual',
    // Only overridden for an `auto` workflow. A scheduled or manual one has no
    // events to preserve, and blanking all three would leave the form in a
    // state that fails its own validation the moment the user picks
    // "automatisch" — `defaultSimpleForm()`'s safe defaults stay instead.
    ...(isAuto
      ? {
          events: {
            changed: hasEvent(TriggerType.FileWatcher),
            added: hasEvent(TriggerType.FileAdded),
            deleted: hasEvent(TriggerType.FileDeleted),
          },
        }
      : {}),
    cron: schedule && schedule.type === TriggerType.Schedule ? schedule.cron : '0 3 * * *',
  };

  if (backup) {
    return {
      ...base,
      destination: cfgString(backup.config['destDir']),
      packed: backup.config['packed'] !== false,
      // Server-side BackupConfigSchema already constrains `format` to this
      // union at save time, so a stored `backup` step can only ever carry
      // one of these three values.
      packFormat: (cfgString(backup.config['format']) || '7z') as SimpleJobForm['packFormat'],
      nameTemplate: cfgString(backup.config['nameTemplate']),
      keepCount:
        typeof retention?.config['keepCount'] === 'number' ? retention.config['keepCount'] : 0,
    };
  }

  if (pack) {
    const outputName = cfgString(pack.config['outputName']) || w.name;
    return {
      ...base,
      destination: destination ? cfgString(destination.config['path']) : '',
      packed: true,
      // Legacy `pack` steps also allow 'tar.bz2' (PackConfigSchema), which
      // this form's narrower packFormat union doesn't carry — falls back to
      // the field being present-but-unrecognised. Re-saving such a job goes
      // through BackupConfigSchema, which loudly 400s an unsupported format
      // rather than silently writing one; see the Task 8 report for why this
      // edge case is left as-is (extremely rare, non-silent failure mode).
      packFormat: (cfgString(pack.config['format']) || 'zip') as SimpleJobForm['packFormat'],
      // The old name was static; as a template it is a pure literal.
      nameTemplate: outputName.replace(/\.(zip|7z|tar\.gz)$/i, ''),
      keepCount: 0,
    };
  }

  return null;
}

function cfgString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Split a `filter` step's comma-separated pattern config back into a list. */
function csvConfigToList(v: unknown): string[] {
  return cfgString(v)
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
}

// ── Templates shown on the "Neuer Job" picker ───────────────────────────────

export interface SimpleTemplate {
  id: string;
  icon: string;
  labelKey: string;
  descKey: string;
  /** Partial form merged onto `defaultSimpleForm()`. */
  apply: Partial<SimpleJobForm>;
}

/**
 * When a Sicherung runs unless the user says otherwise: daily at 03:00. The
 * Sicherung template uses it, and so does the builder when a new job is
 * switched to "sichern" with WANN untouched (review 2026-11-12 #32).
 */
export const DEFAULT_BACKUP_CRON = '0 3 * * *';

const ALL_EVENTS: TriggerEvents = { changed: true, added: true, deleted: true };
const CHANGE_EVENTS: TriggerEvents = { changed: true, added: true, deleted: false };

export const SIMPLE_TEMPLATES: SimpleTemplate[] = [
  {
    id: 'copy-change',
    icon: '⚡',
    labelKey: 'simpleJob.tpl.copyChange',
    descKey: 'simpleJob.tpl.copyChangeDesc',
    apply: { mode: 'copy', when: 'auto', events: { ...CHANGE_EVENTS } },
  },
  {
    id: 'copy-schedule',
    icon: '⏰',
    labelKey: 'simpleJob.tpl.copySchedule',
    descKey: 'simpleJob.tpl.copyScheduleDesc',
    apply: { mode: 'copy', when: 'schedule' },
  },
  {
    id: 'two-way',
    icon: '🔄',
    labelKey: 'simpleJob.tpl.twoWay',
    descKey: 'simpleJob.tpl.twoWayDesc',
    apply: {
      mode: 'two-way',
      when: 'auto',
      // #33: two-way does not pass a deletion on — no deletion trigger of its
      // own ("jede Änderung" still wakes it, and the builder says what then
      // happens).
      events: { ...CHANGE_EVENTS },
      includeHidden: dotFilesDefaultForMode('two-way'),
    },
  },
  {
    id: 'mirror',
    icon: '🪞',
    labelKey: 'simpleJob.tpl.mirror',
    descKey: 'simpleJob.tpl.mirrorDesc',
    apply: {
      mode: 'mirror',
      when: 'auto',
      events: { ...ALL_EVENTS },
      includeHidden: dotFilesDefaultForMode('mirror'),
    },
  },
  {
    id: 'backup',
    icon: '🛡️',
    labelKey: 'simpleJob.tpl.backup',
    descKey: 'simpleJob.tpl.backupDesc',
    apply: { mode: 'backup', when: 'schedule', cron: DEFAULT_BACKUP_CRON },
  },
  {
    id: 'custom',
    icon: '✏️',
    labelKey: 'simpleJob.tpl.custom',
    descKey: 'simpleJob.tpl.customDesc',
    apply: {},
  },
];

/** Build a fresh form pre-filled from a template id (falls back to defaults). */
export function applyTemplate(id: string): SimpleJobForm {
  const tpl = SIMPLE_TEMPLATES.find((t) => t.id === id);
  return { ...defaultSimpleForm(), ...(tpl?.apply ?? {}) };
}
