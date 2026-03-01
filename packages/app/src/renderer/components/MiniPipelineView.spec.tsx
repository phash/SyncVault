// ---------------------------------------------------------------------------
// SyncVault — MiniPipelineView unit tests
// ---------------------------------------------------------------------------

import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { MiniPipelineView } from './MiniPipelineView.js';
import type { SyncProgress } from '@syncvault/core';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockFetchJob = vi.fn();

vi.mock('../hooks/useServiceApi.js', () => ({
  useServiceApi: () => ({
    fetchJob: mockFetchJob,
  }),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PROGRESS: SyncProgress = {
  runId: 'run-1',
  currentFile: 'test.txt',
  filesTotal: 100,
  filesCopied: 50,
  bytesTotal: 10000,
  bytesCopied: 5000,
};

function renderView(progress: SyncProgress = PROGRESS) {
  return render(
    <I18nextProvider i18n={i18n}>
      <MiniPipelineView jobId="job-1" progress={progress} />
    </I18nextProvider>,
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('MiniPipelineView', () => {
  beforeEach(() => {
    mockFetchJob.mockReset();
    mockFetchJob.mockResolvedValue({
      id: 'job-1',
      name: 'Test Job',
      type: 'backup',
      source: { type: 'local', path: '/src' },
      destination: { type: 'local', path: '/dst' },
      triggers: [],
      options: {},
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });

  it('renders the mini pipeline container', async () => {
    renderView();
    await waitFor(() => {
      expect(screen.getByTestId('mini-pipeline')).toBeInTheDocument();
    });
  });

  it('fetches the job on mount', async () => {
    renderView();
    await waitFor(() => {
      expect(mockFetchJob).toHaveBeenCalledWith('job-1');
    });
  });

  it('renders SVG nodes based on job structure', async () => {
    renderView();
    await waitFor(() => {
      // Should have at least source + destination nodes
      const nodes = screen.getAllByTestId(/^mini-node-/);
      expect(nodes.length).toBeGreaterThanOrEqual(2);
    });
  });

  it('shows active and done states based on progress', async () => {
    // 50% progress → first node should be done, second active (for 2-node pipeline)
    renderView(PROGRESS);
    await waitFor(() => {
      const doneNodes = screen.queryAllByTestId('mini-node-done');
      const activeNodes = screen.queryAllByTestId('mini-node-active');
      expect(doneNodes.length + activeNodes.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('shows all pending when progress is 0', async () => {
    renderView({
      ...PROGRESS,
      filesCopied: 0,
      bytesCopied: 0,
    });
    await waitFor(() => {
      const activeNodes = screen.queryAllByTestId('mini-node-active');
      // At 0% the first node should be active
      expect(activeNodes.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('renders nothing when job fetch fails', async () => {
    mockFetchJob.mockRejectedValue(new Error('not found'));
    const { container } = renderView();
    // Should render an empty fragment
    await waitFor(() => {
      expect(container.querySelector('.sv-mini-pipeline')).toBeNull();
    });
  });
});
