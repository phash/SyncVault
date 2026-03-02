import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LiveLog } from './LiveLog.js';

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

  it('has role="log" and aria-live for accessibility', () => {
    const logs = [{ timestamp: 1709300000000, message: 'test', level: 'info' as const }];
    render(<LiveLog logs={logs} />);
    const logEl = screen.getByRole('log');
    expect(logEl).toBeInTheDocument();
    expect(logEl).toHaveAttribute('aria-live', 'polite');
  });
});
