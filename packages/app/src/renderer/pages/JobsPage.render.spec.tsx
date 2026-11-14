// ---------------------------------------------------------------------------
// SyncVault — a run-list reload re-renders only the cards whose data changed
// ---------------------------------------------------------------------------
// Review 2026-11-12 #99: every reload replaced every job, workflow and run
// object, so every memoised JobCard re-rendered and recomputed its summary
// (cron parsing, schedule text) — twice per run, for every card.
// ---------------------------------------------------------------------------

import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { JobsPage } from './JobsPage.js';
import { createFakeWebSocket, FakeWebSocketProvider } from '../test-utils/fake-web-socket.js';

const describeSpy = vi.hoisted(() => vi.fn());
vi.mock('../utils/job-summary.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../utils/job-summary.js')>();
  describeSpy.mockImplementation(real.describeJob);
  return { ...real, describeJob: describeSpy };
});

const job = (id: string, name: string): Record<string, unknown> => ({
  id,
  name,
  description: '',
  type: 'sync-one',
  source: { type: 'local', path: `/src/${id}` },
  destination: { type: 'local', path: `/dst/${id}` },
  triggers: [{ type: 'schedule', cron: '0 2 * * *' }],
  filters: {},
  options: { conflictStrategy: 'newer-wins', deleteOrphans: false },
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
});

const run = {
  id: 'run-1',
  jobId: 'j1',
  kind: 'job',
  status: 'success',
  startedAt: 1_760_000_000_000,
  finishedAt: 1_760_000_060_000,
  filesScanned: 1,
  filesCopied: 1,
  filesDeleted: 0,
  filesSkipped: 0,
  bytesTotal: 1,
  errorMessage: null,
  remainingPlan: null,
  throughputBytes: null,
};

afterEach(() => {
  vi.unstubAllGlobals();
  describeSpy.mockClear();
});

describe('JobsPage — a reload keeps unchanged cards (#99)', () => {
  it('re-renders only the card whose job changed', async () => {
    let jobs = [job('j1', 'Eins'), job('j2', 'Zwei'), job('j3', 'Drei')];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const payload = url.includes('/api/workflows')
          ? { data: [] }
          : url.includes('/api/runs')
            ? [run]
            : url.includes('/api/jobs')
              ? jobs
              : [];
        // A fresh parse per response, like the real JSON body.
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(JSON.parse(JSON.stringify(payload)) as unknown),
        });
      }),
    );
    const socket = createFakeWebSocket({ isConnected: true });
    render(
      <I18nextProvider i18n={i18n}>
        <FakeWebSocketProvider socket={socket}>
          <NavigationProvider>
            <JobsPage />
          </NavigationProvider>
        </FakeWebSocketProvider>
      </I18nextProvider>,
    );
    await screen.findByText('Drei');
    const before = describeSpy.mock.calls.length;
    jobs = [job('j1', 'Eins'), job('j2', 'Zwei'), job('j3', 'Drei neu')];
    socket.emit({
      type: 'job:finished',
      payload: { runId: 'run-1', jobId: 'j1', status: 'success' },
    });
    expect(await screen.findByText('Drei neu')).toBeInTheDocument();
    await waitFor(() => expect(describeSpy.mock.calls.length).toBe(before + 1));
  });
});
