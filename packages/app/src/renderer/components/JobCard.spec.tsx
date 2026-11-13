import { afterEach, describe, it, expect, vi } from 'vitest';
import type { WorkflowRunProgress } from '../hooks/useWorkflowProgress.js';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { JobCard, STOP_ARM_DELAY_MS } from './JobCard.js';
import type { DisplayJob } from './JobCard.js';
import type { Job, Run, SyncProgress, Workflow, WorkflowStep } from '@syncvault/core';
import { formatBytes, formatCount, formatDate } from '../utils/format.js';
import {
  ConflictStrategy,
  JobType,
  PAUSE_AUTO_LIFT_MS,
  RunStatus,
  TriggerType,
  WorkflowStepSchema,
} from '@syncvault/core';
import { buildJobPayload, defaultSimpleForm } from '../pages/simple-job-mapping.js';

// Returns the key; interpolation values are appended as `key(a|b)` so a test
// can see that the job's real paths reach the DOM. A string second argument
// (a defaultValue, e.g. `t('jobs.backup', 'backup')`) is ignored, as before.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, opts?: unknown) =>
      opts !== null && typeof opts === 'object'
        ? `${k}(${Object.values(opts as Record<string, unknown>)
            .map(String)
            .join('|')})`
        : k,
  }),
}));

const baseJob: DisplayJob = {
  id: 'j1',
  name: 'Test Backup',
  description: 'A test job',
  type: 'backup',
  enabled: true,
};

const lastRun: Run = {
  id: 'r1',
  jobId: 'j1',
  kind: 'job',
  status: RunStatus.Success,
  startedAt: 1709300000000,
  finishedAt: 1709300060000,
  filesScanned: 100,
  filesCopied: 50,
  filesDeleted: 0,
  filesSkipped: 50,
  bytesTotal: 1024,
  errorMessage: null,
  remainingPlan: null,
  throughputBytes: null,
};

const noop = () => {};

const sampleWorkflow: Workflow = {
  id: 'j1',
  name: 'Test Backup',
  description: '',
  enabled: true,
  steps: [{ id: 's1', type: 'source', config: { path: '/src' }, retryCount: 0, retryDelayMs: 0 }],
  edges: [],
  triggers: [],
  createdAt: 0,
  updatedAt: 0,
};

describe('JobCard', () => {
  it('renders job name', () => {
    render(<JobCard job={baseJob} onStart={noop} onEdit={noop} onDelete={noop} />);
    expect(screen.getByText('Test Backup')).toBeInTheDocument();
  });

  it('shows status dot with idle class when no run', () => {
    const { container } = render(
      <JobCard job={baseJob} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    expect(container.querySelector('.sv-job-card__status--idle')).toBeInTheDocument();
  });

  it('shows success status when last run succeeded', () => {
    const { container } = render(
      <JobCard job={baseJob} lastRun={lastRun} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    expect(container.querySelector('.sv-job-card__status--success')).toBeInTheDocument();
  });

  it('calls onStart when start button clicked', async () => {
    const onStart = vi.fn();
    render(<JobCard job={baseJob} onStart={onStart} onEdit={noop} onDelete={noop} />);
    const startBtn = screen.getByLabelText('jobs.cardStart');
    await userEvent.click(startBtn);
    expect(onStart).toHaveBeenCalledWith('j1', false);
  });

  it('calls onEdit when edit button clicked', async () => {
    const onEdit = vi.fn();
    render(<JobCard job={baseJob} onStart={noop} onEdit={onEdit} onDelete={noop} />);
    const editBtn = screen.getByLabelText('jobs.cardEdit');
    await userEvent.click(editBtn);
    expect(onEdit).toHaveBeenCalledWith('j1', false);
  });

  it('calls onDelete when delete button clicked', async () => {
    const onDelete = vi.fn();
    render(<JobCard job={baseJob} onStart={noop} onEdit={noop} onDelete={onDelete} />);
    const deleteBtn = screen.getByLabelText('jobs.cardDelete');
    await userEvent.click(deleteBtn);
    expect(onDelete).toHaveBeenCalledWith('j1', false);
  });

  // #57: only a Sicherung has something to expand (its step graph).
  it('expands when header clicked', async () => {
    const { container } = render(
      <JobCard
        job={{ ...baseJob, type: 'workflow' }}
        workflow={sampleWorkflow}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(container.querySelector('.sv-job-card--expanded')).toBeNull();
    const header = screen.getByRole('button', { name: /Test Backup/i });
    await userEvent.click(header);
    expect(container.querySelector('.sv-job-card--expanded')).toBeInTheDocument();
  });

  it('shows disabled badge when job is disabled', () => {
    render(
      <JobCard job={{ ...baseJob, enabled: false }} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    expect(screen.getByText('jobs.cardDisabled')).toBeInTheDocument();
  });

  it('passes isWorkflow=true for workflow jobs', async () => {
    const onStart = vi.fn();
    const workflowJob: DisplayJob = {
      ...baseJob,
      type: 'workflow',
    };
    render(<JobCard job={workflowJob} onStart={onStart} onEdit={noop} onDelete={noop} />);
    await userEvent.click(screen.getByLabelText('jobs.cardStart'));
    expect(onStart).toHaveBeenCalledWith('j1', true);
  });
});

describe('pause/resume buttons (CODE-H3)', () => {
  const runningRun: Run = { ...lastRun, status: RunStatus.Running };
  const pausedRun: Run = { ...lastRun, status: RunStatus.Paused };

  it('shows a Pause button when the job is running', () => {
    const onPause = vi.fn();
    render(
      <JobCard
        job={baseJob}
        lastRun={runningRun}
        onPause={onPause}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByLabelText('jobs.cardPause')).toBeInTheDocument();
  });

  it('calls onPause when the Pause button is clicked', async () => {
    const user = userEvent.setup();
    const onPause = vi.fn();
    render(
      <JobCard
        job={baseJob}
        lastRun={runningRun}
        onPause={onPause}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    await user.click(screen.getByLabelText('jobs.cardPause'));
    expect(onPause).toHaveBeenCalledWith('j1');
  });

  it('shows a Resume button when the latest run is paused', () => {
    const onResume = vi.fn();
    render(
      <JobCard
        job={baseJob}
        lastRun={pausedRun}
        onResume={onResume}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByLabelText('jobs.cardResume')).toBeInTheDocument();
  });

  it('calls onResume when the Resume button is clicked', async () => {
    const user = userEvent.setup();
    const onResume = vi.fn();
    render(
      <JobCard
        job={baseJob}
        lastRun={pausedRun}
        onResume={onResume}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    await user.click(screen.getByLabelText('jobs.cardResume'));
    expect(onResume).toHaveBeenCalledWith('j1');
  });

  it('does not show Pause button for a job that is idle', () => {
    render(
      <JobCard job={baseJob} lastRun={lastRun} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    expect(screen.queryByLabelText('jobs.cardPause')).not.toBeInTheDocument();
  });

  it('does not show Resume button for a running job', () => {
    render(
      <JobCard job={baseJob} lastRun={runningRun} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    expect(screen.queryByLabelText('jobs.cardResume')).not.toBeInTheDocument();
  });

  it('does not show Pause button when onPause is not provided', () => {
    render(
      <JobCard job={baseJob} lastRun={runningRun} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    expect(screen.queryByLabelText('jobs.cardPause')).not.toBeInTheDocument();
  });

  it('does not show Resume button when onResume is not provided', () => {
    render(
      <JobCard job={baseJob} lastRun={pausedRun} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    expect(screen.queryByLabelText('jobs.cardResume')).not.toBeInTheDocument();
  });
});

describe('stop button (FUNC-S-54)', () => {
  const runningRun: Run = { ...lastRun, status: RunStatus.Running };

  it('renders a Stop button while the job is running', () => {
    render(
      <JobCard job={baseJob} lastRun={runningRun} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    expect(screen.getByTestId('job-stop-j1')).toBeInTheDocument();
  });

  it('calls onStop with the job id and isWorkflow flag when clicked', async () => {
    const user = userEvent.setup();
    const onStop = vi.fn();
    render(
      <JobCard
        job={baseJob}
        lastRun={runningRun}
        onStop={onStop}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    await user.click(screen.getByTestId('job-stop-j1'));
    expect(onStop).toHaveBeenCalledWith('j1', false);
  });

  it('passes isWorkflow=true for a running workflow', async () => {
    const user = userEvent.setup();
    const onStop = vi.fn();
    render(
      <JobCard
        job={{ ...baseJob, type: 'workflow' }}
        lastRun={runningRun}
        onStop={onStop}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    await user.click(screen.getByTestId('job-stop-j1'));
    expect(onStop).toHaveBeenCalledWith('j1', true);
  });

  it('does not throw when the Stop button is clicked without an onStop handler', async () => {
    const user = userEvent.setup();
    render(
      <JobCard job={baseJob} lastRun={runningRun} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    await user.click(screen.getByTestId('job-stop-j1'));
    // No onStop provided — must be a safe no-op, not a crash.
    expect(screen.getByTestId('job-stop-j1')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// APP-24 — status is not colour-only; actions are not nested in the toggle
// ---------------------------------------------------------------------------

describe('JobCard — accessibility (APP-24)', () => {
  it('states the status as text next to an icon, not only as a coloured dot', () => {
    const { container } = render(
      <JobCard job={baseJob} lastRun={lastRun} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    const status = container.querySelector('.sv-job-card__status-text');
    expect(status?.textContent).toContain('jobs.cardSuccess');
    // Icon carries meaning for sighted colour-blind users; hidden from AT
    // because the text already says it.
    const icon = container.querySelector('.sv-job-card__status-icon');
    expect(icon?.textContent?.trim()).not.toBe('');
    expect(icon).toHaveAttribute('aria-hidden', 'true');
  });

  it('an error status gets a different icon than success', () => {
    const { container: ok } = render(
      <JobCard job={baseJob} lastRun={lastRun} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    const { container: bad } = render(
      <JobCard
        job={baseJob}
        lastRun={{ ...lastRun, status: RunStatus.Error }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(bad.querySelector('.sv-job-card__status-icon')?.textContent).not.toBe(
      ok.querySelector('.sv-job-card__status-icon')?.textContent,
    );
  });

  it('keeps action buttons OUT of the expand/collapse button', () => {
    render(
      <JobCard
        job={{ ...baseJob, type: 'workflow' }}
        workflow={sampleWorkflow}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    const toggle = screen.getByRole('button', { name: /Test Backup/i });
    expect(toggle).toHaveAttribute('aria-expanded');
    expect(toggle.querySelector('button')).toBeNull();
    expect(toggle.contains(screen.getByLabelText('jobs.cardStart'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// APP-7 / APP-27 — start in flight, preview entry point
// ---------------------------------------------------------------------------

describe('JobCard — start and preview', () => {
  it('disables the start button while the start request is in flight (APP-7)', () => {
    render(<JobCard job={baseJob} starting onStart={noop} onEdit={noop} onDelete={noop} />);
    expect(screen.getByLabelText('jobs.cardStart')).toBeDisabled();
  });

  it('offers a preview for a sync job and reports the job id (APP-27)', async () => {
    const onPreview = vi.fn();
    render(
      <JobCard job={baseJob} onStart={noop} onEdit={noop} onDelete={noop} onPreview={onPreview} />,
    );
    await userEvent.click(screen.getByLabelText('jobs.cardPreview'));
    expect(onPreview).toHaveBeenCalledWith('j1');
  });

  it('offers no preview for a workflow (the compare plan is per job)', () => {
    render(
      <JobCard
        job={{ ...baseJob, type: 'workflow' }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
        onPreview={vi.fn()}
      />,
    );
    expect(screen.queryByLabelText('jobs.cardPreview')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Plain-language summary — "what does this job do, and when?"
// ---------------------------------------------------------------------------

describe('JobCard — plain-language summary', () => {
  const mirrorJob: Job = {
    id: 'j1',
    name: 'Test Backup',
    description: '',
    type: JobType.SyncOne,
    source: { type: 'local', path: 'E:\\data' },
    destination: { type: 'local', path: 'D:\\backup' },
    triggers: [{ type: TriggerType.Schedule, cron: '0 3 * * *' }],
    filters: {},
    options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: true },
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  };
  const mirrorDisplay: DisplayJob = { ...baseJob, type: JobType.SyncOne, _job: mirrorJob };

  const step = (id: string, type: WorkflowStep['type'], config: Record<string, unknown>) => ({
    id,
    type,
    config,
    retryCount: 0,
    retryDelayMs: 5000,
  });
  const backupWorkflow: Workflow = {
    id: 'w1',
    name: 'Sicherung',
    description: '',
    steps: [
      step('source-1', 'source', { path: 'E:\\a' }),
      step('source-2', 'source', { path: 'E:\\b' }),
      step('backup-1', 'backup', {
        destDir: 'D:\\backup',
        nameTemplate: 'backup',
        packed: true,
        format: '7z',
      }),
      step('retention-1', 'retention', { destDir: 'D:\\backup', keepCount: 7 }),
    ],
    edges: [],
    triggers: [{ type: TriggerType.FileWatcher }],
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  };

  it('renders the What and When lines, each with its full text in `title`', () => {
    render(<JobCard job={mirrorDisplay} onStart={noop} onEdit={noop} onDelete={noop} />);
    const what = screen.getByText('jobs.summary.mirror(E:\\data|D:\\backup)');
    expect(what).toHaveAttribute('title', 'jobs.summary.mirror(E:\\data|D:\\backup)');
    const when = screen.getByText('schedule.descDaily(03:00)');
    expect(when).toHaveAttribute('title', 'schedule.descDaily(03:00)');
  });

  it('renders the details line for a Sicherung workflow', () => {
    render(
      <JobCard
        job={{ ...baseJob, id: 'w1', type: 'workflow', _workflow: backupWorkflow }}
        workflow={backupWorkflow}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByText('jobs.summary.backup(E:\\a, E:\\b|D:\\backup)')).toBeInTheDocument();
    expect(screen.getByText('simpleJob.whenAuto')).toBeInTheDocument();
    const details = screen.getByText('simpleJob.format7z, jobs.summary.keep(7)');
    expect(details).toHaveAttribute('title', 'simpleJob.format7z, jobs.summary.keep(7)');
  });

  it('drops the technical type label once a What line says what the job does', () => {
    render(
      <JobCard
        job={{ ...mirrorDisplay, enabled: false }}
        lastRun={lastRun}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.queryByText('jobs.sync-one')).toBeNull();
    // Last run and "Deaktiviert" stay in the meta row.
    expect(screen.getByText(/jobs\.cardLastRun/)).toBeInTheDocument();
    expect(screen.getByText('jobs.cardDisabled')).toBeInTheDocument();
  });

  it('drops the "Workflow" label for a Sicherung', () => {
    render(
      <JobCard
        job={{ ...baseJob, id: 'w1', type: 'workflow', _workflow: backupWorkflow }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.queryByText('jobs.workflow')).toBeNull();
  });

  it('keeps the type label when there is no summary data at all', () => {
    const { container } = render(
      <JobCard job={baseJob} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    expect(screen.getByText('jobs.backup')).toBeInTheDocument();
    expect(container.querySelector('.sv-job-card__summary')).toBeNull();
  });

  // Review 2026-11-12 #161: `jobs.sync-two` is no key — the card showed the
  // raw type "sync-two" as its label.
  it.each([
    ['sync-one', 'jobs.syncOne'],
    ['sync-two', 'jobs.syncTwo'],
  ] as const)('labels a %s job with its translated type', (type, key) => {
    render(
      <JobCard job={{ ...baseJob, type: type }} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    expect(screen.getByText(key)).toBeInTheDocument();
  });

  it('keeps the type label when only a When line exists (non-local job)', () => {
    const remote: Job = {
      ...mirrorJob,
      source: {
        type: 'ftp',
        host: 'nas',
        port: 21,
        username: 'u',
        password: 'p',
        path: '/share',
        secure: true,
      },
    };
    render(
      <JobCard
        job={{ ...mirrorDisplay, _job: remote }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByText('jobs.syncOne')).toBeInTheDocument();
    expect(screen.getByText('schedule.descDaily(03:00)')).toBeInTheDocument();
    expect(screen.queryByText(/jobs\.summary\.mirror/)).toBeNull();
  });

  it('is plain text outside the expand button — no extra interactive elements', () => {
    const { container } = render(
      <JobCard job={mirrorDisplay} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    const summary = container.querySelector('.sv-job-card__summary');
    expect(summary).not.toBeNull();
    expect(summary?.querySelector('button, a, input, [role]')).toBeNull();
    // #57: a plain sync job's header is not a button at all.
    const header = container.querySelector('.sv-job-card__toggle');
    expect(header).not.toBeNull();
    expect(header?.contains(summary)).toBe(false);
  });
});

// 0.10.4 §A.4: getStatusClass knew success / error / running / paused only —
// a Sicherung whose last run ended in a Warning, a cancel or a skip showed
// the neutral "idle" glyph, as though nothing had ever happened.
describe('last-run status glyphs (0.10.4)', () => {
  const workflowJob: DisplayJob = { ...baseJob, id: 'wf-1', type: 'workflow' };
  const wfRun: Run = { ...lastRun, jobId: 'wf-1', kind: 'workflow' };
  const cases: Array<{ status: RunStatus; cls: string; key: string }> = [
    { status: RunStatus.Warning, cls: 'warning', key: 'jobs.warning' },
    { status: RunStatus.Cancelled, cls: 'cancelled', key: 'jobs.cancelled' },
    { status: RunStatus.Skipped, cls: 'skipped', key: 'jobs.skipped' },
  ];

  for (const { status, cls, key } of cases) {
    it(`shows a ${status} Sicherung run as ${cls}, not as idle`, () => {
      const { container } = render(
        <JobCard
          job={workflowJob}
          lastRun={{ ...wfRun, status }}
          onStart={noop}
          onEdit={noop}
          onDelete={noop}
        />,
      );
      expect(container.querySelector(`.sv-job-card__status--${cls}`)).toBeInTheDocument();
      expect(container.querySelector('.sv-job-card__status--idle')).toBeNull();
      expect(screen.getByText(key)).toBeInTheDocument();
    });
  }
});

describe('JobCard — running Sicherung (0.10.4 §B.2)', () => {
  const T0 = 1_760_000_000_000;
  const workflowJob: DisplayJob = { ...baseJob, type: 'workflow' };
  const progress = (over: Partial<WorkflowRunProgress> = {}): WorkflowRunProgress => ({
    runId: 'r1',
    workflowId: 'j1',
    steps: new Map(),
    summary: null,
    isRunning: true,
    startedAt: T0,
    lastEventAt: T0,
    currentStepId: null,
    currentStepIndex: null,
    totalSteps: null,
    finalStatus: null,
    cancelled: false,
    ...over,
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Review 2026-11-12 #46: the history said "Abgebrochen" at once while the
  // card kept "running" with a live Stop button until the step let go.
  it('shows "being cancelled" while the cancelled run winds down', () => {
    render(
      <JobCard
        job={workflowJob}
        lastRun={{ ...lastRun, id: 'r1', kind: 'workflow', status: RunStatus.Cancelled }}
        runProgress={progress()}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByTestId('job-cancelling-j1')).toHaveTextContent('jobs.cancelling');
    const stop = screen.getByTestId('job-stop-j1');
    expect(stop).toBeDisabled();
    expect(stop).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('job-start-j1')).not.toBeInTheDocument();
  });

  it('an older cancelled run does not make the current one "being cancelled"', () => {
    render(
      <JobCard
        job={workflowJob}
        lastRun={{ ...lastRun, id: 'r0', kind: 'workflow', status: RunStatus.Cancelled }}
        runProgress={progress()}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.queryByTestId('job-cancelling-j1')).not.toBeInTheDocument();
    expect(screen.getByTestId('job-stop-j1')).toBeEnabled();
  });

  it('the stopping prop shows the same "being cancelled" state', () => {
    render(
      <JobCard
        job={workflowJob}
        runProgress={progress()}
        stopping
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByTestId('job-cancelling-j1')).toBeInTheDocument();
    expect(screen.getByTestId('job-stop-j1')).toBeDisabled();
  });

  // Review 2026-11-12 #45: the body said "Fehlgeschlagen" for a user cancel.
  it('the summary of a cancelled Sicherung says cancelled, not failed', async () => {
    const { container } = render(
      <JobCard
        job={workflowJob}
        runProgress={progress({
          isRunning: false,
          cancelled: true,
          finalStatus: 'cancelled',
          summary: {
            runId: 'r1',
            workflowId: 'j1',
            success: false,
            durationMs: 1,
            filesScanned: 0,
            filesCopied: 0,
            bytesTransferred: 0,
            throughputBytes: 0,
            errors: 1,
            skipped: 0,
            stepResults: [],
          },
        })}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    // #26: the body of a finished card is mounted once it is opened.
    await userEvent.click(screen.getByRole('button', { name: /Test Backup/ }));
    expect(container.querySelector('.sv-run-summary--cancelled')).not.toBeNull();
    expect(screen.queryByText('liveLog.failed')).not.toBeInTheDocument();
  });

  // Review 2026-11-12 #26: a collapsed card built, sorted and mounted its whole
  // live log and step graph, hidden only by CSS.
  describe('collapsed body (Review 2026-11-12 #26)', () => {
    const withLogs = (isRunning: boolean): WorkflowRunProgress =>
      progress({
        isRunning,
        steps: new Map([
          [
            's1',
            {
              stepId: 's1',
              stepType: 'source',
              status: isRunning ? 'running' : 'success',
              filesCopied: 0,
              filesTotal: 0,
              currentFile: '',
              durationMs: 0,
              logs: Array.from({ length: 300 }, (_, i) => ({
                timestamp: T0 + i,
                message: `line ${i}`,
                level: 'warn' as const,
              })),
            },
          ],
        ]),
      });

    it('mounts neither the log nor the step graph while collapsed', () => {
      const { container } = render(
        <JobCard
          job={workflowJob}
          workflow={sampleWorkflow}
          runProgress={withLogs(false)}
          onStart={noop}
          onEdit={noop}
          onDelete={noop}
        />,
      );
      expect(container.querySelector('.sv-job-card__body')).toBeNull();
      expect(container.querySelector('.sv-live-log')).toBeNull();
      // The toggle is still offered.
      expect(screen.getByRole('button', { name: /Test Backup/ })).toHaveAttribute(
        'aria-expanded',
        'false',
      );
    });

    it('shows every log row once expanded', async () => {
      const { container } = render(
        <JobCard
          job={workflowJob}
          workflow={sampleWorkflow}
          runProgress={withLogs(false)}
          onStart={noop}
          onEdit={noop}
          onDelete={noop}
        />,
      );
      await userEvent.click(screen.getByRole('button', { name: /Test Backup/ }));
      expect(container.querySelectorAll('.sv-live-log__entry')).toHaveLength(300);
    });

    it('a card with logs but no workflow still offers the toggle', () => {
      render(
        <JobCard
          job={workflowJob}
          runProgress={withLogs(false)}
          onStart={noop}
          onEdit={noop}
          onDelete={noop}
        />,
      );
      expect(screen.getByRole('button', { name: /Test Backup/ })).toHaveAttribute(
        'aria-expanded',
        'false',
      );
    });

    it('a running card shows its body without a click', () => {
      const { container } = render(
        <JobCard
          job={workflowJob}
          workflow={sampleWorkflow}
          runProgress={withLogs(true)}
          onStart={noop}
          onEdit={noop}
          onDelete={noop}
        />,
      );
      expect(container.querySelectorAll('.sv-live-log__entry')).toHaveLength(300);
    });
  });

  it('offers no Pause for a running Sicherung — it cannot pause', () => {
    render(
      <JobCard
        job={workflowJob}
        runProgress={progress()}
        onPause={vi.fn()}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.queryByLabelText('jobs.cardPause')).not.toBeInTheDocument();
    expect(screen.getByTestId('job-stop-j1')).toBeInTheDocument();
  });

  it('shows the live status while the Sicherung runs, and not after', () => {
    const { rerender } = render(
      <JobCard
        job={workflowJob}
        runProgress={progress()}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByTestId('workflow-live-j1')).toBeInTheDocument();
    rerender(
      <JobCard
        job={workflowJob}
        runProgress={progress({ isRunning: false })}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.queryByTestId('workflow-live-j1')).not.toBeInTheDocument();
  });

  it('counts the elapsed time from the run row when it is this run', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    render(
      <JobCard
        job={workflowJob}
        lastRun={{
          ...lastRun,
          id: 'r1',
          kind: 'workflow',
          status: RunStatus.Running,
          startedAt: T0 - 75_000,
        }}
        runProgress={progress()}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByTestId('workflow-live-step-j1')).toHaveTextContent(
      'liveCard.elapsed(01:15)',
    );
  });
});

// Review 2026-11-12 #83: a paused job no longer starts by schedule or file
// change. The card has to say so — otherwise a forgotten pause is a backup
// that silently never runs again.
describe('JobCard — paused (#83)', () => {
  it('says that automatic runs wait until the job is resumed', () => {
    render(
      <JobCard
        job={baseJob}
        lastRun={{ ...lastRun, status: RunStatus.Paused }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
        onResume={noop}
      />,
    );
    expect(screen.getByTestId('job-paused-hint-j1')).toHaveTextContent('jobs.cardPausedHint');
  });

  // Review 2026-11-12 #15: a pause lifts itself after 24 h; the card says when.
  it('says until when the pause holds when the run knows its pause start', () => {
    // Relative to now: the hint changes once the pause end has passed.
    const pausedAt = Date.now() - 60_000;
    render(
      <JobCard
        job={baseJob}
        lastRun={{ ...lastRun, status: RunStatus.Paused, pausedAt }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
        onResume={noop}
      />,
    );
    expect(screen.getByTestId('job-paused-hint-j1')).toHaveTextContent(
      `jobs.cardPausedUntilHint(${formatDate(pausedAt + PAUSE_AUTO_LIFT_MS)})`,
    );
  });

  // Follow-up of #15: the pause ends at the next automatic trigger, so the
  // run stays "paused" past its end. A date in the past read as a broken
  // pause; the card says that the pause is over.
  it('says that the pause is over once its end has passed', () => {
    const pausedAt = Date.now() - PAUSE_AUTO_LIFT_MS - 60_000;
    render(
      <JobCard
        job={baseJob}
        lastRun={{ ...lastRun, status: RunStatus.Paused, pausedAt }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
        onResume={noop}
      />,
    );
    expect(screen.getByTestId('job-paused-hint-j1')).toHaveTextContent('jobs.cardPauseExpiredHint');
  });

  it('shows no such hint for a job that is not paused', () => {
    render(
      <JobCard job={baseJob} lastRun={lastRun} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    expect(screen.queryByTestId('job-paused-hint-j1')).toBeNull();
  });
});

describe('JobCard — transfer speed (task 6)', () => {
  const running: Run = { ...lastRun, status: RunStatus.Running, throughputBytes: null };
  const progress: SyncProgress = {
    runId: 'r1',
    currentFile: 'a.iso',
    filesTotal: 3,
    filesCopied: 0,
    bytesTotal: 5e9,
    bytesCopied: 0,
    bytesPerSecond: 0,
    runStartedAt: Date.now(),
    currentFileBytes: 4e9,
  };

  // Review 2026-11-12 #105: a mirror that only removes files showed
  // "0 / 4" and "0 B von 0 B" for the whole run.
  it('a run that only deletes counts the deleted files and shows no byte figure', () => {
    const { container } = render(
      <JobCard
        job={baseJob}
        lastRun={running}
        liveProgress={{
          runId: 'r-delete-only',
          currentFile: 'old.txt',
          filesTotal: 4,
          filesCopied: 0,
          filesDeleted: 2,
          bytesTotal: 0,
          bytesCopied: 0,
          bytesPerSecond: 0,
          runStartedAt: Date.now(),
        }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(container.querySelector('.sv-running-job__files')).toHaveTextContent('2 / 4');
    expect(container.querySelector('.sv-running-job__pct')).toHaveTextContent('50%');
    expect(container.querySelector('.sv-running-job__bytes')).toBeNull();
  });

  it('a copying run keeps its byte figure', () => {
    const { container } = render(
      <JobCard
        job={baseJob}
        lastRun={running}
        liveProgress={{ ...progress, currentFileBytes: undefined }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(container.querySelector('.sv-running-job__files')).toHaveTextContent('0 / 3');
    expect(container.querySelector('.sv-running-job__bytes')).not.toBeNull();
  });

  it('big file in flight', () => {
    render(
      <JobCard
        job={baseJob}
        lastRun={running}
        liveProgress={progress}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByTestId('transfer-stats')).toHaveTextContent(
      `liveCard.bigFile(a.iso|${formatBytes(4e9)})`,
    );
  });

  it('the curve plots no frozen speed while a big file is in flight', async () => {
    vi.useFakeTimers();
    const { act } = await import('@testing-library/react');
    const { container } = render(
      <JobCard
        job={baseJob}
        lastRun={running}
        liveProgress={{ ...progress, runId: 'r-curve-big', bytesPerSecond: 2e6 }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    const points = container.querySelector('.sv-speed-curve__line')?.getAttribute('points') ?? '';
    const ys = points
      .split(' ')
      .filter((p) => p !== '')
      .map((p) => Number(p.split(',')[1]));
    expect(ys.length).toBeGreaterThan(0);
    // Every sample at the bottom (0 B/s plotted): the engine's last speed is
    // not drawn as if it were still being measured.
    expect(ys.every((y) => y === 44)).toBe(true);
    vi.useRealTimers();
  });

  it('a running sync shows Jetzt, Ø and a curve', () => {
    const { container } = render(
      <JobCard
        job={baseJob}
        lastRun={running}
        liveProgress={{ ...progress, currentFileBytes: undefined, bytesPerSecond: 2e6 }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByTestId('transfer-stats')).toHaveTextContent(
      `liveCard.speedNow(${formatBytes(2e6)}/s)`,
    );
    expect(container.querySelector('.sv-job-card__live svg[aria-hidden="true"]')).not.toBeNull();
  });

  it('last run average', () => {
    const run: Run = {
      ...lastRun,
      startedAt: 1_000_000,
      finishedAt: 1_000_000 + 20 * 60_000,
      throughputBytes: 30e9,
    };
    const { container } = render(
      <JobCard job={baseJob} lastRun={run} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    const meta = container.querySelector('.sv-job-card__meta');
    expect(meta).toHaveTextContent(`jobs.cardLastRunAvg(${formatBytes(25e6)}/s)`);
  });

  it('a last run that moved no bytes reads "—", not "0 B/s"', () => {
    const { container } = render(
      <JobCard
        job={baseJob}
        lastRun={{
          ...lastRun,
          startedAt: 1_000_000,
          finishedAt: 1_000_000 + 60_000,
          throughputBytes: 0,
        }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    const meta = container.querySelector('.sv-job-card__meta');
    expect(meta).toHaveTextContent('jobs.cardLastRunAvg(—)');
    expect(meta?.textContent).not.toContain('0 B/s');
  });

  it('no average for a run without throughput bytes', () => {
    const { container } = render(
      <JobCard
        job={baseJob}
        lastRun={{ ...lastRun, throughputBytes: null }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(container.querySelector('.sv-job-card__meta')?.textContent).not.toContain(
      'cardLastRunAvg',
    );
  });
});

describe('JobCard — sync strip announcement', () => {
  it('announces progress through one polite line, not the ticking strip', () => {
    const { container } = render(
      <JobCard
        job={baseJob}
        lastRun={{ ...lastRun, status: RunStatus.Running, throughputBytes: null }}
        liveProgress={{
          runId: 'r1',
          currentFile: 'x',
          filesTotal: 4,
          filesCopied: 1,
          bytesTotal: 100,
          bytesCopied: 47,
          bytesPerSecond: 10,
        }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    const strip = container.querySelector('.sv-job-card__live');
    expect(strip?.getAttribute('aria-live')).toBeNull();
    const live = strip?.querySelectorAll('[aria-live="polite"]');
    expect(live).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Review 2026-11-12 #57 — result as text, its reason, the way to the log, and
// no dead expand toggle
// ---------------------------------------------------------------------------

describe('JobCard — last result (#57)', () => {
  it.each([
    [RunStatus.Error, 'jobs.cardError'],
    [RunStatus.Warning, 'jobs.warning'],
  ])('shows a %s result as visible text, once', (status, key) => {
    const { container } = render(
      <JobCard
        job={baseJob}
        lastRun={{ ...lastRun, status }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    const label = container.querySelector('.sv-job-card__status-text');
    expect(label).toHaveTextContent(key);
    expect(label).not.toHaveClass('sv-sr-only');
    expect(screen.getAllByText(key)).toHaveLength(1);
  });

  it('shows the reason of a failed run, with the full text in title', () => {
    render(
      <JobCard
        job={baseJob}
        lastRun={{ ...lastRun, status: RunStatus.Error, errorMessage: 'Disk full' }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    const reason = screen.getByTestId('job-reason-j1');
    expect(reason).toHaveTextContent('Disk full');
    expect(reason).toHaveAttribute('title', 'Disk full');
  });

  // The stored message is the English diagnostic; a known code is shown in
  // the user's language, as in Verlauf, with the diagnostic in title.
  it('shows the translated reason for a known code', () => {
    render(
      <JobCard
        job={baseJob}
        lastRun={{
          ...lastRun,
          status: RunStatus.Warning,
          errorMessage: 'Some files were not backed up',
          errorCode: 'RUN_PARTIAL',
        }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    const reason = screen.getByTestId('job-reason-j1');
    expect(reason).toHaveTextContent('runReason.partial');
    expect(reason).toHaveAttribute('title', 'Some files were not backed up');
  });

  // Review 2026-11-12 #58: a plain sync job's reasons carry codes too.
  it.each([
    ['RUN_WITHHELD_DELETES', 'runReason.withheldDeletes'],
    ['root-unreachable', 'simpleJob.error.rootUnreachable'],
  ])('shows the translated reason of a plain job run (%s)', (errorCode, key) => {
    const message = 'Source folder is empty — 812 deletion(s) on the destination were withheld';
    render(
      <JobCard
        job={baseJob}
        lastRun={{ ...lastRun, status: RunStatus.Warning, errorMessage: message, errorCode }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    const reason = screen.getByTestId('job-reason-j1');
    expect(reason).toHaveTextContent(key);
    expect(reason).not.toHaveTextContent('Source folder is empty');
    expect(reason).toHaveAttribute('title', message);
  });

  it('shows no reason for a successful or a running run', () => {
    const { rerender } = render(
      <JobCard
        job={baseJob}
        lastRun={{ ...lastRun, errorMessage: 'old' }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.queryByTestId('job-reason-j1')).toBeNull();
    rerender(
      <JobCard
        job={baseJob}
        lastRun={{ ...lastRun, status: RunStatus.Running, errorMessage: 'old' }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.queryByTestId('job-reason-j1')).toBeNull();
  });

  it('offers the run log of the last run, outside the toggle', async () => {
    const onShowLog = vi.fn();
    render(
      <JobCard
        job={baseJob}
        lastRun={lastRun}
        onShowLog={onShowLog}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    const button = screen.getByTestId('job-log-j1');
    // Review 2026-11-12 #86: the button says whose log it opens.
    expect(button).toHaveAccessibleName('runLog.openFor(Test Backup)');
    expect(button.closest('.sv-job-card__toggle')).toBeNull();
    await userEvent.click(button);
    expect(onShowLog).toHaveBeenCalledWith('r1', 'Test Backup');
  });

  it('offers no log button without a last run', () => {
    render(<JobCard job={baseJob} onShowLog={noop} onStart={noop} onEdit={noop} onDelete={noop} />);
    expect(screen.queryByTestId('job-log-j1')).toBeNull();
  });

  it('a plain sync job has no expand toggle that opens nothing', () => {
    const { container } = render(
      <JobCard job={baseJob} lastRun={lastRun} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    expect(container.querySelector('[aria-expanded]')).toBeNull();
    expect(container.querySelector('.sv-job-card__body')).toBeNull();
    expect(screen.getByText('Test Backup')).toBeInTheDocument();
  });

  it('a Sicherung keeps its toggle', async () => {
    render(
      <JobCard
        job={{ ...baseJob, type: 'workflow' }}
        workflow={sampleWorkflow}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    const toggle = screen.getByRole('button', { name: /Test Backup/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
  });
});

// ---------------------------------------------------------------------------
// Review 2026-11-12 #56 — Stop says what it does
// ---------------------------------------------------------------------------

describe('JobCard — Stop label (#56)', () => {
  it('the Stop button carries the visible word, not only a glyph', () => {
    render(
      <JobCard
        job={baseJob}
        lastRun={{ ...lastRun, status: RunStatus.Running }}
        onStop={noop}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    const stop = screen.getByTestId('job-stop-j1');
    expect(stop).toHaveTextContent('jobs.cardStop');
    expect(stop).toHaveAccessibleName('jobs.cardStop');
  });
});

// ---------------------------------------------------------------------------
// Review 2026-11-12 #84 — a paused job can be discarded or started fresh
// ---------------------------------------------------------------------------

describe('JobCard — paused job controls (#84)', () => {
  const pausedRun: Run = { ...lastRun, status: RunStatus.Paused };

  it('offers Resume, Discard and Restart', async () => {
    const onStop = vi.fn();
    const onStart = vi.fn();
    const onResume = vi.fn();
    render(
      <JobCard
        job={baseJob}
        lastRun={pausedRun}
        onResume={onResume}
        onStop={onStop}
        onStart={onStart}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByLabelText('jobs.cardResume')).toBeInTheDocument();
    // #64: both ask first (see "run actions in words").
    await userEvent.click(screen.getByLabelText('jobs.cardDiscardPaused'));
    await userEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', {
        name: 'jobs.cardDiscardPaused',
      }),
    );
    expect(onStop).toHaveBeenCalledWith('j1', false);
    await userEvent.click(screen.getByLabelText('jobs.cardRestart'));
    await userEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'jobs.cardRestart' }),
    );
    expect(onStart).toHaveBeenCalledWith('j1', false);
  });

  it('offers no Discard without onStop', () => {
    render(
      <JobCard job={baseJob} lastRun={pausedRun} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    expect(screen.queryByLabelText('jobs.cardDiscardPaused')).toBeNull();
  });

  it('a running job shows neither Discard nor Restart', () => {
    render(
      <JobCard
        job={baseJob}
        lastRun={{ ...lastRun, status: RunStatus.Running }}
        onStop={noop}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.queryByLabelText('jobs.cardDiscardPaused')).toBeNull();
    expect(screen.queryByLabelText('jobs.cardRestart')).toBeNull();
  });

  it('while a pause is pending, Pause is disabled and the card says so', () => {
    render(
      <JobCard
        job={baseJob}
        lastRun={{ ...lastRun, status: RunStatus.Running }}
        pausing
        onPause={noop}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByLabelText('jobs.cardPause')).toBeDisabled();
    expect(screen.getByTestId('job-pausing-j1')).toHaveTextContent('jobs.cardPausing');
  });
});

// Review 2026-11-12 #39: the "Deaktiviert" filter and badge existed, but no
// control could switch a job off or on.
describe('JobCard — switch a job off and on (#39)', () => {
  it('offers "deactivate" on an active job and reports the click', async () => {
    const onToggleEnabled = vi.fn();
    render(
      <JobCard
        job={baseJob}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
        onToggleEnabled={onToggleEnabled}
      />,
    );
    const btn = screen.getByTestId('job-toggle-enabled-j1');
    expect(btn).toHaveAccessibleName('jobs.cardDisable');
    await userEvent.click(btn);
    expect(onToggleEnabled).toHaveBeenCalledWith('j1', false);
  });

  it('offers "activate" on a disabled job, next to its "Deaktiviert" status', () => {
    render(
      <JobCard
        job={{ ...baseJob, enabled: false }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
        onToggleEnabled={vi.fn()}
      />,
    );
    expect(screen.getByTestId('job-toggle-enabled-j1')).toHaveAccessibleName('jobs.cardEnable');
    expect(screen.getByText('jobs.cardDisabled')).toBeInTheDocument();
  });

  it('shows no switch without a handler', () => {
    render(<JobCard job={baseJob} onStart={noop} onEdit={noop} onDelete={noop} />);
    expect(screen.queryByTestId('job-toggle-enabled-j1')).not.toBeInTheDocument();
  });
});

// Review 2026-11-12 #178: the name is cut off by an ellipsis on a narrow card;
// its tooltip shows it in full.
describe('JobCard — the full name on hover (#178)', () => {
  it('gives the name a title', () => {
    const name = 'Praxisdaten → NAS M: (täglich, 7 Versionen, mit Prüfung und Bericht)';
    const { container } = render(
      <JobCard job={{ ...baseJob, name }} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    expect(container.querySelector('.sv-job-card__name')).toHaveAttribute('title', name);
  });
});

// Review 2026-11-12 #64: the run actions say what they do in words; on a
// paused card "Fortsetzen" comes first, and restarting or discarding the
// paused run asks first — both throw its progress away.
describe('JobCard — run actions in words (#64)', () => {
  const pausedRun: Run = { ...lastRun, status: RunStatus.Paused };

  function actionTexts(container: HTMLElement): string[] {
    return Array.from(container.querySelectorAll('.sv-job-card__actions button')).map(
      (b) => b.textContent?.trim() ?? '',
    );
  }

  it('an idle card says "Starten"', () => {
    render(<JobCard job={baseJob} onStart={noop} onEdit={noop} onDelete={noop} />);
    expect(screen.getByTestId('job-start-j1')).toHaveTextContent('jobs.cardStart');
  });

  it('a paused card puts "Fortsetzen" first, then "Neu starten" and "Verwerfen", all in words', () => {
    const { container } = render(
      <JobCard
        job={baseJob}
        lastRun={pausedRun}
        onResume={noop}
        onStop={noop}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    const texts = actionTexts(container);
    const resume = texts.findIndex((x) => x.includes('jobs.cardResume'));
    const restart = texts.findIndex((x) => x.includes('jobs.cardRestart'));
    const discard = texts.findIndex((x) => x.includes('jobs.cardDiscard'));
    expect(resume).toBe(0);
    expect(restart).toBeGreaterThan(resume);
    expect(discard).toBeGreaterThan(restart);
    const runActions = [texts[resume], texts[restart], texts[discard]];
    expect(new Set(runActions).size).toBe(3);
  });

  it.each([
    ['jobs.cardDiscardPaused', 'onStop'],
    ['jobs.cardRestart', 'onStart'],
  ])('%s asks before it throws the paused run away', async (label, which) => {
    const onStop = vi.fn();
    const onStart = vi.fn();
    render(
      <JobCard
        job={baseJob}
        lastRun={pausedRun}
        onResume={noop}
        onStop={onStop}
        onStart={onStart}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    const spy = which === 'onStop' ? onStop : onStart;
    await userEvent.click(screen.getByLabelText(label));
    expect(spy).not.toHaveBeenCalled();
    const dialog = screen.getByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'common.cancel' }));
    expect(spy).not.toHaveBeenCalled();
    await userEvent.click(screen.getByLabelText(label));
    await userEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: label }),
    );
    expect(spy).toHaveBeenCalledWith('j1', false);
  });
});

// Review 2026-11-12 #37: Start turns into Stop in the same place. A double
// click (or RDP lag) must not stop the run it just started.
describe('JobCard — Stop arms after the start (#37)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const running: Run = { ...lastRun, status: RunStatus.Running, finishedAt: null };

  it('a Stop that just appeared ignores the click; it works a moment later', () => {
    vi.useFakeTimers();
    const onStop = vi.fn();
    const { rerender } = render(
      <JobCard job={baseJob} onStop={onStop} onStart={noop} onEdit={noop} onDelete={noop} />,
    );
    rerender(
      <JobCard
        job={baseJob}
        lastRun={running}
        onStop={onStop}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    const stop = screen.getByTestId('job-stop-j1');
    expect(stop).toBeDisabled();
    fireEvent.click(stop);
    expect(onStop).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(STOP_ARM_DELAY_MS);
    });
    expect(stop).toBeEnabled();
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledWith('j1', false);
  });

  it('a card that is already running when shown can be stopped at once', () => {
    const onStop = vi.fn();
    render(
      <JobCard
        job={baseJob}
        lastRun={running}
        onStop={onStop}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByTestId('job-stop-j1')).toBeEnabled();
  });

  it('Stop stays disabled while the start request is in flight', () => {
    render(
      <JobCard
        job={baseJob}
        lastRun={running}
        starting
        onStop={noop}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByTestId('job-stop-j1')).toBeDisabled();
  });
});

// Review 2026-11-12 #136: the remaining card actions carry their word too,
// and Delete never shares the "✕" of "Verwerfen" on a paused card.
describe('JobCard — every action in words (#136)', () => {
  const pausedRun: Run = { ...lastRun, status: RunStatus.Paused };

  it('Edit, Delete, Preview and the log button show their word', () => {
    render(
      <JobCard
        job={baseJob}
        lastRun={lastRun}
        onShowLog={noop}
        onPreview={noop}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByLabelText('jobs.cardEdit')).toHaveTextContent('jobs.cardEdit');
    expect(screen.getByLabelText('jobs.cardDelete')).toHaveTextContent('jobs.cardDelete');
    expect(screen.getByTestId('job-preview-j1')).toHaveTextContent('jobs.cardPreviewShort');
    expect(screen.getByTestId('job-log-j1')).toHaveTextContent('runLog.title');
  });

  it('no two actions of a paused card share a glyph; Delete is no "✕"', () => {
    const { container } = render(
      <JobCard
        job={baseJob}
        lastRun={pausedRun}
        onShowLog={noop}
        onPreview={noop}
        onResume={noop}
        onStop={noop}
        onToggleEnabled={noop}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    const glyphs = Array.from(container.querySelectorAll('.sv-job-card__actions button'))
      .map((b) => b.querySelector('[aria-hidden="true"]')?.textContent?.trim() ?? '')
      .filter((g) => g !== '');
    expect(new Set(glyphs).size).toBe(glyphs.length);
    expect(screen.getByLabelText('jobs.cardDelete').textContent).not.toContain('\u2715');
  });

  it('Delete still calls onDelete', async () => {
    const onDelete = vi.fn();
    render(<JobCard job={baseJob} onStart={noop} onEdit={noop} onDelete={onDelete} />);
    await userEvent.click(screen.getByLabelText('jobs.cardDelete'));
    expect(onDelete).toHaveBeenCalledWith('j1', false);
  });
});

// Review 2026-11-12 #170: after a run the card says what it did — from the
// stored run row, so a plain job and a reloaded Sicherung show it too.
describe('JobCard — what the last run did (#170)', () => {
  const t0 = 1_760_000_000_000;
  const done: Run = {
    ...lastRun,
    startedAt: t0,
    finishedAt: t0 + 12 * 60_000,
    filesCopied: 1204,
    filesDeleted: 812,
    bytesTotal: 3.2 * 1024 ** 3,
  };

  it('names copied, deleted, size and duration', () => {
    render(<JobCard job={baseJob} lastRun={done} onStart={noop} onEdit={noop} onDelete={noop} />);
    const line = screen.getByTestId('job-run-counts-j1');
    expect(line).toHaveTextContent(`jobs.cardCopied(${formatCount(1204)})`);
    expect(line).toHaveTextContent(`jobs.cardDeleted(${formatCount(812)})`);
    expect(line).toHaveTextContent(formatBytes(3.2 * 1024 ** 3));
    expect(line).toHaveTextContent('jobs.cardDuration 12 min');
  });

  it('a run that changed nothing says so', () => {
    render(
      <JobCard
        job={baseJob}
        lastRun={{ ...done, filesCopied: 0, filesDeleted: 0, bytesTotal: 0 }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByTestId('job-run-counts-j1')).toHaveTextContent('jobs.cardNoChanges');
  });

  it.each([
    ['running', { status: RunStatus.Running, finishedAt: null }],
    ['paused', { status: RunStatus.Paused, finishedAt: null }],
  ])('a %s run shows no counts', (_name, over) => {
    render(
      <JobCard
        job={baseJob}
        lastRun={{ ...done, ...over }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.queryByTestId('job-run-counts-j1')).toBeNull();
  });

  it('a Sicherung card without live progress (after a reload) shows them too', () => {
    render(
      <JobCard
        job={{ ...baseJob, type: 'workflow' }}
        workflow={sampleWorkflow}
        lastRun={done}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(screen.getByTestId('job-run-counts-j1')).toHaveTextContent('jobs.cardCopied');
  });
});

// Review 2026-11-12 (2) #168: "Letzte Sicherungen" was reachable only from
// the job editor.
describe('JobCard — the Sicherungen of a Sicherung', () => {
  function backupWorkflow(): Workflow {
    const built = buildJobPayload({
      ...defaultSimpleForm(),
      name: 'Praxis',
      sources: ['C:\\a'],
      destination: 'M:\\Sicherung',
      mode: 'backup',
      when: 'schedule',
      cron: '0 3 * * *',
      nameTemplate: 'Praxis_%YYYY%MM%DD',
      keepCount: 1,
    });
    if (built.kind !== 'workflow') throw new Error('expected a workflow payload');
    return {
      id: 'wf-1',
      createdAt: 0,
      updatedAt: 0,
      ...built.payload,
      description: '',
      enabled: true,
      // The real schema, so the fixture is what the service stores.
      steps: built.payload.steps.map((st) => WorkflowStepSchema.parse(st)),
    };
  }

  const rows = [
    {
      id: 'n',
      path: 'M:\\Sicherung\\Praxis_2.7z',
      kind: 'archive' as const,
      size: 1,
      createdAt: 2,
      exists: true,
    },
    {
      id: 'o',
      path: 'M:\\Sicherung\\Praxis_1.7z',
      kind: 'archive' as const,
      size: 1,
      createdAt: 1,
      exists: true,
    },
  ];

  it('lists them once the card is opened, marked with the saved keep count', async () => {
    const listBackups = vi.fn().mockResolvedValue(rows);
    render(
      <JobCard
        job={{ ...baseJob, id: 'wf-1', name: 'Praxis', type: 'workflow' }}
        workflow={backupWorkflow()}
        backupHistoryApi={{ listBackups }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(listBackups).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: /Praxis/ }));
    expect(await screen.findByTestId('backup-history-table')).toBeInTheDocument();
    expect(listBackups).toHaveBeenCalledWith('wf-1');
    expect(screen.getByTestId('state-prune-file-o')).toBeInTheDocument();
  });

  it('a workflow that is no Sicherung lists nothing', async () => {
    const listBackups = vi.fn().mockResolvedValue(rows);
    render(
      <JobCard
        job={{ ...baseJob, type: 'workflow' }}
        workflow={sampleWorkflow}
        backupHistoryApi={{ listBackups }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Test Backup/ }));
    expect(screen.queryByTestId('backup-history-table')).not.toBeInTheDocument();
    expect(listBackups).not.toHaveBeenCalled();
  });
});

// Review 2026-11-12 #140: counts follow the UI language, not the OS locale.
describe('JobCard — counts in the UI language', () => {
  afterEach(() => {
    document.documentElement.lang = '';
    vi.restoreAllMocks();
  });

  it('groups the copied count the German way in a German UI', () => {
    // The OS locale is English (an en-US Windows Server), the UI German.
    const osLocale = Number.prototype.toLocaleString;
    vi.spyOn(Number.prototype, 'toLocaleString').mockImplementation(function (this: number) {
      return osLocale.call(this, 'en-US');
    });
    document.documentElement.lang = 'de';
    render(
      <JobCard
        job={baseJob}
        lastRun={{ ...lastRun, filesCopied: 1234, filesDeleted: 5678 }}
        onStart={noop}
        onEdit={noop}
        onDelete={noop}
      />,
    );
    expect(document.body.textContent).toContain('jobs.cardCopied(1.234)');
    expect(document.body.textContent).toContain('jobs.cardDeleted(5.678)');
  });
});
