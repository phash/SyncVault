// ---------------------------------------------------------------------------
// SyncVault — the pipeline editor warns about a Sicherung without retention
// ---------------------------------------------------------------------------
// Field feedback 2026-12 (WP6): a `backup` step no retention step limits
// grows its destination with every run. The editor says so and its fix adds
// the retention block (or sets the keep count of an unlimited one) — as an
// edit the user still saves.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { PipelineEditorPage } from './PipelineEditorPage.js';
import { createFakeWebSocket, FakeWebSocketProvider } from '../test-utils/fake-web-socket.js';

const mockFetchWorkflow = vi.fn();
vi.mock('../hooks/useServiceApi.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hooks/useServiceApi.js')>()),
  useServiceApi: () => ({ fetchWorkflow: mockFetchWorkflow }),
}));

const step = (id: string, type: string, config: Record<string, unknown>) => ({
  id,
  type,
  config,
  retryCount: 0,
  retryDelayMs: 0,
});

function workflow(extra: ReturnType<typeof step>[] = []) {
  return {
    id: 'wf-1',
    name: 't2backup',
    description: '',
    enabled: true,
    steps: [
      step('s1', 'source', { path: '/src' }),
      step('b1', 'backup', { destDir: '/nas', nameTemplate: '%YYYY-%MM-%DD_x', packed: false }),
      ...extra,
    ],
    edges: [
      { id: 'e1', from: 's1', to: 'b1', condition: 'always' },
      ...extra.map((s) => ({ id: `e-${s.id}`, from: 'b1', to: s.id, condition: 'on-success' })),
    ],
    triggers: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

beforeEach(() => {
  mockFetchWorkflow.mockReset();
  globalThis.ResizeObserver = class ResizeObserver {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  };
});

function renderEditor(): void {
  render(
    <I18nextProvider i18n={i18n}>
      <FakeWebSocketProvider socket={createFakeWebSocket()}>
        <NavigationProvider initialPage="job-editor" initialParams={{ workflowId: 'wf-1' }}>
          <PipelineEditorPage />
        </NavigationProvider>
      </FakeWebSocketProvider>
    </I18nextProvider>,
  );
}

describe('PipelineEditorPage — unbounded Sicherung (field feedback 2026-12)', () => {
  it('warns and adds a retention block in one click', async () => {
    mockFetchWorkflow.mockResolvedValue(workflow());
    renderEditor();
    const banner = await screen.findByTestId('pipeline-unbounded-backup');
    expect(banner).toHaveTextContent(i18n.t('retention.unboundedWarning'));
    fireEvent.click(screen.getByTestId('pipeline-limit-backups'));
    await waitFor(() => expect(screen.queryByTestId('pipeline-unbounded-backup')).toBeNull());
    // The new block is on the canvas, and the edit is unsaved (Save shows).
    expect(screen.getAllByText(i18n.t('pipeline.nodes.retentionAction')).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /Speichern/i })).toBeInTheDocument();
  });

  it('does not warn when a retention keeps a limited number', async () => {
    mockFetchWorkflow.mockResolvedValue(
      workflow([step('r1', 'retention', { destDir: '/nas', keepCount: 5 })]),
    );
    renderEditor();
    await screen.findByDisplayValue('t2backup');
    expect(screen.queryByTestId('pipeline-unbounded-backup')).toBeNull();
  });
});
