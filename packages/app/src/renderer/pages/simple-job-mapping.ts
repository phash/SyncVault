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

import type { Job, Location, Trigger, FileFilter, JobOptions, Workflow } from '@syncvault/core';
import {
  JobType,
  TriggerType,
  ConflictStrategy,
  assertValidNameTemplate,
  expandNameTemplate,
} from '@syncvault/core';
import type { CreateJobPayload, CreateWorkflowPayload } from '../hooks/useServiceApi.js';
import { isRunnableCron } from '../utils/cron-utils.js';

export type SimpleMode = 'copy' | 'mirror' | 'two-way' | 'backup';
export type SimpleWhen = 'auto' | 'schedule' | 'manual';

/** Which file-system events wake an `auto` job. */
export interface TriggerEvents {
  changed: boolean;
  added: boolean;
  deleted: boolean;
}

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
    when: 'auto',
    events: { changed: true, added: true, deleted: false },
    cron: '0 2 * * *',
    include: [],
    exclude: [],
    includeHidden: false,
    conflict: ConflictStrategy.NewerWins,
    packed: true,
    packFormat: '7z',
    nameTemplate: '',
    keepCount: 3,
  };
}

const MODE_TO_TYPE: Record<'copy' | 'mirror' | 'two-way', JobType> = {
  copy: JobType.Backup,
  mirror: JobType.SyncOne,
  'two-way': JobType.SyncTwo,
};

/** Default orphan-deletion behaviour implied by a sync mode. */
export function orphanDefaultForMode(mode: SimpleMode): boolean {
  return mode === 'mirror';
}

function buildTriggers(f: SimpleJobForm): Trigger[] {
  if (f.when === 'schedule') return [{ type: TriggerType.Schedule, cron: f.cron }];
  if (f.when === 'manual') return [{ type: TriggerType.Manual }];
  // auto: one trigger per selected event, in changed → added → deleted order.
  const triggers: Trigger[] = [];
  if (f.events.changed) triggers.push({ type: TriggerType.FileWatcher });
  if (f.events.added) triggers.push({ type: TriggerType.FileAdded });
  if (f.events.deleted) triggers.push({ type: TriggerType.FileDeleted });
  // Defensive fallback — validation prevents reaching here with no events.
  return triggers.length > 0 ? triggers : [{ type: TriggerType.Manual }];
}

function buildFilters(f: SimpleJobForm): FileFilter {
  const filters: FileFilter = {};
  if (f.include.length > 0) filters.include = f.include;
  if (f.exclude.length > 0) filters.exclude = f.exclude;
  if (f.includeHidden) filters.includeHidden = true;
  return filters;
}

function buildOptions(f: SimpleJobForm): JobOptions {
  return {
    conflictStrategy: f.conflict,
    // Deletion semantics are fully implied by the chosen mode: mirror makes the
    // destination an exact image (delete orphans); copy and two-way never delete.
    deleteOrphans: orphanDefaultForMode(f.mode),
  };
}

export type BuildResult =
  | { kind: 'job'; payload: CreateJobPayload }
  | { kind: 'workflow'; payload: CreateWorkflowPayload };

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

export function buildJobPayload(f: SimpleJobForm): BuildResult {
  const triggers = buildTriggers(f);
  const filters = buildFilters(f);
  const options = buildOptions(f);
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
      payload: { name, description: '', steps, edges, triggers, enabled: true },
    };
  }

  // ── Single source → simple Job ─────────────────────────────────────────────
  if (sources.length <= 1) {
    const source: Location = { type: 'local', path: sources[0] ?? '' };
    const destination: Location = { type: 'local', path: destPath };
    const payload: CreateJobPayload = {
      name,
      description: '',
      type: MODE_TO_TYPE[f.mode],
      source,
      destination,
      triggers,
      filters,
      options,
      enabled: true,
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
  if (f.when === 'auto' && !f.events.changed && !f.events.added && !f.events.deleted) {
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
  const mode: SimpleMode =
    job.type === JobType.SyncTwo ? 'two-way' : job.type === JobType.SyncOne ? 'mirror' : 'copy';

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
 * Read a stored workflow back into the builder form.
 *
 * Handles two shapes: the current `backup` + `retention` pair, and the legacy
 * `pack` + `destination` pair written by the pre-v0.9 "Zip-Backup" mode. The
 * legacy shape maps to an unlimited-retention backup whose name template is
 * the old static output name — it keeps running exactly as before.
 */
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
    apply: { mode: 'two-way', when: 'auto', events: { ...ALL_EVENTS } },
  },
  {
    id: 'mirror',
    icon: '🪞',
    labelKey: 'simpleJob.tpl.mirror',
    descKey: 'simpleJob.tpl.mirrorDesc',
    apply: { mode: 'mirror', when: 'auto', events: { ...ALL_EVENTS } },
  },
  {
    id: 'backup',
    icon: '🛡️',
    labelKey: 'simpleJob.tpl.backup',
    descKey: 'simpleJob.tpl.backupDesc',
    apply: { mode: 'backup', when: 'schedule', cron: '0 3 * * *' },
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
