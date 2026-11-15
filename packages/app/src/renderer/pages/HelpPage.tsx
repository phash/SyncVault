// ---------------------------------------------------------------------------
// SyncVault — HelpPage (in-app user manual)
// ---------------------------------------------------------------------------

import React, { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PROJECT_HELP_URL } from '../../shared/project-links.js';
import { ErrorReportDialog } from '../components/ErrorReportDialog.js';

import dashboardUrl from '../../../docs/manual/screenshots/screen-01-dashboard.png?url';
import jobsUrl from '../../../docs/manual/screenshots/screen-02-jobs.png?url';
import pipelineEmptyUrl from '../../../docs/manual/screenshots/screen-03-pipeline-empty.png?url';
import pipelineNodeUrl from '../../../docs/manual/screenshots/screen-04-pipeline-node.png?url';
import pipelineSaveUrl from '../../../docs/manual/screenshots/screen-05-pipeline-save.png?url';
import logsUrl from '../../../docs/manual/screenshots/screen-06-logs.png?url';
import settingsUrl from '../../../docs/manual/screenshots/screen-07-settings.png?url';
import photoSyncUrl from '../../../docs/manual/screenshots/screen-08-photo-sync.png?url';
import aiChatUrl from '../../../docs/manual/screenshots/screen-09-ai-chat.png?url';

// ---------------------------------------------------------------------------
// Helper: Figure + Screenshot
// ---------------------------------------------------------------------------

function HelpFigure({
  src,
  alt,
  caption,
}: {
  src: string;
  alt: string;
  caption: string;
}): React.JSX.Element {
  return (
    <figure className="sv-help-figure">
      <img src={src} alt={alt} />
      <figcaption>{caption}</figcaption>
    </figure>
  );
}

// ---------------------------------------------------------------------------
// Main Component
// ---------------------------------------------------------------------------

export function HelpPage(): React.JSX.Element {
  const { t, i18n } = useTranslation();

  const [openFailed, setOpenFailed] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);

  // Review 2026-11-12 #84: the bundled manual was a German file from March
  // 2026 that still described SFTP and encryption. The browser gets the
  // current help from the project site (https, allowed by SEC-H2); a
  // failure is shown instead of swallowed.
  const openInBrowser = useCallback(async () => {
    setOpenFailed(false);
    try {
      if (!window.syncvault?.shell?.openExternal) throw new Error('no bridge');
      await window.syncvault.shell.openExternal(PROJECT_HELP_URL);
    } catch {
      setOpenFailed(true);
    }
  }, []);

  const tocItems: Array<{ id: string; label: string }> = [
    { id: 'intro', label: t('help.sections.intro') },
    { id: 'report', label: t('errorReport.sectionTitle') },
    { id: 'dashboard', label: t('help.sections.dashboard') },
    { id: 'jobs', label: t('help.sections.jobs') },
    { id: 'create-job', label: t('help.sections.createJob') },
    { id: 'pipeline', label: t('help.sections.pipeline') },
    { id: 'logs', label: t('help.sections.logs') },
    { id: 'undo', label: t('help.sections.undo') },
    { id: 'settings', label: t('help.sections.settings') },
    { id: 'service', label: t('help.sections.service') },
    { id: 'updates', label: t('help.sections.updates') },
    { id: 'photo-sync', label: t('help.sections.photoSync') },
    { id: 'ai-assistant', label: t('help.sections.aiAssistant') },
    { id: 'keyboard', label: t('help.sections.keyboard') },
  ];

  return (
    <section className="sv-page" data-testid="page-help" aria-labelledby="help-title">
      {/* Page header */}
      <div className="sv-page-header">
        <div>
          <h2 id="help-title" className="sv-page__title">
            {t('help.title')}
          </h2>
          <p className="sv-page__subtitle">{t('help.subtitle')}</p>
        </div>
        <button
          type="button"
          className="sv-btn sv-btn--secondary"
          data-testid="help-open-browser"
          onClick={() => void openInBrowser()}
        >
          {/* Review 2026-11-12 #154: the project-site help exists in German only. */}
          {i18n.language.startsWith('de') ? t('help.openInBrowser') : t('help.openInBrowserGerman')}
        </button>
      </div>
      {openFailed && (
        <p className="sv-status-message sv-status-message--error" role="alert">
          <span aria-hidden="true">✗ </span>
          {t('help.openInBrowserFailed', { url: PROJECT_HELP_URL })}
        </p>
      )}

      {/* Two-column layout: TOC + article */}
      <div className="sv-help-layout">
        {/* Table of contents */}
        <nav className="sv-help-toc" aria-label={t('help.toc')}>
          <ol className="sv-help-toc__list">
            {tocItems.map((item) => (
              <li key={item.id}>
                <a href={`#${item.id}`} className="sv-help-toc__link">
                  {item.label}
                </a>
              </li>
            ))}
          </ol>
        </nav>

        {/* Article content — APP-29: every string translated; the shortcut
            table documents the shortcuts that really exist (Sidebar: Ctrl+1–8
            in visible order; pipeline editor: undo/redo/delete). */}
        <article className="sv-help-article" aria-labelledby="help-title">
          <section id="intro">
            <h3>{t('help.sections.intro')}</h3>
            <p>{t('help.body.intro.p1')}</p>
            <p>{t('help.body.intro.p2')}</p>
          </section>

          {/* 0.11.2: one button sends the developer what a diagnosis needs. */}
          <section id="report">
            <h3>{t('errorReport.sectionTitle')}</h3>
            <p>{t('errorReport.sectionIntro')}</p>
            <button
              type="button"
              className="sv-btn sv-btn--primary"
              data-testid="help-report-open"
              onClick={() => setReportOpen(true)}
            >
              {t('errorReport.open')}
            </button>
          </section>

          <section id="dashboard">
            <h3>{t('help.sections.dashboard')}</h3>
            <p>{t('help.body.dashboard.p1')}</p>
            <p>{t('help.body.dashboard.p2')}</p>
            <HelpFigure
              src={dashboardUrl}
              alt={t('help.body.dashboard.alt')}
              caption={t('help.body.dashboard.caption')}
            />
          </section>

          <section id="jobs">
            <h3>{t('help.sections.jobs')}</h3>
            <p>{t('help.body.jobs.p1')}</p>
            <p>{t('help.body.jobs.p2')}</p>
            <HelpFigure
              src={jobsUrl}
              alt={t('help.body.jobs.alt')}
              caption={t('help.body.jobs.caption')}
            />
          </section>

          <section id="create-job">
            <h3>{t('help.sections.createJob')}</h3>
            <p>{t('help.body.createJob.intro')}</p>
            <ol>
              <li>{t('help.body.createJob.s1')}</li>
              <li>{t('help.body.createJob.s2')}</li>
              <li>{t('help.body.createJob.s3')}</li>
              <li>{t('help.body.createJob.s4')}</li>
              <li>{t('help.body.createJob.s5')}</li>
            </ol>
          </section>

          <section id="pipeline">
            <h3>{t('help.sections.pipeline')}</h3>
            <p>{t('help.body.pipeline.p1')}</p>
            <p>{t('help.body.pipeline.p2')}</p>
            <HelpFigure
              src={pipelineEmptyUrl}
              alt={t('help.body.createJob.figEmpty.alt')}
              caption={t('help.body.createJob.figEmpty.caption')}
            />
            <HelpFigure
              src={pipelineNodeUrl}
              alt={t('help.body.createJob.figNode.alt')}
              caption={t('help.body.createJob.figNode.caption')}
            />
            <HelpFigure
              src={pipelineSaveUrl}
              alt={t('help.body.createJob.figSave.alt')}
              caption={t('help.body.createJob.figSave.caption')}
            />
          </section>

          <section id="logs">
            <h3>{t('help.sections.logs')}</h3>
            <p>{t('help.body.logs.p1')}</p>
            <p>{t('help.body.logs.p2')}</p>
            <HelpFigure
              src={logsUrl}
              alt={t('help.body.logs.alt')}
              caption={t('help.body.logs.caption')}
            />
          </section>

          {/* Review 2026-11-12 #182: Undo, the Windows service and Updates. */}
          <section id="undo">
            <h3>{t('help.sections.undo')}</h3>
            <p>{t('help.body.undo.p1')}</p>
            <p>{t('help.body.undo.p2')}</p>
          </section>

          <section id="settings">
            <h3>{t('help.sections.settings')}</h3>
            <p>{t('help.body.settings.intro')}</p>
            <ul>
              <li>{t('help.body.settings.general', { history: t('settings.history.title') })}</li>
              <li>
                {t('help.body.settings.service', {
                  tab: t('settings.service'),
                  autostart: t('settings.autostart'),
                })}
              </li>
              <li>{t('help.body.settings.notifications')}</li>
              <li>{t('help.body.settings.paths')}</li>
              <li>{t('help.body.settings.ai', { tab: t('ai.backend') })}</li>
              <li>{t('help.body.settings.pipeline')}</li>
              <li>{t('help.body.settings.backup', { tab: t('settings.backup.tab') })}</li>
              <li>{t('help.body.settings.about')}</li>
            </ul>
            <HelpFigure
              src={settingsUrl}
              alt={t('help.body.settings.alt')}
              caption={t('help.body.settings.caption')}
            />
          </section>

          <section id="service">
            <h3>{t('help.sections.service')}</h3>
            <p>{t('help.body.service.p1')}</p>
            <p>{t('help.body.service.p2')}</p>
            <p>{t('help.body.service.p3')}</p>
          </section>

          <section id="updates">
            <h3>{t('help.sections.updates')}</h3>
            <p>{t('help.body.updates.p1')}</p>
          </section>

          <section id="photo-sync">
            <h3>{t('help.sections.photoSync')}</h3>
            <p>{t('help.body.photoSync.p1', { pattern: '{year}/{month}/{filename}' })}</p>
            <p>{t('help.body.photoSync.p2')}</p>
            <HelpFigure
              src={photoSyncUrl}
              alt={t('help.body.photoSync.alt')}
              caption={t('help.body.photoSync.caption')}
            />
          </section>

          <section id="ai-assistant">
            <h3>{t('help.sections.aiAssistant')}</h3>
            <p>{t('help.body.ai.p1')}</p>
            <p>{t('help.body.ai.p2', { tab: t('ai.backend') })}</p>
            <HelpFigure
              src={aiChatUrl}
              alt={t('help.body.ai.alt')}
              caption={t('help.body.ai.caption')}
            />
          </section>

          <section id="keyboard">
            <h3>{t('help.sections.keyboard')}</h3>
            <table aria-label={t('help.body.keyboard.tableLabel')}>
              <thead>
                <tr>
                  <th>{t('help.body.keyboard.colShortcut')}</th>
                  <th>{t('help.body.keyboard.colAction')}</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>
                    <kbd>{t('common.keyCtrl')}</kbd> + <kbd>1</kbd> … <kbd>8</kbd>
                  </td>
                  <td>{t('help.body.keyboard.navigate')}</td>
                </tr>
                <tr>
                  <td>
                    <kbd>Esc</kbd>
                  </td>
                  <td>{t('help.body.keyboard.escape')}</td>
                </tr>
                <tr>
                  <td>
                    <kbd>{t('common.keyCtrl')}</kbd> + <kbd>Z</kbd>
                  </td>
                  <td>{t('help.body.keyboard.undo')}</td>
                </tr>
                <tr>
                  <td>
                    <kbd>{t('common.keyCtrl')}</kbd> + <kbd>Y</kbd> {t('help.body.keyboard.or')}{' '}
                    <kbd>{t('common.keyCtrl')}</kbd> + <kbd>{t('common.keyShift')}</kbd> +{' '}
                    <kbd>Z</kbd>
                  </td>
                  <td>{t('help.body.keyboard.redo')}</td>
                </tr>
                <tr>
                  <td>
                    <kbd>{t('help.body.keyboard.deleteKey')}</kbd>
                  </td>
                  <td>{t('help.body.keyboard.delete')}</td>
                </tr>
              </tbody>
            </table>
          </section>
        </article>
      </div>
      <ErrorReportDialog open={reportOpen} onClose={() => setReportOpen(false)} />
    </section>
  );
}
