// ---------------------------------------------------------------------------
// SyncVault — an open run log is not rebuilt by its parent's re-renders
// ---------------------------------------------------------------------------
// Review 2026-11-12 #127: every WebSocket event re-rendered the host page and
// with it every row of an open run log (3,000 rows after a few "load more").
// The host is rendered inline and its own state is bumped, like a WS event.
// ---------------------------------------------------------------------------

import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { LogLevel } from '@syncvault/core';
import type { LogEntry } from '@syncvault/core';
import { RunLogModal, RUN_LOG_PAGE_SIZE } from './RunLogModal.js';

const mockFetchRunDetails = vi.fn();
const mockApi = { fetchRunDetails: mockFetchRunDetails };
vi.mock('../hooks/useServiceApi.js', () => ({
  useServiceApi: () => mockApi,
}));

// A stable `t`, as react-i18next gives one per language.
const stableT = (key: string): string => key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: stableT }),
}));

const codeKeySpy = vi.hoisted(() => vi.fn());
vi.mock('./step-log-codes.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./step-log-codes.js')>();
  codeKeySpy.mockImplementation(real.stepLogCodeKey);
  return { ...real, stepLogCodeKey: codeKeySpy };
});

function page(offset: number): LogEntry[] {
  return Array.from({ length: RUN_LOG_PAGE_SIZE }, (_, i) => ({
    id: offset + i + 1,
    runId: 'run-1',
    level: LogLevel.Info,
    message: `line ${offset + i}`,
    filePath: null,
    timestamp: 1709380392000 + offset + i,
  }));
}

function Host(): React.JSX.Element {
  const [tick, setTick] = useState(0);
  // A new inline onClose on every render, like the three call sites.
  return (
    <div data-tick={tick}>
      <button type="button" data-testid="bump" onClick={() => setTick((n) => n + 1)} />
      <RunLogModal runId="run-1" jobName="Job" onClose={() => {}} />
    </div>
  );
}

describe('RunLogModal — parent re-renders (Review 2026-11-12 #127)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not rebuild its rows when only the parent re-renders', async () => {
    mockFetchRunDetails.mockResolvedValueOnce({ id: 'run-1', startedAt: 1, logs: page(0) });
    render(<Host />);
    await screen.findByText('line 0');

    codeKeySpy.mockClear();
    for (let i = 0; i < 5; i++) fireEvent.click(screen.getByTestId('bump'));
    expect(screen.getByTestId('bump').parentElement).toHaveAttribute('data-tick', '5');
    expect(codeKeySpy).not.toHaveBeenCalled();
  });

  it('still rebuilds the rows when more are loaded', async () => {
    mockFetchRunDetails
      .mockResolvedValueOnce({ id: 'run-1', startedAt: 1, logs: page(0) })
      .mockResolvedValueOnce({ id: 'run-1', startedAt: 1, logs: page(RUN_LOG_PAGE_SIZE) });
    render(<Host />);
    await screen.findByText('line 0');

    codeKeySpy.mockClear();
    await userEvent.click(screen.getByText('runLog.loadMore'));
    await screen.findByText(`line ${RUN_LOG_PAGE_SIZE}`);
    expect(codeKeySpy).toHaveBeenCalled();
    expect(screen.getAllByRole('listitem')).toHaveLength(2 * RUN_LOG_PAGE_SIZE);
  });
});
