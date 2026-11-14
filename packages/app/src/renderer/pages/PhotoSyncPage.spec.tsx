// ---------------------------------------------------------------------------
// SyncVault — PhotoSyncPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type React from 'react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider, useNavigation } from '../context/NavigationContext.js';
import { PhotoSyncPage } from './PhotoSyncPage.js';
import { photoExecuteTiming } from './photo-execute-chunks.js';
import type { OrganizePlan } from '@syncvault/core';

// The notice's own behaviour is covered in FolderAccessNotice.spec.tsx; here
// only which folder the page hands it and whether it was picked.
vi.mock('../components/FolderAccessNotice.js', () => ({
  FolderAccessNotice: (props: {
    path: string | null | undefined;
    autoGrant?: boolean;
    purpose?: string;
  }) =>
    props.path ? (
      <div
        data-testid={`folder-notice-${props.purpose ?? ''}`}
        data-path={props.path}
        data-auto-grant={String(props.autoGrant ?? false)}
      />
    ) : null,
}));

// ---------------------------------------------------------------------------
// Test wrapper
// ---------------------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <NavigationProvider initialPage="photo-sync">{children}</NavigationProvider>
    </I18nextProvider>
  );
}

// ---------------------------------------------------------------------------
// Sample data
// ---------------------------------------------------------------------------

const samplePlan: OrganizePlan = {
  moves: [
    { from: 'C:\\Photos\\img1.jpg', to: 'C:\\Sorted\\2024\\01\\img1.jpg' },
    { from: 'C:\\Photos\\img2.jpg', to: 'C:\\Sorted\\2024\\02\\img2.jpg' },
  ],
  duplicates: [{ file: 'C:\\Photos\\copy.jpg', existingFile: 'C:\\Photos\\original.jpg' }],
  noExif: ['C:\\Photos\\screenshot.png'],
  failed: [],
};

const emptyPlan: OrganizePlan = {
  moves: [],
  duplicates: [],
  noExif: [],
  failed: [],
};

// ---------------------------------------------------------------------------
// Mock fetch helpers
// ---------------------------------------------------------------------------

function createPlanFetch(plan: OrganizePlan = samplePlan) {
  return vi.fn().mockImplementation(() =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ data: plan }),
    }),
  );
}

function createErrorFetch(message: string) {
  return vi.fn().mockImplementation(() =>
    Promise.resolve({
      ok: false,
      status: 500,
      text: () => Promise.resolve(message),
    }),
  );
}

/** Source and destination are both required to scan (review 2026-11-12 #73). */
function fillForm(source: string, dest = 'D:\\Sorted'): void {
  fireEvent.change(screen.getByTestId('photo-source-input'), { target: { value: source } });
  fireEvent.change(screen.getByTestId('photo-dest-input'), { target: { value: dest } });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PhotoSyncPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // ── Initial render ────────────────────────────────────────────────────────

  it('should render the page title', () => {
    render(<PhotoSyncPage />, { wrapper: Wrapper });
    expect(screen.getByRole('heading', { name: /Foto-Sync/i })).toBeInTheDocument();
  });

  it('should render source dir and pattern inputs', () => {
    render(<PhotoSyncPage />, { wrapper: Wrapper });
    expect(screen.getByTestId('photo-source-input')).toBeInTheDocument();
    expect(screen.getByTestId('photo-pattern-input')).toBeInTheDocument();
  });

  it('should pre-fill the pattern with a default value', () => {
    render(<PhotoSyncPage />, { wrapper: Wrapper });
    const patternInput = screen.getByTestId<HTMLInputElement>('photo-pattern-input');
    expect(patternInput.value).toBe('{year}/{month}/{filename}');
  });

  it('should disable the scan button when source dir is empty', () => {
    render(<PhotoSyncPage />, { wrapper: Wrapper });
    const btn = screen.getByTestId('scan-button');
    expect(btn).toBeDisabled();
  });

  it('should render dest dir input and browse buttons', () => {
    render(<PhotoSyncPage />, { wrapper: Wrapper });
    expect(screen.getByTestId('photo-dest-input')).toBeInTheDocument();
    expect(screen.getByTestId('photo-source-browse')).toBeInTheDocument();
    expect(screen.getByTestId('photo-dest-browse')).toBeInTheDocument();
  });

  // Review 2026-11-12 #73: without a destination the plan held relative
  // targets, and "Organisieren" then failed with a false "not granted".
  it('keeps the scan button disabled until a destination is given', () => {
    render(<PhotoSyncPage />, { wrapper: Wrapper });
    fireEvent.change(screen.getByTestId('photo-source-input'), {
      target: { value: 'C:\\Photos' },
    });
    expect(screen.getByTestId('scan-button')).toBeDisabled();
    fireEvent.change(screen.getByTestId('photo-dest-input'), { target: { value: '   ' } });
    expect(screen.getByTestId('scan-button')).toBeDisabled();
    fireEvent.change(screen.getByTestId('photo-dest-input'), {
      target: { value: 'D:\\Sorted' },
    });
    expect(screen.getByTestId('scan-button')).not.toBeDisabled();
  });

  it('says plainly that a relative path is refused (PATH_RELATIVE)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: () => Promise.resolve('{"error":"Relative path","code":"PATH_RELATIVE"}'),
      }),
    );
    render(<PhotoSyncPage />, { wrapper: Wrapper });
    fillForm('Fotos', 'Sortiert');
    fireEvent.click(screen.getByTestId('scan-button'));
    const box = await screen.findByTestId('error-message');
    expect(box).toHaveTextContent(/vollständigem Pfad/i);
    expect(box.textContent).not.toContain('Relative path');
  });

  it('should set sourceDir from directory dialog on browse click', async () => {
    const openDirectory = vi.fn().mockResolvedValue('C:\\NewSource');
    vi.stubGlobal('syncvault', { dialog: { openDirectory } });

    render(<PhotoSyncPage />, { wrapper: Wrapper });
    fireEvent.click(screen.getByTestId('photo-source-browse'));

    await waitFor(() => {
      const input = screen.getByTestId<HTMLInputElement>('photo-source-input');
      expect(input.value).toBe('C:\\NewSource');
    });
  });

  it('should set destDir from directory dialog on dest browse click', async () => {
    const openDirectory = vi.fn().mockResolvedValue('D:\\Sorted');
    vi.stubGlobal('syncvault', { dialog: { openDirectory } });

    render(<PhotoSyncPage />, { wrapper: Wrapper });
    fireEvent.click(screen.getByTestId('photo-dest-browse'));

    await waitFor(() => {
      const input = screen.getByTestId<HTMLInputElement>('photo-dest-input');
      expect(input.value).toBe('D:\\Sorted');
    });
  });

  it('should pass destDir to API when provided', async () => {
    const mockFetch = createPlanFetch();
    vi.stubGlobal('fetch', mockFetch);

    render(<PhotoSyncPage />, { wrapper: Wrapper });
    fireEvent.change(screen.getByTestId('photo-source-input'), {
      target: { value: 'C:\\Photos' },
    });
    fireEvent.change(screen.getByTestId('photo-dest-input'), {
      target: { value: 'D:\\Sorted' },
    });
    fireEvent.click(screen.getByTestId('scan-button'));

    await waitFor(() => {
      const body = JSON.parse((mockFetch.mock.calls[0] as [string, { body: string }])[1].body) as {
        sourceDir: string;
        pattern: string;
        destDir?: string;
      };
      expect(body.destDir).toBe('D:\\Sorted');
    });
  });

  // ── Scanning ─────────────────────────────────────────────────────────────

  it('should call the API with sourceDir and pattern on scan', async () => {
    const mockFetch = createPlanFetch();
    vi.stubGlobal('fetch', mockFetch);

    render(<PhotoSyncPage />, { wrapper: Wrapper });
    fillForm('C:\\Photos');
    fireEvent.click(screen.getByTestId('scan-button'));

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        'http://127.0.0.1:7432/api/photo-sync/plan',
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });

  it('should display results after a successful scan', async () => {
    vi.stubGlobal('fetch', createPlanFetch());

    render(<PhotoSyncPage />, { wrapper: Wrapper });
    fillForm('C:\\Photos');
    fireEvent.click(screen.getByTestId('scan-button'));

    await waitFor(() => {
      expect(screen.getByTestId('tab-panel-moves')).toBeInTheDocument();
    });

    // Both move entries should be visible
    expect(screen.getByText('C:\\Photos\\img1.jpg')).toBeInTheDocument();
    expect(screen.getByText('C:\\Photos\\img2.jpg')).toBeInTheDocument();
  });

  it('should show an error message when the API fails', async () => {
    vi.stubGlobal('fetch', createErrorFetch('Permission denied'));

    render(<PhotoSyncPage />, { wrapper: Wrapper });
    fillForm('C:\\Photos');
    fireEvent.click(screen.getByTestId('scan-button'));

    await waitFor(() => {
      expect(screen.getByTestId('error-message')).toBeInTheDocument();
    });
  });

  // ── Tabs ──────────────────────────────────────────────────────────────────

  it('should switch to duplicates tab and show duplicates', async () => {
    vi.stubGlobal('fetch', createPlanFetch());

    render(<PhotoSyncPage />, { wrapper: Wrapper });
    fillForm('C:\\Photos');
    fireEvent.click(screen.getByTestId('scan-button'));

    await waitFor(() => {
      expect(screen.getByTestId('tab-duplicates')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('tab-duplicates'));
    expect(screen.getByTestId('tab-panel-duplicates')).toBeInTheDocument();
    expect(screen.getByText('C:\\Photos\\copy.jpg')).toBeInTheDocument();
  });

  it('should switch to noExif tab and show files without EXIF', async () => {
    vi.stubGlobal('fetch', createPlanFetch());

    render(<PhotoSyncPage />, { wrapper: Wrapper });
    fillForm('C:\\Photos');
    fireEvent.click(screen.getByTestId('scan-button'));

    await waitFor(() => {
      expect(screen.getByTestId('tab-noExif')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('tab-noExif'));
    expect(screen.getByTestId('tab-panel-noExif')).toBeInTheDocument();
    expect(screen.getByText('C:\\Photos\\screenshot.png')).toBeInTheDocument();
  });

  // CORE-23: unreadable photos used to fail the whole scan; now they are
  // listed in the plan and must be SHOWN — silently dropping them would let
  // the user believe every photo was organised.
  it('shows photos that could not be read, with the reason', async () => {
    vi.stubGlobal(
      'fetch',
      createPlanFetch({
        ...samplePlan,
        failed: [{ file: 'C:\\Photos\\locked.jpg', error: 'EBUSY' }],
      }),
    );

    render(<PhotoSyncPage />, { wrapper: Wrapper });
    fillForm('C:\\Photos');
    fireEvent.click(screen.getByTestId('scan-button'));

    expect(await screen.findByTestId('photo-failed-notice')).toHaveTextContent('1');
    fireEvent.click(screen.getByTestId('tab-failed'));
    const panel = screen.getByTestId('tab-panel-failed');
    expect(panel).toHaveTextContent('C:\\Photos\\locked.jpg');
    expect(panel).toHaveTextContent('EBUSY');
  });

  it('hides the failed tab when every photo could be read', async () => {
    vi.stubGlobal('fetch', createPlanFetch());
    render(<PhotoSyncPage />, { wrapper: Wrapper });
    fillForm('C:\\Photos');
    fireEvent.click(screen.getByTestId('scan-button'));
    await screen.findByTestId('tab-noExif');
    expect(screen.queryByTestId('tab-failed')).toBeNull();
    expect(screen.queryByTestId('photo-failed-notice')).toBeNull();
  });

  it('should show empty messages when plan has no entries', async () => {
    vi.stubGlobal('fetch', createPlanFetch(emptyPlan));

    render(<PhotoSyncPage />, { wrapper: Wrapper });
    fillForm('C:\\Empty');
    fireEvent.click(screen.getByTestId('scan-button'));

    await waitFor(() => {
      expect(screen.getByTestId('tab-panel-moves')).toBeInTheDocument();
    });

    expect(screen.getByText(/Keine Dateien zum Organisieren/i)).toBeInTheDocument();
  });

  // ── Keyboard shortcut ─────────────────────────────────────────────────────

  it('should trigger scan on Enter in source dir input', async () => {
    const mockFetch = createPlanFetch();
    vi.stubGlobal('fetch', mockFetch);

    render(<PhotoSyncPage />, { wrapper: Wrapper });
    fillForm('C:\\Photos');
    fireEvent.keyDown(screen.getByTestId('photo-source-input'), { key: 'Enter' });

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  // Review 2026-11-12 #3: "Organisieren" sent the whole plan in one request.
  // A few thousand photos passed the service's 1 MiB body limit (413, shown
  // as the English "Request body is too large") and nothing was copied.
  describe('a large plan is applied in parts (#3)', () => {
    function bigPlan(n: number): OrganizePlan {
      return {
        moves: Array.from({ length: n }, (_, i) => ({
          from: `C:\\Photos\\IMG_${i}.jpg`,
          to: `D:\\Sorted\\2024\\IMG_${i}.jpg`,
        })),
        duplicates: [],
        noExif: [],
        failed: [],
      };
    }

    type ExecuteReply =
      | { status: number; body: string }
      | Promise<{ status: number; body: string }>;

    /** /plan answers `plan`; each /execute call answers `onExecute(moves, callIndex)`. */
    function serviceFetch(
      plan: OrganizePlan,
      onExecute: (moves: unknown[], call: number) => ExecuteReply,
    ): ReturnType<typeof vi.fn> {
      let calls = 0;
      return vi.fn().mockImplementation(async (url: string, init: { body: string }) => {
        if (url.endsWith('/api/photo-sync/plan')) {
          return { ok: true, status: 200, json: () => Promise.resolve({ data: plan }) };
        }
        const { moves } = JSON.parse(init.body) as { moves: unknown[] };
        const reply = await onExecute(moves, calls++);
        return {
          ok: reply.status < 400,
          status: reply.status,
          json: () => Promise.resolve(JSON.parse(reply.body) as unknown),
          text: () => Promise.resolve(reply.body),
        };
      });
    }

    function okReply(moves: unknown[]): { status: number; body: string } {
      const n = moves.length;
      return {
        status: 200,
        body: JSON.stringify({
          data: { total: n, copied: n - 1, skipped: 1, failed: 0, results: [] },
        }),
      };
    }

    function executeBodies(mockFetch: ReturnType<typeof vi.fn>): unknown[][] {
      return mockFetch.mock.calls
        .filter((c) => String(c[0]).endsWith('/api/photo-sync/execute'))
        .map((c) => (JSON.parse((c[1] as { body: string }).body) as { moves: unknown[] }).moves);
    }

    async function scanAndExecute(): Promise<void> {
      render(<PhotoSyncPage />, { wrapper: Wrapper });
      fillForm('C:\\Photos');
      fireEvent.click(screen.getByTestId('scan-button'));
      fireEvent.click(await screen.findByTestId('execute-button'));
    }

    it('sends at most 1000 moves per request, in order, and adds up the results', async () => {
      const plan = bigPlan(2500);
      const mockFetch = serviceFetch(plan, (moves) => okReply(moves));
      vi.stubGlobal('fetch', mockFetch);

      await scanAndExecute();

      const result = await screen.findByTestId('execute-result');
      const bodies = executeBodies(mockFetch);
      expect(bodies.map((b) => b.length)).toEqual([1000, 1000, 500]);
      expect(bodies.flat()).toEqual(plan.moves);
      expect(result).toHaveTextContent('2497 kopiert, 3 übersprungen, 0 fehlgeschlagen von 2500');
    });

    it('keeps each request small even when paths are long', async () => {
      const long = 'x'.repeat(900);
      const plan: OrganizePlan = {
        ...bigPlan(0),
        moves: Array.from({ length: 1200 }, (_, i) => ({
          from: `C:\\${long}\\${i}.jpg`,
          to: `D:\\${long}\\${i}.jpg`,
        })),
      };
      const mockFetch = serviceFetch(plan, (moves) => okReply(moves));
      vi.stubGlobal('fetch', mockFetch);

      await scanAndExecute();
      await screen.findByTestId('execute-result');

      const sizes = mockFetch.mock.calls
        .filter((c) => String(c[0]).endsWith('/api/photo-sync/execute'))
        .map((c) => (c[1] as { body: string }).body.length);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(512 * 1024);
      expect(executeBodies(mockFetch).flat()).toHaveLength(1200);
    });

    it('keeps the counts of the parts already done when a later part fails', async () => {
      const mockFetch = serviceFetch(bigPlan(2500), (moves, call) =>
        call === 1
          ? { status: 500, body: '{"error":"Internal server error","code":"EIO"}' }
          : okReply(moves),
      );
      vi.stubGlobal('fetch', mockFetch);

      await scanAndExecute();

      const box = await screen.findByTestId('error-message');
      expect(box).toHaveTextContent(/1000 von 2500/);
      expect(screen.getByTestId('execute-result')).toHaveTextContent(
        '999 kopiert, 1 übersprungen, 0 fehlgeschlagen von 1000',
      );
      expect(executeBodies(mockFetch)).toHaveLength(2);
    });

    it("says a too-large request in the user's language (413)", async () => {
      const mockFetch = serviceFetch(bigPlan(3), () => ({
        status: 413,
        body: '{"error":"Request body is too large","code":"FST_ERR_CTP_BODY_TOO_LARGE"}',
      }));
      vi.stubGlobal('fetch', mockFetch);

      await scanAndExecute();

      const box = await screen.findByTestId('error-message');
      expect(box).toHaveTextContent(/zu groß/i);
      expect(box.textContent).not.toContain('Request body is too large');
    });

    it('stops before the next part when the user cancels', async () => {
      let release: (() => void) | undefined;
      const mockFetch = serviceFetch(bigPlan(2500), (moves, call) =>
        call === 0
          ? new Promise((resolve) => {
              release = () => resolve(okReply(moves));
            })
          : okReply(moves),
      );
      vi.stubGlobal('fetch', mockFetch);

      await scanAndExecute();
      expect(await screen.findByTestId('execute-progress')).toHaveTextContent(/0 von 2500/);
      fireEvent.click(screen.getByTestId('execute-cancel'));
      await waitFor(() => expect(release).toBeDefined());
      release!();

      expect(await screen.findByTestId('execute-cancelled')).toHaveTextContent(/1000 von 2500/);
      expect(executeBodies(mockFetch)).toHaveLength(1);
      expect(screen.getByTestId('execute-result')).toHaveTextContent('von 1000');
    });

    // A run that copies parts in parallel with a new scan wrote the old
    // plan's results under the new one; leaving the page kept it sending.
    it('offers no new scan while the plan is being applied', async () => {
      let release: (() => void) | undefined;
      const mockFetch = serviceFetch(
        bigPlan(2500),
        (moves) =>
          new Promise((resolve) => {
            release = () => resolve(okReply(moves));
          }),
      );
      vi.stubGlobal('fetch', mockFetch);

      await scanAndExecute();
      await screen.findByTestId('execute-progress');
      expect(screen.getByTestId('scan-button')).toBeDisabled();
      await waitFor(() => expect(release).toBeDefined());
    });

    it('stops sending parts once the page is left', async () => {
      let release: (() => void) | undefined;
      const mockFetch = serviceFetch(bigPlan(2500), (moves, call) =>
        call === 0
          ? new Promise((resolve) => {
              release = () => resolve(okReply(moves));
            })
          : okReply(moves),
      );
      vi.stubGlobal('fetch', mockFetch);

      await scanAndExecute();
      await waitFor(() => expect(release).toBeDefined());
      cleanup();
      release!();
      await new Promise((r) => setTimeout(r, 20));
      expect(executeBodies(mockFetch)).toHaveLength(1);
    });

    // 60 parts a minute is the route's limit; parts the service only skips
    // finish in well under a second each.
    it('waits and resends a part the service refused with 429', async () => {
      const saved = photoExecuteTiming.rateLimitWaitMs;
      photoExecuteTiming.rateLimitWaitMs = 0;
      try {
        const mockFetch = serviceFetch(bigPlan(2500), (moves, call) =>
          call === 1
            ? { status: 429, body: '{"error":"Rate limit exceeded, retry in 1 minute"}' }
            : okReply(moves),
        );
        vi.stubGlobal('fetch', mockFetch);

        await scanAndExecute();

        const result = await screen.findByTestId('execute-result');
        await waitFor(() => expect(result).toHaveTextContent('von 2500'));
        expect(screen.queryByTestId('error-message')).toBeNull();
        expect(executeBodies(mockFetch).map((b) => b.length)).toEqual([1000, 1000, 1000, 500]);
      } finally {
        photoExecuteTiming.rateLimitWaitMs = saved;
      }
    });
  });

  // Review 2026-11-12 #76: a folder outside the allowlist showed the raw
  // response body, and nothing offered to grant it.
  describe('folders outside the allowlist (#76)', () => {
    function refusedFetch(): ReturnType<typeof vi.fn> {
      return vi.fn().mockImplementation(() =>
        Promise.resolve({
          ok: false,
          status: 403,
          text: () => Promise.resolve('{"error":"Path not allowed","code":"PATH_POLICY"}'),
        }),
      );
    }

    it('explains a refused folder instead of printing the response body', async () => {
      vi.stubGlobal('fetch', refusedFetch());
      render(<PhotoSyncPage />, { wrapper: Wrapper });
      fillForm('E:\\Fotos');
      fireEvent.click(screen.getByTestId('scan-button'));
      const box = await screen.findByTestId('error-message');
      expect(box).toHaveTextContent(/nicht erlaubt/i);
      expect(box.textContent).not.toContain('PATH_POLICY');
      expect(box.textContent).not.toContain('{');
    });

    it('shows the folder notice under source and destination, granting a picked one', async () => {
      vi.stubGlobal('syncvault', { dialog: { openDirectory: async () => 'E:\\Fotos' } });
      render(<PhotoSyncPage />, { wrapper: Wrapper });
      fireEvent.change(screen.getByTestId('photo-dest-input'), {
        target: { value: 'F:\\Sortiert' },
      });
      expect(screen.getByTestId('folder-notice-destination')).toHaveAttribute(
        'data-auto-grant',
        'false',
      );
      fireEvent.click(screen.getByTestId('photo-source-browse'));
      await waitFor(() =>
        expect(screen.getByTestId('folder-notice-source')).toHaveAttribute(
          'data-auto-grant',
          'true',
        ),
      );
    });
  });

  // ── Review 2026-11-12 #52 / #53 / #148 ───────────────────────────────────

  describe('the plan belongs to the inputs it was made from', () => {
    /** /plan answers `plan`; /execute answers every move as copied. */
    function planAndExecuteFetch(plan: OrganizePlan = samplePlan): ReturnType<typeof vi.fn> {
      return vi.fn().mockImplementation(async (url: string, init?: { body: string }) => {
        if (url.endsWith('/api/photo-sync/plan')) {
          return { ok: true, status: 200, json: () => Promise.resolve({ data: plan }) };
        }
        const n = (JSON.parse(init?.body ?? '{}') as { moves: unknown[] }).moves.length;
        return {
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({ data: { total: n, copied: n, skipped: 0, failed: 0, results: [] } }),
        };
      });
    }

    const executeCalls = (f: ReturnType<typeof vi.fn>): unknown[] =>
      f.mock.calls.filter((c) => String(c[0]).endsWith('/api/photo-sync/execute'));

    async function scan(): Promise<void> {
      render(<PhotoSyncPage />, { wrapper: Wrapper });
      fillForm('C:\\Photos', 'D:\\Sorted');
      fireEvent.click(screen.getByTestId('scan-button'));
      await screen.findByTestId('execute-button');
    }

    it.each([
      ['the destination', 'photo-dest-input', 'E:\\Sorted'],
      ['the source', 'photo-source-input', 'C:\\Other'],
      ['the pattern', 'photo-pattern-input', '{year}/{filename}'],
    ])('a changed %s blocks applying the old plan until a new scan', async (_l, id, value) => {
      const f = planAndExecuteFetch();
      vi.stubGlobal('fetch', f);
      await scan();
      fireEvent.change(screen.getByTestId(id), { target: { value } });
      const button = screen.getByTestId('execute-button');
      expect(button).toBeDisabled();
      expect(screen.getByTestId('plan-stale')).toHaveTextContent(/neu scannen/i);
      fireEvent.click(button);
      await new Promise((r) => setTimeout(r, 10));
      expect(executeCalls(f)).toHaveLength(0);
    });

    it('a destination picked with "Durchsuchen" also blocks the old plan', async () => {
      vi.stubGlobal('syncvault', { dialog: { openDirectory: async () => 'E:\\Sorted' } });
      vi.stubGlobal('fetch', planAndExecuteFetch());
      await scan();
      fireEvent.click(screen.getByTestId('photo-dest-browse'));
      await waitFor(() => expect(screen.getByTestId('execute-button')).toBeDisabled());
    });

    it('setting the input back, or scanning again, allows applying', async () => {
      const f = planAndExecuteFetch();
      vi.stubGlobal('fetch', f);
      await scan();
      fireEvent.change(screen.getByTestId('photo-dest-input'), { target: { value: 'E:\\Sorted' } });
      fireEvent.change(screen.getByTestId('photo-dest-input'), { target: { value: 'D:\\Sorted' } });
      expect(screen.getByTestId('execute-button')).toBeEnabled();
      expect(screen.queryByTestId('plan-stale')).not.toBeInTheDocument();

      fireEvent.change(screen.getByTestId('photo-dest-input'), { target: { value: 'E:\\Sorted' } });
      fireEvent.click(screen.getByTestId('scan-button'));
      await waitFor(() => expect(screen.getByTestId('execute-button')).toBeEnabled());
      const planBody = JSON.parse(
        (f.mock.calls.filter((c) => String(c[0]).endsWith('/plan')).at(-1)?.[1] as { body: string })
          .body,
      ) as { destDir: string };
      expect(planBody.destDir).toBe('E:\\Sorted');
      fireEvent.click(screen.getByTestId('execute-button'));
      await screen.findByTestId('execute-result');
      expect(executeCalls(f)).toHaveLength(1);
    });

    // #148: overwriting could only destroy a file that appeared after the
    // scan; the option is gone and the request never asks for it.
    it('offers no overwrite option and never sends one', async () => {
      const f = planAndExecuteFetch();
      vi.stubGlobal('fetch', f);
      await scan();
      expect(screen.queryByRole('checkbox', { name: /überschreiben/i })).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('execute-button'));
      await screen.findByTestId('execute-result');
      const body = JSON.parse((executeCalls(f)[0] as [string, { body: string }])[1].body) as Record<
        string,
        unknown
      >;
      expect(body['overwrite']).toBeUndefined();
    });
  });

  describe('leaving the page asks first (#53)', () => {
    function NavProbe(): React.JSX.Element {
      const { navigate, currentPage } = useNavigation();
      return (
        <>
          <div data-testid="current-page">{currentPage}</div>
          <button type="button" onClick={() => navigate('dashboard')}>
            probe-leave
          </button>
        </>
      );
    }

    function renderWithProbe(): void {
      render(
        <I18nextProvider i18n={i18n}>
          <NavigationProvider initialPage="photo-sync">
            <NavProbe />
            <PhotoSyncPage />
          </NavigationProvider>
        </I18nextProvider>,
      );
    }

    it('asks while the plan is applied, and says what leaving does', async () => {
      let release: (() => void) | undefined;
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (url: string) => {
          if (url.endsWith('/api/photo-sync/plan')) {
            return { ok: true, status: 200, json: () => Promise.resolve({ data: samplePlan }) };
          }
          return new Promise((resolve) => {
            release = () =>
              resolve({
                ok: true,
                status: 200,
                json: () =>
                  Promise.resolve({
                    data: { total: 2, copied: 2, skipped: 0, failed: 0, results: [] },
                  }),
              });
          });
        }),
      );
      renderWithProbe();
      fillForm('C:\\Photos');
      fireEvent.click(screen.getByTestId('scan-button'));
      fireEvent.click(await screen.findByTestId('execute-button'));
      await waitFor(() => expect(release).toBeDefined());

      fireEvent.click(screen.getByRole('button', { name: 'probe-leave' }));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent(/bereits kopierte Fotos bleiben/i);
      fireEvent.click(within(dialog).getByRole('button', { name: /abbrechen/i }));
      expect(screen.getByTestId('current-page')).toHaveTextContent('photo-sync');
      expect(screen.getByTestId('execute-progress')).toBeInTheDocument();

      release!();
      await screen.findByTestId('execute-result');
      fireEvent.click(screen.getByRole('button', { name: 'probe-leave' }));
      await waitFor(() =>
        expect(screen.getByTestId('current-page')).toHaveTextContent('dashboard'),
      );
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });

    it('asks before a scanned plan that was not applied is thrown away', async () => {
      vi.stubGlobal('fetch', createPlanFetch());
      renderWithProbe();
      fillForm('C:\\Photos');
      fireEvent.click(screen.getByTestId('scan-button'));
      await screen.findByTestId('execute-button');
      fireEvent.click(screen.getByRole('button', { name: 'probe-leave' }));
      expect(await screen.findByRole('alertdialog')).toHaveTextContent(/Scan/);
    });

    it('leaves an empty form without a question', async () => {
      renderWithProbe();
      fireEvent.click(screen.getByRole('button', { name: 'probe-leave' }));
      await waitFor(() =>
        expect(screen.getByTestId('current-page')).toHaveTextContent('dashboard'),
      );
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });
  });
});
