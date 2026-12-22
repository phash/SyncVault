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
  preview: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  save: ReturnType<typeof vi.fn>;
};

function stubReport(overrides: Partial<Bridge> = {}): Bridge {
  const report: Bridge = {
    collect: vi.fn().mockResolvedValue(ITEMS),
    preview: vi.fn().mockResolvedValue('title: Das Update bricht ab.'),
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
    expect(pending).toHaveAttribute('aria-disabled', 'true');
    // Focus stays in the dialog while sending (a disabled button drops it).
    expect(pending).toHaveFocus();
    await user.click(pending);
    await user.keyboard('{Enter}');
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
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Nummer kopieren/ })).toHaveFocus(),
    );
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

  it.each([
    [1, /in 1 Min\./],
    [61, /in 2 Min\./],
    [600, /in 10 Min\./],
  ])('rate-limited names the wait (%i s)', async (sec, re) => {
    const user = userEvent.setup();
    stubReport({
      send: vi.fn().mockResolvedValue({ ok: false, reason: 'rate-limited', retryAfterSec: sec }),
    });
    renderOpen();
    await screen.findByLabelText(/Programm-Protokoll/);
    await fillValid(user);
    await user.click(screen.getByRole('button', { name: 'Senden' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(re);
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
      kind: 'bug',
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

  it('an overlay click with typed text keeps the dialog and the text (I1)', async () => {
    const user = userEvent.setup();
    stubReport();
    const onClose = vi.fn();
    renderOpen(onClose);
    await screen.findByLabelText(/Programm-Protokoll/);
    await fillValid(user);
    await user.click(screen.getByTestId('modal-overlay'));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/Was ist passiert/)).toHaveValue('Das Update bricht ab.');
  });

  it('an overlay click on the untouched form still closes', async () => {
    const user = userEvent.setup();
    stubReport();
    const onClose = vi.fn();
    renderOpen(onClose);
    await screen.findByLabelText(/Programm-Protokoll/);
    await user.click(screen.getByTestId('modal-overlay'));
    expect(onClose).toHaveBeenCalled();
  });

  it('Save with an input main refuses says so (M3)', async () => {
    const user = userEvent.setup();
    stubReport({ save: vi.fn().mockResolvedValue({ saved: false, reason: 'invalid' }) });
    renderOpen();
    await screen.findByLabelText(/Programm-Protokoll/);
    await fillValid(user);
    await user.click(screen.getByRole('button', { name: 'Als Datei speichern' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/abgelehnt/);
  });

  it('a cancelled save shows nothing', async () => {
    const user = userEvent.setup();
    stubReport({ save: vi.fn().mockResolvedValue({ saved: false, reason: 'cancelled' }) });
    renderOpen();
    await screen.findByLabelText(/Programm-Protokoll/);
    await fillValid(user);
    await user.click(screen.getByRole('button', { name: 'Als Datei speichern' }));
    await Promise.resolve();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('while a save runs, Send and Save do nothing (M4)', async () => {
    const user = userEvent.setup();
    let finish!: (r: unknown) => void;
    const report = stubReport({
      save: vi.fn().mockReturnValue(
        new Promise((r) => {
          finish = r;
        }),
      ),
    });
    renderOpen();
    await screen.findByLabelText(/Programm-Protokoll/);
    await fillValid(user);
    const save = screen.getByRole('button', { name: 'Als Datei speichern' });
    await user.click(save);
    const send = screen.getByRole('button', { name: 'Senden' });
    expect(save).toHaveAttribute('aria-disabled', 'true');
    expect(send).toHaveAttribute('aria-disabled', 'true');
    await user.click(send);
    await user.click(save);
    expect(report.send).not.toHaveBeenCalled();
    expect(report.save).toHaveBeenCalledTimes(1);
    finish({ saved: true });
    expect(await screen.findByRole('status')).toHaveTextContent(/gespeichert/);
    expect(save).toHaveAttribute('aria-disabled', 'false');
  });

  it('shows the report as main will send it, following the input', async () => {
    const user = userEvent.setup();
    const report = stubReport({ preview: vi.fn().mockResolvedValue(null) });
    renderOpen();
    await screen.findByLabelText(/Programm-Protokoll/);
    expect(screen.getByText(/Erscheint, sobald die Beschreibung/)).toBeInTheDocument();
    report.preview.mockResolvedValue('title: password=<secret>');
    await fillValid(user);
    const region = await screen.findByRole('region', { name: /wie sie gesendet wird/ });
    expect(region).toHaveTextContent('title: password=<secret>');
    expect(report.preview).toHaveBeenLastCalledWith(
      expect.objectContaining({
        description: 'Das Update bricht ab.',
        includedIds: ['meta', 'app-log'],
      }),
    );
  });

  it('a report received without a number says so and offers no copy button', async () => {
    const user = userEvent.setup();
    stubReport({ send: vi.fn().mockResolvedValue({ ok: true, id: null }) });
    renderOpen();
    await screen.findByLabelText(/Programm-Protokoll/);
    await fillValid(user);
    await user.click(screen.getByRole('button', { name: 'Senden' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/angekommen/);
    expect(screen.queryByRole('button', { name: /Nummer kopieren/ })).toBeNull();
  });

  // 0.12.1: the report goes to the central MRD intake (mrd-report-1).
  it('sends the chosen kind (Fehler is the default)', async () => {
    const user = userEvent.setup();
    const report = stubReport();
    renderOpen();
    await screen.findByLabelText(/Programm-Protokoll/);
    expect(screen.getByRole('radio', { name: 'Fehler' })).toBeChecked();
    await user.click(screen.getByRole('radio', { name: /Feedback/ }));
    await fillValid(user);
    await user.click(screen.getByRole('button', { name: 'Senden' }));
    await waitFor(() =>
      expect(report.send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'feedback' })),
    );
  });

  it("shows the receiver's own detail under the message", async () => {
    const user = userEvent.setup();
    stubReport({
      send: vi.fn().mockResolvedValue({
        ok: false,
        reason: 'rejected',
        detail: "Feld 'title' ist zu lang (max. 200)",
      }),
    });
    renderOpen();
    await screen.findByLabelText(/Programm-Protokoll/);
    await fillValid(user);
    await user.click(screen.getByRole('button', { name: 'Senden' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/abgelehnt/);
    expect(alert).toHaveTextContent("Feld 'title' ist zu lang (max. 200)");
  });

  it.each([
    ['not-configured', /als Datei/],
    ['outdated', /aktualisieren/],
    ['timeout', /möglicherweise trotzdem angekommen/],
  ])('%s says what to do instead', async (reason, re) => {
    const user = userEvent.setup();
    stubReport({ send: vi.fn().mockResolvedValue({ ok: false, reason }) });
    renderOpen();
    await screen.findByLabelText(/Programm-Protokoll/);
    await fillValid(user);
    await user.click(screen.getByRole('button', { name: 'Senden' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(re);
    expect(screen.getByRole('button', { name: 'Als Datei speichern' })).toBeEnabled();
  });

  it('links the known problems and names the report host', async () => {
    stubReport();
    renderOpen();
    await screen.findByLabelText(/Programm-Protokoll/);
    expect(screen.getByRole('link', { name: /Bekannte Probleme/ })).toHaveAttribute(
      'href',
      'https://praxiszeit.mr-development.de/app/bugs?product=syncvault',
    );
    expect(screen.getByText(/report\.mr-development\.de/)).toBeInTheDocument();
  });
});
