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

// Review 2026-11-12 #97: count the console's renders. The real export is
// wrapped so that a memoised one stays memoised and a plain one stays plain.
const consoleRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock('../components/LogConsole.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../components/LogConsole.js')>();
  const { memo } = await import('react');
  const exported: unknown = real.LogConsole;
  const inner: unknown =
    typeof exported === 'function' ? exported : Reflect.get(exported as object, 'type');
  if (typeof inner !== 'function') throw new Error('LogConsole is no component');
  const counted = (props: Parameters<typeof real.LogConsole>[0]): React.ReactNode => {
    consoleRenders.count++;
    return Reflect.apply(inner, undefined, [props]) as React.ReactNode;
  };
  return { ...real, LogConsole: typeof exported === 'function' ? counted : memo(counted) };
});
const dateSpy = vi.hoisted(() => vi.fn());
vi.mock('../utils/format.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../utils/format.js')>();
  dateSpy.mockImplementation(real.formatDate);
  return { ...real, formatDate: dateSpy };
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

function stubWithRuns(run1Status: string): void {
  const runs = ['j1', 'j2'].map((jobId, i) => ({
    id: `done-${jobId}`,
    jobId,
    kind: 'job',
    status: 'success',
    startedAt: 1_760_000_000_000 + i,
    finishedAt: 1_760_000_060_000 + i,
    filesScanned: 1,
    filesCopied: 1,
    filesDeleted: 0,
    filesSkipped: 0,
    bytesTotal: 1,
    errorMessage: null,
    remainingPlan: null,
    throughputBytes: null,
  }));
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const payload = url.includes('/api/workflows')
        ? []
        : url.includes('/api/runs/latest')
          ? []
          : url.includes('/api/runs')
            ? [{ ...runs[0], id: 'run-1', status: run1Status, startedAt: 1 }, ...runs]
            : url.includes('/api/jobs')
              ? [job('j1', '0 3 * * *'), job('j2', '30 5 * * *')]
              : [];
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    }),
  );
}

describe('DashboardPage — a live frame re-renders only the running parts (#97)', () => {
  it('neither the log console nor the job list nor the activity feed render per frame', async () => {
    stubWithRuns('running');
    // One connection whose progress changes, like the real provider: the
    // status context (connected, subscribe) stays the same between frames.
    const base = frame(0);
    const on = (n: number): FakeWebSocket => ({
      ...base,
      value: { ...base.value, jobProgress: frame(n).value.jobProgress },
    });
    const { rerender } = render(tree(on(0)));
    await screen.findAllByText('Job j2');
    await screen.findByRole('list', { name: 'Letzte Aktivität' });
    const consoleBefore = consoleRenders.count;
    dateSpy.mockClear();
    const frames = 10;
    for (let i = 1; i <= frames; i++) rerender(tree(on(i)));
    expect(consoleRenders.count).toBe(consoleBefore);
    // The "Letzter Lauf" tile dates its run once per render; the job rows and
    // the activity feed (two runs each) date theirs only when they render.
    expect(dateSpy.mock.calls.length).toBeLessThanOrEqual(frames);
  });

  it('a job that starts running still updates its row', async () => {
    stubWithRuns('success');
    const { rerender } = render(tree(createFakeWebSocket({ isConnected: true })));
    const start = await screen.findByRole('button', { name: /Starten: Job j1/ });
    expect(start).toBeEnabled();
    rerender(tree(frame(1)));
    expect(screen.getByRole('button', { name: /Starten: Job j1/ })).toBeDisabled();
  });
});
