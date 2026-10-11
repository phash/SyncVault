import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import type { Workflow, WorkflowStep } from '@syncvault/core';
import { TriggerType } from '@syncvault/core';
import { ANNOUNCE_INTERVAL_MS, WorkflowLiveStatus, formatElapsed } from './WorkflowLiveStatus.js';
import type { StepProgress, WorkflowRunProgress } from '../hooks/useWorkflowProgress.js';

// Key + interpolation values, so a test sees exactly what reaches `t`.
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

const T0 = 1_760_000_000_000;

function wfStep(
  id: string,
  type: WorkflowStep['type'],
  config: Record<string, unknown>,
): WorkflowStep {
  return { id, type, config, retryCount: 0, retryDelayMs: 0 };
}

const workflow: Workflow = {
  id: 'w1',
  name: 'Daily T2 Backup',
  description: '',
  steps: [
    wfStep('source-1', 'source', { path: '/a' }),
    wfStep('source-2', 'source', { path: '/b' }),
    wfStep('backup-1', 'backup', { destDir: '/d', nameTemplate: 'x', packed: true, format: '7z' }),
    wfStep('retention-1', 'retention', { destDir: '/d', keepCount: 3 }),
  ],
  edges: [],
  triggers: [{ type: TriggerType.Manual }],
  enabled: true,
  createdAt: 0,
  updatedAt: 0,
};

function stepProgress(over: Partial<StepProgress> = {}): StepProgress {
  return {
    stepId: 'backup-1',
    stepType: 'backup',
    status: 'running',
    filesCopied: 0,
    filesTotal: 0,
    currentFile: '',
    logs: [],
    durationMs: 0,
    ...over,
  };
}

function run(
  step: Partial<StepProgress> = {},
  over: Partial<WorkflowRunProgress> = {},
): WorkflowRunProgress {
  const s = stepProgress(step);
  return {
    runId: 'r1',
    workflowId: 'w1',
    steps: new Map([[s.stepId, s]]),
    summary: null,
    isRunning: true,
    startedAt: T0,
    lastEventAt: T0,
    currentStepId: s.stepId,
    currentStepIndex: workflow.steps.findIndex((w) => w.id === s.stepId),
    totalSteps: workflow.steps.length,
    ...over,
  };
}

const PROPS = { jobId: 'w1', jobName: 'Daily T2 Backup', workflow, startedAt: T0 };

afterEach(() => {
  vi.useRealTimers();
});

describe('formatElapsed', () => {
  it('reads mm:ss, and h:mm:ss past an hour', () => {
    expect(formatElapsed(0)).toBe('00:00');
    expect(formatElapsed(134_000)).toBe('02:14');
    expect(formatElapsed(3_723_000)).toBe('1:02:03');
    expect(formatElapsed(-5_000)).toBe('00:00');
  });
});

describe('WorkflowLiveStatus', () => {
  it('names the elapsed time and the translated step, and ticks every second', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 134_000);
    render(<WorkflowLiveStatus {...PROPS} run={run({}, { lastEventAt: T0 + 133_000 })} />);
    const line = screen.getByTestId('workflow-live-step-w1');
    expect(line).toHaveTextContent(
      'liveCard.elapsedStep(02:14|3|4|liveCard.step.backupPacked(7z))',
    );
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(line).toHaveTextContent('liveCard.elapsedStep(02:15|');
  });

  it('says only how long it runs while no step is known yet', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 5_000);
    render(
      <WorkflowLiveStatus
        {...PROPS}
        run={run({}, { currentStepId: null, currentStepIndex: null, totalSteps: null })}
      />,
    );
    expect(screen.getByTestId('workflow-live-step-w1')).toHaveTextContent(
      'liveCard.elapsed(00:05)',
    );
  });

  it('draws a determinate bar from the step percent', () => {
    render(
      <WorkflowLiveStatus {...PROPS} run={run({ percent: 52, filesCopied: 95, filesTotal: 95 })} />,
    );
    expect(screen.getByTestId('workflow-live-bar-w1')).toHaveAttribute('aria-valuenow', '52');
    expect(screen.getByTestId('workflow-live-percent-w1')).toHaveTextContent(
      'liveCard.percent(52)',
    );
    // Owner decision F18: percent and file count show together when both are known.
    expect(screen.getByTestId('workflow-live-files-w1')).toHaveTextContent('liveCard.files(95|95)');
  });

  it('falls back to files x of y without a percent', () => {
    render(<WorkflowLiveStatus {...PROPS} run={run({ filesCopied: 49, filesTotal: 95 })} />);
    expect(screen.getByTestId('workflow-live-bar-w1')).toHaveAttribute('aria-valuenow', '52');
    expect(screen.getByTestId('workflow-live-files-w1')).toHaveTextContent('liveCard.files(49|95)');
  });

  it('shows a calm indeterminate bar when neither is known', () => {
    const { container } = render(<WorkflowLiveStatus {...PROPS} run={run()} />);
    const bar = screen.getByTestId('workflow-live-bar-w1');
    expect(bar).not.toHaveAttribute('aria-valuenow');
    expect(bar).toHaveAttribute('aria-valuetext', 'liveCard.working');
    expect(container.querySelector('.sv-wf-live__indeterminate')).not.toBeNull();
  });

  it('shows the entry being worked on, full name in the title', () => {
    render(
      <WorkflowLiveStatus
        {...PROPS}
        run={run({ percent: 10, currentFile: 'daten/rechnung.pdf' })}
      />,
    );
    expect(screen.getByTitle('daten/rechnung.pdf')).toHaveTextContent('daten/rechnung.pdf');
  });

  it('counts the seconds since the last event', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 10_000);
    render(<WorkflowLiveStatus {...PROPS} run={run({}, { lastEventAt: T0 + 6_000 })} />);
    expect(screen.getByTestId('workflow-live-heartbeat-w1')).toHaveTextContent(
      'liveCard.lastActivity(4)',
    );
  });

  it('turns into a neutral 7-Zip note — not an error — after 60 s without an event', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 61_000);
    render(<WorkflowLiveStatus {...PROPS} run={run()} />);
    const heartbeat = screen.getByTestId('workflow-live-heartbeat-w1');
    expect(heartbeat).toHaveTextContent('liveCard.quietSevenZip(1)');
    expect(heartbeat).not.toHaveAttribute('role');
    expect(heartbeat.className).not.toMatch(/error|warn/);
  });

  it('uses the generic quiet note for a step that is not 7-Zip', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 60_000);
    render(<WorkflowLiveStatus {...PROPS} run={run({ stepId: 'source-1', stepType: 'source' })} />);
    expect(screen.getByTestId('workflow-live-heartbeat-w1')).toHaveTextContent('liveCard.quiet(1)');
  });

  it('announces through a throttled live region, never the ticking clock', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { rerender } = render(<WorkflowLiveStatus {...PROPS} run={run({ percent: 12 })} />);
    const live = screen.getByTestId('workflow-live-announce-w1');
    expect(live).toHaveAttribute('aria-live', 'polite');
    expect(screen.getByTestId('workflow-live-step-w1').closest('[aria-live]')).toBeNull();
    expect(screen.getByTestId('workflow-live-heartbeat-w1').closest('[aria-live]')).toBeNull();
    expect(live).toHaveTextContent(
      'liveCard.announcePercent(3|4|liveCard.step.backupPacked(7z)|10)',
    );

    rerender(<WorkflowLiveStatus {...PROPS} run={run({ percent: 25 })} />);
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(live).toHaveTextContent('|20)');

    rerender(<WorkflowLiveStatus {...PROPS} run={run({ percent: 37 })} />);
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(live).toHaveTextContent('|20)');
    act(() => {
      vi.advanceTimersByTime(ANNOUNCE_INTERVAL_MS);
    });
    expect(live).toHaveTextContent(
      'liveCard.announcePercent(3|4|liveCard.step.backupPacked(7z)|30)',
    );
  });
});
