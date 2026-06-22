// ---------------------------------------------------------------------------
// SyncVault — Simple Job Builder ⇄ API payload mapping (pure, React-free)
// ---------------------------------------------------------------------------
// Translates the sentence-style SimpleJobForm into the existing REST payloads:
//   • one source folder  → CreateJobPayload      (createJob)
//   • many source folders → CreateWorkflowPayload (createWorkflow)
//   • mode 'zip'          → CreateWorkflowPayload with a `pack` step
// Keeping this logic React-free makes it unit-testable in isolation.
// ---------------------------------------------------------------------------

import type { Job, Location, Trigger, FileFilter, JobOptions } from '@syncvault/core';
import { JobType, TriggerType, ConflictStrategy } from '@syncvault/core';
import type { CreateJobPayload, CreateWorkflowPayload } from '../hooks/useServiceApi.js';

export type SimpleMode = 'copy' | 'mirror' | 'two-way' | 'zip';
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
    retryCount: 3,
    retryDelayMs: 5000,
    versionBackup: false,
    // Deletion semantics are fully implied by the chosen mode: mirror makes the
    // destination an exact image (delete orphans); copy and two-way never delete.
    deleteOrphans: orphanDefaultForMode(f.mode),
  };
}

export type BuildResult =
  | { kind: 'job'; payload: CreateJobPayload }
  | { kind: 'workflow'; payload: CreateWorkflowPayload };

function cleanSourcesOf(f: SimpleJobForm): string[] {
  return f.sources.map((s) => s.trim()).filter(Boolean);
}

/** Build a `source` workflow step for a local path. */
function sourceStep(id: string, path: string): CreateWorkflowPayload['steps'][number] {
  return { id, type: 'source', config: { type: 'local', path }, retryCount: 0, retryDelayMs: 5000 };
}

export function buildJobPayload(f: SimpleJobForm): BuildResult {
  const triggers = buildTriggers(f);
  const filters = buildFilters(f);
  const options = buildOptions(f);
  const name = f.name.trim();
  const sources = cleanSourcesOf(f);
  const destPath = f.destination.trim();

  // ── ZIP backup → workflow: source(s) → pack → destination ──────────────────
  if (f.mode === 'zip') {
    const packId = 'pack-1';
    const destId = 'dest-1';
    const steps: CreateWorkflowPayload['steps'] = [];
    const edges: CreateWorkflowPayload['edges'] = [];
    const srcList = sources.length > 0 ? sources : [''];
    srcList.forEach((path, i) => {
      const id = `source-${i + 1}`;
      steps.push(sourceStep(id, path));
      edges.push({ id: `e-${id}-${packId}`, from: id, to: packId, condition: 'always' });
    });
    steps.push({
      id: packId,
      type: 'pack',
      config: { format: 'zip', outputName: `${name || 'backup'}.zip` },
      retryCount: 3,
      retryDelayMs: 5000,
    });
    steps.push({
      id: destId,
      type: 'destination',
      config: { type: 'local', path: destPath },
      retryCount: 0,
      retryDelayMs: 5000,
    });
    edges.push({ id: `e-${packId}-${destId}`, from: packId, to: destId, condition: 'always' });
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

  // ── Multiple sources → workflow: each source → copy → destination ──────────
  const copyId = 'copy-1';
  const destId = 'dest-1';
  const steps: CreateWorkflowPayload['steps'] = [];
  const edges: CreateWorkflowPayload['edges'] = [];
  sources.forEach((path, i) => {
    const id = `source-${i + 1}`;
    steps.push(sourceStep(id, path));
    edges.push({ id: `e-${id}-${copyId}`, from: id, to: copyId, condition: 'always' });
  });
  steps.push({
    id: copyId,
    type: 'copy',
    config: {
      conflictStrategy: options.conflictStrategy,
      deleteOrphans: options.deleteOrphans,
      filters,
    },
    retryCount: 3,
    retryDelayMs: 5000,
  });
  steps.push({
    id: destId,
    type: 'destination',
    config: { type: 'local', path: destPath },
    retryCount: 0,
    retryDelayMs: 5000,
  });
  edges.push({ id: `e-${copyId}-${destId}`, from: copyId, to: destId, condition: 'always' });
  return {
    kind: 'workflow',
    payload: { name, description: '', steps, edges, triggers, enabled: true },
  };
}

export function validateSimpleForm(f: SimpleJobForm): Partial<Record<keyof SimpleJobForm, string>> {
  const e: Partial<Record<keyof SimpleJobForm, string>> = {};
  if (!f.name.trim()) e.name = 'simpleJob.error.name';
  const sources = cleanSourcesOf(f);
  if (sources.length === 0) e.sources = 'simpleJob.error.sources';
  if (!f.destination.trim()) {
    e.destination = 'simpleJob.error.destination';
  } else if (sources.some((s) => s === f.destination.trim())) {
    e.destination = 'simpleJob.error.sameAsSource';
  }
  if (f.when === 'auto' && !f.events.changed && !f.events.added && !f.events.deleted) {
    e.events = 'simpleJob.error.events';
  }
  if (f.when === 'schedule' && !f.cron.trim()) e.cron = 'simpleJob.error.cron';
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
    id: 'zip',
    icon: '🗜️',
    labelKey: 'simpleJob.tpl.zip',
    descKey: 'simpleJob.tpl.zipDesc',
    apply: { mode: 'zip', when: 'schedule' },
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
