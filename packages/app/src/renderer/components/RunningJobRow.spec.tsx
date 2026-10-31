import { beforeAll, describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import i18n from '../i18n/index.js';
import { RunningJobRow, type RunningJobRowProps } from './RunningJobRow.js';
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
  it('renders name, phase, Jetzt, Ø and a progress bar in five cells', () => {
    renderRow();
    const row = screen.getByTestId('running-job-row-j1');
    expect(within(row).getAllByRole('cell')).toHaveLength(5);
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
