// ---------------------------------------------------------------------------
// SyncVault — HelpPage (in-app user manual)
// ---------------------------------------------------------------------------

import React, { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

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
  const { t } = useTranslation();

  const openInBrowser = useCallback(async () => {
    // Use the dedicated app.openDocs channel — shell.openExternal is
    // allowlist-restricted to https/http/mailto (SEC-H2), so it would
    // reject the file:// URL of the bundled manual. The main process
    // uses shell.openPath internally via a trusted filesystem path.
    await window.syncvault.app.openDocs();
  }, []);

  const tocItems: Array<{ id: string; label: string }> = [
    { id: 'intro', label: t('help.sections.intro') },
    { id: 'dashboard', label: t('help.sections.dashboard') },
    { id: 'jobs', label: t('help.sections.jobs') },
    { id: 'create-job', label: t('help.sections.createJob') },
    { id: 'pipeline', label: t('help.sections.pipeline') },
    { id: 'logs', label: t('help.sections.logs') },
    { id: 'settings', label: t('help.sections.settings') },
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
          {t('help.openInBrowser')}
        </button>
      </div>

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

        {/* Article content */}
        <article className="sv-help-article" aria-labelledby="help-title">
          {/* ── 1. Introduction ──────────────────────────────────────── */}
          <section id="intro">
            <h3>{t('help.sections.intro')}</h3>
            <p>
              SyncVault is a Windows desktop application for file backup and synchronization. It
              consists of a background Windows service that performs the actual file operations and
              an Electron-based graphical interface you are currently using.
            </p>
            <p>
              Jobs define what to back up, where to store it, and when to run. Each job is built
              from a pipeline of nodes: one or more source nodes, optional transformation actions,
              and one or more destination nodes.
            </p>
          </section>

          {/* ── 2. Dashboard ─────────────────────────────────────────── */}
          <section id="dashboard">
            <h3>{t('help.sections.dashboard')}</h3>
            <p>
              The Dashboard gives you an at-a-glance overview of your backup activity. The
              statistics strip at the top shows active jobs, the last run time, and today&apos;s
              error count. The recent activity list below it shows the five most recent job runs
              with their outcome.
            </p>
            <p>
              Use the <strong>Run</strong> button next to any job in the Quick Run list to start it
              immediately without navigating to the Jobs page.
            </p>
            <HelpFigure
              src={dashboardUrl}
              alt="Dashboard overview with statistics and recent activity"
              caption="Dashboard — overview of job statistics and recent activity"
            />
          </section>

          {/* ── 3. Managing Jobs ─────────────────────────────────────── */}
          <section id="jobs">
            <h3>{t('help.sections.jobs')}</h3>
            <p>
              The Jobs page lists all configured jobs. You can filter by status (All / Active /
              Disabled) and search by name. Each row shows the job type, its enabled/disabled state,
              the last run time, and the next scheduled trigger.
            </p>
            <p>
              Actions per job: <strong>Run</strong> (start immediately), <strong>Edit</strong> (open
              in Pipeline Editor), <strong>Delete</strong> (permanently remove with confirmation).
            </p>
            <HelpFigure
              src={jobsUrl}
              alt="Jobs page showing a list of backup jobs with status indicators"
              caption="Jobs page — manage and trigger your backup jobs"
            />
          </section>

          {/* ── 4. Creating a Job ────────────────────────────────────── */}
          <section id="create-job">
            <h3>{t('help.sections.createJob')}</h3>
            <p>To create a new job, follow these steps:</p>
            <ol>
              <li>
                Click <strong>New Job</strong> on the Jobs page (or the <strong>+</strong> button in
                the sidebar).
              </li>
              <li>The Pipeline Editor opens. Enter a job name in the toolbar at the top.</li>
              <li>
                Click <strong>Add folder</strong> to add a source node and configure the source
                path.
              </li>
              <li>
                Click <strong>Add action</strong> to add a transformation step (e.g. Filter,
                Encrypt, Pack) or a destination node (e.g. Local Folder, FTP Server).
              </li>
              <li>Connect nodes by dragging from an output port to an input port.</li>
              <li>Click a node to open its configuration panel and fill in the required fields.</li>
              <li>
                Click <strong>Save</strong> in the toolbar. SyncVault validates the pipeline and
                saves the job.
              </li>
            </ol>
            <HelpFigure
              src={pipelineEmptyUrl}
              alt="Pipeline Editor with empty canvas ready for a new job"
              caption="Pipeline Editor — empty canvas when creating a new job"
            />
            <HelpFigure
              src={pipelineNodeUrl}
              alt="Pipeline Editor with a source node and its configuration panel open"
              caption="Pipeline Editor — node configuration panel"
            />
            <HelpFigure
              src={pipelineSaveUrl}
              alt="Pipeline Editor showing a completed pipeline with a validation error highlighted"
              caption="Pipeline Editor — validation errors are highlighted before saving"
            />
          </section>

          {/* ── 5. Pipeline Editor ───────────────────────────────────── */}
          <section id="pipeline">
            <h3>{t('help.sections.pipeline')}</h3>
            <p>
              The Pipeline Editor is a visual canvas where you build the data flow for a job. Nodes
              represent operations; edges represent the flow of files between them.
            </p>
            <h4>Node categories</h4>
            <ul>
              <li>
                <strong>Source</strong> — where files come from (Local Folder, FTP, SFTP).
              </li>
              <li>
                <strong>Action</strong> — what to do with files (Filter, Encrypt, Pack, Copy, Move,
                Compare, Sync).
              </li>
              <li>
                <strong>Destination</strong> — where files go (Local Folder, FTP, SFTP).
              </li>
            </ul>
            <h4>Validation rules</h4>
            <ul>
              <li>Every pipeline must have at least one source node.</li>
              <li>Every pipeline must have at least one destination or terminal action node.</li>
              <li>All nodes must be connected.</li>
              <li>All nodes must be fully configured.</li>
            </ul>
          </section>

          {/* ── 6. History & Logs ────────────────────────────────────── */}
          <section id="logs">
            <h3>{t('help.sections.logs')}</h3>
            <p>
              The History page records every job run. Each entry shows the job name, status, start
              and end times, and file statistics (scanned, copied, deleted, skipped).
            </p>
            <p>
              Click a run row to expand its detailed log entries. You can filter runs by job,
              status, or date range, and export the current view as a CSV file.
            </p>
            <HelpFigure
              src={logsUrl}
              alt="History page with a list of job runs and status indicators"
              caption="History — complete audit trail of all job runs"
            />
          </section>

          {/* ── 7. Settings ──────────────────────────────────────────── */}
          <section id="settings">
            <h3>{t('help.sections.settings')}</h3>
            <p>
              The Settings page is divided into four tabs: General, Service, Notifications, and
              About.
            </p>
            <ul>
              <li>
                <strong>General</strong> — language and theme selection.
              </li>
              <li>
                <strong>Service</strong> — start, stop, and restart the Windows background service;
                enable autostart on boot.
              </li>
              <li>
                <strong>Notifications</strong> — configure desktop toast notifications and email
                reports (SMTP settings).
              </li>
              <li>
                <strong>About</strong> — version, license, and source code links.
              </li>
            </ul>
            <HelpFigure
              src={settingsUrl}
              alt="Settings page showing the General tab with language and theme options"
              caption="Settings — configure language, service, and notifications"
            />
          </section>

          {/* ── 8. Photo Sync ────────────────────────────────────────── */}
          <section id="photo-sync">
            <h3>{t('help.sections.photoSync')}</h3>
            <p>
              Photo Sync reads EXIF metadata from your photos and organises them into dated folder
              structures. Configure a source directory, an optional destination directory, and a
              pattern such as <code>{'{year}/{month}/{filename}'}</code>.
            </p>
            <p>
              Click <strong>Scan</strong> to preview moves, duplicates, and files without EXIF data
              before committing.
            </p>
            <HelpFigure
              src={photoSyncUrl}
              alt="Photo Sync page with scan settings and results preview"
              caption="Photo Sync — organise photos by EXIF date"
            />
          </section>

          {/* ── 9. AI Job Assistant ──────────────────────────────────── */}
          <section id="ai-assistant">
            <h3>{t('help.sections.aiAssistant')}</h3>
            <p>
              The AI Job Assistant lets you describe a backup task in plain language and have
              SyncVault create the job automatically. It supports multiple backends: Anthropic API,
              Ollama (local), and custom OpenAI-compatible endpoints.
            </p>
            <p>
              Configure the backend in <strong>Settings → AI</strong>, then open the assistant from
              the chat icon in the Jobs page or Dashboard. Type your request (e.g. &ldquo;Back up my
              Documents folder to D:\Backup every night at 2 am&rdquo;) and the assistant will
              propose a job configuration for review.
            </p>
            <HelpFigure
              src={aiChatUrl}
              alt="AI Job Assistant chat panel with a conversation and proposed job"
              caption="AI Job Assistant — create jobs using natural language"
            />
          </section>

          {/* ── 10. Keyboard Shortcuts ───────────────────────────────── */}
          <section id="keyboard">
            <h3>{t('help.sections.keyboard')}</h3>
            <table aria-label="Keyboard shortcuts">
              <thead>
                <tr>
                  <th>Shortcut</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>
                    <kbd>Alt</kbd> + <kbd>1</kbd>
                  </td>
                  <td>Go to Dashboard</td>
                </tr>
                <tr>
                  <td>
                    <kbd>Alt</kbd> + <kbd>2</kbd>
                  </td>
                  <td>Go to Jobs</td>
                </tr>
                <tr>
                  <td>
                    <kbd>Alt</kbd> + <kbd>3</kbd>
                  </td>
                  <td>Go to History</td>
                </tr>
                <tr>
                  <td>
                    <kbd>Alt</kbd> + <kbd>4</kbd>
                  </td>
                  <td>Go to Settings</td>
                </tr>
                <tr>
                  <td>
                    <kbd>?</kbd> or <kbd>F1</kbd>
                  </td>
                  <td>Open this help page</td>
                </tr>
                <tr>
                  <td>
                    <kbd>Escape</kbd>
                  </td>
                  <td>Close panel / cancel action</td>
                </tr>
                <tr>
                  <td>
                    <kbd>Ctrl</kbd> + <kbd>S</kbd>
                  </td>
                  <td>Save (Pipeline Editor)</td>
                </tr>
                <tr>
                  <td>
                    <kbd>Delete</kbd>
                  </td>
                  <td>Delete selected node (Pipeline Editor)</td>
                </tr>
                <tr>
                  <td>
                    <kbd>Ctrl</kbd> + <kbd>Z</kbd>
                  </td>
                  <td>Undo last pipeline change</td>
                </tr>
              </tbody>
            </table>
          </section>
        </article>
      </div>
    </section>
  );
}
