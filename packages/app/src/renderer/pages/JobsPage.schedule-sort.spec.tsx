// ---------------------------------------------------------------------------
// SyncVault — Jobs "Nach Zeit": one next-run computation per job
// ---------------------------------------------------------------------------
// Review 2026-11-12 #117: the sort comparator parsed each cron expression on
// every comparison (about 2·n·log n parses), each with its own `new Date()`.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { JobsPage } from './JobsPage.js';
import { createFakeWebSocket, FakeWebSocketProvider } from '../test-utils/fake-web-socket.js';
import type * as CronUtils from '../utils/cron-utils.js';

const nextSpy = vi.hoisted(() => vi.fn());
const realNext = vi.hoisted(() => ({ fn: null as null | typeof CronUtils.getNextCronDate }));
vi.mock('../utils/cron-utils.js', async (importOriginal) => {
  const real = await importOriginal<typeof CronUtils>();
  realNext.fn = real.getNextCronDate;
  nextSpy.mockImplementation(real.getNextCronDate);
  return { ...real, getNextCronDate: nextSpy };
});

function Wrapper({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <I18nextProvider i18n={i18n}>
      <FakeWebSocketProvider socket={createFakeWebSocket()}>
        <NavigationProvider>{children}</NavigationProvider>
      </FakeWebSocketProvider>
    </I18nextProvider>
  );
}

// 20 daily jobs, hours in a scrambled order.
const HOURS = [7, 19, 3, 12, 0, 22, 9, 15, 5, 17, 1, 20, 11, 6, 14, 23, 2, 18, 10, 8];
const jobs = HOURS.map((h) => ({
  id: `job-${h}`,
  name: `Job ${String(h).padStart(2, '0')}`,
  description: '',
  type: 'backup',
  source: { type: 'local', path: '/src' },
  destination: { type: 'local', path: '/dst' },
  triggers: [{ type: 'schedule', cron: `0 ${h} * * *` }],
  filters: {},
  options: { conflictStrategy: 'newer-wins', deleteOrphans: false },
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('JobsPage — sort by schedule (Review 2026-11-12 #117)', () => {
  it('computes each next run once, from one shared "now", and keeps the order', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(url.includes('/api/jobs') ? jobs : []),
        }),
      ),
    );
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Job 07');

    nextSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /Nach Zeit/i }));
    const heading = await screen.findByRole('heading', { name: 'Täglich' });

    expect(nextSpy.mock.calls.length).toBeGreaterThan(0);
    expect(nextSpy.mock.calls.length).toBeLessThanOrEqual(jobs.length);
    const froms = nextSpy.mock.calls.map((c: unknown[]) => c[1]);
    expect(froms[0]).toBeInstanceOf(Date);
    expect(froms.every((f) => f === froms[0])).toBe(true);

    // Order within the group: ascending by the next run.
    const now = froms[0] as Date;
    const real = realNext.fn;
    if (real === null) throw new Error('real getNextCronDate not captured');
    const expected = [...jobs]
      .sort(
        (a, b) =>
          (real(a.triggers[0]!.cron, now)?.getTime() ?? Infinity) -
          (real(b.triggers[0]!.cron, now)?.getTime() ?? Infinity),
      )
      .map((j) => j.name);
    const group = heading.closest('.sv-schedule-group');
    if (!(group instanceof HTMLElement)) throw new Error('group not found');
    const shown = [...within(group).getAllByText(/^Job \d\d$/)]
      .filter((el) => el.classList.contains('sv-job-card__name'))
      .map((el) => el.textContent);
    expect(shown).toEqual(expected);
  });
});
