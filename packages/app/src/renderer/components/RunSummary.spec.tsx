import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { RunSummary } from './RunSummary.js';
import type { RunSummaryEvent } from '@syncvault/core';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

describe('RunSummary', () => {
  const baseSummary: RunSummaryEvent = {
    runId: 'r1',
    workflowId: 'wf1',
    success: true,
    durationMs: 60000,
    filesScanned: 100,
    filesCopied: 80,
    bytesTransferred: 1024 * 1024 * 50,
    errors: 0,
    skipped: 20,
    stepResults: [],
    throughputBytes: 0,
  };

  it('renders summary data', () => {
    render(<RunSummary summary={baseSummary} />);
    expect(screen.getByText('liveLog.success')).toBeInTheDocument();
    expect(screen.getByText('100')).toBeInTheDocument();
    expect(screen.getByText('80')).toBeInTheDocument();
  });

  it('renders failed state', () => {
    render(<RunSummary summary={{ ...baseSummary, success: false }} />);
    expect(screen.getByText('liveLog.failed')).toBeInTheDocument();
  });

  // CORE-19: a successful run with a partial step skipped files — it is a
  // WARNING, never a clean green "success".
  it('renders a partial success as a warning, with icon and text', () => {
    const { container } = render(<RunSummary summary={{ ...baseSummary, partial: true }} />);
    expect(screen.getByText(/liveLog\.partial/)).toBeInTheDocument();
    expect(screen.queryByText('liveLog.success')).toBeNull();
    expect(container.querySelector('.sv-run-summary--warning')).not.toBeNull();
  });

  // Review 2026-11-12 #45: a run the user stopped is not a failure.
  it('renders a cancelled run as cancelled, with icon and text', () => {
    const { container } = render(
      <RunSummary summary={{ ...baseSummary, success: false }} cancelled />,
    );
    expect(screen.getByText('jobs.cancelled')).toBeInTheDocument();
    expect(screen.queryByText('liveLog.failed')).toBeNull();
    expect(container.querySelector('.sv-run-summary--cancelled')).not.toBeNull();
    expect(container.querySelector('.sv-run-summary--cancelled')?.textContent).toContain('\u2298');
  });

  it('formats bytes correctly', () => {
    render(<RunSummary summary={baseSummary} />);
    expect(screen.getByText('50,0 MB')).toBeInTheDocument();
  });

  it('formats duration correctly', () => {
    render(<RunSummary summary={baseSummary} />);
    expect(screen.getByText('1 min')).toBeInTheDocument();
  });

  // Review 2026-11-12 #121: a two-hour run read "125m 3s" — no hour unit.
  it('gives a long run its hours', () => {
    render(<RunSummary summary={{ ...baseSummary, durationMs: 7_503_000 }} />);
    expect(screen.getByText('2 h 5 min')).toBeInTheDocument();
  });

  it('renders all summary labels', () => {
    render(<RunSummary summary={baseSummary} />);
    expect(screen.getByText('liveLog.result')).toBeInTheDocument();
    expect(screen.getByText('liveLog.duration')).toBeInTheDocument();
    expect(screen.getByText('liveLog.filesScanned')).toBeInTheDocument();
    expect(screen.getByText('liveLog.filesCopied')).toBeInTheDocument();
    expect(screen.getByText('liveLog.bytesTransferred')).toBeInTheDocument();
    expect(screen.getByText('liveLog.errors')).toBeInTheDocument();
    expect(screen.getByText('liveLog.skipped')).toBeInTheDocument();
  });
});
