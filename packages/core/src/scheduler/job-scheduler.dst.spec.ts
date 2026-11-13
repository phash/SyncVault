// ---------------------------------------------------------------------------
// SyncVault — the nightly 02:00 job on the spring-forward night (review 2026-11-12 #71)
// ---------------------------------------------------------------------------
// REAL node-cron, Europe/Berlin. On 2027-03-28 the clock jumps from 02:00 to
// 03:00; node-cron drops the day, so the builder default "täglich 02:00" did
// not run, and nothing said so. It now runs once at 03:00 CEST.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import type { Job, ScheduleTrigger } from '../models/types.js';
import { JobType, ConflictStrategy, TriggerType } from '../models/types.js';

const previousTz = process.env['TZ'];
process.env['TZ'] = 'Europe/Berlin';

const { JobScheduler } = await import('./job-scheduler.js');

const berlin = new Date(Date.UTC(2027, 0, 1, 12)).getHours() === 13;

function nightly(id: string, expression = '0 2 * * *'): Job {
  const trigger: ScheduleTrigger = { type: TriggerType.Schedule, cron: expression };
  return {
    id,
    name: id,
    description: '',
    type: JobType.Backup,
    source: { type: 'local' as const, path: '/source/dir' },
    destination: { type: 'local' as const, path: '/dest/dir' },
    triggers: [trigger],
    filters: {},
    options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: false },
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  };
}

describe.runIf(berlin)('JobScheduler on the spring-forward night (#71)', () => {
  let scheduler: InstanceType<typeof JobScheduler>;

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2027-03-28T00:30:00Z') });
    scheduler = new JobScheduler();
  });

  afterEach(() => {
    scheduler.stop();
    vi.useRealTimers();
  });

  afterAll(() => {
    if (previousTz === undefined) delete process.env['TZ'];
    else process.env['TZ'] = previousTz;
  });

  it('runs the 02:00 job once that night, and normally the next night', async () => {
    const triggers: unknown[] = [];
    const missed: unknown[] = [];
    scheduler.on('job:trigger', (e) => triggers.push(e));
    scheduler.on('job:missed', (e) => missed.push(e));
    scheduler.start([nightly('nightly')]);

    // Until 04:00 CEST that night.
    await vi.advanceTimersByTimeAsync(90 * 60 * 1000);
    expect(triggers).toEqual([{ jobId: 'nightly', triggerType: 'schedule' }]);

    // Monday 02:00 CEST = 00:00Z, then until 03:00Z.
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(triggers).toHaveLength(2);
    expect(missed).toEqual([]);
  });

  it('a removed job leaves no gap timer behind', () => {
    scheduler.addJob(nightly('gone'));
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    scheduler.removeJob('gone');
    expect(vi.getTimerCount()).toBe(0);
  });
});
