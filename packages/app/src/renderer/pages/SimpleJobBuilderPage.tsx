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

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConflictStrategy } from '@syncvault/core';
import type { Job } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { useNavigation } from '../context/NavigationContext.js';
import { SchedulePicker } from '../components/SchedulePicker.js';
import {
  applyTemplate,
  buildJobPayload,
  jobToSimpleForm,
  validateSimpleForm,
  SIMPLE_TEMPLATES,
  type SimpleJobForm,
  type SimpleMode,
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

export function SimpleJobBuilderPage(): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();
  const { navigate, params } = useNavigation();
  const jobId = params['jobId'];
  const isEditing = Boolean(jobId);

  const [step, setStep] = useState<'template' | 'form'>(isEditing ? 'form' : 'template');
  const [form, setForm] = useState<SimpleJobForm>(() => applyTemplate('custom'));
  const [errors, setErrors] = useState<Partial<Record<keyof SimpleJobForm, string>>>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const [isLoading, setIsLoading] = useState(isEditing);
  const [legacy, setLegacy] = useState(false);

  // -- Load existing job for editing ----------------------------------------
  useEffect(() => {
    if (!jobId) return;
    let cancelled = false;
    api
      .fetchJob(jobId)
      .then((job: Job) => {
        if (cancelled) return;
        const f = jobToSimpleForm(job);
        if (f) setForm(f.sources.length > 0 ? f : { ...f, sources: [''] });
        else setLegacy(true);
      })
      .catch(() => {
        /* job not found / service down — keep empty form */
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [jobId, api]);

  // -- Template selection ---------------------------------------------------
  const selectTemplate = useCallback((id: string) => {
    const f = applyTemplate(id);
    setForm(f.sources.length > 0 ? f : { ...f, sources: [''] });
    setStep('form');
  }, []);

  // -- Form mutation helpers ------------------------------------------------
  const patch = useCallback(<K extends keyof SimpleJobForm>(key: K, value: SimpleJobForm[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setIsDirty(true);
    setSaveError(null);
  }, []);

  const setEvent = useCallback((key: keyof TriggerEvents, value: boolean) => {
    setForm((prev) => ({ ...prev, events: { ...prev.events, [key]: value } }));
    setIsDirty(true);
  }, []);

  const setSource = useCallback((idx: number, value: string) => {
    setForm((prev) => {
      const sources = [...prev.sources];
      sources[idx] = value;
      return { ...prev, sources };
    });
    setIsDirty(true);
  }, []);

  const addSource = useCallback(() => {
    setForm((prev) => ({ ...prev, sources: [...prev.sources, ''] }));
    setIsDirty(true);
  }, []);

  const removeSource = useCallback((idx: number) => {
    setForm((prev) => ({ ...prev, sources: prev.sources.filter((_, i) => i !== idx) }));
    setIsDirty(true);
  }, []);

  // -- Save -----------------------------------------------------------------
  const handleSave = useCallback(async () => {
    const validation = validateSimpleForm(form);
    setErrors(validation);
    if (Object.keys(validation).length > 0) return;

    setIsSaving(true);
    setSaveError(null);
    try {
      const result = buildJobPayload(form);
      if (result.kind === 'job') {
        if (isEditing && jobId) await api.updateJob(jobId, result.payload);
        else await api.createJob(result.payload);
      } else {
        await api.createWorkflow(result.payload);
      }
      navigate('jobs');
    } catch {
      setSaveError('simpleJob.error.save');
    } finally {
      setIsSaving(false);
    }
  }, [form, isEditing, jobId, api, navigate]);

  const handleCancel = useCallback(() => navigate('jobs'), [navigate]);

  const openAdvanced = useCallback(() => {
    if (isDirty && !window.confirm(t('simpleJob.advancedEditorConfirm'))) return;
    navigate('job-editor', jobId ? { jobId, advanced: '1' } : { advanced: '1' });
  }, [isDirty, t, navigate, jobId]);

  const browseSource = useCallback(
    async (idx: number) => {
      const dir = await pickFolder();
      if (dir) setSource(idx, dir);
    },
    [setSource],
  );

  const browseDestination = useCallback(async () => {
    const dir = await pickFolder();
    if (dir) patch('destination', dir);
  }, [patch]);

  const csvToList = (s: string): string[] =>
    s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);

  const title = isEditing ? t('simpleJob.titleEdit') : t('simpleJob.titleNew');
  const isBackup = form.mode === 'backup';

  const conflictOptions = useMemo(
    () => [
      { value: ConflictStrategy.NewerWins, label: t('simpleJob.conflictNewer') },
      { value: ConflictStrategy.SourceWins, label: t('simpleJob.conflictSource') },
      { value: ConflictStrategy.Manual, label: t('simpleJob.conflictManual') },
    ],
    [t],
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
          <button type="button" className="sv-btn sv-btn--primary" onClick={openAdvanced}>
            {t('simpleJob.openInAdvanced')}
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
  return (
    <section className="sv-page sv-simple-job" data-testid="simple-job-builder">
      <h2 className="sv-page__title">{title}</h2>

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
          onChange={(e) => patch('name', e.target.value)}
          aria-invalid={Boolean(errors.name)}
        />
        {errors.name && (
          <p className="sv-error-text" role="alert">
            {t(errors.name)}
          </p>
        )}
      </div>

      {/* WENN — sources */}
      <div className="sv-simple-job__clause">
        <span className="sv-simple-job__marker">{t('simpleJob.when')}</span>
        <div className="sv-simple-job__clause-body">
          <p className="sv-simple-job__intro">{t('simpleJob.whenIntro')}</p>
          <ul className="sv-simple-job__folders">
            {form.sources.map((src, idx) => (
              <li key={idx} className="sv-simple-job__folder-row">
                <input
                  data-testid={`simple-source-${idx}`}
                  type="text"
                  className="sv-input"
                  value={src}
                  placeholder="C:\\…"
                  aria-label={`${t('simpleJob.when')} ${idx + 1}`}
                  onChange={(e) => setSource(idx, e.target.value)}
                />
                <button
                  type="button"
                  className="sv-btn sv-btn--ghost"
                  onClick={() => void browseSource(idx)}
                >
                  {t('simpleJob.browse')}
                </button>
                {form.sources.length > 1 && (
                  <button
                    type="button"
                    className="sv-btn sv-btn--icon sv-btn--danger"
                    aria-label={t('simpleJob.removeFolder')}
                    onClick={() => removeSource(idx)}
                  >
                    ×
                  </button>
                )}
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="sv-btn sv-btn--ghost sv-simple-job__add"
            data-testid="simple-add-source"
            onClick={addSource}
          >
            + {t('simpleJob.addFolder')}
          </button>
          {errors.sources && (
            <p className="sv-error-text" role="alert">
              {t(errors.sources)}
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
                  onChange={() => patch('mode', m)}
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
          <p className="sv-simple-job__intro">
            {isBackup ? t('simpleJob.backupDestIntro') : t('simpleJob.destIntro')}
          </p>
          <div className="sv-simple-job__folder-row">
            <input
              data-testid="simple-destination"
              type="text"
              className="sv-input"
              value={form.destination}
              placeholder="D:\\…"
              aria-label={t('simpleJob.destIntro')}
              onChange={(e) => patch('destination', e.target.value)}
              aria-invalid={Boolean(errors.destination)}
            />
            <button
              type="button"
              className="sv-btn sv-btn--ghost"
              onClick={() => void browseDestination()}
            >
              {t('simpleJob.browse')}
            </button>
          </div>
          {errors.destination && (
            <p className="sv-error-text" role="alert">
              {t(errors.destination)}
            </p>
          )}
        </div>
      </div>

      {/* WANN — trigger conditions */}
      <div className="sv-simple-job__clause">
        <span className="sv-simple-job__marker">{t('simpleJob.trigger')}</span>
        <div
          className="sv-simple-job__clause-body"
          role="radiogroup"
          aria-label={t('simpleJob.trigger')}
        >
          {/* Automatic */}
          <label className="sv-simple-job__radio">
            <input
              type="radio"
              name="simple-when"
              data-testid="simple-when-auto"
              checked={form.when === 'auto'}
              onChange={() => patch('when', 'auto')}
            />
            <span>{t('simpleJob.whenAuto')}</span>
          </label>
          {form.when === 'auto' && (
            <div className="sv-simple-job__events">
              {EVENT_KEYS.map((key) => (
                <label key={key} className="sv-checkbox-label">
                  <input
                    type="checkbox"
                    data-testid={`simple-event-${key}`}
                    checked={form.events[key]}
                    onChange={(e) => setEvent(key, e.target.checked)}
                  />
                  <span>{t(EVENT_LABEL[key])}</span>
                </label>
              ))}
              {errors.events && (
                <p className="sv-error-text" role="alert">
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
              checked={form.when === 'schedule'}
              onChange={() => patch('when', 'schedule')}
            />
            <span>{t('simpleJob.whenSchedule')}</span>
          </label>
          {form.when === 'schedule' && (
            <div className="sv-simple-job__schedule">
              <SchedulePicker cron={form.cron} onChange={(cron) => patch('cron', cron)} />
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
              checked={form.when === 'manual'}
              onChange={() => patch('when', 'manual')}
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
            <input
              id="simple-include"
              type="text"
              className="sv-input"
              value={form.include.join(', ')}
              placeholder={t('simpleJob.filterPlaceholder')}
              onChange={(e) => patch('include', csvToList(e.target.value))}
            />
          </div>
          <div className="sv-form-group">
            <label htmlFor="simple-exclude" className="sv-label">
              {t('simpleJob.filterExclude')}
            </label>
            <input
              id="simple-exclude"
              type="text"
              className="sv-input"
              value={form.exclude.join(', ')}
              placeholder={t('simpleJob.filterPlaceholder')}
              onChange={(e) => patch('exclude', csvToList(e.target.value))}
            />
          </div>
          <label className="sv-checkbox-label">
            <input
              type="checkbox"
              checked={form.includeHidden}
              onChange={(e) => patch('includeHidden', e.target.checked)}
            />
            <span>{t('simpleJob.includeHidden')}</span>
          </label>
          <div className="sv-form-group">
            <label htmlFor="simple-conflict" className="sv-label">
              {t('simpleJob.conflict')}
            </label>
            <select
              id="simple-conflict"
              className="sv-select"
              value={form.conflict}
              onChange={(e) => patch('conflict', e.target.value as ConflictStrategy)}
            >
              {conflictOptions.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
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
          <button
            type="button"
            className="sv-btn sv-btn--primary"
            data-testid="simple-save"
            onClick={() => void handleSave()}
            disabled={isSaving}
            aria-busy={isSaving}
          >
            {isSaving ? <span className="sv-spinner" aria-hidden="true" /> : null}
            {t('simpleJob.save')}
          </button>
        </div>
      </div>

      <button
        type="button"
        className="sv-btn sv-btn--ghost sv-simple-job__advanced-link"
        data-testid="simple-advanced-link"
        onClick={openAdvanced}
      >
        ⋯ {t('simpleJob.advancedEditor')}
      </button>
    </section>
  );
}
