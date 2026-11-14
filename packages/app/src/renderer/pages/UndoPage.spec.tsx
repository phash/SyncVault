// ---------------------------------------------------------------------------
// SyncVault — UndoPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { UndoPage } from './UndoPage.js';
import type { UndoItem } from '@syncvault/core';

// ---------------------------------------------------------------------------
// Test wrapper
// ---------------------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <NavigationProvider initialPage="undo">{children}</NavigationProvider>
    </I18nextProvider>
  );
}

// ---------------------------------------------------------------------------
// Sample data
// ---------------------------------------------------------------------------

const sampleUndoItems: UndoItem[] = [
  {
    id: 'undo-1',
    runId: 'run-1',
    originalPath: 'C:\\Users\\test\\docs\\report.pdf',
    backupPath: 'C:\\SyncVault\\backup\\undo-1\\report.pdf',
    action: 'overwrite',
    size: 204800,
    expiresAt: Date.now() + 86400000 * 7,
  },
  {
    id: 'undo-2',
    runId: 'run-1',
    originalPath: 'C:\\Users\\test\\photos\\vacation.jpg',
    backupPath: 'C:\\SyncVault\\backup\\undo-2\\vacation.jpg',
    action: 'delete',
    size: 3145728,
    expiresAt: Date.now() + 86400000 * 14,
  },
  {
    id: 'undo-3',
    runId: 'run-2',
    originalPath: 'C:\\Users\\test\\config.json',
    backupPath: 'C:\\SyncVault\\backup\\undo-3\\config.json',
    action: 'overwrite',
    size: 512,
    expiresAt: Date.now() + 86400000 * 30,
  },
];

// ---------------------------------------------------------------------------
// Mock fetch helper
// ---------------------------------------------------------------------------

/**
 * GET /api/undo as the service answers it: one page (limit/offset from the
 * URL) in the envelope, with the totals over all entries.
 */
function undoResponse(
  items: UndoItem[],
  url: string,
  totals?: { total?: number; totalSize?: number },
) {
  const query = new URL(url, 'http://127.0.0.1').searchParams;
  const limit = Number(query.get('limit') ?? 200);
  const offset = Number(query.get('offset') ?? 0);
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () =>
      Promise.resolve({
        data: items.slice(offset, offset + limit),
        pagination: {
          limit,
          offset,
          total: totals?.total ?? items.length,
          totalSize: totals?.totalSize ?? items.reduce((sum, item) => sum + item.size, 0),
        },
      }),
  });
}

function createMockFetch(items: UndoItem[] = sampleUndoItems) {
  return vi.fn().mockImplementation((url: string) => {
    if (url.includes('/api/undo')) {
      return undoResponse(items, url);
    }
    if (url.includes('/api/settings')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            undoAgeLimitDays: '30',
            undoMaxSizeMb: '1024',
          }),
      });
    }
    // PATCH /api/settings
    return Promise.resolve({
      ok: true,
      status: 204,
    });
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('UndoPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('should render loading state initially', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})));

    render(<UndoPage />, { wrapper: Wrapper });

    expect(screen.getByText(/Lade Wiederherstellungsverlauf/i)).toBeInTheDocument();
  });

  it('should render the page title after loading', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    expect(await screen.findByRole('heading', { name: 'Wiederherstellen' })).toBeInTheDocument();
  });

  it('should render error state when service is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

    render(<UndoPage />, { wrapper: Wrapper });

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByText(/SyncVault startet noch/i)).toBeInTheDocument();
  });

  it('should render empty state when no undo items', async () => {
    vi.stubGlobal('fetch', createMockFetch([]));

    render(<UndoPage />, { wrapper: Wrapper });

    expect(await screen.findByText(/Keine Wiederherstellungseintr/i)).toBeInTheDocument();
  });

  it('should render undo items in a table', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    // Table should exist
    expect(screen.getByRole('table')).toBeInTheDocument();

    // Should show filenames extracted from paths
    expect(screen.getByText('report.pdf')).toBeInTheDocument();
    expect(screen.getByText('vacation.jpg')).toBeInTheDocument();
    expect(screen.getByText('config.json')).toBeInTheDocument();
  });

  it('should render table column headers', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    expect(screen.getByText('Dateiname')).toBeInTheDocument();
    expect(screen.getByText('Originalpfad')).toBeInTheDocument();
    // FUNC-S-53: the column binds item.expiresAt (cleanup date), so the
    // header must read "L\u00e4uft ab am" (Expires), not the misleading
    // "Sicherungszeit" (Backup Time).
    expect(screen.getByText('L\u00e4uft ab am')).toBeInTheDocument();
    expect(screen.queryByText('Sicherungszeit')).not.toBeInTheDocument();
    // Multiple "Gr\u00f6\u00dfe" elements: column header + total size
    expect(screen.getByText('Gr\u00f6\u00dfe')).toBeInTheDocument();
    expect(screen.getByText('Aktion')).toBeInTheDocument();
  });

  it('should show original paths in monospace', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    const originalPath = screen.getByText('C:\\Users\\test\\docs\\report.pdf');
    expect(originalPath.style.fontFamily).toContain('var(--sv-font-mono)');
  });

  it('should render action badges (overwrite/delete)', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    // "Ueberschrieben" and "Geloescht" action labels
    const overwriteBadges = screen.getAllByText('\u00dcberschrieben');
    expect(overwriteBadges.length).toBe(2);

    const deleteBadge = screen.getByText('Gel\u00f6scht');
    expect(deleteBadge).toBeInTheDocument();
  });

  it('should render individual restore buttons per row', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    // There should be "Wiederherstellen" buttons for each row (the page title + restore buttons)
    // The column "Aktionen" header + 3 row restore buttons
    const restoreButtons = screen.getAllByRole('button', { name: /wiederherstellen/i });
    // 3 individual restore buttons (aria-label includes filename)
    expect(restoreButtons.length).toBeGreaterThanOrEqual(3);
  });

  it('should render checkboxes for batch selection', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    // 1 select-all + 3 row checkboxes = 4
    const checkboxes = screen.getAllByRole('checkbox');
    expect(checkboxes.length).toBe(4);
  });

  it('should toggle individual row selection', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    const checkboxes = screen.getAllByRole('checkbox');
    // First row checkbox (index 1 since 0 is select-all)
    const rowCheckbox = checkboxes[1]!;

    expect(rowCheckbox).not.toBeChecked();

    fireEvent.click(rowCheckbox);
    expect(rowCheckbox).toBeChecked();

    fireEvent.click(rowCheckbox);
    expect(rowCheckbox).not.toBeChecked();
  });

  it('should toggle all items with select-all checkbox', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    const checkboxes = screen.getAllByRole('checkbox');
    const selectAll = checkboxes[0]!;

    // Click select-all
    fireEvent.click(selectAll);

    // All row checkboxes should be checked
    for (let i = 1; i < checkboxes.length; i++) {
      expect(checkboxes[i]!).toBeChecked();
    }

    // Click select-all again to deselect all
    fireEvent.click(selectAll);

    for (let i = 1; i < checkboxes.length; i++) {
      expect(checkboxes[i]!).not.toBeChecked();
    }
  });

  it('should show selected count', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    // Initially 0 selected
    expect(screen.getByTestId('undo-selected-count')).toHaveTextContent('0');

    // Select one
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[1]!);

    expect(screen.getByTestId('undo-selected-count')).toHaveTextContent('1');
  });

  it('should disable Restore Selected button when nothing is selected', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    const restoreSelectedBtn = screen.getByText('Ausgew\u00e4hlte wiederherstellen');
    expect(restoreSelectedBtn).toBeDisabled();
  });

  it('should enable Restore Selected button when items are selected', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    // Select one item
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[1]!);

    const restoreSelectedBtn = screen.getByText('Ausgew\u00e4hlte wiederherstellen');
    expect(restoreSelectedBtn).not.toBeDisabled();
  });

  it('should render total size', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    const totalSize = screen.getByTestId('undo-total-size');
    expect(totalSize).toBeInTheDocument();
    // Total of 204800 + 3145728 + 512 = ~3,2 MB
    expect(totalSize.textContent).toContain('3,');
  });

  it('should render auto-cleanup settings section', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    expect(screen.getByText('Automatische Bereinigung')).toBeInTheDocument();
    expect(screen.getByLabelText('Maximalalter (Tage)')).toBeInTheDocument();
    expect(screen.getByLabelText('Maximalgr\u00f6\u00dfe (MB)')).toBeInTheDocument();
  });

  it('should populate cleanup settings from API', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    const ageInput = screen.getByLabelText<HTMLInputElement>('Maximalalter (Tage)');
    const sizeInput = screen.getByLabelText<HTMLInputElement>('Maximalgr\u00f6\u00dfe (MB)');

    expect(ageInput.value).toBe('30');
    expect(sizeInput.value).toBe('1024');
  });

  it('should have aria-busy on loading state', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})));

    render(<UndoPage />, { wrapper: Wrapper });

    const page = screen.getByTestId('page-undo');
    expect(page.getAttribute('aria-busy')).toBe('true');
  });

  it('should have aria-selected on table rows when selected', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    // Click to select first row
    const row = screen.getByTestId('undo-row-undo-1');
    fireEvent.click(row);

    expect(row.getAttribute('aria-selected')).toBe('true');
  });

  it('should render the table with proper role="table"', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    const table = screen.getByRole('table');
    expect(table).toBeInTheDocument();
  });

  it('should have retry button on error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network error')));

    render(<UndoPage />, { wrapper: Wrapper });

    const retryButton = await screen.findByText('Erneut versuchen');
    expect(retryButton).toBeInTheDocument();
  });

  it('should have a save button for cleanup settings', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    const cleanupSection = screen.getByTestId('undo-cleanup');
    const saveButton = cleanupSection.querySelector('button');
    expect(saveButton).toBeInTheDocument();
    expect(saveButton!.textContent).toBe('Speichern');
  });

  it('should toggle row selection when clicking on the row', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    const row = screen.getByTestId('undo-row-undo-2');
    fireEvent.click(row);

    expect(row.getAttribute('aria-selected')).toBe('true');

    // Click again to deselect
    fireEvent.click(row);
    expect(row.getAttribute('aria-selected')).toBe('false');
  });

  it('should render file sizes in human-readable format', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    // 204800 bytes = 200.0 KB
    expect(screen.getByText('200,0 KB')).toBeInTheDocument();
    // 3145728 bytes = 3.0 MB
    expect(screen.getByText('3,0 MB')).toBeInTheDocument();
    // 512 bytes = 512 B
    expect(screen.getByText('512 B')).toBeInTheDocument();
  });

  // -------------------------------------------------------------------------
  // UI-01 — pagination
  // -------------------------------------------------------------------------

  it('paginates the list at 20 rows per page', async () => {
    const many: UndoItem[] = Array.from({ length: 25 }, (_, i) => ({
      id: `u-${i}`,
      runId: 'run-x',
      originalPath: `C:\\data\\file-${i}.bin`,
      backupPath: `C:\\bk\\u-${i}\\file-${i}.bin`,
      action: 'overwrite' as const,
      size: 1024,
      expiresAt: Date.now() + 86400000,
    }));
    vi.stubGlobal('fetch', createMockFetch(many));

    render(<UndoPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    // Page 1 shows 20 rows; row 0..19 present, row 20 not yet.
    expect(screen.getByTestId('undo-row-u-0')).toBeInTheDocument();
    expect(screen.getByTestId('undo-row-u-19')).toBeInTheDocument();
    expect(screen.queryByTestId('undo-row-u-20')).not.toBeInTheDocument();

    // Pagination nav is present.
    const nav = screen.getByRole('navigation', { name: /Seite/ });
    expect(nav).toBeInTheDocument();

    // Advance to page 2 — the 21st..25th rows appear.
    // The next page comes from the service (#14).
    fireEvent.click(screen.getByRole('button', { name: 'Weiter' }));
    expect(await screen.findByTestId('undo-row-u-20')).toBeInTheDocument();
    expect(screen.queryByTestId('undo-row-u-0')).not.toBeInTheDocument();
  });

  // -------------------------------------------------------------------------
  // Review 2026-11-12 #14 — the service pages, newest first, with real totals
  // -------------------------------------------------------------------------

  function manyItems(n: number): UndoItem[] {
    return Array.from({ length: n }, (_, i) => ({
      id: `u-${i}`,
      runId: 'run-x',
      originalPath: `C:\\data\\file-${i}.bin`,
      backupPath: `C:\\bk\\u-${i}\\file-${i}.bin`,
      action: 'overwrite' as const,
      size: 1024,
      expiresAt: Date.now() + 86400000,
    }));
  }

  it('shows the size and number of ALL entries and asks the service for each page', async () => {
    const items = manyItems(450);
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (url.includes('/api/undo')) {
          // The page requests; the owner list (#57) is asked for alongside.
          if (url.includes('/api/undo?')) urls.push(url);
          return undoResponse(items, url, { total: 450, totalSize: 5 * 1024 * 1024 * 1024 });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
      }),
    );

    render(<UndoPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    expect(screen.getByTestId('undo-total-size')).toHaveTextContent('5,0 GB');
    expect(screen.getByTestId('undo-total-size')).toHaveTextContent('450');
    expect(screen.getByText('Seite 1 von 23')).toBeInTheDocument();
    expect(urls.at(-1)).toContain('limit=20');
    expect(urls.at(-1)).toContain('offset=0');

    fireEvent.click(screen.getByRole('button', { name: 'Weiter' }));
    expect(await screen.findByTestId('undo-row-u-20')).toBeInTheDocument();
    expect(urls.at(-1)).toContain('offset=20');
  });

  it('selects only the visible page and clears the selection on a page change', async () => {
    vi.stubGlobal('fetch', createMockFetch(manyItems(45)));

    render(<UndoPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    fireEvent.click(screen.getByRole('checkbox', { name: 'Alle auswählen' }));
    expect(screen.getByTestId('undo-selected-count')).toHaveTextContent('20');

    fireEvent.click(screen.getByRole('button', { name: 'Weiter' }));
    await screen.findByTestId('undo-row-u-20');
    expect(screen.getByTestId('undo-selected-count')).toHaveTextContent('0');
    expect(screen.getByRole('checkbox', { name: 'Alle auswählen' })).not.toBeChecked();
  });
  // -------------------------------------------------------------------------
  // Review 2026-11-12 #13 — the cleanup settings are applied by the service
  // -------------------------------------------------------------------------

  it('shows no size limit while none is set and can save "no limit"', async () => {
    const puts: Array<Record<string, string>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (url.includes('/api/undo')) return undoResponse(sampleUndoItems, url);
        if (url.includes('/api/settings') && init?.method === 'PUT') {
          puts.push(JSON.parse(init.body as string) as Record<string, string>);
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ data: {} }),
          });
        }
        if (url.includes('/api/settings')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ data: { undoAgeLimitDays: '14' } }),
          });
        }
        return Promise.resolve({ ok: true, status: 204 });
      }),
    );

    render(<UndoPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    const size = screen.getByLabelText<HTMLInputElement>('Maximalgröße (MB)');
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>('Maximalalter (Tage)').value).toBe('14'),
    );
    expect(size.value).toBe('');
    expect(size.placeholder).toMatch(/unbegrenzt/i);
    expect(screen.getByTestId('undo-cleanup')).toHaveTextContent(/älteste/i);

    fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({ undoAgeLimitDays: '14', undoMaxSizeMb: '' });
    expect(await screen.findByTestId('undo-status')).toHaveTextContent(/gespeichert/);
  });

  // -------------------------------------------------------------------------
  // Review 2026-11-12 #42 / #77 — a lower limit deletes restore copies at
  // once: confirmed first, and never saved over values that were not loaded
  // -------------------------------------------------------------------------

  function cleanupFetch(opts: {
    settings?: Record<string, string>;
    totalSize?: number;
    settingsFailures?: number;
  }) {
    const puts: Array<Record<string, string>> = [];
    let failures = opts.settingsFailures ?? 0;
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/api/undo')) {
        return undoResponse(sampleUndoItems, url, { totalSize: opts.totalSize });
      }
      if (url.includes('/api/settings') && init?.method === 'PUT') {
        puts.push(JSON.parse(init.body as string) as Record<string, string>);
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ data: {} }),
        });
      }
      if (url.includes('/api/settings')) {
        if (failures > 0) {
          failures -= 1;
          return Promise.reject(new TypeError('Failed to fetch'));
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ data: opts.settings ?? {} }),
        });
      }
      return Promise.resolve({ ok: true, status: 204 });
    });
    return { fetchMock, puts };
  }

  async function renderCleanup(): Promise<void> {
    render(<UndoPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Wiederherstellen' });
    await waitFor(() => expect(screen.getByLabelText('Maximalalter (Tage)')).toBeEnabled());
  }

  const GB = 1024 * 1024 * 1024;

  it('asks before a size limit below the stored copies deletes them, naming both sizes', async () => {
    const { fetchMock, puts } = cleanupFetch({
      settings: { undoAgeLimitDays: '30' },
      totalSize: 2 * GB,
    });
    vi.stubGlobal('fetch', fetchMock);
    await renderCleanup();
    fireEvent.change(screen.getByLabelText('Maximalgröße (MB)'), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(/2[,.]0 GB/);
    expect(dialog).toHaveTextContent(/100[,.]0 MB/);
    expect(puts).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: /löschen/i }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({ undoAgeLimitDays: '30', undoMaxSizeMb: '100' });
  });

  it('keeps the typed values and saves nothing when the question is cancelled', async () => {
    const { fetchMock, puts } = cleanupFetch({
      settings: { undoAgeLimitDays: '30' },
      totalSize: 2 * GB,
    });
    vi.stubGlobal('fetch', fetchMock);
    await renderCleanup();
    fireEvent.change(screen.getByLabelText('Maximalgröße (MB)'), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(puts).toHaveLength(0);
    expect(screen.getByLabelText<HTMLInputElement>('Maximalgröße (MB)').value).toBe('100');
  });

  it('asks before a lower maximum age', async () => {
    const { fetchMock, puts } = cleanupFetch({ settings: { undoAgeLimitDays: '30' } });
    vi.stubGlobal('fetch', fetchMock);
    await renderCleanup();
    fireEvent.change(screen.getByLabelText('Maximalalter (Tage)'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(/endgültig/);
    expect(puts).toHaveLength(0);
  });

  it.each([
    ['a higher age', { undoAgeLimitDays: '30' }, 'Maximalalter (Tage)', '60'],
    [
      'removing the size limit',
      { undoAgeLimitDays: '30', undoMaxSizeMb: '500' },
      'Maximalgröße (MB)',
      '',
    ],
    ['a size limit above what is stored', { undoAgeLimitDays: '30' }, 'Maximalgröße (MB)', '5000'],
  ])('saves %s without a question', async (_label, settings, field, value) => {
    const { fetchMock, puts } = cleanupFetch({ settings, totalSize: 2 * GB });
    vi.stubGlobal('fetch', fetchMock);
    await renderCleanup();
    fireEvent.change(screen.getByLabelText(field), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('does not offer saving defaults when the stored limits could not be read', async () => {
    const { fetchMock, puts } = cleanupFetch({
      settings: { undoAgeLimitDays: '365', undoMaxSizeMb: '2000' },
      settingsFailures: 1,
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<UndoPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    const card = screen.getByTestId('undo-cleanup');
    expect(await within(card).findByRole('alert')).toHaveTextContent(/nicht geladen/);
    const save = within(card).getByRole('button', { name: 'Speichern' });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(puts).toHaveLength(0);

    fireEvent.click(within(card).getByRole('button', { name: 'Erneut versuchen' }));
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>('Maximalalter (Tage)').value).toBe('365'),
    );
    expect(screen.getByLabelText<HTMLInputElement>('Maximalgröße (MB)').value).toBe('2000');
    expect(within(card).getByRole('button', { name: 'Speichern' })).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Maximalgröße (MB)'), { target: { value: '5000' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({ undoAgeLimitDays: '365', undoMaxSizeMb: '5000' });
  });

  // Review 2026-11-12 #122: copies appear only once a run overwrote or
  // deleted a file in the destination — not after every sync.
  it('explains when restore copies appear', async () => {
    vi.stubGlobal('fetch', createMockFetch([]));
    render(<UndoPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Wiederherstellen' });
    const page = screen.getByTestId('page-undo');
    await waitFor(() => expect(page).toHaveTextContent(/überschrieben oder gelöscht/));
    expect(page).not.toHaveTextContent(/nach einer Synchronisation/);
  });

  it('refuses a cleanup value the service could not apply, without sending it', async () => {
    const fetchMock = createMockFetch();
    vi.stubGlobal('fetch', fetchMock);

    render(<UndoPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Wiederherstellen' });
    fireEvent.change(screen.getByLabelText('Maximalalter (Tage)'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));

    expect(await screen.findByTestId('undo-status')).toHaveTextContent(/1 und 365/);
    expect(
      fetchMock.mock.calls.filter(
        ([, init]) => (init as RequestInit | undefined)?.method === 'PUT',
      ),
    ).toHaveLength(0);
  });
  // -------------------------------------------------------------------------
  // Review 2026-11-12 #81 — say why a restore failed; confirm a batch; one
  // request for the whole selection
  // -------------------------------------------------------------------------

  function restoreFetch(handle: (url: string, init?: RequestInit) => unknown) {
    let undoFetches = 0;
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return handle(url, init);
      if (url.includes('/api/undo')) {
        undoFetches += 1;
        return undoResponse(sampleUndoItems, url);
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    });
    return { fetchMock, undoFetches: () => undoFetches };
  }

  const refused = (status: number, body: Record<string, unknown>) =>
    Promise.resolve({ ok: false, status, text: () => Promise.resolve(JSON.stringify(body)) });

  it.each([
    [409, { error: 'x', code: 'target-exists' }, /liegt inzwischen wieder eine Datei/],
    [410, { error: 'x', code: 'backup-gone' }, /Sicherungskopie gibt es nicht mehr/],
    [403, { error: 'x', code: 'PATH_POLICY' }, /Ordner & Zugriff/],
    [429, { error: 'x' }, /Minute/],
  ])('names why a single restore failed (%i)', async (status, body, text) => {
    const { fetchMock, undoFetches } = restoreFetch(() => refused(status, body));
    vi.stubGlobal('fetch', fetchMock);

    render(<UndoPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Wiederherstellen' });
    const before = undoFetches();
    // A deleted file of a job that does not delete it again: no question.
    fireEvent.click(screen.getByRole('button', { name: 'vacation.jpg wiederherstellen' }));

    const status_ = await screen.findByTestId('undo-status');
    expect(status_).toHaveTextContent(text);
    expect(status_).not.toHaveTextContent('Fehler bei der Wiederherstellung');
    // A 410 removed the row on the service side: the list is reloaded.
    await waitFor(() => expect(undoFetches()).toBeGreaterThan(before));
  });

  it('asks before a batch restore, naming how many files get replaced', async () => {
    const posts: string[] = [];
    const { fetchMock } = restoreFetch((url, init) => {
      posts.push(`${url} ${typeof init?.body === 'string' ? init.body : ''}`);
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            data: { results: ['undo-3', 'undo-2', 'undo-1'].map((id) => ({ id, ok: true })) },
          }),
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<UndoPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Wiederherstellen' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Alle auswählen' }));
    fireEvent.click(screen.getByText('Ausgewählte wiederherstellen'));

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(/3 Dateien/);
    expect(dialog).toHaveTextContent(/2 vorhandene Dateien/);
    expect(posts).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole('button', { name: /wiederherstellen/i }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toContain('/api/undo/restore');
    // Newest first (APP-28); the service orders again on its side.
    expect(posts[0]).toContain(JSON.stringify({ ids: ['undo-3', 'undo-2', 'undo-1'] }));
    expect(await screen.findByTestId('undo-status')).toHaveTextContent(/3 Dateien erfolgreich/);
  });

  it('a cancelled batch restore restores nothing', async () => {
    const { fetchMock } = restoreFetch(() => Promise.resolve({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    render(<UndoPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Wiederherstellen' });
    fireEvent.click(screen.getByTestId('undo-row-undo-1'));
    fireEvent.click(screen.getByText('Ausgewählte wiederherstellen'));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.filter(
        ([, init]) => (init as RequestInit | undefined)?.method === 'POST',
      ),
    ).toHaveLength(0);
    expect(screen.getByTestId('undo-selected-count')).toHaveTextContent('1');
  });

  it('names the reasons of a partial batch and keeps the failed entries selected', async () => {
    const { fetchMock, undoFetches } = restoreFetch(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            data: {
              results: [
                { id: 'undo-3', ok: true },
                { id: 'undo-2', ok: false, code: 'target-exists' },
                { id: 'undo-1', ok: true },
              ],
            },
          }),
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<UndoPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Wiederherstellen' });
    const before = undoFetches();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Alle auswählen' }));
    fireEvent.click(screen.getByText('Ausgewählte wiederherstellen'));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /wiederherstellen/i }));

    const status = await screen.findByTestId('undo-status');
    expect(status).toHaveTextContent('2 wiederhergestellt, 1 fehlgeschlagen');
    expect(status).toHaveTextContent(/existiert bereits/);
    expect(status.className).toContain('sv-status-message--error');
    await waitFor(() => expect(undoFetches()).toBeGreaterThan(before));
    expect(screen.getByTestId('undo-selected-count')).toHaveTextContent('1');
  });

  // Review 2026-11-12 #56: a single "Überschrieben" restore replaced the
  // current file at once, while the batch path warned.
  describe('single restore of an overwritten file (#56)', () => {
    const posts = (fetchMock: ReturnType<typeof vi.fn>) =>
      fetchMock.mock.calls.filter(
        ([, init]) => (init as RequestInit | undefined)?.method === 'POST',
      );

    it('asks before the older version replaces the current file', async () => {
      const { fetchMock } = restoreFetch(() => Promise.resolve({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      render(<UndoPage />, { wrapper: Wrapper });
      await screen.findByRole('heading', { name: 'Wiederherstellen' });
      fireEvent.click(screen.getByRole('button', { name: 'report.pdf wiederherstellen' }));

      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent('report.pdf');
      expect(dialog).toHaveTextContent(/keine Wiederherstellung/);
      expect(posts(fetchMock)).toHaveLength(0);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Ersetzen' }));
      await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      expect(String(posts(fetchMock)[0]![0])).toContain('/api/undo/undo-1/restore');
    });

    it('a cancelled single restore restores nothing', async () => {
      const { fetchMock } = restoreFetch(() => Promise.resolve({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      render(<UndoPage />, { wrapper: Wrapper });
      await screen.findByRole('heading', { name: 'Wiederherstellen' });
      fireEvent.click(screen.getByRole('button', { name: 'report.pdf wiederherstellen' }));
      const dialog = await screen.findByRole('alertdialog');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(posts(fetchMock)).toHaveLength(0);
      expect(screen.getByTestId('undo-row-undo-1')).toBeInTheDocument();
    });

    it('restores a deleted file at once', async () => {
      const { fetchMock } = restoreFetch(() => Promise.resolve({ ok: true, status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      render(<UndoPage />, { wrapper: Wrapper });
      await screen.findByRole('heading', { name: 'Wiederherstellen' });
      fireEvent.click(screen.getByRole('button', { name: 'vacation.jpg wiederherstellen' }));
      await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
  });

  // Review 2026-11-12 #55: a restore into the destination of a mirror is
  // taken back by the next run.
  describe('a restore the next run takes back (#55)', () => {
    const mirrored = sampleUndoItems.map((item) =>
      item.id === 'undo-2' ? { ...item, ownerName: 'Spiegel', reversedByNextRun: true } : item,
    );

    function mirrorFetch() {
      return vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ data: {} }),
          });
        }
        if (url.includes('/api/undo')) return undoResponse(mirrored, url);
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
      });
    }

    it('says where the file goes and that the job takes it back, before and after', async () => {
      const fetchMock = mirrorFetch();
      vi.stubGlobal('fetch', fetchMock);
      render(<UndoPage />, { wrapper: Wrapper });
      await screen.findByRole('heading', { name: 'Wiederherstellen' });
      fireEvent.click(screen.getByRole('button', { name: 'vacation.jpg wiederherstellen' }));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent('Spiegel');
      expect(dialog).toHaveTextContent('C:\\Users\\test\\photos\\vacation.jpg');
      fireEvent.click(within(dialog).getByRole('button', { name: /wiederherstellen/i }));
      const status = await screen.findByTestId('undo-status');
      expect(status).toHaveTextContent('C:\\Users\\test\\photos\\vacation.jpg');
      expect(status).toHaveTextContent(/nächste Lauf/);
    });

    it('the batch question counts the entries the next run takes back', async () => {
      vi.stubGlobal('fetch', mirrorFetch());
      render(<UndoPage />, { wrapper: Wrapper });
      await screen.findByRole('heading', { name: 'Wiederherstellen' });
      fireEvent.click(screen.getByRole('checkbox', { name: 'Alle auswählen' }));
      fireEvent.click(screen.getByText('Ausgewählte wiederherstellen'));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent(/1 Datei landet.*nächster Lauf/);
    });
  });

  // Review 2026-11-12 #57: when, which job, and a search.
  describe('change time, job and search (#57)', () => {
    it('shows when each file changed and which job wrote it', async () => {
      const changedAt = new Date(2026, 10, 3, 14, 5).getTime();
      const rows = sampleUndoItems.map((item) => ({
        ...item,
        changedAt,
        ownerName: 'Nachtsicherung',
      }));
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockImplementation((url: string) =>
            url.includes('/api/undo')
              ? undoResponse(rows, url)
              : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) }),
          ),
      );
      render(<UndoPage />, { wrapper: Wrapper });
      await screen.findByRole('heading', { name: 'Wiederherstellen' });
      expect(screen.getByRole('columnheader', { name: 'Geändert am' })).toBeInTheDocument();
      expect(screen.getByRole('columnheader', { name: 'Job' })).toBeInTheDocument();
      expect(screen.getAllByText('Nachtsicherung')).toHaveLength(3);
    });

    it('asks the service for the matching entries, from the first page', async () => {
      const fetchMock = createMockFetch();
      vi.stubGlobal('fetch', fetchMock);
      render(<UndoPage />, { wrapper: Wrapper });
      await screen.findByRole('heading', { name: 'Wiederherstellen' });
      fireEvent.change(screen.getByRole('searchbox', { name: /Suchen/ }), {
        target: { value: 'report' },
      });
      await waitFor(() =>
        expect(
          fetchMock.mock.calls.some(
            ([u]) => String(u).includes('/api/undo?') && String(u).includes('q=report'),
          ),
        ).toBe(true),
      );
      const call = fetchMock.mock.calls.find(([u]) => String(u).includes('q=report'));
      expect(String(call?.[0])).toContain('offset=0');
    });

    // The service refuses a `q` over 200 characters with a 400; a pasted
    // deep path then replaced the page, search field included, with
    // "service unavailable" — and Retry sent the same query again.
    it('never sends a search longer than the service accepts', async () => {
      const fetchMock = createMockFetch();
      vi.stubGlobal('fetch', fetchMock);
      render(<UndoPage />, { wrapper: Wrapper });
      await screen.findByRole('heading', { name: 'Wiederherstellen' });
      const box = screen.getByRole('searchbox', { name: /Suchen/ });
      expect(box).toHaveAttribute('maxLength', '200');
      fireEvent.change(box, { target: { value: `D:\\${'x'.repeat(250)}` } });
      await waitFor(() =>
        expect(fetchMock.mock.calls.some(([u]) => String(u).includes('q=D'))).toBe(true),
      );
      const call = fetchMock.mock.calls.find(([u]) => String(u).includes('q=D'));
      const q = new URL(String(call?.[0]), 'http://127.0.0.1').searchParams.get('q') ?? '';
      expect(q.length).toBeLessThanOrEqual(200);
    });

    // #57 (rest): "which job wrote it" as a filter.
    it('offers the owners with entries and asks for one owner from the first page', async () => {
      const owners = [
        { id: 'job-a', name: 'Nachtsicherung', count: 2 },
        { id: 'wf-b', name: 'Ablauf Fotos', count: 1 },
      ];
      const fetchMock = vi.fn().mockImplementation((url: string) => {
        if (url.includes('/api/undo/owners')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ data: owners }),
          });
        }
        if (url.includes('/api/undo')) {
          const jobId = new URL(url, 'http://127.0.0.1').searchParams.get('jobId');
          return undoResponse(jobId === 'wf-b' ? [] : sampleUndoItems, url);
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
      });
      vi.stubGlobal('fetch', fetchMock);
      render(<UndoPage />, { wrapper: Wrapper });
      await screen.findByRole('heading', { name: 'Wiederherstellen' });
      const select = await screen.findByRole('combobox', { name: 'Job' });
      expect(within(select).getByRole('option', { name: 'Alle Jobs' })).toBeInTheDocument();
      expect(
        within(select).getByRole('option', { name: 'Nachtsicherung (2)' }),
      ).toBeInTheDocument();
      fireEvent.change(select, { target: { value: 'wf-b' } });
      await waitFor(() =>
        expect(fetchMock.mock.calls.some(([u]) => String(u).includes('jobId=wf-b'))).toBe(true),
      );
      const call = fetchMock.mock.calls.find(([u]) => String(u).includes('jobId=wf-b'));
      expect(String(call?.[0])).toContain('offset=0');
      expect(await screen.findByTestId('undo-no-match')).toHaveTextContent(
        'Für diesen Job gibt es keine Einträge.',
      );
      // The filter stays on screen, so the user can go back to every job.
      expect(screen.getByRole('combobox', { name: 'Job' })).toHaveValue('wf-b');
    });

    it('shows no owner filter while the service lists no owners', async () => {
      vi.stubGlobal('fetch', createMockFetch());
      render(<UndoPage />, { wrapper: Wrapper });
      await screen.findByRole('heading', { name: 'Wiederherstellen' });
      expect(screen.queryByRole('combobox', { name: 'Job' })).not.toBeInTheDocument();
    });

    // An earlier, slower search must not overwrite the answer to the
    // newer one.
    it('shows the answer to the newest search, not a slower older one', async () => {
      const slow: Array<() => void> = [];
      const fetchMock = vi.fn().mockImplementation((url: string) => {
        if (!url.includes('/api/undo')) {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
        }
        const q = new URL(url, 'http://127.0.0.1').searchParams.get('q');
        const rows = sampleUndoItems.filter((i) => q === null || i.originalPath.includes(q));
        if (q === 'o') {
          return new Promise((resolve) => slow.push(() => resolve(undoResponse(rows, url))));
        }
        return undoResponse(rows, url);
      });
      vi.stubGlobal('fetch', fetchMock);
      render(<UndoPage />, { wrapper: Wrapper });
      await screen.findByRole('heading', { name: 'Wiederherstellen' });
      const box = screen.getByRole('searchbox', { name: /Suchen/ });
      fireEvent.change(box, { target: { value: 'o' } });
      await waitFor(() => expect(slow).toHaveLength(1));
      fireEvent.change(box, { target: { value: 'config' } });
      await waitFor(() =>
        expect(fetchMock.mock.calls.some(([u]) => String(u).includes('q=config'))).toBe(true),
      );
      await waitFor(() => expect(screen.queryAllByText(/vacation\.jpg/)).toHaveLength(0));
      await act(async () => {
        slow[0]?.();
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(screen.queryAllByText(/vacation\.jpg/)).toHaveLength(0);
      expect(screen.getAllByText(/config\.json/).length).toBeGreaterThan(0);
    });
  });
});
