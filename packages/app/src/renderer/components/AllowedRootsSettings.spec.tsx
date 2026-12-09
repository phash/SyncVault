// ---------------------------------------------------------------------------
// SyncVault — AllowedRootsSettings tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { AllowedRootsSettings } from './AllowedRootsSettings.js';

const DOCS = 'C:\\Users\\m\\Documents';
const BACKUP = 'E:\\T2medBackup';

function Wrapper({ children }: { children: ReactNode }) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

// ---------------------------------------------------------------------------
// Fetch mock — routed by URL + method, like the other page specs.
// ---------------------------------------------------------------------------

interface MockOptions {
  roots?: string[];
  usage?: Array<{ root: string; entities: Array<{ id: string; name: string; kind: string }> }>;
  putStatus?: number;
  /** The JSON error body a refused PUT answers with. */
  putError?: Record<string, unknown>;
  checkStatus?: string;
  /** Why a `denied` folder is denied (#17). */
  checkReason?: string;
  /** WP10: `register-share` for an unregistered network share. */
  checkHint?: string;
}

function createMockFetch(options: MockOptions = {}) {
  const {
    roots = [DOCS],
    usage = [{ root: DOCS, entities: [] }],
    putStatus = 204,
    putError,
    checkStatus = 'not-allowed',
    checkReason,
    checkHint,
  } = options;

  return vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.includes('/allowed-roots/usage')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: usage }),
      });
    }
    if (url.includes('/allowed-roots/check')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            data: {
              status: checkStatus,
              ...(checkReason ? { reason: checkReason } : {}),
              ...(checkHint ? { hint: checkHint } : {}),
            },
          }),
      });
    }
    if (url.includes('/allowed-roots') && init?.method === 'PUT') {
      return Promise.resolve({
        ok: putStatus < 400,
        status: putStatus,
        json: () => Promise.resolve(putError ?? {}),
        text: () => Promise.resolve(putError ? JSON.stringify(putError) : 'rejected'),
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ data: roots }),
    });
  });
}

// Stub the bridge object itself, not `window` — replacing `window` wholesale
// drops jsdom's prototype (and with it `document`), which breaks every
// testing-library query.
function mockFolderPick(dir: string | null): void {
  vi.stubGlobal('syncvault', {
    service: { getAuthToken: vi.fn().mockResolvedValue(null) },
    dialog: { openDirectory: vi.fn().mockResolvedValue(dir) },
  });
}

/**
 * ConfirmDialog renders cancel before confirm and carries no test ids; adding
 * some just for this spec would put test-only markup in a shared component.
 */
async function dialogButtons(): Promise<{ cancel: HTMLElement; confirm: HTMLElement }> {
  const dialog = await screen.findByRole('alertdialog');
  const buttons = within(dialog).getAllByRole('button');
  return { cancel: buttons[0]!, confirm: buttons[1]! };
}

/** The body of the last PUT the component issued. */
function lastPutRoots(fetchMock: ReturnType<typeof vi.fn>): string[] | null {
  const puts = fetchMock.mock.calls.filter(
    (call) => (call[1] as RequestInit | undefined)?.method === 'PUT',
  );
  const last = puts.at(-1);
  if (!last) return null;
  return (JSON.parse((last[1] as RequestInit).body as string) as { roots: string[] }).roots;
}

describe('AllowedRootsSettings', () => {
  beforeEach(() => {
    mockFolderPick(BACKUP);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('lists the folders the service reports as allowed', async () => {
    vi.stubGlobal('fetch', createMockFetch({ roots: [DOCS, BACKUP] }));

    render(<AllowedRootsSettings />, { wrapper: Wrapper });

    expect(await screen.findByText(DOCS)).toBeInTheDocument();
    expect(screen.getByText(BACKUP)).toBeInTheDocument();
  });

  // The trap this component exists to avoid. `GET` returns the computed
  // defaults while nothing is stored; the first PUT freezes whatever it sends.
  // Sending only the new folder would silently drop Documents & Desktop.
  it('sends the existing folders along with the new one when adding', async () => {
    const fetchMock = createMockFetch({ roots: [DOCS] });
    vi.stubGlobal('fetch', fetchMock);

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText(DOCS);

    fireEvent.click(screen.getByTestId('allowed-roots-add'));

    await waitFor(() => expect(lastPutRoots(fetchMock)).toEqual([DOCS, BACKUP]));
  });

  it('does nothing when the folder dialog is dismissed', async () => {
    mockFolderPick(null);
    const fetchMock = createMockFetch({ roots: [DOCS] });
    vi.stubGlobal('fetch', fetchMock);

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText(DOCS);

    fireEvent.click(screen.getByTestId('allowed-roots-add'));

    await waitFor(() => expect(lastPutRoots(fetchMock)).toBeNull());
  });

  it('does not add a folder twice', async () => {
    mockFolderPick(DOCS);
    const fetchMock = createMockFetch({ roots: [DOCS] });
    vi.stubGlobal('fetch', fetchMock);

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText(DOCS);

    fireEvent.click(screen.getByTestId('allowed-roots-add'));

    await waitFor(() => expect(lastPutRoots(fetchMock)).toBeNull());
  });

  // Review 2026-11-12 #124: the pick did nothing visible.
  it('says a folder already listed is already allowed, and clears an older error', async () => {
    const fetchMock = createMockFetch({ roots: [DOCS], checkStatus: 'denied' });
    vi.stubGlobal('fetch', fetchMock);

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText(DOCS);
    // First an error (a denied pick) …
    fireEvent.click(screen.getByTestId('allowed-roots-add'));
    expect(await screen.findByTestId('allowed-roots-error')).toBeInTheDocument();

    // … then the same folder as a listed one.
    mockFolderPick(DOCS);
    fireEvent.click(screen.getByTestId('allowed-roots-add'));

    const notice = await screen.findByTestId('allowed-roots-notice');
    expect(notice).toHaveAttribute('role', 'status');
    expect(notice).toHaveTextContent(i18n.t('settings.paths.alreadyAllowed', { path: DOCS }));
    expect(screen.queryByTestId('allowed-roots-error')).toBeNull();
    expect(lastPutRoots(fetchMock)).toBeNull();
  });

  // Review of fix run 4: the notice outlived the folder it was about.
  it('removing the folder clears the "already allowed" notice', async () => {
    mockFolderPick(DOCS);
    vi.stubGlobal('fetch', createMockFetch({ roots: [DOCS] }));
    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText(DOCS);
    fireEvent.click(screen.getByTestId('allowed-roots-add'));
    expect(await screen.findByTestId('allowed-roots-notice')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('allowed-root-remove'));
    fireEvent.click((await dialogButtons()).confirm);

    await waitFor(() => expect(screen.queryByTestId('allowed-roots-notice')).toBeNull());
  });

  // Review 2026-11-12 #156: Windows paths are case-insensitive.
  it('does not add a folder twice when only the case differs', async () => {
    mockFolderPick('D:\\Daten');
    const fetchMock = createMockFetch({ roots: ['d:\\daten'] });
    vi.stubGlobal('fetch', fetchMock);

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText('d:\\daten');

    fireEvent.click(screen.getByTestId('allowed-roots-add'));

    expect(await screen.findByTestId('allowed-roots-notice')).toBeInTheDocument();
    expect(lastPutRoots(fetchMock)).toBeNull();
  });

  it('sends one entry when the re-fetched list already holds the folder in another case', async () => {
    mockFolderPick('D:\\Daten');
    let gets = 0;
    const base = createMockFetch({ roots: [DOCS] });
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const isListGet =
        url.includes('/allowed-roots') &&
        !url.includes('/usage') &&
        !url.includes('/check') &&
        init?.method !== 'PUT';
      if (isListGet && ++gets > 1) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ data: [DOCS, 'd:\\daten'] }),
        });
      }
      return base(url, init);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText(DOCS);
    fireEvent.click(screen.getByTestId('allowed-roots-add'));

    await waitFor(() => expect(lastPutRoots(fetchMock)).toEqual([DOCS, 'd:\\daten']));
  });

  // Granting `C:\Windows` would be stored-but-inert before the PUT hardening,
  // and is a 400 after it. Either way the user must be told, not left looking
  // at a list that pretends the folder is now usable.
  it('refuses a system-protected folder with an explanation instead of saving', async () => {
    const fetchMock = createMockFetch({ roots: [DOCS], checkStatus: 'denied' });
    vi.stubGlobal('fetch', fetchMock);

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText(DOCS);

    fireEvent.click(screen.getByTestId('allowed-roots-add'));

    expect(await screen.findByTestId('allowed-roots-error')).toBeInTheDocument();
    expect(lastPutRoots(fetchMock)).toBeNull();
  });

  // Review 2026-11-12 #17: a NAS share picked under "Netzwerk" was called a
  // "Systemordner". WP10 10c: the way out is registering the share (with
  // its credentials) under Netzwerkfreigaben — not a drive letter, which
  // the service never sees.
  it('hands an unregistered network share to the Netzwerkfreigaben section, prefilled', async () => {
    mockFolderPick('\\\\nas\\backup\\praxis');
    const fetchMock = createMockFetch({
      roots: [DOCS],
      checkStatus: 'denied',
      checkReason: 'network-path',
      checkHint: 'register-share',
    });
    vi.stubGlobal('fetch', fetchMock);
    const onRegisterShare = vi.fn();

    render(<AllowedRootsSettings onRegisterShare={onRegisterShare} />, { wrapper: Wrapper });
    await screen.findByText(DOCS);
    fireEvent.click(screen.getByTestId('allowed-roots-add'));

    const notice = await screen.findByTestId('allowed-roots-notice');
    expect(notice).toHaveTextContent(/Netzwerkfreigaben/);
    expect(notice).not.toHaveTextContent(/Netzlaufwerk/);
    expect(notice).not.toHaveTextContent(/Systemordner/);
    expect(onRegisterShare).toHaveBeenCalledWith('\\\\nas\\backup');
    expect(lastPutRoots(fetchMock)).toBeNull();
  });

  it('says where network shares work when the service cannot register them', async () => {
    mockFolderPick('\\\\nas\\backup');
    const fetchMock = createMockFetch({
      roots: [DOCS],
      checkStatus: 'denied',
      checkReason: 'network-path',
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText(DOCS);
    fireEvent.click(screen.getByTestId('allowed-roots-add'));

    const error = await screen.findByTestId('allowed-roots-error');
    expect(error).toHaveTextContent(/nur unter Windows/);
    expect(error).not.toHaveTextContent(/Netzlaufwerk/);
    expect(lastPutRoots(fetchMock)).toBeNull();
  });

  it('still calls a protected folder a system folder', async () => {
    const fetchMock = createMockFetch({
      roots: [DOCS],
      checkStatus: 'denied',
      checkReason: 'protected',
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText(DOCS);
    fireEvent.click(screen.getByTestId('allowed-roots-add'));

    expect(await screen.findByTestId('allowed-roots-error')).toHaveTextContent(/Systemordner/);
  });

  it('surfaces a failed save instead of showing the folder as added', async () => {
    const fetchMock = createMockFetch({ roots: [DOCS], putStatus: 400 });
    vi.stubGlobal('fetch', fetchMock);

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText(DOCS);

    fireEvent.click(screen.getByTestId('allowed-roots-add'));

    expect(await screen.findByTestId('allowed-roots-error')).toBeInTheDocument();
    expect(screen.queryByText(BACKUP)).not.toBeInTheDocument();
  });

  // Review 2026-11-12 #107: a full list was reported as "could not be granted".
  it('names a full list when adding is refused for it', async () => {
    const fetchMock = createMockFetch({
      roots: [DOCS],
      putStatus: 400,
      putError: { error: 'Validation failed', code: 'too-many-roots', max: 32 },
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText(DOCS);
    fireEvent.click(screen.getByTestId('allowed-roots-add'));

    const error = await screen.findByTestId('allowed-roots-error');
    expect(error).toHaveTextContent(/voll/);
    expect(error).toHaveTextContent(/32/);
  });

  // Review 2026-11-12 #0: a folder on a NAS that is asleep. The service does
  // not touch it; the page says what to check instead of "could not save".
  it('says the drive does not answer, before saving and when the save is refused', async () => {
    const before = createMockFetch({ roots: [DOCS], checkStatus: 'unreachable' });
    vi.stubGlobal('fetch', before);
    const { unmount } = render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText(DOCS);
    fireEvent.click(screen.getByTestId('allowed-roots-add'));
    expect(await screen.findByTestId('allowed-roots-error')).toHaveTextContent(
      i18n.t('simpleJob.access.driveUnreachable'),
    );
    expect(lastPutRoots(before)).toBeNull();
    unmount();

    const refused = createMockFetch({
      roots: [DOCS],
      putStatus: 409,
      putError: { error: 'The drive of this folder does not answer', code: 'root-unreachable' },
    });
    vi.stubGlobal('fetch', refused);
    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText(DOCS);
    fireEvent.click(screen.getByTestId('allowed-roots-add'));
    expect(await screen.findByTestId('allowed-roots-error')).toHaveTextContent(
      i18n.t('simpleJob.access.driveUnreachable'),
    );
  });

  describe('removing a folder', () => {
    const usageWithJobs = [
      { root: DOCS, entities: [] },
      {
        root: BACKUP,
        entities: [
          { id: 'j1', name: 'Praxis-Backup täglich', kind: 'job' },
          { id: 'w1', name: 'Fotos archivieren', kind: 'workflow' },
        ],
      },
    ];

    it('names the affected jobs before removing', async () => {
      vi.stubGlobal('fetch', createMockFetch({ roots: [DOCS, BACKUP], usage: usageWithJobs }));

      render(<AllowedRootsSettings />, { wrapper: Wrapper });
      await screen.findByText(BACKUP);

      fireEvent.click(screen.getAllByTestId('allowed-root-remove')[1]!);

      expect(await screen.findByText(/Praxis-Backup täglich/)).toBeInTheDocument();
      expect(screen.getByText(/Fotos archivieren/)).toBeInTheDocument();
    });

    it('removes only the chosen folder on confirm', async () => {
      const fetchMock = createMockFetch({ roots: [DOCS, BACKUP], usage: usageWithJobs });
      vi.stubGlobal('fetch', fetchMock);

      render(<AllowedRootsSettings />, { wrapper: Wrapper });
      await screen.findByText(BACKUP);

      fireEvent.click(screen.getAllByTestId('allowed-root-remove')[1]!);
      fireEvent.click((await dialogButtons()).confirm);

      await waitFor(() => expect(lastPutRoots(fetchMock)).toEqual([DOCS]));
    });

    it('keeps the folder when the confirmation is cancelled', async () => {
      const fetchMock = createMockFetch({ roots: [DOCS, BACKUP], usage: usageWithJobs });
      vi.stubGlobal('fetch', fetchMock);

      render(<AllowedRootsSettings />, { wrapper: Wrapper });
      await screen.findByText(BACKUP);

      fireEvent.click(screen.getAllByTestId('allowed-root-remove')[1]!);
      fireEvent.click((await dialogButtons()).cancel);

      await waitFor(() => expect(lastPutRoots(fetchMock)).toBeNull());
      expect(screen.getByText(BACKUP)).toBeInTheDocument();
    });

    // Usage is advisory. If the service cannot answer it, the confirmation
    // still has to appear — refusing to open the dialog would strand the user
    // with a root they cannot remove.
    it('still confirms when the usage lookup returns nothing for the folder', async () => {
      vi.stubGlobal('fetch', createMockFetch({ roots: [DOCS, BACKUP], usage: [] }));

      render(<AllowedRootsSettings />, { wrapper: Wrapper });
      await screen.findByText(BACKUP);

      fireEvent.click(screen.getAllByTestId('allowed-root-remove')[1]!);

      expect((await dialogButtons()).confirm).toBeInTheDocument();
    });
  });

  // -------------------------------------------------------------------------
  // APP-2 — a failed GET must never lead to a PUT that replaces the list
  // -------------------------------------------------------------------------

  describe('when the list could not be loaded (APP-2)', () => {
    function failingGet(opts: { failGets: number; roots?: string[] }) {
      let gets = 0;
      const ok = createMockFetch({ roots: opts.roots ?? [DOCS] });
      return vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        const isListGet =
          url.endsWith('/allowed-roots') && (init?.method === undefined || init.method === 'GET');
        if (isListGet && gets++ < opts.failGets) {
          return Promise.resolve({
            ok: false,
            status: 500,
            text: () => Promise.resolve('boom'),
          });
        }
        return ok(url, init) as Promise<unknown>;
      });
    }

    it('disables Add, shows the load error, and never PUTs', async () => {
      const fetchMock = failingGet({ failGets: 1 });
      vi.stubGlobal('fetch', fetchMock);

      render(<AllowedRootsSettings />, { wrapper: Wrapper });

      expect(await screen.findByTestId('allowed-roots-error')).toBeInTheDocument();
      const add = screen.getByTestId('allowed-roots-add');
      expect(add).toBeDisabled();
      fireEvent.click(add);
      await new Promise((r) => setTimeout(r, 0));
      expect(lastPutRoots(fetchMock)).toBeNull();
      // No empty-state claim either — we do not KNOW that the list is empty.
      expect(screen.queryByTestId('allowed-roots-empty')).not.toBeInTheDocument();
    });

    it('offers a retry that recovers the list and re-enables Add', async () => {
      vi.stubGlobal('fetch', failingGet({ failGets: 1 }));

      render(<AllowedRootsSettings />, { wrapper: Wrapper });
      fireEvent.click(await screen.findByTestId('allowed-roots-retry'));

      expect(await screen.findByText(DOCS)).toBeInTheDocument();
      expect(screen.getByTestId('allowed-roots-add')).not.toBeDisabled();
    });

    it('merges with the CURRENT server list at save time (no lost update)', async () => {
      // Loaded [DOCS]; meanwhile another window granted DESK. Adding BACKUP
      // must keep DESK.
      const DESK = 'C:\\Users\\m\\Desktop';
      let serverRoots = [DOCS];
      const base = createMockFetch({ roots: [DOCS] });
      const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (url.endsWith('/allowed-roots') && (init?.method ?? 'GET') === 'GET') {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ data: serverRoots }),
          });
        }
        return base(url, init) as Promise<unknown>;
      });
      vi.stubGlobal('fetch', fetchMock);

      render(<AllowedRootsSettings />, { wrapper: Wrapper });
      await screen.findByText(DOCS);
      serverRoots = [DOCS, DESK];
      fireEvent.click(screen.getByTestId('allowed-roots-add'));

      await waitFor(() => expect(lastPutRoots(fetchMock)).toEqual([DOCS, DESK, BACKUP]));
    });

    it('refuses to save when the re-fetch before saving fails', async () => {
      // First GET succeeds (initial load), the re-fetch inside save fails.
      let gets = 0;
      const base = createMockFetch({ roots: [DOCS] });
      const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (url.endsWith('/allowed-roots') && (init?.method ?? 'GET') === 'GET' && gets++ > 0) {
          return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('x') });
        }
        return base(url, init) as Promise<unknown>;
      });
      vi.stubGlobal('fetch', fetchMock);

      render(<AllowedRootsSettings />, { wrapper: Wrapper });
      await screen.findByText(DOCS);
      fireEvent.click(screen.getByTestId('allowed-roots-add'));

      expect(await screen.findByTestId('allowed-roots-error')).toBeInTheDocument();
      expect(lastPutRoots(fetchMock)).toBeNull();
    });
  });
});

// Review 2026-11-12 #80: a folder added here was listed like every granted
// folder even when the service account could not reach it — and every backup
// on it then failed. The list now shows the check endpoint's access answer.
describe('AllowedRootsSettings — can the service reach the folder?', () => {
  const PRAXIS = 'D:\\Praxisdaten';

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** A fetch whose check answer is decided per path by `accessFor`. */
  function accessFetch(
    roots: string[],
    accessFor: (p: string) => Record<string, unknown> | 'fail',
  ) {
    const base = createMockFetch({ roots, usage: [] });
    const checked: string[] = [];
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/allowed-roots/check')) {
        const p = (JSON.parse(init?.body as string) as { path: string }).path;
        checked.push(p);
        const answer = accessFor(p);
        if (answer === 'fail') {
          return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('x') });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ data: answer }),
        });
      }
      return base(url, init) as Promise<unknown>;
    });
    return { fetchMock, checked };
  }

  function stubService(
    link: string,
    extra: Record<string, unknown> = {},
    pick: string | null = null,
  ) {
    const grant = vi.fn();
    vi.stubGlobal('syncvault', {
      service: {
        getAuthToken: vi.fn().mockResolvedValue(null),
        getLink: vi.fn().mockResolvedValue(link),
        grant,
        ...extra,
      },
      dialog: { openDirectory: vi.fn().mockResolvedValue(pick) },
    });
    return grant;
  }

  // Review of fix run 4: "nothing more to do" next to a row that says the
  // service cannot use the folder is a misleading success message.
  it('a listed folder the service cannot reach is not "nothing more to do"', async () => {
    const { fetchMock } = accessFetch([PRAXIS], () => ({
      status: 'allowed',
      access: 'no-access',
      readable: false,
      writable: false,
    }));
    vi.stubGlobal('fetch', fetchMock);
    stubService('paired', {}, PRAXIS);

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByTestId('allowed-root-access');
    fireEvent.click(screen.getByTestId('allowed-roots-add'));

    const notice = await screen.findByTestId('allowed-roots-notice');
    expect(notice).toHaveTextContent(
      i18n.t('settings.paths.alreadyAllowedSeeNote', { path: PRAXIS }),
    );
    expect(notice).not.toHaveTextContent(/nichts weiter tun/);
  });

  it('in service mode marks a root the service cannot reach and offers the service grant', async () => {
    let access = 'no-access';
    const { fetchMock } = accessFetch([PRAXIS], () => ({
      status: 'allowed',
      access,
      readable: access === 'ok',
      writable: access === 'ok',
    }));
    vi.stubGlobal('fetch', fetchMock);
    const grant = stubService('paired');
    grant.mockImplementation(async () => {
      access = 'ok';
      return { ok: true };
    });

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    const warning = await screen.findByTestId('allowed-root-access');
    expect(warning).toHaveTextContent(/Dienst hat keinen Zugriff/);
    fireEvent.click(screen.getByTestId('allowed-root-service-grant'));

    expect(grant).toHaveBeenCalledWith([PRAXIS]);
    await waitFor(() =>
      expect(screen.queryByTestId('allowed-root-access')).not.toBeInTheDocument(),
    );
    expect(screen.queryByTestId('allowed-root-service-grant')).not.toBeInTheDocument();
  });

  it('shows a cancelled prompt on the row and keeps the warning', async () => {
    const { fetchMock } = accessFetch([PRAXIS], () => ({ status: 'allowed', access: 'no-access' }));
    vi.stubGlobal('fetch', fetchMock);
    stubService('paired').mockResolvedValue({ ok: false, error: 'cancelled' });

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    fireEvent.click(await screen.findByTestId('allowed-root-service-grant'));

    expect(await screen.findByTestId('allowed-root-grant-error')).toHaveTextContent(/abgebrochen/);
    expect(screen.getByTestId('allowed-root-access')).toBeInTheDocument();
  });

  it('offers no service grant for a network share', async () => {
    const share = '\\\\nas\\backup';
    const { fetchMock } = accessFetch([share], () => ({ status: 'allowed', access: 'no-access' }));
    vi.stubGlobal('fetch', fetchMock);
    stubService('paired');

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    expect(await screen.findByTestId('allowed-root-access')).toBeInTheDocument();
    expect(screen.queryByTestId('allowed-root-service-grant')).not.toBeInTheDocument();
  });

  it('renders no warning when the access check fails or is unknown', async () => {
    const { fetchMock, checked } = accessFetch([PRAXIS, DOCS], (p) =>
      p === PRAXIS ? 'fail' : { status: 'allowed', access: 'unknown' },
    );
    vi.stubGlobal('fetch', fetchMock);
    stubService('paired');

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText(PRAXIS);
    await waitFor(() => expect(checked).toEqual(expect.arrayContaining([PRAXIS, DOCS])));
    expect(screen.queryByTestId('allowed-root-access')).not.toBeInTheDocument();
    expect(screen.getByTestId('allowed-roots-add')).toBeEnabled();
  });

  it('checks a newly added folder and marks it when SyncVault cannot use it (embedded)', async () => {
    const { fetchMock, checked } = accessFetch([DOCS], (p) =>
      p === BACKUP
        ? { status: 'not-allowed', access: 'no-access', readable: false, writable: false }
        : { status: 'allowed', access: 'ok' },
    );
    vi.stubGlobal('fetch', fetchMock);
    stubService('embedded', {}, BACKUP);

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText(DOCS);
    // Embedded mode does not probe the stored roots on every visit.
    expect(checked).toEqual([]);
    fireEvent.click(screen.getByTestId('allowed-roots-add'));

    expect(await screen.findByTestId('allowed-root-access')).toHaveTextContent(
      /keine Berechtigung/,
    );
    expect(screen.queryByTestId('allowed-root-service-grant')).not.toBeInTheDocument();
    expect(lastPutRoots(fetchMock)).toEqual([DOCS, BACKUP]);
  });

  // Review 2026-11-12 #153: before the grant the service only lists the
  // folder (no write probe outside the allowlist), so the row's note comes
  // from a check made AFTER the save.
  it('marks a newly added folder from the check after saving, not the one before', async () => {
    let backupChecks = 0;
    const { fetchMock, checked } = accessFetch([DOCS], (p) => {
      if (p !== BACKUP) return { status: 'allowed', access: 'ok' };
      backupChecks += 1;
      return backupChecks === 1
        ? { status: 'not-allowed', readable: true }
        : { status: 'allowed', access: 'no-access', readable: true, writable: false };
    });
    vi.stubGlobal('fetch', fetchMock);
    stubService('embedded', {}, BACKUP);

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    await screen.findByText(DOCS);
    fireEvent.click(screen.getByTestId('allowed-roots-add'));

    expect(await screen.findByTestId('allowed-root-access')).toHaveTextContent(
      i18n.t('settings.paths.accessReadOnly'),
    );
    expect(checked).toEqual([BACKUP, BACKUP]);
  });

  // Review 2026-11-12 #80: M: exists for the user but not for the service.
  it('says the service cannot see a drive the user has mapped', async () => {
    const MAPPED = 'M:\\Backup';
    const { fetchMock } = accessFetch([MAPPED], () => ({ status: 'allowed', access: 'missing' }));
    vi.stubGlobal('fetch', fetchMock);
    const existsForUser = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('syncvault', {
      service: {
        getAuthToken: vi.fn().mockResolvedValue(null),
        getLink: vi.fn().mockResolvedValue('paired'),
        grant: vi.fn(),
      },
      fs: { existsForUser },
      dialog: { openDirectory: vi.fn().mockResolvedValue(null) },
    });

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    const note = await screen.findByTestId('allowed-root-access');
    await waitFor(() => expect(note).toHaveTextContent(/sieht dieses Laufwerk nicht/));
    expect(existsForUser).toHaveBeenCalledWith(MAPPED);
  });

  it('names a missing folder', async () => {
    const { fetchMock } = accessFetch([PRAXIS], () => ({ status: 'allowed', access: 'missing' }));
    vi.stubGlobal('fetch', fetchMock);
    stubService('paired');

    render(<AllowedRootsSettings />, { wrapper: Wrapper });
    expect(await screen.findByTestId('allowed-root-access')).toHaveTextContent(/existiert nicht/);
    expect(screen.queryByTestId('allowed-root-service-grant')).not.toBeInTheDocument();
  });
});
