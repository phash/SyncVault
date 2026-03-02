// ---------------------------------------------------------------------------
// SyncVault — Workflow Wizard
// ---------------------------------------------------------------------------
// Modal wizard with two phases:
//   1. Choose a template
//   2. Configure name, source, destination, schedule
// ---------------------------------------------------------------------------

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { WORKFLOW_TEMPLATES } from '../pipeline/templates.js';
import type { WorkflowTemplate } from '../pipeline/templates.js';

type WizardPhase = 'template' | 'configure';
type ScheduleMode = 'manual' | 'daily' | 'weekly';

interface WorkflowWizardProps {
  open: boolean;
  onClose: () => void;
  onSave: (config: WizardConfig) => void;
  onOpenEditor: (template: WorkflowTemplate, config: WizardConfig) => void;
}

export interface WizardConfig {
  templateId: string;
  name: string;
  sourcePath: string;
  destPath: string;
  schedule: ScheduleMode;
  scheduleTime: string;
}

export function WorkflowWizard({
  open,
  onClose,
  onSave,
  onOpenEditor,
}: WorkflowWizardProps): React.JSX.Element | null {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<WizardPhase>('template');
  const [selectedTemplate, setSelectedTemplate] = useState<WorkflowTemplate | null>(null);

  // Config form state
  const [name, setName] = useState('');
  const [sourcePath, setSourcePath] = useState('');
  const [destPath, setDestPath] = useState('');
  const [schedule, setSchedule] = useState<ScheduleMode>('manual');
  const [scheduleTime, setScheduleTime] = useState('09:00');

  if (!open) return null;

  const handleTemplateSelect = (tmpl: WorkflowTemplate): void => {
    if (tmpl.id === 'blank') {
      onOpenEditor(tmpl, {
        templateId: tmpl.id,
        name: '',
        sourcePath: '',
        destPath: '',
        schedule: 'manual',
        scheduleTime: '09:00',
      });
      return;
    }
    setSelectedTemplate(tmpl);
    setPhase('configure');
  };

  const handleBack = (): void => {
    setPhase('template');
    setSelectedTemplate(null);
  };

  const handleSave = (): void => {
    onSave({
      templateId: selectedTemplate?.id ?? '',
      name,
      sourcePath,
      destPath,
      schedule,
      scheduleTime,
    });
  };

  const handleOpenInEditor = (): void => {
    if (!selectedTemplate) return;
    onOpenEditor(selectedTemplate, {
      templateId: selectedTemplate.id,
      name,
      sourcePath,
      destPath,
      schedule,
      scheduleTime,
    });
  };

  const browsePath = async (setter: (v: string) => void): Promise<void> => {
    try {
      const dir = await window.syncvault.dialog.openDirectory();
      if (dir) {
        setter(dir);
      }
    } catch {
      // Not in Electron context — ignore
    }
  };

  return (
    <div
      className="sv-wizard-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('wizard.title')}
    >
      <div className="sv-wizard">
        {/* Header */}
        <div className="sv-wizard__header">
          <h2 className="sv-wizard__title">{t('wizard.title')}</h2>
          <button
            type="button"
            className="sv-btn sv-btn--ghost sv-btn--sm"
            onClick={onClose}
            aria-label={t('common.close', 'Schließen')}
          >
            &#x2715;
          </button>
        </div>

        {/* Phase 1: Template selection */}
        {phase === 'template' && (
          <div className="sv-wizard__body">
            <h3 className="sv-wizard__subtitle">{t('wizard.chooseTemplate')}</h3>
            <div className="sv-wizard__templates">
              {WORKFLOW_TEMPLATES.map((tmpl) => (
                <button
                  key={tmpl.id}
                  type="button"
                  className="sv-wizard__template-card"
                  onClick={() => handleTemplateSelect(tmpl)}
                >
                  <span className="sv-wizard__template-icon" aria-hidden="true">
                    {tmpl.icon}
                  </span>
                  <span className="sv-wizard__template-name">{t(tmpl.nameKey)}</span>
                  <span className="sv-wizard__template-desc">{t(tmpl.descriptionKey)}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Phase 2: Configuration */}
        {phase === 'configure' && selectedTemplate && (
          <div className="sv-wizard__body">
            <h3 className="sv-wizard__subtitle">{t('wizard.stepConfigure')}</h3>
            <form
              className="sv-wizard__form"
              onSubmit={(e) => {
                e.preventDefault();
                handleSave();
              }}
            >
              {/* Name */}
              <div className="sv-form-group">
                <label htmlFor="wiz-name" className="sv-label">
                  {t('wizard.name')}
                </label>
                <input
                  id="wiz-name"
                  type="text"
                  className="sv-input"
                  placeholder={t('wizard.namePlaceholder')}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                />
              </div>

              {/* Source */}
              <div className="sv-form-group">
                <label htmlFor="wiz-source" className="sv-label">
                  {t('wizard.source')}
                </label>
                <div className="sv-input-group">
                  <input
                    id="wiz-source"
                    type="text"
                    className="sv-input"
                    value={sourcePath}
                    onChange={(e) => setSourcePath(e.target.value)}
                    required
                  />
                  <button
                    type="button"
                    className="sv-btn sv-btn--ghost"
                    onClick={() => void browsePath(setSourcePath)}
                  >
                    {t('wizard.browse')}
                  </button>
                </div>
              </div>

              {/* Destination */}
              <div className="sv-form-group">
                <label htmlFor="wiz-dest" className="sv-label">
                  {t('wizard.destination')}
                </label>
                <div className="sv-input-group">
                  <input
                    id="wiz-dest"
                    type="text"
                    className="sv-input"
                    value={destPath}
                    onChange={(e) => setDestPath(e.target.value)}
                    required
                  />
                  <button
                    type="button"
                    className="sv-btn sv-btn--ghost"
                    onClick={() => void browsePath(setDestPath)}
                  >
                    {t('wizard.browse')}
                  </button>
                </div>
              </div>

              {/* Schedule */}
              <div className="sv-form-group">
                <label htmlFor="wiz-schedule" className="sv-label">
                  {t('wizard.schedule')}
                </label>
                <select
                  id="wiz-schedule"
                  className="sv-input"
                  value={schedule}
                  onChange={(e) => setSchedule(e.target.value as ScheduleMode)}
                >
                  <option value="manual">{t('wizard.scheduleManual')}</option>
                  <option value="daily">{t('wizard.scheduleDaily')}</option>
                  <option value="weekly">{t('wizard.scheduleWeekly')}</option>
                </select>
              </div>

              {schedule !== 'manual' && (
                <div className="sv-form-group">
                  <label htmlFor="wiz-time" className="sv-label">
                    {t('wizard.scheduleTime')}
                  </label>
                  <input
                    id="wiz-time"
                    type="time"
                    className="sv-input"
                    value={scheduleTime}
                    onChange={(e) => setScheduleTime(e.target.value)}
                  />
                </div>
              )}

              {/* Actions */}
              <div className="sv-wizard__actions">
                <button type="button" className="sv-btn sv-btn--ghost" onClick={handleBack}>
                  {t('wizard.back')}
                </button>
                <button type="button" className="sv-btn sv-btn--ghost" onClick={handleOpenInEditor}>
                  {t('wizard.openInEditor')}
                </button>
                <button type="submit" className="sv-btn sv-btn--primary">
                  {t('wizard.save')}
                </button>
              </div>
            </form>
          </div>
        )}
      </div>
    </div>
  );
}
