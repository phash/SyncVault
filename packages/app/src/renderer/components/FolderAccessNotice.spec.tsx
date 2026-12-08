// ---------------------------------------------------------------------------
// SyncVault — FolderAccessNotice tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import { userEvent } from '@testing-library/user-event';
import i18n from '../i18n/index.js';
import { FolderAccessNotice } from './FolderAccessNotice.js';

/** A fetch body as the JSON string these tests send — never `[object Object]`. */
function bodyText(body: unknown): string {
  return typeof body === 'string' ? body : '';
}

const DOCS = 'C:\\Users\\m\\Documents';
const BACKUP = 'E:\\T2medBackup';

function Wrapper({ children }: { children: ReactNode }) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

/**
 * Renders the notice WITHOUT testing-library's `wrapper` option, so `rerender`
 * with a new `path` is a prop change on the same instance. Going through
 * `wrapper` re-wraps the element on every rerender, React remounts the
 * subtree, and the component starts from fresh state — which silently turns a
 * "does it clear stale state?" test into one that can only pass.
 */
function renderNotice(path: string) {
  const tree = (p: string): React.JSX.Element => (
    <I18nextProvider i18n={i18n}>
      <FolderAccessNotice path={p} />
    </I18nextProvider>
  );
  const utils = render(tree(path));
  return { ...utils, setPath: (next: string) => utils.rerender(tree(next)) };
}

interface MockOptions {
  status?: string;
  /** What the check reports once a PUT has succeeded. Defaults to `status`. */
  statusAfterGrant?: string;
  roots?: string[];
  putStatus?: number;
}

function createMockFetch({
  status = 'not-allowed',
  statusAfterGrant,
  roots = [DOCS],
  putStatus = 204,
}: MockOptions = {}) {
  // Stateful on purpose: granting access is supposed to change the answer, and
  // a mock that keeps saying 'not-allowed' after a successful PUT would let a
  // component that never re-checks pass.
  let granted = false;

  return vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.includes('/allowed-roots/check')) {
      const current = granted ? (statusAfterGrant ?? status) : status;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { status: current } }),
      });
    }
    if (url.includes('/allowed-roots') && init?.method === 'PUT') {
      if (putStatus < 400) granted = true;
      return Promise.resolve({
        ok: putStatus < 400,
        status: putStatus,
        json: () => Promise.resolve({}),
        text: () => Promise.resolve('rejected'),
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ data: roots }),
    });
  });
}

function lastPutRoots(fetchMock: ReturnType<typeof vi.fn>): string[] | null {
  const puts = fetchMock.mock.calls.filter(
    (call) => (call[1] as RequestInit | undefined)?.method === 'PUT',
  );
  const last = puts.at(-1);
  if (!last) return null;
  return (JSON.parse((last[1] as RequestInit).body as string) as { roots: string[] }).roots;
}

describe('FolderAccessNotice', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('stays out of the way for a folder that is already allowed', async () => {
    vi.stubGlobal('fetch', createMockFetch({ status: 'allowed' }));

    render(<FolderAccessNotice path={DOCS} />, { wrapper: Wrapper });

    await waitFor(() =>
      expect(screen.queryByTestId('folder-access-grant')).not.toBeInTheDocument(),
    );
    expect(screen.queryByTestId('folder-access-notice')).not.toBeInTheDocument();
  });

  it('renders nothing and asks nothing when no folder is chosen yet', async () => {
    const fetchMock = createMockFetch();
    vi.stubGlobal('fetch', fetchMock);

    render(<FolderAccessNotice path="" />, { wrapper: Wrapper });

    await waitFor(() => expect(fetchMock).not.toHaveBeenCalled());
    expect(screen.queryByTestId('folder-access-notice')).not.toBeInTheDocument();
  });

  it('offers to grant access for a folder outside the allowlist', async () => {
    vi.stubGlobal('fetch', createMockFetch({ status: 'not-allowed' }));

    render(<FolderAccessNotice path={BACKUP} />, { wrapper: Wrapper });

    expect(await screen.findByTestId('folder-access-notice')).toBeInTheDocument();
    expect(screen.getByTestId('folder-access-grant')).toBeInTheDocument();
  });

  // A protected folder cannot be granted at all — the denylist runs before the
  // allowlist. Offering the button would produce a click that does nothing.
  it('explains a system-protected folder without offering the button', async () => {
    vi.stubGlobal('fetch', createMockFetch({ status: 'denied' }));

    render(<FolderAccessNotice path="C:\\Windows" />, { wrapper: Wrapper });

    expect(await screen.findByTestId('folder-access-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('folder-access-grant')).not.toBeInTheDocument();
  });

  // Review 2026-11-12 #0: the folder's drive did not reply (a NAS asleep).
  // Say so with the next step; a grant would not help and is not offered,
  // not even for a folder picked in the dialog.
  it('says the drive does not answer, without a grant button or an automatic grant', async () => {
    const fetchMock = createMockFetch({ status: 'unreachable' });
    vi.stubGlobal('fetch', fetchMock);

    render(<FolderAccessNotice path="M:\\Sicherung" autoGrant />, { wrapper: Wrapper });

    const notice = await screen.findByTestId('folder-access-notice');
    expect(notice).toHaveTextContent(i18n.t('simpleJob.access.driveUnreachable'));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByTestId('folder-access-grant')).not.toBeInTheDocument();
    expect(lastPutRoots(fetchMock)).toBeNull();
  });

  // Review of fix run 4: picking the same folder again changes no prop, so
  // nothing re-checked it and the warning stayed after the NAS woke up.
  it('checks the folder again on request once the drive answers', async () => {
    let answer = 'unreachable';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve(
              String(url).includes('/check') ? { data: { status: answer } } : { data: [DOCS] },
            ),
          text: () => Promise.resolve(''),
        }),
      ),
    );

    render(<FolderAccessNotice path="M:\\Sicherung" autoGrant />, { wrapper: Wrapper });

    const recheck = await screen.findByRole('button', {
      name: i18n.t('simpleJob.access.recheck'),
    });
    answer = 'allowed';
    fireEvent.click(recheck);
    await waitFor(() =>
      expect(screen.queryByTestId('folder-access-notice')).not.toBeInTheDocument(),
    );
  });

  // The check is a courtesy; the engine enforces the policy either way. A
  // service hiccup must not produce a scary warning on a perfectly good folder.
  it('says nothing when the check could not be made', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 500, text: () => Promise.resolve('boom') }),
    );

    render(<FolderAccessNotice path={BACKUP} />, { wrapper: Wrapper });

    await waitFor(() =>
      expect(screen.queryByTestId('folder-access-notice')).not.toBeInTheDocument(),
    );
  });

  it('grants access by appending to the existing roots, not replacing them', async () => {
    const fetchMock = createMockFetch({ status: 'not-allowed', roots: [DOCS] });
    vi.stubGlobal('fetch', fetchMock);

    render(<FolderAccessNotice path={BACKUP} />, { wrapper: Wrapper });
    fireEvent.click(await screen.findByTestId('folder-access-grant'));

    await waitFor(() => expect(lastPutRoots(fetchMock)).toEqual([DOCS, BACKUP]));
  });

  it('clears the warning once access has been granted', async () => {
    vi.stubGlobal('fetch', createMockFetch({ status: 'not-allowed', statusAfterGrant: 'allowed' }));

    render(<FolderAccessNotice path={BACKUP} />, { wrapper: Wrapper });
    fireEvent.click(await screen.findByTestId('folder-access-grant'));

    await waitFor(() =>
      expect(screen.queryByTestId('folder-access-notice')).not.toBeInTheDocument(),
    );
  });

  it('keeps the warning and reports the failure when granting is rejected', async () => {
    vi.stubGlobal('fetch', createMockFetch({ status: 'not-allowed', putStatus: 400 }));

    render(<FolderAccessNotice path={BACKUP} />, { wrapper: Wrapper });
    fireEvent.click(await screen.findByTestId('folder-access-grant'));

    expect(await screen.findByTestId('folder-access-error')).toBeInTheDocument();
    expect(screen.getByTestId('folder-access-notice')).toBeInTheDocument();
  });

  // The warning names no folder, so a verdict left over from the previous one
  // reads as a verdict about the new one. While the new check is in flight the
  // component must say nothing at all.
  it('drops the previous verdict immediately when the folder changes', async () => {
    vi.stubGlobal('fetch', createMockFetch({ status: 'not-allowed' }));

    const { setPath } = renderNotice(BACKUP);
    await screen.findByTestId('folder-access-notice');

    // A check that never settles: the component is now between two answers.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() => new Promise(() => {})),
    );
    setPath(DOCS);

    expect(screen.queryByTestId('folder-access-notice')).not.toBeInTheDocument();
  });

  it('re-checks when the chosen folder changes', async () => {
    vi.stubGlobal('fetch', createMockFetch({ status: 'not-allowed' }));

    const { setPath } = renderNotice(BACKUP);
    await screen.findByTestId('folder-access-notice');

    vi.stubGlobal('fetch', createMockFetch({ status: 'allowed' }));
    setPath(DOCS);

    await waitFor(() =>
      expect(screen.queryByTestId('folder-access-notice')).not.toBeInTheDocument(),
    );
  });

  // APP-25: the field can be typed into — one check per keystroke hammered
  // the service (and its 100/min rate limit) with checks for half-typed paths.
  it('debounces the check while the path is being typed and checks only the final value', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const fetchMock = createMockFetch({ status: 'not-allowed' });
      vi.stubGlobal('fetch', fetchMock);
      const checks = (): string[] =>
        fetchMock.mock.calls
          .filter(([u]) => String(u).includes('/allowed-roots/check'))
          .map(
            ([, init]) =>
              (JSON.parse(bodyText((init as RequestInit).body)) as { path: string }).path,
          );

      const { setPath } = renderNotice('E:');
      setPath('E:\\T');
      setPath('E:\\T2');
      setPath(BACKUP);
      await vi.advanceTimersByTimeAsync(300);
      expect(checks()).toEqual([]);

      await vi.advanceTimersByTimeAsync(200);
      await waitFor(() => expect(checks()).toEqual([BACKUP]));
      expect(await screen.findByTestId('folder-access-notice')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

// SEC-6: in service mode the service runs as NT SERVICE\syncvault.exe and
// reaches only folders it was granted. The policy can say `allowed` while
// the service itself cannot read the folder — say so before the job runs.
// `autoGrant`: the user picked this folder in the folder dialog. That pick is
// the consent, so the notice grants it on the spot — through the same
// append-to-the-full-list path as the button — instead of asking for a second
// click the user did not know they still owed.
describe('FolderAccessNotice — a folder picked in the dialog', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function putCount(fetchMock: ReturnType<typeof vi.fn>): number {
    return fetchMock.mock.calls.filter(
      (call) => (call[1] as RequestInit | undefined)?.method === 'PUT',
    ).length;
  }

  it('is granted without a click, appended to the existing roots', async () => {
    const fetchMock = createMockFetch({
      status: 'not-allowed',
      statusAfterGrant: 'allowed',
      roots: [DOCS],
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<FolderAccessNotice path={BACKUP} autoGrant />, { wrapper: Wrapper });

    await waitFor(() => expect(lastPutRoots(fetchMock)).toEqual([DOCS, BACKUP]));
    await waitFor(() =>
      expect(screen.queryByTestId('folder-access-notice')).not.toBeInTheDocument(),
    );
  });

  it('is never granted when it is system-protected', async () => {
    const fetchMock = createMockFetch({ status: 'denied' });
    vi.stubGlobal('fetch', fetchMock);

    render(<FolderAccessNotice path="C:\\Windows" autoGrant />, { wrapper: Wrapper });

    expect(await screen.findByTestId('folder-access-notice')).toBeInTheDocument();
    expect(putCount(fetchMock)).toBe(0);
  });

  it('leaves the list alone when it is already allowed', async () => {
    const fetchMock = createMockFetch({ status: 'allowed' });
    vi.stubGlobal('fetch', fetchMock);

    render(<FolderAccessNotice path={DOCS} autoGrant />, { wrapper: Wrapper });

    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some((call) => String(call[0]).includes('/allowed-roots/check')),
      ).toBe(true),
    );
    expect(putCount(fetchMock)).toBe(0);
  });

  it('tries once: a rejected grant shows the error and the button, and does not retry', async () => {
    const fetchMock = createMockFetch({ status: 'not-allowed', putStatus: 400 });
    vi.stubGlobal('fetch', fetchMock);

    render(<FolderAccessNotice path={BACKUP} autoGrant />, { wrapper: Wrapper });

    expect(await screen.findByTestId('folder-access-error')).toBeInTheDocument();
    expect(screen.getByTestId('folder-access-grant')).toBeInTheDocument();
    // Long enough for a retry loop to show up as a second PUT.
    await act(() => new Promise((r) => setTimeout(r, 900)));
    expect(putCount(fetchMock)).toBe(1);
  });

  it('without autoGrant still waits for the click', async () => {
    const fetchMock = createMockFetch({ status: 'not-allowed' });
    vi.stubGlobal('fetch', fetchMock);

    render(<FolderAccessNotice path={BACKUP} />, { wrapper: Wrapper });

    expect(await screen.findByTestId('folder-access-grant')).toBeInTheDocument();
    expect(putCount(fetchMock)).toBe(0);
  });
});

describe('FolderAccessNotice — what the service itself can reach', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** A check endpoint whose `access` flips to `ok` once access was granted. */
  function accessFetch(): { fetch: ReturnType<typeof vi.fn>; grant: () => void } {
    let granted = false;
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/allowed-roots/check')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              data: { status: 'allowed', access: granted ? 'ok' : 'no-access' },
            }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ data: [] }) });
    });
    return { fetch: fetchMock, grant: () => (granted = true) };
  }

  it('offers to grant the service access, and re-checks after the UAC grant', async () => {
    const backend = accessFetch();
    vi.stubGlobal('fetch', backend.fetch);
    const grant = vi.fn(async () => {
      backend.grant();
      return { ok: true };
    });
    vi.stubGlobal('syncvault', {
      service: { getAuthToken: async () => 't', getLink: async () => 'paired', grant },
    });

    render(<FolderAccessNotice path={DOCS} />, { wrapper: Wrapper });

    const button = await screen.findByTestId('folder-access-service-grant');
    expect(screen.getByRole('alert')).toHaveTextContent(/Dienst/);
    fireEvent.click(button);
    // Review B1: the grant carries the right this field needs (default: write).
    await waitFor(() => expect(grant).toHaveBeenCalledWith([{ path: DOCS, needsWrite: true }]));
    await waitFor(() =>
      expect(screen.queryByTestId('folder-access-notice')).not.toBeInTheDocument(),
    );
  });

  it('asks the service grant for read access only where the field only reads', async () => {
    vi.stubGlobal('fetch', accessFetch().fetch);
    const grant = vi.fn(async () => ({ ok: false, error: 'cancelled' }));
    vi.stubGlobal('syncvault', {
      service: { getAuthToken: async () => 't', getLink: async () => 'paired', grant },
    });

    render(<FolderAccessNotice path={DOCS} needsWrite={false} />, { wrapper: Wrapper });
    fireEvent.click(await screen.findByTestId('folder-access-service-grant'));
    await waitFor(() => expect(grant).toHaveBeenCalledWith([{ path: DOCS, needsWrite: false }]));
  });

  // F4: main was still adopting the service when the notice mounted and
  // answered 'embedded'; the UAC button must appear once the real link is pushed.
  it('offers the service grant once main reports the paired link after mount', async () => {
    vi.stubGlobal('fetch', accessFetch().fetch);
    let onLink: ((l: string) => void) | null = null;
    vi.stubGlobal('syncvault', {
      service: {
        getAuthToken: async () => 't',
        getLink: async () => 'embedded',
        onLinkChanged: (cb: (l: string) => void) => {
          onLink = cb;
          return () => (onLink = null);
        },
      },
    });

    render(<FolderAccessNotice path={DOCS} />, { wrapper: Wrapper });
    expect(await screen.findByTestId('folder-access-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('folder-access-service-grant')).not.toBeInTheDocument();
    act(() => onLink?.('paired'));
    expect(await screen.findByTestId('folder-access-service-grant')).toBeInTheDocument();
  });

  it('without the service, says the folder is not accessible — and offers no UAC button', async () => {
    vi.stubGlobal('fetch', accessFetch().fetch);
    vi.stubGlobal('syncvault', {
      service: { getAuthToken: async () => 't', getLink: async () => 'embedded' },
    });

    render(<FolderAccessNotice path={DOCS} />, { wrapper: Wrapper });

    expect(await screen.findByTestId('folder-access-notice')).toHaveTextContent(/Berechtigung/);
    expect(screen.queryByTestId('folder-access-service-grant')).not.toBeInTheDocument();
  });

  it('says so when the administrator prompt was declined', async () => {
    vi.stubGlobal('fetch', accessFetch().fetch);
    vi.stubGlobal('syncvault', {
      service: {
        getAuthToken: async () => 't',
        getLink: async () => 'paired',
        grant: async () => ({ ok: false, error: 'cancelled' }),
      },
    });

    render(<FolderAccessNotice path={DOCS} />, { wrapper: Wrapper });
    fireEvent.click(await screen.findByTestId('folder-access-service-grant'));
    expect(await screen.findByTestId('folder-access-error')).toHaveTextContent(/abgebrochen/);
  });

  // Review 2026-11-12 #160: the service grant said "Wird freigegeben …" like
  // the allowlist button — a different thing under the same word.
  it('shows its own busy label while the service grant runs', async () => {
    vi.stubGlobal('fetch', accessFetch().fetch);
    let finish: (r: { ok: boolean }) => void = () => undefined;
    vi.stubGlobal('syncvault', {
      service: {
        getAuthToken: async () => 't',
        getLink: async () => 'paired',
        grant: () =>
          new Promise<{ ok: boolean }>((resolve) => {
            finish = resolve;
          }),
      },
    });

    render(<FolderAccessNotice path={DOCS} />, { wrapper: Wrapper });
    const button = await screen.findByTestId('folder-access-service-grant');
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveTextContent('Zugriff wird eingerichtet …'));
    await act(async () => {
      finish({ ok: false });
      await Promise.resolve();
    });
  });

  // Review 2026-11-12 #77: the elevated grant ran and refused this folder.
  it('says a refused grant was refused, not cancelled', async () => {
    vi.stubGlobal('fetch', accessFetch().fetch);
    vi.stubGlobal('syncvault', {
      service: {
        getAuthToken: async () => 't',
        getLink: async () => 'paired',
        grant: async () => ({ ok: false, error: 'refused' }),
      },
    });

    render(<FolderAccessNotice path={DOCS} />, { wrapper: Wrapper });
    fireEvent.click(await screen.findByTestId('folder-access-service-grant'));
    const error = await screen.findByTestId('folder-access-error');
    expect(error).not.toHaveTextContent(/wurde abgebrochen/);
    expect(error).toHaveTextContent(/verweigert/);
    expect(error).toHaveTextContent(/syncvault service grant/);
  });
});

// Review 2026-11-12 #100: the notice posted the check endpoint twice per
// folder (once for the status, once for the access) although one answer
// carries both — and each POST creates and deletes a probe file in the folder.
describe('FolderAccessNotice — one check per folder', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const checkPosts = (fetchMock: ReturnType<typeof vi.fn>): number =>
    fetchMock.mock.calls.filter(
      ([url, init]) =>
        String(url).endsWith('/allowed-roots/check') &&
        (init as RequestInit | undefined)?.method === 'POST',
    ).length;

  it('reads status and access from a single request', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(
            url.includes('/allowed-roots/check')
              ? { data: { status: 'allowed', access: 'no-access' } }
              : { data: [] },
          ),
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('syncvault', {
      service: { getAuthToken: async () => 't', getLink: async () => 'paired', grant: vi.fn() },
    });

    render(<FolderAccessNotice path={DOCS} />, { wrapper: Wrapper });

    expect(await screen.findByTestId('folder-access-service-grant')).toBeInTheDocument();
    expect(checkPosts(fetchMock)).toBe(1);
  });

  it('an auto-granted pick is checked twice in all, before and after the grant', async () => {
    const fetchMock = createMockFetch({ status: 'not-allowed', statusAfterGrant: 'allowed' });
    vi.stubGlobal('fetch', fetchMock);

    render(<FolderAccessNotice path={BACKUP} autoGrant />, { wrapper: Wrapper });

    await waitFor(() => expect(lastPutRoots(fetchMock)).toEqual([DOCS, BACKUP]));
    await waitFor(() =>
      expect(screen.queryByTestId('folder-access-notice')).not.toBeInTheDocument(),
    );
    expect(checkPosts(fetchMock)).toBe(2);
  });
});

// Review 2026-11-12 #52: a share was called "protected by the system", which
// names no way out. The service now says why a folder is denied.
describe('FolderAccessNotice — a network folder', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function deniedFetch(reason?: string, hint?: string): ReturnType<typeof vi.fn> {
    return vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          data: { status: 'denied', ...(reason ? { reason } : {}), ...(hint ? { hint } : {}) },
        }),
    });
  }

  // WP10 10c: a drive letter is no way out for the service (it never sees
  // the user's mapped drives) — the share is registered with credentials.
  it('offers to set up an unregistered share, with no grant button', async () => {
    vi.stubGlobal('fetch', deniedFetch('network-path', 'register-share'));
    render(<FolderAccessNotice path={'\\\\nas\\backup\\praxis'} />, { wrapper: Wrapper });

    const notice = await screen.findByTestId('folder-access-notice');
    expect(notice).toHaveTextContent(/noch nicht eingerichtet/);
    expect(notice).not.toHaveTextContent(/Netzlaufwerk/);
    expect(notice).not.toHaveTextContent(/vom System geschützt/);
    expect(screen.queryByTestId('folder-access-grant')).not.toBeInTheDocument();
    expect(screen.getByTestId('folder-access-register-share')).toHaveTextContent(
      'Freigabe einrichten',
    );
  });

  it('"Freigabe einrichten" opens the form prefilled with the share root, then checks again', async () => {
    let registered = false;
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/allowed-roots/check')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              data: registered
                ? { status: 'allowed', onShare: true }
                : { status: 'denied', reason: 'network-path', hint: 'register-share' },
            }),
        });
      }
      if (url.endsWith('/api/network-shares') && init?.method === 'POST') {
        registered = true;
        return Promise.resolve({
          ok: true,
          status: 201,
          json: () =>
            Promise.resolve({
              data: { id: 's1', uncRoot: '\\\\nas\\backup', username: 'nas\\b', hasPassword: true },
            }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: [], supported: true }),
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<FolderAccessNotice path={'\\\\nas\\backup\\praxis'} />, { wrapper: Wrapper });

    fireEvent.click(await screen.findByTestId('folder-access-register-share'));
    const dialog = await screen.findByRole('dialog');
    const root = within(dialog).getByLabelText('Freigabe');
    expect(root).toHaveValue('\\\\nas\\backup');
    fireEvent.change(within(dialog).getByLabelText('Benutzer'), { target: { value: 'nas\\b' } });
    fireEvent.change(within(dialog).getByLabelText('Passwort'), { target: { value: 'geheim' } });
    fireEvent.click(within(dialog).getByTestId('share-form-save'));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByTestId('folder-access-share-info')).toBeInTheDocument();
    expect(screen.queryByText(/noch nicht eingerichtet/)).not.toBeInTheDocument();
    const post = (fetchMock.mock.calls as [string, RequestInit | undefined][]).find(
      ([u, i]) => u.endsWith('/api/network-shares') && i?.method === 'POST',
    );
    expect(JSON.parse(bodyText(post?.[1]?.body))).toEqual({
      uncRoot: '\\\\nas\\backup',
      username: 'nas\\b',
      password: 'geheim',
    });
  });

  // Review C6: the dialog's frame-delayed focus took the user-name field's
  // focus away — the user typed into nothing.
  it('the share dialog keeps the focus on the user-name field for typing', async () => {
    vi.stubGlobal('fetch', deniedFetch('network-path', 'register-share'));
    const user = userEvent.setup();
    render(<FolderAccessNotice path={'\\\\nas\\backup\\praxis'} />, { wrapper: Wrapper });
    await user.click(await screen.findByTestId('folder-access-register-share'));
    const dialog = await screen.findByRole('dialog');
    await new Promise((r) => requestAnimationFrame(() => r(undefined)));
    await new Promise((r) => requestAnimationFrame(() => r(undefined)));
    const username = within(dialog).getByLabelText('Benutzer');
    expect(username).toHaveFocus();
    await user.keyboard('backup');
    expect(username).toHaveValue('backup');
  });

  it('says where shares work when the service cannot register them (no hint)', async () => {
    vi.stubGlobal('fetch', deniedFetch('network-path'));
    render(<FolderAccessNotice path={'\\\\nas\\backup'} />, { wrapper: Wrapper });
    const notice = await screen.findByTestId('folder-access-notice');
    expect(notice).toHaveTextContent(/nur unter Windows/);
    expect(screen.queryByTestId('folder-access-register-share')).not.toBeInTheDocument();
  });

  it('a folder on a registered share gets a neutral note, never an access warning', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { status: 'allowed', onShare: true } }),
      }),
    );
    render(<FolderAccessNotice path={'\\\\nas\\backup\\praxis'} />, { wrapper: Wrapper });
    const info = await screen.findByTestId('folder-access-share-info');
    expect(info).toHaveAttribute('role', 'status');
    expect(info).toHaveTextContent(/hinterlegten Zugangsdaten/);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the system-folder text for a protected folder', async () => {
    vi.stubGlobal('fetch', deniedFetch('protected'));
    render(<FolderAccessNotice path="C:\\Windows" />, { wrapper: Wrapper });
    expect(await screen.findByTestId('folder-access-notice')).toHaveTextContent(
      /vom System geschützt/,
    );
  });
});

// Review 2026-11-12 #107: a full allowlist was reported only as "could not be
// granted", with a button that failed the same way every time.
describe('FolderAccessNotice — a full allowlist', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function fullListFetch(): ReturnType<typeof vi.fn> {
    return vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/allowed-roots/check')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ data: { status: 'not-allowed' } }),
        });
      }
      if (init?.method === 'PUT') {
        const body = JSON.stringify({
          error: 'Validation failed',
          code: 'too-many-roots',
          max: 32,
        });
        return Promise.resolve({
          ok: false,
          status: 400,
          json: () => Promise.resolve(JSON.parse(body)),
          text: () => Promise.resolve(body),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: [DOCS] }),
      });
    });
  }

  it('says the list is full when the grant button is clicked', async () => {
    vi.stubGlobal('fetch', fullListFetch());
    render(<FolderAccessNotice path={BACKUP} />, { wrapper: Wrapper });
    fireEvent.click(await screen.findByTestId('folder-access-grant'));
    const error = await screen.findByTestId('folder-access-error');
    expect(error).toHaveTextContent(/voll/);
    expect(error).toHaveTextContent(/32/);
  });

  it('says the list is full when a picked folder could not be granted', async () => {
    vi.stubGlobal('fetch', fullListFetch());
    render(<FolderAccessNotice path={BACKUP} autoGrant />, { wrapper: Wrapper });
    expect(await screen.findByTestId('folder-access-error')).toHaveTextContent(/voll/);
  });
});

// Review 2026-11-12 #78: the notice did not know a source from a destination.
// A missing source (typo) or a drive the service cannot see said nothing; a
// read-only source of a one-way job was flagged as "keine Berechtigung".
describe('FolderAccessNotice — source or destination', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function answer(data: Record<string, unknown>): ReturnType<typeof vi.fn> {
    return vi.fn().mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(url.includes('/allowed-roots/check') ? { data } : { data: [] }),
      }),
    );
  }

  function link(state: string, existsForUser?: boolean): void {
    vi.stubGlobal('syncvault', {
      service: { getAuthToken: async () => 't', getLink: async () => state, grant: vi.fn() },
      ...(existsForUser === undefined
        ? {}
        : { fs: { existsForUser: vi.fn().mockResolvedValue(existsForUser) } }),
    });
  }

  it('warns about a source folder that does not exist, without a grant button', async () => {
    vi.stubGlobal('fetch', answer({ status: 'allowed', access: 'missing' }));
    link('embedded');
    render(<FolderAccessNotice path="D:\\Praxsidaten" purpose="source" />, { wrapper: Wrapper });
    expect(await screen.findByRole('alert')).toHaveTextContent(/existiert nicht/);
    expect(screen.queryByTestId('folder-access-grant')).not.toBeInTheDocument();
  });

  it('a typed missing source outside the allowlist is not offered a grant either', async () => {
    vi.stubGlobal('fetch', answer({ status: 'not-allowed', access: 'missing' }));
    link('embedded');
    render(<FolderAccessNotice path="D:\\Praxsidaten" purpose="source" />, { wrapper: Wrapper });
    expect(await screen.findByRole('alert')).toHaveTextContent(/existiert nicht/);
    expect(screen.queryByTestId('folder-access-grant')).not.toBeInTheDocument();
  });

  it('stays quiet for a destination that does not exist yet (created on the first run)', async () => {
    const fetchMock = answer({ status: 'allowed', access: 'missing' });
    vi.stubGlobal('fetch', fetchMock);
    link('embedded');
    render(<FolderAccessNotice path="E:\\Neu" purpose="destination" />, { wrapper: Wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('in service mode explains a drive the service cannot see, without any grant button', async () => {
    vi.stubGlobal('fetch', answer({ status: 'allowed', access: 'missing' }));
    link('paired', true);
    render(<FolderAccessNotice path="M:\\Sicherung" purpose="destination" />, { wrapper: Wrapper });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /Dienst sieht dieses Laufwerk nicht/,
    );
    expect(screen.queryByTestId('folder-access-grant')).not.toBeInTheDocument();
    expect(screen.queryByTestId('folder-access-service-grant')).not.toBeInTheDocument();
  });

  it('does not warn about a readable, read-only source in a one-way mode', async () => {
    const fetchMock = answer({
      status: 'allowed',
      access: 'no-access',
      readable: true,
      writable: false,
    });
    vi.stubGlobal('fetch', fetchMock);
    link('embedded');
    render(<FolderAccessNotice path="R:\\Archiv" purpose="source" needsWrite={false} />, {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(screen.queryByTestId('folder-access-notice')).not.toBeInTheDocument();
  });

  it('still warns when the mode writes to the source', async () => {
    vi.stubGlobal(
      'fetch',
      answer({ status: 'allowed', access: 'no-access', readable: true, writable: false }),
    );
    link('embedded');
    render(<FolderAccessNotice path="R:\\Archiv" purpose="source" needsWrite />, {
      wrapper: Wrapper,
    });
    expect(await screen.findByTestId('folder-access-notice')).toHaveTextContent(/Berechtigung/);
  });

  it('still warns about a read-only destination', async () => {
    vi.stubGlobal(
      'fetch',
      answer({ status: 'allowed', access: 'no-access', readable: true, writable: false }),
    );
    link('embedded');
    render(<FolderAccessNotice path="R:\\Ziel" purpose="destination" />, { wrapper: Wrapper });
    expect(await screen.findByTestId('folder-access-notice')).toHaveTextContent(/Berechtigung/);
  });
});
