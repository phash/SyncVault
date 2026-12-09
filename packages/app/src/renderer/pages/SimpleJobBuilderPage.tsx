// ---------------------------------------------------------------------------
// SyncVault — Simple Job Builder Page
// ---------------------------------------------------------------------------
// The default "create a job" experience. Flow:
//   1. Template picker — pick a common job shape (copy on change, schedule,
//      two-way sync, mirror, Sicherung/backup) or start blank.
//   2. Sentence-style form — WENN <folders> change, DANN <mode> them into
//      <folder>, WANN <conditions>. Every mode/condition carries an inline
//      explanation so terms like "spiegeln"/"abgleichen" are self-evident.
// Maps to the existing Job / Workflow REST payloads via simple-job-mapping.ts.
// The node-based pipeline editor remains available as an "advanced" mode.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConflictStrategy, DEFAULT_UNDO_AGE_DAYS, parseUndoRetention } from '@syncvault/core';
import type { Job, Workflow } from '@syncvault/core';
import { ServiceApiError, useServiceApi } from '../hooks/useServiceApi.js';
import type { PathAccess } from '../hooks/useServiceApi.js';
import { checkFolderForSave, folderCheckErrorKey } from '../utils/check-folders.js';
import { saveErrorKey } from '../utils/save-error-key.js';
import { scrollBehavior } from '../utils/reduced-motion.js';
import { useServiceLink } from '../hooks/useServiceLink.js';
import { useNavigation, useUnsavedWork } from '../context/NavigationContext.js';
import { SchedulePicker } from '../components/SchedulePicker.js';
import { FolderAccessNotice } from '../components/FolderAccessNotice.js';
import {
  BackupHistoryList,
  type BackupHistoryApi,
  type BackupVerifyResult,
} from '../components/BackupHistoryList.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { DEFAULT_KEEP_COUNT } from '../utils/backup-retention.js';
import {
  applyTemplate,
  DEFAULT_BACKUP_CRON,
  defaultNameTemplate,
  dotFilesDefaultForMode,
  buildJobPayload,
  hasMultiSourceSync,
  hasNetworkShareSource,
  jobToEditableForm,
  keepSpanHint,
  MULTI_SOURCE_BACKUP_ONLY,
  previewBackupPath,
  validateSimpleForm,
  workflowToEditableForm,
  SIMPLE_TEMPLATES,
  type EditableEntity,
  type PreservedFields,
  type SimpleJobForm,
  type SimpleMode,
  type SimpleWhen,
  type TriggerEvents,
} from './simple-job-mapping.js';

async function pickFolder(): Promise<string | null> {
  try {
    const dir = await window.syncvault?.dialog?.openDirectory?.();
    return dir ?? null;
  } catch (err) {
    console.error('[SimpleJobBuilder] openDirectory failed:', err);
    return null;
  }
}

/**
 * What a save asks before it deletes something (review 2026-11-12 (2) #49 /
 * #51), and — review 2026-11-12 #35 — the job → Sicherung conversion and the
 * switch to the advanced editor, which used the native window.confirm.
 */
interface SaveQuestion {
  kind: 'mirror' | 'fromBackup' | 'toBackup' | 'advanced';
  /** The destination folder, as typed. */
  dest: string;
  /** #122: how many days a deleted file stays restorable (mirror only). */
  days?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const QUESTION_TEXT: Record<
  SaveQuestion['kind'],
  { title: string; message: string; confirm: string }
> = {
  mirror: {
    title: 'simpleJob.mirrorConfirmTitle',
    message: 'simpleJob.mirrorConfirm',
    confirm: 'simpleJob.mirrorConfirmOk',
  },
  fromBackup: {
    title: 'simpleJob.convertFromBackupTitle',
    message: 'simpleJob.convertFromBackupConfirm',
    confirm: 'simpleJob.convertFromBackupOk',
  },
  toBackup: {
    title: 'jobs.convertTitle',
    message: 'jobs.convertConfirm',
    confirm: 'jobs.convertOk',
  },
  advanced: {
    title: 'nav.leaveConfirmTitle',
    message: 'simpleJob.advancedEditorConfirm',
    confirm: 'simpleJob.advancedEditorOk',
  },
};

const MODES: SimpleMode[] = ['copy', 'mirror', 'two-way', 'backup'];
const MODE_LABEL: Record<SimpleMode, string> = {
  copy: 'simpleJob.modeCopy',
  mirror: 'simpleJob.modeMirror',
  'two-way': 'simpleJob.modeTwoWay',
  backup: 'simpleJob.modeBackup',
};
const MODE_HINT: Record<SimpleMode, string> = {
  copy: 'simpleJob.modeCopyHint',
  mirror: 'simpleJob.modeMirrorHint',
  'two-way': 'simpleJob.modeTwoWayHint',
  backup: 'simpleJob.modeBackupHint',
};

const EVENT_KEYS: Array<keyof TriggerEvents> = ['changed', 'added', 'deleted'];
const EVENT_LABEL: Record<keyof TriggerEvents, string> = {
  changed: 'simpleJob.eventChanged',
  added: 'simpleJob.eventAdded',
  deleted: 'simpleJob.eventDeleted',
};

/**
 * One select, four entries, mapping to the two config fields `packed` and
 * `format`. The user makes ONE decision — "how should this be stored?" —
 * instead of a checkbox plus a dropdown that can contradict each other.
 */
const FORMAT_CHOICES: ReadonlyArray<{
  value: string;
  labelKey: string;
  packed: boolean;
  format: SimpleJobForm['packFormat'];
}> = [
  { value: '7z', labelKey: 'simpleJob.format7z', packed: true, format: '7z' },
  { value: 'zip', labelKey: 'simpleJob.formatZip', packed: true, format: 'zip' },
  { value: 'targz', labelKey: 'simpleJob.formatTarGz', packed: true, format: 'tar.gz' },
  { value: 'unpacked', labelKey: 'simpleJob.formatUnpacked', packed: false, format: '7z' },
];

const KNOWN_FORMAT_VALUES = new Set(FORMAT_CHOICES.map((c) => c.value));

/**
 * The <select> value for the current packed/format combination — used both
 * to drive the control and to detect a stored value the four choices above
 * cannot represent (carried item (c): a legacy `tar.bz2` job read back via
 * `workflowToSimpleForm`'s `pack`-step fallback). `packFormat` is typed as
 * the three current members, but a value read back from a legacy workflow
 * can hold a string outside that union at runtime — this still has to
 * render sensibly rather than silently matching the wrong option.
 */
function formatSelectValue(f: Pick<SimpleJobForm, 'packed' | 'packFormat'>): string {
  return f.packed ? f.packFormat.replace('.', '') : 'unpacked';
}

type FormErrors = Partial<Record<keyof SimpleJobForm, string>>;

/**
 * Review 2026-11-12 (2) #53: the field a failed Save puts the focus on, in
 * the order the form shows them.
 */
const ERROR_FOCUS_ORDER: ReadonlyArray<[keyof SimpleJobForm, string]> = [
  ['name', '[data-testid="simple-name"]'],
  ['sources', '[data-testid="simple-source-0"]'],
  ['destination', '[data-testid="simple-destination"]'],
  ['packFormat', '#backup-format'],
  ['nameTemplate', '#backup-template'],
  ['keepCount', '#backup-keep'],
  ['events', '[data-testid="simple-event-changed"]'],
  ['cron', '.sv-simple-job__schedule select, .sv-simple-job__schedule input'],
];

/**
 * Errors an edit of `key` makes stale (#53): the field's own, plus those of
 * fields the edit hides or changes the meaning of.
 */
const ERRORS_CLEARED_BY: Partial<Record<keyof SimpleJobForm, ReadonlyArray<keyof SimpleJobForm>>> =
  {
    packed: ['packFormat'],
    when: ['events', 'cron'],
    mode: ['nameTemplate', 'keepCount', 'packFormat'],
  };

function withoutErrors(prev: FormErrors, keys: ReadonlyArray<keyof SimpleJobForm>): FormErrors {
  if (!keys.some((k) => k in prev)) return prev;
  const next = { ...prev };
  for (const k of keys) delete next[k];
  return next;
}

/** The `aria-describedby` value for the ids that are shown, or none. */
function describedBy(...ids: Array<string | false | undefined>): string | undefined {
  const shown = ids.filter((id): id is string => Boolean(id));
  return shown.length > 0 ? shown.join(' ') : undefined;
}

/** The last segment of a folder path (`D:\\Praxisdaten\\` → `Praxisdaten`). */
function folderName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return (parts[parts.length - 1] ?? '').replace(/:$/, '');
}

/** A typed pattern list, split at commas. */
function csvToList(s: string): string[] {
  return s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * A comma-separated pattern field (review 2026-11-12 #5). It keeps what the
 * user typed and reports the parsed list upward. Rendering the field from
 * the parsed list instead swallowed a typed comma or trailing space on the
 * spot, so a second pattern could not be typed at all. The text is replaced
 * from outside only when the list changed there (a loaded job, a template).
 */
function PatternListInput({
  id,
  value,
  placeholder,
  onChange,
}: {
  id: string;
  value: readonly string[];
  placeholder: string;
  onChange: (list: string[]) => void;
}): React.JSX.Element {
  const [text, setText] = useState(() => value.join(', '));
  const [shown, setShown] = useState<readonly string[]>(value);
  if (shown !== value) {
    // A list that differs from what the text parses to came from outside.
    setShown(value);
    if (!sameList(csvToList(text), value)) setText(value.join(', '));
  }
  return (
    <input
      id={id}
      type="text"
      className="sv-input"
      value={text}
      placeholder={placeholder}
      onChange={(e) => {
        setText(e.target.value);
        onChange(csvToList(e.target.value));
      }}
    />
  );
}

export function SimpleJobBuilderPage(): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();
  const { navigate: go, params } = useNavigation();
  const { setUnsavedWork } = useUnsavedWork();
  const jobId = params['jobId'];
  const workflowId = params['workflowId'];
  const isEditing = Boolean(jobId) || Boolean(workflowId);

  const [step, setStep] = useState<'template' | 'form'>(isEditing ? 'form' : 'template');
  const [form, setForm] = useState<SimpleJobForm>(() => applyTemplate('custom'));
  // Review C1/D1: no watcher is ever put on a network share, so with a share
  // source "Automatisch" is shown disabled and the job runs on the schedule
  // (the form's own cron). Derived, not written into the form: the user's
  // choice comes back as soon as the source is a local folder again.
  const shareSource = hasNetworkShareSource(form);
  const when: SimpleWhen = shareSource && form.when === 'auto' ? 'schedule' : form.when;
  const effectiveForm = useMemo<SimpleJobForm>(
    () => (when === form.when ? form : { ...form, when }),
    [form, when],
  );
  // Folders the user picked in the folder dialog. Their FolderAccessNotice
  // grants them on the spot (the pick is the consent); a typed path is never
  // in here, so it keeps the explicit grant button.
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const rememberPick = useCallback((dir: string) => {
    setPicked((prev) => (prev.has(dir) ? prev : new Set(prev).add(dir)));
  }, []);
  const [errors, setErrors] = useState<FormErrors>({});
  // #53: set by a failed Save; the effect below focuses the first field with
  // an error once the error texts are on screen.
  const focusErrorsRef = useRef(false);
  const sectionRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const focusTitleRef = useRef(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  // Review 2026-11-12 #79: without a usable link to the service every save
  // fails with a generic error. Save waits (the fields stay editable, nothing
  // typed is lost) and says why; the banner above offers the way out.
  const link = useServiceLink();
  const waitingForService = link === 'needs-pairing' || link === 'unreachable';
  // Review 2026-11-12 #31: leaving with unsaved input asks first — Cancel,
  // the sidebar and a deep link all navigate through the same check.
  useEffect(() => {
    setUnsavedWork(isDirty ? t('simpleJob.discardConfirm') : null);
  }, [isDirty, setUnsavedWork, t]);
  useEffect(() => (): void => setUnsavedWork(null), [setUnsavedWork]);
  /** Leave after the input was saved, or after its own question: no second one. */
  const navigate = useCallback(
    (page: Parameters<typeof go>[0], next?: Record<string, string>) => {
      setUnsavedWork(null);
      go(page, next);
    },
    [go, setUnsavedWork],
  );
  /**
   * Review 2026-11-12 #120: back to the jobs page after a save, which then
   * says what was saved and focuses its card (focus was left on <body>).
   */
  const leaveSaved = useCallback(
    (savedId: string) => navigate('jobs', { saved: savedId, savedName: form.name.trim() }),
    [navigate, form.name],
  );
  const [isLoading, setIsLoading] = useState(isEditing);
  const [legacy, setLegacy] = useState(false);
  // STABILITY (fix round 3): true once — and only once — the entity we are
  // editing has actually been fetched AND successfully mapped into `form`,
  // i.e. the user has genuinely seen it on screen. `false` from the start
  // when editing; a fetch/network failure must never flip it to `true`.
  // `handleSave` refuses to run at all while this is `false` and we are
  // editing — the single gate that stops a failed load from ever reaching
  // the create-then-delete cross-kind cleanup below. Starts `true` only for
  // a brand new job, where there is nothing to lose in the first place.
  const [loadedOk, setLoadedOk] = useState(!isEditing);
  // True when fetching the existing job/workflow failed (network error,
  // 404, or a response `workflowToSimpleForm`/`jobToSimpleForm` couldn't
  // even parse). Renders a dedicated error state instead of the form — a
  // failed load must never silently present what looks like an empty new
  // job, because saving that would create a fresh entity and (see
  // `loadedOk` above) is refused from deleting anything to compensate.
  const [loadError, setLoadError] = useState(false);
  // Component-only state, never persisted: once the user edits the name
  // template themselves, the job-name → template auto-fill effect below
  // must stop overwriting it. Starts `true` when editing an existing job so
  // the same effect can't clobber a template already loaded from storage
  // before the user has touched anything.
  const [templateTouched, setTemplateTouched] = useState(isEditing);
  // Review 2026-11-12 (2) #156: a new job is named after its first source
  // folder until the user types a name. Never for a job being edited.
  const nameTouchedRef = useRef(isEditing);
  /**
   * #50: a NEW job's dot-file setting follows the chosen mode until the user
   * sets it; an edited job keeps the value it was stored with.
   */
  const dotFilesTouchedRef = useRef(isEditing);
  /**
   * Review 2026-11-12 #32: a NEW job's WANN follows a switch to "sichern"
   * (to the Sicherung template's daily schedule) until the user sets it; an
   * edited job keeps its stored trigger. `autoWhenRef` holds what the switch
   * replaced, so switching back to a sync mode restores it.
   */
  const whenTouchedRef = useRef(isEditing);
  const autoWhenRef = useRef<Pick<SimpleJobForm, 'when' | 'cron'> | null>(null);
  // APP-10: the entity created by a cross-kind save (job ↔ Sicherung). Set
  // as soon as the create succeeded, BEFORE the old entity is deleted, so a
  // failed delete followed by "Save" again repeats only the delete instead
  // of creating a second copy.
  const createdRef = useRef<{ kind: 'job' | 'workflow'; id: string } | null>(null);
  /**
   * Kind of the entity a cross-kind save CREATED, set while the old entity
   * could not be deleted yet (partial success); `null` otherwise.
   */
  const [partialSave, setPartialSave] = useState<'job' | 'workflow' | null>(null);
  // Review 2026-11-12 #3: what the loaded entity stores but the form cannot
  // show (description, paused state, verifyIntegrity) — carried into the
  // save unchanged instead of being reset to the new-job defaults.
  const preservedRef = useRef<PreservedFields | undefined>(undefined);
  // Review 2026-11-12 (2) #49: what the loaded entity did, so a save asks
  // only when it turns on deletion in a destination (a new mirror, a job
  // switched to mirror, a mirror moved to another folder).
  const loadedRef = useRef<Pick<SimpleJobForm, 'mode' | 'destination' | 'sources'> | null>(null);
  // #164: whether the Sicherung format is the user's choice — set when a
  // stored Sicherung loads, or when the user picks one.
  const formatTouchedRef = useRef(false);
  // A question a save waits for (#49 / #51), answered in a ConfirmDialog.
  const [question, setQuestion] = useState<SaveQuestion | null>(null);
  const answerRef = useRef<((ok: boolean) => void) | null>(null);
  const ask = useCallback(
    (q: SaveQuestion): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        answerRef.current = resolve;
        setQuestion(q);
      }),
    [],
  );
  const answer = useCallback((ok: boolean): void => {
    const resolve = answerRef.current;
    answerRef.current = null;
    setQuestion(null);
    resolve?.(ok);
  }, []);
  // Leaving the page with a question open is a "no".
  useEffect(() => (): void => answerRef.current?.(false), []);

  // -- Load existing job/workflow for editing --------------------------------
  // A Sicherung is always saved as a Workflow (buildJobPayload's mode==='backup'
  // branch), so `workflowId` — not just `jobId` — must be able to load back
  // into this same form. `workflowToSimpleForm` returning null means the
  // stored workflow's shape genuinely can't be represented here (a
  // multi-node pipeline, say) — that's the `legacy` hand-off to the advanced
  // editor, the same mechanism `jobToSimpleForm` already uses for a Job this
  // form can't represent (e.g. a non-local adapter).
  useEffect(() => {
    if (!jobId && !workflowId) return;
    let cancelled = false;
    // Re-running for a different id (params changed under an already-
    // mounted page) must not leave the PREVIOUS id's success/failure
    // sitting on the NEW id — `loadedOk` in particular gates a delete by
    // this id below, so it has to describe this fetch, not the last one.
    setLoadedOk(false);
    setLoadError(false);
    // The `workflowId` branch is only ever reached when `jobId` is falsy and
    // the guard above already required one of the two to be set — so
    // `workflowId` is real here without needing a cast, just a second
    // (structurally dead, but type-narrowing) fallback.
    preservedRef.current = undefined;
    loadedRef.current = null;
    // `*ToEditableForm` returns null unless a save without changes would give
    // the entity back as it runs today (review 2026-11-12 #2/#3/#30) — then
    // the `legacy` hand-off below sends it to the advanced editor.
    const loaded: Promise<EditableEntity | null> = jobId
      ? api.fetchJob(jobId).then((job: Job) => jobToEditableForm(job))
      : workflowId
        ? api.fetchWorkflow(workflowId).then((wf: Workflow) => workflowToEditableForm(wf))
        : Promise.resolve(null);
    loaded
      .then((editable) => {
        if (cancelled) return;
        if (editable) {
          const f = editable.form;
          preservedRef.current = editable.preserved;
          loadedRef.current = { mode: f.mode, destination: f.destination, sources: f.sources };
          // #164: only a STORED Sicherung's format is the user's choice; a
          // job turned into one carries the new-job default.
          formatTouchedRef.current = f.mode === 'backup';
          setForm(f.sources.length > 0 ? f : { ...f, sources: [''] });
          // Only now — the fetch succeeded AND the result rendered into
          // `form` — is it true that the user has actually seen this
          // entity. `handleSave`'s cross-kind cleanup depends on this.
          setLoadedOk(true);
        } else {
          setLegacy(true);
        }
      })
      .catch(() => {
        // Job/workflow not found, or the service is down: `loadedOk` stays
        // `false` (its initial value) and `form` stays whatever it was
        // (the untouched default) — the `loadError` render branch below
        // hides that default form instead of presenting it as editable.
        if (!cancelled) setLoadError(true);
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [jobId, workflowId, api]);

  // -- Sicherung: can this machine write 7z? (review 2026-11-12 (2) #164) ---
  // Asked once a Sicherung is on screen. null = not known (the question
  // failed): nothing changes then, the run still decides.
  const [sevenZip, setSevenZip] = useState<boolean | null>(null);
  const showsBackup = form.mode === 'backup' && step === 'form';
  useEffect(() => {
    if (!showsBackup || sevenZip !== null) return;
    let cancelled = false;
    api
      .fetchBackupCapabilities()
      .then((caps) => {
        if (!cancelled) setSevenZip(caps.sevenZip);
      })
      .catch(() => {
        // Unknown — the form keeps what it has.
      });
    return (): void => {
      cancelled = true;
    };
  }, [api, showsBackup, sevenZip]);
  // A NEW Sicherung whose format nobody chose starts with ZIP instead — in
  // plain sight, before Save (no silent fallback: the run still refuses 7z
  // without 7-Zip). A stored format is never changed.
  useEffect(() => {
    if (sevenZip !== false || formatTouchedRef.current) return;
    formatTouchedRef.current = true;
    setForm((f) => (f.packed && f.packFormat === '7z' ? { ...f, packFormat: 'zip' } : f));
  }, [sevenZip]);

  // -- Sicherung: pre-fill the name template from the job name -------------
  // Runs until the user edits the template themselves (`templateTouched`),
  // so a rename never clobbers a template they already customised.
  useEffect(() => {
    if (form.mode !== 'backup' || templateTouched) return;
    // Review 2026-11-12 #84: characters a file name cannot hold become `_`.
    const template = defaultNameTemplate(form.name);
    setForm((f) => ({ ...f, nameTemplate: template }));
  }, [form.name, form.mode, templateTouched]);

  // -- Template selection ---------------------------------------------------
  const selectTemplate = useCallback((id: string) => {
    const f = applyTemplate(id);
    dotFilesTouchedRef.current = false;
    // The Sicherung template chooses its schedule on purpose (#32).
    whenTouchedRef.current = id === 'backup';
    autoWhenRef.current = null;
    setForm(f.sources.length > 0 ? f : { ...f, sources: [''] });
    // #53: the clicked card is gone; the focus goes to the form's title,
    // not to <body>.
    focusTitleRef.current = true;
    setStep('form');
  }, []);

  useEffect(() => {
    if (step !== 'form' || !focusTitleRef.current) return;
    focusTitleRef.current = false;
    titleRef.current?.focus();
  }, [step]);

  useEffect(() => {
    if (!focusErrorsRef.current) return;
    focusErrorsRef.current = false;
    const first = ERROR_FOCUS_ORDER.find(([key]) => errors[key] !== undefined);
    if (!first) return;
    const field = sectionRef.current?.querySelector<HTMLElement>(first[1]);
    if (!field) return;
    field.focus();
    field.scrollIntoView?.({ block: 'center', behavior: scrollBehavior() });
  }, [errors]);

  /** Show `found` and put the focus on the first field it names. */
  const showErrors = useCallback((found: FormErrors) => {
    focusErrorsRef.current = Object.keys(found).length > 0;
    setErrors(found);
  }, []);

  // -- Form mutation helpers ------------------------------------------------
  const patch = useCallback(<K extends keyof SimpleJobForm>(key: K, value: SimpleJobForm[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setIsDirty(true);
    setSaveError(null);
    // #53: an edited field no longer shows the error of the last Save.
    setErrors((prev) => {
      const next = withoutErrors(prev, [key, ...(ERRORS_CLEARED_BY[key] ?? [])]);
      // "Several folders only for a Sicherung" is answered by a mode change.
      return key === 'mode' && next.sources === MULTI_SOURCE_BACKUP_ONLY
        ? withoutErrors(next, ['sources'])
        : next;
    });
  }, []);

  /**
   * #50: a mode change; a new job's dot-file default follows it.
   * #32: so does an untouched WANN — a Sicherung on "Automatisch bei
   * Änderungen" built a full archive per burst of edits.
   */
  const selectMode = useCallback(
    (mode: SimpleMode) => {
      patch('mode', mode);
      if (!dotFilesTouchedRef.current) {
        setForm((prev) => ({ ...prev, includeHidden: dotFilesDefaultForMode(mode) }));
      }
      if (whenTouchedRef.current) return;
      if (mode === 'backup' && form.when === 'auto') {
        autoWhenRef.current = { when: form.when, cron: form.cron };
        setForm((prev) => ({ ...prev, when: 'schedule', cron: DEFAULT_BACKUP_CRON }));
      } else if (mode !== 'backup' && autoWhenRef.current !== null) {
        const restored = autoWhenRef.current;
        autoWhenRef.current = null;
        setForm((prev) => ({ ...prev, ...restored }));
      }
    },
    [patch, form.when, form.cron],
  );

  /** #32: WANN set by the user — a later mode switch leaves it alone. */
  const patchWhen = useCallback(
    <K extends 'when' | 'cron'>(key: K, value: SimpleJobForm[K]) => {
      whenTouchedRef.current = true;
      autoWhenRef.current = null;
      patch(key, value);
    },
    [patch],
  );

  const setEvent = useCallback((key: keyof TriggerEvents, value: boolean) => {
    setForm((prev) => ({ ...prev, events: { ...prev.events, [key]: value } }));
    setIsDirty(true);
    setErrors((prev) => withoutErrors(prev, ['events']));
  }, []);

  const setSource = useCallback((idx: number, value: string) => {
    const autoName = idx === 0 && !nameTouchedRef.current ? folderName(value) : null;
    setForm((prev) => {
      const sources = [...prev.sources];
      sources[idx] = value;
      return autoName === null ? { ...prev, sources } : { ...prev, sources, name: autoName };
    });
    setIsDirty(true);
    setErrors((prev) => withoutErrors(prev, ['sources']));
  }, []);

  const addSource = useCallback(() => {
    setForm((prev) => ({ ...prev, sources: [...prev.sources, ''] }));
    setIsDirty(true);
  }, []);

  const removeSource = useCallback((idx: number) => {
    setForm((prev) => ({ ...prev, sources: prev.sources.filter((_, i) => i !== idx) }));
    setIsDirty(true);
    setErrors((prev) => withoutErrors(prev, ['sources']));
  }, []);

  // -- Save -----------------------------------------------------------------
  /**
   * Delete the entity this page was opened for, after the replacement was
   * created. A failure is a PARTIAL success — the new entity exists — so it
   * is reported as such, never as "save failed" (which would invite a retry
   * that creates a duplicate).
   */
  const deleteOriginal = useCallback(async (): Promise<boolean> => {
    try {
      // #46 follow-up: the previous versions in the undo trash stay
      // restorable — only the old entity and its history go.
      if (jobId) await api.deleteJob(jobId, { keepUndo: true });
      else if (workflowId) await api.deleteWorkflow(workflowId, { keepUndo: true });
      setPartialSave(null);
      return true;
    } catch {
      setPartialSave(createdRef.current?.kind ?? null);
      return false;
    }
  }, [api, jobId, workflowId]);

  /**
   * Ask the service about every folder before saving (review 2026-11-12 #32,
   * #52, #75). The notice under each field only answers after a short delay,
   * so a quick Save used to store a job whose folders were not granted —
   * every run then failed with PATH_NOT_ALLOWED. A folder picked in the
   * dialog is granted here (the pick is the consent); a typed one never is.
   * `unknown` (the check failed) does not block: the engine still decides.
   */
  /**
   * The notice under a field shows no grant button for a folder that does not
   * exist (for the service) — it says why instead. The save error must say
   * the same, not point to a „Ordner freigeben“ that is not on the page.
   * Null where the notice does offer the grant.
   */
  const missingFolderReason = useCallback(
    async (
      field: 'sources' | 'destination',
      folder: string,
      access: PathAccess,
    ): Promise<string | null> => {
      if (access !== 'missing') return null;
      if (link === 'paired' || link === 'needs-pairing') {
        const userSees = await (
          window.syncvault?.fs?.existsForUser?.(folder) ?? Promise.resolve(false)
        ).catch(() => false);
        if (userSees) return 'simpleJob.access.serviceCannotSeeDrive';
      }
      return field === 'sources' ? 'simpleJob.access.sourceMissing' : null;
    },
    [link],
  );

  const checkFolders = useCallback(async (): Promise<FormErrors> => {
    const found: FormErrors = {};
    const targets: Array<{ field: 'sources' | 'destination'; folder: string }> = [
      ...[...new Set(form.sources.map((s) => s.trim()).filter(Boolean))].map((folder) => ({
        field: 'sources' as const,
        folder,
      })),
      { field: 'destination', folder: form.destination.trim() },
    ];
    for (const { field, folder } of targets) {
      if (!folder || found[field]) continue;
      const check = await checkFolderForSave(api, folder, picked);
      const key = folderCheckErrorKey(check);
      if (key === null) continue;
      found[field] =
        check.status === 'not-allowed'
          ? ((await missingFolderReason(field, folder, check.access)) ?? key)
          : key;
    }
    return found;
  }, [api, form.destination, form.sources, missingFolderReason, picked]);

  const handleSave = useCallback(async () => {
    // APP-10: the replacement already exists — only the old entity is left.
    if (createdRef.current !== null) {
      const createdId = createdRef.current.id;
      setIsSaving(true);
      try {
        if (await deleteOriginal()) leaveSaved(createdId);
      } finally {
        setIsSaving(false);
      }
      return;
    }

    const validation = validateSimpleForm(effectiveForm);
    showErrors(validation);
    if (Object.keys(validation).length > 0) return;

    // STABILITY (fix round 3): defense-in-depth, on top of the `loadError`
    // render branch already hiding the Save button in this state — never
    // let a save proceed while editing an entity this session hasn't
    // confirmed it actually fetched. Without this, the cross-kind cleanup
    // below could delete a job/workflow that was never loaded, never shown,
    // and never confirmed by the user — see the `loadedOk` doc comment.
    if (isEditing && !loadedOk) {
      setSaveError('simpleJob.error.save');
      return;
    }

    setIsSaving(true);
    setSaveError(null);
    try {
      const folderErrors = await checkFolders();
      if (Object.keys(folderErrors).length > 0) {
        showErrors(folderErrors);
        return;
      }
      const result = buildJobPayload(effectiveForm, preservedRef.current);
      const dest = form.destination.trim();
      // Review 2026-11-12 (2) #51: a Sicherung that becomes a job is deleted,
      // with its run history — asked before anything is created, like the
      // opposite direction.
      if (result.kind === 'job' && !jobId && workflowId) {
        if (!(await ask({ kind: 'fromBackup', dest }))) return;
      }
      // #49: a mirror deletes in the destination what the source does not
      // have — files SyncVault never wrote, too. Asked whenever a save
      // turns that on for a folder.
      const loaded = loadedRef.current;
      // A mirror whose SOURCE changes deletes from the unchanged destination
      // everything the new source lacks — asked as well.
      const sourceList = (list: readonly string[]): string =>
        list
          .map((x) => x.trim())
          .filter((x) => x !== '')
          .join('\n');
      if (
        form.mode === 'mirror' &&
        (loaded === null ||
          loaded.mode !== 'mirror' ||
          loaded.destination.trim() !== dest ||
          sourceList(loaded.sources) !== sourceList(form.sources))
      ) {
        // #122: the promise to bring deleted files back names how long the
        // restore copies are kept — the service's own reading of the setting.
        const days = await api.fetchSettings().then(
          (settings) => Math.round(parseUndoRetention((key) => settings[key]).ageMs / DAY_MS),
          () => DEFAULT_UNDO_AGE_DAYS,
        );
        if (!(await ask({ kind: 'mirror', dest, days }))) return;
      }
      // Same entity kind as what we loaded → a straight update, never a
      // second create. Different kind (the mode/source-count change moved
      // the job across the Job/Workflow line while editing) → create the
      // new entity first, then remove the stale one — never the reverse
      // order, so a failed create never loses the original.
      // #120: the id the jobs page shows as saved.
      let savedId: string;
      if (result.kind === 'job') {
        if (jobId) {
          await api.updateJob(jobId, result.payload);
          savedId = jobId;
        } else {
          const created = await api.createJob(result.payload);
          savedId = created.id;
          if (workflowId) {
            createdRef.current = { kind: 'job', id: created.id };
            if (!(await deleteOriginal())) return;
          }
        }
      } else {
        if (workflowId) {
          await api.updateWorkflow(workflowId, result.payload);
          savedId = workflowId;
        } else {
          // Turning a job into a workflow deletes the job — and with it its
          // restore copies (Undo). Asked, like a delete, before anything is
          // created (regression review 2026-10-03).
          if (jobId && !(await ask({ kind: 'toBackup', dest }))) return;
          const created = await api.createWorkflow(result.payload);
          savedId = created.id;
          if (jobId) {
            createdRef.current = { kind: 'workflow', id: created.id };
            if (!(await deleteOriginal())) return;
          }
        }
      }
      leaveSaved(savedId);
    } catch (err) {
      const key = saveErrorKey(err, 'simpleJob.error.save');
      // Review 2026-11-12 #119: nested folders are the destination's error —
      // shown and focused there, not in the footer.
      if (err instanceof ServiceApiError && err.code === 'nested-sync-roots') {
        showErrors({ destination: key });
      } else {
        setSaveError(key);
      }
    } finally {
      setIsSaving(false);
    }
  }, [
    form,
    effectiveForm,
    jobId,
    workflowId,
    isEditing,
    loadedOk,
    api,
    leaveSaved,
    deleteOriginal,
    checkFolders,
    showErrors,
    ask,
  ]);

  // Through the guarded `go`: unsaved input is asked about first.
  const handleCancel = useCallback(() => go('jobs'), [go]);

  const openAdvanced = useCallback(async () => {
    if (isDirty && !(await ask({ kind: 'advanced', dest: '' }))) return;
    // Carry whichever id we were editing along so the advanced editor opens
    // showing this same job/workflow instead of a blank one.
    const idParam: Record<string, string> = {};
    if (jobId) idParam['jobId'] = jobId;
    else if (workflowId) idParam['workflowId'] = workflowId;
    navigate('job-editor', { ...idParam, advanced: '1' });
  }, [isDirty, ask, navigate, jobId, workflowId]);

  const browseSource = useCallback(
    async (idx: number) => {
      const dir = await pickFolder();
      if (!dir) return;
      rememberPick(dir);
      setSource(idx, dir);
    },
    [rememberPick, setSource],
  );

  const browseDestination = useCallback(async () => {
    const dir = await pickFolder();
    if (!dir) return;
    rememberPick(dir);
    patch('destination', dir);
  }, [patch, rememberPick]);

  const title = isEditing ? t('simpleJob.titleEdit') : t('simpleJob.titleNew');
  const isBackup = form.mode === 'backup';
  const multiSourceSync = hasMultiSourceSync(form);
  const currentFormatValue = formatSelectValue(form);
  const keepSpan = when === 'schedule' ? keepSpanHint(form.cron, form.keepCount) : null;
  // See formatSelectValue's doc comment: true only for a packed format none
  // of the four current choices can represent.
  const isLegacyFormat = form.packed && !KNOWN_FORMAT_VALUES.has(currentFormatValue);

  const conflictOptions = useMemo(
    () => [
      { value: ConflictStrategy.NewerWins, label: t('simpleJob.conflictNewer') },
      { value: ConflictStrategy.SourceWins, label: t('simpleJob.conflictSource') },
      { value: ConflictStrategy.Manual, label: t('simpleJob.conflictManual') },
    ],
    [t],
  );

  // `BackupHistoryList` takes its own narrow `api` shape (just `listBackups`)
  // rather than the full `useServiceApi()` surface — memoized so its
  // identity stays stable across renders and doesn't retrigger the list's
  // fetch effect on every keystroke elsewhere in this form.
  const backupHistoryApi = useMemo<BackupHistoryApi>(
    () => ({
      listBackups: (id: string): ReturnType<typeof api.fetchWorkflowBackups> =>
        api.fetchWorkflowBackups(id),
      verifyBackup: (id: string, artifactId: string): Promise<BackupVerifyResult> =>
        api.verifyWorkflowBackup(id, artifactId),
    }),
    [api],
  );

  if (isLoading) {
    return (
      <section className="sv-page sv-simple-job" data-testid="simple-job-builder" aria-busy="true">
        <p className="sv-loading">
          <span className="sv-spinner" aria-hidden="true" />
          {t('common.loading')}
        </p>
      </section>
    );
  }

  if (legacy) {
    return (
      <section className="sv-page sv-simple-job" data-testid="simple-job-builder">
        <h2 className="sv-page__title">{title}</h2>
        <div role="alert" className="sv-status-message sv-status-message--warning">
          <span aria-hidden="true">⚠</span> {t('simpleJob.legacyHint')}
        </div>
        <div className="sv-simple-job__footer">
          <button type="button" className="sv-btn sv-btn--ghost" onClick={handleCancel}>
            {t('simpleJob.cancel')}
          </button>
          <button
            type="button"
            className="sv-btn sv-btn--primary"
            onClick={() => void openAdvanced()}
          >
            {t('simpleJob.openInAdvanced')}
          </button>
        </div>
      </section>
    );
  }

  // STABILITY (fix round 3): a failed fetch must never present the default
  // blank form as if it were a fresh new job — that invites the user to
  // fill it in and save, which would create a new entity while this page
  // has no confirmed knowledge of the original to safely replace. Only a
  // "try again" affordance (re-opening this job from the list) here, never
  // a form.
  if (loadError) {
    return (
      <section className="sv-page sv-simple-job" data-testid="simple-job-builder">
        <h2 className="sv-page__title">{title}</h2>
        <div
          role="alert"
          className="sv-status-message sv-status-message--error"
          data-testid="simple-load-error"
        >
          <span aria-hidden="true">⚠</span> {t('simpleJob.loadError')}
        </div>
        <div className="sv-simple-job__footer">
          <button type="button" className="sv-btn sv-btn--ghost" onClick={handleCancel}>
            {t('simpleJob.cancel')}
          </button>
        </div>
      </section>
    );
  }

  // ── Template picker ─────────────────────────────────────────────────────
  if (step === 'template') {
    return (
      <section className="sv-page sv-simple-job" data-testid="simple-job-builder">
        <h2 className="sv-page__title">{title}</h2>
        <p className="sv-simple-job__intro">{t('simpleJob.templateIntro')}</p>
        <div className="sv-simple-job__templates" data-testid="simple-template-picker">
          {SIMPLE_TEMPLATES.map((tpl) => (
            <button
              key={tpl.id}
              type="button"
              className="sv-simple-job__template"
              data-testid={`simple-template-${tpl.id}`}
              onClick={() => selectTemplate(tpl.id)}
            >
              <span className="sv-simple-job__template-icon" aria-hidden="true">
                {tpl.icon}
              </span>
              <span className="sv-simple-job__template-text">
                <span className="sv-simple-job__template-label">{t(tpl.labelKey)}</span>
                <span className="sv-simple-job__template-desc">{t(tpl.descKey)}</span>
              </span>
            </button>
          ))}
        </div>
        <div className="sv-simple-job__footer">
          <button
            type="button"
            className="sv-btn sv-btn--ghost"
            data-testid="simple-cancel"
            onClick={handleCancel}
          >
            {t('simpleJob.cancel')}
          </button>
        </div>
      </section>
    );
  }

  // ── Sentence form ───────────────────────────────────────────────────────
  const sourceMarker = when === 'auto' ? t('simpleJob.when') : t('simpleJob.sources');
  const showSourcesError =
    errors.sources !== undefined &&
    !(multiSourceSync && errors.sources === MULTI_SOURCE_BACKUP_ONLY);
  return (
    <section className="sv-page sv-simple-job" data-testid="simple-job-builder" ref={sectionRef}>
      <h2 className="sv-page__title" ref={titleRef} tabIndex={-1}>
        {title}
      </h2>

      {/* Name */}
      <div className="sv-simple-job__name">
        <label htmlFor="simple-name" className="sv-label">
          {t('simpleJob.name')}
        </label>
        <input
          id="simple-name"
          data-testid="simple-name"
          type="text"
          className="sv-input"
          value={form.name}
          placeholder={t('simpleJob.namePlaceholder')}
          onChange={(e) => {
            nameTouchedRef.current = true;
            patch('name', e.target.value);
          }}
          aria-invalid={Boolean(errors.name)}
          aria-describedby={describedBy(errors.name && 'simple-name-error')}
        />
        {errors.name && (
          <p id="simple-name-error" className="sv-error-text" role="alert">
            {t(errors.name)}
          </p>
        )}
      </div>

      {/* WENN — sources. Review 2026-11-12 #99: only a job started by
          changes is "WENN sich Dateien … ändern"; a scheduled or manual one
          just names its folders. */}
      <div className="sv-simple-job__clause">
        <span className="sv-simple-job__marker">{sourceMarker}</span>
        <div className="sv-simple-job__clause-body">
          <p className="sv-simple-job__intro">
            {when === 'auto' ? t('simpleJob.whenIntro') : t('simpleJob.sourcesIntro')}
          </p>
          <ul className="sv-simple-job__folders">
            {form.sources.map((src, idx) => (
              <li key={idx} className="sv-simple-job__folder-row">
                <input
                  data-testid={`simple-source-${idx}`}
                  type="text"
                  className="sv-input"
                  value={src}
                  placeholder="C:\\…"
                  aria-label={t('simpleJob.sourceFolderN', { n: idx + 1 })}
                  aria-invalid={Boolean(errors.sources)}
                  aria-describedby={describedBy(
                    multiSourceSync && 'simple-multi-source-hint',
                    showSourcesError && 'simple-sources-error',
                  )}
                  onChange={(e) => setSource(idx, e.target.value)}
                />
                <button
                  type="button"
                  className="sv-btn sv-btn--ghost"
                  onClick={() => void browseSource(idx)}
                  data-testid={`simple-browse-source-${idx}`}
                >
                  {t('simpleJob.browse')}
                </button>
                {form.sources.length > 1 && (
                  <button
                    type="button"
                    className="sv-btn sv-btn--icon sv-btn--danger"
                    aria-label={t('simpleJob.removeFolderN', { n: idx + 1 })}
                    onClick={() => removeSource(idx)}
                  >
                    ×
                  </button>
                )}
                <FolderAccessNotice
                  path={src}
                  autoGrant={picked.has(src)}
                  purpose="source"
                  // Only a two-way job writes into its source.
                  needsWrite={form.mode === 'two-way'}
                />
              </li>
            ))}
          </ul>
          {/* CORE-7: several folders are a Sicherung feature. A sync job has
              exactly one source; the button only appears where it works. */}
          {isBackup && (
            <button
              type="button"
              className="sv-btn sv-btn--ghost sv-simple-job__add"
              data-testid="simple-add-source"
              onClick={addSource}
            >
              + {t('simpleJob.addFolder')}
            </button>
          )}
          {multiSourceSync && (
            <p
              id="simple-multi-source-hint"
              className="sv-error-text"
              role="alert"
              data-testid="simple-multi-source-hint"
            >
              <span aria-hidden="true">⚠</span> {t(MULTI_SOURCE_BACKUP_ONLY)}
            </p>
          )}
          {showSourcesError && (
            <p id="simple-sources-error" className="sv-error-text" role="alert">
              {t(errors.sources ?? '')}
            </p>
          )}
        </div>
      </div>

      {/* DANN — action mode cards + destination */}
      <div className="sv-simple-job__clause">
        <span className="sv-simple-job__marker">{t('simpleJob.then')}</span>
        <div className="sv-simple-job__clause-body">
          <div className="sv-simple-job__modes" role="radiogroup" aria-label={t('simpleJob.then')}>
            {MODES.map((m) => (
              <label
                key={m}
                className={`sv-simple-job__mode-card${form.mode === m ? ' sv-simple-job__mode-card--active' : ''}`}
              >
                <input
                  type="radio"
                  name="simple-mode"
                  data-testid={`simple-mode-${m}`}
                  checked={form.mode === m}
                  onChange={() => selectMode(m)}
                />
                <span className="sv-simple-job__mode-label">
                  {t(MODE_LABEL[m])}
                  {m === 'two-way' && <span aria-hidden="true"> ⇄</span>}
                </span>
                <span className="sv-simple-job__mode-desc">{t(MODE_HINT[m])}</span>
              </label>
            ))}
          </div>

          {!isBackup && <p className="sv-simple-job__hint">{t('simpleJob.sameStructure')}</p>}
          <p id="simple-dest-intro" className="sv-simple-job__intro">
            {isBackup ? t('simpleJob.backupDestIntro') : t('simpleJob.destIntro')}
          </p>
          <div className="sv-simple-job__folder-row">
            <input
              data-testid="simple-destination"
              type="text"
              className="sv-input"
              value={form.destination}
              placeholder="D:\\…"
              // #177: named by the text above it, in both modes.
              aria-labelledby="simple-dest-intro"
              onChange={(e) => patch('destination', e.target.value)}
              aria-invalid={Boolean(errors.destination)}
              aria-describedby={describedBy(errors.destination && 'simple-destination-error')}
            />
            <button
              type="button"
              className="sv-btn sv-btn--ghost"
              onClick={() => void browseDestination()}
              data-testid="simple-browse-destination"
            >
              {t('simpleJob.browse')}
            </button>
          </div>
          <FolderAccessNotice
            path={form.destination}
            autoGrant={picked.has(form.destination)}
            purpose="destination"
          />
          {errors.destination && (
            <p id="simple-destination-error" className="sv-error-text" role="alert">
              {t(errors.destination)}
            </p>
          )}

          {isBackup && (
            <fieldset className="sv-simple-job__backup">
              <legend className="sv-simple-job__backup-legend">
                {t('simpleJob.backupSectionTitle')}
              </legend>

              <div className="sv-form-group">
                <label htmlFor="backup-format" className="sv-label">
                  {t('simpleJob.fieldFormat')}
                </label>
                <select
                  id="backup-format"
                  data-testid="simple-backup-format"
                  className="sv-select"
                  value={currentFormatValue}
                  aria-describedby={describedBy(
                    'backup-format-zip-hint',
                    sevenZip === false && 'backup-format-7z-hint',
                    isLegacyFormat && 'backup-format-hint',
                    errors.packFormat && 'backup-format-error',
                  )}
                  aria-invalid={Boolean(errors.packFormat)}
                  onChange={(e) => {
                    const choice = FORMAT_CHOICES.find((c) => c.value === e.target.value);
                    if (choice) {
                      formatTouchedRef.current = true;
                      patch('packed', choice.packed);
                      patch('packFormat', choice.format);
                    }
                  }}
                >
                  {isLegacyFormat && (
                    // Carried item (c): a stored format none of the four
                    // current choices represent (e.g. a legacy `tar.bz2`
                    // pack step) renders as its own disabled option instead
                    // of silently falling back to whatever option happens
                    // to render first — see NodeConfigFields.tsx's
                    // `legacyOptions` for the pipeline editor's version of
                    // the same fix.
                    <option value={currentFormatValue} disabled>
                      {form.packFormat} {t('pipeline.config.legacyOptionSuffix')}
                    </option>
                  )}
                  {FORMAT_CHOICES.map((c) => (
                    <option
                      key={c.value}
                      value={c.value}
                      // #164: kept for a stored 7z Sicherung, not choosable.
                      disabled={c.value === '7z' && sevenZip === false}
                    >
                      {t(c.labelKey)}
                    </option>
                  ))}
                </select>
                {/* Always visible, not only once it fails: the classic ZIP
                    format caps every file and the archive at 4 GB and the
                    entry count at 65,535 — a property of the choice the user
                    is making right now. */}
                <p id="backup-format-zip-hint" className="sv-simple-job__hint">
                  {t('simpleJob.formatZipLimitHint')}
                </p>
                {sevenZip === false && (
                  <p id="backup-format-7z-hint" className="sv-simple-job__hint">
                    <span aria-hidden="true">ⓘ</span> {t('simpleJob.format7zUnavailable')}
                  </p>
                )}
                {isLegacyFormat && (
                  <p id="backup-format-hint" className="sv-simple-job__hint">
                    {t('simpleJob.formatLegacyHint')}
                  </p>
                )}
                {errors.packFormat && (
                  <p
                    id="backup-format-error"
                    className="sv-error-text"
                    role="alert"
                    data-testid="simple-error-packFormat"
                  >
                    {t(errors.packFormat)}
                  </p>
                )}
              </div>

              <div className="sv-form-group">
                <label htmlFor="backup-template" className="sv-label">
                  {t('simpleJob.fieldNameTemplate')}
                </label>
                <input
                  id="backup-template"
                  data-testid="simple-name-template"
                  type="text"
                  className="sv-input"
                  value={form.nameTemplate}
                  placeholder="sicherung_%YYYY%MM%DD"
                  aria-describedby={describedBy(
                    'backup-template-hint',
                    errors.nameTemplate && 'backup-template-error',
                  )}
                  aria-invalid={Boolean(errors.nameTemplate)}
                  onChange={(e) => {
                    setTemplateTouched(true);
                    patch('nameTemplate', e.target.value);
                  }}
                />
                <p id="backup-template-hint" className="sv-simple-job__hint">
                  {t('simpleJob.nameTemplateHint')}
                </p>
                {errors.nameTemplate && (
                  <p
                    id="backup-template-error"
                    className="sv-error-text"
                    role="alert"
                    data-testid="simple-error-nameTemplate"
                  >
                    {t(errors.nameTemplate)}
                  </p>
                )}
              </div>

              <div className="sv-form-group">
                <label htmlFor="backup-keep" className="sv-label">
                  {t('simpleJob.fieldKeepCount')}
                </label>
                <input
                  id="backup-keep"
                  data-testid="simple-keep-count"
                  type="number"
                  className="sv-input sv-input--narrow"
                  min={0}
                  max={999}
                  value={form.keepCount}
                  aria-describedby={describedBy(
                    'backup-keep-hint',
                    errors.keepCount && 'backup-keep-error',
                  )}
                  aria-invalid={Boolean(errors.keepCount)}
                  onChange={(e) => patch('keepCount', Number(e.target.value))}
                />
                <p id="backup-keep-hint" className="sv-simple-job__hint">
                  {t('simpleJob.keepCountHint')}
                </p>
                {/* Field feedback 2026-12 (WP6): 0 keeps every backup, and
                    the destination grows with each run until it is full. */}
                {form.keepCount === 0 && (
                  <p
                    className="sv-status-message sv-status-message--warning"
                    data-testid="simple-unbounded-warning"
                  >
                    <span aria-hidden="true">⚠ </span>
                    {t('retention.unboundedWarning')}{' '}
                    <button
                      type="button"
                      className="sv-btn sv-btn--ghost sv-btn--sm"
                      onClick={() => patch('keepCount', DEFAULT_KEEP_COUNT)}
                      data-testid="simple-limit-backups"
                    >
                      {t('retention.fixButton', { count: DEFAULT_KEEP_COUNT })}
                    </button>
                  </p>
                )}
                {errors.keepCount && (
                  <p
                    id="backup-keep-error"
                    className="sv-error-text"
                    role="alert"
                    data-testid="simple-error-keepCount"
                  >
                    {t(errors.keepCount)}
                  </p>
                )}
              </div>

              <p className="sv-simple-job__preview" data-testid="backup-preview">
                {form.destination.trim() ? (
                  <>
                    {t('simpleJob.previewNext', { path: previewBackupPath(form, new Date()) })}
                    {/* (2) #159: 0 is said in words, and a kept count in
                        days or weeks where the schedule allows it. */}
                    {form.keepCount > 0
                      ? ` · ${t('simpleJob.previewKeep', { count: form.keepCount })}`
                      : ` · ${t('simpleJob.previewKeepAll')}`}
                    {keepSpan && ` (${t(keepSpan.key, { count: keepSpan.count })})`}
                  </>
                ) : (
                  t('simpleJob.previewChooseDestination')
                )}
              </p>
            </fieldset>
          )}

          {/* History: only meaningful for a Sicherung that has already been
              saved (and can therefore already have produced artifacts) —
              a brand-new, unsaved one has no workflowId and no history to
              show yet. */}
          {isBackup && workflowId && (
            <BackupHistoryList
              workflowId={workflowId}
              keepCount={form.keepCount}
              api={backupHistoryApi}
            />
          )}
        </div>
      </div>

      {/* WANN — trigger conditions */}
      <div className="sv-simple-job__clause">
        <span className="sv-simple-job__marker">{t('simpleJob.trigger')}</span>
        {/* #53: a group — it holds checkboxes and the schedule, too; the
            radios are grouped by their shared name. */}
        <div
          className="sv-simple-job__clause-body"
          role="group"
          aria-label={t('simpleJob.trigger')}
        >
          {/* Automatic */}
          <label className="sv-simple-job__radio">
            <input
              type="radio"
              name="simple-when"
              data-testid="simple-when-auto"
              checked={when === 'auto'}
              disabled={shareSource}
              aria-describedby={
                shareSource
                  ? 'simple-when-share-hint'
                  : isBackup && when === 'auto'
                    ? 'simple-backup-auto-hint'
                    : undefined
              }
              onChange={() => patchWhen('when', 'auto')}
            />
            <span>{t('simpleJob.whenAuto')}</span>
          </label>
          {shareSource && (
            <p
              id="simple-when-share-hint"
              className="sv-simple-job__hint"
              role="note"
              data-testid="simple-when-share-hint"
            >
              <span aria-hidden="true">ⓘ</span> {t('simpleJob.whenAutoShareHint')}
            </p>
          )}
          {isBackup && when === 'auto' && (
            <p
              id="simple-backup-auto-hint"
              className="sv-simple-job__hint"
              role="note"
              data-testid="simple-backup-auto-hint"
            >
              <span aria-hidden="true">ⓘ</span> {t('simpleJob.backupAutoHint')}
            </p>
          )}
          {when === 'auto' && (
            <div className="sv-simple-job__events">
              {EVENT_KEYS.map((key) => {
                // Review 2026-11-12 (2) #157: "jede Änderung" already wakes
                // the job for new and deleted files — shown as included. A
                // copy never deletes anything, so a deletion alone has
                // nothing to do there (a stored tick can still be removed).
                // Review 2026-11-12 #33: "abgleichen" does not pass a
                // deletion on either (the file comes back from the other
                // side), so a deletion alone has nothing to do there too.
                const covered = key !== 'changed' && form.events.changed;
                const deletesIgnored =
                  key === 'deleted' &&
                  (form.mode === 'copy' || form.mode === 'two-way') &&
                  !form.events.deleted;
                const hintId = covered
                  ? 'simple-event-covered-hint'
                  : deletesIgnored
                    ? form.mode === 'two-way'
                      ? 'simple-event-deleted-two-way-hint'
                      : 'simple-event-deleted-copy-hint'
                    : undefined;
                return (
                  <label key={key} className="sv-checkbox-label">
                    <input
                      type="checkbox"
                      data-testid={`simple-event-${key}`}
                      checked={form.events[key] || covered}
                      disabled={covered || deletesIgnored}
                      aria-describedby={describedBy(hintId, errors.events && 'simple-events-error')}
                      onChange={(e) => setEvent(key, e.target.checked)}
                    />
                    <span>{t(EVENT_LABEL[key])}</span>
                  </label>
                );
              })}
              {form.events.changed && (
                <p id="simple-event-covered-hint" className="sv-simple-job__hint">
                  {t('simpleJob.eventCoveredHint')}
                </p>
              )}
              {!form.events.changed && form.mode === 'copy' && !form.events.deleted && (
                <p id="simple-event-deleted-copy-hint" className="sv-simple-job__hint">
                  {t('simpleJob.eventDeletedCopyHint')}
                </p>
              )}
              {form.mode === 'two-way' && (
                <p id="simple-event-deleted-two-way-hint" className="sv-simple-job__hint">
                  {t('simpleJob.eventDeletedTwoWayHint')}
                </p>
              )}
              {errors.events && (
                <p id="simple-events-error" className="sv-error-text" role="alert">
                  {t(errors.events)}
                </p>
              )}
            </div>
          )}

          {/* Periodic */}
          <label className="sv-simple-job__radio">
            <input
              type="radio"
              name="simple-when"
              data-testid="simple-when-schedule"
              checked={when === 'schedule'}
              onChange={() => patchWhen('when', 'schedule')}
            />
            <span>{t('simpleJob.whenSchedule')}</span>
          </label>
          {when === 'schedule' && (
            <div className="sv-simple-job__schedule">
              <SchedulePicker cron={form.cron} onChange={(cron) => patchWhen('cron', cron)} />
              {errors.cron && (
                <p className="sv-error-text" role="alert">
                  {t(errors.cron)}
                </p>
              )}
            </div>
          )}

          {/* Manual */}
          <label className="sv-simple-job__radio">
            <input
              type="radio"
              name="simple-when"
              data-testid="simple-when-manual"
              checked={when === 'manual'}
              onChange={() => patchWhen('when', 'manual')}
            />
            <span>{t('simpleJob.whenManual')}</span>
          </label>
        </div>
      </div>

      {/* Advanced options */}
      <details className="sv-simple-job__advanced">
        <summary>{t('simpleJob.advanced')}</summary>
        <div className="sv-simple-job__advanced-body">
          <div className="sv-form-group">
            <label htmlFor="simple-include" className="sv-label">
              {t('simpleJob.filterInclude')}
            </label>
            <PatternListInput
              id="simple-include"
              value={form.include}
              placeholder={t('simpleJob.filterPlaceholder')}
              onChange={(list) => patch('include', list)}
            />
          </div>
          <div className="sv-form-group">
            <label htmlFor="simple-exclude" className="sv-label">
              {t('simpleJob.filterExclude')}
            </label>
            <PatternListInput
              id="simple-exclude"
              value={form.exclude}
              placeholder={t('simpleJob.filterPlaceholder')}
              onChange={(list) => patch('exclude', list)}
            />
          </div>
          {/* Both of these are meaningless for a Sicherung, and showing an
              inert control is the same lie the discarded filters were.
              — hidden files: a backup always contains them (see the
                `includeHidden: true` in simple-job-mapping's backup branch;
                the control reads "skip names starting with a dot", #50),
              — conflict strategy: a Sicherung writes a NEW dated artifact
                every run and never overwrites (invariant 2), so there is no
                conflict to have a strategy about (nor in copy / mirror,
                see below). */}
          {!isBackup && (
            <>
              {/* Review 2026-11-12 #50: says what it does — names starting
                  with a dot. Windows' hidden attribute is not read. */}
              <label className="sv-checkbox-label">
                <input
                  type="checkbox"
                  checked={!form.includeHidden}
                  aria-describedby="simple-skip-dotfiles-hint"
                  onChange={(e) => {
                    dotFilesTouchedRef.current = true;
                    patch('includeHidden', !e.target.checked);
                  }}
                />
                <span>{t('simpleJob.skipDotFiles')}</span>
              </label>
              <p id="simple-skip-dotfiles-hint" className="sv-simple-job__hint">
                {t('simpleJob.skipDotFilesHint')}
              </p>
              {/* Review 2026-11-12 #162: only a two-way job has conflicts —
                  Kopieren and Spiegeln always let the source win, and the
                  engine ignores the strategy there. Hidden, not reset:
                  form.conflict stays as stored, so a job round-trips. */}
              {/* (2) #48: in its place, what happens instead. */}
              {form.mode !== 'two-way' && (
                <p className="sv-simple-job__hint" data-testid="simple-conflict-oneway-hint">
                  {t('simpleJob.conflictOneWayHint')}
                </p>
              )}
              {form.mode === 'two-way' && (
                <div className="sv-form-group">
                  <label htmlFor="simple-conflict" className="sv-label">
                    {t('simpleJob.conflict')}
                  </label>
                  <select
                    id="simple-conflict"
                    className="sv-select"
                    value={form.conflict}
                    aria-describedby={
                      form.conflict === ConflictStrategy.Manual ? 'simple-conflict-hint' : undefined
                    }
                    onChange={(e) => patch('conflict', e.target.value as ConflictStrategy)}
                  >
                    {conflictOptions.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  {form.conflict === ConflictStrategy.Manual && (
                    <p id="simple-conflict-hint" className="sv-simple-job__hint">
                      {t('simpleJob.conflictManualHint')}
                    </p>
                  )}
                </div>
              )}
            </>
          )}
          {isBackup && <p className="sv-simple-job__hint">{t('simpleJob.backupFilterHint')}</p>}
        </div>
      </details>

      {/* Footer */}
      <div className="sv-simple-job__footer">
        <button
          type="button"
          className="sv-btn sv-btn--ghost"
          data-testid="simple-cancel"
          onClick={handleCancel}
        >
          {t('simpleJob.cancel')}
        </button>
        <div className="sv-simple-job__footer-right">
          {saveError && (
            <span className="sv-error-text" role="alert">
              {t(saveError)}
            </span>
          )}
          {partialSave !== null && (
            <span className="sv-error-text" role="alert" data-testid="simple-partial-save">
              <span aria-hidden="true">⚠</span>{' '}
              {t(
                partialSave === 'workflow'
                  ? 'simpleJob.partialSaveOldJob'
                  : 'simpleJob.partialSaveOldWorkflow',
              )}
            </span>
          )}
          {waitingForService && (
            <span id="simple-save-waiting" className="sv-simple-job__hint">
              <span aria-hidden="true">ⓘ</span> {t('simpleJob.saveNeedsService')}
            </span>
          )}
          <button
            type="button"
            className="sv-btn sv-btn--primary"
            data-testid="simple-save"
            onClick={() => void handleSave()}
            disabled={isSaving || waitingForService}
            aria-busy={isSaving}
            aria-describedby={waitingForService ? 'simple-save-waiting' : undefined}
          >
            {isSaving ? <span className="sv-spinner" aria-hidden="true" /> : null}
            {partialSave !== null ? t('simpleJob.retryDeleteOld') : t('simpleJob.save')}
          </button>
        </div>
      </div>

      {question && (
        <ConfirmDialog
          variant="danger"
          title={t(QUESTION_TEXT[question.kind].title)}
          message={t(QUESTION_TEXT[question.kind].message, {
            dest: question.dest,
            count: question.days ?? DEFAULT_UNDO_AGE_DAYS,
          })}
          confirmLabel={t(QUESTION_TEXT[question.kind].confirm)}
          cancelLabel={t('common.cancel')}
          onConfirm={() => answer(true)}
          onCancel={() => answer(false)}
        />
      )}

      <button
        type="button"
        className="sv-btn sv-btn--ghost sv-simple-job__advanced-link"
        data-testid="simple-advanced-link"
        onClick={() => void openAdvanced()}
      >
        ⋯ {t('simpleJob.advancedEditor')}
      </button>
    </section>
  );
}
