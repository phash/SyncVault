// ---------------------------------------------------------------------------
// SyncVault — UndoPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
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
      <NavigationProvider initialPage="undo">
        {children}
      </NavigationProvider>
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

function createMockFetch(items: UndoItem[] = sampleUndoItems) {
  return vi.fn().mockImplementation((url: string) => {
    if (url.includes('/api/undo')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(items),
      });
    }
    if (url.includes('/api/settings')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            undoAgeLimitDays: '30',
            undoSizeLimitMb: '1024',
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
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    );

    render(<UndoPage />, { wrapper: Wrapper });

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByText(/Service nicht erreichbar/i)).toBeInTheDocument();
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
    expect(screen.getByText('Sicherungszeit')).toBeInTheDocument();
    // Multiple "Gr\u00f6\u00dfe" elements: column header + total size
    expect(screen.getByText('Gr\u00f6\u00dfe')).toBeInTheDocument();
    expect(screen.getByText('Aktion')).toBeInTheDocument();
  });

  it('should show original paths in monospace', async () => {
    vi.stubGlobal('fetch', createMockFetch());

    render(<UndoPage />, { wrapper: Wrapper });

    await screen.findByRole('heading', { name: 'Wiederherstellen' });

    const originalPath = screen.getByText('C:\\Users\\test\\docs\\report.pdf');
    expect(originalPath.style.fontFamily).toContain('monospace');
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
    // Total of 204800 + 3145728 + 512 = ~3.2 MB
    expect(totalSize.textContent).toContain('3.');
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
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('Network error')),
    );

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
    expect(screen.getByText('200.0 KB')).toBeInTheDocument();
    // 3145728 bytes = 3.0 MB
    expect(screen.getByText('3.0 MB')).toBeInTheDocument();
    // 512 bytes = 512 B
    expect(screen.getByText('512 B')).toBeInTheDocument();
  });
});
