import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { LogLevel } from '@syncvault/core';
import type { LogEntry } from '@syncvault/core';
import { RunLogModal, RUN_LOG_PAGE_SIZE } from './RunLogModal.js';

// Mock useServiceApi. The REAL hook returns a STABLE (useMemo) reference, so
// the modal's fetch effect (deps: [runId, api]) runs once per run. The mock
// must mirror that — returning a fresh object each call would make the effect
// re-fire on every render and consume the queued mockResolvedValueOnce pages
// during mount, breaking the offset assertions in the load-more test.
const mockFetchRunDetails = vi.fn();
const mockApi = { fetchRunDetails: mockFetchRunDetails };
vi.mock('../hooks/useServiceApi.js', () => ({
  useServiceApi: () => mockApi,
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
        'runLog.loadMore': 'Weitere Einträge laden',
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

  // Perf audit (2026-05) H3: the run-detail endpoint is now paginated, so the
  // modal loads one page and offers "load more" instead of receiving every
  // log row at once.
  function makePage(start: number, count: number): LogEntry[] {
    return Array.from({ length: count }, (_unused, i) => ({
      id: start + i,
      runId: 'run-1',
      level: LogLevel.Info,
      message: `entry-${start + i}`,
      filePath: null,
      timestamp: 1709380392000 + start + i,
    }));
  }

  it('requests the first page with a bounded limit', async () => {
    mockFetchRunDetails.mockResolvedValue({ id: 'run-1', logs: [] });
    render(<RunLogModal runId="run-1" jobName="J" onClose={onClose} />);

    await waitFor(() => {
      expect(mockFetchRunDetails).toHaveBeenCalledWith('run-1', {
        limit: RUN_LOG_PAGE_SIZE,
        offset: 0,
      });
    });
  });

  it('shows a load-more button only when the first page is full', async () => {
    mockFetchRunDetails.mockResolvedValue({ id: 'run-1', logs: makePage(0, RUN_LOG_PAGE_SIZE) });
    render(<RunLogModal runId="run-1" jobName="J" onClose={onClose} />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Weitere Einträge laden' })).toBeInTheDocument();
    });
  });

  it('does not show load-more when the first page is not full', async () => {
    mockFetchRunDetails.mockResolvedValue({ id: 'run-1', logs: makePage(0, 3) });
    render(<RunLogModal runId="run-1" jobName="J" onClose={onClose} />);

    await waitFor(() => {
      expect(screen.getByText('entry-0')).toBeInTheDocument();
    });
    expect(
      screen.queryByRole('button', { name: 'Weitere Einträge laden' }),
    ).not.toBeInTheDocument();
  });

  it('fetches the next page at the right offset and appends it on load-more', async () => {
    mockFetchRunDetails
      .mockResolvedValueOnce({ id: 'run-1', logs: makePage(0, RUN_LOG_PAGE_SIZE) })
      .mockResolvedValueOnce({ id: 'run-1', logs: makePage(RUN_LOG_PAGE_SIZE, 2) });

    render(<RunLogModal runId="run-1" jobName="J" onClose={onClose} />);

    const loadMore = await screen.findByRole('button', { name: 'Weitere Einträge laden' });
    await userEvent.click(loadMore);

    await waitFor(() => {
      expect(mockFetchRunDetails).toHaveBeenLastCalledWith('run-1', {
        limit: RUN_LOG_PAGE_SIZE,
        offset: RUN_LOG_PAGE_SIZE,
      });
    });

    // Both the first page's last entry and the appended page are present.
    expect(screen.getByText(`entry-${RUN_LOG_PAGE_SIZE + 1}`)).toBeInTheDocument();
    // Second page was short → button disappears.
    expect(
      screen.queryByRole('button', { name: 'Weitere Einträge laden' }),
    ).not.toBeInTheDocument();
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

// Review 2026-11-12 #95: dates pinned to de-DE, and a dialog that took no
// focus, did not trap Tab and did not give focus back.
describe('RunLogModal — locale and focus (#95)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchRunDetails.mockResolvedValue({
      id: 'run-1',
      startedAt: 1709300000000,
      logs: [
        {
          id: 1,
          runId: 'run-1',
          level: LogLevel.Info,
          message: 'Copied a.txt',
          filePath: null,
          timestamp: 1709300001000,
        },
      ],
    });
  });

  it('formats times in the host locale, never a pinned de-DE', async () => {
    const time = vi.spyOn(Date.prototype, 'toLocaleTimeString');
    const date = vi.spyOn(Date.prototype, 'toLocaleDateString');
    render(<RunLogModal runId="run-1" jobName="A" onClose={vi.fn()} />);
    await screen.findByText('Copied a.txt');
    for (const call of [...time.mock.calls, ...date.mock.calls]) {
      expect(call[0]).not.toBe('de-DE');
    }
    time.mockRestore();
    date.mockRestore();
  });

  it('is modal, takes the focus and gives it back on close', async () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    const { unmount } = render(<RunLogModal runId="run-1" jobName="A" onClose={vi.fn()} />);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog.contains(document.activeElement)).toBe(true);
    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('Escape closes it exactly once', async () => {
    const onClose = vi.fn();
    render(<RunLogModal runId="run-1" jobName="A" onClose={onClose} />);
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

// Review 2026-11-12 #53: the history showed only the English diagnostic line
// of a failed Sicherung; the explanation existed only in the live view.
describe('RunLogModal — explains coded lines (#53)', () => {
  it('adds the sentence for a line code under the diagnostic line', async () => {
    mockFetchRunDetails.mockResolvedValue({
      id: 'run-1',
      startedAt: 1,
      logs: [
        {
          id: 1,
          runId: 'run-1',
          level: LogLevel.Error,
          message: '7-Zip binary not found',
          filePath: null,
          timestamp: 2,
          code: 'SEVENZIP_NOT_FOUND',
        },
        {
          id: 2,
          runId: 'run-1',
          level: LogLevel.Info,
          message: 'plain',
          filePath: null,
          timestamp: 3,
          code: null,
        },
      ],
    });
    render(<RunLogModal runId="run-1" jobName="A" onClose={vi.fn()} />);
    expect(await screen.findByText('7-Zip binary not found')).toBeInTheDocument();
    expect(screen.getByTestId('run-log-explain-SEVENZIP_NOT_FOUND')).toHaveTextContent(
      'simpleJob.error.sevenZipMissing',
    );
    expect(screen.getAllByTestId(/^run-log-explain-/)).toHaveLength(1);
  });
});
