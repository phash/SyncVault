import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { LogLevel } from '@syncvault/core';
import { RunLogModal } from './RunLogModal.js';

// Mock useServiceApi
const mockFetchRunDetails = vi.fn();
vi.mock('../hooks/useServiceApi.js', () => ({
  useServiceApi: () => ({
    fetchRunDetails: mockFetchRunDetails,
  }),
}));

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const map: Record<string, string> = {
        'runLog.title': 'Ausführungslog',
        'runLog.noLogs': 'Keine Log-Einträge vorhanden',
        'runLog.close': 'Schließen',
        'runLog.loading': 'Log wird geladen…',
        'runLog.error': 'Log konnte nicht geladen werden',
      };
      return map[key] ?? key;
    },
  }),
}));

describe('RunLogModal', () => {
  const onClose = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows loading state initially', () => {
    mockFetchRunDetails.mockReturnValue(new Promise(() => {})); // never resolves
    render(<RunLogModal runId="run-1" jobName="Copy A to B" onClose={onClose} />);
    expect(screen.getByText('Log wird geladen…')).toBeInTheDocument();
  });

  it('renders log entries after loading', async () => {
    mockFetchRunDetails.mockResolvedValue({
      id: 'run-1',
      jobId: 'job-1',
      status: 'success',
      startedAt: 1709380392000,
      finishedAt: 1709380394000,
      logs: [
        {
          id: 1,
          runId: 'run-1',
          level: LogLevel.Info,
          message: 'Run gestartet',
          filePath: null,
          timestamp: 1709380392000,
        },
        {
          id: 2,
          runId: 'run-1',
          level: LogLevel.Info,
          message: 'FileA → FileB',
          filePath: 'FileA',
          timestamp: 1709380393000,
        },
        {
          id: 3,
          runId: 'run-1',
          level: LogLevel.Error,
          message: 'Zugriff verweigert',
          filePath: 'FileC',
          timestamp: 1709380393500,
        },
      ],
    });

    render(<RunLogModal runId="run-1" jobName="Copy A to B" onClose={onClose} />);

    await waitFor(() => {
      expect(screen.getByText('Run gestartet')).toBeInTheDocument();
    });
    expect(screen.getByText('FileA → FileB')).toBeInTheDocument();
    expect(screen.getByText('Zugriff verweigert')).toBeInTheDocument();
  });

  it('shows empty state when no logs', async () => {
    mockFetchRunDetails.mockResolvedValue({
      id: 'run-1',
      logs: [],
    });

    render(<RunLogModal runId="run-1" jobName="Copy A to B" onClose={onClose} />);

    await waitFor(() => {
      expect(screen.getByText('Keine Log-Einträge vorhanden')).toBeInTheDocument();
    });
  });

  it('closes on Escape key', async () => {
    mockFetchRunDetails.mockResolvedValue({ id: 'run-1', logs: [] });
    render(<RunLogModal runId="run-1" jobName="Copy A to B" onClose={onClose} />);

    await waitFor(() => {
      expect(screen.getByText('Keine Log-Einträge vorhanden')).toBeInTheDocument();
    });

    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on close button click', async () => {
    mockFetchRunDetails.mockResolvedValue({ id: 'run-1', logs: [] });
    render(<RunLogModal runId="run-1" jobName="Copy A to B" onClose={onClose} />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Schließen' })).toBeInTheDocument();
    });

    await userEvent.click(screen.getByRole('button', { name: 'Schließen' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on backdrop click', async () => {
    mockFetchRunDetails.mockResolvedValue({ id: 'run-1', logs: [] });
    render(<RunLogModal runId="run-1" jobName="Copy A to B" onClose={onClose} />);

    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    // Click the backdrop (the outer overlay div)
    const backdrop = screen.getByRole('dialog').parentElement!;
    await userEvent.click(backdrop);
    expect(onClose).toHaveBeenCalled();
  });

  it('applies error styling to error-level log entries', async () => {
    mockFetchRunDetails.mockResolvedValue({
      id: 'run-1',
      logs: [
        {
          id: 1,
          runId: 'run-1',
          level: LogLevel.Error,
          message: 'Failed',
          filePath: 'f.txt',
          timestamp: Date.now(),
        },
      ],
    });

    render(<RunLogModal runId="run-1" jobName="Test" onClose={onClose} />);

    await waitFor(() => {
      const entry = screen.getByText('Failed').closest('.sv-run-log__entry');
      expect(entry).toHaveClass('sv-run-log__entry--error');
    });
  });
});
