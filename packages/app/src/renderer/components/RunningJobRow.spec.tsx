import { afterEach, beforeAll, describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import i18n from '../i18n/index.js';
import { ANNOUNCE_INTERVAL_MS } from './WorkflowLiveStatus.js';
import { RunningAnnouncer, RunningJobRow, type RunningJobRowProps } from './RunningJobRow.js';
import { formatBytes } from '../utils/format.js';

beforeAll(async () => {
  await i18n.changeLanguage('de');
});

const BASE: RunningJobRowProps = {
  id: 'j1',
  name: 'Praxisdaten',
  phaseLabel: 'Kopieren aufs Ziel',
  current: 48.2e6,
  average: 41.7e6,
  approximate: false,
  stalledForMs: null,
  inFlight: null,
  noFileDoneForMs: null,
  bigFile: null,
  percent: 62,
};

function renderRow(over: Partial<RunningJobRowProps> = {}): void {
  render(
    <table>
      <tbody>
        <RunningJobRow {...BASE} {...over} />
      </tbody>
    </table>,
  );
}

describe('RunningJobRow', () => {
  it('renders name, phase, Jetzt, Ø, a progress bar and Stop in six cells', () => {
    renderRow();
    const row = screen.getByTestId('running-job-row-j1');
    expect(within(row).getAllByRole('cell')).toHaveLength(6);
    expect(within(row).getByText('Praxisdaten')).toBeInTheDocument();
    expect(within(row).getByText('Kopieren aufs Ziel')).toBeInTheDocument();
    expect(within(row).getByTestId('running-job-now-j1')).toHaveTextContent(
      `${formatBytes(48.2e6)}/s`,
    );
    expect(within(row).getByTestId('running-job-avg-j1')).toHaveTextContent(
      `${formatBytes(41.7e6)}/s`,
    );
    const bar = within(row).getByRole('progressbar');
    expect(bar).toHaveAttribute('aria-valuenow', '62');
    expect(row).toHaveTextContent('62 %');
  });

  it('marks an estimated Jetzt with ≈ and shows — for unknown values', () => {
    renderRow({ approximate: true, current: 1e6, average: null });
    expect(screen.getByTestId('running-job-now-j1')).toHaveTextContent(`≈ ${formatBytes(1e6)}/s`);
    expect(screen.getByTestId('running-job-avg-j1')).toHaveTextContent('—');
  });

  it('stalled row: says it in text with the stalled class', () => {
    renderRow({ stalledForMs: 120_000 });
    const stats = screen.getByTestId('transfer-stats');
    expect(stats).toHaveTextContent('0 B/s · seit 2 min');
    expect(stats).toHaveClass('sv-transfer--stalled');
  });

  it('names the file in flight and the quiet of a completion-counted stream like the card', () => {
    renderRow({ inFlight: 'a.iso' });
    expect(screen.getByTestId('transfer-stats')).toHaveTextContent('kopiere a.iso');
  });

  it('says "keine Datei fertig" after a long quiet', () => {
    renderRow({ noFileDoneForMs: 120_000 });
    expect(screen.getByTestId('transfer-stats')).toHaveTextContent('seit 2 min keine Datei fertig');
  });

  it('an unknown percent is an indeterminate bar without a value', () => {
    renderRow({ percent: null });
    const bar = screen.getByRole('progressbar');
    expect(bar).not.toHaveAttribute('aria-valuenow');
  });
});

describe('RunningAnnouncer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('announces the count of running jobs', () => {
    render(<RunningAnnouncer count={2} stalledNames={[]} />);
    const status = screen.getByTestId('running-announce');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveTextContent('Laufende Jobs: 2');
  });

  it('turns a rapid sequence of updates into one announcement per interval', () => {
    vi.useFakeTimers();
    const { rerender } = render(<RunningAnnouncer count={1} stalledNames={[]} />);
    expect(screen.getByTestId('running-announce')).toHaveTextContent('Laufende Jobs: 1');
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    rerender(<RunningAnnouncer count={2} stalledNames={[]} />);
    rerender(<RunningAnnouncer count={3} stalledNames={[]} />);
    rerender(<RunningAnnouncer count={4} stalledNames={[]} />);
    // Nothing yet: the latest value waits for the interval.
    expect(screen.getByTestId('running-announce')).toHaveTextContent('Laufende Jobs: 1');
    act(() => {
      vi.advanceTimersByTime(ANNOUNCE_INTERVAL_MS);
    });
    expect(screen.getByTestId('running-announce')).toHaveTextContent('Laufende Jobs: 4');
  });

  it('names a stalled job', () => {
    render(<RunningAnnouncer count={2} stalledNames={['Praxisdaten']} />);
    expect(screen.getByTestId('running-announce')).toHaveTextContent(
      'Laufende Jobs: 2. Ohne Fortschritt: Praxisdaten',
    );
  });
});

// Review 2026-11-12 #56: a run started on the dashboard could not be stopped
// there.
describe('RunningJobRow — Stop', () => {
  it('names the job, says Stoppen and calls onStop once', () => {
    const onStop = vi.fn();
    renderRow({ onStop });
    const stop = screen.getByTestId('running-job-stop-j1');
    expect(stop).toHaveAccessibleName('Praxisdaten stoppen');
    expect(stop).toHaveTextContent('Stoppen');
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('while stopping it is disabled and says so', () => {
    renderRow({ onStop: vi.fn(), stopping: true });
    const stop = screen.getByTestId('running-job-stop-j1');
    expect(stop).toBeDisabled();
    expect(stop).toHaveTextContent('Wird abgebrochen');
  });

  it('without onStop the button is not usable', () => {
    renderRow();
    expect(screen.getByTestId('running-job-stop-j1')).toBeDisabled();
  });
});
