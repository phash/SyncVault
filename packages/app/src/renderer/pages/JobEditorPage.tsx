// ---------------------------------------------------------------------------
// SyncVault — Job Editor Page (5-step wizard)
// ---------------------------------------------------------------------------
// Step 1: Job Type & Name
// Step 2: Source & Destination
// Step 3: Trigger configuration
// Step 4: Filters & Options
// Step 5: Summary & Save
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FileFilter, Job, JobOptions, Location, Trigger } from '@syncvault/core';
import { ConflictStrategy, JobType, TriggerType } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { SchedulePicker } from '../components/SchedulePicker.js';
import { useNavigation } from '../context/NavigationContext.js';
import { Toast } from '../components/ui/Toast.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const TOTAL_STEPS = 5;

// ---------------------------------------------------------------------------
// Form state type
// ---------------------------------------------------------------------------

interface JobFormState {
  name: string;
  description: string;
  type: JobType | null;
  source: Location;
  destination: Location;
  triggers: Trigger[];
  filters: FileFilter;
  options: JobOptions;
}

function defaultFormState(): JobFormState {
  return {
    name: '',
    description: '',
    type: null,
    source: { type: 'local', path: '' },
    destination: { type: 'local', path: '' },
    triggers: [{ type: TriggerType.Manual }],
    filters: {
      include: [],
      exclude: [],
      includeHidden: false,
    },
    options: {
      conflictStrategy: ConflictStrategy.NewerWins,
      retryCount: 3,
      retryDelayMs: 5000,
      versionBackup: false,
      deleteOrphans: false,
    },
  };
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

interface StepErrors {
  [field: string]: string;
}

function validateStep1(form: JobFormState, t: (key: string) => string): StepErrors {
  const errors: StepErrors = {};
  if (!form.name.trim()) errors['name'] = t('jobEditor.validation.nameRequired');
  if (!form.type) errors['type'] = t('jobEditor.validation.typeRequired');
  return errors;
}

function validateStep2(form: JobFormState, t: (key: string) => string): StepErrors {
  const errors: StepErrors = {};
  if (form.source.type === 'local' && !form.source.path.trim()) {
    errors['source'] = t('jobEditor.validation.sourceRequired');
  }
  if (form.destination.type === 'local' && !form.destination.path.trim()) {
    errors['destination'] = t('jobEditor.validation.destinationRequired');
  }
  return errors;
}

function validateStep3(form: JobFormState, t: (key: string) => string): StepErrors {
  const errors: StepErrors = {};
  if (form.triggers.length === 0) {
    errors['triggers'] = t('jobEditor.validation.triggerRequired');
  }
  return errors;
}

// Steps 4 and 5 have no mandatory validation
function validateStep4(): StepErrors {
  return {};
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface JobEditorPageProps {
  jobId?: string;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function JobEditorPage({ jobId: propJobId }: JobEditorPageProps): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();
  const { navigate, params } = useNavigation();

  // jobId may come from props or from navigation params
  const jobId = propJobId ?? params['jobId'];
  const isEditMode = Boolean(jobId);

  // -- State ----------------------------------------------------------------

  const [step, setStep] = useState(1);
  const [form, setForm] = useState<JobFormState>(defaultFormState);
  const [errors, setErrors] = useState<StepErrors>({});
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  /** A failed save, shown until dismissed. See the catch in `handleSave`. */
  const [saveError, setSaveError] = useState<string | null>(null);

  // -- Load existing job for editing ----------------------------------------

  useEffect(() => {
    if (!jobId) return;
    setLoading(true);
    api
      .fetchJob(jobId)
      .then((job: Job) => {
        setForm({
          name: job.name,
          description: job.description,
          type: job.type,
          source: job.source,
          destination: job.destination,
          triggers: job.triggers,
          filters: job.filters,
          options: job.options,
        });
      })
      .catch(() => {
        // Job not found or service unavailable — start fresh
      })
      .finally(() => setLoading(false));
  }, [jobId, api]);

  // -- Patch form helper ----------------------------------------------------

  const patch = useCallback(<K extends keyof JobFormState>(key: K, value: JobFormState[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  }, []);

  // -- Step validation & navigation -----------------------------------------

  const validators = useMemo(
    () => [
      () => validateStep1(form, t),
      () => validateStep2(form, t),
      () => validateStep3(form, t),
      () => validateStep4(),
      () => ({}), // step 5 — summary
    ],
    [form, t],
  );

  const handleNext = useCallback(() => {
    const validator = validators[step - 1];
    if (!validator) return;
    const stepErrors = validator();
    setErrors(stepErrors);
    if (Object.keys(stepErrors).length === 0 && step < TOTAL_STEPS) {
      setStep((s) => s + 1);
    }
  }, [step, validators]);

  const handleBack = useCallback(() => {
    setErrors({});
    setStep((s) => Math.max(1, s - 1));
  }, []);

  const handleCancel = useCallback(() => {
    navigate('jobs');
  }, [navigate]);

  // -- Save -----------------------------------------------------------------

  const handleSave = useCallback(async () => {
    if (!form.type) return;
    setSaving(true);
    try {
      const payload = {
        name: form.name,
        description: form.description,
        type: form.type,
        source: form.source,
        destination: form.destination,
        triggers: form.triggers,
        filters: form.filters,
        options: form.options,
      };

      if (isEditMode && jobId) {
        await api.updateJob(jobId, payload);
      } else {
        await api.createJob(payload);
      }
      navigate('jobs');
    } catch {
      // NOT silent. On success this navigates away; on failure it used to do
      // nothing at all, so the page simply sat there and the user left
      // believing the job existed. For a backup tool that means no backups,
      // discovered whenever they next look — which is exactly the class of
      // failure this product ranks below a loud error.
      setSaveError(t('jobEditor.saveFailed'));
    } finally {
      setSaving(false);
    }
  }, [form, isEditMode, jobId, api, navigate, t]);

  // -- Location updater helper ----------------------------------------------

  const updateLocation = useCallback(
    (target: 'source' | 'destination', field: string, value: string | number | boolean) => {
      setForm((prev) => ({
        ...prev,
        [target]: { ...prev[target], [field]: value },
      }));
    },
    [],
  );

  const setLocationType = useCallback(
    (target: 'source' | 'destination', locType: 'local' | 'ftp' | 'sftp') => {
      if (locType === 'local') {
        patch(target, { type: 'local', path: '' });
      } else if (locType === 'ftp') {
        patch(target, {
          type: 'ftp',
          host: '',
          port: 21,
          username: '',
          password: '',
          path: '/',
          secure: false,
        });
      } else {
        patch(target, {
          type: 'sftp',
          host: '',
          port: 22,
          username: '',
          path: '/',
        });
      }
    },
    [patch],
  );

  // -- Render ---------------------------------------------------------------

  if (loading) {
    return (
      <section className="sv-page sv-page--job-editor" aria-busy="true">
        <div aria-live="polite" role="status">
          <p className="sv-loading">
            <span className="sv-spinner" aria-hidden="true" />
            {t('common.loading')}
          </p>
        </div>
      </section>
    );
  }

  return (
    <section className="sv-page sv-page--job-editor">
      <h2 className="sv-page__title">
        {isEditMode ? t('jobEditor.titleEdit') : t('jobEditor.title')}
      </h2>

      {/* ── Step Indicator ──────────────────────────────────────────── */}
      <nav
        className="sv-step-indicator"
        aria-label={t('jobEditor.step', { current: step, total: TOTAL_STEPS })}
      >
        <ol className="sv-step-indicator__list">
          {[1, 2, 3, 4, 5].map((s) => {
            const stepTitles = [
              t('jobEditor.step1.title'),
              t('jobEditor.step2.title'),
              t('jobEditor.step3.title'),
              t('jobEditor.step4.title'),
              t('jobEditor.step5.title'),
            ];
            return (
              <li
                key={s}
                className={`sv-step-indicator__step ${s === step ? 'sv-step-indicator__step--active' : ''} ${s < step ? 'sv-step-indicator__step--done' : ''}`}
                aria-current={s === step ? 'step' : undefined}
              >
                <span className="sv-step-indicator__number" aria-hidden="true">
                  {s < step ? '\u2713' : s}
                </span>
                <span className="sv-step-indicator__label">{stepTitles[s - 1]}</span>
              </li>
            );
          })}
        </ol>
      </nav>

      {/* N2 (audit v0.4.2 re-review): warn when a loaded job uses a
          non-local adapter. The B2 API gate rejects any save that keeps a
          non-local source/destination, so silently prefilling the FTP/SFTP
          form with the stored credentials would funnel the user into a
          400 at the next click. The banner names the blocker + links the
          resolution (switch to local or delete the job). */}
      {(form.source.type !== 'local' || form.destination.type !== 'local') && (
        <div
          role="alert"
          className="sv-status-message sv-status-message--warning"
          style={{ margin: 'var(--sv-space-3)' }}
          data-testid="legacy-adapter-banner"
        >
          <span aria-hidden="true">⚠</span> {t('jobEditor.legacyAdapterWarning')}
        </div>
      )}

      {/* ── Step Content ────────────────────────────────────────────── */}
      <div
        className="sv-wizard-content"
        role="group"
        aria-label={t('jobEditor.step', { current: step, total: TOTAL_STEPS })}
      >
        {step === 1 && <Step1JobType form={form} patch={patch} errors={errors} />}
        {step === 2 && (
          <Step2SourceDest
            form={form}
            updateLocation={updateLocation}
            setLocationType={setLocationType}
            errors={errors}
          />
        )}
        {step === 3 && <Step3Trigger form={form} setForm={setForm} errors={errors} />}
        {step === 4 && <Step4Filters form={form} patch={patch} setForm={setForm} />}
        {step === 5 && <Step5Summary form={form} />}
      </div>

      {/* A failed save is announced right above the buttons that triggered
          it. `Toast` carries role="alert" + aria-live="assertive". */}
      {saveError !== null && (
        <div style={{ marginBottom: 'var(--sv-space-4)' }} data-testid="job-editor-save-error">
          <Toast
            message={saveError}
            type="error"
            onClose={() => setSaveError(null)}
            closeLabel={t('common.close')}
          />
        </div>
      )}

      {/* ── Navigation Buttons ──────────────────────────────────────── */}
      <div className="sv-wizard-nav" role="navigation" aria-label="Wizard navigation">
        {/* TODO: replace with <Button> from design system */}
        <button type="button" className="sv-btn sv-btn--secondary" onClick={handleCancel}>
          {t('jobEditor.cancel')}
        </button>

        <div className="sv-wizard-nav__right">
          {step > 1 && (
            <button type="button" className="sv-btn sv-btn--secondary" onClick={handleBack}>
              {t('jobEditor.back')}
            </button>
          )}

          {step < TOTAL_STEPS ? (
            <button type="button" className="sv-btn sv-btn--primary" onClick={handleNext}>
              {t('jobEditor.next')}
            </button>
          ) : (
            <button
              type="button"
              className="sv-btn sv-btn--primary"
              onClick={() => void handleSave()}
              disabled={saving}
              aria-busy={saving}
            >
              {saving ? t('common.loading') : t('jobEditor.save')}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

// ===========================================================================
// STEP SUB-COMPONENTS
// ===========================================================================

// ---------------------------------------------------------------------------
// Step 1: Job Type & Name
// ---------------------------------------------------------------------------

interface Step1Props {
  form: JobFormState;
  patch: <K extends keyof JobFormState>(key: K, value: JobFormState[K]) => void;
  errors: StepErrors;
}

function Step1JobType({ form, patch, errors }: Step1Props): React.JSX.Element {
  const { t } = useTranslation();

  const typeOptions: { value: JobType; label: string; desc: string }[] = [
    {
      value: JobType.Backup,
      label: t('jobEditor.step1.backup'),
      desc: t('jobEditor.step1.backupDesc'),
    },
    {
      value: JobType.SyncOne,
      label: t('jobEditor.step1.syncOne'),
      desc: t('jobEditor.step1.syncOneDesc'),
    },
    {
      value: JobType.SyncTwo,
      label: t('jobEditor.step1.syncTwo'),
      desc: t('jobEditor.step1.syncTwoDesc'),
    },
  ];

  return (
    <fieldset className="sv-wizard-step">
      <legend className="sv-wizard-step__title">{t('jobEditor.step1.title')}</legend>
      <p className="sv-wizard-step__desc">{t('jobEditor.step1.description')}</p>

      {/* Job name */}
      <div className="sv-form-group">
        <label htmlFor="job-name" className="sv-label">
          {t('jobEditor.step1.jobName')}
        </label>
        {/* TODO: replace with <Input> from design system */}
        <input
          id="job-name"
          type="text"
          className="sv-input"
          value={form.name}
          onChange={(e) => patch('name', e.target.value)}
          placeholder={t('jobEditor.step1.jobNamePlaceholder')}
          aria-required="true"
          aria-invalid={Boolean(errors['name'])}
          aria-describedby={errors['name'] ? 'job-name-error' : undefined}
        />
        {errors['name'] && (
          <p id="job-name-error" className="sv-error-text" role="alert">
            {errors['name']}
          </p>
        )}
      </div>

      {/* Job description */}
      <div className="sv-form-group">
        <label htmlFor="job-description" className="sv-label">
          {t('jobEditor.step1.jobDescription')}
        </label>
        <textarea
          id="job-description"
          className="sv-input sv-textarea"
          value={form.description}
          onChange={(e) => patch('description', e.target.value)}
          placeholder={t('jobEditor.step1.jobDescriptionPlaceholder')}
          rows={3}
        />
      </div>

      {/* Job type selection */}
      <div className="sv-form-group" role="radiogroup" aria-label={t('jobEditor.step1.title')}>
        {typeOptions.map((opt) => (
          <label
            key={opt.value}
            className={`sv-type-card ${form.type === opt.value ? 'sv-type-card--selected' : ''}`}
          >
            <input
              type="radio"
              name="job-type"
              className="sv-sr-only"
              value={opt.value}
              checked={form.type === opt.value}
              onChange={() => patch('type', opt.value)}
              aria-describedby={`type-desc-${opt.value}`}
            />
            <span className="sv-type-card__label">{opt.label}</span>
            <span className="sv-type-card__desc" id={`type-desc-${opt.value}`}>
              {opt.desc}
            </span>
          </label>
        ))}
        {errors['type'] && (
          <p className="sv-error-text" role="alert">
            {errors['type']}
          </p>
        )}
      </div>
    </fieldset>
  );
}

// ---------------------------------------------------------------------------
// Step 2: Source & Destination
// ---------------------------------------------------------------------------

interface Step2Props {
  form: JobFormState;
  updateLocation: (
    target: 'source' | 'destination',
    field: string,
    value: string | number | boolean,
  ) => void;
  setLocationType: (target: 'source' | 'destination', locType: 'local' | 'ftp' | 'sftp') => void;
  errors: StepErrors;
}

function Step2SourceDest({
  form,
  updateLocation,
  setLocationType,
  errors,
}: Step2Props): React.JSX.Element {
  const { t } = useTranslation();

  return (
    <fieldset className="sv-wizard-step">
      <legend className="sv-wizard-step__title">{t('jobEditor.step2.title')}</legend>
      <p className="sv-wizard-step__desc">{t('jobEditor.step2.description')}</p>

      {(['source', 'destination'] as const).map((target) => {
        const loc = form[target];
        return (
          <div key={target} className="sv-form-section">
            <h4 className="sv-form-section__title">{t(`jobEditor.step2.${target}`)}</h4>

            {/* Location type selector */}
            <div className="sv-form-group">
              {/* TODO: replace with <Select> from design system */}
              {/* B2 (audit v0.4.2): FTP/SFTP options hidden — the adapters
                   exist but are not yet wired into the sync engine. The
                   service also rejects non-local jobs with a 400 to close
                   the save-then-fail-at-run trap. */}
              <select
                className="sv-select"
                value={loc.type}
                onChange={(e) =>
                  setLocationType(target, e.target.value as 'local' | 'ftp' | 'sftp')
                }
                aria-label={`${t(`jobEditor.step2.${target}`)} type`}
              >
                <option value="local">{t('jobEditor.step2.local')}</option>
                {/* Legacy jobs that already have a non-local type still show
                    it here (to avoid a ghost "local" selection that hides
                    the real config), but new jobs can only pick local. */}
                {loc.type === 'ftp' && <option value="ftp">{t('jobEditor.step2.ftp')}</option>}
                {loc.type === 'sftp' && <option value="sftp">{t('jobEditor.step2.sftp')}</option>}
              </select>
            </div>

            {/* Local path */}
            {loc.type === 'local' && (
              <div className="sv-form-group">
                <label htmlFor={`${target}-path`} className="sv-label">
                  {t('jobEditor.step2.path')}
                </label>
                <div className="sv-input-group">
                  <input
                    id={`${target}-path`}
                    type="text"
                    className="sv-input"
                    value={loc.path}
                    onChange={(e) => updateLocation(target, 'path', e.target.value)}
                    aria-required="true"
                    aria-invalid={Boolean(errors[target])}
                  />
                  <button
                    type="button"
                    className="sv-btn sv-btn--secondary"
                    aria-label={t('jobEditor.step2.browse')}
                  >
                    {t('jobEditor.step2.browse')}
                  </button>
                </div>
                {errors[target] && (
                  <p className="sv-error-text" role="alert">
                    {errors[target]}
                  </p>
                )}
              </div>
            )}

            {/* FTP fields */}
            {loc.type === 'ftp' && (
              <>
                <div className="sv-form-row">
                  <div className="sv-form-group sv-form-group--grow">
                    <label htmlFor={`${target}-host`} className="sv-label">
                      {t('jobEditor.step2.host')}
                    </label>
                    <input
                      id={`${target}-host`}
                      type="text"
                      className="sv-input"
                      value={loc.host}
                      onChange={(e) => updateLocation(target, 'host', e.target.value)}
                      aria-required="true"
                    />
                  </div>
                  <div className="sv-form-group">
                    <label htmlFor={`${target}-port`} className="sv-label">
                      {t('jobEditor.step2.port')}
                    </label>
                    <input
                      id={`${target}-port`}
                      type="number"
                      className="sv-input sv-input--narrow"
                      value={loc.port}
                      onChange={(e) =>
                        updateLocation(target, 'port', parseInt(e.target.value, 10) || 21)
                      }
                    />
                  </div>
                </div>
                <div className="sv-form-row">
                  <div className="sv-form-group sv-form-group--grow">
                    <label htmlFor={`${target}-user`} className="sv-label">
                      {t('jobEditor.step2.username')}
                    </label>
                    <input
                      id={`${target}-user`}
                      type="text"
                      className="sv-input"
                      value={loc.username}
                      onChange={(e) => updateLocation(target, 'username', e.target.value)}
                    />
                  </div>
                  <div className="sv-form-group sv-form-group--grow">
                    <label htmlFor={`${target}-pass`} className="sv-label">
                      {t('jobEditor.step2.password')}
                    </label>
                    <input
                      id={`${target}-pass`}
                      type="password"
                      className="sv-input"
                      value={loc.password}
                      onChange={(e) => updateLocation(target, 'password', e.target.value)}
                    />
                  </div>
                </div>
                <div className="sv-form-group">
                  <label htmlFor={`${target}-ftp-path`} className="sv-label">
                    {t('jobEditor.step2.path')}
                  </label>
                  <input
                    id={`${target}-ftp-path`}
                    type="text"
                    className="sv-input"
                    value={loc.path}
                    onChange={(e) => updateLocation(target, 'path', e.target.value)}
                  />
                </div>
                <div className="sv-form-group">
                  {/* TODO: replace with <Checkbox> from design system */}
                  <label className="sv-checkbox-label">
                    <input
                      type="checkbox"
                      checked={loc.secure}
                      onChange={(e) => updateLocation(target, 'secure', e.target.checked)}
                    />
                    <span>{t('jobEditor.step2.secure')}</span>
                  </label>
                </div>
              </>
            )}

            {/* SFTP fields */}
            {loc.type === 'sftp' && (
              <>
                <div className="sv-form-row">
                  <div className="sv-form-group sv-form-group--grow">
                    <label htmlFor={`${target}-sftp-host`} className="sv-label">
                      {t('jobEditor.step2.host')}
                    </label>
                    <input
                      id={`${target}-sftp-host`}
                      type="text"
                      className="sv-input"
                      value={loc.host}
                      onChange={(e) => updateLocation(target, 'host', e.target.value)}
                      aria-required="true"
                    />
                  </div>
                  <div className="sv-form-group">
                    <label htmlFor={`${target}-sftp-port`} className="sv-label">
                      {t('jobEditor.step2.port')}
                    </label>
                    <input
                      id={`${target}-sftp-port`}
                      type="number"
                      className="sv-input sv-input--narrow"
                      value={loc.port}
                      onChange={(e) =>
                        updateLocation(target, 'port', parseInt(e.target.value, 10) || 22)
                      }
                    />
                  </div>
                </div>
                <div className="sv-form-group">
                  <label htmlFor={`${target}-sftp-user`} className="sv-label">
                    {t('jobEditor.step2.username')}
                  </label>
                  <input
                    id={`${target}-sftp-user`}
                    type="text"
                    className="sv-input"
                    value={loc.username}
                    onChange={(e) => updateLocation(target, 'username', e.target.value)}
                  />
                </div>
                <div className="sv-form-group">
                  <label htmlFor={`${target}-sftp-path`} className="sv-label">
                    {t('jobEditor.step2.path')}
                  </label>
                  <input
                    id={`${target}-sftp-path`}
                    type="text"
                    className="sv-input"
                    value={loc.path}
                    onChange={(e) => updateLocation(target, 'path', e.target.value)}
                  />
                </div>
              </>
            )}
          </div>
        );
      })}
    </fieldset>
  );
}

// ---------------------------------------------------------------------------
// Step 3: Trigger
// ---------------------------------------------------------------------------

interface Step3Props {
  form: JobFormState;
  setForm: React.Dispatch<React.SetStateAction<JobFormState>>;
  errors: StepErrors;
}

function Step3Trigger({ form, setForm, errors }: Step3Props): React.JSX.Element {
  const { t } = useTranslation();

  const triggerTypes: { value: TriggerType; label: string }[] = [
    { value: TriggerType.Schedule, label: t('jobEditor.step3.schedule') },
    { value: TriggerType.FileWatcher, label: t('jobEditor.step3.fileWatcher') },
    { value: TriggerType.DriveConnect, label: t('jobEditor.step3.driveConnect') },
    { value: TriggerType.SystemStart, label: t('jobEditor.step3.systemStart') },
    { value: TriggerType.Manual, label: t('jobEditor.step3.manual') },
  ];

  const activeTriggerTypes = new Set(form.triggers.map((tr) => tr.type));

  const toggleTrigger = (type: TriggerType) => {
    setForm((prev) => {
      if (activeTriggerTypes.has(type)) {
        return {
          ...prev,
          triggers: prev.triggers.filter((tr) => tr.type !== type),
        };
      }
      let newTrigger: Trigger;
      if (type === TriggerType.Schedule) {
        newTrigger = { type: TriggerType.Schedule, cron: '0 2 * * *' };
      } else if (type === TriggerType.FileWatcher) {
        newTrigger = { type: TriggerType.FileWatcher, debounceMs: 1000 };
      } else if (type === TriggerType.FileAdded) {
        newTrigger = { type: TriggerType.FileAdded };
      } else if (type === TriggerType.FileDeleted) {
        newTrigger = { type: TriggerType.FileDeleted };
      } else if (type === TriggerType.DriveConnect) {
        newTrigger = { type: TriggerType.DriveConnect };
      } else if (type === TriggerType.SystemStart) {
        newTrigger = { type: TriggerType.SystemStart };
      } else {
        newTrigger = { type: TriggerType.Manual };
      }
      return { ...prev, triggers: [...prev.triggers, newTrigger] };
    });
  };

  const updateScheduleCron = (cron: string) => {
    setForm((prev) => ({
      ...prev,
      triggers: prev.triggers.map((tr) =>
        tr.type === TriggerType.Schedule ? { ...tr, cron } : tr,
      ),
    }));
  };

  const updateFileWatcherDebounce = (debounceMs: number) => {
    setForm((prev) => ({
      ...prev,
      triggers: prev.triggers.map((tr) =>
        tr.type === TriggerType.FileWatcher ? { ...tr, debounceMs } : tr,
      ),
    }));
  };

  return (
    <fieldset className="sv-wizard-step">
      <legend className="sv-wizard-step__title">{t('jobEditor.step3.title')}</legend>
      <p className="sv-wizard-step__desc">{t('jobEditor.step3.description')}</p>

      <div className="sv-trigger-list" role="group" aria-label={t('jobEditor.step3.title')}>
        {triggerTypes.map((opt) => {
          const isActive = activeTriggerTypes.has(opt.value);
          const trigger = form.triggers.find((tr) => tr.type === opt.value);
          const scheduleTrigger =
            trigger !== undefined && trigger.type === TriggerType.Schedule ? trigger : undefined;
          const fileWatcherTrigger =
            trigger !== undefined && trigger.type === TriggerType.FileWatcher ? trigger : undefined;

          return (
            <div key={opt.value} className="sv-trigger-item">
              {/* TODO: replace with <Checkbox> from design system */}
              <label className="sv-checkbox-label">
                <input
                  type="checkbox"
                  checked={isActive}
                  onChange={() => toggleTrigger(opt.value)}
                />
                <span>{opt.label}</span>
              </label>

              {/* Extra fields for schedule trigger */}
              {isActive && scheduleTrigger && (
                <div className="sv-trigger-detail">
                  <SchedulePicker
                    cron={scheduleTrigger.cron ?? '0 2 * * *'}
                    onChange={updateScheduleCron}
                  />
                </div>
              )}

              {/* Extra fields for file watcher trigger */}
              {isActive && fileWatcherTrigger && (
                <div className="sv-trigger-detail">
                  <label htmlFor="debounce-ms" className="sv-label">
                    {t('jobEditor.step3.debounce')}
                  </label>
                  <input
                    id="debounce-ms"
                    type="number"
                    className="sv-input sv-input--narrow"
                    value={fileWatcherTrigger.debounceMs ?? 1000}
                    onChange={(e) =>
                      updateFileWatcherDebounce(parseInt(e.target.value, 10) || 1000)
                    }
                    aria-describedby="debounce-help"
                    min={0}
                  />
                  <p id="debounce-help" className="sv-help-text">
                    {t('jobEditor.step3.debounceHelp')}
                  </p>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {errors['triggers'] && (
        <p className="sv-error-text" role="alert">
          {errors['triggers']}
        </p>
      )}
    </fieldset>
  );
}

// ---------------------------------------------------------------------------
// Step 4: Filters & Options
// ---------------------------------------------------------------------------

interface Step4Props {
  form: JobFormState;
  patch: <K extends keyof JobFormState>(key: K, value: JobFormState[K]) => void;
  setForm: React.Dispatch<React.SetStateAction<JobFormState>>;
}

function Step4Filters({ form, setForm }: Step4Props): React.JSX.Element {
  const { t } = useTranslation();

  const updateFilter = (field: keyof FileFilter, value: FileFilter[keyof FileFilter]) => {
    setForm((prev) => ({
      ...prev,
      filters: { ...prev.filters, [field]: value },
    }));
  };

  const updateOption = (field: keyof JobOptions, value: JobOptions[keyof JobOptions]) => {
    setForm((prev) => ({
      ...prev,
      options: { ...prev.options, [field]: value },
    }));
  };

  return (
    <fieldset className="sv-wizard-step">
      <legend className="sv-wizard-step__title">{t('jobEditor.step4.title')}</legend>
      <p className="sv-wizard-step__desc">{t('jobEditor.step4.description')}</p>

      {/* ── Filters ─────────────────────────────────────────────── */}
      <h4 className="sv-form-section__title">{t('jobEditor.step5.filters')}</h4>

      <div className="sv-form-group">
        <label htmlFor="include-patterns" className="sv-label">
          {t('jobEditor.step4.includePatterns')}
        </label>
        <input
          id="include-patterns"
          type="text"
          className="sv-input"
          value={(form.filters.include ?? []).join(', ')}
          onChange={(e) =>
            updateFilter(
              'include',
              e.target.value
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            )
          }
          placeholder={t('jobEditor.step4.includePatternsPlaceholder')}
        />
      </div>

      <div className="sv-form-group">
        <label htmlFor="exclude-patterns" className="sv-label">
          {t('jobEditor.step4.excludePatterns')}
        </label>
        <input
          id="exclude-patterns"
          type="text"
          className="sv-input"
          value={(form.filters.exclude ?? []).join(', ')}
          onChange={(e) =>
            updateFilter(
              'exclude',
              e.target.value
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            )
          }
          placeholder={t('jobEditor.step4.excludePatternsPlaceholder')}
        />
      </div>

      <div className="sv-form-group">
        <label className="sv-checkbox-label">
          <input
            type="checkbox"
            checked={form.filters.includeHidden ?? false}
            onChange={(e) => updateFilter('includeHidden', e.target.checked)}
          />
          <span>{t('jobEditor.step4.includeHidden')}</span>
        </label>
      </div>

      <div className="sv-form-row">
        <div className="sv-form-group">
          <label htmlFor="min-size" className="sv-label">
            {t('jobEditor.step4.minSize')}
          </label>
          <input
            id="min-size"
            type="number"
            className="sv-input sv-input--narrow"
            value={form.filters.minSize ?? ''}
            onChange={(e) => {
              const v = parseInt(e.target.value, 10);
              updateFilter('minSize', Number.isNaN(v) ? undefined : v);
            }}
            min={0}
          />
        </div>
        <div className="sv-form-group">
          <label htmlFor="max-size" className="sv-label">
            {t('jobEditor.step4.maxSize')}
          </label>
          <input
            id="max-size"
            type="number"
            className="sv-input sv-input--narrow"
            value={form.filters.maxSize ?? ''}
            onChange={(e) => {
              const v = parseInt(e.target.value, 10);
              updateFilter('maxSize', Number.isNaN(v) ? undefined : v);
            }}
            min={0}
          />
        </div>
      </div>

      {/* ── Options ─────────────────────────────────────────────── */}
      <h4 className="sv-form-section__title">{t('jobEditor.step5.options')}</h4>

      <div className="sv-form-group">
        <label htmlFor="conflict-strategy" className="sv-label">
          {t('jobEditor.step4.conflictStrategy')}
        </label>
        {/* TODO: replace with <Select> from design system */}
        <select
          id="conflict-strategy"
          className="sv-select"
          value={form.options.conflictStrategy}
          onChange={(e) => updateOption('conflictStrategy', e.target.value as ConflictStrategy)}
        >
          <option value={ConflictStrategy.NewerWins}>{t('jobEditor.step4.newerWins')}</option>
          <option value={ConflictStrategy.SourceWins}>{t('jobEditor.step4.sourceWins')}</option>
          <option value={ConflictStrategy.Manual}>{t('jobEditor.step4.manualResolve')}</option>
        </select>
      </div>

      <div className="sv-form-row">
        <div className="sv-form-group">
          <label htmlFor="retry-count" className="sv-label">
            {t('jobEditor.step4.retryCount')}
          </label>
          <input
            id="retry-count"
            type="number"
            className="sv-input sv-input--narrow"
            value={form.options.retryCount}
            onChange={(e) => updateOption('retryCount', parseInt(e.target.value, 10) || 0)}
            min={0}
            max={10}
          />
        </div>
        <div className="sv-form-group">
          <label htmlFor="retry-delay" className="sv-label">
            {t('jobEditor.step4.retryDelay')}
          </label>
          <input
            id="retry-delay"
            type="number"
            className="sv-input sv-input--narrow"
            value={form.options.retryDelayMs}
            onChange={(e) => updateOption('retryDelayMs', parseInt(e.target.value, 10) || 1000)}
            min={0}
          />
        </div>
      </div>

      <div className="sv-form-group">
        <label className="sv-checkbox-label">
          <input
            type="checkbox"
            checked={form.options.versionBackup}
            onChange={(e) => updateOption('versionBackup', e.target.checked)}
          />
          <span>{t('jobEditor.step4.versionBackup')}</span>
        </label>
      </div>

      <div className="sv-form-group">
        <label className="sv-checkbox-label">
          <input
            type="checkbox"
            checked={form.options.deleteOrphans}
            onChange={(e) => updateOption('deleteOrphans', e.target.checked)}
          />
          <span>{t('jobEditor.step4.deleteOrphans')}</span>
        </label>
      </div>
    </fieldset>
  );
}

// ---------------------------------------------------------------------------
// Step 5: Summary
// ---------------------------------------------------------------------------

interface Step5Props {
  form: JobFormState;
}

function Step5Summary({ form }: Step5Props): React.JSX.Element {
  const { t } = useTranslation();

  const typeLabel = (() => {
    switch (form.type) {
      case JobType.Backup:
        return t('jobEditor.step1.backup');
      case JobType.SyncOne:
        return t('jobEditor.step1.syncOne');
      case JobType.SyncTwo:
        return t('jobEditor.step1.syncTwo');
      default:
        return t('common.unknown');
    }
  })();

  const locationSummary = (loc: Location): string => {
    if (loc.type === 'local') return loc.path || '\u2014';
    if (loc.type === 'ftp') return `ftp://${loc.host}:${loc.port}${loc.path}`;
    if (loc.type === 'sftp') return `sftp://${loc.host}:${loc.port}${loc.path}`;
    return '\u2014';
  };

  const triggerLabels: Record<string, string> = {
    [TriggerType.Schedule]: t('jobEditor.step3.schedule'),
    [TriggerType.FileWatcher]: t('jobEditor.step3.fileWatcher'),
    [TriggerType.DriveConnect]: t('jobEditor.step3.driveConnect'),
    [TriggerType.SystemStart]: t('jobEditor.step3.systemStart'),
    [TriggerType.Manual]: t('jobEditor.step3.manual'),
  };

  return (
    <fieldset className="sv-wizard-step">
      <legend className="sv-wizard-step__title">{t('jobEditor.step5.title')}</legend>
      <p className="sv-wizard-step__desc">{t('jobEditor.step5.description')}</p>

      <dl className="sv-summary-list">
        <div className="sv-summary-list__item">
          <dt>{t('jobEditor.step5.jobName')}</dt>
          <dd>{form.name || '\u2014'}</dd>
        </div>
        <div className="sv-summary-list__item">
          <dt>{t('jobEditor.step5.jobType')}</dt>
          <dd>{typeLabel}</dd>
        </div>
        <div className="sv-summary-list__item">
          <dt>{t('jobEditor.step5.source')}</dt>
          <dd>{locationSummary(form.source)}</dd>
        </div>
        <div className="sv-summary-list__item">
          <dt>{t('jobEditor.step5.destination')}</dt>
          <dd>{locationSummary(form.destination)}</dd>
        </div>
        <div className="sv-summary-list__item">
          <dt>{t('jobEditor.step5.triggers')}</dt>
          <dd>
            {form.triggers.length > 0
              ? form.triggers.map((tr) => triggerLabels[tr.type] ?? tr.type).join(', ')
              : '\u2014'}
          </dd>
        </div>
        <div className="sv-summary-list__item">
          <dt>{t('jobEditor.step5.filters')}</dt>
          <dd>
            {[
              ...(form.filters.include ?? []),
              ...(form.filters.exclude ?? []).map((p) => `!${p}`),
            ].join(', ') || '\u2014'}
          </dd>
        </div>
        <div className="sv-summary-list__item">
          <dt>{t('jobEditor.step5.options')}</dt>
          <dd>
            {t('jobEditor.step4.conflictStrategy')}: {form.options.conflictStrategy}
            {form.options.versionBackup ? `, ${t('jobEditor.step4.versionBackup')}` : ''}
            {form.options.deleteOrphans ? `, ${t('jobEditor.step4.deleteOrphans')}` : ''}
          </dd>
        </div>
      </dl>
    </fieldset>
  );
}
