// ---------------------------------------------------------------------------
// SyncVault — plain-language job summary for the Jobs page cards
// ---------------------------------------------------------------------------
// Answers "what does this job do, and when?" in up to three short lines:
//
//   what     Spiegeln von E:\backup nach D:\backup
//   when     Täglich um 03:00, beim Systemstart
//   details  7-Zip (.7z), die letzten 7 behalten        (Sicherung only)
//
// Pure and React-free. It deliberately reuses the simple builder's own
// read-back (`jobToSimpleForm` / `workflowToSimpleForm`) and the schedule
// picker's cron wording (`parseCron` / `describeSchedule`), so the card can
// never describe a job differently from the form that edits it.
//
// Never shows cron syntax: a schedule the picker cannot express reads
// "Nach Zeitplan" (product intent: no jargon on the card).
// ---------------------------------------------------------------------------

import type { TFunction } from 'i18next';
import type { Job, Trigger, Workflow } from '@syncvault/core';
import { JobType, TriggerType } from '@syncvault/core';
import {
  jobToSimpleForm,
  workflowToSimpleForm,
  type SimpleJobForm,
  type SimpleMode,
} from '../pages/simple-job-mapping.js';
import { describeSchedule, parseCron } from './cron-utils.js';
import { getScheduleCron } from './trigger-utils.js';

export interface JobSummary {
  /** "Spiegeln von … nach …" — absent when the job is not a simple local one. */
  what?: string;
  /** When the job runs. Always present ("Nur manuell" at the least). */
  when: string;
  /** Archive format + retention — Sicherung only. */
  details?: string;
}

/** One full-sentence key per mode, so every language keeps its own grammar. */
const WHAT_KEY: Record<SimpleMode, string> = {
  copy: 'jobs.summary.copy',
  mirror: 'jobs.summary.mirror',
  'two-way': 'jobs.summary.twoWay',
  backup: 'jobs.summary.backup',
};

/**
 * Existing builder labels per archive format. A `Map`, not a `Record`: a
 * legacy `pack` workflow can carry a format outside the builder's union at
 * runtime (e.g. `tar.bz2`), and `.get()` makes that miss visible to the type
 * checker.
 */
const FORMAT_KEY = new Map<string, string>([
  ['7z', 'simpleJob.format7z'],
  ['zip', 'simpleJob.formatZip'],
  ['tar.gz', 'simpleJob.formatTarGz'],
]);

const FILE_EVENT_TRIGGERS: ReadonlySet<TriggerType> = new Set([
  TriggerType.FileWatcher,
  TriggerType.FileAdded,
  TriggerType.FileDeleted,
]);

function describeWhat(form: SimpleJobForm | null, t: TFunction): string | undefined {
  if (!form) return undefined;
  const sources = form.sources.map((s) => s.trim()).filter(Boolean);
  const to = form.destination.trim();
  // A half-configured job (e.g. a legacy pack workflow without a destination
  // step) must not render a dangling "Sichern von E:\a nach ".
  if (sources.length === 0 || !to) return undefined;
  return t(WHAT_KEY[form.mode], { from: sources.join(', '), to });
}

/**
 * Built from the triggers themselves rather than from the simple form, so a
 * pipeline-editor workflow the builder cannot map still gets a When line.
 *
 * Order: schedules, automatic, system start, shutdown. The system fragments
 * are continuation phrases ("beim Systemstart"); when one of them opens the
 * line, its first letter is upper-cased — correct for every shipped locale
 * (de, en, it, fr, es all capitalise the start of a line).
 */
function describeWhen(triggers: readonly Trigger[], t: TFunction): string {
  const parts = new Set<string>();
  for (const trigger of triggers) {
    // `unknown` on purpose: a row of an older shape has no `cron` string.
    const cron: unknown = getScheduleCron(trigger);
    if (cron === null) continue;
    if (typeof cron !== 'string') {
      parts.add(t('simpleJob.whenSchedule'));
      continue;
    }
    const parsed = parseCron(cron);
    parts.add(parsed ? describeSchedule(parsed, t) : t('simpleJob.whenSchedule'));
  }
  const has = (type: TriggerType): boolean => triggers.some((tr) => tr.type === type);
  if (triggers.some((tr) => FILE_EVENT_TRIGGERS.has(tr.type))) parts.add(t('simpleJob.whenAuto'));
  // Everything above is a standalone, capitalised phrase; what follows are
  // continuation phrases.
  const opensWithContinuation = parts.size === 0;
  if (has(TriggerType.SystemStart)) parts.add(t('jobs.summary.onStart'));
  if (has(TriggerType.SystemShutdown)) parts.add(t('jobs.summary.onShutdown'));

  if (parts.size === 0) return t('jobs.summary.manual');
  const line = [...parts].join(', ');
  return opensWithContinuation ? line.charAt(0).toUpperCase() + line.slice(1) : line;
}

/**
 * A `pack` step without a `backup` step: the pre-v0.9 "Zip-Backup" shape, or
 * a pipeline-editor workflow. It writes one fixed file name and replaces it
 * on every run. The builder reads it back as a backup that keeps everything
 * (`keepCount: 0`), but there is no history, and the card must not say so.
 */
function replacesEachRun(workflow: Workflow): boolean {
  return (
    workflow.steps.some((s) => s.type === 'pack') &&
    !workflow.steps.some((s) => s.type === 'backup')
  );
}

function describeDetails(
  form: SimpleJobForm | null,
  replaced: boolean,
  t: TFunction,
): string | undefined {
  if (form?.mode !== 'backup') return undefined;
  let format: string;
  if (form.packed) {
    const key = FORMAT_KEY.get(form.packFormat);
    format = key ? t(key) : form.packFormat;
  } else {
    format = t('simpleJob.formatUnpacked');
  }
  const keep = replaced
    ? t('jobs.summary.replaced')
    : form.keepCount > 0
      ? t('jobs.summary.keep', { count: form.keepCount })
      : t('jobs.summary.keepAll');
  return `${format}, ${keep}`;
}

/**
 * The builder's read-back, for a card. Every job card on the Jobs page runs
 * this, so a row the builder cannot read (an older shape, a field missing)
 * must cost that card its What line — exactly like a remote job — and never
 * throw: one bad row used to take the whole page down. The editor still
 * calls the mapping directly and reports such a row there.
 */
function readBack(read: () => SimpleJobForm | null, id: string): SimpleJobForm | null {
  try {
    return read();
  } catch (err) {
    console.warn(`job-summary: cannot read job ${id} for its card summary`, err);
    return null;
  }
}

/**
 * The builder reads every one-way sync job back as a mirror. One that never
 * deletes (older wizards and the REST API write it) leaves the destination's
 * extra files alone: the card calls that copying, which is what the engine
 * does.
 */
function jobForm(job: Job): SimpleJobForm | null {
  const form = jobToSimpleForm(job);
  if (form && job.type === JobType.SyncOne && job.options.deleteOrphans === false) {
    return { ...form, mode: 'copy' };
  }
  return form;
}

/**
 * Plain-language summary of a job or workflow for its card.
 * Returns `null` only when there is nothing to describe.
 */
export function describeJob(
  job: Job | undefined,
  workflow: Workflow | undefined,
  t: TFunction,
): JobSummary | null {
  let form: SimpleJobForm | null;
  let triggers: readonly Trigger[];
  let replaced = false;
  if (workflow) {
    form = readBack(() => workflowToSimpleForm(workflow), workflow.id);
    triggers = workflow.triggers;
    replaced = replacesEachRun(workflow);
  } else if (job) {
    form = readBack(() => jobForm(job), job.id);
    triggers = job.triggers;
  } else {
    return null;
  }

  const what = describeWhat(form, t);
  const details = describeDetails(form, replaced, t);
  return {
    ...(what !== undefined ? { what } : {}),
    when: describeWhen(triggers, t),
    ...(details !== undefined ? { details } : {}),
  };
}
