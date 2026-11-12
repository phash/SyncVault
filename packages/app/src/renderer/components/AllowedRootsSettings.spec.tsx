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
}

function createMockFetch(options: MockOptions = {}) {
  const {
    roots = [DOCS],
    usage = [{ root: DOCS, entities: [] }],
    putStatus = 204,
    putError,
    checkStatus = 'not-allowed',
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
        json: () => Promise.resolve({ data: { status: checkStatus } }),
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
