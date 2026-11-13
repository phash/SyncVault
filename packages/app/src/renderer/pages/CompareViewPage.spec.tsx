// ---------------------------------------------------------------------------
// SyncVault — CompareViewPage tests
// ---------------------------------------------------------------------------
// Review 2026-11-12 #0 / #65 / #10: the compare view is a READ-ONLY preview.
// No per-file checkboxes (unticking a file never changed the run), every row
// says what happens in the column of the side that changes, and a failure
// names its cause instead of "Dienst nicht erreichbar".
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider, useNavigation } from '../context/NavigationContext.js';
import { CompareViewPage } from './CompareViewPage.js';
import type { ComparePreview } from '@syncvault/core';

function CurrentPage(): React.JSX.Element {
  const { currentPage } = useNavigation();
  return <div data-testid="current-page">{currentPage}</div>;
}

function Wrapper({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <I18nextProvider i18n={i18n}>
      <NavigationProvider initialPage="compare-view" initialParams={{ jobId: 'job-1' }}>
        {children}
        <CurrentPage />
      </NavigationProvider>
    </I18nextProvider>
  );
}

const TOTALS = {
  new: 0,
  overwrite: 0,
  delete: 0,
  copyBack: 0,
  conflict: 0,
  unchanged: 0,
  withheldDeletes: 0,
  scanErrors: 0,
  bytesToCopy: 0,
};

const mirrorPreview: ComparePreview = {
  items: [
    { path: 'alt/waise.txt', kind: 'delete', side: 'destination', size: 5 },
    { path: 'geaendert.txt', kind: 'overwrite', side: 'destination', size: 12 },
    { path: 'neu.txt', kind: 'new', side: 'destination', size: 3 },
  ],
  truncated: false,
  totals: { ...TOTALS, new: 1, overwrite: 1, delete: 1, unchanged: 4, bytesToCopy: 15 },
};

function ok(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({ data: body }),
  } as unknown as Response;
}

function fail(status: number, body: Record<string, unknown>): Response {
  return {
    ok: false,
    status,
    text: () => Promise.resolve(JSON.stringify(body)),
  } as unknown as Response;
}

function stubFetch(...responses: Array<Response | Error>): ReturnType<typeof vi.fn> {
  const fn = vi.fn();
  for (const r of responses) {
    if (r instanceof Error) fn.mockRejectedValueOnce(r);
    else fn.mockResolvedValueOnce(r);
  }
  vi.stubGlobal('fetch', fn);
  return fn;
}

/** The two status cells (Quelle, Ziel) of the row for `path`. */
function cellsOf(path: string): { source: HTMLElement; destination: HTMLElement } {
  const row = screen.getByTestId(`compare-row-${path}`);
  const cells = within(row).getAllByRole('cell');
  return { source: cells[0]!, destination: cells[1]! };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('CompareViewPage — read-only preview (#0)', () => {
  it('asks the compare endpoint of the job', async () => {
    const fetchMock = stubFetch(ok(mirrorPreview));
    render(<CompareViewPage />, { wrapper: Wrapper });
    await screen.findByTestId('compare-row-neu.txt');
    expect(String(fetchMock.mock.calls[0]?.[0])).toMatch(/\/api\/jobs\/job-1\/compare$/);
  });

  it('offers no checkbox and no "excluded" count — unticking never changed the run', async () => {
    stubFetch(ok(mirrorPreview));
    render(<CompareViewPage />, { wrapper: Wrapper });
    await screen.findByTestId('compare-row-neu.txt');

    expect(screen.queryAllByRole('checkbox')).toEqual([]);
    expect(screen.getByTestId('compare-summary').textContent).not.toMatch(/Ausgeschlossen/);
    expect(screen.getByText(/Hier wird nichts verändert/)).toBeInTheDocument();
  });

  it('the start button starts the normal full run and says so', async () => {
    const fetchMock = stubFetch(ok(mirrorPreview), {
      ok: true,
      status: 202,
      json: () => Promise.resolve({ data: { runId: 'r1' } }),
    } as unknown as Response);
    render(<CompareViewPage />, { wrapper: Wrapper });
    await screen.findByTestId('compare-row-neu.txt');

    const start = screen.getByRole('button', { name: 'Jetzt synchronisieren' });
    const hintId = start.getAttribute('aria-describedby');
    expect(hintId).toBeTruthy();
    expect(document.getElementById(hintId!)?.textContent).toMatch(/ganzen Lauf/);

    fireEvent.click(start);

    await waitFor(() => expect(screen.getByTestId('current-page').textContent).toBe('jobs'));
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toMatch(/\/api\/jobs\/job-1\/run$/);
    expect(init.method).toBe('POST');
    // No exclusion list: the run executes the whole plan.
    expect(init.body).toBeUndefined();
  });

  it('a refused start stays on the page and says why', async () => {
    stubFetch(ok(mirrorPreview), fail(409, { code: 'JOB_ALREADY_RUNNING' }));
    render(<CompareViewPage />, { wrapper: Wrapper });
    await screen.findByTestId('compare-row-neu.txt');

    fireEvent.click(screen.getByRole('button', { name: 'Jetzt synchronisieren' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('jobs.alreadyRunning'));
    expect(screen.getByTestId('compare-row-neu.txt')).toBeInTheDocument();
    expect(screen.getByTestId('current-page').textContent).toBe('compare-view');
  });

  it('nothing to do: says so and offers no start', async () => {
    stubFetch(ok({ items: [], truncated: false, totals: { ...TOTALS, unchanged: 3 } }));
    render(<CompareViewPage />, { wrapper: Wrapper });

    expect(await screen.findByText(/Nichts zu tun/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Jetzt synchronisieren' })).toBeDisabled();
  });

  it('shows the loading state with aria-busy', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => undefined)));
    render(<CompareViewPage />, { wrapper: Wrapper });
    expect(screen.getByTestId('page-compare').getAttribute('aria-busy')).toBe('true');
  });

  it('stops the comparison when the page is left', async () => {
    const fetchMock = vi.fn().mockReturnValue(new Promise(() => undefined));
    vi.stubGlobal('fetch', fetchMock);
    const { unmount } = render(<CompareViewPage />, { wrapper: Wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.signal?.aborted).toBe(false);

    unmount();

    expect(init.signal?.aborted).toBe(true);
  });
});

describe('CompareViewPage — labels per side (#65)', () => {
  it('mirror: new, overwrite and delete stand in the destination column', async () => {
    stubFetch(ok(mirrorPreview));
    render(<CompareViewPage />, { wrapper: Wrapper });
    await screen.findByTestId('compare-row-neu.txt');

    expect(cellsOf('neu.txt').destination).toHaveTextContent('Neu – wird angelegt');
    expect(cellsOf('geaendert.txt').destination).toHaveTextContent('Wird überschrieben');
    expect(cellsOf('alt/waise.txt').destination).toHaveTextContent('Wird gelöscht');
    for (const p of ['neu.txt', 'geaendert.txt', 'alt/waise.txt']) {
      expect(cellsOf(p).source).toHaveTextContent('bleibt unverändert');
    }
  });

  it('two-way: a copy back stands in the source column', async () => {
    stubFetch(
      ok({
        items: [
          { path: 'nur-im-ziel.txt', kind: 'new', side: 'source', size: 1 },
          { path: 'neuer-im-ziel.txt', kind: 'overwrite', side: 'source', size: 2 },
        ],
        truncated: false,
        totals: { ...TOTALS, copyBack: 2 },
      }),
    );
    render(<CompareViewPage />, { wrapper: Wrapper });
    await screen.findByTestId('compare-row-nur-im-ziel.txt');

    expect(cellsOf('nur-im-ziel.txt').source).toHaveTextContent('Wird zurückkopiert (neu)');
    expect(cellsOf('nur-im-ziel.txt').destination).toHaveTextContent('bleibt unverändert');
    expect(cellsOf('neuer-im-ziel.txt').source).toHaveTextContent(
      'Wird zurückkopiert (überschreibt)',
    );
    expect(screen.getByTestId('compare-summary')).toHaveTextContent('Zurückkopieren: 2');
  });

  it('a conflict stands in both columns', async () => {
    stubFetch(
      ok({
        items: [{ path: 'c.txt', kind: 'conflict', side: 'both', size: 1 }],
        truncated: false,
        totals: { ...TOTALS, conflict: 1 },
      }),
    );
    render(<CompareViewPage />, { wrapper: Wrapper });
    await screen.findByTestId('compare-row-c.txt');

    expect(cellsOf('c.txt').source).toHaveTextContent('Konflikt – bleibt unverändert');
    expect(cellsOf('c.txt').destination).toHaveTextContent('Konflikt – bleibt unverändert');
  });

  it('says when the list is cut and when deletions are held back', async () => {
    stubFetch(
      ok({
        items: mirrorPreview.items,
        truncated: true,
        totals: { ...TOTALS, new: 5000, overwrite: 1, delete: 1, withheldDeletes: 0 },
      }),
    );
    render(<CompareViewPage />, { wrapper: Wrapper });
    expect(await screen.findByText(/ersten 3 von 5002 Änderungen/)).toBeInTheDocument();
  });

  it('says that an integrity job checks equal-size files by content only during the run', async () => {
    stubFetch(ok({ items: [], truncated: false, totals: TOTALS, contentCheckedAtRun: true }));
    render(<CompareViewPage />, { wrapper: Wrapper });
    const note = await screen.findByText(/erst beim Lauf am Inhalt/);
    expect(note).toHaveAttribute('role', 'note');
  });

  it('says nothing about the content check for other jobs', async () => {
    stubFetch(ok({ items: [], truncated: false, totals: TOTALS }));
    render(<CompareViewPage />, { wrapper: Wrapper });
    await screen.findByText(/Nichts zu tun/);
    expect(screen.queryByText(/erst beim Lauf am Inhalt/)).toBeNull();
  });

  it('says that an empty source holds the deletions back', async () => {
    stubFetch(ok({ items: [], truncated: false, totals: { ...TOTALS, withheldDeletes: 2 } }));
    render(<CompareViewPage />, { wrapper: Wrapper });
    expect(await screen.findByText(/2 Dateien im Ziel nicht gelöscht/)).toBeInTheDocument();
  });
});

describe('CompareViewPage — errors name their cause (#10)', () => {
  it.each([
    [409, 'root-unreachable', 'compareView.error.rootUnreachable'],
    [409, 'RUN_DESTINATION_UNREACHABLE', 'runReason.destinationUnreachable'],
    [403, 'PATH_NOT_ALLOWED', 'compareView.error.pathNotAllowed'],
    [400, 'nested-sync-roots', 'runReason.nestedRoots'],
    [409, 'scan-failed', 'compareView.error.scanFailed'],
    [504, 'compare-timeout', 'compareView.error.timeout'],
    [404, 'job-not-found', 'compareView.error.jobNotFound'],
    [400, 'compare-refused', 'compareView.error.generic'],
  ])('%i %s → %s', async (status, code, key) => {
    stubFetch(fail(status, { code, error: 'x' }));
    render(<CompareViewPage />, { wrapper: Wrapper });

    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t(key));
    expect(screen.queryByText(/nicht erreichbar\. Bitte starten/)).toBeNull();
  });

  it('a network failure still says the service is not reachable, with Retry', async () => {
    stubFetch(new TypeError('Failed to fetch'));
    render(<CompareViewPage />, { wrapper: Wrapper });

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByText(/SyncVault startet noch/i)).toBeInTheDocument();
    expect(screen.getByText('Erneut versuchen')).toBeInTheDocument();
  });
});
