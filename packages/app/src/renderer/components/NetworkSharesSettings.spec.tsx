// ---------------------------------------------------------------------------
// SyncVault — Netzwerkfreigaben (WP10 10c)
// ---------------------------------------------------------------------------
// The settings section that registers a NAS share with its user and password
// (both mandatory), tests it as the engine's account, changes its credentials
// and removes it. The service is a stateful fetch mock routed by URL + method.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NetworkSharesSettings } from './NetworkSharesSettings.js';

function Wrapper({ children }: { children: ReactNode }) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

interface Share {
  id: string;
  uncRoot: string;
  username: string | null;
  hasPassword: boolean;
}

interface Reply {
  status: number;
  body: unknown;
}

interface ServiceOptions {
  shares?: Share[];
  supported?: boolean;
  /** Overrides per `METHOD path` (path without the base URL). */
  replies?: Record<string, Reply>;
}

function bodyOf(init?: RequestInit): Record<string, unknown> {
  return typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
}

function service({ shares = [], supported = true, replies = {} }: ServiceOptions = {}) {
  const list = [...shares];
  const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const reply = (status: number, body: unknown) =>
      Promise.resolve({
        ok: status < 400,
        status,
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(JSON.stringify(body)),
      });
    const override = replies[`${method} ${path}`];
    if (override !== undefined) return reply(override.status, override.body);
    if (method === 'GET' && path === '/api/network-shares') {
      return reply(200, { data: list.map((s) => ({ ...s })), supported });
    }
    if (method === 'POST' && path === '/api/network-shares') {
      const b = bodyOf(init);
      const created: Share = {
        id: `s${list.length + 1}`,
        uncRoot: String(b['uncRoot']),
        username: String(b['username']),
        hasPassword: true,
      };
      list.push(created);
      return reply(201, { data: created });
    }
    const put = /^\/api\/network-shares\/([^/]+)$/.exec(path);
    if (method === 'PUT' && put) {
      const share = list.find((s) => s.id === put[1]);
      if (share === undefined) return reply(404, { error: 'not found' });
      const b = bodyOf(init);
      if (typeof b['username'] === 'string') share.username = b['username'];
      if (typeof b['password'] === 'string') share.hasPassword = true;
      return reply(200, { data: share });
    }
    if (method === 'DELETE' && put) {
      const i = list.findIndex((s) => s.id === put[1]);
      list.splice(i, 1);
      return reply(204, undefined);
    }
    if (method === 'POST' && /\/test$/.test(path)) {
      return reply(200, { data: { result: 'ok' } });
    }
    return reply(404, { error: `unexpected ${method} ${path}` });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const calls = (fetchMock: ReturnType<typeof vi.fn>, method: string, suffix: string) =>
  (fetchMock.mock.calls as [string, RequestInit | undefined][]).filter(
    ([url, init]) => (init?.method ?? 'GET') === method && url.endsWith(suffix),
  );

const NAS: Share = {
  id: 's1',
  uncRoot: '\\\\nas\\daten',
  username: 'NAS\\backup',
  hasPassword: true,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('NetworkSharesSettings', () => {
  it('off Windows shows only the one-line platform note', async () => {
    service({ supported: false });
    render(<NetworkSharesSettings />, { wrapper: Wrapper });
    expect(
      await screen.findByText(
        'Netzwerkfreigaben bitte im System einbinden und den eingebundenen Ordner wählen.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText('Passwort')).not.toBeInTheDocument();
  });

  it('lists each share with its root, its user and a status in words', async () => {
    service({
      shares: [NAS, { id: 's2', uncRoot: '\\\\alt\\x', username: 'u', hasPassword: false }],
    });
    render(<NetworkSharesSettings />, { wrapper: Wrapper });
    const rows = await screen.findAllByTestId('network-share-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('\\\\nas\\daten');
    expect(rows[0]).toHaveTextContent('Benutzer: NAS\\backup');
    expect(rows[0]).toHaveTextContent('Noch nicht geprüft');
    // A row without a password (restore): the way out, as text, not colour.
    expect(rows[1]).toHaveTextContent('Passwort neu eingeben');
    expect(screen.queryByText(/geheim/)).not.toBeInTheDocument();
  });

  it('labels every field, hides the password and hints the user name form', async () => {
    service();
    render(<NetworkSharesSettings />, { wrapper: Wrapper });
    const password = await screen.findByLabelText('Passwort');
    expect(password).toHaveAttribute('type', 'password');
    expect(password).toHaveValue('');
    expect(password).toHaveAttribute('autocomplete', 'new-password');
    const user = screen.getByLabelText('Benutzer');
    expect(user).toHaveAccessibleDescription(/backup oder NAS\\backup.*Server\\Name/);
    expect(screen.getByLabelText('Freigabe')).toBeInTheDocument();
  });

  it('refuses to save without user and password, without asking the service', async () => {
    const fetchMock = service();
    render(<NetworkSharesSettings />, { wrapper: Wrapper });
    fireEvent.change(await screen.findByLabelText('Freigabe'), {
      target: { value: '\\\\nas\\daten' },
    });
    fireEvent.click(screen.getByTestId('share-form-save'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Bitte Benutzer und Passwort angeben.',
    );
    expect(calls(fetchMock, 'POST', '/api/network-shares')).toHaveLength(0);
  });

  it('tests unsaved values, registers the share and clears the form', async () => {
    const fetchMock = service();
    const onChanged = vi.fn();
    render(<NetworkSharesSettings onChanged={onChanged} />, { wrapper: Wrapper });
    fireEvent.change(await screen.findByLabelText('Freigabe'), {
      target: { value: '\\\\nas\\daten' },
    });
    fireEvent.change(screen.getByLabelText('Benutzer'), { target: { value: 'NAS\\backup' } });
    fireEvent.change(screen.getByLabelText('Passwort'), { target: { value: 'geheim' } });

    fireEvent.click(screen.getByTestId('share-form-test'));
    expect(await screen.findByTestId('share-form-result')).toHaveTextContent(
      'Verbindung in Ordnung',
    );
    expect(bodyOf(calls(fetchMock, 'POST', '/api/network-shares/test')[0]?.[1])).toEqual({
      uncRoot: '\\\\nas\\daten',
      username: 'NAS\\backup',
      password: 'geheim',
    });

    fireEvent.click(screen.getByTestId('share-form-save'));
    expect(await screen.findByTestId('network-share-row')).toHaveTextContent('\\\\nas\\daten');
    expect(screen.getByLabelText('Freigabe')).toHaveValue('');
    expect(screen.getByLabelText('Benutzer')).toHaveValue('');
    expect(screen.getByLabelText('Passwort')).toHaveValue('');
    expect(screen.getByText('Netzwerkfreigabe \\\\nas\\daten ist eingerichtet.')).toBeVisible();
    expect(onChanged).toHaveBeenCalled();
    // The password never comes back into the page.
    expect(document.body.textContent).not.toContain('geheim');
  });

  it.each([
    [{ code: 'loopback-share' }, 400, 'Diese Freigabe liegt auf diesem Rechner'],
    [{ code: 'share-unresolvable' }, 400, 'Servername nicht gefunden'],
    [{ code: 'invalid-share-root', reason: 'below-share' }, 400, 'ohne Unterordner'],
    [{ code: 'share-exists' }, 409, 'schon eingerichtet'],
    // Review A5: one share under a second server name.
    [
      { code: 'share-duplicate', existing: '\\\\nas\\daten' },
      409,
      'unter einem anderen Servernamen',
    ],
    // Review round 2, A5-rest: an existing same-name share does not resolve.
    [{ code: 'share-identity-unresolved', existing: '\\\\nas\\daten' }, 409, 'nicht feststellen'],
    [{ code: 'credentials-required' }, 400, 'Bitte Benutzer und Passwort angeben.'],
    [{ error: 'Too many' }, 429, 'Zu viele Versuche'],
  ])('a refused save (%j) says why in German', async (body, status, text) => {
    service({ replies: { 'POST /api/network-shares': { status, body } } });
    render(<NetworkSharesSettings />, { wrapper: Wrapper });
    fireEvent.change(await screen.findByLabelText('Freigabe'), {
      target: { value: '\\\\nas\\daten' },
    });
    fireEvent.change(screen.getByLabelText('Benutzer'), { target: { value: 'u' } });
    fireEvent.change(screen.getByLabelText('Passwort'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByTestId('share-form-save'));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    // The typed password stays for a second try, but is never shown.
    expect(screen.getByLabelText('Passwort')).toHaveAttribute('type', 'password');
  });

  it.each([
    ['auth-failed', 'Anmeldung fehlgeschlagen'],
    ['unreachable', 'Nicht erreichbar'],
    ['read-only', 'Nur lesbar'],
    ['secret-unreadable', 'Passwort neu eingeben'],
    ['credentials-missing', 'Passwort neu eingeben'],
  ])('the saved test %s reads "%s", with the detail', async (result, text) => {
    service({
      shares: [NAS],
      replies: {
        'POST /api/network-shares/s1/test': {
          status: 200,
          body: { data: { result, detail: 'Windows says no (1326)' } },
        },
      },
    });
    render(<NetworkSharesSettings />, { wrapper: Wrapper });
    const row = await screen.findByTestId('network-share-row');
    fireEvent.click(
      within(row).getByRole('button', { name: 'Verbindung zu \\\\nas\\daten testen' }),
    );
    await waitFor(() => expect(row).toHaveTextContent(text));
    expect(row).toHaveTextContent('Details: Windows says no (1326)');
  });

  // Review A7: an existing connection proves nothing about the password.
  it('the saved test over an existing connection says the password was not checked', async () => {
    service({
      shares: [NAS],
      replies: {
        'POST /api/network-shares/s1/test': {
          status: 200,
          body: { data: { result: 'ok', detail: 'already-connected-not-verified' } },
        },
      },
    });
    render(<NetworkSharesSettings />, { wrapper: Wrapper });
    const row = await screen.findByTestId('network-share-row');
    fireEvent.click(
      within(row).getByRole('button', { name: 'Verbindung zu \\\\nas\\daten testen' }),
    );
    await waitFor(() => expect(row).toHaveTextContent('Passwort wurde nicht geprüft'));
  });

  it('the unsaved test with an existing connection says the password cannot be checked', async () => {
    service({
      replies: {
        'POST /api/network-shares/test': {
          status: 200,
          body: { data: { result: 'already-connected' } },
        },
      },
    });
    render(<NetworkSharesSettings />, { wrapper: Wrapper });
    fireEvent.change(await screen.findByLabelText('Freigabe'), {
      target: { value: '\\\\nas\\daten' },
    });
    fireEvent.change(screen.getByLabelText('Benutzer'), { target: { value: 'u' } });
    fireEvent.change(screen.getByLabelText('Passwort'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByTestId('share-form-test'));
    expect(await screen.findByTestId('share-form-result')).toHaveTextContent(
      'Mit diesem Server besteht bereits eine Verbindung – Passwort kann nicht geprüft werden',
    );
  });

  it('changes the credentials with a fresh password field, never prefilled', async () => {
    const fetchMock = service({ shares: [NAS] });
    render(<NetworkSharesSettings />, { wrapper: Wrapper });
    const row = await screen.findByTestId('network-share-row');
    fireEvent.click(
      within(row).getByRole('button', { name: 'Zugangsdaten von \\\\nas\\daten ändern' }),
    );
    const password = within(row).getByLabelText('Neues Passwort');
    expect(password).toHaveValue('');
    expect(password).toHaveAttribute('type', 'password');
    expect(within(row).getByLabelText('Benutzer')).toHaveValue('NAS\\backup');
    fireEvent.change(password, { target: { value: 'neu' } });
    fireEvent.click(within(row).getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByText('Zugangsdaten für \\\\nas\\daten gespeichert.')).toBeVisible();
    expect(bodyOf(calls(fetchMock, 'PUT', '/api/network-shares/s1')[0]?.[1])).toEqual({
      username: 'NAS\\backup',
      password: 'neu',
    });
  });

  it('removing a share in use lists the jobs and Sicherungen that hold it', async () => {
    service({
      shares: [NAS],
      replies: {
        'DELETE /api/network-shares/s1': {
          status: 409,
          body: {
            code: 'share-in-use',
            usedBy: [
              { id: 'j1', name: 'Praxis nach NAS', kind: 'job' },
              { id: 'w1', name: 'Nachtsicherung', kind: 'workflow' },
            ],
          },
        },
      },
    });
    render(<NetworkSharesSettings />, { wrapper: Wrapper });
    const row = await screen.findByTestId('network-share-row');
    fireEvent.click(
      within(row).getByRole('button', { name: 'Netzwerkfreigabe \\\\nas\\daten entfernen' }),
    );
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Entfernen' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Praxis nach NAS, Nachtsicherung');
    expect(screen.getByTestId('network-share-row')).toBeInTheDocument();
  });

  it('removes a share nobody uses', async () => {
    service({ shares: [NAS] });
    render(<NetworkSharesSettings />, { wrapper: Wrapper });
    const row = await screen.findByTestId('network-share-row');
    fireEvent.click(
      within(row).getByRole('button', { name: 'Netzwerkfreigabe \\\\nas\\daten entfernen' }),
    );
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Entfernen' }),
    );
    await waitFor(() => expect(screen.queryByTestId('network-share-row')).not.toBeInTheDocument());
  });

  it('opens prefilled with a share root handed over from elsewhere', async () => {
    service();
    render(<NetworkSharesSettings prefillRoot={'\\\\nas\\daten'} />, { wrapper: Wrapper });
    expect(await screen.findByLabelText('Freigabe')).toHaveValue('\\\\nas\\daten');
    await waitFor(() => expect(screen.getByLabelText('Benutzer')).toHaveFocus());
  });
});
