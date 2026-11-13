// ---------------------------------------------------------------------------
// SyncVault — the Dashboard job list is not recomputed per live frame
// ---------------------------------------------------------------------------
// Review 2026-11-12 #129: every progress frame re-rendered the Dashboard, and
// each render repeated workflowToSimpleForm per Sicherung, the cron parse and
// description and a run scan per job, and built an Intl.DateTimeFormat per
// next-run entry. The provider tree is rendered inline and re-rendered with a
// new socket value, like a WS frame (no `wrapper`, which would remount).
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import type { SyncProgress } from '@syncvault/core';
import i18n from '../i18n/index.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { DashboardPage } from './DashboardPage.js';
import {
  createFakeWebSocket,
  FakeWebSocketProvider,
  type FakeWebSocket,
} from '../test-utils/fake-web-socket.js';

const formSpy = vi.hoisted(() => vi.fn());
vi.mock('./simple-job-mapping.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./simple-job-mapping.js')>();
  formSpy.mockImplementation(real.workflowToSimpleForm);
  return { ...real, workflowToSimpleForm: formSpy };
});

const job = (id: string, cron: string): Record<string, unknown> => ({
  id,
  name: `Job ${id}`,
  description: '',
  type: 'backup',
  source: { type: 'local', path: '/src' },
  destination: { type: 'local', path: '/dst' },
  triggers: [{ type: 'schedule', cron }],
  filters: {},
  options: { conflictStrategy: 'newer-wins', deleteOrphans: false },
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
});

const workflow = (id: string): Record<string, unknown> => ({
  id,
  name: `Sicherung ${id}`,
  description: '',
  enabled: true,
  steps: [{ id: 's1', type: 'source', config: { path: '/src' }, retryCount: 0, retryDelayMs: 0 }],
  edges: [],
  triggers: [{ type: 'schedule', cron: '0 4 * * *' }],
  createdAt: 1,
  updatedAt: 1,
});

function stubFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const payload = url.includes('/api/workflows')
        ? [workflow('w1'), workflow('w2'), workflow('w3')]
        : url.includes('/api/jobs')
          ? [job('j1', '0 3 * * *'), job('j2', '30 5 * * *')]
          : [];
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    }),
  );
}

function tree(socket: FakeWebSocket): React.JSX.Element {
  return (
    <I18nextProvider i18n={i18n}>
      <FakeWebSocketProvider socket={socket}>
        <NavigationProvider>
          <DashboardPage />
        </NavigationProvider>
      </FakeWebSocketProvider>
    </I18nextProvider>
  );
}

function frame(n: number): FakeWebSocket {
  const progress = {
    runId: 'run-1',
    jobId: 'j1',
    currentFile: `f${n}`,
    filesTotal: 100,
    filesCopied: n,
    bytesTotal: 1000,
    bytesCopied: n * 10,
    bytesPerSecond: 1,
  } as unknown as SyncProgress; // a partial live sample, as the service sends
  return createFakeWebSocket({ isConnected: true, jobProgress: new Map([['run-1', progress]]) });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('DashboardPage — work per live frame (Review 2026-11-12 #129)', () => {
  it('maps no Sicherung again and builds no date formatter on progress frames', async () => {
    stubFetch();
    const { rerender } = render(tree(frame(0)));
    await screen.findAllByText('Sicherung w3');
    await screen.findAllByText('Job j2');

    const formsBefore = formSpy.mock.calls.length;
    // Count constructions (a spy on a constructor does not construct).
    const Real = Intl.DateTimeFormat;
    let built = 0;
    class Counting extends Real {
      constructor(...args: ConstructorParameters<typeof Real>) {
        super(...args);
        built++;
      }
    }
    Object.defineProperty(Intl, 'DateTimeFormat', { value: Counting, configurable: true });
    try {
      for (let i = 1; i <= 20; i++) rerender(tree(frame(i)));
    } finally {
      Object.defineProperty(Intl, 'DateTimeFormat', { value: Real, configurable: true });
    }

    expect(formSpy.mock.calls.length).toBe(formsBefore);
    expect(built).toBe(0);
  });
});
