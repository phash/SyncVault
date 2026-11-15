// ---------------------------------------------------------------------------
// ErrorReportDialog — "Fehler an den Entwickler schicken" (0.11.2)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { ErrorReportDialog } from './ErrorReportDialog.js';

const ITEMS = [
  {
    id: 'meta',
    title: 'Programminfo',
    available: true,
    text: '{"version":"0.11.2"}',
    truncated: false,
  },
  {
    id: 'app-log',
    title: 'Programm-Protokoll',
    available: true,
    text: 'zeile 1\nzeile 2',
    truncated: true,
  },
  {
    id: 'service-log',
    title: 'Dienst-Protokoll',
    available: false,
    text: '',
    truncated: false,
    note: 'unreadable',
  },
];

type Bridge = {
  collect: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  save: ReturnType<typeof vi.fn>;
};

function stubReport(overrides: Partial<Bridge> = {}): Bridge {
  const report: Bridge = {
    collect: vi.fn().mockResolvedValue(ITEMS),
    send: vi.fn().mockResolvedValue({ ok: true, id: 'SV-20261115-7K3QXZ' }),
    save: vi.fn().mockResolvedValue({ saved: true }),
    ...overrides,
  };
  vi.stubGlobal('syncvault', { report });
  return report;
}

async function fillValid(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  // The modal moves focus into itself on the next frame; typing before that
  // would lose the rest of the text to the close button.
  await waitFor(() =>
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement),
  );
  await user.type(screen.getByLabelText(/Was ist passiert/), 'Das Update bricht ab.');
  await user.click(screen.getByLabelText(/Ich habe geprüft/));
}

function renderOpen(onClose = vi.fn()) {
  return render(<ErrorReportDialog open onClose={onClose} />);
}

describe('ErrorReportDialog', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is a labelled modal dialog listing the collected items', async () => {
    const report = stubReport();
    renderOpen();
    const dialog = screen.getByRole('dialog', { name: 'Fehler an den Entwickler schicken' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(await screen.findByLabelText(/Programm-Protokoll/)).toBeChecked();
    expect(screen.getByLabelText(/Programminfo/)).toBeChecked();
    expect(report.collect).toHaveBeenCalledTimes(1);
  });

  it('does not collect while closed', () => {
    const report = stubReport();
    render(<ErrorReportDialog open={false} onClose={vi.fn()} />);
    expect(report.collect).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('an unavailable item is disabled, unticked and says why', async () => {
    stubReport();
    renderOpen();
    const box = await screen.findByLabelText(/Dienst-Protokoll/);
    expect(box).toBeDisabled();
    expect(box).not.toBeChecked();
    expect(screen.getByText(/nicht lesbar/)).toBeInTheDocument();
  });

  it('shows the scrubbed text of an item on "ansehen"', async () => {
    const user = userEvent.setup();
    stubReport();
    renderOpen();
    await screen.findByLabelText(/Programm-Protokoll/);
    const view = screen.getByRole('button', { name: /ansehen.*Programm-Protokoll/ });
    expect(view).toHaveAttribute('aria-expanded', 'false');
    await user.click(view);
    expect(view).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/zeile 2/)).toBeInTheDocument();
  });

  it('Send stays disabled until the description has 10 characters and consent is ticked', async () => {
    const user = userEvent.setup();
    stubReport();
    renderOpen();
    await screen.findByLabelText(/Programm-Protokoll/);
    const send = screen.getByRole('button', { name: 'Senden' });
    expect(send).toBeDisabled();
    await user.type(screen.getByLabelText(/Was ist passiert/), 'zu kurz');
    await user.click(screen.getByLabelText(/Ich habe geprüft/));
    expect(send).toBeDisabled();
    await user.type(screen.getByLabelText(/Was ist passiert/), ' ist es nicht');
    expect(send).toBeEnabled();
    await user.click(screen.getByLabelText(/Ich habe geprüft/));
    expect(send).toBeDisabled();
  });

  it('sends once while a send is pending', async () => {
    const user = userEvent.setup();
    let finish!: (r: unknown) => void;
    const report = stubReport({
      send: vi.fn().mockReturnValue(
        new Promise((r) => {
          finish = r;
        }),
      ),
    });
    renderOpen();
    await screen.findByLabelText(/Programm-Protokoll/);
    await fillValid(user);
    const send = screen.getByRole('button', { name: 'Senden' });
    await user.click(send);
    const pending = screen.getByRole('button', { name: /Wird gesendet/ });
    expect(pending).toBeDisabled();
    await user.click(pending);
    expect(report.send).toHaveBeenCalledTimes(1);
    finish({ ok: true, id: 'SV-20261115-7K3QXZ' });
    expect(await screen.findByText(/SV-20261115-7K3QXZ/)).toBeInTheDocument();
  });

  it('success shows the report id with a copy button', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    stubReport();
    renderOpen();
    await screen.findByLabelText(/Programm-Protokoll/);
    await fillValid(user);
    await user.click(screen.getByRole('button', { name: 'Senden' }));
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('SV-20261115-7K3QXZ');
    await user.click(screen.getByRole('button', { name: /Nummer kopieren/ }));
    expect(writeText).toHaveBeenCalledWith('SV-20261115-7K3QXZ');
  });

  it('rate-limited shows the "too many reports" text and keeps Save available', async () => {
    const user = userEvent.setup();
    stubReport({ send: vi.fn().mockResolvedValue({ ok: false, reason: 'rate-limited' }) });
    renderOpen();
    await screen.findByLabelText(/Programm-Protokoll/);
    await fillValid(user);
    await user.click(screen.getByRole('button', { name: 'Senden' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Zu viele Berichte/);
    expect(screen.getByRole('button', { name: 'Als Datei speichern' })).toBeEnabled();
  });

  it('an excluded item is not in includedIds; Save sends the same input', async () => {
    const user = userEvent.setup();
    const report = stubReport();
    renderOpen();
    await user.click(await screen.findByLabelText(/Programm-Protokoll/));
    await user.type(screen.getByLabelText(/Antwort an/), 'me@example.org');
    await fillValid(user);
    await user.click(screen.getByRole('button', { name: 'Als Datei speichern' }));
    const expected = {
      description: 'Das Update bricht ab.',
      contact: 'me@example.org',
      includedIds: ['meta'],
    };
    await waitFor(() => expect(report.save).toHaveBeenCalledWith(expected));
    await user.click(screen.getByRole('button', { name: 'Senden' }));
    expect(report.send).toHaveBeenCalledWith(expected);
  });

  it('Cancel closes', async () => {
    const user = userEvent.setup();
    stubReport();
    const onClose = vi.fn();
    renderOpen(onClose);
    await screen.findByLabelText(/Programm-Protokoll/);
    await user.click(screen.getByRole('button', { name: 'Abbrechen' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('has no axe violations', async () => {
    stubReport();
    const { container } = renderOpen();
    await screen.findByLabelText(/Programm-Protokoll/);
    expect(await axe(container)).toHaveNoViolations();
  });
});
