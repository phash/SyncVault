import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { LogLevel } from '@syncvault/core';
import type { LogEntry } from '@syncvault/core';
import { RunLogModal, RUN_LOG_PAGE_SIZE } from './RunLogModal.js';
import { formatCount } from '../utils/format.js';
import {
  createFakeWebSocket,
  FakeWebSocketProvider,
  type FakeWebSocket,
} from '../test-utils/fake-web-socket.js';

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
    t: (key: string, opts?: Record<string, unknown>) => {
      const map: Record<string, string> = {
        'runLog.title': 'Ausführungslog',
        'runLog.noLogs': 'Keine Log-Einträge vorhanden',
        'runLog.close': 'Schließen',
        'runLog.loading': 'Log wird geladen…',
        'runLog.error': 'Log konnte nicht geladen werden',
        'runLog.loadMore': 'Weitere Einträge laden',
      };
      const text = map[key] ?? key;
      return opts ? `${text}(${Object.values(opts).map(String).join('|')})` : text;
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

// Review 2026-11-12 #58: a Sicherung's step and end lines were English only.
describe('RunLogModal — step lines in the user language (#58)', () => {
  it('shows the translated line and keeps the English one as its title', async () => {
    mockFetchRunDetails.mockResolvedValue({
      id: 'run-1',
      startedAt: 1,
      logs: [
        {
          id: 1,
          runId: 'run-1',
          level: LogLevel.Info,
          message: 'Step 1/2 started: source',
          filePath: null,
          timestamp: 2,
          code: 'WF_STEP_STARTED',
          params: { position: 1, total: 2, type: 'source' },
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
    // The mocked t renders `key(values)`.
    const line = await screen.findByText(/^runLog\.line\.stepStarted\(1\|2\|/);
    expect(line).toHaveAttribute('title', 'Step 1/2 started: source');
    expect(screen.queryByText('Step 1/2 started: source')).toBeNull();
    expect(screen.getByText('plain')).toBeInTheDocument();
  });
});

// Review 2026-11-12 #59: a failed or warned run opens on its problems; the
// header says when it ran and how it ended; the count says how much is left.
describe('RunLogModal — problems first (#59)', () => {
  beforeEach(() => vi.clearAllMocks());

  function entries(start: number, count: number, level = LogLevel.Info): LogEntry[] {
    return Array.from({ length: count }, (_unused, i) => ({
      id: start + i,
      runId: 'run-1',
      level,
      message: `${level}-${start + i}`,
      filePath: null,
      timestamp: 1709380392000 + start + i,
    }));
  }

  const warnedRun = {
    id: 'run-1',
    status: 'warning',
    startedAt: 1709380392000,
    total: 6214,
    problemCount: 4,
  };

  it('a warned run with many rows switches to its warnings and errors at once', async () => {
    mockFetchRunDetails.mockImplementation((_id: string, opts: { levels?: string[] }) =>
      Promise.resolve(
        opts.levels
          ? { ...warnedRun, total: 4, logs: entries(9000, 4, LogLevel.Error) }
          : { ...warnedRun, logs: entries(0, RUN_LOG_PAGE_SIZE) },
      ),
    );
    render(<RunLogModal runId="run-1" jobName="Praxisdaten" onClose={vi.fn()} />);
    expect(await screen.findByText('error-9000')).toBeInTheDocument();
    expect(mockFetchRunDetails).toHaveBeenLastCalledWith('run-1', {
      limit: RUN_LOG_PAGE_SIZE,
      offset: 0,
      levels: [LogLevel.Warn, LogLevel.Error],
    });
    expect(screen.getByRole('checkbox', { name: /runLog.onlyProblems/ })).toBeChecked();
    expect(screen.queryByRole('button', { name: 'Weitere Einträge laden' })).toBeNull();
  });

  it('the header says when the run started and how it ended, in words', async () => {
    mockFetchRunDetails.mockResolvedValue({ ...warnedRun, total: 1, logs: entries(0, 1) });
    render(<RunLogModal runId="run-1" jobName="Praxisdaten" onClose={vi.fn()} />);
    await screen.findByText('info-0');
    const subtitle = document.querySelector('.sv-modal__subtitle');
    expect(subtitle).toHaveTextContent('jobs.warning');
    const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(
      new Date(warnedRun.startedAt),
    );
    expect(subtitle).toHaveTextContent(time);
  });

  it('says how many rows are shown of how many, and stops offering more at the total', async () => {
    mockFetchRunDetails
      .mockResolvedValueOnce({ id: 'run-1', status: 'success', total: 250, logs: entries(0, 200) })
      .mockResolvedValueOnce({
        id: 'run-1',
        status: 'success',
        total: 250,
        logs: entries(200, 50),
      });
    render(<RunLogModal runId="run-1" jobName="J" onClose={vi.fn()} />);
    const more = await screen.findByRole('button', { name: 'Weitere Einträge laden' });
    expect(screen.getByTestId('run-log-count')).toHaveTextContent(
      `runLog.showing(${formatCount(200)}|${formatCount(250)})`,
    );
    await userEvent.click(more);
    await screen.findByText('info-249');
    expect(screen.queryByRole('button', { name: 'Weitere Einträge laden' })).toBeNull();
  });

  // Review 2026-11-12 #140: counts follow the UI language, not the OS locale.
  it('groups the row counts in the UI language', async () => {
    // The OS locale is English (an en-US Windows Server), the UI German.
    const osLocale = Number.prototype.toLocaleString;
    vi.spyOn(Number.prototype, 'toLocaleString').mockImplementation(function (this: number) {
      return osLocale.call(this, 'en-US');
    });
    document.documentElement.lang = 'de';
    try {
      mockFetchRunDetails.mockResolvedValueOnce({
        id: 'run-1',
        status: 'success',
        total: 12345,
        logs: entries(0, 200),
      });
      render(<RunLogModal runId="run-1" jobName="J" onClose={vi.fn()} />);
      await screen.findByText('info-0');
      expect(screen.getByTestId('run-log-count')).toHaveTextContent('runLog.showing(200|12.345)');
    } finally {
      document.documentElement.lang = '';
      vi.restoreAllMocks();
    }
  });

  it('stays on all rows when the first page already holds every problem', async () => {
    const page = [...entries(0, 3, LogLevel.Warn), ...entries(3, RUN_LOG_PAGE_SIZE - 3)];
    mockFetchRunDetails.mockResolvedValue({
      ...warnedRun,
      total: 250,
      problemCount: 3,
      logs: page,
    });
    render(<RunLogModal runId="run-1" jobName="J" onClose={vi.fn()} />);
    await screen.findByText('warn-0');
    expect(screen.getByRole('checkbox', { name: /runLog.onlyProblems/ })).not.toBeChecked();
    expect(mockFetchRunDetails).toHaveBeenCalledTimes(1);
  });

  it('while the filter switches, neither the old rows nor "load more" are offered', async () => {
    mockFetchRunDetails.mockResolvedValueOnce({
      ...warnedRun,
      status: 'success',
      problemCount: 4,
      logs: entries(0, RUN_LOG_PAGE_SIZE),
    });
    render(<RunLogModal runId="run-1" jobName="J" onClose={vi.fn()} />);
    const box = await screen.findByRole('checkbox', { name: /runLog.onlyProblems/ });
    await screen.findByText('info-0');
    mockFetchRunDetails.mockImplementationOnce(() => new Promise(() => undefined));
    await userEvent.click(box);
    expect(screen.queryByText('info-0')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Weitere Einträge laden' })).toBeNull();
    expect(box).toBeInTheDocument();
  });

  it('a failed switch keeps the filter, so the user can switch back', async () => {
    mockFetchRunDetails.mockResolvedValueOnce({
      ...warnedRun,
      status: 'success',
      problemCount: 4,
      logs: entries(0, RUN_LOG_PAGE_SIZE),
    });
    render(<RunLogModal runId="run-1" jobName="J" onClose={vi.fn()} />);
    const box = await screen.findByRole('checkbox', { name: /runLog.onlyProblems/ });
    await screen.findByText('info-0');
    mockFetchRunDetails.mockRejectedValueOnce(new Error('offline'));
    await userEvent.click(box);
    await screen.findByText('Log konnte nicht geladen werden');
    const again = screen.getByRole('checkbox', { name: /runLog.onlyProblems/ });
    mockFetchRunDetails.mockResolvedValueOnce({
      ...warnedRun,
      status: 'success',
      problemCount: 4,
      logs: entries(0, RUN_LOG_PAGE_SIZE),
    });
    await userEvent.click(again);
    expect(await screen.findByText('info-0')).toBeInTheDocument();
    expect(screen.queryByText('Log konnte nicht geladen werden')).toBeNull();
  });

  it('unticking the filter loads every row from the start; a late answer is dropped', async () => {
    const late: Array<(v: unknown) => void> = [];
    mockFetchRunDetails.mockImplementation((_id: string, opts: { levels?: string[] }) => {
      if (opts.levels)
        return Promise.resolve({ ...warnedRun, total: 4, logs: entries(9000, 4, LogLevel.Error) });
      return Promise.resolve({ ...warnedRun, logs: entries(0, RUN_LOG_PAGE_SIZE) });
    });
    render(<RunLogModal runId="run-1" jobName="J" onClose={vi.fn()} />);
    const box = await screen.findByRole('checkbox', { name: /runLog.onlyProblems/ });
    await screen.findByText('error-9000');
    // The unfiltered answer arrives only after the filter is ticked again.
    mockFetchRunDetails.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          late.push(resolve);
        }),
    );
    await userEvent.click(box); // off → unfiltered (late, held)
    expect(mockFetchRunDetails).toHaveBeenLastCalledWith('run-1', {
      limit: RUN_LOG_PAGE_SIZE,
      offset: 0,
    });
    await userEvent.click(box); // on → filtered (answers at once)
    await screen.findByText('error-9000');
    expect(late).toHaveLength(1);
    late[0]?.({ ...warnedRun, logs: entries(0, RUN_LOG_PAGE_SIZE) });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('info-0')).toBeNull();
    expect(box).toBeChecked();
  });
});

// Review 2026-11-12 #129: a warning or error row is named in words, not by
// colour alone; a failed "load more" says so.
describe('RunLogModal — levels in words, a failed "load more" (#129)', () => {
  beforeEach(() => vi.clearAllMocks());

  function row(id: number, level: LogLevel): LogEntry {
    return {
      id,
      runId: 'run-1',
      level,
      message: `${level}-${id}`,
      filePath: null,
      timestamp: 1709380392000 + id,
    };
  }

  it('marks warning and error rows with a glyph and a word', async () => {
    mockFetchRunDetails.mockResolvedValue({
      id: 'run-1',
      status: 'error',
      total: 3,
      logs: [row(1, LogLevel.Info), row(2, LogLevel.Warn), row(3, LogLevel.Error)],
    });
    render(<RunLogModal runId="run-1" jobName="J" onClose={vi.fn()} />);
    const info = (await screen.findByText('info-1')).closest('li');
    const warn = screen.getByText('warn-2').closest('li');
    const error = screen.getByText('error-3').closest('li');
    expect(warn).toHaveTextContent('jobs.warning');
    expect(warn).toHaveTextContent('⚠');
    expect(error).toHaveTextContent('jobs.error');
    expect(error).toHaveTextContent('✗');
    expect(info).not.toHaveTextContent('jobs.warning');
    expect(info).not.toHaveTextContent('jobs.error');
  });

  it('a failed "load more" shows an alert and can be retried', async () => {
    const page = (start: number) =>
      Array.from({ length: RUN_LOG_PAGE_SIZE }, (_u, i) => row(start + i, LogLevel.Info));
    mockFetchRunDetails
      .mockResolvedValueOnce({ id: 'run-1', status: 'success', total: 400, logs: page(0) })
      .mockRejectedValueOnce(new Error('429'))
      .mockResolvedValueOnce({ id: 'run-1', status: 'success', total: 400, logs: page(200) });
    render(<RunLogModal runId="run-1" jobName="J" onClose={vi.fn()} />);
    const more = await screen.findByRole('button', { name: 'Weitere Einträge laden' });
    await userEvent.click(more);
    expect(await screen.findByRole('alert')).toHaveTextContent('Log konnte nicht geladen werden');
    const again = screen.getByRole('button', { name: 'Weitere Einträge laden' });
    expect(again).toBeEnabled();
    await userEvent.click(again);
    expect(await screen.findByText('info-399')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

// Review 2026-11-12 #87: a log opened on a running run follows the run's end.
describe('RunLogModal — a running run (#87)', () => {
  let socket: FakeWebSocket;
  beforeEach(() => {
    vi.clearAllMocks();
    socket = createFakeWebSocket();
  });

  function rows(start: number, count: number, level = LogLevel.Info): LogEntry[] {
    return Array.from({ length: count }, (_u, i) => ({
      id: start + i,
      runId: 'run-1',
      level,
      message: `${level}-${start + i}`,
      filePath: null,
      timestamp: 1709380392000 + start + i,
    }));
  }

  function renderModal(): void {
    render(
      <FakeWebSocketProvider socket={socket}>
        <RunLogModal runId="run-1" jobName="J" onClose={vi.fn()} />
      </FakeWebSocketProvider>,
    );
  }

  it('updates status, count and filter when the run ends', async () => {
    mockFetchRunDetails
      .mockResolvedValueOnce({ id: 'run-1', status: 'running', total: 5, logs: rows(0, 5) })
      .mockResolvedValue({
        id: 'run-1',
        status: 'error',
        total: 8,
        problemCount: 2,
        logs: [...rows(0, 6), ...rows(6, 2, LogLevel.Error)],
      });
    renderModal();
    await screen.findByText('info-4');
    expect(document.querySelector('.sv-modal__subtitle')).toHaveTextContent('jobs.running');
    expect(screen.queryByRole('checkbox')).toBeNull();
    socket.emit({ type: 'job:error', payload: { runId: 'run-1', jobId: 'job-1' } });
    expect(await screen.findByText('error-7')).toBeInTheDocument();
    expect(mockFetchRunDetails).toHaveBeenCalledTimes(2);
    expect(document.querySelector('.sv-modal__subtitle')).toHaveTextContent('jobs.error');
    expect(screen.getByTestId('run-log-count')).toHaveTextContent('runLog.showing(8|8)');
    expect(screen.getByRole('checkbox', { name: /runLog.onlyProblems/ })).toBeInTheDocument();
  });

  // Review of fix run 4: the end event that arrives while the first page is
  // still loading was dropped (run was null), and the page — read before the
  // end — then showed "Läuft" for good.
  it('an end event during the first load still refreshes once the page lands', async () => {
    let release: (v: unknown) => void = () => undefined;
    mockFetchRunDetails
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValue({
        id: 'run-1',
        status: 'success',
        total: 6,
        logs: rows(0, 6),
      });
    renderModal();
    await waitFor(() => expect(mockFetchRunDetails).toHaveBeenCalledTimes(1));
    socket.emit({
      type: 'job:finished',
      payload: { runId: 'run-1', jobId: 'job-1', status: 'success' },
    });
    await new Promise((r) => setTimeout(r, 50));
    release({ id: 'run-1', status: 'running', total: 5, logs: rows(0, 5) });
    expect(await screen.findByText('info-5')).toBeInTheDocument();
    expect(document.querySelector('.sv-modal__subtitle')).not.toHaveTextContent('jobs.running');
  });

  it('an event for another run does not reload', async () => {
    mockFetchRunDetails.mockResolvedValue({
      id: 'run-1',
      status: 'running',
      total: 5,
      logs: rows(0, 5),
    });
    renderModal();
    await screen.findByText('info-4');
    socket.emit({
      type: 'job:finished',
      payload: { runId: 'run-other', jobId: 'job-2', status: 'success' },
    });
    await new Promise((r) => setTimeout(r, 400));
    expect(mockFetchRunDetails).toHaveBeenCalledTimes(1);
  });

  it('rows loaded with "load more" survive the refresh', async () => {
    mockFetchRunDetails
      .mockResolvedValueOnce({
        id: 'run-1',
        status: 'running',
        total: 300,
        logs: rows(0, RUN_LOG_PAGE_SIZE),
      })
      .mockResolvedValueOnce({ id: 'run-1', status: 'running', total: 300, logs: rows(200, 100) })
      .mockResolvedValue({
        id: 'run-1',
        status: 'success',
        total: 310,
        logs: rows(0, RUN_LOG_PAGE_SIZE),
      });
    renderModal();
    await userEvent.click(await screen.findByRole('button', { name: 'Weitere Einträge laden' }));
    await screen.findByText('info-299');
    socket.emit({
      type: 'job:finished',
      payload: { runId: 'run-1', jobId: 'job-1', status: 'success' },
    });
    await waitFor(() =>
      expect(document.querySelector('.sv-modal__subtitle')).toHaveTextContent('jobs.success'),
    );
    expect(screen.getByText('info-299')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Weitere Einträge laden' })).toBeInTheDocument();
  });

  it('a finished run never reloads on events', async () => {
    mockFetchRunDetails.mockResolvedValue({
      id: 'run-1',
      status: 'success',
      total: 5,
      logs: rows(0, 5),
    });
    renderModal();
    await screen.findByText('info-4');
    socket.emit({
      type: 'job:finished',
      payload: { runId: 'run-1', jobId: 'job-1', status: 'success' },
    });
    await new Promise((r) => setTimeout(r, 400));
    expect(mockFetchRunDetails).toHaveBeenCalledTimes(1);
  });
});
