// ---------------------------------------------------------------------------
// SyncVault — Pipeline Editor Page Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { PipelineEditorPage } from './PipelineEditorPage.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';

// Mock the service API
vi.mock('../hooks/useServiceApi.js', () => ({
  useServiceApi: () => ({
    fetchJob: vi.fn().mockResolvedValue({
      id: 'job-1',
      name: 'Test Job',
      description: '',
      type: 'backup',
      source: { type: 'local', path: 'C:\\Test' },
      destination: { type: 'local', path: 'D:\\Backup' },
      triggers: [{ type: 'manual' }],
      filters: {},
      options: {
        conflictStrategy: 'newer-wins',
        retryCount: 3,
        retryDelayMs: 5000,
        versionBackup: false,
        deleteOrphans: false,
      },
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }),
    createJob: vi.fn().mockResolvedValue({ id: 'new-job' }),
    updateJob: vi.fn().mockResolvedValue({ id: 'job-1' }),
    runJob: vi.fn().mockResolvedValue({ runId: 'run-1' }),
  }),
}));

// Mock ResizeObserver for React Flow
beforeEach(() => {
  globalThis.ResizeObserver = class ResizeObserver {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  } as unknown as typeof globalThis.ResizeObserver;
});

function renderWithProviders(
  initialPage: 'job-editor' = 'job-editor',
  params: Record<string, string> = {},
) {
  return render(
    <I18nextProvider i18n={i18n}>
      <NavigationProvider initialPage={initialPage} initialParams={params}>
        <PipelineEditorPage />
      </NavigationProvider>
    </I18nextProvider>,
  );
}

describe('PipelineEditorPage', () => {
  it('renders the pipeline editor container', () => {
    renderWithProviders();
    expect(screen.getByTestId('pipeline-editor')).toBeInTheDocument();
  });

  it('shows the toolbar with job name input', () => {
    renderWithProviders();
    const toolbar = screen.getByRole('toolbar');
    const input = toolbar.querySelector('input[type="text"]');
    expect(input).toBeInTheDocument();
  });

  it('shows close button in toolbar (no unsaved changes yet)', () => {
    renderWithProviders();
    const toolbar = screen.getByRole('toolbar');
    expect(toolbar).toBeInTheDocument();
    // At minimum the Close/Cancel button exists
    const buttons = toolbar.querySelectorAll('button');
    expect(buttons.length).toBeGreaterThanOrEqual(1);
  });

  it('renders canvas container in create mode', () => {
    renderWithProviders();
    expect(screen.getByTestId('pipeline-canvas')).toBeInTheDocument();
  });

  it('shows "Add source" FAB button', () => {
    renderWithProviders();
    expect(screen.getByRole('button', { name: /Quelle hinzufügen/i })).toBeInTheDocument();
  });

  it('shows "Add action" FAB button', () => {
    renderWithProviders();
    expect(screen.getByRole('button', { name: /Aktion hinzufügen/i })).toBeInTheDocument();
  });

  it('"Add action" button opens suggestion popup when clicked', async () => {
    renderWithProviders();
    const addActionBtn = screen.getByRole('button', { name: /Aktion hinzufügen/i });
    fireEvent.click(addActionBtn);
    // Suggestion popup should appear after click
    await waitFor(() => {
      expect(document.querySelector('.sv-suggestion-popup')).toBeInTheDocument();
    });
  });
});
