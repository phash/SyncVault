import { beforeAll, describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import i18n from '../i18n/index.js';
import { TransferStats } from './TransferStats.js';
import { formatBytes } from '../utils/format.js';

// Real German strings: what the user reads is what the test reads.
beforeAll(async () => {
  await i18n.changeLanguage('de');
});

const BASE = { approximate: false, stalledForMs: null, bigFile: null } as const;

describe('TransferStats', () => {
  it('shows Jetzt and Ø with formatBytes', () => {
    render(<TransferStats {...BASE} current={48.2e6} average={41.7e6} />);
    expect(screen.getByTestId('transfer-stats')).toHaveTextContent(
      `Jetzt ${formatBytes(48.2e6)}/s · Ø ${formatBytes(41.7e6)}/s`,
    );
  });

  it('marks an approximate value with ≈', () => {
    render(<TransferStats {...BASE} approximate current={1e6} average={null} />);
    expect(screen.getByTestId('transfer-stats')).toHaveTextContent(
      `Jetzt ≈ ${formatBytes(1e6)}/s · Ø —`,
    );
  });

  it('renders — for unknown values', () => {
    render(<TransferStats {...BASE} current={null} average={null} />);
    expect(screen.getByTestId('transfer-stats')).toHaveTextContent('Jetzt — · Ø —');
  });

  it('a stall says so in text and with the warning class', () => {
    render(<TransferStats {...BASE} stalledForMs={120_000} current={0} average={5} />);
    const el = screen.getByTestId('transfer-stats');
    expect(el).toHaveTextContent('0 B/s · seit 2 min');
    expect(el).toHaveClass('sv-transfer--stalled');
  });

  it('a short stall counts seconds', () => {
    render(<TransferStats {...BASE} stalledForMs={4_500} current={0} average={5} />);
    expect(screen.getByTestId('transfer-stats')).toHaveTextContent('0 B/s · seit 4 s');
  });

  it('a completion-counted stream names the file in flight (R6)', () => {
    render(<TransferStats {...BASE} inFlight="b.dat" current={5} average={5} />);
    const el = screen.getByTestId('transfer-stats');
    expect(el).toHaveTextContent('kopiere b.dat');
    expect(el).not.toHaveClass('sv-transfer--stalled');
  });

  it('no file finished for a minute: an honest warning', () => {
    render(<TransferStats {...BASE} noFileDoneForMs={70_000} current={0} average={5} />);
    const el = screen.getByTestId('transfer-stats');
    expect(el).toHaveTextContent('seit 1 min keine Datei fertig');
    expect(el).toHaveClass('sv-transfer--stalled');
  });

  it('a big file in flight wins over a stall', () => {
    render(
      <TransferStats
        {...BASE}
        stalledForMs={120_000}
        bigFile={{ name: 'a.iso', bytes: 4e9 }}
        current={0}
        average={5}
      />,
    );
    const el = screen.getByTestId('transfer-stats');
    expect(el).toHaveTextContent(`kopiere a.iso (${formatBytes(4e9)})`);
    expect(el).not.toHaveClass('sv-transfer--stalled');
  });
});
