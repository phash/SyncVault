// ---------------------------------------------------------------------------
// SyncVault — a running Sicherung card does not rebuild its log per frame
// ---------------------------------------------------------------------------
// Review 2026-11-12 #95: every step:progress commit (10 Hz) re-flattened and
// re-sorted the whole step log and re-rendered every LiveLog row and the step
// list, although no line and no status changed. The card is re-rendered with
// the same props tree (no `wrapper`, which would remount it).
// ---------------------------------------------------------------------------

import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { Workflow } from '@syncvault/core';
import type { StepProgress, WorkflowRunProgress } from '../hooks/useWorkflowProgress.js';
import { JobCard } from './JobCard.js';
import type { DisplayJob } from './JobCard.js';

const timeSpy = vi.hoisted(() => vi.fn());
vi.mock('../utils/format.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../utils/format.js')>();
  timeSpy.mockImplementation(real.formatTimeWithSeconds);
  return { ...real, formatTimeWithSeconds: timeSpy };
});
const labelSpy = vi.hoisted(() => vi.fn());
vi.mock('../utils/step-label.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../utils/step-label.js')>();
  labelSpy.mockImplementation(real.stepLabel);
  return { ...real, stepLabel: labelSpy };
});
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

const noop = (): void => {};
const T0 = 1_760_000_000_000;
const job: DisplayJob = {
  id: 'wf',
  name: 'Fotos',
  description: '',
  type: 'workflow',
  enabled: true,
};
const workflow: Workflow = {
  id: 'wf',
  name: 'Fotos',
  description: '',
  enabled: true,
  steps: [
    { id: 's1', type: 'source', config: { path: '/src' }, retryCount: 0, retryDelayMs: 0 },
    { id: 's2', type: 'copy', config: { destPath: '/dst' }, retryCount: 0, retryDelayMs: 0 },
  ],
  edges: [{ id: 'e1', from: 's1', to: 's2', condition: 'always' }],
  triggers: [],
  createdAt: 0,
  updatedAt: 0,
};

type Logs = StepProgress['logs'];
const lines = (from: number, n: number): Logs =>
  Array.from({ length: n }, (_u, i) => ({
    id: from + i,
    timestamp: T0 + from + i,
    message: `line ${from + i}`,
    level: 'warn' as const,
  }));

function step(id: string, logs: Logs, filesCopied: number): StepProgress {
  return {
    stepId: id,
    stepType: id === 's1' ? 'source' : 'copy',
    status: id === 's1' ? 'success' : 'running',
    filesCopied,
    filesTotal: 100,
    currentFile: 'a.txt',
    logs,
    durationMs: 0,
  };
}

function run(l1: Logs, l2: Logs, filesCopied: number): WorkflowRunProgress {
  return {
    runId: 'r1',
    workflowId: 'wf',
    steps: new Map([
      ['s1', step('s1', l1, 0)],
      ['s2', step('s2', l2, filesCopied)],
    ]),
    summary: null,
    isRunning: true,
    startedAt: T0,
    lastEventAt: T0,
    currentStepId: 's2',
    currentStepIndex: 1,
    totalSteps: 2,
    finalStatus: null,
    cancelled: false,
  };
}

function card(progress: WorkflowRunProgress): React.JSX.Element {
  return (
    <JobCard
      job={job}
      workflow={workflow}
      runProgress={progress}
      onStart={noop}
      onEdit={noop}
      onDelete={noop}
    />
  );
}

afterEach(() => {
  timeSpy.mockClear();
  labelSpy.mockClear();
});

describe('JobCard — the live log of a running Sicherung (#95)', () => {
  it('a progress frame without a new line or status renders no log row and no step', () => {
    const l1 = lines(0, 50);
    const l2 = lines(50, 50);
    const { rerender } = render(card(run(l1, l2, 1)));
    expect(screen.getByText('line 99')).toBeInTheDocument();
    timeSpy.mockClear();
    labelSpy.mockClear();
    rerender(card(run(l1, l2, 2)));
    expect(timeSpy).not.toHaveBeenCalled();
    // The step list names every step when it renders; the live line above it
    // names the current step once per frame (it shows the live figures).
    expect(labelSpy.mock.calls.length).toBeLessThan(workflow.steps.length);
  });

  it('a new line renders the log again and shows it', () => {
    const l1 = lines(0, 5);
    const { rerender } = render(card(run(l1, lines(5, 5), 1)));
    timeSpy.mockClear();
    rerender(card(run(l1, lines(5, 6), 2)));
    expect(timeSpy).toHaveBeenCalled();
    expect(screen.getByText('line 10')).toBeInTheDocument();
  });
});
