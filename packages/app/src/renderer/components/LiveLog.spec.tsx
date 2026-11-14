import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { LiveLog } from './LiveLog.js';
import { STEP_LOG_CODE_KEYS } from './step-log-codes.js';
// Aliased: `it` would shadow vitest's own `it`.
import localeDe from '../i18n/locales/de.json';
import localeEn from '../i18n/locales/en.json';
import localeIt from '../i18n/locales/it.json';
import localeFr from '../i18n/locales/fr.json';
import localeEs from '../i18n/locales/es.json';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

describe('LiveLog', () => {
  it('renders log entries', () => {
    const logs = [
      { timestamp: 1709300000000, message: 'Copying file.txt', level: 'info' as const },
      { timestamp: 1709300001000, message: 'Error on image.jpg', level: 'error' as const },
    ];
    render(<LiveLog logs={logs} />);
    expect(screen.getByText(/Copying file.txt/)).toBeInTheDocument();
    expect(screen.getByText(/Error on image.jpg/)).toBeInTheDocument();
  });

  it('shows empty state when no logs', () => {
    render(<LiveLog logs={[]} />);
    expect(screen.getByText('liveLog.noLogs')).toBeInTheDocument();
  });

  it('applies correct CSS class for error entries', () => {
    const logs = [
      { timestamp: 1709300000000, message: 'Something failed', level: 'error' as const },
    ];
    const { container } = render(<LiveLog logs={logs} />);
    expect(container.querySelector('.sv-live-log__entry--error')).toBeInTheDocument();
  });

  it('applies correct CSS class for warn entries', () => {
    const logs = [{ timestamp: 1709300000000, message: 'Watch out', level: 'warn' as const }];
    const { container } = render(<LiveLog logs={logs} />);
    expect(container.querySelector('.sv-live-log__entry--warn')).toBeInTheDocument();
  });

  // Review 2026-11-12 #83: every copied-file line was queued for speech.
  // The card's spoken progress comes from WorkflowLiveStatus (throttled); the
  // log stays a navigable region that does not announce each line.
  it('has role="log" but does not announce every line', () => {
    const logs = [{ timestamp: 1709300000000, message: 'test', level: 'info' as const }];
    render(<LiveLog logs={logs} />);
    const logEl = screen.getByRole('log');
    expect(logEl).toBeInTheDocument();
    expect(logEl).toHaveAttribute('aria-live', 'off');
    expect(logEl).toHaveAttribute('aria-label', 'liveLog.title');
  });

  // ── D18: a coded failure gets a translated explanation ───────────────────
  //
  // This live log is where a watching user first sees a step failure (the
  // run's log rows in the Verlauf carry it too, since 0.10.4).
  // `BACKUP_ALL_FILES_UNREADABLE` had a locale string in all five languages
  // from the day it was introduced and nothing ever rendered it.

  it('adds the translated explanation next to a coded failure', () => {
    const logs = [
      {
        timestamp: 1709300000000,
        message: 'Found 3 file(s) but none of them could be read',
        level: 'error' as const,
        code: 'BACKUP_ALL_FILES_UNREADABLE',
      },
    ];
    render(<LiveLog logs={logs} />);
    // The diagnostic line survives verbatim — the explanation is additive.
    expect(screen.getByText(/none of them could be read/)).toBeInTheDocument();
    expect(screen.getByTestId('live-log-explain-BACKUP_ALL_FILES_UNREADABLE')).toHaveTextContent(
      'simpleJob.error.allFilesUnreadable',
    );
  });

  it('explains a source-availability failure too', () => {
    const logs = [
      {
        timestamp: 1709300000000,
        message: 'Source folder is not available: "E:\\Fotos" (ENOENT)',
        level: 'error' as const,
        code: 'SOURCE_NOT_FOUND',
      },
    ];
    render(<LiveLog logs={logs} />);
    expect(screen.getByTestId('live-log-explain-SOURCE_NOT_FOUND')).toHaveTextContent(
      'simpleJob.error.sourceUnavailable',
    );
  });

  it('explains a copy target inside its own source', () => {
    const logs = [
      {
        timestamp: 1709300000000,
        message: 'Refusing the copy step: its target lies inside its source',
        level: 'error' as const,
        code: 'COPY_DEST_INSIDE_SOURCE',
      },
    ];
    render(<LiveLog logs={logs} />);
    expect(screen.getByTestId('live-log-explain-COPY_DEST_INSIDE_SOURCE')).toHaveTextContent(
      'simpleJob.error.copyDestInsideSource',
    );
  });

  it('renders nothing extra for an entry with no code, or an unknown one', () => {
    const logs = [
      { timestamp: 1709300000000, message: 'Copying file.txt', level: 'info' as const },
      {
        timestamp: 1709300001000,
        message: 'Something else',
        level: 'error' as const,
        code: 'SOME_FUTURE_CODE',
      },
    ];
    const { container } = render(<LiveLog logs={logs} />);
    expect(container.querySelector('.sv-live-log__explain')).toBeNull();
  });

  it('has a real string in all five locales for every mapped code', () => {
    // Half of the D18 fix is the map; the other half is the strings actually
    // existing. A key that resolves to itself renders the key to the user.
    const locales: Array<[string, Record<string, unknown>]> = [
      ['de', localeDe],
      ['en', localeEn],
      ['it', localeIt],
      ['fr', localeFr],
      ['es', localeEs],
    ];
    const lookup = (bundle: Record<string, unknown>, dotted: string): unknown =>
      dotted.split('.').reduce<unknown>((acc, part) => {
        if (acc === null || typeof acc !== 'object') return undefined;
        return (acc as Record<string, unknown>)[part];
      }, bundle);

    for (const key of Object.values(STEP_LOG_CODE_KEYS)) {
      for (const [name, bundle] of locales) {
        const value = lookup(bundle, key);
        expect(typeof value, `${name} is missing "${key}"`).toBe('string');
        expect(String(value).length, `${name}:"${key}" is empty`).toBeGreaterThan(10);
      }
    }
  });

  // Review 2026-11-12 #25: one ICU formatter for every row, not one per row.
  it('builds no date formatter per row', () => {
    const many = (n: number): Array<{ timestamp: number; message: string; level: 'info' }> =>
      Array.from({ length: n }, (_, i) => ({
        timestamp: 1709300000000 + i * 1000,
        message: `line ${i}`,
        level: 'info' as const,
      }));
    const toLocale = vi.spyOn(Date.prototype, 'toLocaleTimeString');
    const ctor = vi.spyOn(Intl, 'DateTimeFormat');
    try {
      const { rerender } = render(<LiveLog logs={many(500)} />);
      rerender(<LiveLog logs={many(501)} />);
      expect(toLocale).not.toHaveBeenCalled();
      expect(ctor).not.toHaveBeenCalled();
    } finally {
      toLocale.mockRestore();
      ctor.mockRestore();
    }
  });

  it('shows the time with seconds in the host locale', () => {
    const ts = 1709300001000;
    const { container } = render(
      <LiveLog logs={[{ timestamp: ts, message: 'x', level: 'info' }]} />,
    );
    expect(container.querySelector('time')?.textContent).toBe(
      new Date(ts).toLocaleTimeString(undefined, {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    );
  });

  // Review 2026-11-12 #24: rows keep their DOM node when the oldest is evicted.
  it('keeps the DOM node of every surviving row when the oldest line goes', () => {
    const entries = Array.from({ length: 200 }, (_, i) => ({
      id: i + 1,
      timestamp: 1709300000000 + i,
      message: `line ${i}`,
      level: 'info' as const,
    }));
    const { container, rerender } = render(<LiveLog logs={entries} />);
    const second = container.querySelectorAll('.sv-live-log__entry')[1];
    expect(second?.textContent).toContain('line 1');
    const next = [
      ...entries.slice(1),
      { id: 201, timestamp: 1709300000200, message: 'line 200', level: 'info' as const },
    ];
    rerender(<LiveLog logs={next} />);
    const first = container.querySelectorAll('.sv-live-log__entry')[0];
    expect(first).toBe(second);
  });
});

// Review 2026-11-12 #82: the log follows new lines while the reader is at the
// bottom — also once a step holds its 200-line cap and the length stays the
// same — and leaves a reader who scrolled up where they are.
describe('LiveLog — follows the newest line', () => {
  function entries(from: number, to: number) {
    return Array.from({ length: to - from + 1 }, (_u, i) => ({
      id: from + i,
      timestamp: 1709300000000 + from + i,
      message: `line ${from + i}`,
      level: 'info' as const,
    }));
  }

  function stubSize(el: HTMLElement) {
    Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 5000 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 160 });
  }

  it('scrolls to the newest line when the cap keeps the length unchanged', () => {
    const { rerender } = render(<LiveLog logs={entries(0, 199)} />);
    const el = screen.getByRole('log');
    stubSize(el);
    el.scrollTop = 4840; // at the bottom
    fireEvent.scroll(el);
    rerender(<LiveLog logs={entries(1, 200)} />);
    expect(el.scrollTop).toBe(5000);
  });

  it('leaves a reader who scrolled up where they are', () => {
    const { rerender } = render(<LiveLog logs={entries(0, 9)} />);
    const el = screen.getByRole('log');
    stubSize(el);
    el.scrollTop = 0;
    fireEvent.scroll(el);
    rerender(<LiveLog logs={entries(0, 10)} />);
    expect(el.scrollTop).toBe(0);
  });

  it('follows a new line while at the bottom', () => {
    const { rerender } = render(<LiveLog logs={entries(0, 9)} />);
    const el = screen.getByRole('log');
    stubSize(el);
    el.scrollTop = 4840;
    fireEvent.scroll(el);
    rerender(<LiveLog logs={entries(0, 10)} />);
    expect(el.scrollTop).toBe(5000);
  });
});
