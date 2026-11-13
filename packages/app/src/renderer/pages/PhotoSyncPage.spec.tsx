// ---------------------------------------------------------------------------
// SyncVault — PhotoSyncPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { PhotoSyncPage } from './PhotoSyncPage.js';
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
      expect(box).toHaveTextContent(/nicht freigegeben/i);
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
});
